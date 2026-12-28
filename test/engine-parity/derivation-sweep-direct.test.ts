/** Contract: bounded sweeps clear completed empty records, retain other sources, and do no work without a budget. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const limits = {batchRows:10,totalMs:2000,statementMs:1000,inlineMs:1000,finalizeWaitMs:100};
const first = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
parityTest('derivation sweep removes a completed empty record only within its source', {methods:['continueDerivationSweep']}, async (engine,backend) => {
  await createSource(engine,backend,'work');
  await engine.recordDerivationPurgeRow({requestId:first,sourceId:'default',needles:['fixture'],patterns:[],pageIds:[]});
  await engine.recordDerivationPurgeRow({requestId:other,sourceId:'work',needles:['fixture'],patterns:[],pageIds:[]});
  const swept = await engine.continueDerivationSweep('default',{first},limits);
  expect(swept).toEqual({deleted:0,work:[]});
  expect(await engine.readDerivationPurgeState(first)).toBeNull();
  expect((await engine.readDerivationPurgeState(other))?.state).toBe('pending');
  return swept;
});
parityTest('derivation sweep honors a zero budget and then resumes the record', {methods:['continueDerivationSweep']}, async engine => {
  await engine.recordDerivationPurgeRow({requestId:first,sourceId:'default',needles:['fixture'],patterns:[],pageIds:[]});
  expect(await engine.continueDerivationSweep('default',{}, {...limits,totalMs:0})).toEqual({deleted:0,work:[]});
  expect((await engine.readDerivationPurgeState(first))?.state).toBe('pending');
  const swept = await engine.continueDerivationSweep('default',{retry:first,inline:true},limits);
  expect(await engine.readDerivationPurgeState(first)).toBeNull();
  return swept;
});
