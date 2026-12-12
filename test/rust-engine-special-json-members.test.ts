/**
 * JSON members named like Object.prototype members cross the napi binding as ordinary data (Astra MIG-10, RUST-PROTO).
 *
 * Authoring gate (docs/TESTING.md): (1) protects failback: a raw JSON or frontmatter member named `__proto__`,
 * `constructor` or `toString` that the Rust store holds must come back from the read calls failback uses
 * (getRawData, getPage) as an own data property, exactly as PGLite and Postgres return it, or failback would copy a
 * different brain than the one Rust acknowledged. (2) Fails when the store or the binding drops or renames such a
 * member at any depth (the napi result conversion assigns object members, and assigning `__proto__` calls the
 * inherited setter instead of creating the member). (3) Nothing else crosses these members through the real binding.
 * (4) Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes it an
 * error). The reference engines are PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openPglite } from './helpers/failback-world.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);
const URL_ = process.env.DATABASE_URL;

const JSON_TEXT = '{"__proto__":{"deep":true,"__proto__":"inner"},"constructor":"c","toString":"t","list":[{"__proto__":"a"},1],"n":1}';

/** Every own member, recursively, as `path = JSON value`: what a consumer that copies the data would see. */
function members(value: unknown, path = ''): string[] {
  if (value === null || typeof value !== 'object') return [`${path} = ${JSON.stringify(value)}`];
  const out: string[] = [];
  for (const key of Reflect.ownKeys(value).map(String).sort()) {
    out.push(...members(Object.getOwnPropertyDescriptor(value, key)!.value, `${path}/${key}`));
  }
  return out.length ? out : [`${path} = {}`];
}

async function writeSpecial(engine: BrainEngine): Promise<{ raw: unknown; frontmatter: unknown }> {
  await engine.putPage('notes/special', { type: 'note', title: 'Special', compiled_truth: 'Body.', timeline: '', frontmatter: JSON.parse(JSON_TEXT) });
  await engine.putRawData('notes/special', 'feed', JSON.parse(JSON_TEXT));
  const [row] = await engine.getRawData('notes/special');
  return { raw: row!.data, frontmatter: (await engine.getPage('notes/special'))!.frontmatter };
}

const brains: RustBrainDir[] = [];
afterEach(async () => {
  for (const brain of brains.splice(0)) {
    await brain.engine.disconnect().catch(() => undefined);
    removeBrainDir(brain.dir);
  }
});

describe('the Rust store keeps JSON members named like Object.prototype members', () => {
  withAddon('raw data and frontmatter come back with own __proto__, constructor and toString members', async () => {
    const brain = await openRustBrain();
    brains.push(brain);
    const { raw, frontmatter } = await writeSpecial(brain.engine);
    for (const [name, value] of [['raw data', raw], ['frontmatter', frontmatter]] as const) {
      expect([name, Object.keys(value as object).sort()]).toEqual([name, ['__proto__', 'constructor', 'list', 'n', 'toString']]);
      expect([name, members(value)]).toEqual([name, members(JSON.parse(JSON_TEXT))]);
    }
  }, 60_000);

  const references: Array<[string, () => Promise<{ engine: BrainEngine; close(): Promise<void> }>]> = [['PGLite', openPglite]];
  if (URL_) references.push(['Postgres', async () => { const r = await isolatedPersistencePostgres(URL_, 'instance', 4, { collation: 'icu-en-US' }); return { engine: r.engine, close: r.close }; }]);
  for (const [name, open] of references) {
    withAddon(`returns the same members as ${name} for the same input`, async () => {
      const brain = await openRustBrain();
      brains.push(brain);
      const reference = await open();
      try {
        const rust = await writeSpecial(brain.engine);
        const ref = await writeSpecial(reference.engine);
        // The reference engines keep the member too: this is the behavior the Rust engine must match.
        expect(Object.keys(ref.raw as object)).toContain('__proto__');
        expect(members(rust.raw)).toEqual(members(ref.raw));
        expect(members(rust.frontmatter)).toEqual(members(ref.frontmatter));
      } finally {
        await reference.close();
      }
    }, 120_000);
  }
});

