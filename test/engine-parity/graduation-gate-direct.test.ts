/** Contract: SQL reads an absent graduation custody row; Rust refuses because it does not retain custody records. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
async function refusal(run: () => Promise<unknown>): Promise<never> {
  try { await run(); } catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
  throw new Error('expected engine_capability_missing');
}
parityTest('graduation gate reads are refused when Rust has no custody store', {methods:['readGraduationGateRow']}, async (engine, backend) => {
  if (backend === 'rust') return refusal(() => engine.readGraduationGateRow());
  const row = await engine.readGraduationGateRow();
  expect(row).toBeNull();
  return row;
});
parityTest('graduation gate run-setting reads are refused when Rust has no custody store', {methods:['readGraduationGateRow']}, async (engine, backend) => {
  if (backend === 'rust') return refusal(() => engine.readGraduationGateRow({withRunSetting:true}));
  const row = await engine.readGraduationGateRow({withRunSetting:true});
  expect(row).toBeNull();
  return row;
});
