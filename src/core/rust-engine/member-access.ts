/**
 * Which served Rust engine members only read and which write, for the engine's writer gate (rust-engine.ts `_admit`).
 *
 * A read runs on a snapshot and never waits for an open transaction; a write waits until no transaction holds the
 * writer. The member table has no read/write column, so every served member is listed here by name, in exactly one
 * set: test/rust-engine-member-access.test.ts fails when a served member is in neither set or in both, or when a set
 * names a member that is not served. At run time a member missing from both sets counts as a write and waits, which
 * is always safe (the transaction runs on its own executor, so a waiting write can never block it); the test makes
 * the omission a CI failure instead of a silent wait. The transaction members admit themselves (`SELF_ADMITTED`).
 *
 * A member is a read when none of the native store calls it makes can reach `Store::write` (or `begin_write`) in
 * rust/crates/gbrain-store, and it does not change the engine's own transaction state; a member that calls no store
 * method at all (a no-op or a refusal) is a read too. When in doubt a member is listed as a write.
 */

/** Members that run on their own admission (the transaction members) rather than the writer gate. */
export const SELF_ADMITTED_MEMBERS: ReadonlySet<string> = new Set(['transaction', 'transactionDirect', 'lockPageKeys']);

/** Served members that only read: they never wait for an open transaction. */
export const READ_MEMBERS: ReadonlySet<string> = new Set([ 'aliasCanonicalRefs',
  'batchLoadEmotionalInputs', 'blankPurgeCoreEditNotices', 'clearQueryCache', 'computeFactFingerprints', 'cosinesByChunkIds', 'countChunklessPagesWithContent', 'countDefaultSourceSplit', 'countGitHolds', 'countHeldBehindImport', 'countKeywordPages',
  'countOpenLoopsByCounterpartyEmail',
  'countOutstandingBySource', 'countPagesBy',
  'countStaleChunks', 'countStaleFrontmatterKeyPages', 'countStalePagesForExtraction',
  'countStaleTakes',
  'countUnconsolidatedFacts', 'dailyDecideSpend',
  'decideConflictNoEntityCounts', 'decideSlotUsage', 'discoverOntologyDimensions', 'findAnomalies', 'findByTitleFuzzy',
  'findCandidateDuplicates', 'findDuplicatePage', 'findDuplicatePages',
  'findOntologyConflicts', 'findOrphanPages', 'findPages', 'findTopologyChanges', 'findTrajectory', 'generatedPagesIn', 'getAdjacencyBoosts', 'getAllConfig',
  'getAllSlugs', 'getBacklinkCounts', 'getBacklinks', 'getCalibrationCurve', 'getCalleesOf', 'getCallersOf',
  'getChunkPage', 'getChunkWindows', 'getChunks', 'getChunksWithEmbeddings', 'getConfig', 'getConfigValues', 'getContentFlagsByPageIds', 'getContradictionCacheEntry',
  'getDecideCalibration', 'getDecideProposal', 'getDecideReviewProposal', 'getDreamVerdict', 'getEdgesByChunk',
  'getEffectiveDates', 'getEmbeddingsByChunkIds', 'getFactsHealth', 'getFile',
  'getHealth', 'getIngestLog', 'getLastSeen', 'getLinks',
  'getOnThisDay', 'getOntology', 'getPage', 'getPageSealState', 'getPageTimestamps', 'getRawData', 'getRecentSalience',
  'getSalienceScores', 'getScorecard', 'getSince', 'getSource', 'getSourceStrictness', 'getStats', 'getTags',
  'getTakeEmbeddings', 'getTimeline', 'getTimelineForDate', 'getUnverifiedExtractionPageIds',
  'getVersions', 'hasClaimableWrite', 'hasCompanyBrainReceipt', 'hasCoveringFactWithdrawal', 'hasDeferralRoom', 'hasNonOwnerAccessHolder', 'hasSegmentStorage', 'hasSupersedeEdges', 'isFolderRestricted', 'listActiveFactsForEntity', 'listActiveSourceConfigs', 'listActiveTakesForPages', 'listAllPageRefs', 'listAllSources', 'listBeliefCarrierEvents', 'listBeliefQuotingRows', 'listCapacityCounters', 'listChunklessPagesWithContent', 'listCompactableReceipts', 'listConfigKeys',
  'listCorpusSample', 'listCoveredSources', 'listDecideCalibrations',
  'listDecideMixedModelDecisions', 'listDecideProposalIds', 'listDecideProposals', 'listDecideProposedPairs',
  'listDecideReceiptStats', 'listDecideReplayReceipts', 'listDecideResolvedModels', 'listDecideReviewProposalIds',
  'listDecideReviewProposals', 'listDecideSpendBySlot',
  'listDerivationClaimForms', 'listDerivedOriginParks', 'listDerivedStreamSlugs', 'listDueDecideReviewQueue', 'listDueDecideSweepDeferred', 'listEmbeddingStateRows', 'listEnrichCandidates', 'listEvalCandidates',
  'listEvalCaptureFailures',
  'listFactIdsBySourcePrefix', 'listFactsByEntity', 'listFactsBySession', 'listFactsKeyset', 'listFactsSince', 'listFenceCandidateRecords', 'listFenceCensusPagesById',
  'listFenceCensusPagesUpdated', 'listFenceCensusSources',
  'listFenceHoldRows', 'listFenceRetireCandidates', 'listFilesForPage', 'listHeldGenerationRows',
  'listHostConsumerRows', 'listImportOriginDirs', 'listKnownBeliefSubjectKeys', 'listLifetimeClaimEvents', 'listLinkSources', 'listLocalWriters',
  'listLiveFencePageIds',
  'listLivePageTitles', 'listLiveSlugSourceIds', 'listLocalPathSources', 'listMissingPreimages', 'listOpenLoops', 'listOverdueHeldWrites', 'listOwnerRecoveryHeads',
  'listPageBeliefLifetimes', 'listPagePurgeLiveClaims', 'listPageVersionFenceBodies', 'listPages',
  'listPagesForPurgeRewrite', 'listPrefixSampledPages', 'listPrivateQueueHealth', 'listPurgeCarrierVersions', 'listPurgeMatchCandidates', 'listPurgePagesById', 'listPurgeVersionBodies', 'listQueueWedgeCounts', 'listRequestsCarryingClaim',
  'listRequestsForSlugs', 'listRevivalPages', 'listSourceCheckpointRecords', 'listSourceLastCommits', 'listSourceLocalPaths',
  'listSourceRecords', 'listSourceRoutingRows', 'listStagingPartEdges', 'listStagingsHoldingClaim', 'listStaleChunks', 'listStaleFrontmatterKeyPages', 'listStalePagesForExtraction',
  'listStaleTakes', 'listStuckActiveJobsByName', 'listSupersessions', 'listTakes', 'listTopologyRecoveries', 'listUnattributedFacts', 'listWaitingByQueue', 'listWantedPages', 'listWriteRequestRows', 'listWriteRequestsByRequestIds', 'livePageIdsAt', 'loadContradictionsTrend', 'lockGenerationKey',
  'lockPurgeSource', 'lockRegisteredSourceIds', 'lockSourceForUpdate', 'lockWriteRequest',
  'lockWriteRequestsById', 'nextLivePageAfter', 'ownsSchemaTables', 'pageCollapseFacts',
  'pagesLinkingTo', 'planFactPurgeIds', 'probeIdleWork', 'purgeSubjectPageLive', 'readAccessTokenWriteGrant', 'readAdmissionRate', 'readAdmittedWriteRequests',
  'readBeliefEventValue', 'readBeliefRedactions', 'readBeliefTombstones', 'readCallerPageAccess', 'readCounterRows', 'readCurrentWriteTrust', 'readDatabaseClock', 'readDecideState', 'readDerivationPurgeState', 'readEffectBytes', 'readEmbeddingStateCounts', 'readEntityOpenLoops', 'readFactActivity', 'readFactPreimages',
  'readFactSubject', 'readFencePassHorizon', 'readFenceScanRecord',
  'readFenceTrendRecords', 'readFieldUsageSamples',
  'readGenerationRestored', 'readGitHoldCodeCountRows', 'readGitHoldListingRows', 'readGitHoldRecords',
  'readGitHoldReportInputs', 'readGitHoldRetryRequest', 'readGitHoldRow', 'readGitImageHoldCountRows',
  'readGuestSourceRow',
  'readIgnoredPrivacyLabelPages',
  'readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows', 'readJournalCeiling',
  'readJournalLimitRows', 'readLatestVersionId',
  'readLedgerSource', 'readLegacyClaimFingerprints', 'readLiveGenerationRow', 'readLivePageFrontmatter', 'readLiveSyncPassRows',
  'readLocalWriterRow', 'readManagedModeRows', 'readManifest', 'readOAuthClientWriteGrant', 'readOldestWaitingAge',
  'readOpCheckpointRecord', 'readOpCheckpointRecords', 'readOpenPassWork', 'readOwnerHostBinding', 'readPageHiddenFromCaller',
  'readPageSizeRows', 'readPageSnapshot', 'readPageSnapshotsBatch', 'readPageTwinCandidates', 'readPageTwinMeta',
  'readPageWorldVisible', 'readPersistenceBrainId', 'readPrivateOnlySlugs', 'readProposalReviewRates', 'readQueueDivergence', 'readQueueHealthSignals', 'readReceiptBudget', 'readRefreshTiming', 'readRemirrorEffects',
  'readRequestIndexStates', 'readSegmentDerivations', 'readSegmentTexts', 'readSegmentedPageHead', 'readSourceCheckoutRoot', 'readSourceIncarnation', 'readSourceMembership', 'readSourcePurgeEpoch', 'readSourceRow', 'readSourceWriteRow',
  'readSyncAdmissionEffects', 'readSyncAdmissionSettingRow', 'readSyncConversionRows', 'readSyncPassRow',
  'readTopologyChange', 'readTopologyChangeDigest', 'readTransactionSettings',
  'readUnembeddedPageSummary', 'readWedgeSignals', 'readWorktreeAdmission',
  'readWriteRequest', 'readWriteRequestById', 'readWriteRequestProgress',
  'readWriteRequestsByRequestIds', 'readWriteWatermarkRow', 'readWriterAdminState', 'relationExists', 'relationalChainHop', 'relationalFanout', 'requireSynchronousCommit', 'resolveAliases',
  'resolveChainAnchorRows', 'resolveSlugWithAlias', 'resolveSlugWithAliasDetailed',
  'resolveSlugs', 'resolveSlugsByPaths', 'sampleDefaultHashTwinSlugs', 'sampleImportedDirSlugs', 'scanExactBatch', 'searchKeyword', 'searchKeywordChunks', 'searchKeywordPages',
  'searchTakes', 'searchTakesVector', 'searchTitles', 'searchVector',
  'selectClaimableWrite', 'shareLockWriteCredential', 'slugsEndingIn', 'sumStaleChunkChars', 'supersedingPageSlugs', 'sweepJournalChunk', 'traverseGraph', 'traversePaths', 'traversePathsDetailed', 'hasSharedSkillPack', 'selectClaimableLaneHead',
]);


/** Served members that write: they wait while a transaction holds the writer. */
export const WRITE_MEMBERS: ReadonlySet<string> = new Set([ 'acquireCycleLock', 'addCodeEdges', 'addLink', 'addLinksBatch',
  'addPageTagsById', 'addPersistenceCounters', 'addSynthesisEvidence', 'addTag',
  'addTakesBatch', 'addTimelineEntriesBatch', 'addTimelineEntry',
  'adjustGitHoldSummary', 'advanceSyncCheckpoint', 'allocateBodyOccurrenceIds', 'applyDecideReviewQueue',
  'applyDecideSweepDeferred', 'applyTransactionSettings', 'cancelWriteRow', 'claimHousekeepingTurn', 'clearFenceCandidateParts', 'clearTieHeldGenerationRows', 'closeOpenLoop',
  'compactTerminalIntent', 'completeHousekeepingTurn', 'completeSyncedRefresh', 'completeWriteRow', 'consolidateFact',
  'continueDerivationSweep', 'createSegmentedPageShell',
  'createVersion', 'deleteChunks', 'deleteCodeEdgesForChunks', 'deleteDecideState', 'deleteEvalCandidatesBefore', 'deleteFactsForPage',
  'deleteGitHoldRow', 'deletePage',
  'deletePages', 'deletePurgeOpenLoops', 'deletePurgeTrustProposals',
  'deletePurgeWriteGateHolds', 'deletePurgeWriteGateReceipts', 'deletePurgedChunks', 'deletePurgedFacts',
  'deletePurgedFeedbackRows', 'deletePurgedNameStoreRows', 'deletePurgedTakes', 'ensureDecideState', 'expireFact', 'expireFactAtDate', 'expireFactRows',
  'expireFactSuperseded', 'expireStaleWriteClaims', 'flipBodyGeneration', 'gitDurabilityStore', 'holdPageEmbedding', 'initSchema',
  'insertDecideCalibration', 'insertDecideProposal', 'insertDecideReceipts', 'insertDecideReviewProposal',
  'insertDecideSpend', 'insertFact',
  'insertFacts',
  'insertLocalWriterRow', 'insertOpCheckpointIfAbsent',
  'insertPublicationEffects', 'insertRemirrorEffects', 'insertSource', 'insertTopologyChange', 'insertWithdrawalEffects',
  'insertWriteRequest', 'insertWriteRequestGroup', 'invalidateContentDriftEmbeddings', 'invalidateStaleSignatureEmbeddings', 'lockGitHoldSummary',
  'lockPersistenceCounters', 'logEvalCandidate', 'logEvalCaptureFailure', 'logIngest', 'markPagesAttendanceBlocked', 'markPagesExtractedBatch', 'markSourceSynced', 'mergeOntologyFact', 'migrateFactsToCanonical', 'openBodyStaging', 'persistenceUpkeepStore',
  'pruneDecideReceipts', 'pruneFrontmatterTags', 'purgeDeletedPages',
  'purgeStaleAppliedCaptures',
  'putContradictionCacheEntry', 'putDreamVerdict', 'putPage', 'putRawData', 'rechainBeliefPriorHash', 'recordDerivationPurgeRow', 'recordSyncConversion', 'redactPurgedBeliefKeys', 'redactWriteRequestRow', 'refreshCycleLock', 'refreshPageBody',
  'registerPurgeRedaction', 'releaseCycleLock',
  'releasePurgeRedactionsForField', 'releaseTerminalBytes', 'releaseUnpublishedClaim', 'removeLink', 'removeLinksByPagesAndSource', 'removeTag', 'renewWriteClaim',
  'replaceDerivedLinks', 'replaceDerivedLinksBatch', 'replaceGitHoldRow', 'replaceWantedLinkRows', 'requestGitHoldRetry', 'resolveTake', 'restoreFactPreimage', 'restorePage', 'retireSegmentDerivations', 'revertToVersion',
  'revokeLocalWriterRow', 'rewriteBeliefEventFields', 'rewriteLinks', 'sealChunks', 'sealSegmentedPage', 'setBodyStagingState',
  'setChunkerVersion', 'setConfig', 'setDecideCalibrationRetired', 'setEmotionalWeightBatch',
  'setLocalStatementTimeout', 'setPageAliases', 'setPageEmbeddingSignature', 'setWriteContext', 'softDeletePage', 'softDeletePages', 'stageManifestRows',
  'stageSegmentChunks', 'stageSegmentTexts', 'stampEffectClaim',
  'stampVersionChangeReason', 'stampWorktreeHeartbeats', 'stampWriteClaim',
  'storeDecideQualification', 'stripStaleFrontmatterKeys',
  'supersedeTake', 'sweepContradictionCache', 'sweepDreamVerdicts', 'topologyStore',
  'transitionDecideProposal', 'transitionDecideReviewProposal', 'unsetConfig', 'updatePageBodyForPurge', 'updatePageContextualRetrievalState', 'updateSlug', 'updateSourceConfig', 'updateTake', 'updateTakeEmbeddings', 'upsertChunks', 'upsertDecideState', 'upsertEventProjection',
  'upsertFenceCandidatePart', 'upsertFenceTrendRunRecord', 'upsertFile',
  'upsertOpenLoop', 'upsertSegmentDerivations', 'writeContradictionsRun',
  'writeFenceScanRecord', 'writeGitHoldRow', 'writeOpCheckpointRecords', 'writeSyncAdmissionStamp',
  'writeSyncPassRow', 'writerReleaseStore',
  // Batch 17 folds after the writer gate: members that write or refresh store state.
  'chargeTransientInterruption', 'groupPublishStore',
  'reclaimReleasedWrite', 'runSyncStatement', 'stampLaneHeadClaim',
]);

/** True when `member` only reads and so never waits for the writer. A member in neither set counts as a write. */
export function isReadMember(member: string): boolean {
  return READ_MEMBERS.has(member) && !WRITE_MEMBERS.has(member);
}
