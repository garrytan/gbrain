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
import { existsSync, readFileSync } from 'node:fs';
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
/** 100 levels under a top `__proto__`, with `__proto__` members at the bottom (the store refuses records deeper than 127). */
const DEEP_TEXT = `{"__proto__":${'{"x":'.repeat(100)}{"__proto__":"bottom","k":[1,{"__proto__":null}]}${'}'.repeat(100)}}`;
/** Every JSON scalar kind, integer-like and empty keys, and empty containers, converted by the own-property path. */
const MIXED_TEXT = '{"__proto__":{"10":1,"2":2,"a":[],"b":{},"c":null,"d":false,"e":1.5,"f":-3,"g":1e300,"h":"\u00e9\u2028\\"q","i":[[[]],{"__proto__":[]}],"":"empty"},"z":[0.1,"",{}]}';
const INPUTS = [['mixed', JSON_TEXT], ['deep', DEEP_TEXT], ['scalars', MIXED_TEXT]] as const;

/** Every own member, recursively, as `path = JSON value`: what a consumer that copies the data would see. */
function members(value: unknown, path = ''): string[] {
  if (value === null || typeof value !== 'object') return [`${path} = ${JSON.stringify(value)}`];
  const out: string[] = [];
  for (const key of Reflect.ownKeys(value).map(String).sort()) {
    out.push(...members(Object.getOwnPropertyDescriptor(value, key)!.value, `${path}/${key}`));
  }
  return out.length ? out : [`${path} = {}`];
}

async function writeSpecial(engine: BrainEngine, text: string = JSON_TEXT): Promise<{ raw: unknown; frontmatter: unknown }> {
  await engine.putPage('notes/special', { type: 'note', title: 'Special', compiled_truth: 'Body.', timeline: '', frontmatter: JSON.parse(text) });
  await engine.putRawData('notes/special', 'feed', JSON.parse(text));
  const [row] = await engine.getRawData('notes/special');
  return { raw: row!.data, frontmatter: (await engine.getPage('notes/special'))!.frontmatter };
}

/** Paths of objects and arrays whose prototype is not the plain one: a `__proto__` member must never become a prototype. */
function oddPrototypes(value: unknown, path = ''): string[] {
  if (value === null || typeof value !== 'object') return [];
  const plain = Array.isArray(value) ? Array.prototype : Object.prototype;
  const out = Object.getPrototypeOf(value) === plain ? [] : [path || '/'];
  for (const key of Reflect.ownKeys(value).map(String)) out.push(...oddPrototypes(Object.getOwnPropertyDescriptor(value, key)!.value, `${path}/${key}`));
  return out;
}

/** The binding source, without its tests or comments. */
function ownJsonCode(): string {
  const text = readFileSync(new URL('../rust/crates/gbrain-napi/src/own_json.rs', import.meta.url), 'utf8');
  const end = text.indexOf('#[cfg(test)]');
  expect(end).toBeGreaterThan(0);
  return text.slice(0, end).split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
}

const brains: RustBrainDir[] = [];
afterEach(async () => {
  for (const brain of brains.splice(0)) {
    await brain.engine.disconnect().catch(() => undefined);
    removeBrainDir(brain.dir);
  }
});

describe('the own-property conversion keeps unsafe code at the napi boundary (U1)', () => {
  test('builds objects and arrays with the safe napi API: no raw Node-API calls, one unsafe block', () => {
    const code = ownJsonCode();
    // Raw Node-API functions (napi_create_object, napi_define_properties, ...); the napi_env and napi_value types stay.
    expect(code.match(/sys::napi_(?!env\b|value\b)\w+/g) ?? []).toEqual([]);
    // The trait's required `unsafe fn` and the one block that hands a value without `__proto__` to napi-rs.
    expect(code.match(/\bunsafe\b/g)?.length).toBe(2);
    expect(code.split('unsafe fn to_napi_value(env: sys::napi_env, val: Self)').length).toBe(2);
    expect(code.split('unsafe { Value::to_napi_value(env, val.0) }').length).toBe(2);
    // Property keys keep their byte length (a key may hold any character), so never a C string name.
    expect(code).not.toContain('with_utf8_name');
    expect(code).toContain('.with_name(env, key.as_str())');
  });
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

    withAddon(`returns byte-identical JSON and plain prototypes as ${name} for deep and scalar-rich input`, async () => {
      const reference = await open();
      try {
        for (const [label, text] of INPUTS) {
          const brain = await openRustBrain();
          brains.push(brain);
          const rust = await writeSpecial(brain.engine, text);
          const ref = await writeSpecial(reference.engine, text);
          for (const field of ['raw', 'frontmatter'] as const) {
            expect([label, field, JSON.stringify(rust[field])]).toEqual([label, field, JSON.stringify(ref[field])]);
            expect([label, field, members(rust[field])]).toEqual([label, field, members(ref[field])]);
            expect([label, field, oddPrototypes(rust[field])]).toEqual([label, field, []]);
          }
        }
      } finally {
        await reference.close();
      }
    }, 120_000);
  }
});

