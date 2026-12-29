/**
 * Executor ports (src/core/executor): the minions adapter is the default and
 * behaves exactly like MinionQueue; `jobs.executor` selects a registered
 * adapter and fails closed on an unknown one; the ops and the start guard go
 * through the ports.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { operationsByName } from '../src/core/operations.ts';
import { ExecutorConfigError, JOBS_EXECUTOR_KEY, readConfiguredExecutorKind } from '../src/core/executor/config.ts';
import { MinionsJobExecutor } from '../src/core/executor/minions.ts';
import { isKnownPhase, listPhases, phaseInfo } from '../src/core/executor/phases.ts';
import type { ExecutorJob } from '../src/core/executor/types.ts';
import {
  _resetExecutorAdaptersForTests, jobExecutorFor, recurringSchedulerFor, registerExecutorAdapter, resolveExecutorAdapter, workSignalFor,
  type ExecutorAdapter,
} from '../src/core/executor/registry.ts';
import { executorStartRefusal } from '../src/core/executor/start-guard.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
afterEach(async () => {
  _resetExecutorAdaptersForTests();
  await engine.unsetConfig?.(JOBS_EXECUTOR_KEY).catch(() => {});
  await engine.setConfig(JOBS_EXECUTOR_KEY, '');
});

const ctxLocal = () => ({ engine, config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, transport: 'stdio', sourceId: 'default' }) as any;

describe('jobs.executor resolution', () => {
  test('defaults to minions', async () => {
    expect(await readConfiguredExecutorKind(engine)).toBe('minions');
    expect((await resolveExecutorAdapter(engine)).kind).toBe('minions');
    expect(await readConfiguredExecutorKind(null)).toBe('minions');
  });

  test('an unknown executor is a config error, never a silent minions fallback', async () => {
    await engine.setConfig(JOBS_EXECUTOR_KEY, 'nope');
    await expect(resolveExecutorAdapter(engine)).rejects.toBeInstanceOf(ExecutorConfigError);
    const refusal = await executorStartRefusal(engine, 'worker');
    expect(refusal?.code).toBe('executor_config_invalid');
  });

  test('the key is trimmed and lowercased, and a failed config read is an error, not a minions fallback', async () => {
    await engine.setConfig(JOBS_EXECUTOR_KEY, ' Minions ');
    expect(await readConfiguredExecutorKind(engine)).toBe('minions');
    const broken = { getConfig: async () => { throw new Error('config unreadable'); } };
    await expect(readConfiguredExecutorKind(broken)).rejects.toThrow('config unreadable');
  });

  test('a registered adapter is selected by the key, and minions cannot be replaced', async () => {
    const submitted: string[] = [];
    const fake: ExecutorAdapter = {
      kind: 'fake',
      jobExecutor: (e) => ({ ...new MinionsJobExecutor(e), kind: 'fake', submit: async (name: string) => { submitted.push(name); return { id: -1 } as ExecutorJob; } }) as any,
      workSignal: () => ({ kind: 'fake', emit: async (s) => ({ kind: 'event', eventId: 7, cursor: '7', idempotencyKey: s.idempotencyKey ?? '', duplicate: false }) }),
      recurringScheduler: () => ({ kind: 'fake', refuseStart: (c) => ({ code: 'fake_refuses', message: `no ${c}`, fix: ['none'] }) }),
    };
    registerExecutorAdapter(fake);
    expect(() => registerExecutorAdapter({ ...fake, kind: 'minions' })).toThrow();
    await engine.setConfig(JOBS_EXECUTOR_KEY, 'fake');
    expect((await jobExecutorFor(engine)).kind).toBe('fake');
    const receipt = await (await workSignalFor(engine)).emit({ type: 'source_changed', sourceId: 'default', payload: {}, idempotencyKey: 'k', job: { name: 'sync', data: {} } });
    expect(receipt).toEqual({ kind: 'event', eventId: 7, cursor: '7', idempotencyKey: 'k', duplicate: false });
    expect((await recurringSchedulerFor(engine)).refuseStart('autopilot')?.code).toBe('fake_refuses');
    expect((await executorStartRefusal(engine, 'supervisor'))?.message).toBe('no supervisor');
  });
});

describe('MinionsJobExecutor is MinionQueue', () => {
  test('submit / get / cancel / retry / list / wait / finishedSince', async () => {
    const ex = await jobExecutorFor(engine);
    expect(ex.kind).toBe('minions');
    const job = await ex.submit('port-test', { a: 1 }, { idempotency_key: 'port-test-1' });
    expect((await ex.submit('port-test', { a: 2 }, { idempotency_key: 'port-test-1' })).id).toBe(job.id);
    expect((await ex.get(job.id))?.data).toEqual({ a: 1 });
    expect((await ex.list({ name: 'port-test' })).map(j => j.id)).toEqual([job.id]);

    const queue = new MinionQueue(engine);
    const claimed = await queue.claim('tok', 30_000, 'default', ['port-test']);
    await queue.failJob(claimed!.id, 'tok', 'boom', 'dead');
    const done = await ex.wait(job.id, { timeoutMs: 1000, pollMs: 10 });
    expect(done.status).toBe('dead');
    const page = await ex.finishedSince(new Date(0).toISOString(), { name: 'port-test' });
    expect(page.jobs.map(j => j.id)).toEqual([job.id]);
    expect((await ex.retry(job.id))?.status).toBe('waiting');
    expect((await ex.cancel(job.id))?.status).toBe('cancelled');
  });

  test('the minions work signal queues the call site job', async () => {
    const receipt = await (await workSignalFor(engine)).emit({
      type: 'embed_backlog', sourceId: 'default', payload: { reason: 'test' }, idempotencyKey: 'ignored-by-minions',
      job: { name: 'port-signal', data: { x: 1 }, opts: { idempotency_key: 'port-signal-1' } },
    });
    expect(receipt.kind).toBe('job');
    if (receipt.kind === 'job') {
      expect(receipt.job.name).toBe('port-signal');
      expect(receipt.job.idempotency_key).toBe('port-signal-1');
    }
  });

  test('minions never refuses a worker, supervisor or autopilot', async () => {
    for (const c of ['worker', 'supervisor', 'autopilot'] as const) expect(await executorStartRefusal(engine, c)).toBeNull();
  });
});

describe('ops go through the executor port', () => {
  test('submit_job and get_job use the configured adapter', async () => {
    const seen: string[] = [];
    registerExecutorAdapter({
      kind: 'spy',
      jobExecutor: (e) => {
        const inner = new MinionsJobExecutor(e);
        return Object.assign(Object.create(inner), {
          kind: 'spy',
          submit: (...a: Parameters<typeof inner.submit>) => { seen.push(`submit:${a[0]}`); return inner.submit(...a); },
          get: (id: number) => { seen.push('get'); return inner.get(id); },
        });
      },
      workSignal: (e) => ({ kind: 'spy', emit: async () => { throw new Error('unused'); } }),
      recurringScheduler: () => ({ kind: 'spy', refuseStart: () => null }),
    });
    await engine.setConfig(JOBS_EXECUTOR_KEY, 'spy');
    const job = await operationsByName['submit_job'].handler(ctxLocal(), { name: 'lint', data: {} }) as { id: number };
    await operationsByName['get_job'].handler(ctxLocal(), { id: job.id });
    expect(seen).toEqual(['submit:lint', 'get']);
  });
});

describe('phases and inline jobs', () => {
  test('the phase catalogue covers every cycle phase', async () => {
    const { ALL_PHASES } = await import('../src/core/cycle.ts');
    const phases = await listPhases();
    expect(phases.map(p => p.phase)).toEqual(ALL_PHASES);
    expect(phaseInfo('synthesize')).toMatchObject({ spends_llm: true, spawns_subagents: true, scope: 'mixed' });
    expect(phaseInfo('lint')).toMatchObject({ spends_llm: false, spawns_subagents: false, scope: 'source' });
    expect(isKnownPhase('nope')).toBe(false);
  });
});
