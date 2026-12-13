/**
 * GST-6663 Postgres E2E proof for B3 rare-first tail search (orFill: 'rare'):
 *  1. Common-only query (> 400 chunks/term) skips the broad OR ranked_chunks
 *     scan completely and does not emit false candidate_budget incompleteness.
 *  2. Keyless orFill: true keeps full any-word fill behavior on the same query.
 *  3. Mixed query with rare term (<= 400 chunks) hiding beyond a large common
 *     head runs only the rare-term query, preserves exact visibility/source
 *     filtering, and enforces the 400 vs 401 chunk cutoff.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { RARE_TERM_CHUNK_CAP } from '../../src/core/search/keyword-or-rarity.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

(hasDatabase() ? describe : describe.skip)('GST-6663 B3 rare-first orFill (Postgres)', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('src-b', 'Source B', false) ON CONFLICT (id) DO NOTHING`);

    // Seed 60 pages x 8 chunks = 480 chunks (> RARE_TERM_CHUNK_CAP = 400) for commonalpha & commonbeta
    await engine.executeRaw(`
      INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'bulk/p-' || i, 'default', 'note', 'Bulk ' || i, 'x',
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, 60) i
    `);
    await engine.executeRaw(`
      INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, c, 'commonalpha commonbeta routine text ' || p.id || '-' || c, 'compiled_truth'
      FROM pages p CROSS JOIN generate_series(0, 7) c
      WHERE p.slug LIKE 'bulk/p-%'
    `);

    // 70 pages with mediumrare (70 chunks <= 400, pages=70 > limit=20) to prove rare-beyond-common-head
    await engine.executeRaw(`
      INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'rare-med/p-' || i, 'default', 'note', 'MedRare ' || i, 'x',
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, 70) i
    `);
    await engine.executeRaw(`
      INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, 0, 'mediumrareterm detail ' || p.id, 'compiled_truth'
      FROM pages p WHERE p.slug LIKE 'rare-med/p-%'
    `);

    // 1 ultra-rare public page + 1 ultra-rare private page + 1 foreign-source rare page
    const addPage = async (slug: string, text: string, opts?: { sourceId?: string; frontmatter?: Record<string, unknown> }) => {
      const p = await engine.putPage(slug, {
        type: 'note',
        title: slug,
        compiled_truth: text,
        frontmatter: opts?.frontmatter ?? {},
      }, opts?.sourceId ? { sourceId: opts.sourceId } : undefined);
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth' }], { ...(opts?.sourceId ? { sourceId: opts.sourceId } : {}), sealChunkerVersion: 4 });
    };
    await addPage('rare/public-hit', 'ultrarareneedle clear evidence');
    await addPage('rare/private-hit', 'ultrarareneedle secret', { frontmatter: { visibility: 'private' } });
    await addPage('rare/foreign-hit', 'ultrarareneedle other source', { sourceId: 'src-b' });

    // Exact 400-chunk boundary term ('exactcapterm') and 401-chunk over-cap term ('overcapterm')
    await engine.executeRaw(`
      INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'cap/p-' || i, 'default', 'note', 'Cap ' || i, 'x',
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, 51) i
    `);
    // 50 pages x 8 chunks = 400 chunks for exactcapterm; 50*8 + 1 = 401 chunks for overcapterm
    await engine.executeRaw(`
      INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, c,
        CASE WHEN p.slug = 'cap/p-51' THEN 'overcapterm extra ' || p.id || '-' || c
             ELSE 'exactcapterm overcapterm ' || p.id || '-' || c END,
        'compiled_truth'
      FROM pages p CROSS JOIN generate_series(0, 7) c
      WHERE (p.slug LIKE 'cap/p-%' AND p.slug <> 'cap/p-51') OR (p.slug = 'cap/p-51' AND c = 0)
    `);

    // Hidden-rare cases:
    // (a) 'ghostrareterm': 20 chunks all on soft-deleted pages -> 0 live visible chunks -> must return []
    // (b) 'survivorrareterm': 2,000 chunks on soft-deleted pages (> pg_stats 1,600) + 15 live visible chunks -> 15 <= 400 -> MUST be treated as rare!
    await engine.executeRaw(`
      INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version, deleted_at)
      SELECT 'deleted/g-' || i, 'default', 'note', 'DelGhost ' || i, 'x',
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4, now()
      FROM generate_series(1, 20) i
    `);
    await engine.executeRaw(`
      INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, 0, 'ghostrareterm deleted only ' || p.id, 'compiled_truth'
      FROM pages p WHERE p.slug LIKE 'deleted/g-%'
    `);
    await engine.executeRaw(`
      INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version, deleted_at)
      SELECT 'deleted/s-' || i, 'default', 'note', 'DelSurv ' || i, 'x',
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4, now()
      FROM generate_series(1, 200) i
    `);
    await engine.executeRaw(`
      INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, c, 'survivorrareterm softdeleted ' || p.id || '-' || c, 'compiled_truth'
      FROM pages p CROSS JOIN generate_series(0, 9) c WHERE p.slug LIKE 'deleted/s-%'
    `);
    await engine.executeRaw(`
      INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'live/s-' || i, 'default', 'note', 'LiveSurv ' || i, 'x',
             '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, 15) i
    `);
    await engine.executeRaw(`
      INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, 0, 'survivorrareterm live evidence ' || p.id, 'compiled_truth'
      FROM pages p WHERE p.slug LIKE 'live/s-%'
    `);

    await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE text_projection_revision IS NULL');
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');
  }, 120_000);

  afterAll(async () => { await close?.(); });

  function spyRankedStatements() {
    const seen: string[] = [];
    const target = engine as unknown as Record<string, any>;
    const orig = target.withScopedReadTransaction;
    target.withScopedReadTransaction = function (ids: unknown, id: unknown, cb: (tx: any) => unknown, txOpts: any) {
      return orig.call(this, ids, id, (tx: any) => cb(new Proxy(tx, {
        get(t, prop, receiver) {
          if (prop !== 'unsafe') return Reflect.get(t, prop, receiver);
          return (sql: string, params: unknown[]) => {
            if (sql.includes('WITH ranked_chunks AS')) seen.push(String(params?.[0] ?? ''));
            return t.unsafe(sql, params);
          };
        },
      })), txOpts);
    };
    return { seen, restore: () => { target.withScopedReadTransaction = orig; } };
  }

  test('common-only query runs zero ranked_chunks broad OR scans under orFill:"rare" and emits no candidate_budget warning, while orFill:true stays intact', async () => {
    const spy = spyRankedStatements();
    const incompleteReasons: string[] = [];
    try {
      const rareOut = await engine.searchKeyword('commonalpha commonbeta', {
        limit: 20,
        orFallback: true,
        orFill: 'rare',
        excludePrivate: true,
        requireSafeChunks: true,
        onKeywordIncomplete: r => incompleteReasons.push(r),
      });
      expect(rareOut).toEqual([]);
      expect(spy.seen).toEqual([]);
      expect(incompleteReasons).toEqual([]);

      const keylessOut = await engine.searchKeyword('commonalpha commonbeta', {
        limit: 20,
        orFallback: true,
        orFill: true,
        excludePrivate: true,
        requireSafeChunks: true,
      });
      expect(keylessOut.length).toBeGreaterThan(0);
      expect(spy.seen.length).toBeGreaterThan(0);
    } finally {
      spy.restore();
    }
  });

  test('mixed query queries only rare terms, preserves rarity order (ultra > medium > none) and enforces excludePrivate + sourceId', async () => {
    const spy = spyRankedStatements();
    try {
      const rows = await engine.searchKeyword('commonalpha ultrarareneedle mediumrareterm', {
        limit: 20,
        orFallback: true,
        orFill: 'rare',
        excludePrivate: true,
        requireSafeChunks: true,
        sourceId: 'default',
      });
      // Must NOT issue a broad OR scan containing 'commonalpha'
      expect(spy.seen.every(q => !q.includes('commonalpha'))).toBe(true);
      expect(spy.seen).toEqual(['ultrarareneedle', 'mediumrareterm']);
      const slugs = rows.map(r => r.slug);
      expect(slugs[0]).toBe('rare/public-hit');
      expect(slugs).not.toContain('rare/private-hit');
      expect(slugs).not.toContain('rare/foreign-hit');
      expect(slugs.some(s => s.startsWith('rare-med/'))).toBe(true);
    } finally {
      spy.restore();
    }
  });

  test('enforces exact 400 vs 401 chunk boundary on real Postgres', async () => {
    expect(RARE_TERM_CHUNK_CAP).toBe(400);
    const atCap = await engine.searchKeyword('commonalpha exactcapterm', { limit: 10, orFallback: true, orFill: 'rare' });
    expect(atCap.length).toBeGreaterThan(0);
    expect(atCap.every(r => r.slug.startsWith('cap/p-'))).toBe(true);

    const overCap = await engine.searchKeyword('commonalpha overcapterm', { limit: 10, orFallback: true, orFill: 'rare' });
    expect(overCap).toEqual([]);
  });

  test('hidden-rare semantics: deleted-only rare returns [], while live-rare behind >400 deleted chunks is still found', async () => {
    const spy = spyRankedStatements();
    try {
      const ghost = await engine.searchKeyword('commonalpha ghostrareterm', { limit: 10, orFallback: true, orFill: 'rare' });
      expect(ghost).toEqual([]);
      expect(spy.seen).toEqual([]);

      const survivor = await engine.searchKeyword('commonalpha survivorrareterm', { limit: 20, orFallback: true, orFill: 'rare' });
      expect(survivor.length).toBe(15);
      expect(survivor.every(r => r.slug.startsWith('live/s-'))).toBe(true);
      expect(spy.seen).toEqual(['survivorrareterm']);
    } finally {
      spy.restore();
    }
  });
});
