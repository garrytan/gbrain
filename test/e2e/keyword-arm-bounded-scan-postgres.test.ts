/**
 * The bounded keyword arm stops reading at its bound (#7082). searchKeyword
 * ranks at most KEYWORD_RANK_CANDIDATES matching chunks, so a term that
 * matches more must not read every match first. For a remote caller the
 * private-visibility subplans priced the page join so high that the planner
 * hashed the whole full-text match before the bound applied, and a term in
 * most chunks of a large brain timed out; the hybrid search then answered
 * from vectors alone and skipped the keyword arm for 10 minutes. With no
 * page filter the candidates now stream from the chunk match, each probing
 * its page, and the scan ends at the bound.
 *
 * The fixture holds 1.6x the bound in matching chunks. The proof reads the
 * executed plan: rows read from content_chunks by the match, summed over
 * every scan node and loop, minus the ranked rows read for display.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { KEYWORD_RANK_CANDIDATES } from '../../src/core/search/keyword-chunk-match.ts';
import { USE_CHUNK_FTS_KEY } from '../../src/core/search/chunk-fts-config.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';

const PAGES = 10_000;
const CHUNKS_PER_PAGE = 8;
const LIMIT = 10;

describe('bounded keyword arm (postgres)', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'bulk/p-' || i, 'default', 'note', 'p' || i, 'x', '00000000-0000-4000-8000-000000000001'::uuid,
        '00000000-0000-4000-8000-000000000001'::uuid, 4 FROM generate_series(1, ${PAGES}) i`);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, c,
        CASE WHEN p.slug = 'bulk/p-10000' AND c = 0 THEN 'tenvarol zorbexunique planning review ' || p.id || '-' || c
             ELSE 'tenvarol planning review ' || p.id || '-' || c END,
        'compiled_truth'
      FROM pages p CROSS JOIN generate_series(0, ${CHUNKS_PER_PAGE - 1}) c
      WHERE p.slug LIKE 'bulk/p-%'`);
    await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason)
      SELECT 'pages', (900000 + i)::text, 'default', 'bench' FROM generate_series(1, 50) i`);
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');
    await engine.executeRaw('ANALYZE chunk_fts');
    await engine.executeRaw('ANALYZE needs_rederive');
  }, 600_000);

  afterAll(async () => { await close?.(); });

  async function capturedKeywordStatement(
    query: string,
    opts: { excludePrivate: boolean; orFallback?: boolean },
  ): Promise<{ sql: string; params: unknown[]; settings: Record<string, string>; rows: number; incomplete: boolean }> {
    const target = engine as unknown as Record<string, any>;
    const original = target.withScopedReadTransaction;
    let captured: { sql: string; params: unknown[]; settings: Record<string, string> } | undefined;
    target.withScopedReadTransaction = function (ids: unknown, id: unknown, callback: (tx: any) => unknown, txOpts: any) {
      return original.call(this, ids, id, (tx: any) => callback(new Proxy(tx, {
        get(t, prop, receiver) {
          if (prop !== 'unsafe') return Reflect.get(t, prop, receiver);
          return (sql: string, params: unknown[]) => {
            if (sql.includes('WITH ranked_chunks AS')) captured = { sql, params, settings: txOpts?.settings ?? {} };
            return t.unsafe(sql, params);
          };
        },
      })), txOpts);
    };
    let incomplete = false;
    try {
      const rows = await engine.searchKeyword(query, { limit: LIMIT, ...opts, onKeywordIncomplete: () => { incomplete = true; } });
      return { ...captured!, rows: rows.length, incomplete };
    } finally {
      target.withScopedReadTransaction = original;
    }
  }

  type Node = {
    'Node Type': string;
    'Relation Name'?: string;
    'Index Name'?: string;
    'Join Type'?: string;
    'Actual Rows'?: number;
    'Actual Loops'?: number;
    'Rows Removed by Join Filter'?: number;
    Plans?: Node[];
  };
  const nodes = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

  for (const excludePrivate of [true, false]) {
    test(`${excludePrivate ? 'remote' : 'owner-scope'} keyword arm reads at most the bound of matching chunks via GIN`, async () => {
      for (const mode of ['on', 'off'] as const) {
        await engine.setConfig(USE_CHUNK_FTS_KEY, mode);
        try {
          const { sql, params, settings, rows, incomplete } = await capturedKeywordStatement('tenvarol', { excludePrivate });
          expect(rows).toBe(LIMIT);
          expect(incomplete).toBe(true);
          expect(settings.enable_seqscan).toBe('off');
          const [row] = await engine.transaction(async (tx) => {
            await tx.executeRaw(`SET LOCAL work_mem = '32MB'`);
            await tx.executeRaw(`SET LOCAL enable_seqscan = off`);
            return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Node }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
          });
          const planNodes = nodes(row!['QUERY PLAN'][0]!.Plan);
          const targetRel = mode === 'on' ? 'chunk_fts' : 'content_chunks';
          const targetIdx = mode === 'on' ? 'idx_chunk_fts_l8b' : 'idx_chunks_search_vector';
          const read = planNodes
            .filter(node => node['Relation Name'] === targetRel)
            .reduce((sum, node) => sum + (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 1), 0);
          expect(PAGES * CHUNKS_PER_PAGE).toBeGreaterThan(KEYWORD_RANK_CANDIDATES * 1.5);
          expect(read - (mode === 'off' ? LIMIT * 3 : 0)).toBeLessThanOrEqual(KEYWORD_RANK_CANDIDATES * 1.05);
          expect(planNodes.some(node => node['Index Name'] === targetIdx)).toBe(true);
          // needs_rederive anti-check must never degrade to a quadratic join-filter scan across every matched row
          const quadraticRederive = planNodes.filter(
            node => node['Node Type'] === 'Nested Loop' && node['Join Type'] === 'Anti'
              && (node['Rows Removed by Join Filter'] ?? 0) * (node['Actual Loops'] ?? 1) > 1000
              && nodes(node).some(child => child['Relation Name'] === 'needs_rederive'),
          );
          expect(quadraticRederive).toEqual([]);
        } finally {
          await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
        }
      }
    }, 120_000);
  }

  test("owner-scope OR fallback reads at most the bound of matching chunks via GIN", async () => {
    for (const mode of ['on', 'off'] as const) {
      await engine.setConfig(USE_CHUNK_FTS_KEY, mode);
      try {
        const { sql, params, settings, rows, incomplete } = await capturedKeywordStatement('tenvarol zzzmissingterm', { excludePrivate: false, orFallback: true });
        expect(rows).toBe(LIMIT);
        expect(incomplete).toBe(true);
        expect(settings.enable_seqscan).toBe('off');
        const [row] = await engine.transaction(async (tx) => {
          await tx.executeRaw(`SET LOCAL work_mem = '32MB'`);
          await tx.executeRaw(`SET LOCAL enable_seqscan = off`);
          return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Node }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
        });
        const planNodes = nodes(row!['QUERY PLAN'][0]!.Plan);
        const targetRel = mode === 'on' ? 'chunk_fts' : 'content_chunks';
        const targetIdx = mode === 'on' ? 'idx_chunk_fts_l8b' : 'idx_chunks_search_vector';
        const read = planNodes
          .filter(node => node['Relation Name'] === targetRel)
          .reduce((sum, node) => sum + (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 1), 0);
        expect(read - (mode === 'off' ? LIMIT * 3 : 0)).toBeLessThanOrEqual(KEYWORD_RANK_CANDIDATES * 1.05);
        expect(planNodes.some(node => node['Index Name'] === targetIdx)).toBe(true);
      } finally {
        await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      }
    }
  }, 120_000);

  test('countKeywordPages drives from idx_chunks_search_vector for both rare and broad terms without scanning all pages', async () => {
    const { buildKeywordCountStatement } = await import('../../src/core/search/keyword-statement.ts');
    for (const excludePrivate of [true, false]) {
      expect(await engine.countKeywordPages('zorbexunique', { excludePrivate })).toBe(1);
      expect(await engine.countKeywordPages('tenvarol', { excludePrivate })).toBe(PAGES);
      const rareStmt = buildKeywordCountStatement('zorbexunique', { excludePrivate })!;
      const [rareRow] = await engine.transaction(async (tx) => {
        await tx.executeRaw(`SET LOCAL work_mem = '32MB'`);
        await tx.executeRaw(`SET LOCAL enable_seqscan = off`);
        return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Node }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${rareStmt.sql}`, rareStmt.params);
      });
      const rareNodes = nodes(rareRow!['QUERY PLAN'][0]!.Plan);
      expect(rareNodes.some(node => node['Index Name'] === 'idx_chunks_search_vector')).toBe(true);
      const pagesRead = rareNodes
        .filter(node => node['Relation Name'] === 'pages')
        .reduce((sum, node) => sum + (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 1), 0);
      expect(pagesRead).toBeLessThan(50);
    }
  }, 120_000);

  test('rareTermPagesSql drives from idx_chunks_search_vector and stops at RARE_TERM_CHUNK_CAP + 1', async () => {
    const { RARE_TERM_CHUNK_CAP, rareTermPagesSql } = await import('../../src/core/search/keyword-or-rarity.ts');
    const [row] = await engine.transaction(async (tx) => {
      await tx.executeRaw(`SET LOCAL work_mem = '32MB'`);
      await tx.executeRaw(`SET LOCAL enable_seqscan = off`);
      return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Node }> }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${rareTermPagesSql('english')}`,
        [['tenvarol', 'zorbexunique', 'zzznomatch'], RARE_TERM_CHUNK_CAP],
      );
    });
    const planNodes = nodes(row!['QUERY PLAN'][0]!.Plan);
    expect(planNodes.some(node => node['Index Name'] === 'idx_chunks_search_vector')).toBe(true);
    const pagesRead = planNodes
      .filter(node => node['Relation Name'] === 'pages')
      .reduce((sum, node) => sum + (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 1), 0);
    expect(pagesRead).toBeLessThanOrEqual(RARE_TERM_CHUNK_CAP + 50);
  }, 120_000);

  test('scoped countKeywordPages and searchKeywordPages stay on pageJoin when a small live source is queried alongside a large archived source', async () => {
    const { buildKeywordCountStatement, buildKeywordPagesStatement } = await import('../../src/core/search/keyword-statement.ts');
    const rollbackSentinel = Symbol('rollback');
    let countRead = 0;
    let countResult = -1;
    let pagesRead = 0;
    await engine.transaction(async (tx) => {
      await tx.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('tiny-live', 'Tiny Live', false) ON CONFLICT (id) DO NOTHING`);
      await tx.executeRaw(`UPDATE sources SET archived = true WHERE id = 'default'`);
      const inserted = await tx.executeRaw<{ id: number }>(`INSERT INTO pages (slug, type, title, compiled_truth, source_id)
        SELECT 'notes/tiny-' || i, 'note', 'Tiny ' || i, 'tenvarol tiny note ' || i, 'tiny-live'
        FROM generate_series(1, 3) i RETURNING id`);
      await tx.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE source_id = 'tiny-live'`);
      for (const p of inserted) {
        await tx.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) VALUES ($1, 0, 'tenvarol tiny note', 'compiled_truth')`, [p.id]);
      }
      await tx.executeRaw(`ANALYZE pages; ANALYZE content_chunks; ANALYZE sources`);
      const countStmt = buildKeywordCountStatement('tenvarol', { sourceIds: ['tiny-live'] })!;
      expect(countStmt.chunkDriven).toBeUndefined();
      const [cRow] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Node }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${countStmt.sql}`, countStmt.params);
      countRead = nodes(cRow!['QUERY PLAN'][0]!.Plan)
        .filter(n => n['Relation Name'] === 'content_chunks')
        .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
      const [cVal] = await tx.executeRaw<{ n: number }>(countStmt.sql, countStmt.params);
      countResult = Number(cVal?.n ?? -1);

      const pageStmt = buildKeywordPagesStatement('tenvarol', { sourceIds: ['tiny-live'] }, { limit: 10 })!;
      expect(pageStmt.chunkDriven).toBe(false);
      const [pRow] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: Node }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${pageStmt.sql}`, pageStmt.params);
      pagesRead = nodes(pRow!['QUERY PLAN'][0]!.Plan)
        .filter(n => n['Relation Name'] === 'content_chunks')
        .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
      throw rollbackSentinel;
    }).catch(e => { if (e !== rollbackSentinel) throw e; });
    expect(countResult).toBe(3);
    // Must NOT scan the 40,000+ archived chunks in 'default'
    expect(countRead).toBeLessThan(100);
    expect(pagesRead).toBeLessThan(100);
  }, 120_000);

  test('remote searchKeywordChunks keeps the join unfenced when scoped to a selective source', async () => {
    const target = engine as unknown as { withScopedReadTransaction: (...args: any[]) => any };
    const orig = target.withScopedReadTransaction;
    // Reading links in derived_from has fences of its own, named link*.
    const joinFence = /OFFSET 0(?!\) link)/;
    let capturedSql = '';
    target.withScopedReadTransaction = function (ids: unknown, id: unknown, callback: (tx: any) => unknown, txOpts: any) {
      return orig.call(this, ids, id, (tx: any) => callback(Object.assign((...a: unknown[]) => tx(...a), {
        unsafe: (sql: string, params: unknown[]) => {
          if (sql.includes('WITH ranked_chunks AS')) capturedSql = sql;
          return tx.unsafe(sql, params);
        },
      })), txOpts);
    };
    try {
      await engine.searchKeywordChunks('tenvarol', { excludePrivate: true, sourceId: 'default', limit: 5 });
      expect(capturedSql).toContain('WITH ranked_chunks AS');
      expect(capturedSql).not.toMatch(joinFence);
      capturedSql = '';
      await engine.searchKeywordChunks('tenvarol', { excludePrivate: true, limit: 5 });
      expect(capturedSql).toMatch(joinFence);
    } finally {
      target.withScopedReadTransaction = orig;
    }
  }, 120_000);
});
