/**
 * #14551 on Postgres: a type or date filter on a large brain walks the vector index. It returns what the exact scan
 * returns, never a page the caller may not see, and a walk cut short still answers.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { FILTER_SAMPLE_SQL, sampledFilterShare, type FilterSampleRow } from '../../src/core/search/filtered-walk.ts';
import type { VectorPoolAttempt } from '../../src/core/search/vector-pool.ts';
import { buildVectorSearchStatement, DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS, INDEX_WALK_SETTINGS } from '../../src/core/search/vector-statement.ts';
import type { SearchOpts, VectorPoolMeta } from '../../src/core/types.ts';
import { column, seedVectorWalkFixture, vec } from '../helpers/vector-index-walk-fixture.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

(hasDatabase() ? describe : describe.skip)('#14551 the filtered index walk on Postgres', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;
  const LIMIT = 5, SHARE = 0.06, NEAR = 30;
  let share = SHARE;
  const filters: SearchOpts[] = [
    { types: ['note'] },
    { type: 'note', afterDate: '2020-01-01' },
    { afterDate: '2020-01-01', beforeDate: '2024-01-01' },
    { afterDate: '2020-01-01', sourceId: 'default' },
  ];
  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    await seedVectorWalkFixture(engine);
    // A default HNSW build is random and now and then can't reach the query's nearest chunks (10 of 1,500 builds here), so
    // the walk can't match the exact scan. A denser graph always did (3,000 builds).
    await engine.executeRaw('DROP INDEX idx_chunks_embedding');
    await engine.executeRaw('CREATE INDEX idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops) WITH (m = 32, ef_construction = 256)');
    await engine.executeRaw(`UPDATE pages SET effective_date = '2019-06-01'::timestamptz + (id % 6) * interval '1 year'`);
    await engine.executeRaw('ANALYZE pages');
    (engine as unknown as { filterShare: () => Promise<number> }).filterShare = async () => share;
  }, 120_000);
  afterAll(async () => { await close?.(); });

  type Attempts = { runVectorAttempt: (forms: unknown, attempt: VectorPoolAttempt, ...rest: unknown[]) => Promise<Record<string, unknown>[]> };
  const search = async (opts: SearchOpts, cancel: (attempt: VectorPoolAttempt) => boolean = () => false) => {
    const kinds: string[] = [];
    let meta: VectorPoolMeta | undefined;
    const inner = engine as unknown as Attempts, original = inner.runVectorAttempt;
    inner.runVectorAttempt = function (forms, attempt, ...rest) {
      kinds.push(`${attempt.filteredWalk ? 'walk' : attempt.exact ? 'exact' : 'pool'} ${attempt.innerLimit}`);
      return cancel(attempt) ? Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })) : original.call(this, forms, attempt, ...rest);
    };
    try {
      const rows = await engine.searchVector(vec(11), { limit: LIMIT, embeddingColumn: column, onVectorPoolMeta: m => { meta = m; }, ...opts });
      return { rows, kinds, meta };
    } finally { inner.runVectorAttempt = original; }
  };
  const exact = async (opts: SearchOpts) => {
    const stmt = buildVectorSearchStatement({ dialect: 'postgres', embedding: vec(11), limit: LIMIT, offset: 0, opts: { limit: LIMIT, embeddingColumn: column, ...opts } });
    const bound = [...stmt.params]; bound[stmt.innerLimitIdx] = null;
    return (await engine.executeRaw<{ slug: string }>(stmt.exactSql, bound)).map(row => row.slug);
  };

  test('the walk alone answers, with the exact scan\'s pages', async () => {
    for (const filter of filters) for (const excludePrivate of [true, false]) {
      const opts = { ...filter, excludePrivate };
      const { rows, kinds, meta } = await search(opts);
      expect(kinds).toEqual([`walk ${NEAR}`, 'walk 100']);
      expect(meta).toBeUndefined();
      expect(rows.map(row => row.slug)).toEqual(await exact(opts));
    }
  }, 60_000);

  test('the index scan drops the chunks of pages outside the filter, so no distance is computed and no vector read for them', async () => {
    type Node = { 'Index Name'?: string; 'Actual Rows'?: number; 'Rows Removed by Filter'?: number; Plans?: Node[] };
    const nodes = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
    for (const filter of filters) {
      const stmt = buildVectorSearchStatement({ dialect: 'postgres', embedding: vec(11), limit: 2000, offset: 0, opts: { limit: 2000, embeddingColumn: column, excludePrivate: true, ...filter }, scope: { share: 1 }, filterShare: SHARE });
      const plan = await engine.transaction(async tx => {
        for (const [key, value] of Object.entries({ ...INDEX_WALK_SETTINGS, 'hnsw.ef_search': '1000', 'hnsw.iterative_scan': 'strict_order' })) await tx.executeRaw('SELECT set_config($1, $2, true)', [key, value]);
        const [row] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Node }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.filteredWalkSql!}`, [...stmt.params]);
        return nodes(row!['QUERY PLAN'][0]!.Plan);
      });
      const scan = plan.find(node => node['Index Name'] === 'idx_chunks_embedding')!;
      const [inside] = await engine.executeRaw<{ chunks: number }>(`SELECT count(*)::int AS chunks FROM content_chunks c JOIN pages p ON p.id = c.page_id
        WHERE ($1::text IS NULL OR p.type = $1) AND ($2::timestamptz IS NULL OR p.effective_date >= $2) AND ($3::timestamptz IS NULL OR p.effective_date < $3)`,
        [filter.type ?? filter.types?.[0] ?? null, filter.afterDate ?? null, filter.beforeDate ?? null]);
      expect(scan['Rows Removed by Filter']).toBeGreaterThan(0);
      expect(scan['Actual Rows']!).toBeLessThanOrEqual(inside!.chunks);
    }
  }, 60_000);

  test('no page outside the caller\'s sight or filter appears, from a full walk or one cut short', async () => {
    const pages = new Map((await engine.executeRaw<{ slug: string; type: string; source_id: string; year: number; hidden: boolean }>(`
      SELECT slug, type, source_id, extract(year FROM effective_date)::int AS year,
        deleted_at IS NOT NULL OR source_id = 'gone' OR frontmatter ? 'quarantine' OR COALESCE(frontmatter->>'visibility' = 'private', false) AS hidden FROM pages`)).map(page => [page.slug, page]));
    try { for (const kept of [SHARE, 0.02]) for (const cancel of [() => false, (attempt: VectorPoolAttempt) => !attempt.filteredWalk || attempt.innerLimit >= 100]) {
      share = kept;
      for (const limit of [5, 15]) for (const filter of filters) {
        const { rows } = await search({ ...filter, limit, excludePrivate: true }, cancel);
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          const page = pages.get(row.slug)!;
          expect([row.slug, page.hidden]).toEqual([row.slug, false]);
          if (filter.type || filter.types) expect(page.type).toBe('note');
          if (filter.afterDate) expect(page.year).toBeGreaterThanOrEqual(2020);
          if (filter.beforeDate) expect(page.year).toBeLessThan(2024);
          if (filter.sourceId) expect(page.source_id).toBe('default');
        }
      }
    } } finally { share = SHARE; }
  }, 60_000);

  test('a walk out of time answers with the nearest pages and says the answer is incomplete', async () => {
    const { rows, kinds, meta } = await search({ types: ['note'], excludePrivate: true }, attempt => !attempt.filteredWalk || attempt.innerLimit >= 100);
    expect(kinds.slice(0, 2)).toEqual([`walk ${NEAR}`, 'walk 100']);
    expect(rows.length).toBeGreaterThan(0);
    expect(meta).toMatchObject({ incomplete: true, underfilled: true, reason: 'deadline' });
  });

  test('a narrow filter keeps the joined statement, and a walk follows only when that ran out of time', async () => {
    const opts: SearchOpts = { types: ['atom'], excludePrivate: false };
    share = 0.02;
    try {
      const answered = await search(opts);
      expect(answered.kinds).toEqual(['pool 100']);
      expect(answered.rows.map(row => row.slug)).toEqual(await exact(opts));
      const late = await search(opts, attempt => !attempt.filteredWalk);
      expect(late.kinds.slice(0, 2)).toEqual(['pool 100', 'walk 10']);
      expect(late.kinds.slice(1).every(kind => kind.startsWith('walk '))).toBe(true);
      expect(late.rows.length).toBeGreaterThan(0);
      expect(late.meta).toMatchObject({ incomplete: true, reason: 'deadline' });
    } finally { share = SHARE; }
  });

  test('narrow dates score every chunk inside them, with the exact scan\'s pages, and a walk follows only when that ran out of time', async () => {
    share = 0.02;
    try {
      for (const filter of filters.filter(opts => opts.afterDate)) for (const excludePrivate of [true, false]) {
        const opts = { ...filter, excludePrivate };
        const { rows, kinds, meta } = await search(opts);
        expect(kinds).toEqual(['pool 100']);
        expect(meta?.incomplete).toBeFalsy();
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.map(row => row.slug)).toEqual(await exact(opts));
      }
      const late = await search({ ...filters[2]!, excludePrivate: true }, attempt => !attempt.filteredWalk);
      expect(late.kinds.slice(0, 2)).toEqual(['pool 100', 'walk 10']);
      expect(late.rows.length).toBeGreaterThan(0);
      expect(late.meta).toMatchObject({ incomplete: true, reason: 'deadline' });
    } finally { share = SHARE; }
  }, 60_000);

  test('a walk that does not fill its window is not trusted: the joined statement answers', async () => {
    const opts: SearchOpts = { types: ['atom'], excludePrivate: false };
    const { rows, kinds } = await search(opts);
    expect(kinds.slice(0, 3)).toEqual([`walk ${NEAR}`, 'walk 100', 'pool 100']);
    expect(rows.map(row => row.slug)).toEqual(await exact(opts));
  });

  test('the sample reads nothing on a small brain, and a large one\'s chunk shares', async () => {
    expect(await engine.executeRaw(FILTER_SAMPLE_SQL)).toEqual([]);
    const sample = await engine.executeRaw<FilterSampleRow>(FILTER_SAMPLE_SQL.replace(String(DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS), '1'));
    const [real] = await engine.executeRaw<{ share: number; chunks: number }>(`SELECT avg((p.type = 'note')::int)::float8 AS share, count(*)::int AS chunks FROM content_chunks c JOIN pages p ON p.id = c.page_id`);
    expect(sample.length).toBe(real!.chunks);
    expect(sampledFilterShare(sample, { types: ['note'] })).toBeCloseTo(real!.share, 6);
    expect(sampledFilterShare(sample, { types: ['note'], afterDate: '2020-01-01', sourceId: 'side' })).toBeLessThan(real!.share);
  });
});
