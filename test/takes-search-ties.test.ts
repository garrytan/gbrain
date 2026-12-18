/**
 * takes_search breaks equal score and equal weight by take id, so a `limit` cut through a tie
 * returns the same takes on every call.
 * Fails when: the query orders by score and weight alone and LIMIT keeps whichever tied takes
 * the scan reaches first.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: takes_search over tied score and weight`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let ids: number[] = [];
    const search = async (limit: number) => {
      const ctx = { engine, config: {} as never, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
      const rows = await operationsByName.takes_search!.handler(ctx, { query: 'zephyrquartz', limit }) as Array<{ take_id: number }>;
      return rows.map(row => Number(row.take_id));
    };
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      await engine.putPage('notes/ties', { type: 'note', title: 'Ties', compiled_truth: 'Ties.', frontmatter: {} });
      const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/ties'`);
      await engine.addTakesBatch(Array.from({ length: 24 }, (_, i) => ({ page_id: Number(page!.id), row_num: i + 1, claim: 'zephyrquartz holds', kind: 'take', holder: 'world', weight: 0.5 })) as never);
      // Move the oldest takes to the end of the heap, so scan order is not id order.
      await engine.executeRaw(`UPDATE takes SET claim = claim WHERE row_num <= 9`);
      ids = (await engine.executeRaw<{ id: number }>(`SELECT id FROM takes ORDER BY id`)).map(row => Number(row.id));
    }, 120_000);
    afterAll(async () => { await close(); });

    test('every limit is a prefix of the same id order', async () => {
      for (const limit of [1, 5, 11, 24]) expect(await search(limit)).toEqual(ids.slice(0, limit));
    });

    test('a row rewritten between two calls does not change the answer', async () => {
      const before = await search(5);
      await engine.executeRaw(`UPDATE takes SET claim = claim WHERE id = $1`, [before[0]!]);
      expect(await search(5)).toEqual(before);
    });
  });
}
