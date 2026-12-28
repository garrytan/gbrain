/** Contract: derivation purge records are idempotent by request and read as pending until their sweep finishes. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('derivation purge records read pending and repeated requests remain pending', {
  methods: ['readDerivationPurgeState', 'recordDerivationPurgeRow'],
}, async engine => {
  const requestId = '11111111-2222-4333-8444-555555555555';
  expect(await engine.readDerivationPurgeState(requestId)).toBeNull();
  await engine.recordDerivationPurgeRow({ requestId, sourceId:'default', needles:['fixture'], patterns:['%fixture%'], pageIds:[] });
  expect(await engine.readDerivationPurgeState(requestId)).toEqual({ state:'pending', reason:null });
  await engine.recordDerivationPurgeRow({ requestId, sourceId:'default', needles:['replacement'], patterns:[], pageIds:[] });
  return await engine.readDerivationPurgeState(requestId);
});
parityTest('derivation purge request states remain independent across sources and missing request IDs', {
  methods: ['readDerivationPurgeState', 'recordDerivationPurgeRow'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  const requestId = '22222222-2222-4333-8444-555555555555';
  const missing = '33333333-2222-4333-8444-555555555555';
  await engine.recordDerivationPurgeRow({ requestId, sourceId:'other', needles:[], patterns:[], pageIds:[] });
  expect(await engine.readDerivationPurgeState(missing)).toBeNull();
  expect(await engine.readDerivationPurgeState(requestId)).toEqual({ state:'pending', reason:null });
  return { present:await engine.readDerivationPurgeState(requestId), absent:await engine.readDerivationPurgeState(missing) };
});
