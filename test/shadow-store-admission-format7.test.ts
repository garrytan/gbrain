/**
 * Historical seed admission is read-only. A foreign seed refuses as store_seed_mismatch.
 * A matching seed without verified text rules refuses as shadow_reseed_required, never an upgrade.
 * A real file lock remains retryable until released. Every refusal preserves the fixture bytes.
 * The fixtures retain historical format 7 and deliberately lack fingerprint context.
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

/** Copy the historical fixture unchanged; never retrofit text rules onto an unknown seed. */
async function shadowWith(seedId: string, fixture = FIXTURE): Promise<{ shadow: string; store: string }> {
  const shadow = mkdtempSync(join(temporary, 'shadow-'));
  const store = join(shadow, 'store');
  mkdirSync(store, { recursive: true });
  for (const name of ['records.redb', 'FORMAT']) copyFileSync(join(fixture, name), join(store, name));
  writeSeedRecord(shadow, seedRecord(seedId));
  return { shadow, store };
}

function assertRecovery(error: { code?: string; message?: string }): void {
  if (error.code !== 'shadow_reseed_required') return;
  expect(error.message).toContain('Nothing was read or changed');
  expect(error.message).toContain('gbrain engine shadow reseed --plan');
  expect(error.message).toContain('--yes --expect <plan_hash>');
  expect(error.message).toContain('rust/docs/store/seed.md#shadow_reseed_required');
}
const connectCode = (call: Promise<unknown>): Promise<string> => call.then(() => 'connected', (error: { code?: string; message?: string }) => {
  assertRecovery(error);
  return `${error.code}`;
});
/** The code and, for `rust_store_unreadable`, the store's own reason (`store_corrupt`, ...). */
const connectRefusal = (call: Promise<unknown>): Promise<string> => call.then(() => 'connected', (error: { code?: string; message?: string; reason?: string; details?: { reason?: string } }) => {
  assertRecovery(error);
  return [error.code, error.reason ?? error.details?.reason].filter(Boolean).join('/');
});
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

(HAVE_ADDON ? describe : describe.skip)('historical format-7 seed admission refuses missing text rules without rewriting the store', () => {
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

  test('a historical seed without fingerprint context refuses unchanged even with the right seed id', async () => {
    const { shadow, store } = await shadowWith(FIXTURE_SEED);
    const before = storeFiles(store);
    const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
    const rust = openRustEngine({ addon, databasePath: store, admit: guard.admit, verifyStore: guard.verifyStore });
    try {
      expect(await connectCode(rust.connect({}))).toBe('shadow_reseed_required');
    } finally { await rust.disconnect(); }
    const after = storeFiles(store);
    expect(after[0]!.equals(before[0]!)).toBe(true);
    expect(after[1]!.equals(before[1]!)).toBe(true);
    expect((await verifyStoreDir(addon, store)).engine_format_version).toBe(7);
  }, 120_000);
  // A real lock remains retryable. After release the missing-context refusal wins without writes.
  test.skipIf(!HAVE_FLOCK)(`a format-7 store another process holds is rust_store_locked, keeps its format, and refuses unknown context once released${HAVE_FLOCK ? '' : ' (skipped: util-linux flock is not installed)'}`, async () => {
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
      expect(await connectCode(rust.connect({}))).toBe('shadow_reseed_required');
    } finally { await rust.disconnect(); }
    expect((await verifyStoreDir(addon, store)).engine_format_version).toBe(7);
  }, 120_000);

  // A simulated transient lock cannot authorize a writable historical upgrade.
  test('a transient ask lock still refuses unknown text rules without writing', async () => {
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
      expect(await connectCode(rust.connect({}))).toBe('shadow_reseed_required');
    } finally { await rust.disconnect(); }
    expect((await verifyStoreDir(addon, store)).engine_format_version).toBe(7);
    const again = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
    const next = openRustEngine({ addon, databasePath: store, admit: again.admit, verifyStore: again.verifyStore });
    try {
      expect(await connectCode(next.connect({}))).toBe('shadow_reseed_required');
    } finally { await next.disconnect(); }
    expect((await verifyStoreDir(addon, store)).engine_format_version).toBe(7);
  }, 120_000);

  // The missing-context barrier also preserves a damaged historical store without writing over it.
  test('a historical seed with no format record refuses unknown context and keeps every byte', async () => {
    const { shadow, store } = await shadowWith(FIXTURE_SEED, DAMAGED);
    const before = storeFiles(store);
    const guard = storeGuard(shadow, { waitMs: 150, pollMs: 10 });
    const rust = openRustEngine({ addon, databasePath: store, admit: guard.admit, verifyStore: guard.verifyStore });
    try {
      expect(await connectRefusal(rust.connect({}))).toBe('shadow_reseed_required');
    } finally { await rust.disconnect(); }
    expect(existsSync(storeAdmissionPath(shadow))).toBe(false);
    const now = storeFiles(store);
    expect(now[0]!.equals(before[0]!)).toBe(true); // FORMAT
    expect(now[1]!.equals(before[1]!)).toBe(true); // records.redb
  }, 120_000);

  // An older or failed ask never bypasses the required-context barrier.
  test('failed and missing read-only asks cannot bypass historical context refusal', async () => {
    const older = await shadowWith(FIXTURE_SEED);
    const olderBefore = storeFiles(older.store);
    const guard = storeGuard(older.shadow, { waitMs: 150, pollMs: 10 });
    const rust = openRustEngine({ addon: askRejects('store_io'), databasePath: older.store, admit: guard.admit, verifyStore: guard.verifyStore });
    try {
      expect(await connectCode(rust.connect({}))).toBe('shadow_reseed_required');
    } finally { await rust.disconnect(); }
    const unasked = storeGuard(older.shadow, { waitMs: 150, pollMs: 10 });
    const oldAddon = openRustEngine({ addon: noAsk(), databasePath: older.store, admit: unasked.admit, verifyStore: unasked.verifyStore });
    try {
      expect(await connectCode(oldAddon.connect({}))).toBe('shadow_reseed_required');
    } finally { await oldAddon.disconnect(); }
    const olderNow = storeFiles(older.store);
    expect(olderNow[0]!.equals(olderBefore[0]!)).toBe(true);
    expect(olderNow[1]!.equals(olderBefore[1]!)).toBe(true);

    const damaged = await shadowWith(FIXTURE_SEED, DAMAGED);
    const damagedBefore = storeFiles(damaged.store);
    const held = storeGuard(damaged.shadow, { waitMs: 150, pollMs: 10 });
    const next = openRustEngine({ addon: askRejects('store_locked'), databasePath: damaged.store, admit: held.admit, verifyStore: held.verifyStore });
    try {
      expect(await connectRefusal(next.connect({}))).toBe('shadow_reseed_required');
    } finally { await next.disconnect(); }
    const damagedNow = storeFiles(damaged.store);
    expect(damagedNow[0]!.equals(damagedBefore[0]!)).toBe(true);
    expect(damagedNow[1]!.equals(damagedBefore[1]!)).toBe(true);
  }, 120_000);
});
