/**
 * The saved-facts match with a CJK word picks the rows that share a word
 * before the visibility and withdrawal guards run. The same rows come back in
 * the same order, the guards still hide what they hid, and a fact that shares
 * no word costs no guard.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { matchingSavedFacts } from '../src/core/search/saved-facts-match.ts';
import type { OperationContext } from '../src/core/operations.ts';

const UNRELATED = 200;
let engine: PGLiteEngine;
const ids: Record<string, number> = {};

async function save(fact: string, o: { day: number; visibility?: string; expired?: boolean; slug?: string }): Promise<number> {
  const [row] = await engine.executeRaw<{ id: number }>(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, valid_from, expired_at)
     VALUES ('default', $1, $2, 'fact', 'fixture', $3, $4::timestamptz, $5::timestamptz) RETURNING id`,
    [o.slug ?? null, fact, o.visibility ?? 'world', `2026-09-${String(o.day).padStart(2, '0')}T09:00:00Z`, o.expired ? '2026-09-20T00:00:00Z' : null]);
  return Number(row!.id);
}

const context = () => ({ engine, remote: true, sourceId: 'default', emitResponseMeta: () => {} }) as unknown as OperationContext;
const found = async (query: string) => (await matchingSavedFacts(context(), {}, query)).facts.map(f => Number(f.id));

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  ids.older = await save('도서관 요리책 반납일이 다음 주로 정해졌다.', { day: 1 });
  ids.newer = await save('도서관 요리책 대출을 연장했다.', { day: 2 });
  ids.bySlug = await save('The reading hour is on Friday.', { day: 3, slug: 'places/도서관-reading' });
  ids.english = await save('The sourdough recipe is printed.', { day: 4 });
  ids.private = await save('도서관 비공개 메모.', { day: 5, visibility: 'private' });
  ids.expired = await save('도서관 옛 운영 시간.', { day: 6, expired: true });
  ids.withdrawn = await save('도서관 철회된 휴관 안내.', { day: 7 });
  ids.twoLetters = await save('오늘 날씨 맑음.', { day: 7 });
  await engine.executeRaw(
    `INSERT INTO fact_withdrawals (source_id, visibility, fact_hash)
     SELECT source_id, visibility, gbrain_fact_fingerprint(fact) FROM facts WHERE id = $1`, [ids.withdrawn]);
  for (let i = 0; i < UNRELATED; i++) await save(`Unrelated note number ${i} about the weather.`, { day: 8 });
  await engine.executeRaw('ANALYZE facts', []);
}, 60_000);

afterAll(async () => { await engine.disconnect(); });

describe('saved facts: the CJK word match', () => {
  test('returns the matching rows in order and keeps private, expired and withdrawn rows out', async () => {
    expect(await found('sourdough recipe printed 해바라기')).toEqual([ids.english]);
    expect(await found('도서관')).toEqual([ids.bySlug, ids.newer, ids.older]);
    // A query word under three characters is not matched, with or without the candidate pick.
    expect(await found('날씨')).toEqual([]);
  });

  test('runs the withdrawal guard only on rows that share a word', async () => {
    const spy = spyOn(engine, 'executeRaw');
    await found('도서관');
    const call = spy.mock.calls.find(c => String(c[0]).startsWith('WITH w AS'))!;
    spy.mockRestore();
    const [row] = await engine.executeRaw<Record<string, unknown>>(`EXPLAIN (ANALYZE, FORMAT JSON) ${call[0]}`, call[1] as unknown[]);
    const loops: number[] = [];
    const walk = (node: Record<string, any>) => {
      if (node['Relation Name'] === 'fact_withdrawals') loops.push(node['Actual Loops']);
      for (const child of node.Plans ?? []) walk(child);
    };
    walk((row!['QUERY PLAN'] as Array<{ Plan: Record<string, any> }>)[0]!.Plan);
    expect(loops.length).toBeGreaterThan(0);
    expect(Math.max(...loops)).toBeLessThan(20);
  });
});
