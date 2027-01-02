/**
 * A saved decision and the later one that changes it, where nothing recorded
 * says one replaces the other.
 *
 * 1. Protects: of two facts of one entity that answer the question equally
 *    well, the agent reads the newer first; and a fact somebody proposed to
 *    replace is marked `challenged_by` when both facts are in the answer.
 * 2. Fails when: the older one leads, a less relevant or less trusted newer
 *    fact jumps ahead, a question about the past is reordered, or the mark
 *    names a fact the caller did not get.
 * 3. Seams: the pure order, then the two proposal tables on in-memory PGLite.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { newestOfEqualMatchesFirst, type OrderedFact } from '../src/core/facts/newer-value.ts';
import { challengedAmong } from '../src/core/facts/disagreeing.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const fact = (id: number, day: string, extra: Partial<OrderedFact> = {}): OrderedFact => ({ id, source_id: 'default', entity_slug: 'projects/widget-co', fact: `Decision ${id}`, kind: 'decision', valid_from: null, created_at: day, trust_tier: null, ...extra });
const order = (question: string, facts: OrderedFact[], scores: Record<number, [number, string[]]>) =>
  newestOfEqualMatchesFirst(question, facts, f => scores[f.id] && { score: scores[f.id]![0], held: new Set(scores[f.id]![1]) }).map(f => f.id);

describe('newestOfEqualMatchesFirst', () => {
  const Q = 'which time zone do exported dates use?';
  const both = { 1: [0.9, ['dates', 'export']], 2: [0.88, ['dates', 'export']] } as Record<number, [number, string[]]>;
  const older = fact(1, '2026-03-01');

  test('the newer of two equally good answers comes first', () => {
    expect(order(Q, [older, fact(2, '2026-04-01')], both)).toEqual([2, 1]);
  });

  test('three in a row come newest first', () => {
    expect(order(Q, [older, fact(2, '2026-04-01'), fact(3, '2026-05-01')], { ...both, 3: [0.86, ['dates', 'export']] })).toEqual([3, 2, 1]);
  });

  test('the ranking stands when the newer fact answers less, is of another entity, is less trusted, or is about an earlier year', () => {
    expect(order(Q, [older, fact(2, '2026-04-01')], { ...both, 2: [0.6, ['dates', 'export']] })).toEqual([1, 2]);
    expect(order(Q, [older, fact(2, '2026-04-01')], { ...both, 2: [0.88, ['dates']] })).toEqual([1, 2]);
    expect(order(Q, [older, fact(2, '2026-04-01', { entity_slug: 'projects/acme-example' })], both)).toEqual([1, 2]);
    expect(order(Q, [older, fact(2, '2026-04-01', { entity_slug: null })], both)).toEqual([1, 2]);
    expect(order(Q, [older, fact(2, '2026-04-01', { source_id: 'peer' })], both)).toEqual([1, 2]);
    expect(order(Q, [older, fact(2, '2026-04-01', { attributed_to: 'assistant' })], both)).toEqual([1, 2]);
    expect(order(Q, [older, fact(2, '2026-04-01', { fact: 'In 2019 dates were local.' })], both)).toEqual([1, 2]);
  });

  test('a question about the past, and a fact the question did not rank, keep the order', () => {
    expect(order('which time zone did exported dates previously use?', [older, fact(2, '2026-04-01')], both)).toEqual([1, 2]);
    expect(order(Q, [older, fact(2, '2026-04-01')], { 1: both[1]! })).toEqual([1, 2]);
  });
});

describe('challengedAmong', () => {
  let engine: PGLiteEngine;
  const ids: number[] = [];
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    for (const f of ['Dates are in local time.', 'Dates are in UTC.', 'Exports are weekly.']) ids.push((await engine.insertFact({ fact: f, kind: 'commitment', entity_slug: 'projects/widget-co', source: 'test' }, { source_id: 'default' })).id);
    const propose = (older: number, newer: number, pair: number, status: string) => engine.executeRaw(
      `INSERT INTO decide_proposals (source_id, sweep_id, pair_index, new_fact_id, old_fact_id, p_supersede, proposal_floor, status) VALUES ('default', 's1', $1, $2, $3, 0.7, 0.5, $4)`, [pair, newer, older, status]);
    await propose(ids[0]!, ids[1]!, 0, 'pending');
    await propose(ids[2]!, ids[1]!, 1, 'rejected');
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); });

  test('marks the older fact of an open proposal when the newer one is there too', async () => {
    expect([...await challengedAmong(engine, ids)]).toEqual([[ids[0]!, ids[1]!]]);
  });

  test('a newer fact the caller did not get is not named', async () => {
    expect((await challengedAmong(engine, [ids[0]!, ids[2]!])).size).toBe(0);
    expect((await challengedAmong(engine, [ids[0]!])).size).toBe(0);
  });
});
