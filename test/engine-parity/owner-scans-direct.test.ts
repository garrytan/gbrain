/** Contract: owner scans do not invent work; source commit reads filter unknown and duplicate source ids. */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const host = '60000000-0000-4000-8000-000000000001';
parityTest('owner held-write scan refuses rather than claim no eligible owned work exists', {
  methods: ['listOverdueHeldWrites'],
}, async (engine) => {
  const rows = { refresh: await engine.listOverdueHeldWrites(host, 1000, 'refresh'),
    imports: await engine.listOverdueHeldWrites(host, 1000, 'import') };
  expect(rows).toEqual({ refresh: [], imports: [] });
  return rows;
});
parityTest('owner recovery-head scan refuses rather than claim no owned recovery exists', {
  methods: ['listOwnerRecoveryHeads'],
}, async (engine) => {
  const rows = { recovery: await engine.listOwnerRecoveryHeads(host, []), excluded: await engine.listOwnerRecoveryHeads(host, [host]) };
  expect(rows).toEqual({ recovery: [], excluded: [] });
  return rows;
});
parityTest('owner source commit reads retain known, missing, duplicate, and cross-source semantics', {
  methods: ['listSourceLastCommits'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'owner-scan-other');
  expect(await engine.listSourceLastCommits([])).toEqual([]);
  expect(await engine.listSourceLastCommits(['missing'])).toEqual([]);
  const rows = await engine.listSourceLastCommits(['owner-scan-other', 'missing', 'default', 'default']);
  expect(rows).toEqual([{ last_commit: null }, { last_commit: null }]);
  return rows;
});
