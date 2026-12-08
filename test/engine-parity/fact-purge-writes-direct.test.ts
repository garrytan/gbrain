/**
 * Contract: scoped purge page rewrites affect only the requested source, and empty cleanup is idempotent.
 * Regression: a page id alone must not permit a cross-source body replacement.
 * These cases use typed engine members only and local throwaway brains.
 */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
parityTest('purge cleanup with empty ids leaves no invented rows or effects', {
  methods: ['planFactPurgeIds', 'lockPurgeSource', 'deletePurgedTakes', 'deletePurgeTrustProposals', 'deletePurgeOpenLoops', 'deletePurgeWriteGateHolds', 'deletePurgeWriteGateReceipts', 'blankPurgeCoreEditNotices', 'deletePurgedFacts', 'deletePurgedChunks'],
}, async engine => {
  const rows = { plan: await engine.planFactPurgeIds('default', 'public', 'none', '*'), source: await engine.lockPurgeSource('missing'), takes: await engine.deletePurgedTakes([]), trust: await engine.deletePurgeTrustProposals('default', [], []), loops: await engine.deletePurgeOpenLoops('default', []), holds: await engine.deletePurgeWriteGateHolds('default', 'none'), receipts: await engine.deletePurgeWriteGateReceipts([], [], []), notices: await engine.blankPurgeCoreEditNotices('default', 'none'), facts: await engine.deletePurgedFacts([], 'default'), chunks: await engine.deletePurgedChunks([]) };
  expect(rows).toEqual({ plan: [], source: null, takes: 0, trust: 0, loops: 0, holds: [], receipts: 0, notices: 0, facts: 0, chunks: 0 });
  return rows;
});
parityTest('purge body rewrites require the page source and return only that source pages', {
  methods: ['putPage', 'getPage', 'listPagesForPurgeRewrite', 'updatePageBodyForPurge'],
}, async engine => {
  await engine.putPage('notes/purge', { type: 'note', title: 'Purge fixture', compiled_truth: 'before', timeline: '' });
  const page = (await engine.getPage('notes/purge'))!;
  const rows = await engine.listPagesForPurgeRewrite('default', [Number(page.id)]);
  expect(rows.map(r => r.slug)).toEqual(['notes/purge']);
  expect(await engine.listPagesForPurgeRewrite('missing', [Number(page.id)])).toEqual([]);
  await engine.updatePageBodyForPurge('missing', Number(page.id), 'wrong', '', 'wrong-hash');
  expect((await engine.getPage('notes/purge'))!.compiled_truth).toBe('before');
  await engine.updatePageBodyForPurge('default', Number(page.id), 'after', '', 'fixture-hash');
  const after = (await engine.getPage('notes/purge'))!;
  expect(after.compiled_truth).toBe('after');
  return { slugs: rows.map(r => r.slug), body: after.compiled_truth, hash: after.content_hash };
});
