/**
 * Import table manifest (src/core/pg-import/pg17-manifest.ts).
 *
 * Protects: every table of a fresh schema has one row that says whether an import copies it, and the reviewed counts hold.
 * Fails when: a migration adds a table without a row. Decide what the import does with it and add it to one of the lists.
 * Runs on PGLite, and on PostgreSQL 17 when GBRAIN_TEST_PG17_URL is set (scripts/test-pg17-import.sh sets it).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GRADUATION_INVENTORY } from '../src/core/persistence/graduation-inventory.ts';
import { checkTables, FLOOR_TABLES, IMPORT_MANIFEST } from '../src/core/pg-import/pg17-manifest.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const engines: { kind: 'pglite' | 'postgres'; engine: BrainEngine }[] = [];
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  const pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
  engines.push({ kind: 'pglite', engine: pglite });
  cleanups.push(() => pglite.disconnect());
  if (process.env.GBRAIN_TEST_PG17_URL) {
    const pg = await isolatedPersistencePostgres(process.env.GBRAIN_TEST_PG17_URL);
    engines.push({ kind: 'postgres', engine: pg.engine });
    cleanups.push(pg.close);
  }
}, 120_000);
afterAll(async () => { for (const cleanup of cleanups) await cleanup(); });

const liveTables = async (engine: BrainEngine) => (await engine.executeRaw<{ name: string }>(
  "SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p')")).map(r => r.name);

describe('import table manifest', () => {
  test('has one row per table and the reviewed counts', () => {
    expect(new Set(IMPORT_MANIFEST.map(e => e.table)).size).toBe(IMPORT_MANIFEST.length);
    const count = (keep: (e: typeof IMPORT_MANIFEST[number]) => boolean) => IMPORT_MANIFEST.filter(keep).length;
    expect({
      authoritative: count(e => e.disposition === 'authoritative' && e.copied),
      rebuildableCopied: count(e => e.disposition === 'rebuildable' && e.copied),
      rebuildableSkipped: count(e => e.disposition === 'rebuildable' && !e.copied),
      retired: count(e => e.disposition === 'retired' && !e.copied),
      postgres: count(e => e.engines.postgres), pglite: count(e => e.engines.pglite), all: IMPORT_MANIFEST.length,
    }).toEqual({ authoritative: 176, rebuildableCopied: 9, rebuildableSkipped: 11, retired: 18, postgres: 212, pglite: 212, all: 214 });
    expect(IMPORT_MANIFEST.filter(e => FLOOR_TABLES.some(t => t === e.table)).map(e => e.copied)).toEqual(FLOOR_TABLES.map(() => false));
  });

  test('covers exactly the tables the graduation inventory names, and skips no access table but the one-time sign-in codes', () => {
    expect(IMPORT_MANIFEST.map(e => e.table)).toEqual(GRADUATION_INVENTORY.entries.filter(e => e.kind === 'table').map(e => e.relation).sort());
    expect(IMPORT_MANIFEST.filter(e => e.security && !e.copied).map(e => e.table)).toEqual(['oauth_codes']);
  });

  test('copies all user data and security state the inventory carries, and skips only these operational tables of it', () => {
    const copied = new Map(IMPORT_MANIFEST.map(e => [e.table, e.copied]));
    const kept = GRADUATION_INVENTORY.entries.filter(e => e.kind === 'table' && (e.class === 'carry' || e.class === 'rebind'));
    expect(kept.filter(e => !copied.get(e.relation)).map(e => [e.relation, e.lossKind]).sort()).toEqual([
      'extract_rollup_7d', 'mention_gazetteer_entries', 'mention_index_status', 'page_facts_reconcile', 'page_generation_clock', 'page_mention_state',
      'page_projection_jobs', 'page_write_guards', 'persistence_counters', 'persistence_writer_protocols',
    ].map(name => [name, 'operational']));
  });

  test('covers a fresh schema on each engine', async () => {
    for (const { kind, engine } of engines) expect({ kind, ...checkTables(await liveTables(engine), kind) }).toEqual({ kind, unclassified: [], missing: [] });
  });

  test('names a table a migration added and one it dropped', async () => {
    for (const { kind, engine } of engines) {
      await engine.executeRaw('CREATE TABLE added_by_a_migration (id INTEGER PRIMARY KEY)');
      try {
        const live = await liveTables(engine);
        expect(checkTables(live.filter(t => t !== 'tags'), kind)).toEqual({ unclassified: ['added_by_a_migration'], missing: ['tags'] });
      } finally {
        await engine.executeRaw('DROP TABLE added_by_a_migration');
      }
    }
  });
});
