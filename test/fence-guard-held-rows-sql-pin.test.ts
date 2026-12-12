/**
 * The fence guard's held-row read (trust/fence-guard.ts heldRows) sends Postgres the statement it sent before the C1
 * carry: the same text and the same bound values, whatever page the caller names.
 *
 * Protects: on PGLite and Postgres the held-row lock keeps its exact statement: `x.id = ANY($1)`, no page filter,
 * `ORDER BY x.id FOR UPDATE`, the writer's tier as `$2` when named. The typed member listHeldRows (engine-sql/
 * trust-fence.ts) adds `x.page_id = $n`, a CROSS JOIN for the writer and `FOR UPDATE OF x`, so a caller whose ids are
 * not all on the named page (a page republished under a new id, a timeline row with no page row) would get fewer rows
 * back and lock fewer rows. Only a brain with no raw SQL (the Rust store, keyed by page) takes the typed member.
 * Fails when heldRows sends the typed member's statement on a raw-SQL engine, or drifts in text or parameter order.
 * No database: the engine runs on the recording fake. PGLite sends the same executeRaw text.
 */
import { describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { heldRows } from '../src/core/trust/fence-guard.ts';
import { trustRankSql } from '../src/core/trust/tier.ts';
import type { BrainEngine } from '../src/core/engine.ts';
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

// The statement as heldRows wrote it by hand (master before the carry), built the way it was built.
const WRITER_RANK = trustRankSql(`COALESCE(NULLIF(current_setting('gbrain.write_trust_tier', true), ''), 'unknown')`);
const OPEN_CONTEST = (table: string) => `EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.status = 'pending' AND tp.action = 'forget'
  AND tp.target_table = '${table}' AND tp.target_id = x.id)`;
const handWritten = (table: 'takes' | 'timeline_entries', writer: string | undefined, pending: boolean) =>
  `SELECT x.id, x.trust_tier FROM ${table} x WHERE x.id = ANY($1::bigint[])
      AND (${trustRankSql('x.trust_tier')} > ${writer ? trustRankSql('$2::text') : WRITER_RANK}${pending ? ` OR ${OPEN_CONTEST(table)}` : ''}) ORDER BY x.id FOR UPDATE`;

describe('the fence guard held-row read sends the hand-written statement on a raw-SQL engine', () => {
  for (const table of ['takes', 'timeline_entries'] as const) {
    for (const opts of [{}, { pending: true }, { writer: 'agent_written' as const }, { writer: 'agent_written' as const, pending: true }]) {
      test(`${table} ${JSON.stringify(opts)}`, () => same(
        e => e.executeRaw(handWritten(table, opts.writer, 'pending' in opts && opts.pending === true), opts.writer ? [[5, 3], opts.writer] : [[5, 3]]),
        e => heldRows(e as unknown as BrainEngine, table, 7, [5, 3], opts)));
    }
  }

  test('the named page does not filter: ids on other pages and an absent page row are read as before', async () => {
    const statement = handWritten('timeline_entries', 'agent_written', true);
    await same(e => e.executeRaw(statement, [[11, 12], 'agent_written']),
      e => heldRows(e as unknown as BrainEngine, 'timeline_entries', 7, [11, 12], { writer: 'agent_written', pending: true }));
    await same(e => e.executeRaw(statement, [[11, 12], 'agent_written']),
      e => heldRows(e as unknown as BrainEngine, 'timeline_entries', null, [11, 12], { writer: 'agent_written', pending: true }));
  });

  test('no ids send nothing', async () => {
    expect(await sent(e => heldRows(e as unknown as BrainEngine, 'takes', 7, []))).toEqual([]);
  });
});

describe('a brain with no raw SQL takes the typed member, keyed by the page', () => {
  const store = () => {
    const calls: unknown[] = [];
    const engine = {
      capabilities: new Set<string>(),
      executeRaw: async () => { throw new Error('a brain with no raw SQL refuses executeRaw'); },
      listHeldRows: async (q: unknown) => { calls.push(q); return [{ id: '5', trust_tier: 'operator_curated' }]; },
    } as unknown as BrainEngine;
    return { calls, engine };
  };

  test('the member gets the page, the ids, the writer and pending', async () => {
    const { calls, engine } = store();
    const held = await heldRows(engine, 'takes', 7, [5, 3], { writer: 'agent_written', pending: true });
    expect({ held: [...held], calls }).toEqual({
      held: [[5, 'operator_curated']],
      calls: [{ table: 'takes', pageId: 7, ids: [5, 3], writer: 'agent_written', pending: true }],
    });
  });

  test('with no page row it refuses (fail closed) and reads nothing; with no ids there is nothing to guard', async () => {
    const { calls, engine } = store();
    const refused = await heldRows(engine, 'timeline_entries', null, [5]).then(() => null, (e: { code?: string; message?: string }) => ({ code: e.code, message: e.message }));
    expect({ refused, calls, none: [...await heldRows(engine, 'timeline_entries', null, [])] }).toEqual({
      refused: { code: 'engine_capability_missing', message: expect.stringContaining('listHeldRows (held rows need a page)') },
      calls: [], none: [],
    });
  });
});
