/** Contract: purge planning reads retain source fences and never invent staged bodies or carrying requests. */
import { expect } from 'bun:test';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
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
