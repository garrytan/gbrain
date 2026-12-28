import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  DEFAULT_MAX_SUBQUERY_ARMS,
  DEFAULT_SUBQUERY_FUSION,
  SUBQUERY_FUSION_KEY,
  ensureSubqueryCoveragePool,
  normalizeSubqueryFusion,
  subqueryIdForIndex,
  subqueryMaxRrfFusion,
  type SubqueryLexicalArm,
} from '../../src/core/search/subquery-rrf.ts';
import type { SearchResult } from '../../src/core/types.ts';
import type { VectorArm } from '../../src/core/search/fusion-lists.ts';
import {
  KNOB_CONFIG_KEY,
  MODE_BUNDLES,
  knobsHash,
  loadOverridesFromConfig,
  resolveSearchMode,
} from '../../src/core/search/mode.ts';
import { KNOWN_CONFIG_KEYS } from '../../src/core/config.ts';
import { searchConfigValueRefusal } from '../../src/core/search/config-values.ts';
import { DEFAULT_RERANKER_MODEL } from '../../src/core/ai/defaults.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { resolveCacheSearchMode } from '../../src/core/search/hybrid/cache-stages.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
beforeEach(async () => {
  await resetPgliteState(engine);
});
afterAll(async () => {
  await engine.disconnect();
});

function row(slug: string, chunkId: number, overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    page_id: chunkId,
    slug,
    title: slug,
    type: 'note',
    chunk_id: chunkId,
    chunk_index: 0,
    chunk_text: `body for ${slug} #${chunkId}`,
    chunk_source: 'timeline',
    score: 0.5,
    stale: false,
    source_id: 'default',
    ...overrides,
  };
}

const KS = { vectorK: 60, textRrfK: 60, imageRrfK: 60, keywordK: 60, baseRrfK: 60 };

describe('search.subquery_fusion config, defaults & cache isolation (E1/F1)', () => {
  test('defaults to legacy_sum in every bundle and leaves Voyage rerank-3-lite default untouched', () => {
    expect(DEFAULT_SUBQUERY_FUSION).toBe('legacy_sum');
    expect(DEFAULT_RERANKER_MODEL).toBe('voyage:rerank-3-lite');
    for (const mode of ['conservative', 'balanced', 'tokenmax'] as const) {
      expect(MODE_BUNDLES[mode].subquery_fusion).toBe('legacy_sum');
      expect(MODE_BUNDLES[mode].reranker_model).toBe('voyage:rerank-3-lite');
    }
    expect(KNOB_CONFIG_KEY.subquery_fusion).toBe(SUBQUERY_FUSION_KEY);
    expect(KNOWN_CONFIG_KEYS).toContain(SUBQUERY_FUSION_KEY);
    expect(searchConfigValueRefusal(SUBQUERY_FUSION_KEY, 'max_rrf')).toBeNull();
    expect(searchConfigValueRefusal(SUBQUERY_FUSION_KEY, 'legacy_sum')).toBeNull();
    expect(searchConfigValueRefusal(SUBQUERY_FUSION_KEY, 'bogus')).not.toBeNull();
  });

  test('normalizeSubqueryFusion parses valid modes and ignores invalid values', () => {
    expect(normalizeSubqueryFusion('max_rrf')).toBe('max_rrf');
    expect(normalizeSubqueryFusion('  MAX_RRF  ')).toBe('max_rrf');
    expect(normalizeSubqueryFusion('legacy_sum')).toBe('legacy_sum');
    expect(normalizeSubqueryFusion('unknown')).toBeUndefined();
    expect(normalizeSubqueryFusion(null)).toBeUndefined();
    expect(normalizeSubqueryFusion(undefined)).toBeUndefined();
  });

  test('knobsHash isolates legacy_sum vs max_rrf and weights without altering default legacy hash', () => {
    const legacy = resolveSearchMode({ mode: 'balanced' });
    const legacyExplicit = resolveSearchMode({ mode: 'balanced', overrides: { subquery_fusion: 'legacy_sum' } });
    const maxRrf = resolveSearchMode({ mode: 'balanced', overrides: { subquery_fusion: 'max_rrf' } });
    const maxRrfWeighted = resolveSearchMode({
      mode: 'balanced',
      overrides: { subquery_fusion: 'max_rrf', expansion_variant_budget: 0.6 },
    });
    const maxRrfWeighted2 = resolveSearchMode({
      mode: 'balanced',
      overrides: { subquery_fusion: 'max_rrf', expansion_variant_budget: 0.8 },
    });

    expect(knobsHash(legacy)).toBe(knobsHash(legacyExplicit));
    expect(knobsHash(maxRrf)).not.toBe(knobsHash(legacy));
    expect(knobsHash(maxRrfWeighted)).not.toBe(knobsHash(maxRrf));
    expect(knobsHash(maxRrfWeighted)).not.toBe(knobsHash(maxRrfWeighted2));
  });

  test('loadOverridesFromConfig and resolveCacheSearchMode thread search.subquery_fusion into knobsHash', async () => {
    const parsed = loadOverridesFromConfig({ [SUBQUERY_FUSION_KEY]: 'max_rrf' });
    expect(parsed.subquery_fusion).toBe('max_rrf');

    const legacyCache = await resolveCacheSearchMode(engine, {});
    await engine.setConfig(SUBQUERY_FUSION_KEY, 'max_rrf');
    const maxCache = await resolveCacheSearchMode(engine, {});
    expect(legacyCache.knobsHash(legacyCache.resolvedForCache)).not.toBe(
      maxCache.knobsHash(maxCache.resolvedForCache),
    );
  });
});

describe('subqueryMaxRrfFusion — raw unnormalized per-sub-query MAX-RRF (Astra P1 #7)', () => {
  test('never ties single-arm winner with dual-arm winner (raw unnormalized MAX, normalized ONCE)', () => {
    // q0: page-dual is rank 0 in BOTH vector and keyword -> raw = 1/60 + 1/60 = 2/60
    // q1: page-single is rank 0 in vector ONLY -> raw = 1/60
    // Post-normalized MAX would tie both at 1.0! Raw MAX gives page-dual 1.0 and page-single 0.5.
    const arms: VectorArm[] = [
      { list: [row('notes/dual', 1)], role: 'original', subqueryId: subqueryIdForIndex(0) },
      { list: [row('notes/single', 2)], role: 'variant', subqueryId: subqueryIdForIndex(1) },
    ];
    const subqueryKeywordArms: SubqueryLexicalArm[] = [
      { subqueryId: 'q0', query: 'orig', role: 'original', list: [row('notes/dual', 1, { keyword_hit: true })] },
      { subqueryId: 'q1', query: 'var1', role: 'variant', list: [] },
    ];

    const out = subqueryMaxRrfFusion({
      arms,
      keywordFusionList: subqueryKeywordArms[0]!.list,
      titleFusionList: [],
      relationalList: [],
      subqueryKeywordArms,
      includeRelational: false,
      ks: KS,
      knobs: { expansionVariantBudget: null },
      applyBoost: false,
      attribute: true,
    });

    expect(out.results.map(r => r.slug)).toEqual(['notes/dual', 'notes/single']);
    expect(out.results[0]!.score).toBeCloseTo(1.0, 6);
    expect(out.results[1]!.score).toBeCloseTo(0.5, 6);
    expect(out.results[0]!.rrf?.raw).toBeCloseTo(2 / 60, 6);
    expect(out.results[1]!.rrf?.raw).toBeCloseTo(1 / 60, 6);
    expect(out.results[0]!.keyword_hit).toBe(true);
  });

  test('MAX prevents duplicate sub-queries from inflating a mediocre hit above a strong single-subquery hit', () => {
    // notes/dup appears at rank 2 in q0, q1, q2 vector only (1/62 each).
    // Under sum it would get 3/62 = 0.0484 > 2/60 = 0.0333; under MAX it stays 1/62 = 0.0161.
    const arms: VectorArm[] = [
      { list: [row('notes/a', 1), row('notes/b', 2), row('notes/dup', 3)], role: 'original', subqueryId: 'q0' },
      { list: [row('notes/c', 4), row('notes/d', 5), row('notes/dup', 3)], role: 'variant', subqueryId: 'q1' },
      { list: [row('notes/e', 6), row('notes/f', 7), row('notes/dup', 3)], role: 'variant', subqueryId: 'q2' },
    ];
    const subqueryKeywordArms: SubqueryLexicalArm[] = [
      { subqueryId: 'q0', query: 'orig', role: 'original', list: [row('notes/a', 1, { keyword_hit: true })] },
    ];

    const out = subqueryMaxRrfFusion({
      arms,
      keywordFusionList: subqueryKeywordArms[0]!.list,
      titleFusionList: [],
      relationalList: [],
      subqueryKeywordArms,
      includeRelational: false,
      ks: KS,
      knobs: { expansionVariantBudget: null },
      applyBoost: false,
      attribute: true,
    });

    expect(out.results[0]!.slug).toBe('notes/a');
    const dupRow = out.results.find(r => r.slug === 'notes/dup')!;
    expect(dupRow.rrf?.raw).toBeCloseTo(1 / 62, 6);
    expect(dupRow.score).toBeLessThan(out.results[0]!.score);
  });

  test('applies compiled-truth boost ONCE after final normalization and preserves image/clause roles', () => {
    const arms: VectorArm[] = [
      { list: [row('notes/ct', 1, { chunk_source: 'compiled_truth' })], role: 'original', subqueryId: 'q0' },
      { list: [row('notes/clause-hit', 2)], role: 'clause' },
      { list: [row('notes/img-hit', 3, { modality: 'image' })], role: 'image' },
    ];
    const out = subqueryMaxRrfFusion({
      arms,
      keywordFusionList: [],
      titleFusionList: [],
      relationalList: [],
      includeRelational: false,
      ks: { vectorK: 60, textRrfK: 60, imageRrfK: 60, keywordK: 60, baseRrfK: 60 },
      knobs: { expansionVariantBudget: 0.7 },
      applyBoost: 2.0,
      attribute: true,
    });

    const ct = out.results.find(r => r.slug === 'notes/ct')!;
    expect(ct.rrf?.compiled_truth_boost).toBe(2);
    expect(ct.score).toBeCloseTo(2.0, 6); // boosted ONCE (not 4.0)
    expect(out.results.some(r => r.slug === 'notes/clause-hit')).toBe(true);
    expect(out.results.some(r => r.slug === 'notes/img-hit')).toBe(true);
    const clause = out.results.find(r => r.slug === 'notes/clause-hit')!;
    expect(clause.rrf?.raw).toBeCloseTo(0.7 / 60, 6);
  });

  test('preserves page-level relational graph evidence across different chunks even when relational flag is omitted', () => {
    const lexHit = row('notes/graph-target', 10);
    const relOtherChunk = row('notes/graph-target', 99, {
      relational_seed: 'people/alice-example',
      relational_hop: 1,
      relational_path: ['people/alice-example', 'notes/graph-target'],
    });
    const out = subqueryMaxRrfFusion({
      arms: [{ list: [lexHit], role: 'original', subqueryId: 'q0' }],
      keywordFusionList: [lexHit],
      titleFusionList: [],
      relationalList: [relOtherChunk],
      includeRelational: true,
      ks: KS,
      knobs: { expansionVariantBudget: null },
      applyBoost: false,
    });

    const lead = out.results.find(r => r.slug === 'notes/graph-target' && r.chunk_id === 10)!;
    expect(lead.relational_seed).toBe('people/alice-example');
    expect(lead.relational_hop).toBe(1);
    expect(lead.relational_path).toEqual(['people/alice-example', 'notes/graph-target']);
  });

  test('enforces explicit maxSubqueryArms budget', () => {
    const arms: VectorArm[] = Array.from({ length: DEFAULT_MAX_SUBQUERY_ARMS + 3 }, (_, i) => ({
      list: [row(`notes/q${i}`, i + 1)],
      role: (i === 0 ? 'original' : 'variant') as 'original' | 'variant',
      subqueryId: subqueryIdForIndex(i),
    }));
    const out = subqueryMaxRrfFusion({
      arms,
      keywordFusionList: [],
      titleFusionList: [],
      relationalList: [],
      includeRelational: false,
      ks: KS,
      knobs: { expansionVariantBudget: null },
      applyBoost: false,
      maxSubqueryArms: 3,
    });

    expect(out.fusedArmCount).toBe(3);
    expect(out.results.map(r => r.slug)).toEqual(['notes/q0', 'notes/q1', 'notes/q2']);
  });

  test('ensureSubqueryCoveragePool preserves core hits and guarantees 1 candidate per sub-query in pre-rerank pool', () => {
    const candidates = [
      row('notes/core-1', 1, { score: 1.0 }),
      row('notes/core-2', 2, { score: 0.95 }),
      row('notes/core-3', 3, { score: 0.9 }),
      row('notes/core-4', 4, { score: 0.85 }),
      row('notes/q1-best', 5, { score: 0.6 }),
      row('notes/q2-best', 6, { score: 0.55 }),
    ];
    const subqueryCandidates = new Map<string, string[]>([
      ['q0', ['default:notes/core-1', 'default:notes/core-2']],
      ['q1', ['default:notes/q1-best']],
      ['q2', ['default:notes/q2-best']],
    ]);

    const pool = ensureSubqueryCoveragePool(candidates, subqueryCandidates, 4);
    expect(pool).toHaveLength(6); // no candidates dropped
    // Top 2 core hits stay at positions 0..1; q1-best and q2-best are guaranteed inside top 4 pre-rerank window!
    expect(pool.slice(0, 2).map(r => r.slug)).toEqual(['notes/core-1', 'notes/core-2']);
    const top4Slugs = new Set(pool.slice(0, 4).map(r => r.slug));
    expect(top4Slugs.has('notes/q1-best')).toBe(true);
    expect(top4Slugs.has('notes/q2-best')).toBe(true);
  });

  test('ensureSubqueryCoveragePool dynamically protects sole representatives across multi-promotion evictions', () => {
    const candidates = [
      row('notes/q0-a', 1, { score: 1.0 }),
      row('notes/q0-b', 2, { score: 0.95 }),
      row('notes/q0-c', 3, { score: 0.9 }),
      row('notes/q3-sole', 4, { score: 0.85 }),
      row('notes/q1-sole', 5, { score: 0.6 }),
      row('notes/q2-sole', 6, { score: 0.55 }),
    ];
    const subqueryCandidates = new Map<string, string[]>([
      ['q0', ['default:notes/q0-a', 'default:notes/q0-b', 'default:notes/q0-c']],
      ['q1', ['default:notes/q1-sole']],
      ['q2', ['default:notes/q2-sole']],
      ['q3', ['default:notes/q3-sole']],
    ]);

    const pool = ensureSubqueryCoveragePool(candidates, subqueryCandidates, 4);
    const top4 = new Set(pool.slice(0, 4).map(r => r.slug));
    expect(top4.has('notes/q0-a')).toBe(true);
    expect(top4.has('notes/q3-sole')).toBe(true);
    expect(top4.has('notes/q1-sole')).toBe(true);
    expect(top4.has('notes/q2-sole')).toBe(true);
  });

  test('hybridSearch end-to-end carries stable subqueryId across lexical + vector arms with salvage', async () => {
    const origSearchKeyword = engine.searchKeyword.bind(engine);
    try {
      const vecA = new Float32Array(1536); vecA[0] = 1;
      const vecB = new Float32Array(1536); vecB[1] = 1;
      const vecC = new Float32Array(1536); vecC[2] = 1;

      await engine.putPage('notes/alpha', { type: 'note', title: 'Alpha', compiled_truth: 'alpha anchor content', timeline: '' });
      await installFixtureChunks(engine, 'notes/alpha', [{ chunk_index: 0, chunk_text: 'alpha anchor content', chunk_source: 'compiled_truth', embedding: vecA }]);
      await engine.putPage('notes/beta', { type: 'note', title: 'Beta', compiled_truth: 'beta unique subterm', timeline: '' });
      await installFixtureChunks(engine, 'notes/beta', [{ chunk_index: 0, chunk_text: 'beta unique subterm', chunk_source: 'compiled_truth', embedding: vecB }]);
      await engine.putPage('notes/gamma', { type: 'note', title: 'Gamma', compiled_truth: 'gamma third term', timeline: '' });
      await installFixtureChunks(engine, 'notes/gamma', [{ chunk_index: 0, chunk_text: 'gamma third term', chunk_source: 'compiled_truth', embedding: vecC }]);

      const seenKeywordQueries: string[] = [];
      engine.searchKeyword = async (q, opts) => {
        seenKeywordQueries.push(q);
        return origSearchKeyword(q, opts);
      };

      // Enable opt-in max_rrf through the config plane and simulate q1 embed failing while q0 and q2 succeed
      await engine.setConfig(SUBQUERY_FUSION_KEY, 'max_rrf');
      const results = await hybridSearch(engine, 'alpha', {
        expansion: true,
        reranker: { enabled: false, topNIn: 30, topNOut: null, model: 'voyage:rerank-3-lite', timeoutMs: 5000 },
        expandFn: async () => ['alpha', 'beta unique', 'gamma third'],
        queryEmbedFn: async (q) => {
          if (q === 'beta unique') throw new Error('simulated variant embed error');
          if (q === 'gamma third') return vecC;
          return vecA;
        },
        explain: true,
      });

      expect(seenKeywordQueries).toContain('alpha');
      expect(seenKeywordQueries).toContain('beta unique');
      expect(seenKeywordQueries).toContain('gamma third');
      expect(results.map(r => r.slug)).toContain('notes/alpha');
      expect(results.map(r => r.slug)).toContain('notes/gamma');
      // Gamma matched BOTH lexical and vector under q2!
      const gamma = results.find(r => r.slug === 'notes/gamma')!;
      expect(gamma.keyword_hit).toBe(true);
      expect(gamma.rrf?.arms.some(a => a.arm.includes('q2'))).toBe(true);
    } finally {
      engine.searchKeyword = origSearchKeyword;
    }
  });

  test('searchVectorFallback fuses surviving subqueryKeywordArms when every vector embed fails', async () => {
    const vec0 = new Float32Array(1536); vec0[0] = 1;
    await engine.putPage('notes/alpha-anchor', { type: 'note', title: 'Alpha', compiled_truth: 'unrelated intro text', timeline: '' });
    await installFixtureChunks(engine, 'notes/alpha-anchor', [{ chunk_index: 0, chunk_text: 'unrelated intro text', chunk_source: 'compiled_truth', embedding: vec0 }]);
    await engine.putPage('notes/beta-subhit', { type: 'note', title: 'Beta', compiled_truth: 'cobalt turbine telemetry specification', timeline: '' });
    await installFixtureChunks(engine, 'notes/beta-subhit', [{ chunk_index: 0, chunk_text: 'cobalt turbine telemetry specification', chunk_source: 'compiled_truth', embedding: vec0 }]);
    await engine.setConfig(SUBQUERY_FUSION_KEY, 'max_rrf');

    let capturedDegraded: string[] = [];
    const results = await hybridSearch(engine, 'nonexistent fullphrase query', {
      expansion: true,
      reranker: { enabled: false, topNIn: 30, topNOut: null, model: 'voyage:rerank-3-lite', timeoutMs: 5000 },
      expandFn: async () => ['nonexistent fullphrase query', 'cobalt turbine telemetry'],
      queryEmbedFn: async () => { throw new Error('simulated total embed outage'); },
      onMeta: (m) => { capturedDegraded = (m.degraded ?? []).map((d) => typeof d === 'string' ? d : d.stage); },
    });

    expect(results.map(r => r.slug)).toContain('notes/beta-subhit');
    expect(capturedDegraded).not.toContain('keyword_zero');
  });

  test('rerankAndPin enforces sub-query coverage strictly inside reranker topNIn even when limit > topNIn', async () => {
    const vec0 = new Float32Array(1536); vec0[0] = 1;
    const vec1 = new Float32Array(1536); vec1[1] = 1;
    const vec2 = new Float32Array(1536); vec2[2] = 1;

    for (let i = 0; i < 4; i++) {
      await engine.putPage('notes/q0-' + i, { type: 'note', title: 'Q0 ' + i, compiled_truth: 'alpha core topic ' + i, timeline: '' });
      const v = new Float32Array(1536); v[0] = 0.99 - i * 0.01;
      await installFixtureChunks(engine, 'notes/q0-' + i, [{ chunk_index: 0, chunk_text: 'alpha core topic ' + i, chunk_source: 'compiled_truth', embedding: v }]);
    }
    await engine.putPage('notes/q1-only', { type: 'note', title: 'Q1 Only', compiled_truth: 'zirconium alloy', timeline: '' });
    await installFixtureChunks(engine, 'notes/q1-only', [{ chunk_index: 0, chunk_text: 'zirconium alloy', chunk_source: 'compiled_truth', embedding: vec1 }]);
    await engine.putPage('notes/q2-only', { type: 'note', title: 'Q2 Only', compiled_truth: 'beryllium mirror', timeline: '' });
    await installFixtureChunks(engine, 'notes/q2-only', [{ chunk_index: 0, chunk_text: 'beryllium mirror', chunk_source: 'compiled_truth', embedding: vec2 }]);

    await engine.setConfig(SUBQUERY_FUSION_KEY, 'max_rrf');
    let rerankerInputDocs: string[] = [];
    await hybridSearch(engine, 'alpha core topic', {
      limit: 6,
      expansion: true,
      reranker: {
        enabled: true,
        topNIn: 3,
        topNOut: null,
        model: 'voyage:rerank-3-lite',
        timeoutMs: 5000,
        rerankerFn: async (input) => {
          rerankerInputDocs = input.documents;
          return input.documents.map((_, index) => ({ index, relevanceScore: 1 - index * 0.1 }));
        },
      },
      expandFn: async () => ['alpha core topic', 'zirconium alloy', 'beryllium mirror'],
      queryEmbedFn: async (q) => {
        if (q === 'zirconium alloy') return vec1;
        if (q === 'beryllium mirror') return vec2;
        return vec0;
      },
    });

    expect(rerankerInputDocs).toHaveLength(3);
    expect(rerankerInputDocs.some(d => d.includes('alpha core topic'))).toBe(true);
    expect(rerankerInputDocs.some(d => d.includes('zirconium alloy'))).toBe(true);
    expect(rerankerInputDocs.some(d => d.includes('beryllium mirror'))).toBe(true);
  });

  test('pagination with offset is stable under max_rrf when reranking is disabled (no duplicates or skipped rows)', async () => {
    const vec0 = new Float32Array(1536); vec0[0] = 1;
    const vec1 = new Float32Array(1536); vec1[1] = 1;
    for (let i = 0; i < 3; i++) {
      await engine.putPage('notes/pg0-' + i, { type: 'note', title: 'PG0 ' + i, compiled_truth: 'delta signal ' + i, timeline: '' });
      const v = new Float32Array(1536); v[0] = 0.99 - i * 0.01;
      await installFixtureChunks(engine, 'notes/pg0-' + i, [{ chunk_index: 0, chunk_text: 'delta signal ' + i, chunk_source: 'compiled_truth', embedding: v }]);
    }
    await engine.putPage('notes/pg1-only', { type: 'note', title: 'PG1 Only', compiled_truth: 'tungsten filament', timeline: '' });
    await installFixtureChunks(engine, 'notes/pg1-only', [{ chunk_index: 0, chunk_text: 'tungsten filament', chunk_source: 'compiled_truth', embedding: vec1 }]);

    await engine.setConfig(SUBQUERY_FUSION_KEY, 'max_rrf');
    const opts = {
      limit: 2,
      expansion: true,
      reranker: { enabled: false, topNIn: 30, topNOut: null, model: 'voyage:rerank-3-lite', timeoutMs: 5000 },
      expandFn: async () => ['delta signal', 'tungsten filament'],
      queryEmbedFn: async (q: string) => (q === 'tungsten filament' ? vec1 : vec0),
    };
    const page1 = await hybridSearch(engine, 'delta signal', { ...opts, offset: 0 });
    const page2 = await hybridSearch(engine, 'delta signal', { ...opts, offset: 2 });
    const slugs1 = page1.map(r => r.slug);
    const slugs2 = page2.map(r => r.slug);
    expect(slugs1).toHaveLength(2);
    expect(slugs2).toHaveLength(2);
    // Page 1 and page 2 must be completely disjoint (no duplicated hit across offset boundaries!)
    const combined = new Set([...slugs1, ...slugs2]);
    expect(combined.size).toBe(4);
  });
});
