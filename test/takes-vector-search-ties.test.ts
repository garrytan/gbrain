/**
 * searchTakesVector (think, takes search --semantic) orders takes at the same distance by take
 * id, so identical claims on many pages come back in one order and a `limit` cut through them
 * keeps the same takes, also through the HNSW index and after the tied takes are re-indexed.
 * Takes at different distances stay nearest first, and only a tie at the cut pays for a wider read.
 * Fails when: the query orders by distance alone and LIMIT keeps whichever tied takes the scan
 * reaches first, or every search reads the wide window.
 * Seams: the statement-count cases hand the read a scripted executor; the rest run production
 * entry points, PGLite always and Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { searchTakesVector } from '../src/core/engine-sql/takes.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { prngUnitVector } from './helpers/ef-search-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const TIED = 130;
// Insertion order is not distance order, so id order cannot pass for nearest first.
const ANGLES = [50, 10, 40, 0, 30, 20];

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: searchTakesVector over equal distances`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let dims = 0; let tied: number[] = [];
    const at = (degrees: number) => {
      const v = new Float32Array(dims);
      v[0] = Math.cos((degrees * Math.PI) / 180);
      v[1] = Math.sin((degrees * Math.PI) / 180);
      return v;
    };
    const search = async (holder: string, limit: number) =>
      (await engine.searchTakesVector(at(0), { limit, takesHoldersAllowList: [holder] } as never)).map(hit => Number(hit.take_id));
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      const [column] = await engine.executeRaw<{ type: string }>(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'takes'::regclass AND attname = 'embedding'`);
      dims = Number(/\((\d+)\)/.exec(column!.type)![1]);
      await engine.putPage('notes/ties', { type: 'note', title: 'Ties', compiled_truth: 'Ties.', frontmatter: {} });
      const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/ties'`);
      const take = (row: number, holder: string) => ({ page_id: Number(page!.id), row_num: row, claim: 'The example claim holds.', kind: 'take', holder, weight: 0.5 });
      await engine.addTakesBatch(Array.from({ length: TIED }, (_, i) => take(i + 1, 'alice-example')) as never);
      await engine.addTakesBatch(ANGLES.map(angle => take(1000 + angle, 'bob-example')) as never);
      await engine.executeRaw(`UPDATE takes SET embedding = $1::text::vector WHERE holder = 'alice-example'`, [`[${Array.from(at(25)).join(',')}]`]);
      for (const angle of ANGLES) {
        await engine.executeRaw(`UPDATE takes SET embedding = $1::text::vector WHERE row_num = $2`, [`[${Array.from(at(angle)).join(',')}]`, 1000 + angle]);
      }
      tied = (await engine.executeRaw<{ id: number }>(`SELECT id FROM takes WHERE holder = 'alice-example' ORDER BY id`)).map(row => Number(row.id));
      // Move the oldest tied takes to the end of the heap.
      await engine.executeRaw(`UPDATE takes SET claim = claim WHERE holder = 'alice-example' AND row_num <= 40`);
    }, 120_000);
    afterAll(async () => { await close(); });

    test('every limit is the head of the same id order', async () => {
      for (const limit of [1, 5, 30, 100]) expect(await search('alice-example', limit)).toEqual(tied.slice(0, limit));
    });

    test('rows rewritten between two calls do not change the answer', async () => {
      await engine.executeRaw(`UPDATE takes SET claim = claim WHERE id = ANY($1::bigint[])`, [tied.slice(0, 12)]);
      expect(await search('alice-example', 10)).toEqual(tied.slice(0, 10));
    });

    test('takes at different distances stay nearest first', async () => {
      const byRow = await engine.executeRaw<{ id: number }>(`SELECT id FROM takes WHERE holder = 'bob-example' ORDER BY row_num`);
      expect(await search('bob-example', 10)).toEqual(byRow.map(row => Number(row.id)));
      expect(await search('bob-example', 3)).toEqual(byRow.slice(0, 3).map(row => Number(row.id)));
    });
  });
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: searchTakesVector over equal distances, through the HNSW index`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let dims = 0; let tied: number[] = []; let query = new Float32Array() as Float32Array;
    const literal = (v: Float32Array) => `[${Array.from(v).join(',')}]`;
    const indexed = <T>(read: (tx: BrainEngine) => Promise<T>) => engine.transaction(async tx => {
      for (const setting of ['enable_seqscan', 'enable_bitmapscan', 'enable_sort']) await tx.executeRaw(`SET LOCAL ${setting} = off`);
      return read(tx);
    });
    const search = (limit: number) => indexed(async tx =>
      (await tx.searchTakesVector(query, { limit })).map(hit => Number(hit.take_id)));
    const embed = (ids: number[], v: Float32Array) =>
      engine.executeRaw(`UPDATE takes SET embedding = $1::text::vector WHERE id = ANY($2::bigint[])`, [literal(v), ids]);
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      const [column] = await engine.executeRaw<{ type: string }>(`SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'takes'::regclass AND attname = 'embedding'`);
      dims = Number(/\((\d+)\)/.exec(column!.type)![1]);
      query = prngUnitVector(100_000, dims);
      await engine.putPage('notes/ties', { type: 'note', title: 'Ties', compiled_truth: 'Ties.', frontmatter: {} });
      const [page] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/ties'`);
      await engine.addTakesBatch(Array.from({ length: 225 }, (_, i) => ({
        page_id: Number(page!.id), row_num: i + 1, claim: `synthetic claim ${i}`, kind: 'take', holder: 'alice-example', weight: 0.5,
      })) as never);
      const vectors = Array.from({ length: 200 }, (_, i) => literal(prngUnitVector(i, dims)));
      await engine.executeRaw(`UPDATE takes t SET embedding = v.e::vector FROM unnest($1::text[]) WITH ORDINALITY AS v(e, n) WHERE t.row_num = v.n`, [vectors]);
      tied = (await engine.executeRaw<{ id: number }>(`SELECT id FROM takes WHERE row_num > 200 ORDER BY id`)).map(row => Number(row.id));
      // Newest first, so the order the index met them in is not id order.
      for (const id of [...tied].reverse()) await embed([id], query);
      await engine.executeRaw('ANALYZE takes');
    }, 240_000);
    afterAll(async () => { await close(); });

    test('the read is served by the HNSW index', async () => {
      const plan = await indexed(tx => tx.executeRaw<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM takes WHERE active AND embedding IS NOT NULL ORDER BY embedding <=> $1::vector LIMIT 11`, [literal(query)]));
      expect(plan.map(line => line['QUERY PLAN']).join('\n')).toContain('idx_takes_embedding_hnsw');
    });

    test('a cut through 25 takes at one distance keeps the lowest ids', async () => {
      for (const limit of [1, 10, 24]) expect(await search(limit)).toEqual(tied.slice(0, limit));
    }, 60_000);

    test('re-indexing a third of the tied takes does not change the answer', async () => {
      for (let round = 0; round < 3; round++) {
        const moved = tied.filter((_, i) => (i + round) % 3 === 0);
        await embed(moved, prngUnitVector(200_000 + round, dims));
        for (const id of round % 2 ? moved : [...moved].reverse()) await embed([id], query);
        expect(await search(10)).toEqual(tied.slice(0, 10));
      }
    }, 120_000);
  });
}

describe('searchTakesVector: what a tie costs', () => {
  /**
   * One search at limit 10 against takes at the given distances, emitted by the scan newest first. The executor
   * answers both ways a statement can arrive (`run`, or `query` inside a transaction) and sorts only when the
   * statement itself orders by take id, so the same cases run against code that has no tie handling.
   */
  const search = async (distances: number[]) => {
    const limits: number[] = [];
    const answer = (text: string, params: readonly unknown[]) => {
      const rowLimit = Number(params[params.length - 1]);
      limits.push(rowLimit);
      const rows = distances.slice(0, rowLimit).map((distance, i) => ({ take_id: distances.length - i, distance, emitted: i + 1 }));
      if (/ORDER BY[^)]*take_id/.test(text)) rows.sort((a, b) => a.distance - b.distance || a.take_id - b.take_id);
      return { rows };
    };
    const tx = {
      executeRaw: async (sql: string) => sql.includes('extversion') ? [{ extversion: '0.8.0' }] : [],
      query: async (text: string, params: unknown[]) => answer(text, params),
    };
    const exec = {
      run: async (fragment: Parameters<typeof renderFragment>[0]) => { const { text, params } = renderFragment(fragment); return answer(text, params); },
      transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    };
    const hits = await searchTakesVector(exec as never, new Float32Array([1, 0]), { limit: 10 });
    return { ids: hits.map(hit => Number(hit.take_id)), limits };
  };
  const apart = (n: number, from: number) => Array.from({ length: n }, (_, i) => from + i / 1000);
  const ascending = (from: number) => Array.from({ length: 10 }, (_, i) => from + i);

  test('one statement when the distances differ', async () => {
    const { ids, limits } = await search(apart(400, 0.1));
    expect(ids).toEqual(Array.from({ length: 10 }, (_, i) => 400 - i));
    expect(limits).toHaveLength(1);
  });
  test('one statement when takes tie above the cut but not across it', async () => {
    const { ids, limits } = await search([...Array(10).fill(0.1), ...apart(390, 0.2)]);
    expect(ids).toEqual(ascending(391));
    expect(limits).toEqual([11]);
  });
  test('a second, short read when a short tie straddles the cut', async () => {
    const { ids, limits } = await search([...Array(25).fill(0.1), ...apart(375, 0.2)]);
    expect(ids).toEqual(ascending(376));
    expect(limits).toEqual([11, 42]);
  });
  test('the long read only when the tie outruns the short one', async () => {
    const { ids, limits } = await search([...Array(130).fill(0.1), ...apart(270, 0.2)]);
    expect(ids).toEqual(ascending(271));
    expect(limits).toEqual([11, 42, 266]);
  });
});
