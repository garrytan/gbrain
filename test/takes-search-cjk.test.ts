/**
 * `searchTakes` (takes_search, `gbrain takes search`) finds a CJK term inside a claim.
 *
 * Protects: a Japanese or Chinese term in the middle of a claim is found, a query of
 * several CJK terms finds the claims that hold all of them (an `OR` between them, either),
 * `%` and `_` in a CJK query are literal, and inactive takes, the holder allow-list and the
 * ASCII trigram match behave as before.
 * Fails when: a CJK query reaches only pg_trgm's `<%`: CJK writes no spaces, so the whole
 * claim is one word and `word_similarity` finds a CJK term only at its start.
 * Seams: none; PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine, TakeBatchInput } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const CLAIMS: Array<[number, string, Partial<TakeBatchInput>?]> = [
  [1, '東京の不動産価格は来年下がる'],
  [2, '北京的房价明年会上涨'],
  [3, '서울의 집값은 내년에 오를 것이다'],
  [4, '大阪の不動産は高すぎる', { active: false }],
  [5, '名古屋の不動産市場は堅調だ', { holder: 'people/bob-example' }],
  [6, 'AI will replace half of coding'],
  [7, '成長率は100%を超える'],
];

for (const backend of testBackends()) {
  describe(`${backend}: takes keyword search over CJK claims`, () => {
    let engine: BrainEngine;
    const rows = async (query: string, opts: Parameters<BrainEngine['searchTakes']>[1] = {}) =>
      (await engine.searchTakes(query, { sourceId: 'default', ...opts })).map(hit => hit.row_num).sort((a, b) => a - b);

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = new PostgresEngine();
        await pg.connect({ database_url: requirePostgresTestDatabase() });
        engine = pg;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        engine = lite;
      }
      await engine.initSchema();
      await engine.executeRaw(`DELETE FROM pages WHERE slug = 'companies/cjk-takes-example'`);
      const page = await engine.putPage('companies/cjk-takes-example', { type: 'company', title: 'CJK takes', compiled_truth: 'Takes in three scripts.', timeline: '' });
      await engine.addTakesBatch(CLAIMS.map(([row_num, claim, extra]) => ({ page_id: page.id, row_num, claim, kind: 'bet', holder: 'world', weight: 0.6, ...extra })));
    }, 120_000);

    afterAll(async () => {
      await engine.executeRaw(`DELETE FROM pages WHERE slug = 'companies/cjk-takes-example'`);
      await engine.disconnect();
    });

    test('a CJK term inside a claim is found', async () => {
      expect(await rows('不動産')).toEqual([1, 5]);
      expect(await rows('房价')).toEqual([2]);
      expect(await rows('上海')).toEqual([]);
    });

    test('several CJK terms find the claims that hold all of them, or either across OR', async () => {
      expect(await rows('北京 房价')).toEqual([2]);
      expect(await rows('北京 東京')).toEqual([]);
      expect(await rows('北京 OR 東京')).toEqual([1, 2]);
    });

    test('% and _ in a CJK query are literal', async () => {
      expect(await rows('100%を')).toEqual([7]);
      expect(await rows('_の')).toEqual([]);
    });

    test('inactive takes, the holder allow-list and the trigram match are unchanged', async () => {
      expect(await rows('不動産', { takesHoldersAllowList: ['world'] })).toEqual([1]);
      expect(await rows('집값')).toEqual([3]);
      expect(await rows('東京')).toEqual([1]);
      expect(await rows('coding')).toEqual([6]);
    });
  });
}
