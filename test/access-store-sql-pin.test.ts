/**
 * The folder-rule store reads a sync of an added folder takes (src/core/access/policy.ts readAccessStore and
 * coverageRows) reach sources and access_pending_coverage through the typed members readAccessStoreConfig and
 * listAccessCoverage (engine-sql/access-policy.ts). On PGLite and Postgres those members send the statements and binds
 * the helpers sent through `executeRaw` before they were members. A drift here changes a query plan, a row order or a
 * result on one engine alone, which parity cannot see.
 *
 * Protects: each statement equals the old raw statement byte for byte, with the same bind, including the coverage row
 * order clause (`ORDER BY reason, prefix` under the database collation, no `COLLATE "C"`), and an unknown source still
 * refuses `unknown_source` with the old message. Fails when a member reorders a clause, adds a collation, renumbers the
 * placeholder, changes whitespace or binds a value differently. Postgres runs on the recording fake (no database);
 * PGLite runs a real engine with its `executeRaw` recorded.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { coverageRows, readAccessStore } from '../src/core/access/policy.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

const OLD_STORE = `SELECT config->>'access_store' AS store FROM sources WHERE id = $1`;
const OLD_COVERAGE = 'SELECT prefix, reason, revision, detail FROM access_pending_coverage WHERE source_id = $1 ORDER BY reason, prefix';
const OLD = new Set([OLD_STORE, OLD_COVERAGE]);

const SEQUENCE = [
  { text: OLD_STORE, params: ['default'] },
  { text: OLD_COVERAGE, params: ['default'] },
  { text: OLD_STORE, params: ['elsewhere'] },
];

/** The reads a sync of an added folder makes, then an unknown source's store read; its refusal as a value. */
async function round(engine: BrainEngine): Promise<unknown> {
  await readAccessStore(engine, 'default');
  await coverageRows(engine, 'default');
  return readAccessStore(engine, 'elsewhere').then(() => null, (e: { code?: unknown; message?: unknown }) => ({ code: e.code, message: e.message }));
}

const REFUSAL = { code: 'unknown_source', message: 'No source "elsewhere".' };

let pglite: PGLiteEngine;
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
}, 120_000);
afterAll(async () => { await pglite.disconnect(); });

test('Postgres: the store and coverage reads send the old statements with the old binds', async () => {
  const fake = makeFakeSql(stmt => (stmt.text === OLD_STORE && stmt.params[0] === 'default' ? [{ store: null }] : []));
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  const refusal = await round(engine);
  expect(fake.statements().filter(s => OLD.has(s.text)).map(s => ({ text: s.text, params: s.params }))).toEqual(SEQUENCE);
  expect(refusal).toEqual(REFUSAL);
});

test('PGLite: the store and coverage reads send the old statements with the old binds', async () => {
  const sent: Array<{ text: string; params: unknown[] }> = [];
  const target = pglite as unknown as Record<string, unknown>;
  const executeRaw = pglite.executeRaw.bind(pglite);
  target.executeRaw = (text: string, params?: unknown[], opts?: unknown) => {
    if (OLD.has(text)) sent.push({ text, params: params ?? [] });
    return executeRaw(text, params, opts as never);
  };
  let refusal: unknown;
  try { refusal = await round(pglite); } finally { delete target.executeRaw; }
  expect(sent).toEqual(SEQUENCE);
  expect(refusal).toEqual(REFUSAL);
}, 60_000);
