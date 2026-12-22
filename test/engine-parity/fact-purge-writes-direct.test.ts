/**
 * Contract: scoped purge page rewrites affect only the requested source, and empty cleanup is idempotent.
 * Regression: a page id alone must not permit a cross-source body replacement.
 * These cases use typed engine members only and local throwaway brains.
 */
import { expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { AUDIT_ROW_SOURCES } from '../../src/core/facts/audit-sources.ts';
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
parityTest('planFactPurgeIds enforces multi-source, unbacked-entity, outcome-marker, visibility, and expired fences', {
  methods: ['putPage', 'deletePage', 'insertFact', 'computeFactFingerprints', 'planFactPurgeIds'],
}, async (engine, backend) => {
  const other = 'purge-other';
  const claim = 'Alice Example prefers espresso.';
  const claimVariant = '  ALICE EXAMPLE   prefers espresso! ';
  await createSource(engine, backend, other);

  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'body', timeline: '' });
  await engine.putPage('companies/acme-example', { type: 'company', title: 'Acme Example', compiled_truth: 'body', timeline: '' });
  await engine.putPage('backed-bare', { type: 'note', title: 'Backed Bare', compiled_truth: 'body', timeline: '' });
  await engine.putPage('soft-deleted-bare', { type: 'note', title: 'Soft Deleted Bare', compiled_truth: 'body', timeline: '' });
  await engine.deletePage('soft-deleted-bare');
  await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Other', compiled_truth: 'body', timeline: '' }, { sourceId: other });

  const labels = new Map<number, string>();
  const add = async (label: string, input: Parameters<typeof engine.insertFact>[0], sourceId = 'default') => {
    const row = await engine.insertFact(input, { source_id: sourceId });
    labels.set(Number(row.id), label);
    return Number(row.id);
  };

  await add('alice-world', { fact: claim, source: 'fixture:p', entity_slug: 'people/alice-example', visibility: 'world' });
  await add('alice-variant', { fact: claimVariant, source: 'fixture:p', entity_slug: 'people/alice-example', visibility: 'world' });
  await add('alice-expired', { fact: claim, source: 'fixture:p', entity_slug: 'people/alice-example', visibility: 'world', valid_until: new Date('2020-01-01T00:00:00.000Z') });
  await add('acme-world', { fact: claim, source: 'fixture:p', entity_slug: 'companies/acme-example', visibility: 'world' });
  await add('unbacked-bare', { fact: claim, source: 'fixture:p', entity_slug: 'alice-example', visibility: 'world' });
  await add('backed-bare', { fact: claim, source: 'fixture:p', entity_slug: 'backed-bare', visibility: 'world' });
  await add('soft-deleted-bare', { fact: claim, source: 'fixture:p', entity_slug: 'soft-deleted-bare', visibility: 'world' });
  await add('empty-entity', { fact: claim, source: 'fixture:p', entity_slug: '', visibility: 'world' });
  await add('null-entity', { fact: claim, source: 'fixture:p', entity_slug: null, visibility: 'world' });
  await add('alice-private', { fact: claim, source: 'fixture:p', entity_slug: 'people/alice-example', visibility: 'private' });
  await add('other-source-alice', { fact: claim, source: 'fixture:p', entity_slug: 'people/alice-example', visibility: 'world' }, other);
  await add('other-source-unbacked', { fact: claim, source: 'fixture:p', entity_slug: 'alice-example', visibility: 'world' }, other);
  for (const auditSource of AUDIT_ROW_SOURCES) {
    await add(`audit-complete-${auditSource}`, { fact: 'EXTRACTION_COMPLETE', source: auditSource, entity_slug: 'people/alice-example', visibility: 'world' });
    await add(`audit-na-${auditSource}`, { fact: 'EXTRACTION_NOT_APPLICABLE', source: auditSource, entity_slug: 'people/alice-example', visibility: 'world' });
  }
  await add('user-literal-complete', { fact: 'EXTRACTION_COMPLETE', source: 'fixture:user', entity_slug: 'people/alice-example', visibility: 'world' });

  const [claimHash, completeHash, naHash] = await engine.computeFactFingerprints([claim, 'EXTRACTION_COMPLETE', 'EXTRACTION_NOT_APPLICABLE']);
  const query = async (sourceId: string, visibility: string, hash: string, subject: string) => {
    const rows = await engine.planFactPurgeIds(sourceId, visibility, hash, subject);
    for (const r of rows) expect(typeof r.id).toBe('number');
    const ids = rows.map(r => r.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    return ids.map(id => labels.get(id)!);
  };

  const out = {
    namedAlice: await query('default', 'world', claimHash!, 'people/alice-example'),
    wildcardDefault: await query('default', 'world', claimHash!, '*'),
    namedAcme: await query('default', 'world', claimHash!, 'companies/acme-example'),
    namedBackedBare: await query('default', 'world', claimHash!, 'backed-bare'),
    privateAlice: await query('default', 'private', claimHash!, 'people/alice-example'),
    privateWildcard: await query('default', 'private', claimHash!, '*'),
    otherNamed: await query(other, 'world', claimHash!, 'people/alice-example'),
    otherWildcard: await query(other, 'world', claimHash!, '*'),
    missingSource: await query('missing-source', 'world', claimHash!, '*'),
    literalComplete: await query('default', 'world', completeHash!, '*'),
    markerNa: await query('default', 'world', naHash!, '*'),
  };

  expect(out.namedAlice).toEqual(['alice-world', 'alice-variant', 'alice-expired', 'unbacked-bare', 'soft-deleted-bare', 'empty-entity']);
  expect(out.wildcardDefault).toEqual(['alice-world', 'alice-variant', 'alice-expired', 'acme-world', 'unbacked-bare', 'backed-bare', 'soft-deleted-bare', 'empty-entity', 'null-entity']);
  expect(out.namedAcme).toEqual(['acme-world', 'unbacked-bare', 'soft-deleted-bare', 'empty-entity']);
  expect(out.namedBackedBare).toEqual(['unbacked-bare', 'backed-bare', 'soft-deleted-bare', 'empty-entity']);
  expect(out.privateAlice).toEqual(['alice-private']);
  expect(out.privateWildcard).toEqual(['alice-private']);
  expect(out.otherNamed).toEqual(['other-source-alice', 'other-source-unbacked']);
  expect(out.otherWildcard).toEqual(['other-source-alice', 'other-source-unbacked']);
  expect(out.missingSource).toEqual([]);
  expect(out.literalComplete).toEqual(['user-literal-complete']);
  expect(out.markerNa).toEqual([]);
  return out;
});
