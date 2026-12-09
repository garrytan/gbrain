/** Contract: subject moves preserve withdrawals and source fences, including destination collisions. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
const { parityTest } = parityArms(testBackends());
async function seed(engine:BrainEngine,backend:string,source:string,subject:string) {
  if (backend === 'rust') await (engine as RustEngine).openStore('moveFactWithdrawalSubject').brain.insertFactWithdrawal(source,'world','Fixture claim',subject,null);
  else await engine.insertFactWithdrawal(source,'world','Fixture claim',subject,null);
}
parityTest('withdrawal subject moves keep other sources unchanged', {methods:['moveFactWithdrawalSubject']}, async (engine,backend) => {
  await createSource(engine,backend,'work');
  await seed(engine,backend,'default','notes/old');
  await seed(engine,backend,'work','notes/old');
  await engine.moveFactWithdrawalSubject('default','notes/old','notes/new');
  expect(await engine.isFactWithdrawn('default','world','Fixture claim','notes/old',null)).toBe(false);
  expect(await engine.isFactWithdrawn('default','world','Fixture claim','notes/new',null)).toBe(true);
  expect(await engine.isFactWithdrawn('work','world','Fixture claim','notes/old',null)).toBe(true);
  return true;
});
parityTest('withdrawal subject moves tolerate destination collisions and repeated requests', {methods:['moveFactWithdrawalSubject']}, async (engine,backend) => {
  await seed(engine,backend,'default','notes/old');
  await seed(engine,backend,'default','notes/new');
  await engine.moveFactWithdrawalSubject('default','notes/old','notes/new');
  await engine.moveFactWithdrawalSubject('default','notes/old','notes/new');
  expect(await engine.isFactWithdrawn('default','world','Fixture claim','notes/old',null)).toBe(false);
  expect(await engine.isFactWithdrawn('default','world','Fixture claim','notes/new',null)).toBe(true);
  return true;
});
