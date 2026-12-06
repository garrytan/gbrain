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
  'readOauthClient',
  'readLivePageIdBySlug', 'findTakeId',
  // decide family, group B: calibration profiles
  'getLatestCalibrationProfile', 'insertCalibrationProfile', 'purgeCalibrationProfilesByWave',
  
  // Lifecycle
  'connect', 'disconnect', 'reconnect', 'initSchema', 'transaction', 'transactionDirect', 'registerBeforeDisconnect', 'withReservedConnection',
  // Pages CRUD
  'getPage', 'readPageSnapshot', 'readPageSnapshotsBatch', 'lockPageKeys', 'putPage', 'findDuplicatePage', 'findDuplicatePages', 'deletePage', 'deletePages', 'resolveSlugsByPaths',
  'softDeletePage', 'softDeletePages', 'restorePage', 'purgeDeletedPages', 'listPages', 'findPages', 'listKnownNames', 'countPagesBy', 'resolveSlugs', 'getAllSlugs',
  'listAllPageRefs', 'listEntityKeyRows', 'listIdentityDecisions', 'listRestrictedIdentityMembers', 'applyIdentityDecisions', 'listAllSources', 'listSourceLocalPaths', 'listLocalPathSources', 'listImportOriginDirs', 'sampleImportedDirSlugs', 'sampleDefaultHashTwinSlugs', 'listActiveSourceConfigs', 'listSourceRoutingRows', 'countDefaultSourceSplit', 'updateSourceConfig', 'getSource', 'readSourceRow', 'lockSourceRow', 'listPrefixSampledPages', 'listCorpusSample', 'markSourceSynced', 'resolveChainAnchorRows', 'listLiveSlugSourceIds',
  'lockSourceForUpdate', 'readOwnerOnlySourcesPresent', 'readOwnerOnlySourceConfig', 'readPageSizeRows', 'holdPageEmbedding',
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
  'readOpCheckpointRecords', 'writeOpCheckpointRecords', 'readRetrievalEvent', 'insertRetrievalEvents',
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
  // Doctor reads, second set (engine-sql/doctor-acc.ts; covered by test/engine-parity/doctor-acc.test.ts)
  
  'isAccessStateUnreadable',
  'listAccessMemberRows',
  
  
  
  
  
  'listDecideReceiptStats', 'listDerivedOriginParks', 'readSyncAdmissionSettingRow',
  // Doctor fence census reads (engine-sql/fence-census.ts; covered by test/engine-parity/doctor-fence-census.test.ts)
  'listFenceCensusSources',
  'listActiveFactsForEntity', 'readLiveStoredBody',
  'countFactFingerprintLeftovers', 'loadPurgeTarget', 'insertFactPurge', 'upsertPagePurges', 'listPageGitEffectsForStrip',
  'listDerivedRows', 'listPageChangeReasons', 'listRequestsRecordingReasons', 'listSegmentedPageBodies', 'listSegmentedVersionBodies', 'setPurgeProbeTimeout',
  'probePurgeDerivations', 'listBeliefEventsForPurgeProbe', 'listFactContextsForPurgeProbe', 'listPageSourcePathsForPurge',
  'listNearestFactsForPurge', 'countLegacyDerivedPages', 'vacuumPurgedTables', 'listPageProseHits', 'readPurgeReceiptSourcePath',
  'countPagePurgeTombstones', 'readDeletePageRequest', 'listPurgeEffects', 'countPurgeFingerprintResidue', 'countPurgeVersionsCarryingClaim',
  'countPurgeReviewRows', 'listPurgeStreamSlugs', 'findPurgeBlockedPublication',
  'setPurgeVersionBody', 'redactVersionChangeReasons', 'listSegmentedVersionsForPurge', 'abortPurgedStagings', 'deletePurgedStagingParts',
  'deletePageViewDigests', 'deleteUnreferencedPurgedTexts', 'insertHoldingPagePurges',
  'insertTakePurge', 'deletePurgeReviewQueue', 'deletePurgeReviewProposals', 'deletePurgeDecideProposals', 'deletePurgeTakeProposals', 'listPurgedPageRevisions', 'insertPurgeEffects', 'listRequestsHoldingStagings', 'countPurgeProbe', 'listPurgeProbeItems', 'listFactProvenance', 'expireDerivedFacts', 'deactivateDerivedTakes', 'softDeleteDerivedPages', 'markNeedsRederive', 'expireFactSuperseded', 'expireFactAtDate', 'readFactActivity', 'listSlotRows',
  // Trust tier reads (engine-sql/trust-tier-reads.ts; covered by test/engine-parity/trust-tier-reads.test.ts)
  'listCorePageRows', 'listPendingCoreEditNotices', 'listTrustScanRows', 'countUnscannedTrustRows', 'readBeliefHistoryRows', 'listVisibleBeliefLifetimes',
  'listVersionTrustTiers', 'listVersionReasonWriters', 'listPageRefsByIds', 'listPageTrustTiersByKey', 'lockLivePagesByKey', 'listValidTimeIdentities', 'pickValidTimeEdition', 'listAmendmentsNotApplied',
  'readPageVersionEdition', 'readCursorEdition', 'pageAwaitsRederive',
  'readTrustScanCursor', 'writeTrustScanCursor', 'listClaimPendingSourceIds', 'readTrustScanCeilings',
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
  'readPageIndexingState',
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
  'listLiveChunksByIds', 'listLiveTakesByIds', 'listRekeyLosers', 'repointSupersededToKept', 'clearOntologySlots',
  'deleteRekeyLosers',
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
  'getAllConfig', 'getConfigValues', 'readManagedModeRows', 'getSourceStrictness', 'readPersistenceBrainId', 'declarePersistence', 'requireSynchronousCommit', 'readLocalWriterRow', 'insertLocalWriterRow', 'readTransactionSettings', 'applyTransactionSettings', 'readCurrentWriteTrust', 'setWriteContext', 'beginSnapshotRead', 'readLedgerSource', 'isFolderRestricted', 'listCoveredSources', 'readMayActFor', 'readAudiencePrincipals', 'readAccessMembers', 'readLiveMember', 'readJournalLimitRows', 'listFenceHoldRows', 'readWriteRequest', 'readWriteRequestById', 'ownsSchemaTables', 'readCounterRows', 'readAdmissionRate', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim', 'lockWriteRequest', 'completeWriteRow', 'lockWriteRequestsById', 'compactTerminalIntent', 'insertPublicationEffects', 'storeSegmentDerivationsIfLive', 'readIgnoredPrivacyLabelPages', 'updateTakeEmbeddings', 'removeLinksByPagesAndSource', 'readRefreshTiming', 'readStoredConfigValue',
  'readOAuthClientWriteGrant', 'readAccessTokenWriteGrant', 'shareLockWriteCredential',
  'readFolderAccess', 'readGitHoldRecords', 'readGitHoldRetryRequest', 'readGitHoldReportInputs', 'lockGitHoldSummary', 'adjustGitHoldSummary', 'readGitHoldRow', 'writeGitHoldRow', 'replaceGitHoldRow', 'deleteGitHoldRow', 'countGitHolds', 'readGitHoldListingRows', 'readGitHoldCodeCountRows', 'readGitImageHoldCountRows', 'readSyncConversionRows', 'recordSyncConversion', 'readSyncPassRow', 'readLiveSyncPassRows', 'writeSyncPassRow', 'lockGenerationKey', 'readLiveGenerationRow', 'listHeldGenerationRows', 'listAccessTokens',
  'readScopeSourceConfigs',
  // The write journal's claim upkeep, admission reads and housekeeping (engine-sql/persistence-claims.ts, persistence-housekeeping.ts).
  'readSourceMembership', 'findTopologyChanges', 'renewWriteClaim', 'releaseUnpublishedClaim', 'claimHousekeepingTurn',
  'completeHousekeepingTurn', 'readReceiptBudget', 'readCapacityForecastInputs', 'deleteProjectionJob', 'readChunkKeepState', 'clearUnkeptChunkVectors',
  'setProjectionChunkerVersion', 'hasDrainableProjectionJob', 'readChunkRowsFingerprint', 'deleteUnkeptChunks',
  'listStaleChunkVectors', 'clearChunkVectors', 'readProjectionHead', 'isDeferredReplacementHeld',
  'renewDeferredReplacementClaim', 'releaseDeferredReplacementClaim', 'countPendingTextChunks',
  'queuePageProjectionJob',
  'readWriteRequestsByRequestIds', 'readOwnerHostBinding', 'readSegmentedGateEvidence', 'readNotifierStatusRows', 'hasNotifierCoverage',
  'readLivePageFrontmatter', 'readPrivateOnlySlugs', 'readRequestEffects',
  // The batch 9 fence repair bookkeeping (engine-sql/fence-repair-records.ts; test/engine-parity/repair-fence-records.test.ts)
  'listSourceCheckpointRecords', 'recordRenameAlias',
  // The write owner's housekeeping scans (engine-sql/persistence-owner-scans.ts).
  'listOverdueHeldWrites',
  // The effect worker's claim, settle and gate statements (engine-sql/persistence-effect-worker.ts).
  'stampEffectClaim', 'renewEffectClaim', 'completeEffectRow', 'failEffectRow', 'lockEffectGuard',
  // The page-write reads and upkeep that belong to no other domain (engine-sql/write-misc.ts).
  'readSourceState', 'readAdmissionSource', 'sharedSkillPackTablePresent', 'listSharedSkillPackRoots', 'hasSharedSkillPack', 'getWorktreeBinding', 'hasExtractedEvents', 'listActiveAccessMembers', 'hasLabelledOnlyMember', 'hasNonOwnerAccessHolder', 'expireMemoryProposals', 'listAwaitingMemoryProposals', 'purgeMemoryProposals', 'attachSourcePath', 'readMemoryProposal', 'readPendingProposalSummary', 'listMemoryProposalRows', 'listOwnerProposalRows',
  'worktreeClaimStore', 'readWriterAdminState', 'writerAdminStore',
  'readWorktreeManifest', 'addPersistenceCounters', 'publicationJournalStore', 'gitDurabilityStore', 'groupPublishStore', 'runSyncStatement', 'readIncompleteSyncReceipt', 'readOpenPassWork', 'readIncompleteSyncReceiptRows', 'listRequestsForSlugs', 'releaseTerminalBytes',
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
  'readBeliefTombstones', 'insertBeliefEvents',
  'markBeliefCommits', 'readOpenBeliefLifetimes', 'endBeliefLifetime',
  // Belief ledger state reads (engine-sql/belief-state.ts)
  'readBeliefStateRows', 'readBeliefFactsById',
  // The belief side of a purge (engine-sql/belief-purge.ts)
  'bumpSourcePurgeEpoch', 'hasBeliefEvents',
  // Trust: the fact withdrawal ledger (engine-sql/trust-withdrawals.ts)
  'hasCoveringFactWithdrawal', 'insertFactWithdrawal', 'isFactWithdrawn', 'isFactPurged', 'moveFactWithdrawalSubject', 'readSourcePurgeFlags', 'listPurgedTakeRows',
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
  // group 5 facts sites: per-call transaction executor getter for the facts relevance reads (engine-sql/facts-trust.ts).
  'rawTransaction',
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
  // Search telemetry and MCP usage reads: the unscoped engine-sql executor they run through.
  'telemetryRead',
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
  'clearOntologySlots',
  'countGitHolds',
  'deleteGitHoldRow',
  'deleteRekeyLosers',
  'expireFactAtDate',
  'expireFactSuperseded',
  'gitDurabilityStore',
  'groupPublishStore',
  'hasCoveringFactWithdrawal',
  'hasSharedSkillPack',
  'insertRetrievalEvents',
  'isAccessStateUnreadable',
  'isFactWithdrawn',
  'listAccessMemberRows',
  'listActiveFactsForEntity',
  'listDerivedOriginParks',
  'listFenceCensusSources',
  'listFenceRetireCandidates',
  'listHeldGenerationRows',
  'listLiveSlugSourceIds',
  'listRekeyLosers',
  'listRequestsForSlugs',
  'listRevivalPages',
  'listSourceCheckpointRecords',
  'listUnattributedFacts',
  'listWantedPages',
  'lockGitHoldSummary',
  'nextLivePageAfter',
  'readAdmittedWriteRequests',
  'readBeliefTombstones',
  'readCallerPageAccess',
  'readDatabaseClock',
  'readFactActivity',
  'readGitHoldCodeCountRows',
  'readGitHoldListingRows',
  'readGitHoldRecords',
  'readGitHoldReportInputs',
  'readGitHoldRetryRequest',
  'readGitHoldRow',
  'readGitImageHoldCountRows',
  'readIncompleteSyncReceipt',
  'readIncompleteSyncReceiptRows',
  'readLatestVersionId',
  'readLegacyClaimFingerprints',
  'readLiveSyncPassRows',
  'readOpCheckpointRecord',
  'readOpCheckpointRecords',
  'readOpenPassWork',
  'readPageHiddenFromCaller',
  'readPageWorldVisible',
  'readPrivateOnlySlugs',
  'readRefreshTiming',
  'readRequestIndexStates',
  'readRetrievalEvent',
  'readSyncAdmissionEffects',
  'readSyncAdmissionSettingRow',
  'readSyncConversionRows',
  'readSyncPassRow',
  'recordRenameAlias',
  'recordSyncConversion',
  'releaseTerminalBytes',
  'replaceGitHoldRow',
  'repointSupersededToKept',
  'requestGitHoldRetry',
  'resolveChainAnchorRows',
  'runSyncStatement',
  'scanExactBatch',
  'setLocalStatementTimeout',
  'stampVersionChangeReason',
  'writeGitHoldRow',
  'writeOpCheckpointRecords',
  'writeSyncAdmissionStamp',
  'writeSyncPassRow',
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

  clearOntologySlots: async () => {
    // A conversation-extractor fact keeps its row but gives up its ontology slot; any other ontology fact is untouched.
    const src = 'smoke-g00-clear-slots';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const conv = await engine.insertFact({ fact: 'smoke-g00 conversation slot', source: 'cli:extract-conversation-facts', entity_slug: 'smoke-g00/e' }, { source_id: src });
      const onto = await engine.insertFact({ fact: 'smoke-g00 ontology slot', source: 'smoke-g00', entity_slug: 'smoke-g00/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET dimension='role', value='advisor', value_hash='smoke-g00-h', dim_status='ok' WHERE id = ANY($1::bigint[])`, [[conv.id, onto.id]]);
      expect(await engine.clearOntologySlots([])).toBeUndefined();
      await engine.clearOntologySlots([conv.id, onto.id]);
      const rows = await engine.executeRaw<{ id: string; dimension: string | null; value: string | null; value_hash: string | null; dim_status: string | null }>(
        `SELECT id, dimension, value, value_hash, dim_status FROM facts WHERE source_id = $1`, [src]);
      expect(rows).toHaveLength(2);
      const convRow = rows.find((r) => Number(r.id) === conv.id)!;
      expect([convRow.dimension, convRow.value, convRow.value_hash, convRow.dim_status]).toEqual([null, null, null, null]);
      const ontoRow = rows.find((r) => Number(r.id) === onto.id)!;
      expect(ontoRow.dimension).toBe('role');
      expect(ontoRow.value_hash).toBe('smoke-g00-h');
    } finally {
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

  deleteRekeyLosers: async () => {
    // Deletes the named ontology rows (dimension set) and leaves a named non-ontology row alone.
    const src = 'smoke-g00-delete-losers';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const onto = await engine.insertFact({ fact: 'smoke-g00 loser ontology', source: 'smoke-g00', entity_slug: 'smoke-g00/e' }, { source_id: src });
      const plain = await engine.insertFact({ fact: 'smoke-g00 loser plain', source: 'smoke-g00', entity_slug: 'smoke-g00/e' }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET dimension='role', value='advisor', value_hash='smoke-g00-h', dim_status='ok' WHERE id = $1`, [onto.id]);
      expect(await engine.deleteRekeyLosers([])).toBeUndefined();
      await engine.deleteRekeyLosers([onto.id, plain.id]);
      const left = await engine.executeRaw<{ id: string }>(`SELECT id FROM facts WHERE source_id = $1`, [src]);
      expect(left.map((r) => Number(r.id))).toEqual([plain.id]);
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

  hasSharedSkillPack: async () => {
    // False for a source incarnation that publishes no shared skillpack, the seeded source's included.
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'`);
    expect(await engine.hasSharedSkillPack('default', incarnation)).toBe(false);
    expect(await engine.hasSharedSkillPack('smoke-g00-no-such-source', '00000000-0000-4000-8000-0000000000a3')).toBe(false);
  },

  insertRetrievalEvents: async () => {
    // An empty batch is a no-op; an event is stored with its op and client, its page by rank, and a repeat is ignored.
    const id = 'smoke-g00-retrieval-event';
    try {
      expect(await engine.insertRetrievalEvents([])).toBeUndefined();
      const event = {
        id,
        client_id: 'smoke-g00',
        op: 'search',
        pages: [
          { source_id: 'default', slug: 'wiki/vc/fund-b', content_hash: null, rank: 1, cited: true },
          { source_id: 'default', slug: 'wiki/vc/no-such-page', content_hash: null, rank: 2, cited: false },
        ],
        links: [],
      };
      await engine.insertRetrievalEvents([event]);
      await engine.insertRetrievalEvents([event]);
      const events = await engine.executeRaw<{ client_id: string; op: string }>(`SELECT client_id, op FROM retrieval_events WHERE id = $1`, [id]);
      expect(events).toEqual([{ client_id: 'smoke-g00', op: 'search' }]);
      const pages = await engine.executeRaw<{ slug: string; rank: number; cited: boolean }>(
        `SELECT slug, rank, cited FROM retrieval_event_pages WHERE event_id = $1 ORDER BY rank`, [id]);
      // The page whose row is gone is skipped.
      expect(pages).toEqual([{ slug: 'wiki/vc/fund-b', rank: 1, cited: true }]);
    } finally {
      await engine.executeRaw(`DELETE FROM retrieval_events WHERE id = $1`, [id]);
    }
  },

  isAccessStateUnreadable: async () => {
    // The in-memory owner role can read the folder access tables.
    expect(await engine.isAccessStateUnreadable()).toBe(false);
  },

  isFactWithdrawn: async () => {
    // Answers whether a withdrawal or a purge tombstone of the source covers a claim, for subject '*', the entity or the member page, with a null visibility matching any; another claim, visibility, subject and source answer false.
    const src = 'smoke-p6-g2-withdrawn';
    const other = 'smoke-p6-g2-withdrawn-other';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1), ($2, $2)`, [src, other]);
    try {
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES
           ($1, 'private', '*', gbrain_fact_fingerprint('smoke-p6-g2 claim everywhere')),
           ($1, 'world', 'people/smoke-p6-g2-ent', gbrain_fact_fingerprint('smoke-p6-g2 claim of entity')),
           ($1, 'world', 'members/smoke-p6-g2', gbrain_fact_fingerprint('smoke-p6-g2 claim of member'))`, [src]);
      await engine.executeRaw(
        `INSERT INTO fact_purges(source_id, visibility, subject, fact_hash) VALUES ($1, 'world', '*', gbrain_fact_fingerprint('smoke-p6-g2 claim purged'))`, [src]);
      expect(await engine.isFactWithdrawn(src, 'private', 'smoke-p6-g2 claim everywhere', null, null)).toBe(true);
      expect(await engine.isFactWithdrawn(src, null, 'smoke-p6-g2 claim everywhere', null, null)).toBe(true);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim everywhere', null, null)).toBe(false);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim of entity', 'people/smoke-p6-g2-ent', null)).toBe(true);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim of entity', 'people/smoke-p6-g2-else', null)).toBe(false);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim of member', null, 'members/smoke-p6-g2')).toBe(true);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim of member', null, null)).toBe(false);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 claim purged', null, null)).toBe(true);
      expect(await engine.isFactWithdrawn(src, 'world', 'smoke-p6-g2 never withdrawn', null, null)).toBe(false);
      expect(await engine.isFactWithdrawn(other, null, 'smoke-p6-g2 claim everywhere', null, null)).toBe(false);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = ANY($1::text[])`, [[src, other]]);
    }
  },
  listAccessMemberRows: async () => {
    // A row list either way; removed members only add to the full list, never to the live one.
    const live = await engine.listAccessMemberRows(false);
    const all = await engine.listAccessMemberRows(true);
    expect(Array.isArray(live)).toBe(true);
    expect(Array.isArray(all)).toBe(true);
    expect(all.length).toBeGreaterThanOrEqual(live.length);
    for (const row of live) {
      expect(typeof row.id).toBe('string');
      expect(row.tombstoned_at).toBeNull();
      expect(Array.isArray(row.groups)).toBe(true);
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
  listLiveSlugSourceIds: async () => {
    // The sources holding a live page at the slug; an unknown slug has none.
    expect(await engine.listLiveSlugSourceIds('wiki/vc/fund-a')).toEqual(['default']);
    expect(await engine.listLiveSlugSourceIds('smoke-g00/no-such-page')).toEqual([]);
  },

  listRekeyLosers: async () => {
    // Of two ontology facts that would share a key once one moves onto the other's entity, the expired one loses to the active one.
    const src = 'smoke-g00-rekey-losers';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      const from = await engine.insertFact({ fact: 'smoke-g00 rekey moving', source: 'smoke-g00', entity_slug: 'smoke-g00/from', valid_from: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      const to = await engine.insertFact({ fact: 'smoke-g00 rekey at target', source: 'smoke-g00', entity_slug: 'smoke-g00/to', valid_from: new Date('2020-01-01T00:00:00Z') }, { source_id: src });
      await engine.executeRaw(`UPDATE facts SET dimension='role', value='advisor', value_hash='smoke-g00-h', dim_status='ok', source_markdown_slug='smoke-g00/page' WHERE id = ANY($1::bigint[])`, [[from.id, to.id]]);
      await engine.executeRaw(`UPDATE facts SET expired_at = now() WHERE id = $1`, [to.id]);
      const move = { where: 'f.entity_slug = $2', entity: '$3::text', sms: 'f.source_markdown_slug', params: ['smoke-g00/from', 'smoke-g00/to'] as [unknown, unknown] };
      const losers = await engine.listRekeyLosers(src, move);
      expect(losers.map((l) => ({ id: Number(l.id), keep: Number(l.keep) }))).toEqual([{ id: to.id, keep: from.id }]);
      // A move that selects nothing drops nothing, and an unknown source has no losers.
      expect(await engine.listRekeyLosers(src, { ...move, params: ['smoke-g00/none', 'smoke-g00/to'] })).toEqual([]);
      expect(await engine.listRekeyLosers('smoke-g00-no-such-source', move)).toEqual([]);
      // A shape outside the closed set is refused.
      await expect(engine.listRekeyLosers(src, { ...move, where: 'true' })).rejects.toThrow(/supported shapes/);
    } finally {
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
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
  readAdmittedWriteRequests: async () => {
    // No journal row of this principal: [] for either filter, and an empty id list short-circuits in SQL to [].
    const ids = ['00000000-0000-4000-8000-0000000091a1'];
    expect(await engine.readAdmittedWriteRequests('smoke-g01-principal', 'smoke-g01-id', ids, false)).toEqual([]);
    expect(await engine.readAdmittedWriteRequests('smoke-g01-principal', 'smoke-g01-id', ids, true)).toEqual([]);
    expect(await engine.readAdmittedWriteRequests('smoke-g01-principal', 'smoke-g01-id', [], false)).toEqual([]);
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
  readCallerPageAccess: async () => {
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
  readDatabaseClock: async () => {
    // A UTC ISO string with microseconds that tracks the wall clock.
    const at = await engine.readDatabaseClock();
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(Math.abs(Date.parse(at) - Date.now())).toBeLessThan(5 * 60_000);
    expect(Date.parse(await engine.readDatabaseClock())).toBeGreaterThanOrEqual(Date.parse(at));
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
  readOpenPassWork: async () => {
    // No request journal row names this worktree: nothing blocks a pass stamp (null), with or without the own-recovery exemption.
    const worktreeId = '00000000-0000-4000-8000-0000000091a2';
    const selfRequestId = '00000000-0000-4000-8000-0000000091a4';
    expect(await engine.readOpenPassWork({ worktreeId, selfRequestId, ownRecovery: false })).toBeNull();
    expect(await engine.readOpenPassWork({ worktreeId, selfRequestId, ownRecovery: true })).toBeNull();
  },
  readPageHiddenFromCaller: async () => {
    // A page row failing the caller's policy answers true; a readable page and a page that does not exist answer false.
    for (const policy of ['read', 'access'] as const) {
      expect(await engine.readPageHiddenFromCaller('default', 'wiki/vc/fund-a', { policy })).toBe(false);
      expect(await engine.readPageHiddenFromCaller('default', 'smoke-g01/missing', { policy })).toBe(false);
      expect(await engine.readPageHiddenFromCaller('smoke-g01-no-source', 'wiki/vc/fund-a', { policy })).toBe(false);
    }
  },
  readPageWorldVisible: async () => {
    // Seeded live default-source page with no privacy marks is world-visible; unknown slug / source is not.
    expect(await engine.readPageWorldVisible('default', 'wiki/vc/fund-a')).toBe(true);
    expect(await engine.readPageWorldVisible('default', 'smoke-g02-missing')).toBe(false);
    expect(await engine.readPageWorldVisible('smoke-g02-no-source', 'wiki/vc/fund-a')).toBe(false);
  },

  readPrivateOnlySlugs: async () => {
    // Empty input short-circuits; seeded public pages are never private-only; unknown slugs are not named.
    expect(await engine.readPrivateOnlySlugs([])).toEqual([]);
    expect(await engine.readPrivateOnlySlugs(['wiki/vc/fund-a', 'smoke-g02-missing'])).toEqual([]);
    expect(await engine.readPrivateOnlySlugs(['wiki/vc/fund-a'], { sourceId: 'default' }, { includeDeleted: true })).toEqual([]);
  },

  readRefreshTiming: async () => {
    // No such refresh row: null (uuid-typed key, so use a well-formed unknown uuid).
    expect(await engine.readRefreshTiming('00000000-0000-4000-8000-000000000200')).toBeNull();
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

  readRetrievalEvent: async () => {
    // Reads one retrieval event with its pages in rank order and its links in byte order, or null for an unknown id.
    const src = 'smoke-p6-g3-revt';
    const eventId = 'smoke-p6-g3-revt-event';
    await engine.executeRaw(`INSERT INTO sources(id, name) VALUES ($1, $1)`, [src]);
    try {
      await engine.putPage('smoke-p6-g3/revt-a', { type: 'note', title: 'A', compiled_truth: 'a' }, { sourceId: src });
      await engine.putPage('smoke-p6-g3/revt-b', { type: 'note', title: 'B', compiled_truth: 'b' }, { sourceId: src });
      await engine.executeRaw(`INSERT INTO retrieval_events(id, client_id, op) VALUES ($1, 'smoke-client', 'search')`, [eventId]);
      await engine.executeRaw(
        `INSERT INTO retrieval_event_pages(event_id, source_id, slug, content_hash, rank, cited) VALUES
           ($1, $2, 'smoke-p6-g3/revt-b', NULL, 2, false), ($1, $2, 'smoke-p6-g3/revt-a', 'hash-a', 1, true)`, [eventId, src]);
      await engine.executeRaw(
        `INSERT INTO retrieval_event_links(event_id, source_id, edge_key, to_slug) VALUES
           ($1, $2, 'smoke-p6-g3/revt-b|x', 'smoke-p6-g3/revt-a'), ($1, $2, 'smoke-p6-g3/revt-a|x', 'smoke-p6-g3/revt-b')`, [eventId, src]);
      const event = await engine.readRetrievalEvent(eventId);
      expect(event).toMatchObject({ id: eventId, client_id: 'smoke-client', op: 'search' });
      expect(event!.pages).toEqual([
        { source_id: src, slug: 'smoke-p6-g3/revt-a', content_hash: 'hash-a', rank: 1, cited: true },
        { source_id: src, slug: 'smoke-p6-g3/revt-b', content_hash: null, rank: 2, cited: false }]);
      expect(event!.links.map((l) => l.edge_key)).toEqual(['smoke-p6-g3/revt-a|x', 'smoke-p6-g3/revt-b|x']);
      expect(await engine.readRetrievalEvent('smoke-p6-g3-revt-no-such-event')).toBeNull();
    } finally {
      await engine.executeRaw(`DELETE FROM retrieval_events WHERE id = $1`, [eventId]);
      await engine.executeRaw(`DELETE FROM sources WHERE id = $1`, [src]);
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

  recordRenameAlias: async () => {
    // Isolated slugs (no such pages): the alias row and the rename-history row land; same-slug rename is a no-op.
    const sourceId = 'default';
    const oldSlug = 'smoke-g02/old-name';
    const newSlug = 'smoke-g02/new-name';
    try {
      expect(await engine.recordRenameAlias(sourceId, oldSlug, oldSlug)).toBeUndefined();
      await engine.recordRenameAlias(sourceId, oldSlug, newSlug);
      const alias = await engine.executeRaw<{ canonical_slug: string }>(
        'SELECT canonical_slug FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2',
        [sourceId, oldSlug],
      );
      expect(alias.map((r) => r.canonical_slug)).toEqual([newSlug]);
      const hist = await engine.executeRaw<{ new_slug: string }>(
        'SELECT new_slug FROM slug_rename_history WHERE source_id = $1 AND old_slug = $2',
        [sourceId, oldSlug],
      );
      expect(hist.map((r) => r.new_slug)).toEqual([newSlug]);
    } finally {
      await engine.executeRaw('DELETE FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2', [sourceId, oldSlug]);
      await engine.executeRaw('DELETE FROM slug_rename_history WHERE source_id = $1 AND old_slug = $2', [sourceId, oldSlug]);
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

  repointSupersededToKept: async () => {
    // Empty id/keep lists match no fact: resolves undefined and leaves the facts table untouched.
    const count = async () => Number((await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM facts'))[0].n);
    const before = await count();
    expect(await engine.repointSupersededToKept([], [])).toBeUndefined();
    expect(await engine.repointSupersededToKept([999_999_001], [999_999_002])).toBeUndefined();
    expect(await count()).toBe(before);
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

  writeGitHoldRow: async () => {
    // Stores the record at the path, replacing any earlier one; read back via the op checkpoint record read.
    const [src, inc, path] = ['smoke-g02-src', '00000000-0000-4000-8000-000000000205', 'smoke-g02/b.md'];
    const fp = `${src}:${inc}:${path}`;
    try {
      await engine.writeGitHoldRow(src, inc, path, { code: 'first', n: 1 });
      await engine.writeGitHoldRow(src, inc, path, { code: 'second', n: 2 });
      expect(await engine.readOpCheckpointRecords('sync-hold', [fp, 'smoke-g02-absent'])).toEqual([{ code: 'second', n: 2 }]);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE fingerprint = $1', [fp]);
    }
  },

  writeOpCheckpointRecords: async () => {
    // Each row's parent becomes the one-element array [record]; a re-write replaces; empty input is a no-op.
    const op = 'smoke-g02-records-op';
    try {
      expect(await engine.writeOpCheckpointRecords(op, [])).toBeUndefined();
      await engine.writeOpCheckpointRecords(op, [
        { fingerprint: 'fp1', record: { v: 1 } },
        { fingerprint: 'fp2', record: { v: 2 } },
      ]);
      expect(await engine.readOpCheckpointRecords(op, ['fp1', 'fp2'])).toEqual([{ v: 1 }, { v: 2 }]);
      await engine.writeOpCheckpointRecords(op, [{ fingerprint: 'fp1', record: { v: 3 } }]);
      expect(await engine.readOpCheckpointRecords(op, ['fp1'])).toEqual([{ v: 3 }]);
    } finally {
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1', [op]);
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
