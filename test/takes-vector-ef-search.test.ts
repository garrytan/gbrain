/**
 * searchTakesVector returns `limit` takes through the HNSW index: pgvector hands back at most
 * `hnsw.ef_search` rows (40 by default) before any WHERE clause runs, so the read sizes ef_search
 * to its limit and lets a filtered scan continue.
 * Fails when: the read runs on the session's defaults, so limit 100 returns 40 takes and a holder
 * filter returns a fraction of the takes it could.
 * Seams: none (production entry point). The planner is kept off sequential scans so a small table
 * takes the indexed plan a large one takes, and each run first proves that plan. PGLite always,
 * Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { prngUnitVector } from './helpers/ef-search-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const TAKES = 400;

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: searchTakesVector under the HNSW index`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let dims = 0;
    const indexed = <T>(read: (tx: BrainEngine) => Promise<T>) => engine.transaction(async tx => {
      for (const setting of ['enable_seqscan', 'enable_bitmapscan', 'enable_sort']) await tx.executeRaw(`SET LOCAL ${setting} = off`);
      return read(tx);
    });
    const search = (limit: number, holders?: string[]) => indexed(tx =>
      tx.searchTakesVector(prngUnitVector(100_000, dims), { limit, ...(holders ? { takesHoldersAllowList: holders } : {}) } as never));
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      const [column] = await engine.executeRaw<{ type: string }>(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'takes'::regclass AND attname = 'embedding'`);
      dims = Number(/\((\d+)\)/.exec(column!.type)![1]);
      await engine.putPage('notes/ef-search', { type: 'note', title: 'ef search', compiled_truth: 'Synthetic.', frontmatter: {} });
      const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/ef-search'`);
      await engine.addTakesBatch(Array.from({ length: TAKES }, (_, i) => ({
        page_id: Number(page!.id), row_num: i + 1, claim: `synthetic claim ${i}`, kind: 'take', weight: 0.5,
        holder: i % 4 === 0 ? 'bob-example' : 'alice-example',
      })) as never);
      const vectors = Array.from({ length: TAKES }, (_, i) => `[${Array.from(prngUnitVector(i, dims)).join(',')}]`);
      await engine.executeRaw(`UPDATE takes t SET embedding = v.e::vector FROM unnest($1::text[]) WITH ORDINALITY AS v(e, n) WHERE t.row_num = v.n`, [vectors]);
      await engine.executeRaw('ANALYZE takes');
    }, 240_000);
    afterAll(async () => { await close(); });

    test('the read is served by the HNSW index', async () => {
      const plan = await indexed(tx => tx.executeRaw<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM takes WHERE active AND embedding IS NOT NULL ORDER BY embedding <=> $1::vector LIMIT 100`,
        [`[${Array.from(prngUnitVector(100_000, dims)).join(',')}]`]));
      expect(plan.map(line => line['QUERY PLAN']).join('\n')).toContain('idx_takes_embedding_hnsw');
    });

    for (const limit of [10, 40, 41, 100]) {
      test(`limit ${limit} returns ${limit} takes`, async () => {
        expect((await search(limit)).length).toBe(limit);
      }, 60_000);
    }

    test('a holder filter returns limit takes of that holder', async () => {
      const hits = await search(30, ['bob-example']);
      expect(hits.length).toBe(30);
      expect(new Set(hits.map(hit => hit.holder))).toEqual(new Set(['bob-example']));
    }, 60_000);

    test('takes come back nearest first', async () => {
      const scores = (await search(100)).map(hit => Number(hit.score));
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
    }, 60_000);
  });
}
