/** Contract: withdrawal coverage matches the source, visibility, fingerprint and subject or wildcard subject. */
import { createHash } from 'node:crypto';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('withdrawal coverage matches a stored claim and exact subject but not another source or visibility', {
  methods: ['hasCoveringFactWithdrawal'],
}, async (engine, backend) => {
  const claim = 'Fixture withdrawn claim';
  if (backend === 'rust') await (engine as RustEngine).openStore('hasCoveringFactWithdrawal').brain.insertFactWithdrawal('default','private',claim,'notes/entity',null);
  else await engine.insertFactWithdrawal('default','private',claim,'notes/entity',null);
  expect(await engine.hasCoveringFactWithdrawal('default','private',createHash('sha256').update(claim.toLowerCase()).digest('hex'),claim,'notes/entity')).toBe(true);
  expect(await engine.hasCoveringFactWithdrawal('other','private',createHash('sha256').update(claim.toLowerCase()).digest('hex'),claim,'notes/entity')).toBe(false);
  expect(await engine.hasCoveringFactWithdrawal('default','world',createHash('sha256').update(claim.toLowerCase()).digest('hex'),claim,'notes/entity')).toBe(false);
  expect(await engine.hasCoveringFactWithdrawal('default','private',createHash('sha256').update(claim.toLowerCase()).digest('hex'),claim,'notes/other')).toBe(false);
  return true;
});
parityTest('wildcard withdrawal covers any subject while an unrelated claim stays readable', {
  methods: ['hasCoveringFactWithdrawal'],
}, async (engine, backend) => {
  const claim = 'Fixture wildcard claim';
  if (backend === 'rust') await (engine as RustEngine).openStore('hasCoveringFactWithdrawal').brain.insertFactWithdrawal('default','world',claim,'*',null);
  else await engine.insertFactWithdrawal('default','world',claim,'*',null);
  expect(await engine.hasCoveringFactWithdrawal('default','world',createHash('sha256').update(claim.toLowerCase()).digest('hex'),claim,'notes/anything')).toBe(true);
  expect(await engine.hasCoveringFactWithdrawal('default','world','not-the-hash','Unrelated claim','notes/anything')).toBe(false);
  return true;
});
