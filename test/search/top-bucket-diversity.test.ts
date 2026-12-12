/**
 * GST-6366 (harn-w3-mem: B1): calibrated post-autocut Top-5 bucket diversity cap
 * for numbered-series stems (<stem>-<digits>) and same-day conversation groups,
 * leaving standard entity folders (people/, companies/, meetings/) uncapped.
 *
 * Covers:
 * - diversityBucketKey() entity-folder exemption + numbered-series + per-day conv grouping
 * - Flat pr-101..pr-110 + conversations/ -> <=2 pr-# in Top-5 and qualified conversations/ promoted
 * - Single-bucket corpus byte-identical no-op (LoCoMo10 / LongMemEval / BEAM invariance)
 * - Score-domain-safe floor: [0, 1], raw-logit sigmoid (<0 / >1), rubric exclusion, <=0 safe no-op
 * - Identity / pin / CJK keywordTier protection
 * - Pagination invariance (offset=0..5 + offset=5..10 === offset=0..10) + monotonic scores
 * - End-to-end hybrid, keyword-only, and keyless recall (recallKeylessKeywordRows) across PGLite & Postgres
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { applyTopBucketDiversity, diversityBucketKey } from '../../src/core/search/rank-priors.ts';
import { KNOBS_HASH_VERSION } from '../../src/core/search/mode.ts';
import { markKeywordTier } from '../../src/core/search/cjk-keyword-sql.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';

let nextId = 1;
const row = (slug: string, extra: Partial<SearchResult> = {}): SearchResult => {
  const id = nextId++;
  return {
    slug,
    type: 'concept',
    title: slug,
    page_id: id,
    chunk_id: id * 10,
    chunk_index: 0,
    chunk_text: `body for ${slug}`,
    chunk_source: 'compiled_truth',
    score: 0.8,
    stale: false,
    source_id: 'default',
    ...extra,
  };
};

describe('B1 pure unit: diversityBucketKey & applyTopBucketDiversity', () => {
  test('KNOBS_HASH_VERSION bumped to invalidate pre-diversity cached rankings', () => {
    expect(KNOBS_HASH_VERSION).toBeGreaterThanOrEqual(35);
  });

  test('diversityBucketKey caps numbered-series stems and same-day conv groups, never entity folders', () => {
    expect(diversityBucketKey({ source_id: 'default', slug: 'pr-101' })).toBe('default:series:pr');
    expect(diversityBucketKey({ source_id: 'default', slug: 'pr-204' })).toBe('default:series:pr');
    expect(diversityBucketKey({ source_id: 'default', slug: 'issue-55' })).toBe('default:series:issue');
    expect(diversityBucketKey({ source_id: 'default', slug: 'history/pr-101' })).toBe('default:series:history/pr');
    expect(diversityBucketKey({ source_id: 'conversations', slug: 'conversations/claude-code/2026-10-14/claude-code-aabbccdd' }))
      .toBe('conversations:conv-day:2026-10-14');
    expect(diversityBucketKey({ source_id: 'conversations', slug: 'conversations/days/2026-10-14' }))
      .toBe('conversations:conv-day:2026-10-14');
    expect(diversityBucketKey({ source_id: 'conversations', slug: 'conversations/claude-code/2026-10-15/claude-code-11223344' }))
      .toBe('conversations:conv-day:2026-10-15');

    // Distinct standard wiki entity folders are NEVER capped
    expect(diversityBucketKey({ source_id: 'default', slug: 'people/alice-example' })).toBeNull();
    expect(diversityBucketKey({ source_id: 'default', slug: 'people/alice-1' })).toBeNull();
    expect(diversityBucketKey({ source_id: 'default', slug: 'companies/acme-example' })).toBeNull();
    expect(diversityBucketKey({ source_id: 'default', slug: 'companies/fund-1' })).toBeNull();
    expect(diversityBucketKey({ source_id: 'default', slug: 'meetings/2026-10-14-weekly-sync' })).toBeNull();
    expect(diversityBucketKey({ source_id: 'default', slug: 'meetings/sync-2' })).toBeNull();
    expect(diversityBucketKey({ source_id: 'default', slug: 'projects/alpha-launch' })).toBeNull();
    expect(diversityBucketKey({ source_id: 'default', slug: 'projects/alpha-3' })).toBeNull();
    // Non-history numbered wiki/concept/test slugs are NEVER falsely capped
    expect(diversityBucketKey({ source_id: 'default', slug: 'concepts/fixture-077' })).toBeNull();
    expect(diversityBucketKey({ source_id: 'default', slug: 'notes/chapter-3' })).toBeNull();
    expect(diversityBucketKey({ source_id: 'default', slug: 'decoy-0' })).toBeNull();
  });

  test('caps flat pr-101..pr-110 to <=2 in Top-5 and promotes qualified conversations/ & code hits', () => {
    const prs = Array.from({ length: 10 }, (_, i) => row(`pr-${101 + i}`, { score: 0.90 - i * 0.01 }));
    const conv1 = row('conversations/claude-code/2026-10-14/claude-code-aabbccdd', { source_id: 'conversations', type: 'conversation', score: 0.78 });
    const conv2 = row('conversations/claude-code/2026-10-15/claude-code-11223344', { source_id: 'conversations', type: 'conversation', score: 0.76 });
    const code1 = row('src/dataset-py', { source_id: 'code', type: 'note', score: 0.75 });
    const input = [...prs, conv1, conv2, code1];

    const out = applyTopBucketDiversity(input, { k: 5, maxPerBucket: 2 });
    const top5 = out.slice(0, 5);
    expect(top5.filter((r) => r.slug.startsWith('pr-'))).toHaveLength(2);
    expect(top5.map((r) => r.slug)).toEqual([
      'pr-101',
      'pr-102',
      conv1.slug,
      conv2.slug,
      code1.slug,
    ]);
    // Overflow rows moved to ranks 6+, never deleted
    expect(out).toHaveLength(input.length);
    expect(out.slice(5).map((r) => r.slug)).toContain('pr-103');
    // Pagination invariant & monotonic scores
    for (let i = 1; i < out.length; i++) {
      expect(out[i - 1]!.score).toBeGreaterThanOrEqual(out[i]!.score);
    }
    expect([...out.slice(0, 5), ...out.slice(5, 10)].map((r) => r.slug)).toEqual(out.slice(0, 10).map((r) => r.slug));
  });

  test('entity folders (people/, companies/, meetings/) are never capped', () => {
    const companies = [
      row('companies/acme-example', { type: 'company', score: 0.92 }),
      row('companies/widget-co', { type: 'company', score: 0.90 }),
      row('companies/globex-example', { type: 'company', score: 0.88 }),
      row('companies/initech-example', { type: 'company', score: 0.86 }),
      row('companies/umbrella-example', { type: 'company', score: 0.84 }),
      row('notes/other', { score: 0.80 }),
    ];
    const out = applyTopBucketDiversity(companies);
    expect(out).toBe(companies);
  });

  test('single-bucket corpus (chat/session-1..8) is a byte-identical no-op', () => {
    const sessions = Array.from({ length: 8 }, (_, i) => row(`chat/session-${i + 1}`, { score: 0.95 - i * 0.02 }));
    const out = applyTopBucketDiversity(sessions);
    expect(out).toBe(sessions);
  });

  test('low-score noise below calibrated floor stays unpromoted', () => {
    const prs = Array.from({ length: 6 }, (_, i) => row(`pr-${101 + i}`, { score: 0.90 - i * 0.02 }));
    const noise = row('conversations/claude-code/2026-10-14/claude-code-deadbeef', { source_id: 'conversations', score: 0.25 });
    const input = [...prs, noise];
    const out = applyTopBucketDiversity(input);
    expect(out).toBe(input);
  });

  test('score-domain safety: raw logits (<0 / >1), near-zero scores, and rubric exclusion', () => {
    // Positive & mild-negative raw logits via sigmoid normalization
    const logitPrs = [
      row('pr-1', { score: 0.02, rerank_score: 2.4 }),
      row('pr-2', { score: 0.019, rerank_score: 2.1 }),
      row('pr-3', { score: 0.018, rerank_score: 1.8 }),
      row('pr-4', { score: 0.017, rerank_score: 1.5 }),
      row('pr-5', { score: 0.016, rerank_score: 1.2 }),
    ];
    const goodLogit = row('conversations/codex/2026-10-14/codex-aaaa1111', { source_id: 'conversations', score: 0.015, rerank_score: 1.3 });
    const badLogit = row('conversations/codex/2026-10-15/codex-bbbb2222', { source_id: 'conversations', score: 0.014, rerank_score: -3.5 });
    const logitOut = applyTopBucketDiversity([...logitPrs, goodLogit, badLogit]);
    expect(logitOut.slice(0, 5).map((r) => r.slug)).toContain(goodLogit.slug);
    expect(logitOut.slice(0, 5).map((r) => r.slug)).not.toContain(badLogit.slug);

    // Very weak negative logits (sigmoid <= 0.01) never promote
    const weakLogits = [
      row('pr-1', { score: 0.02, rerank_score: -5.5 }),
      row('pr-2', { score: 0.019, rerank_score: -5.8 }),
      row('pr-3', { score: 0.018, rerank_score: -6.0 }),
      row('pr-4', { score: 0.017, rerank_score: -6.2 }),
      row('pr-5', { score: 0.016, rerank_score: -6.4 }),
      row('conversations/codex/2026-10-14/codex-cccc3333', { source_id: 'conversations', score: 0.015, rerank_score: -6.5 }),
    ];
    expect(applyTopBucketDiversity(weakLogits)).toBe(weakLogits);

    // Rubric reranker excluded from rerank domain -> falls back to r.score ratio
    const rubricRows = [
      row('pr-1', { score: 0.80, rerank_score: 3, rerank_score_kind: 'rubric' }),
      row('pr-2', { score: 0.78, rerank_score: 3, rerank_score_kind: 'rubric' }),
      row('pr-3', { score: 0.76, rerank_score: 3, rerank_score_kind: 'rubric' }),
      row('pr-4', { score: 0.74, rerank_score: 2, rerank_score_kind: 'rubric' }),
      row('pr-5', { score: 0.72, rerank_score: 2, rerank_score_kind: 'rubric' }),
      row('conversations/codex/2026-10-14/codex-dddd4444', { source_id: 'conversations', score: 0.70, rerank_score: 1, rerank_score_kind: 'rubric' }),
    ];
    const rubricOut = applyTopBucketDiversity(rubricRows);
    expect(rubricOut.slice(0, 5).map((r) => r.slug)).toContain('conversations/codex/2026-10-14/codex-dddd4444');
  });

  test('unreranked multi-arm RRF parity promotes strict lexical/semantic hits but never relaxed/fill noise', () => {
    const prs = Array.from({ length: 5 }, (_, i) =>
      row(`pr-${101 + i}`, { score: 1.25 - i * 0.02, keyword_hit: true }),
    );
    const strictConv = row('conversations/claude-code/2026-10-14/claude-code-strict', {
      source_id: 'conversations',
      score: 0.45,
      keyword_hit: true,
    });
    const relaxedNoise = row('conversations/claude-code/2026-10-15/claude-code-relaxed', {
      source_id: 'conversations',
      score: 0.45,
      keyword_hit: true,
      keyword_relaxed: true,
    });
    const fillNoise = row('conversations/claude-code/2026-10-16/claude-code-fill', {
      source_id: 'conversations',
      score: 0.45,
      keyword_hit: true,
      keyword_fill: true,
    });
    const strongSem = row('conversations/codex/2026-10-17/codex-sem', {
      source_id: 'conversations',
      score: 0.42,
      cosine: 0.68,
    });
    const thirdDoc = row('docs/dataset-indexing', {
      score: 0.44,
      keyword_hit: true,
    });
    const weakSem = row('conversations/codex/2026-10-18/codex-weak', {
      source_id: 'conversations',
      score: 0.42,
      cosine: 0.25,
    });
    const out = applyTopBucketDiversity([...prs, relaxedNoise, fillNoise, weakSem, strictConv, strongSem, thirdDoc]);
    const top5Slugs = out.slice(0, 5).map((r) => r.slug);
    expect(top5Slugs.filter((s) => s.startsWith('pr-')).length).toBe(2);
    expect(top5Slugs).toContain(strictConv.slug);
    expect(top5Slugs).toContain(strongSem.slug);
    expect(top5Slugs).toContain(thirdDoc.slug);
    expect(top5Slugs).not.toContain(relaxedNoise.slug);
    expect(top5Slugs).not.toContain(fillNoise.slug);
    expect(top5Slugs).not.toContain(weakSem.slug);
  });

  test('never displaces exact_lookup, alias_hit, qualified_alias_hit, relational_pinned, or crosses CJK keywordTier', () => {
    const pinned = [
      row('pr-1', { score: 0.95, exact_lookup: 'slug' }),
      row('pr-2', { score: 0.90, alias_hit: true }),
      row('pr-3', { score: 0.85, qualified_alias_hit: true }),
      row('pr-4', { score: 0.80, relational_pinned: true }),
      row('pr-5', { score: 0.75 }),
      row('conversations/codex/2026-10-14/codex-eeee5555', { source_id: 'conversations', score: 0.74 }),
    ];
    const out = applyTopBucketDiversity(pinned);
    expect(out[0]!.slug).toBe('pr-1');
    expect(out[1]!.slug).toBe('pr-2');
    expect(out[2]!.slug).toBe('pr-3');
    expect(out[3]!.slug).toBe('pr-4');
    // Slot 4 was unlocked pr-5 (bucket saturated) -> replaced by qualified conv
    expect(out[4]!.slug).toBe('conversations/codex/2026-10-14/codex-eeee5555');

    // CJK keywordTier protection: tier 1 candidate must NOT jump ahead of tier 2 pr-3
    const cjk = [
      markKeywordTier(row('pr-1', { score: 200.9 }), 2),
      markKeywordTier(row('pr-2', { score: 200.8 }), 2),
      markKeywordTier(row('pr-3', { score: 200.7 }), 2),
      markKeywordTier(row('pr-4', { score: 200.6 }), 2),
      markKeywordTier(row('pr-5', { score: 200.5 }), 2),
      markKeywordTier(row('conversations/codex/2026-10-14/codex-ffff6666', { source_id: 'conversations', score: 100.9 }), 1),
    ];
    expect(applyTopBucketDiversity(cjk)).toBe(cjk);
  });
});

for (const backend of testBackends()) {
  describe(`B1 end-to-end retrieval (${backend}): hybrid, keyword-only, and keyless recall`, () => {
    let engine: BrainEngine;
    let pglite: PGLiteEngine | undefined;
    let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
    let close: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      if (backend === 'postgres') template = await persistencePostgresTemplate(requirePostgresTestDatabase());
      else { pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); }
    }, 120_000);

    afterAll(async () => {
      resetGateway();
      __setEmbedTransportForTests(null);
      await template?.dispose();
      await pglite?.disconnect();
    });

    beforeEach(async () => {
      if (pglite) { engine = pglite; await disposePersistenceConsumer(engine); await resetPgliteState(pglite); }
      else { const c = await template!.clone(); engine = c.engine; close = c.close; }
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('conversations', 'conversations') ON CONFLICT (id) DO NOTHING");

      // Insert 10 flat pr-101..pr-110 pages densely matching 'ellipsis dataset indexing'
      for (let i = 0; i < 10; i++) {
        const slug = `pr-${101 + i}`;
        const repeat = 'ellipsis dataset indexing '.repeat(6 - Math.min(i, 3));
        const putPr = await dispatchToolCall(engine, 'put_page', {
          slug,
          content: `---\ntitle: PR ${101 + i} ellipsis dataset indexing\ntype: concept\n---\n# PR ${101 + i}\n\n${repeat} historical stub ${i}.\n`,
        }, { remote: false, sourceId: 'default' });
        expect(putPr.isError).not.toBe(true);
      }
      // Insert 3 archived coding session pages across 3 days matching the same terms
      for (const [day, id] of [['2026-10-14', 'aabb1122'], ['2026-10-15', 'ccdd3344'], ['2026-10-16', 'eeff5566']] as const) {
        const putConv = await dispatchToolCall(engine, 'put_page', {
          slug: `conversations/claude-code/${day}/claude-code-${id}`,
          content: [
            '---',
            `title: claude-code ${day}`,
            'type: conversation',
            `date: ${day}`,
            '---',
            '## Session Takeaway',
            '- Repo: acme-repo',
            '- Files: `src/dataset.py`',
            '- Tests: `pytest tests/test_dataset.py` (passed)',
            '',
            `**User** (${day} 10:00 AM): Fix ellipsis dataset indexing regression for dim=...`,
            `**Assistant** (${day} 10:02 AM): Fixed ellipsis dataset indexing in src/dataset.py.`,
          ].join('\n'),
        }, { remote: false, sourceId: 'conversations' });
        expect(putConv.isError).not.toBe(true);
      }
    }, 60_000);

    afterEach(async () => {
      if (close) { await disposePersistenceConsumer(engine); await close(); close = undefined; }
    });

    test('keyword-only hybridSearch caps pr-# to <=2 in Top-5 and promotes conversations/, respects search.rank_priors=false, and paginates cleanly', async () => {
      const top5 = await hybridSearch(engine, 'ellipsis dataset indexing', { limit: 5, expansion: false });
      expect(top5.length).toBe(5);
      expect(top5.filter((r) => r.slug.startsWith('pr-')).length).toBeLessThanOrEqual(2);
      expect(top5.some((r) => r.slug.startsWith('conversations/'))).toBe(true);

      // Pagination consistency: offset=0..5 + offset=5..10 === offset=0..10
      const page2 = await hybridSearch(engine, 'ellipsis dataset indexing', { limit: 5, offset: 5, expansion: false });
      const top10 = await hybridSearch(engine, 'ellipsis dataset indexing', { limit: 10, offset: 0, expansion: false });
      expect([...top5, ...page2].map((r) => r.slug)).toEqual(top10.map((r) => r.slug));

      // Gated on search.rank_priors
      await engine.setConfig('search.rank_priors', 'false');
      const offTop5 = await hybridSearch(engine, 'ellipsis dataset indexing', { limit: 5, expansion: false });
      expect(offTop5.filter((r) => r.slug.startsWith('pr-')).length).toBeGreaterThan(2);
    }, 60_000);

    test('keyless recall (recallKeylessKeywordRows) caps pr-# to <=2 in Top-5 and surfaces conversations/', async () => {
      const res = await dispatchToolCall(
        engine,
        'recall',
        { question: 'ellipsis dataset indexing', limit: 5 },
        { remote: false, localFederatedSourceIds: ['default', 'conversations'] },
      );
      expect(res.isError).not.toBe(true);
      const body = JSON.parse(res.content[0]!.text!) as { results: Array<{ slug: string }> };
      expect(body.results.length).toBe(5);
      expect(body.results.filter((r) => r.slug.startsWith('pr-')).length).toBeLessThanOrEqual(2);
      expect(body.results.some((r) => r.slug.startsWith('conversations/'))).toBe(true);
    }, 60_000);

    test('embedded hybridSearch (vector + keyword + title) caps pr-# to <=2 in Top-5 and surfaces conversations/', async () => {
      const dims = 1536;
      const unitVec = new Array<number>(dims).fill(0);
      unitVec[0] = 1;
      configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: dims, env: { OPENAI_API_KEY: 'test' } });
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
        embeddings: values.map(() => unitVec),
      })) as never);
      const vecLiteral = '[' + unitVec.join(',') + ']';
      await engine.executeRaw('UPDATE content_chunks SET embedding = $1::vector', [vecLiteral]);

      const top5 = await hybridSearch(engine, 'ellipsis dataset indexing', { limit: 5, expansion: false });
      expect(top5.length).toBe(5);
      expect(top5.filter((r) => r.slug.startsWith('pr-')).length).toBeLessThanOrEqual(2);
      expect(top5.some((r) => r.slug.startsWith('conversations/'))).toBe(true);
      __setEmbedTransportForTests(null);
    }, 60_000);

    test('cross-block CJK pagination (50 pr-* in block 0 + 1 alternative in block 1) never repeats or drops across offset=50', async () => {
      // Keep titles free of the CJK query terms so the tiered CJK keyword arm runs without title fusion (GST-4141 block path).
      // 50 pr-* pages repeat the two terms 4x (filling block 0); 1 non-PR page repeats them 1x (same tier, rank 51 in block 1).
      const kw = '部署策略 索引缓存';
      for (let i = 1; i <= 50; i++) {
        const slug = `pr-${300 + i}`;
        const body = `${kw} `.repeat(4) + `record ${i}`;
        const res = await dispatchToolCall(engine, 'put_page', {
          slug,
          content: `---\ntitle: PR ${300 + i}\ntype: concept\n---\n# PR ${300 + i}\n\n${body}\n`,
        }, { remote: false, sourceId: 'default' });
        expect(res.isError).not.toBe(true);
      }
      const altRes = await dispatchToolCall(engine, 'put_page', {
        slug: 'notes/cjk-cross-block-alt',
        content: `---\ntitle: Alternative Note\ntype: concept\n---\n# Alternative Note\n\n${kw} summary.\n`,
      }, { remote: false, sourceId: 'default' });
      expect(altRes.isError).not.toBe(true);

      const seen: string[] = [];
      for (let offset = 0; offset < 51; offset++) {
        const rows = await hybridSearch(engine, kw, { limit: 1, offset, expansion: false });
        expect(rows).toHaveLength(1);
        seen.push(rows[0]!.slug);
      }
      expect(new Set(seen).size).toBe(51);
      expect(seen[50]).toBe('notes/cjk-cross-block-alt');
    }, 60_000);
  });
}
