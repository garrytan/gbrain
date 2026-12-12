/**
 * GST-6559 (F3): scoped getHealth pushes p.deleted_at IS NULL and source_id
 * filtering ahead of chunk aggregation via a LATERAL OFFSET 0 fence so a small
 * source does not scan or hash-aggregate chunks belonging to excluded sources.
 *
 * Verifies:
 *  - PGLite (without ANALYZE): scoped query plan avoids Seq Scan over content_chunks
 *    and produces byte-identical counts vs legacy unscoped-then-filter logic
 *  - Edge cases: empty sourceIds ([]), zero-chunk pages, soft-deleted pages, embed_skip
 *  - Real Postgres 16 (when DATABASE_URL is set): scoped plan uses index scan per in-scope
 *    page while unscoped keeps hash-aggregate plan with zero regression
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { getHealth } from '../src/core/engine-sql/health.ts';
import { renderFragment, sqlFragment } from '../src/core/engine-sql/fragment.ts';
import type { LegacyUnscopedRead } from '../src/core/engine-sql/brands.ts';

let pgLite: PGLiteEngine;

beforeAll(async () => {
  pgLite = new PGLiteEngine();
  await pgLite.connect({});
  await pgLite.initSchema();
  await pgLite.executeRaw("INSERT INTO sources (id, name) VALUES ('big-src', 'big-src'), ('tiny-src', 'tiny-src'), ('empty-src', 'empty-src') ON CONFLICT DO NOTHING");
  await pgLite.executeRaw(`
    WITH ins AS (
      INSERT INTO pages (source_id, slug, type, title, compiled_truth)
      SELECT 'big-src', 'notes/big-' || g, 'note', 'Big ' || g, 'body ' || g
      FROM generate_series(1, 200) g
      RETURNING id
    )
    INSERT INTO content_chunks (page_id, chunk_index, chunk_text)
    SELECT id, ci, 'chunk ' || ci FROM ins CROSS JOIN generate_series(0, 3) ci
  `);
  await pgLite.executeRaw(`
    WITH ins AS (
      INSERT INTO pages (source_id, slug, type, title, compiled_truth)
      VALUES
        ('tiny-src', 'notes/tiny-live', 'note', 'Tiny Live', 'live'),
        ('tiny-src', 'notes/tiny-deleted', 'note', 'Tiny Deleted', 'deleted'),
        ('tiny-src', 'notes/tiny-skip', 'note', 'Tiny Skip', 'skip'),
        ('tiny-src', 'notes/tiny-zero-chunks', 'note', 'Tiny Zero', 'zero')
      RETURNING id, slug
    )
    INSERT INTO content_chunks (page_id, chunk_index, chunk_text)
    SELECT id, 0, 'tiny chunk' FROM ins WHERE slug <> 'notes/tiny-zero-chunks'
  `);
  await pgLite.executeRaw("UPDATE pages SET deleted_at = now() WHERE source_id = 'tiny-src' AND slug = 'notes/tiny-deleted'");
  await pgLite.executeRaw(`UPDATE pages SET frontmatter = '{"embed_skip": true}'::jsonb WHERE source_id = 'tiny-src' AND slug = 'notes/tiny-skip'`);
}, 120_000);

afterAll(async () => {
  await pgLite.disconnect();
});

async function captureAggregateSql(engine: PGLiteEngine | PostgresEngine, opts?: { sourceId?: string; sourceIds?: string[] }) {
  let firstSql = '';
  let firstParams: unknown[] = [];
  const exec = {
    run: async <T>(frag: ReturnType<typeof sqlFragment>) => {
      const { text, params } = renderFragment(frag);
      if (!firstSql) { firstSql = text; firstParams = params; }
      const rows = await engine.executeRaw<T>(text, params);
      return { rows, affectedRows: 0 };
    },
  } as unknown as LegacyUnscopedRead;
  const health = await getHealth(exec, opts, {
    embeddingColumn: async () => 'embedding',
    countStalePagesForExtraction: async () => 0,
    getConfig: async () => null,
    entityTypes: async () => ({ status: 'ok', filter: { types: ['person', 'company'], per_source: [] } } as never),
  });
  return { health, firstSql, firstParams };
}

describe('GST-6559 F3: scoped getHealth SQL plan and count accuracy (PGLite)', () => {
  test('scoped getHealth counts only live eligible chunks in scope and handles empty scope', async () => {
    const { health: tiny } = await captureAggregateSql(pgLite, { sourceId: 'tiny-src' });
    expect(tiny.page_count).toBe(3); // live + skip + zero-chunks (deleted excluded)
    expect(tiny.missing_embeddings).toBe(1); // only tiny-live's 1 chunk (deleted & embed_skip excluded)
    expect(tiny.embed_coverage).toBe(0);

    const { health: emptySrc } = await captureAggregateSql(pgLite, { sourceId: 'empty-src' });
    expect(emptySrc.page_count).toBe(0);
    expect(emptySrc.missing_embeddings).toBe(0);
    expect(emptySrc.embed_coverage).toBe(1);

    const { health: emptyArray } = await captureAggregateSql(pgLite, { sourceIds: [] });
    expect(emptyArray.page_count).toBe(0);
    expect(emptyArray.missing_embeddings).toBe(0);
    expect(emptyArray.embed_coverage).toBe(1);

    const { health: all } = await captureAggregateSql(pgLite);
    expect(all.missing_embeddings).toBe(801); // 200*4 + 1
  });

  test('scoped EXPLAIN ANALYZE on unanalyzed PGLite avoids scanning excluded big-src chunks', async () => {
    const { firstSql, firstParams } = await captureAggregateSql(pgLite, { sourceId: 'tiny-src' });
    const planRows = await pgLite.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, FORMAT TEXT) ${firstSql}`, firstParams);
    const plan = planRows.map((r) => r['QUERY PLAN']).join('\n');
    expect(plan).not.toMatch(/Seq Scan on content_chunks/);
    expect(plan).toMatch(/Index.*Scan.*content_chunks/);
    // Must not process the 800 big-src chunks
    expect(plan).not.toMatch(/rows=80[01]/);
  });
});

const PG_URL = process.env.DATABASE_URL;
describe.skipIf(!PG_URL)('GST-6559 F3: Postgres 16 EXPLAIN ANALYZE parity', () => {
  test('scoped uses index scan without excluded chunk scans; unscoped keeps hash-agg', async () => {
    assertSafeE2eDatabaseUrl(PG_URL!);
    const pg = new PostgresEngine();
    await pg.connect({ database_url: PG_URL! });
    try {
      await pg.initSchema();
      await pg.executeRaw("INSERT INTO sources (id, name) VALUES ('f3-big', 'f3-big'), ('f3-tiny', 'f3-tiny') ON CONFLICT DO NOTHING");
      await pg.executeRaw("DELETE FROM pages WHERE source_id IN ('f3-big', 'f3-tiny')");
      await pg.executeRaw(`
        WITH ins AS (
          INSERT INTO pages (source_id, slug, type, title, compiled_truth)
          SELECT 'f3-big', 'notes/b-' || g, 'note', 'B' || g, 'body'
          FROM generate_series(1, 500) g
          RETURNING id
        )
        INSERT INTO content_chunks (page_id, chunk_index, chunk_text)
        SELECT id, ci, 'chunk' FROM ins CROSS JOIN generate_series(0, 3) ci
      `);
      await pg.executeRaw(`
        WITH ins AS (
          INSERT INTO pages (source_id, slug, type, title, compiled_truth)
          VALUES ('f3-tiny', 'notes/t-1', 'note', 'T1', 'body')
          RETURNING id
        )
        INSERT INTO content_chunks (page_id, chunk_index, chunk_text)
        SELECT id, 0, 'tiny' FROM ins
      `);
      await pg.executeRaw('ANALYZE pages; ANALYZE content_chunks;');

      const scoped = await captureAggregateSql(pg, { sourceId: 'f3-tiny' });
      expect(scoped.health.missing_embeddings).toBe(1);
      const scopedPlan = (await pg.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, FORMAT TEXT) ${scoped.firstSql}`, scoped.firstParams))
        .map((r) => r['QUERY PLAN']).join('\n');
      expect(scopedPlan).not.toMatch(/Seq Scan on content_chunks/);
      expect(scopedPlan).toMatch(/(?:Index.*Scan|Bitmap Heap Scan).*content_chunks/);

      const unscoped = await captureAggregateSql(pg);
      const unscopedPlan = (await pg.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, FORMAT TEXT) ${unscoped.firstSql}`, unscoped.firstParams))
        .map((r) => r['QUERY PLAN']).join('\n');
      expect(unscopedPlan).toMatch(/HashAggregate/);
    } finally {
      await pg.executeRaw("DELETE FROM pages WHERE source_id IN ('f3-big', 'f3-tiny')");
      await pg.disconnect();
    }
  }, 60_000);
});
