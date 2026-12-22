/** Contract: SQL reads an absent graduation custody row; Rust refuses because it does not retain custody records. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('graduation gate reads are refused when Rust has no custody store', {methods:['readGraduationGateRow']}, async (engine) => {
  const row = await engine.readGraduationGateRow();
  expect(row).toBeNull();
  return row;
});
parityTest('graduation gate run-setting reads are refused when Rust has no custody store', {methods:['readGraduationGateRow']}, async (engine) => {
  const row = await engine.readGraduationGateRow({withRunSetting:true});
  expect(row).toBeNull();
  return row;
});
