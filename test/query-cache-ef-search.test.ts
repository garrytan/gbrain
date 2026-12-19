/**
 * A semantic cache lookup finds its row when more than `hnsw.ef_search` (40) closer rows belong to
 * other knobs: pgvector hands back its 40 nearest before the WHERE clause runs, so the lookup scans
 * on when those 40 are all inside the similarity threshold.
 * Fails when: the lookup stops at the first 40 rows of the HNSW index, so a servable row behind
 * them is a miss.
 * Seams: none (production entry point). The planner is kept off sequential scans so a small table
 * takes the indexed plan a large one takes, and each run first proves that plan. PGLite always,
 * Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { SemanticQueryCache } from '../src/core/search/query-cache.ts';
import type { HybridSearchMeta } from '../src/core/types.ts';
import { prngUnitVector } from './helpers/ef-search-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const CLOSER = 80;

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: semantic cache lookup under the HNSW index`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let query: Float32Array = new Float32Array(); let type = '';
    const near = (seed: number, spread: number) => {
      const noise = prngUnitVector(seed, query.length);
      return query.map((x, d) => x + spread * noise[d]!);
    };
    const indexed = <T>(read: (tx: BrainEngine) => Promise<T>) => engine.transaction(async tx => {
      for (const setting of ['enable_seqscan', 'enable_bitmapscan', 'enable_sort']) await tx.executeRaw(`SET LOCAL ${setting} = off`);
      return read(tx);
    });
    const lookup = (knobsHash: string, embedding = query) => indexed(tx => new SemanticQueryCache(tx).lookup(embedding, { knobsHash }));
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      const [column] = await engine.executeRaw<{ type: string }>(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'query_cache'::regclass AND attname = 'embedding'`);
      type = column!.type.startsWith('halfvec') ? 'halfvec' : 'vector';
      query = prngUnitVector(100_000, Number(/\((\d+)\)/.exec(column!.type)![1]));
      const cache = new SemanticQueryCache(engine);
      for (let i = 0; i < CLOSER; i++) {
        await cache.store(`synthetic closer query ${i}`, near(i, 0.1), [], {} as HybridSearchMeta, { knobsHash: 'other' });
      }
      await cache.store('synthetic cached query', near(9_000, 0.3), [], {} as HybridSearchMeta, { knobsHash: 'mine' });
      const [stored] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM query_cache');
      expect(Number(stored!.n)).toBe(CLOSER + 1);
      await engine.executeRaw('ANALYZE query_cache');
    }, 240_000);
    afterAll(async () => { await close(); });

    test('the lookup is served by the HNSW index', async () => {
      const plan = await indexed(tx => tx.executeRaw<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM query_cache WHERE embedding IS NOT NULL ORDER BY embedding <=> $1::${type} LIMIT 5`,
        [`[${Array.from(query).join(',')}]`]));
      expect(plan.map(line => line['QUERY PLAN']).join('\n')).toContain('idx_query_cache_embedding_hnsw');
    });

    test('a servable row behind more than 40 closer rows of other knobs is a hit', async () => {
      const result = await lookup('mine');
      expect(result.hit).toBe(true);
      expect(result.similarity!).toBeGreaterThan(0.92);
    }, 60_000);

    test('a row that is the closest is still a hit', async () => {
      expect((await lookup('other')).hit).toBe(true);
    }, 60_000);

    test('knobs with nothing cached are still a miss', async () => {
      expect((await lookup('unused')).hit).toBe(false);
    }, 60_000);

    test('a question far from everything cached is still a miss', async () => {
      expect((await lookup('mine', prngUnitVector(200_000, query.length))).hit).toBe(false);
    }, 60_000);
  });
}
