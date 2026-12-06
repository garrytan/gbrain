/**
 * BrainEngine parity coverage list generator.
 *
 *   bun test/engine-parity/coverage.ts           # print the list
 *   bun test/engine-parity/coverage.ts --write   # refresh test/engine-parity/coverage.tsv
 *
 * Reads the BrainEngine interface (src/core/engine.ts, plus the interfaces it extends
 * in src/core/engine-members/) with the TypeScript compiler API, reads every `parityTest(name, { methods: [...] }, ...)` call
 * in test/engine-parity/*.test.ts, and writes one row per callable interface
 * member: its family, how many parity cases cover it, and whether the legacy
 * Postgres-gated suite (test/e2e/engine-parity*.test.ts) calls it.
 * `coverage.test.ts` fails when the checked-in list is stale.
 *
 * A method counts as covered only through a harness case: those run on every
 * arm (PGLite always, Postgres with DATABASE_URL, Rust with GBRAIN_TEST_RUST_ARM=1) and the harness
 * proves each declared method was really called.
 *
 * The per-arm columns say what each arm must do for the method: `yes` (runs
 * and is compared), `serves` (the Rust engine serves the member, so with
 * GBRAIN_TEST_RUST_ARM=1 it must return the same answer, or end on the typed refusal of an
 * option or input it declines (a served member can refuse part of its surface: a
 * `source_path` write, `listColumnsOnly`, a vector, a fuzzy `resolveSlugs`, a
 * multi-source `getChunks`), or differ only the way a row in
 * test/rust-expected-divergence/ names), `refuses:<capability>` (the arm must throw the typed
 * `engine_capability_missing` refusal) or `n/a:<why>` (the method does not
 * exist on that arm). They come from each case's `requires` declaration and
 * test/engine-parity/arm-capabilities.ts.
 */
import ts from 'typescript';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { rustRefusal } from './rust-arm.ts';
import { PARITY_ARMS, armHas, missingCapability } from './arm-capabilities.ts';
import type { EngineCapability, ParityArmName } from './arm-capabilities.ts';

const REPO = join(import.meta.dir, '..', '..');
const PARITY_DIR = import.meta.dir;
const LEGACY_DIR = join(REPO, 'test', 'e2e');
// test-reads-source-ok[structural]: the coverage denominator is the declared BrainEngine member list.
const ENGINE_FILE = join(REPO, 'src', 'core', 'engine.ts');
const MEMBERS_DIR = join(REPO, 'src', 'core', 'engine-members');
export const COVERAGE_FILE = join(PARITY_DIR, 'coverage.tsv');

/**
 * Method families (research 01 grouping). Every callable BrainEngine member
 * must appear exactly once; the generator throws otherwise, so a new engine
 * method forces a visible family assignment here.
 */
export const FAMILIES: Record<string, readonly string[]> = {
  lifecycle: ['connect', 'disconnect', 'reconnect', 'initSchema', 'holdSchemaMigrationLock', 'transaction', 'transactionDirect',
    'registerBeforeDisconnect', 'withReservedConnection'],
  pages: [
    'getPage', 'readPageSnapshot', 'readPageSnapshotsBatch', 'lockPageKeys', 'putPage', 'findDuplicatePage', 'findDuplicatePages',
    'deletePage', 'deletePages', 'resolveSlugsByPaths', 'softDeletePage', 'softDeletePages', 'restorePage', 'purgeDeletedPages',
    'listPages', 'findPages', 'listKnownNames', 'countPagesBy', 'resolveSlugs', 'getAllSlugs', 'listAllPageRefs', 'listEntityKeyRows', 'listIdentityDecisions', 'listRestrictedIdentityMembers', 'applyIdentityDecisions', 'listAllSources', 'listSourceLocalPaths', 'listLocalPathSources', 'resolveChainAnchorRows', 'listLiveSlugSourceIds', 'readOwnerOnlySourcesPresent', 'readOwnerOnlySourceConfig', 'listSourceRoutingRows',
    'countDefaultSourceSplit', 'listImportOriginDirs', 'sampleImportedDirSlugs', 'sampleDefaultHashTwinSlugs', 'listActiveSourceConfigs', 'readSourceRow', 'lockSourceRow', 'insertSource', 'updateSourceConfig', 'getSource', 'markSourceSynced',
    'listPrefixSampledPages', 'listCorpusSample', 'getPageSealState', 'refreshPageOrigin', 'readPageSizeRows', 'holdPageEmbedding',
    'readLivePageIdBySlug',
    'advanceSyncCheckpoint', 'lockSourceForUpdate'],
  search: ['searchKeyword', 'countKeywordPages', 'searchKeywordPages', 'searchTitles', 'searchVector', 'getEmbeddingsByChunkIds',
    'searchKeywordChunks'],
  search_reads: ['cosinesByChunkIds', 'hasSupersedeEdges', 'supersedingPageSlugs', 'aliasCanonicalRefs', 'pageCollapseFacts',
    'slugsEndingIn', 'generatedPagesIn', 'livePageIdsAt', 'pagesLinkingTo', 'readPageTwinCandidates', 'readPageTwinMeta'],
  link_reads: [
    'readLinkContextMatches', 'readLinkContextOriginPages'],
  search_vector: ['countSearchVectorRows'],
  chunks: ['upsertChunks', 'sealChunks', 'getChunks', 'getChunkPage', 'getChunkWindows', 'countStaleChunks', 'sumStaleChunkChars',
    'setPageEmbeddingSignature', 'invalidateStaleSignatureEmbeddings', 'invalidateContentDriftEmbeddings', 'listStaleChunks',
    'readPageEmbeddingBudget', 'recordPageEmbeddingHold', 'openPageEmbeddingHold', 'reservePageEmbedding', 'settlePageEmbeddingReservation',
    'readEmbeddingCompletion', 'lockEffectClaimRow', 'lockEmbeddingSwitch', 'installChunkEmbeddings',
    'countChunklessPagesWithContent', 'listChunklessPagesWithContent', 'readEmbeddingStateCounts', 'listEmbeddingStateRows',
    'deleteChunks', 'getChunksWithEmbeddings', 'deleteChunksExcept', 'setChunkerVersion', 'writeTextProjectionSeal',
    'moveChunkIndexes', 'getChunkReuseRows', 'hasUnsealedPages'],
  extraction: ['countStalePagesForExtraction', 'listStalePagesForExtraction', 'markPagesExtractedBatch', 'markPagesAttendanceBlocked',
    'countStaleFrontmatterKeyPages', 'listStaleFrontmatterKeyPages', 'stripStaleFrontmatterKeys'],
  links: ['addLink', 'addLinksBatch', 'replaceDerivedLinks', 'replaceDerivedLinksBatch', 'removeLink', 'removeLinksByPagesAndSource',
    'getLinks', 'getBacklinks', 'listLinkSources', 'findByTitleFuzzy', 'traverseGraph', 'traversePaths', 'traversePathsDetailed',
    'relationalFanout', 'relationalChainHop', 'getBacklinkCounts', 'getAdjacencyBoosts', 'getContentFlagsByPageIds',
    'getUnverifiedExtractionPageIds', 'getPageTimestamps', 'getEffectiveDates', 'getSalienceScores', 'findOrphanPages'],
  tags: ['addTag', 'removeTag', 'getTags', 'pruneFrontmatterTags', 'addPageTagsById'],
  timeline: ['addTimelineEntry', 'addTimelineEntriesBatch', 'getTimeline', 'getTimelineForDate', 'getSince', 'getOnThisDay',
    'getLastSeen', 'upsertEventProjection', 'removeTimelineRows', 'updateTimelineDetails', 'sampleEffectiveDates',
    'sampleEffectiveDateSources', 'readMaxTimelineEntryId', 'listStoredTimelineRowsOrdered', 'deleteTimelineRows',
    'storedTimelineRowsByPageIds', 'countSegmentedTimelinePages', 'countTimelineCommentMarkupRows', 'listTimelineOrphanPages'],
  ontology: ['mergeOntologyFact', 'getOntology', 'discoverOntologyDimensions', 'findOntologyConflicts'],
  raw_files: [
    'putRawData', 'getRawData', 'upsertFile', 'getFile', 'listFilesForPage', 'listFiles',
  ],
  takes: ['addTakesBatch', 'updateTakeEmbeddings', 'listTakes', 'searchTakes', 'searchTakesVector', 'getTakeEmbeddings',
    'countStaleTakes', 'listStaleTakes', 'updateTake', 'supersedeTake', 'resolveTake', 'getScorecard', 'getCalibrationCurve',
    'addSynthesisEvidence', 'listActiveTakesForPages', 'matchTakeRows', 'deleteTakeRows', 'planFactPurgeTakes', 'findTakeId'],
  dream: ['getDreamVerdict', 'putDreamVerdict', 'sweepDreamVerdicts'],
  contradictions: ['writeContradictionsRun', 'loadContradictionsTrend', 'getContradictionCacheEntry', 'putContradictionCacheEntry',
    'sweepContradictionCache', 'listLiveChunksByIds', 'listLiveTakesByIds'],
  facts: ['insertFact', 'insertFacts', 'deleteFactsForPage', 'expireFact', 'listFactsByEntity', 'listFactsSince', 'listFactsKeyset',
    'listFactsBySession', 'listSupersessions', 'countUnconsolidatedFacts', 'findCandidateDuplicates', 'consolidateFact',
    'findTrajectory', 'getFactsHealth', 'listFenceRetireCandidates', 'readFactPreimages', 'restoreFactPreimage',
    'listFactIdsBySourcePrefix', 'expireFactRows'],
  segmented_body: ['allocateBodyOccurrenceIds', 'stageSegmentTexts', 'readSegmentTexts', 'stageManifestRows', 'readManifest', 'readSegmentedEmbedPage',
    'stageSegmentChunks', 'createSegmentedPageShell', 'flipBodyGeneration', 'sealSegmentedPage', 'openBodyStaging', 'setBodyStagingState', 'sweepSegments',
    'readSegmentDerivations', 'upsertSegmentDerivations', 'retireSegmentDerivations', 'deleteRewrittenSegmentDerivations'],
  versions: ['createVersion', 'getVersions', 'revertToVersion', 'readLatestVersionId', 'stampVersionChangeReason'],
  stats_ingest: ['getStats', 'getHealth', 'countOnboardSignal', 'logIngest', 'getIngestLog'],
  sync_aliases: ['updateSlug', 'rewriteLinks', 'resolveSlugWithAlias', 'resolveSlugWithAliasDetailed', 'resolveAliases',
    'setPageAliases', 'replaceDerivedAliases', 'refreshPageBody', 'updatePageContextualRetrievalState', 'migrateFactsToCanonical'],
  config: ['getConfig', 'setConfig', 'unsetConfig', 'listConfigKeys', 'getAllConfig', 'getConfigValues', 'readStoredConfigValue'],
  import_guards: ['readManagedModeRows', 'getSourceStrictness', 'readPersistenceBrainId', 'readLocalWriterRow', 'listLocalWriters', 'insertLocalWriterRow',
    'readTransactionSettings', 'applyTransactionSettings', 'beginSnapshotRead', 'ownsSchemaTables', 'readCurrentWriteTrust', 'setWriteContext', 'readLedgerSource', 'isFolderRestricted'],
  persistence_journal: ['readJournalLimitRows', 'listFenceHoldRows', 'readWriteRequest', 'readWriteRequestById', 'listWriteRequestRows',
    'readWriteRequestProgress', 'countOutstandingBySource', 'readCounterRows', 'readAdmissionRate', 'lockPersistenceCounters', 'insertWriteRequest', 'stampWriteClaim', 'lockWriteRequest', 'completeWriteRow', 'lockWriteRequestsById', 'compactTerminalIntent', 'cancelWriteRow', 'insertPublicationEffects', 'insertWithdrawalEffects', 'readSourceMembership',
    'readSourcePurgeEpoch', 'readGitHoldRecords', 'readGitHoldRetryRequest', 'readGitHoldReportInputs', 'lockGitHoldSummary', 'adjustGitHoldSummary',
    'readGitHoldRow', 'writeGitHoldRow', 'replaceGitHoldRow', 'deleteGitHoldRow', 'countGitHolds', 'readGitHoldListingRows', 'readGitHoldCodeCountRows',
    'readGitImageHoldCountRows', 'readSyncConversionRows', 'recordSyncConversion', 'readSyncPassRow', 'readLiveSyncPassRows', 'writeSyncPassRow', 'readWriteWatermarkRow',
    'readSourceCheckoutRoot', 'readUnembeddedPageSummary', 'readWorktreeAdmission', 'completeSyncedRefresh', 'hasDeferralRoom', 'readRefreshTiming',
    'countHeldBehindImport', 'lockGenerationKey', 'readLiveGenerationRow', 'readGenerationRestored', 'clearTieHeldGenerationRows', 'listHeldGenerationRows',
    'listWriteRequestsByRequestIds', 'readNotifierStatusRows', 'hasNotifierCoverage', 'readWriteRequestsByRequestIds', 'insertWriteRequestGroup', 'readOwnerHostBinding', 'selectClaimableLaneHead', 'stampLaneHeadClaim', 'reclaimReleasedWrite', 'chargeTransientInterruption',
    'listTopologyRecoveries', 'readSegmentedGateEvidence',
    'findTopologyChanges', 'readTopologyChangeDigest', 'renewWriteClaim', 'releaseUnpublishedClaim', 'expireStaleWriteClaims', 'hasClaimableWrite', 'selectClaimableWrite', 'listHostConsumerRows', 'stampWorktreeHeartbeats', 'readTopologyChange', 'insertTopologyChange',
    'claimHousekeepingTurn', 'completeHousekeepingTurn', 'readReceiptBudget', 'listCompactableReceipts', 'readCapacityForecastInputs', 'deleteProjectionJob', 'declarePersistence', 'requireSynchronousCommit', 'readRequestEffects',
    'stampEffectClaim', 'renewEffectClaim', 'completeEffectRow', 'failEffectRow', 'lockEffectGuard', 'probeIdleWork',
    'readOAuthClientWriteGrant', 'readAccessTokenWriteGrant', 'shareLockWriteCredential', 'listOverdueHeldWrites', 'listOwnerRecoveryHeads', 'listSourceLastCommits', 'readIncompleteSyncReceipt', 'readOpenPassWork', 'readIncompleteSyncReceiptRows',
    // the batch 9 segmented-mirror effect members (engine-sql/segmented-mirror-effects.ts)
    'insertRemirrorEffects', 'readRemirrorEffects',
    // the batch 9 fence repair bookkeeping (engine-sql/fence-repair-records.ts)
    'listSourceCheckpointRecords', 'insertOpCheckpointIfAbsent', 'upsertFenceTrendRunRecord'],
  page_purge: [ 'listRequestsForSlugs', 'readJournalCeiling', 'sweepJournalChunk', 'readEffectBytes', 'redactWriteRequestRow', 'releaseTerminalBytes', 'deletePurgedFeedbackRows', 'deletePurgedNameStoreRows', 'clearQueryCache', 'relationExists', 'readDerivationPurgeState', 'recordDerivationPurgeRow', 'continueDerivationSweep', 'listDerivationClaimForms'],
  mention_pass: [ 'storeSegmentDerivationsIfLive'],
  entity_reads: [ 'readIgnoredPrivacyLabelPages', 'readLivePageFrontmatter'],
  cycle_locks: ['acquireCycleLock', 'refreshCycleLock', 'releaseCycleLock', 'readCycleLocks', 'deleteCycleLock', 'deleteCycleLockIfStale', 'takePageEmbeddingLease', 'renewPageEmbeddingLease', 'releasePageEmbeddingLease'],
  minion_queue: [
    // oauth_clients rows (engine-sql/oauth-clients.ts)
    'readOauthClient', 'readScopeSourceConfigs'],
  // cli_reads_export: the reads gbrain export ran through executeRaw (engine-sql/export-reads.ts)
  cli_reads_export: ['setLocalStatementTimeout', 'listExportPageKeys', 'readExportWithdrawalLedgerBytes', 'listExportWithdrawals', 'readExportPageRows', 'normalizeFenceLines', 'readSegmentedPageHead', 'readBodyManifestRows', 'readBodyManifestMeta', 'listAccessPolicySourceIds', 'readBodyManifestOutline', 'listForcedCutSeqs', 'readSegmentedVersionBodyBytes'],
  // jobs_health: the queue health reads of doctor, the advisor and the submit probe (engine-sql/jobs-health.ts)
  jobs_health: ['readQueueHealthSignals', 'listWaitingByQueue', 'readQueueDivergence', 'listQueueWedgeCounts', 'listPrivateQueueHealth',
    'readWedgeSignals', 'readOldestWaitingAge', 'listStuckActiveJobsByName'],
  cli_reads_ops: ['scanExactBatch', 'nextLivePageAfter',
    'listUnattributedFacts', 'listWantedPages', 'listHeldFenceCells', 'readFenceOverlayRows'],

  // facts_cycle: command, cycle and fence reads
  facts_cycle: ['listActiveFactsForEntity', 'readFactSubject'],

  // facts_cycle_sites: phantom redirect, fence, facts-home and file-guard statements (item 4.2)
  facts_cycle_sites: [ 'readLiveStoredBody'],

  // facts_purge: purge, withdrawal, relink and fence repair

  facts_purge: ['countFactFingerprintLeftovers', 'loadPurgeTarget', 'planFactPurgeIds', 'insertFactPurge', 'upsertPagePurges', 'listPageGitEffectsForStrip', 'listPageChangeReasons', 'listRequestsRecordingReasons', 'listSegmentedPageBodies',
    'listSegmentedVersionBodies', 'setPurgeProbeTimeout', 'probePurgeDerivations', 'listBeliefEventsForPurgeProbe',
    'listFactContextsForPurgeProbe', 'listPageSourcePathsForPurge', 'listNearestFactsForPurge',
    'countLegacyDerivedPages', 'vacuumPurgedTables', 'listPageProseHits', 'readPurgeReceiptSourcePath',
    'countPagePurgeTombstones', 'readDeletePageRequest', 'listPurgeEffects', 'countPurgeFingerprintResidue',
    'listStagingPartEdges', 'listStagingsHoldingClaim', 'purgeSubjectPageLive', 'listPurgePagesById', 'countPurgeVersionsCarryingClaim',
    'countPurgeReviewRows', 'listPurgeStreamSlugs', 'findPurgeBlockedPublication', 'listPagesForPurgeRewrite', 'updatePageBodyForPurge',
    'setPurgeVersionBody', 'listPurgeVersionBodies', 'redactVersionChangeReasons', 'listSegmentedVersionsForPurge', 'abortPurgedStagings', 'deletePurgedStagingParts',
    'deletePageViewDigests', 'deleteUnreferencedPurgedTexts', 'listPurgeMatchCandidates', 'lockPurgeSource', 'insertHoldingPagePurges',
    'insertTakePurge', 'deletePurgedTakes', 'deletePurgeReviewQueue', 'deletePurgeReviewProposals', 'deletePurgeDecideProposals',
    'deletePurgeTrustProposals', 'deletePurgeOpenLoops', 'deletePurgeWriteGateHolds', 'deletePurgeWriteGateReceipts', 'deletePurgeTakeProposals',
    'blankPurgeCoreEditNotices', 'deletePurgedFacts', 'deletePurgedChunks', 'listPurgedPageRevisions', 'insertPurgeEffects'],

  // purge_plan: a fact purge's request finders and verification probes
  purge_plan: ['listRequestsCarryingClaim', 'listRequestsHoldingStagings', 'countPurgeProbe', 'listPurgeProbeItems'],

  // projection_rebuild: a page projection rebuild's queue listing, job reason, keep plan and drained probe, the
  // deferred chunk replacement's step, the rebuild loop's queue stamps and the re-seal's pending count (its job
  // delete is persistence_journal's deleteProjectionJob, its failed mark persistence_journal's
  // markProjectionRebuildFailed)
  projection_rebuild: [ 'readChunkKeepState',
    'clearUnkeptChunkVectors', 'setProjectionChunkerVersion', 'hasDrainableProjectionJob',
    'readChunkRowsFingerprint', 'deleteUnkeptChunks', 'listStaleChunkVectors', 'clearChunkVectors', 'readProjectionHead',
    'isDeferredReplacementHeld', 'renewDeferredReplacementClaim', 'releaseDeferredReplacementClaim', 'countPendingTextChunks', 'queuePageProjectionJob'],

  // facts_trust: search relevance and trust reads
  facts_trust: [ 'listLivePageTitles', 'computeFactFingerprints', 'listFactProvenance', 'expireDerivedFacts', 'deactivateDerivedTakes', 'softDeleteDerivedPages', 'markNeedsRederive', 'expireFactSuperseded', 'expireFactAtDate', 'readFactActivity', 'listDerivedRows',
    ],

  // facts_recall: the recall pool's candidate reads (nearest, slot, call-off, entity pairs, unbacked keys) and its final row read
  facts_recall: [ 'listSlotRows'],

  // trust_tier_reads: stamped-tier reads of core memory, the trust scan, belief history, page history and valid time
  // belief ledger writes: lifetimes, event appends, commit marks, redactions (engine-sql/belief-ledger.ts); its state reads (engine-sql/belief-state.ts)
  belief_ledger: ['readBeliefTombstones', 'readBeliefRedactions', 'insertBeliefEvents',
    'markBeliefCommits', 'readOpenBeliefLifetimes', 'endBeliefLifetime',
    'readLegacyClaimFingerprints', 'readBeliefStateRows',
    'readBeliefFactsById'],
  // the belief side of a purge: epoch, ledger probe, purge suppressions, restore replay (engine-sql/belief-purge.ts)
  belief_purge: ['bumpSourcePurgeEpoch', 'hasBeliefEvents', 'registerPurgeRedaction', 'releasePurgeRedactionsForField'],
  // the belief-ledger half of a purge: streams, preimages, redactions, carriers, the page inventory (engine-sql/belief-purge-ledger.ts)
  belief_purge_ledger: ['listDerivedStreamSlugs', 'listMissingPreimages', 'redactPurgedBeliefKeys', 'listBeliefCarrierEvents', 'readBeliefEventValue', 'rewriteBeliefEventFields', 'rechainBeliefPriorHash', 'listBeliefQuotingRows', 'listPageBeliefLifetimes', 'listPagePurgeLiveClaims', 'listPageVersionFenceBodies', 'listLifetimeClaimEvents', 'listPurgeCarrierVersions', 'listKnownBeliefSubjectKeys'],
  trust_tier_reads: ['listCorePageRows', 'listTrustScanRows', 'countUnscannedTrustRows', 'readBeliefHistoryRows', 'listVisibleBeliefLifetimes',
    'listVersionTrustTiers', 'listVersionReasonWriters', 'listPageRefsByIds', 'listPageTrustTiersByKey', 'lockLivePagesByKey', 'listValidTimeIdentities', 'pickValidTimeEdition',
    'listAmendmentsNotApplied', 'readPageVersionEdition', 'readCursorEdition', 'pageAwaitsRederive',
    'readTrustScanCursor', 'writeTrustScanCursor', 'listClaimPendingSourceIds', 'readTrustScanCeilings'],
  // memory_mutation_reads: the reads remember and forget make before admission
  memory_mutation_reads: ['readSourceWriteRow'],

  // withdrawal_discovery: the reads discoverWithdrawalTargets makes to find every page that carries a withdrawn claim
  withdrawal_discovery: ['readWithdrawalDiscovery'],
  // belief_reads / search_vector: single reads (engine-sql/belief.ts, search-vector.ts)
  belief_reads: ['listCoveredSources'],

  // withdrawal_pages: the page statements a fact withdrawal runs on the pages that carry the claim
  withdrawal_pages: ['listSegmentedPages', 'invalidateWithdrawnPages'],

  // withdrawal_fence: the withdrawal check a prepared import runs on a malformed facts fence
  withdrawal_fence: ['hasWithdrawnFenceClaim'],

  raw_sql: ['runMigration', 'executeRaw', 'executeRawDirect', 'keywordBoundedRead'],
  code_edges: ['addCodeEdges', 'deleteCodeEdgesForChunks', 'getCallersOf', 'getCalleesOf', 'getEdgesByChunk', 'getCodeTraversalCache', 'putCodeTraversalCache', 'clearCodeTraversalCache'],
  eval_capture: ['logEvalCandidate', 'listEvalCandidates', 'deleteEvalCandidatesBefore', 'logEvalCaptureFailure',
    'listEvalCaptureFailures'],
  salience_enrich: ['batchLoadEmotionalInputs', 'setEmotionalWeightBatch', 'getRecentSalience', 'listEnrichCandidates',
    'findAnomalies'],
  trust: ['hasCoveringFactWithdrawal', 'insertFactWithdrawal', 'isFactPurged', 'listPurgedTakeRows', 'upsertWriteGateReceipt', 'upsertPageWriteGateReceipt', 'listWriteGateReceiptsFor',
    'upsertWriteGateHold', 'listWriteGateHoldRows', 'getWriteGateHoldRow', 'readSourcePurgeFlags'],
  open_loops: ['upsertOpenLoop', 'listOpenLoops', 'purgeStaleAppliedCaptures', 'listPendingCoreEditNotices', 'readEntityOpenLoops', 'closeOpenLoop', 'countOpenLoopsByCounterpartyEmail'],
  cli_reads_import: ['listSourceRecords', 'readSourceIncarnation', 'hasCompanyBrainReceipt', 'readGuestSourceRow', 'listGuestSourceIds', 'readPageTrustRows', 'readRowTrustRows', 'readDatabaseClock'],
  wanted_links: ['lockRegisteredSourceIds', 'replaceWantedLinkRows'],
  write_misc: [ 'readSourceState', 'readAdmissionSource', 'sharedSkillPackTablePresent', 'listSharedSkillPackRoots', 'hasSharedSkillPack', 'getWorktreeBinding',
      'worktreeClaimStore', 'readWriterAdminState', 'writerAdminStore',
    'hasExtractedEvents', 'listActiveAccessMembers', 'hasNonOwnerAccessHolder', 'listAccessTokens', 'readMayActFor', 'readAudiencePrincipals', 'readAccessMembers', 'readLiveMember', 'hasLabelledOnlyMember', 'readFolderAccess', 'expireMemoryProposals', 'listAwaitingMemoryProposals', 'purgeMemoryProposals',
    'attachSourcePath', 'readMemoryProposal', 'readPendingProposalSummary', 'listMemoryProposalRows', 'listOwnerProposalRows',
    'readOpCheckpointKeys', 'deleteOpCheckpoint',
    'readOpCheckpointRecord',
    'readOpCheckpointRecords', 'writeOpCheckpointRecords',
    'readAdmittedWriteRequests', 'writeSyncAdmissionStamp', 'readSyncAdmissionEffects',
    'readHealthMemoClock', 'listSynopsisSourceIds',
    'readWorktreeManifest', 'writerReleaseStore', 'addPersistenceCounters', 'publicationJournalStore', 'gitDurabilityStore', 'topologyStore', 'groupPublishStore', 'runSyncStatement', 'persistenceUpkeepStore'],
  // repair_bookkeeping: source incarnations, writer bindings, loop facts, connector checkpoints (engine-sql/repair-bookkeeping.ts)
  repair_bookkeeping: [
    'requestGitHoldRetry'],
  field_usage: ['readFieldUsageSamples'],
  // alias_fanout_reads: search's alias fan-out reads (engine-sql/alias-fanout-reads.ts)
  alias_fanout_reads: [ 'resolveCaseSensitiveAliases', 'readPageTitle', 'readPageAliasRows', 'readEntityAliasRows', 'listSlugAliases'],
  write_guards: ['readPageOrigin', 'listRevivalPages', 'sealImportedPage',
    'readPageIndexingState', 'hasSegmentStorage'],
  // page_visibility: the remote page-write visibility guards (engine-sql/page-visibility.ts)
  page_visibility: ['readPageHiddenFromCaller', 'readPageWorldVisible', 'readCallerPageAccess', 'readWriteVisibilityProbe', 'readWriterSlugFence', 'readPrivateOnlySlugs'],
  // remote_links: the remote mention-links effect and a finished batch's links re-arm (engine-sql/remote-links.ts)
  remote_links: ['setEffectTransactionLimits', 'readOwnedLinks', 'deleteOwnedLinks', 'readLinkTargetPages', 'rearmLinksEffects'],
  // large_page: the remote put_page large-page guard's stored body size read (engine-sql/large-page.ts)
  large_page: ['readStoredBodyBytes', 'readPageBodySizes'],
  trust_proposals: ['insertTrustProposal', 'getTrustProposal', 'listTrustProposals'],
  connect_gate: ['hasPersistenceTable', 'listManagedRootBindings'],
  calibration_profiles: ['getLatestCalibrationProfile', 'insertCalibrationProfile', 'purgeCalibrationProfilesByWave'],
  decide_proposals: ['insertDecideProposal', 'getDecideProposal', 'listDecideProposalIds', 'listDecideProposals',
    'transitionDecideProposal', 'listDecideProposedPairs', 'insertDecideReviewProposal', 'listDecideReviewProposals',
    'getDecideReviewProposal', 'transitionDecideReviewProposal', 'listDecideReviewProposalIds',
    'readProposalReviewRates', 'listDueDecideReviewQueue', 'applyDecideReviewQueue', 'listDueDecideSweepDeferred',
    'applyDecideSweepDeferred'],
  decide_store: ['readDecideState', 'upsertDecideState', 'deleteDecideState', 'ensureDecideState', 'insertDecideSpend',
    'dailyDecideSpend', 'listDecideSpendBySlot', 'insertDecideReceipts', 'pruneDecideReceipts', 'decideSlotUsage',
    'decideConflictNoEntityCounts', 'listDecideReplayReceipts', 'listDecideResolvedModels',
    'listDecideMixedModelDecisions', 'listDecideReceiptStats', 'insertDecideCalibration', 'storeDecideQualification', 'listDecideCalibrations',
    'getDecideCalibration', 'setDecideCalibrationRetired'],
  owner_only: ['ownerOnlyMarkTriggers'],
  access_grants: [ 'revokeLocalWriterRow'],
  access_members: [ 'readLinkedMember'],
  reflex_reads: ['readReflexLiveKeys', 'readReflexPages'],
  doctor_persistence: ['listCapacityCounters', 'readRequestIndexStates'],
  doctor_checkpoints: ['listFenceCandidateRecords', 'listDerivedOriginParks', 'readSyncAdmissionSettingRow'],
  doctor_fence_census: ['listFenceCensusSources', 'readFencePassHorizon', 'listFenceCensusPagesById', 'listFenceCensusPagesUpdated', 'listLiveFencePageIds', 'readFenceScanRecord', 'writeFenceScanRecord', 'upsertFenceCandidatePart', 'clearFenceCandidateParts', 'readFenceTrendRecords'],
};

/**
 * Callable members of `interface BrainEngine`, in declaration order (`kind` excluded): its own members, then those of
 * the interfaces it extends (src/core/engine-members/*.ts, in `extends` order).
 */
export function interfaceMethods(): string[] {
  const names: string[] = [];
  const declared = new Map<string, ts.InterfaceDeclaration>();
  const load = (file: string) => {
    const text = readFileSync(file, 'utf8'); // test-reads-source-ok[structural]: parse the interface member names only.
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    sf.forEachChild((node) => { if (ts.isInterfaceDeclaration(node)) declared.set(node.name.text, node); });
  };
  load(ENGINE_FILE);
  for (const entry of readdirSync(MEMBERS_DIR).filter((f) => f.endsWith('.ts')).sort()) load(join(MEMBERS_DIR, entry));
  const walk = (node: ts.InterfaceDeclaration) => {
    for (const member of node.members) {
      if (!member.name || !ts.isIdentifier(member.name)) continue;
      const callable = ts.isMethodSignature(member)
        || (ts.isPropertySignature(member) && member.type !== undefined && ts.isFunctionTypeNode(member.type));
      if (callable && !names.includes(member.name.text)) names.push(member.name.text);
    }
    for (const clause of node.heritageClauses ?? []) {
      for (const type of clause.types) {
        const parent = ts.isIdentifier(type.expression) ? declared.get(type.expression.text) : undefined;
        if (!parent) throw new Error(`engine-parity coverage: ${node.name.text} extends ${type.expression.getText()}, which is not declared in src/core/engine.ts or src/core/engine-members/`);
        walk(parent);
      }
    }
  };
  const brainEngine = declared.get('BrainEngine');
  if (brainEngine) walk(brainEngine);
  if (names.length === 0) throw new Error('engine-parity coverage: BrainEngine interface not found in src/core/engine.ts');
  return names;
}

export interface ParityDeclaration { file: string; name: string; methods: string[]; requires?: EngineCapability }

function stringValue(node: ts.Node): string | null {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null;
}

/** Every `parityTest(name, { methods: [...] }, fn)` declaration in the parity files. */
export function parityDeclarations(dir = PARITY_DIR): ParityDeclaration[] {
  const out: ParityDeclaration[] = [];
  for (const entry of readdirSync(dir).filter((f) => f.endsWith('.test.ts')).sort()) {
    const path = join(dir, entry);
    const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'parityTest') {
        const [nameArg, optsArg] = node.arguments;
        const where = `${relative(REPO, path)}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
        const methodsProp = optsArg && ts.isObjectLiteralExpression(optsArg)
          ? optsArg.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === 'methods')
          : undefined;
        if (!methodsProp || !ts.isPropertyAssignment(methodsProp) || !ts.isArrayLiteralExpression(methodsProp.initializer)) {
          throw new Error(`${where}: parityTest needs an inline { methods: [...] } array literal`);
        }
        const methods = methodsProp.initializer.elements.map((e) => {
          const value = stringValue(e);
          if (value === null) throw new Error(`${where}: parityTest methods must be string literals`);
          return value;
        });
        const requiresProp = (optsArg as ts.ObjectLiteralExpression).properties
          .find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === 'requires');
        let requires: EngineCapability | undefined;
        if (requiresProp) {
          const value = ts.isPropertyAssignment(requiresProp) ? stringValue(requiresProp.initializer) : null;
          if (value === null) throw new Error(`${where}: parityTest requires must be a string literal`);
          missingCapability(value as EngineCapability); // throws on an unknown capability
          requires = value as EngineCapability;
        }
        out.push({ file: relative(REPO, path), name: (nameArg && stringValue(nameArg)) ?? '<dynamic>', methods, ...(requires && { requires }) });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

/** Interface methods the legacy Postgres-gated parity suite calls (`.name(`). */
export function legacyMethods(methods: readonly string[]): Set<string> {
  const called = new Set<string>();
  const files = readdirSync(LEGACY_DIR).filter((f) => /^engine-parity.*\.test\.ts$/.test(f));
  for (const f of files) {
    const text = readFileSync(join(LEGACY_DIR, f), 'utf8');
    for (const m of methods) if (new RegExp(`\\.${m}\\s*[!?]?\\.?\\s*[(<]`).test(text)) called.add(m);
  }
  return called;
}

export interface CoverageReport { methods: string[]; covered: string[]; text: string }

export function buildCoverage(): CoverageReport {
  const methods = interfaceMethods();
  const family = new Map<string, string>();
  for (const [name, members] of Object.entries(FAMILIES)) {
    for (const m of members) {
      if (family.has(m)) throw new Error(`engine-parity coverage: ${m} is in two families`);
      family.set(m, name);
    }
  }
  const unassigned = methods.filter((m) => !family.has(m));
  const stale = [...family.keys()].filter((m) => !methods.includes(m));
  if (unassigned.length || stale.length) {
    throw new Error(`engine-parity coverage: FAMILIES out of date. Unassigned: ${unassigned.join(', ') || '-'}; not in BrainEngine: ${stale.join(', ') || '-'}`);
  }
  const cases = new Map<string, number>();
  const requirements = new Map<string, Array<EngineCapability | undefined>>();
  for (const decl of parityDeclarations()) {
    for (const m of decl.methods) {
      if (!family.has(m)) throw new Error(`${decl.file} "${decl.name}": ${m} is not a BrainEngine method`);
      cases.set(m, (cases.get(m) ?? 0) + 1);
      requirements.set(m, [...(requirements.get(m) ?? []), decl.requires]);
    }
  }
  /** What `arm` must do for `m`: it runs when any covering case runs there, else the first missing capability's label. */
  const armCell = (m: string, arm: ParityArmName): string => {
    const reqs = requirements.get(m);
    if (!reqs) return '-';
    if (arm === 'rust') {
      // The Rust engine serves the member (it must match PGLite, bar a row in test/rust-expected-divergence/) or refuses its capability.
      const refusal = rustRefusal(m);
      return refusal === null ? 'serves' : `refuses:${refusal}`;
    }
    if (reqs.some((r) => armHas(arm, r))) return 'yes';
    return missingCapability(reqs.find((r) => r !== undefined)!).label;
  };
  const legacy = legacyMethods(methods);
  const covered = methods.filter((m) => cases.has(m));
  const familyOrder = Object.keys(FAMILIES);
  const rows = [...methods].sort((a, b) =>
    familyOrder.indexOf(family.get(a)!) - familyOrder.indexOf(family.get(b)!) || methods.indexOf(a) - methods.indexOf(b));
  const perFamily = familyOrder.map((f) => {
    const members = methods.filter((m) => family.get(m) === f);
    return `# ${f}: ${members.filter((m) => cases.has(m)).length}/${members.length}`;
  });
  const lines = [
    '# BrainEngine parity coverage. GENERATED by `bun test/engine-parity/coverage.ts --write`; do not edit.',
    '# covered = called by a test/engine-parity harness case; the per-arm columns say where that case runs.',
    '# legacy_e2e = called by the Postgres-gated test/e2e/engine-parity*.test.ts suite (informational).',
    '# pglite/postgres/rust = what each arm must do: yes (runs, compared), serves (the Rust engine serves the member: with',
    '#   GBRAIN_TEST_RUST_ARM=1 its case must match PGLite, end on the typed refusal of an option or input the member declines',
    '#   (source_path writes, listColumnsOnly, vectors, fuzzy resolveSlugs, multi-source getChunks), or differ only as a row in',
    '#   test/rust-expected-divergence/ names),',
    '#   refuses:<capability> (throws engine_capability_missing), n/a:<why> (no such member on that arm), - (not covered).',
    `# covered: ${covered.length}/${methods.length}`,
    ...perFamily,
    ['method', 'family', 'covered', 'parity_cases', 'legacy_e2e', ...PARITY_ARMS].join('\t'),
    ...rows.map((m) => [m, family.get(m), cases.has(m) ? 'yes' : 'no', cases.get(m) ?? 0, legacy.has(m) ? 'yes' : 'no',
      ...PARITY_ARMS.map((arm) => armCell(m, arm))].join('\t')),
  ];
  return { methods, covered, text: `${lines.join('\n')}\n` };
}

if (import.meta.main) {
  const report = buildCoverage();
  if (process.argv.includes('--write')) {
    writeFileSync(COVERAGE_FILE, report.text);
    console.log(`wrote ${relative(REPO, COVERAGE_FILE)}: covered ${report.covered.length}/${report.methods.length}`);
  } else {
    process.stdout.write(report.text);
  }
}
