/**
 * The world of the managed carry run tests (test/engine-swap-managed-carry-run.serial.test.ts) and the managed failback run
 * tests (test/engine-swap-managed-failback-run.serial.test.ts): a real PGLite primary, a real seeded Rust store, an
 * in-process shadow child and an injected route probe. Needs the addon `bun run rust:build` writes.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { openReadSource } from '../../src/shadow/read-pool.ts';
import { runSwapStates, startRecord, type SwapRunDeps } from '../../src/core/engine-swap/run.ts';
import { readSwapRecord, swapRecordPath } from '../../src/core/engine-swap/record.ts';
import { shadowBrainKey, shadowDirFor } from '../../src/shadow/state.ts';
import { fillSeedFixture } from './shadow-seed-fixture.ts';
import { openFollowRig, type FollowRig } from './follow-rig.ts';
import { withEnv } from './with-env.ts';

export const TARGET = detectAddonTarget();
export const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
export const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

export interface World { home: string; primary: PGLiteEngine; rig: FollowRig; addon: RustAddon; dbPath: string; deps: SwapRunDeps }
/** The open world and the directories made for it; the test file closes and removes them after each test. */
export const carry: { world: World | null; dirs: string[] } = { world: null, dirs: [] };

/** A world whose config file lives where the CLI looks for it, so `runEngineSwap --resume` finds the run. */
export async function open(over: Partial<SwapRunDeps> = {}): Promise<World> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-swap-carry-'));
  carry.dirs.push(home);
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
  carry.world = { home, primary, rig, addon, dbPath, deps };
  return carry.world;
}

export function inHome<T>(w: World, fn: () => Promise<T>): Promise<T> {
  return withEnv({ GBRAIN_HOME: w.home }, fn);
}

export const configEngine = (w: World): string => JSON.parse(readFileSync(join(w.home, '.gbrain', 'config.json'), 'utf8')).engine;
export const WT = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Managed-mode rows a managed brain holds: worktrees, a claimed source, a queued request and a sync marker. */
/** Managed rows the drain does not block on: a committed request, a binding with no host binding. */
export async function managedRows(primary: PGLiteEngine): Promise<void> {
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

/** Runs `deps` from a fresh managed record; returns the refusal, or null. */
export function runManaged(w: World, deps: SwapRunDeps = w.deps): Promise<unknown> {
  return inHome(w, async () => runSwapStates(startRecord(deps, 'planhash', 'policyhash', true), deps).then(() => null, (e: unknown) => e));
}

export function resume(w: World, deps: SwapRunDeps = w.deps): Promise<unknown> {
  return inHome(w, async () => runSwapStates(readSwapRecord(deps.recordPath)!, deps).then(() => null, (e: unknown) => e));
}

/** A dep that throws `killed` the first time `when` holds. */
export function killOnce<A extends unknown[]>(when: (...a: A) => boolean): (...a: A) => void {
  let armed = true;
  return (...a: A) => { if (armed && when(...a)) { armed = false; throw new Error('killed'); } };
}
