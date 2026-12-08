/**
 * The managed carry through the real engine swap run (src/core/engine-swap/run.ts, managed-carry.ts) on a real PGLite
 * primary and a real seeded Rust store.
 *
 * Authoring gate (docs/TESTING.md): (1) protects a managed brain moving to the Rust engine: its managed-mode tables reach
 * the Rust store, the Rust brain reads as managed, and no run switches on a carry that was not verified for the store it
 * switches to. (2) Fails when the carry is skipped, when a write after the pre-copy is lost, when a resume switches on a
 * stale carry verification, when a store fence left by a stopped run blocks the re-verification, when a re-approved run
 * stays pinned to another build's seed plan, when the carry plan cannot be read and the run is not refused by name, when
 * an unmanaged run's record gains managed fields, or when an approved managed run that now reads unmanaged skips the
 * switch check. (3) engine-swap-managed-carry.test.ts covers the carry against a fake store; nothing else runs it through
 * the swap. (4) Seams: as in engine-swap-run.serial.test.ts (in-process shadow child, injected route probe).
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { runSwapStates, startRecord, type SwapRunDeps } from '../src/core/engine-swap/run.ts';
import { readSwapRecord, REAL_FS, swapRecordPath, type SwapFs, type SwapRecord, type SwapState } from '../src/core/engine-swap/record.ts';
import { primaryFenced } from '../src/core/engine-swap/fence.ts';
import { managedCarryPlanDigest, type ManagedCarryPlan } from '../src/core/engine-swap/managed-carry.ts';
import { withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { readManagedMode } from '../src/core/persistence/managed-mode.ts';
import { defaultStoreFence, runEngineSwap } from '../src/commands/engine-swap.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import { openFollowRig, type FollowRig } from './helpers/follow-rig.ts';
import { assertNoCarryTracking } from './helpers/carry-tracking.ts';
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

/** A world whose config file lives where the CLI looks for it, so `runEngineSwap --resume` finds the run. */
async function open(over: Partial<SwapRunDeps> = {}): Promise<World> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-swap-carry-'));
  dirs.push(home);
  const dbPath = join(home, '.gbrain', 'brain.pglite');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }));
  const primary = new PGLiteEngine();
  await primary.connect({ engine: 'pglite', database_path: dbPath });
  await primary.initSchema();
  await fillSeedFixture(primary);
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const config = { engine: 'pglite' as const, database_path: dbPath };
  const brainKey = shadowBrainKey(config as never)!;
  const shadowDir = await withEnv({ GBRAIN_HOME: home }, async () => shadowDirFor(brainKey));
  const rig = await openFollowRig(primary, addon, shadowDir, 'pglite');
  const reads = openReadSource(primary, { pauseMs: 0 });
  const deps: SwapRunDeps = {
    primary, config: config as never, brainKey, shadowDir,
    rustStore: join(shadowDir, 'store'), hostId: '00000000-0000-4000-8000-000000000001',
    openRust: async () => ({ rpc: rig.rpc, reads, close: async () => undefined }),
    prober: async () => ({ effective_engine: 'rust', database_path: join(shadowDir, 'store'), ok: true }),
    routeCheck: () => null,
    recordPath: await withEnv({ GBRAIN_HOME: home }, async () => swapRecordPath(brainKey)),
    intervalRows: 2,
    ...over,
  };
  world = { home, primary, rig, addon, dbPath, deps };
  return world;
}

function inHome<T>(w: World, fn: () => Promise<T>): Promise<T> {
  return withEnv({ GBRAIN_HOME: w.home }, fn);
}

const configEngine = (w: World): string => JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')).engine;
const WT = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Managed-mode rows a managed brain holds: worktrees, a claimed source, a queued request and a sync marker. */
/** Managed rows the drain does not block on: a committed request, a binding with no host binding. */
async function managedRows(primary: PGLiteEngine): Promise<void> {
  await primary.executeRaw(`INSERT INTO sources (id, name) VALUES ('work-example', 'work-example')`);
  await primary.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id, state) VALUES ($1::uuid, gen_random_uuid(), 'active')`, [WT(1)]);
  await primary.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1::uuid, gen_random_uuid())`, [WT(2)]);
  await primary.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id)
    SELECT id, incarnation, $1::uuid FROM sources WHERE id = 'work-example'`, [WT(1)]);
  await primary.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
    await tx.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, intent, worktree_id, state, outcome, completed_at)
      VALUES ('local_cli', 'carry', gen_random_uuid(), 'put_page', 'work-example', (SELECT incarnation FROM sources WHERE id = 'work-example'), 'notes/carry-example', gen_random_uuid()::text, '{}'::jsonb, 0, 0, '{}'::jsonb, $1::uuid, 'committed', '{}'::jsonb, now())`, [WT(1)]);
  });
  await primary.executeRaw(`INSERT INTO sync_wanted_markers (source_id, intent, requested_by) VALUES ('default', 'pull', 'carry-test')`);
  await primary.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
}

async function primaryCount(primary: PGLiteEngine, relation: string): Promise<number> {
  const [row] = await primary.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM ${relation}`);
  return Number(row!.n);
}

/** The managed carry plan this build's store reports. */
async function storePlan(w: World): Promise<ManagedCarryPlan> {
  return w.rig.rpc<ManagedCarryPlan>('managedCarryPlan', {});
}

/** Closes the rig and opens the Rust store as the swapped brain would: its mode and its brain id. */
async function rustBrain(w: World): Promise<{ managed: boolean; brainId: string | null }> {
  await w.rig.close();
  const rust = openRustEngine({ addon: w.addon, databasePath: w.deps.rustStore });
  await rust.connect({ engine: 'pglite', database_path: w.deps.rustStore } as never);
  try {
    const managed = await readManagedMode(rust as never);
    const state = JSON.parse(await (rust as unknown as { readWriterAdminState(): Promise<string> }).readWriterAdminState()) as { brain: { id: string } | null };
    return { managed, brainId: state.brain?.id ?? null };
  } finally {
    await rust.disconnect();
  }
}

async function primaryBrainId(primary: PGLiteEngine): Promise<string> {
  const [row] = await primary.executeRaw<{ id: string }>('SELECT brain_id::text AS id FROM persistence_brain WHERE singleton = 1');
  return row!.id;
}

/** Runs `deps` from a fresh managed record; returns the refusal, or null. */
function runManaged(w: World, deps: SwapRunDeps = w.deps): Promise<unknown> {
  return inHome(w, async () => runSwapStates(startRecord(deps, 'planhash', 'policyhash', true), deps).then(() => null, (e: unknown) => e));
}

function resume(w: World, deps: SwapRunDeps = w.deps): Promise<unknown> {
  return inHome(w, async () => runSwapStates(readSwapRecord(deps.recordPath)!, deps).then(() => null, (e: unknown) => e));
}

/** Rewrites the stored record with `edit`. */
function editRecord(w: World, edit: (r: Record<string, any>) => void): void {
  const r = JSON.parse(readFileSync(w.deps.recordPath, 'utf8'));
  edit(r);
  writeFileSync(w.deps.recordPath, JSON.stringify(r));
}

/** A dep that throws `killed` the first time `when` holds. */
function killOnce<A extends unknown[]>(when: (...a: A) => boolean): (...a: A) => void {
  let armed = true;
  return (...a: A) => { if (armed && when(...a)) { armed = false; throw new Error('killed'); } };
}

(HAVE_ADDON ? describe : describe.skip)('the managed carry through the engine swap on PGLite', () => {
  beforeEach(() => { world = null; });
  afterEach(async () => {
    if (world) { await world.rig.close().catch(() => undefined); await world.primary.disconnect().catch(() => undefined); }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('a managed brain swaps to Rust: a run killed after its pre-copy resumes, writes since reach the store, and the Rust brain reads as managed', async () => {
    // The record write that marks the pre-copy done fails once: the run stops before the fence with the copy on disk.
    let armed = true;
    const fs: SwapFs = { ...REAL_FS, rename: (from, to) => {
      if (armed && to.endsWith('run.json') && (JSON.parse(readFileSync(from, 'utf8')) as SwapRecord).managed_carry?.precopy.done === true) { armed = false; throw new Error('killed'); }
      REAL_FS.rename(from, to);
    } };
    const w = await open({ managedSwapEnv: '1', fs });
    await managedRows(w.primary);
    const first = await runManaged(w);
    expect((first as OperationError).reason).toBe('verification_incomplete');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('checkpointed');
    expect(stopped.error!.code).toBe('carry_failed');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(false);
    // Writes between the pre-copy and the fence: the change tracking keeps them for the carry behind the fence.
    await w.primary.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1::uuid, gen_random_uuid())`, [WT(3)]);
    await w.primary.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [WT(2)]);
    await w.primary.executeRaw(`UPDATE sync_wanted_markers SET requested_by = 'carry-test-2' WHERE source_id = 'default'`);
    expect(await resume(w)).toBeNull();
    const done = readSwapRecord(w.deps.recordPath)!;
    expect(done.state).toBe('succeeded');
    expect(configEngine(w)).toBe('rust');
    const carry = done.managed_carry!;
    expect(carry.precopy.done).toBe(true);
    expect(carry.delta!.carried).toBeGreaterThanOrEqual(2);
    expect(carry.delta!.deleted).toBe(1);
    expect(carry.delta!.recopied).toContain('persistence_brain');
    expect(carry.verified!.plan_digest).toBe(managedCarryPlanDigest(await storePlan(w)));
    for (const relation of ['persistence_worktrees', 'persistence_requests', 'persistence_source_bindings', 'sync_wanted_markers', 'persistence_brain']) {
      expect(carry.verified!.relations.find(r => r.relation === relation)!.rows).toBe(await primaryCount(w.primary, relation));
    }
    // The run removed its change tracking once the primary was cut over.
    await assertNoCarryTracking(w.primary);
    const brainId = await primaryBrainId(w.primary);
    expect(await rustBrain(w)).toEqual({ managed: true, brainId });
  }, 240_000);

  // A trigger that runs before the tracking's and deletes the row just inserted leaves the evidence ending in an insert for a row
  // that is gone; the carry decides by reading the primary row by key, so the store must end without it.
  test('a row inserted and deleted by an earlier trigger of the same statement is absent from the Rust store after the swap', async () => {
    let armed = true;
    const fs: SwapFs = { ...REAL_FS, rename: (from, to) => {
      if (armed && to.endsWith('run.json') && (JSON.parse(readFileSync(from, 'utf8')) as SwapRecord).managed_carry?.precopy.done === true) { armed = false; throw new Error('killed'); }
      REAL_FS.rename(from, to);
    } };
    const w = await open({ managedSwapEnv: '1', fs });
    await managedRows(w.primary);
    expect(((await runManaged(w)) as OperationError).reason).toBe('verification_incomplete');
    await w.primary.executeRaw(`CREATE FUNCTION public.carry_nested_delete() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN DELETE FROM persistence_worktrees WHERE id = NEW.id; RETURN NULL; END $f$`);
    await w.primary.executeRaw(`CREATE TRIGGER aa_carry_nested AFTER INSERT ON persistence_worktrees FOR EACH ROW EXECUTE FUNCTION public.carry_nested_delete()`);
    await w.primary.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1::uuid, gen_random_uuid())`, [WT(3)]);
    expect(await primaryCount(w.primary, 'persistence_worktrees')).toBe(2);
    await w.primary.executeRaw(`DROP TRIGGER aa_carry_nested ON persistence_worktrees`);
    // The evidence says the last event of the key was an insert; the primary says the row is not there.
    expect((await w.primary.executeRaw<{ op: string }>(`SELECT op FROM gbrain_carry.changes WHERE relation = 'persistence_worktrees' AND key->>'id' = $1 ORDER BY seq DESC LIMIT 1`, [WT(3)]))[0]!.op).toBe('insert');
    expect(await resume(w)).toBeNull();
    const done = readSwapRecord(w.deps.recordPath)!;
    expect(done.state).toBe('succeeded');
    expect(done.managed_carry!.delta!.deleted).toBeGreaterThanOrEqual(1);
    // The store's count for the relation equals the primary's (a leftover row would refuse the swap as carry_verify_failed).
    expect(done.managed_carry!.verified!.relations.find(r => r.relation === 'persistence_worktrees')!.rows).toBe(2);
    expect(await rustBrain(w)).toMatchObject({ managed: true });
  }, 240_000);

  // ES-01: a run is switched only on a carry verified for the store's current carry plan. A record whose verification
  // names another plan (an earlier build's) goes back behind the write fence and verifies again.
  test('a managed run stopped at verified whose carry names another carry plan verifies again and finishes', async () => {
    const w = await open({ managedSwapEnv: '1', beforeState: killOnce((s: SwapState) => s === 'verified') });
    await managedRows(w.primary);
    expect(String((await runManaged(w) as Error).message)).toBe('killed');
    editRecord(w, r => { r.managed_carry.verified.plan_digest = '0000000000000000'; });
    const lines: string[] = [];
    expect(await resume(w, { ...w.deps, progress: l => { lines.push(l); } })).toBeNull();
    expect(lines.some(l => l.includes('the managed carry is verifying again behind the write fence'))).toBe(true);
    const done = readSwapRecord(w.deps.recordPath)!;
    expect(done.state).toBe('succeeded');
    expect(done.managed_carry!.verified!.plan_digest).toBe(managedCarryPlanDigest(await storePlan(w)));
    expect((await rustBrain(w)).managed).toBe(true);
  }, 240_000);

  test('a managed run whose probe failed (the config restored, the store fence kept) verifies a stale carry again and finishes', async () => {
    let probes = 0;
    const w = await open({ managedSwapEnv: '1' });
    w.deps.prober = async () => (++probes === 1 ? { effective_engine: 'pglite', database_path: w.dbPath, ok: false } : { effective_engine: 'rust', database_path: w.deps.rustStore, ok: true });
    await managedRows(w.primary);
    expect((await runManaged(w) as OperationError).reason).toBe('verification_incomplete');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('verified');
    expect(stopped.error!.code).toBe('route_probe_failed');
    expect(configEngine(w)).toBe('pglite');
    editRecord(w, r => { r.managed_carry.verified.plan_digest = '0000000000000000'; });
    expect(await resume(w)).toBeNull();
    const done = readSwapRecord(w.deps.recordPath)!;
    expect(done.state).toBe('succeeded');
    expect(done.managed_carry!.verified!.plan_digest).toBe(managedCarryPlanDigest(await storePlan(w)));
    expect(configEngine(w)).toBe('rust');
  }, 240_000);

  // The named exit: a run killed after it fenced the Rust store holds this run's store fence. The re-verification lifts
  // it (a carry write may not cross it), verifies behind the primary's fence, and the run finishes.
  test('a managed run killed after the store fence with a stale carry lifts its own store fence, verifies again and finishes', async () => {
    const w = await open({ managedSwapEnv: '1', onStep: killOnce((step: string) => step === 'store_fenced') });
    await managedRows(w.primary);
    expect(String((await runManaged(w) as Error).message)).toBe('killed');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('verified');
    expect(configEngine(w)).toBe('pglite');
    editRecord(w, r => { r.managed_carry.verified.plan_digest = '0000000000000000'; });
    const lines: string[] = [];
    expect(await resume(w, { ...w.deps, progress: (l: string) => { lines.push(l); } })).toBeNull();
    expect(lines).toContain('engine swap: the managed carry is verifying again behind the write fence');
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('succeeded');
    expect((await rustBrain(w)).managed).toBe(true);
  }, 240_000);

  // A run recorded at fenced or verified that was refused before this build carried managed mode finishes here.
  for (const at of ['fenced', 'verified'] as SwapState[]) {
    test(`a managed brain resumed at ${at} with the switch on carries and finishes`, async () => {
      const w = await open({ managedSwapEnv: '1', beforeState: killOnce((s: SwapState) => s === at) });
      expect(String((await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e)) as Error).message)).toBe('killed');
      const stopped = readSwapRecord(w.deps.recordPath)!;
      await withGraduationRun(w.primary, stopped.run_id, tx => tx.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'));
      editRecord(w, r => { r.managed = true; delete r.managed_carry; });
      expect(await resume(w)).toBeNull();
      const done = readSwapRecord(w.deps.recordPath)!;
      expect(done.state).toBe('succeeded');
      expect(done.managed_carry!.verified!.plan_digest).toBe(managedCarryPlanDigest(await storePlan(w)));
      expect(await rustBrain(w)).toEqual({ managed: true, brainId: await primaryBrainId(w.primary) });
    }, 240_000);
  }

  // ES-02 and the stranding case: a managed run pinned to another build's seed plan is refused by name behind the fence,
  // and approving the plan again (--resume --expect) takes this build's seed plan, so the run finishes.
  test('a managed run pinned to another seed plan is refused seed_plan_changed, stays fenced, and --resume --expect re-pins it and finishes', async () => {
    const w = await open({ managedSwapEnv: '1', beforeState: killOnce((s: SwapState) => s === 'fenced') });
    await managedRows(w.primary);
    expect(String((await runManaged(w) as Error).message)).toBe('killed');
    editRecord(w, r => { r.seed_plan_digest = 'aaaaaaaaaaaaaaaa'; });
    const refused = await resume(w);
    expect((refused as OperationError).reason).toBe('verification_incomplete');
    expect(String((refused as OperationError).why)).toContain('--resume --expect');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('fenced');
    expect(stopped.error!.code).toBe('seed_plan_changed');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
    expect(configEngine(w)).toBe('pglite');
    const cli = async (extra: string[]): Promise<{ code: number; doc: Record<string, any> }> => {
      let text = '';
      const code = await withEnv({ GBRAIN_HOME: w.home, GBRAIN_RUST_ENGINE_ADDON: BUILT, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, async () => runEngineSwap(['--to', 'rust', '--resume', ...extra, '--json'], {
        openEngine: async () => Object.assign(Object.create(w.primary), { disconnect: async () => undefined }) as BrainEngine,
        readShadowStatus: async () => null, resolveBrain: () => 'host', env: { GBRAIN_SWAP_MANAGED: '1' }, home: '',
        run: { brainInUse: () => false, addonCheck: async () => null, openRust: w.deps.openRust,
          storeFence: defaultStoreFence(w.deps.rustStore, { env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } }),
          prober: async () => ({ effective_engine: 'rust', database_path: w.deps.rustStore, ok: true }) },
        out: t => { text += t; },
        writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); text = r.stdout ?? ''; return r.exitCode; },
      }));
      return { code, doc: JSON.parse(text) };
    };
    // The plan hash: a wrong --expect names the current one and writes nothing.
    const wrong = await cli(['--expect', '0000000000000000']);
    const hash = /its hash is ([0-9a-f]{16})/.exec(String(wrong.doc.message ?? JSON.stringify(wrong.doc)))![1]!;
    const done = await cli(['--expect', hash]);
    expect(done.code).toBe(0);
    expect(done.doc.run.state).toBe('succeeded');
    expect(done.doc.run.seed_plan_digest).not.toBe('aaaaaaaaaaaaaaaa');
    expect(configEngine(w)).toBe('rust');
  }, 240_000);

  // ES-03: the run reads the carry plan once per invocation, and a store that cannot answer it refuses by name.
  test('a resume asks the store for its carry plan once, and a plan it cannot read refuses carry_plan_unreadable with the fence up', async () => {
    const w = await open({ managedSwapEnv: '1', beforeState: killOnce((s: SwapState) => s === 'verified') });
    await managedRows(w.primary);
    expect(String((await runManaged(w) as Error).message)).toBe('killed');
    let asked = 0;
    let broken = true;
    const honest = w.deps.openRust;
    const openRust: SwapRunDeps['openRust'] = async () => {
      const side = await honest();
      const rpc = (async (method: string, params: unknown, ms?: number) => {
        if (method === 'managedCarryPlan') { asked++; if (broken) throw Object.assign(new Error('no carry plan call'), { code: 'invalid_argument' }); }
        return side.rpc(method as never, params as never, ms as never);
      }) as typeof side.rpc;
      return { ...side, rpc };
    };
    const refused = await resume(w, { ...w.deps, openRust });
    expect((refused as OperationError).reason).toBe('verification_incomplete');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.error!.code).toBe('carry_plan_unreadable');
    expect(stopped.state).toBe('verified');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(true);
    expect(configEngine(w)).toBe('pglite');
    broken = false;
    asked = 0;
    expect(await resume(w, { ...w.deps, openRust })).toBeNull();
    expect(asked).toBe(1);
  }, 240_000);

  // ES-03: the plan is read once per invocation, though a fresh run passes the gate at the checkpoint, the drain and the fence.
  test('a managed run from its start to its end asks the store for its carry plan once', async () => {
    const w = await open({ managedSwapEnv: '1' });
    await managedRows(w.primary);
    let asked = 0;
    const honest = w.deps.openRust;
    const openRust: SwapRunDeps['openRust'] = async () => {
      const side = await honest();
      const rpc = (async (method: string, params: unknown, ms?: number) => {
        if (method === 'managedCarryPlan') asked++;
        return side.rpc(method as never, params as never, ms as never);
      }) as typeof side.rpc;
      return { ...side, rpc };
    };
    expect(await runManaged(w, { ...w.deps, openRust })).toBeNull();
    expect(readSwapRecord(w.deps.recordPath)!.state).toBe('succeeded');
    expect(asked).toBe(1);
  }, 240_000);

  // An unmanaged run stopped after the Rust store fence, before the config names the store, keeps the verification it
  // recorded: the managed carry check is for managed runs only, so the run finishes without verifying again.
  test('an unmanaged run stopped after the store fence, before the config names the store, finishes without verifying again', async () => {
    const w = await open({ onStep: killOnce((step: string) => step === 'store_fenced') });
    expect(String((await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, (e: unknown) => e)) as Error).message)).toBe('killed');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('verified');
    expect(stopped.switch).toBeUndefined();
    expect(configEngine(w)).toBe('pglite');
    const verifiedAt = stopped.verify!.at;
    const lines: string[] = [];
    expect(await resume(w, { ...w.deps, progress: (l: string) => { lines.push(l); } })).toBeNull();
    expect(lines.some(l => l.includes('verifying again'))).toBe(false);
    const done = readSwapRecord(w.deps.recordPath)!;
    expect(done.state).toBe('succeeded');
    expect(done.verify!.at).toBe(verifiedAt);
    expect(configEngine(w)).toBe('rust');
    await assertNoCarryTracking(w.primary);
  }, 240_000);

  // The store judges a consumer stale by the primary's clock: one that renewed long ago does not keep the run from
  // finishing, and one that renewed just now refuses the finish by name, with the fence up.
  test('a managed swap finishes past a consumer that stopped renewing and refuses carry_consumer_live for one that renews', async () => {
    const consumer = (renewed: string) => `INSERT INTO persistence_consumers (host_id, pid, nonce, kind, mode, renewed_at, host_json_path, persistence_home, version)
      VALUES (gen_random_uuid(), 4242, gen_random_uuid()::text, 'cli', 'full', ${renewed}, '/var/empty/host.json', '/var/empty', 'test')`;
    const stale = await open({ managedSwapEnv: '1' });
    await managedRows(stale.primary);
    await stale.primary.executeRaw(consumer("now() - interval '10 minutes'"));
    expect(await runManaged(stale)).toBeNull();
    expect(readSwapRecord(stale.deps.recordPath)!.state).toBe('succeeded');
    await stale.rig.close().catch(() => undefined);
    await stale.primary.disconnect().catch(() => undefined);
    world = null;
    const live = await open({ managedSwapEnv: '1' });
    await managedRows(live.primary);
    await live.primary.executeRaw(consumer('now()'));
    const refused = await runManaged(live);
    expect((refused as OperationError).reason).toBe('verification_incomplete');
    const stopped = readSwapRecord(live.deps.recordPath)!;
    expect(stopped.state).toBe('fenced');
    expect(String((refused as OperationError).message)).toContain('carry_consumer_live (persistence_consumers)');
    expect(stopped.error!.code).toBe('carry_consumer_live');
    expect(await primaryFenced(live.primary, stopped.run_id)).toBe(true);
    expect(configEngine(live)).toBe('pglite');
  }, 240_000);

  // ES-04: an unmanaged run's record and status gain no managed field.
  test('an unmanaged run records no managed carry and no verified seed plan, and leaves no change tracking', async () => {
    const w = await open();
    expect(await inHome(w, async () => runSwapStates(startRecord(w.deps, 'planhash', 'policyhash'), w.deps).then(() => null, e => e))).toBeNull();
    const done = readSwapRecord(w.deps.recordPath)!;
    expect(done.state).toBe('succeeded');
    expect('managed_carry' in done).toBe(false);
    expect('seed_plan_digest' in (done.verify ?? {})).toBe(false);
    await assertNoCarryTracking(w.primary);
    let text = '';
    const code = await withEnv({ GBRAIN_HOME: w.home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, async () =>
      runEngineSwap(['--status', '--json'], { resolveBrain: () => 'host', out: t => { text += t; } }));
    expect(code).toBe(0);
    const status = JSON.parse(text) as { run: Record<string, any> | null };
    expect(status.run!.run_id).toBe(done.run_id);
    expect('managed_carry' in status.run!).toBe(false);
    expect('seed_plan_digest' in (status.run!.verify ?? {})).toBe(false);
  }, 240_000);

  // ES-05: a run approved as managed is checked as managed even when the brain now reads unmanaged.
  test('a run approved as managed whose brain now reads unmanaged, with the switch off, is refused managed_storage before the checkpoint', async () => {
    const w = await open();
    const refused = await runManaged(w);
    expect((refused as OperationError).reason).toBe('managed_storage');
    expect(String((refused as OperationError).why)).toContain('The managed-swap switch is off');
    const stopped = readSwapRecord(w.deps.recordPath)!;
    expect(stopped.state).toBe('planned');
    expect(await primaryFenced(w.primary, stopped.run_id)).toBe(false);
  }, 240_000);
});
