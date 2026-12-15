/** Contract: bounded sweeps clear completed empty records, retain other sources, and do no work without a budget. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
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

// A NUL byte in a bound text parameter: Postgres refuses it with 22021 and its own message, with no member name in front. It
// binds the retry id, the source, then the first id, reading each (a NUL refused, a uuid cast) before the next.
const N = '\u0000';
const NUL_REFUSAL = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };
const badUuid = { code: '22P02', message: 'invalid input syntax for type uuid: "zz"' };
const nulOutcome = async (run: () => Promise<unknown>) => {
  const out = await settleRejectionExact(run);
  return 'value' in out ? { value: out.value } : { code: out.code, message: out.message };
};
parityTest('derivation sweep refuses a NUL in the source or an id with 22021, in bind order against a malformed id', {methods:['continueDerivationSweep']}, async engine => {
  const sweep = (source: string, ids: {first?: string; retry?: string}, over: object = {}) => nulOutcome(() => engine.continueDerivationSweep(source, ids, {...limits, ...over}));
  const view = {
    source: await sweep('default' + N, {}),
    sourceZeroBudget: await sweep('default' + N, {}, {totalMs: 0}),
    first: await sweep('default', {first: first + N}),
    retry: await sweep('default', {retry: first + N}),
    badRetryNulSource: await sweep('default' + N, {retry: 'zz'}),
    badFirstNulSource: await sweep('default' + N, {first: 'zz'}),
    nulRetryNulSource: await sweep('default' + N, {retry: first + N}),
    nulFirstBadRetry: await sweep('default', {first: first + N, retry: 'zz'}),
    badFirstNulRetry: await sweep('default', {first: 'zz', retry: first + N}),
  };
  expect(view).toEqual({
    source: NUL_REFUSAL, sourceZeroBudget: NUL_REFUSAL, first: NUL_REFUSAL, retry: NUL_REFUSAL, badRetryNulSource: badUuid,
    badFirstNulSource: NUL_REFUSAL, nulRetryNulSource: NUL_REFUSAL, nulFirstBadRetry: badUuid, badFirstNulRetry: NUL_REFUSAL,
  });
  return view;
});
