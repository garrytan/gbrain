/** The facts, ontology, trust, open loop and entity identity members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const FACTS_MEMBERS = {
  deletePurgedPageHolds: 'facts',
  deleteOriginHoldRows: 'persistence_journal',
  listNearestFacts: 'facts',
  listCallOffCueFacts: 'facts',
  listPooledFactRows: 'facts',
  listPoolUnbackedKeys: 'facts',
  listPoolEntityPairs: 'facts',
  readFactsEmbeddingColumn: 'facts',
  releaseStaleOriginParkHolds: 'persistence_journal',
  upsertDerivedOriginPark: 'persistence_journal',
  recordOwedPurgeRows: 'persistence_journal',
  listOwedPurgeRecords: 'persistence_journal',
  pruneOwedPurgeRecords: 'persistence_journal',
  pruneOriginParkRecords: 'persistence_journal',
  prunePurgeParkRecords: 'persistence_journal',
  recordPurgeFailureRecord: 'persistence_journal',
  markPurgeParksInactive: 'persistence_journal',
  listReleasedPurgeOrigins: 'pages',
  listRederiveHeldConceptIds: 'pages',
  listExpiredPageIds: 'pages',
  listPurgeOrigins: 'pages',
  recordDerivationEdges: 'facts',
  listHeldRows: 'timeline',
  moveGuardedFenceRows: 'facts',
  detachFenceFactRows: 'facts',
  refreshFenceFactFields: 'facts',
  expireFenceFacts: 'facts',
  listFactsAboveWriter: 'facts',
  readLiveFenceFactAt: 'facts',
  listTrustedPrivateCopies: 'facts',
  listOccupiedFenceRowNums: 'facts',
  hasPositionedPageFacts: 'facts',
  listPageFenceFactCells: 'facts',
  matchSavedFacts: 'facts',
  countUncomparableFacts: 'facts',
  readEntityNewestFacts: 'facts',
  listFenceFactRows: 'facts',
  matchHeadStems: 'facts',
  listArchivedSourceRows: 'sources',
  archiveSource: 'sources',
  listFactsForRelevance: 'facts',
  deletePurgedPageTrustProposals: 'facts',
  listPurgeClaimFacts: 'facts',
  listPurgeClaimTakes: 'facts',
  listPurgeSegmentClaims: 'facts',
  listQueuedPagePurges: 'facts',
  listPageLinkStreams: 'facts',
  insertPageFactPurges: 'facts',
  listPageVersionBodiesForPurge: 'facts',
  readPurgePageBody: 'facts',
  listPageMirrorFacts: 'facts',
  listPageMirrorTakeHashes: 'facts',
  countPageCascadeRows: 'facts',
  listPageVersionSourcePaths: 'facts',
  deletePurgedPageFacts: 'facts',
  deletePurgedPageGateReceipts: 'facts',
  deletePurgedPageFiles: 'facts',
  listPageTimelineReceipts: 'facts',
  listPageSegmentShas: 'facts',
  countPageManifestRows: 'facts',
  deletePageStagings: 'facts',
  sweepPageTextsForClaims: 'facts',
  listRekeyLosers: 'facts',
  deleteRekeyLosers: 'facts',
  repointSupersededToKept: 'facts',
  clearOntologySlots: 'facts',
  moveFactWithdrawalSubject: 'facts',
  isFactWithdrawn: 'facts',
  continueDerivationSweep: 'pages',
  relationExists: 'pages',
  hasCoveringFactWithdrawal: 'facts',
  listUnattributedFacts: 'facts',
  listFenceRetireCandidates: 'facts',
  listDerivationClaimForms: 'facts',
  readFactActivity: 'facts',
  readDerivationPurgeState: 'pages',
  recordDerivationPurgeRow: 'pages',
  listActiveFactsForEntity: 'facts',
  readFactSubject: 'facts',
  readFactPreimages: 'facts',
  restoreFactPreimage: 'facts',
  listFactIdsBySourcePrefix: 'facts',
  expireFactRows: 'facts',
  expireFactSuperseded: 'facts',
  expireFactAtDate: 'facts',
  listPurgeVersionBodies: 'facts',
  deletePurgedFeedbackRows: 'eval_capture',
  deletePurgedNameStoreRows: 'pages',
  clearQueryCache: 'pages',
  listLivePageTitles: 'facts',
  computeFactFingerprints: 'facts',
  listRequestsForSlugs: 'persistence_journal',
  readJournalCeiling: 'persistence_journal',
  sweepJournalChunk: 'persistence_journal',
  readEffectBytes: 'persistence_journal',
  redactWriteRequestRow: 'persistence_journal',
  releaseTerminalBytes: 'persistence_journal',
  listRequestsCarryingClaim: 'facts',
  listStagingPartEdges: 'facts',
  listStagingsHoldingClaim: 'facts',
  purgeSubjectPageLive: 'facts',
  listPurgePagesById: 'facts',
  listPurgeMatchCandidates: 'facts',
  planFactPurgeIds: 'facts',
  lockPurgeSource: 'facts',
  deletePurgedTakes: 'facts',
  deletePurgeTrustProposals: 'facts',
  deletePurgeOpenLoops: 'facts',
  deletePurgeWriteGateHolds: 'facts',
  deletePurgeWriteGateReceipts: 'facts',
  blankPurgeCoreEditNotices: 'facts',
  deletePurgedFacts: 'facts',
  deletePurgedChunks: 'facts',
  listPagesForPurgeRewrite: 'facts',
  updatePageBodyForPurge: 'facts',

  listHeldFenceCells: 'pages', // held: no Rust store member yet; served later as 'facts'
  readFenceOverlayRows: 'pages', // held: no Rust store member yet; served later as 'facts'
  readLiveStoredBody: 'pages', // held: no Rust store member yet; served later as 'facts'

  // facts: purge, withdrawal, relink and fence repair (engine-sql/facts-purge.ts)

  countFactFingerprintLeftovers: 'pages', // held: no Rust store member yet; served later as 'facts'
  loadPurgeTarget: 'pages', // held: no Rust store member yet; served later as 'facts'
  insertFactPurge: 'pages', // held: no Rust store member yet; served later as 'facts'
  insertTakePurge: 'pages', // held: no Rust store member yet; served later as 'facts'
  listDerivedRows: 'pages', // held: no Rust store member yet; served later as 'facts'
  upsertPagePurges: 'pages', // held: no Rust store member yet; served later as 'facts'
  listRequestsHoldingStagings: 'pages', // held: no Rust store member yet; served later as 'facts'
  countPurgeProbe: 'pages', // held: no Rust store member yet; served later as 'facts'
  listPurgeProbeItems: 'pages', // held: no Rust store member yet; served later as 'facts'
  listPageGitEffectsForStrip: 'pages', // held: no Rust store member yet; served later as 'facts'
  listPageChangeReasons: 'pages', // held: no Rust store member yet; served later as 'facts'
  listRequestsRecordingReasons: 'pages', // held: no Rust store member yet; served later as 'facts'
  listSegmentedPageBodies: 'pages', // held: no Rust store member yet; served later as 'facts'
  listSegmentedVersionBodies: 'pages', // held: no Rust store member yet; served later as 'facts'
  setPurgeProbeTimeout: 'pages', // held: no Rust store member yet; served later as 'facts'
  probePurgeDerivations: 'pages', // held: no Rust store member yet; served later as 'facts'
  listBeliefEventsForPurgeProbe: 'pages', // held: no Rust store member yet; served later as 'facts'
  listFactContextsForPurgeProbe: 'pages', // held: no Rust store member yet; served later as 'facts'
  listPageSourcePathsForPurge: 'pages', // held: no Rust store member yet; served later as 'facts'
  listNearestFactsForPurge: 'pages', // held: no Rust store member yet; served later as 'facts'
  countLegacyDerivedPages: 'pages', // held: no Rust store member yet; served later as 'facts'
  vacuumPurgedTables: 'pages', // held: no Rust store member yet; served later as 'facts'
  listPageProseHits: 'pages', // held: no Rust store member yet; served later as 'facts'
  readPurgeReceiptSourcePath: 'pages', // held: no Rust store member yet; served later as 'facts'
  countPagePurgeTombstones: 'pages', // held: no Rust store member yet; served later as 'facts'
  readDeletePageRequest: 'pages', // held: no Rust store member yet; served later as 'facts'
  listPurgeEffects: 'pages', // held: no Rust store member yet; served later as 'facts'
  countPurgeFingerprintResidue: 'pages', // held: no Rust store member yet; served later as 'facts'
  countPurgeVersionsCarryingClaim: 'pages', // held: no Rust store member yet; served later as 'facts'
  countPurgeReviewRows: 'pages', // held: no Rust store member yet; served later as 'facts'
  listPurgeStreamSlugs: 'pages', // held: no Rust store member yet; served later as 'facts'
  findPurgeBlockedPublication: 'pages', // held: no Rust store member yet; served later as 'facts'
  setPurgeVersionBody: 'pages', // held: no Rust store member yet; served later as 'facts'
  redactVersionChangeReasons: 'pages', // held: no Rust store member yet; served later as 'facts'
  listSegmentedVersionsForPurge: 'pages', // held: no Rust store member yet; served later as 'facts'
  abortPurgedStagings: 'pages', // held: no Rust store member yet; served later as 'facts'
  deletePurgedStagingParts: 'pages', // held: no Rust store member yet; served later as 'facts'
  deletePageViewDigests: 'pages', // held: no Rust store member yet; served later as 'facts'
  deleteUnreferencedPurgedTexts: 'pages', // held: no Rust store member yet; served later as 'facts'
  insertHoldingPagePurges: 'pages', // held: no Rust store member yet; served later as 'facts'
  deletePurgeReviewQueue: 'pages', // held: no Rust store member yet; served later as 'facts'
  deletePurgeReviewProposals: 'pages', // held: no Rust store member yet; served later as 'facts'
  deletePurgeDecideProposals: 'pages', // held: no Rust store member yet; served later as 'facts'
  deletePurgeTakeProposals: 'pages', // held: no Rust store member yet; served later as 'facts'
  listPurgedPageRevisions: 'pages', // held: no Rust store member yet; served later as 'facts'
  insertPurgeEffects: 'pages', // held: no Rust store member yet; served later as 'facts'
  listFactProvenance: 'pages', // held: no Rust store member yet; served later as 'facts'
  expireDerivedFacts: 'pages', // held: no Rust store member yet; served later as 'facts'
  deactivateDerivedTakes: 'pages', // held: no Rust store member yet; served later as 'facts'
  softDeleteDerivedPages: 'pages', // held: no Rust store member yet; served later as 'facts'
  markNeedsRederive: 'pages', // held: no Rust store member yet; served later as 'facts'
  listSlotRows: 'pages', // held: no Rust store member yet; served later as 'facts'
  insertFactWithdrawal: 'pages', // held: no Rust store member yet; served later as 'facts'
  isFactPurged: 'pages', // held: no Rust store member yet; served later as 'facts'
  readSourcePurgeFlags: 'pages', // held: no Rust store member yet; served later as 'facts'
  listPurgedTakeRows: 'pages', // held: no Rust store member yet; served later as 'facts'
  // trust: the write gate's receipts and holds (engine-sql/trust-write-gate.ts)
  upsertWriteGateReceipt: 'pages', // held: no Rust store member yet; served later as 'facts'
  upsertPageWriteGateReceipt: 'pages', // held: no Rust store member yet; served later as 'facts'
  listWriteGateReceiptsFor: 'pages', // held: no Rust store member yet; served later as 'facts'
  upsertWriteGateHold: 'pages', // held: no Rust store member yet; served later as 'facts'
  listWriteGateHoldRows: 'pages', // held: no Rust store member yet; served later as 'facts'
  getWriteGateHoldRow: 'pages', // held: no Rust store member yet; served later as 'facts'
  // trust: the trust decision queue (engine-sql/trust-proposals.ts)
  insertTrustProposal: 'pages', // held: no Rust store member yet; served later as 'facts'
  getTrustProposal: 'pages', // held: no Rust store member yet; served later as 'facts'
  listTrustProposals: 'pages', // held: no Rust store member yet; served later as 'facts'
  // Retained Part 6 registrations not present in Part 5.
  pageCollapseFacts: 'facts',
  insertFact: 'facts',
  insertFacts: 'facts',
  deleteFactsForPage: 'facts',
  expireFact: 'facts',
  listFactsByEntity: 'facts',
  listFactsSince: 'facts',
  listFactsKeyset: 'facts',
  listFactsBySession: 'facts',
  listSupersessions: 'facts',
  countUnconsolidatedFacts: 'facts',
  readTierProjectionPage: 'facts',
  readPageInlineBody: 'facts',
  restorePageTrust: 'pages',
  listFenceRowTrust: 'facts',
  findCandidateDuplicates: 'facts',
  consolidateFact: 'facts',
  findTrajectory: 'facts',
  getFactsHealth: 'facts',
  migrateFactsToCanonical: 'facts',
  listConversationFactRows: 'facts',
  countRedactedFacts: 'facts',
  listOutsideContentFenceCounts: 'facts',
  countAtomFacts: 'facts',
  listUnpreviewedTrustFacts: 'facts',
  countUnlinkedFactsByOrigin: 'facts',
  countUnlinkedFactStats: 'facts',
  countFactRelinkOutcomes: 'facts',
  listUnlinkedConversationSlugs: 'facts',
  countFactEmbeddingCoverage: 'facts',
  countStaleFactEmbeddings: 'facts',
  countSegmentedCensusPages: 'facts',
  readFactTableCatalog: 'facts',
  upsertFactRelinkAttempt: 'facts',
  listFactRelinkOutcomes: 'facts',
  deleteFactRelinkMemos: 'facts',
  listFactsForPage: 'facts',
  countUnconsolidatedFactsBySource: 'facts',
  maxFenceRowNum: 'facts',
  readFenceRowOccupant: 'facts',
  listStoredFenceFactRows: 'facts',
  countWorldFacts: 'facts',
  listPhantomFactRows: 'facts',
  listCanonicalFenceRowNums: 'facts',
  moveFactToPage: 'facts',
  repointInboundLinks: 'facts',
  repointOutboundLinks: 'facts',
  pageHasTimelineEntries: 'facts',
  maxFenceRowNumOfPage: 'facts',
  listRootPageSlugsAfter: 'facts',
  listOwnLinkIds: 'facts',
  listActiveFactIdsOfPage: 'facts',
  listFactIdsStillOnPage: 'facts',
  listLinkIdsOnPage: 'facts',
  readPageFileOrigin: 'facts',
  listFenceRowClaims: 'facts',
  adoptFactIntoFence: 'facts',
  countSegmentedVersionsOfPage: 'facts',
  listSimilarActiveFacts: 'facts',
  findActiveSingleFact: 'facts',
  listSingleFactMetadata: 'facts',
  countUnfencedFactGroups: 'facts',
  listUnfencedFactRows: 'facts',
  listHeldFenceFactRows: 'facts',
  listWithdrawalSlugs: 'facts',
  expireFactsByWithdrawal: 'facts',
  readPurgeSourceLocalPath: 'facts',
  listGitEffectsCarryingReason: 'facts',
  listPagePurgeTombstones: 'facts',
  listPagePurgeRows: 'facts',
  deletePagePurgeTombstones: 'facts',
  deleteFactPurgesByRequests: 'facts',
  deleteTakePurgesByRequests: 'facts',
  deletePageSegmentTexts: 'facts',
  deletePurgeParkRecord: 'persistence_journal',
  dropRearmedPurgeParks: 'persistence_journal',
  listManagedPurgeCandidates: 'pages',
  listExpiringOriginPages: 'pages',
  listExpiredPages: 'pages',
  listOwedExpiredPages: 'pages',
  moveTwinFacts: 'facts',
  loopFactDrift: 'facts',
  closedLoopWithActiveFact: 'facts',
  restoreConsolidationTie: 'facts',
  tightenDatabaseFactVisibility: 'facts',
  readFactLiveVisibility: 'facts',
  tightenFencedFactVisibility: 'facts',
  listPageAccessKeys: 'access_control',
  listOpenTwinRows: 'access_control',
  listOpenFactsWindow: 'facts',
  countOpenFactReasons: 'facts',
  listLabelledPages: 'pages',
  listLiveLabelRows: 'pages',
  listClearDependents: 'pages',
  listContextualRetrievalModes: 'pages',
  listUnembeddedChunkPages: 'chunks',
  readFactSnapshots: 'facts',
  listConceptLineageRows: 'pages',
  listConceptInputRows: 'pages',
  listNamedVisibilityRows: 'pages',
  listAtomLineageRows: 'pages',
  listChronicleEventVisibilityRows: 'pages',
  listAliasOnlyPrivatePages: 'pages',
  listWorldFactsFromPrivateSources: 'facts',
  listActiveSourceIds: 'facts',
  readFactForOwnerAction: 'facts',
  listLexicalContestCandidates: 'facts',
  listFactQuotedPageMatches: 'facts',
  listOwnerTierFacts: 'facts',
  listRestatedPrivateCopies: 'facts',
  countDerivedFactTaint: 'facts',
  readFactEntitySlugById: 'facts',
  readNewestConversationFactId: 'facts',
  factRelinkAttemptsTableExists: 'facts',
  readReextractOutcomeRow: 'facts',
  listOversizedStaleFacts: 'facts',
  listContestedProposalPairs: 'facts',
  readMemberPageWithdrawal: 'facts',
  readClaimWithdrawal: 'facts',
  readFactVisibility: 'facts',
  readReplacementTarget: 'facts',
  retireSupersededFact: 'facts',
  readFactsFtsIndexState: 'facts',
  swapFactsFtsIndex: 'facts',
  readOwnMemberFactIds: 'facts',
  mergeOntologyFact: 'ontology',
  getOntology: 'ontology',
  listOntologyStreamSlugs: 'ontology',
  readOntologyRival: 'ontology',
  listBeliefStreamSlugs: 'ontology',
  discoverOntologyDimensions: 'ontology',
  findOntologyConflicts: 'ontology',
  listGlobalPurgeWithdrawals: 'facts',
  listFactWithdrawalDates: 'facts',
  listFactWithdrawalKeys: 'facts',
  lockFactForWithdrawal: 'facts',
  readPageRevisions: 'facts',
  appendFactForgetReason: 'facts',
  deleteStalePageWriteGateReceipts: 'facts',
  deleteStaleWriteGateReceipts: 'facts',
  listTrustAllowRuleRows: 'facts',
  addTrustAllowRule: 'facts',
  removeTrustAllowRule: 'facts',
  readTrustAllowRule: 'facts',
  decideWriteGateHold: 'facts',
  listUnreadablePrivacyHoldIds: 'facts',
  pendingTrustProposalsFor: 'facts',
  lowerTrustTier: 'pages',
  countDerivedRowTaint: 'pages',
  stampPageFrontmatter: 'pages',
  upsertOpenLoop: 'facts',
  listOpenLoops: 'facts',
  countOpenLoopsByCounterpartyEmail: 'facts',
  readEntityOpenLoops: 'facts',
  addLoopSuppression: 'facts',
  removeLoopSuppression: 'facts',
  listLoopSuppressions: 'facts',
  listMuteRecheckThreads: 'facts',
  closeMutedLoops: 'facts',
  requeueMutedLoops: 'facts',
  closeThreadLoops: 'facts',
  settleMuteRecheck: 'facts',
  linkEntityIdentityRow: 'entity_identities',
  unlinkEntityIdentityRow: 'entity_identities',
  listEntityIdentityRows: 'entity_identities',
  readEntityIdentityIdsForPages: 'entity_identities',
  readCanonicalTwin: 'entity_identities',
  closeOpenLoop: 'facts',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
