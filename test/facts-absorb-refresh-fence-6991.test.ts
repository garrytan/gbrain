/**
 * GST-6991: a checkout refresh (`worktree_refreshing`) makes facts-absorb wait before its model call, as a busy writer does.
 *   - while a refresh holds the checkout the job defers: no attempt used, no paid call, then one extraction once it ends
 *   - a refresh that starts during the call costs that attempt and one repeated call; the next try waits for it to end
 *   - a retry that re-admits facts already paid for goes back in the queue while a refresh runs or when its page changed during the
 *     file check, and saves them only to the page they came from
 *   - a refresh during every call still stops at max_attempts
 *   - a job that did die on a refresh stays in doctor until it is retried, and `retry-dead` does not offer it
 *   - a refresh that never ends shows in doctor facts_extraction_health after an hour
 *   - a refresh that admission would let the write past does not hold the job
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { type OperationContext } from '../src/core/ops/contract.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { localHostId, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimPersistenceEffect } from '../src/core/persistence/effect-journal.ts';
import { dispatchFactsBackstopEffect } from '../src/core/persistence/effect-facts.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { JobDeferredError } from '../src/core/minions/errors.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { WRITE_DEFERRED_UNADMITTED } from '../src/core/facts/absorb-log.ts';
import { recoverStrandedFactsAbsorb } from '../src/core/facts/stranded-recovery.ts';
import { __resetFactsDrainNoticesForTests, runFactsDrain } from '../src/core/facts/drain.ts';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 };

for (const backend of testBackends()) {
  describe(`GST-6991 (${backend}): facts-absorb waits for a checkout refresh`, () => {
    let engine: BrainEngine;
    let closeEngine: () => Promise<void>;
    let chatCalls = 0;
    const EXTRACTED_CLAIM = 'Alice-example reviews quarterly roadmap memos.';

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = pg.engine;
        closeEngine = pg.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        closeEngine = () => pglite.disconnect();
      }
    }, 90_000);

    afterEach(async () => {
      installFaultHook(undefined);
      __resetFactsDrainNoticesForTests();
      await disposePersistenceConsumer(engine);
    });

    afterAll(async () => {
      __setChatTransportForTests(null);
      __setEmbedTransportForTests(null);
      resetGateway();
      installFaultHook(undefined);
      __resetFactsDrainNoticesForTests();
      await disposePersistenceConsumer(engine);
      await closeEngine();
    });

    interface Fixture {
      home: string;
      root: string;
      sourceId: string;
      ctx: OperationContext;
      job: { id: number; data: Record<string, unknown> };
    }

    async function withManagedFactsJob(name: string, run: (f: Fixture) => Promise<void>, body = 'Alice Example reviews quarterly roadmap memos and tracks engineering delivery milestones carefully. '.repeat(4)): Promise<void> {
      const home = mkdtempSync(join(tmpdir(), `gbrain-6991r-${backend}-`));
      const sourceId = `defer-${name}-${randomUUID().slice(0, 8)}`;
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          configureGateway({
            chat_model: 'anthropic:claude-sonnet-4-6',
            embedding_model: 'openai:text-embedding-3-large',
            embedding_dimensions: 1536,
            env: { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test' },
          });
          __setChatTransportForTests(async (): Promise<ChatResult> => {
            chatCalls++;
            return {
              text: JSON.stringify({
                facts: [
                  { fact: EXTRACTED_CLAIM, kind: 'fact', entity: 'people/alice-example', confidence: 0.9, notability: 'high' },
                ],
              }),
              blocks: [],
              stopReason: 'end',
              usage,
              model: 'anthropic:claude-sonnet-4-6',
              providerId: 'anthropic',
            };
          });
          __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
            embeddings: values.map(() => Array(1536).fill(0.01)),
          })) as never);

          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.setConfig('facts.extraction_enabled', 'true');
          const root = join(home, 'repo');
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
          await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A registered person.' } as never, { sourceId });
          mkdirSync(join(root, 'people'), { recursive: true });
          writeFileSync(join(root, 'people/alice-example.md'), serializePageToMarkdown((await engine.getPage('people/alice-example', { sourceId }))!, []));
          await registerLocalWriter(engine, 'cli');
          await claimWorktree(engine, sourceId, root);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

          const ctx = {
            engine,
            config: { engine: engine.kind },
            remote: false,
            sourceId,
            dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          } as unknown as OperationContext;
          const content = ['---', 'type: meeting', 'title: Quarterly review', '---', '', body].join('\n');
          await operationsByName.put_page.handler(ctx, { slug: 'meetings/quarterly', content, request_id: randomUUID(), wait_ms: 30_000 });
          await disposePersistenceConsumer(engine);
          await engine.executeRaw("UPDATE persistence_effects SET next_attempt_at=now()+interval '1 hour' WHERE kind<>'facts-backstop'");
          const effect = (await claimPersistenceEffect(engine, localHostId()))!;
          expect(effect.kind).toBe('facts-backstop');
          await dispatchFactsBackstopEffect(engine, effect, localHostId());
          const [job] = await engine.executeRaw<{ id: number; data: Record<string, unknown> }>(
            "SELECT id,data FROM minion_jobs WHERE name='facts-absorb' AND data->>'sourceId'=$1 ORDER BY id DESC LIMIT 1",
            [sourceId],
          );
          expect(job).toBeDefined();
          await engine.executeRaw('UPDATE minion_jobs SET backoff_delay=25, max_attempts=5 WHERE id=$1', [job.id]);
          chatCalls = 0;
          await run({ home, root, sourceId, ctx, job: { id: Number(job.id), data: job.data } });
        });
      } finally {
        installFaultHook(undefined);
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("DELETE FROM minion_jobs WHERE data->>'sourceId'=$1", [sourceId]).catch(() => {});
        await engine.executeRaw("DELETE FROM page_extraction_state WHERE page_id IN (SELECT id FROM pages WHERE source_id=$1)", [sourceId]).catch(() => {});
        await engine.executeRaw("DELETE FROM ingest_log WHERE source_type='facts:absorb' AND source_id=$1", [sourceId]).catch(() => {});
        rmSync(home, { recursive: true, force: true });
      }
    }

    function inlineJobContext(job: Fixture['job'], abortController = new AbortController()): MinionJobContext {
      return {
        id: job.id,
        name: 'facts-absorb',
        data: job.data,
        attempts_made: 0,
        idempotency_key: null,
        signal: abortController.signal,
        deadlineAtMs: null,
        shutdownSignal: abortController.signal,
        updateProgress: async () => {},
        updateTokens: async () => {},
        log: async () => {},
        isActive: async () => true,
        readInbox: async () => [],
      } as MinionJobContext;
    }

    async function readJob(jobId: number) {
      const [row] = await engine.executeRaw<{
        status: string;
        attempts_made: number;
        attempts_started: number;
        error_text: string | null;
        delay_until: Date | string | null;
        updated_at: Date | string | null;
        result: Record<string, unknown> | null;
      }>('SELECT status, attempts_made, attempts_started, error_text, delay_until, updated_at, result FROM minion_jobs WHERE id=$1', [jobId]);
      return row!;
    }

    async function waitUntil(pred: () => Promise<boolean>, ms: number): Promise<void> {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        if (await pred()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error(`waitUntil timed out after ${ms}ms`);
    }


    /** `importing`: `syncing` with its merge recorded, so saves go through while the import runs. */
    const refreshStarts = async (sourceId: string, state = 'syncing') => {
      const [r] = await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktree_refreshes (worktree_id,source_ids,principal_id,owner_epoch,topology_generation,state,old_head,target_head,upstream_ref,released_at)
        SELECT b.worktree_id, ARRAY[$1::text], gen_random_uuid(), w.owner_epoch, b.topology_generation, $2, repeat('a',40), repeat('b',40), 'origin/main', CASE WHEN $3::boolean THEN now() END
          FROM persistence_source_bindings b JOIN persistence_worktrees w ON w.id=b.worktree_id WHERE b.source_id=$1 RETURNING id::text`, [sourceId, state === 'importing' ? 'syncing' : state, state === 'importing']);
      return r!.id;
    };
    const refreshEnds = (id: string) => engine.executeRaw("UPDATE persistence_worktree_refreshes SET state='completed',completed_at=now() WHERE id=$1::uuid", [id]);
    const factCount = async (sourceId: string) => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM facts WHERE source_id=$1 AND expired_at IS NULL', [sourceId]))[0]!.n);
    const absorbLog = async (sourceId: string) => (await engine.executeRaw<{ summary: string }>("SELECT summary FROM ingest_log WHERE source_type='facts:absorb' AND source_id=$1 ORDER BY id", [sourceId])).map(r => r.summary);
    const ended = (r: { status: string }) => r.status === 'dead' || r.status === 'completed';
    const doctor = async (sourceId: string) => (await factsExtractionEntry.run({ engine, sourceIds: [sourceId], progress: { heartbeat() {} } } as unknown as DoctorContext) as Check[])[0]!;
    const reply = (): ChatResult => ({
      text: JSON.stringify({ facts: [{ fact: EXTRACTED_CLAIM, kind: 'fact', entity: 'people/alice-example', confidence: 0.9, notability: 'high' }] }),
      blocks: [], stopReason: 'end', usage, model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
    });

    /** Runs the real worker with every retry wait cut short; `whenDelayed` runs once before each retry becomes due. */
    async function drive(jobId: number, until: (r: Awaited<ReturnType<typeof readJob>>) => boolean, whenDelayed: () => Promise<unknown> = async () => {}) {
      const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 25, stalledInterval: 5_000 });
      worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
      const running = worker.start();
      let madeDue = -1;
      try {
        await waitUntil(async () => {
          const r = await readJob(jobId);
          if (until(r)) return true;
          if (r.status === 'delayed' && r.attempts_started !== madeDue) {
            madeDue = r.attempts_started;
            await whenDelayed();
            await engine.executeRaw("UPDATE minion_jobs SET delay_until=now()-interval '1 second' WHERE id=$1 AND status='delayed'", [jobId]);
          }
          return false;
        }, 30_000);
        return await readJob(jobId);
      } finally { worker.stop(); await running; }
    }
    const heldFor = (tries: number) => (r: { status: string; attempts_started: number }) => ended(r) || (r.attempts_started >= tries && r.status === 'delayed');

    for (const state of ['draining', 'fenced', 'merged', 'syncing', 'importing', 'recovery_required']) {
      test(`a refresh in ${state} defers more than five times with no attempt and no paid call, then one extraction lands`, async () => {
        await withManagedFactsJob(`hold-${state.replace('_', '-')}`, async ({ sourceId, job }) => {
          const refresh = await refreshStarts(sourceId, state);
          const held = await drive(job.id, heldFor(7));
          expect([held.status, held.attempts_made, chatCalls]).toEqual(['delayed', 0, 0]);
          expect(held.error_text).toStartWith('deferred (worktree_refreshing):');
          expect((await absorbLog(sourceId)).every(line => line.startsWith(`${WRITE_DEFERRED_UNADMITTED}: worktree_refreshing`))).toBe(true);
          await refreshEnds(refresh);
          const done = await drive(job.id, ended);
          expect([done.status, done.attempts_made, chatCalls, await factCount(sourceId)]).toEqual(['completed', 0, 1, 1]);
        });
      }, 60_000);
    }

    test('a job whose fact goes to a page the running import has not reached waits for it: one call, never dead', async () => {
      await withManagedFactsJob('import-behind', async ({ root, sourceId, job }) => {
        const file = join(root, 'people/alice-example.md'), imported = readFileSync(file, 'utf8');
        writeFileSync(file, '# What the merge brought in\n');
        const refresh = await refreshStarts(sourceId, 'importing');
        const held = await drive(job.id, heldFor(7));
        expect([held.status, held.attempts_made, chatCalls]).toEqual(['delayed', 0, 0]);
        writeFileSync(file, imported);
        await refreshEnds(refresh);
        const done = await drive(job.id, ended);
        expect([done.status, done.attempts_made, chatCalls, await factCount(sourceId)]).toEqual(['completed', 0, 1, 1]);
      });
    }, 60_000);

    test('the wait before the next look is bounded and never a hot loop', async () => {
      await withManagedFactsJob('delay', async ({ sourceId, job }) => {
        await refreshStarts(sourceId);
        const thrown = await makeFactsAbsorbHandler(engine)(inlineJobContext(job)).catch((e: unknown) => e) as JobDeferredError;
        expect(thrown).toBeInstanceOf(JobDeferredError);
        expect(thrown.reason).toBe('worktree_refreshing');
        expect(thrown.retryInMs).toBeGreaterThanOrEqual(3_750);
        expect(thrown.retryInMs).toBeLessThanOrEqual(60_000);
        const cancelled = new AbortController();
        cancelled.abort(new Error('cancelled'));
        expect(await makeFactsAbsorbHandler(engine)(inlineJobContext(job, cancelled)).catch((e: unknown) => e)).not.toBeInstanceOf(JobDeferredError);
        expect(chatCalls).toBe(0);
      });
    }, 60_000);

    test('a refresh that starts during the model call costs one attempt and one repeated call; the next try waits for it to end', async () => {
      await withManagedFactsJob('mid-call', async ({ sourceId, job }) => {
        let refresh = '';
        __setChatTransportForTests(async () => { chatCalls++; refresh ||= await refreshStarts(sourceId); return reply(); });
        const held = await drive(job.id, heldFor(8));
        expect([held.status, held.attempts_made, chatCalls]).toEqual(['delayed', 1, 1]);
        await refreshEnds(refresh);
        const done = await drive(job.id, ended);
        expect([done.status, done.attempts_made, chatCalls, await factCount(sourceId)]).toEqual(['completed', 1, 2, 1]);
      });
    }, 60_000);

    test('a retry that only re-admits paid-for facts waits while the refresh has moved the file and not yet imported it', async () => {
      await withManagedFactsJob('readmit-unimported', async ({ root, sourceId, job }) => {
        const file = join(root, 'people/alice-example.md');
        writeFileSync(file, '# The target commit of the refresh, not imported yet\n');
        expect((await drive(job.id, ended)).status).toBe('dead');
        expect(chatCalls).toBe(1);
        expect(await new MinionQueue(engine).retryJob(job.id)).not.toBeNull();
        const before = await readJob(job.id);
        const refresh = await refreshStarts(sourceId);
        const held = await drive(job.id, heldFor(before.attempts_started + 7));
        expect([held.status, held.attempts_made, chatCalls]).toEqual(['delayed', before.attempts_made, 1]);
        expect(held.error_text).toStartWith('deferred (worktree_refreshing):');
        writeFileSync(file, serializePageToMarkdown((await engine.getPage('people/alice-example', { sourceId }))!, []));
        await refreshEnds(refresh);
        const done = await drive(job.id, ended);
        expect([done.status, chatCalls, await factCount(sourceId)]).toEqual(['completed', 1, 1]);
      });
    }, 60_000);

    for (const [when, during] of [['the import lands', false], ['a whole refresh runs', true]] as const) test(`a retry that only re-admits paid-for facts is not refused when ${when} while its file is being checked`, async () => {
      await withManagedFactsJob(`readmit-${during ? 'whole-refresh' : 'import-lands'}`, async ({ root, sourceId, job }) => {
        const slug = 'people/alice-example', file = join(root, 'people/alice-example.md');
        const truth = async (compiled_truth: string) => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.putPage(slug, { type: 'person', title: 'Alice Example', compiled_truth } as never, { sourceId });
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        };
        await truth('The registered person, as the refresh target has her.');
        writeFileSync(file, serializePageToMarkdown((await engine.getPage(slug, { sourceId }))!, []));
        await truth('A registered person.');
        expect((await drive(job.id, ended)).status).toBe('dead');
        expect(await new MinionQueue(engine).retryJob(job.id)).not.toBeNull();
        const { attempts_made } = await readJob(job.id);
        let requeued = 0;
        const refresh = during ? '' : await refreshStarts(sourceId);
        let landed = false;
        const importLands = async () => {
          if (landed) return;
          landed = true;
          await truth('The registered person, as the refresh target has her.');
          await refreshEnds(refresh || await refreshStarts(sourceId));
        };
        const readPageSnapshot = engine.readPageSnapshot;
        const spy = spyOn(engine, 'readPageSnapshot').mockImplementation((async function (this: BrainEngine, target: string, opts: never) {
          const before = await readPageSnapshot.call(this, target, opts);
          if (target === slug) await importLands();
          return before;
        }) as never);
        try {
          const done = await drive(job.id, ended, async () => { requeued++; await importLands(); });
          expect([done.status, done.attempts_made, chatCalls, await factCount(sourceId)]).toEqual(['completed', attempts_made, 1, 1]);
          expect(requeued).toBe(1);
        } finally { spy.mockRestore(); }
      });
    }, 60_000);

    // A purge command also erases the retained facts, so a retry that starts later has none; one that already read them must not save them.
    for (const [index, [how, when]] of ([['delete_page purge', 'before the retry'], ['purge_deleted_pages', 'before the retry'], ['deletePage', 'before the retry'],
      ['delete_page purge', 'before it reads the page'], ['delete_page purge', 'during its file check']] as const).entries()) {
      test(`a retry saves facts only to the page they came from (${how}, ${when})`, async () => {
        await withManagedFactsJob(`own-page-${index}`, async ({ root, sourceId, ctx, job }) => {
          const slug = 'people/alice-example', file = join(root, `${slug}.md`), original = readFileSync(file, 'utf8');
          const pageId = async () => (await engine.readPageSnapshot(slug, { sourceId }))?.page.id;
          writeFileSync(file, '# Uncoordinated local edit\n');
          expect((await drive(job.id, ended)).status).toBe('dead');
          const from = await pageId();
          writeFileSync(file, original);
          const replace = async () => {
            if (how === 'deletePage') {
              await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
              await engine.deletePage(slug, { sourceId });
              await engine.putPage(slug, { type: 'person', title: 'Another Person', compiled_truth: 'Another synthetic person.' } as never, { sourceId });
              await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
              writeFileSync(file, serializePageToMarkdown((await engine.getPage(slug, { sourceId }))!, []));
            } else {
              const { revision } = (await engine.readPageSnapshot(slug, { sourceId }))!;
              await operationsByName.delete_page.handler(ctx, { slug, purge: how === 'delete_page purge', expected_revision: revision, request_id: randomUUID(), wait_ms: 30_000 });
              if (how === 'purge_deleted_pages') expect(await operationsByName.purge_deleted_pages.handler(ctx, { older_than_hours: 0, yes: true })).toMatchObject({ slugs: [slug] });
              expect([await pageId(), existsSync(file)]).toEqual([undefined, false]);
              await operationsByName.put_page.handler(ctx, { slug, content: '---\ntype: person\ntitle: Another Person\n---\nAnother synthetic person.\n', request_id: randomUUID(), wait_ms: 30_000 });
              await disposePersistenceConsumer(engine);
            }
            expect(await pageId()).not.toBe(from);
          };
          let replaced = when === 'before the retry';
          if (replaced) await replace();
          expect(await new MinionQueue(engine).retryJob(job.id)).not.toBeNull();
          const readPageSnapshot = engine.readPageSnapshot;
          const spy = spyOn(engine, 'readPageSnapshot').mockImplementation((async function (this: BrainEngine, target: string, opts: never) {
            const now = !replaced && target === slug && /readmitRefusedFacts/.test(new Error().stack ?? '');
            if (now) replaced = true;
            if (now && when === 'before it reads the page') await replace();
            const read = await readPageSnapshot.call(this, target, opts);
            if (now && when === 'during its file check') await replace();
            return read;
          }) as never);
          try {
            const refused = await drive(job.id, ended);
            expect([replaced, refused.status, chatCalls, await factCount(sourceId)]).toEqual([true, 'dead', 1, 0]);
          } finally { spy.mockRestore(); }
          const kept = await engine.executeRaw<{ facts: number | null }>(
            "SELECT jsonb_array_length(intent->'facts')::int AS facts FROM persistence_requests WHERE source_id=$1 AND operation='extract_facts' AND slug=$2", [sourceId, slug]);
          expect(kept.map(row => row.facts)).toEqual([how === 'deletePage' ? 1 : null]);
          expect(readFileSync(file, 'utf8')).toContain('Another synthetic person.');
          expect(readFileSync(file, 'utf8')).not.toContain(EXTRACTED_CLAIM);
        });
      }, 60_000);
    }

    test('without a refresh, a retry whose file still differs from the page is refused for that, not deferred', async () => {
      await withManagedFactsJob('readmit-differs', async ({ root, job }) => {
        writeFileSync(join(root, 'people/alice-example.md'), '# Uncoordinated local edit\n');
        expect((await drive(job.id, ended)).status).toBe('dead');
        expect(await new MinionQueue(engine).retryJob(job.id)).not.toBeNull();
        const again = await drive(job.id, ended);
        expect([again.status, chatCalls]).toEqual(['dead', 1]);
        expect(again.error_text).not.toContain('worktree_refreshing');
      });
    }, 60_000);

    for (const state of ['syncing', 'recovery_required']) test(`a retry that only re-admits facts already paid for waits for a refresh in ${state} too`, async () => {
      await withManagedFactsJob(`readmit-${state.replace('_', '-')}`, async ({ root, sourceId, job }) => {
        const file = join(root, 'people/alice-example.md');
        writeFileSync(file, '# Uncoordinated local edit\n');
        expect((await drive(job.id, ended)).status).toBe('dead');
        expect(chatCalls).toBe(1);
        writeFileSync(file, serializePageToMarkdown((await engine.getPage('people/alice-example', { sourceId }))!, []));
        expect(await new MinionQueue(engine).retryJob(job.id)).not.toBeNull();
        const before = await readJob(job.id);
        const refresh = await refreshStarts(sourceId, state);
        const held = await drive(job.id, heldFor(before.attempts_started + 7));
        expect([held.status, held.attempts_made, chatCalls]).toEqual(['delayed', before.attempts_made, 1]);
        expect(held.error_text).toStartWith('deferred (worktree_refreshing):');
        await refreshEnds(refresh);
        const done = await drive(job.id, ended);
        expect([done.status, chatCalls, await factCount(sourceId)]).toEqual(['completed', 1, 1]);
      });
    }, 60_000);

    test('a new refresh during every model call cannot loop: the job stops at its fifth attempt', async () => {
      await withManagedFactsJob('every-call', async ({ sourceId, job }) => {
        let refresh = '';
        __setChatTransportForTests(async () => { chatCalls++; refresh = await refreshStarts(sourceId); return reply(); });
        const dead = await drive(job.id, ended, () => refreshEnds(refresh));
        expect([dead.status, dead.attempts_made, chatCalls, await factCount(sourceId)]).toEqual(['dead', 5, 5, 0]);
      });
    }, 60_000);

    test('a job that died on a refresh stays in doctor as still dead after the refresh ends and after 24 h, and retry-dead does not offer it', async () => {
      await withManagedFactsJob('died', async ({ sourceId, job }) => {
        const requests = async () => (await engine.executeRaw<{ id: string }>('SELECT id::text FROM persistence_requests WHERE source_id=$1 ORDER BY id', [sourceId])).map(r => r.id);
        const before = await requests();
        let refresh = '';
        __setChatTransportForTests(async () => { chatCalls++; refresh = await refreshStarts(sourceId); return reply(); });
        const dead = await drive(job.id, ended, () => refreshEnds(refresh));
        await refreshEnds(refresh);
        expect(dead.status).toBe('dead');
        expect(dead.error_text).toContain('is fast-forwarding source');
        expect((await absorbLog(sourceId)).some(line => line.includes('worktree_refreshing'))).toBe(true);
        expect(await requests()).toEqual(before);
        const paid = chatCalls;
        const stillReported = async () => {
          const check = await doctor(sourceId);
          expect(check.status).toBe('warn');
          expect(check.message).toContain('1 job still dead');
          expect(check.message).toContain(`gbrain jobs retry ${job.id}`);
          const plan = await recoverStrandedFactsAbsorb(engine, { dryRun: true, sourceId });
          expect(plan.items).toHaveLength(1);
          expect(plan.items[0]).toMatchObject({ job_id: job.id, eligible: false, action: 'skipped' });
          expect(plan.actions.would_requeue).toBe(0);
        };
        await stillReported();
        await engine.executeRaw(`UPDATE minion_jobs SET created_at=created_at-interval '3 days', started_at=started_at-interval '3 days',
          finished_at=finished_at-interval '3 days', updated_at=updated_at-interval '3 days' WHERE id=$1`, [job.id]);
        await engine.executeRaw("UPDATE ingest_log SET created_at=created_at-interval '3 days' WHERE source_type='facts:absorb' AND source_id=$1", [sourceId]);
        await stillReported();
        expect([(await readJob(job.id)).status, chatCalls, await factCount(sourceId)]).toEqual(['dead', paid, 0]);
      });
    }, 60_000);

    test('a refresh that never ends: the waiting job shows in doctor after an hour, also once its log rows aged out', async () => {
      await withManagedFactsJob('never-ends', async ({ sourceId, job }) => {
        await refreshStarts(sourceId);
        await drive(job.id, heldFor(3));
        expect((await doctor(sourceId)).status).toBe('ok');
        await engine.executeRaw("UPDATE minion_jobs SET created_at=now()-interval '2 days' WHERE id=$1", [job.id]);
        await engine.executeRaw("UPDATE ingest_log SET created_at=now()-interval '2 days' WHERE source_type='facts:absorb' AND source_id=$1", [sourceId]);
        const warned = await doctor(sourceId);
        expect(warned.status).toBe('warn');
        expect(warned.message).toContain(sourceId);
        expect(warned.details).toMatchObject({ persistent_writer_contention: [{ source_id: sourceId, deferred: 1 }] });
        expect(warned.fix).toMatchObject({ argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] });
        const still = await drive(job.id, heldFor(6));
        expect([still.status, still.attempts_made, chatCalls]).toEqual(['delayed', 0, 0]);
      });
    }, 60_000);

    test('a syncing refresh whose sources all reached its target does not hold the job', async () => {
      await withManagedFactsJob('at-target', async ({ sourceId, job }) => {
        await refreshStarts(sourceId);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("UPDATE sources SET last_commit=repeat('b',40) WHERE id=$1", [sourceId]);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        const done = await drive(job.id, r => ended(r) || heldFor(2)(r));
        expect([done.status, done.attempts_made, chatCalls, await factCount(sourceId)]).toEqual(['completed', 0, 1, 1]);
      });
    }, 60_000);

    test('with sync.write_through off no checkout is written, so a refresh does not hold the job', async () => {
      await withManagedFactsJob('db-only', async ({ sourceId, job }) => {
        await refreshStarts(sourceId);
        await engine.setConfig('sync.write_through', 'false');
        try {
          const done = await drive(job.id, r => ended(r) || heldFor(2)(r));
          expect([done.status, chatCalls, await factCount(sourceId)]).toEqual(['completed', 1, 1]);
        } finally { await engine.executeRaw("DELETE FROM config WHERE key='sync.write_through'"); }
      });
    }, 60_000);

    if (backend === 'pglite') {
      test('the PGLite facts drain defers the same way and extracts once after the refresh', async () => {
        await withManagedFactsJob('drain', async ({ sourceId, job }) => {
          const refresh = await refreshStarts(sourceId);
          expect(await runFactsDrain(engine, { owner: 'cycle', yieldMs: 5 })).toMatchObject({ deferred: 1, failed: 0, completed: 0 });
          expect([(await readJob(job.id)).attempts_made, chatCalls]).toEqual([0, 0]);
          await refreshEnds(refresh);
          await engine.executeRaw("UPDATE minion_jobs SET status='waiting', delay_until=NULL WHERE id=$1", [job.id]);
          expect(await runFactsDrain(engine, { owner: 'cycle', yieldMs: 5 })).toMatchObject({ completed: 1, failed: 0 });
          expect([chatCalls, await factCount(sourceId)]).toEqual([1, 1]);
        });
      }, 60_000);
    }
  });
}
