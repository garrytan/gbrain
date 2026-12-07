/**
 * Plan D9 — BrainEngine surface-coverage sweep (mechanical, shrink-only).
 *
 * Three layers, all runtime-enumerated (no TypeScript type machinery):
 *
 *  1. INTERFACE_METHODS is the checked-in literal list of every method on the
 *     `BrainEngine` interface (src/core/engine.ts). It is asserted BOTH ways
 *     against `Object.getOwnPropertyNames(PGLiteEngine.prototype)`: every
 *     listed method must exist on the prototype, and every non-private
 *     prototype member must be classified (interface method or pinned
 *     internal helper). A new engine method therefore forces a visible,
 *     reviewable edit to one of these lists.
 *
 *  2. The UNCALLED allowlist is SHRINK-ONLY. At runtime the test scans every
 *     other file under test/ for a reference to each interface method
 *     (`.name(`, `.name!(`, `.name?.(` call sites, or `name:` stub-property
 *     definitions — the same loose-but-mechanical match a coverage grep
 *     uses; a bare mention in a comment does not count). The set of
 *     methods with ZERO references outside this file must equal UNCALLED
 *     exactly:
 *       - a NEW method with no test anywhere fails ("never-called methods
 *         can't ship") until it either gets a real test or is explicitly
 *         allowlisted + smoked here;
 *       - when real coverage lands elsewhere for an UNCALLED entry, this
 *         test fails until the entry is REMOVED (shrink-only, mechanized).
 *
 *  3. Every UNCALLED entry is smoked ONCE below against a seeded PGLite
 *     engine with a real-shape assertion (not bare no-throw). The SMOKES
 *     map's keys are asserted equal to UNCALLED so an allowlisted method
 *     can't skip its smoke.
 *
 * Known softness (accepted): the corpus scan can false-positive on a
 * `name:` object key that isn't an engine stub. That errs toward "covered"
 * (a stale UNCALLED entry), which the shrink-only equality then flags.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';

const DIM = 1536;

/**
 * Every method declared on the BrainEngine interface (src/core/engine.ts),
 * in declaration order. `kind` (a readonly data property, not a prototype
 * method) is asserted separately on the instance in the smoke block.
 */
const INTERFACE_METHODS: readonly string[] = [
  // Cycle-lock leases
  'acquireCycleLock', 'refreshCycleLock', 'releaseCycleLock', 'readCycleLocks', 'deleteCycleLock', 'deleteCycleLockIfStale', 'takePageEmbeddingLease', 'renewPageEmbeddingLease', 'releasePageEmbeddingLease',
  // Minion queue: health reads (engine-sql/jobs-health.ts)
  'readQueueHealthSignals', 'listWaitingByQueue', 'readQueueDivergence', 'listQueueWedgeCounts', 'listPrivateQueueHealth',
  'readWedgeSignals', 'readOldestWaitingAge', 'listStuckActiveJobsByName', 'readLinkedMember',
  // oauth_clients rows (engine-sql/oauth-clients.ts)
  'readOauthClient', 'planFactPurgeTakes',
  'readLivePageIdBySlug', 'findTakeId',
  // decide family, group B: calibration profiles
  'getLatestCalibrationProfile', 'insertCalibrationProfile', 'purgeCalibrationProfilesByWave',
  
  // Lifecycle
  'connect', 'disconnect', 'reconnect', 'initSchema', 'transaction', 'transactionDirect', 'registerBeforeDisconnect', 'withReservedConnection',
  // Pages CRUD
  'getPage', 'readPageSnapshot', 'readPageSnapshotsBatch', 'lockPageKeys', 'putPage', 'findDuplicatePage', 'findDuplicatePages', 'deletePage', 'deletePages', 'resolveSlugsByPaths',
  'softDeletePage', 'softDeletePages', 'restorePage', 'purgeDeletedPages', 'listPages', 'findPages', 'listKnownNames', 'countPagesBy', 'resolveSlugs', 'getAllSlugs',
  'listAllPageRefs', 'listEntityKeyRows', 'listIdentityDecisions', 'listRestrictedIdentityMembers', 'applyIdentityDecisions', 'listAllSources', 'listSourceLocalPaths', 'listLocalPathSources', 'listImportOriginDirs', 'sampleImportedDirSlugs', 'sampleDefaultHashTwinSlugs', 'listActiveSourceConfigs', 'listSourceRoutingRows', 'countDefaultSourceSplit', 'updateSourceConfig', 'getSource', 'readSourceRow', 'lockSourceRow', 'insertSource', 'listPrefixSampledPages', 'listCorpusSample', 'markSourceSynced', 'resolveChainAnchorRows', 'listLiveSlugSourceIds',
  'lockSourceForUpdate', 'readOwnerOnlySourcesPresent', 'readOwnerOnlySourceConfig', 'readPageSizeRows', 'holdPageEmbedding',
  'advanceSyncCheckpoint',
  // Hybrid search reads (engine-sql/search-reads.ts) and the onboarding signal count (engine-sql/health.ts)
  'cosinesByChunkIds', 'hasSupersedeEdges', 'supersedingPageSlugs', 'aliasCanonicalRefs', 'pageCollapseFacts', 'slugsEndingIn',
  'generatedPagesIn', 'livePageIdsAt', 'pagesLinkingTo', 'readPageTwinCandidates', 'readPageTwinMeta', 'countOnboardSignal',
  'readLinkContextMatches', 'readLinkContextOriginPages',
  'countSearchVectorRows', 'hasUnsealedPages',
  // CLI reads (engine-sql/cli-reads-ops.ts; covered by test/engine-parity/cli-reads-ops.test.ts)
  'scanExactBatch', 'nextLivePageAfter',
  'listUnattributedFacts', 'listWantedPages', 'listHeldFenceCells', 'readFenceOverlayRows',
  // Op checkpoints, health memo clock, synopsis sources (engine-sql/write-misc.ts; covered by test/engine-parity/write-misc.test.ts)
  'readOpCheckpointKeys', 'deleteOpCheckpoint',
  'readOpCheckpointRecord',
  'readOpCheckpointRecords', 'writeOpCheckpointRecords',
  'readAdmittedWriteRequests', 'writeSyncAdmissionStamp', 'readSyncAdmissionEffects',
  // Git sync hold writes (engine-sql/git-holds.ts; covered by test/engine-parity/git-holds.test.ts)
  'requestGitHoldRetry',
  'readHealthMemoClock', 'listSynopsisSourceIds',
  // CLI export and segmented-body reads (engine-sql/export-reads.ts; covered by test/engine-parity/cli-reads-export.test.ts)
  'listExportPageKeys', 'readExportWithdrawalLedgerBytes', 'listExportWithdrawals', 'readExportPageRows', 'normalizeFenceLines', 'readSegmentedPageHead',
  'readBodyManifestRows', 'readBodyManifestMeta', 'readBodyManifestOutline', 'listForcedCutSeqs', 'readSegmentedVersionBodyBytes',
  'listAccessPolicySourceIds', 'setLocalStatementTimeout',
  // Retrieval reflex and brief reads (engine-sql/reflex-reads.ts; covered by test/engine-parity/retrieval-reflex.test.ts)
  'readReflexLiveKeys', 'readReflexPages',
  // CLI import and extract reads (engine-sql/cli-reads-import.ts; covered by test/engine-parity/cli-reads-import.test.ts)
  'listSourceRecords', 'readSourceIncarnation', 'hasCompanyBrainReceipt', 'readGuestSourceRow', 'listGuestSourceIds', 'readPageTrustRows', 'readRowTrustRows', 'readDatabaseClock',
  // Wanted-link writes (engine-sql/wanted-links.ts; covered by test/engine-parity/wanted-links.test.ts)
  'lockRegisteredSourceIds', 'replaceWantedLinkRows',
  // Doctor persistence reads (engine-sql/doctor-persistence.ts; covered by test/engine-parity/doctor-persistence.test.ts)
  'listCapacityCounters', 'readRequestIndexStates',
  
  
  
  
  
  'listDecideReceiptStats',
  // Doctor checkpoint reads (engine-sql/doctor-checkpoints.ts; covered by test/engine-parity/doctor-checkpoints.test.ts)
  'listFenceCandidateRecords', 'listDerivedOriginParks', 'readSyncAdmissionSettingRow',
  // Doctor fence census reads (engine-sql/fence-census.ts; covered by test/engine-parity/doctor-fence-census.test.ts)
  'listFenceCensusSources', 'readFencePassHorizon', 'listFenceCensusPagesById', 'listFenceCensusPagesUpdated', 'listLiveFencePageIds', 'readFenceScanRecord', 'writeFenceScanRecord', 'upsertFenceCandidatePart', 'clearFenceCandidateParts', 'readFenceTrendRecords',
  'listActiveFactsForEntity', 'readFactSubject', 'readLiveStoredBody',
  'countFactFingerprintLeftovers', 'loadPurgeTarget', 'planFactPurgeIds', 'insertFactPurge', 'upsertPagePurges', 'listPageGitEffectsForStrip',
  'listDerivedRows', 'listPageChangeReasons', 'listRequestsRecordingReasons', 'listSegmentedPageBodies', 'listSegmentedVersionBodies', 'setPurgeProbeTimeout',
  'probePurgeDerivations', 'listBeliefEventsForPurgeProbe', 'listFactContextsForPurgeProbe', 'listPageSourcePathsForPurge',
  'listNearestFactsForPurge', 'countLegacyDerivedPages', 'vacuumPurgedTables', 'listPageProseHits', 'readPurgeReceiptSourcePath',
  'countPagePurgeTombstones', 'readDeletePageRequest', 'listPurgeEffects', 'countPurgeFingerprintResidue',
  'listStagingPartEdges', 'listStagingsHoldingClaim', 'purgeSubjectPageLive', 'listPurgePagesById', 'countPurgeVersionsCarryingClaim',
  'countPurgeReviewRows', 'listPurgeStreamSlugs', 'findPurgeBlockedPublication', 'listPagesForPurgeRewrite', 'updatePageBodyForPurge',
  'setPurgeVersionBody', 'listPurgeVersionBodies', 'redactVersionChangeReasons', 'listSegmentedVersionsForPurge', 'abortPurgedStagings', 'deletePurgedStagingParts',
  'deletePageViewDigests', 'deleteUnreferencedPurgedTexts', 'listPurgeMatchCandidates', 'lockPurgeSource', 'insertHoldingPagePurges',
  'insertTakePurge', 'deletePurgedTakes', 'deletePurgeReviewQueue', 'deletePurgeReviewProposals', 'deletePurgeDecideProposals',
  'deletePurgeTrustProposals', 'deletePurgeOpenLoops', 'deletePurgeWriteGateHolds', 'deletePurgeWriteGateReceipts', 'deletePurgeTakeProposals',
  'blankPurgeCoreEditNotices', 'deletePurgedFacts', 'deletePurgedChunks', 'listPurgedPageRevisions', 'insertPurgeEffects',
  // Fact purge plan, dry run and --match reads (engine-sql/facts-purge-plan.ts; covered by test/engine-parity/purge-plan.test.ts)
  'listRequestsCarryingClaim', 'listRequestsHoldingStagings', 'countPurgeProbe', 'listPurgeProbeItems', 'listLivePageTitles', 'computeFactFingerprints', 'listFactProvenance', 'expireDerivedFacts', 'deactivateDerivedTakes', 'softDeleteDerivedPages', 'markNeedsRederive', 'expireFactSuperseded', 'expireFactAtDate', 'readFactActivity', 'listSlotRows',
  // Trust tier reads (engine-sql/trust-tier-reads.ts; covered by test/engine-parity/trust-tier-reads.test.ts)
  'listCorePageRows', 'listPendingCoreEditNotices', 'listTrustScanRows', 'countUnscannedTrustRows', 'readBeliefHistoryRows', 'listVisibleBeliefLifetimes',
  'listVersionTrustTiers', 'listVersionReasonWriters', 'listPageRefsByIds', 'listPageTrustTiersByKey', 'lockLivePagesByKey', 'listValidTimeIdentities', 'pickValidTimeEdition', 'listAmendmentsNotApplied',
  'readPageVersionEdition', 'readCursorEdition', 'pageAwaitsRederive',
  'readTrustScanCursor', 'writeTrustScanCursor', 'listClaimPendingSourceIds', 'readTrustScanCeilings',
  // Memory mutation reads (engine-sql/memory-mutation-reads.ts; covered by test/engine-parity/memory-mutation-reads.test.ts)
  'readSourceWriteRow',
  // Withdrawal discovery reads (engine-sql/withdrawal-discovery.ts; covered by test/engine-parity/withdrawal-discovery-reads.test.ts)
  'readWithdrawalDiscovery',
  // Withdrawal page statements (engine-sql/withdrawal-pages.ts; covered by test/engine-parity/withdrawal-forget.test.ts)
  'listSegmentedPages', 'invalidateWithdrawnPages',
  // Withdrawal fence check (engine-sql/withdrawal-fence.ts; covered by test/engine-parity/withdrawal-fence.test.ts)
  'hasWithdrawnFenceClaim',
  // Derivation trust (engine-sql/derivation-trust.ts; covered by test/engine-parity/generation-write-parity.test.ts)
  // Timeline site reads (engine-sql/timeline-reads.ts)
  'sampleEffectiveDates', 'sampleEffectiveDateSources', 'readMaxTimelineEntryId', 'listStoredTimelineRowsOrdered',
  'deleteTimelineRows', 'storedTimelineRowsByPageIds', 'countSegmentedTimelinePages', 'countTimelineCommentMarkupRows',
  'listTimelineOrphanPages',
  // schema detect --fields page samples (engine-sql/field-usage.ts; covered by test/engine-parity/field-usage.test.ts)
  'readFieldUsageSamples', 'resolveCaseSensitiveAliases', 'readPageTitle', 'readPageAliasRows', 'readEntityAliasRows', 'listSlugAliases',
  // Import writes (engine-sql/chunks.ts, tags.ts, pages.ts)
  'deleteChunksExcept', 'setChunkerVersion', 'writeTextProjectionSeal', 'moveChunkIndexes', 'getChunkReuseRows', 'pruneFrontmatterTags',
  'addPageTagsById', 'replaceDerivedAliases', 'getPageSealState', 'refreshPageOrigin',
  // Page write guards (engine-sql/write-guards.ts).
  'readPageOrigin', 'listRevivalPages', 'sealImportedPage',
  'readPageIndexingState', 'hasSegmentStorage',
  // Page visibility guards of a remote page write (engine-sql/page-visibility.ts).
  'readPageHiddenFromCaller', 'readPageWorldVisible', 'readCallerPageAccess', 'readWriteVisibilityProbe', 'readWriterSlugFence',
  // The remote links effect and a finished batch's re-arm (engine-sql/remote-links.ts).
  'setEffectTransactionLimits', 'readOwnedLinks', 'deleteOwnedLinks', 'readLinkTargetPages', 'rearmLinksEffects',
  // The large-page write guard's stored body size read (engine-sql/large-page.ts).
  'readStoredBodyBytes',
  'readPageBodySizes',
  // The source purge epoch read (engine-sql/sync-reason-reads.ts) and the job principal read (engine-sql/access-control.ts).
  'readSourcePurgeEpoch',
  // The fence guard's reads of a page's fact rows (engine-sql/facts.ts, engine-sql/trust-fence.ts).
  'listFenceRetireCandidates',
  // The fact rows adapter's before-state read and restore (engine-sql/facts.ts) and its consolidation ledger reads
  // (engine-sql/derived-generations.ts).
  'readFactPreimages', 'restoreFactPreimage', 'listFactIdsBySourcePrefix', 'expireFactRows', 'readGenerationRestored', 'clearTieHeldGenerationRows',
  // The trust decision queue (engine-sql/trust-proposals.ts).
  'insertTrustProposal', 'getTrustProposal', 'listTrustProposals',
  // The connect gate's persistence reads (engine-sql/connect-gate.ts).
  'hasPersistenceTable', 'listManagedRootBindings',
  // Group A (decide store)
  'readDecideState', 'upsertDecideState', 'deleteDecideState', 'ensureDecideState',
  'insertDecideSpend', 'dailyDecideSpend', 'listDecideSpendBySlot',
  'insertDecideReceipts', 'pruneDecideReceipts', 'decideSlotUsage', 'decideConflictNoEntityCounts',
  'listDecideReplayReceipts', 'listDecideResolvedModels', 'listDecideMixedModelDecisions',
  'insertDecideCalibration', 'storeDecideQualification', 'listDecideCalibrations', 'getDecideCalibration', 'setDecideCalibrationRetired',
  // Search
  'searchKeyword', 'countKeywordPages', 'searchKeywordPages', 'searchTitles', 'searchVector', 'getEmbeddingsByChunkIds',
  // Chunks
  'upsertChunks', 'sealChunks', 'getChunks', 'getChunkPage', 'getChunkWindows', 'countStaleChunks', 'sumStaleChunkChars', 'setPageEmbeddingSignature',
  'invalidateStaleSignatureEmbeddings', 'invalidateContentDriftEmbeddings', 'listStaleChunks',
  // The page embedding ledger (engine-sql/page-embedding-budget.ts).
  'readPageEmbeddingBudget', 'recordPageEmbeddingHold', 'openPageEmbeddingHold', 'reservePageEmbedding', 'settlePageEmbeddingReservation',
  // The embedding effect's install path (engine-sql/embedding-install.ts).
  'readEmbeddingCompletion', 'lockEffectClaimRow', 'lockEmbeddingSwitch', 'installChunkEmbeddings',
  'countChunklessPagesWithContent', 'listChunklessPagesWithContent', 'readEmbeddingStateCounts', 'listEmbeddingStateRows', 'deleteChunks',
  // Extraction watermark
  'countStalePagesForExtraction', 'listStalePagesForExtraction', 'markPagesExtractedBatch', 'markPagesAttendanceBlocked',
  // #6454 stale reserved frontmatter keys
  'countStaleFrontmatterKeyPages', 'listStaleFrontmatterKeyPages', 'stripStaleFrontmatterKeys',
  // Links + graph
  'addLink', 'addLinksBatch', 'replaceDerivedLinks', 'replaceDerivedLinksBatch', 'removeLink', 'getLinks', 'getBacklinks', 'listLinkSources',
  'findByTitleFuzzy', 'traverseGraph', 'traversePaths', 'traversePathsDetailed', 'relationalFanout', 'relationalChainHop', 'getBacklinkCounts',
  'getAdjacencyBoosts', 'getContentFlagsByPageIds', 'getUnverifiedExtractionPageIds',
  'getPageTimestamps', 'getEffectiveDates', 'getSalienceScores', 'findOrphanPages',
  // Tags
  'addTag', 'removeTag', 'getTags',
  // Timeline + chronicle
  'addTimelineEntry', 'addTimelineEntriesBatch', 'getTimeline', 'getTimelineForDate', 'getSince',
  'getOnThisDay', 'getLastSeen', 'upsertEventProjection', 'removeTimelineRows', 'updateTimelineDetails',
  // Ontology
  'mergeOntologyFact', 'getOntology', 'discoverOntologyDimensions', 'findOntologyConflicts',
  // Raw data + files
  'putRawData', 'getRawData', 'upsertFile', 'getFile', 'listFilesForPage', 'listFiles',
  'listLiveChunksByIds', 'listLiveTakesByIds',
  // Takes
  'addTakesBatch', 'listTakes', 'searchTakes', 'searchTakesVector', 'getTakeEmbeddings',
  'countStaleTakes', 'listStaleTakes', 'updateTake', 'supersedeTake', 'resolveTake',
  'getScorecard', 'getCalibrationCurve', 'addSynthesisEvidence', 'matchTakeRows', 'deleteTakeRows',
  // Dream verdicts (sweepDreamVerdicts: wave-k #4069 TTL housekeeping,
  // covered by test/dream-verdict-cache-ttl.test.ts)
  'getDreamVerdict', 'putDreamVerdict', 'sweepDreamVerdicts',
  // Contradiction probe
  'listActiveTakesForPages', 'writeContradictionsRun', 'loadContradictionsTrend',
  'getContradictionCacheEntry', 'putContradictionCacheEntry', 'sweepContradictionCache',
  // Facts (hot memory)
  'insertFact', 'insertFacts', 'deleteFactsForPage', 'expireFact', 'listFactsByEntity',
  'listFactsSince', 'listFactsKeyset', 'listFactsBySession', 'listSupersessions', 'countUnconsolidatedFacts',
  'findCandidateDuplicates', 'consolidateFact', 'findTrajectory', 'getFactsHealth',
  // Versions
  'createVersion', 'getVersions', 'revertToVersion', 'readLatestVersionId', 'stampVersionChangeReason',
  // Stats + health + ingest log
  'getStats', 'getHealth', 'logIngest', 'getIngestLog',
  // Sync + aliases + narrow updates
  'updateSlug', 'rewriteLinks', 'resolveSlugWithAlias', 'resolveSlugWithAliasDetailed', 'resolveAliases', 'setPageAliases',
  'refreshPageBody', 'updatePageContextualRetrievalState', 'migrateFactsToCanonical',
  // Config + migration + raw SQL
  'getConfig', 'setConfig', 'unsetConfig', 'listConfigKeys', 'runMigration',
  'getChunksWithEmbeddings', 'executeRaw', 'executeRawDirect', 'keywordBoundedRead',
  // v0.46.28-34 master waves (classified at the test-gap-wave merge):
  // #3980 bulk config read, #3776 takes-embedding update, #3674 scoped
  // link removal.
  'getAllConfig', 'getConfigValues', 'readManagedModeRows', 'getSourceStrictness', 'readPersistenceBrainId', 'declarePersistence', 'requireSynchronousCommit', 'readLocalWriterRow', 'listLocalWriters', 'insertLocalWriterRow', 'readTransactionSettings', 'applyTransactionSettings', 'readCurrentWriteTrust', 'setWriteContext', 'beginSnapshotRead', 'readLedgerSource', 'isFolderRestricted', 'listCoveredSources', 'readMayActFor', 'readAudiencePrincipals', 'readAccessMembers', 'readLiveMember', 'readJournalLimitRows', 'listFenceHoldRows', 'readWriteRequest', 'readWriteRequestById', 'readWriteRequestProgress', 'countOutstandingBySource', 'ownsSchemaTables', 'readCounterRows', 'readAdmissionRate', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim', 'lockWriteRequest', 'completeWriteRow', 'lockWriteRequestsById', 'compactTerminalIntent', 'insertPublicationEffects', 'insertWithdrawalEffects', 'storeSegmentDerivationsIfLive', 'readIgnoredPrivacyLabelPages', 'updateTakeEmbeddings', 'removeLinksByPagesAndSource',
    'readWorktreeAdmission', 'completeSyncedRefresh', 'hasDeferralRoom', 'readRefreshTiming', 'countHeldBehindImport', 'readStoredConfigValue',
  'readOAuthClientWriteGrant', 'readAccessTokenWriteGrant', 'shareLockWriteCredential',
  'readFolderAccess', 'cancelWriteRow', 'listWriteRequestRows', 'readGitHoldRecords', 'readGitHoldRetryRequest', 'readGitHoldReportInputs', 'lockGitHoldSummary', 'adjustGitHoldSummary', 'readGitHoldRow', 'writeGitHoldRow', 'replaceGitHoldRow', 'deleteGitHoldRow', 'countGitHolds', 'readGitHoldListingRows', 'readGitHoldCodeCountRows', 'readGitImageHoldCountRows', 'readSyncConversionRows', 'recordSyncConversion', 'readSyncPassRow', 'readLiveSyncPassRows', 'writeSyncPassRow', 'readWriteWatermarkRow', 'readSourceCheckoutRoot', 'readUnembeddedPageSummary', 'lockGenerationKey', 'readLiveGenerationRow', 'listHeldGenerationRows',
  'revokeLocalWriterRow', 'listAccessTokens',
  'readScopeSourceConfigs',
  // The write journal's claim upkeep, admission reads and housekeeping (engine-sql/persistence-claims.ts, persistence-housekeeping.ts).
  'readSourceMembership', 'findTopologyChanges', 'readTopologyChangeDigest', 'renewWriteClaim', 'releaseUnpublishedClaim', 'expireStaleWriteClaims', 'hasClaimableWrite', 'selectClaimableWrite', 'listHostConsumerRows', 'stampWorktreeHeartbeats', 'readTopologyChange', 'insertTopologyChange', 'claimHousekeepingTurn',
  'completeHousekeepingTurn', 'readReceiptBudget', 'listCompactableReceipts', 'listWriteRequestsByRequestIds', 'readCapacityForecastInputs', 'listPendingSegmentedProjections', 'selectProjectionWindowJobs', 'deleteProjectionJob', 'readChunkKeepState', 'clearUnkeptChunkVectors',
  'setProjectionChunkerVersion', 'hasDrainableProjectionJob', 'readChunkRowsFingerprint', 'deleteUnkeptChunks',
  'listStaleChunkVectors', 'clearChunkVectors', 'readProjectionHead', 'isDeferredReplacementHeld',
  'renewDeferredReplacementClaim', 'releaseDeferredReplacementClaim', 'countPendingTextChunks',
  'queuePageProjectionJob',
  'readWriteRequestsByRequestIds', 'insertWriteRequestGroup', 'readOwnerHostBinding', 'selectClaimableLaneHead', 'stampLaneHeadClaim', 'reclaimReleasedWrite', 'chargeTransientInterruption', 'listTopologyRecoveries', 'readSegmentedGateEvidence', 'readNotifierStatusRows', 'hasNotifierCoverage',
  'readLivePageFrontmatter', 'readPrivateOnlySlugs', 'readRequestEffects',
  // The batch 9 segmented-mirror statements (engine-sql/segmented-mirror-effects.ts; test/engine-parity/segmented-mirror-effects.test.ts)
  'insertRemirrorEffects', 'readRemirrorEffects',
  // The batch 9 fence repair bookkeeping (engine-sql/fence-repair-records.ts; test/engine-parity/repair-fence-records.test.ts)
  'listSourceCheckpointRecords', 'insertOpCheckpointIfAbsent', 'upsertFenceTrendRunRecord',
  // The write owner's housekeeping scans (engine-sql/persistence-owner-scans.ts).
  'listOverdueHeldWrites', 'listOwnerRecoveryHeads', 'listSourceLastCommits',
  // The effect worker's claim, settle and gate statements (engine-sql/persistence-effect-worker.ts).
  'stampEffectClaim', 'renewEffectClaim', 'completeEffectRow', 'failEffectRow', 'lockEffectGuard', 'probeIdleWork',
  // The page-write reads and upkeep that belong to no other domain (engine-sql/write-misc.ts).
  'readSourceState', 'readAdmissionSource', 'sharedSkillPackTablePresent', 'listSharedSkillPackRoots', 'hasSharedSkillPack', 'getWorktreeBinding', 'hasExtractedEvents', 'listActiveAccessMembers', 'hasLabelledOnlyMember', 'hasNonOwnerAccessHolder', 'expireMemoryProposals', 'listAwaitingMemoryProposals', 'purgeMemoryProposals', 'attachSourcePath', 'readMemoryProposal', 'readPendingProposalSummary', 'listMemoryProposalRows', 'listOwnerProposalRows',
  'worktreeClaimStore', 'readWriterAdminState', 'writerAdminStore',
  'readWorktreeManifest', 'writerReleaseStore', 'addPersistenceCounters', 'publicationJournalStore', 'gitDurabilityStore', 'topologyStore', 'groupPublishStore', 'runSyncStatement', 'persistenceUpkeepStore', 'readIncompleteSyncReceipt', 'readOpenPassWork', 'readIncompleteSyncReceiptRows', 'listRequestsForSlugs', 'readJournalCeiling', 'sweepJournalChunk', 'readEffectBytes', 'redactWriteRequestRow', 'releaseTerminalBytes', 'deletePurgedFeedbackRows', 'deletePurgedNameStoreRows', 'clearQueryCache', 'relationExists', 'readDerivationPurgeState', 'recordDerivationPurgeRow', 'continueDerivationSweep', 'listDerivationClaimForms',
  // Code edges
  'addCodeEdges', 'deleteCodeEdgesForChunks', 'getCallersOf', 'getCalleesOf', 'getEdgesByChunk',
  'getCodeTraversalCache', 'putCodeTraversalCache', 'clearCodeTraversalCache',
  'searchKeywordChunks',
  // Eval capture
  'logEvalCandidate', 'listEvalCandidates', 'deleteEvalCandidatesBefore', 'logEvalCaptureFailure',
  'listEvalCaptureFailures',
  // Salience + anomaly + enrich
  'batchLoadEmotionalInputs', 'setEmotionalWeightBatch', 'getRecentSalience', 'listEnrichCandidates',
  'findAnomalies',
  // Wave B segmented page bodies (src/core/engine-sql/page-body.ts; covered by test/large-pages/ and test/engine-sql-page-body.test.ts)
  'allocateBodyOccurrenceIds', 'stageSegmentTexts', 'readSegmentTexts', 'stageManifestRows', 'readManifest', 'readSegmentedEmbedPage', 'stageSegmentChunks',
  'createSegmentedPageShell', 'flipBodyGeneration', 'sealSegmentedPage', 'openBodyStaging', 'setBodyStagingState', 'sweepSegments',
  // Wave B PR 4 per-segment derivation rows (same SQL module; covered by test/engine-sql-segment-derivations.test.ts and its Postgres arm)
  'readSegmentDerivations', 'upsertSegmentDerivations', 'retireSegmentDerivations', 'deleteRewrittenSegmentDerivations',
  // Belief ledger writes (engine-sql/belief-ledger.ts)
  'readLegacyClaimFingerprints',
  'readBeliefTombstones', 'readBeliefRedactions', 'insertBeliefEvents',
  'markBeliefCommits', 'readOpenBeliefLifetimes', 'endBeliefLifetime',
  // Belief ledger state reads (engine-sql/belief-state.ts)
  'readBeliefStateRows', 'readBeliefFactsById',
  // The belief side of a purge (engine-sql/belief-purge.ts)
  'bumpSourcePurgeEpoch', 'hasBeliefEvents', 'registerPurgeRedaction', 'releasePurgeRedactionsForField',
  // The belief-ledger half of a purge (engine-sql/belief-purge-ledger.ts)
  'listDerivedStreamSlugs', 'listMissingPreimages', 'redactPurgedBeliefKeys', 'listBeliefCarrierEvents', 'readBeliefEventValue', 'rewriteBeliefEventFields', 'rechainBeliefPriorHash', 'listBeliefQuotingRows', 'listPageBeliefLifetimes', 'listPagePurgeLiveClaims', 'listPageVersionFenceBodies', 'listLifetimeClaimEvents', 'listPurgeCarrierVersions', 'listKnownBeliefSubjectKeys',
  // Trust: the fact withdrawal ledger (engine-sql/trust-withdrawals.ts)
  'hasCoveringFactWithdrawal', 'insertFactWithdrawal', 'isFactPurged', 'readSourcePurgeFlags', 'listPurgedTakeRows',
  // Trust: the write gate's receipts and holds (engine-sql/trust-write-gate.ts)
  'upsertWriteGateReceipt', 'upsertPageWriteGateReceipt', 'listWriteGateReceiptsFor', 'upsertWriteGateHold', 'listWriteGateHoldRows', 'getWriteGateHoldRow',
  // Open loops (engine-sql/open-loops.ts)
  'upsertOpenLoop', 'listOpenLoops', 'closeOpenLoop', 'countOpenLoopsByCounterpartyEmail',
  // Group C: decide proposals and review proposals (engine-sql/decide-proposals.ts; pinned by test/engine-parity/decide-proposals.test.ts)
  'insertDecideProposal', 'getDecideProposal', 'listDecideProposalIds', 'listDecideProposals', 'transitionDecideProposal',
  'listDecideProposedPairs', 'insertDecideReviewProposal', 'listDecideReviewProposals', 'getDecideReviewProposal',
  'transitionDecideReviewProposal', 'listDecideReviewProposalIds', 'readProposalReviewRates', 'listDueDecideReviewQueue',
  'applyDecideReviewQueue', 'listDueDecideSweepDeferred', 'applyDecideSweepDeferred',
  // GST-3032 owner-only delete triggers (src/core/engine-sql/owner-only-marks.ts; covered by test/owner-only-removal-lineage.test.ts)
  'ownerOnlyMarkTriggers',
  'readEntityOpenLoops', 'purgeStaleAppliedCaptures',
];

/**
 * Non-interface prototype members that are legitimate engine internals
 * (helpers/getters shared across the peeled engine modules). Names starting
 * with `_` are treated as private implicitly and need no entry here. Adding
 * a new PUBLIC helper requires a row here — a visible review event, same as
 * a new interface method.
 */
const ENGINE_INTERNAL_HELPERS: readonly string[] = [
  'db',
  'connectForRestore',
  'applyForwardReferenceBootstrap',
  'getBulkRetryOpts',
  'batchRetry',
  'activeEmbeddingColId',
  'codeEdgesDeps',
  // refactor wave 1 C9: per-call engine-sql executor getter (EO1).
  'engineSql',
  // Cycle-lock leases: the engine-sql executor the lease statements run through (the methods themselves are in INTERFACE_METHODS).
  'cycleLockSql',
  // Write attribution reads: the unscoped engine-sql executor the attribution members run through.
  // Hybrid search reads: the unscoped engine-sql executor the search-read methods run through.
  'searchRead',
  // Graph and doctor link reads: the unscoped engine-sql executor the link-read methods run through.
  'linkRead',
  // Code, doctor, withdrawal, repair and evidence chunk reads: the unscoped engine-sql executor they run through.
  'chunkRead',
  // Timeline site reads: the unscoped engine-sql executor they run through.
  'timelineRead',
  // Alias fan-out reads: the unscoped engine-sql executor they run through.
  'aliasFanoutRead',
  // CLI reads: the executors the CLI read members run through (PGLite rawRead wraps executeRaw; cliReads is the unscoped engine-sql executor).
  'rawRead',
  'cliReads',
  // Entity reads: the PGLite executeRaw view the two timed entity reads run through.
  'untimedRead',
  // Engine graduation: PGLite close/open that keeps the kernel lock across the custody window.
  'closeRetainingLock',
  'connectWithHeldLock',
  // #9227: whether this engine holds the datastore lock; the PGLite abandoned-claim release rests on it.
  'holdsDatastoreLock',
  // The unscoped executor the write-misc members run through (engine-sql/write-misc.ts).
  'writeMiscReads',
];

/**
 * SHRINK-ONLY allowlist: interface methods with zero references anywhere in
 * test/ outside this file (verified mechanically by the corpus-scan test
 * below). Each entry is smoked once in the SMOKES block. Do NOT add an
 * entry without a smoke; REMOVE an entry as soon as real coverage lands
 * elsewhere (the scan test forces both).
 *
 * Zero-production-caller flags (deletion candidates — maintainer decision,
 * per the coverage-plan D9 spec; smoked here regardless):
 *   - getPageTimestamps: @deprecated since v0.29.1 in favor of
 *     getEffectiveDates; ZERO src/ callers outside the two engines.
 *   - getTakeEmbeddings left the list at the master merge: wave-k's #3776
 *     semantic takes retrieval gave it real callers + coverage (the ratchet
 *     shrank, as designed — its smoke below stays as a shape pin).
 *   - listPrefixSampledPages, listCorpusSample and getPageTimestamps left the
 *     list in refactor wave 1 W0: the Postgres SQL-text goldens
 *     (test/helpers/postgres-engine-sql-cases.ts) call them. Their PGLite
 *     smokes stay below, unchanged, as ex-UNCALLED shape pins.
 *   - rewriteLinks left the list when the BrainEngine parity suite
 *     (test/engine-parity/sync-aliases.test.ts) began calling it on every
 *     engine arm. Its PGLite smoke stays below as an ex-UNCALLED shape pin.
 */
const UNCALLED: readonly string[] = [
  'adjustGitHoldSummary',
  'blankPurgeCoreEditNotices',
  'clearFenceCandidateParts',
  'clearQueryCache',
  'completeSyncedRefresh',
  'computeFactFingerprints',
  'continueDerivationSweep',
  'countGitHolds',
  'countHeldBehindImport',
  'countOutstandingBySource',
  'deleteGitHoldRow',
  'deletePurgeOpenLoops',
  'deletePurgeTrustProposals',
  'deletePurgeWriteGateHolds',
  'deletePurgeWriteGateReceipts',
  'deletePurgedChunks',
  'deletePurgedFacts',
  'deletePurgedFeedbackRows',
  'deletePurgedNameStoreRows',
  'deletePurgedTakes',
  'expireFactAtDate',
  'expireFactSuperseded',
  'gitDurabilityStore',
  'groupPublishStore',
  'hasCoveringFactWithdrawal',
  'hasDeferralRoom',
  'insertOpCheckpointIfAbsent',
  'insertRemirrorEffects',
  'listActiveFactsForEntity',
  'listBeliefCarrierEvents',
  'listBeliefQuotingRows',
  'listDerivedOriginParks',
  'listDerivedStreamSlugs',
  'listFenceCandidateRecords',
  'listFenceCensusPagesById',
  'listFenceCensusPagesUpdated',
  'listFenceCensusSources',
  'listFenceRetireCandidates',
  'listHeldGenerationRows',
  'listHostConsumerRows',
  'listKnownBeliefSubjectKeys',
  'listLifetimeClaimEvents',
  'listLiveFencePageIds',
  'listLivePageTitles',
  'listLiveSlugSourceIds',
  'listMissingPreimages',
  'listPageBeliefLifetimes',
  'listPagePurgeLiveClaims',
  'listPageVersionFenceBodies',
  'listPagesForPurgeRewrite',
  'listPendingSegmentedProjections',
  'listPurgeCarrierVersions',
  'listPurgeMatchCandidates',
  'listPurgePagesById',
  'listPurgeVersionBodies',
  'listRequestsCarryingClaim',
  'listRequestsForSlugs',
  'listRevivalPages',
  'listSourceCheckpointRecords',
  'listStagingPartEdges',
  'listStagingsHoldingClaim',
  'listUnattributedFacts',
  'listWantedPages',
  'listWriteRequestsByRequestIds',
  'lockGitHoldSummary',
  'lockPurgeSource',
  'nextLivePageAfter',
  'planFactPurgeIds',
  'purgeSubjectPageLive',
  'readAdmittedWriteRequests',
  'readBeliefEventValue',
  'readBeliefRedactions',
  'readBeliefTombstones',
  'readDatabaseClock',
  'readDerivationPurgeState',
  'readEffectBytes',
  'readFactActivity',
  'readFactSubject',
  'readFencePassHorizon',
  'readFenceScanRecord',
  'readFenceTrendRecords',
  'readGitHoldCodeCountRows',
  'readGitHoldListingRows',
  'readGitHoldRecords',
  'readGitHoldReportInputs',
  'readGitHoldRetryRequest',
  'readGitHoldRow',
  'readGitImageHoldCountRows',
  'readIncompleteSyncReceipt',
  'readIncompleteSyncReceiptRows',
  'readJournalCeiling',
  'readLatestVersionId',
  'readLegacyClaimFingerprints',
  'readLiveSyncPassRows',
  'readOpCheckpointRecord',
  'readOpCheckpointRecords',
  'readRefreshTiming',
  'readRemirrorEffects',
  'readRequestIndexStates',
  'readSourceCheckoutRoot',
  'readSourceWriteRow',
  'readSyncAdmissionEffects',
  'readSyncAdmissionSettingRow',
  'readSyncConversionRows',
  'readSyncPassRow',
  'readUnembeddedPageSummary',
  'readWorktreeAdmission',
  'readWriteRequestProgress',
  'readWriteWatermarkRow',
  'rechainBeliefPriorHash',
  'recordSyncConversion',
  'redactPurgedBeliefKeys',
  'redactWriteRequestRow',
  'registerPurgeRedaction',
  'relationExists',
  'releasePurgeRedactionsForField',
  'releaseTerminalBytes',
  'replaceGitHoldRow',
  'requestGitHoldRetry',
  'resolveChainAnchorRows',
  'revokeLocalWriterRow',
  'rewriteBeliefEventFields',
  'runSyncStatement',
  'scanExactBatch',
  'selectProjectionWindowJobs',
  'setLocalStatementTimeout',
  'stampVersionChangeReason',
  'stampWorktreeHeartbeats',
  'updatePageBodyForPurge',
  'upsertFenceCandidatePart',
  'writeFenceScanRecord',
  'writeSyncAdmissionStamp',
  'writeSyncPassRow',
  'writerReleaseStore',
];

function methodNames(): string[] {
  return Object.getOwnPropertyNames(PGLiteEngine.prototype).filter((n) => n !== 'constructor');
}

describe('BrainEngine surface — mechanical enumeration (D9)', () => {
  test('every interface method exists as a function on the PGLite prototype', () => {
    const missing = INTERFACE_METHODS.filter((n) => {
      const d = Object.getOwnPropertyDescriptor(PGLiteEngine.prototype, n);
      return !d || typeof d.value !== 'function';
    });
    expect(missing).toEqual([]);
  });

  test('no unclassified public members on the prototype (new methods must be listed)', () => {
    const unclassified = methodNames().filter(
      (n) =>
        !n.startsWith('_') &&
        !INTERFACE_METHODS.includes(n) &&
        !ENGINE_INTERNAL_HELPERS.includes(n),
    );
    expect(unclassified).toEqual([]);
  });

  test('classification lists carry no stale rows', () => {
    const proto = new Set(methodNames());
    expect(ENGINE_INTERNAL_HELPERS.filter((n) => !proto.has(n))).toEqual([]);
    // UNCALLED must stay a subset of the interface.
    expect(UNCALLED.filter((n) => !INTERFACE_METHODS.includes(n))).toEqual([]);
    // No duplicates in the checked-in lists.
    expect(new Set(INTERFACE_METHODS).size).toBe(INTERFACE_METHODS.length);
    expect(new Set(UNCALLED).size).toBe(UNCALLED.length);
  });

  test('UNCALLED equals the set of methods with zero references in the rest of test/ (shrink-only)', () => {
    const testRoot = import.meta.dir; // <repo>/test
    const files: string[] = [];
    (function walk(dir: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const p = join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && p !== import.meta.path) files.push(p);
      }
    })(testRoot);
    // Fail closed if the walk ever breaks — an empty corpus would classify
    // EVERYTHING as uncovered (or, inverted, mask a regression).
    expect(files.length).toBeGreaterThan(500);

    let corpus = '';
    for (const f of files) corpus += readFileSync(f, 'utf8') + '\n';

    // One pass over the corpus collects every referenced identifier:
    // `.name(` / `.name!(` call sites, `.name?.(` optional-chain calls,
    // or `name:` stub-property definitions on engine test doubles.
    // One regex per method instead scans the corpus up to that method's first
    // reference, so its cost depended on readdir order and drifted past the
    // 5 s default when a checkout reordered test/.
    const seen = new Set<string>();
    for (const m of corpus.matchAll(/[.](\w+)(?:\s*!?\s*\(|\?\.\()|\b(\w+)\s*:/g)) seen.add(m[1] ?? m[2]!);

    const unreferenced = INTERFACE_METHODS.filter((n) => !seen.has(n));

    // Two-direction diff for actionable failure output:
    //  - newlyUncovered: add a real test, or allowlist + smoke it here.
    //  - nowCovered: coverage landed elsewhere — SHRINK the UNCALLED list.
    const newlyUncovered = unreferenced.filter((n) => !UNCALLED.includes(n));
    const nowCovered = UNCALLED.filter((n) => !unreferenced.includes(n));
    expect({ newlyUncovered, nowCovered }).toEqual({ newlyUncovered: [], nowCovered: [] });
  });
});

// ============================================================
// Smokes: each UNCALLED method called once against a seeded engine,
// asserting a minimal real-shape invariant.
// ============================================================

let engine: PGLiteEngine;
let fundAPageId: number;
let fundATakeId: number;

function unitEmbedding(): Float32Array {
  const e = new Float32Array(DIM);
  e[0] = 1;
  return e;
}

// Ex-UNCALLED shape pins: methods that gained references elsewhere (the
// ratchet shrank, as designed); each keeps its original seeded-PGLite smoke.
const EX_UNCALLED_SHAPE_PINS: Record<string, () => Promise<void>> = {
  listPrefixSampledPages: async () => {
    // One row per two-segment prefix, ordered by prefix; inbound-link count
    // is the tiebreaker inside a prefix; representative_chunk_id resolves to
    // the lowest embedded chunk (null when the page has no embedded chunks).
    const rows = await engine.listPrefixSampledPages({ prefixes: ['wiki/vc', 'wiki/biology'] });
    expect(rows.map((r) => r.prefix)).toEqual(['wiki/biology', 'wiki/vc']);
    const bio = rows[0];
    expect(bio.slug).toBe('wiki/biology/cells');
    expect(bio.source_id).toBe('default');
    expect(bio.connection_count).toBe(0);
    expect(bio.representative_chunk_id).toBeNull();
    const vc = rows[1];
    // fund-b has 1 inbound link (from fund-a) → beats fund-a on the
    // connection_count tiebreak.
    expect(vc.slug).toBe('wiki/vc/fund-b');
    expect(vc.connection_count).toBe(1);
    expect(typeof vc.page_id).toBe('number');
    expect(vc.compiled_truth).toContain('fund b');
    expect(vc.representative_chunk_id).not.toBeNull();
    // Unknown prefix → no row; empty prefix list short-circuits to [].
    expect(await engine.listPrefixSampledPages({ prefixes: ['no/such'] })).toEqual([]);
    expect(await engine.listPrefixSampledPages({ prefixes: [] })).toEqual([]);
  },

  listCorpusSample: async () => {
    const a = await engine.listCorpusSample({ n: 2, seed: 0.42 });
    expect(a).toHaveLength(2);
    for (const row of a) {
      expect(typeof row.slug).toBe('string');
      expect(row.source_id).toBe('default');
      expect(row.page_id).toBeGreaterThan(0);
      expect(typeof row.connection_count).toBe('number');
    }
    // Deterministic under an explicit seed (the documented test contract).
    const b = await engine.listCorpusSample({ n: 2, seed: 0.42 });
    expect(b.map((r) => r.slug)).toEqual(a.map((r) => r.slug));
    // n <= 0 short-circuits without touching the DB.
    expect(await engine.listCorpusSample({ n: 0 })).toEqual([]);
  },

  getPageTimestamps: async () => {
    const ts = await engine.getPageTimestamps(['wiki/vc/fund-a', 'missing/none']);
    expect(ts.size).toBe(1);
    const when = ts.get('wiki/vc/fund-a');
    expect(when).toBeInstanceOf(Date);
    expect(Number.isNaN(when!.getTime())).toBe(false);
    expect(ts.has('missing/none')).toBe(false);
    // Empty input short-circuits to an empty map.
    expect((await engine.getPageTimestamps([])).size).toBe(0);
  },
  rewriteLinks: async () => {
    // Ex-UNCALLED: test/engine-parity/sync-aliases.test.ts calls it on every arm.
    // Documented no-op stub on PGLite: links key on integer page_id FKs, so
    // they are already correct after updateSlug. Pin the no-op contract —
    // resolves undefined and leaves the link table untouched.
    const before = await engine.getLinks('wiki/vc/fund-a');
    expect(before.length).toBe(1);
    const out = await engine.rewriteLinks('wiki/vc/fund-a', 'wiki/vc/renamed');
    expect(out).toBeUndefined();
    const after = await engine.getLinks('wiki/vc/fund-a');
    expect(after.map((l) => l.to_slug)).toEqual(before.map((l) => l.to_slug));
  },
  readPageWorldVisible: async () => {
    // Ex-UNCALLED: test/engine-parity/page-visibility.test.ts calls it on every arm.
    // Seeded live default-source page with no privacy marks is world-visible; unknown slug / source is not.
    expect(await engine.readPageWorldVisible('default', 'wiki/vc/fund-a')).toBe(true);
    expect(await engine.readPageWorldVisible('default', 'smoke-g02-missing')).toBe(false);
    expect(await engine.readPageWorldVisible('smoke-g02-no-source', 'wiki/vc/fund-a')).toBe(false);
  },
  readPageHiddenFromCaller: async () => {
    // Ex-UNCALLED: test/engine-parity/page-visibility.test.ts calls it on every arm.
    // A page row failing the caller's policy answers true; a readable page and a page that does not exist answer false.
    for (const policy of ['read', 'access'] as const) {
      expect(await engine.readPageHiddenFromCaller('default', 'wiki/vc/fund-a', { policy })).toBe(false);
      expect(await engine.readPageHiddenFromCaller('default', 'smoke-g01/missing', { policy })).toBe(false);
      expect(await engine.readPageHiddenFromCaller('smoke-g01-no-source', 'wiki/vc/fund-a', { policy })).toBe(false);
    }
  },
  readCallerPageAccess: async () => {
    // Ex-UNCALLED: test/engine-parity/page-visibility.test.ts calls it on every arm.
    // One row per (source, slug) that names a page row; a slug with no row is absent. The local caller reads the seeded pages.
    const pages = [
      { source_id: 'default', slug: 'wiki/vc/fund-a' },
      { source_id: 'default', slug: 'smoke-g01/missing' },
    ];
    for (const policy of ['read', 'access'] as const) {
      const rows = await engine.readCallerPageAccess(pages, { policy });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({ source_id: 'default', slug: 'wiki/vc/fund-a', readable: true });
    }
    expect(await engine.readCallerPageAccess([], { policy: 'read' })).toEqual([]);
  },
  readPrivateOnlySlugs: async () => {
    // Ex-UNCALLED: test/engine-parity/page-visibility.test.ts calls it on every arm.
    // Empty input short-circuits; seeded public pages are never private-only; unknown slugs are not named.
    expect(await engine.readPrivateOnlySlugs([])).toEqual([]);
    expect(await engine.readPrivateOnlySlugs(['wiki/vc/fund-a', 'smoke-g02-missing'])).toEqual([]);
    expect(await engine.readPrivateOnlySlugs(['wiki/vc/fund-a'], { sourceId: 'default' }, { includeDeleted: true })).toEqual([]);
  },
};

const SMOKES: Record<string, () => Promise<void>> = {
  adjustGitHoldSummary: async () => {
    // A summary adjusts only once its row exists (no row, no write); the count then moves by delta and never goes below 0.
    const src = 'smoke-g00-hold-adjust';
    const inc = 'smoke-g00-inc';
    const weights = { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 };
    try {
      await engine.adjustGitHoldSummary(src, inc, 5, weights);
      expect(await engine.countGitHolds(src, inc)).toBe(0);
      expect(await engine.lockGitHoldSummary(src, inc)).toBe(0);
      await engine.adjustGitHoldSummary(src, inc, 3, weights);
      expect(await engine.countGitHolds(src, inc)).toBe(3);
      await engine.adjustGitHoldSummary(src, inc, -10, weights);
      expect(await engine.countGitHolds(src, inc)).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-g00-hold-adjust:%'`);
    }
  },

  blankPurgeCoreEditNotices: async () => {
    // Blanks base_text only on this source's notices whose text quotes the lowered fact, and returns how many it blanked.
    const src = 'smoke-p6-g3-blank-notices';
    const other = 'smoke-p6-g3-blank-notices-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      await engine.executeRaw(
        `INSERT INTO core_edit_notices(source_id, slug, actor, base_text) VALUES
           ($1, 'smoke-p6-g3/a', 'smoke', 'Contains the SMOKE-P6-G3 claim here'),
           ($1, 'smoke-p6-g3/b', 'smoke', 'Unrelated text'),
           ($2, 'smoke-p6-g3/c', 'smoke', 'Contains the SMOKE-P6-G3 claim here')`, [src, other]);
      expect(await engine.blankPurgeCoreEditNotices(src, 'no such claim anywhere')).toBe(0);
      expect(await engine.blankPurgeCoreEditNotices(src, 'smoke-p6-g3 claim')).toBe(1);
      const rows = await engine.executeRaw<{ slug: string; base_text: string | null }>(
        `SELECT slug, base_text FROM core_edit_notices WHERE source_id IN ($1, $2) ORDER BY slug`, [src, other]);
      expect(rows.map((r) => [r.slug, r.base_text === null])).toEqual([
        ['smoke-p6-g3/a', true], ['smoke-p6-g3/b', false], ['smoke-p6-g3/c', false]]);
    } finally {
      await engine.executeRaw(`DELETE FROM core_edit_notices WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
  clearFenceCandidateParts: async () => {
    // Dropping one part keeps the candidate's other part; a candidate left with no part is deleted; an empty list is a no-op.
    const op = 'smoke-p6-g2-fence-clear';
    const ids = { sourceId: 'smoke-p6-g2-fence-clear', incarnation: 'smoke-p6-g2-inc', key: 'smoke/p6-g2/clear' };
    const fp = (n: string) => `smoke-p6-g2-clear:${n}`;
    const base = { tier: 'deterministic' as const, reasons: ['smoke'], location: null, sha256: 'smoke-p6-g2', checked_at: '2020-01-01T00:00:00Z' };
    const page = { ...base, page_id: 1, updated_at: '2020-01-01T00:00:00Z', content_hash: null, source_path: null };
    const file = { ...base, path: 'smoke.md', mtime_ms: 1 };
    const parts = async (n: string) => {
      const rows = await engine.executeRaw<{ keys: string[] }>(
        `SELECT ARRAY(SELECT jsonb_object_keys(completed_keys->0)) AS keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`, [op, fp(n)]);
      return rows.length === 0 ? null : rows[0]!.keys.filter((k) => k === 'page' || k === 'file').sort();
    };
    try {
      await engine.upsertFenceCandidatePart(op, fp('both'), ids, 'page', page);
      await engine.upsertFenceCandidatePart(op, fp('both'), ids, 'file', file);
      await engine.upsertFenceCandidatePart(op, fp('page-only'), ids, 'page', page);
      expect(await engine.clearFenceCandidateParts(op, [], 'page')).toBeUndefined();
      expect(await parts('both')).toEqual(['file', 'page']);
      await engine.clearFenceCandidateParts(op, [fp('both'), fp('page-only'), fp('missing')], 'page');
      expect(await parts('both')).toEqual(['file']);
      expect(await parts('page-only')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
  clearQueryCache: async () => {
    // With a source it removes only that source's cached rows and returns the count; with none it empties the whole cache (here inside a transaction that is rolled back, so no other row is lost).
    const src = 'smoke-p6-g6-qc-a';
    const otherSrc = 'smoke-p6-g6-qc-b';
    const seed = async (tx: Pick<typeof engine, 'executeRaw'>, id: string, source: string) =>
      tx.executeRaw('INSERT INTO query_cache (id, query_text, source_id) VALUES ($1, $2, $3)', [id, 'smoke-p6-g6 query', source]);
    try {
      await seed(engine, 'smoke-p6-g6-qc-1', src);
      await seed(engine, 'smoke-p6-g6-qc-2', src);
      await seed(engine, 'smoke-p6-g6-qc-3', otherSrc);
      expect(await engine.clearQueryCache(src)).toBe(2);
      expect(await engine.clearQueryCache(src)).toBe(0);
      const left = await engine.executeRaw<{ id: string }>('SELECT id FROM query_cache WHERE id LIKE $1', ['smoke-p6-g6-qc-%']);
      expect(left.map((r) => r.id)).toEqual(['smoke-p6-g6-qc-3']);
      const rollback = new Error('smoke-p6-g6 rollback');
      await expect(engine.transaction(async (tx) => {
        await seed(tx, 'smoke-p6-g6-qc-4', src);
        const removed = await tx.clearQueryCache();
        expect(removed).toBeGreaterThanOrEqual(2);
        expect(await tx.executeRaw('SELECT 1 FROM query_cache')).toEqual([]);
        throw rollback;
      })).rejects.toBe(rollback);
      expect((await engine.executeRaw<{ id: string }>('SELECT id FROM query_cache WHERE id LIKE $1', ['smoke-p6-g6-qc-%'])).map((r) => r.id)).toEqual(['smoke-p6-g6-qc-3']);
    } finally {
      await engine.executeRaw('DELETE FROM query_cache WHERE id LIKE $1', ['smoke-p6-g6-qc-%']);
    }
  },
  completeSyncedRefresh: async () => {
    // A syncing refresh completes only once every member source sits at its target head; an unknown refresh or an already-completed one returns false.
    const src = 'smoke-p6-g5-synced-refresh';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees(state) VALUES ('active') RETURNING id::text AS id`))[0]!.id;
    try {
      const refresh = (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktree_refreshes(worktree_id, source_ids, principal_id, owner_epoch, topology_generation, state, old_head, target_head, upstream_ref)
         VALUES ($1::uuid, ARRAY[$2]::text[], gen_random_uuid(), 0, 1, 'syncing', 'smoke-old', 'smoke-target', 'refs/smoke') RETURNING id::text AS id`, [wt, src]))[0]!.id;
      const state = async () => (await engine.executeRaw<{ state: string; done: boolean }>(`SELECT state, completed_at IS NOT NULL AS done FROM persistence_worktree_refreshes WHERE id = $1::uuid`, [refresh]))[0]!;
      expect(await engine.completeSyncedRefresh('00000000-0000-4000-8000-0000000065b0')).toBe(false);
      // The member is not at the target head yet.
      expect(await engine.completeSyncedRefresh(refresh)).toBe(false);
      expect((await state()).state).toBe('syncing');
      await engine.executeRaw(`UPDATE sources SET last_commit = 'smoke-target' WHERE id = $1`, [src]);
      expect(await engine.completeSyncedRefresh(refresh)).toBe(true);
      expect(await state()).toEqual({ state: 'completed', done: true });
      expect(await engine.completeSyncedRefresh(refresh)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_worktree_refreshes WHERE worktree_id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  computeFactFingerprints: async () => {
    // One fingerprint per text, in input order: equal texts match, different texts differ, and no texts gives [].
    expect(await engine.computeFactFingerprints([])).toEqual([]);
    const fps = await engine.computeFactFingerprints(['smoke-p6-g5 alpha claim', 'smoke-p6-g5 beta claim', 'smoke-p6-g5 alpha claim']);
    expect(fps).toHaveLength(3);
    for (const fp of fps) expect(typeof fp).toBe('string');
    expect(fps[0]).toBe(fps[2]);
    expect(fps[0]).not.toBe(fps[1]);
    expect(await engine.computeFactFingerprints(['smoke-p6-g5 beta claim'])).toEqual([fps[1]!]);
  },
  continueDerivationSweep: async () => {
    // A source with no purge record sweeps nothing; a purge record deletes only the derivations that restate the purged claim and is then removed.
    const src = 'smoke-p6-g1-sweep';
    const req = '66666666-6666-4666-8666-666666666601';
    const lim = { batchRows: 10, totalMs: 5000, statementMs: 5000, inlineMs: 1000, finalizeWaitMs: 500 };
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.continueDerivationSweep(src, {}, lim)).toEqual({ deleted: 0, work: [] });
      const pageId = Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO pages(source_id, slug, type, title, compiled_truth) VALUES ($1, 'smoke-p6-g1/sweep', 'note', 't', 'x') RETURNING id`, [src]))[0].id);
      const zero = '00'.repeat(32);
      await engine.executeRaw(
        `INSERT INTO page_segment_derivations(page_id, pipeline, occurrence_id, pipeline_version, segment_sha256, context_hash, state, output)
         VALUES ($1, 'links', 1, 1, decode($2, 'hex'), decode($2, 'hex'), 'done', '{"text":"Alice plays oboe daily"}'::jsonb),
                ($1, 'links', 2, 1, decode($2, 'hex'), decode($2, 'hex'), 'done', '{"text":"bob plays tuba"}'::jsonb)`, [pageId, zero]);
      const forms = await engine.listDerivationClaimForms(['alice plays oboe']);
      const needles = forms.map((f: string) => ` ${f} `);
      const patterns = forms.map((f: string) => '%' + f.split(' ').join('%') + '%');
      await engine.executeRaw(
        `INSERT INTO page_segment_derivation_purges(request_id, source_id, needles, patterns, page_ids) VALUES ($1, $2, $3::text[], $4::text[], $5::int[])`,
        [req, src, needles, patterns, [pageId]]);
      const swept = await engine.continueDerivationSweep(src, { first: req }, lim);
      expect(swept.deleted).toBe(1);
      expect(swept.work).toEqual([{ pageId, scanned: 2, normalized: 1, deleted: 1 }]);
      const left = await engine.executeRaw<{ occurrence_id: string }>(`SELECT occurrence_id::text FROM page_segment_derivations WHERE page_id = $1`, [pageId]);
      expect(left.map((r) => r.occurrence_id)).toEqual(['2']);
      expect(await engine.executeRaw(`SELECT 1 FROM page_segment_derivation_purges WHERE request_id = $1`, [req])).toHaveLength(0);
    } finally {
      await engine.executeRaw(`DELETE FROM page_segment_derivation_purges WHERE request_id = $1`, [req]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  countGitHolds: async () => {
    // No summary row counts as 0; the count reads back what the summary holds, per source incarnation.
    const src = 'smoke-g00-hold-count';
    const weights = { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 };
    try {
      expect(await engine.countGitHolds(src, 'smoke-g00-inc-a')).toBe(0);
      await engine.lockGitHoldSummary(src, 'smoke-g00-inc-a');
      await engine.adjustGitHoldSummary(src, 'smoke-g00-inc-a', 2, weights);
      const n = await engine.countGitHolds(src, 'smoke-g00-inc-a');
      expect(typeof n).toBe('number');
      expect(n).toBe(2);
      // Another incarnation of the same source has its own summary.
      expect(await engine.countGitHolds(src, 'smoke-g00-inc-b')).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-g00-hold-count:%'`);
    }
  },

  countHeldBehindImport: async () => {
    // Counts the deferred writes held for a source's import and sums their intent bytes, optionally for one principal; no such writes is {count: 0, bytes: 0}.
    const src = 'smoke-p6-g5-held-import';
    await engine.executeRaw(`INSERT INTO sources(id, name, last_commit) VALUES ($1, $1, 'smoke-head')`, [src]);
    try {
      expect(await engine.countHeldBehindImport(src, null)).toEqual({ count: 0, bytes: 0 });
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      const put = (principal: string, bytes: number, importFrom: string | null) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation, deferred_import_from)
         VALUES ('local_cli', $1, gen_random_uuid(), 'put_page', $2, $3::uuid, 'smoke-p6-g5/held', 'smoke-p6-g5-digest', '{}'::jsonb, 'deferred', $4, 0, $5)`, [principal, src, inc, bytes, importFrom]);
      await put('smoke-p6-g5-writer-a', 100, 'smoke-head');
      await put('smoke-p6-g5-writer-a', 20, 'smoke-head');
      await put('smoke-p6-g5-writer-b', 3, 'smoke-head');
      // Held for an import the source has already moved past: released, not counted.
      await put('smoke-p6-g5-writer-a', 7, 'smoke-older-head');
      expect(await engine.countHeldBehindImport(src, null)).toEqual({ count: 3, bytes: 123 });
      expect(await engine.countHeldBehindImport(src, { kind: 'local_cli', id: 'smoke-p6-g5-writer-a' })).toEqual({ count: 2, bytes: 120 });
      expect(await engine.countHeldBehindImport(src, { kind: 'oauth_client', id: 'smoke-p6-g5-writer-a' })).toEqual({ count: 0, bytes: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  countOutstandingBySource: async () => {
    // Counts a principal's queued/deferred/running/recovering writes per source, most first with a byte-order tie-break; committed writes and other principals do not count.
    const [s1, s2, s3] = ['smoke-p6-g5-out-a', 'smoke-p6-g5-out-b', 'smoke-p6-g5-out-c'];
    const principal = 'smoke-p6-g5-out-principal';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2), ($3, $3)`, [s1, s2, s3]);
    try {
      expect(await engine.countOutstandingBySource('local_cli', principal)).toEqual([]);
      const put = (who: string, src: string, state: string) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation)
         VALUES ('local_cli', $1, gen_random_uuid(), 'put_page', $2, gen_random_uuid(), 'smoke-p6-g5/out', 'smoke-p6-g5-digest', '{}'::jsonb, $3, 0, 0)`, [who, src, state]);
      await put(principal, s2, 'queued');
      await put(principal, s2, 'running');
      await put(principal, s1, 'deferred');
      await put(principal, s3, 'recovering');
      await put(principal, s3, 'committed');
      await put('smoke-p6-g5-out-other', s1, 'queued');
      expect(await engine.countOutstandingBySource('local_cli', principal)).toEqual([
        { source_id: s2, n: 2 }, { source_id: s1, n: 1 }, { source_id: s3, n: 1 },
      ]);
      expect(await engine.countOutstandingBySource('oauth_client', principal)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = ANY($1::text[])`, [[s1, s2, s3]]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[s1, s2, s3]]);
    }
  },
  deleteGitHoldRow: async () => {
    // A written hold reads back; deleting it removes only that path, and deleting a missing hold is a no-op.
    const src = 'smoke-g00-hold-delete';
    const inc = 'smoke-g00-inc';
    try {
      await engine.writeGitHoldRow(src, inc, 'a.md', { source_id: src, incarnation: inc, code: 'smoke' });
      await engine.writeGitHoldRow(src, inc, 'b.md', { source_id: src, incarnation: inc, code: 'smoke' });
      expect(await engine.readGitHoldRow(src, inc, 'a.md')).toMatchObject({ code: 'smoke' });
      expect(await engine.deleteGitHoldRow(src, inc, 'a.md')).toBeUndefined();
      expect(await engine.readGitHoldRow(src, inc, 'a.md')).toBeNull();
      expect(await engine.readGitHoldRow(src, inc, 'b.md')).toMatchObject({ code: 'smoke' });
      await engine.deleteGitHoldRow(src, inc, 'a.md');
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-g00-hold-delete:%'`);
    }
  },

  deletePurgeOpenLoops: async () => {
    // Deletes only the source's open loops that sit on the named facts and returns how many; an empty id list deletes none.
    const src = 'smoke-p6-g3-purge-loops';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.insertFact({ fact: 'smoke-p6-g3 loop fact a', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-p6-g3 loop fact b', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      for (const [key, id] of [['k-a', a.id], ['k-b', b.id]] as const) {
        await engine.executeRaw(
          `INSERT INTO open_loops(source_id, dedup_key, loop_type, summary, detector, fact_id) VALUES ($1, $2, 'decision_pending', 'smoke', 'manual', $3)`,
          [src, key, id]);
      }
      expect(await engine.deletePurgeOpenLoops(src, [])).toBe(0);
      expect(await engine.deletePurgeOpenLoops('smoke-p6-g3-no-such-source', [a.id])).toBe(0);
      expect(await engine.deletePurgeOpenLoops(src, [a.id])).toBe(1);
      const left = await engine.executeRaw<{ dedup_key: string }>(`SELECT dedup_key FROM open_loops WHERE source_id = $1`, [src]);
      expect(left.map((r) => r.dedup_key)).toEqual(['k-b']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  deletePurgeTrustProposals: async () => {
    // Deletes the source's trust proposals whose target or related row is a named fact or take, and returns how many; the rest stay.
    const src = 'smoke-p6-g3-purge-trust';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.executeRaw(
        `INSERT INTO trust_proposals(action, source_id, target_table, target_id, related_table, related_id, proposer) VALUES
           ('forget', $1, 'facts', 910001, NULL, NULL, 'smoke'),
           ('forget', $1, 'timeline_entries', 5, 'facts', 910001, 'smoke'),
           ('forget', $1, 'takes', 910002, NULL, NULL, 'smoke'),
           ('forget', $1, 'facts', 910003, NULL, NULL, 'smoke')`, [src]);
      expect(await engine.deletePurgeTrustProposals(src, [], [])).toBe(0);
      // Fact 910001 is the target of one row and the related row of another; take 910002 is the target of a third.
      expect(await engine.deletePurgeTrustProposals(src, [910001], [])).toBe(2);
      expect(await engine.deletePurgeTrustProposals(src, [], [910002])).toBe(1);
      const left = await engine.executeRaw<{ target_id: string }>(`SELECT target_id FROM trust_proposals WHERE source_id = $1`, [src]);
      expect(left.map((r) => Number(r.target_id))).toEqual([910003]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  deletePurgeWriteGateHolds: async () => {
    // Deletes the source's held writes whose fact or claim text has the fingerprint and returns their ids as text; a held write of another claim stays.
    const src = 'smoke-p6-g3-purge-holds';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [hash] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint('smoke-p6-g3 held claim') AS h`);
      const ins = async (payload: Record<string, string>, fp: string) => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO write_gate_holds(kind, source_id, fingerprint, detector_version, tier, payload) VALUES ('fact', $1, $2, 1, 'smoke', $3::jsonb) RETURNING id::text AS id`,
        [src, fp, JSON.stringify(payload)]))[0]!.id;
      const viaFact = await ins({ fact: 'smoke-p6-g3 held claim' }, 'smoke-p6-g3-fp-1');
      const viaClaim = await ins({ claim: 'smoke-p6-g3 held claim' }, 'smoke-p6-g3-fp-2');
      const keep = await ins({ fact: 'smoke-p6-g3 some other claim' }, 'smoke-p6-g3-fp-3');
      expect(await engine.deletePurgeWriteGateHolds(src, 'smoke-p6-g3-no-such-hash')).toEqual([]);
      const gone = await engine.deletePurgeWriteGateHolds(src, hash!.h);
      expect([...gone].sort()).toEqual([viaFact, viaClaim].sort());
      const left = await engine.executeRaw<{ id: string }>(`SELECT id::text AS id FROM write_gate_holds WHERE source_id = $1`, [src]);
      expect(left.map((r) => r.id)).toEqual([keep]);
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_holds WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  deletePurgeWriteGateReceipts: async () => {
    // Deletes the gate receipts that name a listed fact, take or held write (ids as text) and returns how many; other receipts stay.
    const tag = 'smoke-p6-g3-receipt';
    try {
      await engine.executeRaw(
        `INSERT INTO write_gate_receipts(target_table, target_id, content_hash, tier, detector_version, verdict) VALUES
           ('facts', '${tag}-f1', 'h1', 'smoke', 1, 'flag'),
           ('takes', '${tag}-t1', 'h2', 'smoke', 1, 'flag'),
           ('write_gate_holds', '${tag}-h1', 'h3', 'smoke', 1, 'quarantine'),
           ('facts', '${tag}-keep', 'h4', 'smoke', 1, 'flag'),
           ('takes', '${tag}-f1', 'h5', 'smoke', 1, 'flag')`);
      expect(await engine.deletePurgeWriteGateReceipts([], [], [])).toBe(0);
      // The table qualifier matters: a takes receipt whose id equals a listed fact id is not deleted by the fact list.
      expect(await engine.deletePurgeWriteGateReceipts([`${tag}-f1`], [], [])).toBe(1);
      expect(await engine.deletePurgeWriteGateReceipts([], [`${tag}-t1`], [`${tag}-h1`])).toBe(2);
      const left = await engine.executeRaw<{ target_table: string; target_id: string }>(
        `SELECT target_table, target_id FROM write_gate_receipts WHERE target_id LIKE '${tag}-%' ORDER BY target_id`);
      expect(left.map((r) => `${r.target_table}:${r.target_id}`)).toEqual([`takes:${tag}-f1`, `facts:${tag}-keep`]);
    } finally {
      await engine.executeRaw(`DELETE FROM write_gate_receipts WHERE target_id LIKE '${tag}-%'`);
    }
  },
  deletePurgedChunks: async () => {
    // Deletes every chunk of the named pages and returns how many pages lost chunks (a chunkless page counts 0); chunks of other pages stay.
    const slug = 'smoke-p6-g3/purge-chunks';
    const bare = 'smoke-p6-g3/purge-chunks-bare';
    try {
      const page = await engine.putPage(slug, { type: 'note', title: 'Smoke purge chunks', compiled_truth: 'smoke purge chunk body.' });
      const bareP = await engine.putPage(bare, { type: 'note', title: 'Smoke bare', compiled_truth: 'smoke bare body.' });
      await engine.upsertChunks(slug, [{ chunk_index: 0, chunk_text: 'smoke purge chunk body.', chunk_source: 'compiled_truth', token_count: 4 }]);
      const count = async (id: number) => Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM content_chunks WHERE page_id = $1`, [id]))[0]!.n);
      expect(await count(page.id)).toBe(1);
      expect(await engine.deletePurgedChunks([])).toBe(0);
      expect(await engine.deletePurgedChunks([bareP.id])).toBe(0);
      expect(await count(page.id)).toBe(1);
      expect(await engine.deletePurgedChunks([page.id, bareP.id])).toBe(1);
      expect(await count(page.id)).toBe(0);
      // The seeded fund-b chunk was never named, so it is untouched.
      const [fundB] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = 'wiki/vc/fund-b'`);
      expect(Number(fundB!.n)).toBe(1);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE slug IN ($1, $2)`, [slug, bare]);
    }
  },
  deletePurgedFacts: async () => {
    // Deletes only the listed facts of the named source and returns how many went; another source's fact stays.
    const src = 'smoke-d-purge-facts';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.insertFact({ fact: 'smoke-d purge a', source: 'smoke-d' }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-d purge b', source: 'smoke-d' }, { source_id: src });
      expect(await engine.deletePurgedFacts([a.id, b.id], 'default')).toBe(0);
      expect(await engine.deletePurgedFacts([a.id], src)).toBe(1);
      const rows = await engine.executeRaw<{ id: string }>(`SELECT id FROM facts WHERE source_id = $1`, [src]);
      expect(rows.map((r) => Number(r.id))).toEqual([b.id]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  deletePurgedFeedbackRows: async () => {
    // Deletes the source's retrieval rows that name a purged slug (page rows, link edges at either end, ratings, weights) and strips it from the eval candidates covering the source, counting each store; other slugs and other sources keep theirs, and no slugs removes nothing.
    const src = 'smoke-p6-g6-src-fbk';
    const otherSrc = 'smoke-p6-g6-src-fbk-o';
    const event = 'smoke-p6-g6-fbk-event';
    const gone = 'smoke-p6-g6/fbk-gone';
    const keep = 'smoke-p6-g6/fbk-keep';
    const edgeOut = `${gone}|mentions|${keep}`;
    const edgeIn = `${keep}|mentions|${gone}`;
    const edgeOther = `${keep}|mentions|smoke-p6-g6/fbk-else`;
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      await engine.executeRaw(`INSERT INTO retrieval_events (id, op) VALUES ($1, 'query')`, [event]);
      for (const [source, slug] of [[src, gone], [src, keep], [otherSrc, gone]]) {
        await engine.executeRaw('INSERT INTO retrieval_event_pages (event_id, source_id, slug, rank) VALUES ($1, $2, $3, 1)', [event, source, slug]);
      }
      for (const [source, edge, to] of [[src, edgeOut, keep], [src, edgeIn, gone], [src, edgeOther, 'smoke-p6-g6/fbk-else'], [otherSrc, edgeOut, keep]]) {
        await engine.executeRaw('INSERT INTO retrieval_event_links (event_id, source_id, edge_key, to_slug) VALUES ($1, $2, $3, $4)', [event, source, edge, to]);
      }
      for (const [kind, key] of [['page', gone], ['page', keep], ['link', edgeOut]]) {
        await engine.executeRaw(
          `INSERT INTO retrieval_feedback (event_id, signal, element_kind, source_id, element_key, rating, weight_before, weight_after) VALUES ($1, 'explicit', $2, $3, $4, 4, 0.5, 0.6)`,
          [event, kind, src, key]);
        await engine.executeRaw('INSERT INTO retrieval_weights (source_id, element_kind, element_key) VALUES ($1, $2, $3)', [src, kind, key]);
      }
      await engine.executeRaw('INSERT INTO retrieval_weights (source_id, element_kind, element_key) VALUES ($1, $2, $3)', [otherSrc, 'page', gone]);
      const [cand] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO eval_candidates (tool_name, query, retrieved_slugs, source_ids, vector_enabled, expansion_applied, latency_ms, remote) VALUES ('query', 'smoke-p6-g6 fbk', $1::text[], $2::text[], false, false, 1, false) RETURNING id`,
        [[gone, keep], [src]]);
      expect(await engine.deletePurgedFeedbackRows(src, [])).toEqual({
        retrieval_event_pages: 0, retrieval_event_links: 0, retrieval_feedback: 0, retrieval_weights: 0, 'eval_candidates.retrieved_slugs': 0,
      });
      expect(await engine.deletePurgedFeedbackRows(src, [gone])).toEqual({
        retrieval_event_pages: 1, retrieval_event_links: 2, retrieval_feedback: 2, retrieval_weights: 2, 'eval_candidates.retrieved_slugs': 1,
      });
      const count = async (table: string) => Number((await engine.executeRaw<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE source_id = ANY($1::text[])`, [[src, otherSrc]]))[0]!.n);
      expect(await count('retrieval_event_pages')).toBe(2);
      expect(await count('retrieval_event_links')).toBe(2);
      expect(await count('retrieval_feedback')).toBe(1);
      expect(await count('retrieval_weights')).toBe(2);
      const [left] = await engine.executeRaw<{ retrieved_slugs: string[] }>('SELECT retrieved_slugs FROM eval_candidates WHERE id = $1', [Number(cand!.id)]);
      expect(left!.retrieved_slugs).toEqual([keep]);
      expect((await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM retrieval_event_pages WHERE slug = $1', [gone])).map((r) => r.source_id)).toEqual([otherSrc]);
    } finally {
      await engine.executeRaw('DELETE FROM eval_candidates WHERE query = $1', ['smoke-p6-g6 fbk']);
      await engine.executeRaw('DELETE FROM retrieval_events WHERE id = $1', [event]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
  deletePurgedNameStoreRows: async () => {
    // Deletes the source's volunteer log rows and gazetteer entries of the purged slugs and counts each store; other slugs and other sources keep theirs, and no slugs removes nothing.
    const src = 'smoke-p6-g6-src-nms';
    const otherSrc = 'smoke-p6-g6-src-nms-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      for (const [source, slug] of [[src, 'smoke-p6-g6/nms-gone'], [src, 'smoke-p6-g6/nms-gone'], [src, 'smoke-p6-g6/nms-keep'], [otherSrc, 'smoke-p6-g6/nms-gone']]) {
        await engine.executeRaw(`INSERT INTO context_volunteer_events (source_id, slug, confidence, match_arm) VALUES ($1, $2, 0.9, 'smoke')`, [source, slug]);
      }
      for (const [source, name, slug] of [[src, 'gone one', 'smoke-p6-g6/nms-gone'], [src, 'keep one', 'smoke-p6-g6/nms-keep'], [otherSrc, 'gone one', 'smoke-p6-g6/nms-gone']]) {
        await engine.executeRaw('INSERT INTO mention_gazetteer_entries (source_id, name_norm, target_slug) VALUES ($1, $2, $3)', [source, name, slug]);
      }
      expect(await engine.deletePurgedNameStoreRows(src, [])).toEqual({ context_volunteer_events: 0, mention_gazetteer_entries: 0 });
      expect(await engine.deletePurgedNameStoreRows(src, ['smoke-p6-g6/nms-gone'])).toEqual({ context_volunteer_events: 2, mention_gazetteer_entries: 1 });
      expect(await engine.deletePurgedNameStoreRows(src, ['smoke-p6-g6/nms-gone'])).toEqual({ context_volunteer_events: 0, mention_gazetteer_entries: 0 });
      const left = await engine.executeRaw<{ source_id: string; slug: string }>('SELECT source_id, slug FROM context_volunteer_events WHERE source_id IN ($1, $2) ORDER BY source_id', [src, otherSrc]);
      expect(left.map((r) => [r.source_id, r.slug])).toEqual([[src, 'smoke-p6-g6/nms-keep'], [otherSrc, 'smoke-p6-g6/nms-gone']]);
      const gaz = await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM mention_gazetteer_entries WHERE source_id IN ($1, $2) ORDER BY source_id', [src, otherSrc]);
      expect(gaz).toHaveLength(2);
    } finally {
      await engine.executeRaw('DELETE FROM context_volunteer_events WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
  deletePurgedTakes: async () => {
    // Deletes the takes with the listed ids and returns how many went; an unknown id counts nothing.
    const src = 'smoke-d-purge-takes';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const page = await engine.putPage('smoke-d/purge-takes', { type: 'note', title: 'Takes', compiled_truth: 'smoke-d takes.' }, { sourceId: src });
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'smoke-d take one', kind: 'take', holder: 'garry' },
        { page_id: page.id, row_num: 2, claim: 'smoke-d take two', kind: 'take', holder: 'garry' },
      ]);
      const ids = (await engine.executeRaw<{ id: string }>(`SELECT id FROM takes WHERE page_id = $1 ORDER BY row_num`, [page.id])).map((r) => Number(r.id));
      expect(ids).toHaveLength(2);
      expect(await engine.deletePurgedTakes([ids[0]!, -1])).toBe(1);
      const left = await engine.executeRaw<{ id: string }>(`SELECT id FROM takes WHERE page_id = $1`, [page.id]);
      expect(left.map((r) => Number(r.id))).toEqual([ids[1]]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  expireFactAtDate: async () => {
    // Ends an active fact on the given day and expires it; an already-expired fact is left as it was.
    const src = 'smoke-g00-expire-date';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const { id } = await engine.insertFact({ fact: 'smoke-g00 expire at date', source: 'smoke-g00', valid_from: new Date('2020-01-01T12:00:00Z') }, { source_id: src });
      const read = () => engine.executeRaw<{ expired: boolean; day: string | null }>(
        `SELECT expired_at IS NOT NULL AS expired, to_char(valid_until, 'YYYY-MM-DD') AS day FROM facts WHERE id = $1`, [id]);
      expect((await read())[0]).toEqual({ expired: false, day: null });
      expect(await engine.expireFactAtDate(id, '2021-03-04')).toBeUndefined();
      expect((await read())[0]).toEqual({ expired: true, day: '2021-03-04' });
      await engine.expireFactAtDate(id, '2022-05-06');
      expect((await read())[0]).toEqual({ expired: true, day: '2021-03-04' });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

  expireFactSuperseded: async () => {
    // An explicit valid-until ends the fact there; null ends it now, never before it began; an expired fact is left alone.
    const src = 'smoke-g00-expire-superseded';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.insertFact({ fact: 'smoke-g00 superseded explicit', source: 'smoke-g00', valid_from: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      const b = await engine.insertFact({ fact: 'smoke-g00 superseded now', source: 'smoke-g00', valid_from: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      const read = (id: number) => engine.executeRaw<{ expired: boolean; until: string | null; before_now: boolean | null }>(
        `SELECT expired_at IS NOT NULL AS expired, to_char(valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') AS until,
                valid_until <= now() AS before_now FROM facts WHERE id = $1`, [id]);
      expect(await engine.expireFactSuperseded(a.id, '2021-06-07T08:09:10Z')).toBeUndefined();
      expect((await read(a.id))[0]).toMatchObject({ expired: true, until: '2021-06-07T08:09:10' });
      await engine.expireFactSuperseded(b.id, null);
      expect((await read(b.id))[0]).toMatchObject({ expired: true, before_now: true });
      await engine.expireFactSuperseded(a.id, '2023-01-01T00:00:00Z');
      expect((await read(a.id))[0]!.until).toBe('2021-06-07T08:09:10');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

  gitDurabilityStore: async () => {
    // The store carries the managed Git durability statements; on a brain with no worktrees every read is empty.
    const store = await engine.gitDurabilityStore();
    for (const fn of ['bound', 'planCatchUp', 'requeueCatchUp', 'setHostBindingDurability', 'parkedPushRequests', 'formerWorktreeHolds', 'requeueParkedEffect', 'hostBindingPaths', 'failedGitWorktrees'] as const) {
      expect(typeof store[fn]).toBe('function');
    }
    expect(await store.hostBindingPaths()).toEqual([]);
    expect(await store.failedGitWorktrees()).toEqual([]);
    expect(await store.parkedPushRequests('00000000-0000-4000-8000-0000000000a0', ['smoke-g00'])).toEqual([]);
  },

  groupPublishStore: async () => {
    // The store carries the grouped-publication statements; unknown requests, worktrees and sources read as absent.
    const store = await engine.groupPublishStore();
    for (const fn of ['claimFollowers', 'renewClaims', 'markDispatched', 'recoveryBlocked', 'startPublication', 'completeGroup', 'hostBinding', 'requestState', 'sourceTrustConfig', 'importRoots'] as const) {
      expect(typeof store[fn]).toBe('function');
    }
    expect(await store.requestState('smoke-g00', 'smoke-g00', '00000000-0000-4000-8000-0000000000a1')).toBeNull();
    expect(await store.hostBinding('00000000-0000-4000-8000-0000000000a2')).toEqual([]);
    expect(await store.sourceTrustConfig('smoke-g00-no-such-source')).toEqual([]);
    const known = await store.sourceTrustConfig('default');
    expect(known).toHaveLength(1);
    expect(known[0]!.config).not.toBeNull();
  },

  hasCoveringFactWithdrawal: async () => {
    // False for a claim nothing withdrew; true once a ledger row for that claim exists, for '*' or the named subject only.
    const src = 'smoke-g00-withdrawal';
    const claim = 'smoke-g00 withdrawn claim';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ h }] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint($1) AS h`, [claim]);
      expect(await engine.hasCoveringFactWithdrawal(src, 'private', h, claim, 'smoke-g00/e')).toBe(false);
      expect(await engine.insertFactWithdrawal(src, 'private', claim, 'smoke-g00/e', null)).toBe(true);
      expect(await engine.hasCoveringFactWithdrawal(src, 'private', h, claim, 'smoke-g00/e')).toBe(true);
      // Another subject, another visibility, and another source are not covered.
      expect(await engine.hasCoveringFactWithdrawal(src, 'private', h, claim, 'smoke-g00/other')).toBe(false);
      expect(await engine.hasCoveringFactWithdrawal(src, 'world', h, claim, 'smoke-g00/e')).toBe(false);
      expect(await engine.hasCoveringFactWithdrawal('default', 'private', h, claim, 'smoke-g00/e')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

  hasDeferralRoom: async () => {
    // False only when a consumer renewed within the live window on the worktree's owner host lacks the capability; unknown worktrees and stale consumers leave room.
    const host = '00000000-0000-4000-8000-0000000065c1';
    const wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees(owner_host_id) VALUES ($1::uuid) RETURNING id::text AS id`, [host]))[0]!.id;
    try {
      expect(await engine.hasDeferralRoom('00000000-0000-4000-8000-0000000065c2', 'smoke-cap', 60_000)).toBe(true);
      expect(await engine.hasDeferralRoom(wt, 'smoke-cap', 60_000)).toBe(true);
      await engine.executeRaw(
        `INSERT INTO persistence_consumers(host_id, pid, nonce, kind, mode, host_json_path, persistence_home, version, capabilities)
         VALUES ($1::uuid, 1, 'smoke-p6-g5-nonce', 'cli', 'full', '/smoke/host.json', '/smoke/home', 'smoke', ARRAY['smoke-cap']::text[])`, [host]);
      expect(await engine.hasDeferralRoom(wt, 'smoke-cap', 60_000)).toBe(true);
      expect(await engine.hasDeferralRoom(wt, 'smoke-other-cap', 60_000)).toBe(false);
      // A window shorter than the consumer's age does not count it as live.
      await engine.executeRaw(`UPDATE persistence_consumers SET renewed_at = now() - interval '1 hour' WHERE host_id = $1::uuid`, [host]);
      expect(await engine.hasDeferralRoom(wt, 'smoke-other-cap', 60_000)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_consumers WHERE host_id = $1::uuid`, [host]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
    }
  },
  insertOpCheckpointIfAbsent: async () => {
    // Stores the checkpoint parent once (true) with its completed keys; a second call for the same op and fingerprint answers false and keeps the first keys, another fingerprint stores its own.
    const op = 'smoke-insertOpCheckpointIfAbsent';
    try {
      expect(await engine.insertOpCheckpointIfAbsent(op, 'fp-1', [{ k: 1 }])).toBe(true);
      expect(await engine.insertOpCheckpointIfAbsent(op, 'fp-1', [{ k: 2 }])).toBe(false);
      expect(await engine.insertOpCheckpointIfAbsent(op, 'fp-2', [])).toBe(true);
      const rows = await engine.executeRaw<{ fingerprint: string; completed_keys: unknown }>(
        `SELECT fingerprint, completed_keys FROM op_checkpoints WHERE op = $1 ORDER BY fingerprint`, [op]);
      expect(rows.map((r) => r.fingerprint)).toEqual(['fp-1', 'fp-2']);
      const keys = rows.map((r) => (typeof r.completed_keys === 'string' ? JSON.parse(r.completed_keys) : r.completed_keys));
      expect(keys).toEqual([[{ k: 1 }], []]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
  insertRemirrorEffects: async () => {
    // Queues one withdrawal-mirror and one git effect for the request row, carrying the data and the source's incarnation; a repeat keeps the first rows and an unknown source queues none.
    const source = 'smoke-insertRemirrorEffects';
    const request = 'c0e00000-0000-4000-8000-000000000001';
    const unknownRequest = 'c0e00000-0000-4000-8000-000000000002';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [source]);
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [source]);
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
         VALUES ($1::uuid, 'local_cli', 'smoke-insertRemirrorEffects', $1::uuid, 'put_page', $2, $3::uuid, 'smoke/insertRemirrorEffects', 'digest', '{}'::jsonb, 1, 1)`, [request, source, incarnation]);
      await engine.insertRemirrorEffects(request, source, { marker: 'first' });
      await engine.insertRemirrorEffects(request, source, { marker: 'second' });
      await engine.insertRemirrorEffects(unknownRequest, 'smoke-insertRemirrorEffects-nope', { marker: 'x' });
      const rows = await engine.executeRaw<{ kind: string; state: string; data: unknown; source_id: string; incarnation: string }>(
        `SELECT kind, state, data, source_id, source_incarnation::text AS incarnation FROM persistence_effects WHERE request_id = $1::uuid ORDER BY kind`, [request]);
      expect(rows.map((r) => [r.kind, r.state, r.source_id, r.incarnation])).toEqual([
        ['git', 'queued', source, incarnation], ['withdrawal-mirror', 'queued', source, incarnation],
      ]);
      for (const r of rows) expect(typeof r.data === 'string' ? JSON.parse(r.data) : r.data).toEqual({ marker: 'first' });
      expect(await engine.executeRaw(`SELECT 1 FROM persistence_effects WHERE request_id = $1::uuid`, [unknownRequest])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_effects WHERE request_id = $1::uuid`, [request]);
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE id = $1::uuid`, [request]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [source]);
    }
  },
  listActiveFactsForEntity: async () => {
    // Returns an entity's unexpired, unlapsed facts highest confidence first, capped at the limit; expired and lapsed facts are left out.
    const src = 'smoke-p6-g5-entity-facts';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listActiveFactsForEntity(src, 'smoke-p6-g5/ent', 10)).toEqual([]);
      const base = { source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/ent' };
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 low', confidence: 0.2, context: 'ctx-low' }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 high', confidence: 0.9 }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 mid', confidence: 0.5 }, { source_id: src });
      await engine.insertFact({ ...base, fact: 'smoke-p6-g5 lapsed', confidence: 1, valid_until: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      const gone = await engine.insertFact({ ...base, fact: 'smoke-p6-g5 expired', confidence: 1 }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [gone.id]);
      const all = await engine.listActiveFactsForEntity(src, 'smoke-p6-g5/ent', 10);
      expect(all.map((r) => r.fact)).toEqual(['smoke-p6-g5 high', 'smoke-p6-g5 mid', 'smoke-p6-g5 low']);
      expect(all[2]!.context).toBe('ctx-low');
      expect(all[0]!.context).toBeNull();
      expect((await engine.listActiveFactsForEntity(src, 'smoke-p6-g5/ent', 1)).map((r) => r.fact)).toEqual(['smoke-p6-g5 high']);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  listBeliefCarrierEvents: async () => {
    // Lists the source's fact, take and link events after the cursor that carry a context or resolution source, in id order; page events and empty carriers are left out.
    const src = 'smoke-p6-g6-bel-car';
    const ev = async (o: { key: string; kind?: string; subject?: string; lifetime?: string | null; value?: unknown; hash?: string | null; prior?: string | null; fp?: string | null; purged?: boolean }) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash, purged)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, $7::text::jsonb, $8, $9, $10) RETURNING id`,
        [`${src}:${o.key}`, src, o.lifetime ?? null, o.kind ?? 'fact', o.subject ?? o.key, o.fp ?? null, o.value === undefined ? null : JSON.stringify(o.value), o.hash ?? null, o.prior ?? null, o.purged ?? false]))[0].id);
    try {
      const f = await ev({ key: 'f', kind: 'fact', value: { context: 'ctx one' } });
      const t = await ev({ key: 't', kind: 'take', value: { resolved_source: 'src two' } });
      const l = await ev({ key: 'l', kind: 'link', value: { context: 'ctx three' } });
      await ev({ key: 'p', kind: 'page', value: { context: 'ignored page' } });
      await ev({ key: 'e', kind: 'fact', value: { context: '' } });
      await ev({ key: 'n', kind: 'fact', value: null });
      const rows = await engine.listBeliefCarrierEvents(src, 0);
      expect(rows.map((r) => Number(r.id))).toEqual([f, t, l]);
      expect(rows[0]).toMatchObject({ subject_kind: 'fact', subject_key: 'f', context: 'ctx one', resolved_source: null });
      expect(rows[1]).toMatchObject({ subject_kind: 'take', context: null, resolved_source: 'src two' });
      expect((await engine.listBeliefCarrierEvents(src, f)).map((r) => Number(r.id))).toEqual([t, l]);
      expect(await engine.listBeliefCarrierEvents(src, l)).toEqual([]);
      expect(await engine.listBeliefCarrierEvents('smoke-p6-g6-bel-car-none', 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
  listBeliefQuotingRows: async () => {
    // Lists the source's live rows after the cursor whose carrying field is non-empty (a fact's context, a take's resolution source, a link's context), in id order; expired or empty rows and other sources are left out.
    const src = 'smoke-p6-g6-src-quo';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const mk = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'body.' }, { sourceId: src });
      const page = await mk('smoke-p6-g6/quo');
      const other = await mk('smoke-p6-g6/quo-other');
      // facts: an unexpired fact with a context counts; an expired one and one without a context do not.
      const live = await engine.insertFact({ fact: 'smoke-p6-g6 quo live', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/quo', context: 'quoted context' }, { source_id: src });
      const dead = await engine.insertFact({ fact: 'smoke-p6-g6 quo dead', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/quo', context: 'old context' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g6 quo bare', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/quo' }, { source_id: src });
      await engine.executeRaw('UPDATE facts SET expired_at = now() WHERE id = $1', [dead.id]);
      const facts = await engine.listBeliefQuotingRows('facts', src, 0);
      expect(facts.map((r) => [Number(r.id), r.slug, r.text])).toEqual([[live.id, 'smoke-p6-g6/quo', 'quoted context']]);
      expect(await engine.listBeliefQuotingRows('facts', src, live.id)).toEqual([]);
      // takes: only a take with a resolution source.
      await engine.addTakesBatch([1, 2].map((n) => ({ page_id: page.id, row_num: n, claim: `smoke-p6-g6 quo ${n}`, kind: 'take' as const, holder: 'world', weight: 0.5 })));
      await engine.executeRaw(`UPDATE takes SET resolved_source = 'resolved by smoke' WHERE page_id = $1 AND row_num = 1`, [page.id]);
      const takes = await engine.listBeliefQuotingRows('takes', src, 0);
      expect(takes.map((r) => [r.slug, r.text])).toEqual([['smoke-p6-g6/quo', 'resolved by smoke']]);
      // links: only a link with a context, named by its from page.
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context) VALUES ($1, $2, 'mentions', 'link context'), ($2, $1, 'mentions', '')`, [page.id, other.id]);
      const links = await engine.listBeliefQuotingRows('links', src, 0);
      expect(links.map((r) => [r.slug, r.text])).toEqual([['smoke-p6-g6/quo', 'link context']]);
      expect(await engine.listBeliefQuotingRows('links', 'smoke-p6-g6-src-quo-none', 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
  listDerivedOriginParks: async () => {
    // Only a park whose page is still a tombstone is listed: an unknown op is empty, and a park for a page that is not there is skipped.
    const op = 'smoke-g00-derived-origin';
    try {
      expect(await engine.listDerivedOriginParks(op)).toEqual([]);
      await engine.writeOpCheckpointRecords(op, [{ fingerprint: '2147483000', record: { smoke: 'g00' } }]);
      expect(await engine.listDerivedOriginParks(op)).toEqual([]);
      // A live seeded page is no tombstone either.
      await engine.writeOpCheckpointRecords(op, [{ fingerprint: String(fundAPageId), record: { smoke: 'g00' } }]);
      expect(await engine.listDerivedOriginParks(op)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },

  listDerivedStreamSlugs: async () => {
    // Maps fact, take and page ids of the source to their stream refs and slugs; ids of another source or no ids list nothing.
    const src = 'smoke-p6-g6-src-dss';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/dss', { type: 'note', title: 'Dss', compiled_truth: 'body.' }, { sourceId: src });
      const fact = await engine.insertFact({ fact: 'smoke-p6-g6 dss fact', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/dss-entity' }, { source_id: src });
      await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'smoke-p6-g6 dss take', kind: 'take', holder: 'world', weight: 0.5 }]);
      const take = (await engine.listTakes({ page_id: page.id }))[0];
      const rows = await engine.listDerivedStreamSlugs(src, [fact.id], [take.id], [page.id]);
      expect([...rows].sort((a, b) => (a.ref < b.ref ? -1 : 1))).toEqual([
        { ref: `facts:${fact.id}`, slug: 'smoke-p6-g6/dss-entity' },
        { ref: `pages:${page.id}`, slug: 'smoke-p6-g6/dss' },
        { ref: `takes:${take.id}`, slug: 'smoke-p6-g6/dss' },
      ]);
      expect(await engine.listDerivedStreamSlugs('smoke-p6-g6-src-dss-none', [fact.id], [take.id], [page.id])).toEqual([]);
      expect(await engine.listDerivedStreamSlugs(src, [], [], [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
  listFenceCandidateRecords: async () => {
    // Lists the candidate records of live source incarnations of the op in fingerprint byte order, only the named sources' when given; a record naming a stale incarnation or another op is left out.
    const op = 'smoke-listFenceCandidateRecords';
    const sources = ['smoke-listFenceCandidateRecords-a', 'smoke-listFenceCandidateRecords-b'];
    try {
      for (const id of sources) await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [id]);
      const incarnations = new Map((await engine.executeRaw<{ id: string; incarnation: string }>(
        `SELECT id, incarnation::text AS incarnation FROM sources WHERE id = ANY($1::text[])`, [sources])).map((r) => [r.id, r.incarnation]));
      const insert = (opName: string, fingerprint: string, sourceId: string, incarnation: string) => engine.executeRaw(
        `INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ($1, $2, $3::text::jsonb)`,
        [opName, fingerprint, JSON.stringify([{ version: 1, source_id: sourceId, incarnation, key: fingerprint }])]);
      await insert(op, 'b-key', sources[1], incarnations.get(sources[1])!);
      await insert(op, 'a-key', sources[0], incarnations.get(sources[0])!);
      await insert(op, 'stale', sources[0], 'c0000000-0000-4000-8000-00000000dead');
      await insert('smoke-listFenceCandidateRecords-other-op', 'other', sources[0], incarnations.get(sources[0])!);
      const keys = async (ids?: string[]) => (await engine.listFenceCandidateRecords(op, ids)).map((r) => (r as unknown as { key: string }).key);
      expect(await keys()).toEqual(['a-key', 'b-key']);
      expect(await keys([sources[1]])).toEqual(['b-key']);
      expect(await keys(['smoke-listFenceCandidateRecords-none'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op LIKE 'smoke-listFenceCandidateRecords%'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id LIKE 'smoke-listFenceCandidateRecords-%'`);
    }
  },
  listFenceCensusPagesById: async () => {
    // A source's pages come back by id after the cursor, at most the limit; the bodies are returned only for a live page that mentions a fence marker.
    const src = 'smoke-p6-g2-fence-byid';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const plain = await engine.putPage('smoke/p6-g2/plain', { type: 'note', title: 'Plain', compiled_truth: 'no marker here.' }, { sourceId: src });
      const fenced = await engine.putPage('smoke/p6-g2/fenced', { type: 'note', title: 'Fenced', compiled_truth: 'x\n<!--- gbrain:facts:begin -->\ny' }, { sourceId: src });
      const rows = await engine.listFenceCensusPagesById(src, 0, 10);
      expect(rows.map((r) => r.slug)).toEqual(['smoke/p6-g2/plain', 'smoke/p6-g2/fenced']);
      expect(rows.map((r) => Number(r.id))).toEqual([plain.id, fenced.id]);
      expect(rows[0]).toMatchObject({ live: true, compiled_truth: null, timeline: null });
      expect(rows[1]!.live).toBe(true);
      expect(rows[1]!.compiled_truth).toContain('gbrain:facts:');
      expect((await engine.listFenceCensusPagesById(src, plain.id, 10)).map((r) => r.slug)).toEqual(['smoke/p6-g2/fenced']);
      expect(await engine.listFenceCensusPagesById(src, 0, 1)).toHaveLength(1);
      expect(await engine.listFenceCensusPagesById('smoke-p6-g2-no-such-source', 0, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  listFenceCensusPagesUpdated: async () => {
    // Pages updated at or after the lower bound come back by (updated_at, id), resuming strictly after the cursor, at most the limit.
    const src = 'smoke-p6-g2-fence-updated';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const a = await engine.putPage('smoke/p6-g2/old', { type: 'note', title: 'Old', compiled_truth: 'old.' }, { sourceId: src });
      const b = await engine.putPage('smoke/p6-g2/mid', { type: 'note', title: 'Mid', compiled_truth: 'mid.' }, { sourceId: src });
      const c = await engine.putPage('smoke/p6-g2/new', { type: 'note', title: 'New', compiled_truth: 'new.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET updated_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [a.id]);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2020-01-02T00:00:00Z' WHERE id = $1`, [b.id]);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2020-01-03T00:00:00Z' WHERE id = $1`, [c.id]);
      const all = await engine.listFenceCensusPagesUpdated(src, '2020-01-01T00:00:00Z', null, 10);
      expect(all.map((r) => Number(r.id))).toEqual([a.id, b.id, c.id]);
      const later = await engine.listFenceCensusPagesUpdated(src, '2020-01-02T00:00:00Z', null, 10);
      expect(later.map((r) => Number(r.id))).toEqual([b.id, c.id]);
      const after = await engine.listFenceCensusPagesUpdated(src, '2020-01-01T00:00:00Z', { at: '2020-01-02T00:00:00Z', id: b.id }, 10);
      expect(after.map((r) => Number(r.id))).toEqual([c.id]);
      expect(await engine.listFenceCensusPagesUpdated(src, '2020-01-01T00:00:00Z', null, 2)).toHaveLength(2);
      expect(await engine.listFenceCensusPagesUpdated(src, '2030-01-01T00:00:00Z', null, 10)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  listFenceCensusSources: async () => {
    // Live sources with an incarnation, by id; a source list narrows it, an unknown id matches nothing.
    const all = await engine.listFenceCensusSources(null);
    const def = all.find((s) => s.id === 'default');
    expect(def).toBeDefined();
    expect(def!.incarnation).toMatch(/^[0-9a-f-]{36}$/);
    expect(def!.local_path).toBeNull();
    expect(all.map((s) => s.id)).toEqual([...all.map((s) => s.id)].sort());
    expect((await engine.listFenceCensusSources(['default'])).map((s) => s.id)).toEqual(['default']);
    expect(await engine.listFenceCensusSources(['smoke-g00-no-such-source'])).toEqual([]);
    expect(await engine.listFenceCensusSources([])).toEqual([]);
  },

  listFenceRetireCandidates: async () => {
    // A fact the incoming fence does not hold at the same row number, claim and visibility is a candidate; a matching one is not.
    const src = 'smoke-g00-fence-retire';
    const slug = 'smoke-g00/fence-page';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const out = await engine.insertFacts(
        [
          { row_num: 1, source_markdown_slug: slug, fact: 'smoke-g00 fence fact one', source: 'smoke-g00', visibility: 'private' },
          { row_num: 2, source_markdown_slug: slug, fact: 'smoke-g00 fence fact two', source: 'smoke-g00', visibility: 'private' },
        ],
        { source_id: src });
      expect(out.inserted).toBe(2);
      // No incoming fence: both rows would retire, in row-number order.
      const none = await engine.listFenceRetireCandidates({ sourceId: src, slug, incoming: '[]' });
      expect(none.map((c) => c.id)).toEqual(out.ids);
      expect(none.map((c) => c.row_num)).toEqual([1, 2]);
      // The fence holds row 1 unchanged: only row 2 is a candidate.
      const held = await engine.listFenceRetireCandidates({
        sourceId: src, slug, incoming: JSON.stringify([{ row_num: 1, fact: 'smoke-g00 fence fact one', visibility: 'private' }]) });
      expect(held.map((c) => c.id)).toEqual([out.ids[1]]);
      // Another slug has no facts.
      expect(await engine.listFenceRetireCandidates({ sourceId: src, slug: 'smoke-g00/other', incoming: '[]' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

  listHeldGenerationRows: async () => {
    // Lists the held generation rows of a kind in the given sources in id order, with hold, pin, attempts and the proposal's length (null without one), narrowed by run, owner key, id or a `since` instant; live rows, another kind and an unzoned `since` are refused or left out.
    const kind = 'smoke-listHeldGenerationRows';
    const other = 'smoke-listHeldGenerationRows-other';
    const insert = async (k: string, owner: string, state: string, o: { run: string; at: string; proposal: string | null; reason: string | null; attempts: number }) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, run_id, operation_id, hold_id, input_pin, held_reason, proposal, proposal_bytes, attempts, item_set_hash, created_at)
       VALUES ('default', $1, $2, 1, $3, $4, 'smoke-op', $5, $6, $7, $8::text::jsonb, $9, $10, 'smoke-hash', $11::timestamptz) RETURNING id`,
      [k, owner, state, o.run, state === 'held' ? `hold-${owner}` : null, state === 'held' ? `pin-${owner}` : null, o.reason, o.proposal, o.proposal === null ? null : o.proposal.length, o.attempts, o.at]))[0]!.id);
    try {
      const k1 = await insert(kind, 'k1', 'held', { run: 'ra', at: '2026-01-01T00:00:00Z', proposal: '[{"slug":"a"},{"slug":"b"}]', reason: 'shrunk', attempts: 1 });
      const k2 = await insert(kind, 'k2', 'held', { run: 'rb', at: '2026-02-01T00:00:00Z', proposal: null, reason: 'no_proof', attempts: 2 });
      const k3 = await insert(kind, 'k3', 'held', { run: 'ra', at: '2026-03-01T00:00:00Z', proposal: '[{"slug":"c"}]', reason: 'shrunk', attempts: 0 });
      await insert(kind, 'k4', 'live', { run: 'ra', at: '2026-03-01T00:00:00Z', proposal: null, reason: null, attempts: 0 });
      const otherId = await insert(other, 'k1', 'held', { run: 'ra', at: '2026-01-01T00:00:00Z', proposal: '[]', reason: 'shrunk', attempts: 0 });
      const view = (rows: Awaited<ReturnType<typeof engine.listHeldGenerationRows>>) => rows.map((r) => [Number(r.id), r.owner_key]);
      const all = await engine.listHeldGenerationRows(['default'], kind, {});
      expect(view(all)).toEqual([[k1, 'k1'], [k2, 'k2'], [k3, 'k3']]);
      expect(all[0]).toMatchObject({ source_id: 'default', owner_key: 'k1', held_reason: 'shrunk', hold_id: 'hold-k1', input_pin: 'pin-k1' });
      expect(all.map((r) => [Number(r.attempts), r.items === null ? null : Number(r.items), r.held_reason])).toEqual([[1, 2, 'shrunk'], [2, null, 'no_proof'], [0, 1, 'shrunk']]);
      expect(all[1]!.proposal_bytes).toBeNull();
      expect(view(await engine.listHeldGenerationRows(['default'], kind, { runId: 'ra' }))).toEqual([[k1, 'k1'], [k3, 'k3']]);
      expect(view(await engine.listHeldGenerationRows(['default'], kind, { ownerKey: 'k2' }))).toEqual([[k2, 'k2']]);
      expect(view(await engine.listHeldGenerationRows(['default'], kind, { id: k3 }))).toEqual([[k3, 'k3']]);
      expect(view(await engine.listHeldGenerationRows(['default'], kind, { since: '2026-01-15T00:00:00Z' }))).toEqual([[k2, 'k2'], [k3, 'k3']]);
      expect(view(await engine.listHeldGenerationRows(['default'], kind, { runId: 'ra', since: '2026-02-15T00:00:00+00:00', ownerKey: 'k3', id: k3 }))).toEqual([[k3, 'k3']]);
      expect(await engine.listHeldGenerationRows(['default'], kind, { runId: 'rb', ownerKey: 'k1' })).toEqual([]);
      expect(view(await engine.listHeldGenerationRows(['default'], other, {}))).toEqual([[otherId, 'k1']]);
      expect(await engine.listHeldGenerationRows([], kind, {})).toEqual([]);
      expect(await engine.listHeldGenerationRows(['smoke-listHeldGenerationRows-none'], kind, {})).toEqual([]);
      await expect(engine.listHeldGenerationRows(['default'], kind, { since: '2026-01-01' })).rejects.toThrow(/since must be an ISO 8601 instant with a zone/);
    } finally {
      await engine.executeRaw(`DELETE FROM derived_generations WHERE kind LIKE 'smoke-listHeldGenerationRows%'`);
    }
  },
  listHostConsumerRows: async () => {
    // Lists a host's consumer rows in start order with text ids and age fields, only that host's; a host with none answers [].
    const uuid = (n: number) => `c0f00000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
    const [host, otherHost, emptyHost] = [uuid(1), uuid(2), uuid(3)];
    try {
      const insert = (hostId: string, pid: number, nonce: string, ageSeconds: number) => engine.executeRaw(
        `INSERT INTO persistence_consumers (host_id, pid, nonce, kind, mode, started_at, renewed_at, host_json_path, persistence_home, version)
         VALUES ($1::uuid, $2, $3, 'serve', 'full', now() - ($4::integer * interval '1 second'), now(), '/smoke/host.json', '/smoke', 'smoke-version')`, [hostId, pid, nonce, ageSeconds]);
      await insert(host, 20, 'smoke-listHostConsumerRows-new', 10);
      await insert(host, 10, 'smoke-listHostConsumerRows-old', 600);
      await insert(otherHost, 30, 'smoke-listHostConsumerRows-other', 10);
      const rows = await engine.listHostConsumerRows(host);
      expect(rows.map((r) => [r.host_id, r.pid, r.nonce, r.kind, r.mode, r.version])).toEqual([
        [host, 10, 'smoke-listHostConsumerRows-old', 'serve', 'full', 'smoke-version'],
        [host, 20, 'smoke-listHostConsumerRows-new', 'serve', 'full', 'smoke-version'],
      ]);
      expect(Number(rows[0].age_ms)).toBeGreaterThanOrEqual(599_000);
      expect(Number(rows[1].age_ms)).toBeLessThan(60_000);
      expect(typeof rows[0].renewed_at).toBe('string');
      expect(await engine.listHostConsumerRows(otherHost, { direct: true })).toHaveLength(1);
      expect(await engine.listHostConsumerRows(emptyHost)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_consumers WHERE nonce LIKE 'smoke-listHostConsumerRows-%'`);
    }
  },
  listKnownBeliefSubjectKeys: async () => {
    // Answers the subject keys among the given ones that have an event in the source, each once; other sources' events and no keys answer none.
    const src = 'smoke-p6-g6-bel-key';
    const ev = async (o: { key: string; kind?: string; subject?: string; lifetime?: string | null; value?: unknown; hash?: string | null; prior?: string | null; fp?: string | null; purged?: boolean }) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash, purged)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, $7::text::jsonb, $8, $9, $10) RETURNING id`,
        [`${src}:${o.key}`, src, o.lifetime ?? null, o.kind ?? 'fact', o.subject ?? o.key, o.fp ?? null, o.value === undefined ? null : JSON.stringify(o.value), o.hash ?? null, o.prior ?? null, o.purged ?? false]))[0].id);
    try {
      await ev({ key: 'a1', subject: 'subject-a' });
      await ev({ key: 'a2', subject: 'subject-a' });
      await ev({ key: 'b1', subject: 'subject-b' });
      expect((await engine.listKnownBeliefSubjectKeys(src, ['subject-a', 'subject-b', 'subject-none'])).sort()).toEqual(['subject-a', 'subject-b']);
      expect(await engine.listKnownBeliefSubjectKeys(src, ['subject-a'])).toEqual(['subject-a']);
      expect(await engine.listKnownBeliefSubjectKeys('smoke-p6-g6-bel-key-none', ['subject-a'])).toEqual([]);
      expect(await engine.listKnownBeliefSubjectKeys(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
  listLifetimeClaimEvents: async () => {
    // Lists fact and take events of the given lifetimes after the cursor in id order, with the recorded claim (fact, else claim) and fingerprint; page events and other lifetimes are left out.
    const src = 'smoke-p6-g6-bel-life';
    const ev = async (o: { key: string; kind?: string; subject?: string; lifetime?: string | null; value?: unknown; hash?: string | null; prior?: string | null; fp?: string | null; purged?: boolean }) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash, purged)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, $7::text::jsonb, $8, $9, $10) RETURNING id`,
        [`${src}:${o.key}`, src, o.lifetime ?? null, o.kind ?? 'fact', o.subject ?? o.key, o.fp ?? null, o.value === undefined ? null : JSON.stringify(o.value), o.hash ?? null, o.prior ?? null, o.purged ?? false]))[0].id);
    try {
      const [l1, l2] = ['00000000-0000-4000-8000-0000000006e1', '00000000-0000-4000-8000-0000000006e2'];
      const f = await ev({ key: 'f', kind: 'fact', lifetime: l1, value: { fact: 'claim from fact' }, fp: 'fp-f' });
      const t = await ev({ key: 't', kind: 'take', lifetime: l1, value: { claim: 'claim from take' }, fp: 'fp-t' });
      await ev({ key: 'p', kind: 'page', lifetime: l1, value: { fact: 'page event' } });
      await ev({ key: 'o', kind: 'fact', lifetime: l2, value: { fact: 'other lifetime' } });
      const bare = await ev({ key: 'b', kind: 'fact', lifetime: l1, value: null });
      const rows = await engine.listLifetimeClaimEvents(src, [l1], 0);
      expect(rows.map((r) => [Number(r.id), r.claim, r.claim_fp])).toEqual([[f, 'claim from fact', 'fp-f'], [t, 'claim from take', 'fp-t'], [bare, null, null]]);
      expect((await engine.listLifetimeClaimEvents(src, [l1], t)).map((r) => Number(r.id))).toEqual([bare]);
      expect(await engine.listLifetimeClaimEvents(src, [], 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
  listLiveFencePageIds: async () => {
    // Empty input short-circuits; only the ids of pages that exist and are not soft-deleted come back.
    const src = 'smoke-p6-g2-fence-live';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const live = await engine.putPage('smoke/p6-g2/live', { type: 'note', title: 'Live', compiled_truth: 'live.' }, { sourceId: src });
      const dead = await engine.putPage('smoke/p6-g2/dead', { type: 'note', title: 'Dead', compiled_truth: 'dead.' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [dead.id]);
      expect(await engine.listLiveFencePageIds([])).toEqual([]);
      expect(await engine.listLiveFencePageIds([live.id, dead.id, 987_654_321])).toEqual([live.id]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  listLivePageTitles: async () => {
    // Returns the slug and title of each named live page of the source; unknown slugs and another source's pages are left out.
    const rows = await engine.listLivePageTitles('default', ['wiki/vc/fund-a', 'wiki/biology/cells', 'smoke-p6-g5/missing']);
    expect([...rows].sort((a, b) => a.slug.localeCompare(b.slug))).toEqual([
      { slug: 'wiki/biology/cells', title: 'Cells' },
      { slug: 'wiki/vc/fund-a', title: 'Fund A' },
    ]);
    expect(await engine.listLivePageTitles('smoke-p6-g5-no-such-source', ['wiki/vc/fund-a'])).toEqual([]);
    expect(await engine.listLivePageTitles('default', [])).toEqual([]);
  },
  listLiveSlugSourceIds: async () => {
    // The sources holding a live page at the slug; an unknown slug has none.
    expect(await engine.listLiveSlugSourceIds('wiki/vc/fund-a')).toEqual(['default']);
    expect(await engine.listLiveSlugSourceIds('smoke-g00/no-such-page')).toEqual([]);
  },

  listMissingPreimages: async () => {
    // Answers the 1-based positions of the (page, revision) pairs no version of the page holds; held pairs and empty input answer none.
    const src = 'smoke-p6-g6-src-mpi';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/mpi', { type: 'note', title: 'Mpi', compiled_truth: 'body.' }, { sourceId: src });
      await engine.createVersion('smoke-p6-g6/mpi', { sourceId: src });
      const [held] = await engine.executeRaw<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM page_versions WHERE page_id = $1', [page.id]);
      const absent = '00000000-0000-4000-8000-0000000006f1';
      expect(await engine.listMissingPreimages([page.id, page.id], [held.revision, absent])).toEqual([2]);
      expect(await engine.listMissingPreimages([page.id], [held.revision])).toEqual([]);
      expect(await engine.listMissingPreimages([page.id + 999_999, page.id], [held.revision, held.revision])).toEqual([1]);
      expect(await engine.listMissingPreimages([], [])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
  listPageBeliefLifetimes: async () => {
    // Lists the page's lifetimes: the open one at the slug with no page hint, and every one hinted at the page; other slugs and sources are left out.
    const src = 'smoke-p6-g6-bel-lt';
    try {
      const [open, hinted, otherSlug, otherSource] = ['00000000-0000-4000-8000-000000000701', '00000000-0000-4000-8000-000000000702', '00000000-0000-4000-8000-000000000703', '00000000-0000-4000-8000-000000000704'];
      const inc = '00000000-0000-4000-8000-0000000006d0';
      await engine.executeRaw(
        `INSERT INTO belief_page_lifetimes (page_lifetime, source_id, source_incarnation, slug, page_id, ended_at) VALUES
           ($1::uuid, $5, $6::uuid, 'smoke-p6-g6/lt', NULL, NULL),
           ($2::uuid, $5, $6::uuid, 'smoke-p6-g6/lt-old', 424242, now()),
           ($3::uuid, $5, $6::uuid, 'smoke-p6-g6/lt-other', NULL, NULL),
           ($4::uuid, 'smoke-p6-g6-bel-lt-other', $6::uuid, 'smoke-p6-g6/lt', NULL, now())`, [open, hinted, otherSlug, otherSource, src, inc]);
      expect((await engine.listPageBeliefLifetimes(src, 'smoke-p6-g6/lt', 424242)).sort()).toEqual([open, hinted].sort());
      expect(await engine.listPageBeliefLifetimes(src, 'smoke-p6-g6/lt', 7)).toEqual([open]);
      expect(await engine.listPageBeliefLifetimes(src, 'smoke-p6-g6/lt-absent', 7)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_page_lifetimes WHERE source_id = $1', [src]);
    }
  },
  listPagePurgeLiveClaims: async () => {
    // Lists each distinct claim of the page's fenced facts and its takes with its gbrain_fact_fingerprint, as one union; another page's facts and no-match slugs list nothing.
    const src = 'smoke-p6-g6-src-plc';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const page = await engine.putPage('smoke-p6-g6/plc', { type: 'note', title: 'Plc', compiled_truth: 'body.' }, { sourceId: src });
      const fact = await engine.insertFact({ fact: 'smoke-p6-g6 plc shared claim', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/plc' }, { source_id: src });
      const stray = await engine.insertFact({ fact: 'smoke-p6-g6 plc other page claim', source: 'smoke-p6-g6', entity_slug: 'smoke-p6-g6/plc' }, { source_id: src });
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [fact.id, 'smoke-p6-g6/plc']);
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [stray.id, 'smoke-p6-g6/plc-other']);
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'smoke-p6-g6 plc shared claim', kind: 'take', holder: 'world', weight: 0.5 },
        { page_id: page.id, row_num: 2, claim: 'smoke-p6-g6 plc take only', kind: 'take', holder: 'world', weight: 0.5 },
      ]);
      const rows = await engine.listPagePurgeLiveClaims(src, 'smoke-p6-g6/plc', page.id);
      expect([...rows.map((r) => r.claim)].sort()).toEqual(['smoke-p6-g6 plc shared claim', 'smoke-p6-g6 plc take only']);
      for (const r of rows) {
        const [fp] = await engine.executeRaw<{ fp: string }>('SELECT gbrain_fact_fingerprint($1) AS fp', [r.claim]);
        expect(r.fp).toBe(fp!.fp);
      }
      expect(await engine.listPagePurgeLiveClaims(src, 'smoke-p6-g6/plc-none', 2147483000)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
  listPageVersionFenceBodies: async () => {
    // Lists the page's versions after the cursor in id order as {id, compiled_truth, timeline}; a cursor at the last id or a page with no versions lists nothing.
    const src = 'smoke-p6-g6-src-pvf';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [src]);
    try {
      const slug = 'smoke-p6-g6/pvf';
      const page = await engine.putPage(slug, { type: 'note', title: 'Pvf', compiled_truth: 'first body.', timeline: '- 2024-01-01 first' }, { sourceId: src });
      const v1 = await engine.createVersion(slug, { sourceId: src });
      await engine.putPage(slug, { type: 'note', title: 'Pvf', compiled_truth: 'second body.', timeline: '- 2024-02-02 second' }, { sourceId: src });
      const v2 = await engine.createVersion(slug, { sourceId: src });
      const all = await engine.listPageVersionFenceBodies(page.id, 0);
      const mine = all.filter((r) => [v1.id, v2.id].includes(Number(r.id)));
      expect(mine.map((r) => Number(r.id))).toEqual([v1.id, v2.id].sort((a, b) => a - b));
      expect(all.map((r) => Number(r.id))).toEqual([...all.map((r) => Number(r.id))].sort((a, b) => a - b));
      expect(Object.keys(all[0]!).sort()).toEqual(['compiled_truth', 'id', 'timeline']);
      expect(mine.some((r) => r.compiled_truth === 'first body.')).toBe(true);
      const lo = Math.min(v1.id, v2.id);
      const hi = Math.max(v1.id, v2.id);
      expect((await engine.listPageVersionFenceBodies(page.id, lo)).map((r) => Number(r.id))).toContain(hi);
      expect((await engine.listPageVersionFenceBodies(page.id, lo)).map((r) => Number(r.id))).not.toContain(lo);
      expect(await engine.listPageVersionFenceBodies(page.id, hi)).toEqual([]);
      expect(await engine.listPageVersionFenceBodies(2147483000, 0)).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [src]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [src]);
    }
  },
  listPagesForPurgeRewrite: async () => {
    // Returns the source's pages with the given ids as whole rows in slug byte order, each with its sorted tags as purge_tags; other sources' pages and unlisted ids are left out.
    const src = 'smoke-p6-g3-rewrite-list';
    const other = 'smoke-p6-g3-rewrite-list-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const b = await engine.putPage('smoke-p6-g3/rw-b', { type: 'note', title: 'Smoke rw b', compiled_truth: 'body b' }, { sourceId: src });
      const a = await engine.putPage('smoke-p6-g3/rw-a', { type: 'note', title: 'Smoke rw a', compiled_truth: 'body a' }, { sourceId: src });
      const skipped = await engine.putPage('smoke-p6-g3/rw-skipped', { type: 'note', title: 'Smoke rw skipped', compiled_truth: 'skipped' }, { sourceId: src });
      const c = await engine.putPage('smoke-p6-g3/rw-c', { type: 'note', title: 'Smoke rw c', compiled_truth: 'body c' }, { sourceId: other });
      await engine.executeRaw(`INSERT INTO tags(page_id, tag) VALUES ($1, 'beta'), ($1, 'alpha')`, [a.id]);
      const rows = await engine.listPagesForPurgeRewrite(src, [b.id, a.id, c.id]);
      expect(rows.map((r) => r.slug)).toEqual(['smoke-p6-g3/rw-a', 'smoke-p6-g3/rw-b']);
      expect(rows[0]).toMatchObject({ id: a.id, title: 'Smoke rw a', compiled_truth: 'body a', purge_tags: ['alpha', 'beta'] });
      expect(rows[1]!.purge_tags).toEqual([]);
      expect(rows.some((r) => r.id === skipped.id)).toBe(false);
      expect(await engine.listPagesForPurgeRewrite(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
  listPendingSegmentedProjections: async () => {
    // A fresh brain queues no segmented projection, so the read returns an empty list for any filter.
    expect(await engine.listPendingSegmentedProjections({ limit: 5 })).toEqual([]);
    expect(await engine.listPendingSegmentedProjections({ limit: 5, retryCooldown: false, reasons: ['canonical_change'] })).toEqual([]);
  },
  listPurgeCarrierVersions: async () => {
    // Lists the source's versions among the ids in id order with their page, slug, no-caller visibility and bodies; another source's version and no ids list nothing.
    const src = 'smoke-p6-g6-src-pcv';
    const otherSrc = 'smoke-p6-g6-src-pcv-o';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1), ($2, $2)', [src, otherSrc]);
    try {
      const mine = await engine.putPage('smoke-p6-g6/pcv', { type: 'note', title: 'Pcv', compiled_truth: 'carrier body.', timeline: '- 2024-01-01 carrier' }, { sourceId: src });
      await engine.putPage('smoke-p6-g6/pcv-other', { type: 'note', title: 'Pcv other', compiled_truth: 'foreign body.' }, { sourceId: otherSrc });
      const v = await engine.createVersion('smoke-p6-g6/pcv', { sourceId: src });
      const foreign = await engine.createVersion('smoke-p6-g6/pcv-other', { sourceId: otherSrc });
      const rows = await engine.listPurgeCarrierVersions(src, [v.id, foreign.id]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ slug: 'smoke-p6-g6/pcv', visible: true, compiled_truth: 'carrier body.', timeline: '- 2024-01-01 carrier' });
      expect(Number(rows[0]!.page_id)).toBe(mine.id);
      expect(await engine.listPurgeCarrierVersions(src, [])).toEqual([]);
      expect(await engine.listPurgeCarrierVersions(src, [foreign.id])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id IN ($1, $2)', [src, otherSrc]);
      await engine.executeRaw('DELETE FROM sources WHERE id IN ($1, $2)', [src, otherSrc]);
    }
  },
  listPurgeMatchCandidates: async () => {
    // Returns the source's facts containing the text case-insensitively, in id order, at most 25, each cut to 160 characters with its expired flag; other sources are not matched.
    const src = 'smoke-p6-g3-match';
    const other = 'smoke-p6-g3-match-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const ids: number[] = [];
      for (let i = 0; i < 26; i++) {
        const fact = i === 0 ? `Smoke-P6-G3 MATCH ${'y'.repeat(200)}` : `smoke-p6-g3 match number ${i}`;
        ids.push((await engine.insertFact({ fact, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src })).id);
      }
      await engine.insertFact({ fact: 'smoke-p6-g3 match elsewhere', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: other });
      await engine.insertFact({ fact: 'smoke-p6-g3 not a hit', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [ids[1]]);
      const rows = await engine.listPurgeMatchCandidates(src, 'SMOKE-p6-G3 match');
      expect(rows).toHaveLength(25);
      expect(rows.map((r) => r.id)).toEqual(ids.slice(0, 25));
      expect(rows[0]!.fact).toHaveLength(160);
      expect(rows[0]).toMatchObject({ entity_slug: 'smoke-p6-g3/e', expired: false });
      expect(['private', 'world']).toContain(rows[0]!.visibility);
      expect(rows[1]!.expired).toBe(true);
      expect((await engine.listPurgeMatchCandidates(src, 'smoke-p6-g3 not a hit')).map((r) => r.fact)).toEqual(['smoke-p6-g3 not a hit']);
      expect(await engine.listPurgeMatchCandidates(src, 'smoke-p6-g3 no such text')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
  listPurgePagesById: async () => {
    // Returns slug, page id and knowledge revision for the source's pages with the given ids only; another source's id and an empty list return nothing.
    const src = 'smoke-p6-g3-purge-pages';
    const other = 'smoke-p6-g3-purge-pages-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const a = await engine.putPage('smoke-p6-g3/pp-a', { type: 'note', title: 'Smoke pp a', compiled_truth: 'a' }, { sourceId: src });
      const b = await engine.putPage('smoke-p6-g3/pp-b', { type: 'note', title: 'Smoke pp b', compiled_truth: 'b' }, { sourceId: src });
      const c = await engine.putPage('smoke-p6-g3/pp-c', { type: 'note', title: 'Smoke pp c', compiled_truth: 'c' }, { sourceId: other });
      const rows = (await engine.listPurgePagesById(src, [a.id, b.id, c.id])).sort((x, y) => x.slug.localeCompare(y.slug));
      expect(rows.map((r) => [r.slug, r.page_id])).toEqual([['smoke-p6-g3/pp-a', a.id], ['smoke-p6-g3/pp-b', b.id]]);
      const rev = (await engine.executeRaw<{ r: string }>(`SELECT knowledge_revision::text AS r FROM pages WHERE id = $1`, [a.id]))[0]!.r;
      expect(rows[0]!.revision).toBe(rev);
      expect(await engine.listPurgePagesById(src, [c.id])).toEqual([]);
      expect(await engine.listPurgePagesById(src, [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
  listPurgeVersionBodies: async () => {
    // Reads a source's inline page versions in id order after the cursor: every version of a listed page, plus other versions whose text, title or frontmatter carries the claim; other sources and non-inline bodies are left out.
    const src = 'smoke-p6-g5-purge-src';
    const other = 'smoke-p6-g5-purge-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const listed = await engine.putPage('smoke-p6-g5/purge-listed', { type: 'note', title: 'listed', compiled_truth: 'smoke body' }, { sourceId: src });
      const bystander = await engine.putPage('smoke-p6-g5/purge-bystander', { type: 'note', title: 'bystander', compiled_truth: 'smoke body' }, { sourceId: src });
      const foreign = await engine.putPage('smoke-p6-g5/purge-foreign', { type: 'note', title: 'foreign', compiled_truth: 'smoke body' }, { sourceId: other });
      const version = async (pageId: number, body: string, o: { title?: string; frontmatter?: object; storage?: string } = {}): Promise<number> => {
        const [r] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO page_versions(page_id, compiled_truth, timeline, title, frontmatter, body_storage, body_generation)
           VALUES ($1, CASE WHEN $5 = 'inline' THEN $2 END, CASE WHEN $5 = 'inline' THEN 'smoke tl' END, $3, $4::jsonb, $5, CASE WHEN $5 = 'inline' THEN NULL ELSE 1 END) RETURNING id`,
          [pageId, body, o.title ?? 'plain', JSON.stringify(o.frontmatter ?? {}), o.storage ?? 'inline']);
        return r!.id;
      };
      const ofListed = await version(listed.id, 'smoke unrelated text');
      const carriesBody = await version(bystander.id, 'about the Smoke-Needle here');
      const carriesTitle = await version(bystander.id, 'clean body', { title: 'a smoke-needle title' });
      const carriesFrontmatter = await version(bystander.id, 'clean body', { frontmatter: { note: 'smoke-needle' } });
      await version(bystander.id, 'nothing relevant');
      await version(listed.id, 'listed but not inline', { storage: 'segmented' });
      await version(foreign.id, 'foreign smoke-needle');
      const query = { sourceId: src, pageIds: [listed.id], after: 0, needle: 'smoke-needle', escaped: 'smoke-needle' };
      const rows = await engine.listPurgeVersionBodies(query);
      expect(rows.map((r) => Number(r.id))).toEqual([ofListed, carriesBody, carriesTitle, carriesFrontmatter]);
      expect(rows.map((r) => r.slug)).toEqual(['smoke-p6-g5/purge-listed', 'smoke-p6-g5/purge-bystander', 'smoke-p6-g5/purge-bystander', 'smoke-p6-g5/purge-bystander']);
      expect(rows[1]).toMatchObject({ compiled_truth: 'about the Smoke-Needle here', timeline: 'smoke tl', metadata: false });
      expect(rows.map((r) => r.metadata)).toEqual([false, false, true, true]);
      expect((await engine.listPurgeVersionBodies({ ...query, after: carriesBody })).map((r) => Number(r.id))).toEqual([carriesTitle, carriesFrontmatter]);
      expect(await engine.listPurgeVersionBodies({ ...query, sourceId: 'smoke-p6-g5-purge-nobody' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
  listRequestsCarryingClaim: async () => {
    // Returns the source's requests whose intent, outcome or error text carries the claim in any needle form, in sequence order and capped by limit; other sources' and clean requests are not returned.
    const src = 'smoke-p6-g3-req-claim';
    const other = 'smoke-p6-g3-req-claim-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    const req = async (source: string, intent: unknown, message: string | null) => (await engine.executeRaw<{ id: string }>(
      `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent, intent_bytes, terminal_reservation, state, error_message)
         SELECT 'oauth_client', 'smoke-client', gen_random_uuid(), 'put_page', id, incarnation, 'smoke-p6-g3/rc', 'd', '{}'::jsonb, $2::jsonb, 0, 0, 'failed', $3 FROM sources WHERE id = $1 RETURNING id::text AS id`,
      [source, JSON.stringify(intent), message]))[0]!.id;
    try {
      const a = await req(src, { text: 'The Smoke-P6-G3 Claim is here' }, null);
      const b = await req(src, { text: 'clean' }, 'refused: smoke-p6-g3-reason-form');
      await req(src, { text: 'clean too' }, null);
      await req(other, { text: 'The Smoke-P6-G3 Claim is here' }, null);
      const q = { sourceId: src, claimLower: 'smoke-p6-g3 claim', claimJson: 'smoke-p6-g3 \\"claim\\"', reason: 'smoke-p6-g3-reason-form', limit: 10 };
      const rows = await engine.listRequestsCarryingClaim(q);
      expect(rows).toEqual([{ id: a, principal_kind: 'oauth_client', principal_id: 'smoke-client' }, { id: b, principal_kind: 'oauth_client', principal_id: 'smoke-client' }]);
      expect((await engine.listRequestsCarryingClaim({ ...q, limit: 1 })).map((r) => r.id)).toEqual([a]);
      expect(await engine.listRequestsCarryingClaim({ ...q, claimLower: 'smoke-p6-g3 absent', reason: 'smoke-p6-g3-absent-reason' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
  listRequestsForSlugs: async () => {
    // Requests that still hold an intent under the slugs; none exist for the seeded pages or for no slugs.
    expect(await engine.listRequestsForSlugs('default', ['wiki/vc/fund-a', 'wiki/vc/fund-b'], 10, '0')).toEqual([]);
    expect(await engine.listRequestsForSlugs('default', [], 10, '0')).toEqual([]);
    expect(await engine.listRequestsForSlugs('smoke-g00-no-such-source', ['wiki/vc/fund-a'], 10, '0')).toEqual([]);
  },

  listRevivalPages: async () => {
    // Lists the soft-deleted pages at a slug, by source; a live page and an unknown slug list none.
    const src = 'smoke-g00-revival';
    const slug = 'smoke-g00/revival-page';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listRevivalPages('wiki/vc/fund-a', null)).toEqual([]);
      const page = await engine.putPage(slug, { type: 'note', title: 'Revival', compiled_truth: 'smoke-g00 revival.' }, { sourceId: src });
      expect(await engine.listRevivalPages(slug, null)).toEqual([]);
      await engine.softDeletePage(slug, { sourceId: src });
      expect(await engine.listRevivalPages(slug, null)).toEqual([{ id: page.id, source_id: src }]);
      expect(await engine.listRevivalPages(slug, src)).toEqual([{ id: page.id, source_id: src }]);
      expect(await engine.listRevivalPages(slug, 'default')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

  listSourceCheckpointRecords: async () => {
    // The first record of each checkpoint of the op, by fingerprint; a source list keeps the records naming those sources.
    const op = 'smoke-g00-source-checkpoints';
    try {
      expect(await engine.listSourceCheckpointRecords(op, null)).toEqual([]);
      await engine.writeOpCheckpointRecords(op, [
        { fingerprint: 'smoke-g00:b', record: { source_id: 'smoke-g00-s1', n: 2 } },
        { fingerprint: 'smoke-g00:a', record: { source_id: 'smoke-g00-s2', n: 1 } },
      ]);
      const all = await engine.listSourceCheckpointRecords<{ source_id: string; n: number }>(op, null);
      expect(all.map((r) => r.fingerprint)).toEqual(['smoke-g00:a', 'smoke-g00:b']);
      expect(all[0]!.record).toEqual({ source_id: 'smoke-g00-s2', n: 1 });
      const one = await engine.listSourceCheckpointRecords<{ source_id: string; n: number }>(op, ['smoke-g00-s1']);
      expect(one).toEqual([{ fingerprint: 'smoke-g00:b', record: { source_id: 'smoke-g00-s1', n: 2 } }]);
      expect(await engine.listSourceCheckpointRecords(op, [])).toEqual([]);
      expect(await engine.listSourceCheckpointRecords('smoke-g00-other-op', null)).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },

  listStagingPartEdges: async () => {
    // Returns the first and last `keep` bytes of each upload part of the source's live stagings in (staging, part) order after the cursor; committed stagings are skipped and a short part returns whole.
    const src = 'smoke-p6-g3-staging-edges';
    const live = 'a3a30007-0000-4000-8000-000000000001';
    const done = 'a3a30007-0000-4000-8000-000000000002';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      for (const [id, state] of [[live, 'open'], [done, 'committed']] as const) {
        await engine.executeRaw(
          `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, mode, declared_bytes, reserved_bytes, state, idle_expires_at, hard_expires_at)
             SELECT $1::uuid, 'upload', 'local_cli', 'smoke', gen_random_uuid(), id, incarnation, 'smoke-p6-g3/staging', 'create', 10, 10, $3, now() + interval '1 hour', now() + interval '1 hour' FROM sources WHERE id = $2`,
          [id, src, state]);
        for (const [no, hex] of [[0, '68656c6c6f776f726c64'], [1, '6162636465666768'], [2, '6162']] as const) {
          await engine.executeRaw(
            `INSERT INTO page_body_staging_parts(staging_id, part_no, byte_start, byte_len, sha256, body) VALUES ($1::uuid, $2, 0, $3, decode('00', 'hex'), decode($4, 'hex'))`,
            [id, no, hex.length / 2, hex]);
        }
      }
      const text = (b: Uint8Array) => Buffer.from(b).toString();
      const rows = await engine.listStagingPartEdges(src, 3, { id: '00000000-0000-0000-0000-000000000000', part: -1 });
      expect(rows.map((r) => [r.id, r.part_no, text(r.head), text(r.tail)])).toEqual([
        [live, 0, 'hel', 'rld'], [live, 1, 'abc', 'fgh'], [live, 2, 'ab', 'ab']]);
      const after = await engine.listStagingPartEdges(src, 3, { id: live, part: 0 });
      expect(after.map((r) => r.part_no)).toEqual([1, 2]);
      expect(await engine.listStagingPartEdges(src, 3, { id: live, part: 2 })).toEqual([]);
      expect(await engine.listStagingPartEdges('smoke-p6-g3-staging-edges-no-such-source', 3, { id: '00000000-0000-0000-0000-000000000000', part: -1 })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  listStagingsHoldingClaim: async () => {
    // Returns the ids of the source's live stagings whose upload parts hold the claim; a staging without it, a committed staging and another source's staging are not returned.
    const src = 'smoke-p6-g3-staging-claim';
    const other = 'smoke-p6-g3-staging-claim-other';
    const ids = { holds: 'a3a30008-0000-4000-8000-000000000001', clean: 'a3a30008-0000-4000-8000-000000000002', done: 'a3a30008-0000-4000-8000-000000000003', foreign: 'a3a30008-0000-4000-8000-000000000004' };
    const claim = 'Smoke-P6-G3 Secret Claim';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const stage = async (id: string, source: string, state: string, body: string) => {
        await engine.executeRaw(
          `INSERT INTO page_body_stagings(id, kind, principal_kind, principal_id, client_request_id, source_id, source_incarnation, slug, mode, declared_bytes, reserved_bytes, state, idle_expires_at, hard_expires_at)
             SELECT $1::uuid, 'upload', 'local_cli', 'smoke', gen_random_uuid(), id, incarnation, 'smoke-p6-g3/staging', 'create', 10, 10, $3, now() + interval '1 hour', now() + interval '1 hour' FROM sources WHERE id = $2`,
          [id, source, state]);
        await engine.executeRaw(
          `INSERT INTO page_body_staging_parts(staging_id, part_no, byte_start, byte_len, sha256, body) VALUES ($1::uuid, 0, 0, $3, decode('00', 'hex'), convert_to($2, 'UTF8'))`,
          [id, body, Buffer.byteLength(body)]);
      };
      await stage(ids.holds, src, 'open', `before ${claim} after`);
      await stage(ids.clean, src, 'open', 'nothing sensitive here');
      await stage(ids.done, src, 'committed', `before ${claim} after`);
      await stage(ids.foreign, other, 'open', `before ${claim} after`);
      expect(await engine.listStagingsHoldingClaim(src, claim)).toEqual([ids.holds]);
      expect(await engine.listStagingsHoldingClaim(other, claim)).toEqual([ids.foreign]);
      expect(await engine.listStagingsHoldingClaim(src, 'smoke-p6-g3 claim nobody stored')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
  listUnattributedFacts: async () => {
    // Active facts with no entity in the listed sources, newest id first; worldOnly keeps world-visible ones; paging cuts the list.
    const src = 'smoke-g00-unattributed';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const opts = { sourceIds: [src], worldOnly: false, excludePrivateProvenance: false, limit: 10, offset: 0 };
      expect(await engine.listUnattributedFacts(opts)).toEqual([]);
      const world = await engine.insertFact({ fact: 'smoke-g00 unattributed world', source: 'smoke-g00', visibility: 'world' }, { source_id: src });
      const priv = await engine.insertFact({ fact: 'smoke-g00 unattributed private', source: 'smoke-g00', visibility: 'private' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-g00 attributed', source: 'smoke-g00', entity_slug: 'smoke-g00/e' }, { source_id: src });
      const rows = await engine.listUnattributedFacts(opts);
      expect(rows.map((r) => Number(r.id))).toEqual([priv.id, world.id].sort((a, b) => b - a));
      expect(rows.every((r) => r.source_id === src)).toBe(true);
      expect(rows.map((r) => r.fact).sort()).toEqual(['smoke-g00 unattributed private', 'smoke-g00 unattributed world']);
      const worldOnly = await engine.listUnattributedFacts({ ...opts, worldOnly: true });
      expect(worldOnly.map((r) => Number(r.id))).toEqual([world.id]);
      expect(worldOnly[0]!.visibility).toBe('world');
      expect(await engine.listUnattributedFacts({ ...opts, limit: 1, offset: 1 })).toHaveLength(1);
      expect(await engine.listUnattributedFacts({ ...opts, offset: 2 })).toEqual([]);
      // The seeded source holds none of these facts.
      expect((await engine.listUnattributedFacts({ ...opts, sourceIds: ['default'] })).some((r) => r.fact.startsWith('smoke-g00'))).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },

  listWantedPages: async () => {
    // Missing link targets with how many pages reference them; a target that has a live page is no longer wanted.
    const src = 'smoke-g00-wanted';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.listWantedPages({ sourceId: src, limit: 10, offset: 0 })).toEqual({ total: 0, rows: [] });
      const origin = await engine.putPage('smoke-g00/wanted-origin', { type: 'note', title: 'Origin', compiled_truth: 'smoke-g00 wanted.' }, { sourceId: src });
      await engine.executeRaw(
        `INSERT INTO wanted_links(origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, link_type, checked_at)
         VALUES ($1, $2, 'body', 'slug', $2, 'smoke-g00/missing-target', 'mentions', now())`, [origin.id, src]);
      const wanted = await engine.listWantedPages({ sourceId: src, limit: 10, offset: 0 });
      expect(wanted.total).toBe(1);
      expect(wanted.rows).toHaveLength(1);
      expect(wanted.rows[0]).toMatchObject({
        target: 'smoke-g00/missing-target', target_source_id: src, ref_kind: 'slug', referenced_by: 1,
        sample_origins: [{ slug: 'smoke-g00/wanted-origin', source_id: src }], link_types: ['mentions'], existing_matches: [],
      });
      expect(await engine.listWantedPages({ sourceIds: [src], limit: 10, offset: 1 })).toMatchObject({ total: 1, rows: [] });
      // Scoped to the seeded source, this source's wants do not show.
      const seeded = await engine.listWantedPages({ sourceId: 'default', limit: 10, offset: 0 });
      expect(seeded.rows.some((r) => r.target === 'smoke-g00/missing-target')).toBe(false);
      // Once the target page exists it is no longer wanted.
      await engine.putPage('smoke-g00/missing-target', { type: 'note', title: 'Target', compiled_truth: 'smoke-g00 target.' }, { sourceId: src });
      expect(await engine.listWantedPages({ sourceId: src, limit: 10, offset: 0 })).toEqual({ total: 0, rows: [] });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  listWriteRequestsByRequestIds: async () => {
    // No ids short-circuits to []; known request ids come back in admission (sequence) order and unknown ids are omitted.
    const src = 'smoke-p6-g5-list-requests';
    const a = '00000000-0000-4000-8000-0000000065d1';
    const b = '00000000-0000-4000-8000-0000000065d2';
    try {
      expect(await engine.listWriteRequestsByRequestIds([])).toEqual([]);
      const put = (requestId: string, who: string) => engine.executeRaw(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
         VALUES ('local_cli', $2, $1::uuid, 'put_page', $3, gen_random_uuid(), 'smoke-p6-g5/list', 'smoke-p6-g5-digest', '{}'::jsonb, 0, 0)`, [requestId, who, src]);
      await put(b, 'smoke-p6-g5-writer-b');
      await put(a, 'smoke-p6-g5-writer-a');
      const rows = await engine.listWriteRequestsByRequestIds([a, b, '00000000-0000-4000-8000-0000000065d3']);
      expect(rows.map((r) => r.request_id)).toEqual([b, a]);
      expect(rows[0]).toMatchObject({ source_id: src, operation: 'put_page', state: 'queued' });
      expect((await engine.listWriteRequestsByRequestIds([a])).map((r) => r.principal_id)).toEqual(['smoke-p6-g5-writer-a']);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
    }
  },
  lockGitHoldSummary: async () => {
    // Creates the summary row when missing (count 0), touches it otherwise; adjustGitHoldSummary moves the count
    // the next lock returns. Keyed by (source, incarnation) text only, so no source row is needed.
    const src = 'smoke-g01-lock';
    const inc = 'smoke-g01-inc';
    try {
      expect(await engine.lockGitHoldSummary(src, inc)).toBe(0);
      expect(await engine.countGitHolds(src, inc)).toBe(0);
      await engine.adjustGitHoldSummary(src, inc, 2, { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 });
      expect(await engine.lockGitHoldSummary(src, inc)).toBe(2);
      // Another incarnation of the same source is a separate summary row.
      expect(await engine.lockGitHoldSummary(src, 'smoke-g01-inc-other')).toBe(0);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-g01-lock:%'`);
    }
  },
  lockPurgeSource: async () => {
    // Returns the source's incarnation and archived flag, and null for a source that does not exist.
    const [live, archived] = ['smoke-p6-g3-lock-live', 'smoke-p6-g3-lock-archived'];
    try {
      await engine.executeRaw(`INSERT INTO sources(id, name, archived) VALUES ($1, $1, false), ($2, $2, true)`, [live, archived]);
      const inc = (await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = $1`, [live]))[0]!.i;
      expect(await engine.lockPurgeSource(live)).toEqual({ incarnation: inc, archived: false });
      expect((await engine.lockPurgeSource(archived))!.archived).toBe(true);
      expect(await engine.lockPurgeSource('smoke-p6-g3-lock-no-such-source')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [live, archived]);
    }
  },
  nextLivePageAfter: async () => {
    // The first live page past an id, in id order; null once no live page is left.
    const next = await engine.nextLivePageAfter(fundAPageId - 1);
    expect(next).not.toBeNull();
    expect(next!.id).toBeGreaterThanOrEqual(fundAPageId);
    expect(typeof next!.slug).toBe('string');
    expect(next!.source_id).toBe('default');
    const following = await engine.nextLivePageAfter(next!.id);
    if (following) expect(following.id).toBeGreaterThan(next!.id);
    expect(await engine.nextLivePageAfter(1_000_000_000)).toBeNull();
  },
  planFactPurgeIds: async () => {
    // Lists, in id order, the ids of the source's facts with the fingerprint and visibility under the subject ('*' is any subject); another claim, visibility or source is left out.
    const src = 'smoke-p6-g3-plan-purge';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const claim = 'smoke-p6-g3 planned claim';
      const a = await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e1' }, { source_id: src });
      const b = await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e2' }, { source_id: src });
      await engine.insertFact({ fact: claim, source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e1', visibility: 'world' }, { source_id: src });
      await engine.insertFact({ fact: 'smoke-p6-g3 a different claim', source: 'smoke-p6-g3', entity_slug: 'smoke-p6-g3/e1' }, { source_id: src });
      const [hash] = await engine.executeRaw<{ h: string }>(`SELECT gbrain_fact_fingerprint($1) AS h`, [claim]);
      const ids = async (subject: string, visibility = 'private', h = hash!.h) =>
        (await engine.planFactPurgeIds(src, visibility, h, subject)).map((r) => Number(r.id));
      expect(await ids('*')).toEqual([a.id, b.id]);
      expect(await ids('smoke-p6-g3/e2')).toEqual([b.id]);
      expect(await ids('smoke-p6-g3/no-such-subject')).toEqual([]);
      expect(await ids('*', 'private', 'smoke-p6-g3-no-such-hash')).toEqual([]);
      expect(await engine.planFactPurgeIds('smoke-p6-g3-no-such-source', 'private', hash!.h, '*')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  purgeSubjectPageLive: async () => {
    // True only when a live (not soft-deleted) page of that source holds the slug; a soft-deleted page, another source or an absent slug is false.
    const src = 'smoke-p6-g3-subject-live';
    const other = 'smoke-p6-g3-subject-live-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      await engine.putPage('smoke-p6-g3/sl-live', { type: 'note', title: 'Smoke sl live', compiled_truth: 'l' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/sl-dead', { type: 'note', title: 'Smoke sl dead', compiled_truth: 'd' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = 'smoke-p6-g3/sl-dead'`, [src]);
      expect(await engine.purgeSubjectPageLive(src, 'smoke-p6-g3/sl-live')).toBe(true);
      expect(await engine.purgeSubjectPageLive(src, 'smoke-p6-g3/sl-dead')).toBe(false);
      expect(await engine.purgeSubjectPageLive(other, 'smoke-p6-g3/sl-live')).toBe(false);
      expect(await engine.purgeSubjectPageLive(src, 'smoke-p6-g3/sl-absent')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
  readAdmittedWriteRequests: async () => {
    // No journal row of this principal: [] for either filter, and an empty id list short-circuits in SQL to [].
    const ids = ['00000000-0000-4000-8000-0000000091a1'];
    expect(await engine.readAdmittedWriteRequests('smoke-g01-principal', 'smoke-g01-id', ids, false)).toEqual([]);
    expect(await engine.readAdmittedWriteRequests('smoke-g01-principal', 'smoke-g01-id', ids, true)).toEqual([]);
    expect(await engine.readAdmittedWriteRequests('smoke-g01-principal', 'smoke-g01-id', [], false)).toEqual([]);
  },
  readBeliefEventValue: async () => {
    // Reads one event's value, value hash and redacted fields by id (the source argument only names it); a missing id is null.
    const src = 'smoke-p6-g6-bel-rev';
    try {
      const [row] = await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, value, value_hash, redacted_fields)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, 'smoke-p6-g6/bel', 'fact', 'rev-key', 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, '{"fact":"smoke rev"}'::jsonb, 'hash-rev', ARRAY['context']::text[]) RETURNING id`,
        [`${src}:rev`, src]);
      const id = Number(row!.id);
      const got = await engine.readBeliefEventValue(src, id);
      expect(got).toEqual({ value: { fact: 'smoke rev' }, value_hash: 'hash-rev', redacted_fields: ['context'] });
      // The statement reads by id, whatever source is named.
      expect(await engine.readBeliefEventValue('smoke-p6-g6-bel-rev-named-other', id)).toEqual(got);
      expect(await engine.readBeliefEventValue(src, 2147483000)).toBeNull();
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
  readBeliefRedactions: async () => {
    // Lists the source's suppressions matching a subject key or a field hash, with the numeric id and uuid text; another source's row and empty filters list nothing.
    const src = 'smoke-p6-g6-bel-red';
    const otherSrc = 'smoke-p6-g6-bel-red-o';
    const req = '00000000-0000-4000-8000-0000000006e1';
    try {
      const ins = async (source: string, subject: string, hash: string) =>
        Number((await engine.executeRaw<{ id: string }>(
          `INSERT INTO belief_redactions (source_id, subject_key, field, purge_request, field_hash) VALUES ($1, $2, 'context', $3::uuid, $4) RETURNING id`,
          [source, subject, req, hash]))[0]!.id);
      const bySubject = await ins(src, 'red-subject-a', 'red-hash-a');
      const byHash = await ins(src, 'red-subject-b', 'red-hash-b');
      await ins(src, 'red-subject-c', 'red-hash-c');
      await ins(otherSrc, 'red-subject-a', 'red-hash-a');
      const rows = await engine.readBeliefRedactions(src, ['red-subject-a'], ['red-hash-b']);
      expect([...rows.map((r) => r.id)].sort((a, b) => a - b)).toEqual([bySubject, byHash].sort((a, b) => a - b));
      expect(rows.every((r) => typeof r.id === 'number')).toBe(true);
      expect(rows.find((r) => r.id === bySubject)).toMatchObject({ subject_key: 'red-subject-a', field: 'context', purge_request: req, field_hash: 'red-hash-a', released_hash: null });
      expect(await engine.readBeliefRedactions(src, [], [])).toEqual([]);
      expect(await engine.readBeliefRedactions(src, ['red-subject-none'], ['red-hash-none'])).toEqual([]);
    } finally {
      await engine.executeRaw('DELETE FROM belief_redactions WHERE source_id IN ($1, $2)', [src, otherSrc]);
    }
  },
  readBeliefTombstones: async () => {
    // Fact and take purge fingerprints of the source come back (either list names them); unnamed or other-source ones do not.
    const src = 'smoke-g01-tomb';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.readBeliefTombstones(src, ['smoke-g01-fact'], ['smoke-g01-take'])).toEqual([]);
      await engine.executeRaw(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ($1, 'private', '*', 'smoke-g01-fact')`, [src]);
      await engine.executeRaw(`INSERT INTO take_purges (source_id, subject, claim_hash) VALUES ($1, '*', 'smoke-g01-take')`, [src]);
      const hit = await engine.readBeliefTombstones(src, ['smoke-g01-fact', 'smoke-g01-unpurged'], ['smoke-g01-take']);
      expect([...hit].sort()).toEqual(['smoke-g01-fact', 'smoke-g01-take']);
      expect(await engine.readBeliefTombstones(src, ['smoke-g01-unpurged'], [])).toEqual([]);
      expect(await engine.readBeliefTombstones('default', ['smoke-g01-fact'], ['smoke-g01-take'])).toEqual([]);
      expect(await engine.readBeliefTombstones(src, [], [])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]); // cascades the purge rows
    }
  },
  readDatabaseClock: async () => {
    // A UTC ISO string with microseconds that tracks the wall clock.
    const at = await engine.readDatabaseClock();
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(Math.abs(Date.parse(at) - Date.now())).toBeLessThan(5 * 60_000);
    expect(Date.parse(await engine.readDatabaseClock())).toBeGreaterThanOrEqual(Date.parse(at));
  },
  readDerivationPurgeState: async () => {
    // A recorded sweep reads pending (reason null), a stalled one reads stalled with its reason, and an unknown request reads null.
    const request = '5b000000-0000-4000-8000-0000000d0001';
    expect(await engine.readDerivationPurgeState(request)).toBeNull();
    try {
      await engine.recordDerivationPurgeRow({ requestId: request, sourceId: 'default', needles: ['smoke readderivationpurgestate'], patterns: [], pageIds: [] });
      expect(await engine.readDerivationPurgeState(request)).toEqual({ state: 'pending', reason: null });
      await engine.executeRaw(`UPDATE page_segment_derivation_purges SET stalled_at = now(), stalled_reason = 'statement_timeout' WHERE request_id = $1::uuid`, [request]);
      expect(await engine.readDerivationPurgeState(request)).toEqual({ state: 'stalled', reason: 'statement_timeout' });
    } finally {
      await engine.executeRaw('DELETE FROM page_segment_derivation_purges WHERE request_id = $1::uuid', [request]);
    }
    expect(await engine.readDerivationPurgeState(request)).toBeNull();
  },
  readEffectBytes: async () => {
    // A request's effect size is the bytes its effect rows take; a request with no effect rows, or an unknown one, answers 0.
    const src = 'smoke-p6-g1-effects';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const mk = async (slug: string) => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, $3, $4, 'd-' || $3, '{}'::jsonb, 10, 100, 'queued', '{}'::jsonb) RETURNING id`, [src, inc, slug, wt]))[0].id;
      const withEffects = await mk('smoke-p6-g1/effects-a');
      const without = await mk('smoke-p6-g1/effects-b');
      expect(await engine.readEffectBytes(withEffects)).toBe(0);
      await engine.executeRaw(`INSERT INTO persistence_effects(request_id, kind, data) VALUES ($1, 'a', '{"x":1}'::jsonb), ($1, 'b', '{}'::jsonb)`, [withEffects]);
      const bytes = await engine.readEffectBytes(withEffects);
      expect(typeof bytes).toBe('number');
      expect(bytes).toBeGreaterThan(0);
      expect(await engine.readEffectBytes(without)).toBe(0);
      expect(await engine.readEffectBytes('33333333-3333-4333-8333-333333333333')).toBe(0);
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_effects WHERE request_id IN (SELECT id FROM persistence_requests WHERE worktree_id = $1)`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readFactActivity: async () => {
    // Whether one fact of a source is active (not expired, not past its valid-until) and the md5 of its text; another source or a missing id gives null.
    const mk = async (fact: string, extra: Record<string, unknown> = {}) =>
      Number((await engine.insertFact({ fact, entity_slug: null, visibility: 'world', source: 'cli:smoke-readfactactivity', embedding: null, ...extra } as Parameters<PGLiteEngine['insertFact']>[0], { source_id: 'default' })).id);
    const live = await mk('smoke activity live');
    const lapsed = await mk('smoke activity lapsed', { valid_until: new Date('2020-01-01T00:00:00Z') });
    const gone = await mk('smoke activity expired');
    await engine.expireFact(gone);
    const md5 = async (text: string) => (await engine.executeRaw<{ h: string }>(`SELECT md5($1) AS h`, [text]))[0].h;
    expect(await engine.readFactActivity(live, 'default')).toEqual({ active: true, text_hash: await md5('smoke activity live') });
    expect(await engine.readFactActivity(lapsed, 'default')).toEqual({ active: false, text_hash: await md5('smoke activity lapsed') });
    expect(await engine.readFactActivity(gone, 'default')).toEqual({ active: false, text_hash: await md5('smoke activity expired') });
    expect(await engine.readFactActivity(live, 'smoke-readfactactivity-other')).toBeNull();
    expect(await engine.readFactActivity(2_000_000_000, 'default')).toBeNull();
  },
  readFactSubject: async () => {
    // Returns the source and page slug of a fact (its fence page, else its entity), null slug when it has neither, and null for an unknown id.
    const src = 'smoke-p6-g5-fact-subject';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      expect(await engine.readFactSubject(999_999_999)).toBeNull();
      const { ids } = await engine.insertFacts([
        { fact: 'smoke-p6-g5 fenced', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/entity', row_num: 1, source_markdown_slug: 'smoke-p6-g5/fence' },
      ], { source_id: src });
      const entityOnly = await engine.insertFact({ fact: 'smoke-p6-g5 entity only', source: 'smoke-p6-g5', entity_slug: 'smoke-p6-g5/entity' }, { source_id: src });
      const neither = await engine.insertFact({ fact: 'smoke-p6-g5 neither', source: 'smoke-p6-g5' }, { source_id: src });
      expect(await engine.readFactSubject(ids[0]!)).toEqual({ source_id: src, slug: 'smoke-p6-g5/fence' });
      expect(await engine.readFactSubject(entityOnly.id)).toEqual({ source_id: src, slug: 'smoke-p6-g5/entity' });
      expect(await engine.readFactSubject(neither.id)).toEqual({ source_id: src, slug: null });
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readFencePassHorizon: async () => {
    // The pass horizon is a timestamp text at or before now; a larger grace reaches strictly further back, and a negative grace is clamped to zero.
    const at = async (grace: number) => new Date((await engine.readFencePassHorizon(grace)).replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00')).getTime();
    const now = Date.now();
    const zero = await at(0);
    expect(Number.isNaN(zero)).toBe(false);
    expect(zero).toBeLessThanOrEqual(now + 1000);
    const hour = await at(3_600_000);
    expect(zero - hour).toBeGreaterThan(3_590_000);
    expect(zero - hour).toBeLessThan(3_610_000);
    expect(Math.abs((await at(-5000)) - zero)).toBeLessThan(2000);
  },
  readFenceScanRecord: async () => {
    // A missing (op, fingerprint) reads null; a stored record reads back whole and is keyed by both op and fingerprint.
    const op = 'smoke-p6-g2-fence-scan-read';
    const record = {
      version: 1 as const, source_id: 'smoke-p6-g2-scan', incarnation: 'smoke-p6-g2-inc', rules: 'smoke-p6-g2-rules',
      pages: { watermark: null, pass: null, backfill: { after_id: 3, done: false, started_at: '2020-01-01T00:00:00Z' } },
      files: null, census: { complete: false, fresh_at: null, checked_at: '2020-01-01T00:00:00Z' },
    };
    try {
      expect(await engine.readFenceScanRecord(op, 'smoke-p6-g2-scan:inc')).toBeNull();
      await engine.writeFenceScanRecord(op, 'smoke-p6-g2-scan:inc', record);
      expect(await engine.readFenceScanRecord(op, 'smoke-p6-g2-scan:inc')).toEqual(record);
      expect(await engine.readFenceScanRecord(op, 'smoke-p6-g2-scan:other')).toBeNull();
      expect(await engine.readFenceScanRecord('smoke-p6-g2-other-op', 'smoke-p6-g2-scan:inc')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
  readFenceTrendRecords: async () => {
    // Returns the stored trend rows of the named sources from fromDay inclusive; other sources, earlier days and an empty source list return nothing.
    const op = 'smoke-p6-g2-fence-trend';
    const put = (fp: string, row: object) => engine.executeRaw(
      `INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at) VALUES ($1, $2, $3::text::jsonb, now())`, [op, fp, JSON.stringify([row])]);
    try {
      await put('t1', { source_id: 'smoke-p6-g2-trend-a', day: '2020-01-02', count: 3 });
      await put('t2', { source_id: 'smoke-p6-g2-trend-a', day: '2020-01-01', count: 1 });
      await put('t3', { source_id: 'smoke-p6-g2-trend-b', day: '2020-01-05', count: 9 });
      const rows = await engine.readFenceTrendRecords(op, ['smoke-p6-g2-trend-a'], '2020-01-02');
      expect(rows).toEqual([{ source_id: 'smoke-p6-g2-trend-a', day: '2020-01-02', count: 3 }]);
      const both = await engine.readFenceTrendRecords(op, ['smoke-p6-g2-trend-a', 'smoke-p6-g2-trend-b'], '2020-01-01');
      expect(both.map((r) => r.count).sort()).toEqual([1, 3, 9]);
      expect(await engine.readFenceTrendRecords(op, [], '2020-01-01')).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
  readGitHoldCodeCountRows: async () => {
    // Current-incarnation holds of a listed source counted per code (null code for a record without one).
    const src = 'smoke-g01-codes';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      expect(await engine.readGitHoldCodeCountRows([])).toEqual([]);
      expect(await engine.readGitHoldCodeCountRows([src])).toEqual([]);
      await engine.writeGitHoldRow(src, inc, 'a.md', { source_id: src, incarnation: inc, path: 'a.md', code: 'smoke_g01_code' });
      await engine.writeGitHoldRow(src, inc, 'b.md', { source_id: src, incarnation: inc, path: 'b.md', code: 'smoke_g01_code' });
      await engine.writeGitHoldRow(src, inc, 'c.md', { source_id: src, incarnation: inc, path: 'c.md' });
      // A hold of a stale incarnation is not counted.
      await engine.writeGitHoldRow(src, 'smoke-g01-old-inc', 'd.md', { source_id: src, incarnation: 'smoke-g01-old-inc', path: 'd.md', code: 'smoke_g01_code' });
      const rows = await engine.readGitHoldCodeCountRows([src]);
      expect(rows).toHaveLength(2);
      expect(rows.find(r => r.code === 'smoke_g01_code')).toEqual({ source_id: src, code: 'smoke_g01_code', n: 2 });
      expect(rows.find(r => r.code === null)).toEqual({ source_id: src, code: null, n: 1 });
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readGitHoldListingRows: async () => {
    // A source with outstanding holds (summary count above 0) lists its first `limit` records by fingerprint; none listed -> one null-record row.
    const src = 'smoke-g01-listing';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      const weights = { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 };
      expect(await engine.readGitHoldListingRows([], 5)).toEqual([]);
      expect(await engine.readGitHoldListingRows([src], 5)).toEqual([]); // no summary, no row
      await engine.lockGitHoldSummary(src, inc);
      expect(await engine.readGitHoldListingRows([src], 5)).toEqual([]); // count 0 is not outstanding
      await engine.writeGitHoldRow(src, inc, 'b.md', { source_id: src, incarnation: inc, path: 'b.md' });
      await engine.writeGitHoldRow(src, inc, 'a.md', { source_id: src, incarnation: inc, path: 'a.md' });
      await engine.adjustGitHoldSummary(src, inc, 2, weights);
      const rows = await engine.readGitHoldListingRows<{ path: string }>([src], 5);
      expect(rows.map(r => r.record?.path)).toEqual(['a.md', 'b.md']);
      for (const r of rows) {
        expect(r.source_id).toBe(src);
        expect(r.incarnation).toBe(inc);
        expect(r.count).toBe(2);
      }
      const limited = await engine.readGitHoldListingRows<{ path: string }>([src], 1);
      expect(limited.map(r => r.record?.path)).toEqual(['a.md']);
      const none = await engine.readGitHoldListingRows([src], 0);
      expect(none).toEqual([{ source_id: src, incarnation: inc, count: 2, record: null }]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readGitHoldRecords: async () => {
    // The hold records of each listed source's current incarnation, optionally narrowed to one run.
    const src = 'smoke-g01-records';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      expect(await engine.readGitHoldRecords({ sourceIds: [src] })).toEqual([]);
      await engine.writeGitHoldRow(src, inc, 'b.md', { source_id: src, incarnation: inc, path: 'b.md', run_id: 'smoke-g01-run-2' });
      await engine.writeGitHoldRow(src, inc, 'a.md', { source_id: src, incarnation: inc, path: 'a.md', run_id: 'smoke-g01-run-1' });
      await engine.writeGitHoldRow(src, 'smoke-g01-old-inc', 'z.md', { source_id: src, incarnation: 'smoke-g01-old-inc', path: 'z.md' });
      const all = await engine.readGitHoldRecords<{ path: string }>({ sourceIds: [src] });
      expect(all.map(r => r.record.path)).toEqual(['a.md', 'b.md']);
      const byRun = await engine.readGitHoldRecords<{ path: string }>({ sourceIds: [src], runId: 'smoke-g01-run-2' });
      expect(byRun.map(r => r.record.path)).toEqual(['b.md']);
      expect(await engine.readGitHoldRecords({ sourceIds: [src], runId: 'smoke-g01-no-run' })).toEqual([]);
      // No filter reads every source; ours is among them.
      const everyone = await engine.readGitHoldRecords<{ source_id: string }>();
      expect(everyone.filter(r => r.record.source_id === src)).toHaveLength(2);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readGitHoldReportInputs: async () => {
    // The summary counters (null without a summary row) and the source's mirror_read_only flag text (null when unset or absent).
    const src = 'smoke-g01-report';
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"mirror_read_only": true}'::jsonb)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      const fp = `${src}:${inc}`;
      expect(await engine.readGitHoldReportInputs(src, fp)).toEqual({ summary: null, mirror: 'true' });
      await engine.lockGitHoldSummary(src, inc);
      await engine.adjustGitHoldSummary(src, inc, 3, { stale: 0, images: 2, fences: 1, concurrent: 0, stalled: 0, dirty: 0, drift: 0 });
      const { summary, mirror } = await engine.readGitHoldReportInputs(src, fp);
      expect(mirror).toBe('true');
      expect(summary).not.toBeNull();
      expect(Number(summary!.count)).toBe(3);
      expect(Number(summary!.images)).toBe(2);
      expect(Number(summary!.fences)).toBe(1);
      expect(Number(summary!.drift)).toBe(0);
      // An unknown source has no mirror flag; the default source does not set one.
      expect(await engine.readGitHoldReportInputs('smoke-g01-no-source', 'smoke-g01-no-source:x')).toEqual({ summary: null, mirror: null });
      expect((await engine.readGitHoldReportInputs('default', 'default:x')).mirror).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readGitHoldRetryRequest: async () => {
    // The retry request's keys for a source incarnation fingerprint; null when none is pending.
    const fp = 'smoke-g01-retry:inc';
    try {
      expect(await engine.readGitHoldRetryRequest(fp)).toBeNull();
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES ('sync-hold-retry', $1, $2::text::jsonb)`,
        [fp, JSON.stringify([{ paths: ['a.md', 'b.md'] }])]);
      expect(await engine.readGitHoldRetryRequest(fp)).toEqual([{ paths: ['a.md', 'b.md'] }]);
      expect(await engine.readGitHoldRetryRequest('smoke-g01-retry:other')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint = $1`, [fp]);
    }
  },
  readGitHoldRow: async () => {
    // The record stored at a path, as written; null for another path, incarnation or source.
    const src = 'smoke-g01-row';
    const inc = 'smoke-g01-inc';
    const record = { source_id: src, incarnation: inc, path: 'a.md', code: 'smoke_g01_code', n: 1 };
    try {
      expect(await engine.readGitHoldRow(src, inc, 'a.md')).toBeNull();
      await engine.writeGitHoldRow(src, inc, 'a.md', record);
      expect(await engine.readGitHoldRow<typeof record>(src, inc, 'a.md')).toEqual(record);
      expect(await engine.readGitHoldRow(src, inc, 'b.md')).toBeNull();
      expect(await engine.readGitHoldRow(src, 'smoke-g01-inc-other', 'a.md')).toBeNull();
      expect(await engine.readGitHoldRow('smoke-g01-row-other', inc, 'a.md')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE 'smoke-g01-row:%'`);
    }
  },
  readGitImageHoldCountRows: async () => {
    // A listed source whose current-incarnation summary counts unsupported-image holds, with that count; others are absent.
    const src = 'smoke-g01-images';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      expect(await engine.readGitImageHoldCountRows([])).toEqual([]);
      await engine.lockGitHoldSummary(src, inc);
      expect(await engine.readGitImageHoldCountRows([src])).toEqual([]); // summary exists but counts no images
      await engine.adjustGitHoldSummary(src, inc, 2, { stale: 0, images: 2, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 });
      expect(await engine.readGitImageHoldCountRows([src])).toEqual([{ source_id: src, images: 2 }]);
      expect(await engine.readGitImageHoldCountRows(['default'])).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readIncompleteSyncReceipt: async () => {
    // No request journal row names this worktree: no blocking receipt (null), whatever the superseded list and settled ranges say.
    const worktreeId = '00000000-0000-4000-8000-0000000091a2';
    expect(await engine.readIncompleteSyncReceipt({ worktreeId, runId: 'smoke-g01-run', superseded: [], ranges: [] })).toBeNull();
    expect(await engine.readIncompleteSyncReceipt({
      worktreeId, runId: 'smoke-g01-run', superseded: ['00000000-0000-4000-8000-0000000091a3'], ranges: [[0, 4]],
    })).toBeNull();
  },
  readIncompleteSyncReceiptRows: async () => {
    // Same spec as readIncompleteSyncReceipt; the list form answers [] when nothing blocks.
    const worktreeId = '00000000-0000-4000-8000-0000000091a2';
    expect(await engine.readIncompleteSyncReceiptRows({ worktreeId, runId: 'smoke-g01-run', superseded: [], ranges: [] })).toEqual([]);
    expect(await engine.readIncompleteSyncReceiptRows({
      worktreeId, runId: 'smoke-g01-run', superseded: ['00000000-0000-4000-8000-0000000091a3'], ranges: [[0, 4]],
    })).toEqual([]);
  },
  readJournalCeiling: async () => {
    // A source's highest request sequence as text; null for a source with no request.
    expect(await engine.readJournalCeiling('smoke-readJournalCeiling-nobody')).toBeNull();
    const source = await engine.readSourceMembership('default');
    const keys = ['smoke-readJournalCeiling-key'];
    await engine.lockPersistenceCounters(keys);
    const row = await engine.insertWriteRequest({
      principalKind: 'local_cli', principalId: 'smoke-readJournalCeiling', requestId: '5b000000-0000-4000-8000-0000000d0003', operation: 'put_page', sourceId: 'default',
      sourceIncarnation: source!.incarnation, pageId: null, slug: 'smoke/readJournalCeiling/page', worktreeId: null, topologyGeneration: null, digest: 'f'.repeat(64),
      intent: { kind: 'put_page' }, authority: { scopes: ['write'] }, intentBytes: 10, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1,
      admitterVersion: 'smoke', admitterHostId: null, counterKeys: keys, clientRequestId: null, state: 'queued', deferredRefreshId: null,
    });
    const ceiling = await engine.readJournalCeiling('default');
    expect(ceiling).toMatch(/^\d+$/);
    expect(ceiling).toBe(String(row.sequence));
  },
  readLatestVersionId: async () => {
    // The page's newest version id (max of its versions), null when it keeps none or the page id is unknown.
    const versions = await engine.getVersions('wiki/vc/fund-a');
    const newest = versions.length ? Math.max(...versions.map(v => Number(v.id))) : null;
    expect(await engine.readLatestVersionId(fundAPageId)).toBe(newest);
    expect(await engine.readLatestVersionId(2_000_000_000)).toBeNull();
  },
  readLegacyClaimFingerprints: async () => {
    // Only a claim whose pre-v353 fingerprint differs AND names a recorded belief event of the source is returned:
    // empty input short-circuits, and a claim with no event of this source is absent.
    expect(await engine.readLegacyClaimFingerprints('default', [])).toEqual([]);
    expect(await engine.readLegacyClaimFingerprints('default', ['smoke-g01 claim', 'smoke-g01\u00a0claim'])).toEqual([]);
    expect(await engine.readLegacyClaimFingerprints('smoke-g01-no-source', ['smoke-g01 claim'])).toEqual([]);
  },
  readLiveSyncPassRows: async () => {
    // The pass rows of the sources' live incarnations (null: every source) with the stored value, stamp and database clock.
    const src = 'smoke-g01-pass';
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
    try {
      const [{ inc }] = await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]);
      expect(await engine.readLiveSyncPassRows([])).toEqual([]);
      expect(await engine.readLiveSyncPassRows([src])).toEqual([]);
      expect(await engine.writeSyncPassRow(src, inc, { lease_token: 'smoke-g01-lease' }, { pin: true })).toBe(true);
      const rows = await engine.readLiveSyncPassRows<{ lease_token: string }>([src]);
      expect(rows).toHaveLength(1);
      expect(rows[0].source_id).toBe(src);
      expect(rows[0].value).toEqual({ lease_token: 'smoke-g01-lease' });
      expect(Number.isNaN(new Date(rows[0].updated_at).getTime())).toBe(false);
      expect(Number.isNaN(new Date(rows[0].read_at).getTime())).toBe(false);
      // A pass row of a stale incarnation is not live; null reads every source, ours included.
      await engine.writeSyncPassRow(src, 'smoke-g01-old-inc', { lease_token: 'smoke-g01-stale' }, { pin: true });
      expect(await engine.readLiveSyncPassRows([src])).toHaveLength(1);
      const every = await engine.readLiveSyncPassRows(null);
      expect(every.some(r => r.source_id === src)).toBe(true);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE fingerprint LIKE $1`, [`${src}:%`]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readOpCheckpointRecord: async () => {
    // One checkpoint parent with its stored JSON, an ISO millisecond stamp and the freshness flag (null when not asked); null when absent.
    const op = 'smoke-g01-op-record';
    try {
      expect(await engine.readOpCheckpointRecord(op, 'fp1')).toBeNull();
      await engine.writeOpCheckpointRecords(op, [{ fingerprint: 'fp1', record: { a: 1 } }]);
      const asked = await engine.readOpCheckpointRecord(op, 'fp1', { freshWithinDays: 1 });
      expect(asked).not.toBeNull();
      expect(asked!.completed_keys).toEqual([{ a: 1 }]);
      expect(asked!.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(asked!.fresh).toBe(true);
      const unasked = await engine.readOpCheckpointRecord(op, 'fp1');
      expect(unasked!.fresh).toBeNull();
      expect(await engine.readOpCheckpointRecord(op, 'fp-missing')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
  readOpCheckpointRecords: async () => {
    // The first record of each named parent, in no stated order; unknown fingerprints add nothing; empty input is [].
    const op = 'smoke-g01-op-records';
    try {
      expect(await engine.readOpCheckpointRecords(op, [])).toEqual([]);
      expect(await engine.readOpCheckpointRecords(op, ['fp1'])).toEqual([]);
      await engine.writeOpCheckpointRecords(op, [
        { fingerprint: 'fp1', record: { n: 1 } },
        { fingerprint: 'fp2', record: { n: 2 } },
      ]);
      const got = (await engine.readOpCheckpointRecords(op, ['fp1', 'fp2', 'fp-missing'])) as Array<{ n: number }>;
      expect(got.map(r => r.n).sort()).toEqual([1, 2]);
      expect(await engine.readOpCheckpointRecords(op, ['fp2'])).toEqual([{ n: 2 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
  readRefreshTiming: async () => {
    // No such refresh row: null (uuid-typed key, so use a well-formed unknown uuid).
    expect(await engine.readRefreshTiming('00000000-0000-4000-8000-000000000200')).toBeNull();
  },

  readRemirrorEffects: async () => {
    // Reads a request's effects in kind order with state, error code, whether a recovery is open, whether it parked and the skipped pages; another request and an unknown id read none.
    const [{ id }] = await engine.executeRaw<{ id: string }>(
      `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation)
       VALUES ('application', 'smoke-readRemirrorEffects', gen_random_uuid(), 'put_page', 'default', gen_random_uuid(), 'smoke/remirror', 'smoke-digest', '{}'::jsonb, 0, 0) RETURNING id::text AS id`);
    const eff = (kind: string, state: string, data: unknown, errorCode: string | null, recovery: unknown) => engine.executeRaw(
      `INSERT INTO persistence_effects (request_id, kind, data, state, error_code, recovery) VALUES ($1::uuid, $2, $3::text::jsonb, $4, $5, $6::text::jsonb)`,
      [id, kind, JSON.stringify(data), state, errorCode, recovery === null ? null : JSON.stringify(recovery)]);
    await eff('smoke_b_kind', 'failed', { skipped: [{ slug: 'smoke/skipped', reason: 'busy' }] }, 'smoke_code', { attempt: 1 });
    await eff('smoke_a_kind', 'committed', { parked: true }, null, null);
    const rows = await engine.readRemirrorEffects(id);
    expect(rows).toEqual([
      { kind: 'smoke_a_kind', state: 'committed', error_code: null, recovering: false, parked: true, skipped: [] },
      { kind: 'smoke_b_kind', state: 'failed', error_code: 'smoke_code', recovering: true, parked: false, skipped: [{ slug: 'smoke/skipped', reason: 'busy' }] },
    ]);
    expect(await engine.readRemirrorEffects('00000000-0000-4000-8000-0000000b0461')).toEqual([]);
  },
  readRequestIndexStates: async () => {
    // One row per name in the given order; a missing index reads valid null with no build phase; empty in, empty out.
    const rows = await engine.readRequestIndexStates(['smoke_g02_no_such_index_b', 'smoke_g02_no_such_index_a']);
    expect(rows.map((r) => r.name)).toEqual(['smoke_g02_no_such_index_b', 'smoke_g02_no_such_index_a']);
    for (const r of rows) {
      expect(r.valid).toBeNull();
      expect(r.phase).toBeNull();
    }
    expect(await engine.readRequestIndexStates([])).toEqual([]);
  },

  readSourceCheckoutRoot: async () => {
    // Reads the source's incarnation and its checkout root (the source's own path when this host binds none); null for an unknown source.
    const src = 'smoke-readSourceCheckoutRoot';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, '/var/tmp/smoke-readSourceCheckoutRoot')`, [src]);
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]);
      expect(await engine.readSourceCheckoutRoot(src, null)).toEqual({ incarnation, root: '/var/tmp/smoke-readSourceCheckoutRoot' });
      expect(await engine.readSourceCheckoutRoot(src, '00000000-0000-4000-8000-0000000b0471')).toEqual({ incarnation, root: '/var/tmp/smoke-readSourceCheckoutRoot' });
      const def = await engine.readSourceCheckoutRoot('default', null);
      expect(def).not.toBeNull();
      expect(typeof def!.incarnation).toBe('string');
      expect(await engine.readSourceCheckoutRoot(`${src}-none`, null)).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readSourceWriteRow: async () => {
    // Returns the source's incarnation, archived flag, checkout path and config kind and role; a source with none of them reads null fields, and an unknown id gives null.
    const plain = 'smoke-p6-g5-write-row-plain';
    const rich = 'smoke-p6-g5-write-row-rich';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [plain]);
    await engine.executeRaw(`INSERT INTO sources(id, name, local_path, archived, config) VALUES ($1, $1, '/smoke-p6-g5/checkout', true, '{"kind":"memory","role":"scratch"}'::jsonb)`, [rich]);
    try {
      const expected = async (id: string) => (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [id]))[0]!.incarnation;
      expect(await engine.readSourceWriteRow(plain)).toEqual({ incarnation: await expected(plain), archived: false, local_path: null, kind: null, role: null });
      expect(await engine.readSourceWriteRow(rich)).toEqual({ incarnation: await expected(rich), archived: true, local_path: '/smoke-p6-g5/checkout', kind: 'memory', role: 'scratch' });
      expect(await engine.readSourceWriteRow('smoke-p6-g5-write-row-nobody')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[plain, rich]]);
    }
  },
  readSyncAdmissionEffects: async () => {
    // No pass row and no request for this source: neither effect is live.
    const out = await engine.readSyncAdmissionEffects({
      lockId: 'smoke-g02-lock',
      passOp: 'smoke-g02-pass-op',
      passKey: 'smoke-g02-pass-key',
      setAt: null,
      sourceId: 'smoke-g02-src',
      incarnation: '00000000-0000-4000-8000-000000000201',
      kinds: ['delete'],
    });
    expect(out).toEqual({ pinned: false, destructive: false });
  },

  readSyncAdmissionSettingRow: async () => {
    // Unknown config key and unknown dating row: all-null record. After writeSyncAdmissionStamp, row_value/set_at read back.
    const op = 'smoke-g02-admission-op';
    const fp = 'smoke-g02-admission-fp';
    expect(await engine.readSyncAdmissionSettingRow('smoke-g02.no_such_key', op, fp)).toEqual({
      stored: null,
      row_value: null,
      set_at: null,
    });
    try {
      await engine.writeSyncAdmissionStamp(op, fp, 'restricted');
      const row = await engine.readSyncAdmissionSettingRow('smoke-g02.no_such_key', op, fp);
      expect(row.stored).toBeNull();
      expect(row.row_value).toBe('restricted');
      expect(typeof row.set_at).toBe('string');
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, fp]);
    }
  },

  readSyncConversionRows: async () => {
    // Empty source list short-circuits; a source with no conversion log row is absent.
    expect(await engine.readSyncConversionRows([])).toEqual([]);
    expect(await engine.readSyncConversionRows(['smoke-g02-missing-src'])).toEqual([]);
    expect(await engine.readSyncConversionRows(['default'])).toEqual([]);
  },

  readSyncPassRow: async () => {
    // No pass has run on this incarnation: null.
    expect(await engine.readSyncPassRow('smoke-g02-src', '00000000-0000-4000-8000-000000000202')).toBeNull();
  },

  readUnembeddedPageSummary: async () => {
    // Counts the source's live pages with a chunk that has no vector, with the oldest edit, skipping embed_skip pages, deleted pages and other sources.
    const src = 'smoke-readUnembeddedPageSummary';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1)`, [src]);
      expect(await engine.readUnembeddedPageSummary(src, 'embedding')).toEqual({ pages: 0, oldest: null, held: 0 });
      const note = async (slug: string, frontmatter: Record<string, unknown> = {}) => {
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: slug, timeline: '', frontmatter }, { sourceId: src });
        await engine.sealChunks(slug, [{ chunk_index: 0, chunk_text: slug, chunk_source: 'compiled_truth' }], { sourceId: src });
      };
      await note('smoke/unembedded/waiting');
      await note('smoke/unembedded/also-waiting');
      await note('smoke/unembedded/skipped', { embed_skip: { reason: 'manual' } });
      await note('smoke/unembedded/gone');
      await engine.softDeletePage('smoke/unembedded/gone', { sourceId: src });
      const got = await engine.readUnembeddedPageSummary(src, 'embedding');
      expect({ pages: Number(got.pages), held: Number(got.held) }).toEqual({ pages: 2, held: 0 });
      expect(got.oldest).toBeInstanceOf(Date);
      expect(await engine.readUnembeddedPageSummary(`${src}-none`, 'embedding')).toEqual({ pages: 0, oldest: null, held: 0 });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readWorktreeAdmission: async () => {
    // An unknown worktree reads as no worktree, no refresh, unbound; a known one reports its state and epoch, its active refresh, and whether the source binding holds.
    const src = 'smoke-p6-g5-admission';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    const wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees(state) VALUES ('active') RETURNING id::text AS id`))[0]!.id;
    try {
      const inc = (await engine.executeRaw<{ inc: string }>(`SELECT incarnation::text AS inc FROM sources WHERE id = $1`, [src]))[0]!.inc;
      const key = { worktreeId: wt, sourceId: src, sourceIncarnation: inc, topologyGeneration: 1 };
      const missing = await engine.readWorktreeAdmission({ ...key, worktreeId: '00000000-0000-4000-8000-0000000065e0' });
      expect(missing).toEqual({ worktree: null, refresh: null, bound: false });
      expect(await engine.readWorktreeAdmission(key)).toEqual({ worktree: { state: 'active', owner_epoch: '0' }, refresh: null, bound: false });
      await engine.executeRaw(`INSERT INTO persistence_source_bindings(source_id, source_incarnation, worktree_id, topology_generation) VALUES ($1, $2::uuid, $3::uuid, 1)`, [src, inc, wt]);
      const refresh = (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktree_refreshes(worktree_id, source_ids, principal_id, owner_epoch, topology_generation, state, old_head, target_head, upstream_ref)
         VALUES ($1::uuid, ARRAY[$2]::text[], gen_random_uuid(), 0, 1, 'draining', 'smoke-old', 'smoke-target', 'refs/smoke') RETURNING id::text AS id`, [wt, src]))[0]!.id;
      const admitted = await engine.readWorktreeAdmission(key);
      expect(admitted.worktree).toEqual({ state: 'active', owner_epoch: '0' });
      expect(admitted.refresh).toEqual({ id: refresh, state: 'draining', source_ids: [src] });
      expect(admitted.bound).toBe(true);
      expect((await engine.readWorktreeAdmission({ ...key, topologyGeneration: 2 })).bound).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_worktree_refreshes WHERE worktree_id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM persistence_source_bindings WHERE source_id = $1`, [src]);
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1::uuid`, [wt]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  readWriteRequestProgress: async () => {
    // An unknown request id reads null; a known one reads its progress columns (state, error, deferral) as stored.
    const src = 'smoke-p6-g5-progress';
    const id = '00000000-0000-4000-8000-0000000065f1';
    try {
      expect(await engine.readWriteRequestProgress('00000000-0000-4000-8000-0000000065f2')).toBeNull();
      await engine.executeRaw(
        `INSERT INTO persistence_requests(id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation, error_code, error_message, blocked_reason)
         VALUES ($1::uuid, 'local_cli', 'smoke-p6-g5-writer', gen_random_uuid(), 'put_page', $2, gen_random_uuid(), 'smoke-p6-g5/progress', 'smoke-p6-g5-digest', '{}'::jsonb, 'failed', 0, 0, 'smoke_code', 'smoke message', 'smoke blocked')`, [id, src]);
      const progress = await engine.readWriteRequestProgress(id);
      expect(progress).toMatchObject({ state: 'failed', error_code: 'smoke_code', error_message: 'smoke message', blocked_reason: 'smoke blocked', outcome: null, deferred_refresh_id: null, deferred_import_from: null });
      expect(Object.keys(progress!).sort()).toEqual(['blocked_reason', 'completed_at', 'deferred_import_from', 'deferred_refresh_id', 'error_code', 'error_message', 'outcome', 'state', 'updated_at']);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE source_id = $1`, [src]);
    }
  },
  readWriteWatermarkRow: async () => {
    // Reads the source's sync point and its outstanding requests of the current incarnation (count, first sequence), with the newest request sequence only when none is pending; nulls and 0 for an unknown source.
    const src = 'smoke-readWriteWatermarkRow';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, last_commit, last_sync_at) VALUES ($1, $1, 'smoke-commit', '2026-01-02T03:04:05Z')`, [src]);
      const idle = await engine.readWriteWatermarkRow(src);
      expect(idle).toMatchObject({ last_commit: 'smoke-commit', pending_min: null, pending_since: null });
      expect(Number(idle.pending_count)).toBe(0);
      expect(new Date(idle.last_sync_at as string).toISOString()).toBe('2026-01-02T03:04:05.000Z');
      const req = async (state: string) => Number((await engine.executeRaw<{ sequence: number }>(
        `INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation, state)
         SELECT 'application', 'smoke-readWriteWatermarkRow', gen_random_uuid(), 'put_page', id, incarnation, 'smoke/watermark', 'smoke-digest', '{}'::jsonb, 0, 0, $2 FROM sources WHERE id = $1
         RETURNING sequence`, [src, state]))[0].sequence);
      const done = await req('committed');
      const first = await req('queued');
      await req('running');
      const busy = await engine.readWriteWatermarkRow(src);
      expect(Number(busy.pending_count)).toBe(2);
      expect(Number(busy.pending_min)).toBe(first);
      expect(first).toBeGreaterThan(done);
      expect(busy.pending_since).not.toBeNull();
      expect(busy.newest_sequence).toBeNull();
      const none = await engine.readWriteWatermarkRow(`${src}-none`);
      expect(none).toMatchObject({ last_commit: null, last_sync_at: null, pending_min: null, pending_count: 0, pending_since: null });
      expect(Number(none.newest_sequence)).toBeGreaterThanOrEqual(first);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_requests WHERE principal_id = 'smoke-readWriteWatermarkRow'`);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  rechainBeliefPriorHash: async () => {
    // Re-points the subject's events after the cursor whose prior hash is the old hash to the new hash; earlier events, other hashes and other subjects keep theirs.
    const src = 'smoke-p6-g6-bel-rch';
    const ev = async (key: string, subject: string, prior: string | null) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, prior_hash)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, 'smoke-p6-g6/bel', 'fact', $3, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $4) RETURNING id`,
        [`${src}:${key}`, src, subject, prior]))[0]!.id);
    try {
      const early = await ev('early', 'rch-a', 'old-h');
      const later = await ev('later', 'rch-a', 'old-h');
      const differs = await ev('differs', 'rch-a', 'other-h');
      const foreign = await ev('foreign', 'rch-b', 'old-h');
      expect(await engine.rechainBeliefPriorHash({ sourceId: src, subjectKey: 'rch-a', oldHash: 'old-h', newHash: 'new-h', afterId: early })).toBeUndefined();
      const rows = await engine.executeRaw<{ id: string; prior_hash: string | null }>('SELECT id, prior_hash FROM belief_events WHERE source_id = $1', [src]);
      const prior = new Map(rows.map((r) => [Number(r.id), r.prior_hash]));
      expect(prior.get(early)).toBe('old-h');
      expect(prior.get(later)).toBe('new-h');
      expect(prior.get(differs)).toBe('other-h');
      expect(prior.get(foreign)).toBe('old-h');
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
  recordSyncConversion: async () => {
    // Needs a live source row to read back: use an isolated source, newest conversion first, then clean up.
    const sourceId = 'smoke-g02-src';
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [sourceId]);
      const conv = (id: string) => ({ request_id: id, path: `${id}.md`, slug: null, run_id: 'smoke-g02-run', outcome: 'held' as const, converted_at: '2026-01-01T00:00:00.000Z' });
      await engine.recordSyncConversion(sourceId, incarnation, conv('r1'));
      await engine.recordSyncConversion(sourceId, incarnation, conv('r2'));
      const rows = await engine.readSyncConversionRows<{ request_id: string }>([sourceId]);
      expect(rows).toHaveLength(1);
      expect(rows[0].source_id).toBe(sourceId);
      expect(rows[0].conversions!.map((c) => c.request_id)).toEqual(['r2', 'r1']);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-conversions' AND fingerprint LIKE $1`, [`${sourceId}:%`]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [sourceId]);
    }
  },

  redactPurgedBeliefKeys: async () => {
    // Clears value, value hash and prior hash and marks purged on the source's fact and take events with a purged fingerprint and on every event of the purged lifetimes, answering how many it marked; a second run, other sources and the legacy-claims form of the call change nothing more.
    const src = 'smoke-p6-g6-bel-red2';
    const otherSrc = 'smoke-p6-g6-bel-red2-o';
    const life = '00000000-0000-4000-8000-0000000006f1';
    const ev = async (source: string, key: string, kind: string, fp: string | null, lifetime: string | null) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, page_lifetime, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, claim_fp, value, value_hash, prior_hash)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, $3::uuid, 'smoke-p6-g6/bel', $4, $5, 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, $6, '{"fact":"x"}'::jsonb, 'vh', 'ph') RETURNING id`,
        [`${source}:${key}`, source, lifetime, kind, key, fp]))[0]!.id);
    try {
      const factHit = await ev(src, 'f-hit', 'fact', 'purged-fp', null);
      const takeHit = await ev(src, 't-hit', 'take', 'purged-fp', null);
      const lifeHit = await ev(src, 'l-hit', 'page', null, life);
      const miss = await ev(src, 'f-miss', 'fact', 'kept-fp', null);
      const linkMiss = await ev(src, 'link-miss', 'link', 'purged-fp', null);
      const foreign = await ev(otherSrc, 'f-foreign', 'fact', 'purged-fp', null);
      const input = { sourceId: src, claimFps: ['purged-fp'], lifetimes: [life], legacyClaims: [] as string[] };
      expect(await engine.redactPurgedBeliefKeys(input)).toBe(3);
      const read = async () => new Map((await engine.executeRaw<{ id: string; value: unknown; value_hash: string | null; prior_hash: string | null; purged: boolean }>(
        'SELECT id, value, value_hash, prior_hash, purged FROM belief_events WHERE source_id IN ($1, $2)', [src, otherSrc])).map((r) => [Number(r.id), r]));
      let rows = await read();
      for (const id of [factHit, takeHit, lifeHit]) expect(rows.get(id)).toMatchObject({ value: null, value_hash: null, prior_hash: null, purged: true });
      for (const id of [miss, linkMiss, foreign]) expect(rows.get(id)).toMatchObject({ value_hash: 'vh', prior_hash: 'ph', purged: false });
      // Already cleared events are skipped, so a repeat marks none.
      expect(await engine.redactPurgedBeliefKeys(input)).toBe(0);
      // The legacy-claims form runs the same clearing (on PGLite the old and current fingerprints agree) and redacts nothing else.
      expect(await engine.redactPurgedBeliefKeys({ ...input, legacyClaims: ['smoke-p6-g6 legacy claim'] })).toBe(0);
      rows = await read();
      expect(rows.get(miss)).toMatchObject({ value_hash: 'vh', purged: false });
      const other = await ev(src, 'f-second', 'fact', 'second-fp', null);
      expect(await engine.redactPurgedBeliefKeys({ sourceId: src, claimFps: ['second-fp'], lifetimes: [], legacyClaims: ['smoke-p6-g6 legacy claim'] })).toBe(1);
      expect((await read()).get(other)).toMatchObject({ value: null, purged: true });
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id IN ($1, $2)', [src, otherSrc]);
    }
  },
  redactWriteRequestRow: async () => {
    // A redacted request keeps its row but drops its intent and error message, is marked compacted, and records the terminal reservation, outcome and error detail.
    const src = 'smoke-p6-g1-redact';
    let wt = '';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const inc = (await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [src]))[0].incarnation;
      wt = (await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_worktrees DEFAULT VALUES RETURNING id`))[0].id;
      const id = (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_requests(principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, worktree_id, digest, authority, intent_bytes, terminal_reservation, state, intent, error_code, error_message)
         VALUES ('application', 'smoke-p6-g1', gen_random_uuid(), 'put_page', $1, $2, 'smoke-p6-g1/redact', $3, 'smoke-p6-g1-digest', '{}'::jsonb, 10, 100, 'failed', '{"secret":"x"}'::jsonb, 'storage_error', 'smoke-p6-g1 boom')
         RETURNING id`, [src, inc, wt]))[0].id;
      const read = async () => (await engine.executeRaw<any>(
        `SELECT intent, compacted, error_message, terminal_reservation, outcome, error_detail FROM persistence_requests WHERE id = $1`, [id]))[0];
      expect(await read()).toMatchObject({ intent: { secret: 'x' }, compacted: false, error_message: 'smoke-p6-g1 boom', terminal_reservation: 100 });
      expect(await engine.redactWriteRequestRow({ id, terminalReservation: 7, outcome: { a: 1 }, errorDetail: { b: 2 } } as any)).toBeUndefined();
      const after = await read();
      expect(after.intent).toBeNull();
      expect(after.compacted).toBe(true);
      expect(after.error_message).toBeNull();
      expect(Number(after.terminal_reservation)).toBe(7);
      expect(after.outcome).toEqual({ a: 1 });
      expect(after.error_detail).toEqual({ b: 2 });
    } finally {
      if (wt) {
        await engine.executeRaw(`DELETE FROM persistence_requests WHERE worktree_id = $1`, [wt]);
        await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE id = $1`, [wt]);
      }
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
  registerPurgeRedaction: async () => {
    // Records a purge suppression (source, subject, field, purge request, field hash) unless the identical one is already recorded; a different hash, request, field or subject adds a row, and the new row starts unreleased.
    const src = 'smoke-p6-g4-rpr';
    const r1 = '00000000-0000-4000-8000-00000000a101';
    const r2 = '00000000-0000-4000-8000-00000000a102';
    const rows = async () => engine.executeRaw<{ subject_key: string; field: string; purge_request: string; field_hash: string; released_by: string | null; released_hash: string | null }>(
      `SELECT subject_key, field, purge_request::text AS purge_request, field_hash, released_by::text AS released_by, released_hash FROM belief_redactions WHERE source_id = $1 ORDER BY subject_key, field, purge_request, field_hash`, [src]);
    try {
      expect(await rows()).toEqual([]);
      const base = { sourceId: src, subjectKey: 'people/alice', field: 'title', purgeRequest: r1, fieldHash: 'hash-1' };
      await engine.registerPurgeRedaction(base);
      await engine.registerPurgeRedaction(base);
      expect(await rows()).toEqual([{ subject_key: 'people/alice', field: 'title', purge_request: r1, field_hash: 'hash-1', released_by: null, released_hash: null }]);
      await engine.registerPurgeRedaction({ ...base, fieldHash: 'hash-2' });
      await engine.registerPurgeRedaction({ ...base, purgeRequest: r2 });
      await engine.registerPurgeRedaction({ ...base, field: 'summary' });
      await engine.registerPurgeRedaction({ ...base, subjectKey: 'people/bob' });
      await engine.registerPurgeRedaction({ ...base, fieldHash: 'hash-2' });
      expect((await rows()).map(r => [r.subject_key, r.field, r.purge_request, r.field_hash])).toEqual([
        ['people/alice', 'summary', r1, 'hash-1'],
        ['people/alice', 'title', r1, 'hash-1'],
        ['people/alice', 'title', r1, 'hash-2'],
        ['people/alice', 'title', r2, 'hash-1'],
        ['people/bob', 'title', r1, 'hash-1'],
      ]);
    } finally {
      await engine.executeRaw(`DELETE FROM belief_redactions WHERE source_id = $1`, [src]);
    }
  },
  relationExists: async () => {
    // Answers whether a relation name resolves on the connection's search path: a real table is true, a name nothing owns is false.
    expect(await engine.relationExists('pages')).toBe(true);
    expect(await engine.relationExists('facts')).toBe(true);
    expect(await engine.relationExists('smoke_p6_g2_no_such_relation')).toBe(false);
  },
  releasePurgeRedactionsForField: async () => {
    // Releases a field's suppressions on a subject to the field's current hash: every one not already released to that hash and whose redacted text is not that hash is stamped and its purge request answered; the one redacted as that hash, other fields, subjects and sources, and a repeat release change nothing.
    const src = 'smoke-p6-g4-rrf';
    const other = 'smoke-p6-g4-rrf-other';
    const [r1, r2, r3, r4] = ['a201', 'a202', 'a203', 'a204'].map(n => `00000000-0000-4000-8000-00000000${n}`);
    const release = '00000000-0000-4000-8000-00000000a2f1';
    const release2 = '00000000-0000-4000-8000-00000000a2f2';
    try {
      const add = (sourceId: string, subjectKey: string, field: string, purgeRequest: string, fieldHash: string) =>
        engine.registerPurgeRedaction({ sourceId, subjectKey, field, purgeRequest, fieldHash });
      await add(src, 'people/alice', 'title', r1, 'hash-1');
      await add(src, 'people/alice', 'title', r2, 'hash-2');
      await add(src, 'people/alice', 'summary', r3, 'hash-3');
      await add(src, 'people/bob', 'title', r4, 'hash-4');
      await add(other, 'people/alice', 'title', r4, 'hash-5');
      const target = { sourceId: src, subjectKey: 'people/alice', field: 'title' };
      expect(await engine.releasePurgeRedactionsForField({ ...target, releasedBy: release, releasedHash: 'hash-1' })).toEqual([r2]);
      expect(await engine.releasePurgeRedactionsForField({ ...target, releasedBy: release, releasedHash: 'hash-1' })).toEqual([]);
      const state = async () => engine.executeRaw<{ source_id: string; subject_key: string; field: string; purge_request: string; released_by: string | null; released_hash: string | null }>(
        `SELECT source_id, subject_key, field, purge_request::text AS purge_request, released_by::text AS released_by, released_hash FROM belief_redactions WHERE source_id IN ($1, $2) ORDER BY purge_request`, [src, other]);
      expect((await state()).map(r => [r.purge_request, r.released_by, r.released_hash])).toEqual([
        [r1, null, null], [r2, release, 'hash-1'], [r3, null, null], [r4, null, null], [r4, null, null],
      ]);
      // A later release to hash-2 takes the rows whose redacted text is not hash-2: r1, though r2 (redacted as hash-2) keeps its earlier release.
      expect(await engine.releasePurgeRedactionsForField({ ...target, releasedBy: release2, releasedHash: 'hash-2' })).toEqual([r1]);
      expect((await state()).filter(r => r.field === 'title' && r.subject_key === 'people/alice' && r.source_id === src).map(r => [r.purge_request, r.released_by, r.released_hash])).toEqual([
        [r1, release2, 'hash-2'], [r2, release, 'hash-1'],
      ]);
      expect((await state()).filter(r => r.released_by === null).length).toBe(3);
      expect(await engine.releasePurgeRedactionsForField({ ...target, sourceId: 'smoke-p6-g4-rrf-none', releasedBy: release, releasedHash: 'hash-9' })).toEqual([]);
    } finally {
      await engine.executeRaw(`DELETE FROM belief_redactions WHERE source_id IN ($1, $2)`, [src, other]);
    }
  },
  releaseTerminalBytes: async () => {
    // Lowers an isolated counter row's terminal_bytes by at most what it holds (never below zero).
    const key = 'smoke-g02-counter';
    try {
      await engine.executeRaw('INSERT INTO persistence_counters (key, terminal_bytes) VALUES ($1, 100) ON CONFLICT (key) DO UPDATE SET terminal_bytes = 100', [key]);
      const read = async () => Number((await engine.executeRaw<{ t: string }>('SELECT terminal_bytes::text AS t FROM persistence_counters WHERE key = $1', [key]))[0].t);
      await engine.releaseTerminalBytes(key, 30);
      expect(await read()).toBe(70);
      await engine.releaseTerminalBytes(key, 1_000);
      expect(await read()).toBe(0);
      // Unknown counter key: resolves without touching anything.
      expect(await engine.releaseTerminalBytes('smoke-g02-no-such-counter', 5)).toBeUndefined();
    } finally {
      await engine.executeRaw('DELETE FROM persistence_counters WHERE key = $1', [key]);
    }
  },

  replaceGitHoldRow: async () => {
    // Compare-and-set: lands only while the stored record still equals `expected`.
    const [src, inc, path] = ['smoke-g02-src', '00000000-0000-4000-8000-000000000203', 'smoke-g02/a.md'];
    const fp = `${src}:${inc}:${path}`;
    try {
      expect(await engine.replaceGitHoldRow(src, inc, path, { code: 'x' }, { code: 'y' })).toBe(false); // no row yet
      await engine.writeGitHoldRow(src, inc, path, { code: 'x' });
      expect(await engine.replaceGitHoldRow(src, inc, path, { code: 'stale' }, { code: 'y' })).toBe(false);
      expect(await engine.replaceGitHoldRow(src, inc, path, { code: 'x' }, { code: 'y' })).toBe(true);
      expect(await engine.readOpCheckpointRecords('sync-hold', [fp])).toEqual([{ code: 'y' }]);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE fingerprint = $1', [fp]);
    }
  },

  requestGitHoldRetry: async () => {
    // Paths merge without duplicates in byte order; the request is stamped with the latest requestedAt.
    const [src, inc] = ['smoke-g02-src', '00000000-0000-4000-8000-000000000204'];
    const fp = `${src}:${inc}`;
    try {
      await engine.requestGitHoldRetry(src, inc, ['b.md', 'a.md'], '2026-01-01T00:00:00.000Z');
      await engine.requestGitHoldRetry(src, inc, ['c.md', 'a.md'], '2026-01-02T00:00:00.000Z');
      const [rec] = (await engine.readOpCheckpointRecords('sync-hold-retry', [fp])) as Array<{ paths: string[]; requested_at: string; source_id: string }>;
      expect(rec.source_id).toBe(src);
      expect(rec.paths).toEqual(['a.md', 'b.md', 'c.md']);
      expect(rec.requested_at).toBe('2026-01-02T00:00:00.000Z');
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-hold-retry' AND fingerprint = $1`, [fp]);
    }
  },

  resolveChainAnchorRows: async () => {
    // Every readable live copy of a slug, with its page id and source; unknown slug is [].
    const rows = await engine.resolveChainAnchorRows('wiki/vc/fund-a', {});
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(fundAPageId);
    expect(rows[0].source_id).toBe('default');
    expect(await engine.resolveChainAnchorRows('smoke-g02-missing', {})).toEqual([]);
    expect(await engine.resolveChainAnchorRows('wiki/vc/fund-a', { sourceId: 'smoke-g02-no-source' })).toEqual([]);
  },

  revokeLocalWriterRow: async () => {
    // Stamps revoked_at on a registered local writer and returns true, a second revoke keeps the first time, and an unknown writer returns false.
    const id = '00000000-0000-4000-8000-0000000b0491';
    try {
      await engine.executeRaw(`INSERT INTO persistence_local_writers (id, lane, credential_hash, grant_ceiling) VALUES ($1::uuid, 'cli', 'smoke-hash', '{}'::jsonb)`, [id]);
      const read = async () => (await engine.executeRaw<{ revoked_at: Date | null }>(`SELECT revoked_at FROM persistence_local_writers WHERE id = $1::uuid`, [id]))[0].revoked_at;
      expect(await read()).toBeNull();
      expect(await engine.revokeLocalWriterRow(id)).toBe(true);
      const first = await read();
      expect(first).toBeInstanceOf(Date);
      await engine.executeRaw(`SELECT pg_sleep(0.02)`);
      expect(await engine.revokeLocalWriterRow(id)).toBe(true);
      expect((await read())!.getTime()).toBe(first!.getTime());
      expect(await engine.revokeLocalWriterRow('00000000-0000-4000-8000-0000000b04ff')).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_local_writers WHERE id = $1::uuid`, [id]);
    }
  },
  rewriteBeliefEventFields: async () => {
    // Rewrites one event's value, value hash and redacted fields by id, keeping its prior hash only while an earlier event of the same subject still has that value hash.
    const src = 'smoke-p6-g6-bel-rwf';
    const ev = async (key: string, hash: string | null, prior: string | null) =>
      Number((await engine.executeRaw<{ id: string }>(
        `INSERT INTO belief_events (event_key, source_id, source_incarnation, slug, subject_kind, subject_key, event_type, trust_tier, visibility, publication_id, ord, state_hash, cause, value, value_hash, prior_hash)
         VALUES (convert_to($1, 'UTF8'), $2, '00000000-0000-4000-8000-0000000006d0'::uuid, 'smoke-p6-g6/bel', 'fact', 'rwf-key', 'smoke', 'unknown', 'private', '00000000-0000-4000-8000-0000000006d1'::uuid, 0, 'sh', '{}'::jsonb, '{"fact":"old"}'::jsonb, $3, $4) RETURNING id`,
        [`${src}:${key}`, src, hash, prior]))[0]!.id);
    try {
      const first = await ev('first', 'h1', null);
      const chained = await ev('chained', 'h2', 'h1');
      const dangling = await ev('dangling', 'h3', 'h-gone');
      expect(await engine.rewriteBeliefEventFields({ sourceId: src, id: chained, value: '{"fact":"new","context":"[redacted]"}', valueHash: 'h2-new', redactedFields: ['context'] })).toBeUndefined();
      expect(await engine.readBeliefEventValue(src, chained)).toEqual({ value: { fact: 'new', context: '[redacted]' }, value_hash: 'h2-new', redacted_fields: ['context'] });
      await engine.rewriteBeliefEventFields({ sourceId: src, id: dangling, value: '{"fact":"new3"}', valueHash: 'h3-new', redactedFields: [] });
      expect(await engine.readBeliefEventValue(src, dangling)).toEqual({ value: { fact: 'new3' }, value_hash: 'h3-new', redacted_fields: [] });
      const prior = new Map((await engine.executeRaw<{ id: string; prior_hash: string | null }>('SELECT id, prior_hash FROM belief_events WHERE source_id = $1', [src])).map((r) => [Number(r.id), r.prior_hash]));
      expect(prior.get(chained)).toBe('h1');
      expect(prior.get(dangling)).toBeNull();
      expect(prior.get(first)).toBeNull();
      expect((await engine.readBeliefEventValue(src, first))!.value_hash).toBe('h1');
    } finally {
      await engine.executeRaw('DELETE FROM belief_events WHERE source_id = $1', [src]);
    }
  },
  runSyncStatement: async () => {
    // A named read statement runs its text on the engine's executeRaw with the given binds.
    const hit = await engine.runSyncStatement<{ one: number }>('slug_prefix_probe', ['default', 'wiki/vc/%']);
    expect(hit.map((r) => Number(r.one))).toEqual([1]);
    expect(await engine.runSyncStatement('slug_prefix_probe', ['default', 'smoke-g02-none/%'])).toEqual([]);
    // Also runs inside a transaction (the engine's executeRaw is the transaction's).
    await engine.transaction(async (tx) => {
      const inTx = await tx.runSyncStatement<{ one: number }>('slug_prefix_probe', ['default', 'wiki/biology/%']);
      expect(inTx.map((r) => Number(r.one))).toEqual([1]);
    });
  },

  scanExactBatch: async () => {
    // One batch of the exact-phrase scan: a phrase with no searchable word is null; a seeded word finds pages after the cursor.
    const opts = { phrase: 'cells', excludeSlugPrefixes: [] as string[], excludePrivate: false, remote: false, limit: 50, deadlineMs: 10_000 };
    const rows = await engine.scanExactBatch(opts, 0, 50, 10_000);
    expect(Array.isArray(rows)).toBe(true);
    expect(rows!.some((r) => r.slug === 'wiki/biology/cells')).toBe(true);
    expect(rows!.every((r) => typeof r.page_id === 'number')).toBe(true);
    // Cursor past every page: nothing left to scan.
    expect(await engine.scanExactBatch(opts, 999_999_999, 50, 10_000)).toEqual([]);
    expect(await engine.scanExactBatch({ ...opts, phrase: '' }, 0, 50, 10_000)).toBeNull();
  },

  selectProjectionWindowJobs: async () => {
    // A fresh brain returns an array: window and recent rows, or one row of nulls that carries the high water.
    const rows = await engine.selectProjectionWindowJobs({ after: { source_incarnation: '00000000-0000-0000-0000-000000000000', slug: '' }, highWater: null }, true);
    expect(Array.isArray(rows)).toBe(true);
    for (const r of rows) expect([null, 'recent', 'window']).toContain(r.lane);
  },
  setLocalStatementTimeout: async () => {
    // Sets the transaction-local timeout; invalid values are refused before any SQL; the setting ends with the transaction.
    await engine.transaction(async (tx) => {
      await tx.setLocalStatementTimeout(12_345);
      const [row] = await tx.executeRaw<{ t: string }>(`SELECT current_setting('statement_timeout') AS t`);
      expect(row.t).toBe('12345ms');
    });
    await expect(engine.setLocalStatementTimeout(-1)).rejects.toThrow(/non-negative integer/);
    await expect(engine.setLocalStatementTimeout(1.5)).rejects.toThrow(/non-negative integer/);
    const [after] = await engine.executeRaw<{ t: string }>(`SELECT current_setting('statement_timeout') AS t`);
    expect(after.t).not.toBe('12345ms');
  },

  stampVersionChangeReason: async () => {
    // Stamps the reason on versions of the page newer than `afterVersionId`; answers how many took it.
    // Isolated source + page so no seeded page grows a version.
    const sourceId = 'smoke-g02-src';
    const slug = 'smoke-g02/versioned';
    try {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
      const first = await engine.putPage(slug, { type: 'note', title: 'V1', compiled_truth: 'one.' }, { sourceId });
      expect(await engine.readLatestVersionId(first.id)).toBeNull();
      await engine.createVersion(slug, { sourceId });
      const before = (await engine.readLatestVersionId(first.id))!;
      const added = await engine.createVersion(slug, { sourceId });
      const latest = (await engine.readLatestVersionId(first.id))!;
      expect(latest).toBe(added.id);
      expect(latest).toBeGreaterThan(before);
      expect(await engine.stampVersionChangeReason({ pageId: first.id, afterVersionId: latest, reason: 'smoke-g02' })).toBe(0);
      expect(await engine.stampVersionChangeReason({ pageId: first.id, afterVersionId: before, reason: 'smoke-g02' })).toBe(1);
      const reasons = await engine.executeRaw<{ change_reason: string | null }>('SELECT change_reason FROM page_versions WHERE id = $1', [latest]);
      expect(reasons[0].change_reason).toBe('smoke-g02');
      // Unknown page: nothing to stamp.
      expect(await engine.stampVersionChangeReason({ pageId: 999_999_999, afterVersionId: 0, reason: 'smoke-g02' })).toBe(0);
    } finally {
      await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [sourceId]);
      await engine.executeRaw('DELETE FROM sources WHERE id = $1', [sourceId]);
    }
  },

  stampWorktreeHeartbeats: async () => {
    // Stamps heartbeat_at to now on every worktree the host owns and leaves another host's worktrees untouched.
    const host = '00000000-0000-4000-8000-0000000b04a1';
    const other = '00000000-0000-4000-8000-0000000b04a2';
    try {
      const ins = async (h: string) => (await engine.executeRaw<{ id: string }>(
        `INSERT INTO persistence_worktrees (owner_host_id, state, heartbeat_at) VALUES ($1::uuid, 'active', '2020-01-01T00:00:00Z') RETURNING id::text AS id`, [h]))[0].id;
      const mine1 = await ins(host);
      const mine2 = await ins(host);
      const theirs = await ins(other);
      const beat = async (id: string) => (await engine.executeRaw<{ heartbeat_at: Date }>(`SELECT heartbeat_at FROM persistence_worktrees WHERE id = $1::uuid`, [id]))[0].heartbeat_at;
      await engine.stampWorktreeHeartbeats(host);
      for (const id of [mine1, mine2]) expect(Date.now() - (await beat(id)).getTime()).toBeLessThan(60_000);
      expect((await beat(theirs)).toISOString()).toBe('2020-01-01T00:00:00.000Z');
      await engine.stampWorktreeHeartbeats('00000000-0000-4000-8000-0000000b04a3');
      expect((await beat(theirs)).toISOString()).toBe('2020-01-01T00:00:00.000Z');
    } finally {
      await engine.executeRaw(`DELETE FROM persistence_worktrees WHERE owner_host_id = ANY($1::uuid[])`, [[host, other]]);
    }
  },
  updatePageBodyForPurge: async () => {
    // Stores the page's new body, timeline and content hash and voids its text projection and embedding signature; a wrong source id changes nothing.
    const src = 'smoke-p6-g3-rewrite-body';
    const other = 'smoke-p6-g3-rewrite-body-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      const page = await engine.putPage('smoke-p6-g3/rwb', { type: 'note', title: 'Smoke rwb', compiled_truth: 'original secret body' }, { sourceId: src });
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision, embedding_signature = 'smoke-sig' WHERE id = $1`, [page.id]);
      const read = async () => (await engine.executeRaw<{ compiled_truth: string; timeline: string; content_hash: string; tp: string | null; sig: string | null }>(
        `SELECT compiled_truth, timeline, content_hash, text_projection_revision::text AS tp, embedding_signature AS sig FROM pages WHERE id = $1`, [page.id]))[0]!;
      await engine.updatePageBodyForPurge(other, page.id, 'WRONG', 'WRONG', 'wronghash');
      const untouched = await read();
      expect(untouched.compiled_truth).toBe('original secret body');
      expect(untouched.tp).not.toBeNull();
      expect(untouched.sig).toBe('smoke-sig');
      await engine.updatePageBodyForPurge(src, page.id, 'purged body', '- 2026-01-01 | smoke', 'smoke-hash-1');
      expect(await read()).toEqual({ compiled_truth: 'purged body', timeline: '- 2026-01-01 | smoke', content_hash: 'smoke-hash-1', tp: null, sig: null });
    } finally {
      await engine.executeRaw(`DELETE FROM pages WHERE source_id IN ($1, $2)`, [src, other]);
      await engine.executeRaw(`DELETE FROM sources WHERE id IN ($1, $2)`, [src, other]);
    }
  },
  upsertFenceCandidatePart: async () => {
    // A judged part is stored under its candidate with the ids; a second part is added beside the first, and a repeat of one part replaces it.
    const op = 'smoke-p6-g2-fence-upsert';
    const ids = { sourceId: 'smoke-p6-g2-fence-upsert', incarnation: 'smoke-p6-g2-inc', key: 'smoke/p6-g2/upsert' };
    const base = { tier: 'manual' as const, reasons: ['smoke'], location: null, sha256: 'smoke-p6-g2', checked_at: '2020-01-01T00:00:00Z' };
    const page = { ...base, page_id: 7, updated_at: '2020-01-01T00:00:00Z', content_hash: null, source_path: null };
    const read = () => engine.executeRaw<{ record: Record<string, unknown> }>(
      `SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op = $1 AND fingerprint = 'smoke-p6-g2-upsert:a'`, [op]);
    try {
      expect(await read()).toEqual([]);
      expect(await engine.upsertFenceCandidatePart(op, 'smoke-p6-g2-upsert:a', ids, 'page', page)).toBeUndefined();
      const first = (await read())[0]!.record;
      expect(first).toMatchObject({ version: 1, source_id: ids.sourceId, incarnation: ids.incarnation, key: ids.key, page: { page_id: 7, tier: 'manual' } });
      expect(first.file).toBeUndefined();
      await engine.upsertFenceCandidatePart(op, 'smoke-p6-g2-upsert:a', ids, 'file', { ...base, path: 'a.md', mtime_ms: 5 });
      await engine.upsertFenceCandidatePart(op, 'smoke-p6-g2-upsert:a', ids, 'page', { ...page, page_id: 8 });
      const second = (await read())[0]!.record;
      expect(second).toMatchObject({ key: ids.key, page: { page_id: 8 }, file: { path: 'a.md', mtime_ms: 5 } });
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
  writeFenceScanRecord: async () => {
    // The record is stored as the one element of completed_keys, and a second write at the same (op, fingerprint) replaces it.
    const op = 'smoke-p6-g2-fence-scan-write';
    const mk = (afterId: number) => ({
      version: 1 as const, source_id: 'smoke-p6-g2-write', incarnation: 'smoke-p6-g2-inc', rules: 'smoke-p6-g2-rules',
      pages: { watermark: null, pass: null, backfill: { after_id: afterId, done: false, started_at: '2020-01-01T00:00:00Z' } },
      files: null, census: { complete: false, fresh_at: null, checked_at: '2020-01-01T00:00:00Z' },
    });
    try {
      expect(await engine.writeFenceScanRecord(op, 'smoke-p6-g2-write:inc', mk(1))).toBeUndefined();
      await engine.writeFenceScanRecord(op, 'smoke-p6-g2-write:inc', mk(2));
      const rows = await engine.executeRaw<{ n: number; after_id: number }>(
        `SELECT jsonb_array_length(completed_keys) AS n, (completed_keys->0->'pages'->'backfill'->>'after_id')::int AS after_id
           FROM op_checkpoints WHERE op = $1`, [op]);
      expect(rows).toEqual([{ n: 1, after_id: 2 }]);
    } finally {
      await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1`, [op]);
    }
  },
  writeSyncAdmissionStamp: async () => {
    // Returns set_at as stored (an ISO-ish timestamp text); a second write for the same key replaces the value and re-dates it.
    const op = 'smoke-g02-stamp-op';
    const fp = 'smoke-g02-stamp-fp';
    try {
      const first = await engine.writeSyncAdmissionStamp(op, fp, 'restricted');
      expect(typeof first).toBe('string');
      expect(Number.isNaN(Date.parse(first))).toBe(false);
      const second = await engine.writeSyncAdmissionStamp(op, fp, 'open');
      expect(Date.parse(second)).toBeGreaterThanOrEqual(Date.parse(first));
      const rows = await engine.executeRaw<{ n: string; value: string }>(
        `SELECT jsonb_array_length(completed_keys)::text AS n, completed_keys->0->>'value' AS value FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`,
        [op, fp],
      );
      expect(rows).toEqual([{ n: '1', value: 'open' }]);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, fp]);
    }
  },

  writeSyncPassRow: async () => {
    // Lands when pinned (or when the stored row carries the value's lease_token); a foreign lease token is refused.
    const [src, inc] = ['smoke-g02-src', '00000000-0000-4000-8000-000000000206'];
    const pass = (token: string, outcome: string) => ({ lease_token: token, telemetry: { outcome } });
    try {
      expect(await engine.writeSyncPassRow(src, inc, pass('t1', 'open'))).toBe(true); // no row: inserts
      expect(await engine.writeSyncPassRow(src, inc, pass('other', 'open'))).toBe(false); // foreign lease
      expect(await engine.writeSyncPassRow(src, inc, pass('t1', 'open'), { clock: true })).toBe(true);
      const read = await engine.readSyncPassRow<{ lease_token: string; telemetry: { outcome: string; started_at?: string } }>(src, inc);
      expect(read!.value!.lease_token).toBe('t1');
      expect(typeof read!.value!.telemetry.started_at).toBe('string');
      expect(await engine.writeSyncPassRow(src, inc, pass('other', 'closed'), { pin: true })).toBe(true);
      // onlyOpen refuses a row whose outcome is no longer open.
      expect(await engine.writeSyncPassRow(src, inc, pass('other', 'open'), { onlyOpen: true })).toBe(false);
      const after = await engine.readSyncPassRow<{ lease_token: string }>(src, inc);
      expect(after!.value!.lease_token).toBe('other');
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE fingerprint = $1', [`${src}:${inc}`]);
    }
  },
  writerReleaseStore: async () => {
    // Builds the writer-release store, whose reads list the configured sources and their local paths and return numeric binding counts.
    const src = 'smoke-writerReleaseStore';
    try {
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, '/var/tmp/smoke-writerReleaseStore')`, [src]);
      const store = await engine.writerReleaseStore();
      const configured = await store.configuredSources(false);
      expect(configured.map((r) => r.id)).toContain('default');
      const mine = configured.find((r) => r.id === src);
      expect(mine).toMatchObject({ id: src, local_path: '/var/tmp/smoke-writerReleaseStore' });
      expect(await store.sourceLocalPaths()).toContain('/var/tmp/smoke-writerReleaseStore');
      expect(await store.boundSourceIds()).not.toContain(src);
      expect(typeof (await store.sourceBindingCount())).toBe('number');
      expect(typeof (await store.writerProtocolCount())).toBe('number');
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
    }
  },
};

describe('uncovered-method smokes (seeded PGLite)', () => {
  beforeAll(async () => {
    configureGateway({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: DIM,
      env: { ...process.env },
    });
    engine = new PGLiteEngine();
    await engine.connect({}); // in-memory
    await engine.initSchema();

    const fundA = await engine.putPage('wiki/vc/fund-a', {
      type: 'note',
      title: 'Fund A',
      compiled_truth: 'about fund a.',
    });
    fundAPageId = fundA.id;
    await engine.putPage('wiki/vc/fund-b', { type: 'note', title: 'Fund B', compiled_truth: 'about fund b.' });
    await engine.putPage('wiki/biology/cells', { type: 'note', title: 'Cells', compiled_truth: 'about cells.' });
    // fund-b gets one inbound link → the prefix-sampling tiebreaker target.
    await engine.addLink('wiki/vc/fund-a', 'wiki/vc/fund-b');
    // One embedded chunk on fund-b → representative_chunk_id is non-null.
    await engine.upsertChunks('wiki/vc/fund-b', [
      {
        chunk_index: 0,
        chunk_text: 'about fund b.',
        chunk_source: 'compiled_truth',
        embedding: unitEmbedding(),
        token_count: 3,
      },
    ]);
    // One take with a hand-written embedding for getTakeEmbeddings.
    await engine.addTakesBatch([
      { page_id: fundAPageId, row_num: 1, claim: 'Fund A is focused', kind: 'take', holder: 'world', weight: 0.7 },
    ]);
    const [take] = await engine.listTakes({ page_id: fundAPageId });
    fundATakeId = take.id;
    const vecStr = '[' + Array.from(unitEmbedding()).join(',') + ']';
    await engine.executeRaw(`UPDATE takes SET embedding = $1::vector, embedded_at = now() WHERE id = $2`, [
      vecStr,
      fundATakeId,
    ]);
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
    resetGateway(); // R5: restore the preload baseline for later files in this shard
  });

  test('kind discriminator (readonly instance property, not on the prototype)', () => {
    expect(engine.kind).toBe('pglite');
  });

  test('smoke map covers exactly the UNCALLED allowlist', () => {
    expect(Object.keys(SMOKES).sort()).toEqual([...UNCALLED].sort());
  });

  for (const name of Object.keys(SMOKES)) {
    test(`smoke: ${name}`, () => SMOKES[name]());
  }

  for (const name of Object.keys(EX_UNCALLED_SHAPE_PINS)) {
    test(`shape pin (ex-UNCALLED): ${name}`, () => EX_UNCALLED_SHAPE_PINS[name]());
  }

  // getTakeEmbeddings left UNCALLED at the master merge (#3776 gave it real
  // coverage elsewhere); its shape pin stays here, inside the seeded engine's
  // lifecycle, no longer tied to the UNCALLED map.
  test('getTakeEmbeddings shape pin (ex-UNCALLED): Float32Array rehydration + omissions', async () => {
    const embs = await engine.getTakeEmbeddings([fundATakeId, 999_999]);
    expect(embs.size).toBe(1);
    const vec = embs.get(fundATakeId);
    expect(vec).toBeInstanceOf(Float32Array);
    expect(vec!.length).toBe(DIM);
    expect(vec![0]).toBeCloseTo(1);
    expect((await engine.getTakeEmbeddings([])).size).toBe(0);
  });
});
