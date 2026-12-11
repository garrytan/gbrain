/** The page, source, write-attribution and entity read members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const PAGES_MEMBERS = {
  // The chronicle backfill page batch (engine-sql/chronicle-reads.ts) and the truth-lead read the write-time
  // decision makes, served from the store's pages (rust/docs/store/chronicle-reads.md).
  readChronicleBackfillBatch: 'pages',
  readPageTruthLead: 'pages',
  // The write receipts, tier and origin one fact, take or timeline entry carries (engine-sql/write-attribution.ts;
  // rust/docs/store/write_attribution.md).
  readRowAttribution: 'pages',
  listUntiledSegmentedPages: 'pages',
  readChatCensusRows: 'pages',
  listSourceIds: 'sources',
  listQuarantinedSlugs: 'sources',
  readReasonPurgeTombstones: 'sources',
  readSyncDispatchRow: 'sources',
  isSourceClaimed: 'persistence_journal',
  readSourceMaxPageId: 'pages',
  listFileClaimCandidates: 'pages',
  readStoredPageHead: 'pages',
  // The enforced member CLI's reads around a write (engine-sql/page-mutation-reads.ts; rust/docs/store/page-mutation-reads.md).
  readStoredPageLabels: 'pages',
  readMemberPageReadable: 'pages',
  readSlugFolderRules: 'pages',
  readHiddenPageSlugs: 'pages',
  readPageDatabaseOnlyReason: 'pages',
  listMentionSourceIds: 'pages',
  readPageStampTimes: 'pages',
  readInlinePageRegions: 'pages',
  readStoredPageTier: 'pages',
  readPageChunkerVersion: 'pages',
  deleteSourceRecord: 'sources',
  recordConnectorSyncAttempt: 'persistence_journal',
  listPagesByOriginPath: 'pages',
  readRetainedSources: 'sources',
  countSourcePages: 'sources',
  recordRenameAlias: 'pages',
  readSiblingGroupRows: 'pages',
  readIdentitySiblingCandidates: 'pages',
  findExactSlug: 'pages',
  readRetirementHop: 'pages',
  findPagesByTitles: 'pages',
  readPageWorldVisible: 'pages',
  readCallerPageAccess: 'pages',
  readPageHiddenFromCaller: 'pages',
  readPrivateOnlySlugs: 'pages',
  requestGitHoldRetry: 'persistence_journal',
  hasSharedSkillPack: 'sources',
  resolveChainAnchorRows: 'pages',
  probeTargetRows: 'pages',
  listLiveSlugSourceIds: 'pages',
  nextLivePageAfter: 'pages',
  readDatabaseClock: 'pages',
  readFreshContentDatabase: 'sources',
  readContentSetupSource: 'sources',
  listRevivalPages: 'pages',
  advanceSyncCheckpoint: 'sources',
  readAdmittedWriteRequests: 'persistence_journal',
  writeSyncAdmissionStamp: 'persistence_journal',
  readSyncAdmissionEffects: 'persistence_journal',
  readIncompleteSyncReceipt: 'persistence_journal',
  readOpenPassWork: 'persistence_journal',
  readIncompleteSyncReceiptRows: 'persistence_journal',
  readSegmentedPageHead: 'pages',
  readPageOrigin: 'pages',
  sealImportedPage: 'pages',
  readPageIndexingState: 'pages',
  readWriteVisibilityProbe: 'pages',
  listSlugAliases: 'pages',
  readStoredSlugSpellings: 'pages',
  readPageTrustRows: 'pages',
  readOwnerOnlySourcesPresent: 'pages', // held: no Rust store member yet; served later as 'sources'
  readOwnerOnlySourceConfig: 'pages', // held: no Rust store member yet; served later as 'sources'
  lockSourceRow: 'pages', // held: no Rust store member yet; served later as 'sources'
  listGuestSourceIds: 'pages', // held: no Rust store member yet; served later as 'sources'
  hasGuestSource: 'sources',
  readSourceState: 'pages', // held: no Rust store member yet; served later as 'sources'
  attachSourcePath: 'pages', // held: no Rust store member yet; served later as 'sources'
  // A resumable op's checkpoint (op-checkpoint.ts): the parent and path rows are persistence_journal's.
  readOpCheckpointKeys: 'persistence_journal',
  deleteOpCheckpoint: 'persistence_journal',
  writeOpCheckpointKeys: 'persistence_journal',
  appendOpCheckpointPaths: 'persistence_journal',
  deleteOpCheckpointPaths: 'persistence_journal',
  readOpCheckpointRecords: 'persistence_journal',
  writeOpCheckpointRecords: 'persistence_journal',
  readOpCheckpointRecord: 'persistence_journal',
  worktreeClaimStore: 'persistence_journal',
  // Writer administration (the reviewed --expected-state digest, the operator lock, transfer prepare and cancel).
  readWriterAdminState: 'persistence_journal',
  writerAdminStore: 'persistence_journal',
  addPersistenceCounters: 'persistence_journal',
  // A bound publication's request-row reads and writes around its files (engine-sql/publication-journal.ts).
  publicationJournalStore: 'persistence_journal',
  readWorktreeManifest: 'persistence_journal',
  readReflexLiveKeys: 'pages',
  readReflexPages: 'pages',
  storeSegmentDerivationsIfLive: 'page_body',
  // The retrieval stamp a read leaves on the pages it returned (engine-sql/pages.ts; rust/docs/store/page_ops.md).
  bumpPageRetrievals: 'pages',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
