/**
 * GST-6991 Outcome 1: Waiting is not failure — pre-extraction canonical writer
 * contention in `facts-absorb` defers via JobDeferredError (0 failures burned,
 * 0 LLM calls, bounded jittered delay, stale-wait visibility in minion_jobs +
 * ingest_log + doctor facts_extraction_health), while preserving:
 *   - exact-once extraction on lock release (MinionWorker, inline handler, and PGLite facts:drain),
 *   - post-deferral guards against superseded, deleted, revoked/confined, and withdrawn work,
 *   - bounded retry -> dead-lettering for genuine recoverable errors, lock-open OS errors,
 *     post-extraction failures, database_contention, and aborted jobs,
 *   - immediate attempt-1 dead-lettering for deterministic write refusals,
 *   - pass-through + probe-slot release in withFactsAbsorbHaltCooldown.
 *
 * Dual-engine: runs on PGLite and PostgreSQL 16 (via testBackends()).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError, type OperationContext } from '../src/core/ops/contract.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { acquireWorktree, claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { localHostId, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimPersistenceEffect } from '../src/core/persistence/effect-journal.ts';
import { dispatchFactsBackstopEffect } from '../src/core/persistence/effect-facts.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { isPreExtractionWriterBusy } from '../src/core/persistence/facts-maintenance.ts';
import { NativeLockUnavailableError } from '../src/core/persistence/native-lock.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { JobDeferredError, UnrecoverableError } from '../src/core/minions/errors.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import {
  FACTS_ABSORB_WRITER_BUSY_BASE_MS,
  FACTS_ABSORB_WRITER_BUSY_MAX_MS,
  makeFactsAbsorbHandler,
  writerBusyDeferDelayMs,
} from '../src/core/minions/handlers/facts-absorb.ts';
import {
  _resetLlmHaltCooldownsForTests,
  llmHaltCooldownRemainingMs,
  withFactsAbsorbHaltCooldown,
} from '../src/core/minions/llm-halt-cooldown.ts';
import { WRITE_DEFERRED_UNADMITTED } from '../src/core/facts/absorb-log.ts';
import { __resetFactsDrainNoticesForTests, runFactsDrain } from '../src/core/facts/drain.ts';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 };

describe('GST-6991 unit invariants: pre-extraction boundary & bounded jittered delay', () => {
  test('writerBusyDeferDelayMs is bounded, exponential, jittered, and never hot-loops', () => {
    const minPossible = Math.round(FACTS_ABSORB_WRITER_BUSY_BASE_MS * 0.75);
    expect(writerBusyDeferDelayMs(0, () => 0)).toBe(minPossible);
    expect(writerBusyDeferDelayMs(0, () => 1)).toBe(FACTS_ABSORB_WRITER_BUSY_BASE_MS);
    expect(writerBusyDeferDelayMs(1, () => 1)).toBe(10_000);
    expect(writerBusyDeferDelayMs(2, () => 1)).toBe(20_000);
    expect(writerBusyDeferDelayMs(3, () => 1)).toBe(40_000);
    expect(writerBusyDeferDelayMs(4, () => 1)).toBe(FACTS_ABSORB_WRITER_BUSY_MAX_MS);
    expect(writerBusyDeferDelayMs(20, () => 0)).toBe(Math.round(FACTS_ABSORB_WRITER_BUSY_MAX_MS * 0.75));
    expect(writerBusyDeferDelayMs(20, () => 1)).toBe(FACTS_ABSORB_WRITER_BUSY_MAX_MS);
    // Out-of-range inputs clamp cleanly.
    expect(writerBusyDeferDelayMs(-5, () => -1)).toBe(minPossible);
    expect(writerBusyDeferDelayMs(99, () => 99)).toBe(FACTS_ABSORB_WRITER_BUSY_MAX_MS);
  });

  test('isPreExtractionWriterBusy rejects unmarked errors, NativeLockUnavailableError, database_contention, and receipted errors', () => {
    // Plain OperationError with identical message text is NOT marked -> proves zero message-string matching.
    const unmarked = new OperationError('writer_lock_unavailable', 'The canonical fact writer is busy; extraction has not started.');
    expect(isPreExtractionWriterBusy(unmarked)).toBe(false);

    // NativeLockUnavailableError (lock-open OS/sandbox failure) is NEVER marked.
    const openErr = new NativeLockUnavailableError('Cannot open lock file', Object.assign(new Error('EACCES'), { code: 'EACCES' }), 'open');
    expect(isPreExtractionWriterBusy(openErr)).toBe(false);

    // database_contention (#11880) is NEVER marked.
    const contention = new OperationError('storage_error', 'Write admission is temporarily blocked by database contention.');
    contention.reason = 'database_contention';
    expect(isPreExtractionWriterBusy(contention)).toBe(false);

    // Post-admission / receipted error is NEVER marked.
    const receipted = new OperationError('writer_lock_unavailable', 'The canonical fact writer is busy.');
    receipted.writeRequest = { request_id: randomUUID(), state: 'queued', created_at: new Date().toISOString(), updated_at: new Date().toISOString() } as never;
    expect(isPreExtractionWriterBusy(receipted)).toBe(false);
  });

  test('withFactsAbsorbHaltCooldown passes JobDeferredError through without tripping cooldown and releases probe slot', async () => {
    _resetLlmHaltCooldownsForTests();
    let nowMs = 1_000_000;
    const fakeJob = {
      id: 1,
      name: 'facts-absorb',
      data: { slug: 'notes/a', model: 'anthropic:claude-sonnet-4-6' },
      attempts_made: 0,
      idempotency_key: null,
      signal: new AbortController().signal,
      deadlineAtMs: null,
      shutdownSignal: new AbortController().signal,
      updateProgress: async () => {},
      updateTokens: async () => {},
      log: async () => {},
      isActive: async () => true,
      readInbox: async () => [],
    } as MinionJobContext;

    // Deferral never arms provider cooldown.
    const wrappedDefer = withFactsAbsorbHaltCooldown(async () => {
      throw new JobDeferredError('writer_lock_unavailable', 'busy', 5_000);
    });
    const err = await wrappedDefer(fakeJob).catch(e => e);
    expect(err).toBeInstanceOf(JobDeferredError);
    expect(llmHaltCooldownRemainingMs('anthropic', nowMs)).toBe(0);

    // Even when a probe is in flight after a lapsed cooldown, JobDeferredError releases the probe
    // slot WITHOUT disarming the cooldown gate, preserving single-probe bounding and strike escalation.
    const { withGlobalLlmHaltCooldown } = await import('../src/core/minions/llm-halt-cooldown.ts');
    const { RateLeaseUnavailableError } = await import('../src/core/minions/rate-leases.ts');
    let phase: 'auth' | 'defer' | 'slow-auth' | 'ok' = 'auth';
    let releaseSlowProbe!: () => void;
    let probeEntered!: () => void;
    const probeEnteredPromise = new Promise<void>(r => { probeEntered = r; });
    const slowProbeGate = new Promise<void>(r => { releaseSlowProbe = r; });
    const probeWrapped = withGlobalLlmHaltCooldown(
      () => 'anthropic-probe-test',
      async () => {
        if (phase === 'auth') {
          const e = new Error('HTTP 401 invalid_api_key');
          (e as { status?: number }).status = 401;
          throw e;
        }
        if (phase === 'defer') throw new JobDeferredError('writer_lock_unavailable', 'busy', 5_000);
        if (phase === 'slow-auth') {
          probeEntered();
          await slowProbeGate;
          const e = new Error('HTTP 401 invalid_api_key');
          (e as { status?: number }).status = 401;
          throw e;
        }
        return { ok: true };
      },
      { now: () => nowMs },
    );
    await expect(probeWrapped(fakeJob)).rejects.toThrow('401');
    const strike1Remaining = llmHaltCooldownRemainingMs('anthropic-probe-test', nowMs);
    expect(strike1Remaining).toBeGreaterThan(0);
    // Advance past strike-1 cooldown expiry -> next call is the bounded probe, throws JobDeferredError.
    nowMs += 10 * 60_000;
    phase = 'defer';
    const probeErr = await probeWrapped(fakeJob).catch(e => e);
    expect(probeErr).toBeInstanceOf(JobDeferredError);
    // Next job acquires the single bounded probe slot; a concurrent follower MUST defer with RateLeaseUnavailableError!
    phase = 'slow-auth';
    const probe2 = probeWrapped(fakeJob).catch(e => e);
    await probeEnteredPromise;
    const followerErr = await probeWrapped(fakeJob).catch(e => e);
    expect(followerErr).toBeInstanceOf(RateLeaseUnavailableError);
    releaseSlowProbe();
    const probe2Err = await probe2;
    expect((probe2Err as Error).message).toContain('401');
    // Strike MUST have escalated past strike 1 (5m -> 10m) because probe2 ran with isProbe=true.
    expect(llmHaltCooldownRemainingMs('anthropic-probe-test', nowMs)).toBeGreaterThan(strike1Remaining);
    // After strike-2 cooldown expires, a healthy probe clears cooldown cleanly.
    nowMs += 20 * 60_000;
    phase = 'ok';
    expect(await probeWrapped(fakeJob)).toEqual({ ok: true });
    _resetLlmHaltCooldownsForTests();
  });

  test('every test file calling runFactsDrain or runPhaseFactsDrain resets drain notices in afterEach/afterAll', () => {
    const testRoot = resolve(import.meta.dir);
    const DRAIN_CALLS = new Set(['runFactsDrain', 'runPhaseFactsDrain']);
    const AFTER_HOOKS = new Set(['afterEach', 'afterAll']);

    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === 'fixtures') continue;
          out.push(...walk(join(dir, entry.name)));
        } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
          out.push(join(dir, entry.name));
        }
      }
      return out;
    };

    const calleeName = (expr: ts.Expression): string | null =>
      ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : null;

    const invokesReset = (node: ts.Node): boolean => {
      if (ts.isCallExpression(node) && calleeName(node.expression) === '__resetFactsDrainNoticesForTests') return true;
      return ts.forEachChild(node, invokesReset) ?? false;
    };

    const offenders: string[] = [];
    let checked = 0;

    for (const file of walk(testRoot)) {
      const raw = readFileSync(file, 'utf8');
      if (!raw.includes('runFactsDrain') && !raw.includes('runPhaseFactsDrain')) continue;
      const sf = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true);
      let callsDrain = false;
      let resetsInAfterHook = false;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = calleeName(node.expression);
          if (callee && DRAIN_CALLS.has(callee)) callsDrain = true;
          if (callee && AFTER_HOOKS.has(callee)) {
            if (node.arguments.some(arg => (ts.isIdentifier(arg) && arg.text === '__resetFactsDrainNoticesForTests') || invokesReset(arg))) {
              resetsInAfterHook = true;
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      if (!callsDrain) continue;
      checked++;
      if (!resetsInAfterHook) offenders.push(relative(resolve(testRoot, '..'), file));
    }

    expect(checked).toBeGreaterThanOrEqual(7);
    expect(offenders).toEqual([]);
  });
});

for (const backend of testBackends()) {
  describe(`GST-6991 Outcome 1 (${backend}): waiting vs recoverable vs terminal failures in facts-absorb`, () => {
    let engine: BrainEngine;
    let closeEngine: () => Promise<void>;
    let chatCalls = 0;
    let failChatWith503 = false;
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
      failChatWith503 = false;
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

    async function withManagedFactsJob(name: string, run: (f: Fixture) => Promise<void>): Promise<void> {
      const home = mkdtempSync(join(tmpdir(), `gbrain-6991-${backend}-`));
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
            if (failChatWith503) throw new Error('HTTP 503 Service Unavailable from upstream model gateway');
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
          const body = 'Alice Example reviews quarterly roadmap memos and tracks engineering delivery milestones carefully. '.repeat(4);
          const content = ['---', 'type: meeting', 'title: Quarterly review', '---', '', body].join('\n');
          await operationsByName.put_page.handler(ctx, { slug: 'meetings/quarterly', content, request_id: randomUUID() });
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

    test('WAITING (inline): pre-extraction writer lock throws JobDeferredError with bounded delay, 0 LLM calls, and aborts do not defer', async () => {
      await withManagedFactsJob('inline-busy', async ({ sourceId, job }) => {
        const lock = (await acquireWorktree((await getWorktreeBinding(engine, sourceId))!, 1_000))!;
        let thrown: unknown = null;
        let abortedThrown: unknown = null;
        try {
          try {
            await makeFactsAbsorbHandler(engine)(inlineJobContext(job));
          } catch (e) {
            thrown = e;
          }
          // Pre-aborted job signal must NOT defer (never resurrect cancelled/timed-out job).
          const ac = new AbortController();
          ac.abort(new Error('cancelled'));
          try {
            await makeFactsAbsorbHandler(engine)(inlineJobContext(job, ac));
          } catch (e) {
            abortedThrown = e;
          }
        } finally {
          await lock.release();
        }
        expect(chatCalls).toBe(0);
        expect(thrown).toBeInstanceOf(JobDeferredError);
        const deferred = thrown as JobDeferredError;
        expect(deferred.reason).toBe('writer_lock_unavailable');
        expect(deferred.retryInMs).toBeGreaterThanOrEqual(3_750);
        expect(deferred.retryInMs).toBeLessThanOrEqual(60_000);
        expect(deferred.cause).toMatchObject({ code: 'writer_lock_unavailable', writeRequest: undefined });
        expect(abortedThrown).not.toBeInstanceOf(JobDeferredError);
      });
    }, 60_000);

    test('WAITING (MinionWorker): >5 consecutive busy cycles burn 0 failures, 0 LLM calls, then complete once after release', async () => {
      await withManagedFactsJob('worker-busy', async ({ sourceId, job }) => {
        const lock = (await acquireWorktree((await getWorktreeBinding(engine, sourceId))!, 1_000))!;
        const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 25, stalledInterval: 5_000 });
        worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
        const running = worker.start();
        try {
          for (let cycle = 1; cycle <= 6; cycle++) {
            await waitUntil(async () => {
              const row = await readJob(job.id);
              return row.attempts_started >= cycle && row.status !== 'active' && row.status !== 'waiting';
            }, 15_000);
            const row = await readJob(job.id);
            expect(row.status).toBe('delayed');
            expect(row.attempts_made).toBe(0);
            expect(row.error_text).toStartWith('deferred (writer_lock_unavailable):');
            expect(chatCalls).toBe(0);
            const delayMs = new Date(row.delay_until!).getTime() - new Date(row.updated_at!).getTime();
            expect(delayMs).toBeGreaterThanOrEqual(3_000);
            expect(delayMs).toBeLessThanOrEqual(62_000);
            await engine.executeRaw("UPDATE minion_jobs SET delay_until = now() - interval '1 second' WHERE id=$1", [job.id]);
          }
          await lock.release();
          await waitUntil(async () => (await readJob(job.id)).status === 'completed', 20_000);
        } finally {
          await lock.release().catch(() => {});
          worker.stop();
          await running;
        }
        const finalRow = await readJob(job.id);
        expect(finalRow.status).toBe('completed');
        expect(finalRow.attempts_made).toBe(0);
        expect(chatCalls).toBe(1);
        const facts = await engine.executeRaw<{ fact: string }>(
          'SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL',
          [sourceId],
        );
        expect(facts.map(f => f.fact)).toEqual([EXTRACTED_CLAIM]);
        const absorb = await engine.executeRaw<{ summary: string }>(
          "SELECT summary FROM ingest_log WHERE source_type='facts:absorb' AND source_id=$1 ORDER BY id",
          [sourceId],
        );
        // Power-of-two deferral logging throttles repeated busy logs (deferrals 0, 1, 2, 4 logged; 3 & 5 throttled).
        expect(absorb.length).toBe(4);
        expect(absorb.every(r => r.summary.startsWith(`${WRITE_DEFERRED_UNADMITTED}:`))).toBe(true);
      });
    }, 90_000);

    if (backend === 'pglite') {
      test('WAITING (PGLite facts:drain): inline drain defers cleanly with 0 failures and no hot loop, then completes once after release', async () => {
        await withManagedFactsJob('pglite-drain-busy', async ({ sourceId, job }) => {
          const lock = (await acquireWorktree((await getWorktreeBinding(engine, sourceId))!, 1_000))!;
          try {
            const first = await runFactsDrain(engine, { owner: 'cycle', yieldMs: 5 });
            expect(first.outcome).toBe('drained');
            expect(first.deferred).toBe(1);
            expect(first.failed).toBe(0);
            expect(first.completed).toBe(0);
            expect(chatCalls).toBe(0);
            const row = await readJob(job.id);
            expect(row.status).toBe('delayed');
            expect(row.attempts_made).toBe(0);
            expect(row.error_text).toStartWith('deferred (writer_lock_unavailable):');
          } finally {
            await lock.release();
          }
          await engine.executeRaw("UPDATE minion_jobs SET status='waiting', delay_until=NULL WHERE id=$1", [job.id]);
          const second = await runFactsDrain(engine, { owner: 'cycle', yieldMs: 5 });
          expect(second.completed).toBe(1);
          expect(second.failed).toBe(0);
          expect(chatCalls).toBe(1);
        });
      }, 60_000);
    }

    test('POST-DEFERRAL GUARDS: superseded revision, deleted page, and revoked/confined grant skip with 0 LLM calls and 0 publication', async () => {
      // 1. Superseded revision
      await withManagedFactsJob('superseded-guard', async ({ sourceId, ctx, job }) => {
        const lock = (await acquireWorktree((await getWorktreeBinding(engine, sourceId))!, 1_000))!;
        const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 25, stalledInterval: 5_000 });
        worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
        const running = worker.start();
        try {
          await waitUntil(async () => (await readJob(job.id)).status === 'delayed', 15_000);
          expect((await readJob(job.id)).attempts_made).toBe(0);
          await lock.release();
          const before = (await engine.readPageSnapshot('meetings/quarterly', { sourceId }))!;
          await operationsByName.put_page.handler(ctx, {
            slug: 'meetings/quarterly',
            content: ['---', 'type: meeting', 'title: Quarterly review v2', '---', '', 'Completely superseded content body for v2. '.repeat(5)].join('\n'),
            expected_revision: before.revision,
            request_id: randomUUID(),
          });
          await disposePersistenceConsumer(engine);
          await engine.executeRaw("UPDATE minion_jobs SET delay_until = now() - interval '1 second' WHERE id=$1", [job.id]);
          await waitUntil(async () => (await readJob(job.id)).status === 'completed', 20_000);
        } finally {
          await lock.release().catch(() => {});
          worker.stop();
          await running;
        }
        const row = await readJob(job.id);
        expect(row.result).toMatchObject({ skipped: 'superseded', slug: 'meetings/quarterly', sourceId });
        expect(chatCalls).toBe(0);
        expect(await engine.executeRaw('SELECT id FROM facts WHERE source_id=$1', [sourceId])).toEqual([]);
      });

      // 2. Deleted page
      await withManagedFactsJob('deleted-guard', async ({ sourceId, ctx, job }) => {
        const lock = (await acquireWorktree((await getWorktreeBinding(engine, sourceId))!, 1_000))!;
        const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 25, stalledInterval: 5_000 });
        worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
        const running = worker.start();
        try {
          await waitUntil(async () => (await readJob(job.id)).status === 'delayed', 15_000);
          await lock.release();
          const before = (await engine.readPageSnapshot('meetings/quarterly', { sourceId }))!;
          await operationsByName.delete_page.handler(ctx, {
            slug: 'meetings/quarterly',
            expected_revision: before.revision,
            request_id: randomUUID(),
          });
          await disposePersistenceConsumer(engine);
          await engine.executeRaw("UPDATE minion_jobs SET delay_until = now() - interval '1 second' WHERE id=$1", [job.id]);
          await waitUntil(async () => (await readJob(job.id)).status === 'completed', 20_000);
        } finally {
          await lock.release().catch(() => {});
          worker.stop();
          await running;
        }
        const row = await readJob(job.id);
        expect(row.result).toMatchObject({ skipped: 'page_missing', slug: 'meetings/quarterly', sourceId });
        expect(chatCalls).toBe(0);
        expect(await engine.executeRaw('SELECT id FROM facts WHERE source_id=$1', [sourceId])).toEqual([]);
      });

      // 3. Revoked / confined writer grant
      await withManagedFactsJob('revoked-guard', async ({ sourceId, job }) => {
        const lock = (await acquireWorktree((await getWorktreeBinding(engine, sourceId))!, 1_000))!;
        const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 25, stalledInterval: 5_000 });
        worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
        const running = worker.start();
        try {
          await waitUntil(async () => (await readJob(job.id)).status === 'delayed', 15_000);
          await lock.release();
          // Confine the local writer's grant to a slug prefix so multi-entity extraction is revoked.
          await engine.executeRaw(
            `UPDATE persistence_local_writers
                SET grant_ceiling = jsonb_set(COALESCE(grant_ceiling, '{}'::jsonb), '{slugPrefixes}', '["meetings/"]'::jsonb)
              WHERE id = (SELECT principal_id::uuid FROM persistence_requests WHERE id = $1::uuid)`,
            [job.data.persistence_request_id],
          );
          await engine.executeRaw("UPDATE minion_jobs SET delay_until = now() - interval '1 second' WHERE id=$1", [job.id]);
          await waitUntil(async () => (await readJob(job.id)).status === 'completed', 20_000);
        } finally {
          await lock.release().catch(() => {});
          worker.stop();
          await running;
        }
        const row = await readJob(job.id);
        expect(row.result).toMatchObject({ skipped: 'permission_denied', slug: 'meetings/quarterly', sourceId });
        expect(chatCalls).toBe(0);
        expect(await engine.executeRaw('SELECT id FROM facts WHERE source_id=$1', [sourceId])).toEqual([]);
      });
    }, 120_000);

    test('POST-DEFERRAL WITHDRAWAL GUARD: a claim withdrawn while deferred cannot publish after lock release', async () => {
      await withManagedFactsJob('withdrawn-guard', async ({ sourceId, ctx, job }) => {
        // Seed and then formally withdraw (forget) the exact claim on people/alice-example.
        const seeded = await operationsByName.remember.handler(ctx, {
          fact: EXTRACTED_CLAIM,
          entity: 'people/alice-example',
          provenance: 'synthetic-test',
          content_origin: 'user_said',
          request_id: randomUUID(),
        }) as { fact_id?: number; id?: number };
        const factId = seeded.fact_id ?? seeded.id ?? (await engine.executeRaw<{ id: number }>(
          'SELECT id FROM facts WHERE source_id=$1 AND fact=$2 ORDER BY id DESC LIMIT 1',
          [sourceId, EXTRACTED_CLAIM],
        ))[0]!.id;
        await disposePersistenceConsumer(engine);
        await operationsByName.forget.handler(ctx, {
          fact_id: factId,
          reason: 'withdrawn in synthetic test',
          request_id: randomUUID(),
        });
        await disposePersistenceConsumer(engine);

        const lock = (await acquireWorktree((await getWorktreeBinding(engine, sourceId))!, 1_000))!;
        const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 25, stalledInterval: 5_000 });
        worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
        const running = worker.start();
        try {
          await waitUntil(async () => (await readJob(job.id)).status === 'delayed', 15_000);
          expect((await readJob(job.id)).attempts_made).toBe(0);
          await lock.release();
          await engine.executeRaw("UPDATE minion_jobs SET delay_until = now() - interval '1 second' WHERE id=$1", [job.id]);
          await waitUntil(async () => (await readJob(job.id)).status === 'completed', 20_000);
        } finally {
          await lock.release().catch(() => {});
          worker.stop();
          await running;
        }
        const row = await readJob(job.id);
        expect(row.status).toBe('completed');
        expect(row.result).toMatchObject({ inserted: 0, withdrawn_skipped: 1 });
        // Active facts table must remain empty (the withdrawn claim was NOT revived).
        const active = await engine.executeRaw<{ id: number }>(
          'SELECT id FROM facts WHERE source_id=$1 AND fact=$2 AND expired_at IS NULL',
          [sourceId, EXTRACTED_CLAIM],
        );
        expect(active).toEqual([]);
      });
    }, 90_000);

    test('RECOVERABLE & TERMINAL FAILURES: 503 hits retry cap -> dead; deterministic refusal dead-letters attempt 1; post-extraction database_contention does not defer', async () => {
      // 1. Genuine recoverable error (503) -> burns all 5 attempts and dead-letters cleanly.
      await withManagedFactsJob('recoverable-503', async ({ job }) => {
        failChatWith503 = true;
        const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 25, stalledInterval: 5_000 });
        worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
        const running = worker.start();
        try {
          await waitUntil(async () => (await readJob(job.id)).status === 'dead', 30_000);
        } finally {
          worker.stop();
          await running;
        }
        const row = await readJob(job.id);
        expect(row.status).toBe('dead');
        expect(row.attempts_made).toBe(5);
        expect(chatCalls).toBe(5);
      });

      // 2. Deterministic write refusal -> dead-letters on attempt 1 with 0 LLM calls.
      await withManagedFactsJob('terminal-refusal', async ({ job }) => {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 25, stalledInterval: 5_000 });
        worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
        const running = worker.start();
        try {
          await waitUntil(async () => (await readJob(job.id)).status === 'dead', 20_000);
        } finally {
          worker.stop();
          await running;
        }
        const row = await readJob(job.id);
        expect(row.status).toBe('dead');
        expect(row.attempts_made).toBe(1);
        expect(row.error_text).toContain('facts_absorb_write_refused (writer_coordinator_required)');
        expect(chatCalls).toBe(0);
      });

      // 3. Post-extraction publish failure (database_contention injected AFTER LLM extraction) -> NOT deferred as pre-extraction busy!
      await withManagedFactsJob('post-extract-contention', async ({ job }) => {
        installFaultHook(async (point, detail) => {
          if (point === 'consumer:prepared' && detail.operation === 'extract_facts') {
            const err = new OperationError('storage_error', 'Write admission is temporarily blocked by database contention.');
            err.reason = 'database_contention';
            throw err;
          }
        });
        const thrown = await makeFactsAbsorbHandler(engine)(inlineJobContext(job)).then(() => null, (e: unknown) => e);
        expect(chatCalls).toBe(1);
        expect(thrown).not.toBeNull();
        expect(thrown).not.toBeInstanceOf(JobDeferredError);
      });
    }, 90_000);

    test('NO SILENT STARVATION: doctor facts_extraction_health warns on stale >1h deferred writer_lock_unavailable jobs even when ingest_log aged out (>24h)', async () => {
      const sourceId = `starve-${randomUUID().slice(0, 8)}`;
      const otherSourceId = `starve-other-${randomUUID().slice(0, 8)}`;
      const queue = new MinionQueue(engine);
      const job = await queue.add('facts-absorb', { slug: 'notes/starved', sourceId }, { queue: 'default' });
      const otherJob = await queue.add('facts-absorb', { slug: 'notes/starved-other', sourceId: otherSourceId }, { queue: 'default' });
      try {
        for (const id of [job.id, otherJob.id]) {
          await engine.executeRaw(
            `UPDATE minion_jobs
                SET status = 'delayed',
                    error_text = 'deferred (writer_lock_unavailable): The canonical fact writer is busy; extraction has not started.',
                    created_at = now() - interval '2 hours',
                    delay_until = now() + interval '60 seconds'
              WHERE id = $1`,
            [id],
          );
        }
        // Zero ingest_log rows in the last 24h -> simulates 24h ingest_log age-out while job stays delayed.
        // Cross-source isolation: otherSourceId must NOT leak into a run scoped to [sourceId].
        const [warned] = await factsExtractionEntry.run({
          engine,
          sourceIds: [sourceId],
          progress: { heartbeat() {} },
        } as unknown as DoctorContext) as Check[];
        expect(warned.status).toBe('warn');
        expect(warned.message).toContain('Writer contention persists');
        expect(warned.message).toContain(sourceId);
        expect(warned.message).not.toContain(otherSourceId);
        expect(warned.details).toMatchObject({
          persistent_writer_contention: [{ source_id: sourceId, deferred: 1 }],
        });
        expect(warned.fix).toMatchObject({
          argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'],
        });

        // Even when promoted from delayed -> waiting (preserving error_text), doctor still warns!
        await engine.executeRaw("UPDATE minion_jobs SET status='waiting', delay_until=NULL WHERE id=$1", [job.id]);
        const [warnedWaiting] = await factsExtractionEntry.run({
          engine,
          sourceIds: [sourceId],
          progress: { heartbeat() {} },
        } as unknown as DoctorContext) as Check[];
        expect(warnedWaiting.status).toBe('warn');
        expect(warnedWaiting.details).toMatchObject({
          persistent_writer_contention: [{ source_id: sourceId, deferred: 1 }],
        });

        // Once the job completes, the warning clears cleanly (even while otherSourceId stays delayed).
        await engine.executeRaw("UPDATE minion_jobs SET status='completed', error_text=NULL, finished_at=now() WHERE id=$1", [job.id]);
        const [cleared] = await factsExtractionEntry.run({
          engine,
          sourceIds: [sourceId],
          progress: { heartbeat() {} },
        } as unknown as DoctorContext) as Check[];
        expect(cleared.status).toBe('ok');
        expect(cleared.details?.persistent_writer_contention).toBeUndefined();

        // p5/red-team#2: if staleDeferredWriterJobs fails, doctor must push at most ONE facts_extraction_health check
        // (never a duplicate behind ok) and must propagate capability refusals cleanly.
        const origExec = engine.executeRaw.bind(engine);
        const capErrEngine = Object.create(engine) as BrainEngine;
        capErrEngine.executeRaw = (async (sql: string, params?: unknown[]) => {
          if (sql.includes("deferred (writer_lock_unavailable):%")) {
            throw new OperationError('engine_capability_missing', 'test_capability_refusal');
          }
          return origExec(sql, params);
        }) as BrainEngine['executeRaw'];
        await expect(factsExtractionEntry.run({
          engine: capErrEngine,
          sourceIds: [sourceId],
          progress: { heartbeat() {} },
        } as unknown as DoctorContext)).rejects.toThrow('test_capability_refusal');

        const dbErrEngine = Object.create(engine) as BrainEngine;
        dbErrEngine.executeRaw = (async (sql: string, params?: unknown[]) => {
          if (sql.includes("deferred (writer_lock_unavailable):%")) {
            throw new Error('simulated minion_jobs read failure');
          }
          return origExec(sql, params);
        }) as BrainEngine['executeRaw'];
        const erroredChecks = await factsExtractionEntry.run({
          engine: dbErrEngine,
          sourceIds: [sourceId],
          progress: { heartbeat() {} },
        } as unknown as DoctorContext) as Check[];
        expect(erroredChecks.filter(c => c.name === 'facts_extraction_health')).toHaveLength(1);
        expect(erroredChecks[0]!.status).toBe('warn');
        expect(erroredChecks[0]!.message).toContain('simulated minion_jobs read failure');

        const rlsErrEngine = Object.create(engine) as BrainEngine;
        rlsErrEngine.executeRaw = (async (sql: string, params?: unknown[]) => {
          if (sql.includes("deferred (writer_lock_unavailable):%")) {
            throw Object.assign(new Error('permission denied for table minion_jobs'), { code: '42501' });
          }
          return origExec(sql, params);
        }) as BrainEngine['executeRaw'];
        const rlsChecks = await factsExtractionEntry.run({
          engine: rlsErrEngine,
          sourceIds: [sourceId],
          progress: { heartbeat() {} },
        } as unknown as DoctorContext) as Check[];
        expect(rlsChecks.filter(c => c.name === 'facts_extraction_health')).toHaveLength(1);
        expect(rlsChecks[0]!.status).toBe('warn');
        expect(rlsChecks[0]!.message).toContain('minion_jobs');
      } finally {
        await engine.executeRaw('DELETE FROM minion_jobs WHERE id = ANY($1::int[])', [[job.id, otherJob.id]]).catch(() => {});
      }
    }, 60_000);
  });
}
