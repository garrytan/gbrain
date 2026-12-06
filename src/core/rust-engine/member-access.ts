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
  'batchLoadEmotionalInputs', 'cosinesByChunkIds', 'countChunklessPagesWithContent', 'countDefaultSourceSplit', 'countGitHolds', 'countKeywordPages',
  'countOpenLoopsByCounterpartyEmail', 'countPagesBy',
  'countStaleChunks', 'countStaleFrontmatterKeyPages', 'countStalePagesForExtraction',
  'countStaleTakes',
  'countUnconsolidatedFacts', 'dailyDecideSpend',
  'decideConflictNoEntityCounts', 'decideSlotUsage', 'discoverOntologyDimensions', 'findAnomalies', 'findByTitleFuzzy',
  'findCandidateDuplicates', 'findDuplicatePage', 'findDuplicatePages',
  'findOntologyConflicts', 'findOrphanPages', 'findPages', 'findTrajectory', 'generatedPagesIn', 'getAdjacencyBoosts', 'getAllConfig',
  'getAllSlugs', 'getBacklinkCounts', 'getBacklinks', 'getCalibrationCurve', 'getCalleesOf', 'getCallersOf',
  'getChunkPage', 'getChunkWindows', 'getChunks', 'getChunksWithEmbeddings', 'getConfig', 'getConfigValues', 'getContentFlagsByPageIds', 'getContradictionCacheEntry',
  'getDecideCalibration', 'getDecideProposal', 'getDecideReviewProposal', 'getDreamVerdict', 'getEdgesByChunk',
  'getEffectiveDates', 'getEmbeddingsByChunkIds', 'getFactsHealth', 'getFile',
  'getHealth', 'getIngestLog', 'getLastSeen', 'getLinks',
  'getOnThisDay', 'getOntology', 'getPage', 'getPageSealState', 'getPageTimestamps', 'getRawData', 'getRecentSalience',
  'getSalienceScores', 'getScorecard', 'getSince', 'getSource', 'getSourceStrictness', 'getStats', 'getTags',
  'getTakeEmbeddings', 'getTimeline', 'getTimelineForDate', 'getUnverifiedExtractionPageIds',
  'getVersions', 'hasCompanyBrainReceipt', 'hasCoveringFactWithdrawal', 'hasNonOwnerAccessHolder', 'hasSupersedeEdges', 'isAccessStateUnreadable', 'isFactWithdrawn', 'isFolderRestricted', 'listAccessMemberRows', 'listActiveFactsForEntity', 'listActiveSourceConfigs', 'listActiveTakesForPages', 'listAllPageRefs', 'listAllSources', 'listCapacityCounters', 'listChunklessPagesWithContent', 'listConfigKeys',
  'listCorpusSample', 'listDecideCalibrations',
  'listDecideMixedModelDecisions', 'listDecideProposalIds', 'listDecideProposals', 'listDecideProposedPairs',
  'listDecideReceiptStats', 'listDecideReplayReceipts', 'listDecideResolvedModels', 'listDecideReviewProposalIds',
  'listDecideReviewProposals', 'listDecideSpendBySlot', 'listDerivedOriginParks', 'listDueDecideReviewQueue', 'listDueDecideSweepDeferred', 'listEmbeddingStateRows', 'listEnrichCandidates', 'listEvalCandidates',
  'listEvalCaptureFailures',
  'listFactIdsBySourcePrefix', 'listFactsByEntity', 'listFactsBySession', 'listFactsKeyset', 'listFactsSince', 'listFenceCensusSources',
  'listFenceHoldRows', 'listFenceRetireCandidates', 'listFilesForPage', 'listHeldGenerationRows', 'listImportOriginDirs', 'listLinkSources', 'listLiveSlugSourceIds', 'listLocalPathSources', 'listOpenLoops', 'listOverdueHeldWrites', 'listPages', 'listPrefixSampledPages', 'listPrivateQueueHealth', 'listQueueWedgeCounts', 'listRekeyLosers',
  'listRequestsForSlugs', 'listRevivalPages', 'listSourceCheckpointRecords', 'listSourceLocalPaths',
  'listSourceRecords', 'listSourceRoutingRows', 'listStaleChunks', 'listStaleFrontmatterKeyPages', 'listStalePagesForExtraction',
  'listStaleTakes', 'listStuckActiveJobsByName', 'listSupersessions', 'listTakes', 'listUnattributedFacts', 'listWaitingByQueue', 'listWantedPages', 'livePageIdsAt', 'loadContradictionsTrend', 'lockGenerationKey', 'lockRegisteredSourceIds', 'lockSourceForUpdate', 'nextLivePageAfter', 'ownsSchemaTables', 'pageCollapseFacts',
  'pagesLinkingTo', 'readAdmittedWriteRequests', 'readBeliefTombstones', 'readCallerPageAccess', 'readCurrentWriteTrust', 'readDatabaseClock', 'readDecideState', 'readEmbeddingStateCounts', 'readEntityOpenLoops', 'readFactActivity', 'readFactPreimages', 'readFieldUsageSamples',
  'readGenerationRestored', 'readGitHoldCodeCountRows', 'readGitHoldListingRows', 'readGitHoldRecords',
  'readGitHoldReportInputs', 'readGitHoldRetryRequest', 'readGitHoldRow', 'readGitImageHoldCountRows',
  'readGuestSourceRow',
  'readIgnoredPrivacyLabelPages',
  'readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows', 'readLatestVersionId', 'readLegacyClaimFingerprints', 'readLiveGenerationRow', 'readLivePageFrontmatter', 'readLiveSyncPassRows',
  'readLocalWriterRow', 'readManagedModeRows', 'readManifest', 'readOldestWaitingAge',
  'readOpCheckpointRecord', 'readOpCheckpointRecords', 'readOpenPassWork', 'readPageHiddenFromCaller',
  'readPageSizeRows', 'readPageSnapshot', 'readPageSnapshotsBatch', 'readPageTwinCandidates', 'readPageTwinMeta',
  'readPageWorldVisible', 'readPersistenceBrainId', 'readPrivateOnlySlugs', 'readProposalReviewRates', 'readQueueDivergence', 'readQueueHealthSignals', 'readReceiptBudget',
  'readRequestIndexStates', 'readRetrievalEvent', 'readSegmentDerivations', 'readSegmentTexts', 'readSourceIncarnation', 'readSourceRow',
  'readSyncAdmissionEffects', 'readSyncAdmissionSettingRow', 'readSyncConversionRows', 'readSyncPassRow', 'readTransactionSettings', 'readWedgeSignals', 'readWriterAdminState', 'relationalChainHop', 'relationalFanout', 'resolveAliases',
  'resolveChainAnchorRows', 'resolveSlugWithAlias', 'resolveSlugWithAliasDetailed',
  'resolveSlugs', 'resolveSlugsByPaths', 'sampleDefaultHashTwinSlugs', 'sampleImportedDirSlugs', 'scanExactBatch', 'searchKeyword', 'searchKeywordChunks', 'searchKeywordPages',
  'searchTakes', 'searchTakesVector', 'searchTitles', 'searchVector', 'slugsEndingIn', 'sumStaleChunkChars', 'supersedingPageSlugs', 'traverseGraph', 'traversePaths', 'traversePathsDetailed', 'hasSharedSkillPack',
]);


/** Served members that write: they wait while a transaction holds the writer. */
export const WRITE_MEMBERS: ReadonlySet<string> = new Set([ 'acquireCycleLock', 'addCodeEdges', 'addLink', 'addLinksBatch',
  'addPageTagsById', 'addSynthesisEvidence', 'addTag',
  'addTakesBatch', 'addTimelineEntriesBatch', 'addTimelineEntry',
  'adjustGitHoldSummary', 'allocateBodyOccurrenceIds', 'applyDecideReviewQueue',
  'applyDecideSweepDeferred', 'applyTransactionSettings', 'claimHousekeepingTurn', 'clearOntologySlots', 'clearTieHeldGenerationRows', 'closeOpenLoop', 'completeHousekeepingTurn', 'consolidateFact', 'createSegmentedPageShell',
  'createVersion', 'deleteChunks', 'deleteCodeEdgesForChunks', 'deleteDecideState', 'deleteEvalCandidatesBefore', 'deleteFactsForPage',
  'deleteGitHoldRow', 'deletePage',
  'deletePages', 'deleteRekeyLosers', 'ensureDecideState', 'expireFact', 'expireFactAtDate', 'expireFactRows',
  'expireFactSuperseded', 'flipBodyGeneration', 'gitDurabilityStore', 'holdPageEmbedding', 'initSchema',
  'insertDecideCalibration', 'insertDecideProposal', 'insertDecideReceipts', 'insertDecideReviewProposal',
  'insertDecideSpend', 'insertFact',
  'insertFacts',
  'insertLocalWriterRow',
  'insertRetrievalEvents', 'invalidateContentDriftEmbeddings', 'invalidateStaleSignatureEmbeddings', 'lockGitHoldSummary', 'logEvalCandidate', 'logEvalCaptureFailure', 'logIngest', 'markPagesAttendanceBlocked', 'markPagesExtractedBatch', 'markSourceSynced', 'mergeOntologyFact', 'migrateFactsToCanonical', 'moveFactWithdrawalSubject', 'openBodyStaging',
  'pruneDecideReceipts', 'pruneFrontmatterTags', 'purgeDeletedPages',
  'purgeStaleAppliedCaptures',
  'putContradictionCacheEntry', 'putDreamVerdict', 'putPage', 'putRawData', 'recordRenameAlias', 'recordSyncConversion', 'refreshCycleLock', 'refreshPageBody', 'releaseCycleLock', 'releaseTerminalBytes', 'removeLink', 'removeLinksByPagesAndSource', 'removeTag', 'replaceDerivedAliases',
  'replaceDerivedLinks', 'replaceDerivedLinksBatch', 'replaceGitHoldRow', 'replaceWantedLinkRows', 'repointSupersededToKept', 'requestGitHoldRetry', 'resolveTake', 'restoreFactPreimage', 'restorePage', 'retireSegmentDerivations', 'revertToVersion', 'rewriteLinks', 'sealChunks', 'sealSegmentedPage', 'setBodyStagingState',
  'setChunkerVersion', 'setConfig', 'setDecideCalibrationRetired', 'setEmotionalWeightBatch',
  'setLocalStatementTimeout', 'setPageAliases', 'setPageEmbeddingSignature', 'setWriteContext', 'softDeletePage', 'softDeletePages', 'stageManifestRows',
  'stageSegmentChunks', 'stageSegmentTexts', 'stampEffectClaim',
  'stampVersionChangeReason',
  'storeDecideQualification', 'stripStaleFrontmatterKeys',
  'supersedeTake', 'sweepContradictionCache', 'sweepDreamVerdicts',
  'transitionDecideProposal', 'transitionDecideReviewProposal', 'unsetConfig', 'updatePageContextualRetrievalState', 'updateSlug', 'updateSourceConfig', 'updateTake', 'updateTakeEmbeddings', 'upsertChunks', 'upsertDecideState', 'upsertEventProjection', 'upsertFile',
  'upsertOpenLoop', 'upsertSegmentDerivations', 'writeContradictionsRun', 'writeGitHoldRow', 'writeOpCheckpointRecords', 'writeSyncAdmissionStamp',
  'writeSyncPassRow', 'groupPublishStore', 'runSyncStatement',
]);

/** True when `member` only reads and so never waits for the writer. A member in neither set counts as a write. */
export function isReadMember(member: string): boolean {
  return READ_MEMBERS.has(member) && !WRITE_MEMBERS.has(member);
}
