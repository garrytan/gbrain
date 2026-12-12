/**
 * Part 7b parity, group r (the statements the repair and purge-replay callers ran through executeRaw): each member answers
 * the same on PGLite, Postgres and the Rust store, through the public BrainEngine surface only. A typed refusal on any arm is
 * a failure (`strict`, setup included), except where a case says a member is held on Rust.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { PRINCIPAL, seedRequests } from '../helpers/part7b-7375-journal.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readRepairCursor', 'writeRepairCursor', 'deleteRepairCursor', 'readJournalCounterTotals', 'listRequestStates'] as const;

async function strict<T>(backend: ParityBackend, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure`);
    throw error;
  }
}
/** Every selected arm must have run every member through `strict`. */
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const A = '80000000-0000-4000-8000-0000000000a1', B = '80000000-0000-4000-8000-0000000000a2', C = '80000000-0000-4000-8000-0000000000a3';

parityTest('the repair cursor is written, replaced, read and dropped under its fingerprint', {
  methods: ['readRepairCursor', 'writeRepairCursor', 'deleteRepairCursor'],
}, async (e, b) => {
  const none = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  await strict(b, 'writeRepairCursor', () => e.writeRepairCursor('fp-one', { kind: 'k', scope: { source_ids: ['default'] }, cursor: { after: 5 }, run_id: 'run-1' }));
  await strict(b, 'writeRepairCursor', () => e.writeRepairCursor('fp-two', { kind: 'k', cursor: null, run_id: 'run-2' }));
  const first = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  await strict(b, 'writeRepairCursor', () => e.writeRepairCursor('fp-one', { kind: 'k', cursor: { after: 9 }, run_id: 'run-1' }));
  const replaced = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  await strict(b, 'deleteRepairCursor', () => e.deleteRepairCursor('fp-one'));
  await strict(b, 'deleteRepairCursor', () => e.deleteRepairCursor('fp-never'));
  const dropped = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-one'));
  const kept = await strict(b, 'readRepairCursor', () => e.readRepairCursor('fp-two'));
  expect({ none, dropped }).toEqual({ none: null, dropped: null });
  expect(first).toEqual([{ kind: 'k', scope: { source_ids: ['default'] }, cursor: { after: 5 }, run_id: 'run-1' }]);
  expect(replaced).toEqual([{ kind: 'k', cursor: { after: 9 }, run_id: 'run-1' }]);
  expect(kept).toEqual([{ kind: 'k', cursor: null, run_id: 'run-2' }]);
  return { none, first, replaced, dropped, kept };
});

parityTest('readJournalCounterTotals and listRequestStates read the counters and states the journal holds', {
  methods: ['readJournalCounterTotals', 'listRequestStates', 'insertWriteRequestGroup'],
}, async (e, b) => {
  await seedRequests(e, b, [{ requestId: A, slug: 'notes/a' }, { requestId: B, slug: 'notes/b' }]);
  const totals = await strict(b, 'readJournalCounterTotals', () => e.readJournalCounterTotals(['fixture-r', 'absent']));
  const none = await strict(b, 'readJournalCounterTotals', () => e.readJournalCounterTotals([]));
  const states = await strict(b, 'listRequestStates', () => e.listRequestStates('local_cli', PRINCIPAL, [A, B, C]));
  const other = await strict(b, 'listRequestStates', () => e.listRequestStates('local_cli', '80000000-0000-4000-8000-0000000000bb', [A]));
  const empty = await strict(b, 'listRequestStates', () => e.listRequestStates('local_cli', PRINCIPAL, []));
  const byId = (rows: Array<{ request_id: string; state: string }>) => rows.map(r => `${r.request_id}:${r.state}`).sort();
  expect(totals.map(t => t.key)).toEqual(['fixture-r']);
  expect(none).toEqual([]);
  expect(byId(states)).toEqual([`${A}:queued`, `${B}:queued`]);
  expect([other, empty]).toEqual([[], []]);
  return { totals: totals.map(t => ({ key: t.key, ids: Number(t.lifetime_ids), bytes: Number(t.terminal_bytes) })), states: byId(states) };
});
