/** The facts, ontology, trust, open loop and entity identity members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const FACTS_MEMBERS = {
  readOntologyRival: 'ontology',
  // Track 2 facts/conversation caller conversion.
  clearConversationPageFacts: 'implemented',
  deleteConversationOutcomeRows: 'implemented',
  expireAndDetachFact: 'implemented',
  expireFactInPlace: 'implemented',
  expireFactsByIds: 'implemented',
  factsOrAliasesMayMatch: 'implemented',
  // Typed supporting reads for installFactEmbeddings; they are deliberately separate from the 21.
  readStaleFactEmbeddingCensus: 'implemented',
  listStaleFactEmbeddingBatch: 'implemented',
  installFactEmbeddings: 'implemented',
  linkConversationFact: 'implemented',
  lockPageById: 'implemented',
  maxConversationRowNum: 'implemented',
  moveConversationSourceWindows: 'implemented',
  narrowConversationExpiredCopies: 'implemented',
  placeRelinkedFact: 'implemented',
  scanUnfencedFactRows: 'implemented',
  setFactSupersededBy: 'implemented',
  stampConversationSourceWindows: 'implemented',
  updateFenceFactCells: 'implemented',
  adoptFactIntoFence: 'implemented',
  clearFenceHoldRows: 'implemented',
  moveKeptFactRows: 'implemented',
  setRowTrustTier: 'implemented',
  // Exact-21 (7.1): the reconcile watermark members extract_facts drives.
  settleFactsReconcile: 'implemented',
  lockReconcileRevision: 'implemented',
  selectFactsReconcileDrain: 'implemented',
  // Exact-21 (7.1b): the purge expire, held-move reads and lock members.
  expireFactsOfGonePages: 'implemented',
  heldEntityPageDeleted: 'implemented',
  heldTargetPageLive: 'implemented',
  heldMoveDue: 'implemented',
  lockAgentWritebackSetting: 'implemented',
  // Exact-21 (7.2+7.3): the supersede link, withdrawal expiry, Git-effect redaction,
  // the repair applies and the purged-change-reasons replacement.
  linkSupersededFact: 'implemented',
  expireFactsByWithdrawal: 'implemented',
  setPurgeEffectData: 'implemented',
  lockApprovedFacts: 'implemented',
  expireApprovedFacts: 'implemented',
  replaceVersionChangeReasons: 'implemented',
  // Exact-21 (7.4): the repair members the gbrain repair applies close.
  supersedeDuplicateFacts: 'implemented',
  linkStruckDuplicateFacts: 'implemented',
  restoreExtractorFact: 'implemented',
  moveFactClaimDates: 'implemented',
  detachFenceRowFacts: 'implemented',

  deletePurgedPageHolds: 'facts',
  readPageFileOrigin: 'facts',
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
  listFactQuotedPageMatches: 'facts',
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
  listFactWithdrawalDates: 'facts',
  hasWithdrawnFenceClaim: 'facts',
  listUnattributedFacts: 'facts',
  listFenceRetireCandidates: 'facts',
  listDerivationClaimForms: 'facts',
  readFactActivity: 'facts',
  readDerivationPurgeState: 'pages',
  recordDerivationPurgeRow: 'pages',
  listActiveFactsForEntity: 'facts',
  readFactSubject: 'facts',
  maxFenceRowNum: 'facts',
  readFactPreimages: 'facts',
  restoreFactPreimage: 'facts',
  listFactIdsBySourcePrefix: 'facts',
  expireFactRows: 'facts',
  expireFactSuperseded: 'facts',
  retireSupersededFact: 'facts',
  expireFactAtDate: 'facts',
  // First-day fact bindings (7.2 owner-identity privacy + the reads a remember, a retire and a forget use).
  // `lockSourceShared` is served by the store member (facts-write-path.ts), not the addon, so it stays 'facts'.
  readClaimWithdrawal: 'facts',
  listLexicalContestCandidates: 'facts',
  listRestatedPrivateCopies: 'facts',
  // decideSingleFact's exact match and candidate metadata reads (remember's duplicate check).
  findActiveSingleFact: 'facts',
  // remember's linking read: the newest unlinked copy of a claim (served by the same store match).
  findActiveUnlinkedFactCopy: 'facts',
  listSingleFactMetadata: 'facts',
  readPendingWriteReceipt: 'facts',
  lockSourceShared: 'facts',
  listFactsToRetireFromPage: 'facts',
  readMemberPageWithdrawal: 'facts',
  readFactVisibility: 'facts',
  readReplacementTarget: 'facts',
  readFactForForget: 'facts',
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
  deleteProbePageFacts: 'facts',
  deletePurgedChunks: 'facts',
  listPagesForPurgeRewrite: 'facts',
  updatePageBodyForPurge: 'facts',

  listHeldFenceCells: 'pages', // held: no Rust store member yet; served later as 'facts'
  readFenceOverlayRows: 'facts',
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
  listPageGitEffectsForStrip: 'implemented', // served with the Exact-21 7.3 Git-effect redaction, whose parity case reads it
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
  listFactProvenance: 'facts',
  expireDerivedFacts: 'pages', // held: no Rust store member yet; served later as 'facts'
  deactivateDerivedTakes: 'pages', // held: no Rust store member yet; served later as 'facts'
  softDeleteDerivedPages: 'pages', // held: no Rust store member yet; served later as 'facts'
  markNeedsRederive: 'pages', // held: no Rust store member yet; served later as 'facts'
  listSlotRows: 'facts',
  readUnslottedTransitionRows: 'facts',
  insertFactWithdrawal: 'facts',
  isFactPurged: 'pages', // held: no Rust store member yet; served later as 'facts'
  readSourcePurgeFlags: 'pages', // held: no Rust store member yet; served later as 'facts'
  listPurgedTakeRows: 'pages', // held: no Rust store member yet; served later as 'facts'
  // trust: the write gate's receipts and holds (engine-sql/trust-write-gate.ts)
  upsertWriteGateReceipt: 'pages', // held: no Rust store member yet; served later as 'facts'
  upsertPageWriteGateReceipt: 'pages', // held: no Rust store member yet; served later as 'facts'
  clearStalePageGateReceipts: 'pages',
  listWriteGateReceiptsFor: 'pages', // held: no Rust store member yet; served later as 'facts'
  upsertWriteGateHold: 'pages', // held: no Rust store member yet; served later as 'facts'
  listWriteGateHoldRows: 'pages', // held: no Rust store member yet; served later as 'facts'
  getWriteGateHoldRow: 'pages', // held: no Rust store member yet; served later as 'facts'
  // trust: the trust decision queue (engine-sql/trust-proposals.ts)
  insertTrustProposal: 'pages', // held: no Rust store member yet; served later as 'facts'
  getTrustProposal: 'pages', // held: no Rust store member yet; served later as 'facts'
  listTrustProposals: 'pages', // held: no Rust store member yet; served later as 'facts'
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
