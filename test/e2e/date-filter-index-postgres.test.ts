/**
 * A since or until filter that keeps few pages finds them through `pages_coalesce_date_idx`. Spelled any other way the
 * vector, keyword and title searches each read the whole pages table: about 10 s on a large brain with a slow disk, and
 * the same again on every repeat, because Postgres doesn't keep a table that large in memory.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { RARE_TERM_CHUNK_CAP, buildRareTermPagesQuery } from '../../src/core/search/keyword-or-rarity.ts';
import type { SearchOpts } from '../../src/core/types.ts';
import { column, seedVectorWalkFixture, vec } from '../helpers/vector-index-walk-fixture.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

/** Rows each scan of `relation` returned over the whole statement, the largest scan's. */
function mostRowsRead(plan: string, relation: string): number {
  const read = [...plan.matchAll(new RegExp(` on ${relation}\\b[^\\n]*actual [^\\n]*rows=([\\d.]+) loops=(\\d+)`, 'g'))];
  return Math.max(0, ...read.map(([, rows, loops]) => Number(rows) * Number(loops)));
}

(hasDatabase() ? describe : describe.skip)('date filters on Postgres', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    await seedVectorWalkFixture(engine);
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'old/n-' || i, 'default', 'note', 'Note ' || i, repeat('body ', 40), '{}'::jsonb,
        '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4 FROM generate_series(1, 20000) i`);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT id, 0, 'chunk ' || id, 'compiled_truth' FROM pages WHERE slug LIKE 'old/%'`);
    // One in 40 fixture pages is recent: half by their own date, half by their last change alone.
    await engine.executeRaw(`UPDATE pages SET updated_at = '2020-01-01', effective_date = CASE WHEN id % 2 = 0 THEN '2020-01-01'::timestamptz END`);
    await engine.executeRaw(`UPDATE pages SET effective_date = '2026-01-01' WHERE slug LIKE 'notes/%' AND id % 80 = 4`);
    await engine.executeRaw(`UPDATE pages SET updated_at = '2026-01-01' WHERE slug LIKE 'notes/%' AND id % 80 = 5`);
    await engine.executeRaw('VACUUM ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');
  }, 120_000);
  afterAll(async () => { await close?.(); });

  type Tx = { unsafe: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> };
  /** Runs `search` and returns its rows with the plan of every statement that filters pages by date. */
  async function planned<T>(search: () => Promise<T>, explain = 'EXPLAIN'): Promise<{ rows: T; plans: string[] }> {
    const target = engine as unknown as { withScopedReadTransaction: (...args: unknown[]) => Promise<unknown> };
    const original = target.withScopedReadTransaction, plans: string[] = [];
    target.withScopedReadTransaction = function (ids, id, callback, opts) {
      return original.call(this, ids, id, (tx: Tx) => (callback as (tx: Tx) => unknown)(new Proxy(tx, {
        get(t, prop, receiver) {
          if (prop !== 'unsafe') return Reflect.get(t, prop, receiver);
          return async (sql: string, params?: unknown[]) => {
            if (/effective_date[^)]*\) *[<>]/.test(sql) && !sql.startsWith('EXPLAIN')) {
              plans.push((await t.unsafe(`${explain} ${sql}`, params)).map(row => row['QUERY PLAN']).join('\n'));
            }
            return t.unsafe(sql, params);
          };
        },
      })), opts);
    };
    try { return { rows: await search(), plans }; } finally { target.withScopedReadTransaction = original; }
  }

  const arms: Array<[string, (opts: SearchOpts) => Promise<Array<{ slug: string }>>]> = [
    ['vector', opts => engine.searchVector(vec(11), { embeddingColumn: column, ...opts })],
    ['keyword', opts => engine.searchKeyword('chunk', opts)],
    ['title', opts => engine.searchTitles('note', opts)],
  ];
  for (const [name, search] of arms) {
    for (const [bound, dates] of [['since', { afterDate: '2025-06-01' }], ['since and until', { afterDate: '2025-06-01', beforeDate: '2026-06-01' }]] as const) {
      test(`the ${name} search finds the pages of a narrow ${bound} filter through the date index`, async () => {
        const days = new Map((await engine.executeRaw<{ slug: string; day: string }>('SELECT slug, COALESCE(effective_date, updated_at)::date::text AS day FROM pages')).map(page => [page.slug, page.day]));
        const { rows, plans } = await planned(() => search({ limit: 50, ...dates }));
        expect(rows.length).toBeGreaterThan(5);
        expect(rows.every(row => days.get(row.slug)! > '2025-06-01')).toBe(true);
        expect(plans.length).toBeGreaterThan(0);
        for (const plan of plans) {
          expect(plan).toContain('pages_coalesce_date_idx');
          expect(plan).not.toContain('Seq Scan on pages');
        }
      }, 60_000);
    }
  }

  test('for a remote caller, a common word is read from the pages of a narrow filter alone; a wide one finds what no filter finds', async () => {
    const remote = { limit: 50, excludePrivate: true };
    const { rows, plans } = await planned(() => engine.searchKeyword('chunk', { ...remote, afterDate: '2025-06-01' }), 'EXPLAIN (ANALYZE)');
    const local = await engine.searchKeyword('chunk', { limit: 50, afterDate: '2025-06-01' });
    expect(rows.length).toBeGreaterThan(5);
    const hidden = (slug: string) => Number(slug.split('-')[1]) % 20 < 4; // the fixture's private pages
    expect(local.some(row => hidden(row.slug))).toBe(true);
    expect(rows.map(row => row.slug)).toEqual(local.map(row => row.slug).filter(slug => !hidden(slug)));
    const [recent] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE COALESCE(p.effective_date, p.updated_at) > '2025-06-01'`);
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      const read = [...plan.matchAll(/ on content_chunks\b[^\n]*actual [^\n]*rows=([\d.]+) loops=(\d+)/g)].map(([, n, loops]) => Number(n) * Number(loops));
      expect(read.length).toBeGreaterThan(0);
      expect(Math.max(...read)).toBeLessThanOrEqual(recent!.n);
    }
    const [wide, undated] = [await engine.searchKeyword('chunk', { ...remote, afterDate: '2019-01-01' }), await engine.searchKeyword('chunk', remote)];
    expect(wide.length).toBe(50);
    expect(wide.map(row => row.slug)).toEqual(undated.map(row => row.slug));
  }, 60_000);

  test('a common word is counted among the pages of a narrow filter, not by walking every chunk that holds it', async () => {
    const dates = { afterDate: '2025-06-01' };
    const inDates = await engine.executeRaw<{ page_id: number }>(`SELECT DISTINCT c.page_id FROM content_chunks c JOIN pages p ON p.id = c.page_id
      WHERE p.deleted_at IS NULL AND COALESCE(p.effective_date, p.updated_at) > '2025-06-01' AND c.search_vector @@ websearch_to_tsquery('english', 'chunk') ORDER BY 1`);
    expect(inDates.length).toBeGreaterThan(5);
    for (const useChunkFts of [false, true]) {
      const { sql, params } = buildRareTermPagesQuery('english', ['chunk', 'the', 'nosuchword'], RARE_TERM_CHUNK_CAP, dates, useChunkFts);
      const [common, stopword, missing] = await engine.executeRaw<{ chunks: number; page_ids: number[]; is_word: boolean }>(sql, params);
      expect(common!.page_ids.map(Number).sort((a, b) => a - b)).toEqual(inDates.map(row => Number(row.page_id)));
      expect(stopword).toMatchObject({ chunks: 0, is_word: false });
      expect(missing).toMatchObject({ chunks: 0, is_word: true });
      const [plan] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
      const loops = (node: Record<string, unknown>): number => Math.max(node['Relation Name'] === 'pages' ? Number(node['Actual Loops']) : 0,
        ...((node.Plans as Array<Record<string, unknown>> | undefined) ?? []).map(loops));
      expect(loops((plan!['QUERY PLAN'] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan)).toBeLessThan(inDates.length * 10);
    }
  }, 60_000);
});

(hasDatabase() ? describe : describe.skip)('date filters that keep a small part of a large brain, more than 10,000 pages', () => {
  const OLD = 4_000, RECENT = 10_500, dates = { afterDate: '2026-01-01' };
  let engine: PostgresEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    // One recent page in 100 names the word that every old page names four times; every other one of those is private.
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, effective_date, knowledge_revision, text_projection_revision, chunker_version)
      SELECT kind || '/n-' || i, 'default', 'note', 'Page ' || i, 'body', CASE WHEN kind = 'recent' AND i % 200 = 0 THEN '{"visibility": "private"}'::jsonb ELSE '{}'::jsonb END,
        CASE kind WHEN 'old' THEN '2020-01-01'::timestamptz ELSE '2026-06-01'::timestamptz END,
        '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM (SELECT 'old' AS kind, generate_series(1, ${OLD}) AS i UNION ALL SELECT 'recent', generate_series(1, ${RECENT})) made`);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, c, CASE WHEN p.slug LIKE 'old/%' OR split_part(p.slug, '-', 2)::int % 100 = 0 THEN 'harbor ' ELSE 'meadow ' END || p.id, 'compiled_truth'
      FROM pages p CROSS JOIN LATERAL generate_series(0, CASE WHEN p.slug LIKE 'old/%' THEN 3 ELSE 0 END) c`);
    await engine.executeRaw('VACUUM ANALYZE pages');
    await engine.executeRaw('VACUUM ANALYZE content_chunks');
  }, 180_000);
  afterAll(async () => { await close?.(); });

  test('a word on most of the brain is read from the pages inside the dates alone', async () => {
    const target = engine as unknown as { withScopedReadTransaction: (...args: unknown[]) => Promise<unknown> };
    const original = target.withScopedReadTransaction, plans: string[] = [];
    target.withScopedReadTransaction = function (ids, id, callback, opts) {
      return original.call(this, ids, id, (tx: { unsafe: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> }) => (callback as (tx: unknown) => unknown)(new Proxy(tx, {
        get(t, prop, receiver) {
          if (prop !== 'unsafe') return Reflect.get(t, prop, receiver);
          return async (sql: string, params?: unknown[]) => {
            if (/ts_rank/.test(sql)) {
              // So few chunks are quickest read through their words; without that way in, a scan shows which chunks it was asked for.
              for (const way of ['bitmapscan', 'seqscan', 'hashjoin', 'mergejoin']) await t.unsafe(`SET LOCAL enable_${way} = off`);
              plans.push((await t.unsafe(`EXPLAIN (ANALYZE) ${sql}`, params)).map(row => row['QUERY PLAN']).join('\n'));
            }
            return t.unsafe(sql, params);
          };
        },
      })), opts);
    };
    let rows: Array<{ slug: string }>;
    try { rows = await engine.searchKeyword('harbor', { limit: 100, excludePrivate: true, ...dates }); } finally { target.withScopedReadTransaction = original; }
    const visible = Array.from({ length: RECENT / 100 }, (_, i) => (i + 1) * 100).filter(i => i % 200 !== 0).map(i => `recent/n-${i}`);
    expect(rows.map(row => row.slug).sort()).toEqual(visible.sort());
    expect(plans.length).toBeGreaterThan(0);
    for (const plan of plans) {
      expect(mostRowsRead(plan, 'content_chunks')).toBeGreaterThan(0);
      expect(mostRowsRead(plan, 'content_chunks')).toBeLessThanOrEqual(RECENT);
    }
  }, 60_000);

  test('the words of a question are counted in the pages inside the dates, not by walking every chunk that holds them', async () => {
    for (const useChunkFts of [false, true]) {
      const { sql, params } = buildRareTermPagesQuery('english', ['harbor', 'meadow', 'the', 'nosuchword'], RARE_TERM_CHUNK_CAP, { ...dates, excludePrivate: true }, useChunkFts);
      const [harbor, meadow, stopword, missing] = await engine.executeRaw<{ chunks: number; page_ids: number[]; is_word: boolean }>(sql, params);
      expect(harbor).toMatchObject({ chunks: Math.ceil(RECENT / 200), is_word: true });
      expect(meadow).toMatchObject({ chunks: RARE_TERM_CHUNK_CAP + 1, is_word: true });
      expect(stopword).toMatchObject({ chunks: 0, is_word: false });
      expect(missing).toMatchObject({ chunks: 0, is_word: true });
      const plan = (await engine.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE) ${sql}`, params)).map(row => row['QUERY PLAN']).join('\n');
      expect(mostRowsRead(plan, useChunkFts ? 'chunk_fts' : 'content_chunks')).toBeLessThanOrEqual(RECENT);
      expect(mostRowsRead(plan, 'pages p[_\\d]*')).toBeLessThanOrEqual(RECENT);
    }
  }, 60_000);
});
