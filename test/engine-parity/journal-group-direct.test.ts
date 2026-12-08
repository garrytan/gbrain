/**
 * Contract: grouped admission preserves order and counters; receipt filters and cancellation retain source/principal fences.
 * Regression: Rust must answer the typed journal members without a raw SQL fallback.
 * Existing held counter/source reads use the disposable native fixture handle only.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert, WriteCancellation } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const one = 'b0000000-0000-4000-8000-000000000001';
const two = 'b0000000-0000-4000-8000-000000000002';
async function setup(engine: BrainEngine, backend: string) {
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters(['fixture-group']);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters(['fixture-group']);
  }
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: one, operation: 'put', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['fixture-group'], items: [one, two].map((requestId, i) => ({
      requestId, pageId: null, slug: `notes/${i}`, digest: `digest-${i}`, intent: { body: `body-${i}` }, intentBytes: 10 + i,
      terminalReservation: 10000, clientRequestId: null })) };
  return group;
}
parityTest('grouped journal admission and receipt lists preserve order and filters', {
  methods: ['insertWriteRequestGroup', 'listWriteRequestRows', 'listWriteRequestsByRequestIds'],
}, async (engine, backend) => {
  const group = await setup(engine, backend);
  const rows = await engine.insertWriteRequestGroup(group);
  expect(rows.map(r => r.request_id)).toEqual([one, two]);
  expect(rows.map(r => r.intent)).toEqual([{ body: 'body-0' }, { body: 'body-1' }]);
  const filter = { before: null, limit: 10, slugPrefixes: null, operations: null, slugAllowList: null };
  const all = await engine.listWriteRequestRows('local_cli', one, 'default', filter);
  expect(all.map(r => r.request_id)).toEqual([two, one]);
  expect(await engine.listWriteRequestRows('local_cli', two, 'default', filter)).toEqual([]);
  expect(await engine.listWriteRequestRows('local_cli', one, 'missing', filter)).toEqual([]);
  expect((await engine.listWriteRequestRows('local_cli', one, 'default', { ...filter, slugAllowList: ['notes/1'], operations: ['fixture'] })).map(r => r.request_id)).toEqual([two]);
  expect(await engine.listWriteRequestRows('local_cli', one, 'default', { ...filter, operations: [] })).toEqual([]);
  expect((await engine.listWriteRequestRows('local_cli', one, 'default', { ...filter, before: String(all[0].sequence) })).map(r => r.request_id)).toEqual([one]);
  expect((await engine.listWriteRequestsByRequestIds([two, one, one])).map(r => r.request_id)).toEqual([one, two]);
  const counters = backend === 'rust' ? await (engine as RustEngine).openStore('insertWriteRequestGroup').brain.readCounterRows(['fixture-group'])
    : await engine.readCounterRows(['fixture-group']);
  expect(Number(counters[0].outstanding_count)).toBe(2);
  expect(Number(counters[0].intent_bytes)).toBe(21);
  return { requests: all.map(r => ({ request: r.request_id, intent: r.intent, state: r.state })),
    counters: counters.map((r: Record<string, unknown>) => ({ outstanding: Number(r.outstanding_count), bytes: Number(r.intent_bytes) })) };
});
parityTest('journal cancellation checks state and result size before releasing a reservation', {
  methods: ['insertWriteRequestGroup', 'cancelWriteRow', 'listWriteRequestsByRequestIds'],
}, async (engine, backend) => {
  const rows = await engine.insertWriteRequestGroup(await setup(engine, backend));
  const c: WriteCancellation = { id: rows[0].id, state: 'cancelled', expectState: 'running', expectExecutionToken: null,
    outcome: null, errorCode: 'fixture_cancel', errorMessage: null, consumerVersion: 'fixture', consumerHostId: null,
    errorDetail: null, resultBytes: 0, counterKeys: ['fixture-group'], intentBytes: 10, retainedBytes: 100,
    terminalReservation: 10000, probePurges: false };
  expect((await engine.cancelWriteRow(c))!.status).toBe('kept');
  expect((await engine.cancelWriteRow({ ...c, expectState: 'queued', resultBytes: 20000 }))!.status).toBe('too_large');
  expect((await engine.cancelWriteRow({ ...c, expectState: 'queued' }))!.status).toBe('cancelled');
  expect((await engine.cancelWriteRow({ ...c, expectState: 'queued' }))!.status).toBe('kept');
  const kept = await engine.listWriteRequestsByRequestIds([one, two]);
  expect(kept.map(r => r.state)).toEqual(['cancelled', 'queued']);
  return kept.map(r => ({ request: r.request_id, state: r.state, retained: Number(r.terminal_reservation) }));
});
