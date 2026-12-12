/** The part 7b members (engine-members/part7b-*.ts). Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const PART7B_MEMBERS = {
  // part7b-71a
  // part7b-71b
  // part7b-72
  // part7b-7375
  readRepairCursor: 'persistence_journal',
  writeRepairCursor: 'persistence_journal',
  deleteRepairCursor: 'persistence_journal',
  readJournalCounterTotals: 'persistence_journal',
  listRequestStates: 'persistence_journal',
  listWithdrawalSlugs: 'implemented',
  countPurgedPageFacts: 'implemented',
  listPurgedPageFactCandidates: 'implemented',
  listVersionsByChangeReason: 'implemented',
  readPurgeReplaySchema: 'implemented',
  listActivePositionedFactIds: 'implemented',
  listExpiredArchivedSources: 'implemented',
  listUnverifiedArchivedSourceIds: 'implemented',
  listSourceOAuthClients: 'implemented',
  readSourceDeleteImpact: 'implemented',
  listFileTombstones: 'implemented',
  countLiveFileBackedPages: 'implemented',
  listOriginTwinGroups: 'implemented',
  listSourceIncarnations: 'implemented',
  listLegacyOriginPairs: 'implemented',
  countSegmentedOriginPages: 'implemented',
  listSegmentedPageSlugs: 'implemented',
  countUnfilledAttribution: 'implemented',
  listProvenAttributionTargets: 'implemented',
  listFailedWriteRequests: 'implemented',
  listAccessReaderDrift: 'implemented',
  listContactRowPages: 'implemented',
  listSplitFactsPages: 'implemented',
  listAtomFenceCandidates: 'implemented',
  listPageTruths: 'implemented',
  listConnectorFencePages: 'implemented',
  listDateBulletPages: 'implemented',
  listMaterializedMarkerPages: 'implemented',
  listTimelineMarkupRows: 'implemented',
  listAcceptedTakeRemovals: 'implemented',
  listTakePointers: 'implemented',
  listTakeSupersedeReceipts: 'implemented',
  listTakeSupersessionCandidates: 'implemented',
  readTakeRowTier: 'implemented',
  readArchivedVersionBody: 'implemented',
  readVersionContent: 'implemented',
  listRetainedVersionBodies: 'implemented',
  readConfigForUpdate: 'implemented',
  readContentReceiptBinding: 'implemented',
  // part7b-74
  // part7b-76
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
