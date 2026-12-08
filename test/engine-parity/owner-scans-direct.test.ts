/** Contract: owner scans do not invent work; source commit reads filter unknown and duplicate source ids. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const host = '60000000-0000-4000-8000-000000000001';
parityTest('owner scans find no deferred holds or recovery heads without owned worktrees', {
  methods: ['listOverdueHeldWrites', 'listOwnerRecoveryHeads'],
}, async engine => {
  const rows = { refresh: await engine.listOverdueHeldWrites(host, 1000, 'refresh'),
    imports: await engine.listOverdueHeldWrites(host, 1000, 'import'), recovery: await engine.listOwnerRecoveryHeads(host, []),
    excluded: await engine.listOwnerRecoveryHeads(host, [host]) };
  expect(rows).toEqual({ refresh: [], imports: [], recovery: [], excluded: [] });
  return rows;
});
parityTest('owner source commit reads retain known-source set semantics', {
  methods: ['listSourceLastCommits'],
}, async engine => {
  expect(await engine.listSourceLastCommits([])).toEqual([]);
  expect(await engine.listSourceLastCommits(['missing'])).toEqual([]);
  const rows = await engine.listSourceLastCommits(['missing', 'default', 'default']);
  expect(rows).toEqual([{ last_commit: null }]);
  return rows;
});
