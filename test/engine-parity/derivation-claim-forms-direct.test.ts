/** Contract: derivation claims normalize punctuation, case and whitespace, remove empty duplicates and sort in byte order. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('derivation claim forms normalize, deduplicate and sort claims', {
  methods: ['listDerivationClaimForms'],
}, async engine => {
  const rows = await engine.listDerivationClaimForms([' ZETA! ', 'Alpha, beta.', 'alpha   beta', '', '   ', 'ZETA!']);
  expect(rows).toEqual(['alpha beta','zeta']);
  return rows;
});
parityTest('derivation claim forms drop empty claims and preserve SQL Unicode folding', {
  methods: ['listDerivationClaimForms'],
}, async engine => {
  expect(await engine.listDerivationClaimForms([])).toEqual([]);
  expect(await engine.listDerivationClaimForms(['',' ... ','\t\n'])).toEqual([]);
  const rows = await engine.listDerivationClaimForms(['ΟΣ', 'ος', 'İ', 'i', 'café']);
  expect(rows).toContain('café');
  expect(new Set(rows).size).toBe(rows.length);
  return rows;
});
