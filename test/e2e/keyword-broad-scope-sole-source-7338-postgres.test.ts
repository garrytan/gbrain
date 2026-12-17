/**
 * gbrain#7338 / GST-6514 on real Postgres:
 * 1. A sole populated non-default source (with empty seeded 'default' source) short-circuits
 *    `broadScopeCheck` via `pages_source_slug_key` without executing `generate_series(0, 63)`.
 * 2. Multi-source `buildKeywordPagesStatement` executes `broadScopeCheck` exactly once via the
 *    materialized `scope_check` CTE (never twice across UNION ALL arms).
 * 3. Under RLS (`row_security_active('pages')`) or scoped `app.scopes`, `soleLiveSource` stays
 *    fail-closed and never bypasses `broadScopeShareSql` using RLS-filtered `pages` rows.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { buildKeywordCountStatement, buildKeywordPagesStatement } from '../../src/core/search/keyword-statement.ts';
import type { SearchOpts } from '../../src/core/types.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Function Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
};

const flattenPlan = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flattenPlan)];

describe('Postgres broadScopeCheck sole-source short-circuit, single-eval CTE, and RLS fail-closed (#7338)', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const dbUrl = requirePostgresTestDatabase();
    ({ engine, close } = await isolatedPersistencePostgres(dbUrl));

    // Keep seeded 'default' source empty (0 pages); populate 'bench' with 1,200 pages.
    await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('bench', 'Bench', false) ON CONFLICT (id) DO NOTHING");
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'bench/p-' || i, 'bench', 'note', 'Bench ' || i, 'x',
        '00000000-0000-4000-8000-000000000001'::uuid,
        '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, 1200) i`);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, 0,
        CASE
          WHEN p.slug = 'bench/p-42' THEN 'cobaltquartz unique bench needle alpha'
          WHEN p.id % 2 = 0 THEN 'broadbench common term ' || p.slug
          ELSE 'othercontent unrelated ' || p.slug
        END,
        'compiled_truth'
      FROM pages p WHERE p.source_id = 'bench'`);
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');
    await engine.executeRaw('ANALYZE sources');
  }, 180_000);

  afterAll(async () => {
    await close?.();
  });

  async function explainExecuted(sql: string, params: unknown[], extraSetup?: (tx: PostgresEngine) => Promise<void>): Promise<PlanNode[]> {
    const [row] = await engine.transaction(async tx => {
      await tx.executeRaw("SET LOCAL jit = off");
      await tx.executeRaw("SET LOCAL work_mem = '32MB'");
      await tx.executeRaw("SET LOCAL enable_seqscan = off");
      if (extraSetup) await extraSetup(tx as unknown as PostgresEngine);
      return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    });
    return flattenPlan(row!['QUERY PLAN'][0]!.Plan).filter(n => (n['Actual Loops'] ?? 0) > 0);
  }

  test('sole populated non-default source short-circuits via pages_source_slug_key without running generate_series', async () => {
    const opts: SearchOpts = { sourceId: 'bench', excludePrivate: true, requireSafeChunks: true };
    const countStmt = buildKeywordCountStatement('broadbench', opts)!;
    const countExec = await explainExecuted(countStmt.sql, countStmt.params);
    expect(countExec.some(n => n['Index Name'] === 'pages_source_slug_key')).toBe(true);
    expect(countExec.some(n => n['Function Name'] === 'generate_series')).toBe(false);
    expect(countExec.some(n => n['Index Name'] === 'idx_chunks_search_vector')).toBe(true);
    expect(countExec.some(n => n['Index Name'] === 'idx_chunks_page')).toBe(false);

    const pagesStmt = buildKeywordPagesStatement('broadbench', opts, { limit: 6, offset: 0 })!;
    const pagesExec = await explainExecuted(pagesStmt.sql, pagesStmt.params);
    expect(pagesExec.some(n => n['Index Name'] === 'pages_source_slug_key')).toBe(true);
    expect(pagesExec.some(n => n['Function Name'] === 'generate_series')).toBe(false);
    expect(pagesExec.some(n => n['Index Name'] === 'idx_chunks_search_vector')).toBe(true);
    expect(pagesExec.some(n => n['Index Name'] === 'idx_chunks_page')).toBe(false);

    // Single visibility LATERAL probe across count and pages prevents planning-time duplication.
    expect((countStmt.sql.match(/gbrain_access_state_unreadable/g) ?? []).length).toBe(1);
    expect((pagesStmt.sql.match(/gbrain_access_state_unreadable/g) ?? []).length).toBe(1);

    expect(await engine.countKeywordPages('cobaltquartz', opts)).toBe(1);
    expect((await engine.searchKeywordPages('cobaltquartz', opts, { limit: 6, offset: 0 })).map(r => r.slug)).toEqual(['bench/p-42']);
  }, 60_000);

  test('multi-source pagesStatement evaluates broadScopeCheck once and RLS / app.scopes stays fail-closed for tiny scopes', async () => {
    try {
      await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('tiny-live', 'Tiny Live', false) ON CONFLICT (id) DO NOTHING");
      await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
        SELECT 'tiny/p-' || i, 'tiny-live', 'note', 'Tiny ' || i, 'x',
          '00000000-0000-4000-8000-000000000001'::uuid,
          '00000000-0000-4000-8000-000000000001'::uuid, 4
        FROM generate_series(1, 3) i`);
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
        SELECT p.id, 0, 'broadbench tiny needle ' || p.slug, 'compiled_truth'
        FROM pages p WHERE p.source_id = 'tiny-live'`);
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE content_chunks');
      await engine.executeRaw('ANALYZE sources');

      // Multi-source dominant source: generate_series runs once, not twice.
      const domPages = buildKeywordPagesStatement('broadbench', { sourceId: 'bench', excludePrivate: true, requireSafeChunks: true }, { limit: 6, offset: 0 })!;
      const domExec = await explainExecuted(domPages.sql, domPages.params);
      const gsRuns = domExec.filter(n => n['Function Name'] === 'generate_series').reduce((s, n) => s + (n['Actual Loops'] ?? 0), 0);
      expect(gsRuns).toBe(1);
      expect(domExec.some(n => n['Index Name'] === 'idx_chunks_search_vector')).toBe(true);

      // Narrow app.scopes fails closed: pages_source_slug_key short-circuit does NOT fire, broadScopeShareSql runs for 'bench', and 'tiny-live' stays on pageJoin.
      const benchCount = buildKeywordCountStatement('broadbench', { sourceId: 'bench', excludePrivate: true, requireSafeChunks: true })!;
      const rlsBenchExec = await explainExecuted(benchCount.sql, benchCount.params, async tx => {
        await tx.executeRaw("SELECT set_config('app.scopes', 'bench', true)");
      });
      expect(rlsBenchExec.some(n => n['Index Name'] === 'pages_source_slug_key')).toBe(false);
      expect(rlsBenchExec.some(n => n['Function Name'] === 'generate_series')).toBe(true);

      const tinyCount = buildKeywordCountStatement('broadbench', { sourceId: 'tiny-live', excludePrivate: true, requireSafeChunks: true })!;
      const rlsTinyExec = await explainExecuted(tinyCount.sql, tinyCount.params, async tx => {
        await tx.executeRaw("SELECT set_config('app.scopes', 'tiny-live', true)");
      });
      expect(rlsTinyExec.some(n => n['Index Name'] === 'pages_source_slug_key')).toBe(false);
      expect(rlsTinyExec.some(n => n['Index Name'] === 'idx_chunks_search_vector')).toBe(false);
      const tinyChunkRows = rlsTinyExec
        .filter(n => n['Relation Name'] === 'content_chunks')
        .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
      expect(tinyChunkRows).toBeLessThan(100);

      // Non-superuser role with custom RLS on pages (app.scopes unset): row_security_active('pages') forces fail-closed even when hidden sources are invisible to the role.
      const [{ s: schemaName }] = await engine.executeRaw<{ s: string }>('SELECT current_schema() AS s');
      const role = `gbrain_rls_7338_${Date.now().toString(36)}`;
      let rlsTables: string[] = [];
      let roleCreated = false;
      try {
        await engine.executeRaw(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
        roleCreated = true;
        await engine.executeRaw(`GRANT USAGE ON SCHEMA "${schemaName}" TO "${role}"`);
        await engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA "${schemaName}" TO "${role}"`);
        await engine.executeRaw(`CREATE POLICY "${role}_pages" ON pages FOR SELECT TO "${role}" USING (source_id = 'tiny-live')`);
        await engine.executeRaw('ALTER TABLE pages ENABLE ROW LEVEL SECURITY');
        rlsTables = (await engine.executeRaw<{ t: string }>(
          "SELECT tablename AS t FROM pg_tables WHERE schemaname = current_schema() AND rowsecurity AND tablename <> 'pages'",
        )).map(r => r.t);
        for (const t of rlsTables) {
          await engine.executeRaw(`CREATE POLICY "${role}_open" ON "${t}" FOR SELECT TO "${role}" USING (true)`);
        }
        const customRlsExec = await explainExecuted(tinyCount.sql, tinyCount.params, async tx => {
          await tx.executeRaw(`SET LOCAL ROLE "${role}"`);
        });
        expect(customRlsExec.some(n => n['Index Name'] === 'pages_source_slug_key')).toBe(false);
        expect(customRlsExec.some(n => n['Index Name'] === 'idx_chunks_search_vector')).toBe(false);
        const customRlsChunks = customRlsExec
          .filter(n => n['Relation Name'] === 'content_chunks')
          .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
        expect(customRlsChunks).toBeLessThan(100);
      } finally {
        await engine.executeRaw('ALTER TABLE pages DISABLE ROW LEVEL SECURITY');
        await engine.executeRaw(`DROP POLICY IF EXISTS "${role}_pages" ON pages`);
        for (const t of rlsTables) {
          await engine.executeRaw(`DROP POLICY IF EXISTS "${role}_open" ON "${t}"`);
        }
        if (roleCreated) {
          await engine.executeRaw(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA "${schemaName}" FROM "${role}"`);
          await engine.executeRaw(`REVOKE USAGE ON SCHEMA "${schemaName}" FROM "${role}"`);
          await engine.executeRaw(`DROP ROLE IF EXISTS "${role}"`);
        }
      }
    } finally {
      await engine.executeRaw("DELETE FROM pages WHERE source_id = 'tiny-live'");
      await engine.executeRaw("DELETE FROM sources WHERE id = 'tiny-live'");
      await engine.executeRaw('ANALYZE pages');
      await engine.executeRaw('ANALYZE content_chunks');
      await engine.executeRaw('ANALYZE sources');
    }
  }, 60_000);
});
