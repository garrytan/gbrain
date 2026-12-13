/**
 * GST-6663 Postgres E2E proof for narrow date-bounded vector search:
 *  1. Narrow date windows route through bounded pages_coalesce_date_idx probe
 *     + exact scopeScanSql (idx_chunks_page), never full content_chunks seq scan.
 *  2. Fenced hasMoreSql drives from pages_coalesce_date_idx -> idx_chunks_page,
 *     never scanning content_chunks with md5() across the whole brain.
 *  3. Preserves range boundaries, updated_at fallback, visibility, source scope,
 *     stale-hash refill, deterministic tie ordering, and invalid datetime errors.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { buildVectorSearchStatement } from '../../src/core/search/vector-statement.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

const column = { name: 'embedding', type: 'vector' as const, dimensions: 1536, embeddingModel: 'openai:text-embedding-3-small' };

function vec(dim: number, sim = 1, orth = 10): Float32Array {
  const v = new Float32Array(1536);
  v[dim % 1536] = sim;
  if (sim < 1) {
    const o = orth % 1536 === dim % 1536 ? (orth + 1) % 1536 : orth % 1536;
    v[o] = Math.sqrt(Math.max(0, 1 - sim * sim));
  }
  return v;
}

function planNodes(node: any): any[] {
  if (!node || typeof node !== 'object') return [];
  const out = [node];
  if (Array.isArray(node.Plans)) for (const c of node.Plans) out.push(...planNodes(c));
  return out;
}

(hasDatabase() ? describe : describe.skip)('GST-6663 narrow date-bounded vector search (Postgres)', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    await engine.executeRaw('DROP INDEX IF EXISTS idx_chunks_embedding');
    await engine.executeRaw('ALTER TABLE content_chunks ALTER COLUMN embedding TYPE vector(1536)');
    await engine.executeRaw('CREATE INDEX idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)');
    await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('src-b', 'Source B', false), ('src-archived', 'Archived', true) ON CONFLICT (id) DO NOTHING`);

    // Bulk background pages outside the narrow target window so share < 0.05
    await engine.executeRaw(`
      INSERT INTO pages (slug, source_id, type, title, compiled_truth, effective_date, effective_date_source, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'notes/bg-' || i, 'default', 'note', 'BG ' || i, 'bg text ' || i,
             TIMESTAMPTZ '2024-06-15T12:00:00Z' + (i || ' minutes')::interval, 'date',
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, 500) i
    `);
    const bgVec = '[' + Array.from(vec(2, 0.95, 7)).join(',') + ']';
    await engine.executeRaw(`
      INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, embedding, model, embedded_text_hash)
      SELECT p.id, c, 'bg chunk ' || p.id || '-' || c, 'compiled_truth', $1::vector(1536),
             'openai:text-embedding-3-small', md5('bg chunk ' || p.id || '-' || c)
      FROM pages p CROSS JOIN generate_series(0, 1) c
      WHERE p.slug LIKE 'notes/bg-%'
    `, [bgVec]);

    // Target narrow window [2021-08-22T00:00:00Z, 2021-08-25T00:00:00Z): 8 pages (< 2% of corpus)
    const addDated = async (slug: string, effDate: string | null, sim: number, opts?: { sourceId?: string; frontmatter?: Record<string, unknown>; updatedAt?: string; staleHash?: boolean }) => {
      const p = await engine.putPage(slug, {
        type: 'meeting',
        title: slug,
        compiled_truth: `Dated body for ${slug}`,
        effective_date: effDate ? new Date(effDate) : null,
        effective_date_source: effDate ? 'date' : 'fallback',
        frontmatter: opts?.frontmatter ?? {},
      }, opts?.sourceId ? { sourceId: opts.sourceId } : undefined);
      if (opts?.updatedAt) {
        await engine.executeRaw(`UPDATE pages SET updated_at = $1::timestamptz, effective_date = NULL WHERE id = $2`, [opts.updatedAt, p.id]);
      }
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: `Dated body for ${slug}`, chunk_source: 'compiled_truth', embedding: vec(2, sim, 11), model: 'openai:text-embedding-3-small' }], { ...(opts?.sourceId ? { sourceId: opts.sourceId } : {}), sealChunkerVersion: 4 });
      await engine.executeRaw(
        opts?.staleHash
          ? `UPDATE content_chunks SET embedded_text_hash = 'stale-hash-mismatch' WHERE page_id = $1`
          : `UPDATE content_chunks SET embedded_text_hash = md5(chunk_text) WHERE page_id = $1`,
        [p.id],
      );
    };

    await addDated('meetings/exact-start', '2021-08-22T00:00:00.000Z', 0.91);
    await addDated('meetings/tie-a', '2021-08-23T12:00:00.000Z', 0.86);
    await addDated('meetings/tie-b', '2021-08-23T12:00:00.000Z', 0.86);
    await addDated('meetings/exact-end', '2021-08-25T00:00:00.000Z', 0.97);
    await addDated('meetings/updated-fallback', null, 0.89, { updatedAt: '2021-08-23T08:00:00.000Z' });
    await addDated('meetings/private', '2021-08-23T09:00:00.000Z', 0.99, { frontmatter: { visibility: 'private' } });
    await addDated('meetings/archived-src', '2021-08-23T09:00:00.000Z', 0.99, { sourceId: 'src-archived' });
    await addDated('meetings/other-src', '2021-08-23T09:00:00.000Z', 0.94, { sourceId: 'src-b' });
    await addDated('meetings/stale', '2021-08-23T09:00:00.000Z', 0.99, { staleHash: true });

    await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE text_projection_revision IS NULL');
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');
  }, 120_000);

  afterAll(async () => { await close?.(); });

  test('narrow date searchVector executes scopeScanSql backed by pages_coalesce_date_idx + idx_chunks_page with zero content_chunks seq scan', async () => {
    const opts = {
      embeddingColumn: column,
      afterDate: '2021-08-22T00:00:00.000Z',
      afterDateInclusive: true,
      beforeDate: '2021-08-25T00:00:00.000Z',
      beforeDateInclusive: false,
      excludePrivate: true,
      requireSafeChunks: true,
      limit: 10,
    };

    const plan = await engine.explainVectorSearch(vec(2), opts);
    const nodes = planNodes((plan as any).Plan ?? plan);
    const scopeScanCte = nodes.find(n => n['Subplan Name'] === 'CTE scope_scan');
    expect(scopeScanCte).toBeDefined();
    const scopeNodes = planNodes(scopeScanCte);
    const scopeChunkSeqScans = scopeNodes.filter(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'content_chunks');
    const dateIdxScans = scopeNodes.filter(n => n['Index Name'] === 'pages_coalesce_date_idx');
    const chunkPageIdxScans = scopeNodes.filter(n => n['Index Name'] === 'idx_chunks_page');

    expect(scopeChunkSeqScans.length).toBe(0);
    expect(dateIdxScans.length).toBeGreaterThan(0);
    expect(chunkPageIdxScans.length).toBeGreaterThan(0);

    const rows = await engine.searchVector(vec(2), opts);
    const slugs = rows.map(r => r.slug);
    expect(slugs).toEqual(['meetings/other-src', 'meetings/exact-start', 'meetings/updated-fallback', 'meetings/tie-a', 'meetings/tie-b']);
    expect(slugs).not.toContain('meetings/exact-end');
    expect(slugs).not.toContain('meetings/private');
    expect(slugs).not.toContain('meetings/archived-src');
    expect(slugs).not.toContain('meetings/stale');
  });

  test('fenced hasMoreSql on narrow date window uses pages_coalesce_date_idx + idx_chunks_page instead of content_chunks seq scan', async () => {
    const stmt = buildVectorSearchStatement({
      dialect: 'postgres',
      embedding: vec(2),
      limit: 10,
      offset: 0,
      opts: {
        embeddingColumn: column,
        afterDate: '2021-08-22T00:00:00.000Z',
        afterDateInclusive: true,
        beforeDate: '2021-08-25T00:00:00.000Z',
        beforeDateInclusive: false,
        excludePrivate: true,
        requireSafeChunks: true,
      },
      chunkManifest: true,
    });
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': any[] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${stmt.hasMoreSql}`,
      [...stmt.params.slice(0, stmt.innerLimitIdx), 50],
    );
    const plan = row!['QUERY PLAN'][0];
    const nodes = planNodes(plan.Plan);
    const chunkSeqScans = nodes.filter(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'content_chunks');
    const dateIdxScans = nodes.filter(n => n['Index Name'] === 'pages_coalesce_date_idx');
    const chunkPageIdxScans = nodes.filter(n => n['Index Name'] === 'idx_chunks_page');
    expect(chunkSeqScans.length).toBe(0);
    expect(dateIdxScans.length).toBeGreaterThan(0);
    expect(chunkPageIdxScans.length).toBeGreaterThan(0);

    // Wide date window (100% of corpus) must also keep pages -> idx_chunks_page without flipping to content_chunks seq scan
    const wideStmt = buildVectorSearchStatement({
      dialect: 'postgres',
      embedding: vec(2),
      limit: 10,
      offset: 0,
      opts: { embeddingColumn: column, afterDate: '2020-01-01T00:00:00.000Z', afterDateInclusive: true, excludePrivate: true, requireSafeChunks: true },
      chunkManifest: true,
    });
    const [wideRow] = await engine.executeRaw<{ 'QUERY PLAN': any[] }>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${wideStmt.hasMoreSql}`,
      [...wideStmt.params.slice(0, wideStmt.innerLimitIdx), 50],
    );
    const wideNodes = planNodes(wideRow!['QUERY PLAN'][0].Plan);
    expect(wideNodes.filter(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'content_chunks').length).toBe(0);
    expect(wideNodes.filter(n => n['Index Name'] === 'idx_chunks_page').length).toBeGreaterThan(0);
  });

  test('boundary toggling, source isolation, empty window, and invalid datetime errors stay exact on Postgres', async () => {
    const base = {
      embeddingColumn: column,
      afterDate: '2021-08-22T00:00:00.000Z',
      afterDateInclusive: false,
      beforeDate: '2021-08-25T00:00:00.000Z',
      beforeDateInclusive: true,
      excludePrivate: true,
      requireSafeChunks: true,
      limit: 10,
    };
    const shifted = await engine.searchVector(vec(2), base);
    expect(shifted.map(r => r.slug)).toContain('meetings/exact-end');
    expect(shifted.map(r => r.slug)).not.toContain('meetings/exact-start');

    const scoped = await engine.searchVector(vec(2), { ...base, sourceId: 'default' });
    expect(scoped.map(r => r.slug)).not.toContain('meetings/other-src');

    const empty = await engine.searchVector(vec(2), { ...base, afterDate: '2018-01-01T00:00:00.000Z', beforeDate: '2018-01-02T00:00:00.000Z' });
    expect(empty).toEqual([]);

    await expect(engine.searchVector(vec(2), { ...base, afterDate: 'not-a-timestamp' })).rejects.toThrow();
  });

  test('caller transaction skips date-scope probe and preserves identical eligible outputs on narrow and wide windows', async () => {
    const narrowOpts = {
      embeddingColumn: column,
      afterDate: '2021-08-22T00:00:00.000Z',
      afterDateInclusive: true,
      beforeDate: '2021-08-25T00:00:00.000Z',
      beforeDateInclusive: false,
      excludePrivate: true,
      requireSafeChunks: true,
      limit: 10,
    };
    const wideOpts = {
      embeddingColumn: column,
      afterDate: '2020-01-01T00:00:00.000Z',
      afterDateInclusive: true,
      excludePrivate: true,
      requireSafeChunks: true,
      limit: 10,
    };
    const outsideNarrow = await engine.searchVector(vec(2), narrowOpts);
    const outsideWide = await engine.searchVector(vec(2), wideOpts);

    // Wide window outside narrow cap still uses standard pooled path (not scopeScanSql)
    const widePlan = await engine.explainVectorSearch(vec(2), wideOpts);
    expect(JSON.stringify(widePlan)).not.toContain('scope_scan');

    const txRes = await engine.transaction(async tx => {
      const txPlan = await (tx as PostgresEngine).explainVectorSearch(vec(2), narrowOpts);
      const txNarrow = await tx.searchVector(vec(2), narrowOpts);
      const txWide = await tx.searchVector(vec(2), wideOpts);
      const alive = await tx.executeRaw<{ ok: number }>('SELECT 1 AS ok');
      return { txPlan, txNarrow, txWide, alive };
    });

    // Inside caller transaction, probeDateVectorScope returns undefined -> no scope_scan
    expect(JSON.stringify(txRes.txPlan)).not.toContain('scope_scan');
    expect(txRes.txNarrow.map(r => r.slug)).toEqual(outsideNarrow.map(r => r.slug));
    expect(txRes.txWide.map(r => r.slug)).toEqual(outsideWide.map(r => r.slug));
    expect(txRes.alive).toEqual([{ ok: 1 }]);
  });
});
