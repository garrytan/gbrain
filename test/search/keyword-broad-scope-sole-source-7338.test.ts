/**
 * gbrain#7338 / GST-6514: regressions in #11273's broad-scope probe on PGLite and Postgres:
 * 1. A database with an empty seeded 'default' source and one populated source (e.g. 'bench')
 *    failed `NOT EXISTS (SELECT 1 FROM sources ls WHERE ls.id <> $2)`, executing
 *    `broadScopeShareSql` (OFFSET 1000 heap Seq Scan on pages + 64 PK seeks) on every search.
 * 2. `buildKeywordPagesStatement` and `buildKeywordCountStatement` duplicated the full remote
 *    visibility clause (2x in pages, 3x in broad-scope count, 2x in unscoped count) and evaluated
 *    `broadScopeCheck` twice in pages, inflating cold query planning time by >2x on PGLite.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { buildKeywordCountStatement, buildKeywordPagesStatement } from '../../src/core/search/keyword-statement.ts';
import type { SearchOpts } from '../../src/core/types.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Subplan Name'?: string;
  'CTE Name'?: string;
  'Function Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
};

const flattenPlan = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flattenPlan)];

function referencedBinds(sql: string): number[] {
  return [...new Set([...sql.matchAll(/\$(\d+)(?!\d)/g)].map(m => Number(m[1])))].sort((a, b) => a - b);
}

describe('#7338: broadScopeCheck SQL shape and single-evaluation CTE', () => {
  test('buildKeywordPagesStatement hoists broadScopeCheck into one scope_check CTE and short-circuits arm 2 first', () => {
    const cases: Array<[string, SearchOpts]> = [
      ['sourceId', { sourceId: 'bench', excludePrivate: true }],
      ['sourceIds', { sourceIds: ['bench'], excludePrivate: true }],
      ['types', { types: ['note'], excludePrivate: true }],
      ['sourceId + types', { sourceId: 'bench', types: ['note'], excludePrivate: true }],
    ];
    for (const [label, opts] of cases) {
      const stmt = buildKeywordPagesStatement('budget review', opts, { limit: 10 })!;
      expect(stmt.sql, label).toContain('scope_check AS MATERIALIZED');
      expect((stmt.sql.match(/generate_series\(0, 63\)/g) ?? []).length, label).toBe(1);
      expect(stmt.sql, label).toContain('WHERE NOT (SELECT is_broad FROM scope_check) AND ');
      expect(referencedBinds(stmt.sql), label).toEqual(stmt.params.map((_, i) => i + 1));
    }
  });

  test('source-scoped sole-source check guards RLS/app.scopes and probes pages via ordered index lookup', () => {
    for (const opts of [
      { sourceId: 'bench', excludePrivate: true },
      { sourceIds: ['bench'], excludePrivate: true },
      { sourceId: 'bench', types: ['note'], excludePrivate: true },
    ] as SearchOpts[]) {
      const countStmt = buildKeywordCountStatement('budget', opts)!;
      if (opts.types) {
        expect(countStmt.sql).not.toContain('NOT EXISTS (SELECT 1 FROM pages pd WHERE pd.deleted_at IS NOT NULL)');
      } else {
        expect(countStmt.sql).toContain('NOT EXISTS (SELECT 1 FROM pages pd WHERE pd.deleted_at IS NOT NULL)');
      }
      expect(countStmt.sql).toContain('NOT EXISTS (SELECT 1 FROM sources ls');
      expect(countStmt.sql).toContain("pg_catalog.row_security_active('pages')");
      expect(countStmt.sql).toContain("current_setting('app.scopes', true)");
      expect(countStmt.sql).toContain('ORDER BY lps.source_id, lps.slug LIMIT 1');
      expect(referencedBinds(countStmt.sql)).toEqual(countStmt.params.map((_, i) => i + 1));
    }
  });

  test('count and broad-scope pages embed the remote visibility LATERAL probe exactly once', () => {
    const cases: Array<[string, SearchOpts]> = [
      ['unscoped', { excludePrivate: true, requireSafeChunks: true }],
      ['sourceId', { sourceId: 'bench', excludePrivate: true, requireSafeChunks: true }],
      ['sourceIds', { sourceIds: ['bench'], excludePrivate: true, requireSafeChunks: true }],
      ['types', { types: ['note'], excludePrivate: true, requireSafeChunks: true }],
      ['sourceId + types', { sourceId: 'bench', types: ['note'], excludePrivate: true, requireSafeChunks: true }],
    ];
    for (const [label, opts] of cases) {
      const countStmt = buildKeywordCountStatement('budget review', opts)!;
      expect((countStmt.sql.match(/gbrain_access_state_unreadable/g) ?? []).length, `count:${label}`).toBe(1);
      expect((countStmt.sql.match(/CROSS JOIN LATERAL/g) ?? []).length, `count-lateral:${label}`).toBe(opts.sourceId || opts.sourceIds || opts.types ? 2 : 1);
      const pagesStmt = buildKeywordPagesStatement('budget review', opts, { limit: 10 })!;
      expect((pagesStmt.sql.match(/gbrain_access_state_unreadable/g) ?? []).length, `pages:${label}`).toBe(1);
      expect((pagesStmt.sql.match(/CROSS JOIN LATERAL/g) ?? []).length, `pages-lateral:${label}`).toBe(opts.sourceId || opts.sourceIds || opts.types ? 2 : 1);
    }
  });
});

describe('#7338: PGLite broadScopeCheck execution plans and result parity', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();

    // Seeded 'default' source stays empty (0 pages); all 1,200 pages live in 'bench'.
    await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('bench', 'Bench', false) ON CONFLICT (id) DO NOTHING");
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'bench/p-' || i, 'bench', CASE WHEN i <= 1050 THEN 'note' ELSE 'meeting' END, 'Bench ' || i, 'x',
        '00000000-0000-4000-8000-000000000001'::uuid,
        '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, 1200) i`);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, 0,
        CASE
          WHEN p.slug = 'bench/p-42' THEN 'cobaltquartz unique bench needle alpha'
          WHEN p.id % 5 = 0 THEN 'commonbench shared report ' || p.slug
          ELSE 'filler unrelated content ' || p.slug
        END,
        'compiled_truth'
      FROM pages p WHERE p.source_id = 'bench'`);
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');
    await engine.executeRaw('ANALYZE sources');
  }, 180_000);

  afterAll(async () => {
    await engine?.disconnect();
  });

  async function explainExecuted(sql: string, params: unknown[]): Promise<PlanNode[]> {
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    return flattenPlan(row!['QUERY PLAN'][0]!.Plan).filter(n => (n['Actual Loops'] ?? 0) > 0);
  }

  test('sole populated non-default source skips OFFSET 1000 Seq Scan and 64-point PK sampling on PGLite', async () => {
    const remoteOpts: SearchOpts = { sourceId: 'bench', excludePrivate: true, requireSafeChunks: true };
    const countStmt = buildKeywordCountStatement('zqmissingtoken', remoteOpts)!;
    const countExec = await explainExecuted(countStmt.sql, countStmt.params);
    expect(countExec.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'pages')).toBe(false);
    expect(countExec.some(n => n['Function Name'] === 'generate_series')).toBe(false);
    expect(countExec.some(n => n['Index Name'] === 'pages_deleted_at_purge_idx')).toBe(true);
    expect(countExec.some(n => n['Index Name'] === 'pages_source_slug_key')).toBe(true);
    expect(countExec.some(n => n['Subplan Name'] === 'CTE sample_chunks')).toBe(true);
    expect(countExec.some(n => n['Index Name'] === 'idx_chunks_page')).toBe(false);

    const pagesStmt = buildKeywordPagesStatement('zqmissingtoken', remoteOpts, { limit: 6, offset: 0 })!;
    const pagesExec = await explainExecuted(pagesStmt.sql, pagesStmt.params);
    expect(pagesExec.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'pages')).toBe(false);
    expect(pagesExec.some(n => n['Function Name'] === 'generate_series')).toBe(false);
    expect(pagesExec.some(n => n['Index Name'] === 'pages_source_slug_key')).toBe(true);
    expect(pagesExec.some(n => n['Subplan Name'] === 'CTE scope_check')).toBe(true);
    expect(pagesExec.some(n => n['Index Name'] === 'idx_chunks_page')).toBe(false);

    // Exact results on both hit and miss queries (single sourceId, sourceIds, and sourceId + types).
    expect(await engine.countKeywordPages('zqmissingtoken', remoteOpts)).toBe(0);
    expect(await engine.countKeywordPages('cobaltquartz', remoteOpts)).toBe(1);
    expect(await engine.countKeywordPages('cobaltquartz', { sourceIds: ['bench'], excludePrivate: true, requireSafeChunks: true })).toBe(1);
    expect(await engine.countKeywordPages('cobaltquartz', { sourceId: 'bench', types: ['note'], excludePrivate: true, requireSafeChunks: true })).toBe(1);
    const hits = await engine.searchKeywordPages('cobaltquartz', remoteOpts, { limit: 6, offset: 0 });
    expect(hits.map(r => r.slug)).toEqual(['bench/p-42']);

    // Same-source bulk soft deletion: tombstones retain chunks for 72h, so solePopulatedSource must fail closed via pages_deleted_at_purge_idx and keep both count and pages on the bounded narrow path.
    await engine.executeRaw("UPDATE pages SET deleted_at = NOW() WHERE source_id = 'bench' AND slug NOT IN ('bench/p-5', 'bench/p-10', 'bench/p-15')");
    await engine.executeRaw('ANALYZE pages');
    try {
      const tombCountStmt = buildKeywordCountStatement('commonbench', remoteOpts)!;
      const tombCountExec = await explainExecuted(tombCountStmt.sql, tombCountStmt.params);
      expect(tombCountExec.some(n => n['Subplan Name'] === 'CTE sample_chunks')).toBe(false);
      const tombCountChunks = tombCountExec
        .filter(n => n['Relation Name'] === 'content_chunks')
        .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
      expect(tombCountChunks).toBeLessThan(20);
      expect(await engine.countKeywordPages('commonbench', remoteOpts)).toBe(3);

      const tombPagesStmt = buildKeywordPagesStatement('commonbench', remoteOpts, { limit: 6, offset: 0 })!;
      const tombPagesExec = await explainExecuted(tombPagesStmt.sql, tombPagesStmt.params);
      expect(tombPagesExec.some(n => n['Subplan Name'] === 'CTE scope_check')).toBe(true);
      const tombPagesChunks = tombPagesExec
        .filter(n => n['Relation Name'] === 'content_chunks')
        .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
      expect(tombPagesChunks).toBeLessThan(20);
      expect((await engine.searchKeywordPages('commonbench', remoteOpts, { limit: 10, offset: 0 })).map(r => r.slug).sort()).toEqual(['bench/p-10', 'bench/p-15', 'bench/p-5']);
    } finally {
      await engine.executeRaw("UPDATE pages SET deleted_at = NULL WHERE source_id = 'bench'");
      await engine.executeRaw("UPDATE pages SET text_projection_revision = knowledge_revision WHERE source_id = 'bench'");
      await engine.executeRaw("DELETE FROM needs_rederive WHERE derived_table = 'pages'");
      await engine.executeRaw('ANALYZE pages');
    }
  });

  test('multi-source brain evaluates broadScopeShareSql exactly once in pagesStatement and keeps tiny/soft-deleted sources safe', async () => {
    try {
      await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('side', 'Side', false) ON CONFLICT (id) DO NOTHING");
      await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
        SELECT 'side/p-' || i, 'side', 'note', 'Side ' || i, 'x',
          '00000000-0000-4000-8000-000000000001'::uuid,
          '00000000-0000-4000-8000-000000000001'::uuid, 4
        FROM generate_series(1, 3) i`);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
        SELECT p.id, 0, 'commonbench sideneedle ' || p.slug, 'compiled_truth'
        FROM pages p WHERE p.source_id = 'side'`);
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE content_chunks');
      await engine.executeRaw('ANALYZE sources');

      // Dominant source: broadScopeShareSql runs once (not twice) in buildKeywordPagesStatement.
      const domStmt = buildKeywordPagesStatement('commonbench', { sourceId: 'bench', excludePrivate: true, requireSafeChunks: true }, { limit: 6, offset: 0 })!;
      const domExec = await explainExecuted(domStmt.sql, domStmt.params);
      const gsRuns = domExec.filter(n => n['Function Name'] === 'generate_series').reduce((s, n) => s + (n['Actual Loops'] ?? 0), 0);
      expect(gsRuns).toBe(1);
      expect(domExec.some(n => n['Subplan Name'] === 'CTE scope_check')).toBe(true);
      expect(domExec.some(n => n['Index Name'] === 'idx_chunks_page')).toBe(false);

      // Selective small source: broadScopeCheck is false, chunk-driven arm stays unexecuted (content_chunks scans stay tiny).
      const sideOpts: SearchOpts = { sourceId: 'side', excludePrivate: true, requireSafeChunks: true };
      const sideStmt = buildKeywordPagesStatement('commonbench', sideOpts, { limit: 6, offset: 0 })!;
      const sideExec = await explainExecuted(sideStmt.sql, sideStmt.params);
      const sideChunks = sideExec
        .filter(n => n['Relation Name'] === 'content_chunks')
        .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
      expect(sideChunks).toBeLessThan(20);
      expect(await engine.countKeywordPages('commonbench', sideOpts)).toBe(3);
      expect((await engine.searchKeywordPages('commonbench', sideOpts, { limit: 10, offset: 0 })).map(r => r.slug).sort()).toEqual(['side/p-1', 'side/p-2', 'side/p-3']);

      // Soft-deleted dominant source still retains rows in pages/content_chunks: querying 'side' must NOT skip broadScopeShareSql and scan soft-deleted chunks.
      await engine.executeRaw("UPDATE pages SET deleted_at = NOW() WHERE source_id = 'bench'");
      const sideCountAfterDelete = buildKeywordCountStatement('commonbench', sideOpts)!;
      const sideDelExec = await explainExecuted(sideCountAfterDelete.sql, sideCountAfterDelete.params);
      expect(sideDelExec.some(n => n['Subplan Name'] === 'CTE sample_chunks')).toBe(false);
      const delChunks = sideDelExec
        .filter(n => n['Relation Name'] === 'content_chunks')
        .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
      expect(delChunks).toBeLessThan(20);
      expect(await engine.countKeywordPages('commonbench', sideOpts)).toBe(3);
    } finally {
      await engine.executeRaw("UPDATE pages SET deleted_at = NULL WHERE source_id = 'bench'");
      await engine.executeRaw("UPDATE pages SET text_projection_revision = knowledge_revision WHERE source_id = 'bench'");
      await engine.executeRaw("DELETE FROM needs_rederive WHERE derived_table = 'pages'");
      await engine.executeRaw("DELETE FROM pages WHERE source_id = 'side'");
      await engine.executeRaw("DELETE FROM sources WHERE id = 'side'");
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE content_chunks');
      await engine.executeRaw('ANALYZE sources');
    }
  });

  test('body_generation filtering and non-positive source boosts match across broad and narrow scopes', async () => {
    try {
      // Seed an independent narrow source so this test runs standalone in any order.
      await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('side-gen', 'Side Gen', false) ON CONFLICT (id) DO NOTHING");
      // Stage one future-only page (must be invisible) and one mixed page (future + live chunk, must count once) in both broad ('bench') and narrow ('side-gen') sources.
      await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version, body_generation)
        VALUES
          ('bench/gen-future', 'bench', 'note', 'Future Bench', 'x', '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4, 1),
          ('bench/gen-mixed', 'bench', 'note', 'Mixed Bench', 'x', '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4, 1),
          ('side-gen/gen-future', 'side-gen', 'note', 'Future Side', 'x', '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4, 1),
          ('side-gen/gen-mixed', 'side-gen', 'note', 'Mixed Side', 'x', '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4, 1)`);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, body_generation)
        SELECT id, 0, 'genboundarytoken7338', 'compiled_truth', 5 FROM pages WHERE slug IN ('bench/gen-future', 'side-gen/gen-future')
        UNION ALL
        SELECT id, 0, 'genboundarytoken7338', 'compiled_truth', 5 FROM pages WHERE slug IN ('bench/gen-mixed', 'side-gen/gen-mixed')
        UNION ALL
        SELECT id, 1, 'genboundarytoken7338', 'compiled_truth', 1 FROM pages WHERE slug IN ('bench/gen-mixed', 'side-gen/gen-mixed')`);

      for (const [sourceId, expectedSlug] of [['bench', 'bench/gen-mixed'], ['side-gen', 'side-gen/gen-mixed']] as const) {
        const baseOpts: SearchOpts = { sourceId, excludePrivate: true, requireSafeChunks: true };
        expect(await engine.countKeywordPages('genboundarytoken7338', baseOpts)).toBe(1);
        expect((await engine.searchKeywordPages('genboundarytoken7338', baseOpts, { limit: 10, offset: 0 })).map(r => r.slug)).toEqual([expectedSlug]);

        // Zero boost exercises the !allPositiveBoosts branch in pagesStatement.
        const zeroBoostOpts: SearchOpts = { ...baseOpts, source_boosts: { 'bench/': 0, 'side-gen/': 0 } };
        expect((await engine.searchKeywordPages('genboundarytoken7338', zeroBoostOpts, { limit: 10, offset: 0 })).map(r => r.slug)).toEqual([expectedSlug]);
      }
      expect(await engine.countKeywordPages('genboundarytoken7338', { excludePrivate: true, requireSafeChunks: true })).toBe(2);

      // Exercise the overflow_joined arm directly with a low sample cap (2 chunks) across 3 distinct pages:
      // Page A (live in sample -> must not double-count), Page B (future gen=5 in sample + live gen=1 in overflow -> must rescue once),
      // and Page C (only in overflow -> must count once).
      await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version, body_generation)
        VALUES
          ('bench/ov-a', 'bench', 'note', 'OV A', 'x', '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4, 1),
          ('bench/ov-b', 'bench', 'note', 'OV B', 'x', '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4, 1),
          ('bench/ov-c', 'bench', 'note', 'OV C', 'x', '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4, 1)`);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, body_generation)
        SELECT id, 0, 'overflowdedup7338', 'compiled_truth', 1 FROM pages WHERE slug = 'bench/ov-a'
        UNION ALL
        SELECT id, 0, 'overflowdedup7338', 'compiled_truth', 5 FROM pages WHERE slug = 'bench/ov-b'
        UNION ALL
        SELECT id, 1, 'overflowdedup7338', 'compiled_truth', 1 FROM pages WHERE slug = 'bench/ov-b'
        UNION ALL
        SELECT id, 0, 'overflowdedup7338', 'compiled_truth', 1 FROM pages WHERE slug = 'bench/ov-c'`);
      for (const opts of [
        { excludePrivate: true, requireSafeChunks: true },
        { sourceId: 'bench', excludePrivate: true, requireSafeChunks: true },
      ] as SearchOpts[]) {
        const stmt = buildKeywordCountStatement('overflowdedup7338', opts)!;
        expect(stmt.sql).toContain('60000');
        const [row] = await engine.executeRaw<{ n: number }>(stmt.sql.replaceAll('60000', '2'), stmt.params);
        expect(Number(row?.n)).toBe(3);
      }
    } finally {
      await engine.executeRaw("DELETE FROM pages WHERE source_id = 'side-gen' OR slug IN ('bench/gen-future', 'bench/gen-mixed', 'bench/ov-a', 'bench/ov-b', 'bench/ov-c')");
      await engine.executeRaw("DELETE FROM sources WHERE id = 'side-gen'");
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE content_chunks');
      await engine.executeRaw('ANALYZE sources');
    }
  });

  test('one tombstone preserves live type-share broad path and narrow multi-chunk pagesStatement collapses per page and generation', async () => {
    try {
      // (a) Single tombstone in sole populated source must NOT defeat sourceId+types broad typeBroad (>1000 live notes).
      await engine.executeRaw("UPDATE pages SET deleted_at = NOW() WHERE slug = 'bench/p-1'");
      await engine.executeRaw('ANALYZE pages');
      const oneTombOpts: SearchOpts = { sourceId: 'bench', types: ['note'], excludePrivate: true, requireSafeChunks: true };
      const oneTombCountStmt = buildKeywordCountStatement('commonbench', oneTombOpts)!;
      const oneTombCountExec = await explainExecuted(oneTombCountStmt.sql, oneTombCountStmt.params);
      expect(oneTombCountExec.some(n => n['Subplan Name'] === 'CTE sample_chunks')).toBe(true);
      expect(await engine.countKeywordPages('cobaltquartz', oneTombOpts)).toBe(1);

      // (b) True narrow multi-chunk scope: 5 pages x 20 matching chunks (= 100 chunks) + 1 future-gen chunk on page 1.
      // Positive-boost narrow pagesStatement must collapse candidates per (page_id, body_generation) before CROSS JOIN LATERAL
      // so visibility page lookups scale with distinct (page_id, body_generation) pairs, never total matching chunks (100).
      await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('side-multi', 'Side Multi', false) ON CONFLICT (id) DO NOTHING");
      await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version, body_generation)
        SELECT 'side-multi/p-' || i, 'side-multi', 'note', 'Multi ' || i, 'x',
          '00000000-0000-4000-8000-000000000001'::uuid,
          '00000000-0000-4000-8000-000000000001'::uuid, 4, 1
        FROM generate_series(1, 5) i`);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, body_generation)
        SELECT p.id, c, 'narrowmultichunk7338 ' || repeat('narrowmultichunk7338 ', c % 3) || p.slug, 'compiled_truth', 1
        FROM pages p CROSS JOIN generate_series(0, 19) c WHERE p.source_id = 'side-multi'`);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, body_generation)
        SELECT p.id, 99, 'narrowmultichunk7338 narrowmultichunk7338 narrowmultichunk7338 future', 'compiled_truth', 5
        FROM pages p WHERE p.slug = 'side-multi/p-1'`);
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE content_chunks');
      await engine.executeRaw('ANALYZE sources');

      const narrowOpts: SearchOpts = { sourceId: 'side-multi', excludePrivate: true, requireSafeChunks: true };
      const narrowPagesStmt = buildKeywordPagesStatement('narrowmultichunk7338', narrowOpts, { limit: 3, offset: 0 })!;
      const narrowExec = await explainExecuted(narrowPagesStmt.sql, narrowPagesStmt.params);
      const pagesIndexLookups = narrowExec
        .filter(n => n['Relation Name'] === 'pages' && n['Node Type'].includes('Index'))
        .reduce((sum, n) => sum + (n['Actual Loops'] ?? 0), 0);
      // 5 live pages + 1 future-gen pair = 6 distinct (page_id, body_generation) rows, plus <= 3 final output reads; far below 101 raw chunks.
      expect(pagesIndexLookups).toBeLessThanOrEqual(20);

      const all = await engine.searchKeywordPages('narrowmultichunk7338', narrowOpts, { limit: 10, offset: 0 });
      const p1 = await engine.searchKeywordPages('narrowmultichunk7338', narrowOpts, { limit: 3, offset: 0 });
      const last = p1[p1.length - 1]!;
      const p2 = await engine.searchKeywordPages('narrowmultichunk7338', narrowOpts, { limit: 3, after: { score: last.score, page_id: last.page_id } });
      expect([...p1, ...p2].map(r => [r.slug, r.chunk_id, r.score])).toEqual(all.map(r => [r.slug, r.chunk_id, r.score]));
      expect(all.length).toBe(5);
      // Winning chunk on every page must be one of the higher-TF live gen-1 chunks (c % 3 === 2), never future gen-5 (chunk_index 99).
      for (const row of all) {
        expect(row.chunk_text).not.toContain('future');
        expect((row.chunk_text.match(/narrowmultichunk7338/g) ?? []).length).toBe(3);
      }
      expect(await engine.countKeywordPages('narrowmultichunk7338', narrowOpts)).toBe(5);
    } finally {
      await engine.executeRaw("UPDATE pages SET deleted_at = NULL WHERE slug = 'bench/p-1'");
      await engine.executeRaw("UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = 'bench/p-1'");
      await engine.executeRaw("DELETE FROM needs_rederive WHERE derived_table = 'pages'");
      await engine.executeRaw("DELETE FROM pages WHERE source_id = 'side-multi'");
      await engine.executeRaw("DELETE FROM sources WHERE id = 'side-multi'");
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE content_chunks');
      await engine.executeRaw('ANALYZE sources');
    }
  });
});
