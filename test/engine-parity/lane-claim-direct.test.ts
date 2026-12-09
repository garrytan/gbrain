/** Contract: lane claim stamps retain request identity; token-fenced interruption charges cannot affect another claim. */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const id = 'e0000000-0000-4000-8000-000000000001';
const token = 'e0000000-0000-4000-8000-000000000002';
parityTest('lane claim reads preserve absent rows and released request reclamation refuses missing ids', {
  methods: ['selectClaimableLaneHead', 'reclaimReleasedWrite', 'stampLaneHeadClaim', 'chargeTransientInterruption'],
}, async (engine, backend) => {
  if (backend === 'rust') Object.defineProperty(engine, 'capabilities', { value: new Set([...engine.capabilities, 'managed_persistence']), configurable: true });
  const spec = { hostId: id, worktreeId: id, run: 'fixture', seenSequence: null, nonce: 'fixture', priority: null };
  expect(await engine.selectClaimableLaneHead(spec)).toBeNull();
  const stamp = { id, token, leaseMs: 1000, phaseJson: '{}' };
  expect(await engine.reclaimReleasedWrite(stamp)).toBeNull();
  expect(await engine.stampLaneHeadClaim(stamp)).toBeNull();
  expect(await engine.chargeTransientInterruption({ id, token, baseMs: 1000, maxMs: 2000 })).toBeNull();
  return null;
});
parityTest('lane claim stamps preserve row identity and token-fenced transient charges increment once', {
  methods: ['stampLaneHeadClaim', 'chargeTransientInterruption', 'reclaimReleasedWrite', 'insertWriteRequestGroup'],
}, async (engine, backend) => {
  if (backend === 'rust') Object.defineProperty(engine, 'capabilities', { value: new Set([...engine.capabilities, 'managed_persistence']), configurable: true });
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState('default')).incarnation;
    await brain.lockPersistenceCounters(['fixture-lane']);
  } else {
    incarnation = (await engine.readSourceMembership('default'))!.incarnation;
    await engine.lockPersistenceCounters(['fixture-lane']);
  }
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: id, operation: 'put', sourceId: 'default',
    sourceIncarnation: incarnation, worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' },
    admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['fixture-lane'], items: [{
      requestId: id, pageId: null, slug: 'notes/lane', digest: 'fixture', intent: { kind: 'put' }, intentBytes: 10,
      terminalReservation: 1000, clientRequestId: null }] };
  const [row] = await engine.insertWriteRequestGroup(group);
  const stamp = { id: row.id, token, leaseMs: 1000, phaseJson: '{}' };
  const claimed = await engine.stampLaneHeadClaim(stamp);
  expect(claimed!.request_id).toBe(id); expect(claimed!.state).toBe('running');
  expect(String(claimed!.seen_sequence)).toBe(String(row.sequence));
  expect(await engine.reclaimReleasedWrite(stamp)).toBeNull();
  expect(await engine.chargeTransientInterruption({ id: row.id, token: id, baseMs: 10, maxMs: 20 })).toBeNull();
  expect(await engine.chargeTransientInterruption({ id: row.id, token, baseMs: 10, maxMs: 20 })).toEqual({ transient_interruptions: 1 });
  return { request: claimed!.request_id, state: claimed!.state };
});
