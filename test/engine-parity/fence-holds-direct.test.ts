/** Contract: fence hold reads preserve source, kind and owner filters; key locks do not invent hold rows. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('fence hold filters preserve empty and missing owner state', {
  methods: ['listFenceHoldRows'],
}, async engine => {
  expect(await engine.listFenceHoldRows([], [])).toEqual([]);
  expect(await engine.listFenceHoldRows(['default'], ['facts'])).toEqual([]);
  expect(await engine.listFenceHoldRows(['default'], ['facts'], 'fixture-owner')).toEqual([]);
  expect(await engine.listFenceHoldRows(['missing'], ['takes'], '')).toEqual([]);
  return [];
});
parityTest('generation key lock leaves hold rows unchanged across repeated acquisitions', {
  methods: ['lockGenerationKey', 'listFenceHoldRows'],
}, async engine => {
  await engine.lockGenerationKey('fixture:default:facts:owner');
  await engine.lockGenerationKey('fixture:default:facts:owner');
  expect(await engine.listFenceHoldRows(['default'], ['facts'], 'owner')).toEqual([]);
  return [];
});
