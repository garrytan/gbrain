/**
 * JSON members named like Object.prototype members cross the napi binding as ordinary data (Astra MIG-10, RUST-GAP check).
 *
 * Authoring gate (docs/TESTING.md): (1) protects failback: a raw JSON or frontmatter member named `__proto__`,
 * `constructor` or `toString` that the Rust store holds must come back from the read calls failback uses
 * (getRawData, getPage) exactly as written, or failback would copy a different brain than the one Rust acknowledged.
 * (2) Fails when the store or the binding drops, renames or reorders-into-the-prototype such a member, at any depth.
 * (3) Nothing else crosses these members through the real binding. (4) Needs the addon `bun run rust:build` writes;
 * skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes it an error).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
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

const own = (o: unknown, k: string): unknown => Object.getOwnPropertyDescriptor(o, k)?.value;

describe('the Rust store keeps JSON members named like Object.prototype members', () => {
  withAddon('raw data and frontmatter come back with their __proto__, constructor and toString members', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const { engine } = brain;
    const json = '{"__proto__":{"deep":true},"constructor":"c","toString":"t","list":[{"__proto__":"a"}],"n":1}';
    await engine.putPage('notes/special', { type: 'note', title: 'Special', compiled_truth: 'Body.', timeline: '', frontmatter: JSON.parse(json) });
    await engine.putRawData('notes/special', 'feed', JSON.parse(json));
    const [row] = await engine.getRawData('notes/special');
    const page = await engine.getPage('notes/special');
    for (const [name, value] of [['raw data', row!.data], ['frontmatter', page!.frontmatter]] as const) {
      expect([name, Object.keys(value as object).sort()]).toEqual([name, ['__proto__', 'constructor', 'list', 'n', 'toString']]);
      expect([name, own(value, '__proto__')]).toEqual([name, { deep: true }]);
      expect([name, own(value, 'constructor'), own(value, 'toString'), own(value, 'n')]).toEqual([name, 'c', 't', 1]);
      expect([name, own((own(value, 'list') as unknown[])[0], '__proto__')]).toEqual([name, 'a']);
    }
  }, 60_000);
});
