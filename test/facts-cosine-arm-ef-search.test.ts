/**
 * The fact pool's cosine arm returns its depth through the HNSW index on every caller, not only
 * on recall: pgvector hands back at most `hnsw.ef_search` rows (40 by default) before any WHERE
 * clause runs, the facts search paths ask for 50, and a source scope cuts into those 40.
 * Fails when: a caller that passes no scan mode runs the arm on the session's defaults, so a
 * depth of 50 pools at most 40 facts.
 * Seams: none (production entry point). The planner is kept off sequential scans so a small table
 * takes the indexed plan a large one takes, and each run first proves that plan. PGLite always,
 * Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { configureGateway, getEmbeddingModel, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { collectFactCandidates, type FactPoolScope } from '../src/core/search/fact-relevance.ts';
import { prngUnitVector } from './helpers/ef-search-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const FACTS = 400;
const scope = { sourceId: 'default', worldOnly: false, excludePrivate: false } as FactPoolScope;

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: the facts cosine arm under the HNSW index`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let dims = 0; let type = '';
    const indexed = <T>(read: (tx: BrainEngine) => Promise<T>) => engine.transaction(async tx => {
      for (const setting of ['enable_seqscan', 'enable_bitmapscan', 'enable_sort']) await tx.executeRaw(`SET LOCAL ${setting} = off`);
      return read(tx);
    });
    const pooled = (cosine: number, hnswIterativeScan?: 'relaxed_order', sourceId = 'default') => indexed(async tx => (await collectFactCandidates(tx, '?', { ...scope, sourceId }, prngUnitVector(100_000, dims),
      { depth: { keyword: 50, cosine, entity: 0 }, resolvedEntity: null, ...(hnswIterativeScan ? { hnswIterativeScan } : {}) })).candidates.length);
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      const [column] = await engine.executeRaw<{ type: string }>(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'facts'::regclass AND attname = 'embedding'`);
      type = column!.type.startsWith('halfvec') ? 'halfvec' : 'vector';
      dims = Number(/\((\d+)\)/.exec(column!.type)![1]);
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: dims, env: {} });
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('other', 'other')`);
      const vectors = Array.from({ length: FACTS }, (_, i) => `[${Array.from(prngUnitVector(i, dims)).join(',')}]`);
      await engine.executeRaw(`INSERT INTO facts (source_id, fact, visibility, source, embedding, embedding_model, embedded_text_hash)
        SELECT CASE WHEN v.n % 4 = 0 THEN 'other' ELSE 'default' END, 'synthetic fact ' || v.n, 'world', 'synthetic', v.e::${type}, $2, md5('synthetic fact ' || v.n)
        FROM unnest($1::text[]) WITH ORDINALITY AS v(e, n)`, [vectors, getEmbeddingModel()]);
      await engine.executeRaw('ANALYZE facts');
    }, 240_000);
    afterAll(async () => { resetGateway(); await close(); });

    test('the arm is served by the HNSW index', async () => {
      const plan = await indexed(tx => tx.executeRaw<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM facts WHERE embedding IS NOT NULL AND expired_at IS NULL ORDER BY embedding <=> $1::${type} LIMIT 50`,
        [`[${Array.from(prngUnitVector(100_000, dims)).join(',')}]`]));
      expect(plan.map(line => line['QUERY PLAN']).join('\n')).toContain('idx_facts_embedding_hnsw');
    });

    for (const depth of [10, 40, 41, 50]) {
      test(`depth ${depth} pools ${depth} facts`, async () => {
        expect(await pooled(depth)).toBe(depth);
      }, 60_000);
    }

    test('a source holding a quarter of the facts pools its depth', async () => {
      expect(await pooled(30, undefined, 'other')).toBe(30);
    }, 60_000);

    test('a caller that passes a scan mode still pools its depth', async () => {
      expect(await pooled(50, 'relaxed_order')).toBe(50);
    }, 60_000);
  });
}
