/**
 * The relation names the Rust engine's purge replay probe answers from (src/core/rust-engine/store-members/regclass-names.ts):
 * the tables and views of the graduation inventory plus the indexes and sequences of live-schema-relation-names.ts.
 *
 * Protects: a name the probe calls a relation of the public schema is one on a fresh PGLite (and Postgres) brain, and the
 * other way round, so the Rust engine drops and keeps the names `to_regclass` does.
 * Fails when: a migration adds, renames or drops a table, view, index or sequence. The failure lists the names that
 * differ; update SHARED_INDEX_AND_SEQUENCE_NAMES (or the one-engine lists) in live-schema-relation-names.ts to match.
 * Runs on PGLite, and on Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { GRADUATION_INVENTORY } from '../src/core/persistence/graduation-inventory.ts';
import { PGLITE_ONLY_INDEX_AND_SEQUENCE_NAMES, POSTGRES_ONLY_INDEX_AND_SEQUENCE_NAMES, SHARED_INDEX_AND_SEQUENCE_NAMES } from '../src/core/rust-engine/store-members/live-schema-relation-names.ts';
import { UNSTORED_RELATIONS } from '../src/core/rust-engine/store-members/purge-absent-stores.ts';
import { relationExists } from '../src/core/rust-engine/store-members/purge-receipt.ts';
import { resolveRegclassName } from '../src/core/rust-engine/store-members/regclass-names.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const engines: Array<{ kind: 'pglite' | 'postgres'; engine: BrainEngine }> = [];
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  engines.push({ kind: 'pglite', engine });
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push({ kind: 'postgres', engine: pg.engine });
    closePostgres = pg.close;
  }
}, 120_000);
afterAll(async () => {
  for (const { engine } of engines) await engine.disconnect().catch(() => undefined);
  await closePostgres?.().catch(() => undefined);
});

/** What a fresh brain on `kind` has in the public schema, by the lists the probe reads. */
function expected(kind: 'pglite' | 'postgres'): string[] {
  const tables = GRADUATION_INVENTORY.entries.filter(e => e.engines[kind]).map(e => e.relation);
  const own = kind === 'pglite' ? PGLITE_ONLY_INDEX_AND_SEQUENCE_NAMES : POSTGRES_ONLY_INDEX_AND_SEQUENCE_NAMES;
  return [...tables, ...SHARED_INDEX_AND_SEQUENCE_NAMES, ...own].sort();
}

describe('relation names the Rust engine answers a to_regclass probe from', () => {
  test('the lists equal the public schema of a fresh brain on each SQL engine', async () => {
    for (const { kind, engine } of engines) {
      const rows = await engine.executeRaw<{ name: string; kind: string }>(
        `SELECT c.relname AS name, c.relkind AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' ORDER BY 1`);
      expect({ kind, schemas: [...new Set(rows.map(r => r.kind))].sort() }).toEqual({ kind, schemas: ['S', 'i', 'r', 'v'] });
      const live = rows.map(r => r.name);
      expect({ kind, missing: expected(kind).filter(n => !live.includes(n)), extra: live.filter(n => !expected(kind).includes(n)) })
        .toEqual({ kind, missing: [], extra: [] });
    }
  });

  test('no relation of the public schema has a name the probe treats as a system catalog name, and every name is lower case', () => {
    for (const name of [...SHARED_INDEX_AND_SEQUENCE_NAMES, ...PGLITE_ONLY_INDEX_AND_SEQUENCE_NAMES, ...POSTGRES_ONLY_INDEX_AND_SEQUENCE_NAMES, ...GRADUATION_INVENTORY.entries.map(e => e.relation)]) {
      expect({ name, plain: /^[a-z0-9_$]+$/.test(name) && !name.startsWith('pg_') && Buffer.byteLength(name) <= 63 }).toEqual({ name, plain: true });
    }
  });

  test('a name resolves to found, absent, the dotted-name error, or unmodelled, as to_regclass reads it', () => {
    const kind = (name: string) => resolveRegclassName(name).kind;
    expect([kind('pages'), kind(' PUBLIC . Pages '), kind('"pages"'), kind('pages_pkey'), kind('public.pages_id_seq')]).toEqual(['found', 'found', 'found', 'found', 'found']);
    expect([kind('nope'), kind('public.nope'), kind('other.pages'), kind('"PAGES"'), kind('"pages'), kind(''), kind('pages.'), kind('public.pg_class')]).toEqual(Array(8).fill('absent'));
    expect([kind('pg_class'), kind('pg_catalog.pg_class'), kind('information_schema.tables'), kind('planner_stats_state'), kind('a.b.c'), kind('\u000bpages'), kind('pages\u000b')]).toEqual(Array(7).fill('unmodelled'));
    expect(resolveRegclassName('a.b.c')).toEqual({ kind: 'unmodelled', mayError: true });
    expect(resolveRegclassName('"a b" . c.d.e')).toEqual({ kind: 'error', code: '42601', message: 'improper relation name (too many dotted names): a b.c.d.e' });
    expect([kind('\u000b'), kind('pages\u000bx'), kind('nope\u000b')]).toEqual(['absent', 'absent', 'absent']);
  });

  test('a table the store holds no rows for is still a relation of both SQL engines, so the probe finds it, and relationExists refuses it: both read the one list, UNSTORED_RELATIONS', async () => {
    const both = new Set(GRADUATION_INVENTORY.entries.filter(e => e.engines.pglite && e.engines.postgres).map(e => e.relation));
    expect([...UNSTORED_RELATIONS]).toContain('model_batch_items');
    for (const name of UNSTORED_RELATIONS) {
      expect({ name, inSchema: both.has(name), probe: resolveRegclassName(name).kind }).toEqual({ name, inSchema: true, probe: 'found' });
      const refused = await relationExists(undefined as never, name).then(() => 'answered', (error: Error) => error.message);
      expect({ name, refused }).toEqual({ name, refused: expect.stringContaining(`relation ${name} is not stored natively`) });
    }
  });
});
