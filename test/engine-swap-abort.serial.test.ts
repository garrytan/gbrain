/**
 * `gbrain engine swap --to rust --abort` finds the old primary by the brain the run recorded, and undoes every fence the run
 * put up (src/core/engine-swap/abort.ts, src/commands/engine-swap.ts abortRun).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a brain whose swap stopped before the switch: the abort must work from the
 * config a user has (one that leaves the optional `engine` key out), must refuse when the config names another database,
 * and must leave no fence behind that refuses the next swap. (2) Fails when a config without `engine` is refused, when a
 * Postgres config that moved to another database is accepted, when an unmanaged run stopped at `verified` keeps its Rust
 * store fence after the abort, or when a managed run's refusal before the switch does not name --abort. (3)
 * engine-swap-managed-carry-exits.serial.test.ts covers the managed abort; engine-swap-run-postgres.serial.test.ts covers the
 * abort refused while another gbrain process is on the Postgres database. (4) Seams: as in test/helpers/managed-carry-world.ts
 * (in-process shadow child, injected route probe); the engine the CLI opens is the world's primary.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { assertAbortable } from '../src/core/engine-swap/abort.ts';
import { primaryFenceState } from '../src/core/engine-swap/fence.ts';
import { readSwapRecord, type SwapRecord } from '../src/core/engine-swap/record.ts';
import { runSwapStates, startRecord } from '../src/core/engine-swap/run.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { runEngineSwap } from '../src/commands/engine-swap.ts';
import { shadowBrainKey } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';
import { HAVE_ADDON, type World, closeWorlds, configEngine, inHome, killOnce, managedRows, open, resume, runManaged } from './helpers/managed-carry-world.ts';

// The addon guard in this file, where the addon job's census reads it (scripts/trunk/addon-job-census.ts): with
// GBRAIN_TEST_RUST_ADDON_REQUIRED=1 a missing addon is an error, not a skip.
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error('GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but the Rust addon is not built; run bun run rust:build');

async function abort(w: World): Promise<{ code: number; stdout: string; error: string }> {
  let stdout = '';
  let error = '';
  const code = await withEnv({ GBRAIN_HOME: w.home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, () => runEngineSwap(['swap', '--to', 'rust', '--abort'], {
    openEngine: async () => Object.assign(Object.create(w.primary), { disconnect: async () => undefined }) as BrainEngine,
    home: w.home, resolveBrain: () => 'host', cliBrain: null,
    out: t => { stdout += t; }, err: () => undefined,
    writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? r.stderr ?? ''; return r.exitCode; },
    run: { brainInUse: () => false, storeFence: (op, runId) => w.rig.rpc('swapFence', { op, runId }) },
  }));
  return { code, stdout, error };
}

const runUnmanaged = (w: World): Promise<unknown> =>
  inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash', false), w.deps).then(() => null, (e: unknown) => e));
const writeConfig = (w: World, config: Record<string, unknown>): void => writeFileSync(join(w.home, '.gbrain', 'config.json'), JSON.stringify(config));

(HAVE_ADDON ? describe : describe.skip)('--abort and the run it finds', () => {
  afterEach(closeWorlds);

  test('a config file that leaves the optional engine key out still names the old primary, and the abort runs', async () => {
    const w = await open();
    w.deps.onStep = killOnce(step => step === 'store_fenced');
    expect(String((await runUnmanaged(w) as Error).message)).toBe('killed');
    const record = readSwapRecord(w.deps.recordPath)!;
    expect((await primaryFenceState(w.primary, record.run_id)).state).toBe('up');
    writeConfig(w, { database_path: w.dbPath });
    const aborted = await abort(w);
    expect(aborted.error).toBe('');
    expect(aborted.code).toBe(0);
    expect((await primaryFenceState(w.primary, record.run_id)).state).toBe('down');
    expect(readSwapRecord(w.deps.recordPath)).toBeNull();
  }, 240_000);

  test('an unmanaged run stopped at verified with the Rust store fenced: the abort releases that fence, and the next swap runs to its end', async () => {
    const w = await open();
    w.deps.onStep = killOnce(step => step === 'store_fenced');
    expect(String((await runUnmanaged(w) as Error).message)).toBe('killed');
    const record = readSwapRecord(w.deps.recordPath)!;
    expect(record.state).toBe('verified');
    expect(record.managed).not.toBe(true);
    expect(await w.rig.rpc('swapFence', { op: 'read', runId: record.run_id })).not.toBeNull();
    const aborted = await abort(w);
    expect(aborted.code).toBe(0);
    expect(await w.rig.rpc('swapFence', { op: 'read', runId: record.run_id })).toBeNull();
    w.deps.onStep = undefined;
    expect(await runUnmanaged(w)).toBeNull();
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('succeeded');
    expect(configEngine(w)).toBe('rust');
  }, 240_000);

  test('a managed run refused before the switch names --abort, since its change tracking records every write until then; an unmanaged run\'s advice is unchanged', async () => {
    for (const managed of [true, false]) {
      const w = await open(managed ? { managedSwapEnv: '1' } : {});
      if (managed) await managedRows(w.primary, { publication: 'registered' });
      w.deps.progress = killOnce((line: string) => line === 'engine swap: checkpointed');
      expect(String((await (managed ? runManaged(w) : runUnmanaged(w)) as Error).message)).toBe('killed');
      w.deps.progress = undefined;
      appendFileSync(readSwapRecord(w.deps.recordPath)!.checkpoint!.path, 'x');
      const refused = await resume(w) as OperationError;
      expect(refused.reason).toBe('verification_incomplete');
      expect(String(refused.message)).toContain('the recovery checkpoint no longer verifies');
      expect(String(refused.why).includes('gbrain engine swap --to rust --abort')).toBe(managed);
      await closeWorlds();
    }
  }, 240_000);

  test('a run whose switch was undone after a failed route probe: a managed run names --abort next to --resume, an unmanaged run\'s advice is unchanged', async () => {
    for (const managed of [true, false]) {
      const w = await open({ ...(managed ? { managedSwapEnv: '1' } : {}), prober: async () => ({ effective_engine: 'pglite', database_path: null, ok: true }) as never });
      if (managed) await managedRows(w.primary, { publication: 'registered' });
      const refused = await (managed ? runManaged(w) : runUnmanaged(w)) as OperationError;
      expect(refused.reason).toBe('verification_incomplete');
      expect(String(refused.why)).toContain('The switch was undone at once');
      expect(String(refused.why).includes('gbrain engine swap --to rust --abort')).toBe(managed);
      const record = readSwapRecord(w.deps.recordPath)!;
      expect(record.state).toBe('verified');
      expect(record.error!.code).toBe('route_probe_failed');
      await closeWorlds();
    }
  }, 240_000);
});

describe('--abort refuses a config that names another database', () => {
  const pg = (db: string): GBrainConfig => ({ database_url: `postgresql://u:p@db.example:5432/${db}` }) as GBrainConfig;
  const record = (config: GBrainConfig): SwapRecord => ({
    run_id: 'run-1', state: 'fenced', rust_store: '/nonexistent/store',
    brain: { key: shadowBrainKey({ engine: 'postgres', database_url: config.database_url })!, engine: 'postgres', database_path: '' },
  }) as unknown as SwapRecord;
  const check = (r: SwapRecord, file: GBrainConfig | null, loaded: GBrainConfig): string | null => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-abort-'));
    try {
      return withEnvSync(home, () => { try { assertAbortable(r, file, loaded); return null; } catch (e) { return (e as OperationError).message; } });
    } finally { rmSync(home, { recursive: true, force: true }); }
  };

  test('the same Postgres database is the old primary with or without the engine key, or with the URL in the environment only', () => {
    const r = record(pg('brain'));
    expect(check(r, pg('brain'), pg('brain'))).toBeNull();
    expect(check(r, { ...pg('brain'), engine: 'postgres' }, pg('brain'))).toBeNull();
    expect(check(r, { engine: 'postgres' } as GBrainConfig, pg('brain'))).toBeNull();
  });

  test('a Postgres URL that changed, in the config file or in the environment, is refused', () => {
    const r = record(pg('brain'));
    const other = { ...pg('other'), engine: 'postgres' } as GBrainConfig;
    expect(check(r, other, other)).toContain('no longer names the old primary');
    // The file is unchanged but the environment points this process at another database.
    expect(check(r, { ...pg('brain'), engine: 'postgres' }, other)).toContain('no longer names the old primary');
    expect(check(r, { engine: 'postgres' } as GBrainConfig, other)).toContain('no longer names the old primary');
  });
});

function withEnvSync<T>(home: string, fn: () => T): T {
  const saved = process.env.GBRAIN_HOME;
  process.env.GBRAIN_HOME = home;
  try { return fn(); } finally { if (saved === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = saved; }
}
