/**
 * The engine swap run (PR S5b, src/core/engine-swap/run.ts) on a real PGLite primary and a real seeded Rust store.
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
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { runSwapStates, startRecord, type SwapRunDeps } from '../src/core/engine-swap/run.ts';
import { readSwapRecord, REAL_FS, swapRunDir, writeSwapRecord, type SwapFs, type SwapState } from '../src/core/engine-swap/record.ts';
import { switchAuthority } from '../src/core/engine-swap/route.ts';
import { primaryFenced } from '../src/core/engine-swap/fence.ts';
import { planFailback, runFailback, verifyFailback } from '../src/core/engine-swap/failback.ts';
import { readGraduationRow } from '../src/core/persistence/graduation-schema.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { freshGapEvidence, seedPlanDigest } from '../src/core/engine-swap/seed-gap-recheck.ts';
import { readSeedPlanWithoutStore, type SeedPlan } from '../src/core/rust-engine/store.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import { openFollowRig, type FollowRig } from './helpers/follow-rig.ts';
import { withEnv } from './helpers/with-env.ts';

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
    recordPath: join(home, '.gbrain', 'engine-swap', 'pglite-test', 'run.json'),
    intervalRows: 2,
    ...over,
  };
  world = { home, primary, rig, addon, dbPath, deps };
  return world;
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
    const { routeOverrideRefusal } = await import('../src/core/engine-swap/route.ts');
    w.deps.routeCheck = () => routeOverrideRefusal(['DATABASE_URL'], []);
    await inHome(w, async () => expectRefused(runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps), 'route_override'));
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('verified');
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);
  test('swap, write on the Rust engine, failback: the writes reach the old primary and both engines read the same', async () => {
    const w = await open();
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps));
    expect(done.state).toBe('succeeded');
    // Writes served by the real Rust engine after the swap: an edit, a new page with a tag and a timeline entry, a key.
    const rust = w.rig.rust;
    await rust.putPage('notes/late-example', { type: 'note', title: 'Late', compiled_truth: 'Edited on the Rust engine.', timeline: '' });
    await rust.putPage('notes/rust-only-example', { type: 'note', title: 'Rust only', compiled_truth: 'Made on the Rust engine.', timeline: '' });
    await rust.setConfig('example.failback', 'from-rust');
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
    expect(configEngine(w)).toBe('pglite');
    expect((await readGraduationRow(w.primary))!.state).toBe('rolled_back');
  }, 180_000);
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
    const other = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash', 'not-this-plan'), w.deps).then(() => null, e => e));
    await expectRefused(Promise.reject(other), 'verification_incomplete');
    expect((other as Error).message).toContain('differs from the one the plan counted gaps with (not-this-plan)');
    expect(configEngine(w)).toBe('pglite');
  }, 120_000);

  test('the matching seed plan digest is recorded and the run succeeds', async () => {
    const w = await open();
    const digest = seedPlanDigest(await readSeedPlanWithoutStore(w.addon));
    const done = await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash', digest), w.deps));
    expect(done.state).toBe('succeeded');
    expect(done.seed_plan_digest).toBe(digest);
  }, 120_000);
});
