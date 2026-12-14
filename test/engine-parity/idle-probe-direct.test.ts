/** Contract: a queued effect is work unless effects are paused. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import type { IdleProbeSpec } from '../../src/core/engine-sql/persistence-idle-probe.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const spec: IdleProbeSpec = { hostId:'11111111-2222-4333-8444-555555555555', excludedRoots:[], publishing:true, retryingTopologies:[], laneRoots:[], cursor:{ after:{ source_incarnation:'00000000-0000-0000-0000-000000000000', slug:'' }, highWater:null }, abandonedBefore:null, foregroundPriority:null, effectsPaused:false };
const requestId = '31000000-0000-4000-8000-000000000001';
async function seedEffect(engine: BrainEngine, backend: string) {
  const incarnation = backend === 'rust'
    ? (await (engine as RustEngine).openStore('insertWriteRequestGroup').brain.readSourceState('default')).incarnation
    : (await engine.readSourceMembership('default'))!.incarnation;
  if (backend === 'rust') await (engine as RustEngine).openStore('insertWriteRequestGroup').brain.lockPersistenceCounters(['idle-fixture']);
  else await engine.lockPersistenceCounters(['idle-fixture']);
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: 'idle-fixture', operation: 'put', sourceId: 'default', sourceIncarnation: incarnation,
    worktreeId: null, topologyGeneration: null, authority: {}, admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['idle-fixture'], items: [{ requestId,
      pageId: null, slug: 'notes/idle', digest: 'fixture', intent: { kind: 'put' }, intentBytes: 1, terminalReservation: 1, clientRequestId: null }] };
  const [row] = await engine.insertWriteRequestGroup(group);
  await engine.insertRemirrorEffects(row.id, 'default', {});
}
parityTest('idle work probe counts a queued effect', {
  methods:['probeIdleWork','insertWriteRequestGroup','insertRemirrorEffects','readWriteRequest'],
}, async (engine, backend) => {
  await seedEffect(engine, backend);
  const cursor = { after: { source_incarnation: (await engine.readSourceMembership('default'))!.incarnation, slug: '' }, highWater: null };
  const live = await engine.probeIdleWork({ ...spec, cursor });
  const request = await engine.readWriteRequest('local_cli', 'idle-fixture', requestId);
  expect(live?.work).toBe(true);
  expect(request?.request_id).toBe(requestId);
  return { live: live?.work, request: request === null ? null : { request_id: request.request_id, state: request.state, operation: request.operation, slug: request.slug, digest: request.digest } };
});
parityTest('idle work probe counts a queued effect but excludes it when effects are paused', {
  methods:['stampWriteClaim'],
}, async (engine, backend) => {
  await seedEffect(engine, backend);
  const cursor = { after: { source_incarnation: (await engine.readSourceMembership('default'))!.incarnation, slug: '' }, highWater: null };
  const live = await engine.probeIdleWork({ ...spec, cursor });
  const request = backend === 'rust'
    ? (await (engine as RustEngine).openStore('probeIdleWork').brain.readWriteRequest({ kind: 'local_cli', id: 'idle-fixture' }, requestId))!
    : (await engine.readWriteRequest('local_cli', 'idle-fixture', requestId))!;
  await engine.stampWriteClaim(request.id, '31000000-0000-4000-8000-000000000002', 60_000, '{}');
  const paused = await engine.probeIdleWork({ ...spec, cursor, effectsPaused:true });
  expect(live?.work).toBe(true);
  expect(paused?.work).toBe(false);
  return { live: live?.work, paused: paused?.work };
});
