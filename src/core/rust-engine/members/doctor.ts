/** The doctor read members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const DOCTOR_MEMBERS = {
  countSafeIndexPending: 'health',
  countCredentialProjectionPending: 'health',
  listRecordedTombstones: 'health',
  countDerivedVisibility: 'health',
  // doctor page reads (engine-sql/doctor-pages.ts)
  listOversizedPages: 'health',
  countPagesWithMentionLinks: 'health',
  listSchemaPackSourceOverrides: 'health',
  readProjectionBacklog: 'health',
  // doctor search and knowledge reads (engine-sql/doctor-search.ts)
  listOrphanedAliasCounts: 'health',

  // doctor reads, second set (engine-sql/doctor-acc.ts; rust/docs/store/cli-reads-doctor-acc.md)
  isAccessStateUnreadable: 'access_control',
  listLabelledOnlyMemberIds: 'access_control',
  listAccessMemberRows: 'access_control',
  // Doctor reads of the checks from the main join (engine-sql/doctor-join.ts), served from the store's access members,
  // groups, pages, folder rules, sources and member links (store-members/doctor-join.ts).
  listAccessMemberStatuses: 'access_control',
  listAccessGroupMemberships: 'access_control',
  listGoogleSourceMembers: 'access_control',
  listOwnerMemberLinks: 'access_control',
  // The owner-flip reads (engine-sql/doctor-join.ts): the sources with their owner records, the source's bound members,
  // and the derived entities with a live fact (store-members/doctor-join.ts).
  listSourceOwnerRecordRows: 'sources',
  listSourceBoundMemberIds: 'access_control',
  listActiveDerivedOwnerEntities: 'facts',
  readKnowledgeRevisionNotNull: 'health',
  readDriftSchema: 'health',
  listDriftLiveRows: 'health',
  listDriftVersionRows: 'health',
  readChronicleLedgerStats: 'health',
  readChronicleDuplicateEvents: 'health',
  readFeedbackStatus: 'health',

  // doctor checkpoint reads (engine-sql/doctor-checkpoints.ts)
  listFenceCandidateRecords: 'persistence_journal',
  listDerivedOriginParks: 'persistence_journal',
  listPurgeParks: 'persistence_journal',
  readSoakCounterRows: 'persistence_journal',
  listUnfinishedManagedSyncCursors: 'persistence_journal',
  listManagedSyncPassStops: 'persistence_journal',
  listManagedSyncBacklogHeaders: 'persistence_journal',
  listCheckpointBlockedSources: 'persistence_journal',
  listHeldManagedAtomRows: 'persistence_journal',
  listCredentialResealHoldRows: 'persistence_journal',
  readSyncAdmissionSettingRow: 'config',
  // Doctor terminal reads: the grouped terminal write failure aggregate, its drill-down batch and the open-pass blocker statements doctor ran through executeRaw
  readTerminalFailureGroups: 'persistence_journal',
  listTerminalFailureBatch: 'persistence_journal',
  listOpenPassCheckpointBlockers: 'persistence_journal',
  listWorktreeBlockerRequests: 'persistence_journal',
  // The legacy_slug_spellings check: row security (the store has none) and the candidate page scan
  readRowSecurityTables: 'health',
  listSlugSpellingCandidates: 'health',
  // gbrain repair slug-spelling's preview: the server encoding (always UTF8), row security (none), the source row, the source
  // candidate scan, the same-printed-name read and the page slug re-check
  readServerEncoding: 'health',
  readRowSecurityBrainTables: 'health',
  readSlugRepairSource: 'health',
  listSourceSlugSpellingCandidates: 'health',
  readSpellingKeyPages: 'health',
  readPageSlugInSource: 'health',
  readSlugRepairPage: 'health',
  // doctor reads over sources (engine-sql/doctor-sources.ts)
  readDoctorSources: 'sources',

  // doctor facts, fence and trust reads (engine-sql/doctor-facts-trust.ts)
  countConversationPipelinePages: 'pages',
  countLegacyUnknownBySource: 'pages',
  listFenceCensusSources: 'sources',
  readFencePassHorizon: 'health',
  listFenceCensusPagesById: 'pages',
  listFenceCensusPagesUpdated: 'pages',
  listLiveFencePageIds: 'pages',
  readFenceScanRecord: 'persistence_journal',
  writeFenceScanRecord: 'persistence_journal',
  upsertFenceCandidatePart: 'persistence_journal',
  clearFenceCandidateParts: 'persistence_journal',
  readFenceTrendRecords: 'persistence_journal',
  readBudgetLedgerDay: 'persistence_journal',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
