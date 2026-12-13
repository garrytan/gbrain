/**
 * GST-6663: narrow date-bounded vector search uses an index-backed
 * (pages_coalesce_date_idx) bounded scope probe + exact scoped ranking
 * (scopeScanSql) and a fenced hasMoreSql so narrow calendar windows never
 * degrade into full content_chunks seq-scan + md5() scans.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { buildVectorSearchStatement, SCOPE_SCAN_MAX_SHARE } from '../../src/core/search/vector-statement.ts';
import {
  buildDateScopeProbe,
  buildIndexedDateFilter,
  DATE_SCOPE_MAX_PAGES,
  DATE_SCOPE_SCAN_MAX_CHUNKS,
  dateScopeFromProbe,
} from '../../src/core/search/vector-date-scope.ts';
import { TRUST_TIERS } from '../../src/core/trust/tier.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const indexedColumn = { name: 'embedding', type: 'vector' as const, dimensions: 1536, embeddingModel: 'openai:text-embedding-3-small' };

function unitVec(seed: number, dims = 1536): Float32Array {
  const v = new Float32Array(dims);
  v[seed % dims] = 1;
  return v;
}

function mixVec(primary: number, weight: number, dims = 1536): Float32Array {
  const v = new Float32Array(dims);
  v[primary % dims] = weight;
  v[(primary + 1) % dims] = Math.sqrt(Math.max(0, 1 - weight * weight));
  return v;
}

describe('GST-6663 date-scope probe & SQL helpers', () => {
  test('dateScopeFromProbe enforces page cap, share cap, chunk cap, and empty-window fast path', () => {
    // Narrow window: 9 of 50,000 pages, 26 chunks -> qualifies
    expect(dateScopeFromProbe({ pages: 9, sampled: 9, sample_chunks: 26, all_pages: 50_000 }))
      .toEqual({ share: 9 / 50_000, chunks: 26 });

    // Empty window on analyzed brain -> qualifies with 0 chunks (fast empty exact scan)
    expect(dateScopeFromProbe({ pages: 0, sampled: 0, sample_chunks: 0, all_pages: 50_000 }))
      .toEqual({ share: 0, chunks: 0 });

    // Exact page cap boundary
    expect(dateScopeFromProbe({ pages: DATE_SCOPE_MAX_PAGES, sampled: 400, sample_chunks: 800, all_pages: 50_000 }))
      .toEqual({ share: DATE_SCOPE_MAX_PAGES / 50_000, chunks: DATE_SCOPE_MAX_PAGES * 2 });
    expect(dateScopeFromProbe({ pages: DATE_SCOPE_MAX_PAGES + 1, sampled: 0, sample_chunks: 0, all_pages: 50_000 }))
      .toBeUndefined();

    // Share cap boundary (< SCOPE_SCAN_MAX_SHARE)
    expect(dateScopeFromProbe({ pages: 299, sampled: 299, sample_chunks: 299, all_pages: 1_000 }))
      .toEqual({ share: 0.299, chunks: 299 });
    expect(dateScopeFromProbe({ pages: Math.ceil(1_000 * SCOPE_SCAN_MAX_SHARE), sampled: 300, sample_chunks: 300, all_pages: 1_000 }))
      .toBeUndefined();

    // Chunk cap boundary (<= DATE_SCOPE_SCAN_MAX_CHUNKS)
    expect(dateScopeFromProbe({ pages: 1_000, sampled: 400, sample_chunks: 10_000, all_pages: 50_000 }))
      .toEqual({ share: 1_000 / 50_000, chunks: 25_000 });
    expect(dateScopeFromProbe({ pages: 1_000, sampled: 400, sample_chunks: 10_001, all_pages: 50_000 }))
      .toBeUndefined();
    expect(DATE_SCOPE_SCAN_MAX_CHUNKS).toBe(25_000);

    // Unanalyzed table (reltuples <= 0) or missing sample -> undefined (safe fallback)
    expect(dateScopeFromProbe({ pages: 10, sampled: 10, sample_chunks: 20, all_pages: -1 })).toBeUndefined();
    expect(dateScopeFromProbe({ pages: 10, sampled: 10, sample_chunks: 20, all_pages: 0 })).toBeUndefined();
    expect(dateScopeFromProbe({ pages: 10, sampled: 0, sample_chunks: 0, all_pages: 50_000 })).toBeUndefined();
    expect(dateScopeFromProbe(undefined)).toBeUndefined();
  });

  test('buildIndexedDateFilter preserves COALESCE(effective_date, updated_at) indexability and created_at NULL fallback across all boundary operators', () => {
    const both = buildIndexedDateFilter(
      { afterDate: '2021-08-22T00:00:00Z', afterDateInclusive: true, beforeDate: '2021-08-25T00:00:00Z', beforeDateInclusive: false },
      '$2',
      '$3',
    );
    expect(both).toContain('COALESCE(p.effective_date, p.updated_at) >= $2::text::timestamptz');
    expect(both).toContain('COALESCE(p.effective_date, p.updated_at) < $3::text::timestamptz');
    expect(both).toContain('p.effective_date IS NULL AND p.updated_at IS NULL AND p.created_at >= $2::text::timestamptz AND p.created_at < $3::text::timestamptz');

    const afterOnly = buildIndexedDateFilter({ afterDate: '2021-08-22T00:00:00Z', afterDateInclusive: false }, '$2', undefined);
    expect(afterOnly).toContain('COALESCE(p.effective_date, p.updated_at) > $2::text::timestamptz');
    expect(afterOnly).toContain('p.created_at > $2::text::timestamptz');

    const beforeOnly = buildIndexedDateFilter({ beforeDate: '2021-08-25T00:00:00Z', beforeDateInclusive: true }, undefined, '$2');
    expect(beforeOnly).toContain('COALESCE(p.effective_date, p.updated_at) <= $2::text::timestamptz');
    expect(beforeOnly).toContain('p.created_at <= $2::text::timestamptz');
  });

  test('buildDateScopeProbe returns bounded SQL referencing pages_coalesce_date_idx expression and LIMIT cap+1', () => {
    expect(buildDateScopeProbe({})).toBeNull();
    const probe = buildDateScopeProbe({ afterDate: '2021-08-22T00:00:00Z', afterDateInclusive: true, beforeDate: '2021-08-25T00:00:00Z' })!;
    expect(probe.sql).toContain('COALESCE(p.effective_date, p.updated_at) >= $1::text::timestamptz');
    expect(probe.sql).toContain('COALESCE(p.effective_date, p.updated_at) < $2::text::timestamptz');
    expect(probe.sql).toContain('LIMIT $3::int + 1');
    expect(probe.params).toEqual(['2021-08-22T00:00:00Z', '2021-08-25T00:00:00Z', DATE_SCOPE_MAX_PAGES]);
  });

  test('buildVectorSearchStatement emits date scopeScanSql and fenced hasMoreSql with identical PG/PGLite placeholders and params', () => {
    const opts = {
      embeddingColumn: indexedColumn,
      afterDate: '2021-08-22T00:00:00Z',
      afterDateInclusive: true,
      beforeDate: '2021-08-25T00:00:00Z',
      beforeDateInclusive: false,
      excludePrivate: true,
      requireSafeChunks: true,
    };
    const pgNoScope = buildVectorSearchStatement({ dialect: 'postgres', embedding: unitVec(1), limit: 10, offset: 0, opts });
    const pgDated = buildVectorSearchStatement({ dialect: 'postgres', embedding: unitVec(1), limit: 10, offset: 0, opts, dateScope: { share: 0.001, chunks: 26 } });
    const liteDated = buildVectorSearchStatement({ dialect: 'pglite', embedding: unitVec(1), limit: 10, offset: 0, opts, dateScope: { share: 0.001, chunks: 26 } });

    expect(pgNoScope.scopeScanSql).toBeUndefined();
    expect(pgDated.scopeScanSql).toBeDefined();
    expect(pgDated.indexWalkSql).toBeUndefined();
    expect(pgDated.scopeScanSql!).toContain('COALESCE(p.effective_date, p.updated_at) >= $2::text::timestamptz');
    expect(pgDated.scopeScanSql!).toContain('COALESCE(p.effective_date, p.updated_at) < $3::text::timestamptz');

    // Fenced hasMoreSql drives from pages OFFSET 0 -> LATERAL content_chunks using indexed date bounds
    expect(pgDated.hasMoreSql).toContain('COALESCE(p.effective_date, p.updated_at) >= $2::text::timestamptz');
    expect(pgDated.hasMoreSql).toContain('OFFSET 0');
    expect(pgDated.hasMoreSql).toContain('CROSS JOIN LATERAL');
    expect(pgDated.hasMoreSql).toMatch(/OFFSET 0[\s\S]*CROSS JOIN LATERAL[\s\S]*OFFSET 0/);
    expect(pgDated.hasMoreSql).toContain('md5(cc.chunk_text)');
    expect(pgDated.hasMoreSql).toContain(`LIMIT $${pgDated.innerLimitIdx + 1}`);

    // dateScope leaves sql, exactSql, hasMoreSql, params, innerLimitIdx unchanged
    expect([pgDated.sql, pgDated.exactSql, pgDated.hasMoreSql, pgDated.params, pgDated.innerLimitIdx])
      .toEqual([pgNoScope.sql, pgNoScope.exactSql, pgNoScope.hasMoreSql, pgNoScope.params, pgNoScope.innerLimitIdx]);

    // Exact placeholders & PG/PGLite parity
    const placeholders = (sql: string) => [...new Set(sql.match(/\$\d+/g))].sort();
    expect(placeholders(pgDated.scopeScanSql!)).toEqual(placeholders(pgDated.sql));
    expect(liteDated.hasMoreSql).toBe(pgDated.hasMoreSql);
    expect(liteDated.params).toEqual(pgDated.params);
    expect(liteDated.innerLimitIdx).toBe(pgDated.innerLimitIdx);
  });
});

describe('GST-6663 PGLite narrow date-bounded searchVector parity, boundaries, visibility, ties, and refill', () => {
  let dir: string;
  let engine: PGLiteEngine;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-date-scope-'));
    engine = new PGLiteEngine();
    await engine.connect({ database_path: dir });
    await engine.initSchema({ embedding: { dimensions: 1536, model: 'openai:text-embedding-3-small' } });
    await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('src-b', 'Source B', false), ('src-archived', 'Archived', true) ON CONFLICT (id) DO NOTHING`);

    // Seed 30 background pages outside target window so target window is < 30% share
    for (let i = 0; i < 30; i++) {
      const p = await engine.putPage(`notes/bg-${String(i).padStart(2, '0')}`, {
        type: 'note',
        title: `Background ${i}`,
        compiled_truth: `Background content ${i}`,
        effective_date: new Date('2024-06-15T12:00:00.000Z'),
        effective_date_source: 'date',
      });
      await engine.upsertChunks(p.slug, [{ chunk_index: 0, chunk_text: `Background content ${i}`, chunk_source: 'compiled_truth', embedding: mixVec(1, 0.99 - i * 0.002), model: 'openai:text-embedding-3-small' }]);
    }

    // Target narrow window: [2021-08-22T00:00:00Z, 2021-08-25T00:00:00Z)
    // Exact boundary pages:
    const seedDated = async (slug: string, effDate: string | null, sim: number, opts?: { sourceId?: string; frontmatter?: Record<string, unknown>; trustTier?: string; updatedAt?: string; staleHash?: boolean }) => {
      const p = await engine.putPage(slug, {
        type: 'meeting',
        title: slug,
        compiled_truth: `Content for ${slug}`,
        effective_date: effDate ? new Date(effDate) : null,
        effective_date_source: effDate ? 'date' : 'fallback',
        frontmatter: opts?.frontmatter ?? {},
      }, opts?.sourceId ? { sourceId: opts.sourceId } : undefined);
      if (opts?.updatedAt) {
        await engine.executeRaw(`UPDATE pages SET updated_at = $1::timestamptz, effective_date = NULL WHERE id = $2`, [opts.updatedAt, p.id]);
      }
      if (opts?.trustTier) {
        await engine.executeRaw(`UPDATE pages SET trust_tier = $1 WHERE id = $2`, [opts.trustTier, p.id]);
      }
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: `Content for ${slug}`, chunk_source: 'compiled_truth', embedding: mixVec(1, sim), model: 'openai:text-embedding-3-small' }], opts?.sourceId ? { sourceId: opts.sourceId } : undefined);
      if (opts?.staleHash) {
        await engine.executeRaw(`UPDATE content_chunks SET embedded_text_hash = 'stale-hash-mismatch' WHERE page_id = $1`, [p.id]);
      }
      return p;
    };

    // Exact start inclusive boundary
    await seedDated('meetings/exact-start', '2021-08-22T00:00:00.000Z', 0.91);
    // Mid-window two tied-score pages to check deterministic tie order (page_id ASC)
    await seedDated('meetings/tie-a', '2021-08-23T12:00:00.000Z', 0.85);
    await seedDated('meetings/tie-b', '2021-08-23T12:00:00.000Z', 0.85);
    // Exact end boundary (excluded by <, included by <=)
    await seedDated('meetings/exact-end', '2021-08-25T00:00:00.000Z', 0.95);
    // Fallback to updated_at when effective_date IS NULL
    await seedDated('meetings/fallback-updated', null, 0.88, { updatedAt: '2021-08-23T08:00:00.000Z' });
    // Eligibility exclusions inside narrow window:
    await seedDated('meetings/private-page', '2021-08-23T09:00:00.000Z', 0.99, { frontmatter: { visibility: 'private' } });
    await seedDated('meetings/quarantined-page', '2021-08-23T09:00:00.000Z', 0.99, { frontmatter: { quarantine: true } });
    await seedDated('meetings/archived-src', '2021-08-23T09:00:00.000Z', 0.99, { sourceId: 'src-archived' });
    await seedDated('meetings/other-src', '2021-08-23T09:00:00.000Z', 0.96, { sourceId: 'src-b' });
    await seedDated('meetings/stale-chunk', '2021-08-23T09:00:00.000Z', 0.99, { staleHash: true });
    await seedDated('meetings/low-trust', '2021-08-23T09:00:00.000Z', 0.94, { trustTier: 'external_untrusted' });

    await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision, chunker_version = 4 WHERE text_projection_revision IS NULL');
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');
  }, 120_000);

  afterAll(async () => {
    await engine?.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('enforces inclusive/exclusive bounds, updated_at fallback, visibility, source scope, stale hash, minTrust, and deterministic ties', async () => {
    const q = unitVec(1);
    const base = {
      embeddingColumn: indexedColumn,
      afterDate: '2021-08-22T00:00:00.000Z',
      afterDateInclusive: true,
      beforeDate: '2021-08-25T00:00:00.000Z',
      beforeDateInclusive: false,
      excludePrivate: true,
      requireSafeChunks: true,
      limit: 20,
    };

    // Verify scopeScanSql actually executes on PGLite for narrow date windows
    const pglDb = (engine as unknown as { db: { transaction: (...args: any[]) => any } }).db;
    const origTx = pglDb.transaction.bind(pglDb);
    let sawScopeScan = false;
    pglDb.transaction = (cb: (tx: any) => any) => origTx((tx: any) => cb(new Proxy(tx, {
      get(t, prop, receiver) {
        if (prop !== 'query') return Reflect.get(t, prop, receiver);
        return (sql: string, params: unknown[]) => {
          if (sql.includes('WITH scope_scan AS MATERIALIZED')) sawScopeScan = true;
          return t.query(sql, params);
        };
      },
    })));
    let res;
    try { res = await engine.searchVector(q, base); } finally { pglDb.transaction = origTx; }
    expect(sawScopeScan).toBe(true);
    const slugs = res.map(r => r.slug);
    expect(slugs).toContain('meetings/exact-start');
    expect(slugs).toContain('meetings/fallback-updated');
    expect(slugs).toContain('meetings/tie-a');
    expect(slugs).toContain('meetings/tie-b');
    expect(slugs).toContain('meetings/other-src');
    expect(slugs).not.toContain('meetings/exact-end');
    expect(slugs).not.toContain('meetings/private-page');
    expect(slugs).not.toContain('meetings/quarantined-page');
    expect(slugs).not.toContain('meetings/archived-src');
    expect(slugs).not.toContain('meetings/stale-chunk');
    // Deterministic tie break: tie-a inserted before tie-b -> lower page_id first
    expect(slugs.indexOf('meetings/tie-a')).toBeLessThan(slugs.indexOf('meetings/tie-b'));

    // Exclusive start drops exact-start; inclusive end includes exact-end
    const shifted = await engine.searchVector(q, { ...base, afterDateInclusive: false, beforeDateInclusive: true });
    expect(shifted.map(r => r.slug)).not.toContain('meetings/exact-start');
    expect(shifted.map(r => r.slug)).toContain('meetings/exact-end');

    // Source scope isolates to default
    const scoped = await engine.searchVector(q, { ...base, sourceId: 'default' });
    expect(scoped.map(r => r.slug)).not.toContain('meetings/other-src');
    expect(scoped.map(r => r.slug)).toContain('meetings/exact-start');

    // minTrust drops lower trust tiers inside narrow date scope
    const trusted = await engine.searchVector(q, { ...base, minTrust: 'unknown' });
    expect(trusted.map(r => r.slug)).not.toContain('meetings/low-trust');
    expect(trusted.map(r => r.slug)).toContain('meetings/exact-start');

    // Empty date window returns [] cleanly
    const empty = await engine.searchVector(q, { ...base, afterDate: '2019-01-01T00:00:00.000Z', beforeDate: '2019-01-03T00:00:00.000Z' });
    expect(empty).toEqual([]);

    // Invalid datetime still rejects rather than silently returning []
    await expect(engine.searchVector(q, { ...base, afterDate: 'not-a-timestamp' })).rejects.toThrow();

    // Independent SQL row-equality proof: buildIndexedDateFilter matches legacy COALESCE(eff, upd, created) across NULL combos & bounds
    const combos = [
      { afterDate: '2021-08-22T00:00:00Z', afterDateInclusive: true, beforeDate: '2021-08-25T00:00:00Z', beforeDateInclusive: false },
      { afterDate: '2021-08-22T00:00:00Z', afterDateInclusive: false, beforeDate: '2021-08-25T00:00:00Z', beforeDateInclusive: true },
      { afterDate: '2021-08-22T00:00:00Z', afterDateInclusive: true },
      { beforeDate: '2021-08-25T00:00:00Z', beforeDateInclusive: false },
    ];
    for (const c of combos) {
      const params: string[] = [];
      const ap = c.afterDate ? `$${params.push(c.afterDate)}` : undefined;
      const bp = c.beforeDate ? `$${params.push(c.beforeDate)}` : undefined;
      const idxClause = buildIndexedDateFilter(c, ap, bp);
      const legacyParts: string[] = [];
      if (ap) legacyParts.push(`AND (p.effective_date ${c.afterDateInclusive ? '>=' : '>'} ${ap}::text::timestamptz OR (p.effective_date IS NULL AND (p.updated_at ${c.afterDateInclusive ? '>=' : '>'} ${ap}::text::timestamptz OR (p.updated_at IS NULL AND p.created_at ${c.afterDateInclusive ? '>=' : '>'} ${ap}::text::timestamptz))))`);
      if (bp) legacyParts.push(`AND (p.effective_date ${c.beforeDateInclusive ? '<=' : '<'} ${bp}::text::timestamptz OR (p.effective_date IS NULL AND (p.updated_at ${c.beforeDateInclusive ? '<=' : '<'} ${bp}::text::timestamptz OR (p.updated_at IS NULL AND p.created_at ${c.beforeDateInclusive ? '<=' : '<'} ${bp}::text::timestamptz))))`);
      const matrix = `WITH p(id, effective_date, updated_at, created_at) AS (VALUES
        (1, TIMESTAMPTZ '2021-08-22T00:00:00Z', TIMESTAMPTZ '2024-01-01T00:00:00Z', TIMESTAMPTZ '2024-01-01T00:00:00Z'),
        (2, TIMESTAMPTZ '2021-08-25T00:00:00Z', TIMESTAMPTZ '2024-01-01T00:00:00Z', TIMESTAMPTZ '2024-01-01T00:00:00Z'),
        (3, NULL::timestamptz, TIMESTAMPTZ '2021-08-23T00:00:00Z', TIMESTAMPTZ '2024-01-01T00:00:00Z'),
        (4, NULL::timestamptz, NULL::timestamptz, TIMESTAMPTZ '2021-08-23T00:00:00Z'),
        (5, NULL::timestamptz, NULL::timestamptz, TIMESTAMPTZ '2025-01-01T00:00:00Z'),
        (6, NULL::timestamptz, NULL::timestamptz, NULL::timestamptz),
        (7, TIMESTAMPTZ '2021-08-23T00:00:00Z', NULL::timestamptz, NULL::timestamptz)
      )`;
      const a = await engine.executeRaw<{ id: number }>(`${matrix} SELECT id FROM p WHERE true ${idxClause} ORDER BY id`, params);
      const b = await engine.executeRaw<{ id: number }>(`${matrix} SELECT id FROM p WHERE true ${legacyParts.join(' ')} ORDER BY id`, params);
      expect(a).toEqual(b);
    }

    // Caller transaction fallback: probeDateVectorScope skips inside engine.transaction(),
    // keeping identical eligible results on both narrow and wide date windows without aborting tx.
    const wideOpts = { ...base, afterDate: '2020-01-01T00:00:00.000Z', beforeDate: undefined };
    const outsideNarrow = await engine.searchVector(q, base);
    const outsideWide = await engine.searchVector(q, wideOpts);
    let sawProbeInTx = false;
    let sawScopeInTx = false;
    const txOut = await engine.transaction(async tx => {
      const origExec = tx.executeRaw.bind(tx);
      (tx as unknown as { executeRaw: typeof origExec }).executeRaw = (sql: string, p?: unknown[]) => {
        if (sql.includes('WITH date_pages AS MATERIALIZED')) sawProbeInTx = true;
        return origExec(sql, p);
      };
      const txDb = (tx as unknown as { db: { query: (...a: any[]) => any } }).db;
      const origQuery = txDb.query.bind(txDb);
      txDb.query = (sql: string, p?: unknown[]) => {
        if (typeof sql === 'string' && sql.includes('WITH scope_scan AS MATERIALIZED')) sawScopeInTx = true;
        return origQuery(sql, p);
      };
      const txNarrow = await tx.searchVector(q, base);
      const txWide = await tx.searchVector(q, wideOpts);
      const alive = await tx.executeRaw<{ ok: number }>('SELECT 1 AS ok');
      return { txNarrow, txWide, alive };
    });
    expect(sawProbeInTx).toBe(false);
    expect(sawScopeInTx).toBe(false);
    expect(txOut.txNarrow.map(r => r.slug)).toEqual(outsideNarrow.map(r => r.slug));
    expect(txOut.txWide.map(r => r.slug)).toEqual(outsideWide.map(r => r.slug));
    expect(txOut.alive).toEqual([{ ok: 1 }]);
  });
});
