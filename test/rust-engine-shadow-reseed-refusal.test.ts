/**
 * A shadow copy that an older seed wrote refuses a non-owner read through the real addon, and says how to recover.
 *
 * Protects: a Rust store whose owner-only mirror marker is absent (the seed of v0.60.766, fixture
 * test/fixtures/shadow-old-seed/records.redb) rejects a function-form, non-owner fact read with `code ===
 * 'shadow_reseed_required'` and the whole message: the marker it found, the marker it needs, "nothing was read or
 * changed", the doc anchor and the reseed instruction. The owner's read of the same copy still answers.
 * Regression it catches: the old copy handing a non-owner a row whose owner-only mark the old seed never copied, and the
 * refusal losing its code or its text on the way through napi.
 * Not covered elsewhere: rust/crates/gbrain-store/src/owner_only/tests.rs proves the refusal in Rust only; the napi
 * error path is the part this file adds.
 *
 * Needs the addon `bun run rust:build` writes and skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 or
 * GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error; the Rust engine workflow's shadow-follow job runs
 * it so).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { runEngineShadow, type EngineShadowDeps } from '../src/commands/engine-shadow.ts';
import { SEED_RECORD_VERSION, writeSeedRecord } from '../src/shadow/seed.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const OLD_SEED = join(import.meta.dir, 'fixtures', 'shadow-old-seed', 'records.redb');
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

const factQuery = (ownerOnly: 'fn' | 'off') => ({
  sourceId: 'default',
  entitySlug: 'people/alice-example',
  activeOnly: false,
  limit: 10,
  excludePrivate: { honorAliases: true, entityPrivacy: true, ownerOnly },
});

describe('a shadow copy an older seed wrote', () => {
  withAddon('refuses a non-owner fact read with shadow_reseed_required and the recovery text', async () => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const store = await openRustStore(addon, oldSeedDir());
    try {
      const err = await store.brain.listFactsByEntity(factQuery('fn')).then(() => null, (e: unknown) => e as Error & { code?: string });
      expect(err).not.toBeNull();
      expect(err!.code).toBe('shadow_reseed_required');
      expect(err!.message).toContain('shadow_reseed_required');
      expect(err!.message).toContain('mirror marker is absent');
      expect(err!.message).toContain('needs 2');
      expect(err!.message).toContain('Nothing was read or changed');
      expect(err!.message).toContain('rust/docs/store/seed.md#shadow_reseed_required');
      expect(err!.message).toContain('follow the documented shadow reseed steps; do not delete an authoritative Rust brain');
    } finally {
      await store.close();
    }
  });

  // Fails on the old code: the page adapters read the copy's owner-only state before the store's own read, saw it closed
  // (an old copy reports closed until it is reseeded) and refused with engine_capability_missing (owner_only_closed), so a
  // caller of the public engine never got the reseed instruction the store gives.
  withAddon('a non-owner page read through the engine refuses with shadow_reseed_required and the recovery text', async () => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const store = oldSeedDir();
    // A current schema in scope (the file's primary), so excludePrivate renders the owner-only rule in its lineage form, as a served read does.
    const scope = primary!;
    const engine = openRustEngine({ addon, databasePath: store });
    await engine.connect({ engine: 'pglite', database_path: store } as never);
    try {
      const reads: Array<[string, () => Promise<unknown>]> = [
        ['getPage', () => engine.getPage('people/alice-example', { excludePrivate: true })],
        ['listPages', () => engine.listPages({ limit: 10, excludePrivate: true })],
        ['getLinks', () => engine.getLinks('people/alice-example', { excludePrivate: true })],
        ['getTimeline', () => engine.getTimeline('people/alice-example', { excludePrivate: true })],
      ];
      for (const [op, run] of reads) {
        const err = await withEngineScope(scope, run).then(() => null, (e: unknown) => e as Error & { code?: string });
        expect({ op, code: err?.code }).toEqual({ op, code: 'shadow_reseed_required' });
        expect(err!.message).toContain('Nothing was read or changed');
        expect(err!.message).toContain('rust/docs/store/seed.md#shadow_reseed_required');
      }
      // The owner's read of the same copy still answers.
      expect((await withEngineScope(scope, () => engine.getPage('people/alice-example')))?.slug).toBe('people/alice-example');
    } finally {
      await engine.disconnect();
    }
  }, 60_000);

  withAddon('still answers the owner', async () => {
    addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const store = await openRustStore(addon, oldSeedDir());
    try {
      const rows = await store.brain.listFactsByEntity(factQuery('off'));
      expect(rows.map((r: { fact: string }) => r.fact)).toEqual(['Alice founded acme']);
    } finally {
      await store.close();
    }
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
          return { capabilities: new Set(), disconnect: async () => undefined, executeRaw: async () => [] } as never;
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
