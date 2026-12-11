/** Migrated diagnostics keep executeRaw's pre-send request cancellation check. */
import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

const calls = {
  readChatUsage: (e: PostgresEngine) => e.readChatUsage(30),
  listStaleSyncSourceIds: (e: PostgresEngine) => e.listStaleSyncSourceIds(),
  readSourceChunkerVersion: (e: PostgresEngine) => e.readSourceChunkerVersion('default'),
  listPageStatusByRef: (e: PostgresEngine) => e.listPageStatusByRef([{ source_id: 'default', slug: 'notes/a' }], { excludePrivate: false }),
  readPageReferenceDate: (e: PostgresEngine) => e.readPageReferenceDate('default', 'notes/a'),
  renameSource: (e: PostgresEngine) => e.renameSource('default', 'New name'),
  setSourceChunkerVersion: (e: PostgresEngine) => e.setSourceChunkerVersion('default', 'v1'),
  writeSourceUpstreamObservation: (e: PostgresEngine) => e.writeSourceUpstreamObservation('default', { commit: 'commit-1', checkedAt: '2026-12-09T00:00:00Z', behind: 0 }),
  advanceSourceCommit: (e: PostgresEngine) => e.advanceSourceCommit('default', 'commit-1'),
  probePageTypes: (e: PostgresEngine) => e.probePageTypes([['note']], {}),
  readLongPageSizes: (e: PostgresEngine) => e.readLongPageSizes([1], {}, { includeTimeline: true }),
  listMalformedReaderPages: (e: PostgresEngine) => e.listMalformedReaderPages(10),
  listUnknownReaders: (e: PostgresEngine) => e.listUnknownReaders(10),
  listRecentReaderNarrowings: (e: PostgresEngine) => e.listRecentReaderNarrowings(30, 10),
  listGuestSourceRows: (e: PostgresEngine) => e.listGuestSourceRows(),
  listCheckoutRoots: (e: PostgresEngine) => e.listCheckoutRoots(null),
  listPendingRoster: (e: PostgresEngine) => e.listPendingRoster(null, null),
  countDefaultSourceFiles: (e: PostgresEngine) => e.countDefaultSourceFiles(),
  countSharedSourcePaths: (e: PostgresEngine) => e.countSharedSourcePaths('default', 'other'),
  countAccessReaderDrift: (e: PostgresEngine) => e.countAccessReaderDrift(),
  listAdoptedSkillPackSourceIds: (e: PostgresEngine) => e.listAdoptedSkillPackSourceIds(),
  listTrustClaimTargets: (e: PostgresEngine) => e.listTrustClaimTargets('owned'),
  listPageAccessKeys: (e: PostgresEngine) => e.listPageAccessKeys([1]),
  moveTwinRelationships: (e: PostgresEngine) => e.moveTwinRelationships({ twinId: 1, survivorId: 2 }),
  insertVolunteerEvents: (e: PostgresEngine) => e.insertVolunteerEvents([{ source_id: 'default', slug: 'notes/a', confidence: 1, match_arm: 'test', rationale: 'test', channel: 'test' }]),
  readVolunteerUsage: (e: PostgresEngine) => e.readVolunteerUsage(['default'], 30),
  deleteVolunteerEventsOlderThan: (e: PostgresEngine) => e.deleteVolunteerEventsOlderThan(30),
  readSoleSourceId: (e: PostgresEngine) => e.readSoleSourceId(),
  lockAllSourceRows: (e: PostgresEngine) => e.lockAllSourceRows('update'),
  hasOAuthBoundSourceColumn: (e: PostgresEngine) => e.hasOAuthBoundSourceColumn(),
  listDanglingOAuthClients: (e: PostgresEngine) => e.listDanglingOAuthClients(),
  listAttendedOriginSlugs: (e: PostgresEngine) => e.listAttendedOriginSlugs('default', ['notes/a']),
  linkRelationshipKeysForPages: (e: PostgresEngine) => e.linkRelationshipKeysForPages([1]),
  staleLinkRelationshipKeys: (e: PostgresEngine) => e.staleLinkRelationshipKeys(10),
  removeManualLinkTransitions: (e: PostgresEngine) => e.removeManualLinkTransitions({ from: 'notes/a', to: 'notes/b', sourceId: 'default' }),
  edgeValidityCounts: (e: PostgresEngine) => e.edgeValidityCounts({ staleLimit: 10 }),
  replaceSearchVectorTriggerFunction: (e: PostgresEngine) => e.replaceSearchVectorTriggerFunction('pages', 'english'),
  backfillSearchVectors: (e: PostgresEngine) => e.backfillSearchVectors('pages', { lang: 'english', checkpoint: 'abort' }),
  ensureFactsKeywordIndex: (e: PostgresEngine) => e.ensureFactsKeywordIndex('english'),
  logChatUsage: (e: PostgresEngine) => e.logChatUsage({ model: 'test', provider: 'test', phase: null, input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0 }),
  countOffGridTakeWeights: (e: PostgresEngine) => e.countOffGridTakeWeights(),
  listTakeRowsForPage: (e: PostgresEngine) => e.listTakeRowsForPage(1),
  listHeldFenceTakeRows: (e: PostgresEngine) => e.listHeldFenceTakeRows({ sourceId: 'default', kind: 'take', ownerKey: 'notes/a', pageId: 1 }),
  readTakeRowTrust: (e: PostgresEngine) => e.readTakeRowTrust(1, 1),
  listCatalogForeignKeys: (e: PostgresEngine) => e.listCatalogForeignKeys(),
  countZeroWeightWithTakes: (e: PostgresEngine) => e.countZeroWeightWithTakes(),
  readDoctorSources: (e: PostgresEngine) => e.readDoctorSources('roots_live_ordered'),
  recordHeldGenerationRow: (e: PostgresEngine) => e.recordHeldGenerationRow({ sourceId: 'default', kind: 'take', ownerKey: 'notes/a' }, { holdId: 'hold', runId: null, inputPin: null, inputSize: null, setHash: 'hash', reason: 'test', context: '{}', proposal: null, proposalBytes: 0 }),
  writeLinkRelationshipState: (e: PostgresEngine) => e.writeLinkRelationshipState({ upserts: [], removals: [{ from_page_id: 1, to_page_id: 2, link_type: 'works_at', scope: 'all' }], changed: 0 }),
  writeManualLinkTransitions: (e: PostgresEngine) => e.writeManualLinkTransitions({ from: 'notes/a', to: 'notes/b', sourceId: 'default', linkType: 'works_at' }, [{ kind: 'start', occurred_on: '2026-12-09' }]),
};

test('all 50 migrated members have a cancellation probe', () => { expect(Object.keys(calls)).toHaveLength(50); });

for (const [name, call] of Object.entries(calls)) {
  test(`${name} refuses cancelled requests without sending SQL`, async () => {
    const fake = makeFakeSql();
    const engine = new PostgresEngine();
    (engine as unknown as { _sql: unknown })._sql = fake.sql;
    const controller = new AbortController();
    controller.abort(new Error('diagnostic caller left'));
    const error = await withRequestSignal(controller.signal, () => Promise.resolve().then(async () => { await call(engine); }))
      .then(() => null, (error: unknown) => error);
    expect((error as Error | null)?.name).toBe('AbortError');
    expect(fake.statements()).toHaveLength(0);
  });
}
