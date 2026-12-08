/** Historical seed context is unknown. Every open refuses before any owner or non-owner read and preserves all store bytes. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { holdStoreToRetire, openRustStore } from '../src/core/rust-engine/store.ts';
import { runEngineShadow, type EngineShadowDeps } from '../src/commands/engine-shadow.ts';
import { clearPartialStore } from '../src/commands/engine-shadow-seed.ts';
import { SEED_RECORD_VERSION, writeSeedRecord } from '../src/shadow/seed.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { fingerprintRow } from './helpers/seed-fingerprint-row.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const OLD_SEED = join(import.meta.dir, 'fixtures', 'shadow-old-seed', 'records.redb');
function expectRecovery(error: unknown): void {
  const refusal = error as Error & { code?: string };
  expect(refusal.code).toBe('shadow_reseed_required');
  expect(refusal.message).toContain('Nothing was read or changed');
  expect(refusal.message).toContain('gbrain engine shadow reseed --plan');
  expect(refusal.message).toContain('--yes --expect <plan_hash>');
  expect(refusal.message).toContain('do not delete an authoritative Rust brain');
  expect(refusal.message).toContain('rust/docs/store/seed.md#shadow_reseed_required');
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

let addon: RustAddon | undefined;
// One primary for the file, opened only when the addon is there to run the test that reads through it.
let primary: PGLiteEngine | undefined;

beforeAll(async () => {
  if (!HAVE_ADDON) return;
  primary = new PGLiteEngine();
  await primary.connect({});
  await primary.initSchema();
}, 120_000);

afterAll(async () => { await primary?.disconnect(); });

/** A copy of the old seed's store, in a new directory the store may write to. */
function oldSeedDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-old-seed-'));
  dirs.push(dir);
  const store = join(dir, 'store');
  mkdirSync(store);
  copyFileSync(OLD_SEED, join(store, 'records.redb'));
  return store;
}

describe('a shadow copy an older seed wrote', () => {
  for (const ownerOnly of ['fn', 'off'] as const) {
    withAddon(`refuses unknown seed context before a ${ownerOnly} fact read without changing bytes`, async () => {
      addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
      const dir = oldSeedDir();
      const before = readFileSync(join(dir, 'records.redb'));
      const error = await openRustStore(addon, dir).then(async store => { await store.close(); return null; }, error => error);
      expectRecovery(error);
      expect(readFileSync(join(dir, 'records.redb')).equals(before)).toBe(true);
      expect(readdirSync(dir)).toEqual(['records.redb']);
    });
  }
  withAddon('engine connect refuses unknown seed context before owner or non-owner page reads', async () => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = oldSeedDir();
    const before = readFileSync(join(dir, 'records.redb'));
    const engine = openRustEngine({ addon, databasePath: dir });
    try {
      const error = await engine.connect({ engine: 'pglite', database_path: dir } as never).then(() => null, error => error);
      expectRecovery(error);
      expect(readFileSync(join(dir, 'records.redb')).equals(before)).toBe(true);
      // Engine admission creates its stable coordination lock, but no FORMAT or database record changes.
      expect(readdirSync(dir).sort()).toEqual(['.gbrain-owner.sock.bind.lock', 'records.redb']);
    } finally { await engine.disconnect(); }
  });
});

describe('a reseed refused before it changes anything (second-model review)', () => {
  withAddon('leaves the old store as it was, byte for byte, when the brain does not open', async () => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const real = addon;
    const home = mkdtempSync(join(tmpdir(), 'gbrain-reseed-refused-'));
    dirs.push(home);
    await withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, async () => {
      const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
      const dir = shadowDirFor(shadowBrainKey(config)!);
      mkdirSync(join(dir, 'store'), { recursive: true });
      copyFileSync(OLD_SEED, join(dir, 'store', 'records.redb'));
      writeSeedRecord(dir, {
        version: SEED_RECORD_VERSION, seed_id: 'old-seed', started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
        relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
      });
      const listing = (): Record<string, string> => Object.fromEntries(readdirSync(join(dir, 'store')).sort().map(n => [n, createHash('sha256').update(readFileSync(join(dir, 'store', n))).digest('hex')]));
      const before = listing();
      const out: string[] = [];
      const err: string[] = [];
      let busy = false;
      const deps: EngineShadowDeps = {
        config: () => config, loadAddon: async () => ({ ok: true as const, addon: real as never }), openStore: (a, p) => openRustStore(a as RustAddon, p) as never,
        // The plan opens the brain to size the new seed (its disk floor); the brain is busy only once --yes runs.
        openPrimary: async () => {
          if (busy) throw Object.assign(new Error('busy'), { code: 'pglite_busy' });
          return { capabilities: new Set(), disconnect: async () => undefined, executeRaw: async (sql: string) => fingerprintRow(sql) ?? [] } as never;
        },
        out: l => out.push(l), err: l => err.push(l), now: () => new Date('2026-11-29T10:20:30.000Z'), statfs: () => ({ bavail: 10_000_000, bsize: 4096 }),
      };
      expect(await runEngineShadow(['reseed', '--plan', '--json'], deps), err.join('\n')).toBe(0);
      const hash = (JSON.parse(out.join('\n')) as { plan_hash: string }).plan_hash;
      err.length = 0;
      busy = true;
      expect(await runEngineShadow(['reseed', '--yes', '--expect', hash], deps)).toBe(1);
      expect(err.join('\n')).toContain('brain_unopenable');
      expect(err.join('\n')).toContain('Nothing was changed');
      expect(listing()).toEqual(before);
    });
  });
});

describe('a reseed retires a store every normal open refuses (shadow_reseed_required)', () => {
  withAddon('reseed --plan then --yes --expect moves the old store under retired/ through the retire-only hold', async () => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const real = addon;
    const home = mkdtempSync(join(tmpdir(), 'gbrain-reseed-retire-'));
    dirs.push(home);
    await withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, async () => {
      const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
      const dir = shadowDirFor(shadowBrainKey(config)!);
      mkdirSync(join(dir, 'store'), { recursive: true });
      copyFileSync(OLD_SEED, join(dir, 'store', 'records.redb'));
      writeSeedRecord(dir, {
        version: SEED_RECORD_VERSION, seed_id: 'old-seed', started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
        relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
      });
      const oldBytes = readFileSync(join(dir, 'store', 'records.redb')).length;
      // The store itself refuses every normal open.
      expectRecovery(await openRustStore(real, join(dir, 'store')).then(async s => { await s.close(); return null; }, e => e));
      const out: string[] = [];
      const err: string[] = [];
      const deps: EngineShadowDeps = {
        config: () => config, loadAddon: async () => ({ ok: true as const, addon: real as never }),
        openStore: (a, p) => openRustStore(a as RustAddon, p) as never,
        holdToRetire: (a, p) => holdStoreToRetire(a, p),
        openPrimary: async () => ({ capabilities: new Set(), disconnect: async () => undefined, executeRaw: async (sql: string) => fingerprintRow(sql) ?? [] }) as never,
        out: l => out.push(l), err: l => err.push(l), now: () => new Date('2026-11-29T10:20:30.000Z'), statfs: () => ({ bavail: 10_000_000, bsize: 4096 }),
      };
      expect(await runEngineShadow(['reseed', '--plan', '--json'], deps), err.join('\n')).toBe(0);
      const hash = (JSON.parse(out.join('\n')) as { plan_hash: string }).plan_hash;
      err.length = 0;
      await runEngineShadow(['reseed', '--yes', '--expect', hash], deps);
      const text = err.join('\n');
      expect(text).not.toContain('store_unreadable');
      expect(text).not.toContain('cannot open the Rust store');
      const retired = readdirSync(join(dir, 'retired'));
      expect(retired.length).toBe(1);
      const moved = join(dir, 'retired', retired[0], 'store', 'records.redb');
      expect(existsSync(moved), text).toBe(true);
      expect(readFileSync(moved).length).toBeGreaterThan(0);
      expect(oldBytes).toBeGreaterThan(0);
    });
  });

  withAddon('seed --restart clears a partial store every normal open refuses, through the retire-only hold', async () => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const home = mkdtempSync(join(tmpdir(), 'gbrain-restart-retire-'));
    dirs.push(home);
    mkdirSync(join(home, 'store'), { recursive: true });
    copyFileSync(OLD_SEED, join(home, 'store', 'records.redb'));
    const err: string[] = [];
    const cleared = await clearPartialStore(home, addon, (a, p) => holdStoreToRetire(a as RustAddon, p), l => err.push(l));
    expect(cleared, err.join('\n')).toBe(true);
    expect(existsSync(join(home, 'store'))).toBe(false);
  });

  withAddon('the retire hold is exclusive and names the seed the store records', async () => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = oldSeedDir();
    const hold = await holdStoreToRetire(addon, dir);
    try {
      expect(typeof hold.seedId).toBe('string');
      const second = await holdStoreToRetire(addon, dir).then(async h => { await h.close(); return null; }, e => e);
      expect((second as { code?: string }).code).toBe('rust_store_locked');
    } finally { await hold.close(); }
    await (await holdStoreToRetire(addon, dir)).close();
  });

  withAddon('a retire hold belongs to the pool that took it: shutting that pool down releases the lock', async () => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = oldSeedDir();
    const { Pool } = addon as unknown as { Pool: new (threads: number) => { holdToRetire(dir: string): Promise<unknown>; shutdown(waitMs: number): Promise<unknown> } };
    const pool = new Pool(1);
    await pool.holdToRetire(dir);
    // The hold is never released by id, as when the worker that asked for it ends before the answer reaches it.
    await pool.shutdown(1_000);
    await (await holdStoreToRetire(addon, dir)).close();
  });
});
