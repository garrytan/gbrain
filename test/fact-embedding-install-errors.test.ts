/**
 * installFactEmbeddings (SQL engines) and Brain.installFactEmbeddings (Rust store): a vector that cannot be stored fails
 * the install with the same message on every engine.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the SQL statement binds each row's vector as `$n::halfvec` before it matches any row, so an empty, malformed,
 *    non-finite, too-large or wrong-width vector fails the whole install and the error names the `halfvec` type
 *    (`halfvec must have at least 1 dimension`, `expected 1536 dimensions, not 2`, `invalid input syntax for type halfvec: "[1,2"`).
 *    The Rust store must fail the same install with the same message; its code stays its own `invalid_argument`
 *    (the SQL engines' is the SQLSTATE), which is why only the text is compared.
 *  - Regression: the Rust store parsed the literal as a `vector` and worded the error for that type
 *    (`vector must have at least 1 dimension`), and echoed a too-large element in float4 form (`"1e+06"`) rather than as written.
 *  - Why existing coverage misses it: the cargo tests pin the Rust text only, and nothing ran the SQL install on a bad vector.
 *  - Seam: the Rust arm is the raw addon `Brain`, and the SQL arms call the helper directly, because installFactEmbeddings is
 *    not a BrainEngine member and no CLI, JSON or MCP path reaches it yet.
 *
 * The Rust arm needs the addon `bun run rust:build` writes (or GBRAIN_TEST_RUST_ENGINE_ADDON, since the test preload strips GBRAIN_RUST_ENGINE_ADDON); it skips without it
 * (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error). The Postgres arm runs under DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { installFactEmbeddings } from '../src/core/engine-sql/facts-doctor.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore, type RustStore } from '../src/core/rust-engine/store.ts';
import { testBackends } from './helpers/test-backends.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON ?? process.env.GBRAIN_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

const MODEL = 'm1';
/** The facts vector column's width in the SQL schema; the engines' config names the same width. */
const DIMS = 1536;

/** What every engine says for each vector that cannot be installed. */
const REFUSED: Array<[string, string]> = [
  ['[]', 'halfvec must have at least 1 dimension'],
  ['[1,2]', `expected ${DIMS} dimensions, not 2`],
  ['[ 1 , 2 ]', `expected ${DIMS} dimensions, not 2`],
  ['[1,2', 'invalid input syntax for type halfvec: "[1,2"'],
  ['', 'invalid input syntax for type halfvec: ""'],
  ['1,2,3', 'invalid input syntax for type halfvec: "1,2,3"'],
  ['[1,x,0]', 'invalid input syntax for type halfvec: "[1,x,0]"'],
  ['[1,NaN,0]', 'NaN not allowed in halfvec'],
  ['[1,inf,0]', 'infinite value not allowed in halfvec'],
  ['[1,1e6,0]', '"1e6" is out of range for type halfvec'],
  ['[-70000,2]', '"-70000" is out of range for type halfvec'],
  ['[1e6,x]', '"1e6" is out of range for type halfvec'],
  ['[1e39,2]', '"1e39" is out of range for type halfvec'],
];

const row = (id: string, embedding: string) => ({ id, version: 'stale', embedding });
const request = (id: string, embedding: string) => ({
  sourceId: 'default', model: MODEL, dims: DIMS, columnType: 'halfvec' as const,
  expect: { model: MODEL, dims: String(DIMS) }, rows: [row(id, embedding)],
});
const messageOf = async (run: () => Promise<unknown>): Promise<string> => {
  try { await run(); return 'was accepted'; } catch (error) { return error instanceof Error ? error.message : String(error); }
};

async function sqlArm(label: string, open: () => Promise<BrainEngine>): Promise<void> {
  describe(`${label}: installFactEmbeddings`, () => {
    let engine: BrainEngine;
    /** The helper reads and writes through `executeRaw` only, which both engines have. */
    let exec: SqlExecutor;
    let id: string;
    beforeAll(async () => {
      engine = await open();
      exec = engine as unknown as SqlExecutor;
      await engine.executeRaw(`INSERT INTO config (key, value) VALUES ('embedding_model', $1), ('embedding_dimensions', $2)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [MODEL, String(DIMS)]);
      await engine.executeRaw(`DELETE FROM config WHERE key = 'embedding_disabled'`);
      await engine.executeRaw(`DELETE FROM facts WHERE source_id = 'default'`);
      [{ id }] = await engine.executeRaw<{ id: string }>(`INSERT INTO facts (source_id, fact, kind, source) VALUES ('default', 'Acme-example opened an office.', 'fact', 'test') RETURNING id::text AS id`);
    }, 120_000);
    afterAll(async () => { await engine?.disconnect(); });

    test('every vector that cannot be stored fails the install with the halfvec message', async () => {
      const got = await Promise.all(REFUSED.map(async ([embedding]) => [embedding, await messageOf(() => installFactEmbeddings(exec, request(id, embedding)))]));
      expect(got).toEqual(REFUSED);
    });
  });
}

(HAVE_ADDON ? describe : describe.skip)('rust store: Brain.installFactEmbeddings', () => {
  let dir: string;
  let store: RustStore;
  let id: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-install-embed-'));
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    store = await openRustStore(addon, join(dir, 'brain'));
    const { brain } = store as unknown as { brain: Record<string, (...args: unknown[]) => Promise<any>> };
    await brain.upsertSource({ id: 'default' });
    await brain.setConfig('embedding_model', MODEL);
    await brain.setConfig('embedding_dimensions', String(DIMS));
    const fact = await brain.insertFact({ input: { fact: 'Acme-example opened an office.', visibility: 'world', source: 'chat' }, sourceId: 'default' });
    id = String(fact.id);
  }, 120_000);
  afterAll(async () => {
    await store?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('every vector that cannot be stored fails the install with the same message as the SQL engines', async () => {
    const { brain } = store as unknown as { brain: { installFactEmbeddings(q: unknown): Promise<unknown> } };
    const got = await Promise.all(REFUSED.map(async ([embedding]) => [embedding, await messageOf(() => brain.installFactEmbeddings(request(id, embedding)))]));
    expect(got).toEqual(REFUSED);
  });
});

await sqlArm('pglite', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  return engine;
});
if (testBackends().includes('postgres')) {
  await sqlArm('postgres', async () => {
    const engine = new PostgresEngine();
    await engine.connect({ engine: 'postgres', database_url: process.env.DATABASE_URL!, poolSize: 2 });
    await engine.initSchema();
    return engine;
  });
}
