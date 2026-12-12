/**
 * The typed reads and the delete of `gbrain extract takes` (engine-sql/takes-reads.ts) send Postgres the statements cycle/extract-takes.ts,
 * generations/adapters/take-rows.ts sent through `executeRaw` before
 * they became typed members: the same text and the same bound values.
 *
 * Protects: the takes re-extract keeps its exact Postgres statements, including both forms of the fence-leaving read.
 * (The batch guard's `listGuardedTakeRows` and `listCoveredSources` pins belong to the 8.5 and 5.1 members and are not here.)
 * Fails when a member's text or parameter order drifts from the statement its caller wrote by hand.
 * No database: the engine runs on the recording fake.
 */
import { describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { TAKE_PREIMAGE_SQL } from '../src/core/engine-sql/takes-reads.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

/** The (text, params) of every query statement `fn` sends. */
async function sent(fn: (engine: PostgresEngine) => Promise<unknown>): Promise<Array<{ text: string; params: unknown[] }>> {
  const fake = makeFakeSql(() => undefined);
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  await fn(engine);
  return fake.trace.flatMap(s => (s.kind === 'query' ? [{ text: s.text, params: s.params }] : []));
}

async function same(old: (e: PostgresEngine) => Promise<unknown>, typed: (e: PostgresEngine) => Promise<unknown>) {
  const before = await sent(old);
  expect(before).toHaveLength(1);
  expect(await sent(typed)).toEqual(before);
}

describe('the takes re-extract sends the hand-written Postgres statements', () => {
  test('readLivePageIdBySlug (getPageIdForSlug)', () => same(
    e => e.executeRaw(`SELECT id FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL LIMIT 1`, ['notes/a', 'default']),
    e => e.readLivePageIdBySlug('notes/a', 'default')));

  test('readPageTierRef (reconcileTier)', () => same(
    e => e.executeRaw('SELECT source_id, slug, trust_tier FROM pages WHERE id = $1', [7]),
    e => e.readPageTierRef(7)));

  test('readPageTierRows (upsertProjectedTakes)', () => same(
    e => e.executeRaw('SELECT id,source_id,slug,trust_tier FROM pages WHERE id=ANY($1::int[])', [[3, 4]]),
    e => e.readPageTierRows([3, 4])));

  test('pageHasFrontmatterKey (the FS quarantine check)', () => same(
    e => e.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND frontmatter ? $2', [7, 'quarantine']),
    e => e.pageHasFrontmatterKey(7, 'quarantine')));

  test('listTakeIdsLeavingFence, removed (unheldTakes)', () => same(
    e => e.executeRaw(`SELECT id FROM takes WHERE page_id = $1 AND ${'NOT (row_num = ANY($2::integer[]))'}`, [7, [1, 3]]),
    e => e.listTakeIdsLeavingFence(7, { change: 'removed', rowNums: [1, 3] })));

  test('listTakeIdsLeavingFence, replaced (unheldTakes)', () => {
    const rows = [{ row_num: 1, claim: 'one' }, { row_num: 2, claim: 'two' }];
    return same(
      e => e.executeRaw(`SELECT id FROM takes WHERE page_id = $1 AND ${`NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset($2::text::jsonb) AS f(row_num int, claim text) WHERE f.row_num = takes.row_num AND f.claim = takes.claim)`}`,
      [7, JSON.stringify(rows)]),
      e => e.listTakeIdsLeavingFence(7, { change: 'replaced', rows }));
  });

  test('listTakePreimages (takePreimages)', () => {
    const incoming = [{ row_num: 2, claim: 'two', kind: 'take', holder: 'h' }];
    return same(
      e => e.executeRaw(`SELECT ${TAKE_PREIMAGE_SQL} AS preimage, k.id = ANY($2::bigint[]) AS gone FROM takes k
      LEFT JOIN jsonb_to_recordset($3::text::jsonb) AS n(row_num integer, claim text, kind text, holder text) ON n.row_num = k.row_num
     WHERE k.page_id = $1 AND (k.id = ANY($2::bigint[]) OR (n.row_num IS NOT NULL AND (k.claim, k.kind, k.holder) IS DISTINCT FROM (n.claim, n.kind, n.holder)))
     ORDER BY k.row_num`, [7, [11, 12], JSON.stringify(incoming)]),
      e => e.listTakePreimages(7, [11, 12], incoming));
  });

  test('TAKE_PREIMAGE_SQL keeps every take column but its vector and write attribution', () => {
    expect(TAKE_PREIMAGE_SQL).toBe(`jsonb_build_object('id', k.id, 'page_id', k.page_id, 'row_num', k.row_num, 'claim', k.claim, 'kind', k.kind, 'holder', k.holder,
  'weight', k.weight, 'since_date', k.since_date, 'until_date', k.until_date, 'source', k.source, 'superseded_by', k.superseded_by, 'active', k.active,
  'resolved_at', k.resolved_at, 'resolved_outcome', k.resolved_outcome, 'resolved_value', k.resolved_value, 'resolved_unit', k.resolved_unit,
  'resolved_source', k.resolved_source, 'resolved_by', k.resolved_by, 'resolved_quality', k.resolved_quality)`);
  });

  test('deleteTakesByIds (the prune delete); an empty list sends nothing', async () => {
    await same(
      e => e.executeRaw('DELETE FROM takes WHERE id = ANY($1::bigint[])', [[11, 12]]),
      e => e.deleteTakesByIds([11, 12]));
    expect(await sent(e => e.deleteTakesByIds([]))).toEqual([]);
  });

  test('findTakeId (the take-id read of upsertProjectedTakes)', () => same(
    e => e.executeRaw('SELECT id FROM takes WHERE page_id=$1 AND row_num=$2', [7, 2]),
    e => e.findTakeId(7, 2)));

  // Astra 6.3 P8-G1-6: `takes horizon set|clear` read the live page and its take in one statement (master's text).
  test('findLiveTakeId (the one-statement lookup of takes horizon set|clear)', () => same(
    e => e.executeRaw('SELECT t.id FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND p.slug = $2 AND t.row_num = $3 AND p.deleted_at IS NULL', ['default', 'notes/a', 2]),
    e => e.findLiveTakeId('default', 'notes/a', 2)));
});
