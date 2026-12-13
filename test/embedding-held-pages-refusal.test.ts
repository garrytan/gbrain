/** Held coverage uses the typed Rust count and never invents an empty answer after a failure. */
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { countEmbeddingHeld, type CoverageRelevance } from '../src/core/search/retrieval-coverage.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, rustArmRequested } from './engine-parity/rust-arm.ts';
import { withEnv } from './helpers/with-env.ts';

const ADDON_REQUIRED = process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';
const RUN_RUST = rustArmRequested() || ADDON_REQUIRED;
const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (RUN_RUST && !HAVE_ADDON) {
  throw new Error(`Rust addon requested or required but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const relevance: CoverageRelevance = {
  all: true, types: [], patterns: [], pageIds: [], exactTopPageId: null, imageArm: false,
};

test('embedding-held Rust path reads typed coverage and propagates failures without SQL', async () => withEnv({ GBRAIN_HOME: '/var/tmp/c1-held-empty-config' }, async () => {
  const count = { total: 3, could_affect: 2, capped: false };
  const calls: unknown[] = [];
  const engine = {
    capabilities: { has: () => false },
    getConfig: async () => null,
    executeRaw: async () => { throw new Error('SQL must not run'); },
    countEmbeddingHeldPages: async (scope: unknown, rel: unknown) => { calls.push([scope, rel]); return count; },
  };
  expect(await countEmbeddingHeld(engine, { sourceId: 'example' }, relevance)).toEqual(count);
  expect(calls).toEqual([[{ sourceId: 'example' }, relevance]]);
  const failed = new Error('typed coverage failed');
  await expect(countEmbeddingHeld({ ...engine, countEmbeddingHeldPages: async () => { throw failed; } }, {}, relevance)).rejects.toBe(failed);
  if (!RUN_RUST) return;
  const rust = await openRustBrain();
  try {
    expect(await countEmbeddingHeld(rust.engine, {}, relevance)).toEqual({ total: 0, could_affect: 0, capped: false });
  } finally {
    await rust.engine.disconnect();
    removeBrainDir(rust.dir);
  }
}), 60_000);
