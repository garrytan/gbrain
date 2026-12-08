/**
 * A managed brain on PGLite with a real seeded Rust store, for the tests that run the managed carry through the engine swap
 * (src/core/engine-swap/run.ts). The same world as test/engine-swap-managed-carry-run.serial.test.ts builds, shared so the
 * tests of the carry's exits do not repeat it. Needs the addon `bun run rust:build` writes (HAVE_ADDON says whether it is there).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import { openReadSource } from '../../src/shadow/read-pool.ts';
import { runSwapStates, startRecord, type SwapRunDeps } from '../../src/core/engine-swap/run.ts';
import { readSwapRecord, swapRecordPath } from '../../src/core/engine-swap/record.ts';
import type { ManagedCarryPlan } from '../../src/core/engine-swap/managed-carry.ts';
import { readManagedMode } from '../../src/core/persistence/managed-mode.ts';
import { shadowBrainKey, shadowDirFor } from '../../src/shadow/state.ts';
import { fillSeedFixture } from './shadow-seed-fixture.ts';
import { openFollowRig, type FollowRig } from './follow-rig.ts';
import { withEnv } from './with-env.ts';

const TARGET = detectAddonTarget();
export const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
export const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

export interface World { home: string; primary: PGLiteEngine; rig: FollowRig; addon: RustAddon; dbPath: string; deps: SwapRunDeps }
const dirs: string[] = [];
const worlds: World[] = [];

/** A world whose config file lives where the CLI looks for it, so `runEngineSwap --resume` finds the run. */
export async function open(over: Partial<SwapRunDeps> = {}): Promise<World> {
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
  // The rig is read through the world, so a test that reopens the Rust side (a reseed) points the run at the new one.
  let world!: World;
  const rpc = (<T>(method: string, args?: Record<string, unknown>) => world.rig.rpc<T>(method, args)) as FollowRig['rpc'];
  const deps: SwapRunDeps = {
    primary, config: config as never, brainKey, shadowDir,
    rustStore: join(shadowDir, 'store'), hostId: '00000000-0000-4000-8000-000000000001',
    openRust: async () => ({ rpc, reads, close: async () => undefined }),
    prober: async () => ({ effective_engine: 'rust', database_path: join(shadowDir, 'store'), ok: true }),
    routeCheck: () => null,
    recordPath: await withEnv({ GBRAIN_HOME: home }, async () => swapRecordPath(brainKey)),
    intervalRows: 2,
    ...over,
  };
  world = { home, primary, rig, addon, dbPath, deps };
  worlds.push(world);
  return world;
}

export function inHome<T>(w: World, fn: () => Promise<T>): Promise<T> {
  return withEnv({ GBRAIN_HOME: w.home }, fn);
}

export const configEngine = (w: World): string => JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')).engine;
export const WT = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Managed-mode rows a managed brain holds: worktrees, a claimed source, a queued request and a sync marker. */
/** Managed rows the drain does not block on: a committed request, a binding with no host binding. */
export async function managedRows(primary: PGLiteEngine, opts: { publication?: 'registered' | 'unregistered' | 'unbound' } = {}): Promise<void> {
  // A publication brain has a source with a local path, and the brain row enables shared skill publication (and, with
  // `registered`, the worktree's owner has a protocol-2 registration); all before managed mode is on, which guards topology.
  await primary.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('work-example', 'work-example', $1)`, [opts.publication ? '/var/empty/work-example' : null]);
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
  if (!opts.publication) {
    await primary.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    return;
  }
  // The primary activates shared skill publication only when every owner is registered, so the brain is activated that way
  // and then drifts as a real one can (an owner handed to a host that has not registered; a source added with no binding).
  await primary.executeRaw(`INSERT INTO persistence_writer_protocols (worktree_id, host_id, owner_epoch, protocol_version)
    SELECT id, owner_host_id, owner_epoch, 2 FROM persistence_worktrees WHERE id = $1::uuid`, [WT(1)]);
  await primary.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true), set_config('gbrain.writer_quiesced','true',true)");
    await tx.executeRaw('UPDATE persistence_brain SET enabled = true, skill_bundles_enabled = true, writer_protocol_floor = 2 WHERE singleton = 1');
  });
  await primary.transaction(async tx => {
    await tx.executeRaw("SET LOCAL session_replication_role = replica");
    if (opts.publication === 'unregistered') await tx.executeRaw('DELETE FROM persistence_writer_protocols');
    if (opts.publication === 'unbound') await tx.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('unbound-example', 'unbound-example', '/var/empty/unbound-example')`);
  });
}

export async function primaryCount(primary: PGLiteEngine, relation: string): Promise<number> {
  const [row] = await primary.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM ${relation}`);
  return Number(row!.n);
}

/** The managed carry plan this build's store reports. */
export async function storePlan(w: World): Promise<ManagedCarryPlan> {
  return w.rig.rpc<ManagedCarryPlan>('managedCarryPlan', {});
}

/** Closes the rig and opens the Rust store as the swapped brain would: its mode and its brain id. */
export async function rustBrain(w: World): Promise<{ managed: boolean; brainId: string | null }> {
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

export async function primaryBrainId(primary: PGLiteEngine): Promise<string> {
  const [row] = await primary.executeRaw<{ id: string }>('SELECT brain_id::text AS id FROM persistence_brain WHERE singleton = 1');
  return row!.id;
}

/** Runs `deps` from a fresh managed record; returns the refusal, or null. */
export function runManaged(w: World, deps: SwapRunDeps = w.deps): Promise<unknown> {
  return inHome(w, async () => runSwapStates(startRecord(deps, 'planhash', 'policyhash', true), deps).then(() => null, (e: unknown) => e));
}

export function resume(w: World, deps: SwapRunDeps = w.deps): Promise<unknown> {
  return inHome(w, async () => runSwapStates(readSwapRecord(deps.recordPath)!, deps).then(() => null, (e: unknown) => e));
}

/** Rewrites the stored record with `edit`. */
export function editRecord(w: World, edit: (r: Record<string, any>) => void): void {
  const r = JSON.parse(readFileSync(w.deps.recordPath, 'utf8'));
  edit(r);
  writeFileSync(w.deps.recordPath, JSON.stringify(r));
}

/** A dep that throws `killed` the first time `when` holds. */
export function killOnce<A extends unknown[]>(when: (...a: A) => boolean): (...a: A) => void {
  let armed = true;
  return (...a: A) => { if (armed && when(...a)) { armed = false; throw new Error('killed'); } };
}


/** Closes every world `open` made and removes its directories. Call from afterEach. */
export async function closeWorlds(): Promise<void> {
  for (const w of worlds.splice(0)) { await w.rig.close().catch(() => undefined); await w.primary.disconnect().catch(() => undefined); }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
