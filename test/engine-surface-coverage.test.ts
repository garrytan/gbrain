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
  'deleteCanonicalTimelineRows', 'refreshCanonicalTimelineDetails', 'readLiveSlugAliases',
  'listLinkEndpointPages', 'localWriterReceiptGrant', 'deleteCanonicalTakeRows',
  // part7b-71a
  'countActiveConversationFacts', 'countConversationFactsOutsideWindows', 'countConversationPagesToExtract',
  'countConversationWindowFacts', 'countEmbeddedFactsAmong', 'countPageConversationFacts', 'findOntologyTwin', 'findSameClaimFenceRow',
  'findSpentConversationRequest', 'listClearedRelinkedFacts', 'listConversationBatchRequests', 'listConversationRelinkPages',
  'listEntityHintPages', 'listHeldFactSlots', 'listMergedEntityAliases', 'listPurgeTombstoneMatches', 'listUnbackedConversationRows',
  'listUnlinkedConversationRows', 'readConversationSlotValueHash', 'readPrincipalCounters', 'readRelinkSource',
  'readStoredConversationEntry', 'readNewestConversationFactId', 'readReextractOutcomeRow', 'readFactContext',
  'factRelinkAttemptsTableExists', 'upsertFactRelinkAttempt', 'listFactRelinkOutcomes', 'deleteFactRelinkMemos',
  // part7b-71b
  'listOversizedStaleFacts', 'lockFactEmbeddingConfig',
  'listExistingPageFacts', 'listPageDateFields', 'listSlugHolderSourceIds', 'listAdmittedPageDateFields', 'listReadableEntityPages',
  'countClaimConflictPairs', 'countLegacyFactsPending', 'findBulkFactDays', 'listAllUnarchivedSourceIds', 'listClaimConflictPairs', 'listContestedProposalPairs', 'listDeletedPageSlugsWithActiveFacts', 'listExpirableFactIdsOfDeletedPage', 'listFactHoldingRefs', 'listFactSourcePages', 'listFactsReconcileBacklog', 'listFenceRowGroups', 'listFenceRowSupersession', 'listFencedFactsOfMissingPages', 'listFreshExtractionOutcomes', 'listHeldFactRows', 'listHeldMoveRows', 'listHeldWideningFactIds', 'listOntologyObservationSlugs', 'listReadablePageSlugs', 'listStruckHeldRows', 'listTypedClaimFactsAtPages', 'listUnarchivedSourceRows', 'readDeletedPageBody', 'readFactWrittenDates', 'readFenceRowNumHint', 'readFenceRowOccupant', 'readHeldAccessState', 'readHeldConfigValue', 'readHeldPageLocation', 'readHeldRowVisibility', 'readHeldVersionsEdited', 'readLiveFactEntityPage',
  // part7b-72
  'countRelinkCandidates', 'countSegmentedFencePages', 'countSegmentedVersionsOfPage', 'countUnfencedFactGroups', 'hasActiveFactText', 'hasBodylessPageVersion', 'hasTakeClaim', 'listCaptureDuplicateCandidates', 'listFactsFromQuotedPages', 'listFenceFactRowNums', 'listFenceRowClaims', 'listFenceVersionBodies', 'listHeldFenceFactRows', 'listHeldHomeRows', 'listInlineVersionTexts', 'listLiveEntityPages', 'listLivePersonTitles', 'listOrphanedFenceHoldRows', 'listOrphanedFenceRows', 'listPageAliasNames', 'listPageStates', 'listRecordedFenceItemKeys', 'listRelinkCandidateRows', 'listRetiredFenceItems', 'listTakeRowNums', 'listUnfencedFactRows', 'readFactCacheWatermark', 'readFactEntitySlugById', 'readFactTrustTier', 'readPageKind', 'readPageVersion', 'readProposalTargetRevision', 'readFenceHoldFiles', 'readFenceOriginGone', 'readLiveFactRowTier', 'readReviewAcceptedMark', 'readRowTrustTier', 'readSupersessionReplacement', 'readTakeRowTierByClaim', 'readTrustGeneration', 'readWithdrawalAnchor',
  // part7b-7375
  'readReplayedPage', 'setWriteSources', 'listFactsByFingerprint', 'listTakesByFingerprint', 'listPagesBySlugsOrIds', 'readKnownFactBeliefKey', 'hasPurgeTombstoneForRequest', 'hasCoverageBeliefEvent', 'listRestoreCoverageEvents', 'listFactPurgeTombstones', 'listTakePurgeTombstones', 'listPagePurgeTombstones', 'listAllSourceIncarnations',
  'readPlannerNestLoop', 'disablePlannerNestLoop', 'restorePlannerNestLoop', 'listProvenAttributionBatch', 'fillProvenAttribution',
  'listFactExtractionRequests', 'readLivePageIdText', 'readFactsAbsorbRun', 'listLostCallerWrites', 'countCompactedCallerRefusals', 'listCommittedSlugSpans', 'listCommittedDigestSpans', 'listRequestStatesByIds', 'readLivePageRevisionText', 'readWriteRequestRowByRequestId', 'listLaterRequestCounts', 'readPageUpdatedAfter', 'listSupersedingRequests', 'listAdmittedRequestIds',
  'readRepairCursor', 'writeRepairCursor', 'deleteRepairCursor', 'readJournalCounterTotals', 'listRequestStates',
  'listWithdrawalSlugs', 'countPurgedPageFacts', 'listPurgedPageFactCandidates', 'listVersionsByChangeReason', 'readPurgeReplaySchema',
  'listActivePositionedFactIds', 'listExpiredArchivedSources', 'listUnverifiedArchivedSourceIds', 'listSourceOAuthClients', 'readSourceDeleteImpact',
  'listFileTombstones', 'countLiveFileBackedPages', 'listOriginTwinGroups', 'listSourceIncarnations', 'listLegacyOriginPairs', 'countSegmentedOriginPages',
  'listSegmentedSourcePageSlugs', 'countUnfilledAttribution', 'listProvenAttributionTargets', 'listFailedWriteRequests', 'listAccessReaderDrift',
  'listContactRowPages', 'listSplitFactsPages', 'listAtomFenceCandidates', 'listPageTruths', 'listConnectorFencePages', 'listDateBulletPages',
  'listMaterializedMarkerPages', 'listTimelineMarkupRows', 'listAcceptedTakeRemovals', 'listTakePointers', 'listTakeSupersedeReceipts',
  'listTakeSupersessionCandidates', 'readTakeRowTier', 'readArchivedVersionBody', 'readVersionContent',
  'readConfigForUpdate', 'readContentReceiptBinding',
  // part7b-74
  // part7b-74-a1
  'listAgentSessionTakeCandidates', 'listCapturedFactsForClassification', 'listExpiredFactIds', 'listFenceRewriteRows', 'listInactiveTakeIds', 'listOtherAttributedFactIds', 'listSessionFactTwins', 'listSessionFactsForClassification', 'listSettledSessionFacts', 'readEntityRehomeState', 'listPagelessEntityFacts', 'readRepairBrainId',
  // part7b-74-a2
  'listDuplicateFactRows', 'listExtractorFactsForClassification', 'listFactsOnValidDay', 'listUnwithdrawnFacts', 'listOntologyFactCandidates', 'readLivePageByPath', 'hasDatabaseOnlyClaim', 'readSourceCloneRow', 'listLiveDuplicateRows', 'listCommittedRestorePages', 'readFactRestorePage',
  // part7b-74-b
  'countLabelFacts', 'expireFactWithNote', 'expirePageFactsBySource', 'hasActiveAuditMarker', 'listLabelFactCandidates', 'listSegmentedLabelPages', 'listUnexpiredFactIds', 'readMaxFactRowNum', 'lockFactRows', 'listProjectedFenceRows', 'listRedactedFactCandidates', 'restoreRedactedFactTexts',
  // part7b-74-c1
  // Real c1 reads: engine-parity/part7b-74-c1.test.ts.
  'readGenerationItemsByIds', 'listUnmatchedGenerationRows', 'listRestorableGenerationRows', 'readHeldGenerationProposal', 'readLastFinishedJobAt', 'readOldestSyncHoldAt',
  // part7b-74-c2
  'readRepairBusyRows', 'readReindexSpendInputs', 'listFactRowsByIds',
  // c1 journal k2: withdrawal chunk scan (engine-sql/withdrawal-discovery.ts; engine-parity/c1-withdrawal-discovery.test.ts)
  'listWithdrawalChunks',
  // c1 journal k3: withdrawal chunk delete (engine-sql/withdrawal-pages.ts; engine-parity/c1-withdrawal-pages.test.ts)
  'deleteChunksForPages',
  // c1 journal k4: the forget members (engine-parity/c1-forget-k4.test.ts)
  'hasLiveFileBackedPage', 'listSimilarActiveFacts', 'appendFactForgetReason',
  // part8-83
  'advanceSourcePurgeEpoch', 'claimFilePage', 'countDatedMeetingPages', 'countEntityPages', 'countFilesRegisteredElsewhere', 'countGitGapFactsOnPages', 'countGitGapLivePages', 'countGitGapTimelineOnPages', 'countGitGapUnreadFacts', 'countTakes', 'countUnreadableFilesAt', 'entityFeatureCoverage', 'hasFileWithHash', 'insertReasonPurgeTombstones', 'listAliasTargets', 'listEmailAliasPages', 'listFactsForPage', 'listFileRowsForVerify', 'listGitGapNewestPages', 'listOpenTwinRows', 'listOwnedContentRows', 'listPageTypePairs', 'listQualifiedSymbolNames', 'listReadableFilePaths', 'listReadableFileRows', 'listSourcePathPages', 'listSourcePathRows', 'listSupportedChunkIds', 'listSymbolLanguages', 'markTransactionReadOnly', 'probeSlugSources', 'readCanonicalTwin', 'readFileOwner', 'readFirstSourceId', 'readGitGapPageBatch', 'readGitGapSourceRow', 'readGitGapSourceRows', 'readHeadBlockerRows', 'readImageSealProbe', 'readMeetingPage', 'readPageIdInSource', 'readPlainSyncSource', 'readReadableFileForUrl', 'readReadableFileForVerify', 'readReadablePageId', 'readRecoveringHeadRow', 'readRetiredChunkVectors', 'readSourceLocalPathForVerify', 'readSourcesNotReadable', 'readTextMentionPages', 'registerFileRow', 'sourceIdExists', 'upsertCliFileRow', 'upsertOpFileRow', 'upsertRawFileRow', 'upsertSyncFileRow', 'writeConnectorDbCursor', 'writeOpCheckpointRecord', 'writeSourceSyncHeartbeat',
  // part8-84
  // Real reads: engine-parity/part8-84-served.test.ts, fact-withdrawal-subject.test.ts.
  'countChunksBySource', 'countJobsByStatus', 'countLivePagesBySource', 'detachPageOrigin', 'hasFactWithdrawalForSubject', 'listLiveOriginPages', 'listLiveSlugOrigins', 'listPathTwinSlugs', 'listRepairScanPages', 'listSymbolChunkIds', 'listWalkChunkRows', 'readEmbedBackfillBySource', 'readEmbedBacklogRows', 'readFirstDue', 'readFirstLiveSlugAtPath', 'readLastSyncJob', 'readRenameIdentityRows', 'readSourceJobCounts',
  // part7b-74-d
  'listSegmentedPageSlugs', 'listLivePageIdsBySlugs', 'listLiveSlugSources', 'listRetainedVersionBodies', 'readPageSourcePath', 'readPageInlineBody', 'restoreUnwithdrawnFact', 'deleteOrphanedFenceHoldRow',
  // part7b-76
  // 7.6 write journal: test/engine-parity/part7b-76.test.ts.
  'readTakeClaim', 'listTakeHorizons', 'listHorizonScanRows', 'readForecastPredictions', 'readPredictionLedgerEvents', 'readLatestTakeGrades', 'readDreamDeferralReceipt', 'listLaterPersistenceRequests', 'listCommittedOutputRequests', 'upsertTakeHorizon', 'deleteTakeHorizon',
  'countPageChunks', 'countEmbeddingHeldPages', 'countPendingProjectionPages', 'probeTargetRows', 'projectionRebuildProgress', 'readProjectionReadiness', 'readProjectionReadinessGeneration', 'readRetirementHop', 'findExactBasenameCandidates', 'readLiveSlugs', 'readPrefixCandidates', 'readPrefixDirs', 'readPrefixTitleMatches', 'findFuzzyEntityCandidates', 'readStoredSlugSpellings', 'readWindowChunk', 'resolveFrozenHits',
  // C1 retrieval-state members, pinned by engine-parity/c1-carry-retrieval-state.test.ts.
  'insertAccessReadLogRows', 'pruneAccessReadLogRows',
  // C1 carry row 2c-4: engine-parity/c1-carry-mention-coverage.test.ts and c1-carry-retrieval-state.test.ts.
  'readMentionIndexStatus', 'countLivePagesInSource', 'countMentionDueSince', 'recountMentionIndexStatus', 'countPagesDueForMentions', 'countPagesDueForMentionsAt', 'writeMentionIndexStatus',
  // Real C1 reads: engine-parity/c1-count-bindings.test.ts and c1-privacy-bindings.test.ts.
  'countBrainLivePages', 'readLabelGuardTiers', 'readLiveAccessTokenScope',
  // The facts backstop effect's extraction reads (engine-sql/facts-backstop.ts): engine-parity/c1-facts-backstop-reads.test.ts.
  'hasPendingFactsExtraction', 'hasCompletedFactsExtraction',
  // C1 backup maturity read: engine-parity/c1-brain-maturity.test.ts.
  'readBrainMaturity',
  // C1 session state members: engine-parity/c1-session-state.test.ts, session-state.test.ts and session-state-cap.test.ts.
  'upsertSessionState', 'readSessionCursor', 'readDeltaSessionRow', 'readCheckpointManifestRow', 'writeCheckpointManifest', 'ageOutSessionState',
  'capSessionStatePerClient',
  // C1 carry row 1: engine-parity/c1-carry-fence-row-trust.test.ts.
  'listFenceRowTrust',
  // C1 carry row 2: engine-parity/c1-carry-entity-card-rows.test.ts.
  'readEntityCardRows',
  // C1 carry row 2c-1: engine-parity/c1-carry-entity-card-reads.test.ts.
  'countInboundLinks', 'readEntityInboundEdges', 'countWorldFacts',
  // C1 carry row 2c-3: engine-parity/c1-carry-name-variants.test.ts.
  'listNameVariantCandidates', 'listVisibleNameVariantCandidates', 'listNameVariantCardCandidates', 'readVisibleVariantPages',
  // The maintenance sweep's page reads (engine-sql/sweep-reads.ts; pinned by test/c1-carry-sweep-reads-sql-pin.test.ts and
  // engine-parity/c1-carry-sweep-reads.test.ts).
  'listFactsFencePages', 'listSweepStalePages', 'listSweepDeferredPages', 'listPageRefsForSlugs',
  // Typed persistence effect, no-op embedding, and remember members (part 5b-02).
  'advanceEffectRow', 'retryEffectRow', 'retryBusyEffectRow', 'requeueEffectRow', 'parkEffectRow', 'selectClaimableEffect', 'readMirrorGateRows',
  'probeNoopEmbeddingSettle', 'lockNoopEmbeddingWindow', 'readNoopEmbeddingCandidates', 'settleNoopEmbeddingRows',
  'maxFenceRowNum', 'readStoredPageTier',
  // Part5 public engine surface: these branch-new members were already public on both engines before their pure facade extraction.
  'accessTokenLive', 'addAccessGroupMembers', 'adjustGitHoldSummary', 'advanceSyncCheckpoint', 'appendOpCheckpointPaths', 'applyAccessRuleChanges', 'applyRetrievalRatings', 'approveAccessPolicyRevision', 'archiveSource', 'blankPurgeCoreEditNotices', 'cancelWriteRow', 'chargeTransientInterruption', 'claimHousekeepingTurn', 'claimWakeForgets', 'claimWakeWatch', 'clearChangedTakeResolutions', 'clearFenceCandidateParts', 'clearOntologySlots', 'clearQueryCache', 'clearTieHeldGenerationRows', 'completeHousekeepingTurn', 'completeSyncedRefresh', 'computeFactFingerprints', 'continueDerivationSweep', 'convertLegacyAccessTokenGrant', 'countGitHolds', 'countHeldBehindImport', 'countMemberBoundCredentials', 'countMemberPage', 'countMemberPageFacts', 'countOauthAccessTokens', 'countOutstandingBySource', 'countPageCascadeRows', 'countPageManifestRows', 'countPendingWakeForgets', 'countPeopleFolderPages', 'countSegmentedEmbedRows', 'countSourcePages', 'countUncomparableFacts', 'deleteAccessGroup', 'deleteExpiredOauthCredentials', 'deleteGitHoldRow', 'deleteOAuthClient', 'deleteOauthClientCodes', 'deleteOauthClientTokens', 'deleteOauthCode', 'deleteOauthRefreshToken', 'deleteOauthTokenByHash', 'deleteOpCheckpointPaths', 'deleteOriginHoldRows', 'deletePageStagings', 'deletePurgeOpenLoops', 'deletePurgeTrustProposals', 'deletePurgeWriteGateHolds', 'deletePurgeWriteGateReceipts', 'deletePurgedChunks', 'deletePurgedFacts', 'deletePurgedFeedbackRows', 'deletePurgedNameStoreRows', 'deletePurgedPageFacts', 'deletePurgedPageFiles', 'deletePurgedPageGateReceipts', 'deletePurgedPageHolds', 'deletePurgedPageTrustProposals', 'deletePurgedSlugHolds', 'deletePurgedSlugStoreRows', 'deletePurgedTakes', 'deleteRekeyLosers', 'deleteSourceRecord', 'deleteTakesByIds', 'detachFenceFactRows', 'endWakeWatches', 'ensureAccessPolicyState', 'ensureDreamMapConfigRow', 'expireFactAtDate', 'expireFactRows', 'expireFactSuperseded', 'expireFenceFacts', 'expireStaleWriteClaims', 'filterUnarchivedSourceIds', 'findExactSlug', 'finishAccessRestamp', 'forgetWakeCredential', 'forgetWakeMember', 'gitDurabilityStore', 'groupPublishStore', 'hasAccessPolicyState', 'hasClaimableWrite', 'hasCoveringFactWithdrawal', 'hasDeferralRoom', 'hasFenceAbsentHold', 'hasLiveSegmentedPage', 'hasPositionedPageFacts', 'hasSegmentStorage', 'hasSharedSkillPack', 'hasStoredVectors', 'hasWakeTermsAcceptance', 'holdPageEmbedding', 'insertAccessMember', 'insertAccessPolicyRevision', 'insertAccessToken', 'insertCanonicalTimelineRows', 'insertOauthClient', 'insertOauthClientGrant', 'insertOauthCode', 'insertOpCheckpointIfAbsent', 'insertPageFactPurges', 'insertRemirrorEffects', 'insertRetrievalEvents', 'insertSource', 'insertTopologyChange', 'insertWithdrawalEffects', 'insertWriteRequestGroup', 'installSegmentedVectors', 'isAccessStateUnreadable', 'isFactWithdrawn', 'issueOauthTokens', 'listAccessCoverage', 'listAccessGroupMemberships', 'listAccessMemberLinks', 'listAccessMemberRows', 'listAccessMemberStatuses', 'listAccessPrefixSlugs', 'listAccessRules', 'listAccessTokenRows', 'listActiveFactsForEntity', 'listArchivedSourceRows', 'listAudienceAccessMembers', 'listBeliefCarrierEvents', 'listBeliefQuotingRows', 'listCallOffCueFacts', 'listCapacityCounters', 'listCompactableReceipts', 'listDerivationClaimForms', 'listDerivedOriginParks', 'listDerivedStreamSlugs', 'listDueWakeWatches', 'listEmbeddingStores', 'listExpiredPageIds', 'listFactIdsBySourcePrefix', 'listFactsAboveWriter', 'listFactsForRelevance', 'listFactQuotedPageMatches', 'readPeoplePromotionReceipt', 'listPendingPeoplePromotions', 'insertPeoplePromotionReceipt', 'patchPeoplePromotionReceipt', 'acquirePeoplePromotionLease', 'releasePeoplePromotionLease', 'listFenceCandidateRecords', 'listFenceCensusPagesById', 'listFenceCensusPagesUpdated', 'listFenceCensusSources', 'listFenceFactRows', 'listFenceHoldRows', 'listFenceRetireCandidates', 'listGuardedTakeRows', 'listHandoverPrefixPages', 'listHandoverReaderPages', 'listHeldGenerationRows', 'listHeldRows', 'listHostConsumerRows', 'listKnownBeliefSubjectKeys', 'listLifetimeClaimEvents', 'listLiveEmbedSegments', 'listLiveFencePageIds', 'listLivePageTitles', 'listLiveSlugSourceIds', 'listLocalWriters', 'listMemberSourceRows', 'listMissingPreimages', 'listNearestFacts', 'listOauthClients', 'listOccupiedFenceRowNums', 'listOverdueHeldWrites', 'listOwedPurgeRecords', 'listOwnerRecoveryHeads', 'listResumableRefreshes', 'listPageBeliefLifetimes', 'listPageFenceFactCells', 'listPageLinkStreams', 'listPageMirrorFacts', 'listPageMirrorTakeHashes', 'listPagePurgeLiveClaims', 'listPageSecretOccurrences', 'listPageSegmentShas', 'listPageTakeRowNums', 'listPageTimelineReceipts', 'listPageVersionBodiesForPurge', 'listPageVersionFenceBodies', 'listPageVersionSourcePaths', 'listPagesByOriginPath', 'listPagesForPurgeRewrite', 'listPoolEntityPairs', 'listPoolUnbackedKeys', 'listPooledFactRows', 'listPurgeCarrierVersions', 'listPurgeClaimFacts', 'listPurgeClaimTakes', 'listPurgeMatchCandidates', 'listPurgeOrigins', 'listPurgePagesById', 'listPurgeSegmentClaims', 'listPurgeVersionBodies', 'listQueuedPagePurges', 'listQuotedTakeRows', 'listRederiveHeldConceptIds', 'listRekeyLosers', 'listReleasedPurgeOrigins', 'listRequestsCarryingClaim', 'listRequestsForSlugs', 'listRevivalPages', 'listSegmentChunkRows', 'listSegmentedStaleRows', 'listSourceCheckpointRecords', 'listSourceIds', 'listSourceLastCommits', 'listStagingPartEdges', 'listStagingsHoldingClaim', 'listStoredTimelineRows', 'listTakeIdsLeavingFence', 'listTimelineHistoryPages', 'listTimelineVersionWitnesses', 'listTopologyRecoveries', 'listTrustedPrivateCopies', 'listUnattributedFacts', 'listUnboundTokenNames', 'listUntiledSegmentedPages', 'listVectorlessChunkIndexes', 'listWakeWatches', 'listWantedPages', 'listWriteRequestRows', 'listWriteRequestsByRequestIds', 'lockAccessPolicy', 'lockActiveAccessTokens', 'lockDreamMapConfigRow', 'lockGenerationKey', 'lockGitHoldSummary', 'lockLegacyAccessTokens', 'lockOauthClientName', 'lockPurgeSource', 'lockSourceForUpdate', 'logMcpRequest', 'markAccessRevisionsApplied', 'markPurgeParksInactive', 'matchHeadStems', 'matchSavedFacts', 'moveFactWithdrawalSubject', 'moveGuardedFenceRows', 'nextLivePageAfter', 'oauthClientHoldsAuthorization', 'oauthClientLive', 'openWakeWatch', 'pageHasFrontmatterKey', 'patchOauthClient', 'persistOauthClientGrant', 'persistenceUpkeepStore', 'planFactPurgeIds', 'planFactPurgeTakes', 'probeIdleWork', 'pruneOriginParkRecords', 'pruneOwedPurgeRecords', 'prunePurgeParkRecords', 'purgeSubjectPageLive', 'queueWakeForget', 'readAccessGroups', 'readAccessPolicyMarks', 'readAccessPolicyRevisions', 'readAccessStateUnreadable', 'listAppliedPolicyRevisions', 'readAccessStoreConfig', 'readAccessTokenMemberGrant', 'readAccessTokenReceiptGrant', 'readActiveAccessTokenByHash', 'readActiveAccessTokenGrant', 'readAdmittedWriteRequests', 'readBeliefEventValue', 'readBeliefRedactions', 'readBeliefTombstones', 'readCallerPageAccess', 'readChatCensusRows', 'readChunkVectorColumn', 'readContentSetupSource', 'readCredentialBindingForUpdate', 'readCurrentWriteTrust', 'readDatabaseClock', 'readDerivationPurgeState', 'readDreamJobStatus', 'readEffectBytes', 'readEmbeddingIdentity', 'readEntityNewestFacts', 'readFactActivity', 'readFactPreimages', 'readFactSubject', 'readFactWithdrawalClaim', 'readFactsEmbeddingColumn', 'readFeedbackStatus', 'readFencePassHorizon', 'readFenceScanRecord', 'readFenceTrendRecords', 'readFreshContentDatabase', 'readGenerationRestored', 'readGitHoldCodeCountRows', 'readGitHoldListingRows', 'readGitHoldRecords', 'readGitHoldReportInputs', 'readGitHoldRetryRequest', 'readGitHoldRow', 'readGitImageHoldCountRows', 'readGraduationGateRow', 'readHandoverRow', 'readIdentitySiblingCandidates', 'readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows', 'readInlinePageRegions', 'readJournalCeiling', 'readLastUndoneHandoverId', 'readLatestCatalogProvenanceAudit', 'readLatestVersionId', 'readLegacyClaimFingerprints', 'readLinkRelationshipEvidence', 'readLiveFenceFactAt', 'readLiveGenerationRow', 'readLiveOauthClients', 'readLiveSyncPassRows', 'readMcpLifetimeUsage', 'readOAuthClientReceiptGrant', 'readOauthAccessTokenRows', 'readOauthClientColumns', 'readOauthClientForUpdate', 'readOauthCodeChallenge', 'readOauthCodeForUpdate', 'readOauthRefreshTokenForUpdate', 'readOpCheckpointDoc', 'readOpCheckpointRecord', 'readOpCheckpointRecords', 'readOpenPassWork', 'readPageChunkerVersion', 'readPageHiddenFromCaller', 'readPageSizeRows', 'readPageTierRef', 'readPageTierRows', 'readPageWorldVisible', 'readPrivateOnlySlugs', 'readPurgePageBody', 'readReceiptBudget', 'readRefreshTiming', 'readRemirrorEffects', 'readRequestIndexStates', 'readRetainedSources', 'readRetrievalEvent', 'readSearchStats', 'readSegmentChunkInputHashes', 'readSegmentedLivePage', 'readSegmentedRechunkPage', 'readSegmentedRewritePage', 'readSharedSkillCatalogIdentity', 'readSharedSkillServingEpoch', 'acknowledgeSharedSkillDeliveryBatch', 'countSharedSkillMembers', 'enrollSharedSkillMember', 'expireAllOauthCredentials', 'issueSharedSkillDeliveryBatch', 'leaveSharedSkillMember', 'listSharedMemberMigrationRows', 'listSharedSkillCatalogHeads', 'listSharedSkillEnrollableSources', 'lockSharedSkillBrainId', 'readLocalWriterMemberGrant', 'readOAuthClientMemberGrant', 'readSharedSkillDeliveryBatch', 'readSharedSkillMember', 'readSharedSkillRevision', 'rebindSharedSkillMember', 'readSharedSourceRows', 'readSiblingGroupRows', 'readSourceArchivedForShare', 'readSourceAttestState', 'readSourceCheckoutRoot', 'readSourceWriteRow', 'readSyncAdmissionEffects', 'readSyncAdmissionSettingRow', 'readSyncConversionRows', 'readSyncPassRow', 'readTimelineVersionBody', 'readTokenLifetimeClampedClients', 'readTopologyChange', 'readTopologyChangeDigest', 'readUnembeddedPageSummary', 'readWorktreeAdmission', 'readWriteRequestProgress', 'readWriteWatermarkRow', 'rechainBeliefPriorHash', 'reclaimReleasedWrite', 'recordConnectorSyncAttempt', 'recordDerivationEdges', 'recordDerivationPurgeRow', 'recordOwedPurgeRows', 'recordPurgeFailureRecord', 'recordRenameAlias', 'recordSearchTelemetry', 'recordSyncConversion', 'recordWakeTermsAcceptance', 'redactPurgedBeliefKeys', 'redactWriteRequestRow', 'refreshFenceFactFields', 'registerPurgeRedaction', 'relationExists', 'releasePurgeRedactionsForField', 'releaseStaleOriginParkHolds', 'releaseTerminalBytes', 'removeAccessGroupMembers', 'replaceAccessInvalidCoverage', 'replaceGitHoldRow', 'repointSupersededToKept', 'requestGitHoldRetry', 'resolveChainAnchorRows', 'restampAccessWindow', 'restoreFactPreimage', 'restorePageDeletedAt', 'restorePageUpdatedAt', 'revokeAccessToken', 'revokeAccessTokensNamed', 'revokeLocalWriterRow', 'rewriteBeliefEventFields', 'runSyncStatement', 'scanExactBatch', 'selectClaimableLaneHead', 'selectClaimableWrite', 'setAccessMemberDisabled', 'setAccessMemberEmail', 'setAccessMemberKind', 'setAccessTokenReadSharedRevision', 'setLocalStatementTimeout', 'setMaterializingRevision', 'setOauthClientReadSharedRevision', 'setOauthClientTokenTtl', 'setSegmentedVersionHash', 'settleWakeForget', 'settleWakeWatch', 'softDeleteOauthClient', 'splitManifestGeneration', 'stampEffectClaim', 'stampLaneHeadClaim', 'stampVersionChangeReason', 'stampWorktreeHeartbeats', 'sweepJournalChunk', 'sweepPageTextsForClaims', 'tombstoneAccessMember', 'topologyStore', 'touchAccessTokenLastUsed', 'updatePageBodyForPurge', 'upsertDerivedOriginPark', 'upsertFenceCandidatePart', 'upsertFenceTrendRunRecord', 'wordLexemes', 'writeAccessStoreConfig', 'writeAccessTokenGrant', 'writeAccessTokenPrivateGrant', 'writeCredentialBinding', 'writeCredentialReadsUnscoped', 'writeDreamMapConfigRow', 'writeFenceScanRecord', 'writeFenceTakeResolutions', 'writeGitHoldRow', 'writeOpCheckpointKeys', 'writeOpCheckpointRecords', 'writeSyncAdmissionStamp', 'writeSyncPassRow', 'writerReleaseStore',
  'hasGuestSource', 'readExactSnippetChunks',
  // The import path's typed reads (part A), each the statement a raw executeRaw call ran on master:
  // sources (engine-sql/sources.ts): the resolver's local-path, routing, default-split and one-row reads, the active-source configs that scope a legacy remote caller, and the folder-import stamp.
  'listLocalPathSources', 'listSourceRoutingRows', 'countDefaultSourceSplit', 'listImportOriginDirs', 'sampleImportedDirSlugs', 'sampleDefaultHashTwinSlugs', 'listActiveSourceConfigs', 'markSourceSynced',
  // cli reads (engine-sql/cli-reads-import.ts): the source list, a source's incarnation and company-brain receipt, and the guest lookup.
  'listSourceRecords', 'readSourceIncarnation', 'hasCompanyBrainReceipt', 'readGuestSourceRow',
  // named sync and import source routing (5b-03): the routing, claim, quarantine and tombstone reads, the file-claim and page-head preparation reads, the mention and extraction stamp reads, the notifier writes and job admission.
  'admitJob', 'isSourceClaimed', 'listQuarantinedSlugs', 'readReasonPurgeTombstones', 'readSyncDispatchRow', 'readStoredPageHead', 'readPageDatabaseOnlyReason', 'readSourceMaxPageId', 'listFileClaimCandidates', 'readSourceLocalPath', 'readPageFileOrigin', 'listMentionSourceIds', 'readPageStampTimes', 'pruneSatisfiedWantedMarkers', 'recordNotifierSyncerHost',
  // C1 journal: the effect worker's rearm probe (engine-sql/persistence-effect-worker.ts), the commit notifier's lease and host-source members (engine-sql/notifier.ts) and the movement binding and per-binding reads (engine-sql/doctor-persistence.ts, engine-sql/applied-watermark-reads.ts) the held-file coverage, page and hit reads (engine-sql/sync-hold-reads.ts, persistence-journal.ts) the compacted-reservation sweep window (engine-sql/persistence-housekeeping.ts) the managed-sync backlog headers (engine-sql/doctor-checkpoints.ts) and the checkout bindings the pass readings read HEAD through (engine-sql/doctor-persistence.ts).
  'hasRearmableTargets', 'listGatedMirrorRequests', 'listEffectRecoveries', 'claimNotifierLease', 'holdsNotifierLease', 'releaseNotifierLease', 'listNotifierHostSourceRows', 'listSourceBindingsForMovement', 'readSourceMovementRows', 'readLiveSyncJobId', 'readHeldCoverageRows', 'readHeldPageRows', 'readHeldHitRows', 'listReservationsAfter', 'listManagedSyncBacklogHeaders', 'listHostCheckoutBindings',
  // C1 journal: the reads of `gbrain sources writer status` (engine-sql/writer-status.ts, doctor-persistence.ts, writer-versions.ts; test/engine-parity/c1-writer-status.test.ts).
  'readWriterDiagnosticRows', 'readWriterStatusRows', 'listOnboardingSources', 'listBlockingEffectRows', 'listActiveWorktreeRefreshRows', 'listStalledCatchupRows', 'listParkedGroupRows', 'listWriterVersions',
  // C1 journal: the retry-effects request and effect reads (engine-sql/effect-retry.ts; test/engine-parity/c1-effect-retry.test.ts).
  'readSourceRequestById', 'listSourceRequestsByRequestId', 'listRetryTrackedEffects', 'lockEffectRow',
  // C1 journal: the settlement-time true-up's read and write (engine-sql/persistence-housekeeping.ts; test/engine-parity/c1-true-up.test.ts).
  'listTrueUpRequests', 'trueUpReservations',
  // C1 journal: the deferred-write expiry's wait-limit read and hold lock (engine-sql/persistence-owner-scans.ts; test/engine-parity/c1-journal-tick.test.ts).
  'readRefreshBarrierMaxWaitMs', 'lockOverdueHold',
  // C1 journal: the publication's recovery recheck, source and request locks and its start stamp (engine-sql/publication-journal.ts, engine-sql/persistence-journal.ts; test/engine-parity/c1-journal-publication-locks.test.ts).
  'worktreeRecoveryBlocked', 'lockPublicationSource', 'lockWriteRequestForPublication', 'startWriteRequestPublication',
  // Cut 8.1: the explain and by-mention rebuild reads (engine-sql/mention-reads.ts; test/engine-parity/mention-reads.test.ts) and the synthesize page reads (engine-sql/dream-cycle.ts; test/engine-parity/dream-cycle-reads.test.ts).
  'readPageRevisionForShare', 'readExplainPage', 'readExplainScanPage', 'countMentionLinksTo', 'readPageNameText', 'listFrontmatterAliasNorms', 'listRejectedDeclarationPages', 'listDreamAtomPages', 'listSynthesisPageBodies',
  // Cut 8.2: the forget withdrawal's reads (engine-sql/memory-mutation-reads.ts; test/engine-parity/memory-mutation-reads.test.ts) and the captured-query read.
  'readRemoteForgetTier', 'readForgetTarget', 'isFactEntityUnbacked', 'readLinkedFactCopies', 'hasHiddenFactCopy', 'ownerReachesFact', 'listEvalCandidateQueries',
  // Cut 8.2: the embedding catalog and stale-work reads, the budget reads, the eval harness schema scans and the managed-persistence pause (engine-sql/embed-stale-work.ts, eval-harness-reads.ts, embedding-provenance.ts, frontmatter-ids.ts, relational-reads.ts; test/engine-parity/embedding-catalog.test.ts, embed-stale-work.test.ts, eval-harness-reads.test.ts).
  'readEmbeddingColumnTypmod', 'readEmbeddingSignatureCensus', 'countUnembeddedLiveFacts', 'countSynopsisTierPages', 'countEmbedSkipNullChunks', 'readFalseStampedChunkCounts', 'hasChunkImageVectors',
  'filterPageIdsByFrontmatter', 'hasEmbeddingSignatureDrift', 'listUnembeddedChunkIndexes', 'sumEmbedBackfillChars', 'readPageProvenanceComplete', 'listBudgetLimitedRows', 'readBudgetHoldAge',
  'readAdmittedPageRefs', 'readPageSynopses', 'readSeedTitleSlugs', 'getFactsByIds', 'findLiveFactsByText', 'listPageIdSlugs', 'hasTable', 'hasColumn', 'listTextBearingColumns', 'scanTextColumns',
  'pauseManagedPersistence', 'restoreManagedPersistence', 'withManagedPersistencePaused',
  // Cut 8.1: the contextual proof's chunk members (engine-sql/projection-rebuild.ts; test/engine-parity/chunk-input-hashes.test.ts) and the by-id version prune (engine-sql/version-prune.ts; test/engine-parity/versions-prune-policy.test.ts).
  'readChunkInputHashes', 'clearChunkEmbeddingsByIds', 'writeChunkInputHashes', 'pruneInlineVersionsById',
  // entity reads and writer state: the ignored-privacy-label notice reads, the committed page's frontmatter, the writer-admin state, and whether this role owns the schema tables.
  'readIgnoredPrivacyLabelPages', 'readLivePageFrontmatter', 'ownsSchemaTables',
  // bootstrap verify's probe-fact cleanup: every fact row on the probe pages in one source, the rows master's raw delete removed (engine-sql/facts-purge.ts; test/engine-parity/probe-page-facts-direct.test.ts).
  'deleteProbePageFacts',
  // Cycle-lock leases
  'acquireCycleLock', 'refreshCycleLock', 'releaseCycleLock', 'readCycleLocks', 'deleteCycleLock', 'deleteCycleLockIfStale',
  // Alias fan-out reads (engine-sql/alias-fanout-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)
  'findPagesByTitles', 'resolveCaseSensitiveAliases', 'readPageTitle', 'readPageAliasRows', 'readEntityAliasRows', 'listExactRescanChunks',
  // The whois and rank_entities reads (engine-sql/exact-identity.ts, graph-rank.ts; test/engine-parity/rank-identity-members.test.ts)
  'listExactIdentityCandidates', 'rankEntities', 'readRankCoverage',
  // CLI export and segmented-body reads (engine-sql/export-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)
  'listExportPageKeys', 'readExportWithdrawalLedgerBytes', 'listExportWithdrawals', 'readExportPageRows', 'normalizeFenceLines', 'readSegmentedPageHead',
  'readBodyManifestRows', 'readBodyManifestMeta', 'readBodyManifestOutline', 'listForcedCutSeqs', 'readSegmentedVersionBodyBytes', 'listAccessPolicySourceIds',
  // Belief coverage and keyword-index inventory (engine-sql/belief.ts, search-vector.ts)
  'listCoveredSources', 'countSearchVectorRows',
  // Minion queue health reads (engine-sql/jobs-health.ts; master text pinned by test/n3-sql-move-parity.test.ts)
  'readQueueHealthSignals', 'listWaitingByQueue', 'readQueueDivergence', 'listQueueWedgeCounts', 'listPrivateQueueHealth',
  'readWedgeSignals', 'readOldestWaitingAge', 'listStuckActiveJobsByName',
  // Trust-tier reads (engine-sql/trust-tier-reads.ts; master text pinned by test/n3-sql-move-parity.test.ts)
  'listVersionTrustTiers', 'listVersionReasonWriters',   // Withdrawal discovery (engine-sql/withdrawal-discovery.ts)
  'readWithdrawalDiscovery',
  // Held-file summary read (engine-sql/sync-hold-store.ts; master text pinned by test/held-coverage-master-sql-pin.test.ts)
  // Lifecycle
  'connect', 'disconnect', 'reconnect', 'initSchema', 'transaction', 'transactionDirect', 'registerBeforeDisconnect', 'withReservedConnection',
  // Pages CRUD
  'readValidTimeAdvisoryRow', 'getPage', 'readPageSnapshot', 'readPageSnapshotsBatch', 'lockPageKeys', 'putPage', 'findDuplicatePage', 'findDuplicatePages', 'deletePage', 'deletePages', 'resolveSlugsByPaths',
  'softDeletePage', 'softDeletePages', 'restorePage', 'purgeDeletedPages', 'listPages', 'findPages', 'listKnownNames', 'countPagesBy', 'resolveSlugs', 'getAllSlugs',
  'listAllPageRefs', 'listEntityKeyRows', 'listIdentityDecisions', 'listRestrictedIdentityMembers', 'applyIdentityDecisions', 'listAllSources', 'listSourceLocalPaths', 'updateSourceConfig', 'getSource', 'listPrefixSampledPages', 'listCorpusSample',
  // Hybrid search reads (engine-sql/search-reads.ts) and the onboarding signal count (engine-sql/health.ts)
  'cosinesByChunkIds', 'hasSupersedeEdges', 'supersedingPageSlugs', 'aliasCanonicalRefs', 'pageCollapseFacts', 'slugsEndingIn',
  'generatedPagesIn', 'livePageIdsAt', 'pagesLinkingTo', 'readPageTwinCandidates', 'readPageTwinMeta', 'countOnboardSignal',
  'readFieldUsageSamples',
  // schema detect --fields page samples (engine-sql/field-usage.ts; covered by test/engine-parity/field-usage.test.ts)
  'hasWithdrawnFenceClaim',
  // Withdrawal fence check (engine-sql/withdrawal-fence.ts; SQL text pinned by test/withdrawal-fence-sql-pin.test.ts)
  'listFactWithdrawalDates',
  // Withdrawal dates a fence rewrite strikes rows with (engine-sql/trust-withdrawals.ts; pinned by test/fact-withdrawal-dates-sql-pin.test.ts)
  'readPageTrustForFenceAppend', 'restorePageTrust',
  // Page tier read and restore of a fence append (engine-sql/fence-append-trust.ts; pinned by test/fence-append-trust-sql-pin.test.ts)
  'readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'attachSourceLocalPath', 'readAddedSourceRow', 'readClientOpUsageRows',
  // Source rows of `sources add` and the client-usage read of its default-search choice (engine-sql/source-add.ts; pinned by test/source-add-sql-pin.test.ts)
  'readSourceSyncAnchor', 'readSourceAnchorPath', 'setSourceAnchorPath',
  // The per-source sync anchor read, guard read and directory write (engine-sql/sync-anchor.ts; pinned by test/sync-anchor-sql-pin.test.ts)
  'countArchivedEmbeddingWork', 'countEmbedPendingProjections', 'listEmbedPendingProjections', 'listEmbedProjectionRepairPages', 'readPageIsSegmented',
  // Pending-projection reads of `embed --stale` (engine-sql/embedding-readiness-reads.ts; pinned by test/embed-stale-reads-sql-pin.test.ts)
  'findCrossEntityExactCandidates', 'readFactEmbeddingForDuplicate', 'findCrossEntitySemanticCandidates',
  // Exact and near-identical candidates of remember's cross-entity duplicate notice (engine-sql/cross-entity-duplicate.ts; pinned by test/cross-entity-duplicate-sql-pin.test.ts)
  'listPendingSegmentedProjections', 'selectProjectionWindowJobs',
  // Projection queue selections of the housekeeping pass (engine-sql/projection-queue.ts; pinned by test/engine-parity/c1-carry-projection-queue-reads.test.ts)
  'rotateLocalWriterRow', 'clearStalePageGateReceipts',
  // Local writer replace and stale gate receipt clear (engine-sql/persistence-state.ts, trust-write-gate.ts; pinned by test/engine-parity/c1-carry-rotate-writer-gate-receipts.test.ts)
  'listSegmentedPages', 'invalidateWithdrawnPages',
  // Withdrawal page statements (engine-sql/withdrawal-pages.ts; SQL text pinned by test/withdrawal-pages-sql-pin.test.ts)
  'listPagesTitledIn',
  // The entity anchor's named-entity read (engine-sql/link-reads.ts; SQL text pinned by test/entity-anchor-sql-pin.test.ts)
  // Import writes (engine-sql/chunks.ts, tags.ts, pages.ts)
  'deleteChunksExcept', 'setChunkerVersion', 'writeTextProjectionSeal', 'moveChunkIndexes', 'getChunkReuseRows', 'pruneFrontmatterTags',
  'addPageTagsById', 'replaceDerivedAliases', 'getPageSealState', 'refreshPageOrigin', 'bumpPageRetrievals',
  'readPageBodySizes',
  'readStoredBodyBytes',
  // The large-page write guard's stored body size read (engine-sql/large-page.ts).
  // Wanted-link, timeline-write, take-fence and code-traversal-cache members (engine-sql/wanted-links.ts, timeline.ts, takes.ts, code-traversal-cache.ts)
  'lockRegisteredSourceIds', 'replaceWantedLinkRows', 'removeTimelineRows', 'updateTimelineDetails', 'matchTakeRows', 'deleteTakeRows',
  'getCodeTraversalCache', 'putCodeTraversalCache', 'clearCodeTraversalCache',
  // Search
  'searchKeyword', 'countKeywordPages', 'searchKeywordPages', 'searchTitles', 'searchVector', 'getEmbeddingsByChunkIds',
  // Chunks
  'upsertChunks', 'sealChunks', 'getChunks', 'getChunkPage', 'getChunkWindows', 'readSegmentRegions', 'countStaleChunks', 'sumStaleChunkChars', 'setPageEmbeddingSignature',
  'invalidateStaleSignatureEmbeddings', 'invalidateContentDriftEmbeddings', 'listStaleChunks',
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
  'getOnThisDay', 'getLastSeen', 'upsertEventProjection',
  // Ontology
  'mergeOntologyFact', 'getOntology', 'discoverOntologyDimensions', 'findOntologyConflicts',
  // Raw data + files
  'putRawData', 'getRawData', 'upsertFile', 'getFile', 'listFilesForPage', 'listFiles',
  // Takes
  'addTakesBatch', 'listTakes', 'searchTakes', 'searchTakesVector', 'getTakeEmbeddings',
  'countStaleTakes', 'listStaleTakes', 'updateTake', 'supersedeTake', 'resolveTake',
  'getScorecard', 'getCalibrationCurve', 'addSynthesisEvidence',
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
  'createVersion', 'getVersions', 'revertToVersion',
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
  'getAllConfig', 'getConfigValues', 'readManagedModeRows', 'getSourceStrictness', 'readPersistenceBrainId', 'readLocalWriterRow', 'insertLocalWriterRow', 'readTransactionSettings', 'applyTransactionSettings', 'readLedgerSource', 'isFolderRestricted', 'updateTakeEmbeddings', 'removeLinksByPagesAndSource',
  // Code edges
  'addCodeEdges', 'deleteCodeEdgesForChunks', 'getCallersOf', 'getCalleesOf', 'getEdgesByChunk',
  'searchKeywordChunks',
  // Eval capture
  'logEvalCandidate', 'listEvalCandidates', 'deleteEvalCandidatesBefore', 'logEvalCaptureFailure',
  'listEvalCaptureFailures',
  // Salience + anomaly + enrich
  'batchLoadEmotionalInputs', 'setEmotionalWeightBatch', 'getRecentSalience', 'listEnrichCandidates',
  'findAnomalies',
  // Wave B segmented page bodies (src/core/engine-sql/page-body.ts; covered by test/large-pages/ and test/engine-sql-page-body.test.ts)
  'allocateBodyOccurrenceIds', 'stageSegmentTexts', 'readSegmentTexts', 'stageManifestRows', 'readManifest', 'stageSegmentChunks',
  'createSegmentedPageShell', 'flipBodyGeneration', 'sealSegmentedPage', 'openBodyStaging', 'setBodyStagingState', 'sweepSegments',
  // Wave B PR 4 per-segment derivation rows (same SQL module; covered by test/engine-sql-segment-derivations.test.ts and its Postgres arm)
  'readSegmentDerivations', 'upsertSegmentDerivations', 'retireSegmentDerivations',
  // GST-3032 owner-only delete triggers (src/core/engine-sql/owner-only-marks.ts; covered by test/owner-only-removal-lineage.test.ts)
  'ownerOnlyMarkTriggers',
  // Decide proposal tables (src/core/engine-sql/decide-proposals.ts; covered by test/engine-parity/decide-proposals.test.ts)
  'applyDecideReviewQueue', 'applyDecideSweepDeferred', 'getDecideProposal', 'getDecideReviewProposal',
  'insertDecideProposal', 'insertDecideReviewProposal', 'listDecideProposalIds', 'listDecideProposals',
  'listDecideProposedPairs', 'listDecideReviewProposalIds', 'listDecideReviewProposals', 'listDueDecideReviewQueue',
  'listDueDecideSweepDeferred', 'readProposalReviewRates', 'transitionDecideProposal', 'transitionDecideReviewProposal',
  // Decide state, spend, receipts and calibrations (src/core/engine-sql/decide-store.ts; covered by test/engine-parity/decide-store.test.ts)
  'dailyDecideSpend', 'decideConflictNoEntityCounts', 'decideSlotUsage', 'deleteDecideState', 'ensureDecideState',
  'getDecideCalibration', 'insertDecideCalibration', 'insertDecideReceipts', 'insertDecideSpend',
  'listDecideCalibrations', 'listDecideMixedModelDecisions', 'listDecideReceiptStats', 'listDecideReplayReceipts',
  'listDecideResolvedModels', 'listDecideSpendBySlot', 'pruneDecideReceipts', 'readDecideState',
  'setDecideCalibrationRetired', 'storeDecideQualification', 'upsertDecideState',
  // Open loops (src/core/engine-sql/open-loops.ts; covered by test/engine-parity/open-loops.test.ts)
  'closeOpenLoop', 'countOpenLoopsByCounterpartyEmail', 'listOpenLoops', 'readEntityOpenLoops', 'upsertOpenLoop',
  // Timeline reads (src/core/engine-sql/timeline-reads.ts; covered by test/engine-parity/timeline-reads.test.ts)
  'countSegmentedTimelinePages', 'countTimelineCommentMarkupRows', 'deleteTimelineRows', 'listStoredTimelineRowsOrdered',
  'listTimelineOrphanPages', 'readMaxTimelineEntryId', 'sampleEffectiveDateSources', 'sampleEffectiveDates',
  'storedTimelineRowsByPageIds',
  // Small write-side reads (src/core/engine-sql/write-misc.ts; pinned by test/write-misc-sql-pin.test.ts)
  'attachSourcePath', 'expireMemoryProposals', 'getWorktreeBinding', 'hasExtractedEvents', 'hasLabelledOnlyMember',
  'hasNonOwnerAccessHolder',
  'listAccessTokens', 'listActiveAccessMembers', 'listAwaitingMemoryProposals', 'listMemoryProposalRows',
  'listOwnerProposalRows', 'listSharedSkillPackRoots', 'listSynopsisSourceIds',   'purgeMemoryProposals', 'readAdmissionSource', 'readHealthMemoClock', 'readMemoryProposal', 'readOpCheckpointKeys',
  'readPendingProposalSummary', 'readSourceState', 'sharedSkillPackTablePresent',
  // Held members the member layer adds before any caller moves (engine-sql/trust-tier-reads.ts, engine-sql/op-checkpoint.ts)
  'listPendingCoreEditNotices', 'purgeStaleAppliedCaptures',
  // The chronicle typed surface (engine-sql/chronicle-ledger.ts, chronicle-executor.ts, chronicle-reads.ts; pinned by
  // test/chronicle-executor-sql-pin.test.ts, parity by test/engine-parity/chronicle-backfill.test.ts)
  'upsertChronicleRow', 'readChronicleRow', 'hasPendingAutoChronicleRow', 'countRecentChronicleReservations',
  'reserveChronicleJudgeSlot', 'pruneChronicleReservations', 'chronicleStore', 'insertConfigIfAbsent', 'readPageTruthLead',
  'readChronicleBackfillBatch',
  // Part 8.6: the takes reads, the grade cache, the nudge log and the take proposal queue (engine-members/part8-86.ts).
  'listLatestTakeGrades', 'readTakeGrade', 'insertTakeGrade', 'deleteTakeGrade', 'readLiveTakePage', 'listWaveAppliedTakeIds',
  'revertWaveTakeResolutions', 'unapplyWaveTakeGrades', 'purgeTakeNudgesByWave', 'insertTakeNudge', 'listTakeNudges',
  'listPendingTakeProposals', 'readTakeProposal', 'claimTakeProposal', 'readStrandedTakeProposalClaim', 'releaseTakeProposalClaim',
  'setTakeProposalPromotedRow', 'rejectTakeProposal', 'supersedeStaleTakeProposals', 'takeProposalCached', 'listRejectedTakeProposalClaims', 'insertTakeProposal',
  'listTakeProposalTombstones', 'deleteTakeProposalTombstones', 'listProposeTakesCandidatePages', 'writeOpCheckpointDoc',
  'listWriteRequestsByRequestId', 'countMcpResolvedTakes', 'readTakePreimages', 'listTakePreimages',
  // Members that land ahead of their callers (Rust engine landing parts), as on the main branch.
  'beginSnapshotRead', 'compactTerminalIntent', 'completeEffectRow', 'completeWriteRow', 'countPagePurgeTombstones', 'countPurgeProbe', 'declarePersistence', 'deleteOpCheckpoint', 'deleteOwnedLinks', 'deletePurgeDecideProposals', 'deletePurgeReviewProposals', 'deletePurgeReviewQueue', 'failEffectRow', 'findLiveTakeId', 'findTakeId', 'getLatestCalibrationProfile', 'getTrustProposal', 'getWriteGateHoldRow', 'insertCalibrationProfile', 'insertFactPurge', 'insertPublicationEffects', 'insertTakePurge', 'insertTrustProposal', 'insertWriteRequest', 'installChunkEmbeddings', 'isFactPurged', 'listFactProvenance', 'listGuestSourceIds', 'listPurgeEffects', 'listPurgeProbeItems', 'listSlotRows', 'listSlugAliases', 'listTrustProposals', 'listWriteGateHoldRows', 'listWriteGateReceiptsFor', 'loadPurgeTarget', 'lockEffectClaimRow', 'lockEffectGuard', 'lockEmbeddingSwitch', 'lockPersistenceCounters', 'lockSourceRow', 'lockWriteRequest', 'lockWriteRequestsById', 'markBeliefCommits', 'openPageEmbeddingHold', 'probePurgeDerivations', 'readAccessTokenWriteGrant', 'readAudiencePrincipals', 'readBeliefStateRows', 'readCounterRows', 'readEmbeddingCompletion', 'readFolderAccess', 'readLinkTargetPages', 'readLinkedMember', 'readLiveMember', 'readLivePageIdBySlug', 'readMayActFor', 'readOAuthClientWriteGrant', 'readOauthClient', 'readOwnedLinks', 'readOwnerOnlySourceConfig', 'readOwnerOnlySourcesPresent', 'readPageEmbeddingBudget', 'readPageIndexingState', 'readPageTrustRows', 'readReflexLiveKeys', 'readReflexPages', 'readLinkEffectStates', 'readRequestEffects', 'readScopeSourceConfigs', 'readSegmentedEmbedPage', 'readSegmentedGateEvidence', 'readSourceMembership', 'readSourceRow', 'readUnslottedTransitionRows', 'readWriteRequest', 'readWriteRequestById', 'readWriteVisibilityProbe', 'readWriterAdminState', 'readWriterSlugFence', 'recordPageEmbeddingHold', 'releasePageEmbeddingLease', 'renewEffectClaim', 'renewPageEmbeddingLease', 'renewWriteClaim', 'requireSynchronousCommit', 'reservePageEmbedding', 'setEffectTransactionLimits', 'setPurgeProbeTimeout', 'settlePageEmbeddingReservation', 'shareLockWriteCredential', 'stampWriteClaim', 'takePageEmbeddingLease', 'upsertPagePurges', 'upsertWriteGateHold', 'upsertWriteGateReceipt', 'worktreeClaimStore', 'writerAdminStore',
  // Members that land ahead of their callers (Rust engine landing parts), as on the main branch.
  'abortPurgedStagings', 'addPersistenceCounters', 'bumpSourcePurgeEpoch', 'clearChunkVectors', 'clearUnkeptChunkVectors', 'countFactFingerprintLeftovers', 'countLegacyDerivedPages', 'countPendingTextChunks', 'countPurgeFingerprintResidue', 'countPurgeReviewRows', 'countPurgeVersionsCarryingClaim', 'countUnscannedTrustRows', 'deactivateDerivedTakes', 'deletePageViewDigests', 'deleteProjectionJob', 'deletePurgeTakeProposals', 'deletePurgedStagingParts', 'deleteRewrittenSegmentDerivations', 'deleteUnkeptChunks', 'deleteUnreferencedPurgedTexts', 'endBeliefLifetime', 'expireDerivedFacts', 'findPurgeBlockedPublication', 'findTopologyChanges', 'hasBeliefEvents', 'hasDrainableProjectionJob', 'hasNotifierCoverage', 'hasPersistenceTable', 'hasUnsealedPages', 'insertBeliefEvents', 'insertFactWithdrawal', 'insertHoldingPagePurges', 'insertPurgeEffects', 'isDeferredReplacementHeld', 'listAmendmentsNotApplied', 'listBeliefEventsForPurgeProbe', 'listClaimPendingSourceIds', 'listCorePageRows', 'listDerivedRows', 'listFactContextsForPurgeProbe', 'listHeldFenceCells', 'listLiveChunksByIds', 'listLiveTakesByIds', 'listManagedRootBindings', 'listNearestFactsForPurge', 'listPageChangeReasons', 'listPageGitEffectsForStrip', 'listPageProseHits', 'listPageRefsByIds', 'listPageSourcePathsForPurge', 'listPageTrustTiersByKey', 'listPurgeStreamSlugs', 'listPurgedPageRevisions', 'listPurgedTakeRows', 'listRequestsHoldingStagings', 'listRequestsRecordingReasons', 'listSegmentedPageBodies', 'listSegmentedVersionBodies', 'listSegmentedVersionsForPurge', 'listStaleChunkVectors', 'listTrustScanRows', 'listValidTimeIdentities', 'listVisibleBeliefLifetimes', 'lockLivePagesByKey', 'markNeedsRederive', 'pageAwaitsRederive', 'pickValidTimeEdition', 'publicationJournalStore', 'purgeCalibrationProfilesByWave', 'queuePageProjectionJob', 'readAccessMembers', 'readAdmissionRate', 'readBeliefFactsById', 'readBeliefHistoryRows', 'readCapacityForecastInputs', 'readChunkKeepState', 'readChunkRowsFingerprint', 'readCursorEdition', 'readDeletePageRequest', 'readFenceOverlayRows', 'readJournalLimitRows', 'readLinkContextMatches', 'readLinkContextOriginPages', 'readLiveStoredBody', 'readNotifierStatusRows', 'readOpenBeliefLifetimes', 'readOwnerHostBinding', 'readPageOrigin', 'readPageVersionEdition', 'readProjectionHead', 'readPurgeReceiptSourcePath', 'readRowTrustRows', 'readSourcePurgeEpoch', 'readSourcePurgeFlags', 'readStoredConfigValue', 'readTrustScanCeilings', 'readTrustScanCursor', 'readWorktreeManifest', 'readWriteRequestsByRequestIds', 'rearmLinksEffects', 'redactVersionChangeReasons', 'releaseDeferredReplacementClaim', 'releaseUnpublishedClaim', 'renewDeferredReplacementClaim', 'sealImportedPage', 'setProjectionChunkerVersion', 'setPurgeVersionBody', 'setWriteContext', 'softDeleteDerivedPages', 'storeSegmentDerivationsIfLive', 'upsertPageWriteGateReceipt', 'vacuumPurgedTables', 'writeTrustScanCursor',
  // Part 6 typed engine members.
  'probePageTypes', 'readLongPageSizes', 'listMalformedReaderPages', 'listUnknownReaders', 'listRecentReaderNarrowings',
  'listGuestSourceRows', 'listCheckoutRoots', 'listPendingRoster', 'countDefaultSourceFiles', 'listAdoptedSkillPackSourceIds', 'countSharedSourcePaths', 'countAccessReaderDrift',
  'listTrustClaimTargets', 'listPageAccessKeys', 'moveTwinRelationships', 'insertVolunteerEvents', 'readVolunteerUsage',
  'deleteVolunteerEventsOlderThan', 'listStaleSyncSourceIds', 'readSoleSourceId', 'lockAllSourceRows', 'readSourceChunkerVersion',
  'setSourceChunkerVersion', 'writeSourceUpstreamObservation', 'hasOAuthBoundSourceColumn', 'listDanglingOAuthClients',
  'listAttendedOriginSlugs', 'listLinkPageMetadata', 'listLinkPageMetadataForSlugs', 'linkRelationshipKeysForPages', 'staleLinkRelationshipKeys', 'removeManualLinkTransitions',
  'edgeValidityCounts', 'listPageStatusByRef', 'readPageReferenceDate', 'replaceSearchVectorTriggerFunction',
  'backfillSearchVectors', 'ensureFactsKeywordIndex', 'logChatUsage', 'countOffGridTakeWeights', 'listTakeRowsForPage',
  'listHeldFenceTakeRows', 'readTakeRowTrust', 'listCatalogForeignKeys', 'countZeroWeightWithTakes', 'readDoctorSources',
  // Graduation's schema reads (cut 5.1h listCatalogRelations, cut 6.7 readCatalogSchemaVersion; engine-members/part6a.ts;
  // parity in engine-parity/doctor-callers-typed.test.ts).
  'listCatalogRelations', 'readCatalogSchemaVersion',
  'recordHeldGenerationRow', 'renameSource', 'advanceSourceCommit', 'writeLinkRelationshipState', 'writeManualLinkTransitions',
  // The derived generation ledger members of generations/publish.ts, managed.ts and ledger-scrub.ts (part 8.1; parity in
  // engine-parity/generation-ledger-members.test.ts).
  'activateGenerationRows', 'heldGenerationRowsForInput', 'listHeldGenerationInputRows', 'readHeldGenerationContext', 'liveGenerationForOperation', 'countGenerationAttempt',
  'clearGenerationAttempts', 'readGenerationValve', 'bumpGenerationValve', 'scrubGenerationPageRows', 'scrubGenerationTextRows',
  'recordGenerationActivation', 'markGenerationActivated', 'readGenerationActivationState', 'settleGenerationMember',
  'listPendingGenerationMembers', 'listGenerationOrphanCandidates', 'listGenerationSourceIncarnations',
  // Cut 8.1 extraction members (parity in engine-parity/page-extraction-state.test.ts, extract-bookkeeping.test.ts,
  // entity-reads.test.ts, cli-reads-import.test.ts, cli-reads-ops.test.ts, attendance-pages.test.ts, doctor-search.test.ts).
  'readPageExtractionWatermark', 'commitPageExtraction', 'readPageExtractionReceipt', 'clearPageExtractionState', 'writePageExtractionReceipt',
  'readExtractReceiptSlot', 'readExtractReceiptSeal', 'upsertExtractRollupDay', 'readExtractionLagCounts', 'readOntologyRival',
  'filterPagesAtRevision', 'listAttendanceMatches', 'listExtractionPendingPages', 'readExtractKindRollup7d', 'countAtomExtractionBacklog',
  'readChatUsage',
  // Own-33 typed caller replacements, installed through the composed SQL-engine facade.
  // Their exact master SQL/binds are pinned by part7-facts-master-sql-pin and
  // part7-repair33-master-sql; parity coverage is in part7-facts21 and part7-repair33.
  'clearConversationPageFacts', 'deleteConversationOutcomeRows', 'expireAndDetachFact', 'expireFactInPlace', 'expireFactsByIds',
  'factsOrAliasesMayMatch', 'readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch', 'installFactEmbeddings',
  'linkConversationFact', 'lockPageById', 'maxConversationRowNum', 'moveConversationSourceWindows',
  'narrowConversationExpiredCopies', 'placeRelinkedFact', 'scanUnfencedFactRows', 'setFactSupersededBy',
  'stampConversationSourceWindows', 'updateFenceFactCells', 'adoptFactIntoFence', 'clearFenceHoldRows',
  'moveKeptFactRows', 'setRowTrustTier', 'replayPagePurges', 'restoreArchivedSource',
  'writeReasonPurgeTombstones', 'expireCapturedFacts', 'insertImpactLogRow', 'reattributeSessionFacts',
  'rehomeEntityFacts', 'replaceOpCheckpointAtVersion', 'restoreOntologyFact', 'retireSessionTakes',
  'deriveAccessReaders', 'rewriteTimelineRow',
  // Exact-21 typed caller replacements (7a's second half): the manifest members with no contract.
  // Their exact master SQL/binds are pinned by part7-exact21-master-sql-pin; parity
  // coverage is in part7-exact21 (per cut) plus the caller byte capture tests.
  'settleFactsReconcile', 'lockReconcileRevision', 'selectFactsReconcileDrain',
  'expireFactsOfGonePages', 'heldEntityPageDeleted', 'heldTargetPageLive', 'heldMoveDue',
  'lockSourceShared', 'lockAgentWritebackSetting',
  'linkSupersededFact', 'expireFactsByWithdrawal', 'setPurgeEffectData', 'lockApprovedFacts', 'expireApprovedFacts', 'replaceVersionChangeReasons',
  'supersedeDuplicateFacts', 'linkStruckDuplicateFacts', 'restoreExtractorFact', 'moveFactClaimDates',
  'detachFenceRowFacts', 'setTakeSupersededBy',
  // First-day fact bindings (7.2 owner-identity privacy and the reads a remember, a retire, a forget and the
  // write gate use): contracts in engine-members/facts-statements.ts and persistence.ts, SQL in
  // engine-sql/facts-trust.ts and version-prune.ts, Rust adapters in store-members/facts-remember.ts,
  // facts-write-path.ts, facts-trust.ts, facts-trust-reads.ts and versions.ts.
  'readClaimWithdrawal', 'listLexicalContestCandidates', 'listRestatedPrivateCopies',
  'readPendingWriteReceipt', 'listFactsToRetireFromPage',
  'readMemberPageWithdrawal', 'readFactVisibility', 'readReplacementTarget', 'readFactForForget',
  'pruneHoldingPageVersions', 'countPageVersionRows',
  // decideSingleFact's exact match and candidate fence reads (engine-sql/facts-purge.ts; Rust adapters in
  // store-members/facts-purge.ts and facts-trust-reads.ts).
  'findActiveSingleFact', 'listSingleFactMetadata',
  // remember's linking read (engine-sql/facts-purge.ts; Rust adapter in store-members/facts-purge.ts).
  'findActiveUnlinkedFactCopy',
  // remember's supersede write (engine-sql/facts-trust.ts; Rust adapter in store-members/facts-remember.ts).
  'retireSupersededFact',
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
  // Facade extraction copies this private accessor descriptor onto the engine prototype; it is not part of BrainEngine.
  'rawTransaction',
  // The member layer's private executors: the raw read the CLI reads run through, and the unscoped CLI-reads executor.
  'rawRead',
  // The raw read the entity reads run through (no statement bound): readIgnoredPrivacyLabelPages, readLivePageFrontmatter.
  'untimedRead',
  'cliReads',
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
  // Hybrid search reads: the unscoped engine-sql executor the search-read methods run through.
  'searchRead',
  // Alias fan-out reads: the unscoped engine-sql executor the alias read methods run through.
  'aliasFanoutRead',
  // Engine graduation: PGLite close/open that keeps the kernel lock across the custody window.
  'closeRetainingLock',
  'connectWithHeldLock',
  // #9227: whether this engine holds the datastore lock; the PGLite abandoned-claim release rests on it.
  'holdsDatastoreLock',
  // The unscoped engine-sql executors the timeline reads and the write-side reads run through.
  'timelineRead', 'writeMiscReads',
  'chunkRead', 'linkRead',
  // Private executor accessor supplied by the installed Part 7 facts facade.
  'part7FactsSql',
  'factsPurgeRaw',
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
 *   - chronicleStore and readChronicleBackfillBatch left the list when other
 *     tests in test/ began calling them. Their PGLite smokes stay below,
 *     unchanged, as ex-UNCALLED shape pins.
 *   - upsertChronicleRow left the list when the C1 carry parity suite
 *     (test/engine-parity/c1-carry-reads.test.ts) began calling it on every
 *     engine arm. Its PGLite smoke stays below as an ex-UNCALLED shape pin;
 *     the readChronicleRow smoke writes the same row first, so it does not
 *     depend on the pin's order.
 */
const UNCALLED: readonly string[] = [
  'readSyncConversionRows',
  // The chronicle typed surface (engine-sql/chronicle-{reads,executor,ledger}.ts): the callers move one at a time,
  // so until then the members are held with a smoke each (the pins and parity suites land with their caller moves).
  'readChronicleRow', 'hasPendingAutoChronicleRow', 'countRecentChronicleReservations',
  'reserveChronicleJudgeSlot', 'pruneChronicleReservations', 'insertConfigIfAbsent', 'readPageTruthLead',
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
/** A decision row keyed like the ledger's (chronicle_page_state's primary key); true when written. */
const upsertSmokeChronicleRow = () => engine.upsertChronicleRow({
  sourceId: 'default', pageId: fundAPageId, contentHash: 'surface-smoke-upsert', extractorVersion: 2,
  slug: 'wiki/vc/fund-a', state: 'skipped', reason: 'too_short', trigger: 'auto', principalKind: null,
  principalId: null, requestId: null, noExtract: false, nextAttemptAt: null,
});

const EX_UNCALLED_SHAPE_PINS: Record<string, () => Promise<void>> = {
  upsertChronicleRow: async () => {
    expect(await upsertSmokeChronicleRow()).toBe(true);
  },
  chronicleStore: async () => {
    // The executor store answers an unknown campaign with the aggregate's zero row.
    expect(await (await engine.chronicleStore()).campaignSpentUsd('surface-smoke-campaign')).toEqual({ usd: 0 });
  },
  readChronicleBackfillBatch: async () => {
    const rows = await engine.readChronicleBackfillBatch({ types: ['note'], slugPatterns: [], extractorVersion: 2, afterId: 0 });
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(typeof r.slug).toBe('string');
      expect(typeof r.done).toBe('boolean');
    }
  },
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
  readSyncConversionRows: async () => {
    // The store’s typed read short-circuits empty source sets; this pins the facade-installed method without inventing a database row.
    expect(await engine.readSyncConversionRows([])).toEqual([]);
  },
  readChronicleRow: async () => {
    expect(await upsertSmokeChronicleRow()).toBe(true);
    const row = await engine.readChronicleRow({ sourceId: 'default', pageId: fundAPageId, contentHash: 'surface-smoke-upsert', extractorVersion: 2 });
    expect(row?.state).toBe('skipped');
    expect(row?.reason).toBe('too_short');
  },
  hasPendingAutoChronicleRow: async () => {
    // The smoke's row is skipped, so no automatic extraction of the page is pending.
    expect(await engine.hasPendingAutoChronicleRow('default', fundAPageId, 2)).toBe(false);
  },
  countRecentChronicleReservations: async () => {
    expect(await engine.countRecentChronicleReservations()).toBeGreaterThanOrEqual(0);
  },
  reserveChronicleJudgeSlot: async () => {
    // A fresh page key takes a slot under a generous limit.
    expect(await engine.reserveChronicleJudgeSlot(99, { sourceId: 'default', pageId: fundAPageId, contentHash: 'surface-smoke-reserve' })).toBe(true);
  },
  pruneChronicleReservations: async () => {
    await engine.pruneChronicleReservations();
  },
  insertConfigIfAbsent: async () => {
    await engine.insertConfigIfAbsent('chronicle.surface-smoke', 'v1');
    // An existing value stays.
    await engine.insertConfigIfAbsent('chronicle.surface-smoke', 'v2');
    expect(await engine.getConfig('chronicle.surface-smoke')).toBe('v1');
  },
  readPageTruthLead: async () => {
    // An inline-body page has no truth_lead (that column stages a segmented page's body prefix).
    expect(await engine.readPageTruthLead(fundAPageId)).toBeNull();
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
