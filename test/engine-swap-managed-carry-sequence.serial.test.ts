/**
 * The managed carry leaves the Rust store's request sequence past everything the primary ever handed out
 * (src/core/engine-swap/managed-carry-floor.ts), on a real PGLite primary and a real seeded Rust store.
 *
 * Authoring gate (docs/TESTING.md): (1) protects a managed brain moving to the Rust engine: a request the primary deleted
 * keeps its sequence number retired, so the first Rust request cannot repeat a number a barrier or sweep cursor may still
 * name. (2) Fails when the store's counter ends at max(stored sequence) + 1, which is where it stood before the floor
 * was passed, and when the floor is not read from the primary's sequence. (3) engine-swap-managed-carry-run.serial.test.ts
 * runs the carry through the swap and does not delete a request; the Rust unit tests cover the counter alone.
 * (4) Seams: as in that file (in-process shadow child, injected route probe).
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openReadSource } from '../src/shadow/read-pool.ts';
import { runSwapStates, startRecord, type SwapRunDeps } from '../src/core/engine-swap/run.ts';
import { swapRecordPath } from '../src/core/engine-swap/record.ts';
import { primarySequenceFloor } from '../src/core/engine-swap/managed-carry-floor.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import { openFollowRig, type FollowRig } from './helpers/follow-rig.ts';
import { withEnv } from './helpers/with-env.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

const WT = '00000000-0000-4000-8000-000000000001';
const dirs: string[] = [];
let rig: FollowRig | null = null;
let primary: PGLiteEngine | null = null;

/** A committed request, which the drain does not wait on. */
async function request(db: PGLiteEngine, slug: string): Promise<void> {
  await db.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
    await tx.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, intent, worktree_id, state, outcome, completed_at)
      VALUES ('local_cli', 'carry', gen_random_uuid(), 'put_page', 'work-example', (SELECT incarnation FROM sources WHERE id = 'work-example'), $1, gen_random_uuid()::text, '{}'::jsonb, 0, 0, '{}'::jsonb, $2::uuid, 'committed', '{}'::jsonb, now())`, [slug, WT]);
  });
}

(HAVE_ADDON ? describe : describe.skip)('the managed carry keeps the primary\'s request sequence retired', () => {
  afterEach(async () => {
    if (rig) await rig.close().catch(() => undefined);
    if (primary) await primary.disconnect().catch(() => undefined);
    rig = null;
    primary = null;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('a request deleted before the swap leaves its sequence below the Rust store\'s next one', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-carry-seq-'));
    dirs.push(home);
    const dbPath = join(home, '.gbrain', 'brain.pglite');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }));
    const db = new PGLiteEngine();
    primary = db;
    await db.connect({ engine: 'pglite', database_path: dbPath });
    await db.initSchema();
    await fillSeedFixture(db);
    await db.executeRaw(`INSERT INTO sources (id, name) VALUES ('work-example', 'work-example')`);
    await db.executeRaw(`INSERT INTO persistence_worktrees (id, owner_host_id, state) VALUES ($1::uuid, gen_random_uuid(), 'active')`, [WT]);
    await db.executeRaw(`INSERT INTO persistence_source_bindings (source_id, source_incarnation, worktree_id) SELECT id, incarnation, $1::uuid FROM sources WHERE id = 'work-example'`, [WT]);
    await db.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    expect(await primarySequenceFloor(db)).toBe('0');
    for (const slug of ['notes/a', 'notes/b', 'notes/c']) await request(db, slug);
    expect(await primarySequenceFloor(db)).toBe('3');
    // The highest request goes: the stored maximum is now 2, the primary has handed out 3.
    await db.executeRaw(`DELETE FROM persistence_requests WHERE slug = 'notes/c'`);
    const [stored] = await db.executeRaw<{ max: string }>('SELECT max(sequence)::text AS max FROM persistence_requests');
    expect(stored!.max).toBe('2');
    expect(await primarySequenceFloor(db)).toBe('3');

    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const config = { engine: 'pglite' as const, database_path: dbPath };
    const brainKey = shadowBrainKey(config as never)!;
    const shadowDir = await withEnv({ GBRAIN_HOME: home }, async () => shadowDirFor(brainKey));
    rig = await openFollowRig(db, addon, shadowDir, 'pglite');
    const reads = openReadSource(db, { pauseMs: 0 });
    const r = rig;
    
    const deps: SwapRunDeps = {
      primary: db, config: config as never, brainKey, shadowDir,
      rustStore: join(shadowDir, 'store'), hostId: '00000000-0000-4000-8000-000000000004',
      openRust: async () => ({ rpc: r.rpc, reads, close: async () => undefined }),
      prober: async () => ({ effective_engine: 'rust', database_path: join(shadowDir, 'store'), ok: true }),
      routeCheck: () => null,
      recordPath: await withEnv({ GBRAIN_HOME: home }, async () => swapRecordPath(brainKey)),
      intervalRows: 2,
      managedSwapEnv: '1',
    };
    try {
      const record = startRecord(deps, 'planhash', 'policyhash', true);
      const done = await withEnv({ GBRAIN_HOME: home }, async () => runSwapStates(record, deps));
      expect(done.state).toBe('succeeded');
      // The sealed receipt answers a retry with what finish left: the counter is past the primary's 3, not at 2 + 1.
      const receipt = await r.rpc<{ floors: { next_sequence: number; max_sequence: number; requests: number } }>('carryManagedFinish', { runId: record.run_id });
      expect(receipt.floors.requests).toBe(2);
      expect(receipt.floors.max_sequence).toBe(2);
      expect(receipt.floors.next_sequence).toBe(4);
    } finally {
      await reads.close().catch(() => undefined);
    }
  }, 240_000);
});
