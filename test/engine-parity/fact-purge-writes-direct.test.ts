/**
 * Contract: scoped purge page rewrites affect only the requested source, and empty cleanup is idempotent.
 * Regression: a page id alone must not permit a cross-source body replacement.
 * These cases use typed engine members only and local throwaway brains.
 */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
async function refusal(run: () => Promise<unknown>): Promise<never> {
  try { await run(); } catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
  throw new Error('expected engine_capability_missing');
}
parityTest('purge writes remove populated rows and retain other sources', {
  methods: ['planFactPurgeIds', 'lockPurgeSource', 'deletePurgedTakes', 'deletePurgeTrustProposals', 'deletePurgeOpenLoops', 'deletePurgeWriteGateHolds', 'deletePurgeWriteGateReceipts', 'deletePurgedFacts', 'deletePurgedChunks'],
}, async (engine, backend) => {
  const other = 'purge-other';
  const claim = 'Fixture purge claim.';
  await createSource(engine, backend, other);
  const [page, otherPage] = await Promise.all([
    engine.putPage('notes/purge', { type: 'note', title: 'Purge fixture', compiled_truth: 'before', timeline: '' }),
    engine.putPage('notes/purge', { type: 'note', title: 'Other fixture', compiled_truth: 'before', timeline: '' }, { sourceId: other }),
  ]);
  const [target, kept, crossSource] = await Promise.all([
    engine.insertFact({ fact: claim, source: 'fixture', visibility: 'world', entity_slug: 'notes/purge', valid_from: new Date('2026-01-01T00:00:00.000Z') }, { source_id: 'default' }),
    engine.insertFact({ fact: 'Kept fixture claim.', source: 'fixture', visibility: 'world', valid_from: new Date('2026-01-02T00:00:00.000Z') }, { source_id: 'default' }),
    engine.insertFact({ fact: claim, source: 'fixture', visibility: 'world', entity_slug: 'notes/purge', valid_from: new Date('2026-01-03T00:00:00.000Z') }, { source_id: other }),
  ]);
  const [hash] = await engine.computeFactFingerprints([claim]);
  await engine.addTakesBatch([{ page_id: Number(page.id), row_num: 1, claim, kind: 'belief', holder: 'world' }, { page_id: Number(otherPage.id), row_num: 1, claim, kind: 'belief', holder: 'world' }]);
  const targetTake = (await engine.listTakes({ page_id: Number(page.id) }))[0]!;
  const otherTake = (await engine.listTakes({ page_id: Number(otherPage.id) }))[0]!;
  const proposals = backend === 'rust'
    ? (engine as RustEngine).openStore('deletePurgeTrustProposals').brain
    : engine;
  await proposals.insertTrustProposal({ action: 'confirm', sourceId: 'default', target: { table: 'facts', id: Number(target.id) }, related: { table: 'takes', id: targetTake.id }, before: {}, proposer: 'fixture' });
  await proposals.insertTrustProposal({ action: 'confirm', sourceId: other, target: { table: 'facts', id: Number(crossSource.id) }, related: { table: 'takes', id: otherTake.id }, before: {}, proposer: 'fixture' });
  await engine.upsertOpenLoop({ sourceId: 'default', dedupKey: 'purge-target', loopType: 'decision_pending', summary: 'target', evidence: [], detector: 'manual', factId: Number(target.id), openedAt: '2026-01-01T00:00:00.000Z', lastActivityAt: '2026-01-01T00:00:00.000Z' });
  await engine.upsertOpenLoop({ sourceId: other, dedupKey: 'purge-other', loopType: 'decision_pending', summary: 'other', evidence: [], detector: 'manual', factId: Number(crossSource.id), openedAt: '2026-01-02T00:00:00.000Z', lastActivityAt: '2026-01-02T00:00:00.000Z' });
  await engine.upsertChunks('notes/purge', [{ chunk_index: 0, chunk_text: claim, chunk_source: 'compiled_truth' }]);
  const gated = backend === 'rust'
    ? (engine as RustEngine).openStore('deletePurgeWriteGateHolds').brain
    : engine as unknown as { upsertWriteGateHold: (input: Record<string, unknown>) => Promise<number>; upsertWriteGateReceipt: (input: Record<string, unknown>) => Promise<number> };
  const hold = await gated.upsertWriteGateHold({ kind: 'fact', source_id: 'default', slug: 'notes/purge', fingerprint: 'fixture-hold', detector_version: 1, tier: 'unknown', reason_families: [], reasons: [], detector_error: false, payload: { fact: claim }, write_origin: null, request_id: null });
  await gated.upsertWriteGateHold({ kind: 'fact', source_id: other, slug: 'notes/purge', fingerprint: 'fixture-other-hold', detector_version: 1, tier: 'unknown', reason_families: [], reasons: [], detector_error: false, payload: { fact: claim }, write_origin: null, request_id: null });
  for (const [table, id, source, content] of [['facts', String(target.id), 'default', 'fact'], ['takes', String(targetTake.id), 'default', 'take'], ['write_gate_holds', String(hold), 'default', 'hold'], ['facts', String(crossSource.id), other, 'other']] as const) await gated.upsertWriteGateReceipt({ target_table: table, target_id: id, source_id: source, content_hash: content, tier: 'unknown', detector_version: 1, verdict: 'flag', reason_families: [], reasons: [], detector_error: false, request_id: null });
  expect((await engine.planFactPurgeIds('default', 'world', hash!, '*')).map(({ id }) => Number(id))).toEqual([Number(target.id)]);
  expect(await engine.lockPurgeSource('default')).not.toBeNull();
  expect(await engine.lockPurgeSource('missing')).toBeNull();
  expect(await engine.deletePurgedTakes([targetTake.id])).toBe(1);
  expect(await engine.deletePurgeTrustProposals('default', [Number(target.id)], [targetTake.id])).toBe(1);
  expect(await engine.deletePurgeOpenLoops('default', [Number(target.id)])).toBe(1);
  expect(await engine.deletePurgeWriteGateHolds('default', hash!)).toEqual([String(hold)]);
  expect(await engine.deletePurgeWriteGateReceipts([String(target.id)], [String(targetTake.id)], [String(hold)])).toBe(3);
  expect(await engine.deletePurgedFacts([Number(target.id)], 'default')).toBe(1);
  expect(await engine.deletePurgedChunks([Number(page.id)])).toBe(1);
  expect((await engine.planFactPurgeIds(other, 'world', hash!, '*')).map(({ id }) => Number(id))).toEqual([Number(crossSource.id)]);
  expect(await engine.listTakes({ page_id: Number(otherPage.id) })).toHaveLength(1);
  expect(await engine.listOpenLoops({ sourceIds: [other] })).toHaveLength(1);
  expect(kept.id).toBeGreaterThan(0);
  return { deleted: 8, crossSource: true };
});
parityTest('core edit notice cleanup has no Rust store representation', {
  methods: ['blankPurgeCoreEditNotices'],
}, async (engine, backend) => {
  if (backend === 'rust') return refusal(() => engine.blankPurgeCoreEditNotices('default', 'fixture'));
  expect(await engine.blankPurgeCoreEditNotices('default', 'fixture')).toBe(0);
  return 0;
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
