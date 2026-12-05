/**
 * Where the Rust store's typed members sit in the owner socket's confirming-read table (confirming-reads.ts). A member
 * the store serves is forwarded to the owner like any other, so each one is either a member that only reads or a write
 * with the read that tells whether it committed; test/rust-owner-ipc-confirming-reads.test.ts fails for a forwarded
 * member that is neither. A new typed member is added here, never left out: an unlisted one counts as a write with no
 * confirming read.
 *
 * A member is a read only when the code it runs changes nothing: its engine-sql function and the helpers it calls, and for a
 * member the Rust store serves, the store function (a `self.write` there is a write). Its name does not decide it: readJobInbox
 * marks messages read, selectFactsReconcileDrain settles due pages, and listOriginClaims takes advisory locks, so they are listed
 * below as writes. A lookup that only takes row locks (`SELECT ... FOR UPDATE`) writes nothing and stays a read.
 *
 * The reads are local-only: a remote caller sends the reads of routes.ts OWNER_IPC_REMOTE_READS and no others, so a
 * typed read reaches a remote caller only by being added there.
 */

/** Typed members that only read (lookups, counts, listings, probes, and the planning reads of a purge or a relink). */
export const OWNER_IPC_TYPED_READS: readonly string[] = [
  // repair-rust batch 9: the segmented-mirror, fence bookkeeping and last-job reads
  'listGlobalPurgeWithdrawals', 'readRemirrorEffects', 'listLiveSlugSourceIds', 'resolveChainAnchorRows', 'probeTargetRows', 'readCompanyBrainEvidenceRows', 'listCardRows', 'readShelfPageRows', 'findCardRows', 'readFirstLiveSlugAtPath', 'listPathTwinSlugs', 'listLiveSlugOrigins',
  'probeRetypeRows', 'listAliasCandidatePages', 'listLinkCandidatePages', 'countLivePagesByType', 'listTypeOrphanRows', 'readStaleMentionScan',
  'readClockMillisText', 'listLiveSourceIncarnations', 'readAttendanceWindow', 'listEmailAliasPages', 'readUploadSessionByRequest', 'readSourceIncarnationArchived', 'listEnabledLabelledOnlyMemberIds', 'readChatCensusRows',
  'readWhoCanReadRows', 'readPageAccessAllowed', 'readPageFolderRulesAllowed', 'countLineageClosingRules', 'readOpCheckpointCompletedKeys',
  'readForecastPredictions', 'readPredictionLedgerEvents', 'readTakeHorizonRows', 'readLatestTakeGrades',
  'closedLoopWithActiveFact', 'codeChunksExist', 'countChunkVectorCoverage', 'countCoalescibleSynthJobs',
  'countCodeChunkPages',
  'countDreamProvenancePages', 'countEmbeddingHeldPages', 'countLabelFacts', 'countOrphanChunks',
  'countOversizedEmbedSkips',
  'countPendingProjectionPages', 'countPurgedPageFacts',
  'countRecentDreamSynthSubmissions', 'countSourcePages', 'currentCodeChunksExist',
  'findCodeDefinitions', 'findCodeRefChunks', 'findConsolidatedTakeIds', 'findConsolidatedTakes',
  'findConsolidationPageIds',
  'hasChunkImageVectors', 'hasClaimableWrite',
  'hasRearmableTargets', 'hasSegmentStorage', 'hasStoredVectors', 'linkRelationshipKeysForOrigin', 'listActiveSourceIds', 'listAgentSessionTakeCandidates', 'listCapturedFactsForClassification', 'listCommittedOutputRequests', 'listCompactableReceipts', 'listCompletedSynthJobs',
  'listConsolidationClaimShapes', 'listConsolidationClaimValues',
  'listContextualModeCandidates', 'listDreamAtomPages', 'listDreamChildJobTimings',
  'listDreamJobCreatedAt', 'listDreamPageIds', 'listDreamQueueCandidates', 'listEffectRecoveries', 'listEmbeddingStores', 'listExpiredFactIds', 'listExtractorFactsForClassification', 'listFenceRewriteRows', 'listGatedMirrorRequests',
  'listHostConsumerRows', 'listInactiveTakeIds', 'listLaterPersistenceRequests', 'listLiveDreamCycleLocks', 'listOntologyFactCandidates', 'listOtherAttributedFactIds', 'listOverdueHeldWrites', 'listOwnerRecoveryHeads',
  'listPagelessEntityFacts',
  'listPendingSegmentedProjections', 'listQualifiedSymbolNames', 'listReadersSourcedFactIds',
  'listReservationsAfter', 'listResumableRefreshes', 'listRetainedDreamOutputSources',
  'listRetiredDeactivations', 'listSessionFactTwins',
  'listSessionFactsForClassification', 'listSettledSessionFacts', 'isSharedSkillPackMember',
  'readPageFileAliases', 'readPageTombstoneSourcePath', 'listSingleFactMetadata',
  'listSourceLastCommits',
  'listSymbolTypesForName', 'listSynthesisPageBodies', 'listTrueUpRequests', 'listUnwithdrawnFacts', 'listWaitingChildJobIds',
  'listWithdrawalChunks', 'listWorldFactsFromPrivateSources', 'listWriterVersions', 'loopFactDrift', 'nextLivePageAfter', 'probeIdleWork', 'probeNoopEmbeddingSettle', 'projectionRebuildProgress', 'listSharedMemberMigrationRows',
  'readChunkVectorColumn', 'countEmbedSkipNullChunks', 'countSynopsisTierPages', 'countUnembeddedLiveFacts', 'readEmbeddingColumnTypmod', 'readEmbeddingSignatureCensus', 'readFalseStampedChunkCounts', 'readConsolidationTakesMaxRowNum', 'readCurrentWriteTrust', 'readDreamDeferralReceipt',
  'readDreamJobStatus', 'readDreamPreRunRevision', 'readDreamSourceIncarnation', 'readDreamVerifyEpoch', 'readEmbeddingIdentity', 'readEntityRehomeState', 'readForgetTarget', 'readGraduationGateRow', 'readLatestVersionId', 'readLatestVersionIdAtTier', 'readLinkRelationshipEvidence', 'readLivePageBody',
  'readMirrorGateRows', 'readNoopEmbeddingCandidates', 'readPageWorldVisible', 'readProjectionReadiness', 'readProjectionReadinessGeneration', 'readReceiptBudget', 'readRepairBrainId', 'readRetirementHop', 'readTopologyChange', 'readWriteRequestProgress', 'readWriterVersionCutoff', 'recentWriterVersions', 'resolveFrozenHits',
  'scanExactBatch', 'selectClaimableEffect', 'selectClaimableWrite',
  'selectProjectionWindowJobs',
  'countKeptFailedReceipts', 'countLiveFileBackedPages', 'countLiveTimelineEntries', 'hasSegmentedPage', 'listArchivedSourceRows', 'listClosedConsolidationTies', 'listConceptInputRows', 'listConceptLineageRows',
  'listDuplicateFactRows', 'listExpiredArchivedSources', 'listFactsHomeCandidates',
  'listFactsOnValidDay', 'listFileTombstones',
  'listHeldHomeRows', 'listLegacyOriginPairs',
  'listLiveOriginPages', 'listOriginClaimants', 'listManualLinkTransitions', 'listNamedVisibilityRows',
  'listOriginTwinGroups', 'listOrphanedFenceRows',
  'listPurgedPageFactCandidates', 'listQueuedPageProjections', 'listReceiptCompactionCandidates', 'listRepairScanPages', 'listRetainedVersionBodies', 'listSafeChunksPending', 'listSourceOAuthClients', 'listTwinMergeLosers', 'listUnreviewedSyncTombstones',
  'listUnverifiedArchivedSourceIds', 'listVersionsByChangeReason',
  'probeProjectionWindowCandidates', 'readArchivedVersionBody', 'readEngineMigrationHistory', 'readFactSnapshots', 'readLivePageByPath', 'readMigrationPageColumns',
  'readMigrationRederiveState', 'readMigrationRows', 'readPageDatabaseOnlyReason', 'readSourceMaxPageId', 'listFileClaimCandidates', 'readProjectionJobReason', 'readReceiptCompactionWindow',
  // Added when the sync and notifier lanes merged: each reads only, as its engine-sql function and the Rust store function it calls
  // show (test/rust-owner-ipc-read-classes.test.ts scans both). A cursor declare or fetch and a lock take no entry here.
  'countBrainLivePages', 'countChunksBySource', 'countLivePagesBySource',
  'listTopologyRecoveries', 'readBrainMaturity', 'readOpCheckpointRecords',
  'readWorktreeAdmission', 'countChunkColumnCoverage', 'countPagesByTypeForSource',
  'countSharedSkillMembers', 'hasQueuedProjectionWork', 'isDrainClockPast', 'listBlockingEffectRows', 'listDerivedOriginParks',
  'listImageSealChunks', 'listImageSealWindow', 'listOnboardingSources', 'listOpenPassCheckpointBlockers', 'readRequestIndexStates', 'listProjectionDrainPreview', 'listPurgeParks', 'listRecordedTombstones', 'listSharedSkillCatalogHeads',
  'listSharedSkillFollowSources', 'listTerminalFailureBatch', 'listWorktreeBlockerRequests',
  'lockAllSourceRows', 'lockSharedSkillBrainId', 'pagePrefixSamples', 'pageTypeTotals', 'countLivePagesAtPathPrefix', 'probeUntypedPathPrefix',
  'pingStore', 'readAccessTokenMemberGrant',
  'readAccessTokenReceiptGrant', 'readChunkColumnTypes', 'readContentSetupSource', 'readDrainRunStart', 'readFreshContentDatabase', 'readImageSealPages', 'readLocalWriterMemberGrant', 'readNewestTimelineEntryId',
  'readOAuthClientMemberGrant', 'readOAuthClientReceiptGrant', 'readPagesRowEstimate', 'readPageChunkerVersion', 'readPrivateOnlySlugs', 'readProjectionBacklog',
  'readSharedSkillDeliveryBatch', 'readSharedSkillMember',
  'readSharedSkillPackRow', 'readSharedSkillPolicyRow', 'readSharedSkillRevision', 'readSharedSkillServingEpoch', 'readTakeTrustRef', 'readTerminalFailureGroups', 'readWriterStatusRows',
  // The page purge port's own typed reads (each reads only: its engine-sql function and the store function it calls):
  'countPageCascadeRows', 'countPageManifestRows', 'isConceptStillHeld', 'listCheckoutFiles', 'listConceptIncomingLinks', 'listDerivationClaimForms', 'listLiveConceptMemberRevisions', 'listOriginDependents', 'listPageLinkStreams', 'listPageMirrorFacts',
  'listPageMirrorTakeHashes', 'listPagePurgeRows', 'listPagePurgeTombstones', 'listPageSecretOccurrences', 'listPageSegmentShas',
  'listPageTimelineReceipts', 'listPageVersionBodiesForPurge', 'listPageVersionSourcePaths', 'listPurgeClaimFacts',
  'listPurgeClaimTakes', 'listPurgeOrigins', 'listOwedPurgeRecords', 'listReleasedPurgeOrigins', 'listManagedPurgeCandidates', 'listExpiringOriginPages', 'listRederiveHeldConceptIds', 'listExpiredPages', 'listExpiredPageIds', 'listOwedExpiredPages', 'listPurgeSegmentClaims', 'listQueuedPagePurges', 'listRequestsForSlugs', 'lockHeldConcept', 'lockLiveConceptMembers',
  'lockSourceForUpdate', 'readDerivationPurgeState', 'readEffectBytes', 'readHeldConcept', 'readConceptStatedKinds', 'readRebuildAccess', 'readHeldConceptRows', 'readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows', 'readJournalCeiling', 'readOpenPassWork', 'readLabelGuardTiers', 'readPageLabelRow', 'readPrivacyOrigin', 'readPurgePageBody', 'readTombstoneWindow',
  'relationExists', 'sweepJournalChunk',
  // embed --stale (engine-sql/embed-stale-work.ts, embedding-provenance.ts): counts, listings and probes over pages and chunks.
  'countArchivedEmbeddingWork', 'countEmbedPendingProjections', 'hasEmbeddingSignatureDrift', 'readPageIsSegmented',
  'listEmbedPendingProjections', 'listEmbedProjectionRepairPages', 'listUnembeddedChunkIndexes', 'sumEmbedBackfillChars',
  // The belief-ledger half of a purge (engine-sql/belief-purge-ledger.ts; trust/belief_purge_ledger.rs, `self.read` only): plain SELECTs.
  'listDerivedStreamSlugs', 'listMissingPreimages', 'listBeliefCarrierEvents', 'readBeliefEventValue', 'listBeliefQuotingRows', 'listPageBeliefLifetimes',
  'listPagePurgeLiveClaims', 'listPageVersionFenceBodies', 'listLifetimeClaimEvents', 'listPurgeCarrierVersions', 'listKnownBeliefSubjectKeys',
  // The code walk's language gate and mixed-language filter, the two-pass walk's symbol chunk lookup (engine-sql/chunk-reads.ts) and the reindex spend estimate
  // (engine-sql/remediation-records.ts): SELECTs only; the store answers each from a read snapshot.
  'listSymbolLanguages', 'listSupportedChunkIds', 'listSymbolChunkIds', 'listWalkChunkRows',
  // gbrain auth local-writer list (engine-sql/persistence-state.ts listLocalWriters; journal::list_local_writers only
  // `self.read`): a keyset SELECT with no credential hash. Local-only: it is not in routes.ts OWNER_IPC_REMOTE_READS,
  // because the writer list is administration output a remote caller never reads.
  'listLocalWriters',
];

const nothingSetting = 'nothing: the setting lasts only for the call, so running it again repeats no write';
const nothingSecret = 'nothing: the secret is created only when the brain has none and a later call reads the same one, so running it again creates no second secret';
const nothingLock = 'nothing: the lock is released when the call ends, so running it again repeats no write';

/** Typed writes and the read that confirms each. */
export const OWNER_IPC_TYPED_CONFIRMING_READS: Readonly<Record<string, string>> = {
  invalidateQueryCacheRows: 'nothing: the delete removes cached search results only, so running it again deletes none of what the first run removed',
  clearCodeEdgesLeavingChunks: 'getEdgesByChunk for those chunks',
  // repair-rust batch 9: the re-mirror effect insert, the attempt store's compare-and-swap and the daily budget ledger writes
  insertRemirrorEffects: 'readRemirrorEffects for that request',
  // embed --stale (engine-sql/embed-stale-work.ts): the content-drift sweep's cursor row and one drift batch.
  lockContentDriftState: 'getConfig for that key (the row holds the initial state or a later one)',
  invalidateContentDriftChunks: 'countStaleChunks for that source (each chunk it dropped a vector from counts as stale)',
  // It takes advisory locks for the origin keys before it selects (engine-sql/write-guards.ts:45); the rust store takes none.
  listOriginClaims: nothingLock, expireCapturedFacts: 'readFactActivity for that fact',
  reattributeSessionFacts: 'readFactActivity for that fact', stampEffectClaim: 'readRequestEffects for that request',
  claimCoalescedGitEffects: 'readRequestEffects for that request',
  applyLinkTemporalRows: 'getLinks for each page the call named', insertSource: 'readSourceRow for that source',
  setLocalStatementTimeout: nothingSetting,
  expireStaleWriteClaims: 'readWriteRequest for that request',
  claimHousekeepingTurn: 'readReceiptBudget', completeHousekeepingTurn: 'readReceiptBudget',
  claimSegmentedProjection: 'projectionRebuildProgress',
  markProjectionRebuildFailed: 'projectionRebuildProgress',
  releaseSegmentedProjectionClaim: 'projectionRebuildProgress',
  renewSegmentedProjectionClaim: 'projectionRebuildProgress',
  rehomeEntityFacts: 'listActiveFactsForEntity for that fact\'s entity',
  setConsolidatedFactValidUntil: 'listActiveFactsForEntity for that fact\'s entity',
  refreshConsolidatedTakeSource: 'listTakes for that page', retireSessionTakes: 'listTakes for that page',
  decideWriteGateHold: 'getWriteGateHoldRow for that hold',
  deleteChunksForPages: 'getChunks for that page',
  deleteConsumerRow: 'listHostConsumerRows', renewConsumerRow: 'listHostConsumerRows',
  stampWorktreeHeartbeats: 'listHostConsumerRows',
  deleteStalePageWriteGateReceipts: 'listWriteGateReceiptsFor that page',
  deleteStaleWriteGateReceipts: 'listWriteGateReceiptsFor that page',
  ensureDreamMapConfigRow: 'readDreamJobStatus for that job',
  recordDreamBreakerReset: 'readDreamJobStatus for that job',
  writeDreamMapConfigRow: 'readDreamJobStatus for that job', lockDreamMapConfigRow: nothingLock,
  lockNoopEmbeddingWindow: nothingLock, lockOverdueHold: nothingLock, stampVersionChangeReason: 'getVersions for that slug',
  recordDerivationEdges: 'listFactProvenance for those facts',
  removeManualLinkTransitions: 'listRelationshipNoteRows for those pages',
  writeManualLinkTransitions: 'listRelationshipNoteRows for those pages',
  settleNoopEmbeddingRows: 'readNoopEmbeddingCandidates',
  stampDreamPageProvenance: 'countDreamProvenancePages',
  trueUpReservations: 'listTrueUpRequests',
  writeLinkRelationshipState: 'linkRelationshipKeysForOrigin for the origin page',
  // The page purge port's own typed writes and the read that confirms each:
  writePageLabelGuard: 'nothing: it sets the page\'s guard to the one tier it was given (or removes it), so running it again leaves the same guard; only the time it was set moves',
  insertPageFactPurges: 'nothing: a tombstone whose source, visibility, subject and claim fingerprint already exist is kept as it is (ON CONFLICT DO NOTHING), so running it again adds no tombstone',
  deletePagePurgeTombstones: 'listPagePurgeTombstones for that slug',
  deleteFactPurgesByRequests: 'nothing: it deletes the source\'s fact tombstones of those request ids by key, so running it again deletes nothing more',
  deleteTakePurgesByRequests: 'nothing: it deletes the source\'s take tombstones of those request ids by key, so running it again deletes nothing more',
  deletePurgedPageTrustProposals: 'nothing: it deletes trust proposals by the page, fact and take ids it was given, so running it again deletes nothing more',
  deletePurgedPageHolds: 'countPurgeProbe for that store (the store probes of the purge receipt)',
  deletePurgedPageGateReceipts: 'nothing: it deletes gate receipts by the page, fact, take and hold ids it was given, so running it again deletes nothing more',
  deletePurgedPageFacts: 'nothing: it deletes the page\'s facts by the page\'s slug and source, so running it again deletes nothing more',
  deletePurgedPageFiles: 'nothing: it deletes the page\'s file records by page, slug and source, so running it again deletes nothing more (the storage paths the first call returned are not returned again)',
  deletePageStagings: 'nothing: it deletes the page\'s body stagings by slug and page id, so running it again deletes nothing more',
  deletePageSegmentTexts: 'countPurgeProbe for that store (the store probes of the purge receipt)',
  sweepPageTextsForClaims: 'countPurgeProbe for that store (the store probes of the purge receipt)',
  redactWriteRequestRow: 'readWriteRequestById for that request id',
  releaseTerminalBytes: 'readCounterRows for that counter key',
  deletePurgedFeedbackRows: 'countPurgeProbe for that store (the store probes of the purge receipt)',
  deletePurgedNameStoreRows: 'countPurgeProbe for that store (the store probes of the purge receipt)',
  clearQueryCache: 'nothing: it empties a cache (or one source\'s rows of it) that fills again on use, so running it again removes nothing more',
  recordDerivationPurgeRow: 'readDerivationPurgeState for that purge request',
  upsertDerivedOriginPark: 'readOpCheckpointDoc for op derived-origin-park and the fingerprint <page id>: the park document it holds is the one written',
  recordOwedPurgeRows: 'readOpCheckpointDoc for op owed-page-purge and the fingerprint <page id> (its request_id and deleted_us are the ones written), and for op derived-origin-park and the same fingerprint (its held_deleted_us is bound to that tombstone)',
  deleteOriginHoldRows: 'readOpCheckpointDoc for the op the call named and each page id as the fingerprint: it reads null once the row is deleted',
  // The retention purge's bookkeeping: each is a set rewrite keyed by the page's tombstone, so running it again changes nothing more.
  releaseStaleOriginParkHolds: 'readOpCheckpointDoc for op derived-origin-park and each parked page id: a released park has no held_deleted_us',
  pruneOwedPurgeRecords: 'listOwedPurgeRecords for op owed-page-purge: every record it lists has its tombstone, and a pruned one reads null in readOpCheckpointDoc',
  pruneOriginParkRecords: 'listDerivedOriginParks for op derived-origin-park: a pruned park is the one whose page is no tombstone',
  prunePurgeParkRecords: 'listPurgeParks for op purge-deleted-park: a pruned record is the one whose tombstone changed',
  recordPurgeFailureRecord: 'readOpCheckpointDoc for op purge-deleted-park and the key: its failures count is the one written (a lost reply then a rerun counts one more, as a repeated failure does)',
  deletePurgeParkRecord: 'readOpCheckpointDoc for op purge-deleted-park and the key: it reads null once deleted',
  markPurgeParksInactive: 'listPurgeParks for op purge-deleted-park: the source\'s records carry inactive_seen',
  dropRearmedPurgeParks: 'listPurgeParks for op purge-deleted-park: no record of the source carries inactive_seen',
  scrubGenerationPageRows: 'listHeldGenerationRows for that source and readLiveGenerationRow for each key',
  scrubGenerationTextRows: 'listHeldGenerationRows for that source and readLiveGenerationRow for each key',
  deleteSourceRecord: 'readSourceRow for that source',
  replaceVersionChangeReasons: 'listVersionsByChangeReason',
  archiveSource: 'listArchivedSourceRows',
  restoreArchivedSource: 'listArchivedSourceRows',
  rekeyProjectionJob: 'projectionRebuildProgress',
  stampDeferredProjectionJob: 'projectionRebuildProgress',
  touchUnclaimedProjectionJob: 'projectionRebuildProgress',
  deferProjectionJob: 'projectionRebuildProgress',
  redactPurgedBeliefKeys: 'listBeliefEventsForPurgeProbe for that source',
  rewriteBeliefEventFields: 'readBeliefEventValue',
  rechainBeliefPriorHash: 'readBeliefEventValue for that subject\'s later events',
  writeOpCheckpointRecord: 'readOpCheckpointRecord for that operation',
  // Added when the batch 10 lanes merged: typed writes and the read that confirms each.
  acknowledgeSharedSkillDeliveryBatch: 'readSharedSkillDeliveryBatch for that batch',
  clearImageSealVectors: 'listProjectionDrainPreview',
  enrollSharedSkillMember: 'readSharedSkillMember for that member',
  issueSharedSkillDeliveryBatch: 'readSharedSkillDeliveryBatch for that batch',
  leaveSharedSkillMember: 'readSharedSkillMember for that member',
  runSyncStatement: 'a SELECT of the rows the call writes',
  rebindSharedSkillMember: 'readSharedSkillMember for that member',
  revokeLocalWriterRow: 'readLocalWriterRow for that writer',
  sealImagePages: 'listProjectionDrainPreview',
  writeSharedSkillPolicy: 'readSharedSkillPolicyRow for that brain',
  writeSharedSkillRevision: 'readSharedSkillRevision for that revision',
  writerReleaseStore: 'a SELECT of the rows the call writes',
  // It creates the catalog token secret once, in one write, when the brain has none (rust shared_skill_members.rs `shared_skill_token_secret`).
  readSharedSkillCatalogIdentity: nothingSecret,
  deletePurgedSlugStoreRows: 'nothing: it deletes the rows of those slugs in each slug store, so running it again deletes nothing more',
  deletePurgedSlugHolds: 'nothing: it deletes the held writes of those slugs and the receipts of those holds, so running it again deletes nothing more',
  carryConceptIncomingLinks: 'listConceptIncomingLinks for that page',
};
