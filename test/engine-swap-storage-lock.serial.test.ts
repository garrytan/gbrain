/**
 * The storage-mode share lock of a swap run (src/core/engine-swap/storage-lock.ts, fence.ts, run.ts, plan.ts).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a brain that turns managed storage on after the plan was read: the
 * Rust engine never holds managed storage, so the run must refuse `managed_storage` and install no fence, rather than
 * fence the brain and fail at the cutover. (2) Fails when the fence transaction installs the write fence without
 * reading the storage mode `FOR SHARE`, when a resume continues past the fence on a managed brain, when the run's
 * last plan read of the storage mode is a plain read, or (Postgres) when an activation-style `FOR UPDATE` on the
 * `persistence_brain` row does not wait for the fence transaction. (3) test/engine-swap-managed-storage.test.ts covers
 * the plan's refusals, not a flip between the plan and the fence. (4) Seams: the flip runs in the run's `beforeState`
 * hook; the primary is a real PGLite brain (and a real Postgres one when DATABASE_URL is set). No addon is needed:
 * every case stops at or before the fence.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { readManagedMode } from '../src/core/persistence/managed-mode.ts';
import { withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { planEngineSwap } from '../src/core/engine-swap/plan.ts';
import { readSwapRecord } from '../src/core/engine-swap/record.ts';
import { runSwapStates, startRecord, type SwapRunDeps } from '../src/core/engine-swap/run.ts';
import { withStorageModeShareLock } from '../src/core/engine-swap/storage-lock.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { writeAdapterEpoch } from './helpers/swap-epoch.ts';
import { withEnv } from './helpers/with-env.ts';

const OPEN = new Date('2026-12-04T00:00:00Z');
const dirs: string[] = [];
let primary: PGLiteEngine | null = null;

interface World { home: string; primary: PGLiteEngine; deps: SwapRunDeps }

async function open(over: Partial<SwapRunDeps> = {}): Promise<World> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-swap-lock-'));
  dirs.push(home);
  const dbPath = join(home, '.gbrain', 'brain.pglite');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }));
  primary = new PGLiteEngine();
  await primary.connect({ engine: 'pglite', database_path: dbPath });
  await primary.initSchema();
  const shadowDir = join(home, 'shadow');
  writeAdapterEpoch(shadowDir, 99);
  const deps: SwapRunDeps = {
    primary, config: { engine: 'pglite', database_path: dbPath } as never, brainKey: 'pglite-lock', shadowDir,
    rustStore: join(shadowDir, 'store'), hostId: '00000000-0000-4000-8000-000000000001',
    // Every case stops at or before the fence; reaching the Rust side is a failure.
    openRust: async () => { throw new Error('the run went past the fence'); },
    prober: async () => ({ effective_engine: null, database_path: null, ok: false }),
    routeCheck: () => null,
    recordPath: join(home, '.gbrain', 'engine-swap', 'pglite-lock', 'run.json'),
    now: () => OPEN, minAdapterVersion: 1,
    ...over,
  };
  return { home, primary, deps };
}

afterEach(async () => {
  if (primary) await primary.disconnect().catch(() => undefined);
  primary = null;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const inHome = <T>(w: World, fn: () => Promise<T>): Promise<T> => withEnv({ GBRAIN_HOME: w.home }, fn);
const turnManaged = (e: BrainEngine): Promise<unknown> => e.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
const fenceTriggers = async (e: BrainEngine): Promise<number> =>
  Number((await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'gbrain_graduation_fence'`))[0]!.n);

async function refusal(p: Promise<unknown>): Promise<OperationError> {
  const error = await p.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(OperationError);
  return error as OperationError;
}

describe('a run reads the storage mode FOR SHARE where it fences', () => {
  test('(i) managed storage turned on after the plan and before the fence: the run refuses managed_storage, installs no fence and stops with a reason', async () => {
    let armed = true;
    const w = await open({ beforeState: async s => { if (armed && s === 'checkpointed') { armed = false; await turnManaged(primary!); } } });
    const record = startRecord(w.deps, 'planhash', 'policyhash');
    const error = await inHome(w, () => refusal(runSwapStates(record, w.deps)));
    expect(error.code).toBe('engine_swap_refused');
    expect(error.reason).toBe('managed_storage');
    expect(await fenceTriggers(w.primary)).toBe(0);
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('checkpointed');
    expect(stopped.fence).toBeUndefined();
    expect(stopped.error).toMatchObject({ state: 'checkpointed', code: 'managed_storage', reason: 'managed_storage' });
  }, 60_000);

  test('(ii) a resume of a run that stopped before the fence refuses managed_storage the same way', async () => {
    let armed = true;
    const w = await open({ beforeState: s => { if (armed && s === 'checkpointed') { armed = false; throw new Error('killed'); } } });
    await inHome(w, () => refusal(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps)).catch(() => null));
    const killed = readSwapRecord(w.deps.recordPath)!;
    expect(killed.state).toBe('checkpointed');
    await turnManaged(w.primary);
    const error = await inHome(w, () => refusal(runSwapStates(killed, w.deps)));
    expect(error.reason).toBe('managed_storage');
    expect(await fenceTriggers(w.primary)).toBe(0);
    expect(readSwapRecord(w.deps.recordPath)!.error).toMatchObject({ code: 'managed_storage', reason: 'managed_storage' });
  }, 60_000);

  test('(ii) a resume of a fenced run that finds managed storage on stops before verifying: the cutover could not carry it', async () => {
    let armed = true;
    const w = await open({ beforeState: s => { if (armed && s === 'fenced') { armed = false; throw new Error('killed'); } } });
    await inHome(w, () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    const fenced = readSwapRecord(w.deps.recordPath)!;
    expect(fenced.state).toBe('fenced');
    // The fence refuses an ordinary write, so the flip goes through the run's own graduation identity.
    await withGraduationRun(w.primary, fenced.run_id, tx => turnManaged(tx));
    const error = await inHome(w, () => refusal(runSwapStates(fenced, w.deps)));
    expect(error.reason).toBe('managed_storage');
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('fenced');
  }, 60_000);

  test('an unmanaged brain still fences: the share lock changes nothing for it', async () => {
    let armed = true;
    const w = await open({ beforeState: s => { if (armed && s === 'fenced') { armed = false; throw new Error('killed'); } } });
    await inHome(w, () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('fenced');
    expect(await fenceTriggers(w.primary)).toBeGreaterThan(10);
  }, 60_000);
});

describe('(iv) the run re-plans with the last storage-mode read under the lock', () => {
  /** The engine with every statement of its transactions recorded, so the lock is seen where it is taken. */
  function traced(base: BrainEngine, log: string[]): BrainEngine {
    const wrap = (tx: BrainEngine): BrainEngine => Object.assign(Object.create(tx), {
      executeRaw: (sql: string, ...rest: unknown[]) => { log.push(`tx: ${sql.replace(/\s+/g, ' ')}`); return (tx.executeRaw as (...a: unknown[]) => Promise<unknown>)(sql, ...rest); },
    });
    return Object.assign(Object.create(base), {
      transaction: (fn: (tx: BrainEngine) => Promise<unknown>) => base.transaction(tx => fn(wrap(tx))),
      executeRaw: (sql: string, ...rest: unknown[]) => { log.push(`engine: ${sql.replace(/\s+/g, ' ')}`); return (base.executeRaw as (...a: unknown[]) => Promise<unknown>)(sql, ...rest); },
    });
  }
  const modeReads = (log: string[]): string[] => log.filter(l => /FROM persistence_brain\b/.test(l));

  test('with lockStorageMode the last persistence_brain read is a FOR SHARE read inside a transaction; the plain plan takes no lock', async () => {
    const w = await open();
    const plain: string[] = [];
    await planEngineSwap(traced(w.primary, plain), { readShadowStatus: async () => null, now: OPEN });
    expect(modeReads(plain).length).toBe(2);
    expect(plain.some(l => /FOR SHARE/.test(l))).toBe(false);
    const locked: string[] = [];
    const plan = await planEngineSwap(traced(w.primary, locked), { readShadowStatus: async () => null, now: OPEN, lockStorageMode: true });
    expect(plan.plan_hash).toMatch(/^[0-9a-f]{16}$/);
    const reads = modeReads(locked);
    expect(reads[reads.length - 1]).toMatch(/^tx: .* FOR SHARE$/);
  }, 60_000);

  test('managed storage turned on during the settled-status read refuses managed_storage under the lock, never a plan', async () => {
    const w = await open();
    const error = await refusal(planEngineSwap(w.primary, { lockStorageMode: true, now: OPEN, readShadowStatus: async () => { await turnManaged(w.primary); return null; } }));
    expect(error.reason).toBe('managed_storage');
  }, 60_000);
});

const DATABASE_URL = process.env.DATABASE_URL;
(DATABASE_URL ? describe : describe.skip)('(iii) Postgres: an activation-style FOR UPDATE waits for the fence transaction', () => {
  test('while the share lock is held, a FOR UPDATE on persistence_brain from a second connection waits (lock timeout), then proceeds once the lock is released', async () => {
    const { engine, close } = await isolatedPersistencePostgres(DATABASE_URL!);
    try {
      let release!: () => void;
      let locked!: () => void;
      const hold = new Promise<void>(r => { release = r; });
      const inside = new Promise<void>(r => { locked = r; });
      const holder = withStorageModeShareLock(engine, async () => { locked(); await hold; });
      await inside;
      const activation = (ms: number): Promise<boolean> => engine.transaction(async tx => {
        await tx.executeRaw(`SELECT set_config('lock_timeout','${ms}ms',true)`);
        return readManagedMode(tx, { lock: 'update' });
      });
      const started = Date.now();
      const blocked = await activation(400).then(() => 'acquired', (e: unknown) => String((e as Error).message));
      expect(blocked).toMatch(/lock timeout/i);
      expect(Date.now() - started).toBeGreaterThanOrEqual(350);
      release();
      await holder;
      expect(await activation(5_000)).toBe(false);
    } finally { await close(); }
  }, 60_000);

  test('a brain that turned managed before the lock is refused managed_storage, and the lock is released', async () => {
    const { engine, close } = await isolatedPersistencePostgres(DATABASE_URL!);
    try {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      const error = await refusal(withStorageModeShareLock(engine, async () => 'ran'));
      expect(error.reason).toBe('managed_storage');
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    } finally { await close(); }
  }, 60_000);
});
