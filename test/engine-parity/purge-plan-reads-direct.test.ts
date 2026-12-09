/** Contract: purge planning reads retain source fences and never invent staged bodies or carrying requests. */
import { expect } from 'bun:test';
import type { WriteRequestGroupInsert } from '../../src/core/engine-sql/persistence-journal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { manifestRow, segmentText, stagingInput } from '../helpers/page-body-fixtures.ts';
const { parityTest } = parityArms(testBackends());
async function refusal(run: () => Promise<unknown>): Promise<never> {
  try { await run(); } catch (error) { expect(error).toMatchObject({ code: 'engine_capability_missing' }); throw error; }
  throw new Error('expected engine_capability_missing');
}
parityTest('purge planning page reads retain source and missing-page fences', {
  methods: ['putPage', 'getPage', 'purgeSubjectPageLive', 'listPurgePagesById'],
}, async engine => {
  await engine.putPage('notes/purge-plan', { type: 'note', title: 'Purge plan fixture', compiled_truth: 'body', timeline: '' });
  const id = Number((await engine.getPage('notes/purge-plan'))!.id);
  expect(await engine.purgeSubjectPageLive('default', 'notes/purge-plan')).toBe(true);
  expect(await engine.purgeSubjectPageLive('missing', 'notes/purge-plan')).toBe(false);
  expect(await engine.purgeSubjectPageLive('default', 'notes/absent')).toBe(false);
  const rows = await engine.listPurgePagesById('default', [id, 99999]);
  expect(rows.map(r => r.slug)).toEqual(['notes/purge-plan']);
  expect(await engine.listPurgePagesById('missing', [id])).toEqual([]);
  expect(await engine.listPurgePagesById('default', [])).toEqual([]);
  return rows.map(r => ({ slug: r.slug, hasRevision: typeof r.revision === 'string' }));
});
parityTest('staging part-edge reads refuse when Rust has no staging store', {
  methods: ['listStagingPartEdges'],
}, async (engine, backend) => {
  if (backend === 'rust') return refusal(() => engine.listStagingPartEdges('default', 12, { id: '00000000-0000-4000-8000-000000000000', part: 0 }));
  expect(await engine.listStagingPartEdges('default', 12, { id: '00000000-0000-4000-8000-000000000000', part: 0 })).toEqual([]);
  return [];
});
parityTest('purge planning fact scans return populated matching candidates', {
  methods: ['insertFact', 'listPurgeMatchCandidates'],
}, async engine => {
  const inserted = await engine.insertFact({ fact: 'Purge positive fixture claim', source: 'fixture:purge', entity_slug: 'notes/purge-positive', visibility: 'world' }, { source_id: 'default' });
  const candidates = await engine.listPurgeMatchCandidates('default', 'positive fixture');
  expect(candidates.map(row => ({ id: Number(row.id), fact: row.fact, expired: row.expired }))).toEqual([{ id: inserted.id, fact: 'Purge positive fixture claim', expired: false }]);
  return { candidates: candidates.map(row => ({ fact: row.fact, expired: row.expired })) };
});
parityTest('purge planning staged-body and request scans return no false matches', {
  methods: ['listStagingsHoldingClaim', 'listRequestsCarryingClaim'],
}, async engine => {
  const rows = { stagings: await engine.listStagingsHoldingClaim('default', 'Fixture claim'),
    requests: await engine.listRequestsCarryingClaim({ sourceId: 'default', claimLower: 'fixture', claimJson: 'fixture', reason: 'fixture', limit: 10 }) };
  expect(rows).toEqual({ stagings: [], requests: [] });
  return rows;
});
parityTest('purge planning staging and journal scans return populated claim holders', {
  methods: ['createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows', 'listStagingsHoldingClaim', 'insertWriteRequestGroup', 'listRequestsCarryingClaim'],
}, async (engine, backend) => {
  const claim = 'Purple fixture claim';
  const { id: pageId } = await engine.createSegmentedPageShell('notes/purge-claim-holder', { type: 'note', title: 'Purge holder', frontmatter: {} }, { sourceId: 'default' });
  const text = segmentText(`A staged ${claim} remains live.`);
  const staging = stagingInput({ slug: 'notes/purge-claim-holder', pageId, mode: 'create' });
  const [occurrence] = await engine.allocateBodyOccurrenceIds(1);
  await engine.transaction(async tx => {
    await tx.openBodyStaging(staging);
    await tx.stageSegmentTexts('default', [text]);
    await tx.stageManifestRows([manifestRow({ pageId, occurrenceId: occurrence!, genFrom: 1, seq: 0, text, byteStart: 0, stagingId: staging.id })]);
  });
  const incarnation = backend === 'rust'
    ? (await (engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('insertWriteRequestGroup').brain.readSourceState('default')).incarnation
    : (await engine.readSourceMembership('default'))!.incarnation;
  if (backend === 'rust') await (engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('insertWriteRequestGroup').brain.lockPersistenceCounters(['purge-claim-holder']);
  else await engine.lockPersistenceCounters(['purge-claim-holder']);
  const requestId = 'd0000000-0000-4000-8000-000000000081';
  const group: WriteRequestGroupInsert = { principalKind: 'local_cli', principalId: 'd0000000-0000-4000-8000-000000000082', operation: 'put', sourceId: 'default', sourceIncarnation: incarnation,
    worktreeId: null, topologyGeneration: null, authority: { fixture: 'purge-claim-holder' }, admitterVersion: 'fixture', admitterHostId: null, counterKeys: ['purge-claim-holder'],
    items: [{ requestId, pageId: null, slug: 'notes/purge-request-holder', digest: 'purge-claim-holder', intent: { claim }, intentBytes: 11, terminalReservation: 100, clientRequestId: null }] };
  const [request] = await engine.insertWriteRequestGroup(group);
  const stagings = await engine.listStagingsHoldingClaim('default', claim);
  const requests = await engine.listRequestsCarryingClaim({ sourceId: 'default', claimLower: claim.toLowerCase(), claimJson: claim.toLowerCase(), reason: claim.toLowerCase(), limit: 10 });
  expect(stagings).toEqual([staging.id]);
  expect(requests).toEqual([{ id: request.id, principal_kind: 'local_cli', principal_id: group.principalId }]);
  return { stagingCount: stagings.length, requests: requests.map(row => ({ principal: row.principal_id, kind: row.principal_kind })) };
});
