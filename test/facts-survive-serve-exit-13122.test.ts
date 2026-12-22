/**
 * #13122: facts owed by a sync or connector run must survive the long-lived process that ran it (PGLite + PostgreSQL 16).
 *
 * - a sync inside serve, MCP sync_brain (remote) and a connector publish leave one durable facts-absorb job and make no model call themselves
 * - with nothing to run that job (no worker on Postgres, the drain off on PGLite), the process extracts itself, outside the sync's checkout lock
 * - a facts-absorb call our own shutdown interrupts is retried once, budget-counted; a second interruption or an unexplained crash is held
 * - a wrapped AbortError after dispatch counts as an aborted paid call, not a free deferral
 * - Cut C receipts: an in-progress completion keeps its write authority, an explicit completion must match the read revision, and both the
 *   row's and the job's request ids are probed
 * - jobs retry still finds a held page after a tag or timeline edit moved its revision
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { finishHttpServe, runServe } from '../src/commands/serve.ts';
import { _resetStdoutRedirectForTests } from '../src/core/console-prefix.ts';
import { performSync } from '../src/commands/sync.ts';
import { afterConnectorPublish } from '../src/core/connectors/api-source.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import {
  advanceCoveredRevisionOnNonBodyWriteSql,
  claimDerivedCoverageLeaseSql,
  markDerivedDispatchedSql,
  probeCutCFactsReceiptsSql,
  readDerivedCoverageRowSql,
  recordDerivedCoverageOutcomeSql,
  resetHeldDerivedCoverageForRetrySql,
} from '../src/core/engine-sql/derived-coverage.ts';
import {
  claimAndReconcileFactsAttempt,
  computeExtractableContentHash,
  computeFactsPolicyHash,
  markFactsPending,
  reconcileDueFactsPages,
} from '../src/core/facts/durable-coverage.ts';
import { __resetShortLivedCliForTests } from '../src/core/facts/cli-process-mode.ts';
import { retireFactsFromPage } from '../src/core/facts/retire.ts';
import { startFactsDrainScheduler } from '../src/core/facts/drain-scheduler.ts';
import { getFactsQueue, __resetFactsQueueForTests } from '../src/core/facts/queue.ts';
import { runFactsDrain, __resetFactsDrainNoticesForTests } from '../src/core/facts/drain.ts';
import { buildJobContext } from '../src/core/minions/job-context.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { JobDeferredError } from '../src/core/minions/errors.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { runChildJobEntry } from '../src/core/minions/run-child.ts';
import { workerShutdownMarker } from '../src/core/minions/job-isolation.ts';
import { registerWorker } from '../src/core/minions/worker-registry.ts';
import { digest } from '../src/core/persistence/digest.ts';
import { writerStamp } from '../src/core/persistence/writer-versions.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const BODY = 'Project architecture note: Alice Example leads durable reliability engineering at Acme Example and shipped queue-loss recovery.';
const POLICY = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { stdio: 'ignore' });
const commit = (cwd: string) => { git(cwd, 'add', '-A'); git(cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'c'); };

function chatReply(): ChatResult {
  const text = JSON.stringify({ facts: [{ fact: 'Alice Example will ship the harbor report by Friday', kind: 'commitment', entity: 'people/alice-example', confidence: 0.9, notability: 'high' }] });
  return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-haiku-4-5', providerId: 'anthropic' } as ChatResult;
}

for (const backend of testBackends()) {
  describe(`facts survive serve exit (${backend})`, () => {
    let engine: BrainEngine;
    let cleanupPg: (() => Promise<void>) | null = null;
    let home: string;
    let calls = 0;
    let n = 0;
    let stopWorker: () => void = () => {};

    beforeAll(async () => {
      home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-owed-facts-')));
      if (backend === 'postgres') {
        const iso = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = iso.engine;
        cleanupPg = iso.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
      }
    }, 120_000);

    beforeEach(async () => {
      await engine.executeRaw('TRUNCATE TABLE page_extraction_state, persistence_effects, persistence_requests, minion_jobs, facts, ingest_log, pages RESTART IDENTITY CASCADE');
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await engine.executeRaw("DELETE FROM config WHERE key = 'facts.drain_state'");
      await engine.setConfig('facts.extraction_model', 'anthropic:claude-haiku-4-5');
      __resetFactsQueueForTests();
      __resetShortLivedCliForTests();
      __resetFactsDrainNoticesForTests();
      resetGateway();
      configureGateway({ chat_model: 'anthropic:claude-haiku-4-5', embedding_disabled: true, env: { ANTHROPIC_API_KEY: 'sk-ant-test' } } as never);
      calls = 0;
      __setChatTransportForTests(async () => { calls++; return chatReply(); });
      // Postgres jobs need a worker; this one is only registered, runNextJob does its work.
      if (backend === 'postgres') await withEnv({ GBRAIN_HOME: home }, async () => {
        stopWorker = registerWorker({ pid: process.pid, queue: 'default', nice_requested: null, nice_effective: null, started_at: Date.now() });
      });
    });

    afterEach(async () => {
      _resetStdoutRedirectForTests();
      stopWorker();
      await getFactsQueue().shutdown();
      __resetFactsQueueForTests();
      __resetFactsDrainNoticesForTests();
      __setChatTransportForTests(null);
      resetGateway();
    });

    afterAll(async () => {
      if (cleanupPg) await cleanupPg();
      else await engine.disconnect();
      rmSync(home, { recursive: true, force: true });
    });

    const jobs = () => engine.executeRaw<{ id: number; status: string; data: Record<string, unknown> }>("SELECT id, status, data FROM minion_jobs WHERE name = 'facts-absorb' ORDER BY id");
    const aliceFacts = async (sourceId: string) => Number((await engine.executeRaw<{ n: number }>(
      "SELECT count(*)::int AS n FROM facts WHERE source_id = $1 AND entity_slug = 'people/alice-example' AND expired_at IS NULL", [sourceId]))[0]!.n);
    const harborFacts = async () => Number((await engine.executeRaw<{ n: number }>(
      "SELECT count(*)::int AS n FROM facts WHERE source_id = 'default' AND fact LIKE '%harbor report%' AND expired_at IS NULL"))[0]!.n);
    const coverage = async (pageId: number) => (await readDerivedCoverageRowSql(engine, pageId))!;

    /** Claims the next facts-absorb job and runs the real handler, the way the job worker does. */
    async function runNextJob(opts: { signal?: AbortSignal; shutdown?: AbortSignal; graceMs?: number } = {}): Promise<{ error: Error | null; result: unknown }> {
      const queue = new MinionQueue(engine);
      await queue.promoteDelayed();
      const job = await queue.claim(randomUUID(), 60_000, 'default', ['facts-absorb']);
      if (!job) throw new Error('no facts-absorb job to claim');
      const live = new AbortController().signal;
      try {
        const result = await withEnv({ GBRAIN_HOME: home }, () => makeFactsAbsorbHandler(engine, { shutdownGraceMs: opts.graceMs })(buildJobContext(engine, queue, job, job.lock_token!, opts.signal ?? live, opts.shutdown ?? live)));
        await queue.completeJob(job.id, job.lock_token!, result as Record<string, unknown>);
        return { error: null, result };
      } catch (error) {
        await queue.deferJob(job.id, job.lock_token!, 'test: back to the queue', 0);
        return { error: error as Error, result: null };
      }
    }

    async function sourceWithPeople(): Promise<{ repo: string; sourceId: string }> {
      const sourceId = `acme-example-${++n}`;
      const repo = mkdtempSync(join(home, 'repo-'));
      git(repo, 'init', '-q');
      mkdirSync(join(repo, 'people'));
      mkdirSync(join(repo, 'meetings'));
      for (const p of ['alice', 'bob']) writeFileSync(join(repo, 'people', `${p}-example.md`), `---\ntitle: ${p} example\ntype: person\n---\nWorks on the harbor project.\n`);
      commit(repo);
      await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [sourceId, repo]);
      return { repo, sourceId };
    }

    const sync = (repo: string, sourceId: string, extra: Record<string, unknown> = {}) => withEnv({ GBRAIN_HOME: home }, () =>
      performSync(engine, { repoPath: repo, sourceId, noPull: true, noEmbed: true, concurrency: 1, ...extra } as never));

    async function meetingSync(extra: Record<string, unknown> = {}): Promise<string> {
      const { repo, sourceId } = await sourceWithPeople();
      await sync(repo, sourceId);
      await engine.executeRaw("DELETE FROM minion_jobs WHERE name = 'facts-absorb'");
      writeFileSync(join(repo, 'meetings', '2026-12-01-harbor-sync.md'), '---\ntitle: Harbor sync\ntype: meeting\ndate: 2026-12-01\n---\n'
        + 'Attendees: [[people/alice-example]] and [[people/bob-example]].\n'
        + 'Alice Example committed to ship the harbor report by Friday, and Bob Example will review the budget next week.\n');
      commit(repo);
      await sync(repo, sourceId, extra);
      return sourceId;
    }

    async function insertPage(slug: string): Promise<{ id: number; slug: string; revision: string; hash: string }> {
      const revision = randomUUID();
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('default', 'default') ON CONFLICT (id) DO NOTHING");
      const [row] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, body_storage, knowledge_revision)
         VALUES ('default', $1, 'note', $1, $2, 'inline', $3::uuid) RETURNING id`, [slug, BODY, revision]);
      return { id: Number(row!.id), slug, revision, hash: computeExtractableContentHash(BODY) };
    }

    async function queuedPage(slug: string) {
      const page = await insertPage(slug);
      await markFactsPending(engine, {
        pageId: page.id, revision: page.revision, compiledTruth: BODY, policyHash: POLICY,
        writePolicy: { origin_kind: 'mcp:put_page', notability_filter: 'all', visibility: 'private', remote_write: false },
      });
      const job = await new MinionQueue(engine).add('facts-absorb', {
        slug: page.slug, sourceId: 'default', source: 'mcp:put_page', page_id: page.id, revision: page.revision, notabilityFilter: 'all', visibility: 'private',
      });
      return { ...page, jobId: job.id };
    }

    /** The provider call is on the wire when the process is told to stop: the fetch rejects with an AbortError. */
    function interruptedBy(controller: AbortController) {
      __setChatTransportForTests(async () => {
        calls++;
        controller.abort(new Error('shutdown'));
        throw new DOMException('The operation was aborted.', 'AbortError');
      });
    }
    const interruptedRun = async () => {
      const stop = new AbortController();
      interruptedBy(stop);
      return runNextJob({ signal: stop.signal, shutdown: stop.signal });
    };
    const answering = () => __setChatTransportForTests(async () => { calls++; return chatReply(); });

    async function seedCompletion(opts: { page: { id: number; slug: string }; revision: string; state: 'committed' | 'queued'; originalRequestId?: string }): Promise<void> {
      const [src] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'");
      const stamp = writerStamp({ engine });
      const id = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation, slug, page_id, digest, intent, authority,
           intent_bytes, terminal_reservation, state, outcome, admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $1::uuid, 'local_cli', $2, 'extract_facts', 'default', $3::uuid, '__managed_facts_complete__', NULL, $1, $4::text::jsonb, $5::text::jsonb,
           0, 4096, $6, $7::text::jsonb, $8, $9::uuid, true, CASE WHEN $6 = 'committed' THEN now() END
         )`,
        [
          id, randomUUID(), src!.incarnation,
          JSON.stringify({
            kind: 'managed_facts_complete', batchKey: digest([id]), inputDigest: 'in-13122', children: [],
            origin: { slug: opts.page.slug, pageId: opts.page.id, revision: opts.revision },
            ...(opts.originalRequestId ? { originalRequestId: opts.originalRequestId } : {}),
          }),
          JSON.stringify({ version: 1, sourceId: 'default', sourceIncarnation: src!.incarnation, principal: { kind: 'local_cli', id: 'w' }, remote: false, scopes: ['write'], slugPrefixes: null }),
          opts.state, opts.state === 'committed' ? JSON.stringify({ status: 'completed', entity_requests: 1 }) : null, stamp.version, stamp.hostId ?? randomUUID(),
        ],
      );
    }

    test('a sync inside a long-lived process leaves one durable job, makes no model call itself, and its facts land after the process exits', async () => {
      const sourceId = await meetingSync();
      await getFactsQueue().shutdown();
      expect(calls).toBe(0);
      const queued = await jobs();
      expect(queued.map(j => [j.status, j.data.slug, j.data.source, j.data.notabilityFilter])).toEqual([['waiting', 'meetings/2026-12-01-harbor-sync', 'sync:import', 'high-only']]);
      expect(queued[0]!.data.remote_write).toBeUndefined();

      const ran = await runNextJob();
      expect(ran.error).toBeNull();
      expect(await aliceFacts(sourceId)).toBe(1);
      expect(calls).toBe(1);
      expect((await reconcileDueFactsPages(engine)).enqueued).toBe(0);
    }, 60_000);

    test('MCP sync_brain (remote) queues the same durable job, narrowed to a remote write', async () => {
      const sourceId = await meetingSync({ remote: true });
      await getFactsQueue().shutdown();
      expect(calls).toBe(0);
      const queued = await jobs();
      expect(queued.length).toBe(1);
      expect(queued[0]!.data.remote_write).toBe(true);
      expect((await runNextJob()).error).toBeNull();
      expect(await aliceFacts(sourceId)).toBe(1);
    }, 60_000);

    test('a connector publish on an unmanaged brain leaves a durable job for the page it published', async () => {
      const page = await insertPage('meetings/connector-example');
      await withEnv({ GBRAIN_HOME: home }, () => afterConnectorPublish(
        { engine, sourceId: 'default', managed: false, tag: 'example', summary: { pagesAffected: [page.slug] } } as never,
        { noEmbed: true } as never));
      await getFactsQueue().shutdown();
      expect(calls).toBe(0);
      expect((await jobs()).map(j => [j.status, j.data.slug, j.data.revision])).toEqual([['waiting', page.slug, page.revision]]);
      expect((await runNextJob()).error).toBeNull();
      expect(calls).toBe(1);
      expect(await harborFacts()).toBe(1);
    });

    test('a connector fact written to an entity page still names the connector page, so deleting the item retires it after a fence rebuild', async () => {
      const { repo, sourceId } = await sourceWithPeople();
      await sync(repo, sourceId);
      await engine.executeRaw("DELETE FROM minion_jobs WHERE name = 'facts-absorb'");
      const slug = 'meetings/connector-example';
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, body_storage, knowledge_revision) VALUES ($1, $2, 'note', $2, $3, 'inline', $4::uuid)`,
        [sourceId, slug, BODY, randomUUID()]);
      await withEnv({ GBRAIN_HOME: home }, () => afterConnectorPublish(
        { engine, sourceId, managed: false, tag: 'example', summary: { pagesAffected: [slug] } } as never, { noEmbed: true } as never));
      expect((await runNextJob()).error).toBeNull();
      expect(await engine.executeRaw("SELECT source_markdown_slug, context FROM facts WHERE source_id = $1 AND fact LIKE '%harbor report%'", [sourceId]))
        .toEqual([{ source_markdown_slug: 'people/alice-example', context: slug }]);
      // A fence row has no session column, so rows rebuilt from the page come back without one.
      await engine.executeRaw('UPDATE facts SET source_session = NULL WHERE source_id = $1', [sourceId]);
      const retired = await withEnv({ GBRAIN_HOME: home }, () => retireFactsFromPage(engine, { sourceId, slug, reason: 'deleted upstream', managed: false }));
      expect([retired.retired, retired.failed]).toEqual([1, 0]);
      expect(await aliceFacts(sourceId)).toBe(0);
    }, 60_000);

    const publish = (slug: string, opts: Record<string, unknown> = {}) => withEnv({ GBRAIN_HOME: home }, () => afterConnectorPublish(
      { engine, sourceId: 'default', managed: false, tag: 'example', summary: { pagesAffected: [slug] } } as never, { noEmbed: true, ...opts } as never));

    for (const edit of ['a new body', 'the same body'] as const) {
      test(`a waiting job never saves ${edit}, published later as private, with its own world visibility`, async () => {
        const page = await insertPage('meetings/visibility-example');
        try {
          await engine.setConfig('facts.default_visibility', 'world');
          await publish(page.slug);
          await engine.setConfig('facts.default_visibility', 'private');
          if (edit === 'a new body') {
            await engine.executeRaw('UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid WHERE id = $1', [page.id, `${BODY} Alice Example will ship the harbor report by Friday.`, randomUUID()]);
          }
          await publish(page.slug);
        } finally {
          await engine.unsetConfig('facts.default_visibility');
        }
        expect((await jobs()).map(j => j.data.visibility)).toEqual(['world', 'private']);
        expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' });
        expect(calls).toBe(0);
        expect((await runNextJob()).error).toBeNull();
        expect(calls).toBe(1);
        expect(await engine.executeRaw("SELECT visibility FROM facts WHERE fact LIKE '%harbor report%'")).toEqual([{ visibility: 'private' }]);
      });
    }

    test('a tag edit after the job was queued does not make it stale', async () => {
      const page = await insertPage('meetings/tag-edit-example');
      await publish(page.slug);
      await engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1', [page.id, randomUUID()]);
      expect((await runNextJob()).error).toBeNull();
      expect(calls).toBe(1);
      expect(await harborFacts()).toBe(1);
    });

    test('a job re-queued by reconciliation is held to its body and policy too', async () => {
      const page = await insertPage('meetings/requeue-example');
      await publish(page.slug);
      await engine.executeRaw('DELETE FROM minion_jobs');
      expect((await reconcileDueFactsPages(engine)).enqueued).toBe(1);
      await engine.executeRaw('UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid WHERE id = $1', [page.id, `${BODY} Edited.`, randomUUID()]);
      expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' });
      expect(calls).toBe(0);
    });

    const visibilities = () => engine.executeRaw("SELECT visibility FROM facts WHERE fact LIKE '%harbor report%'");
    const underDefault = async (visibility: 'world' | 'private', run: () => Promise<unknown>) => {
      await engine.setConfig('facts.default_visibility', visibility);
      try { await run(); } finally { await engine.unsetConfig('facts.default_visibility'); }
    };

    test('a body stored without extraction after the default became private is reconciled as private, not under the old world offer', async () => {
      const page = await insertPage('meetings/no-extract-example');
      await underDefault('world', () => publish(page.slug));
      await engine.executeRaw('UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid WHERE id = $1', [page.id, `${BODY} Alice Example will ship the harbor report by Friday.`, randomUUID()]);
      await publish(page.slug, { noExtract: true });
      expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' });
      expect(calls).toBe(0);
      expect((await reconcileDueFactsPages(engine)).enqueued).toBe(1);
      expect((await runNextJob()).error).toBeNull();
      expect(calls).toBe(1);
      expect(await visibilities()).toEqual([{ visibility: 'private' }]);
      expect((await reconcileDueFactsPages(engine)).enqueued).toBe(0);
    });

    test('a private offer that lands after a world job checked its page, but before it claims it, wins', async () => {
      const page = await insertPage('meetings/claim-race-example');
      await underDefault('world', () => publish(page.slug));
      const queue = new MinionQueue(engine);
      const job = (await queue.claim(randomUUID(), 60_000, 'default', ['facts-absorb']))!;
      const live = new AbortController().signal;
      const transaction = engine.transaction.bind(engine);
      let raced = false;
      // The claim is the handler's first transaction; everything it read before is now stale.
      const spy = spyOn(engine, 'transaction').mockImplementation(async (...args: Parameters<typeof transaction>) => {
        if (!raced) { raced = true; await publish(page.slug); }
        return transaction(...args) as never;
      });
      try {
        const result = await withEnv({ GBRAIN_HOME: home }, () => makeFactsAbsorbHandler(engine)(buildJobContext(engine, queue, job, job.lock_token!, live, live)));
        expect(result).toMatchObject({ skipped: 'superseded' });
      } finally {
        spy.mockRestore();
      }
      expect([raced, calls]).toEqual([true, 0]);
      expect((await runNextJob()).error).toBeNull();
      expect(calls).toBe(1);
      expect(await visibilities()).toEqual([{ visibility: 'private' }]);
    });

    for (const stop of ['the worker shutting down', 'this one job being cancelled'] as const) {
      test(`an isolated job child tells ${stop} apart`, async () => {
        const page = await queuedPage('notes/isolated-stop');
        const queue = new MinionQueue(engine);
        const job = (await queue.claim('isolated-token', 60_000, 'default', ['facts-absorb']))!;
        const resultPath = join(home, `outcome-${randomUUID()}.json`);
        __setChatTransportForTests((opts: ChatOpts) => new Promise((_, reject) => {
          calls++;
          opts.abortSignal!.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
          if (stop === 'the worker shutting down') writeFileSync(workerShutdownMarker(resultPath), '');
          process.emit('SIGTERM', 'SIGTERM');
        }));
        await withEnv({ GBRAIN_HOME: home }, () => runChildJobEntry(engine, { jobId: job.id, lockToken: 'isolated-token', resultPath, parentPid: 0 },
          { resolveHandler: () => makeFactsAbsorbHandler(engine, { shutdownGraceMs: 20 }) }));
        expect((await coverage(page.id)).last_error_code).toBe(stop === 'the worker shutting down' ? 'shutdown_post_dispatch' : 'aborted_post_dispatch');
        await engine.executeRaw('DELETE FROM minion_jobs');
        await engine.executeRaw("UPDATE page_extraction_state SET next_retry_at = now() - interval '1 second'");
        answering();
        await reconcileDueFactsPages(engine);
        if ((await jobs()).length) await runNextJob();
        expect(calls).toBe(stop === 'the worker shutting down' ? 2 : 1);
      });
    }

    test('a worker already stopping when it claims a job starts no model call', async () => {
      const page = await queuedPage('notes/stop-before-start');
      expect((await runNextJob({ shutdown: AbortSignal.abort(new Error('shutdown')) })).error?.message).toContain('stopped before the extraction started');
      expect(calls).toBe(0);
      expect((await coverage(page.id)).outcome).toBe('pending');
    });

    test('an isolated job stopped for its own sake before it starts is a failed attempt, not a free deferral that repeats forever', async () => {
      const page = await queuedPage('notes/isolated-stop-before-start');
      const queue = new MinionQueue(engine);
      const job = (await queue.claim(randomUUID(), 60_000, 'default', ['facts-absorb']))!;
      const context = buildJobContext(engine, queue, job, job.lock_token!, new AbortController().signal, AbortSignal.abort(new Error('worker-shutdown')));
      context.workerStopping = () => false;
      const error = await withEnv({ GBRAIN_HOME: home }, () => makeFactsAbsorbHandler(engine)(context)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(JobDeferredError);
      expect(calls).toBe(0);
      expect((await coverage(page.id)).outcome).toBe('pending');
    });

    test('a job a remote publish queued compares facts as a remote caller, so a hidden private fact neither blocks nor names itself', async () => {
      await insertPage('people/alice-example');
      const [hidden] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, source) VALUES ('default', 'people/alice-example', 'Alice Example will ship the harbor report by Friday', 'commitment', 'private', 'high', 'test') RETURNING id`);
      const note = await insertPage('notes/restricted-example');
      await engine.executeRaw(`UPDATE pages SET frontmatter = '{"readable_by":["member:bob-example"]}'::jsonb WHERE id = $1`, [note.id]);
      await publish(note.slug, { remote: true });
      const ran = await runNextJob();
      expect(ran.error).toBeNull();
      expect(ran.result).toMatchObject({ inserted: 1, duplicate: 0 });
      expect((ran.result as { fact_ids: number[] }).fact_ids.map(Number)).not.toContain(Number(hidden!.id));
    });

    test('with nothing to run a job, the process extracts itself and the facts land after the sync released its checkout lock', async () => {
      stopWorker();
      const drain = (sweep: string) => startFactsDrainScheduler(engine, { owner: 'serve', env: { GBRAIN_SWEEP: sweep }, setInterval: () => 0, clearInterval: () => {} }).stop();
      if (backend === 'pglite') await drain('0');
      try {
        let answer!: () => void;
        const syncEnded = new Promise<void>(resolve => { answer = resolve; });
        __setChatTransportForTests(async () => { calls++; await syncEnded; return chatReply(); });
        const sourceId = await meetingSync();
        expect(await jobs()).toEqual([]);
        answer();
        await withEnv({ GBRAIN_HOME: home }, () => getFactsQueue().drainPending({ timeout: 10_000 }));
        expect(calls).toBeGreaterThan(0);
        expect(await engine.executeRaw("SELECT summary FROM ingest_log WHERE source_type = 'facts:absorb'")).toEqual([]);
        expect(await aliceFacts(sourceId)).toBe(1);
      } finally {
        if (backend === 'pglite') await drain('1');
      }
    }, 60_000);

    for (const transport of ['stdio', '--http'] as const) test(`closing serve (${transport}) while it extracts itself records the interrupted call before the database closes, and the page is extracted once more`, async () => {
      stopWorker();
      const drain = (sweep: string) => startFactsDrainScheduler(engine, { owner: 'serve', env: { GBRAIN_SWEEP: sweep }, setInterval: () => 0, clearInterval: () => {} }).stop();
      if (backend === 'pglite') await drain('0');
      try {
        let sent!: () => void;
        const onTheWire = new Promise<void>(resolve => { sent = resolve; });
        __setChatTransportForTests((opts: ChatOpts) => new Promise<ChatResult>((_, reject) => {
          calls++; sent();
          opts.abortSignal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
        }));
        const sourceId = await meetingSync();
        await onTheWire;
        const atDisconnect: unknown[] = [];
        const stdin = new EventEmitter();
        let exit!: () => void;
        const exited = new Promise<void>(resolve => { exit = resolve; });
        const served = { kind: engine.kind, disconnect: async () => { atDisconnect.push(...await engine.executeRaw('SELECT outcome, last_error_code FROM page_extraction_state')); } } as unknown as BrainEngine;
        if (transport === '--http') await finishHttpServe(served, { exit: () => exit(), log: () => {} });
        else await runServe(served, [], { stdin: stdin as never, signals: new EventEmitter() as never, exit: () => exit(), log: () => {}, startMcpServer: async () => {},
          getParentPid: () => 1, probeWatchdog: () => true, mcpStdio: false, bootTimeoutMs: 0, setInterval: () => 0, clearInterval: () => {}, sweepEnabled: false, eofDrainMs: 0, factsDrain: false });
        stdin.emit('end');
        await exited;
        expect(atDisconnect).toEqual([{ outcome: 'failed', last_error_code: 'shutdown_post_dispatch' }]);

        answering();
        await engine.executeRaw("UPDATE page_extraction_state SET next_retry_at = now() - interval '1 second'");
        expect((await reconcileDueFactsPages(engine)).enqueued).toBe(1);
        expect((await runNextJob()).error).toBeNull();
        expect([calls, await aliceFacts(sourceId)]).toEqual([2, 1]);
      } finally {
        if (backend === 'pglite') await drain('1');
      }
    }, 60_000);

    test('a call interrupted by our own shutdown is retried once and lands', async () => {
      const page = await queuedPage('notes/shutdown-once');
      expect((await interruptedRun()).error).not.toBeNull();
      const interrupted = await coverage(page.id);
      expect(interrupted.outcome).toBe('failed');
      expect(interrupted.last_error_code).toBe('shutdown_post_dispatch');
      expect(interrupted.failure_budget_spent).toBe(1);
      expect(interrupted.dispatched_at).not.toBeNull();

      answering();
      expect((await runNextJob()).error).toBeNull();
      expect(calls).toBe(2);
      expect((await coverage(page.id)).outcome).toBe('covered_populated');
      expect(await harborFacts()).toBe(1);
    });

    test('a stopping job worker cancels a long call in time to record it, hands the job back unattempted, and the page is extracted once more', async () => {
      const page = await queuedPage('notes/worker-stop');
      const worker = new MinionWorker(engine, { pollInterval: 20, concurrency: 1 });
      worker.register('facts-absorb', makeFactsAbsorbHandler(engine, { shutdownGraceMs: 50 }));
      __setChatTransportForTests((opts: ChatOpts) => new Promise((_, reject) => {
        calls++;
        opts.abortSignal!.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
        worker.requestShutdown();
      }));
      await withEnv({ GBRAIN_HOME: home }, () => worker.start());
      expect((await coverage(page.id)).last_error_code).toBe('shutdown_post_dispatch');
      const [job] = await engine.executeRaw<{ attempts_made: number; status: string }>('SELECT attempts_made, status FROM minion_jobs WHERE id = $1', [page.jobId]);
      expect(Number(job!.attempts_made)).toBe(0);
      expect(['waiting', 'delayed']).toContain(job!.status);
      answering();
      expect((await runNextJob()).error).toBeNull();
      expect(calls).toBe(2);
      expect((await coverage(page.id)).outcome).toBe('covered_populated');
    }, 40_000);

    test('a call that finishes while the worker is stopping is kept', async () => {
      const page = await queuedPage('notes/worker-stop-finishes');
      const stop = new AbortController();
      __setChatTransportForTests(async () => { calls++; stop.abort(new Error('shutdown')); return chatReply(); });
      expect((await runNextJob({ shutdown: stop.signal, graceMs: 5_000 })).error).toBeNull();
      expect(calls).toBe(1);
      expect((await coverage(page.id)).outcome).toBe('covered_populated');
    });

    test('a second shutdown during the retry holds the page instead of paying again', async () => {
      const page = await queuedPage('notes/shutdown-twice');
      await interruptedRun();
      await interruptedRun();
      expect((await coverage(page.id)).last_error_code).toBe('aborted_post_dispatch');
      expect((await coverage(page.id)).failure_budget_spent).toBe(2);
      answering();
      expect(String((await runNextJob()).error?.message)).toContain('facts_coverage_ambiguous_held');
      expect(calls).toBe(2);
    });

    test('a free deferral between two shutdowns does not allow a third paid call', async () => {
      const page = await queuedPage('notes/shutdown-defer-shutdown');
      await interruptedRun();
      const claimed = await claimAndReconcileFactsAttempt(engine, {
        pageId: page.id, sourceId: 'default', slug: page.slug, readRevision: page.revision, extractableHash: page.hash,
        policyHash: (await coverage(page.id)).policy_hash!, segmented: false, bodySha256: null, owner: 'w1',
      });
      if (claimed.action !== 'proceed') throw new Error(`expected proceed, got ${claimed.action}`);
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: page.id, pipeline: 'facts_backstop', readRevision: page.revision, attemptId: claimed.attemptId, outcome: 'deferred', errorCode: 'writer_lock_unavailable', retryDelayMs: 0,
      });
      await interruptedRun();
      expect((await coverage(page.id)).last_error_code).toBe('aborted_post_dispatch');
      answering();
      expect(String((await runNextJob()).error?.message)).toContain('facts_coverage_ambiguous_held');
      expect(calls).toBe(2);
    });

    test('marking the same content again keeps the used retry; a content edit gives a new one', async () => {
      const page = await queuedPage('notes/shutdown-remark');
      await interruptedRun();
      await interruptedRun();
      const used = async () => (await coverage(page.id)).write_policy?.shutdown_retry_used;
      expect(await used()).toBe(true);
      const mark = async (body: string) => {
        const revision = randomUUID();
        await engine.executeRaw('UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid WHERE id = $1', [page.id, body, revision]);
        await markFactsPending(engine, {
          pageId: page.id, revision, compiledTruth: body, policyHash: (await coverage(page.id)).policy_hash!,
          writePolicy: { origin_kind: 'mcp:put_page', notability_filter: 'all', visibility: 'private', remote_write: false },
        });
      };
      await mark(BODY);
      expect(await used()).toBe(true);
      await mark(`${BODY} Bob Example joined the project.`);
      expect(await used()).toBeUndefined();
    });

    test('a shutdown retry survives a failed re-queue', async () => {
      const page = await queuedPage('notes/shutdown-requeue-fails');
      await interruptedRun();
      const due = () => engine.executeRaw("UPDATE page_extraction_state SET next_retry_at = now() - interval '1 minute' WHERE page_id = $1", [page.id]);
      await engine.executeRaw('DELETE FROM minion_jobs');
      await due();
      const add = spyOn(MinionQueue.prototype, 'add').mockRejectedValue(new Error('queue unavailable'));
      try {
        expect((await reconcileDueFactsPages(engine)).errors).toBe(1);
      } finally {
        add.mockRestore();
      }
      await due();
      expect((await reconcileDueFactsPages(engine)).enqueued).toBe(1);
      answering();
      expect((await runNextJob()).error).toBeNull();
      expect(calls).toBe(2);
      expect((await coverage(page.id)).outcome).toBe('covered_populated');
    });

    test('new content, and an operator retry, each get their own shutdown retry', async () => {
      const page = await queuedPage('notes/shutdown-retry-reset');
      await interruptedRun();
      answering();
      expect((await runNextJob()).error).toBeNull();
      expect((await coverage(page.id)).write_policy?.shutdown_retry_used).toBeUndefined();

      const held = await queuedPage('notes/shutdown-retry-operator');
      await interruptedRun();
      await interruptedRun();
      await runNextJob();
      expect((await coverage(held.id)).outcome).toBe('ambiguous_held');
      expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: held.id, sourceId: 'default', expectedRevision: held.revision, mode: 'all' })).toBeTruthy();
      expect((await coverage(held.id)).write_policy?.shutdown_retry_used).toBeUndefined();
    });

    test('a kill during the retry call holds; a kill before it was sent retries for free', async () => {
      const claim = (page: { id: number; slug: string; revision: string; hash: string }, owner: string) => claimAndReconcileFactsAttempt(engine, {
        pageId: page.id, sourceId: 'default', slug: page.slug, readRevision: page.revision, extractableHash: page.hash,
        policyHash: POLICY, segmented: false, bodySha256: null, owner,
      });
      const killed = (id: number) => engine.executeRaw("UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '1 minute' WHERE page_id = $1", [id]);
      const page = await queuedPage('notes/kill-mid-retry');
      await interruptedRun();
      const beforeSend = await claim(page, 'w1');
      expect(beforeSend.action).toBe('proceed');
      await killed(page.id);
      const again = await claim(page, 'w2');
      expect(again.action).toBe('proceed');
      expect((await coverage(page.id)).failure_budget_spent).toBe(1);
      if (again.action !== 'proceed') throw new Error('expected proceed');
      expect(await markDerivedDispatchedSql(engine, page.id, again.attemptId)).toBe(true);
      await killed(page.id);
      expect((await claim(page, 'w3')).action).toBe('held_ambiguous');
    });

    test('a shutdown abort whose remote batch may still apply is never retried', async () => {
      const page = await queuedPage('notes/shutdown-remote-batch');
      await interruptedRun();
      await engine.executeRaw("UPDATE page_extraction_state SET provider_batch_ref = 'batch-gone' WHERE page_id = $1", [page.id]);
      answering();
      expect(String((await runNextJob()).error?.message)).toContain('facts_coverage_ambiguous_held');
      expect(calls).toBe(1);
    });

    if (backend === 'pglite') {
      test('a drain stopped while it claims a job hands it back without a model call', async () => {
        await queuedPage('notes/drain-stop-at-claim');
        const stop = new AbortController();
        const claim = MinionQueue.prototype.claim;
        const spy = spyOn(MinionQueue.prototype, 'claim').mockImplementation(async function (this: MinionQueue, ...args: Parameters<typeof claim>) {
          const job = await claim.apply(this, args);
          stop.abort(new Error('shutdown'));
          return job;
        });
        try {
          const run = await runFactsDrain(engine, { owner: 'serve', signal: stop.signal, log: () => {}, yieldMs: 0 });
          expect([run.outcome, run.completed, run.deferred]).toEqual(['aborted', 0, 1]);
        } finally {
          spy.mockRestore();
        }
        expect(calls).toBe(0);
        expect((await jobs()).map(j => j.status)).not.toContain('active');
      });

      test('a drain that loses its job lock mid-call is not our own shutdown: no extra paid retry', async () => {
        const page = await queuedPage('notes/drain-lock-lost');
        __setChatTransportForTests((opts: ChatOpts) => new Promise((_, reject) => {
          calls++;
          opts.abortSignal!.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')), { once: true });
        }));
        const renew = spyOn(MinionQueue.prototype, 'renewLock').mockResolvedValue(false);
        const real = globalThis.setInterval;
        const interval = spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, ms?: number) => real(fn, Math.min(ms ?? 0, 50))) as never);
        try {
          await runFactsDrain(engine, { owner: 'serve', log: () => {}, yieldMs: 0 });
        } finally {
          interval.mockRestore();
          renew.mockRestore();
        }
        expect(calls).toBe(1);
        expect((await coverage(page.id)).last_error_code).toBe('aborted_post_dispatch');
      }, 30_000);

      test('serve shutdown during a drain run: the next drain extracts the page without a manual jobs retry', async () => {
        const page = await queuedPage('notes/drain-stop');
        const stop = new AbortController();
        interruptedBy(stop);
        const first = await runFactsDrain(engine, { owner: 'serve', signal: stop.signal, log: () => {} });
        expect(first.outcome).toBe('aborted');
        answering();
        const second = await runFactsDrain(engine, { owner: 'serve', log: () => {}, yieldMs: 0 });
        expect([second.outcome, second.completed, second.failed]).toEqual(['drained', 1, 0]);
        expect(calls).toBe(2);
        expect((await coverage(page.id)).outcome).toBe('covered_populated');
      });
    }

    test('a wrapped AbortError after dispatch keeps the dispatch stamp and spends failure budget', async () => {
      const page = await queuedPage('notes/wrapped-abort');
      __setChatTransportForTests(async () => {
        calls++;
        throw new Error('fetch failed', { cause: new DOMException('aborted', 'AbortError') });
      });
      expect((await runNextJob()).error).not.toBeNull();
      const row = await coverage(page.id);
      expect([row.outcome, row.last_error_code, row.failure_budget_spent]).toEqual(['failed', 'aborted_post_dispatch', 1]);
      expect(row.dispatched_at).not.toBeNull();
      const [logged] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM ingest_log WHERE source_ref = $1", [page.slug]);
      expect(Number(logged!.n)).toBeGreaterThan(0);
    });

    test('a terminal skip keeps write authority while the managed completion is still running, then settles from it', async () => {
      const page = await insertPage('notes/in-progress-authority');
      const requestId = randomUUID();
      await markFactsPending(engine, {
        pageId: page.id, revision: page.revision, compiledTruth: BODY, policyHash: POLICY, authorityRequestId: requestId,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: page.revision },
      });
      const claim = await claimDerivedCoverageLeaseSql(engine, { pageId: page.id, readRevision: page.revision, extractableHash: page.hash, policyHash: POLICY, owner: 'w1' });
      if (!claim.claimed) throw new Error('expected claim');
      expect(await markDerivedDispatchedSql(engine, page.id, claim.attemptId)).toBe(true);
      const due = () => engine.executeRaw(`UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '1 minute',
        next_retry_at = now() - interval '1 minute' WHERE page_id = $1`, [page.id]);
      await due();
      await seedCompletion({ page, revision: page.revision, state: 'queued', originalRequestId: requestId });
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');

      expect((await reconcileDueFactsPages(engine)).skippedPolicy).toBe(1);
      const parked = await coverage(page.id);
      expect(parked.outcome).toBe('uncertain_reconciling');
      expect(parked.authority_request_id).toBe(requestId);
      expect(parked.write_policy?.authority_revision).toBe(page.revision);

      await engine.executeRaw(`UPDATE persistence_requests SET state = 'committed', completed_at = now(), outcome = '{"status":"completed","entity_requests":1}'::jsonb
        WHERE slug = '__managed_facts_complete__'`);
      await due();
      await reconcileDueFactsPages(engine);
      expect((await coverage(page.id)).outcome).toBe('covered_populated');
    });

    test('an explicit extract_facts completion only settles the revision it extracted', async () => {
      const page = await insertPage('notes/explicit-revision');
      const older = randomUUID();
      await seedCompletion({ page, revision: older, state: 'committed' });
      const probe = (readRevision: string) => probeCutCFactsReceiptsSql(engine, {
        pageId: page.id, sourceId: 'default', slug: page.slug, readRevision, dispatchedAt: new Date(0).toISOString(), segmented: false,
      });
      expect((await probe(page.revision)).landed).toBe(false);
      expect((await probe(older)).landed).toBe(true);
    });

    test('a receipt under the job request id settles a row that carries an earlier request id', async () => {
      const page = await insertPage('notes/two-request-ids');
      const rowRequest = randomUUID();
      const jobRequest = randomUUID();
      await markFactsPending(engine, {
        pageId: page.id, revision: page.revision, compiledTruth: BODY, policyHash: POLICY, authorityRequestId: rowRequest,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: page.revision },
      });
      const first = await claimDerivedCoverageLeaseSql(engine, { pageId: page.id, readRevision: page.revision, extractableHash: page.hash, policyHash: POLICY, owner: 'w1' });
      if (!first.claimed) throw new Error('expected claim');
      expect(await markDerivedDispatchedSql(engine, page.id, first.attemptId)).toBe(true);
      await engine.executeRaw("UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '1 minute' WHERE page_id = $1", [page.id]);
      await seedCompletion({ page, revision: page.revision, state: 'committed', originalRequestId: jobRequest });
      expect((await claimAndReconcileFactsAttempt(engine, {
        pageId: page.id, sourceId: 'default', slug: page.slug, readRevision: page.revision, extractableHash: page.hash, policyHash: POLICY,
        segmented: false, bodySha256: null, owner: 'w2', authorityRequestId: jobRequest,
      })).action).toBe('settled_from_receipt');
    });

    describe('jobs retry after a non-body write moved the revision', () => {
      const moveRevision = async (page: { id: number; hash: string }) => {
        const revision = randomUUID();
        await engine.executeRaw('UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2', [revision, page.id]);
        expect(await advanceCoveredRevisionOnNonBodyWriteSql(engine, { pageId: page.id, readRevision: revision, extractableHash: page.hash })).toBe(true);
        return revision;
      };
      const failClaim = async (page: { id: number; hash: string }, readRevision: string) => {
        const claim = await claimDerivedCoverageLeaseSql(engine, { pageId: page.id, readRevision, extractableHash: page.hash, policyHash: POLICY, owner: 'job:1' });
        if (!claim.claimed) throw new Error(`expected claim, got ${claim.reason}`);
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: page.id, readRevision, attemptId: claim.attemptId, outcome: 'budget_exhausted', policyHash: POLICY, errorCode: 'provider_error', budgetDelta: 5,
        });
      };
      const retry = (page: { id: number }, expectedRevision: string) => resetHeldDerivedCoverageForRetrySql(engine, { pageId: page.id, sourceId: 'default', expectedRevision, mode: 'all' });

      test('before the first attempt', async () => {
        const page = await queuedPage('notes/moved-before-claim');
        const rev2 = await moveRevision(page);
        await failClaim(page, rev2);
        expect(await retry(page, page.revision)).toBe(1);
      });

      test('while held, when the first retry fails again', async () => {
        const page = await queuedPage('notes/moved-while-held');
        await failClaim(page, page.revision);
        const rev2 = await moveRevision(page);
        expect(await retry(page, page.revision)).toBe(1);
        await failClaim(page, rev2);
        expect(await retry(page, page.revision)).toBe(1);
      });

      test('a body edit still leaves the old job behind', async () => {
        const page = await queuedPage('notes/body-edit');
        await failClaim(page, page.revision);
        const rev2 = randomUUID();
        await engine.executeRaw('UPDATE pages SET knowledge_revision = $1::uuid, compiled_truth = $2 WHERE id = $3', [rev2, `${BODY} Bob Example joined.`, page.id]);
        await failClaim({ id: page.id, hash: computeExtractableContentHash(`${BODY} Bob Example joined.`) }, rev2);
        expect(await retry(page, page.revision)).toBe(0);
        expect((await coverage(page.id)).outcome).toBe('budget_exhausted');
      });
    });
  });
}
