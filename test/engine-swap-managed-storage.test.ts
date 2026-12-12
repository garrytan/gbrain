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
 * judged on a superseded evidence epoch, on a brain whose managed storage turned on after the last storage-mode check,
 * or on an older status than one the plan read. (2) Fails when a new epoch that opens during the last storage-mode check
 * still gives a plan, when any awaited read follows that check (managed storage turned on during it gets the 2-day
 * minimum), or when a later same-epoch status the plan read is dropped for an earlier one. (3) No existing test
 * changes the epoch or the storage mode between the status read and the verdict. (4) The epoch opens and managed
 * storage turns on inside the brain's own queries (the engine's executeRaw), so the order is the real one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import type { ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { testBackends } from './helpers/test-backends.ts';
import { noSeedGaps } from './helpers/swap-ready-status.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { swapRecordPath, SWAP_RECORD_VERSION } from '../src/commands/engine-swap-world/record.ts';
import { shadowBrainKey } from '../src/shadow/state.ts';
import { toEngineConfig, type GBrainConfig } from '../src/core/config.ts';
import { withEnv } from './helpers/with-env.ts';
import { fencePrimary } from '../src/core/engine-swap/fence.ts';
import { dropGraduationFence, graduationFenceStatus, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { localHostId } from '../src/core/persistence/identity.ts';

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

interface Trace extends Run { events: string[]; handed: ShadowStatus[] }
interface TraceHooks {
  /** The status the n-th status read returns (default: READY on the current epoch). */
  status?: (n: number, epoch: string) => ShadowStatus;
  /** Runs inside the n-th status read, before it returns. */
  duringStatus?: (n: number) => Promise<unknown>;
  /** Runs right after the m-th storage-mode query returns, with a setter for the epoch the files name. */
  afterMode?: (m: number, setEpoch: (id: string) => void) => void;
}

/** The real plan command on a brain whose shadow is READY on epoch e1, recording the order of its reads: `mode` (the
 * brain's own storage-mode query, through the engine's executeRaw), `status` (a shadow status read) and `epoch` (the
 * epoch-file re-check). `handed` is every status document the plan was given, in order. */
async function tracedPlan(engine: BrainEngine, hooks: TraceHooks = {}): Promise<Trace> {
  let stdout = '';
  let error = '';
  let statusReads = 0;
  let modes = 0;
  let epoch = 'e1';
  const events: string[] = [];
  const handed: ShadowStatus[] = [];
  const wrapped = Object.assign(Object.create(engine), {
    disconnect: async () => undefined,
    executeRaw: async (...args: Parameters<BrainEngine['executeRaw']>) => {
      const rows = await engine.executeRaw(...args);
      if (/FROM persistence_brain\b/.test(String(args[0]))) { events.push('mode'); hooks.afterMode?.(++modes, (id) => { epoch = id; }); }
      return rows;
    },
  }) as BrainEngine;
  const code = await runEngineSwap(['--to', 'rust', '--plan', '--json'], {
    openEngine: async () => wrapped,
    readShadowStatus: async () => {
      const n = ++statusReads;
      events.push('status');
      await hooks.duringStatus?.(n);
      const doc = hooks.status ? hooks.status(n, epoch) : readyStatus(epoch, epoch === 'e1' ? '2026-11-10T00:00:00Z' : '2026-12-01T00:00:00Z');
      handed.push(doc);
      return doc;
    },
    readEpochId: () => { events.push('epoch'); return epoch; },
    readGapEvidence: noSeedGaps, // criterion 1 judges the plan's fresh gap count

    resolveBrain: () => 'host', env: {}, home: '', now: new Date('2026-12-01T00:00:00Z'),
    out: t => { stdout += t; },
    writeError: (e, o) => {
      const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false });
      error = (o.json ? r.stdout : r.stderr) ?? r.stdout ?? r.stderr ?? '';
      return r.exitCode;
    },
  });
  return { code, stdout, error, statusReads, events, handed };
}

/** What the plan did after its last storage-mode query: only reads that cannot wait (the epoch-file re-check). */
const afterLastMode = (events: string[]): string[] => events.slice(events.lastIndexOf('mode') + 1);

async function managedNow(engine: BrainEngine): Promise<boolean> {
  const rows = await engine.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1');
  return rows[0]?.enabled === true;
}

/** Every persistence row the swap could touch, as text, so "nothing was written" is checked, not assumed. */
async function persistenceSnapshot(engine: BrainEngine): Promise<string> {
  const rows = await engine.executeRaw<{ t: string }>(
    `SELECT (SELECT to_jsonb(b)::text FROM persistence_brain b WHERE singleton=1) AS t
     UNION ALL SELECT count(*)::text FROM persistence_worktree_refreshes`);
  return rows.map(r => r.t).join('|');
}

interface Resumed { code: number; doc: Record<string, any> | null; stdout: string; started: boolean }

/**
 * `gbrain engine swap --to rust --resume` (plus `extra`) on `engine`, with a run record in `state` under a fresh GBRAIN_HOME.
 * The run itself is never reached: the first state it would start throws, and `started` says whether it did.
 */
async function resumeRecorded(engine: BrainEngine, record: Record<string, unknown>, extra: string[] = [], env: Record<string, string> = {}): Promise<Resumed> {
  const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-resume-'));
  const config = { engine: 'pglite' as const, database_path: join(gh, 'brain.pglite') };
  mkdirSync(join(gh, '.gbrain'), { recursive: true });
  writeFileSync(join(gh, '.gbrain', 'config.json'), JSON.stringify(config));
  let error = '';
  let stdout = '';
  let started = false;
  try {
    const code = await withEnv({ GBRAIN_HOME: gh, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, async () => {
      const recordPath = swapRecordPath(shadowBrainKey(toEngineConfig(config as never))!);
      mkdirSync(dirname(recordPath), { recursive: true });
      writeFileSync(recordPath, JSON.stringify({ version: SWAP_RECORD_VERSION, plan_hash: 'abcd1234abcd1234', policy_hash: 'p', brain: { key: 'k', engine: 'pglite', database_path: config.database_path }, rust_store: '', shadow_dir: '', started_at: '2026-11-22T00:00:00Z', updated_at: '2026-11-22T00:00:00Z', error: null, ...record }));
      return runEngineSwap(['--to', 'rust', '--resume', ...extra, '--json'], {
        openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
        readShadowStatus: async () => null, resolveBrain: () => 'host', env, home: '', now: new Date('2026-11-22T00:00:00Z'),
        run: { brainInUse: () => false, beforeState: () => { started = true; throw new Error('the run started'); }, addonCheck: async () => null },
        out: t => { stdout += t; },
        writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
      });
    });
    return { code, doc: error ? JSON.parse(error) : null, stdout, started };
  } finally {
    rmSync(gh, { recursive: true, force: true });
  }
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
  // on during that wait must still refuse: the 2-day minimum is never granted from the check made before the wait.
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
    expect(run.statusReads).toBe(1);
    expect(JSON.parse(run.stdout).from).toBe(kind);
  });

  // The order is the guarantee: after the last storage-mode query the plan makes only the epoch-file re-check, which
  // cannot wait (it returns a value, not a promise), and then judges. Nothing can turn managed storage on in between.
  test('a READY shadow on a stable epoch gives a READY plan; after the last storage-mode check only the epoch file is read', async () => {
    const run = await tracedPlan(engine);
    expect(run.error).toBe('');
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout).verdict).toBe('READY');
    expect(run.events).toEqual(['mode', 'status', 'mode', 'epoch']);
    expect(afterLastMode(run.events)).toEqual(['epoch']);
  });

  // The status (a file) and the storage mode (a row) share no snapshot. A new candidate that opens an epoch during the
  // last storage-mode check must refuse, retryably: a plan judged on the earlier epoch would say READY on stale evidence.
  test('an epoch that opens during the last storage-mode check refuses evidence_epoch_changed, never READY on the old epoch', async () => {
    const before = await persistenceSnapshot(engine);
    const run = await tracedPlan(engine, { afterMode: (m, setEpoch) => { if (m >= 2) setEpoch('e2'); } });
    expect(run.stdout).toBe('');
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

  // Managed storage is not an epoch input, so an epoch re-check cannot see it turn on. Any read the plan awaits after its
  // first status read is a moment another connection can turn it on in; each one flips it here. A flip that lands before
  // the verdict must refuse managed_storage, and no awaited read may follow the last storage-mode check.
  test('managed storage turned on during any read after the first status read refuses managed_storage, never READY', async () => {
    const run = await tracedPlan(engine, { duringStatus: (n) => n >= 2 ? engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1') : Promise.resolve() });
    if (await managedNow(engine)) {
      expect(run.stdout).toBe('');
      expect(run.code).toBe(3);
      expect(JSON.parse(run.error).reason).toBe('managed_storage');
    }
    expect(afterLastMode(run.events)).toEqual(['epoch']);
  });

  // The plan judges the newest status it read: a privacy divergence in a later same-epoch read is never dropped for an
  // earlier clean one.
  test('the plan never judges an older status than one it read: a same-epoch privacy divergence it saw is not READY', async () => {
    const run = await tracedPlan(engine, { status: (n, epoch) => ({ ...readyStatus(epoch, '2026-11-10T00:00:00Z'), privacy_diverged: n >= 2 ? 1 : 0 }) });
    expect(run.error).toBe('');
    expect(run.code).toBe(0);
    const verdict = JSON.parse(run.stdout).verdict;
    if (run.handed.at(-1)!.privacy_diverged! > 0) expect(verdict).not.toBe('READY');
    else expect(verdict).toBe('READY');
    expect(run.statusReads).toBe(1);
  });

  test('--resume of a run whose write fence is not up reads the plan again: a plan that is not ready refuses before the run starts, and the record does not move', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a2';
    for (const state of ['planned', 'checkpointed'] as const) {
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state, managed: false });
      expect(r.started).toBe(false);
      expect(r.code).toBe(3);
      expect(r.doc!.code).toBe('engine_swap_refused');
      expect(r.doc!.reason).toBe('no_shadow');
      expect(String(r.doc!.message)).toContain('NOT READY');
    }
  });

  test('--resume of a checkpointed run whose write fence is up on only some tables reads the plan again: an OAuth client added on an unfenced table since the stop refuses the resume', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a5';
    try {
      await fencePrimary(engine, RUN_ID, { hostId: localHostId(), config: { engine: kind, embedding_disabled: true } as GBrainConfig });
      await engine.executeRaw('DROP TRIGGER gbrain_graduation_fence ON oauth_clients');
      expect((await graduationFenceStatus(engine)).unfenced).toEqual(['oauth_clients']);
      // A sign-in app registers while the run is stopped: the swap floor refuses a brain with remote callers.
      await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, grant_types, scope, token_endpoint_auth_method,
        client_id_issued_at) VALUES ('app-example', 'x', 'app-example', '{}', '{client_credentials}', 'read', 'client_secret_post', 0)`);
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state: 'checkpointed', managed: false });
      expect(r.started).toBe(false);
      expect(r.code).not.toBe(0);
      expect(r.doc!.code).toBe('engine_swap_refused');
      expect(r.doc!.reason).toBe('remote_access_unserved');
    } finally {
      await engine.executeRaw(`DELETE FROM oauth_clients WHERE client_id = 'app-example'`).catch(() => undefined);
      await dropGraduationFence(engine);
      await engine.executeRaw('DELETE FROM persistence_graduation');
    }
  });

  test('--resume refused on a managed brain whose write fence is up on only some tables says those tables refuse writes, never that the brain takes writes', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a3';
    try {
      await fencePrimary(engine, RUN_ID, { hostId: localHostId(), config: { engine: kind, embedding_disabled: true } as GBrainConfig });
      await withGraduationRun(engine, RUN_ID, async tx => { await tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); });
      await engine.executeRaw('DROP TRIGGER gbrain_graduation_fence ON config');
      const status = await graduationFenceStatus(engine);
      expect(status.unfenced).toEqual(['config']);
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state: 'checkpointed', managed: true });
      expect(r.started).toBe(false);
      expect(r.code).toBe(3);
      expect(r.doc!.reason).toBe('managed_storage');
      expect(String(r.doc!.message)).toContain(`with the write fence up on ${status.fenced} of ${status.tables} tables`);
      expect(String(r.doc!.message)).not.toContain('takes writes');
      expect(r.doc!.fix.requires_exclusive).toBe(true);
      expect(String(r.doc!.fix.user_message)).toContain('the fence also refuses the write that would turn managed storage off');
    } finally {
      await dropGraduationFence(engine);
      await engine.executeRaw('DELETE FROM persistence_graduation');
    }
  });

  test('--resume of a run that already succeeded is refused with nothing to resume, on an unmanaged brain and on a managed one', async () => {
    const RUN_ID = '00000000-0000-4000-8000-00000000e5a4';
    for (const managed of [false, true]) {
      await engine.executeRaw(`UPDATE persistence_brain SET enabled=${managed} WHERE singleton=1`);
      const r = await resumeRecorded(engine, { run_id: RUN_ID, state: 'succeeded', managed });
      expect(r.code).not.toBe(0);
      expect(r.stdout).toBe('');
      expect(r.doc!.code).toBe('invalid_params');
      expect(String(r.doc!.message)).toContain('already succeeded; there is nothing to resume');
      expect(r.doc!.fix.argv).toEqual(['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json']);
    }
  });
});
}
