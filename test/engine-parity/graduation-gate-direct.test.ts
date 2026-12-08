/** Contract: a fresh brain has no graduation custody row, with or without transaction run settings. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('graduation gate is absent on a fresh brain', {methods:['readGraduationGateRow']}, async engine => {
  const row = await engine.readGraduationGateRow();
  expect(row).toBeNull();
  return row;
});
parityTest('graduation gate remains absent when the caller requests run settings', {methods:['readGraduationGateRow']}, async engine => {
  const row = await engine.readGraduationGateRow({withRunSetting:true});
  expect(row).toBeNull();
  return row;
});
