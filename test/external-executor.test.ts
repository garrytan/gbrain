/**
 * External executor (jobs.executor = external, src/core/executor/external/):
 * the outbox, the external adapter's refusals, the maintenance operations,
 * the signed wake push, X-Executor-Run-Id and the executor grant profile.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { JOBS_EXECUTOR_KEY } from '../src/core/executor/config.ts';
import { jobExecutorFor, recurringSchedulerFor, workSignalFor } from '../src/core/executor/registry.ts';
import { listOutboxEvents, pruneOutbox, recordOutboxEvent, OUTBOX_SETTLE_MS } from '../src/core/executor/external/outbox.ts';
import { buildWakeRequest, maybeSendWake, resolveSecretRef, validateWakeUrl, _resetWakeClockForTests, WAKE_SECRET_REF_KEY, WAKE_URL_KEY } from '../src/core/executor/external/wake.ts';
import { cyclePhaseDeadlineAt, MAINTENANCE_CALL_MAX_MS, MAINTENANCE_SLICE_MS, PROPOSE_TAKES_SLICE, maintenanceBusy, phaseHitDeadline, statsFromPhase } from '../src/core/executor/external/maintenance.ts';
import { DRAINED_JOBS, runQueuedJobsSlice, type DrainHandlers } from '../src/core/executor/external/jobs-drain.ts';
import { JobDeferredError, UnrecoverableError } from '../src/core/minions/errors.ts';
import { externalExecutorCheck } from '../src/commands/doctor/checks/external-executor.ts';
import { sliceFromSync } from '../src/core/executor/external/source-sync.ts';
import { CYCLE_DEADLINE_RESERVE_MS, effectivePhaseDeadlineMs } from '../src/core/cycle/base-phase.ts';
import { AGENTIC_PHASES, validatePagesResult } from '../src/core/executor/external/agentic-phases.ts';
import { parseExecutorRunId, withExecutorRunId } from '../src/core/executor/external/audit.ts';
import { resolveGrantProfile } from '../src/core/grants/profiles.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
afterEach(async () => {
  await engine.setConfig(JOBS_EXECUTOR_KEY, '');
  await engine.executeRaw('DELETE FROM gbrain_events', []);
  await engine.executeRaw('DELETE FROM gbrain_maintenance_runs', []);
  await engine.executeRaw('DELETE FROM gbrain_maintenance_items', []);
  await engine.executeRaw('DELETE FROM gbrain_cycle_locks', []);
});

const ctx = (over: Record<string, unknown> = {}) => ({ engine, config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, transport: 'stdio', sourceId: 'default', ...over }) as any;
const call = (name: string, params: Record<string, unknown>, over: Record<string, unknown> = {}) => operationsByName[name].handler(ctx(over), params) as Promise<any>;
const later = () => Date.now() + OUTBOX_SETTLE_MS + 1000;

describe('outbox', () => {
  test('one row per idempotency key; counting signals coalesce their counts', async () => {
    const a = await recordOutboxEvent(engine, { type: 'source_changed', sourceId: 'default', payload: { head: 'abc' }, idempotencyKey: 'k1' });
    const b = await recordOutboxEvent(engine, { type: 'source_changed', sourceId: 'default', payload: { head: 'def' }, idempotencyKey: 'k1' });
    expect(b).toEqual({ id: a.id, duplicate: true });
    await recordOutboxEvent(engine, { type: 'facts_pending', sourceId: 'default', payload: { count: 1 }, idempotencyKey: 'f' });
    await recordOutboxEvent(engine, { type: 'facts_pending', sourceId: 'default', payload: { count: 2 }, idempotencyKey: 'f' });
    const page = await listOutboxEvents(engine, { nowMs: later() });
    expect(page.events.map(e => e.type)).toEqual(['source_changed', 'facts_pending']);
    expect(page.events[0].payload).toEqual({ head: 'abc' });
    expect(page.events[1].payload).toEqual({ count: 3 });
    expect(page.events[0].cursor).toBe(String(page.events[0].id));
    expect(page.next_cursor).toBe(page.events[1].cursor);
  });

  test('cursor, limit, types and the settle window', async () => {
    for (let i = 0; i < 3; i++) await recordOutboxEvent(engine, { type: 'embed_backlog', sourceId: 'default', payload: { count: 1 }, idempotencyKey: `e${i}` });
    await recordOutboxEvent(engine, { type: 'github_webhook', sourceId: 'default', payload: { delivery_id: 'd1' }, idempotencyKey: 'g' });
    expect((await listOutboxEvents(engine, {})).events).toEqual([]); // not settled yet
    const first = await listOutboxEvents(engine, { limit: 2, nowMs: later() });
    expect(first.events.length).toBe(2);
    const rest = await listOutboxEvents(engine, { after: first.next_cursor, nowMs: later() });
    expect(rest.events.map(e => e.idempotency_key)).toEqual(['e2', 'g']);
    expect((await listOutboxEvents(engine, { types: ['github_webhook'], nowMs: later() })).events.map(e => e.payload)).toEqual([{ delivery_id: 'd1' }]);
    const empty = await listOutboxEvents(engine, { after: rest.next_cursor, nowMs: later() });
    expect(empty).toEqual({ events: [], next_cursor: rest.next_cursor });
    expect(() => listOutboxEvents(engine, { after: 'nope' })).toThrow();
  });

  test('prune drops events older than 7 days', async () => {
    await recordOutboxEvent(engine, { type: 'source_changed', sourceId: 'default', payload: {}, idempotencyKey: 'old' });
    await engine.executeRaw("UPDATE gbrain_events SET created_at = now() - interval '8 days'", []);
    await recordOutboxEvent(engine, { type: 'source_changed', sourceId: 'default', payload: {}, idempotencyKey: 'new' });
    expect(await pruneOutbox(engine)).toBe(1);
    expect((await listOutboxEvents(engine, { nowMs: later() })).events.map(e => e.idempotency_key)).toEqual(['new']);
  });
});

describe('external adapter', () => {
  test('job submission refuses with executor_external; reads still work', async () => {
    await engine.setConfig(JOBS_EXECUTOR_KEY, 'external');
    const executor = await jobExecutorFor(engine);
    expect(executor.kind).toBe('external');
    await expect(executor.submit('sync', {})).rejects.toMatchObject({ code: 'executor_external' });
    expect(await executor.get(999999)).toBeNull();
    for (const op of ['submit_job', 'retry_job', 'resume_job', 'replay_job']) {
      const err = await call(op, { name: 'sync', id: 1, data: {} }).catch(e => e);
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('executor_external');
      expect((err as OperationError).suggestion).toContain('use the external executor');
    }
  });

  test('worker, supervisor and autopilot refuse to start', async () => {
    await engine.setConfig(JOBS_EXECUTOR_KEY, 'external');
    const scheduler = await recurringSchedulerFor(engine);
    for (const component of ['worker', 'supervisor', 'autopilot'] as const) {
      expect(scheduler.refuseStart(component)).toMatchObject({ code: 'executor_external' });
    }
  });

  test('a signal becomes an outbox event; a durable signal also keeps its job row', async () => {
    await engine.setConfig(JOBS_EXECUTOR_KEY, 'external');
    const signal = await workSignalFor(engine);
    const r1 = await signal.emit({ type: 'source_changed', sourceId: 'default', payload: { head: 'h1' }, idempotencyKey: 'sc:1', job: { name: 'sync', data: { sourceId: 'default' } } });
    expect(r1.kind).toBe('event');
    const r2 = await signal.emit({ type: 'source_changed', sourceId: 'default', payload: { head: 'h1' }, idempotencyKey: 'sc:1', job: { name: 'sync', data: { sourceId: 'default' } } });
    expect(r2).toMatchObject({ kind: 'event', duplicate: true });
    const durable = await signal.emit({ type: 'ingest_received', sourceId: 'default', payload: { content_hash: 'x' }, idempotencyKey: 'ing:1', durable: true,
      job: { name: 'ingest_capture', data: { event: { kind: 'x' } }, opts: { idempotency_key: 'ing:1' } } });
    expect(durable.kind).toBe('job');
    const events = (await listOutboxEvents(engine, { nowMs: later() })).events;
    expect(events.map(e => e.type)).toEqual(['source_changed', 'ingest_received']);
    expect(events[1].payload.capture_id).toBe(String((durable as { job: { id: number } }).job.id));
    const [{ n }] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'sync'", []);
    expect(Number(n)).toBe(0);
  });
});

describe('maintenance operations', () => {
  test('list_maintenance_phases names every phase once, with its kind', async () => {
    const { phases } = await call('list_maintenance_phases', {});
    const byName = new Map<string, any>(phases.map((p: any) => [p.phase, p]));
    expect(byName.size).toBe(phases.length);
    for (const name of AGENTIC_PHASES) expect(byName.get(name)?.kind).toBe('agentic');
    for (const name of ['sync', 'embed', 'extract', 'lint', 'backlinks', 'facts_drain', 'ingest', 'jobs_drain']) expect(byName.get(name)?.kind).toBe('inline');
  });

  test('run_maintenance refuses an agentic or unknown phase', async () => {
    await expect(call('run_maintenance', { phase: 'synthesize' })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(call('run_maintenance', { phase: 'nope' })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  test('run_maintenance: the same idempotency key and cursor return the stored result', async () => {
    await call('run_maintenance', { phase: 'orphans', dry_run: true, idempotency_key: 'run-1' }); // a preview is not stored
    expect(await engine.executeRaw('SELECT 1 FROM gbrain_maintenance_runs', [])).toEqual([]);
    const first = await call('run_maintenance', { phase: 'orphans', idempotency_key: 'run-1' });
    expect(first.phase).toBe('orphans');
    expect(typeof first.done).toBe('boolean');
    expect(first.stats).toMatchObject({ processed: expect.any(Number), written: expect.any(Number), skipped: expect.any(Number), errors: expect.any(Number) });
    await engine.executeRaw("UPDATE gbrain_maintenance_runs SET result = jsonb_set(result, '{summary}', '\"stored\"')", []);
    const again = await call('run_maintenance', { phase: 'orphans', idempotency_key: 'run-1' });
    expect(again.summary).toBe('stored');
  });

  test('run_maintenance answers maintenance_busy with retry_after_ms while the cycle lease is held', async () => {
    const { MinionQueue } = await import('../src/core/minions/queue.ts');
    await new MinionQueue(engine).add('ingest_capture', { event: { kind: 'test' } });
    await engine.executeRaw(`INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, ttl_expires_at, last_refreshed_at, acquisition_token)
      VALUES ('gbrain-cycle', 1, 'other-host', now() + interval '20 minutes', now(), gen_random_uuid())`, []);
    try {
      const err = await call('run_maintenance', { phase: 'ingest' }).catch(e => e);
      expect(err).toBeInstanceOf(OperationError);
      expect(err.toJSON()).toMatchObject({ code: 'maintenance_busy', retry_after_ms: expect.any(Number) });
      expect(err.retryAfterMs).toBeGreaterThanOrEqual(5000);
      expect(err.retryAfterMs).toBeLessThanOrEqual(300000);
    } finally {
      await engine.executeRaw("DELETE FROM minion_jobs WHERE name = 'ingest_capture'", []);
    }
    expect(maintenanceBusy(1000).toJSON()).toMatchObject({ code: 'maintenance_busy', retry_after_ms: 5000 });
  });

  test('a brain-wide phase that finds the lease held is busy, not skipped and done', async () => {
    await engine.executeRaw(`INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, ttl_expires_at, last_refreshed_at, acquisition_token)
      VALUES ('gbrain-cycle', 1, 'other-host', now() + interval '20 minutes', now(), gen_random_uuid())`, []);
    await expect(call('run_maintenance', { phase: 'synthesize_concepts', source_id: 'default', idempotency_key: 'busy-1' })).rejects.toMatchObject({ code: 'maintenance_busy' });
    const [{ n }] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM gbrain_maintenance_runs', []);
    expect(Number(n)).toBe(0); // nothing stored: the retry runs the phase
  });

  test('stats are read from a phase result best-effort', () => {
    expect(statsFromPhase({ phase: 'embed', status: 'ok', duration_ms: 1, summary: '', details: { embedded: 4, skipped: 1, cost_usd: 0.25 } } as any))
      .toEqual({ processed: 0, written: 4, skipped: 1, errors: 0, spent_usd: 0.25 });
  });
});

describe('queued jobs without a worker', () => {
  const slice = (handlers: DrainHandlers, over: Partial<Parameters<typeof runQueuedJobsSlice>[2]> = {}) =>
    runQueuedJobsSlice(engine, DRAINED_JOBS, { deadlineAtMs: Date.now() + 20_000, signal: new AbortController().signal, dryRun: false, handlers, ...over });
  const add = async (name: string, data: Record<string, unknown> = {}, opts: Record<string, unknown> = {}) => {
    const { MinionQueue } = await import('../src/core/minions/queue.ts');
    return (await new MinionQueue(engine).add(name, data, opts)).id;
  };
  const row = async (id: number) => (await engine.executeRaw<{ status: string; attempts_made: number; error_text: string | null; result: any }>(
    'SELECT status, attempts_made, error_text, result FROM minion_jobs WHERE id = $1', [id]))[0];
  afterEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs', []); });

  test('runs the listed jobs and leaves every other kind alone', async () => {
    const ran: string[] = [];
    const done = await add('facts-absorb', { slug: 'a' });
    const other = await add('lint', {});
    const r = await slice({ 'facts-absorb': async job => { ran.push(String(job.data.slug)); return { ok: 1 }; } });
    expect(r).toMatchObject({ done: true, status: 'ok', stats: { processed: 1, written: 1, skipped: 0, errors: 0 } });
    expect(ran).toEqual(['a']);
    expect(await row(done)).toMatchObject({ status: 'completed', result: { ok: 1 } });
    expect((await row(other)).status).toBe('waiting');
  });

  test('a deferred job waits without a spent attempt; a failure retries; an unrecoverable one is dead', async () => {
    const deferred = await add('facts-absorb', {}, { max_attempts: 3 });
    const failing = await add('sync', {}, { max_attempts: 3 });
    const fatal = await add('extract', {}, { max_attempts: 3 });
    const r = await slice({
      'facts-absorb': async () => { throw new JobDeferredError('no_key', 'no key', 60_000); },
      sync: async () => { throw new Error('boom'); },
      extract: async () => { throw new UnrecoverableError('never'); },
    });
    expect(r).toMatchObject({ done: true, status: 'warn', stats: { processed: 3, written: 0, skipped: 1, errors: 2 } });
    expect(await row(deferred)).toMatchObject({ status: 'delayed', attempts_made: 0 });
    expect(await row(failing)).toMatchObject({ status: 'delayed', attempts_made: 1, error_text: 'boom' });
    expect((await row(fatal)).status).toBe('dead');
  });

  test('promotes a due delayed job and requeues one whose runner died', async () => {
    const delayed = await add('sync');
    const orphan = await add('facts-absorb');
    const { MinionQueue } = await import('../src/core/minions/queue.ts');
    expect((await new MinionQueue(engine).claim('gone', 120_000, 'default', ['facts-absorb']))?.id).toBe(orphan);
    await engine.executeRaw("UPDATE minion_jobs SET lock_until = now() - interval '1 hour' WHERE id = $1", [orphan]);
    await engine.executeRaw("UPDATE minion_jobs SET status = 'delayed', delay_until = now() - interval '1 minute' WHERE id = $1", [delayed]);
    const r = await slice({ sync: async () => ({}), 'facts-absorb': async () => ({}) });
    expect(r.stats.written).toBe(2);
    expect([(await row(delayed)).status, (await row(orphan)).status]).toEqual(['completed', 'completed']);
  });

  test('max_items and a spent deadline ask for another slice; a dry run claims nothing', async () => {
    const id = await add('sync', { n: 1 });
    await add('sync', { n: 2 });
    expect(await slice({}, { dryRun: true })).toMatchObject({ done: true, status: 'skipped', stats: { skipped: 2 } });
    expect(await slice({ sync: async () => ({}) }, { deadlineAtMs: Date.now() - 1 })).toMatchObject({ done: false, stats: { processed: 0 } });
    expect((await row(id)).status).toBe('waiting');
    expect(await slice({ sync: async () => ({}) }, { maxItems: 1 })).toMatchObject({ done: false, stats: { processed: 1 } });
  });

  test('run_maintenance jobs_drain runs the built-in handlers', async () => {
    const id = await add('sync', { sourceId: 'no-such-source' }, { max_attempts: 1 });
    expect(await call('run_maintenance', { phase: 'jobs_drain' })).toMatchObject({ phase: 'jobs_drain', done: true, stats: { processed: 1, errors: 1 } });
    expect((await row(id)).error_text).toContain('no-such-source');
  });

  test('doctor warns about a job that has waited over 6 hours', async () => {
    await engine.setConfig(JOBS_EXECUTOR_KEY, 'external');
    const id = await add('facts-absorb');
    expect((await externalExecutorCheck(engine)).status).toBe('ok');
    await engine.executeRaw("UPDATE minion_jobs SET created_at = now() - interval '7 hours' WHERE id = $1", [id]);
    expect(await externalExecutorCheck(engine)).toMatchObject({ status: 'warn', message: expect.stringContaining('jobs_drain') });
  });
});

describe('sync of a named source', () => {
  const addSource = (id: string, config: Record<string, unknown>) => engine.executeRaw(
    'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::text::jsonb) ON CONFLICT (id) DO UPDATE SET config=EXCLUDED.config', [id, JSON.stringify(config)]);

  test('a Slack source syncs through its connector, not the brain checkout', async () => {
    await addSource('slack-exec', { kind: 'slack', s_record: 'database', federated: false, s_channels: ['C0EXAMPLE1'] });
    const outcome = await withEnv({ GBRAIN_SLACK_BOT_TOKEN: undefined }, () =>
      call('run_maintenance', { phase: 'sync', source_id: 'slack-exec' }).then(r => JSON.stringify(r), e => String(e?.message ?? e)));
    // Reaching the connector without a token names Slack; the cycle phase would answer no_brain_dir.
    expect(outcome).toMatch(/slack/i);
    expect(outcome).not.toContain('requires a local brain directory');
  });

  test('a source with automatic sync off is skipped', async () => {
    await addSource('sync-off', { syncEnabled: false });
    expect(await call('run_maintenance', { phase: 'sync', source_id: 'sync-off' })).toMatchObject({ done: true, status: 'skipped', summary: expect.stringContaining('syncEnabled=false') });
  });

  test('only a spent slice asks for another one', () => {
    const base = { fromCommit: null, toCommit: '', added: 1, modified: 2, deleted: 0, renamed: 0, chunksCreated: 3, embedded: 0, pagesAffected: [] };
    expect(sliceFromSync('s', { ...base, status: 'synced' } as any)).toMatchObject({ done: true, status: 'ok', stats: { written: 3, errors: 0 } });
    expect(sliceFromSync('s', { ...base, status: 'partial', reason: 'timeout' } as any)).toMatchObject({ done: false, status: 'warn' });
    expect(sliceFromSync('s', { ...base, status: 'partial', reason: 'connector_item_failures', failedFiles: 2 } as any)).toMatchObject({ done: true, status: 'warn', stats: { errors: 2 } });
  });
});

describe('checkout of a file phase', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-exec-checkout-'));
  writeFileSync(join(dir, 'page.md'), '# No frontmatter\n');
  const setPath = (id: string, path: string | null) => engine.executeRaw(
    'INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2) ON CONFLICT (id) DO UPDATE SET local_path=EXCLUDED.local_path', [id, path]);
  const lint = (source_id: string) => call('run_maintenance', { phase: 'lint', source_id, dry_run: true });
  afterEach(async () => { await setPath('default', null); await engine.unsetConfig('sync.repo_path'); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('the default source uses its own local_path without sync.repo_path', async () => {
    await setPath('default', dir);
    expect(await lint('default')).toMatchObject({ done: true, summary: expect.stringContaining('issue(s) found') });
  });

  test('the default source without a local_path still falls back to sync.repo_path', async () => {
    await engine.setConfig('sync.repo_path', dir);
    expect(await lint('default')).toMatchObject({ summary: expect.stringContaining('issue(s) found') });
  });

  test('a recorded checkout that is gone fails the phase instead of skipping it', async () => {
    await setPath('default', join(dir, 'gone'));
    expect(await lint('default')).toMatchObject({ status: 'fail' });
  });

  test('another source without a local_path never runs on the default checkout', async () => {
    await engine.setConfig('sync.repo_path', dir);
    await setPath('no-path', null);
    expect(await lint('no-path')).toMatchObject({ status: 'skipped', summary: expect.stringContaining('requires a local brain directory') });
  });
});

describe('maintenance slice completion', () => {
  const r = (details: Record<string, unknown>, summary = '') => ({ phase: 'grade_takes', status: 'ok', duration_ms: 1, summary, details } as any);

  test('false stop flags and budget config keys do not keep a phase unfinished', () => {
    expect(phaseHitDeadline(r({ deadline_hit: false, budget_exhausted: false, time_budget_ms: 300000 }))).toBe(false);
    expect(phaseHitDeadline(r({ graded: 0 }, 'grade_takes: nothing to grade (time budget 5 min)'))).toBe(false);
    expect(phaseHitDeadline(null)).toBe(false);
  });

  test('a spent cost budget ends the phase instead of asking for another slice', () => {
    expect(phaseHitDeadline(r({ budget_exhausted: true }))).toBe(false);
  });

  test('a real deadline asks for another slice', () => {
    expect(phaseHitDeadline(r({ deadline_hit: true }))).toBe(true);
    expect(phaseHitDeadline(r({ skipped_by_brain_wide_walltime: true }))).toBe(true);
    expect(phaseHitDeadline(r({ stopped_reason: 'time_budget' }))).toBe(true);
    expect(phaseHitDeadline(r({ reason: 'deadline' }))).toBe(true);
    expect(phaseHitDeadline(r({ stopped_reason: null }))).toBe(false);
  });
});

describe('maintenance slice deadline', () => {
  test('a reserve-aware cycle phase gets the whole slice to work in', () => {
    const now = 1_000_000;
    // grade_takes / calibration_profile / propose_takes / facts_drain all
    // subtract CYCLE_DEADLINE_RESERVE_MS; a slice shorter than the reserve
    // left them no time, so they skipped on every call.
    expect(effectivePhaseDeadlineMs(Number.MAX_SAFE_INTEGER, cyclePhaseDeadlineAt(now), now)).toBe(MAINTENANCE_SLICE_MS);
    expect(cyclePhaseDeadlineAt(now) - CYCLE_DEADLINE_RESERVE_MS - now).toBeGreaterThan(0);
  });

  test('propose_takes keeps room for a model call and ends before the abort', () => {
    expect(PROPOSE_TAKES_SLICE.budgetMs).toBeLessThan(MAINTENANCE_CALL_MAX_MS);
    expect(PROPOSE_TAKES_SLICE.minCallMs).toBeLessThan(PROPOSE_TAKES_SLICE.budgetMs / 2);
  });

  test('one call stays under a 90 s executor timeout', () => {
    expect(MAINTENANCE_CALL_MAX_MS).toBeLessThan(90_000);
  });
});

describe('agentic phases', () => {
  test('patterns: plan offers one item over recent reflections; submit writes under the prefix once', async () => {
    for (let i = 0; i < 3; i++) {
      await engine.putPage(`wiki/personal/reflections/r-${i}`, { type: 'note', title: `R${i}`, compiled_truth: `Reflection ${i} about deep work and focus.`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    }
    const plan = await call('plan_maintenance', { phase: 'patterns' });
    expect(plan.items.length).toBe(1);
    const item = plan.items[0];
    expect(item.slug_prefixes).toEqual(['wiki/personal/patterns']);
    expect(item.context.reflections.length).toBe(3);
    expect(plan.done).toBe(true);

    await expect(call('submit_maintenance_result', { phase: 'patterns', item_id: item.item_id, idempotency_key: 's1',
      result: { pages: [{ slug: 'people/alice-example', title: 'x', body: 'y' }] } })).rejects.toMatchObject({ code: 'invalid_params' });

    const result = { pages: [{ slug: 'wiki/personal/patterns/focus', title: 'Focus', body: 'Recurring theme: [[wiki/personal/reflections/r-0]].' }] };
    const out = await call('submit_maintenance_result', { phase: 'patterns', item_id: item.item_id, idempotency_key: 's1', result });
    expect(out).toEqual({ accepted: true, written: ['wiki/personal/patterns/focus'] });
    const page = await engine.getPage('wiki/personal/patterns/focus', { sourceId: 'default' });
    expect(page?.frontmatter?.maintenance_item).toBe(item.item_id);
    const [row] = await engine.executeRaw<{ trust_tier: string }>("SELECT trust_tier FROM pages WHERE slug = 'wiki/personal/patterns/focus'", []);
    expect(row.trust_tier).not.toBe('owner');

    expect(await call('submit_maintenance_result', { phase: 'patterns', item_id: item.item_id, idempotency_key: 's1', result })).toEqual(out);
    expect(await call('submit_maintenance_result', { phase: 'patterns', item_id: item.item_id, idempotency_key: 's2', result }))
      .toEqual({ accepted: false, written: [], reason: 'already_submitted' });
    expect((await call('plan_maintenance', { phase: 'patterns' })).items).toEqual([]);
  });

  test('a result never overwrites a page this pipeline did not write', async () => {
    await engine.putPage('wiki/personal/patterns/mine', { type: 'note', title: 'Mine', compiled_truth: 'Owner text.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    for (let i = 0; i < 3; i++) {
      await engine.putPage(`wiki/personal/reflections/q-${i}`, { type: 'note', title: `Q${i}`, compiled_truth: `More ${i}.`, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    }
    const [item] = (await call('plan_maintenance', { phase: 'patterns' })).items;
    const out = await call('submit_maintenance_result', { phase: 'patterns', item_id: item.item_id, idempotency_key: 'k',
      result: { pages: [{ slug: 'wiki/personal/patterns/mine', title: 'Mine', body: 'Agent text.' }] } });
    expect(out).toEqual({ accepted: true, written: [] });
    expect((await engine.getPage('wiki/personal/patterns/mine', { sourceId: 'default' }))?.compiled_truth).toBe('Owner text.');
  });

  test('result validation', () => {
    expect(() => validatePagesResult({}, ['a'])).toThrow();
    expect(() => validatePagesResult({ pages: [{ slug: '../x', body: 'b' }] }, ['a'])).toThrow();
    expect(() => validatePagesResult({ pages: [{ slug: 'a/x', body: '' }] }, ['a'])).toThrow();
    expect(() => validatePagesResult({ pages: [{ slug: 'ab/x', body: 'b' }] }, ['a'])).toThrow();
    expect(validatePagesResult({ pages: [{ slug: 'a/x', body: 'b', tags: ['ok', 'not ok'] }] }, ['a'])).toEqual([{ slug: 'a/x', title: 'x', body: 'b', type: 'note', tags: ['ok'] }]);
  });

  test('plan_maintenance refuses an inline phase; submit refuses an unknown item', async () => {
    await expect(call('plan_maintenance', { phase: 'sync' })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(call('submit_maintenance_result', { phase: 'drift', item_id: 'nope', idempotency_key: 'k', result: { drifted: false, confidence: 0 } }))
      .rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('list_events op', () => {
  test('source-bound remote callers see their own sources and brain-wide events only', async () => {
    await recordOutboxEvent(engine, { type: 'source_changed', sourceId: 'default', payload: {}, idempotencyKey: 'a' });
    await recordOutboxEvent(engine, { type: 'source_changed', sourceId: 'other', payload: {}, idempotencyKey: 'b' });
    await engine.executeRaw("UPDATE gbrain_events SET created_at = now() - interval '1 minute'", []);
    const local = await call('list_events', {});
    expect(local.events.length).toBe(2);
    const remote = await call('list_events', {}, { remote: true, auth: { clientId: 'c', scopes: ['read', 'executor'], allowedSources: ['default'] } });
    expect(remote.events.map((e: any) => e.source_id)).toEqual(['default']);
  });
});

describe('wake push', () => {
  const secret = 's'.repeat(40);
  test('signature is hex HMAC-SHA256 over ts.nonce.body', () => {
    const req = buildWakeRequest({ url: 'https://executor.example/hooks/gbrain-wake', secret, brainId: 'host', cursorHint: '42', nowMs: 1_700_000_000_000, nonce: 'n1' });
    expect(JSON.parse(req.body)).toEqual({ brain_id: 'host', cursor_hint: '42' });
    expect(req.headers['X-Gbrain-Timestamp']).toBe('1700000000');
    expect(req.headers['X-Gbrain-Signature']).toBe(createHmac('sha256', secret).update(`1700000000.n1.${req.body}`).digest('hex'));
  });

  test('secret refs and URLs are validated', () => {
    expect(() => resolveSecretRef(secret)).toThrow();
    expect(() => resolveSecretRef('env:WAKE_SECRET', {})).toThrow();
    expect(resolveSecretRef('env:WAKE_SECRET', { WAKE_SECRET: secret })).toBe(secret);
    expect(() => validateWakeUrl('http://executor.example/wake')).toThrow();
    expect(validateWakeUrl('http://127.0.0.1:8080/wake')).toBe('http://127.0.0.1:8080/wake');
  });

  test('sends once configured, rate-limited, never throws', async () => {
    _resetWakeClockForTests();
    const sent: any[] = [];
    const fetch = async (url: string, init: any) => { sent.push({ url, init }); return { ok: true, status: 202 }; };
    expect(await maybeSendWake(engine, '1', { fetch })).toBe('not_configured');
    await engine.setConfig(WAKE_URL_KEY, 'https://executor.example/hooks/gbrain-wake');
    await engine.setConfig(WAKE_SECRET_REF_KEY, 'env:WAKE_SECRET');
    try {
      expect(await maybeSendWake(engine, '1', { fetch, env: { WAKE_SECRET: secret }, nowMs: 10_000 })).toBe('sent');
      expect(await maybeSendWake(engine, '2', { fetch, env: { WAKE_SECRET: secret }, nowMs: 10_500 })).toBe('rate_limited');
      expect(await maybeSendWake(engine, '3', { fetch: async () => { throw new Error('down'); }, env: { WAKE_SECRET: secret }, nowMs: 20_000 })).toBe('failed');
      expect(sent.length).toBe(1);
      expect(sent[0].init.headers['X-Gbrain-Nonce']).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      await engine.setConfig(WAKE_URL_KEY, '');
      await engine.setConfig(WAKE_SECRET_REF_KEY, '');
    }
  });
});

describe('audit and grants', () => {
  test('X-Executor-Run-Id is a bounded label merged into the audit params', () => {
    expect(parseExecutorRunId(' run_01:abc ')).toBe('run_01:abc');
    expect(parseExecutorRunId('bad value')).toBeUndefined();
    expect(parseExecutorRunId('x'.repeat(129))).toBeUndefined();
    expect(withExecutorRunId({ op: 'list_events' }, 'r1')).toEqual({ op: 'list_events', executor_run_id: 'r1' });
    expect(withExecutorRunId(null, 'r1')).toEqual({ params: null, executor_run_id: 'r1' });
    expect(withExecutorRunId({ a: 1 }, undefined)).toEqual({ a: 1 });
  });

  test('the executor profile: read + executor scopes and an explicit operation snapshot', () => {
    const grant = resolveGrantProfile({ profile: 'executor', sourceId: 'default' });
    expect(grant.scopes).toEqual(['read', 'executor']);
    for (const op of ['list_events', 'run_maintenance', 'plan_maintenance', 'submit_maintenance_result', 'list_maintenance_phases']) expect(grant.allowedOperations).toContain(op);
    for (const op of ['put_page', 'submit_job', 'delete_page']) expect(grant.allowedOperations).not.toContain(op);
    expect(grant.federatedRead).toEqual(['default']);
  });
});
