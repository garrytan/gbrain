/**
 * comm-feat-1211 Pick F1 (#11049, @smdesai27):
 * Re-apply <1.0 search.source_boosts demotions post-rerank inside applyRankPriors
 * (mirroring supersede_penalty from #10952), keeping SQL pre-filtering intact and
 * leaving >1.0 boosts SQL-only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { hybridSearch } from '../src/core/search/hybrid.ts';
import { basisEmbedding } from '../src/eval/deterministic-embed.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const DIM = 1536;

async function seedEmbeddedPage(engine: BrainEngine, slug: string, title: string, text: string, dim: number): Promise<void> {
  await engine.putPage(slug, { type: 'note', title, compiled_truth: text });
  await installFixtureChunks(engine, slug, [{
    chunk_index: 0,
    chunk_text: text,
    chunk_source: 'compiled_truth',
    embedding: basisEmbedding(dim, DIM),
    token_count: 12,
  }]);
}

for (const kind of testBackends()) {
  describe('F1 (#11049): post-rerank <1.0 source_boosts demotion in hybridSearch (' + kind + ')', () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let isolatedHome: string;

    beforeAll(async () => {
      isolatedHome = mkdtempSync(join(tmpdir(), 'gbrain-f1-home-'));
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
      await engine.unsetConfig('search.source_boosts');
    });

    afterEach(() => {
      resetGateway();
    });

    test('demoted <1.0 prefix (writeups/:0.4) stays below canonical page even when reranker scores it slightly higher', async () => {
      await seedEmbeddedPage(engine, 'writeups/harbor-recap', 'Harbor Recap Writeup', 'Harbor deployment schedule and freight routing protocol recap summary.', 10);
      await seedEmbeddedPage(engine, 'notes/harbor-canonical', 'Harbor Canonical Spec', 'Harbor deployment schedule and freight routing protocol canonical specification.', 10);
      await engine.setConfig('search.source_boosts', 'writeups/:0.4');

      let rerankCalls = 0;
      const out = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'harbor deployment schedule freight routing protocol', {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(10, DIM),
        reranker: {
          enabled: true,
          topNIn: 20,
          topNOut: null,
          rerankerFn: async (input) => {
            rerankCalls++;
            return input.documents.map((doc, i) => ({
              index: i,
              relevanceScore: doc.includes('recap summary') ? 0.8 : 0.6,
            })).sort((a, b) => b.relevanceScore - a.relevanceScore);
          },
        },
      }));

      expect(rerankCalls).toBe(1);
      expect(out.length).toBeGreaterThanOrEqual(2);
      expect(out[0]!.slug).toBe('notes/harbor-canonical');
      expect(out[1]!.slug).toBe('writeups/harbor-recap');
      expect(out[1]!.rank_score).toBeCloseTo(0.8 * 0.4, 5);
    });

    test('default archive/:0.5 demotion survives reranking in balanced mode', async () => {
      await seedEmbeddedPage(engine, 'archive/harbor-old', 'Harbor Old Archive', 'Harbor berth allocation ledger from previous quarter.', 11);
      await seedEmbeddedPage(engine, 'notes/harbor-current', 'Harbor Current Plan', 'Harbor berth allocation ledger for current operations.', 11);

      let rerankCalls = 0;
      const out = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'harbor berth allocation ledger', {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(11, DIM),
        reranker: {
          enabled: true,
          topNIn: 20,
          topNOut: null,
          rerankerFn: async (input) => {
            rerankCalls++;
            return input.documents.map((doc, i) => ({
              index: i,
              relevanceScore: doc.includes('previous quarter') ? 0.82 : 0.62,
            })).sort((a, b) => b.relevanceScore - a.relevanceScore);
          },
        },
      }));

      expect(rerankCalls).toBe(1);
      expect(out.length).toBeGreaterThanOrEqual(2);
      expect(out[0]!.slug).toBe('notes/harbor-current');
      expect(out[1]!.slug).toBe('archive/harbor-old');
      expect(out[1]!.rank_score).toBeCloseTo(0.82 * 0.5, 5);
    });

    test('>1.0 source_boost stays SQL-only and does not re-multiply reranker score', async () => {
      await seedEmbeddedPage(engine, 'writeups/harbor-boosted', 'Harbor Boosted Writeup', 'Harbor crane maintenance schedule boosted writeup.', 12);
      await seedEmbeddedPage(engine, 'notes/harbor-plain', 'Harbor Plain Spec', 'Harbor crane maintenance schedule plain specification.', 12);
      await engine.setConfig('search.source_boosts', 'writeups/:2.0');

      let rerankCalls = 0;
      const out = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'harbor crane maintenance schedule', {
        limit: 10,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(12, DIM),
        reranker: {
          enabled: true,
          topNIn: 20,
          topNOut: null,
          rerankerFn: async (input) => {
            rerankCalls++;
            return input.documents.map((doc, i) => ({
              index: i,
              relevanceScore: doc.includes('boosted writeup') ? 0.5 : 0.7,
            })).sort((a, b) => b.relevanceScore - a.relevanceScore);
          },
        },
      }));

      expect(rerankCalls).toBe(1);
      expect(out.length).toBeGreaterThanOrEqual(2);
      expect(out[0]!.slug).toBe('notes/harbor-plain');
      expect(out[1]!.slug).toBe('writeups/harbor-boosted');
      expect(out[1]!.rank_score).toBeUndefined();
    });

    test('detail=high bypasses post-rerank source_boosts demotions just like SQL/Rust', async () => {
      await seedEmbeddedPage(engine, 'writeups/harbor-recap', 'Harbor Recap Writeup', 'Harbor telemetry calibration procedure recap.', 13);
      await seedEmbeddedPage(engine, 'notes/harbor-canonical', 'Harbor Canonical Spec', 'Harbor telemetry calibration procedure canonical spec.', 13);
      await engine.setConfig('search.source_boosts', 'writeups/:0.4');

      let rerankCalls = 0;
      const out = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'harbor telemetry calibration procedure', {
        limit: 10,
        detail: 'high',
        useCache: false,
        queryEmbedFn: () => basisEmbedding(13, DIM),
        reranker: {
          enabled: true,
          topNIn: 20,
          topNOut: null,
          rerankerFn: async (input) => {
            rerankCalls++;
            return input.documents.map((doc, i) => ({
              index: i,
              relevanceScore: doc.includes('procedure recap') ? 0.8 : 0.6,
            })).sort((a, b) => b.relevanceScore - a.relevanceScore);
          },
        },
      }));

      expect(rerankCalls).toBe(1);
      expect(out.length).toBeGreaterThanOrEqual(2);
      expect(out[0]!.slug).toBe('writeups/harbor-recap');
      expect(out[0]!.rank_score).toBeUndefined();

      let rerankCallsUpper = 0;
      const outUpper = await withEnv({ GBRAIN_HOME: isolatedHome }, () => hybridSearch(engine, 'harbor telemetry calibration procedure', {
        limit: 10,
        detail: ' HIGH ' as never,
        useCache: false,
        queryEmbedFn: () => basisEmbedding(13, DIM),
        reranker: {
          enabled: true,
          topNIn: 20,
          topNOut: null,
          rerankerFn: async (input) => {
            rerankCallsUpper++;
            return input.documents.map((doc, i) => ({
              index: i,
              relevanceScore: doc.includes('procedure recap') ? 0.8 : 0.6,
            })).sort((a, b) => b.relevanceScore - a.relevanceScore);
          },
        },
      }));
      expect(rerankCallsUpper).toBe(1);
      expect(outUpper[0]!.slug).toBe('writeups/harbor-recap');
      expect(outUpper[0]!.rank_score).toBeUndefined();
    });
  });
}
