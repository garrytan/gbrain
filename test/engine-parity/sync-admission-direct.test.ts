/** Contract: admission reads fence principals and sources; dated stamps replace only the named checkpoint. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const one = 'c0000000-0000-4000-8000-000000000001';
parityTest('admission reads select each named request once and fence the admitting principal', {
  methods: ['readAdmittedWriteRequests', 'insertWriteRequestGroup'],
}, async (engine, backend) => {
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters(['fixture-admission']);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters(['fixture-admission']);
  }
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: one, operation: 'put', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['fixture-admission'], items: [{
      requestId: one, pageId: null, slug: 'notes/admission', digest: 'fixture', intent: { kind: 'delete' }, intentBytes: 10,
      terminalReservation: 1000, clientRequestId: null }] };
  await engine.insertWriteRequestGroup(group);
  const rows = await engine.readAdmittedWriteRequests('local_cli', one, [one, one], false);
  expect(rows.map(r => r.request_id)).toEqual([one]);
  expect(await engine.readAdmittedWriteRequests('local_cli', 'other', [one], false)).toEqual([]);
  expect(await engine.readAdmittedWriteRequests('local_cli', one, [one], true)).toEqual([]);
  expect(await engine.readAdmittedWriteRequests('local_cli', one, [], false)).toEqual([]);
  return rows.map(r => ({ request: r.request_id, state: r.state, intent: r.intent }));
});
parityTest('sync admission stamps preserve value and database time with isolated effect probes', {
  methods: ['writeSyncAdmissionStamp', 'readSyncAdmissionEffects', 'readOpCheckpointRecord'],
}, async engine => {
  const at = await engine.writeSyncAdmissionStamp('fixture-admission', 'one', 'restricted');
  expect(Number.isFinite(Date.parse(at))).toBe(true);
  const row = await engine.readOpCheckpointRecord('fixture-admission', 'one');
  expect(row!.completed_keys).toEqual([{ value: 'restricted', set_at: at }]);
  expect(await engine.readOpCheckpointRecord('fixture-admission', 'other')).toBeNull();
  const input = { lockId: 'fixture-lock', passOp: 'fixture-pass', passKey: 'missing', setAt: at,
    sourceId: 'default', incarnation: 'c0000000-0000-4000-8000-000000000002', kinds: ['delete'] };
  expect(await engine.readSyncAdmissionEffects(input)).toEqual({ pinned: false, destructive: false });
  expect(await engine.readSyncAdmissionEffects({ ...input, setAt: null, kinds: [] })).toEqual({ pinned: false, destructive: false });
  return { value: (row!.completed_keys as Array<{ value: string }>).map(r => r.value), effects: await engine.readSyncAdmissionEffects(input) };
});
