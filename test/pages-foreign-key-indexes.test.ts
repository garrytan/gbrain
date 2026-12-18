/**
 * Every DELETE from pages runs one referential check per foreign key that points
 * at it, once per deleted row. A referencing column with no usable index turns
 * each check into a scan of the child table: with 100k rows in link_transitions,
 * deleting 5k pages took 16 s instead of 0.5 s, and `gbrain pages purge-deleted`
 * and `gbrain sources remove` pay it for every page they delete.
 *
 * The guard reads the catalog, so a foreign key added later is covered too. An
 * index serves the check when its leading columns are the key's columns and it
 * holds every row the check can match: no predicate, or `col IS NOT NULL` (the
 * check's `col = $1` is strict).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { MIGRATIONS, runMigrations } from '../src/core/migrate.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const FOREIGN_KEYS_SQL = `
  WITH fk AS (
    SELECT c.conrelid, c.conkey, c.conrelid::regclass::text AS child,
           (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(c.conkey) WITH ORDINALITY k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS cols
      FROM pg_constraint c
     WHERE c.contype = 'f' AND c.confrelid = 'pages'::regclass)
  SELECT fk.child || '.' || array_to_string(fk.cols, ',') AS key,
         EXISTS (
           SELECT 1 FROM pg_index i
            WHERE i.indrelid = fk.conrelid AND i.indisvalid
              AND (string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(fk.conkey)] = fk.conkey
              AND (i.indpred IS NULL OR (cardinality(fk.cols) = 1
                   AND pg_get_expr(i.indpred, i.indrelid) = '(' || quote_ident(fk.cols[1]) || ' IS NOT NULL)'))
         ) AS indexed
    FROM fk
   ORDER BY 1`;

const INDEXES = [
  'entity_identities_page_id_idx',
  'link_edge_proposals_a_to_page_idx',
  'link_edge_proposals_b_to_page_idx',
  'link_edge_proposals_ending_to_page_idx',
  'link_transitions_to_page_idx',
  'page_body_stagings_page_id_idx',
  'secret_store_occurrence_page_id_idx',
];

const PREVIOUSLY_UNINDEXED = [
  'entity_identities.page_id',
  'link_edge_proposals.a_to_page_id',
  'link_edge_proposals.b_to_page_id',
  'link_edge_proposals.ending_to_page_id',
  'link_transitions.to_page_id',
  'page_body_stagings.page_id',
  'secret_store_occurrence.page_id',
];

for (const backend of testBackends()) {
  describe(`[${backend}] foreign keys that reference pages`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void> = async () => {};

    const keys = () => engine.executeRaw<{ key: string; indexed: boolean }>(FOREIGN_KEYS_SQL);
    // Sorted here: the database collation decides whether '_' or '.' comes first.
    const unindexed = async () => (await keys()).filter(k => !k.indexed).map(k => k.key).sort();

    beforeAll(async () => {
      if (backend === 'pglite') {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        close = pg.close;
      }
    }, 240_000);

    afterAll(async () => {
      await close();
    });

    test('each one has an index that leads with its columns', async () => {
      const found = (await keys()).map(k => k.key);
      expect(found).toEqual(expect.arrayContaining(PREVIOUSLY_UNINDEXED));
      expect(await unindexed()).toEqual([]);
    });

    test('a brain from before the migration gets the indexes on upgrade', async () => {
      const migration = MIGRATIONS.find(m => m.name === 'pages_foreign_key_indexes');
      expect(migration).toMatchObject({ idempotent: true, transaction: false, sql: '' });

      for (const index of INDEXES) await engine.executeRaw(`DROP INDEX ${index}`);
      expect(await unindexed()).toEqual(PREVIOUSLY_UNINDEXED);

      const latest = await engine.getConfig('version');
      await engine.setConfig('version', String(migration!.version - 1));
      await runMigrations(engine);

      expect(await engine.getConfig('version')).toBe(latest);
      expect(await unindexed()).toEqual([]);
    }, 120_000);
  });
}
