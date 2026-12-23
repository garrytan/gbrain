/**
 * #13122: facts owed by a sync or connector run must survive the long-lived process that ran it (PGLite + PostgreSQL 16).
 *
 * - a sync inside serve, MCP sync_brain (remote) and a connector publish leave one durable facts-absorb job and make no model call themselves
 * - with nothing to run that job (no worker on Postgres, the drain off on PGLite), the process extracts itself, outside the sync's checkout lock
 * - a facts-absorb call our own shutdown interrupts is retried once, budget-counted; a second interruption or an unexplained crash is held
 * - a wrapped AbortError after dispatch counts as an aborted paid call, not a free deferral
 * - text nobody offered for extraction is never sent, whatever older job for the page is still waiting
 * - closing serve always leaves time to close the database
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
  claimDerivedCoverageLeaseSql,
  markDerivedDispatchedSql,
  readDerivedCoverageRowSql,
  recordDerivedCoverageOutcomeSql,
  resetHeldDerivedCoverageForRetrySql,
} from '../src/core/engine-sql/derived-coverage.ts';
import {
  claimAndReconcileFactsAttempt,
  computeExtractableContentHash,
  computeFactsPolicyHash,
  markFactsPending,
  markUnmanagedInProcessFactsPending,
  reconcileDueFactsPages,
  resetHeldDerivedCoverageForJobRetry,
} from '../src/core/facts/durable-coverage.ts';
import { __resetShortLivedCliForTests } from '../src/core/facts/cli-process-mode.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { retireFactsFromPage } from '../src/core/facts/retire.ts';
import { startFactsDrainScheduler } from '../src/core/facts/drain-scheduler.ts';
import { getFactsQueue, __resetFactsQueueForTests } from '../src/core/facts/queue.ts';
import { runFactsDrain, __resetFactsDrainNoticesForTests } from '../src/core/facts/drain.ts';
import { renderLinksFence, replaceOrInsertLinksFence } from '../src/core/links-fence.ts';
import { runPhaseFactsDrain } from '../src/core/cycle/facts-drain.ts';
import { OwnerShutdown } from '../src/core/abort-signals.ts';
import { buildJobContext } from '../src/core/minions/job-context.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { JobDeferredError } from '../src/core/minions/errors.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { runChildJobEntry } from '../src/core/minions/run-child.ts';
import { workerShutdownMarker } from '../src/core/minions/job-isolation.ts';
import { registerWorker } from '../src/core/minions/worker-registry.ts';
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
        controller.abort(new OwnerShutdown('shutdown'));
        throw new DOMException('The operation was aborted.', 'AbortError');
      });
    }
    const interruptedRun = async () => {
      const stop = new AbortController();
      interruptedBy(stop);
      return runNextJob({ signal: stop.signal, shutdown: stop.signal });
    };
    const answering = () => __setChatTransportForTests(async () => { calls++; return chatReply(); });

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

    test('text saved without extraction is never sent, also when the earlier job for the page is waiting, lost or dead', async () => {
      const page = await insertPage('meetings/no-extract-example');
      await underDefault('world', () => publish(page.slug));
      await engine.executeRaw('UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid WHERE id = $1', [page.id, `${BODY} Alice Example will ship the harbor report by Friday.`, randomUUID()]);
      await publish(page.slug, { noExtract: true });
      expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' });
      expect(calls).toBe(0);
      for (const loss of ["DELETE FROM minion_jobs", "UPDATE minion_jobs SET status = 'dead'"]) {
        await publish(page.slug);
        await engine.executeRaw('UPDATE pages SET compiled_truth = compiled_truth || $2, knowledge_revision = $3::uuid WHERE id = $1', [page.id, ' Saved without extraction.', randomUUID()]);
        await engine.executeRaw(loss);
        expect(await reconcileDueFactsPages(engine)).toMatchObject({ enqueued: 0, skippedPolicy: 1, errors: 0 });
        expect((await coverage(page.id)).outcome).toBe('skipped_policy');
        expect((await reconcileDueFactsPages(engine)).scanned).toBe(0);
      }
      expect(calls).toBe(0);
      await publish(page.slug);
      expect((await runNextJob()).error).toBeNull();
      expect(calls).toBe(1);
    });

    const saveUnoffered = (pageId: number) => engine.executeRaw(
      'UPDATE pages SET compiled_truth = compiled_truth || $2, knowledge_revision = $3::uuid WHERE id = $1', [pageId, ' Alice Example will ship the harbor report by Friday.', randomUUID()]);

    test('older jobs still waiting when reconciliation settles unoffered text never send it, under either visibility', async () => {
      const page = await insertPage('meetings/unoffered-waiting-example');
      await underDefault('world', () => publish(page.slug));
      await publish(page.slug);
      expect((await jobs()).map(j => j.data.visibility)).toEqual(['world', 'private']);
      await saveUnoffered(page.id);
      expect(await reconcileDueFactsPages(engine)).toMatchObject({ enqueued: 0, skippedPolicy: 1, errors: 0 });
      for (let i = 0; i < 2; i++) expect((await runNextJob()).error).toBeNull();
      expect([calls, await visibilities()]).toEqual([0, []]);
      expect((await coverage(page.id)).outcome).toBe('skipped_policy');
    });

    test('a waiting job does not send a second unoffered edit made after the first was settled', async () => {
      const page = await insertPage('meetings/unoffered-twice-example');
      await publish(page.slug);
      await saveUnoffered(page.id);
      expect((await reconcileDueFactsPages(engine)).skippedPolicy).toBe(1);
      await saveUnoffered(page.id);
      expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' });
      expect(calls).toBe(0);
      await publish(page.slug);
      expect((await runNextJob()).error).toBeNull();
      expect(calls).toBe(1);
    });

    const olderJob = (slug: string, visibility: 'world' | 'private', notabilityFilter = 'high-only') => new MinionQueue(engine).add('facts-absorb',
      { slug, sourceId: 'default', source: 'sync:import', sessionId: `sync:${slug}`, notabilityFilter, visibility });

    test('a job that does not say which text it was queued for extracts the page as it is now, whatever fact filter it names, but not once that text was set aside', async () => {
      const page = await insertPage('meetings/older-version-example');
      await publish(page.slug);
      expect((await runNextJob()).error).toBeNull();
      await saveUnoffered(page.id);
      await olderJob(page.slug, 'private', 'all');
      expect((await runNextJob()).result).not.toHaveProperty('skipped');
      expect(calls).toBe(2);
      const { knowledge_revision: revision } = (await engine.executeRaw<{ knowledge_revision: string }>('SELECT knowledge_revision::text FROM pages WHERE id = $1', [page.id]))[0]!;
      expect(await coverage(page.id)).toMatchObject({ outcome: 'covered_populated', covered_revision: revision, write_policy: { notability_filter: 'all' } });
      await olderJob(page.slug, 'private', 'all');
      expect((await runNextJob()).result).toMatchObject({ skipped: 'already_covered' });
      await publish(page.slug);
      await saveUnoffered(page.id);
      await engine.executeRaw("DELETE FROM minion_jobs WHERE status = 'waiting'");
      await engine.executeRaw("UPDATE page_extraction_state SET outcome = 'pending', first_pending_at = now() - interval '1 hour' WHERE page_id = $1", [page.id]);
      expect((await reconcileDueFactsPages(engine)).skippedPolicy).toBe(1);
      await olderJob(page.slug, 'private');
      expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' });
      // A tag edit moves the revision, not the text that was set aside.
      await engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1', [page.id, randomUUID()]);
      await olderJob(page.slug, 'world');
      await underDefault('world', async () => expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' }));
      expect([calls, await visibilities()]).toEqual([2, [{ visibility: 'private' }]]);
    });

    // The row migration v358 leaves for a page extracted before it: covered, with no offer recorded.
    const markedByUpgrade = (page: { id: number; revision: string }) => engine.executeRaw(
      `INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version, covered_revision, outcome) VALUES ($1, 'facts_backstop', 1, $2, 'covered_populated')`, [page.id, page.revision]);

    test('a page an upgrade marked as already extracted still gets the facts of an edit queued by an older gbrain', async () => {
      const page = await insertPage('meetings/seeded-example');
      await markedByUpgrade(page);
      await olderJob(page.slug, 'private');
      expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' });
      expect(calls).toBe(0);
      await saveUnoffered(page.id);
      await olderJob(page.slug, 'private');
      expect((await runNextJob()).result).not.toHaveProperty('skipped');
      expect([calls, await harborFacts()]).toEqual([1, 1]);
    });

    test('an edit queued by an older gbrain is not paid for again when the process is killed during the call and reconciliation re-queues the page', async () => {
      const page = await insertPage('meetings/older-killed-example');
      await markedByUpgrade(page);
      await saveUnoffered(page.id);
      await olderJob(page.slug, 'private');
      const queue = new MinionQueue(engine);
      const job = (await queue.claim(randomUUID(), 60_000, 'default', ['facts-absorb']))!;
      let answer: () => void = () => {};
      const sent = new Promise<void>(resolve => __setChatTransportForTests(() => { calls++; resolve(); return new Promise(reply => { answer = () => reply(chatReply()); }); }));
      const live = new AbortController().signal;
      const abandoned = withEnv({ GBRAIN_HOME: home }, () => makeFactsAbsorbHandler(engine)(buildJobContext(engine, queue, job, job.lock_token!, live, live))).catch(() => undefined);
      await sent;
      const midCall = await coverage(page.id);
      expect(midCall.dispatched_at).not.toBeNull();
      const [{ row }] = await engine.executeRaw<{ row: string }>('SELECT to_jsonb(s)::text AS row FROM page_extraction_state s WHERE page_id = $1', [page.id]) as [{ row: string }];
      expect(midCall.write_policy).toMatchObject({ origin_kind: 'sync:import', session_key: `sync:${page.slug}` });
      answer();
      await abandoned;
      // What a kill at that moment leaves behind: the row as it was mid-call, its lease expired, and no facts.
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw('DELETE FROM ingest_log');
      await engine.executeRaw('DELETE FROM minion_jobs');
      await engine.executeRaw('DELETE FROM page_extraction_state');
      await engine.executeRaw('INSERT INTO page_extraction_state SELECT * FROM jsonb_populate_record(NULL::page_extraction_state, $1::text::jsonb)', [row]);
      await engine.executeRaw("UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '1 minute', first_pending_at = now() - interval '1 hour'");
      answering();
      expect((await reconcileDueFactsPages(engine)).enqueued).toBe(1);
      expect(await runNextJob()).toMatchObject({ error: { message: expect.stringContaining('held') } });
      expect([calls, (await coverage(page.id)).outcome]).toEqual([1, 'ambiguous_held']);
    });

    for (const shape of ['plain text', 'text above a managed Links fence'] as const) test(`a tag edit on a page an upgrade marked as already extracted does not pay for its text again (${shape})`, async () => {
      const page = await insertPage('meetings/seeded-tagged-example');
      if (shape !== 'plain text') await engine.executeRaw('UPDATE pages SET compiled_truth = $2 WHERE id = $1', [page.id, replaceOrInsertLinksFence(BODY, renderLinksFence([{ to: 'companies/acme-example', type: 'works_at', source: 'manual', context: '' }]))]);
      await markedByUpgrade(page);
      // The watermark is why the migration marked it.
      await engine.executeRaw(
        `UPDATE page_extraction_state s SET watermark_bytes = octet_length(convert_to(p.compiled_truth, 'UTF8')), watermark_sha256 = encode(sha256(convert_to(p.compiled_truth, 'UTF8')), 'hex')
           FROM pages p WHERE p.id = s.page_id AND p.id = $1`, [page.id]);
      const tagEdit = () => engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1', [page.id, randomUUID()]);
      await tagEdit();
      await olderJob(page.slug, 'private');
      expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' });
      expect(calls).toBe(0);
      await saveUnoffered(page.id);
      await olderJob(page.slug, 'private');
      expect((await runNextJob()).result).not.toHaveProperty('skipped');
      expect([calls, await harborFacts()]).toEqual([1, 1]);
    });

    const underOtherOrigin = (slug: string) => new MinionQueue(engine).add('facts-absorb', { slug, sourceId: 'default', source: 'mcp:put_page', notabilityFilter: 'high-only', visibility: 'private' });

    for (const [left, held] of [['an interrupted call', 'ambiguous_held'], ['a page held after an unexplained drop', 'ambiguous_held'], ['a page whose failure budget is spent', 'budget_exhausted']] as const) {
      test(`${left} is not paid for again by a job or an offer for the same text from another origin`, async () => {
        const page = await insertPage('meetings/two-origins-example');
        await publish(page.slug);
        expect((await runNextJob()).error).toBeNull();
        expect(calls).toBe(1);
        await engine.executeRaw('DELETE FROM facts');
        await engine.executeRaw('DELETE FROM ingest_log');
        await engine.executeRaw('DELETE FROM minion_jobs');
        await engine.executeRaw(
          `UPDATE page_extraction_state SET covered_revision = NULL, covered_extractable_hash = NULL, watermark_sha256 = NULL, watermark_bytes = NULL, outcome = $2,
                  last_attempted_revision = $3::uuid, dispatched_at = now() - interval '1 hour', failure_budget_spent = 1, first_pending_at = now() - interval '1 hour'
            WHERE page_id = $1`, [page.id, left === 'an interrupted call' ? 'pending' : held, page.revision]);
        await underOtherOrigin(page.slug);
        expect(await runNextJob()).toMatchObject({ error: { message: expect.stringContaining('held') } });
        expect([calls, (await coverage(page.id)).outcome]).toEqual([1, held]);

        await engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1', [page.id, randomUUID()]);
        await markUnmanagedInProcessFactsPending(engine, {
          slug: page.slug, sourceId: 'default', compiledTruth: BODY, source: 'mcp:put_page', notabilityFilter: 'high-only', visibility: 'private', remote: false, sessionId: null,
          policyHash: computeFactsPolicyHash({ notabilityFilter: 'high-only', visibility: 'private', originKind: 'mcp:put_page' }),
        });
        expect((await coverage(page.id)).outcome).toBe(held);
        await publish(page.slug);
        while ((await jobs()).some(job => job.status === 'waiting')) await runNextJob();
        expect([calls, (await coverage(page.id)).outcome]).toEqual([1, held]);
      });
    }

    test('text one origin already had extracted is not paid for again when another offers it, but a new visibility is', async () => {
      const page = await insertPage('meetings/two-origins-covered-example');
      await publish(page.slug);
      expect((await runNextJob()).error).toBeNull();
      await underOtherOrigin(page.slug);
      expect((await runNextJob()).result).toMatchObject({ skipped: 'already_covered' });
      expect(calls).toBe(1);
      await engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1', [page.id, randomUUID()]);
      await underDefault('world', () => publish(page.slug));
      expect((await runNextJob()).result).not.toHaveProperty('skipped');
      expect(calls).toBe(2);
    });

    test('an older world job saved as private still lands on its next attempt when the first one fails', async () => {
      const page = await insertPage('meetings/older-retried-example');
      await underDefault('world', () => publish(page.slug));
      expect((await runNextJob()).error).toBeNull();
      await engine.executeRaw('DELETE FROM facts');
      await saveUnoffered(page.id);
      await olderJob(page.slug, 'world');
      __setChatTransportForTests(async () => { calls++; throw new Error('provider unavailable'); });
      expect((await runNextJob()).error).not.toBeNull();
      answering();
      await engine.executeRaw("UPDATE minion_jobs SET status = 'waiting' WHERE status <> 'completed'");
      expect((await runNextJob()).result).not.toHaveProperty('skipped');
      expect(await visibilities()).toEqual([{ visibility: 'private' }]);
    });

    test('a world job for a page an upgrade marked as extracted saves its next edit as private, because its last visibility is unknown', async () => {
      const page = await insertPage('meetings/seeded-world-example');
      await markedByUpgrade(page);
      await saveUnoffered(page.id);
      await olderJob(page.slug, 'world');
      await underDefault('world', async () => expect((await runNextJob()).result).not.toHaveProperty('skipped'));
      expect(await visibilities()).toEqual([{ visibility: 'private' }]);
    });

    for (const [narrowed, offeredAs, now] of [['the brain default became private', 'world', 'private'], ['the page was last offered as private', 'private', 'world']] as const) {
      test(`a world job that names no text saves newer text as private after ${narrowed}`, async () => {
        const page = await insertPage('meetings/older-world-example');
        await underDefault(offeredAs, () => publish(page.slug));
        expect((await runNextJob()).error).toBeNull();
        await engine.executeRaw('DELETE FROM facts');
        await saveUnoffered(page.id);
        await olderJob(page.slug, 'world');
        await underDefault(now, async () => expect((await runNextJob()).result).not.toHaveProperty('skipped'));
        expect([calls, await visibilities()]).toEqual([2, [{ visibility: 'private' }]]);
      });
    }

    test('a world job that names no text stays world when nothing made its page private', async () => {
      const page = await insertPage('meetings/older-world-default-example');
      await saveUnoffered(page.id);
      await olderJob(page.slug, 'world');
      await underDefault('world', async () => expect((await runNextJob()).result).not.toHaveProperty('skipped'));
      expect(await visibilities()).toEqual([{ visibility: 'world' }]);
    });

    for (const restored of ['the same text', 'newer text saved without extraction'] as const) {
      test(`a page deleted while its job was being queued, then restored with ${restored}, ${restored === 'the same text' ? 'is extracted' : 'is not sent'}`, async () => {
        const page = await insertPage('meetings/deleted-while-queuing-example');
        await engine.executeRaw('UPDATE pages SET deleted_at = now() WHERE id = $1', [page.id]);
        await withEnv({ GBRAIN_HOME: home }, () => runFactsBackstop(
          { slug: page.slug, type: 'note', compiled_truth: BODY, frontmatter: {} },
          { engine, sourceId: 'default', source: 'sync:import', sessionId: null, mode: 'queue', durable: true } as never));
        expect((await jobs()).map(j => [j.data.revision, j.data.offered_text])).toEqual([[undefined, page.hash]]);
        await engine.executeRaw('UPDATE pages SET deleted_at = NULL WHERE id = $1', [page.id]);
        if (restored !== 'the same text') await saveUnoffered(page.id);
        const { result } = await runNextJob();
        if (restored === 'the same text') expect(result).not.toHaveProperty('skipped');
        else expect(result).toMatchObject({ skipped: 'superseded' });
        expect(calls).toBe(restored === 'the same text' ? 1 : 0);
      });
    }

    for (const parked of ['ambiguous_held', 'uncertain_reconciling'] as const) {
      test(`text nobody offered is not sent after reconciliation parked an interrupted page as ${parked}`, async () => {
        const page = await insertPage('meetings/parked-example');
        await underDefault('world', () => publish(page.slug));
        await engine.executeRaw("UPDATE minion_jobs SET status = 'paused'");
        await saveUnoffered(page.id);
        await publish(page.slug);
        await interruptedRun();
        await engine.executeRaw("DELETE FROM minion_jobs WHERE status <> 'paused'");
        const optOut = (value: string) => engine.executeRaw('UPDATE pages SET frontmatter = $2::text::jsonb WHERE id = $1', [page.id, value]);
        const due = () => engine.executeRaw("UPDATE page_extraction_state SET next_retry_at = now() - interval '1 minute' WHERE page_id = $1", [page.id]);
        const { last_attempted_revision: attempted } = await coverage(page.id);
        await optOut('{"facts_backstop": false}');
        await engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1', [page.id, attempted]);
        await due();
        expect(await reconcileDueFactsPages(engine)).toMatchObject({ enqueued: 0, skippedPolicy: 1, errors: 0 });
        expect(await coverage(page.id)).toMatchObject({ outcome: 'ambiguous_held', write_policy: null, last_error_code: 'skipped_cut_c_opted_out' });
        expect(await resetHeldDerivedCoverageForJobRetry(engine, { id: 1, data: { page_id: page.id, sourceId: 'default', revision: attempted } })).toBe(0);
        // The other parked state: a remote batch that was still running when the page was skipped.
        if (parked === 'uncertain_reconciling') {
          await engine.executeRaw("UPDATE page_extraction_state SET outcome = $2, last_error_code = 'skipped_cut_c_in_progress_opted_out' WHERE page_id = $1", [page.id, parked]);
        }
        await optOut('{}');
        await saveUnoffered(page.id);
        answering();
        await engine.executeRaw("UPDATE minion_jobs SET status = 'waiting'");
        expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' });
        await olderJob(page.slug, 'world');
        await underDefault('world', async () => expect((await runNextJob()).result).toMatchObject({ skipped: 'superseded' }));
        expect((await coverage(page.id)).outcome).toBe(parked);
        await due();
        expect((await reconcileDueFactsPages(engine)).enqueued).toBe(0);
        expect([calls, await visibilities()]).toEqual([1, []]);
        await publish(page.slug);
        expect((await runNextJob()).error).toBeNull();
        expect([calls, await visibilities()]).toEqual([2, [{ visibility: 'private' }]]);
      });
    }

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

    const tagEdit = (pageId: number) => engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1', [pageId, randomUUID()]);

    for (const [before, queue] of [
      ['a page with a coverage row', queuedPage],
      ['a job from before the upgrade, without a coverage row', async (slug: string) => {
        const page = await queuedPage(slug);
        await engine.executeRaw('DELETE FROM page_extraction_state');
        return page;
      }],
    ] as const) test(`tag edits never buy unchanged text another paid call (${before})`, async () => {
      const page = await queue('notes/shutdown-tag-edit');
      await interruptedRun();
      await tagEdit(page.id);
      await interruptedRun();
      expect(calls).toBe(2);
      expect((await coverage(page.id)).last_error_code).toBe('aborted_post_dispatch');
      answering();
      for (let i = 0; i < 3; i++) {
        await tagEdit(page.id);
        expect(String((await runNextJob()).error?.message)).toContain('facts_coverage_ambiguous_held');
      }
      expect(calls).toBe(2);
      expect((await coverage(page.id)).failure_budget_spent).toBe(3);
    });

    test('closing serve closes the database in time when an extraction ignores its cancellation', async () => {
      const order: string[] = [];
      let release!: () => void;
      const stuck = new Promise<void>(resolve => { release = resolve; });
      getFactsQueue().enqueue(() => stuck, 'stuck');
      try {
        await finishHttpServe({ kind: engine.kind, disconnect: async () => { order.push('disconnect'); } } as unknown as BrainEngine,
          { exit: () => { order.push('exit'); }, log: () => {}, deadlineMs: 2_500 });
        expect(order).toEqual(['disconnect', 'exit']);
      } finally {
        release();
      }
    }, 20_000);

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
          stop.abort(new OwnerShutdown('shutdown'));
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

      for (const [what, reason, code] of [
        ['the owner stopping', new OwnerShutdown('autopilot shutdown'), 'shutdown_post_dispatch'],
        ['a lost cycle lock', new Error('cycle lock stolen'), 'aborted_post_dispatch'],
        ['a cancelled cycle', new Error('cancelled'), 'aborted_post_dispatch'],
      ] as const) test(`a dream cycle's drain tells ${what} apart: only a shutdown earns the retry`, async () => {
        const page = await queuedPage('notes/cycle-stop');
        const stop = new AbortController();
        __setChatTransportForTests(async () => {
          calls++;
          stop.abort(reason);
          throw new DOMException('The operation was aborted.', 'AbortError');
        });
        await runPhaseFactsDrain(engine, { dryRun: false, signal: stop.signal });
        expect(calls).toBe(1);
        expect((await coverage(page.id)).last_error_code).toBe(code);
      });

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

    describe('jobs retry', () => {
      const failClaim = async (page: { id: number; hash: string }, readRevision: string) => {
        const claim = await claimDerivedCoverageLeaseSql(engine, { pageId: page.id, readRevision, extractableHash: page.hash, policyHash: POLICY, owner: 'job:1' });
        if (!claim.claimed) throw new Error(`expected claim, got ${claim.reason}`);
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: page.id, readRevision, attemptId: claim.attemptId, outcome: 'budget_exhausted', policyHash: POLICY, errorCode: 'provider_error', budgetDelta: 5,
        });
      };
      const retry = (page: { id: number }, revision: string, mode: 'all' | 'transient_budget_only' = 'all') =>
        resetHeldDerivedCoverageForJobRetry(engine, { id: 1, data: { page_id: page.id, sourceId: 'default', revision } }, mode);
      const holdNext = async (pageId: number) => {
        await interruptedRun();
        await interruptedRun();
        answering();
        await runNextJob();
        expect((await coverage(pageId)).outcome).toBe('ambiguous_held');
      };
      const setAside = () => engine.executeRaw("UPDATE minion_jobs SET status = 'paused'");

      test('a job queued for an earlier text, or under an earlier visibility, never releases the hold on a newer one', async () => {
        const page = await insertPage('meetings/stale-retry-example');
        await publish(page.slug);
        await saveUnoffered(page.id);
        await underDefault('world', () => publish(page.slug));
        await setAside();
        await publish(page.slug);
        const [earlierText, earlierVisibility, current] = await jobs();
        await holdNext(page.id);
        const held = await coverage(page.id);
        const { revision: _revision, offered_text: _text, ...unnamed } = current!.data;
        for (const stale of [earlierText!, earlierVisibility!, { ...current!, data: unnamed }]) for (const mode of ['all', 'transient_budget_only'] as const) {
          expect(await resetHeldDerivedCoverageForJobRetry(engine, stale, mode)).toBe(0);
        }
        expect(await coverage(page.id)).toEqual(held);
        expect(await resetHeldDerivedCoverageForJobRetry(engine, current!)).toBe(1);
      });

      test('a job without a write request never releases a page one authorizes', async () => {
        const page = await insertPage('meetings/managed-retry-example');
        await publish(page.slug);
        const [job] = await jobs();
        await holdNext(page.id);
        await engine.executeRaw("UPDATE page_extraction_state SET write_policy = write_policy || jsonb_build_object('authority_revision', $2::text) WHERE page_id = $1", [page.id, page.revision]);
        const held = await coverage(page.id);
        expect(await resetHeldDerivedCoverageForJobRetry(engine, job!)).toBe(0);
        expect(await coverage(page.id)).toEqual(held);
      });

      test('a job queued after a tag edit releases a hold from before it', async () => {
        const page = await insertPage('meetings/later-job-example');
        await publish(page.slug);
        const [job] = await jobs();
        await holdNext(page.id);
        await tagEdit(page.id);
        const [live] = await engine.executeRaw<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM pages WHERE id = $1', [page.id]);
        expect((await coverage(page.id)).last_attempted_revision).not.toBe(live!.revision);
        expect(await resetHeldDerivedCoverageForJobRetry(engine, { ...job!, data: { ...job!.data, revision: live!.revision } })).toBe(1);
      });

      test('a job releases its text after several tag edits and offers of the same text', async () => {
        const page = await insertPage('meetings/tag-retry-example');
        await publish(page.slug);
        const [job] = await jobs();
        await holdNext(page.id);
        for (let i = 0; i < 2; i++) {
          await tagEdit(page.id);
          await publish(page.slug);
        }
        expect((await jobs()).length).toBe(1);
        expect((await coverage(page.id)).outcome).toBe('ambiguous_held');
        expect(await resetHeldDerivedCoverageForJobRetry(engine, job!)).toBe(1);
        await tagEdit(page.id);
        expect((await runNextJob()).error).toBeNull();
        expect(calls).toBe(3);
      });

      for (const mode of ['all', 'transient_budget_only'] as const) test(`releases a held page after tag edits, each time it is asked (${mode})`, async () => {
        const page = await queuedPage('notes/tag-edit-held');
        await failClaim(page, page.revision);
        for (let i = 0; i < 2; i++) {
          const revision = randomUUID();
          await engine.executeRaw('UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2', [revision, page.id]);
          expect(await claimDerivedCoverageLeaseSql(engine, {
            pageId: page.id, readRevision: revision, extractableHash: page.hash, policyHash: POLICY, owner: 'job:1', offer: { visibility: 'private', notabilityFilter: 'all', remoteWrite: false },
          })).toMatchObject({ claimed: false, reason: 'held_budget_exhausted' });
          expect(await retry(page, page.revision, mode)).toBe(1);
          if (i === 0) await failClaim(page, revision);
        }
        expect((await runNextJob()).error).toBeNull();
        expect(calls).toBe(1);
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
