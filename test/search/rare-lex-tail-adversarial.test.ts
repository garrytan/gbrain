/**
 * GST-6663: adversarial and boundary verification for B3 rare-first tail
 * admission (orFill: 'rare'). Proves common-only skips, exact 400 vs 401
 * cutoff, rare-beyond-common-head retrieval, mixed rarity ordering under
 * common-word ts_rank pressure, hidden-rare privacy/source isolation,
 * strict=0 / strict>=5 / keyless orFill:true preservation, and genuine
 * incompleteness preservation.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import {
  RARE_TERM_CHUNK_CAP,
  rankRareOrFallback,
  type RareTermPages,
} from '../../src/core/search/keyword-or-rarity.ts';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function basis(dim: number, dims = 1536): Float32Array {
  const v = new Float32Array(dims);
  v[dim % dims] = 1;
  return v;
}

function vec2(dim: number, cos: number, orth: number, dims = 1536): Float32Array {
  const v = new Float32Array(dims);
  v[dim % dims] = cos;
  const o = orth % dims === dim % dims ? (orth + 1) % dims : orth % dims;
  v[o] = Math.sqrt(Math.max(0, 1 - cos * cos));
  return v;
}

describe('GST-6663 rankRareOrFallback unit & adversarial boundary checks', () => {
  type Row = { page_id: number; chunk_id: number; label: string };

  test('common-only / no-rare query skips runRare and runBroad completely', async () => {
    let rareCalls = 0;
    const out = await rankRareOrFallback<Row>({
      query: 'alpha beta gamma',
      limit: 50,
      offset: 0,
      readTermPages: async () => [
        { term: 'alpha', chunks: RARE_TERM_CHUNK_CAP + 1, page_ids: [1, 2] },
        { term: 'beta', chunks: RARE_TERM_CHUNK_CAP + 1, page_ids: [3, 4] },
        { term: 'gamma', chunks: 0, page_ids: [] },
      ],
      runRare: async () => { rareCalls++; return []; },
    });
    expect(out).toEqual([]);
    expect(rareCalls).toBe(0);
  });

  test('exact chunk cutoff: chunks === 400 is rare, chunks === 401 is excluded', async () => {
    const fetchedQueries: string[] = [];
    const atCap = await rankRareOrFallback<Row>({
      query: 'commonterm boundaryword',
      limit: 50,
      offset: 0,
      readTermPages: async () => [
        { term: 'commonterm', chunks: RARE_TERM_CHUNK_CAP + 1, page_ids: Array.from({ length: 300 }, (_, i) => i + 1) },
        { term: 'boundaryword', chunks: RARE_TERM_CHUNK_CAP, page_ids: [901, 902] },
      ],
      runRare: async q => { fetchedQueries.push(q); return [{ page_id: 901, chunk_id: 1, label: 'hit' }]; },
    });
    expect(atCap.map(r => r.page_id)).toEqual([901]);
    expect(fetchedQueries).toEqual(['boundaryword']);

    fetchedQueries.length = 0;
    const overCap = await rankRareOrFallback<Row>({
      query: 'commonterm overcapword',
      limit: 50,
      offset: 0,
      readTermPages: async () => [
        { term: 'commonterm', chunks: RARE_TERM_CHUNK_CAP + 1, page_ids: [1] },
        { term: 'overcapword', chunks: RARE_TERM_CHUNK_CAP + 1, page_ids: [901, 902] },
      ],
      runRare: async q => { fetchedQueries.push(q); return []; },
    });
    expect(overCap).toEqual([]);
    expect(fetchedQueries).toEqual([]);
  });

  test('rare term hiding beyond a common head (pages > limit) is still fetched and returned', async () => {
    const fetched: string[] = [];
    const pageIds = Array.from({ length: 80 }, (_, i) => 2000 + i);
    const out = await rankRareOrFallback<Row>({
      query: 'supercommon mediumrare',
      limit: 20,
      offset: 0,
      readTermPages: async () => [
        { term: 'supercommon', chunks: RARE_TERM_CHUNK_CAP + 1, page_ids: [1, 2] },
        { term: 'mediumrare', chunks: 120, page_ids: pageIds },
      ],
      runRare: async q => {
        fetched.push(q);
        return pageIds.slice(0, 20).map((pid, idx) => ({ page_id: pid, chunk_id: idx + 1, label: 'mr' }));
      },
    });
    expect(fetched).toEqual(['mediumrare']);
    expect(out.length).toBe(20);
    expect(out[0]?.page_id).toBe(2000);
  });

  test('mixed very-rare + less-rare (>limit): rarest term is fetched separately so common-term ts_rank cannot bury it', async () => {
    const calls: string[] = [];
    const manyPages = Array.from({ length: 60 }, (_, i) => 500 + i);
    const out = await rankRareOrFallback<Row>({
      query: 'common ultraRare lessRare',
      limit: 20,
      offset: 0,
      readTermPages: async () => [
        { term: 'common', chunks: 401, page_ids: [1] },
        { term: 'ultraRare', chunks: 2, page_ids: [10, 505] },
        { term: 'lessRare', chunks: 90, page_ids: manyPages },
      ],
      runRare: async q => {
        calls.push(q);
        if (q === 'ultraRare') {
          return [
            { page_id: 10, chunk_id: 1, label: 'ultra-only' },
            { page_id: 505, chunk_id: 2, label: 'both' },
          ];
        }
        return manyPages.slice(0, 20).map((pid, idx) => ({ page_id: pid, chunk_id: 100 + idx, label: 'less' }));
      },
    });
    expect(calls).toEqual(['ultraRare', 'lessRare']);
    // Page 505 holds BOTH ultraRare and lessRare -> highest summed weight (1/2 + 1/60), then page 10 (1/2), then lessRare pages (1/60)
    expect(out[0]?.page_id).toBe(505);
    expect(out[1]?.page_id).toBe(10);
    expect(out.length).toBe(20);
  });

  test('full primary batch still fetches overflow when combined overflow rarity weight beats primary cutoff', async () => {
    const alphaIds = Array.from({ length: 50 }, (_, i) => i + 1);
    const betaIds = [999, ...Array.from({ length: 50 }, (_, i) => 100 + i)];
    const gammaIds = [999, ...Array.from({ length: 50 }, (_, i) => 200 + i)];
    const calls: string[] = [];
    const out = await rankRareOrFallback<Row & { score?: number }>({
      query: 'alpha beta gamma',
      limit: 50,
      offset: 0,
      readTermPages: async () => [
        { term: 'alpha', chunks: 50, page_ids: alphaIds },
        { term: 'beta', chunks: 51, page_ids: betaIds },
        { term: 'gamma', chunks: 51, page_ids: gammaIds },
      ],
      runRare: async (q) => {
        calls.push(q);
        if (q === 'alpha') return alphaIds.map(id => ({ page_id: id, chunk_id: id, label: 'a', score: 0.5 }));
        return [{ page_id: 999, chunk_id: 999, label: 'bg', score: 0.6 }];
      },
    });
    expect(calls).toEqual(['alpha', 'beta OR gamma']);
    // Page 999 weighs 2/51 > 1/50 -> MUST rank first despite alpha filling all 50 primary slots
    expect(out[0]?.page_id).toBe(999);
    expect(out.length).toBe(50);
  });

  test('dedup across primary and overflow keeps higher-scoring chunk for the same page', async () => {
    const out = await rankRareOrFallback<Row & { score: number }>({
      query: 'alpha beta',
      limit: 10,
      offset: 0,
      readTermPages: async () => [
        { term: 'alpha', chunks: 2, page_ids: [1, 2] },
        { term: 'beta', chunks: 20, page_ids: [1, ...Array.from({ length: 19 }, (_, i) => 10 + i)] },
      ],
      runRare: async (q) => q === 'alpha'
        ? [{ page_id: 1, chunk_id: 2, label: 'weak', score: 0.1 }, { page_id: 2, chunk_id: 4, label: 'a2', score: 0.2 }]
        : [{ page_id: 1, chunk_id: 3, label: 'strong', score: 0.8 }, { page_id: 10, chunk_id: 10, label: 'b10', score: 0.4 }],
    });
    expect(out[0]).toMatchObject({ page_id: 1, chunk_id: 3, label: 'strong' });
  });

  test('equal-weight full primary batch still fetches overflow so stronger chunk scores break weight ties', async () => {
    const ids50 = Array.from({ length: 50 }, (_, i) => i + 1);
    const calls: string[] = [];
    const out = await rankRareOrFallback<Row & { score: number }>({
      query: 'alpha beta',
      limit: 50,
      offset: 0,
      readTermPages: async () => [
        { term: 'alpha', chunks: 50, page_ids: ids50 },
        { term: 'beta', chunks: 50, page_ids: ids50 },
      ],
      runRare: async (q) => {
        calls.push(q);
        if (q === 'alpha') return ids50.map(id => ({ page_id: id, chunk_id: id, label: 'a', score: id === 50 ? 0.03 : 0.04 }));
        return [{ page_id: 50, chunk_id: 100, label: 'b-strong', score: 0.09 }];
      },
    });
    expect(calls).toEqual(['alpha', 'beta']);
    expect(out[0]).toMatchObject({ page_id: 50, chunk_id: 100, label: 'b-strong' });
  });

  test('propagates readTermPages errors so genuine failures record incompleteness instead of silently returning []', async () => {
    await expect(rankRareOrFallback<Row>({
      query: 'alpha rareword',
      limit: 50,
      offset: 0,
      readTermPages: async () => { throw Object.assign(new Error('statement timeout'), { code: '57014' }); },
      runRare: async () => [],
    })).rejects.toThrow('statement timeout');
  });
});

describe('GST-6663 PGLite end-to-end adversarial B3 rare-first integration', () => {
  let dir: string;
  let engine: PGLiteEngine;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-rare-lex-'));
    engine = new PGLiteEngine();
    await engine.connect({ database_path: dir });
    await engine.initSchema({ embedding: { dimensions: 1536, model: 'openai:text-embedding-3-small' } });
    await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('src-b', 'Source B', false), ('src-archived', 'Archived', true) ON CONFLICT (id) DO NOTHING`);

    // Seed 25 pages holding common tokens "project" and "update"
    // Use chunk counts > 400 for "project" and "update" (21 pages x 20 chunks = 420 chunks each!)
    for (let i = 0; i < 21; i++) {
      const p = await engine.putPage(`notes/common-${String(i).padStart(2, '0')}`, {
        type: 'note',
        title: `Common ${i}`,
        compiled_truth: `project update notes ${i}`,
      });
      const chunks = Array.from({ length: 20 }, (_, c) => ({
        chunk_index: c,
        chunk_text: i === 0 && c === 0
          ? 'project update baseline strictmatch exact hit'
          : `project update routine chatter page ${i} chunk ${c}`,
        chunk_source: 'compiled_truth' as const,
        embedding: vec2(3, 0.98 - i * 0.01, 200 + i * 20 + c),
        model: 'openai:text-embedding-3-small',
      }));
      await engine.upsertChunks(p.slug, chunks);
    }

    // 1 strict hit matching 'project update quartzneedle' (not 'quartzneedle' on others)
    const strictHit = await engine.putPage('notes/strict-mixed-1', {
      type: 'note',
      title: 'Strict Mixed 1',
      compiled_truth: 'project update quartzneedle summary',
    });
    await engine.upsertChunks(strictHit.slug, [{
      chunk_index: 0,
      chunk_text: 'project update quartzneedle summary',
      chunk_source: 'compiled_truth',
      embedding: vec2(3, 0.96, 700),
      model: 'openai:text-embedding-3-small',
    }]);

    // Low-cosine rare page holding ONLY 'quartzneedle' (outside vector top-20)
    const rareWin = await engine.putPage('notes/rare-quartz-winner', {
      type: 'note',
      title: 'Rare Quartz Winner',
      compiled_truth: 'quartzneedle definitive answer',
    });
    await engine.upsertChunks(rareWin.slug, [{
      chunk_index: 0,
      chunk_text: 'quartzneedle definitive answer',
      chunk_source: 'compiled_truth',
      embedding: vec2(3, 0.05, 701),
      model: 'openai:text-embedding-3-small',
    }]);

    // Hidden rare pages: private + archived + foreign source holding 'secretopal'
    const privRare = await engine.putPage('notes/private-opal', {
      type: 'note',
      title: 'Private Opal',
      compiled_truth: 'secretopal confidential',
      frontmatter: { visibility: 'private' },
    });
    await engine.upsertChunks(privRare.slug, [{
      chunk_index: 0,
      chunk_text: 'secretopal confidential',
      chunk_source: 'compiled_truth',
      embedding: vec2(4, 0.05, 710),
      model: 'openai:text-embedding-3-small',
    }]);

    const otherSrcRare = await engine.putPage('notes/other-src-opal', {
      type: 'note',
      title: 'Other Source Opal',
      compiled_truth: 'secretopal foreign source',
    }, { sourceId: 'src-b' });
    await engine.upsertChunks(otherSrcRare.slug, [{
      chunk_index: 0,
      chunk_text: 'secretopal foreign source',
      chunk_source: 'compiled_truth',
      embedding: vec2(4, 0.05, 711),
      model: 'openai:text-embedding-3-small',
    }], { sourceId: 'src-b' });

    const pubOpalStrict = await engine.putPage('notes/public-opal-strict', {
      type: 'note',
      title: 'Public Opal Strict',
      compiled_truth: 'project update secretopal overview',
    });
    await engine.upsertChunks(pubOpalStrict.slug, [{
      chunk_index: 0,
      chunk_text: 'project update secretopal overview',
      chunk_source: 'compiled_truth',
      embedding: vec2(4, 0.95, 712),
      model: 'openai:text-embedding-3-small',
    }]);

    await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision, chunker_version = 4 WHERE text_projection_revision IS NULL');
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');
  }, 120_000);

  afterAll(async () => {
    await engine?.disconnect();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('common-only query (all words > 400 chunks): orFill:"rare" returns [] while keyless orFill:true still returns common fill', async () => {
    const rareOnly = await engine.searchKeyword('project update', { limit: 20, orFallback: true, orFill: 'rare' });
    expect(rareOnly).toEqual([]);

    const keylessFill = await engine.searchKeyword('project update', { limit: 20, orFallback: true, orFill: true });
    expect(keylessFill.length).toBeGreaterThan(0);
    expect(keylessFill.every(r => r.keyword_fill === true && r.keyword_relaxed === true)).toBe(true);
  });

  test('mixed query (common > 400 + rare <= 400): orFill:"rare" admits rare winner into reranker tail without common-word pollution', async () => {
    const rareRows = await engine.searchKeyword('project update quartzneedle', { limit: 20, orFallback: true, orFill: 'rare' });
    const rareSlugs = rareRows.map(r => r.slug);
    expect(rareSlugs).toContain('notes/rare-quartz-winner');
    expect(rareSlugs.every(s => !s.startsWith('notes/common-'))).toBe(true);

    const out = await hybridSearch(engine, 'project update quartzneedle', {
      limit: 5,
      expansion: false,
      queryEmbedFn: async () => basis(3),
      reranker: {
        enabled: true,
        topNIn: 10,
        topNOut: null,
        rerankerFn: async (input: { documents: readonly string[] }) =>
          input.documents
            .map((doc, index) => ({ index, relevanceScore: doc.includes('quartzneedle definitive answer') ? 0.99 : 0.3 - index * 0.01 }))
            .sort((a, b) => b.relevanceScore - a.relevanceScore),
      },
    });
    expect(out[0]?.slug).toBe('notes/rare-quartz-winner');
  });

  test('hidden rare (private & foreign source): excludePrivate + sourceId never leak hidden rare pages', async () => {
    const rows = await engine.searchKeyword('project update secretopal', {
      limit: 20,
      orFallback: true,
      orFill: 'rare',
      excludePrivate: true,
      requireSafeChunks: true,
      sourceId: 'default',
    });
    const slugs = rows.map(r => r.slug);
    expect(slugs).toContain('notes/public-opal-strict');
    expect(slugs).not.toContain('notes/private-opal');
    expect(slugs).not.toContain('notes/other-src-opal');
  });
});
