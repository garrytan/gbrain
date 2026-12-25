import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';
import { hybridSearch } from '../src/core/search/hybrid.ts';
import { prepareSemanticCache } from '../src/core/search/hybrid/cache-stages.ts';
import { knobsHash, resolveSearchMode } from '../src/core/search/mode.ts';
import { applyRankPriors, rankPriors } from '../src/core/search/rank-priors.ts';
import {
  STATUS_PRIORS_KEY,
  matchStatusPrior,
  normalizeStatusPriorsKey,
  parseStatusPriors,
  queryMentionsStatus,
  resolveStatusPriors,
  statusPriorsConfigError,
} from '../src/core/search/status-priors.ts';
import { rawScoreBeforeSupersede, stripSuperseded } from '../src/core/ops/recall-collapse.ts';
import type { SearchResult } from '../src/core/types.ts';
import { basisEmbedding } from '../src/eval/deterministic-embed.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const DIM = 1536;

function row(overrides: Partial<SearchResult> & { slug: string; score: number }): SearchResult {
  const base: SearchResult = {
    page_id: 1,
    slug: overrides.slug,
    type: 'deal',
    title: overrides.slug,
    chunk_id: 1,
    chunk_index: 0,
    chunk_text: 'sample chunk',
    chunk_source: 'compiled_truth',
    score: overrides.score,
    stale: false,
  };
  return Object.assign(base, overrides);
}

describe('search.status_priors parser and config validation', () => {
  test('registers search.status_priors in KNOWN_CONFIG_KEYS', () => {
    expect(KNOWN_CONFIG_KEYS.includes(STATUS_PRIORS_KEY)).toBe(true);
  });

  test('parses empty/unset/none as empty map', () => {
    expect(parseStatusPriors(undefined)).toEqual({});
    expect(parseStatusPriors(null)).toEqual({});
    expect(parseStatusPriors('')).toEqual({});
    expect(parseStatusPriors('   ')).toEqual({});
    expect(parseStatusPriors('none')).toEqual({});
    expect(parseStatusPriors(' NONE ')).toEqual({});
  });

  test('parses valid status:factor pairs with lowercase normalization', () => {
    expect(parseStatusPriors('retired:0.5,retracted:0.3')).toEqual({ retired: 0.5, retracted: 0.3 });
    expect(parseStatusPriors(' RETIRED : 0.45 , Retracted:0.25 ')).toEqual({ retired: 0.45, retracted: 0.25 });
    expect(parseStatusPriors('retired:0.5,retired:0.4')).toEqual({ retired: 0.4 });
  });

  test('rejects invalid syntax or out-of-range factors in statusPriorsConfigError', () => {
    expect(statusPriorsConfigError('')).toBeNull();
    expect(statusPriorsConfigError('none')).toBeNull();
    expect(statusPriorsConfigError('retired:0.5,retracted:0.3')).toBeNull();
    expect(statusPriorsConfigError('closed-gifted:0.6')).toBeNull();

    for (const bad of [
      'retired',
      'retired:0',
      'retired:1',
      'retired:1.2',
      'retired:-0.5',
      'retired:abc',
      'retired:0.5x',
      'retired:0.5,',
      ':0.5',
      'bad name:0.5',
    ]) {
      expect(statusPriorsConfigError(bad)).not.toBeNull();
      expect(parseStatusPriors(bad)).toEqual(bad === 'retired:0.5,' ? { retired: 0.5 } : {});
    }
  });

  test('matchStatusPrior and queryMentionsStatus normalize whitespace and case', () => {
    const priors = parseStatusPriors('retired:0.5,retracted:0.3,closed-gifted:0.4');
    expect(matchStatusPrior('retired', priors)).toBe(0.5);
    expect(matchStatusPrior('  RETIRED  ', priors)).toBe(0.5);
    expect(matchStatusPrior('Retracted', priors)).toBe(0.3);
    expect(matchStatusPrior('active', priors)).toBe(1);
    expect(matchStatusPrior(undefined, priors)).toBe(1);
    expect(matchStatusPrior('retired', undefined)).toBe(1);

    expect(queryMentionsStatus('which deals were retired', 'retired')).toBe(true);
    expect(queryMentionsStatus('show me the deals we retired.', 'retired')).toBe(true);
    expect(queryMentionsStatus('retired.v2', 'retired')).toBe(false);
    expect(queryMentionsStatus('list RETIRED proposals', 'retired')).toBe(true);
    expect(queryMentionsStatus('closed-gifted deals', 'closed-gifted')).toBe(true);
    expect(queryMentionsStatus('retirement savings plan', 'retired')).toBe(false);
  });

  test('resolveStatusPriors handles per-call overrides including explicit empty {}', () => {
    expect(resolveStatusPriors(undefined, 'retired:0.5')).toEqual({ retired: 0.5 });
    expect(resolveStatusPriors({}, 'retired:0.5')).toBeUndefined();
    expect(resolveStatusPriors({ RETIRED: 0.4 }, 'retired:0.5')).toEqual({ retired: 0.4 });
    expect(resolveStatusPriors({ retired: 2 }, 'retired:0.5')).toEqual({ retired: 0.5 });
  });

  test('normalizeStatusPriorsKey is order-independent, exact, and empty when unset', () => {
    expect(normalizeStatusPriorsKey(undefined)).toBe('');
    expect(normalizeStatusPriorsKey({})).toBe('');
    expect(normalizeStatusPriorsKey({ retracted: 0.3, retired: 0.5 }))
      .toBe(normalizeStatusPriorsKey({ retired: 0.5, retracted: 0.3 }));
    expect(normalizeStatusPriorsKey({ RETIRED: 0.5 })).toBe('retired:0.5');
    expect(normalizeStatusPriorsKey({ retired: 0.50001 })).not.toBe(normalizeStatusPriorsKey({ retired: 0.50004 }));
  });
});

describe('knobsHash isolation for search.status_priors', () => {
  test('omitting or empty statusPriors leaves default knobsHash bit-identical', () => {
    const knobs = resolveSearchMode({ mode: 'balanced' });
    const base = knobsHash(knobs);
    const empty = knobsHash(knobs, { statusPriors: normalizeStatusPriorsKey({}) || undefined });
    expect(empty).toBe(base);
  });

  test('configured statusPriors changes knobsHash and canonicalizes entry order', () => {
    const knobs = resolveSearchMode({ mode: 'balanced' });
    const base = knobsHash(knobs);
    const h1 = knobsHash(knobs, { statusPriors: normalizeStatusPriorsKey(parseStatusPriors('retired:0.5,retracted:0.3')) });
    const h2 = knobsHash(knobs, { statusPriors: normalizeStatusPriorsKey(parseStatusPriors('retracted:0.3,retired:0.5')) });
    const h3 = knobsHash(knobs, { statusPriors: normalizeStatusPriorsKey(parseStatusPriors('retired:0.4,retracted:0.3')) });
    expect(h1).not.toBe(base);
    expect(h1).toBe(h2);
    expect(h3).not.toBe(h1);
  });
});

describe('applyRankPriors status_priors unit behavior', () => {
  const priors = { retired: 0.5, retracted: 0.3 };

  test('empty statusPriors is an exact no-op', () => {
    const rows = [
      row({ page_id: 1, slug: 'deals/old', score: 1.2, status: 'retired' }),
      row({ page_id: 2, slug: 'deals/live', score: 0.9 }),
    ];
    expect(applyRankPriors(rows, 'active consulting deals', { statusPriors: {} })).toBe(rows);
  });

  test('unreranked list demotes retired row below unpenalized competitor and stamps status_prior', () => {
    const rows = [
      row({ page_id: 1, slug: 'deals/acme-example-platform', score: 1.0, status: ' Retired ' }),
      row({ page_id: 2, slug: 'meetings/acme-example-notes', score: 0.7 }),
    ];
    const out = applyRankPriors(rows, 'acme-example platform proposal', { statusPriors: priors });
    expect(out.map(r => r.slug)).toEqual(['meetings/acme-example-notes', 'deals/acme-example-platform']);
    expect(out[1]!.rank_prior).toBeCloseTo(0.5, 6);
    expect(out[1]!.status_prior).toBeCloseTo(0.5, 6);
    expect(out[1]!.score).toBeCloseTo(0.5, 6);
  });

  test('reranked list demotes retired row using rerank_score (positive and negative)', () => {
    const pos = [
      row({ page_id: 1, slug: 'deals/old', score: 0.9, rerank_score: 0.8, status: 'retired' }),
      row({ page_id: 2, slug: 'deals/live', score: 0.8, rerank_score: 0.6 }),
    ];
    const outPos = applyRankPriors(pos, 'consulting proposal', { statusPriors: priors });
    expect(outPos.map(r => r.slug)).toEqual(['deals/live', 'deals/old']);
    expect(outPos[1]!.rank_score).toBeCloseTo(0.4, 6);
    expect(outPos[1]!.status_prior).toBeCloseTo(0.5, 6);

    const neg = [
      row({ page_id: 1, slug: 'deals/old', score: 0.9, rerank_score: -0.4, status: 'retired' }),
      row({ page_id: 2, slug: 'deals/live', score: 0.8, rerank_score: -0.6 }),
    ];
    const outNeg = applyRankPriors(neg, 'consulting proposal', { statusPriors: priors });
    expect(outNeg.map(r => r.slug)).toEqual(['deals/live', 'deals/old']);
    expect(outNeg[1]!.rank_score).toBeCloseTo(-0.8, 6);
  });

  test('competitor gate keeps list unchanged when no unpenalized competitor exists', () => {
    const rows = [
      row({ page_id: 1, slug: 'deals/old-a', score: 1.0, status: 'retired' }),
      row({ page_id: 2, slug: 'deals/old-b', score: 0.8, status: 'retracted' }),
    ];
    expect(rankPriors(rows, 'old deals', { statusPriors: priors })).toEqual([1, 1]);
    expect(applyRankPriors(rows, 'old deals', { statusPriors: priors })).toBe(rows);
  });

  test('exact slug lookup is exempt', () => {
    const rows = [
      row({ page_id: 1, slug: 'deals/acme-example-platform', score: 1.0, status: 'retired', exact_lookup: 'slug' }),
      row({ page_id: 2, slug: 'meetings/acme-example', score: 0.8 }),
    ];
    const out = applyRankPriors(rows, 'deals/acme-example-platform', { statusPriors: priors });
    expect(out[0]!.slug).toBe('deals/acme-example-platform');
    expect(out[0]!.rank_prior).toBeUndefined();
  });

  test('history, explicit prior-version, and explicit status-mention queries lift status demotion', () => {
    const rows = [
      row({ page_id: 1, slug: 'deals/acme-example-platform', score: 1.0, status: 'retired' }),
      row({ page_id: 2, slug: 'meetings/acme-example', score: 0.8 }),
    ];
    expect(rankPriors(rows, 'history of acme-example proposal', { statusPriors: priors })).toEqual([1, 1]);
    expect(rankPriors(rows, 'what was the original pricing for acme-example', { statusPriors: priors })).toEqual([1, 1]);
    expect(rankPriors(rows, 'which deals were retired', { statusPriors: priors })).toEqual([1, 1]);
    expect(rankPriors(rows, 'list retired proposals', { statusPriors: priors })).toEqual([1, 1]);
  });

  test('combines with supersede_penalty via Math.min instead of multiplying twice, and recall-collapse preserves status_prior', () => {
    const unrerankedSame = [
      row({ page_id: 1, slug: 'notes/old', score: 0.5, superseded: true, supersede_penalty: 0.5, status: 'retired' }),
      row({ page_id: 2, slug: 'notes/live', score: 0.4 }),
    ];
    const outSame = applyRankPriors(unrerankedSame, 'pricing strategy', { statusPriors: priors });
    expect(outSame[0]!.slug).toBe('notes/old');
    expect(outSame[0]!.score).toBeCloseTo(0.5, 6);
    expect(outSame[0]!.status_prior).toBeCloseTo(0.5, 6);
    expect(rawScoreBeforeSupersede(outSame[0]!)).toBeCloseTo(1.0, 6);
    stripSuperseded(outSame[0]!);
    expect(outSame[0]!.score).toBeCloseTo(0.5, 6);

    const unrerankedStronger = [
      row({ page_id: 1, slug: 'notes/old', score: 0.5, superseded: true, supersede_penalty: 0.5, status: 'retracted' }),
      row({ page_id: 2, slug: 'notes/live', score: 0.4 }),
    ];
    const outStronger = applyRankPriors(unrerankedStronger, 'pricing strategy', { statusPriors: priors });
    expect(outStronger.map(r => r.slug)).toEqual(['notes/live', 'notes/old']);
    expect(outStronger[1]!.score).toBeCloseTo(0.3, 6);
    expect(outStronger[1]!.status_prior).toBeCloseTo(0.3, 6);
    expect(rawScoreBeforeSupersede(outStronger[1]!)).toBeCloseTo(1.0, 6);
    stripSuperseded(outStronger[1]!);
    expect(outStronger[1]!.score).toBeCloseTo(0.3, 6);

    const rerankedBoth = [
      row({ page_id: 1, slug: 'notes/old', score: 0.5, rerank_score: 1.0, superseded: true, supersede_penalty: 0.5, status: 'retracted' }),
      row({ page_id: 2, slug: 'notes/live', score: 0.4, rerank_score: 0.4 }),
    ];
    const outReranked = applyRankPriors(rerankedBoth, 'pricing strategy', { statusPriors: priors });
    expect(outReranked.map(r => r.slug)).toEqual(['notes/live', 'notes/old']);
    expect(outReranked[1]!.rank_prior).toBeCloseTo(0.3, 6);
    expect(outReranked[1]!.rank_score).toBeCloseTo(0.3, 6);
    expect(rawScoreBeforeSupersede(outReranked[1]!)).toBeCloseTo(1.0, 6);
    stripSuperseded(outReranked[1]!);
    expect(outReranked[1]!.score).toBeCloseTo(1.0, 6);
  });

  test('does not cascade status demotion to derived atoms without status', () => {
    const rows = [
      row({ page_id: 1, type: 'atom', slug: 'atoms/2026-08-01/lesson-from-deal', score: 0.95 }),
      row({ page_id: 2, type: 'deal', slug: 'deals/acme-example-platform', score: 0.9, status: 'retired' }),
    ];
    const out = applyRankPriors(rows, 'acme-example lesson', { statusPriors: priors });
    expect(out[0]!.slug).toBe('atoms/2026-08-01/lesson-from-deal');
    expect(out[0]!.rank_prior).toBeUndefined();
    expect(out[1]!.rank_prior).toBeCloseTo(0.5, 6);
  });
});

async function seedEmbeddedPage(
  engine: BrainEngine,
  slug: string,
  title: string,
  text: string,
  dim: number,
  frontmatter?: Record<string, unknown>,
): Promise<void> {
  await engine.putPage(slug, { type: 'note', title, compiled_truth: text, frontmatter });
  await installFixtureChunks(engine, slug, [{
    chunk_index: 0,
    chunk_text: text,
    chunk_source: 'compiled_truth',
    embedding: basisEmbedding(dim, DIM),
    token_count: 14,
  }]);
}

for (const kind of testBackends()) {
  describe(`search.status_priors integration in hybridSearch (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let isolatedHome: string;

    beforeAll(async () => {
      isolatedHome = mkdtempSync(join(tmpdir(), 'gbrain-status-priors-'));
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pg = new PGLiteEngine();
        await pg.connect({});
        await pg.initSchema();
        engine = pg;
        close = () => pg.disconnect();
      }
    }, 120_000);

    afterAll(async () => {
      resetGateway();
      await close?.();
      rmSync(isolatedHome, { recursive: true, force: true });
    }, 60_000);

    beforeEach(async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIM, env: {} });
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw('DELETE FROM search_cache').catch(() => {});
      await engine.unsetConfig(STATUS_PRIORS_KEY);
    });

    afterEach(() => {
      resetGateway();
    });

    test('demotes retired page below active competitor in unreranked and reranked search, and stays bit-identical when unset', async () => {
      await seedEmbeddedPage(
        engine,
        'deals/harbor-retired',
        'Harbor Retired Proposal',
        'Harbor berth automation proposal pricing scope and delivery schedule.',
        21,
        { status: 'retired' },
      );
      await seedEmbeddedPage(
        engine,
        'notes/harbor-active',
        'Harbor Active Plan',
        'Harbor berth automation scope and delivery schedule notes.',
        21,
      );

      const before = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'harbor berth automation proposal pricing', {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(21, DIM),
        reranker: { enabled: false, topNIn: 20, topNOut: null },
      }));
      expect(before[0]!.slug).toBe('deals/harbor-retired');
      expect(before[0]!.status).toBe('retired');
      expect(before[0]!.rank_prior).toBeUndefined();

      await engine.setConfig(STATUS_PRIORS_KEY, 'retired:0.5,retracted:0.3');
      const afterUnreranked = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'harbor berth automation proposal pricing', {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(21, DIM),
        reranker: { enabled: false, topNIn: 20, topNOut: null },
      }));
      expect(afterUnreranked[0]!.slug).toBe('notes/harbor-active');
      expect(afterUnreranked[1]!.slug).toBe('deals/harbor-retired');
      expect(afterUnreranked[1]!.rank_prior).toBeCloseTo(0.5, 5);

      const afterReranked = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'harbor berth automation proposal pricing', {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(21, DIM),
        reranker: {
          enabled: true,
          topNIn: 20,
          topNOut: null,
          rerankerFn: async (input) => input.documents.map((doc, i) => ({
            index: i,
            relevanceScore: doc.includes('proposal pricing') ? 0.84 : 0.65,
          })).sort((a, b) => b.relevanceScore - a.relevanceScore),
        },
      }));
      expect(afterReranked[0]!.slug).toBe('notes/harbor-active');
      expect(afterReranked[1]!.slug).toBe('deals/harbor-retired');
      expect(afterReranked[1]!.rank_score).toBeCloseTo(0.84 * 0.5, 5);

      const history = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'history of harbor berth automation proposal pricing', {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(21, DIM),
        reranker: { enabled: false, topNIn: 20, topNOut: null },
      }));
      expect(history[0]!.slug).toBe('deals/harbor-retired');
      expect(history[0]!.rank_prior).toBeUndefined();

      const explicitStatus = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'retired harbor berth automation proposal', {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(21, DIM),
        reranker: { enabled: false, topNIn: 20, topNOut: null },
      }));
      expect(explicitStatus[0]!.slug).toBe('deals/harbor-retired');
      expect(explicitStatus[0]!.rank_prior).toBeUndefined();

      const exactSlug = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'deals/harbor-retired', {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(21, DIM),
        reranker: { enabled: false, topNIn: 20, topNOut: null },
      }));
      expect(exactSlug[0]!.slug).toBe('deals/harbor-retired');
    });

    test('prepareSemanticCache isolates cacheKnobsHash across config, per-call, and {} overrides', async () => {
      const resolved = resolveSearchMode({ mode: 'balanced' });
      const q = 'dockside telemetry automation proposal pricing';

      const base = await withEnv({ GBRAIN_HOME: isolatedHome }, () =>
        prepareSemanticCache(engine, q, undefined, resolved, knobsHash, '', undefined));
      const fromConfig = await withEnv({ GBRAIN_HOME: isolatedHome }, () =>
        prepareSemanticCache(engine, q, undefined, resolved, knobsHash, '', 'retired:0.5'));
      const fromPerCall = await withEnv({ GBRAIN_HOME: isolatedHome }, () =>
        prepareSemanticCache(engine, q, { status_priors: { retired: 0.4 } }, resolved, knobsHash, '', 'retired:0.5'));
      const overriddenEmpty = await withEnv({ GBRAIN_HOME: isolatedHome }, () =>
        prepareSemanticCache(engine, q, { status_priors: {} }, resolved, knobsHash, '', 'retired:0.5'));

      expect(fromConfig.cacheKnobsHash).not.toBe(base.cacheKnobsHash);
      expect(fromPerCall.cacheKnobsHash).not.toBe(fromConfig.cacheKnobsHash);
      expect(overriddenEmpty.cacheKnobsHash).toBe(base.cacheKnobsHash);
    });

    test('no-harm check: independent prose without status frontmatter is unaffected', async () => {
      await seedEmbeddedPage(engine, 'notes/stoneware-essay', 'Stoneware Essay', 'Quantum ceramic kiln firing temperature profile stoneware.', 23);
      await seedEmbeddedPage(engine, 'notes/porcelain-essay', 'Porcelain Essay', 'Quantum ceramic kiln firing schedule porcelain.', 23);

      const q = 'quantum ceramic kiln firing temperature profile';
      const off = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, q, {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(23, DIM),
        reranker: { enabled: false, topNIn: 20, topNOut: null },
      }));
      await engine.setConfig(STATUS_PRIORS_KEY, 'retired:0.5,retracted:0.3');
      const on = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, q, {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(23, DIM),
        reranker: { enabled: false, topNIn: 20, topNOut: null },
      }));
      expect(on.map(r => [r.slug, r.score])).toEqual(off.map(r => [r.slug, r.score]));
    });
  });
}
