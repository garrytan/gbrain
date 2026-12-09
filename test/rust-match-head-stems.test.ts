/**
 * Cut 7.1 wires the already-native `matchHeadStems` store operation through
 * the TypeScript store-member index. A missing adapter is a capability
 * refusal before the native addon's method can run.
 */
import { afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { loadRustArmAddon, newRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);
const brains: RustBrainDir[] = [];

afterEach(async () => {
  for (const brain of brains.splice(0)) {
    await brain.engine.disconnect().catch(() => undefined);
    removeBrainDir(brain.dir);
  }
});

withAddon('the Rust engine dispatches matchHeadStems to the native store with numeric indexes', async () => {
  await loadRustArmAddon();
  const brain = newRustBrain();
  brains.push(brain);
  await brain.engine.connect({ engine: 'pglite', database_path: brain.dir } as never);

  await expect(brain.engine.matchHeadStems(['running', 'widget'], ['run', 'widgets'])).resolves.toEqual([
    { h: 'running', i: [1] },
    { h: 'widget', i: [2] },
  ]);
}, 60_000);
