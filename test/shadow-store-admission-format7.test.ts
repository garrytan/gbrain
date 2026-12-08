/**
 * A shadow store that is refused at admission keeps its format number (src/core/rust-engine.ts `_openVerified`,
 * src/shadow/store-admission.ts `storeGuard`, src/core/rust-engine/store.ts `keepSeedFormat`).
 *
 * Protects: a writable open upgrades a seeded store at format 7 and moves it to 19 in one write transaction, and rewrites
 * its FORMAT file, so the admission must ask
 * which seed the store holds BEFORE that move. A misplaced store of another seed (a partial restore put it beside seed.json) is
 * refused `store_seed_mismatch` and stays byte for byte as it was (FORMAT and records.redb), at format 7, where an older build still reads it; a store of
 * the right seed is accepted and then moves to 19.
 * Regression it catches: the engine opens the store writable first and refuses it after, so a refused store is already at 19, or
 * asks through a writable open that keeps the number, which still rewrites records.redb.
 * Uses the real addon and the format-7 seeded store in test/fixtures/shadow-format7-seed (it holds seed `seed-1`), and the
 * damaged seeded store in test/fixtures/shadow-seed-without-format-record (seed `seed-1`, no format record): the read-only ask
 * must refuse that one as damaged (`store_corrupt`) rather than name its seed, since the usual open would then set the store up
 * as a new brain over its records.
 * Needs the addon `bun run rust:build` writes, or GBRAIN_RUST_ENGINE_ADDON; skips without one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { verifyStoreDir } from '../src/core/rust-engine/store.ts';
import { SEED_RECORD_VERSION, writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { storeAdmissionPath, storeGuard } from '../src/shadow/store-admission.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
// The lock-holder case holds the store with util-linux `flock`, which stock macOS lacks: there it is reported skipped, by name.
const HAVE_FLOCK = Bun.which('flock') !== null;
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}

const FIXTURE = join(import.meta.dir, 'fixtures', 'shadow-format7-seed');
const DAMAGED = join(import.meta.dir, 'fixtures', 'shadow-seed-without-format-record');
const FIXTURE_SEED = 'seed-1';
const seedRecord = (id: string): SeedRecord => ({
  version: SEED_RECORD_VERSION, seed_id: id, started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
  relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
});

let addon: RustAddon;
let temporary: string;

/**
 * A shadow directory whose seed.json names `seedId`, with the format-7 fixture store beside it, as it is: no open first, because
 * any writable open of a seeded store at an older native format moves it to 19 (`keepSeedFormat` keeps only the native number).
 */
async function shadowWith(seedId: string, fixture = FIXTURE): Promise<{ shadow: string; store: string }> {
  const shadow = mkdtempSync(join(temporary, 'shadow-'));
  const store = join(shadow, 'store');
  mkdirSync(store, { recursive: true });
  for (const name of ['records.redb', 'FORMAT']) copyFileSync(join(fixture, name), join(store, name));
  writeSeedRecord(shadow, seedRecord(seedId));
  return { shadow, store };
}

const connectCode = (call: Promise<unknown>): Promise<string> => call.then(() => 'connected', (error: { code?: string }) => `${error.code}`);
/** The code and, for `rust_store_unreadable`, the store's own reason (`store_corrupt`, ...). */
const connectRefusal = (call: Promise<unknown>): Promise<string> => call.then(() => 'connected', (error: { code?: string; reason?: string; details?: { reason?: string } }) =>
  [error.code, error.reason ?? error.details?.reason].filter(Boolean).join('/'));
const storeFiles = (store: string): Buffer[] => ['FORMAT', 'records.redb'].map((name) => readFileSync(join(store, name)));
/** The addon with a pool that has no read-only ask, as an addon built before `storedSeedIdAt`. */
const noAsk = (): RustAddon => {
  const { Pool } = addon as unknown as { Pool: new (threads: number) => Record<string, unknown> };
  return {
    ...addon,
    Pool: function NoAsk(threads: number) {
      const pool = new Pool(threads);
      pool.storedSeedIdAt = undefined;
      return pool;
    },
  } as unknown as RustAddon;
};
/** The addon with a pool whose read-only ask rejects with `code`: what the admission sees when that open cannot run. */
const askRejects = (code: string): RustAddon => {
  const { Pool } = addon as unknown as { Pool: new (threads: number) => Record<string, unknown> };
  return {
    ...addon,
    Pool: function AskRejects(threads: number) {
      const pool = new Pool(threads);
      pool.storedSeedIdAt = () => Promise.reject(Object.assign(new Error(`the read-only ask failed: ${code}`), { code }));
      return pool;
    },
  } as unknown as RustAddon;
};

(HAVE_ADDON ? describe : describe.skip)('the admission asks which seed a format-7 store holds before the open moves its format', () => {
  beforeAll(async () => {
    temporary = mkdtempSync(join(tmpdir(), 'gbrain-admission-f7-'));
    addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  });
  afterAll(() => rmSync(temporary, { recursive: true, force: true }));

  test('the store of another seed is refused store_seed_mismatch and stays at format 7, byte for byte', async () => {
    const { shadow, store } = await shadowWith('some-other-seed');
    // Both files, byte for byte: the seed id is asked through a read-only open, so nothing at all is written to a refused store.
    const files = (): Buffer[] => ['FORMAT', 'records.redb'].map((name) => readFileSync(join(store, name)));
    const before = files();
    expect((await verifyStoreDir(addon, store)).engine_format_version).toBe(7);
    const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
    const rust = openRustEngine({ addon, databasePath: store, admit: guard.admit, verifyStore: guard.verifyStore });
    try {
      expect(await connectCode(rust.connect({}))).toBe('store_seed_mismatch');
    } finally { await rust.disconnect(); }
    expect(existsSync(storeAdmissionPath(shadow))).toBe(false); // the refusal let the lock go
    const now = files();
    expect(now[0]!.equals(before[0]!)).toBe(true); // FORMAT
    expect(now[1]!.equals(before[1]!)).toBe(true); // records.redb
    const after = await verifyStoreDir(addon, store);
    expect(after.engine_format_version).toBe(7);
    expect(after.format_file_version).toBe(7);
  }, 120_000);

  test('a store of the right seed is accepted and then moves to format 26', async () => {
    const { shadow, store } = await shadowWith(FIXTURE_SEED);
    expect((await verifyStoreDir(addon, store)).engine_format_version).toBe(7);
    const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
    const rust = openRustEngine({ addon, databasePath: store, admit: guard.admit, verifyStore: guard.verifyStore });
    try {
      expect(await connectCode(rust.connect({}))).toBe('connected');
      expect(rust.ownerRole).toBe('owner');
    } finally { await rust.disconnect(); }
    const after = await verifyStoreDir(addon, store);
    expect(after.verdict).toBe('ok');
    expect(after.engine_format_version).toBe(26);
    expect(after.format_file_version).toBe(26);
    expect(JSON.parse(readFileSync(join(store, 'FORMAT'), 'utf8')).format_version).toBe(26);
  }, 120_000);
  // The store another process holds (here `flock`, which redb's own lock honours) cannot be asked through the read-only open, so
  // the admission asks through the open that keeps the format number. That open must say the store is held
  // (`rust_store_locked`, which the shadow child asks again), not refuse it for good from FORMAT (`format_upgrade_refused`, which
  // the child would never ask again). The store stays at format 7 and is admitted once the other process lets go.
  test.skipIf(!HAVE_FLOCK)(`a format-7 store another process holds is rust_store_locked, keeps its format, and is admitted once it is let go${HAVE_FLOCK ? '' : ' (skipped: util-linux flock is not installed)'}`, async () => {
    const { shadow, store } = await shadowWith(FIXTURE_SEED);
    const holder = Bun.spawn(['flock', '-o', '-x', join(store, 'records.redb'), 'cat'], { stdin: 'pipe', stdout: 'pipe' });
    try {
      // `cat` runs only once the lock is held: a line echoed back says it is.
      holder.stdin.write('held\n');
      await holder.stdin.flush();
      const reader = holder.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('held\n');
      reader.releaseLock();
      const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
      const rust = openRustEngine({ addon, databasePath: store, admit: guard.admit, verifyStore: guard.verifyStore });
      try {
        expect(await connectCode(rust.connect({}))).toBe('rust_store_locked');
      } finally { await rust.disconnect(); }
    } finally {
      await holder.stdin.end();
      await holder.exited;
    }
    expect((await verifyStoreDir(addon, store)).engine_format_version).toBe(7);
    const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
    const rust = openRustEngine({ addon, databasePath: store, admit: guard.admit, verifyStore: guard.verifyStore });
    try {
      expect(await connectCode(rust.connect({}))).toBe('connected');
    } finally { await rust.disconnect(); }
    expect((await verifyStoreDir(addon, store)).engine_format_version).toBe(26);
  }, 120_000);

  // The read-only ask found the store held, and the holder let go before the open that keeps the format number ran. That open
  // then sees a seeded store of an older build and refuses it (`format_upgrade_refused`), which the shadow child would never
  // ask again; but the refusal is about the moment, not the store, so it stays `rust_store_locked` and the next ask, which
  // reads the seed read-only, admits it. The store is held here only for the read-only ask (its pool rejects `store_locked`).
  test('a store the read-only ask found held stays rust_store_locked when the holder lets go before the open that keeps the format number', async () => {
    const { shadow, store } = await shadowWith(FIXTURE_SEED);
    const { Pool } = addon as unknown as { Pool: new (threads: number) => Record<string, unknown> };
    const heldAtTheAsk = {
      ...addon,
      Pool: function HeldAtTheAsk(threads: number) {
        const pool = new Pool(threads);
        pool.storedSeedIdAt = () => Promise.reject(Object.assign(new Error('the store is held by another handle'), { code: 'store_locked' }));
        return pool;
      },
    } as unknown as RustAddon;
    const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
    const rust = openRustEngine({ addon: heldAtTheAsk, databasePath: store, admit: guard.admit, verifyStore: guard.verifyStore });
    try {
      expect(await connectCode(rust.connect({}))).toBe('rust_store_locked');
    } finally { await rust.disconnect(); }
    expect((await verifyStoreDir(addon, store)).engine_format_version).toBe(7);
    const again = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
    const next = openRustEngine({ addon, databasePath: store, admit: again.admit, verifyStore: again.verifyStore });
    try {
      expect(await connectCode(next.connect({}))).toBe('connected');
    } finally { await next.disconnect(); }
    expect((await verifyStoreDir(addon, store)).engine_format_version).toBe(26);
  }, 120_000);

  // A seeded store whose format record is gone is damaged. The read-only ask once named its seed, the admission accepted it,
  // and the usual open then found no format record and set the store up as a new brain (a new brain id, source and config)
  // over the seed's records. The ask must refuse it as damaged, and nothing at all may be written to it.
  test('a seeded store with no format record is refused as damaged at the read-only ask and keeps every byte', async () => {
    const { shadow, store } = await shadowWith(FIXTURE_SEED, DAMAGED);
    const before = storeFiles(store);
    const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
    const rust = openRustEngine({ addon, databasePath: store, admit: guard.admit, verifyStore: guard.verifyStore });
    try {
      expect(await connectRefusal(rust.connect({}))).toBe('rust_store_unreadable/store_corrupt');
    } finally { await rust.disconnect(); }
    expect(existsSync(storeAdmissionPath(shadow))).toBe(false);
    const now = storeFiles(store);
    expect(now[0]!.equals(before[0]!)).toBe(true); // FORMAT
    expect(now[1]!.equals(before[1]!)).toBe(true); // records.redb
  }, 120_000);

  // A read-only ask that ran and failed for any reason (here a short `store_io`) is no verdict on the store, so a later
  // `format_upgrade_refused` from the open that keeps the format number stays `rust_store_locked`, which the shadow child asks
  // again. Only an addon with no read-only ask keeps `format_upgrade_refused`, and a held damaged store stays damaged.
  test('a read-only ask that failed is rust_store_locked, an addon without the ask keeps format_upgrade_refused, and a held damaged store stays store_corrupt', async () => {
    const older = await shadowWith(FIXTURE_SEED);
    const olderBefore = storeFiles(older.store);
    const guard = storeGuard(older.shadow, { waitMs: 150, pollMs: 10 });
    const rust = openRustEngine({ addon: askRejects('store_io'), databasePath: older.store, admit: guard.admit, verifyStore: guard.verifyStore });
    try {
      expect(await connectCode(rust.connect({}))).toBe('rust_store_locked');
    } finally { await rust.disconnect(); }
    const unasked = storeGuard(older.shadow, { waitMs: 150, pollMs: 10 });
    const oldAddon = openRustEngine({ addon: noAsk(), databasePath: older.store, admit: unasked.admit, verifyStore: unasked.verifyStore });
    try {
      expect(await connectCode(oldAddon.connect({}))).toBe('format_upgrade_refused');
    } finally { await oldAddon.disconnect(); }
    const olderNow = storeFiles(older.store);
    expect(olderNow[0]!.equals(olderBefore[0]!)).toBe(true);
    expect(olderNow[1]!.equals(olderBefore[1]!)).toBe(true);

    const damaged = await shadowWith(FIXTURE_SEED, DAMAGED);
    const damagedBefore = storeFiles(damaged.store);
    const held = storeGuard(damaged.shadow, { waitMs: 150, pollMs: 10 });
    const next = openRustEngine({ addon: askRejects('store_locked'), databasePath: damaged.store, admit: held.admit, verifyStore: held.verifyStore });
    try {
      expect(await connectRefusal(next.connect({}))).toBe('rust_store_unreadable/store_corrupt');
    } finally { await next.disconnect(); }
    const damagedNow = storeFiles(damaged.store);
    expect(damagedNow[0]!.equals(damagedBefore[0]!)).toBe(true);
    expect(damagedNow[1]!.equals(damagedBefore[1]!)).toBe(true);
  }, 120_000);
});
