/** Contract: withdrawal checks use source, visibility and subject fences, including member pages and wildcard subjects. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
const { parityTest } = parityArms(testBackends());
parityTest('withdrawal checks match entity or member subjects with source and visibility fences', {methods:['isFactWithdrawn']}, async (engine,backend) => {
  const claim = 'Fixture withdrawn claim';
  if (backend === 'rust') await (engine as RustEngine).openStore('isFactWithdrawn').brain.insertFactWithdrawal('default','private',claim,'notes/member',null);
  else await engine.insertFactWithdrawal('default','private',claim,'notes/member',null);
  expect(await engine.isFactWithdrawn('default','private',claim,'notes/member',null)).toBe(true);
  expect(await engine.isFactWithdrawn('default',null,claim,null,'notes/member')).toBe(true);
  expect(await engine.isFactWithdrawn('other','private',claim,'notes/member',null)).toBe(false);
  expect(await engine.isFactWithdrawn('default','world',claim,'notes/member',null)).toBe(false);
  expect(await engine.isFactWithdrawn('default','private',claim,'notes/other',null)).toBe(false);
  return true;
});
parityTest('wildcard withdrawal matches normalized claims but not unrelated claims', {methods:['isFactWithdrawn']}, async (engine,backend) => {
  const claim = 'Fixture wildcard claim';
  if (backend === 'rust') await (engine as RustEngine).openStore('isFactWithdrawn').brain.insertFactWithdrawal('default','world',claim,'*',null);
  else await engine.insertFactWithdrawal('default','world',claim,'*',null);
  expect(await engine.isFactWithdrawn('default','world','  FIXTURE wildcard CLAIM  ',null,null)).toBe(true);
  expect(await engine.isFactWithdrawn('default','world','Unrelated claim',null,null)).toBe(false);
  return true;
});
