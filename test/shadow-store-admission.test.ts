/**
 * The store admission lock and the creation-safe seed lock (src/shadow/store-admission.ts, src/shadow/file-lock.ts,
 * src/shadow/drill.ts `takeDrillLockForSeed`, src/shadow/child.ts, src/commands/engine-shadow.ts `seedWithLock`).
 *
 * Protects: (1) a shadow child's open of the Rust store is an admission, never a creation: with no store directory, no
 * seed.json or the admission lock held, it opens nothing and creates nothing at the path a reseed vacated; a seed that
 * changes during its open closes what it opened; (2) the admission lock is exclusive, a dead holder is taken over only
 * through the takeover file, and the release removes only the holder's own lock; (3) the first seed, which runs where no
 * shadow root exists yet, takes a real lock: two overlapping first seeds never both run, and a seed that stops before it
 * writes leaves no shadow root behind.
 * Regression it catches: a child that opens the store at a vacant path and makes an empty store beside the retired one; a
 * seed lock that is a no-op because the shadow root is missing, so two first seeds write one store.
 * The reseed side (pausing between the renames) is in test/shadow-reseed-recovery.test.ts.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import { takeDrillLockForDelete, takeDrillLockForSeed } from '../src/shadow/drill.ts';
import * as fileLock from '../src/shadow/file-lock.ts';
import { runShadowChild, type ShadowChildDeps } from '../src/shadow/child.ts';
import { epochPath, readEpochRaw } from '../src/shadow/evidence-epoch.ts';
import { SEED_RECORD_VERSION, writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { journalPath } from '../src/shadow/reseed-state.ts';
import { admitStoreOpen, storeAdmissionPath, storeGuard, takeStoreAdmission } from '../src/shadow/store-admission.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { encodeValue } from '../src/shadow/codec.ts';
import { shadowBrainKey, shadowDirFor, SHADOW_STATE_VERSION, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { withEnv } from './helpers/with-env.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}
const real = HAVE_ADDON ? describe : describe.skip;

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-store-admission-')); dirs.push(d); return d; };

const seedRecord = (id: string): SeedRecord => ({
  version: SEED_RECORD_VERSION, seed_id: id, started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
  relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
});
async function waitUntil(done: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
}
const codeOf = (fn: () => unknown): string => { try { fn(); return 'none'; } catch (e) { return (e as { code?: string }).code ?? 'unknown'; } };

describe('admitStoreOpen: an admission, never a creation', () => {
  test('no store directory, or no seed.json, is refused and nothing is created', () => {
    const dir = tmp();
    expect(codeOf(() => admitStoreOpen(dir))).toBe('store_absent');
    mkdirSync(join(dir, 'store'));
    expect(codeOf(() => admitStoreOpen(dir))).toBe('seed_absent');
    expect(readdirSync(dir).sort()).toEqual(['store']); // the refusals left no lock behind and made nothing
  });

  test('a missing shadow directory is refused without making the directory', () => {
    const dir = join(tmp(), 'gone');
    expect(codeOf(() => admitStoreOpen(dir))).toBe('store_admission_busy');
    expect(existsSync(dir)).toBe(false);
  });

  test('an admitted open holds the lock until released and sees a seed that changed', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('one'));
    const admitted = admitStoreOpen(dir);
    expect(admitted.seedId).toBe('one');
    expect(codeOf(() => admitStoreOpen(dir))).toBe('store_admission_busy');
    expect(admitted.same()).toBe(true);
    writeSeedRecord(dir, seedRecord('two'));
    expect(admitted.same()).toBe(false);
    admitted.release();
    expect(existsSync(storeAdmissionPath(dir))).toBe(false);
    admitStoreOpen(dir).release();
  });
});

describe('the admission lock', () => {
  test('is exclusive, and the release removes only the holder\'s own lock', () => {
    const dir = tmp();
    const first = takeStoreAdmission(dir)!;
    expect(first).not.toBeNull();
    expect(takeStoreAdmission(dir)).toBeNull();
    first();
    const second = takeStoreAdmission(dir)!;
    expect(second).not.toBeNull();
    first(); // a late release of the first holder must not free the second's lock
    expect(takeStoreAdmission(dir)).toBeNull();
    second();
    expect(existsSync(storeAdmissionPath(dir))).toBe(false);
  });

  test('a lock whose holder is dead is taken over; one that cannot be read is never taken', () => {
    const dir = tmp();
    writeFileSync(storeAdmissionPath(dir), JSON.stringify({ pid: 2 ** 22 + 12345, at: 1, token: 'x' })); // no such process
    const taken = takeStoreAdmission(dir);
    expect(taken).not.toBeNull();
    taken!();
    writeFileSync(storeAdmissionPath(dir), 'not json');
    expect(takeStoreAdmission(dir)).toBeNull();
  });
});

describe('the shadow child opens the store only through admission', () => {
  const ADDON = async () => ({ ok: true as const, addon: { target: 'linux-x64-glibc', engineAbi: 1, engineBuild: 'b1', catalogVersion: 3 } as never });
  const BASE: Partial<ShadowChildDeps> = { loadAddon: ADDON, addonSha256: () => 'a'.repeat(64), capabilities: () => ['search', 'pages'], readinessPolicyHash: () => 'p1', heartbeatMs: 60_000, childId: 'c1' };

  async function openOnce(dir: string, extra: Partial<ShadowChildDeps> = {}): Promise<{ opened: number; disconnected: number }> {
    const counts = { opened: 0, disconnected: 0 };
    const input = new PassThrough();
    const done = runShadowChild(dir, {
      input, writeControl: () => {}, ...BASE,
      // A real engine runs the admission hook before each election; this one runs it in its connect, as `_open` does.
      openEngine: (_addon, _path, admit) => ({ async connect() { const release = await admit(); counts.opened++; release(); }, async disconnect() { counts.disconnected++; } }) as never,
      ...extra,
    });
    input.end();
    await done;
    return counts;
  }

  test('with no store directory it opens nothing, so nothing is created at the vacant path', async () => {
    const dir = tmp();
    writeSeedRecord(dir, seedRecord('old'));
    const got = await openOnce(dir);
    expect(got.opened).toBe(0);
    expect(existsSync(join(dir, 'store'))).toBe(false);
    expect(existsSync(storeAdmissionPath(dir))).toBe(false);
  });

  test('with the admission lock held by a reseed it opens nothing', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    const held = takeStoreAdmission(dir)!;
    expect((await openOnce(dir, { admissionWaitMs: 60, admissionPollMs: 10 })).opened).toBe(0);
    held();
    expect((await openOnce(dir)).opened).toBe(1);
  });

  // The follower state belongs to the process that owns the store. A child refused by the admission lock cannot tell whether
  // another process owns it, so it must not consume the seal, truncate the pending invalidations or rewrite follower.json.
  test('a child refused by the admission lock leaves follower.json, its seal and the pending invalidation lines untouched', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    const follower = {
      version: 1, epoch_id: 'old', seed_id: 'old', epoch_started_at: '2026-11-01T00:05:00.000Z', updated_at: '2026-11-01T01:00:00.000Z', applied_rows: 3,
      queue_depth: 0, lag_ms: 0, last_seq: 3, watermark: { valid: true, through: 3, invalidated_reason: null }, lag: { epoch: [], hours: {} },
      fingerprints: { checked_rows: 0, mismatches: 0 }, probe: { state: 'not_run' }, allocators: { verified: false, checked_at: null }, continuity: 'owner-session',
      seal: { version: 1, at: '2026-11-01T01:00:00.000Z', continuity: 'owner-session', db_at: 'mark-1', foreign_size: 0, state_started_at: 's1', watermark: { valid: true, through: 3, invalidated_reason: null } },
    };
    writeFileSync(join(dir, 'follower.json'), JSON.stringify(follower) + '\n');
    writeFileSync(join(dir, 'follower-invalidations.jsonl'), `${JSON.stringify({ at: 1, pid: 1, reason: 'lost_write' })}\n`);
    const before = { follower: readFileSync(join(dir, 'follower.json'), 'utf8'), lines: readFileSync(join(dir, 'follower-invalidations.jsonl'), 'utf8') };
    const held = takeStoreAdmission(dir)!; // the real owner is opening or moving the store
    try {
      let engineOpened = false;
      const input = new PassThrough();
      const done = runShadowChild(dir, {
        input, writeControl: () => {}, ...BASE, admissionWaitMs: 40, admissionPollMs: 10,
        openEngine: (_addon, _path, admit) => ({ async connect() { (await admit())(); engineOpened = true; }, async disconnect() {} }) as never,
      });
      await new Promise(resolve => setTimeout(resolve, 150)); // gstack-timing-ok: the contract is that nothing is written after the open is refused, with input still open
      input.end();
      await done;
      expect(engineOpened).toBe(false); // the refusal happened
      expect(readFileSync(join(dir, 'follower.json'), 'utf8')).toBe(before.follower);
      expect(readFileSync(join(dir, 'follower-invalidations.jsonl'), 'utf8')).toBe(before.lines);
    } finally { held(); }
  });

  test('a lock that is let go within the wait is waited for: the open goes ahead and the child keeps heartbeating', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    const held = takeStoreAdmission(dir)!;
    setTimeout(held, 80);
    const counts = { opened: 0, disconnected: 0 };
    let heartbeats = 0;
    const input = new PassThrough();
    const done = runShadowChild(dir, {
      input, writeControl: () => { heartbeats++; }, ...BASE, heartbeatMs: 20, admissionWaitMs: 2_000, admissionPollMs: 10,
      openEngine: (_addon, _path, admit) => ({ async connect() { const release = await admit(); counts.opened++; release(); }, async disconnect() {} }) as never,
    });
    await waitUntil(() => counts.opened === 1);
    await waitUntil(() => heartbeats > 1);
    expect(counts.opened).toBe(1);
    input.end();
    await done;
  });

  test('a lock that stays held strands nothing: with input still open the child goes quiet (no heartbeat) so its watchdog restarts it, and the restarted child opens', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    const held = takeStoreAdmission(dir)!;
    let heartbeats = 0;
    const input = new PassThrough(); // left open: this is a child that is still running
    const done = runShadowChild(dir, {
      input, writeControl: () => { heartbeats++; }, ...BASE, heartbeatMs: 20, admissionWaitMs: 80, admissionPollMs: 10,
      openEngine: (_addon, _path, admit) => ({ async connect() { (await admit())(); }, async disconnect() {} }) as never,
    });
    await new Promise(resolve => setTimeout(resolve, 400)); // gstack-timing-ok: the contract is silence for several heartbeat periods after a 80 ms wait, input still open
    expect(heartbeats).toBe(0);
    held();
    expect((await openOnce(dir)).opened).toBe(1); // the restart the supervisor makes once it stops hearing the first child
    input.end();
    await done;
  });

  // `start` succeeds on a brain that was never seeded. Its children have no store to open and nothing is moving it, so they must
  // keep heartbeating: a child that went quiet would be killed again and again until the supervisor gave up on mirroring.
  describe('a store or seed that is missing', () => {
    const STATE = { version: SHADOW_STATE_VERSION, enabled: true, started_at: 's1', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' } as ShadowState;
    async function heartbeatsOf(dir: string, extra: Partial<ShadowChildDeps> = {}): Promise<number> {
      let heartbeats = 0;
      const input = new PassThrough(); // left open: this is a child that is still running
      const done = runShadowChild(dir, {
        input, writeControl: () => { heartbeats++; }, ...BASE, heartbeatMs: 20,
        openEngine: (_addon, _path, admit) => ({ async connect() { (await admit())(); }, async disconnect() {} }) as never,
        ...extra,
      });
      await new Promise(resolve => setTimeout(resolve, 300)); // gstack-timing-ok: the contract is a steady heartbeat (or silence) over several heartbeat periods, input still open
      input.end();
      await done;
      return heartbeats;
    }

    test('an unseeded brain with no reseed in progress keeps its child heartbeating', async () => {
      const dir = tmp();
      writeShadowState(dir, STATE);
      expect(await heartbeatsOf(dir)).toBeGreaterThan(2);
      expect(existsSync(join(dir, 'store'))).toBe(false); // it still opened nothing
    });

    test('a seed.json that is missing beside a store directory, with no reseed in progress, keeps its child heartbeating', async () => {
      const dir = tmp();
      writeShadowState(dir, STATE);
      mkdirSync(join(dir, 'store'));
      expect(await heartbeatsOf(dir)).toBeGreaterThan(2);
    });

    test('while a reseed is in progress the child goes quiet so its watchdog restarts it', async () => {
      const dir = tmp();
      writeShadowState(dir, STATE);
      writeFileSync(journalPath(dir), '{}\n');
      expect(await heartbeatsOf(dir)).toBe(0);
    });
  });

  test('a seed that changes while the store opens closes what was opened, before any input ends', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    let disconnected = 0;
    const input = new PassThrough(); // left open: only the child's own refusal can close the engine now
    const done = runShadowChild(dir, {
      input, writeControl: () => {}, ...BASE,
      openEngine: (_addon, _path, admit) => ({
        async connect() { const release = await admit(); writeSeedRecord(dir, seedRecord('new')); release(); },
        async disconnect() { disconnected++; },
      }) as never,
    });
    const deadline = Date.now() + 2000;
    while (disconnected === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    expect(disconnected).toBe(1);
    input.end();
    await done;
  });

  test('a seed that changes while the first open runs: no heartbeat after the refusal, input still open', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    let heartbeats = 0; let refused = false;
    const input = new PassThrough(); // left open: this is a child that is still running
    const done = runShadowChild(dir, {
      input, writeControl: () => { heartbeats++; }, ...BASE, heartbeatMs: 20,
      openEngine: (_addon, _path, admit) => ({
        async connect() { const release = await admit(); writeSeedRecord(dir, seedRecord('new')); release(); refused = true; },
        async disconnect() {},
      }) as never,
    });
    await waitUntil(() => refused);
    const atRefusal = heartbeats;
    await new Promise(resolve => setTimeout(resolve, 200)); // gstack-timing-ok: the contract is silence for several heartbeat periods, input still open
    expect(heartbeats).toBe(atRefusal);
    input.end();
    await done;
  });

  // Fails on the old code: the child read seed 'old' for its evidence epoch, a reseed finished before its first admission, and
  // that admission took seed 'new' with no check, so the child heartbeat with evidence named for a seed the store no longer held.
  test('a seed that changes between the child reading it and its first admission: refused with seed_changed, no heartbeat', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    let heartbeats = 0; let refusal: unknown = null;
    const input = new PassThrough(); // left open: this is a child that is still running
    const done = runShadowChild(dir, {
      input, writeControl: () => { heartbeats++; }, ...BASE, heartbeatMs: 20,
      openEngine: (_addon, _path, admit) => ({
        async connect() {
          writeSeedRecord(dir, seedRecord('new')); // the reseed finishes after the child read 'old', before the open is admitted
          try { (await admit())(); refusal = 'none'; } catch (e) { refusal = (e as { code?: string }).code; throw e; }
        },
        async disconnect() {},
      }) as never,
    });
    await waitUntil(() => refusal !== null);
    expect(refusal).toBe('seed_changed');
    await new Promise(resolve => setTimeout(resolve, 200)); // gstack-timing-ok: the contract is silence for several heartbeat periods, input still open
    expect(heartbeats).toBe(0);
    expect((await openOnce(dir)).opened).toBe(1); // the restarted child reads 'new' and opens under it
    input.end();
    await done;
  });

  // A first open refused because a reseed moved the store or its seed.json away leaves the child quiet, so its watchdog restarts
  // it and the restart opens the new seed. The reseed's progress file is what tells this apart from a brain that was never seeded.
  test.each([
    ['store_absent', (dir: string) => { writeSeedRecord(dir, seedRecord('old')); writeFileSync(journalPath(dir), '{}\n'); }],
    ['seed_absent', (dir: string) => { mkdirSync(join(dir, 'store')); writeFileSync(journalPath(dir), '{}\n'); }],
  ] as const)('a first open refused with %s during a reseed: no heartbeat, input still open', async (code, setup) => {
    const dir = tmp();
    setup(dir);
    let heartbeats = 0; let refusal: unknown = null;
    const input = new PassThrough(); // left open: this is a child that is still running
    const done = runShadowChild(dir, {
      input, writeControl: () => { heartbeats++; }, ...BASE, heartbeatMs: 20,
      openEngine: (_addon, _path, admit) => ({
        async connect() { try { (await admit())(); } catch (e) { refusal = (e as { code?: string }).code; throw e; } },
        async disconnect() {},
      }) as never,
    });
    await waitUntil(() => refusal !== null);
    expect(refusal).toBe(code);
    await new Promise(resolve => setTimeout(resolve, 200)); // gstack-timing-ok: the contract is silence for several heartbeat periods, input still open
    expect(heartbeats).toBe(0);
    input.end();
    await done;
  });

  test('a takeover refused with seed_changed: the child stops its heartbeat, and a restarted child opens under the new seed', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    let heartbeats = 0;
    let takeover: (() => Promise<() => void>) | null = null;
    const input = new PassThrough();
    const done = runShadowChild(dir, {
      input, writeControl: () => { heartbeats++; }, ...BASE, heartbeatMs: 20,
      openEngine: (_addon, _path, admit) => ({ async connect() { (await admit())(); takeover = admit; }, async disconnect() {} }) as never,
    });
    await waitUntil(() => takeover !== null && heartbeats > 1);
    expect(heartbeats).toBeGreaterThan(1); // a client child with an engine: it heartbeats
    writeSeedRecord(dir, seedRecord('new'));
    const code = await takeover!().then(() => 'none', (e: { code?: string }) => e.code ?? 'unknown');
    expect(code).toBe('seed_changed');
    const atRefusal = heartbeats;
    await new Promise(resolve => setTimeout(resolve, 200)); // gstack-timing-ok: the contract is silence for several heartbeat periods, input still open
    expect(heartbeats).toBeLessThanOrEqual(atRefusal + 1); // at most one heartbeat already in flight
    expect((await openOnce(dir)).opened).toBe(1); // the restart the supervisor makes once it stops hearing the first child
    input.end();
    await done;
  });

  // The evidence manifest belongs to the seed's owner. A child refused admission names no epoch, so it never replaces the manifest.
  test('a child refused with seed_changed leaves the evidence manifest of the new seed byte for byte as it was', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('new'));
    const first = await openOnce(dir); // the owner of the new seed publishes its manifest
    expect(first.opened).toBe(1);
    const manifest = readFileSync(epochPath(dir), 'utf8');
    writeSeedRecord(dir, seedRecord('old')); // a child that read the old seed starts now
    let refusal: unknown = null;
    const input = new PassThrough();
    const done = runShadowChild(dir, {
      input, writeControl: () => {}, ...BASE,
      openEngine: (_addon, _path, admit) => ({
        async connect() {
          writeSeedRecord(dir, seedRecord('new')); // the reseed finishes before this child's open is admitted
          try { (await admit())(); refusal = 'none'; } catch (e) { refusal = (e as { code?: string }).code; throw e; }
        },
        async disconnect() {},
      }) as never,
    });
    await waitUntil(() => refusal !== null);
    expect(refusal).toBe('seed_changed');
    input.end();
    await done;
    expect(readFileSync(epochPath(dir), 'utf8')).toBe(manifest);
  });

  // The follower state belongs to the process that owns the store. A child with no engine (the addon did not load, or the store
  // would not open) cannot tell whether another process owns the store, so it is never the owner.
  test.each([
    ['the addon does not load', { loadAddon: async () => ({ ok: false as const, code: 'rust_engine_addon_missing', reason: 'no_file', message: 'no addon' }) } as Partial<ShadowChildDeps>],
    ['the store does not open', { openEngine: () => ({ async connect() { throw new Error('native open failed'); }, async disconnect() {} }) as never } as Partial<ShadowChildDeps>],
  ])('a child with no engine because %s leaves follower.json, its seal and the pending invalidation lines untouched', async (_why, extra) => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    const follower = {
      version: 1, epoch_id: 'old', seed_id: 'old', epoch_started_at: '2026-11-01T00:05:00.000Z', updated_at: '2026-11-01T01:00:00.000Z', applied_rows: 3,
      queue_depth: 0, lag_ms: 0, last_seq: 3, watermark: { valid: true, through: 3, invalidated_reason: null }, lag: { epoch: [], hours: {} },
      fingerprints: { checked_rows: 0, mismatches: 0 }, probe: { state: 'not_run' }, allocators: { verified: false, checked_at: null }, continuity: 'owner-session',
      seal: { version: 1, at: '2026-11-01T01:00:00.000Z', continuity: 'owner-session', db_at: 'mark-1', foreign_size: 0, state_started_at: 's1', watermark: { valid: true, through: 3, invalidated_reason: null } },
    };
    writeFileSync(join(dir, 'follower.json'), JSON.stringify(follower) + '\n');
    writeFileSync(join(dir, 'follower-invalidations.jsonl'), `${JSON.stringify({ at: 1, pid: 1, reason: 'lost_write' })}\n`);
    const before = { follower: readFileSync(join(dir, 'follower.json'), 'utf8'), lines: readFileSync(join(dir, 'follower-invalidations.jsonl'), 'utf8') };
    const input = new PassThrough();
    const done = runShadowChild(dir, { input, writeControl: () => {}, ...BASE, ...extra });
    input.end();
    await done;
    expect(readFileSync(join(dir, 'follower.json'), 'utf8')).toBe(before.follower);
    expect(readFileSync(join(dir, 'follower-invalidations.jsonl'), 'utf8')).toBe(before.lines);
  });

  // A child that `start` launched during the first seed found no seed.json. When the seed finishes it admits itself, opens the
  // store, publishes its evidence epoch and starts following; the serving process stops recording unavailable comparisons.
  test('a child started before the first seed finished opens the store once seed.json appears', async () => {
    const dir = tmp();
    writeShadowState(dir, { version: SHADOW_STATE_VERSION, enabled: true, started_at: 's1', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' } as ShadowState);
    const counts = { opened: 0 };
    let heartbeats = 0;
    const input = new PassThrough(); // left open: this is a child that is still running
    const done = runShadowChild(dir, {
      input, writeControl: () => { heartbeats++; }, ...BASE, heartbeatMs: 20,
      openEngine: (_addon, _path, admit) => ({ async connect() { const release = await admit(); counts.opened++; release(); }, async disconnect() {} }) as never,
    });
    await new Promise(resolve => setTimeout(resolve, 150)); // gstack-timing-ok: the contract is that nothing opens over several heartbeat periods while no seed exists
    expect(counts.opened).toBe(0);
    expect(heartbeats).toBeGreaterThan(2); // quiet path: still alive, still heartbeating
    expect(existsSync(epochPath(dir))).toBe(false);
    expect(existsSync(join(dir, 'follower.json'))).toBe(false);
    mkdirSync(join(dir, 'store')); // the first seed publishes its store, then seed.json
    writeSeedRecord(dir, seedRecord('first'));
    await waitUntil(() => counts.opened === 1 && existsSync(join(dir, 'follower.json')) && existsSync(epochPath(dir)), 3_000);
    expect(counts.opened).toBe(1);
    expect(readEpochRaw(dir)?.inputs.seed_id).toBe('first'); // the epoch names the seed the child was admitted under
    expect(existsSync(join(dir, 'follower.json'))).toBe(true); // the follower started on the new seed
    await new Promise(resolve => setTimeout(resolve, 150)); // gstack-timing-ok: the contract is one open, not one per heartbeat
    expect(counts.opened).toBe(1);
    input.end();
    await done;
  });

  // The seed writes seed.json before it closes its own handle on the store, so the child's first try in that gap finds the store
  // locked. The lock is the seed's, and it goes away: the child asks again on a later heartbeat instead of serving with no engine
  // for good while its heartbeats keep the watchdog from restarting it.
  test('a child whose first try after the first seed finds the store still locked by the seed opens it on a later heartbeat', async () => {
    const dir = tmp();
    writeShadowState(dir, { version: SHADOW_STATE_VERSION, enabled: true, started_at: 's1', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' } as ShadowState);
    const counts = { tries: 0, opened: 0 };
    const input = new PassThrough(); // left open: this is a child that is still running
    const done = runShadowChild(dir, {
      input, writeControl: () => undefined, ...BASE, heartbeatMs: 20,
      openEngine: (_addon, _path, admit) => ({
        async connect() {
          const release = await admit();
          try {
            if (++counts.tries === 1) throw Object.assign(new Error('Another gbrain process or engine has this brain open'), { code: 'rust_store_locked' });
            counts.opened++;
          } finally { release(); }
        },
        async disconnect() {},
      }) as never,
    });
    mkdirSync(join(dir, 'store')); // the first seed publishes its store, then seed.json, and still holds the store
    writeSeedRecord(dir, seedRecord('first'));
    await waitUntil(() => counts.opened === 1 && existsSync(join(dir, 'follower.json')) && existsSync(epochPath(dir)), 3_000);
    expect(counts.tries).toBe(2);
    expect(readEpochRaw(dir)?.inputs.seed_id).toBe('first');
    input.end();
    await done;
  });

  // A retried open still running when stdin closes: the child has already let go of what it could see, so the store this open
  // returns late must be closed, not adopted. Adopted, it is never disconnected and keeps the Rust store held after the child
  // ended, so the next reseed or child finds the store held by a process that is gone.
  test('stdin closing while a retried open is still running closes that store once it opens: one disconnect, nothing left holding the store', async () => {
    const dir = tmp();
    writeShadowState(dir, { version: SHADOW_STATE_VERSION, enabled: true, started_at: 's1', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' } as ShadowState);
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('first'));
    const counts = { tries: 0, opened: 0, disconnected: 0 };
    let letOpen: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { letOpen = resolve; });
    const input = new PassThrough();
    const done = runShadowChild(dir, {
      input, writeControl: () => undefined, ...BASE, heartbeatMs: 20,
      openEngine: (_addon, _path, admit) => ({
        async connect() {
          if (++counts.tries === 1) { (await admit())(); throw Object.assign(new Error('Another gbrain process or engine has this brain open'), { code: 'rust_store_locked' }); }
          await gate; // the retried open: still running when stdin closes
          (await admit())();
          counts.opened++;
        },
        async disconnect() { counts.disconnected++; },
      }) as never,
    });
    await waitUntil(() => counts.tries === 2, 3_000);
    expect(counts.tries).toBe(2);
    input.end();
    await done;
    expect(counts.disconnected).toBe(0); // the child had no engine to close when it ended
    letOpen();
    await waitUntil(() => counts.opened === 1 && counts.disconnected === 1, 1_000);
    await new Promise(resolve => setTimeout(resolve, 100)); // gstack-timing-ok: the contract is one disconnect, and no later heartbeat retries an open after the child ended
    expect(counts).toEqual({ tries: 2, opened: 1, disconnected: 1 }); // the late store was closed once; nothing is left holding it
    expect(existsSync(join(dir, 'follower.json'))).toBe(false); // and no follower started on it after the child ended
  });

  // A store refused because it holds no seed or another seed stays refused: the child keeps heartbeating with no engine. When a reseed
  // then names a new seed in seed.json, that refusal no longer stands, and the supervisor may never see shadow mode stopped (a reseed can
  // stop and start it between two of its state checks). The child goes quiet, as for seed_changed, so its watchdog starts a child that opens the new seed.
  test('a child refused because the store holds another seed goes quiet once a reseed names a new seed, so its watchdog restarts it', async () => {
    const dir = tmp();
    writeShadowState(dir, { version: SHADOW_STATE_VERSION, enabled: true, started_at: 's1', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' } as ShadowState);
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('first'));
    let heartbeats = 0; let tries = 0;
    const input = new PassThrough(); // left open: this is a child that is still running
    const done = runShadowChild(dir, {
      input, writeControl: () => { heartbeats++; }, ...BASE, heartbeatMs: 20,
      openEngine: (_addon, _path, admit) => ({
        async connect() { tries++; (await admit())(); throw Object.assign(new Error('the store holds another seed'), { code: 'store_seed_mismatch' }); },
        async disconnect() {},
      }) as never,
    });
    await waitUntil(() => heartbeats > 2, 3_000);
    expect(heartbeats).toBeGreaterThan(2); // refused but alive: no reseed has named a new seed yet
    expect(tries).toBe(1); // and it does not ask the same store again
    writeSeedRecord(dir, seedRecord('second')); // a reseed finished and named its seed
    await new Promise(resolve => setTimeout(resolve, 60)); // gstack-timing-ok: lets the next heartbeat read the new seed.json
    const seen = heartbeats;
    await new Promise(resolve => setTimeout(resolve, 150)); // gstack-timing-ok: the contract is no heartbeat over several periods
    expect(heartbeats).toBe(seen);
    expect(existsSync(epochPath(dir))).toBe(false); // the refused child never names an epoch
    input.end();
    await done;
  });

  // A seeded store of an older build that the admission could ask only through the open that keeps the format number is refused
  // there (`format_upgrade_refused`): that open will not upgrade it. It is no transient state and no store this child verified, so
  // the child is refused as for a store of another seed: it names no evidence epoch from seed.json alone and does not ask again.
  test('a child whose admission meets format_upgrade_refused is refused: it names no evidence epoch and does not ask the store again', async () => {
    const dir = tmp();
    writeShadowState(dir, { version: SHADOW_STATE_VERSION, enabled: true, started_at: 's1', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' } as ShadowState);
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('first'));
    let heartbeats = 0; let tries = 0;
    const input = new PassThrough(); // left open: this is a child that is still running
    const done = runShadowChild(dir, {
      input, writeControl: () => { heartbeats++; }, ...BASE, heartbeatMs: 20,
      openEngine: (_addon, _path, admit) => ({
        async connect() { tries++; (await admit())(); throw Object.assign(new Error('the store is at format 19, which an older gbrain build wrote'), { code: 'format_upgrade_refused' }); },
        async disconnect() {},
      }) as never,
    });
    await waitUntil(() => heartbeats > 3, 3_000);
    expect(heartbeats).toBeGreaterThan(3); // refused but alive
    expect(tries).toBe(1); // it does not ask the same store again
    expect(existsSync(epochPath(dir))).toBe(false); // and names no evidence epoch
    input.end();
    await done;
  });

  // A store whose FORMAT or records this build cannot read is no transient state and no store this child can verify: it is refused like
  // one that holds another seed, so the child names no evidence epoch from seed.json alone.
  test('a child whose store cannot be read is refused: it answers unavailable and writes no evidence epoch', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    const rows: Array<{ outcome: string; reason?: string }> = [];
    const input = new PassThrough();
    const done = runShadowChild(dir, {
      input, writeControl: () => {}, ...BASE, heartbeatMs: 60_000, onRow: row => rows.push(row),
      openEngine: (_addon, _path, admit) => ({
        async connect() { (await admit())(); throw Object.assign(new Error('the store format is one this build does not read'), { code: 'rust_store_unreadable', reason: 'format_unknown' }); },
        async disconnect() {},
      }) as never,
    });
    input.write(`${JSON.stringify({ t: 'read', id: 1, at: Date.parse('2026-11-23T00:00:00Z'), op: 'listPages', primary_ms: 1, args: encodeValue([{}]), result: encodeValue([]) })}\n`);
    input.end();
    await done;
    expect(existsSync(epochPath(dir))).toBe(false);
    expect(rows.map(r => r.outcome)).toEqual(['error']);
  });
});

describe('the store hook: the open store must hold the seed seed.json names', () => {
  const guardAt = async (seed: string) => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord(seed));
    const guard = storeGuard(dir, { waitMs: 50, pollMs: 5 });
    (await guard.admit())();
    return guard;
  };
  const stored = (id: string | null) => ({ storedSeedId: async () => id });
  const settle = (call: Promise<unknown>) => call.then(() => 'ok', (e: { code?: string }) => e.code ?? 'unknown');

  test('a store of the admitted seed passes; one with no seed record and one of another seed are refused by name', async () => {
    const guard = await guardAt('old');
    expect(await settle(guard.verifyStore(stored('old')))).toBe('ok');
    expect(await settle(guard.verifyStore(stored(null)))).toBe('store_unseeded');
    expect(await settle(guard.verifyStore(stored('other')))).toBe('store_seed_mismatch');
  });

  test('a store opened before any admission has no seed to be held to, and an addon that cannot say which seed it holds fails the open', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'store'));
    writeSeedRecord(dir, seedRecord('old'));
    expect(await settle(storeGuard(dir).verifyStore(stored('old')))).toBe('seed_absent');
    const guard = await guardAt('old');
    expect(await settle(guard.verifyStore({ storedSeedId: async () => { throw new Error('this addon has no storedSeedId'); } }))).toBe('store_unverified');
  });

  test('an open that joined another process\'s owner has no store to read, and is refused: owner_unverified', async () => {
    const guard = await guardAt('old');
    expect(await settle(guard.verifyStore(null))).toBe('owner_unverified');
  });

  describe('a child whose addon cannot say which seed the store holds', () => {
    /** An addon with no `storedSeedId`, as one built before it: its store opens, but it cannot show the store is the seed's. */
    const oldAddon = () => ({
      target: 'linux-x64-glibc', engine_abi: 1, Pool: class { async shutdown() {} },
      Brain: class { async open() {} async close() {} async getConfig() { return null; } },
    }) as never;

    test('the open is refused as store_unverified: the child answers unavailable and writes no evidence epoch', async () => {
      const dir = tmp();
      mkdirSync(join(dir, 'store'));
      writeSeedRecord(dir, seedRecord('old'));
      const rows: Array<{ outcome: string; reason?: string }> = [];
      const input = new PassThrough();
      const done = runShadowChild(dir, {
        input, writeControl: () => {}, heartbeatMs: 60_000, childId: 'c1', onRow: row => rows.push(row),
        loadAddon: async () => ({ ok: true as const, addon: oldAddon() }), addonSha256: () => 'a'.repeat(64), capabilities: () => ['search', 'pages'], readinessPolicyHash: () => 'p1',
      });
      input.write(`${JSON.stringify({ t: 'read', id: 1, at: Date.parse('2026-11-23T00:00:00Z'), op: 'listPages', primary_ms: 1, args: encodeValue([{}]), result: encodeValue([]) })}\n`);
      input.end();
      await done;
      expect(existsSync(epochPath(dir))).toBe(false);
      expect(rows.map(r => [r.outcome, r.reason])).toEqual([['error', 'open_failed:store_unverified']]);
      expect(existsSync(storeAdmissionPath(dir))).toBe(false);
    });
  });
});

real('the shadow child with the real addon', () => {
  test('a child whose store directory is gone leaves the vacant path vacant (the addon alone would create a store there)', async () => {
    const dir = tmp();
    writeSeedRecord(dir, seedRecord('old'));
    const input = new PassThrough();
    const loadAddon = async () => (await import('../src/core/rust-engine/addon-loader.ts')).loadRustEngineAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const done = runShadowChild(dir, { input, writeControl: () => {}, heartbeatMs: 60_000, childId: 'c1', loadAddon });
    input.end();
    await done;
    expect((await loadAddon()).ok).toBe(true); // the addon was there to open a store: it made none
    expect(existsSync(join(dir, 'store'))).toBe(false);
    expect(existsSync(storeAdmissionPath(dir))).toBe(false);
  });

  // The store carries its own seed record (the one every follow call checks). seed.json is only a second reading of the same
  // file; it cannot say that the store beside it is the store of that seed.
  describe('a store that is not the store of the seed seed.json names', () => {
    const loader = () => import('../src/core/rust-engine/addon-loader.ts').then(m => m.loadRustEngineAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } }));

    /** A store directory the way a restore leaves it: created by the addon, then holding the seed `held` names (none for null). */
    async function storeHolding(dir: string, held: string | null): Promise<void> {
      const load = await loader();
      if (!load.ok) throw new Error(`the addon did not load: ${load.reason}`);
      const store = await openRustStore(load.addon, join(dir, 'store'));
      try { if (held !== null) { await store.configureSeedFingerprintContext(held, 'native-v1'); await store.holdOwnerOnly(held); } } finally { await store.close(); }
    }

    /** One child over `dir` that is sent one read; the ledger rows it wrote for it. */
    async function childRows(dir: string): Promise<Array<{ outcome: string; reason?: string }>> {
      const rows: Array<{ outcome: string; reason?: string }> = [];
      const input = new PassThrough();
      const done = runShadowChild(dir, { input, writeControl: () => {}, heartbeatMs: 60_000, childId: 'c1', loadAddon: loader, onRow: row => rows.push(row) });
      input.write(`${JSON.stringify({ t: 'read', id: 1, at: Date.parse('2026-11-23T00:00:00Z'), op: 'listPages', primary_ms: 1, args: encodeValue([{}]), result: encodeValue([]) })}\n`);
      input.end();
      await done;
      return rows;
    }

    test('an empty store directory beside seed.json is refused: the child serves nothing and names no evidence epoch', async () => {
      const dir = tmp();
      writeSeedRecord(dir, seedRecord('old'));
      await storeHolding(dir, null);
      const rows = await childRows(dir);
      expect(rows.map(r => [r.outcome, r.reason])).toEqual([['error', 'open_failed:store_unseeded']]);
      expect(existsSync(epochPath(dir))).toBe(false);
      expect(existsSync(storeAdmissionPath(dir))).toBe(false); // the refusal let the lock go
    });

    test('the store of another seed is refused: its comparisons are never booked to the seed seed.json names', async () => {
      const dir = tmp();
      writeSeedRecord(dir, seedRecord('old'));
      await storeHolding(dir, 'other');
      const rows = await childRows(dir);
      expect(rows.map(r => [r.outcome, r.reason])).toEqual([['error', 'open_failed:store_seed_mismatch']]);
      expect(existsSync(epochPath(dir))).toBe(false);
      expect(existsSync(storeAdmissionPath(dir))).toBe(false);
    });

    test('the store of the seed seed.json names is still admitted, and the child names its evidence epoch', async () => {
      const dir = tmp();
      writeSeedRecord(dir, seedRecord('old'));
      await storeHolding(dir, 'old');
      const rows = await childRows(dir);
      expect(rows.map(r => r.reason)).not.toContain('open_failed:store_unseeded');
      expect(rows.map(r => r.reason)).not.toContain('open_failed:store_seed_mismatch');
      expect(rows.length).toBe(1);
      expect(readEpochRaw(dir)?.inputs.seed_id).toBe('old');
    });
  });
});

describe('the first seed takes a real lock where no shadow root exists yet', () => {
  test('takeDrillLockForSeed creates the root, excludes a second taker, and removes only what it made when nothing was written', () => {
    const root = join(tmp(), 'shadow', 'brain');
    const first = takeDrillLockForSeed(root)!;
    expect(first).not.toBeNull();
    expect(existsSync(join(root, 'drills', 'drill.lock'))).toBe(true);
    expect(takeDrillLockForSeed(root)).toBeNull();
    first();
    expect(existsSync(root)).toBe(false);
  });

  // Fails on the old code: a delete that found no shadow root took no lock, so a first seed took its own lock beside it,
  // and the delete's removal of everything under the root then took the seed's new store with it.
  test('a delete that starts where no shadow root exists excludes a first seed until it ends, and leaves no root', () => {
    const root = join(tmp(), 'shadow', 'brain');
    const del = takeDrillLockForDelete(root)!;
    expect(del).not.toBeNull();
    expect(takeDrillLockForSeed(root)).toBeNull();
    del(true);
    expect(existsSync(root)).toBe(false);
    const seed = takeDrillLockForSeed(root);
    expect(seed).not.toBeNull();
    expect(takeDrillLockForDelete(root)).toBeNull();
    seed!();
  });

  // The seed takes its lock in the gap between the delete's lock release and its directory removal: the delete must neither
  // remove the seed's lock file nor let a second delete in.
  test('a first seed that takes the lock while a delete releases its own keeps its lock file', () => {
    const root = join(tmp(), 'shadow', 'brain');
    mkdirSync(join(root, 'drills'), { recursive: true });
    writeFileSync(join(root, 'drills', 'history.jsonl'), '{}\n');
    writeFileSync(join(root, 'seed.json'), '{}');
    const original = fileLock.takeFileLock;
    let calls = 0;
    let seed: (() => void) | null = null;
    const spy = spyOn(fileLock, 'takeFileLock').mockImplementation((lockFile, takeoverFile, now) => {
      const release = original(lockFile, takeoverFile, now);
      if (++calls !== 1 || !release) return release;
      return () => { release(); seed = takeDrillLockForSeed(root); };
    });
    try {
      const done = takeDrillLockForDelete(root)!;
      expect(done).not.toBeNull();
      rmSync(join(root, 'seed.json'));
      done(true);
      expect(seed).not.toBeNull(); // the injection ran: a seed took the lock right after the delete's release
      expect(existsSync(join(root, 'drills', 'drill.lock'))).toBe(true);
      expect(existsSync(join(root, 'drills', 'history.jsonl'))).toBe(false); // the delete still cleared what it owned
      expect(takeDrillLockForDelete(root)).toBeNull();
      seed!();
    } finally { spy.mockRestore(); }
  });

  test('a seed that wrote something keeps the shadow root', () => {
    const root = join(tmp(), 'shadow', 'brain');
    const done = takeDrillLockForSeed(root)!;
    writeFileSync(join(root, 'seed.json'), '{}');
    done();
    expect(existsSync(join(root, 'seed.json'))).toBe(true);
  });

  test('two overlapping first seeds in a home with no shadow root: the second is refused and never opens the brain', async () => {
    const home = tmp();
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
      expect(existsSync(shadowDirFor(shadowBrainKey(config)!))).toBe(false);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let reached!: () => void;
      const inside = new Promise<void>(resolve => { reached = resolve; });
      const opens: string[] = [];
      const common = { config: () => config, loadAddon: async () => ({ ok: false as const, code: 'rust_engine_addon_missing' as const, reason: 'test', message: 'test' }) };
      const first = runEngineShadow(['seed'], {
        ...common, out: () => undefined, err: () => undefined,
        openPrimary: async () => { opens.push('first'); reached(); await gate; throw Object.assign(new Error('stop'), { code: 'stopped_by_test' }); },
      });
      await inside;
      const err: string[] = [];
      const second = await runEngineShadow(['seed'], {
        ...common, out: () => undefined, err: l => err.push(l),
        openPrimary: async () => { opens.push('second'); throw Object.assign(new Error('stop'), { code: 'stopped_by_test' }); },
      });
      expect(second).toBe(1);
      expect(err.join('\n')).toContain('holds the shadow directory');
      expect(opens).toEqual(['first']);
      release();
      expect(await first).toBe(1);
      expect(existsSync(shadowDirFor(shadowBrainKey(config)!))).toBe(false); // the stopped seed left no root behind
    });
  });
});
