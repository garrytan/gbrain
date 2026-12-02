/**
 * A shadow store that is refused at admission keeps its format number (src/core/rust-engine.ts `_openVerified`,
 * src/shadow/store-admission.ts `storeGuard`, src/core/rust-engine/store.ts `keepSeedFormat`).
 *
 * Protects: a writable open moves a seeded store from format 7 to 19 and rewrites its FORMAT file, so the admission must ask
 * which seed the store holds BEFORE that move. A misplaced store of another seed (a partial restore put it beside seed.json) is
 * refused `store_seed_mismatch` and stays byte for byte as it was (FORMAT and records.redb), at format 7, where an older build still reads it; a store of
 * the right seed is accepted and then moves to 19.
 * Regression it catches: the engine opens the store writable first and refuses it after, so a refused store is already at 19, or
 * asks through a writable open that keeps the number, which still rewrites records.redb.
 * Uses the real addon and the format-7 seeded store in test/fixtures/shadow-format7-seed (it holds seed `seed-1`).
 * Needs the addon `bun run rust:build` writes, or GBRAIN_RUST_ENGINE_ADDON; skips without one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { openRustStore, verifyStoreDir } from '../src/core/rust-engine/store.ts';
import { SEED_RECORD_VERSION, writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { storeAdmissionPath, storeGuard } from '../src/shadow/store-admission.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}

const FIXTURE = join(import.meta.dir, 'fixtures', 'shadow-format7-seed');
const FIXTURE_SEED = 'seed-1';
const seedRecord = (id: string): SeedRecord => ({
  version: SEED_RECORD_VERSION, seed_id: id, started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
  relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
});

let addon: RustAddon;
let temporary: string;

/**
 * A shadow directory whose seed.json names `seedId`, with the format-7 fixture store beside it. The fixture was written by a test
 * helper that names another `created_by` than the gbrain build does, and any writable open rewrites FORMAT to say so; one open
 * that keeps the number settles that first, so what the tests compare is only the move of the number.
 */
async function shadowWith(seedId: string): Promise<{ shadow: string; store: string }> {
  const shadow = mkdtempSync(join(temporary, 'shadow-'));
  const store = join(shadow, 'store');
  mkdirSync(store, { recursive: true });
  for (const name of ['records.redb', 'FORMAT']) copyFileSync(join(FIXTURE, name), join(store, name));
  await (await openRustStore(addon, store, { keepSeedFormat: true })).close();
  writeSeedRecord(shadow, seedRecord(seedId));
  return { shadow, store };
}

const connectCode = (call: Promise<unknown>): Promise<string> => call.then(() => 'connected', (error: { code?: string }) => `${error.code}`);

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

  test('a store of the right seed is accepted and then moves to format 19', async () => {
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
    expect(after.engine_format_version).toBe(19);
    expect(after.format_file_version).toBe(19);
    expect(JSON.parse(readFileSync(join(store, 'FORMAT'), 'utf8')).format_version).toBe(19);
  }, 120_000);
});
