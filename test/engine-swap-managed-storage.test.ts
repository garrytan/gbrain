/**
 * The engine swap refuses a brain that uses managed storage (docs/guides/engine-swap.md#managed_storage).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a managed brain from a swap the Rust engine cannot finish: Rust never
 * holds managed storage, and the cutover writes `persistence_brain.enabled` with raw SQL Rust refuses, so the swap
 * would fail after the write fence is up. (2) Fails when `gbrain engine swap --to rust --plan` shows a plan, reads a
 * readiness criterion or writes anything for a brain whose `persistence_brain.enabled` is true, or when the refusal
 * loses its reason, exit code, next step or guide anchor. (3) No existing test sets managed storage on a swap. (4) No
 * seam: a real PGLite brain (Postgres too when DATABASE_URL is set) and the real command; only the shadow status
 * reader is injected, to prove it is never called.
 *
 * The epoch re-check (docs/guides/engine-swap.md#evidence_epoch_changed): (1) protects the swap gate from a false READY
 * judged on a superseded evidence epoch. (2) Fails when a new epoch that opens during the last storage-mode check still
 * gives a plan (READY on the old epoch) instead of the retryable `evidence_epoch_changed` refusal. (3) No existing test
 * changes the epoch between the status read and that check. (4) The epoch opens inside the brain's own storage-mode
 * query (the engine's executeRaw), so the order is the real one, not a mocked plan.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import type { ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

interface Run { code: number; stdout: string; error: string; statusReads: number }

async function swapPlan(engine: BrainEngine, json = true, duringStatusRead: () => Promise<unknown> = async () => undefined): Promise<Run> {
  let stdout = '';
  let error = '';
  let statusReads = 0;
  const code = await runEngineSwap(['--to', 'rust', '--plan', ...(json ? ['--json'] : [])], {
    openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
    readShadowStatus: async () => { statusReads++; await duringStatusRead(); return null; }, resolveBrain: () => 'host',
    env: {}, home: '', now: new Date('2026-11-22T00:00:00Z'),
    out: t => { stdout += t; },
    writeError: (e, o) => {
      const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false });
      error = (o.json ? r.stdout : r.stderr) ?? r.stdout ?? r.stderr ?? '';
      return r.exitCode;
    },
  });
  return { code, stdout, error, statusReads };
}

/** A shadow status that passes every criterion on 2026-12-01 (test/engine-swap-readiness.test.ts), for epoch `epoch`. */
function readyStatus(epoch: string, started: string): ShadowStatus {
  return {
    epoch_id: epoch, epoch_started_at: started,
    follower: { state: 'following', lag_ms: 0, lag_ms_p99_24h: 900, lag_ms_p99_epoch: 1200, queue_depth: 0, applied_rows: 5000, coverage_watermark: { valid: true, through: 'x', invalidated_reason: null } },
    reconcile: { state: 'idle', consecutive_clean_full_passes: 3, last_clean_full_pass_at: '2026-11-30T12:00:00Z' },
    write_comparisons: { state: 'on', sample_rate: 1, comparable: 1500, unexplained_difference: 0, uncomparable: 2, capability_missing: 0 },
    fingerprints: { checked_rows: 900, mismatches: 0, probe: { state: 'pass', checked_at: '2026-11-30T00:00:00Z', server_version: '16', collation: 'C' } },
    allocators: { verified: true, checked_at: '2026-11-30T00:00:00Z' },
    seed: { seed_id: 's', finished_at: '2026-11-10T01:00:00Z', unseeded_gap_rows_total: 0 },
    reads: { ops: [{ op: 'search', successful: 8000, minimum: 1000 }, { op: 'get_page', successful: 4000, minimum: 1000 }], capability_missing_7d: 0, rust_error_unresolved_7d: 0, diverged_unexplained_7d: 0 },
    search: { trigram_exact_disagreements: 0, keyword_title: { ranker: 'ts_rank', exact_disagreements: 0 }, vector_recall_at_10: 0.99, primary_recall_at_10: 0.985 },
    privacy_diverged: 0,
    bench: { pairs: 150, rust_no_worse: true, filtered_vector_margin_met: true, losses: [] },
    child: { panics: 0, faults: 0 },
    drills: { backup_restore_passed: true, eval_gates_e1_e3: true },
    eligibility: { writer_hosts_7d: 1, unknown_writer_paths: 0, team_brain: false, preview_target: true },
  };
}

/** The real plan command on a brain whose shadow is READY on epoch e1. With `rotate`, a new candidate opens epoch e2
 * during the brain's next SQL statement after the first status read: the last storage-mode check. */
async function readyPlan(engine: BrainEngine, rotate: boolean): Promise<Run> {
  let stdout = '';
  let error = '';
  let statusReads = 0;
  let epoch = 'e1';
  const wrapped = Object.assign(Object.create(engine), {
    disconnect: async () => undefined,
    executeRaw: async (...args: Parameters<BrainEngine['executeRaw']>) => {
      const rows = await engine.executeRaw(...args);
      if (rotate && statusReads >= 1) epoch = 'e2';
      return rows;
    },
  }) as BrainEngine;
  const code = await runEngineSwap(['--to', 'rust', '--plan', '--json'], {
    openEngine: async () => wrapped,
    readShadowStatus: async () => { statusReads++; return epoch === 'e1' ? readyStatus('e1', '2026-11-10T00:00:00Z') : readyStatus('e2', '2026-12-01T00:00:00Z'); },
    resolveBrain: () => 'host', env: {}, home: '', now: new Date('2026-12-01T00:00:00Z'),
    out: t => { stdout += t; },
    writeError: (e, o) => {
      const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false });
      error = (o.json ? r.stdout : r.stderr) ?? r.stdout ?? r.stderr ?? '';
      return r.exitCode;
    },
  });
  return { code, stdout, error, statusReads };
}

/** Every persistence row the swap could touch, as text, so "nothing was written" is checked, not assumed. */
async function persistenceSnapshot(engine: BrainEngine): Promise<string> {
  const rows = await engine.executeRaw<{ t: string }>(
    `SELECT (SELECT to_jsonb(b)::text FROM persistence_brain b WHERE singleton=1) AS t
     UNION ALL SELECT count(*)::text FROM persistence_worktree_refreshes`);
  return rows.map(r => r.t).join('|');
}

for (const kind of testBackends()) {
describe(`engine swap refuses a brain that uses managed storage (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; close = () => e.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close(); });
  beforeEach(async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  });

  test('a managed brain is refused with managed_storage, before any criterion is read, and nothing is written', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const before = await persistenceSnapshot(engine);
    const run = await swapPlan(engine);
    expect(run.code).toBe(3);
    expect(run.stdout).toBe('');
    expect(run.statusReads).toBe(0);
    const env = JSON.parse(run.error);
    expect(env.code).toBe('engine_swap_refused');
    expect(env.reason).toBe('managed_storage');
    expect(env.class).toBe('consent');
    expect(env.docs).toBe('https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
    expect(env.fix.next).toBe('ask_user');
    expect(env.fix.verify.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']);
    expect(String(env.fix.user_message)).toContain('managed storage');
    expect(String(env.detail)).toContain('The current engine keeps authority; nothing was written.');
    expect(await persistenceSnapshot(engine)).toBe(before);
  });

  // The plan waits up to a minute for settled shadow status after its first storage-mode check. Managed storage turned
  // on during that wait must still refuse: the 5-day minimum is never granted from the check made before the wait.
  test('managed storage turned on during the settled-status wait is refused with managed_storage', async () => {
    const run = await swapPlan(engine, true, () => engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'));
    expect(run.statusReads).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.code).toBe(3);
    const env = JSON.parse(run.error);
    expect(env.code).toBe('engine_swap_refused');
    expect(env.reason).toBe('managed_storage');
  });

  test('the human-readable refusal names managed storage and the guide', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const run = await swapPlan(engine, false);
    expect(run.code).toBe(3);
    expect(run.stdout).toBe('');
    expect(run.error).toContain('Error [engine_swap_refused]: The swap is refused: this brain uses managed storage');
    expect(run.error).toContain('Docs: https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#managed_storage');
  });

  test('an unmanaged brain still gets its plan', async () => {
    const run = await swapPlan(engine);
    expect(run.code).toBe(0);
    expect(run.statusReads).toBe(2);
    expect(JSON.parse(run.stdout).from).toBe(kind);
  });

  test('a READY shadow on a stable epoch gives a READY plan after the epoch re-check', async () => {
    const run = await readyPlan(engine, false);
    expect(run.error).toBe('');
    expect(run.code).toBe(0);
    expect(run.statusReads).toBe(2);
    expect(JSON.parse(run.stdout).verdict).toBe('READY');
  });

  // The status (a file) and the storage mode (a row) share no snapshot. A new candidate that opens an epoch during the
  // last storage-mode check must refuse, retryably: a plan judged on the earlier epoch would say READY on stale evidence.
  test('an epoch that opens during the last storage-mode check refuses evidence_epoch_changed, never READY on the old epoch', async () => {
    const before = await persistenceSnapshot(engine);
    const run = await readyPlan(engine, true);
    expect(run.stdout).toBe('');
    expect(run.statusReads).toBe(2);
    expect(run.code).toBe(1);
    const env = JSON.parse(run.error);
    expect(env.code).toBe('engine_swap_refused');
    expect(env.reason).toBe('evidence_epoch_changed');
    expect(env.class).toBe('retryable');
    expect(env.docs).toBe('https://github.com/garrytan/gbrain/blob/master/docs/guides/engine-swap.md#evidence_epoch_changed');
    expect(env.fix.next).toBe('run');
    expect(env.fix.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']);
    expect(String(env.detail)).toContain('epoch before: e1; epoch after: e2');
    expect(await persistenceSnapshot(engine)).toBe(before);
  });
});
}
