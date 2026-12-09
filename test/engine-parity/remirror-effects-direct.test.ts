/** Contract: effect inserts retain request/source fences, kind order, and the first kind's stored data. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = 'a1000000-0000-4000-8000-000000000001';
parityTest('remirror and withdrawal effect inserts are idempotent per kind and preserve first stored data', {
  methods: ['insertRemirrorEffects', 'readRemirrorEffects', 'insertWithdrawalEffects', 'insertWriteRequestGroup'],
}, async (engine, backend) => {
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters(['fixture-effects']);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters(['fixture-effects']);
  }
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: id, operation: 'put', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['fixture-effects'], items: [{
      requestId: id, pageId: null, slug: 'notes/effects', digest: 'fixture', intent: { kind: 'put' }, intentBytes: 10,
      terminalReservation: 1000, clientRequestId: null }] };
  const [row] = await engine.insertWriteRequestGroup(group);
  expect(await engine.readRemirrorEffects(row.id)).toEqual([]);
  const data = { parked: false, skipped: [{ slug: 'notes/skip', reason: 'fixture' }] };
  await engine.insertRemirrorEffects(row.id, 'default', data);
  await engine.insertRemirrorEffects(row.id, 'default', { skipped: [] });
  const first = await engine.readRemirrorEffects(row.id);
  expect(first.map(r => r.kind)).toEqual(['git','withdrawal-mirror']);
  expect(first.every(r => r.parked && r.skipped[0]?.slug === 'notes/skip')).toBe(true);
  await engine.insertWithdrawalEffects({ requestId: row.id, sourceId: 'default', targets: [{ slug: 'notes/effects', page_id: 1, revision: 'fixture' }] });
  const after = await engine.readRemirrorEffects(row.id);
  expect(after.map(r => r.kind)).toEqual(['embedding','git','withdrawal-mirror']);
  expect(after[1].skipped).toEqual(first[0].skipped);
  return after;
});
parityTest('effects for an absent source insert nothing and unknown request reads stay empty', {
  methods: ['insertRemirrorEffects', 'insertWithdrawalEffects', 'readRemirrorEffects'],
}, async engine => {
  await engine.insertRemirrorEffects(id, 'missing', { nested: { fixture: true } });
  await engine.insertWithdrawalEffects({ requestId: id, sourceId: 'missing', targets: [] });
  expect(await engine.readRemirrorEffects(id)).toEqual([]);
  return [];
});
