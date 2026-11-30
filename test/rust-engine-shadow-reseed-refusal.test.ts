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
import { afterEach, describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';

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
