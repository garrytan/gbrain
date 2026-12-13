/**
 * The engine swap run (PR S5b, src/commands/engine-swap-world/run.ts) on a real PGLite primary and a real seeded Rust store.
 *
 * Authoring gate (docs/TESTING.md): (1) protects a brain moving to the Rust engine: every acknowledged write reaches
 * the Rust store, the old engine is fenced, and authority never points at an engine that was not verified. (2) Fails
 * when a state is skipped or reordered, when a kill, a full disk, a failed digest or a failed route probe leaves
 * authority on Rust or loses a write, when `--resume` cannot finish a stopped run, or when the fence lets a write
 * through. (3) Nothing else runs a swap. (4) Seams: the shadow child's RPC runs in process (test/helpers/follow-rig.ts),
 * the route probe is injected (a fresh process cannot open a store this process holds), and the record's filesystem
 * calls are replaced to inject a full disk; the primary, the store, the reconcile and the digests are real.
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 */
import { afterEach, beforeEach, describe, expect, test as bunTest } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { runSwapStates, startRecord, type SwapRunDeps } from '../src/commands/engine-swap-world/run.ts';
import { readSwapRecord, REAL_FS, swapRecordPath, swapRunDir, writeSwapRecord, type SwapFs, type SwapState } from '../src/commands/engine-swap-world/record.ts';
import { switchAuthority } from '../src/commands/engine-swap-world/route.ts';
import { eligibleRunGate } from '../src/commands/engine-swap-world/eligibility.ts';
import { DrainBlockedError, fencePrimary, primaryFenced } from '../src/core/engine-swap/fence.ts';
import { MANAGED_MODE_RELATIONS, managedRunGate, type ManagedRunGate } from '../src/core/engine-swap/plan.ts';
import { planFailback, runFailback, verifyFailback } from '../src/core/engine-swap/failback.ts';
import { dropGraduationFence, readGraduationRow, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { resolveSyncPersistenceMode } from '../src/core/persistence/sync-authority.ts';
import { defaultStoreFence, runEngineSwap } from '../src/commands/engine-swap.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { freshGapEvidence, seedPlanDigest } from '../src/core/engine-swap/seed-gap-recheck.ts';
import { readSeedPlanWithoutStore, type SeedPlan } from '../src/core/rust-engine/store.ts';
import { withTrustPromotion, withWriteTrust } from '../src/core/persistence/context.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import { openFollowRig, type FollowRig } from './helpers/follow-rig.ts';
import { withEnv } from './helpers/with-env.ts';

/**
 * CI runs this file's cases in parts, one lane each (rust-engine.yml: GBRAIN_TEST_PART=k/n). Part k runs every n-th
 * case in declaration order, starting at case k, and skips the rest, so the n parts together run each case once.
 * Unset, every case runs. A malformed value fails the file, so a lane typo never runs zero cases.
 */
const PART = ((raw: string | undefined) => {
  if (!raw) return null;
  const m = /^(\d+)\/(\d+)$/.exec(raw);
  const k = m ? Number(m[1]) : 0, n = m ? Number(m[2]) : 0;
  if (!m || n < 1 || k < 1 || k > n) throw new Error(`GBRAIN_TEST_PART must be k/n with 1 <= k <= n, got ${JSON.stringify(raw)}`);
  return { k, n };
})(process.env.GBRAIN_TEST_PART);
let caseIndex = 0;
const test = ((name: string, fn: () => unknown, timeout?: number) => {
  const mine = !PART || caseIndex % PART.n === PART.k - 1;
  caseIndex++;
  return (mine ? bunTest : bunTest.skip)(name, fn as never, timeout);
}) as typeof bunTest;

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

interface World { home: string; primary: PGLiteEngine; rig: FollowRig; addon: RustAddon; dbPath: string; deps: SwapRunDeps }
const dirs: string[] = [];
let world: World | null = null;

async function open(over: Partial<SwapRunDeps> = {}, beforeSeed?: (primary: PGLiteEngine) => Promise<void>): Promise<World> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-swap-run-'));
  dirs.push(home);
  const dbPath = join(home, '.gbrain', 'brain.pglite');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }));
  const primary = new PGLiteEngine();
  await primary.connect({ engine: 'pglite', database_path: dbPath });
  await primary.initSchema();
  await fillSeedFixture(primary);
  await beforeSeed?.(primary);
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const shadowDir = join(home, 'shadow');
  const rig = await openFollowRig(primary, addon, shadowDir, 'pglite');
  const reads = openReadSource(primary, { pauseMs: 0 });
  const deps: SwapRunDeps = {
    primary, config: { engine: 'pglite', database_path: dbPath } as never, brainKey: 'pglite-test', shadowDir,
    rustStore: join(shadowDir, 'store'), hostId: '00000000-0000-4000-8000-000000000001',
    openRust: async () => ({ rpc: rig.rpc, reads, close: async () => undefined }),
    prober: async () => ({ effective_engine: 'rust', database_path: join(shadowDir, 'store'), ok: true }),
    routeCheck: () => null,
    storeIdentity: () => storeIdentityOf(rig),
    recordPath: join(home, '.gbrain', 'engine-swap', 'pglite-test', 'run.json'),
    intervalRows: 2,
    ...over,
  };
  world = { home, primary, rig, addon, dbPath, deps };
  return world;
}

/** The brain id the Rust store a rig holds reports (what the production seam `storeIdentity` reads through the store's owner). */
async function storeIdentityOf(rig: FollowRig): Promise<string> {
  return ((await (rig.store as unknown as { brain: { getBrainIdentity(): Promise<{ brain_id: string }> } }).brain.getBrainIdentity()).brain_id);
}

/** Runs with GBRAIN_HOME pointing at the world, so the authority switch rewrites its config file. */
function inHome<T>(w: World, fn: () => Promise<T>): Promise<T> {
  return withEnv({ GBRAIN_HOME: w.home }, fn);
}

const configEngine = (w: World): string => JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')).engine;

async function expectRefused(p: Promise<unknown>, reason: string): Promise<void> {
  const error = await p.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(OperationError);
  expect((error as OperationError).code).toBe('engine_swap_refused');
  expect((error as OperationError).reason).toBe(reason);
}

(HAVE_ADDON ? describe : describe.skip)('engine swap run on PGLite', () => {
  beforeEach(() => { world = null; });
  afterEach(async () => {
    if (world) { await world.rig.close().catch(() => undefined); await world.primary.disconnect().catch(() => undefined); }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('a run checkpoints, fences, verifies, switches and probes; a write after the seed reaches the store', async () => {
    const w = await open();
    // Written after the seed and never followed: only the final reconcile behind the fence can carry it.
    await w.primary.putPage('notes/late-example', { type: 'note', title: 'Late', compiled_truth: 'Written after the seed.', timeline: '' });
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.error).toBeNull();
    expect(done.checkpoint!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(done.fence!.tables).toBeGreaterThan(10);
    expect(done.verify!.passes[1]!.repaired_rows).toBe(0);
    expect(done.verify!.digests.find(d => d.relation === 'pages')!.rows).toBe(3);
    expect(done.verify!.allocators.every(a => a.ok)).toBe(true);
    expect(configEngine(w)).toBe('rust');
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('succeeded');
    // The late page is in the Rust store, and the old engine refuses writes: only the run can pass its fence.
    expect((await w.rig.rust.getPage('notes/late-example'))?.title).toBe('Late');
    expect(await primaryFenced(w.primary, done.run_id)).toBe(true);
    const write = await w.primary.putPage('notes/after-example', { type: 'note', title: 'After', compiled_truth: 'x', timeline: '' }).then(() => null, e => e);
    expect(String((write as Error)?.message)).toContain('graduation_in_progress');
  }, 120_000);

  for (const at of ['checkpointed', 'fenced', 'verified', 'switched'] as SwapState[]) {
    test(`a kill before ${at} leaves authority on the old engine, and --resume finishes the run`, async () => {
      let armed = true;
      const w = await open({ beforeState: (s) => { if (armed && s === at) { armed = false; throw new Error('killed'); } } });
      const first = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
      expect(String((first as Error).message)).toBe('killed');
      const stopped = readSwapRecord(w.deps.recordPath)!;
      expect(stopped.state).toBe(at);
      // Before the switch is recorded, the config still names the old engine.
      if (at !== 'switched') expect(configEngine(w)).toBe('pglite');
      // Before the fence, the old primary still takes writes.
      if (at === 'checkpointed') await w.primary.putPage('notes/before-fence', { type: 'note', title: 'Before', compiled_truth: 'ok', timeline: '' });
      const done = await inHome(w, async () => runSwapStates(stopped, w.deps));
      expect(done.state).toBe('succeeded');
      expect(configEngine(w)).toBe('rust');
      if (at === 'checkpointed') expect((await w.rig.rust.getPage('notes/before-fence'))?.title).toBe('Before');
    }, 120_000);
  }

  test('a full disk while recording the checkpoint stops the run before the fence, and --resume finishes it', async () => {
    let fail = true;
    const fs: SwapFs = { ...REAL_FS, rename: (from, to) => { if (fail && to.endsWith('run.json')) { const r = readFileSync(from, 'utf8'); if (r.includes('"checkpointed"')) { fail = false; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); } } REAL_FS.rename(from, to); } };
    const w = await open({ fs });
    const first = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
    expect((first as { code?: string }).code).toBe('ENOSPC');
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('planned');
    expect(await primaryFenced(w.primary, readSwapRecord(w.deps.recordPath)!.run_id)).toBe(false);
    // The unrecorded checkpoint file is replaced, never trusted; the resume finishes the run.
    expect(configEngine(w)).toBe('pglite');
    const done = await inHome(w, async () => runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps));
    expect(done.state).toBe('succeeded');
  }, 120_000);

  test('a failed final digest keeps the old authority and the fence, and is resumable', async () => {
    let lie = true;
    const w = await open();
    const honest = w.deps.openRust;
    w.deps.openRust = async () => {
      const side = await honest();
      return { ...side, rpc: async <T>(method: string, args?: Record<string, unknown>, ms?: number): Promise<T> => {
        const value = await side.rpc<T>(method, args, ms);
        if (lie && method === 'relationDigest' && args?.lo === null && args?.hi === null && args?.relation === 'pages') return { ...(value as object), digest: '00' } as T;
        return value;
      } };
    };
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'digest_mismatch'));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('fenced');
    expect(stopped.error).toMatchObject({ code: 'digest_mismatch', reason: 'digest_mismatch', state: 'fenced' });
    expect(configEngine(w)).toBe('pglite');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
    lie = false;
    expect((await inHome(w, async () => runSwapStates(stopped, w.deps))).state).toBe('succeeded');
  }, 120_000);

  test('a failed route probe undoes the switch at once, so authority never points at an unverified engine', async () => {
    let ok = false;
    const w = await open({ prober: async () => ({ effective_engine: ok ? 'rust' : 'pglite', database_path: ok ? join(world!.deps.shadowDir, 'store') : world!.dbPath, ok: true }) });
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'verification_incomplete'));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('verified');
    expect(stopped.error?.code).toBe('route_probe_failed');
    expect(configEngine(w)).toBe('pglite');
    ok = true;
    expect((await inHome(w, async () => runSwapStates(stopped, w.deps))).state).toBe('succeeded');
    expect(configEngine(w)).toBe('rust');
  }, 120_000);

  test('C3: a write to the Rust store while the probe waits is refused, so a failed probe and restore lose nothing', async () => {
    let write: unknown = 'not attempted';
    const w = await open({
      prober: async () => {
        // Another writer reaches the store after the switch, before the probe answers.
        write = await world!.rig.rust.putPage('notes/during-probe', { type: 'note', title: 'During', compiled_truth: 'x', timeline: '' }).then(() => null, (e: unknown) => e);
        return { effective_engine: 'pglite', database_path: world!.dbPath, ok: true };
      },
    });
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'verification_incomplete'));
    expect(configEngine(w)).toBe('pglite');
    expect((write as { code?: string } | null)?.code).toBe('engine_swap_write_fenced');
    expect(await w.rig.rust.getPage('notes/during-probe')).toBeNull();
    expect(await w.primary.getPage('notes/during-probe')).toBeNull();
    // The fence outlives the failed probe (the primary is fenced too), and the resumed run lifts it only after a pass.
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toEqual({ run_id: stopped.run_id, state: 'fenced' });
    w.deps.prober = async () => ({ effective_engine: 'rust', database_path: w.deps.rustStore, ok: true });
    expect((await inHome(w, async () => runSwapStates(stopped, w.deps))).state).toBe('succeeded');
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toEqual({ run_id: stopped.run_id, state: 'accepted' });
    await w.rig.rust.putPage('notes/after-accept', { type: 'note', title: 'After', compiled_truth: 'x', timeline: '' });
    expect((await w.rig.rust.getPage('notes/after-accept'))?.title).toBe('After');
  }, 120_000);

  test('a run recorded switched before the store fence existed fences the store before it probes, and a failed probe keeps the switch so earlier writes are not stranded', async () => {
    let armed = true;
    let write: unknown = 'not attempted';
    let ok = false;
    const w = await open({
      beforeState: (s) => { if (armed && s === 'verified') { armed = false; throw new Error('killed'); } },
      prober: async () => {
        write = await world!.rig.rust.putPage('notes/legacy-wait', { type: 'note', title: 'Wait', compiled_truth: 'x', timeline: '' }).then(() => null, (e: unknown) => e);
        return ok ? { effective_engine: 'rust', database_path: world!.deps.rustStore, ok: true } : { effective_engine: 'pglite', database_path: world!.dbPath, ok: true };
      },
    });
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    // What a build without the store fence recorded: the config switched and the record at `switched`, no marker.
    const legacy = readSwapRecord(w.deps.recordPath)!;
    await inHome(w, async () => {
      legacy.switch = { previous: switchAuthority(w.deps.rustStore, { runDir: swapRunDir(w.deps.brainKey), runId: legacy.run_id }), at: new Date().toISOString() };
      legacy.state = 'switched';
      writeSwapRecord(w.deps.recordPath, legacy);
    });
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toBeNull();
    // That build acknowledged a write on the Rust store after its switch, before this build resumes the run.
    await w.rig.rust.putPage('notes/legacy-acknowledged', { type: 'note', title: 'Acknowledged', compiled_truth: 'x', timeline: '' });
    for (let attempt = 0; attempt < 2; attempt++) {
      // Twice: the second resume finds this run's own fence and must still not undo the switch.
      await inHome(w, async () => expectRefused(runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps), 'verification_incomplete'));
      const stopped = readSwapRecord(w.deps.recordPath)!;
      expect({ state: stopped.state, code: stopped.error?.code, unfenced: Boolean(stopped.unfenced_switch) })
        .toEqual({ state: 'switched', code: 'unfenced_switch_probe_failed', unfenced: true });
      expect((write as { code?: string } | null)?.code).toBe('engine_swap_write_fenced');
      expect(configEngine(w)).toBe('rust');
      expect((await w.rig.rust.getPage('notes/legacy-acknowledged'))?.title).toBe('Acknowledged');
      expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toEqual({ run_id: legacy.run_id, state: 'fenced' });
    }
    ok = true;
    expect((await inHome(w, async () => runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps))).state).toBe('succeeded');
    expect(configEngine(w)).toBe('rust');
    expect((await w.rig.rust.getPage('notes/legacy-acknowledged'))?.title).toBe('Acknowledged');
    expect(await w.rig.rust.getPage('notes/legacy-wait')).toBeNull();
  }, 120_000);

  test('another run\'s live store fence refuses the switch: nothing switches and the store stays fenced for that run', async () => {
    let armed = true;
    const w = await open({ beforeState: (s) => { if (armed && s === 'verified') { armed = false; throw new Error('killed'); } } });
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    await w.rig.rpc('swapFence', { op: 'install', runId: 'other-run' });
    await inHome(w, async () => expectRefused(runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps), 'verification_incomplete'));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect({ state: stopped.state, code: stopped.error?.code }).toEqual({ state: 'verified', code: 'store_fence_failed' });
    expect(configEngine(w)).toBe('pglite');
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toEqual({ run_id: 'other-run', state: 'fenced' });
  }, 120_000);

  test('a checkpoint changed after it was written is never trusted', async () => {
    let armed = true;
    const w = await open({ beforeState: (s) => { if (armed && s === 'checkpointed') { armed = false; throw new Error('killed'); } } });
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    writeFileSync(stopped.checkpoint!.path, 'tampered');
    await inHome(w, async () => expectRefused(runSwapStates(stopped, w.deps), 'verification_incomplete'));
    expect(readSwapRecord(w.deps.recordPath)!.error?.code).toBe('checkpoint_changed');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(false);
  }, 120_000);

  test('a route override found before the switch refuses it and changes nothing', async () => {
    const w = await open();
    const { routeOverrideRefusal } = await import('../src/commands/engine-swap-world/route.ts');
    w.deps.routeCheck = () => routeOverrideRefusal(['DATABASE_URL'], []);
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'route_override'));
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('verified');
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);
  // MIG-01: the verification ran behind the primary's fence only; the Rust store can change before the switch publishes it.
  /** A change to the destination after the final verification: the follower's own call empties the links relation of the Rust store
   * (its digest entries go; the primary, fenced since, still has them). A write that bypasses the follower's digest entries is
   * not seen by any digest, so the drift here is the kind the verification can see. */
  async function driftDestination(w: World): Promise<void> {
    const before = await w.rig.rpc<{ rows: number }>('relationDigest', { relation: 'links', lo: null, hi: null });
    expect(before.rows).toBeGreaterThan(0);
    await w.rig.rpc('replaceInterval', { relation: 'links', generation: Date.now() * 1000, lo: null, hi: null, rows: [], digests: [] });
    expect((await w.rig.rpc<{ rows: number }>('relationDigest', { relation: 'links', lo: null, hi: null })).rows).toBe(0);
  }
  async function stopAtVerified(over: Partial<SwapRunDeps> = {}): Promise<{ w: World; stopped: ReturnType<typeof readSwapRecord> }> {
    let armed = true;
    const w = await open({ beforeState: (s) => { if (armed && s === 'verified') { armed = false; throw new Error('killed'); } }, ...over });
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    const stopped = readSwapRecord(w.deps.recordPath);
    expect(stopped!.state).toBe('verified');
    return { w, stopped };
  }

  test('a Rust store changed after the final verification is refused before anything is installed or switched, and a resume reconciles it first', async () => {
    const { w, stopped } = await stopAtVerified();
    await driftDestination(w);
    await inHome(w, async () => expectRefused(runSwapStates(stopped!, w.deps), 'digest_mismatch'));
    const back = readSwapRecord(w.deps.recordPath)!;
    expect(back.error).toMatchObject({ code: 'digest_mismatch', reason: 'digest_mismatch' });
    // Nothing was published and nothing was installed on the store: it can still be repaired.
    expect(back.state).toBe('fenced');
    expect(configEngine(w)).toBe('pglite');
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toBeNull();
    const done = await inHome(w, async () => runSwapStates(back, w.deps));
    expect(done.state).toBe('succeeded');
    expect((await w.rig.rpc<{ rows: number }>('relationDigest', { relation: 'links', lo: null, hi: null })).rows).toBeGreaterThan(0);
  }, 120_000);

  test('a Rust store that changes while the store fence goes in is refused under the fence, with nothing switched', async () => {
    const { w, stopped } = await stopAtVerified();
    let edited = false;
    // The first install call is the last moment a writer is admitted: the edit lands just before the marker does.
    w.deps.storeFence = async (op, runId) => {
      if (op === 'install' && !edited) { edited = true; await driftDestination(w); }
      return (await w.rig.rpc<unknown>('swapFence', { op, runId })) as never;
    };
    await inHome(w, async () => expectRefused(runSwapStates(stopped!, w.deps), 'digest_mismatch'));
    const back = readSwapRecord(w.deps.recordPath)!;
    expect({ state: back.state, code: back.error?.code, switched: Boolean(back.switch) }).toEqual({ state: 'verified', code: 'digest_mismatch', switched: false });
    expect(configEngine(w)).toBe('pglite');
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toEqual({ run_id: back.run_id, state: 'fenced' });
  }, 120_000);

  test('MIG-02: a run recorded verified whose config already names the Rust store with no fence keeps the Rust authority after two failed probes', async () => {
    let write: unknown = 'not attempted';
    let ok = false;
    const { w, stopped } = await stopAtVerified({
      prober: async () => {
        write = await world!.rig.rust.putPage('notes/legacy-wait', { type: 'note', title: 'Wait', compiled_truth: 'x', timeline: '' }).then(() => null, (e: unknown) => e);
        return ok ? { effective_engine: 'rust', database_path: world!.deps.rustStore, ok: true } : { effective_engine: 'pglite', database_path: world!.dbPath, ok: true };
      },
    });
    // What a build without the store fence left: the config published, the record still at `verified`, no marker.
    await inHome(w, async () => { switchAuthority(w.deps.rustStore, { runDir: swapRunDir(w.deps.brainKey), runId: stopped!.run_id }); });
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toBeNull();
    // That build acknowledged a write on the Rust store after its switch, before this build resumes the run.
    await w.rig.rust.putPage('notes/legacy-acknowledged', { type: 'note', title: 'Acknowledged', compiled_truth: 'x', timeline: '' });
    // A resume that cannot install the marker has already recorded what it found.
    const realFence = w.deps.storeFence;
    w.deps.storeFence = async (op, runId) => { if (op === 'install') throw new Error('store busy'); return (await w.rig.rpc<unknown>('swapFence', { op, runId })) as never; };
    await inHome(w, async () => expectRefused(runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps), 'verification_incomplete'));
    const first = readSwapRecord(w.deps.recordPath)!;
    expect({ state: first.state, code: first.error?.code, unfenced: Boolean(first.unfenced_switch) }).toEqual({ state: 'verified', code: 'store_fence_failed', unfenced: true });
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toBeNull();
    w.deps.storeFence = realFence;
    for (let attempt = 0; attempt < 2; attempt++) {
      await inHome(w, async () => expectRefused(runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps), 'verification_incomplete'));
      const back = readSwapRecord(w.deps.recordPath)!;
      expect({ state: back.state, code: back.error?.code, unfenced: Boolean(back.unfenced_switch) })
        .toEqual({ state: 'switched', code: 'unfenced_switch_probe_failed', unfenced: true });
      expect(configEngine(w)).toBe('rust');
      expect((await w.rig.rust.getPage('notes/legacy-acknowledged'))?.title).toBe('Acknowledged');
    }
    expect((write as { code?: string } | null)?.code).toBe('engine_swap_write_fenced');
    ok = true;
    expect((await inHome(w, async () => runSwapStates(readSwapRecord(w.deps.recordPath)!, w.deps))).state).toBe('succeeded');
    expect(configEngine(w)).toBe('rust');
    expect((await w.rig.rust.getPage('notes/legacy-acknowledged'))?.title).toBe('Acknowledged');
  }, 120_000);

  // MIG-03: what the Rust engine cannot serve (remote callers) is checked again before the fence and before the switch.
  const REMOTE = { issuer_url: 'https://brain.example.test', mcp_url: 'https://brain.example.test/mcp', oauth_client_id: 'client-example' };
  const writeRemoteConfig = (w: World): void => writeFileSync(join(w.home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: w.dbPath, remote_mcp: REMOTE }));

  test('an OAuth client added after the checkpoint and before the fence refuses the run, and nothing is fenced', async () => {
    let armed = true;
    const w = await open({ beforeState: (s) => { if (armed && s === 'checkpointed') { armed = false; throw new Error('killed'); } } });
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    await w.primary.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope) VALUES ('late-client', 'Late', 'read')`);
    const stopped = readSwapRecord(w.deps.recordPath)!;
    await inHome(w, async () => expectRefused(runSwapStates(stopped, w.deps), 'remote_access_unserved'));
    const back = readSwapRecord(w.deps.recordPath)!;
    expect({ state: back.state, code: back.error?.code, reason: back.error?.reason }).toEqual({ state: 'checkpointed', code: 'remote_access_unserved', reason: 'remote_access_unserved' });
    expect(await primaryFenced(w.primary, back.run_id)).toBe(false);
    expect(await readGraduationRow(w.primary)).toBeNull();
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  test('a client that appears inside the fence transaction is refused there, and the fence and its custody row roll back', async () => {
    const w = await open();
    const runId = '00000000-0000-4000-8000-0000000000ad';
    const gate = eligibleRunGate(managedRunGate(undefined, async () => true), () => ({ remoteMcpConfigured: false }));
    const racing: ManagedRunGate = async (engine, phase) => {
      if (phase === 'in_fence') await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope) VALUES ('raced-client', 'Raced', 'read')`);
      await gate(engine, phase);
    };
    const error = await fencePrimary(w.primary, runId, { hostId: w.deps.hostId, config: w.deps.config, gate: racing }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).reason).toBe('remote_access_unserved');
    expect(await primaryFenced(w.primary, runId)).toBe(false);
    expect(await readGraduationRow(w.primary)).toBeNull();
    expect((await w.primary.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM oauth_clients'))[0]!.n).toBe(0);
  }, 120_000);

  test('an eligibility change that lands between the pre-drain check and the fence transaction rolls the fence back', async () => {
    let calls = 0;
    // The run asks at the pre-drain phase first and inside the fence transaction second; the answer changes between them.
    const w = await open({ remoteMcpConfigured: () => ++calls > 1 });
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'remote_access_unserved'));
    const back = readSwapRecord(w.deps.recordPath)!;
    expect({ state: back.state, code: back.error?.code, calls }).toEqual({ state: 'checkpointed', code: 'remote_access_unserved', calls: 2 });
    expect(await primaryFenced(w.primary, back.run_id)).toBe(false);
    expect(await readGraduationRow(w.primary)).toBeNull();
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  for (const at of ['fenced', 'verified'] as SwapState[]) {
    test(`remote MCP configured after the run stopped at ${at} refuses the resume before anything is verified, fenced on the store or switched`, async () => {
      let armed = true;
      const w = await open({ beforeState: (s) => { if (armed && s === at) { armed = false; throw new Error('killed'); } } });
      await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
      const stopped = readSwapRecord(w.deps.recordPath)!;
      expect(stopped.state).toBe(at);
      writeRemoteConfig(w);
      await inHome(w, async () => expectRefused(runSwapStates(stopped, w.deps), 'remote_access_unserved'));
      const back = readSwapRecord(w.deps.recordPath)!;
      expect({ state: back.state, code: back.error?.code }).toEqual({ state: at, code: 'remote_access_unserved' });
      expect(configEngine(w)).toBe('pglite');
      expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toBeNull();
      expect(await primaryFenced(w.primary, back.run_id)).toBe(true);
    }, 120_000);
  }

  // MIG-03: a remote MCP server configured after the last eligibility check (while the destination is compared under the store
  // fence) is refused at the switch. The second case answers "not configured" to every eligibility question, so only the
  // check on the file the switch publishes over can catch it.
  for (const [label, over] of [['the late eligibility check', {}], ['the switch\'s own check of the config file', { remoteMcpConfigured: () => false }]] as const) {
    test(`remote MCP configured after the store fence went in refuses the switch (${label}) and the old engine keeps authority`, async () => {
      let written = '';
      const { w, stopped } = await stopAtVerified();
      Object.assign(w.deps, over, {
        onStep: (step: string) => {
          if (step !== 'store_fenced') return;
          written = JSON.stringify({ engine: 'pglite', database_path: w.dbPath, remote_mcp: REMOTE });
          writeFileSync(join(w.home, '.gbrain', 'config.json'), written);
        },
      });
      await inHome(w, async () => expectRefused(runSwapStates(stopped!, w.deps), 'remote_access_unserved'));
      expect(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')).toBe(written);
      const back = readSwapRecord(w.deps.recordPath)!;
      expect({ state: back.state, code: back.error?.code, reason: back.error?.reason, switched: back.switch ?? null })
        .toEqual({ state: 'verified', code: 'remote_access_unserved', reason: 'remote_access_unserved', switched: null });
      expect(await primaryFenced(w.primary, back.run_id)).toBe(true);
      expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toEqual({ run_id: back.run_id, state: 'fenced' });
    }, 120_000);
  }

  for (const other of ['pglite', 'postgres'] as const) {
    test(`a config changed to another ${other} brain while the run verified is refused at the switch and that brain's route is not overwritten`, async () => {
      let armed = true;
      let swapped = '';
      const w = await open({ beforeState: (s) => {
        // The operator repoints the config at brain B while A's run is at `verified`, just before the switch step.
        if (armed && s === 'verified') {
          armed = false;
          const b = other === 'pglite' ? { engine: 'pglite', database_path: join(world!.home, 'other-brain.pglite') }
            : { engine: 'postgres', database_url: 'postgresql://operator:secret@db.example.test:5432/brain_b' };
          swapped = `${JSON.stringify({ ...b, search: { keyword_statement_timeout_ms: 1234 }, remote_mcp: false }, null, 2)}\n`;
          writeFileSync(join(world!.home, '.gbrain', 'config.json'), swapped);
        }
      } });
      const first = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, (e: unknown) => e));
      expect(first).toBeInstanceOf(OperationError);
      expect((first as OperationError).code).toBe('engine_swap_refused');
      expect((first as OperationError).reason).toBe('brain_in_use');
      expect(String((first as OperationError).message)).toContain('configured brain changed');
      // B's config is byte for byte what the operator wrote: not the Rust store, no predecessor recorded from B.
      expect(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')).toBe(swapped);
      const stopped = readSwapRecord(w.deps.recordPath)!;
      expect({ state: stopped.state, code: stopped.error?.code, switched: stopped.switch ?? null }).toEqual({ state: 'verified', code: 'configured_source_changed', switched: null });
      expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
      // Putting the configured brain back lets the same run finish, and unrelated settings stay.
      writeFileSync(join(w.home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: w.dbPath, search: { keyword_statement_timeout_ms: 4321 } }));
      const done = await inHome(w, async () => runSwapStates(stopped, w.deps));
      expect(done.state).toBe('succeeded');
      const config = JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8'));
      expect(config).toMatchObject({ engine: 'rust', database_path: w.deps.rustStore, search: { keyword_statement_timeout_ms: 4321 } });
      expect(done.switch?.previous).toEqual({ engine: 'pglite', database_path: w.dbPath });
    }, 120_000);
  }

  // MIG-04: the switch compares the config file, writes the journal record (an fsync), then publishes. A change the operator
  // makes during that write must not be overwritten by the route read before it.
  /** A `SwapFs` that runs `during` once, at the fsync of the first record file that names a switch. */
  function fsDuring(during: () => void): SwapFs {
    let last = '';
    let armed = true;
    return {
      ...REAL_FS,
      write: (fd, data) => { last = new TextDecoder().decode(data); return REAL_FS.write(fd, data); },
      fsync: fd => { REAL_FS.fsync(fd); if (armed && last.includes('"switch"')) { armed = false; during(); } },
    };
  }

  test('MIG-04: a config repointed at another brain during the journal write is not overwritten, and the run is not left switched', async () => {
    let swapped = '';
    const w = await open();
    w.deps.fs = fsDuring(() => {
      swapped = `${JSON.stringify({ engine: 'pglite', database_path: join(w.home, 'other-brain.pglite'), search: { keyword_statement_timeout_ms: 1234 } }, null, 2)}\n`;
      writeFileSync(join(w.home, '.gbrain', 'config.json'), swapped);
    });
    const first = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, (e: unknown) => e));
    expect(first).toBeInstanceOf(OperationError);
    expect((first as OperationError).reason).toBe('brain_in_use');
    expect(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')).toBe(swapped);
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect({ state: stopped.state, code: stopped.error?.code, switched: stopped.switch ?? null }).toEqual({ state: 'verified', code: 'configured_source_changed', switched: null });
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
    // Putting the approved brain back lets the same run finish.
    writeFileSync(join(w.home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: w.dbPath }));
    w.deps.fs = undefined;
    const done = await inHome(w, async () => runSwapStates(stopped, w.deps));
    expect(done.state).toBe('succeeded');
    expect(configEngine(w)).toBe('rust');
    expect(done.switch?.previous).toEqual({ engine: 'pglite', database_path: w.dbPath });
  }, 120_000);

  test('MIG-04: remote MCP configured during the journal write refuses the switch and the config keeps the operator\'s change', async () => {
    let written = '';
    const w = await open({ remoteMcpConfigured: () => false });
    w.deps.fs = fsDuring(() => { written = JSON.stringify({ engine: 'pglite', database_path: w.dbPath, remote_mcp: REMOTE }); writeFileSync(join(w.home, '.gbrain', 'config.json'), written); });
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'remote_access_unserved'));
    expect(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')).toBe(written);
    const back = readSwapRecord(w.deps.recordPath)!;
    expect({ state: back.state, code: back.error?.code, switched: back.switch ?? null }).toEqual({ state: 'verified', code: 'remote_access_unserved', switched: null });
  }, 120_000);

  test('MIG-04: an unrelated setting the operator changes during the journal write is kept when the switch publishes', async () => {
    const w = await open();
    w.deps.fs = fsDuring(() => writeFileSync(join(w.home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: w.dbPath, search: { keyword_statement_timeout_ms: 4321 } })));
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    expect(JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8'))).toMatchObject({ engine: 'rust', database_path: w.deps.rustStore, search: { keyword_statement_timeout_ms: 4321 } });
  }, 120_000);

  test('MIG-04: a switch with no approved config (failback undoing its route restore) still publishes over a file that names no brain on its own', async () => {
    const w = await open();
    const cfg = join(w.home, '.gbrain', 'config.json');
    // A Postgres brain whose database_url comes from the environment: the file alone names no brain, and nothing changed it.
    writeFileSync(cfg, JSON.stringify({ engine: 'postgres', search: { keyword_statement_timeout_ms: 4321 } }));
    const previous = await inHome(w, async () => switchAuthority(w.deps.rustStore));
    expect(previous).toEqual({ engine: 'postgres', database_path: '' });
    expect(JSON.parse(readFileSync(cfg, 'utf8'))).toEqual({ engine: 'rust', database_path: w.deps.rustStore, search: { keyword_statement_timeout_ms: 4321 } });
  }, 120_000);

  // MIG-01: the final verification compared one Rust store; a store replaced at the same path afterwards (another brain id) is
  // not the store it compared, even when its contents digest equal. The run binds the store's identity to the verification.
  /** A second store seeded from the same (fenced) primary: what sits at the path after the first is replaced. */
  async function replacementStore(w: World): Promise<FollowRig> {
    const rig = await openFollowRig(w.primary, w.addon, join(w.home, 'shadow-replaced'), 'pglite');
    replacements.push(rig);
    return rig;
  }
  const replacements: FollowRig[] = [];
  afterEach(async () => { for (const rig of replacements.splice(0)) await rig.close().catch(() => undefined); });
  const swapTo = (w: World, rig: FollowRig): void => {
    const reads = openReadSource(w.primary, { pauseMs: 0 });
    w.deps.openRust = async () => ({ rpc: rig.rpc, reads, close: async () => undefined });
    w.deps.storeIdentity = () => storeIdentityOf(rig);
    w.deps.storeFence = undefined;
  };

  test('MIG-01: the verification records the identity of the store it compared', async () => {
    const { w, stopped } = await stopAtVerified();
    const id = await storeIdentityOf(w.rig);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(stopped!.verify!.store).toEqual({ brain_id: id });
  }, 120_000);

  test('MIG-01: a store replaced while the store fence goes in is refused under the fence, with nothing switched', async () => {
    const { w, stopped } = await stopAtVerified();
    const other = await replacementStore(w);
    w.deps.onStep = (step) => { if (step === 'store_fenced') swapTo(w, other); };
    await inHome(w, async () => expectRefused(runSwapStates(stopped!, w.deps), 'verification_incomplete'));
    const back = readSwapRecord(w.deps.recordPath)!;
    expect({ state: back.state, code: back.error?.code, switched: back.switch ?? null }).toEqual({ state: 'fenced', code: 'store_replaced', switched: null });
    expect(configEngine(w)).toBe('pglite');
    expect(await primaryFenced(w.primary, back.run_id)).toBe(true);
    // Nothing was switched, so the run went back to the fenced step: --resume verifies the store at the path and finishes on it.
    w.deps.onStep = undefined;
    const done = await inHome(w, async () => runSwapStates(back, w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.verify!.store).toEqual({ brain_id: await storeIdentityOf(other) });
  }, 120_000);

  test('MIG-01: a store replaced after the destination comparison and before the publish is refused, with nothing switched', async () => {
    let calls = 0;
    const { w, stopped } = await stopAtVerified();
    const other = await replacementStore(w);
    // The eligibility check right before the publish runs after the destination comparison: the replacement lands in that gap.
    w.deps.remoteMcpConfigured = () => { if (++calls === 2) swapTo(w, other); return false; };
    await inHome(w, async () => expectRefused(runSwapStates(stopped!, w.deps), 'verification_incomplete'));
    const back = readSwapRecord(w.deps.recordPath)!;
    expect({ calls, state: back.state, code: back.error?.code, switched: back.switch ?? null }).toEqual({ calls: 2, state: 'fenced', code: 'store_replaced', switched: null });
    expect(configEngine(w)).toBe('pglite');
    const done = await inHome(w, async () => runSwapStates(back, w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.verify!.store).toEqual({ brain_id: await storeIdentityOf(other) });
  }, 120_000);

  test('MIG-01: the verified store put back after a replacement refusal finishes on --resume, though it already carries this run\'s fence', async () => {
    const { w, stopped } = await stopAtVerified();
    const verified = await storeIdentityOf(w.rig);
    const other = await replacementStore(w);
    w.deps.onStep = (step) => { if (step === 'store_fenced') swapTo(w, other); };
    await inHome(w, async () => expectRefused(runSwapStates(stopped!, w.deps), 'verification_incomplete'));
    const back = readSwapRecord(w.deps.recordPath)!;
    expect({ state: back.state, code: back.error?.code }).toEqual({ state: 'fenced', code: 'store_replaced' });
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toMatchObject({ run_id: back.run_id, state: 'fenced' });
    // The operator puts the verified store back: its own fence refuses the verification's writes, so it must not be verified again.
    w.deps.onStep = undefined;
    swapTo(w, w.rig);
    const done = await inHome(w, async () => runSwapStates(back, w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.verify!.store).toEqual({ brain_id: verified });
    expect(await w.rig.rpc<unknown>('swapFence', { op: 'read' })).toMatchObject({ run_id: back.run_id, state: 'accepted' });
  }, 120_000);

  test('MIG-01: a store replaced while the run stopped at verified is found before anything is fenced on it, and --resume verifies it again', async () => {
    const { w, stopped } = await stopAtVerified();
    const other = await replacementStore(w);
    swapTo(w, other);
    await inHome(w, async () => expectRefused(runSwapStates(stopped!, w.deps), 'verification_incomplete'));
    const back = readSwapRecord(w.deps.recordPath)!;
    expect({ state: back.state, code: back.error?.code, switched: back.switch ?? null }).toEqual({ state: 'fenced', code: 'store_replaced', switched: null });
    expect(await other.rpc<unknown>('swapFence', { op: 'read' })).toBeNull();
    expect(configEngine(w)).toBe('pglite');
    const done = await inHome(w, async () => runSwapStates(back, w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.verify!.store).toEqual({ brain_id: await storeIdentityOf(other) });
    expect(configEngine(w)).toBe('rust');
  }, 120_000);

  test('MIG-01: a run recorded switched whose store was replaced is not fenced or accepted on the new store', async () => {
    let armed = true;
    const w = await open({ beforeState: (s) => { if (armed && s === 'switched') { armed = false; throw new Error('killed'); } } });
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('switched');
    const other = await replacementStore(w);
    swapTo(w, other);
    await inHome(w, async () => expectRefused(runSwapStates(stopped, w.deps), 'verification_incomplete'));
    const back = readSwapRecord(w.deps.recordPath)!;
    expect({ state: back.state, code: back.error?.code, unfenced: Boolean(back.unfenced_switch) }).toEqual({ state: 'switched', code: 'store_replaced', unfenced: false });
    expect(await other.rpc<unknown>('swapFence', { op: 'read' })).toBeNull();
  }, 120_000);

  test('MIG-01: a switched run whose store is replaced after its identity check is not fenced or accepted: each fence call names the store it expects', async () => {
    let armed = true;
    const w = await open({ beforeState: (s) => { if (armed && s === 'switched') { armed = false; throw new Error('killed'); } } });
    await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, () => null));
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('switched');
    const other = await replacementStore(w);
    const verified = await storeIdentityOf(w.rig);
    // The identity check still sees the verified store; the store at the path is replaced right after it.
    let checked = false;
    w.deps.storeIdentity = async () => { checked = true; return verified; };
    const atPath = (): FollowRig => (checked ? other : w.rig);
    // The store fence the way the real one answers: a call that names a brain id is refused, with nothing written, on a store holding another.
    w.deps.storeFence = async (op, runId, expectBrainId?: string) => {
      const holds = await storeIdentityOf(atPath());
      if (expectBrainId !== undefined && holds !== expectBrainId) throw Object.assign(new Error(`the store holds brain ${holds}`), { code: 'store_replaced' });
      return (await atPath().rpc<unknown>('swapFence', { op, runId })) as never;
    };
    await inHome(w, async () => expectRefused(runSwapStates(stopped, w.deps), 'verification_incomplete'));
    const back = readSwapRecord(w.deps.recordPath)!;
    expect({ checked, state: back.state, code: back.error?.code, unfenced: Boolean(back.unfenced_switch) }).toEqual({ checked: true, state: 'switched', code: 'store_replaced', unfenced: false });
    expect(await other.rpc<unknown>('swapFence', { op: 'read' })).toBeNull();
  }, 120_000);

  test('swap, write on the Rust engine, failback: the writes reach the old primary and both engines read the same', async () => {
    const w = await open();
    const [seedFact] = await w.primary.listFactsKeyset('default', null, { activeOnly: false });
    await w.primary.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw(
      `UPDATE facts SET trust_tier = 'user_confirmed', write_origin = $1::text::jsonb WHERE id = $2`,
      [JSON.stringify({ channel: 'engine-swap-native-test', taint_inputs: [{ table: 'facts', id: 7, tier: 'agent_written' }] }), Number(seedFact!.id)])));
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    // Writes served by the real Rust engine after the swap: an edit, a new page with a tag and a timeline entry, a key.
    const rust = w.rig.rust;
    await rust.putPage('notes/late-example', { type: 'note', title: 'Late', compiled_truth: 'Edited on the Rust engine.', timeline: '' });
    await rust.putPage('notes/rust-only-example', { type: 'note', title: 'Rust only', compiled_truth: 'Made on the Rust engine.', timeline: '' });
    await rust.setConfig('example.failback', 'from-rust');
    const takePage = await rust.getPage('notes/rust-only-example');
    await rust.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => withWriteTrust(tx,
      { tier: 'user_confirmed', origin: { channel: 'engine-swap-native-test', taint_inputs: [{ table: 'facts', id: 7, tier: 'agent_written' }] } }, async () => {
        await tx.expireFact(Number(seedFact!.id), { at: new Date('2026-11-25T00:00:00Z') });
        await tx.addTakesBatch([{ page_id: Number(takePage!.id), row_num: 1, claim: 'The native failback keeps attribution', kind: 'bet', holder: 'brain', weight: 0.6 }]);
      })));
    expect(await rust.readRowAttribution({ kind: 'fact', id: Number(seedFact!.id), sourceId: 'default', slug: 'people/alice-example', worldOnly: false, excludePrivate: false }))
      .toMatchObject({ trust_tier: 'user_confirmed', write_origin: { channel: 'engine-swap-native-test', taint_inputs: [{ table: 'facts', id: 7, tier: 'agent_written' }] } });
    expect(await rust.readRowAttribution({ kind: 'take', pageId: Number(takePage!.id), rowNum: 1 }))
      .toMatchObject({ trust_tier: 'user_confirmed', write_origin: { channel: 'engine-swap-native-test', taint_inputs: [{ table: 'facts', id: 7, tier: 'agent_written' }] } });
    const failback = {
      primary: w.primary, rust, recordPath: w.deps.recordPath, brainKey: 'pglite-test', runDir: join(w.home, '.gbrain', 'engine-swap', 'pglite-test'),
      writers: async () => null,
      prober: async () => ({ effective_engine: 'pglite', database_path: w.dbPath, ok: true }),
    };
    const plan = await inHome(w, () => planFailback(failback));
    expect(plan.pages.changed + plan.pages.added).toBeGreaterThanOrEqual(1);
    const back = await inHome(w, () => runFailback(failback, plan.plan_hash));
    expect(back.failback!.state).toBe('succeeded');
    expect((await verifyFailback(rust, w.primary)).mismatches).toEqual([]);
    expect((await w.primary.getPage('notes/late-example'))!.compiled_truth).toBe('Edited on the Rust engine.');
    expect(await w.primary.getConfig('example.failback')).toBe('from-rust');
    expect(await w.primary.readRowAttribution({ kind: 'fact', id: Number(seedFact!.id), sourceId: 'default', slug: 'people/alice-example', worldOnly: false, excludePrivate: false }))
      .toMatchObject({ trust_tier: 'user_confirmed', write_origin: { channel: 'engine-swap-native-test', taint_inputs: [{ table: 'facts', id: 7, tier: 'agent_written' }] } });
    const copiedPage = await w.primary.getPage('notes/rust-only-example');
    expect(await w.primary.readRowAttribution({ kind: 'take', pageId: Number(copiedPage!.id), rowNum: 1 }))
      .toMatchObject({ trust_tier: 'user_confirmed', write_origin: { channel: 'engine-swap-native-test', taint_inputs: [{ table: 'facts', id: 7, tier: 'agent_written' }] } });
    expect(configEngine(w)).toBe('pglite');
    expect((await readGraduationRow(w.primary))!.state).toBe('rolled_back');
  }, 180_000);

  // Soft deletes across the swap and back, against the real Rust store (the failback unit tests use a PGLite stand-in for it).
  const failbackDepsOf = (w: World): Parameters<typeof planFailback>[0] => ({
    primary: w.primary, rust: w.rig.rust, recordPath: w.deps.recordPath, brainKey: 'pglite-test', runDir: join(w.home, '.gbrain', 'engine-swap', 'pglite-test'),
    writers: async () => null,
    prober: async () => ({ effective_engine: 'pglite', database_path: w.dbPath, ok: true }),
  });
  const gone = { sourceId: 'default', includeDeleted: true };

  test('a page soft-deleted on the primary before the swap is held by the Rust store as a soft delete', async () => {
    const w = await open({}, async primary => {
      await primary.putPage('notes/late-example', { type: 'note', title: 'Late', compiled_truth: 'Removed before the swap.', timeline: '' });
      await primary.softDeletePage('notes/late-example', { sourceId: 'default' });
    });
    const before = (await w.primary.getPage('notes/late-example', gone))!.deleted_at;
    expect(before).toBeTruthy();
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    expect(await w.rig.rust.getAllSlugs({ sourceId: 'default' })).toContain('notes/late-example');
    const row = await w.rig.rust.getPage('notes/late-example', gone);
    expect(row).not.toBeNull();
    expect(new Date(row!.deleted_at as never).getTime()).toBe(new Date(before as never).getTime());
    expect(await w.rig.rust.getPage('notes/late-example', { sourceId: 'default' })).toBeNull();
  }, 180_000);

  test('swap, soft-delete on the Rust engine, failback: the old primary holds the row with deleted_at and restore_page works; a page that exists on Rust only as a soft delete is carried', async () => {
    const w = await open({}, async primary => { await primary.putPage('notes/late-example', { type: 'note', title: 'Late', compiled_truth: 'Removed on the Rust engine.', timeline: '' }); });
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    const rust = w.rig.rust;
    await rust.softDeletePage('notes/late-example', { sourceId: 'default' });
    await rust.putPage('notes/made-then-deleted', { type: 'note', title: 'Made then deleted', compiled_truth: 'Made and removed on the Rust engine.', timeline: '' });
    await rust.softDeletePage('notes/made-then-deleted', { sourceId: 'default' });
    const stamp = (await rust.getPage('notes/late-example', gone))!.deleted_at;
    const stampNew = (await rust.getPage('notes/made-then-deleted', gone))!.deleted_at;
    expect(stamp).toBeTruthy();
    expect(stampNew).toBeTruthy();
    expect(await w.primary.getPage('notes/made-then-deleted', gone)).toBeNull();
    const failback = failbackDepsOf(w);
    const plan = await inHome(w, () => planFailback(failback));
    const back = await inHome(w, () => runFailback(failback, plan.plan_hash));
    expect(back.failback!.state).toBe('succeeded');
    expect((await verifyFailback(rust, w.primary)).mismatches).toEqual([]);
    for (const [slug, at] of [['notes/late-example', stamp], ['notes/made-then-deleted', stampNew]] as const) {
      const row = await w.primary.getPage(slug, gone);
      expect(row).not.toBeNull();
      expect(new Date(row!.deleted_at as never).getTime()).toBe(new Date(at as never).getTime());
      expect(await w.primary.getPage(slug, { sourceId: 'default' })).toBeNull();
      expect(await w.primary.restorePage(slug, { sourceId: 'default' })).toBe(true);
      expect(await w.primary.getPage(slug, { sourceId: 'default' })).not.toBeNull();
    }
  }, 180_000);

  const linkKeys = async (engine: BrainEngine, slug: string): Promise<string[]> =>
    (await engine.getLinks(slug, { sourceId: 'default' })).map(l => `${l.to_slug}:${l.link_type}:${l.context}`).sort();

  test('a link from a live page to a page soft-deleted on the Rust engine survives failback: restoring the target on the old primary brings the link back', async () => {
    const w = await open({}, async primary => {
      for (const slug of ['notes/hub-example', 'notes/hub-edited-example', 'notes/target-example', 'notes/other-example']) {
        await primary.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body`, timeline: '' });
      }
      await primary.addLink('notes/hub-example', 'notes/target-example', 'hub to target', 'cites', 'manual');
      await primary.addLink('notes/hub-edited-example', 'notes/target-example', 'edited hub to target', 'cites', 'manual');
    });
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    const rust = w.rig.rust;
    // On the Rust engine: one hub gains a link (its links are rewritten on the primary), then the target is soft-deleted.
    await rust.addLink('notes/hub-edited-example', 'notes/other-example', 'edited hub to other', 'cites', 'manual');
    await rust.softDeletePage('notes/target-example', { sourceId: 'default' });
    const failback = failbackDepsOf(w);
    const plan = await inHome(w, () => planFailback(failback));
    const back = await inHome(w, () => runFailback(failback, plan.plan_hash));
    expect(back.failback!.state).toBe('succeeded');
    expect((await verifyFailback(rust, w.primary)).mismatches).toEqual([]);
    expect(await w.primary.getPage('notes/target-example', { sourceId: 'default' })).toBeNull();
    expect(await w.primary.restorePage('notes/target-example', { sourceId: 'default' })).toBe(true);
    expect(await linkKeys(w.primary, 'notes/hub-example')).toEqual(['notes/target-example:cites:hub to target']);
    expect(await linkKeys(w.primary, 'notes/hub-edited-example')).toEqual(['notes/other-example:cites:edited hub to other', 'notes/target-example:cites:edited hub to target']);
  }, 180_000);

  test('a page whose links changed on the Rust engine before it was soft-deleted there carries the Rust links to the old primary', async () => {
    const w = await open({}, async primary => {
      for (const slug of ['notes/source-example', 'notes/old-target-example', 'notes/new-target-example']) {
        await primary.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body`, timeline: '' });
      }
      await primary.addLink('notes/source-example', 'notes/old-target-example', 'old link', 'cites', 'manual');
    });
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    const rust = w.rig.rust;
    await rust.removeLink('notes/source-example', 'notes/old-target-example');
    await rust.addLink('notes/source-example', 'notes/new-target-example', 'new link', 'cites', 'manual');
    await rust.softDeletePage('notes/source-example', { sourceId: 'default' });
    const failback = failbackDepsOf(w);
    const plan = await inHome(w, () => planFailback(failback));
    const back = await inHome(w, () => runFailback(failback, plan.plan_hash));
    expect(back.failback!.state).toBe('succeeded');
    expect((await verifyFailback(rust, w.primary)).mismatches).toEqual([]);
    expect(await w.primary.restorePage('notes/source-example', { sourceId: 'default' })).toBe(true);
    expect(await linkKeys(w.primary, 'notes/source-example')).toEqual(['notes/new-target-example:cites:new link']);
  }, 180_000);

  // Waiting on the Rust engine serving managed storage (master holds managed_persistence back, store-capabilities.ts): the donor's
  // managed-swap refusals (switch off, seed plan without the managed-mode tables, resume at fenced or verified, legacy fenced
  // records) only apply once it does. The plan's own managed refusal (`unserved`) stays covered by test/engine-swap-managed-storage.test.ts.

  test('managed mode committed after the check before the drain is refused inside the fence, and the committed mode stays', async () => {
    const w = await open();
    const runId = '00000000-0000-4000-8000-0000000000ab';
    const real = managedRunGate(undefined, async () => true);
    // The mode is committed outside the fence transaction, after the check before the drain passed.
    const gate: ManagedRunGate = async (engine, phase) => {
      await real(engine, phase);
      if (phase === 'before_drain') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    };
    const error = await fencePrimary(w.primary, runId, { hostId: w.deps.hostId, config: w.deps.config, gate }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).reason).toBe('managed_storage');
    expect(await primaryFenced(w.primary, runId)).toBe(false);
    expect((await w.primary.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1'))[0]!.enabled).toBe(true);
  }, 120_000);

  test('a brain that turns managed inside the fence transaction is refused there, and the fence and the change roll back', async () => {
    const w = await open();
    const runId = '00000000-0000-4000-8000-0000000000aa';
    const real = managedRunGate(undefined, async () => true);
    // The mode flips after the gate's check before the drain and after the triggers are in place, inside the same transaction.
    const gate: ManagedRunGate = async (engine, phase) => {
      if (phase === 'in_fence') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await real(engine, phase);
    };
    const error = await fencePrimary(w.primary, runId, { hostId: w.deps.hostId, config: w.deps.config, gate }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).reason).toBe('managed_storage');
    expect(await primaryFenced(w.primary, runId)).toBe(false);
    expect((await w.primary.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton=1'))[0]!.enabled).toBe(false);
    expect(await w.primary.putPage('notes/after-fence-refusal-example', { type: 'note', title: 'After', compiled_truth: 'Still writable.', timeline: '' })).toBeTruthy();
    // The custody row commits with the fence or not at all: the refusal leaves no run owning the primary, so a later
    // graduation under another run ID is not blocked by the abandoned one.
    expect(await readGraduationRow(w.primary)).toBeNull();
    const other = '00000000-0000-4000-8000-0000000000ac';
    expect((await fencePrimary(w.primary, other, { hostId: w.deps.hostId, config: w.deps.config })).tables).toBeGreaterThan(10);
    expect(await primaryFenced(w.primary, other)).toBe(true);
    await dropGraduationFence(w.primary);
    await w.primary.executeRaw('DELETE FROM persistence_graduation');
    // A primary that still takes writes is drained on every fence attempt: a blocker that appeared since stops it.
    await w.primary.executeRaw(`INSERT INTO config (key, value) VALUES ('persistence.writer_admin_lock', '{"locked": true, "set_at": "2026-11-29T00:00:00Z"}')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    const again = await fencePrimary(w.primary, runId, { hostId: w.deps.hostId, config: w.deps.config }).then(() => null, (e: unknown) => e);
    expect(again).toBeInstanceOf(DrainBlockedError);
    expect((again as DrainBlockedError).blockers.map(b => b.kind)).toContain('writer_admin_lock');
    expect(await primaryFenced(w.primary, runId)).toBe(false);
  }, 120_000);

  test('a persistence state that goes missing before the fence keeps its storage_error, not a fence failure', async () => {
    const w = await open();
    await w.primary.executeRaw('DELETE FROM persistence_brain');
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, (e: unknown) => e));
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).code).toBe('storage_error');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('checkpointed');
    expect(stopped.error!.code).toBe('storage_error');
    expect(stopped.error!.reason).toBeNull();
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(false);
  }, 120_000);
  test('a source a writer claims while managed storage is off refuses the run before the drain, so the claim stays and classic sync still refuses the source', async () => {
    const w = await open();
    await w.primary.executeRaw(`INSERT INTO sources (id, name) VALUES ('work-example', 'work-example')`);
    await w.primary.executeRaw(`INSERT INTO persistence_worktrees (id) VALUES ('00000000-0000-4000-8000-0000000c1a11')`);
    await w.primary.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id)
      SELECT id, incarnation, '00000000-0000-4000-8000-0000000c1a11' FROM sources WHERE id='work-example'`);
    expect(await w.primary.isSourceClaimed('work-example')).toBe(true);
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash', false), w.deps).then(() => null, (e: unknown) => e));
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).reason).toBe('managed_storage');
    expect(String((error as OperationError).why)).toContain('a writer claims source(s) work-example');
    expect(String((error as OperationError).why)).toContain('The run stopped before the write fence');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('checkpointed');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(false);
    expect(configEngine(w)).toBe('pglite');
    expect(await w.primary.isSourceClaimed('work-example')).toBe(true);
    const sync = await resolveSyncPersistenceMode(w.primary, { sourceId: 'work-example' } as never).then(() => null, (e: unknown) => e);
    expect((sync as OperationError).code).toBe('writer_coordinator_required');
  }, 120_000);

  test('a run stopped after its fence committed but before the record said fenced is refused as fenced on resume, never as before the fence', async () => {
    let fail = true;
    const fs: SwapFs = { ...REAL_FS, rename: (from, to) => { if (fail && to.endsWith('run.json') && readFileSync(from, 'utf8').includes('"fenced"')) { fail = false; throw new Error('killed'); } REAL_FS.rename(from, to); } };
    const w = await open({ fs, managedSwapEnv: '1' });
    const first = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
    expect(String((first as Error).message)).toBe('killed');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('checkpointed');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
    await withGraduationRun(w.primary, stopped.run_id, tx => tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'));
    stopped.managed = true;
    const error = await inHome(w, async () => runSwapStates(stopped, w.deps).then(() => null, (e: unknown) => e));
    expect(error).toBeInstanceOf(OperationError);
    expect((error as OperationError).reason).toBe('managed_storage');
    expect(String((error as OperationError).why)).toContain('The run stopped with the write fence up');
    expect(String((error as OperationError).why)).not.toContain('before the write fence');
    expect(((error as OperationError).fix as { requires_exclusive?: boolean }).requires_exclusive).toBe(true);
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

});

/** A belief_events row: a table the Rust store has no home for (a seed gap, rust/docs/store/seed.md). */
const BELIEF_ROW = `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause)
  VALUES ('\\x01'::bytea, 'default', gen_random_uuid(), 'notes/x', 'page', 'notes/x', 'created', 'user', 'world', gen_random_uuid(), 0, 'h', '{}'::jsonb)`;

(HAVE_ADDON ? describe : describe.skip)('the swap recounts seed gaps behind the fence (the seed count is stale)', () => {
  beforeEach(() => { world = null; });
  afterEach(async () => {
    if (world) { await world.rig.close().catch(() => undefined); await world.primary.disconnect().catch(() => undefined); }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('a fresh initSchema brain with the seed fixture has no gap row: the store-free seed plan counts 0', async () => {
    const w = await open();
    const fresh = await freshGapEvidence(w.primary, () => readSeedPlanWithoutStore(w.addon));
    expect(fresh.gaps).toEqual(Object.fromEntries(Object.keys(fresh.gaps).map(k => [k, 0])));
    expect(fresh.total).toBe(0);
  }, 120_000);

  test('a gap row written after the seed (0 at seed time) refuses verification_incomplete at the fence, and authority stays', async () => {
    const w = await open();
    await w.primary.executeRaw(BELIEF_ROW);
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
    await expectRefused(Promise.reject(error), 'verification_incomplete');
    expect((error as Error).message).toContain('belief_events 1');
    expect((error as Error).message).toContain('have no home in the Rust store');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('fenced');
    expect(stopped.error).toMatchObject({ state: 'fenced', reason: 'verification_incomplete' });
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  test('a shared-skill catalog row (still a gap) refuses the same way', async () => {
    const w = await open();
    // Fixture write with the publication triggers off (real adoption runs through the persistence coordinator); the swap only reads it.
    await w.primary.transaction(async tx => {
      await tx.executeRaw('SET LOCAL session_replication_role = replica');
      await tx.executeRaw(`INSERT INTO shared_skill_heads (source_id, source_incarnation, pack_id, name, revision, metadata, policy_epoch)
        VALUES ('default', gen_random_uuid(), 'pack-a', 'skill-a', gen_random_uuid(), '{}'::jsonb, 'e1')`);
    });
    const error = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e));
    await expectRefused(Promise.reject(error), 'verification_incomplete');
    expect((error as Error).message).toContain('shared_skill_heads 1');
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  test('a gap row the seed counted and that is gone by the fence does not block: the run succeeds with 0 gaps', async () => {
    const w = await open({}, async primary => { await primary.executeRaw(BELIEF_ROW); });
    await w.primary.executeRaw('DELETE FROM belief_events');
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.verify!.gaps!.total).toBe(0);
    expect(configEngine(w)).toBe('rust');
  }, 120_000);

  test('the store-free seed plan answers while the shadow child holds the store, opens nothing there, and equals the store\'s plan', async () => {
    const w = await open();
    await w.primary.executeRaw(BELIEF_ROW);
    const store = join(w.deps.shadowDir, 'store');
    const listing = () => readdirSync(store, { recursive: true }).map(String).sort().map(f => `${f}:${statSync(join(store, f)).mtimeMs}`);
    const before = listing();
    const fresh = await freshGapEvidence(w.primary, () => readSeedPlanWithoutStore(w.addon));
    expect(fresh.total).toBe(1);
    expect(fresh.gaps.belief_events).toBe(1);
    expect(listing()).toEqual(before);
    // The store's own plan (the authority behind the fence) is the same plan.
    expect(seedPlanDigest(await w.rig.rpc<SeedPlan>('seedPlan'))).toBe(fresh.plan_digest);
  }, 120_000);

  test('a run whose plan counted with another seed plan refuses at the fence; the matching digest runs', async () => {
    const w = await open();
    const other = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash', false, 'not-this-plan'), w.deps).then(() => null, e => e));
    await expectRefused(Promise.reject(other), 'verification_incomplete');
    expect((other as Error).message).toContain('differs from the one the plan counted gaps with (not-this-plan)');
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  test('the matching seed plan digest is recorded and the run succeeds', async () => {
    const w = await open();
    const digest = seedPlanDigest(await readSeedPlanWithoutStore(w.addon));
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash', false, digest), w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.seed_plan_digest).toBe(digest);
  }, 120_000);
});
