/**
 * BrainEngine parity coverage list generator.
 *
 *   bun test/engine-parity/coverage.ts           # print the list
 *   bun test/engine-parity/coverage.ts --write   # refresh test/engine-parity/coverage.tsv
 *
 * Reads the BrainEngine interface (src/core/engine.ts) with the TypeScript
 * compiler API, reads every `parityTest(name, { methods: [...] }, ...)` call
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
import { dirname, join, relative, resolve } from 'node:path';
import { PARITY_ARMS, armHas, missingCapability, type EngineCapability, type ParityArmName } from './arm-capabilities.ts';
import { rustRefusal } from './rust-arm.ts';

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
  // part7b-71a
  part7b_71a_conversation: [
    'countActiveConversationFacts', 'countConversationFactsOutsideWindows', 'countConversationPagesToExtract',
    'countConversationWindowFacts', 'countEmbeddedFactsAmong', 'countPageConversationFacts', 'findOntologyTwin', 'findSameClaimFenceRow',
    'findSpentConversationRequest', 'listClearedRelinkedFacts', 'listConversationBatchRequests', 'listConversationRelinkPages',
    'listEntityHintPages', 'listHeldFactSlots', 'listMergedEntityAliases', 'listPurgeTombstoneMatches', 'listUnbackedConversationRows',
    'listUnlinkedConversationRows', 'readConversationSlotValueHash', 'readPrincipalCounters', 'readRelinkSource',
    'readStoredConversationEntry', 'readNewestConversationFactId', 'readReextractOutcomeRow', 'readFactContext',
    'factRelinkAttemptsTableExists', 'upsertFactRelinkAttempt', 'listFactRelinkOutcomes', 'deleteFactRelinkMemos',
  ],
  // part7b-71b
  part7b_71b_embed: ['listOversizedStaleFacts', 'lockFactEmbeddingConfig'],
  part7b_71b_closure: ['listExistingPageFacts', 'listPageDateFields', 'listSlugHolderSourceIds', 'listAdmittedPageDateFields', 'listReadableEntityPages'],
  part7b_71b: ['countClaimConflictPairs', 'countLegacyFactsPending', 'findBulkFactDays', 'listAllUnarchivedSourceIds', 'listClaimConflictPairs', 'listContestedProposalPairs', 'listDeletedPageSlugsWithActiveFacts', 'listExpirableFactIdsOfDeletedPage', 'listFactHoldingRefs', 'listFactSourcePages', 'listFactsReconcileBacklog', 'listFenceRowGroups', 'listFenceRowSupersession', 'listFencedFactsOfMissingPages', 'listFreshExtractionOutcomes', 'listHeldFactRows', 'listHeldMoveRows', 'listHeldWideningFactIds', 'listOntologyObservationSlugs', 'listReadablePageSlugs', 'listStruckHeldRows', 'listTypedClaimFactsAtPages', 'listUnarchivedSourceRows', 'readDeletedPageBody', 'readFactWrittenDates', 'readFenceRowNumHint', 'readFenceRowOccupant', 'readHeldAccessState', 'readHeldConfigValue', 'readHeldPageLocation', 'readHeldRowVisibility', 'readHeldVersionsEdited', 'readLiveFactEntityPage'],
  // part7b-72
  part7b_72: ['countRelinkCandidates', 'countSegmentedFencePages', 'countSegmentedVersionsOfPage', 'countUnfencedFactGroups', 'hasActiveFactText', 'hasBodylessPageVersion', 'hasTakeClaim', 'listCaptureDuplicateCandidates', 'listFactsFromQuotedPages', 'listFenceFactRowNums', 'listFenceRowClaims', 'listFenceVersionBodies', 'listHeldFenceFactRows', 'listHeldHomeRows', 'listInlineVersionTexts', 'listLiveEntityPages', 'listLivePersonTitles', 'listOrphanedFenceHoldRows', 'listOrphanedFenceRows', 'listPageAliasNames', 'listPageStates', 'listRecordedFenceItemKeys', 'listRelinkCandidateRows', 'listRetiredFenceItems', 'listTakeRowNums', 'listUnfencedFactRows', 'readFactCacheWatermark', 'readFactEntitySlugById', 'readFactTrustTier', 'readFenceHoldFiles', 'readFenceOriginGone', 'readLiveFactRowTier', 'readPageKind', 'readPageVersion', 'readProposalTargetRevision', 'readReviewAcceptedMark', 'readRowTrustTier', 'readSupersessionReplacement', 'readTakeRowTierByClaim', 'readTrustGeneration', 'readWithdrawalAnchor'],
  // part7b-7375
  part7b_7375_repair: ['readRepairCursor', 'writeRepairCursor', 'deleteRepairCursor', 'readJournalCounterTotals', 'listRequestStates', 'listFactExtractionRequests', 'readLivePageIdText', 'readFactsAbsorbRun', 'listLostCallerWrites', 'countCompactedCallerRefusals', 'listCommittedSlugSpans', 'listCommittedDigestSpans', 'listRequestStatesByIds', 'readLivePageRevisionText', 'readWriteRequestRowByRequestId', 'listLaterRequestCounts', 'readPageUpdatedAfter', 'listSupersedingRequests', 'listAdmittedRequestIds', 'readPlannerNestLoop', 'disablePlannerNestLoop', 'restorePlannerNestLoop', 'listProvenAttributionBatch', 'fillProvenAttribution', 'readReplayedPage', 'setWriteSources', 'listFactsByFingerprint', 'listTakesByFingerprint', 'listPagesBySlugsOrIds', 'readKnownFactBeliefKey', 'hasPurgeTombstoneForRequest', 'hasCoverageBeliefEvent', 'listRestoreCoverageEvents', 'listFactPurgeTombstones', 'listTakePurgeTombstones', 'listPagePurgeTombstones', 'listAllSourceIncarnations'],
  part7b_7375_purge: ['listWithdrawalSlugs', 'countPurgedPageFacts', 'listPurgedPageFactCandidates', 'listVersionsByChangeReason', 'readPurgeReplaySchema', 'listActivePositionedFactIds', 'listExpiredArchivedSources', 'listUnverifiedArchivedSourceIds', 'listSourceOAuthClients', 'readSourceDeleteImpact', 'listFileTombstones'],
  part7b_7375_page_scans: ['countLiveFileBackedPages', 'listOriginTwinGroups', 'listSourceIncarnations', 'listLegacyOriginPairs', 'countSegmentedOriginPages', 'listSegmentedSourcePageSlugs', 'countUnfilledAttribution', 'listProvenAttributionTargets', 'listFailedWriteRequests', 'listAccessReaderDrift'],
  part7b_7375_fence_scans: ['listContactRowPages', 'listSplitFactsPages', 'listAtomFenceCandidates', 'listPageTruths', 'listConnectorFencePages', 'listDateBulletPages', 'listMaterializedMarkerPages', 'listTimelineMarkupRows'],
  part7b_7375_takes_versions: ['listAcceptedTakeRemovals', 'listTakePointers', 'listTakeSupersedeReceipts', 'listTakeSupersessionCandidates', 'readTakeRowTier', 'readArchivedVersionBody', 'readVersionContent', 'readConfigForUpdate', 'readContentReceiptBinding'],
  // part7b-74
  // part7b-74-a1
  part7b_74_a1: ['listAgentSessionTakeCandidates', 'listCapturedFactsForClassification', 'listExpiredFactIds', 'listFenceRewriteRows', 'listInactiveTakeIds', 'listOtherAttributedFactIds', 'listSessionFactTwins', 'listSessionFactsForClassification', 'listSettledSessionFacts', 'readEntityRehomeState', 'listPagelessEntityFacts', 'readRepairBrainId'],
  // part7b-74-a2
  part7b_74_a2: ['listDuplicateFactRows', 'listExtractorFactsForClassification', 'listFactsOnValidDay', 'listUnwithdrawnFacts', 'listOntologyFactCandidates', 'readLivePageByPath', 'hasDatabaseOnlyClaim', 'readSourceCloneRow', 'listLiveDuplicateRows', 'listCommittedRestorePages', 'readFactRestorePage'],
  // part7b-74-b
  part7b_74_b: ['countLabelFacts', 'expireFactWithNote', 'expirePageFactsBySource', 'hasActiveAuditMarker', 'listLabelFactCandidates', 'listSegmentedLabelPages', 'listUnexpiredFactIds', 'readMaxFactRowNum', 'lockFactRows', 'listProjectedFenceRows', 'listRedactedFactCandidates', 'restoreRedactedFactTexts'],
  // part7b-74-c1
  part7b_74_c1_repair_reads: ['readGenerationItemsByIds', 'listUnmatchedGenerationRows', 'listRestorableGenerationRows', 'readHeldGenerationProposal', 'readLastFinishedJobAt', 'readOldestSyncHoldAt'],
  // part7b-74-c2
  part7b_74_c2: ['readRepairBusyRows', 'readReindexSpendInputs', 'listFactRowsByIds'],
  // part8-82
  embedding_catalog_p8_82: ['readEmbeddingColumnTypmod', 'readEmbeddingSignatureCensus', 'countUnembeddedLiveFacts', 'countSynopsisTierPages', 'countEmbedSkipNullChunks', 'readFalseStampedChunkCounts', 'hasChunkImageVectors'],
  embed_stale_work_p8_82: ['hasEmbeddingSignatureDrift', 'listUnembeddedChunkIndexes', 'sumEmbedBackfillChars', 'readPageProvenanceComplete'],
  keyword_p8_82: ['filterPageIdsByFrontmatter'],
  doctor_budget_p8_82: ['listBudgetLimitedRows', 'readBudgetHoldAge'],
  pages_p8_82: ['readAdmittedPageRefs', 'readPageSynopses', 'readSeedTitleSlugs', 'listPageIdSlugs'],
  facts_p8_82: ['getFactsByIds', 'findLiveFactsByText'],
  eval_harness_reads_p8_82: ['hasTable', 'hasColumn', 'listTextBearingColumns', 'scanTextColumns'],
  persistence_pause_p8_82: ['pauseManagedPersistence', 'restoreManagedPersistence', 'withManagedPersistencePaused'],
  // part8-83
  chunks_p8_83: ['listQualifiedSymbolNames', 'listSupportedChunkIds', 'listSymbolLanguages'],
  doctor_pages_p8_83: ['probeSlugSources'],
  doctor_search_p8_83: ['listPageTypePairs'],
  entity_identities_p8_83: ['readCanonicalTwin'],
  entity_reads_p8_83: ['readImageSealProbe', 'readTextMentionPages'],
  facts_cycle_p8_83: ['listFactsForPage'],
  facts_purge_p8_83: ['insertReasonPurgeTombstones'],
  facts_repair_p8_83: ['listOpenTwinRows'],
  link_reads_p8_83: ['countDatedMeetingPages', 'countEntityPages', 'entityFeatureCoverage'],
  pages_p8_83: ['advanceSourcePurgeEpoch', 'listEmailAliasPages', 'listSourcePathPages', 'listSourcePathRows', 'readFirstSourceId', 'readMeetingPage', 'readPlainSyncSource', 'readSourcesNotReadable', 'writeConnectorDbCursor', 'writeSourceSyncHeartbeat'],
  persistence_journal_p8_83: ['readHeadBlockerRows', 'readRecoveringHeadRow'],
  raw_files_p8_83: ['claimFilePage', 'countFilesRegisteredElsewhere', 'countUnreadableFilesAt', 'hasFileWithHash', 'listFileRowsForVerify', 'listReadableFilePaths', 'listReadableFileRows', 'readFileOwner', 'readPageIdInSource', 'readReadableFileForUrl', 'readReadableFileForVerify', 'readReadablePageId', 'readSourceLocalPathForVerify', 'registerFileRow', 'sourceIdExists', 'upsertCliFileRow', 'upsertOpFileRow', 'upsertRawFileRow', 'upsertSyncFileRow'],
  repair_bookkeeping_p8_83: ['listAliasTargets', 'listOwnedContentRows'],
  segmented_body_p8_83: ['readRetiredChunkVectors'],
  takes_p8_83: ['countTakes'],
  write_misc_p8_83: ['countGitGapFactsOnPages', 'countGitGapLivePages', 'countGitGapTimelineOnPages', 'countGitGapUnreadFacts', 'listGitGapNewestPages', 'markTransactionReadOnly', 'readGitGapPageBatch', 'readGitGapSourceRow', 'readGitGapSourceRows', 'writeOpCheckpointRecord'],
  // part8-84
  chunks_p8_84: ['listSymbolChunkIds', 'listWalkChunkRows'],
  facts_p8_84: ['hasFactWithdrawalForSubject'],
  health_p8_84: ['countChunksBySource', 'countLivePagesBySource', 'readEmbedBacklogRows'],
  minion_queue_p8_84: ['countJobsByStatus', 'readEmbedBackfillBySource', 'readLastSyncJob', 'readSourceJobCounts'],
  pages_p8_84: ['detachPageOrigin', 'listLiveOriginPages', 'listLiveSlugOrigins', 'listPathTwinSlugs', 'listRepairScanPages', 'readFirstLiveSlugAtPath', 'readRenameIdentityRows'],
  persistence_journal_p8_84: ['readFirstDue'],
  // part7b-74-d
  part7b_74_d: ['listSegmentedPageSlugs', 'listLivePageIdsBySlugs', 'listLiveSlugSources', 'listRetainedVersionBodies', 'readPageSourcePath', 'readPageInlineBody', 'restoreUnwithdrawnFact', 'deleteOrphanedFenceHoldRow'],
  // part7b-76
  part7b_76_journal: ['readTakeClaim', 'listTakeHorizons', 'listHorizonScanRows', 'readForecastPredictions', 'readPredictionLedgerEvents', 'readLatestTakeGrades', 'readDreamDeferralReceipt', 'listLaterPersistenceRequests', 'listCommittedOutputRequests', 'upsertTakeHorizon', 'deleteTakeHorizon'],
  c1a_page_delivery: ['readWindowChunk', 'countPageChunks', 'readStoredSlugSpellings', 'readRetirementHop', 'probeTargetRows', 'resolveFrozenHits'],
  c1a_readiness: ['countEmbeddingHeldPages', 'countPendingProjectionPages', 'projectionRebuildProgress', 'readProjectionReadinessGeneration', 'readProjectionReadiness'],
  dream_config_direct: ["readDreamJobStatus", "ensureDreamMapConfigRow", "lockDreamMapConfigRow", "writeDreamMapConfigRow"],
  chunk_input_hashes: ['readChunkInputHashes', 'clearChunkEmbeddingsByIds', 'writeChunkInputHashes'],
  dream_cycle_reads: ['listDreamAtomPages', 'listSynthesisPageBodies'],
  mention_reads: ['readExplainPage', 'readExplainScanPage', 'countMentionLinksTo', 'readPageNameText', 'listFrontmatterAliasNorms', 'listRejectedDeclarationPages', 'readPageRevisionForShare'],
  wake_forget_direct: ["openWakeWatch", "hasWakeTermsAcceptance", "recordWakeTermsAcceptance", "forgetWakeMember", "forgetWakeCredential"],
  access_credentials_direct: ["insertAccessToken", "revokeAccessTokensNamed", "revokeAccessToken", "insertOauthClientGrant", "readOauthAccessTokenRows", "readActiveAccessTokenByHash", "deleteExpiredOauthCredentials", "readOauthCodeChallenge", "readAccessTokenReceiptGrant"],
  retention_purge_direct: ["upsertDerivedOriginPark", "recordOwedPurgeRows", "listOwedPurgeRecords", "pruneOwedPurgeRecords", "pruneOriginParkRecords", "prunePurgeParkRecords", "recordPurgeFailureRecord", "markPurgeParksInactive", "listReleasedPurgeOrigins", "listRederiveHeldConceptIds", "listExpiredPageIds"],
  page_purge_sweep_direct: ["deletePurgedPageGateReceipts", "deletePurgedPageFiles", "listPageTimelineReceipts", "listPageSegmentShas", "countPageManifestRows", "deletePageStagings", "sweepPageTextsForClaims"],
  page_purge_reads_direct: ["listPurgeClaimFacts", "listPurgeClaimTakes", "listPurgeSegmentClaims", "listQueuedPagePurges", "listPageLinkStreams", "insertPageFactPurges", "listPageVersionBodiesForPurge", "readPurgePageBody", "listPageMirrorFacts", "listPageMirrorTakeHashes", "countPageCascadeRows", "listPageVersionSourcePaths", "deletePurgedPageFacts"],
  handover_counts_direct: ["listHandoverPrefixPages", "countMemberPage", "countMemberPageFacts", "countMemberBoundCredentials", "readLastUndoneHandoverId", "readHandoverRow"],
  client_mutations_direct: ["insertOauthClient", "patchOauthClient", "deleteOAuthClient", "readOauthClientColumns"],
  credential_bindings_direct: ["listAccessMemberLinks", "listAudienceAccessMembers", "readCredentialBindingForUpdate", "writeCredentialBinding", "writeCredentialReadsUnscoped"],
  segmented_page_mutations_direct: ["restorePageUpdatedAt", "restorePageDeletedAt", "splitManifestGeneration", "setSegmentedVersionHash", "setMaterializingRevision", "installSegmentedVectors"],
  segmented_page_reads_direct: ["readSegmentedLivePage", "readSegmentedRechunkPage", "readSegmentedRewritePage", "hasLiveSegmentedPage", "countSegmentedEmbedRows", "listSegmentedStaleRows", "readSegmentChunkInputHashes", "listLiveEmbedSegments", "listSegmentChunkRows"],
  catalog_hold_triple_direct: ["readSharedSkillCatalogIdentity", "deleteOriginHoldRows", "deletePurgedPageHolds"],
  access_member_mutations_direct: ["setAccessMemberDisabled", "setAccessMemberEmail", "setAccessMemberKind", "tombstoneAccessMember", "addAccessGroupMembers", "removeAccessGroupMembers", "deleteAccessGroup"],
  client_name_lock_direct: ['lockOauthClientName'],
  nearest_fact_rows_direct: ['listNearestFacts'],
  call_off_cues_direct: ['listCallOffCueFacts'],
  pooled_fact_rows_direct: ['listPooledFactRows'],
  fact_pool_pairs_direct: ['readFactsEmbeddingColumn', 'listPoolEntityPairs', 'listPoolUnbackedKeys'],
  wake_due_direct: ['listDueWakeWatches'],
  stale_origin_release_direct: ['releaseStaleOriginParkHolds'],
  origin_purge_scan_direct: ['listPurgeOrigins'],
  shared_serving_epoch_direct: ['readSharedSkillServingEpoch'],
  shared_skill_members: ['listSharedSkillEnrollableSources', 'listSharedSkillCatalogHeads', 'lockSharedSkillBrainId', 'readSharedSkillMember', 'countSharedSkillMembers', 'listSharedMemberMigrationRows', 'enrollSharedSkillMember', 'rebindSharedSkillMember', 'leaveSharedSkillMember', 'issueSharedSkillDeliveryBatch', 'readSharedSkillDeliveryBatch', 'acknowledgeSharedSkillDeliveryBatch', 'readSharedSkillRevision'],
  shared_skill_member_grants_direct: ['readLocalWriterMemberGrant', 'readOAuthClientMemberGrant', 'expireAllOauthCredentials'],
  derivation_edges_write_direct: ['recordDerivationEdges'],
  untiled_scan_direct: ['listUntiledSegmentedPages'],
  chat_census_direct: ['readChatCensusRows'],
  mcp_log_direct: ['logMcpRequest'],
  wake_watch_state_direct: ['endWakeWatches', 'claimWakeWatch', 'settleWakeWatch'],
  wake_forgets_direct: ['queueWakeForget', 'claimWakeForgets', 'settleWakeForget'],
  source_checkpoint_reads_direct: ['listSourceIds', 'readOpCheckpointDoc'],
  timeline_stored_direct: ['listStoredTimelineRows', 'insertCanonicalTimelineRows'],
  guarded_take_reads_direct: ['listHeldRows', 'listGuardedTakeRows'],
  take_resolution_writes_direct: ['clearChangedTakeResolutions', 'writeFenceTakeResolutions'],
  fence_position_writes_direct: ['detachFenceFactRows', 'moveGuardedFenceRows'],
  fence_fact_writes_direct: ['expireFenceFacts', 'refreshFenceFactFields'],
  fence_trust_reads_direct: ['listOccupiedFenceRowNums', 'listTrustedPrivateCopies', 'readLiveFenceFactAt', 'listFactsAboveWriter'],
  fence_projection_reads_direct: ['listPageFenceFactCells', 'hasPositionedPageFacts', 'hasFenceAbsentHold', 'listPageTakeRowNums'],
  client_source_reads_direct: ['readLiveOauthClients', 'readSourceAttestState'],
  token_grant_writes_direct: ['convertLegacyAccessTokenGrant', 'writeAccessTokenGrant', 'writeAccessTokenPrivateGrant'],
  token_lock_touch_direct: ['lockActiveAccessTokens', 'lockLegacyAccessTokens', 'touchAccessTokenLastUsed'],
  token_live_grants_direct: ['accessTokenLive', 'readActiveAccessTokenGrant', 'setAccessTokenReadSharedRevision'],
  c1_privacy_bindings: ['readLiveAccessTokenScope', 'readLabelGuardTiers'],
  c1_count_bindings: ['countBrainLivePages'],
  c1_carry_fence_row_trust: ['listFenceRowTrust'],
  c1_carry_entity_card_rows: ['readEntityCardRows'],
  c1_carry_entity_card_reads: ['countInboundLinks', 'readEntityInboundEdges', 'countWorldFacts'],
  c1_carry_name_variants: ['listNameVariantCandidates', 'listVisibleNameVariantCandidates', 'listNameVariantCardCandidates', 'readVisibleVariantPages'],
  c1_carry_mention_coverage: ['readMentionIndexStatus', 'countLivePagesInSource', 'countMentionDueSince', 'recountMentionIndexStatus', 'countPagesDueForMentions', 'countPagesDueForMentionsAt', 'writeMentionIndexStatus'],
  // sweep_reads: the maintenance sweep's page reads and its links pass's page refs (engine-sql/sweep-reads.ts)
  sweep_reads: ['listFactsFencePages', 'listSweepStalePages', 'listSweepDeferredPages', 'listPageRefsForSlugs'],
  client_lifetime_direct: ['oauthClientLive', 'setOauthClientTokenTtl', 'readTokenLifetimeClampedClients'],
  access_policy_mutations_direct: ['applyAccessRuleChanges', 'restampAccessWindow', 'finishAccessRestamp', 'replaceAccessInvalidCoverage'],
  access_policy_revisions_direct: ['insertAccessPolicyRevision', 'markAccessRevisionsApplied', 'approveAccessPolicyRevision'],
  access_policy_state_direct: ['writeAccessStoreConfig', 'ensureAccessPolicyState', 'lockAccessPolicy'],
  access_policy_reads_direct: ['listAccessRules', 'readAccessPolicyRevisions', 'listAccessCoverage', 'readAccessStateUnreadable', 'hasAccessPolicyState', 'readAccessPolicyMarks', 'listAppliedPolicyRevisions'],
  take_fence_direct: ['listTakeIdsLeavingFence','deleteTakesByIds'],
  page_metadata_direct: ['readPageChunkerVersion','readInlinePageRegions'],
  page_tier_reads_direct: ['readPageTierRef','readPageTierRows','pageHasFrontmatterKey'],
  access_setup_reads_direct: ['filterUnarchivedSourceIds','countPeopleFolderPages'],
  timeline_versions_direct: ['listTimelineVersionWitnesses','readTimelineVersionBody'],
  slug_purge_direct: ['deletePurgedSlugStoreRows','listPageSecretOccurrences','deletePurgedSlugHolds'],
  source_delete_direct: ['deleteSourceRecord'],
  grant_persist_direct: ['persistOauthClientGrant','readLatestCatalogProvenanceAudit'],
  token_rows_direct: ['listAccessTokenRows'],
  oauth_revokes_direct: ['deleteOauthClientCodes','deleteOauthClientTokens','deleteOauthTokenByHash'],
  issue_tokens_direct: ['issueOauthTokens'],
  saved_match_direct: ['matchSavedFacts'],
  uncomparable_facts_direct: ['countUncomparableFacts'],
  link_evidence_direct: ['readLinkRelationshipEvidence'],
  newest_facts_direct: ['readEntityNewestFacts'],
  fence_facts_direct: ['listFenceFactRows'],
  quoted_takes_direct: ['listQuotedTakeRows'],
  vectorless_chunks_direct: ['listVectorlessChunkIndexes'],
  member_token_direct: ['readAccessTokenMemberGrant'],
  receipt_client_direct: ['readOAuthClientReceiptGrant'],
  facts_backstop: ['hasPendingFactsExtraction', 'hasCompletedFactsExtraction'],
  wake_reads_direct: ['listWakeWatches','countPendingWakeForgets'],
  oauth_refresh_direct: ['readOauthRefreshTokenForUpdate','deleteOauthRefreshToken'],
  oauth_authorization_direct: ['oauthClientHoldsAuthorization'],
  timeline_history_direct: ['listTimelineHistoryPages'],
  oauth_client_state_direct: ['softDeleteOauthClient','setOauthClientReadSharedRevision'],
  oauth_client_reads_direct: ['listOauthClients','readOauthClientForUpdate'],
  connector_attempt_direct: ['recordConnectorSyncAttempt'],
  source_share_direct: ['readSourceArchivedForShare'],
  oauth_codes_direct: ['insertOauthCode','readOauthCodeForUpdate','deleteOauthCode'],
  unbound_tokens_direct: ['listUnboundTokenNames'],
  lexical_reads_direct: ['wordLexemes','matchHeadStems'],
  access_prefix_direct: ['listAccessPrefixSlugs'],
  origin_pages_direct: ['listPagesByOriginPath'],
  mcp_lifetime_direct: ['readMcpLifetimeUsage'],
  shared_sources_direct: ['readSharedSourceRows'],
  handover_reads_direct: ['listHandoverReaderPages','listMemberSourceRows'],
  access_groups_direct: ['readAccessGroups'],
  retained_sources_direct: ['readRetainedSources'],
  access_group_diagnostics_direct: ['listAccessMemberStatuses','listAccessGroupMemberships'],
  source_archive_direct: ['archiveSource','listArchivedSourceRows'],
  source_page_count_direct: ['countSourcePages'],
  fact_relevance_direct: ['listFactsForRelevance'],
  people_promotion_receipts: ['readPeoplePromotionReceipt', 'listPendingPeoplePromotions', 'insertPeoplePromotionReceipt', 'patchPeoplePromotionReceipt', 'acquirePeoplePromotionLease', 'releasePeoplePromotionLease'],
  fact_quoted_page_matches: ['listFactQuotedPageMatches'],
  purge_trust_proposals_direct: ['deletePurgedPageTrustProposals'],
  access_member_insert_direct: ['insertAccessMember'],
  rename_alias_direct: ['recordRenameAlias'],
  graduation_gate_direct: ['readGraduationGateRow'],
  access_store_config_direct: ['readAccessStoreConfig'],
  rekey_losers_direct: ['listRekeyLosers'],
  ontology_writes_direct: ['clearOntologySlots','repointSupersededToKept','deleteRekeyLosers'],
  sibling_reads_direct: ['findExactSlug','readIdentitySiblingCandidates','readSiblingGroupRows'],
  entity_resolver_reads: ['findExactBasenameCandidates', 'readLiveSlugs', 'readPrefixCandidates', 'readPrefixDirs', 'readPrefixTitleMatches', 'findFuzzyEntityCandidates'],
  entity_anchor_reads: ['listPagesTitledIn'],
  access_diagnostics_direct: ['isAccessStateUnreadable','listAccessMemberRows','readFeedbackStatus'],
  search_telemetry_direct: ['recordSearchTelemetry','readSearchStats'],
  retrieval_state: ['insertAccessReadLogRows','pruneAccessReadLogRows'],
  retrieval_feedback_direct: ['insertRetrievalEvents','readRetrievalEvent','applyRetrievalRatings'],
  oauth_token_count_direct: ['countOauthAccessTokens'],
  withdrawal_claim_direct: ['readFactWithdrawalClaim'],
  withdrawal_move_direct: ['moveFactWithdrawalSubject'],
  page_guards_direct: ['readPageHiddenFromCaller','readCallerPageAccess','readPageWorldVisible'],
  withdrawal_match_direct: ['isFactWithdrawn'],
  private_only_slugs_direct: ['readPrivateOnlySlugs'],
  derivation_sweep_direct: ['continueDerivationSweep'],
  wanted_pages_direct: ['listWantedPages'],
  relation_probe_direct: ['relationExists'],
  idle_probe_direct: ['probeIdleWork'],
  effect_claim_stamp_direct: ['stampEffectClaim'],
  effect_settle_direct: ['advanceEffectRow', 'retryEffectRow', 'retryBusyEffectRow', 'requeueEffectRow', 'parkEffectRow', 'selectClaimableEffect', 'readMirrorGateRows', 'hasRearmableTargets', 'listGatedMirrorRequests', 'listEffectRecoveries'],
  embedding_noop_settle: ['probeNoopEmbeddingSettle', 'lockNoopEmbeddingWindow', 'readNoopEmbeddingCandidates', 'settleNoopEmbeddingRows'],
  remember_fence_numbers: ['maxFenceRowNum', 'readStoredPageTier'],
  exact_scan_direct: ['scanExactBatch', 'readExactSnippetChunks', 'listExactRescanChunks'],
  git_hold_retry_direct: ['requestGitHoldRetry'],
  purge_takes_plan_direct: ['planFactPurgeTakes'],
  pack_presence_direct: ['hasSharedSkillPack'],
  chain_anchors_direct: ['resolveChainAnchorRows'],
  request_index_direct: ['readRequestIndexStates'],
  withdrawal_coverage_direct: ['hasCoveringFactWithdrawal'],
  source_write_row_direct: ['readSourceWriteRow'],
  unattributed_facts_direct: ['listUnattributedFacts'],
  fence_retire_direct: ['listFenceRetireCandidates'],
  derivation_claim_forms_direct: ['listDerivationClaimForms'],
  live_slug_sources_direct: ['listLiveSlugSourceIds'],
  setup_identity: ['readChunkVectorColumn', 'readEmbeddingIdentity', 'listEmbeddingStores', 'hasStoredVectors', 'readFreshContentDatabase', 'readContentSetupSource'],
  current_write_trust_direct: ['readCurrentWriteTrust'],
  fact_activity_direct: ['readFactActivity'],
  next_live_page_direct: ['nextLivePageAfter'],
  derivation_record_direct: ['readDerivationPurgeState', 'recordDerivationPurgeRow'],
  clock_timeout_direct: ['readDatabaseClock', 'setLocalStatementTimeout'],
  revival_guards_direct: ['hasSegmentStorage', 'listRevivalPages'],
  admission_setting_direct: ['readSyncAdmissionSettingRow'],
  source_checkpoint_direct: ['advanceSyncCheckpoint'],
  fact_subject_reads_direct: ['listActiveFactsForEntity', 'readFactSubject'],
  fence_holds_direct: ['lockGenerationKey', 'listFenceHoldRows'],
  fact_preimages_direct: ['readFactPreimages', 'restoreFactPreimage', 'listFactIdsBySourcePrefix', 'expireFactRows'],
  fact_expiry_direct: ['expireFactAtDate', 'expireFactSuperseded'],
  remirror_effects_direct: ['insertWithdrawalEffects', 'insertRemirrorEffects', 'readRemirrorEffects'],
  topology_receipts_direct: ['insertTopologyChange', 'readTopologyChangeDigest'],
  belief_tombstones_direct: ['readBeliefTombstones', 'readLegacyClaimFingerprints'],
  version_purge_reads_direct: ['readLatestVersionId', 'stampVersionChangeReason', 'listPurgeVersionBodies'],
  lane_claim_direct: ['selectClaimableLaneHead', 'stampLaneHeadClaim', 'reclaimReleasedWrite', 'chargeTransientInterruption'],
  source_watermarks_direct: ['readWriteWatermarkRow', 'readSourceCheckoutRoot', 'readUnembeddedPageSummary', 'insertWriteRequestGroup', 'listHostConsumerRows'],
  claim_lifecycle_direct: ['expireStaleWriteClaims', 'hasClaimableWrite', 'selectClaimableWrite', 'stampWorktreeHeartbeats'],
  page_purge_scrubs_direct: ['deletePurgedFeedbackRows', 'deletePurgedNameStoreRows', 'clearQueryCache'],
  sync_admission_direct: ['readAdmittedWriteRequests', 'readSyncAdmissionEffects', 'writeSyncAdmissionStamp'],
  fact_write_reads_direct: ['computeFactFingerprints', 'listLivePageTitles'],
  receipt_diagnostics_direct: ['readReceiptBudget', 'listCompactableReceipts', 'listCapacityCounters'],
  checkpoint_validation_direct: ['readIncompleteSyncReceipt', 'readIncompleteSyncReceiptRows', 'readOpenPassWork'],
  generation_reads_direct: ['readLiveGenerationRow', 'readGenerationRestored', 'clearTieHeldGenerationRows', 'listHeldGenerationRows'],
  generation_ledger_members: ['activateGenerationRows', 'heldGenerationRowsForInput', 'listHeldGenerationInputRows', 'readHeldGenerationContext', 'liveGenerationForOperation', 'countGenerationAttempt', 'clearGenerationAttempts', 'readGenerationValve', 'bumpGenerationValve', 'scrubGenerationPageRows', 'scrubGenerationTextRows', 'recordGenerationActivation', 'markGenerationActivated', 'readGenerationActivationState', 'settleGenerationMember', 'listPendingGenerationMembers', 'listGenerationOrphanCandidates', 'listGenerationSourceIncarnations'],
  source_creation_holds_direct: ['holdPageEmbedding', 'insertSource', 'lockSourceForUpdate', 'readPageSizeRows'],
  owner_scans_direct: ['listOverdueHeldWrites', 'listOwnerRecoveryHeads', 'listSourceLastCommits', 'readRefreshBarrierMaxWaitMs', 'lockOverdueHold', 'listResumableRefreshes'],
  belief_suppressions_direct: ['registerPurgeRedaction', 'releasePurgeRedactionsForField', 'readBeliefRedactions'],
  page_purge_journal_direct: ['listRequestsForSlugs', 'readJournalCeiling', 'sweepJournalChunk', 'readEffectBytes', 'redactWriteRequestRow', 'releaseTerminalBytes'],
  purge_plan_reads_direct: ['listStagingPartEdges', 'listStagingsHoldingClaim', 'purgeSubjectPageLive', 'listPurgePagesById', 'listPurgeMatchCandidates', 'listRequestsCarryingClaim'],
  writer_release_direct: ['writerReleaseStore'],
  group_publish_direct: ['groupPublishStore'],
  journal_group_direct: ['cancelWriteRow', 'listWriteRequestRows', 'listWriteRequestsByRequestIds'],
  persistence_upkeep_direct: ['persistenceUpkeepStore'],
  belief_purge_ledger_direct: ['listDerivedStreamSlugs', 'listMissingPreimages', 'redactPurgedBeliefKeys', 'listBeliefCarrierEvents', 'readBeliefEventValue', 'rewriteBeliefEventFields', 'rechainBeliefPriorHash', 'listBeliefQuotingRows', 'listPageBeliefLifetimes', 'listPagePurgeLiveClaims', 'listPageVersionFenceBodies', 'listLifetimeClaimEvents', 'listPurgeCarrierVersions', 'listKnownBeliefSubjectKeys'],
  fact_purge_writes: ['planFactPurgeIds', 'lockPurgeSource', 'deletePurgedTakes', 'deletePurgeTrustProposals', 'deletePurgeOpenLoops', 'deletePurgeWriteGateHolds', 'deletePurgeWriteGateReceipts', 'blankPurgeCoreEditNotices', 'deletePurgedFacts', 'deletePurgedChunks', 'deleteProbePageFacts', 'listPagesForPurgeRewrite', 'updatePageBodyForPurge'],
  journal_receipt_reads: ['listLocalWriters', 'revokeLocalWriterRow', 'rotateLocalWriterRow', 'readWriteRequestProgress', 'countOutstandingBySource', 'readTopologyChange', 'listTopologyRecoveries'],
  sync_hold_checkpoint_store: ['lockGitHoldSummary', 'adjustGitHoldSummary', 'readGitHoldRow', 'writeGitHoldRow', 'replaceGitHoldRow', 'deleteGitHoldRow', 'countGitHolds', 'readSyncPassRow', 'readLiveSyncPassRows', 'writeSyncPassRow', 'readGitHoldRecords', 'readGitHoldListingRows', 'readGitHoldCodeCountRows', 'readGitImageHoldCountRows', 'readHeldCoverageRows', 'readSyncConversionRows', 'recordSyncConversion', 'readGitHoldRetryRequest', 'readGitHoldReportInputs'],
  named_sync_statements: ['runSyncStatement'],
  source_topology_store: ['topologyStore'],
  git_durability_store: ['gitDurabilityStore'],
  worktree_admission: ['readWorktreeAdmission', 'hasDeferralRoom', 'readRefreshTiming', 'countHeldBehindImport', 'completeSyncedRefresh'],
  fence_checkpoint_writes: ['listSourceCheckpointRecords', 'insertOpCheckpointIfAbsent', 'upsertFenceTrendRunRecord'],
  fence_census: ['listFenceCandidateRecords', 'listDerivedOriginParks', 'listFenceCensusSources', 'readFencePassHorizon', 'listFenceCensusPagesById', 'listFenceCensusPagesUpdated', 'listLiveFencePageIds', 'readFenceScanRecord', 'readFenceTrendRecords', 'writeFenceScanRecord', 'upsertFenceCandidatePart', 'clearFenceCandidateParts'],
  access_control: ['countAccessReaderDrift', 'hasOAuthBoundSourceColumn', 'listDanglingOAuthClients', 'listMalformedReaderPages', 'listPageAccessKeys', 'listRecentReaderNarrowings', 'listUnknownReaders'],
  telemetry: ['readChatUsage', 'deleteVolunteerEventsOlderThan', 'insertVolunteerEvents', 'logChatUsage', 'readVolunteerUsage'],
  salience: ['countZeroWeightWithTakes'],
  sources: ['renameSource', 'readDoctorSources', 'advanceSourceCommit', 'countDefaultSourceFiles', 'countSharedSourcePaths', 'listAdoptedSkillPackSourceIds', 'listCheckoutRoots', 'listGuestSourceRows', 'listPendingRoster', 'listStaleSyncSourceIds', 'listTrustClaimTargets', 'lockAllSourceRows', 'readSoleSourceId', 'readSourceChunkerVersion', 'setSourceChunkerVersion', 'writeSourceUpstreamObservation'],
  keyword_search: ['backfillSearchVectors', 'ensureFactsKeywordIndex', 'replaceSearchVectorTriggerFunction'],
  mention_pass: ['storeSegmentDerivationsIfLive'],
  belief_purge: ['hasBeliefEvents', 'bumpSourcePurgeEpoch'],
  connect_gate: ['listManagedRootBindings', 'hasPersistenceTable'],
  projection_rebuild: ['queuePageProjectionJob', 'releaseDeferredReplacementClaim', 'renewDeferredReplacementClaim', 'isDeferredReplacementHeld', 'readProjectionHead', 'countPendingTextChunks', 'clearChunkVectors', 'listStaleChunkVectors', 'deleteUnkeptChunks', 'readChunkRowsFingerprint', 'hasDrainableProjectionJob', 'setProjectionChunkerVersion', 'clearUnkeptChunkVectors', 'readChunkKeepState', 'listPendingSegmentedProjections', 'selectProjectionWindowJobs'],
  facts_cycle_sites: ['readLiveStoredBody'],
  cli_reads_ops: ['readFenceOverlayRows', 'listHeldFenceCells', 'listExtractionPendingPages', 'listExactIdentityCandidates', 'rankEntities', 'readRankCoverage'],
  link_reads: ['readLinkContextOriginPages', 'readLinkContextMatches'],
  calibration_profiles: ['purgeCalibrationProfilesByWave', 'insertCalibrationProfile', 'getLatestCalibrationProfile'],
  trust: ['appendFactForgetReason', 'upsertPageWriteGateReceipt', 'clearStalePageGateReceipts', 'listPurgedTakeRows', 'readSourcePurgeFlags', 'insertFactWithdrawal', 'getWriteGateHoldRow', 'listWriteGateHoldRows', 'upsertWriteGateHold', 'listWriteGateReceiptsFor', 'upsertWriteGateReceipt', 'isFactPurged'],
  minion_queue: ['readOauthClient', 'readScopeSourceConfigs'],
  belief_ledger: ['readBeliefFactsById', 'endBeliefLifetime', 'readOpenBeliefLifetimes', 'insertBeliefEvents', 'readBeliefStateRows', 'markBeliefCommits'],
  persistence_journal: ['readHeldPageRows', 'readHeldHitRows', 'readWriterDiagnosticRows', 'readWriterStatusRows', 'listOnboardingSources', 'listBlockingEffectRows', 'listActiveWorktreeRefreshRows', 'listStalledCatchupRows', 'listParkedGroupRows', 'listWriterVersions', 'claimHousekeepingTurn', 'completeHousekeepingTurn', 'writeOpCheckpointKeys', 'appendOpCheckpointPaths', 'deleteOpCheckpointPaths', 'readOpCheckpointRecord', 'readOpCheckpointRecords', 'writeOpCheckpointRecords', 'deleteProjectionJob', 'readCapacityForecastInputs', 'releaseUnpublishedClaim', 'findTopologyChanges', 'readOwnerHostBinding', 'readAdmissionRate', 'readWriteRequestsByRequestIds', 'readSourcePurgeEpoch', 'readJournalLimitRows', 'hasNotifierCoverage', 'readNotifierStatusRows', 'readSegmentedGateEvidence', 'lockEffectGuard', 'failEffectRow', 'completeEffectRow', 'renewEffectClaim', 'readLinkEffectStates', 'readRequestEffects', 'renewWriteClaim', 'worktreeRecoveryBlocked', 'lockPublicationSource', 'lockWriteRequestForPublication', 'startWriteRequestPublication', 'readSourceMembership', 'insertPublicationEffects', 'compactTerminalIntent', 'lockWriteRequestsById', 'completeWriteRow', 'lockWriteRequest', 'stampWriteClaim', 'insertWriteRequest', 'lockPersistenceCounters', 'readCounterRows', 'shareLockWriteCredential', 'readAccessTokenWriteGrant', 'readOAuthClientWriteGrant', 'readWriteRequestById', 'readWriteRequest', 'requireSynchronousCommit', 'declarePersistence', 'recordHeldGenerationRow', 'readChronicleBackfillBatch'],
  facts_recall: ['listSlotRows', 'readUnslottedTransitionRows'],
  facts_trust: ['markNeedsRederive', 'softDeleteDerivedPages', 'deactivateDerivedTakes', 'expireDerivedFacts', 'listDerivedRows', 'listFactProvenance', 'readOntologyRival'],
  purge_plan: ['listRequestsHoldingStagings', 'listPurgeProbeItems', 'countPurgeProbe'],
  facts_purge: ['listSimilarActiveFacts', 'insertPurgeEffects', 'listPurgedPageRevisions', 'deletePurgeTakeProposals', 'insertHoldingPagePurges', 'deleteUnreferencedPurgedTexts', 'deletePageViewDigests', 'deletePurgedStagingParts', 'abortPurgedStagings', 'listSegmentedVersionsForPurge', 'redactVersionChangeReasons', 'setPurgeVersionBody', 'findPurgeBlockedPublication', 'listPurgeStreamSlugs', 'countPurgeReviewRows', 'countPurgeVersionsCarryingClaim', 'countPurgeFingerprintResidue', 'readDeletePageRequest', 'readPurgeReceiptSourcePath', 'listPageProseHits', 'vacuumPurgedTables', 'countLegacyDerivedPages', 'listNearestFactsForPurge', 'listPageSourcePathsForPurge', 'listFactContextsForPurgeProbe', 'listBeliefEventsForPurgeProbe', 'listSegmentedVersionBodies', 'listSegmentedPageBodies', 'listRequestsRecordingReasons', 'listPageChangeReasons', 'listPageGitEffectsForStrip', 'countFactFingerprintLeftovers', 'deletePurgeDecideProposals', 'deletePurgeReviewProposals', 'deletePurgeReviewQueue', 'listPurgeEffects', 'countPagePurgeTombstones', 'probePurgeDerivations', 'setPurgeProbeTimeout', 'upsertPagePurges', 'insertTakePurge', 'insertFactPurge', 'loadPurgeTarget'],
  reflex_reads: ['readReflexPages', 'readReflexLiveKeys'],
  trust_proposals: ['listTrustProposals', 'getTrustProposal', 'insertTrustProposal'],
  remote_links: ['rearmLinksEffects', 'readLinkTargetPages', 'deleteOwnedLinks', 'readOwnedLinks', 'setEffectTransactionLimits'],
  effect_retry: ['readSourceRequestById', 'listSourceRequestsByRequestId', 'listRetryTrackedEffects', 'lockEffectRow'],
  true_up: ['listTrueUpRequests', 'trueUpReservations'],
  page_visibility: ['readWriterSlugFence', 'readWriteVisibilityProbe'],
  write_guards: ['sealImportedPage', 'readPageOrigin', 'readPageIndexingState'],
  access_members: ['readLinkedMember'],
  cli_reads_import: ['readRowTrustRows', 'hasCompanyBrainReceipt', 'hasGuestSource', 'readSourceIncarnation', 'readPageTrustRows', 'listGuestSourceIds', 'listSourceRecords', 'readGuestSourceRow', 'filterPagesAtRevision', 'listLinkPageMetadata', 'listLinkPageMetadataForSlugs'],
  lifecycle: ['connect', 'disconnect', 'reconnect', 'initSchema', 'holdSchemaMigrationLock', 'transaction', 'transactionDirect',
    'registerBeforeDisconnect', 'withReservedConnection'],
  pages: ['readValidTimeAdvisoryRow', 'readLivePageIdBySlug', 'lockSourceRow', 'readSourceRow', 'readOwnerOnlySourceConfig', 'readOwnerOnlySourcesPresent', 'getPage', 'readPageSnapshot', 'readPageSnapshotsBatch', 'lockPageKeys', 'putPage', 'findDuplicatePage', 'findDuplicatePages',
    'deletePage', 'deletePages', 'resolveSlugsByPaths', 'softDeletePage', 'softDeletePages', 'restorePage', 'purgeDeletedPages',
    'listPages', 'findPages', 'listKnownNames', 'countPagesBy', 'resolveSlugs', 'getAllSlugs', 'listAllPageRefs', 'listEntityKeyRows', 'listIdentityDecisions', 'listRestrictedIdentityMembers', 'applyIdentityDecisions', 'listAllSources', 'listSourceLocalPaths', 'updateSourceConfig', 'getSource',
    'listPrefixSampledPages', 'listCorpusSample', 'bumpPageRetrievals', 'getPageSealState', 'refreshPageOrigin', 'listLocalPathSources', 'listSourceRoutingRows', 'countDefaultSourceSplit', 'listImportOriginDirs', 'sampleImportedDirSlugs', 'sampleDefaultHashTwinSlugs', 'markSourceSynced', 'listActiveSourceConfigs', 'listAttendanceMatches'],
  search: ['searchKeyword', 'countKeywordPages', 'searchKeywordPages', 'searchTitles', 'searchVector', 'getEmbeddingsByChunkIds',
    'searchKeywordChunks'],
  search_reads: ['cosinesByChunkIds', 'hasSupersedeEdges', 'supersedingPageSlugs', 'aliasCanonicalRefs', 'pageCollapseFacts',
    'slugsEndingIn', 'generatedPagesIn', 'livePageIdsAt', 'pagesLinkingTo', 'readPageTwinCandidates', 'readPageTwinMeta'],
  chunks: ['hasUnsealedPages', 'installChunkEmbeddings', 'lockEmbeddingSwitch', 'lockEffectClaimRow', 'readEmbeddingCompletion', 'settlePageEmbeddingReservation', 'reservePageEmbedding', 'openPageEmbeddingHold', 'recordPageEmbeddingHold', 'readPageEmbeddingBudget', 'upsertChunks', 'sealChunks', 'getChunks', 'getChunkPage', 'getChunkWindows', 'countStaleChunks', 'sumStaleChunkChars',
    'setPageEmbeddingSignature', 'invalidateStaleSignatureEmbeddings', 'invalidateContentDriftEmbeddings', 'listStaleChunks', 'readSegmentRegions',
    'countChunklessPagesWithContent', 'listChunklessPagesWithContent', 'readEmbeddingStateCounts', 'listEmbeddingStateRows',
    'deleteChunks', 'getChunksWithEmbeddings', 'deleteChunksExcept', 'listWithdrawalChunks', 'deleteChunksForPages', 'setChunkerVersion', 'writeTextProjectionSeal',
    'moveChunkIndexes', 'getChunkReuseRows'],
  extraction: ['countStalePagesForExtraction', 'listStalePagesForExtraction', 'markPagesExtractedBatch', 'markPagesAttendanceBlocked',
    'countStaleFrontmatterKeyPages', 'listStaleFrontmatterKeyPages', 'stripStaleFrontmatterKeys', 'readPageExtractionWatermark', 'commitPageExtraction', 'readPageExtractionReceipt', 'clearPageExtractionState', 'writePageExtractionReceipt', 'readExtractReceiptSlot', 'readExtractReceiptSeal', 'upsertExtractRollupDay'],
  links: ['listLinkEndpointPages', 'readLiveSlugAliases', 'writeLinkRelationshipState', 'writeManualLinkTransitions', 'edgeValidityCounts', 'linkRelationshipKeysForPages', 'listAttendedOriginSlugs', 'listPageStatusByRef', 'moveTwinRelationships', 'probePageTypes', 'readLongPageSizes', 'readPageReferenceDate', 'removeManualLinkTransitions', 'staleLinkRelationshipKeys', 'addLink', 'addLinksBatch', 'replaceDerivedLinks', 'replaceDerivedLinksBatch', 'removeLink', 'removeLinksByPagesAndSource',
    'getLinks', 'getBacklinks', 'listLinkSources', 'findByTitleFuzzy', 'traverseGraph', 'traversePaths', 'traversePathsDetailed',
    'relationalFanout', 'relationalChainHop', 'getBacklinkCounts', 'getAdjacencyBoosts', 'getContentFlagsByPageIds',
    'getUnverifiedExtractionPageIds', 'getPageTimestamps', 'getEffectiveDates', 'getSalienceScores', 'findOrphanPages'],
  tags: ['addTag', 'removeTag', 'getTags', 'pruneFrontmatterTags', 'addPageTagsById'],
  timeline: ['addTimelineEntry', 'addTimelineEntriesBatch', 'getTimeline', 'getTimelineForDate', 'getSince', 'getOnThisDay',
    'getLastSeen', 'upsertEventProjection', 'removeTimelineRows', 'updateTimelineDetails', 'refreshCanonicalTimelineDetails',
    'countSegmentedTimelinePages', 'countTimelineCommentMarkupRows', 'deleteTimelineRows', 'deleteCanonicalTimelineRows', 'listStoredTimelineRowsOrdered', 'listTimelineOrphanPages', 'readMaxTimelineEntryId', 'sampleEffectiveDateSources', 'sampleEffectiveDates', 'storedTimelineRowsByPageIds'],
  ontology: ['mergeOntologyFact', 'getOntology', 'discoverOntologyDimensions', 'findOntologyConflicts'],
  raw_files: ['putRawData', 'getRawData', 'upsertFile', 'getFile', 'listFilesForPage', 'listFiles'],
  takes: ['countOffGridTakeWeights', 'listHeldFenceTakeRows', 'listTakeRowsForPage', 'readTakeRowTrust', 'findTakeId', 'findLiveTakeId', 'addTakesBatch', 'updateTakeEmbeddings', 'listTakes', 'searchTakes', 'searchTakesVector', 'getTakeEmbeddings',
    'countStaleTakes', 'listStaleTakes', 'updateTake', 'supersedeTake', 'resolveTake', 'getScorecard', 'getCalibrationCurve',
    'addSynthesisEvidence', 'listActiveTakesForPages', 'matchTakeRows', 'deleteTakeRows', 'deleteCanonicalTakeRows',
    // 8.6: the grade cache, a calibration wave's undo, the nudge log, the take proposal queue and the takes reads of the generation adapters
    'listLatestTakeGrades', 'readTakeGrade', 'insertTakeGrade', 'deleteTakeGrade', 'readLiveTakePage', 'listWaveAppliedTakeIds', 'revertWaveTakeResolutions',
    'unapplyWaveTakeGrades', 'purgeTakeNudgesByWave', 'insertTakeNudge', 'listTakeNudges', 'listPendingTakeProposals', 'readTakeProposal', 'claimTakeProposal',
    'readStrandedTakeProposalClaim', 'releaseTakeProposalClaim', 'setTakeProposalPromotedRow', 'rejectTakeProposal', 'supersedeStaleTakeProposals', 'takeProposalCached',
    'listRejectedTakeProposalClaims', 'insertTakeProposal', 'listTakeProposalTombstones', 'deleteTakeProposalTombstones', 'listProposeTakesCandidatePages',
    'writeOpCheckpointDoc', 'listWriteRequestsByRequestId', 'countMcpResolvedTakes', 'readTakePreimages', 'listTakePreimages'],
  dream: ['getDreamVerdict', 'putDreamVerdict', 'sweepDreamVerdicts'],
  contradictions: ['listLiveTakesByIds', 'listLiveChunksByIds', 'writeContradictionsRun', 'loadContradictionsTrend', 'getContradictionCacheEntry', 'putContradictionCacheEntry',
    'sweepContradictionCache'],
  facts: ['insertFact', 'insertFacts', 'deleteFactsForPage', 'expireFact', 'listFactsByEntity', 'listFactsSince', 'listFactsKeyset',
    'listFactsBySession', 'listSupersessions', 'countUnconsolidatedFacts', 'findCandidateDuplicates', 'consolidateFact',
    'findTrajectory', 'getFactsHealth'],
  segmented_body: ['deleteRewrittenSegmentDerivations', 'readSegmentedEmbedPage', 'allocateBodyOccurrenceIds', 'stageSegmentTexts', 'readSegmentTexts', 'stageManifestRows', 'readManifest',
    'stageSegmentChunks', 'createSegmentedPageShell', 'flipBodyGeneration', 'sealSegmentedPage', 'openBodyStaging', 'setBodyStagingState', 'sweepSegments',
    'readSegmentDerivations', 'upsertSegmentDerivations', 'retireSegmentDerivations'],
  versions: ['createVersion', 'getVersions', 'revertToVersion', 'pruneInlineVersionsById'],
  stats_ingest: ['getStats', 'getHealth', 'countOnboardSignal', 'logIngest', 'getIngestLog', 'readBrainMaturity'],
  sync_aliases: ['updateSlug', 'rewriteLinks', 'resolveSlugWithAlias', 'resolveSlugWithAliasDetailed', 'resolveAliases',
    'setPageAliases', 'replaceDerivedAliases', 'refreshPageBody', 'updatePageContextualRetrievalState', 'migrateFactsToCanonical'],
  config: ['readStoredConfigValue', 'getConfig', 'setConfig', 'unsetConfig', 'listConfigKeys', 'getAllConfig', 'getConfigValues'],
  // withdrawal_pages: the page statements a fact withdrawal runs on the pages that carry the claim
  withdrawal_pages: ['listSegmentedPages', 'invalidateWithdrawnPages'],
  // withdrawal_fence: the withdrawal check a prepared import runs on a malformed facts fence, and the dates it strikes
  // withdrawn rows with
  withdrawal_fence: ['hasWithdrawnFenceClaim', 'listFactWithdrawalDates'],
  // fence_append_trust: the page tier read and restore a fence append keeps the page tier with (trust/fence-append.ts)
  fence_append_trust: ['readPageTrustForFenceAppend', 'restorePageTrust'],
  // source_add: the source-row statements of `sources add` without managed storage and the client-usage read of its
  // default-search choice (sources-ops.ts addSource, mcp-usage.ts readClientOpUsage)
  source_add: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'attachSourceLocalPath', 'readAddedSourceRow', 'readClientOpUsageRows'],
  // sync_anchor: the per-source sync anchor read, the anchor guards' directory read and the directory anchor write (sync-anchor.ts)
  sync_anchor: ['readSourceSyncAnchor', 'readSourceAnchorPath', 'setSourceAnchorPath'],
  // embed_stale_reads: the pending-projection reads of `embed --stale` (embedding-readiness.ts)
  embed_stale_reads: ['countArchivedEmbeddingWork', 'countEmbedPendingProjections', 'listEmbedPendingProjections', 'listEmbedProjectionRepairPages', 'readPageIsSegmented'],
  // cross_entity_duplicate: the exact and near-identical candidates remember's cross-entity duplicate notice names (facts/cross-entity-duplicate.ts)
  cross_entity_duplicate: ['findCrossEntityExactCandidates', 'readFactEmbeddingForDuplicate', 'findCrossEntitySemanticCandidates'],
  import_guards: ['setWriteContext', 'beginSnapshotRead', 'ownsSchemaTables', 'readManagedModeRows', 'getSourceStrictness', 'readPersistenceBrainId', 'readLocalWriterRow', 'insertLocalWriterRow', 'localWriterReceiptGrant',
    'readTransactionSettings', 'applyTransactionSettings', 'readLedgerSource', 'isFolderRestricted'],
  cycle_locks: ['releasePageEmbeddingLease', 'renewPageEmbeddingLease', 'takePageEmbeddingLease', 'acquireCycleLock', 'refreshCycleLock', 'releaseCycleLock', 'readCycleLocks', 'deleteCycleLock', 'deleteCycleLockIfStale'],
  catalog: ['listCatalogRelations', 'readCatalogSchemaVersion', 'listCatalogForeignKeys'],
  raw_sql: ['runMigration', 'executeRaw', 'executeRawDirect', 'keywordBoundedRead'],
  code_edges: ['addCodeEdges', 'deleteCodeEdgesForChunks', 'getCallersOf', 'getCalleesOf', 'getEdgesByChunk',
    // group D (code traversal cache)
    'getCodeTraversalCache', 'putCodeTraversalCache', 'clearCodeTraversalCache'],
  eval_capture: ['logEvalCandidate', 'listEvalCandidates', 'listEvalCandidateQueries', 'deleteEvalCandidatesBefore', 'logEvalCaptureFailure',
    'listEvalCaptureFailures'],
  // memory_mutation_reads: what a forget's withdrawal reads before it admits (engine-sql/memory-mutation-reads.ts)
  memory_mutation_reads: ['hasLiveFileBackedPage', 'readRemoteForgetTier', 'readForgetTarget', 'isFactEntityUnbacked', 'readLinkedFactCopies', 'hasHiddenFactCopy', 'ownerReachesFact'],
  // large_page: the remote put_page large-page guard's stored body size read (engine-sql/large-page.ts)
  large_page: ['readStoredBodyBytes', 'readPageBodySizes'],
  // field_usage: schema detect --fields page samples (engine-sql/field-usage.ts)
  field_usage: ['readFieldUsageSamples'],
  // the decide proposal tables (engine-sql/decide-proposals.ts)
  decide_proposals: [
    'applyDecideReviewQueue', 'applyDecideSweepDeferred', 'getDecideProposal', 'getDecideReviewProposal',
    'insertDecideProposal', 'insertDecideReviewProposal', 'listDecideProposalIds', 'listDecideProposals',
    'listDecideProposedPairs', 'listDecideReviewProposalIds', 'listDecideReviewProposals', 'listDueDecideReviewQueue',
    'listDueDecideSweepDeferred', 'readProposalReviewRates', 'transitionDecideProposal', 'transitionDecideReviewProposal'],
  // the decide state, spend, receipt and calibration tables (engine-sql/decide-store.ts)
  decide_store: [
    'dailyDecideSpend', 'decideConflictNoEntityCounts', 'decideSlotUsage', 'deleteDecideState', 'ensureDecideState',
    'getDecideCalibration', 'insertDecideCalibration', 'insertDecideReceipts', 'insertDecideSpend',
    'listDecideCalibrations', 'listDecideMixedModelDecisions', 'listDecideReceiptStats', 'listDecideReplayReceipts',
    'listDecideResolvedModels', 'listDecideSpendBySlot', 'pruneDecideReceipts', 'readDecideState',
    'setDecideCalibrationRetired', 'storeDecideQualification', 'upsertDecideState'],
  // alias_fanout_reads: the alias reads of search's alias fan-out and the entity card (engine-sql/alias-fanout-reads.ts)
  alias_fanout_reads: ['findPagesByTitles', 'listSlugAliases', 'resolveCaseSensitiveAliases', 'readPageTitle', 'readPageAliasRows', 'readEntityAliasRows'],
  // cli_reads_export: the reads gbrain export ran through executeRaw (engine-sql/export-reads.ts)
  cli_reads_export: ['listExportPageKeys', 'readExportWithdrawalLedgerBytes', 'listExportWithdrawals', 'readExportPageRows', 'normalizeFenceLines',
    'readSegmentedPageHead', 'readBodyManifestRows', 'readBodyManifestMeta', 'listAccessPolicySourceIds', 'readBodyManifestOutline',
    'listForcedCutSeqs', 'readSegmentedVersionBodyBytes'],
  // jobs_health: the queue health reads of doctor, the advisor and the submit probe (engine-sql/jobs-health.ts)
  jobs_health: ['readQueueHealthSignals', 'listWaitingByQueue', 'readQueueDivergence', 'listQueueWedgeCounts', 'listPrivateQueueHealth',
    'readWedgeSignals', 'readOldestWaitingAge', 'listStuckActiveJobsByName'],
  // trust_tier_reads: the stamped-tier reads of core memory, the trust scan, belief history and page history (engine-sql/trust-tier-reads.ts)
  trust_tier_reads: ['pageAwaitsRederive', 'readCursorEdition', 'readPageVersionEdition', 'listAmendmentsNotApplied', 'pickValidTimeEdition', 'listValidTimeIdentities', 'lockLivePagesByKey', 'listPageTrustTiersByKey', 'listPageRefsByIds', 'listVisibleBeliefLifetimes', 'readBeliefHistoryRows', 'readTrustScanCeilings', 'listClaimPendingSourceIds', 'writeTrustScanCursor', 'readTrustScanCursor', 'countUnscannedTrustRows', 'listTrustScanRows', 'listCorePageRows', 'listVersionTrustTiers', 'listVersionReasonWriters'],
  // withdrawal_discovery: the reads of a fact withdrawal's discovery pass (engine-sql/withdrawal-discovery.ts)
  withdrawal_discovery: ['readWithdrawalDiscovery'],
  // belief_reads / search_vector: single reads (engine-sql/belief.ts, search-vector.ts)
  belief_reads: ['listCoveredSources'],
  search_vector: ['countSearchVectorRows'],
  // open_loops: the loop upsert, list and close statements (engine-sql/open-loops.ts)
  open_loops: [
    'closeOpenLoop', 'listOpenLoops', 'purgeStaleAppliedCaptures', 'listPendingCoreEditNotices', 'countOpenLoopsByCounterpartyEmail', 'readEntityOpenLoops', 'upsertOpenLoop'],
  // write_misc: the small write-side reads (engine-sql/write-misc.ts)
  write_misc: ['readAccessMembers', 'addPersistenceCounters', 'publicationJournalStore', 'readWorktreeManifest', 'readAudiencePrincipals', 'readMayActFor', 'readFolderAccess', 'readLiveMember', 'deleteOpCheckpoint', 'writerAdminStore', 'readWriterAdminState', 'worktreeClaimStore', 
    'attachSourcePath', 'expireMemoryProposals', 'getWorktreeBinding', 'hasExtractedEvents', 'hasLabelledOnlyMember',
    'hasNonOwnerAccessHolder', 'listAccessTokens', 'listActiveAccessMembers', 'listAwaitingMemoryProposals', 'listMemoryProposalRows',
    'listOwnerProposalRows', 'listSharedSkillPackRoots', 'listSynopsisSourceIds', 'purgeMemoryProposals', 'readAdmissionSource', 'readHealthMemoClock', 'readMemoryProposal', 'readOpCheckpointKeys',
    'readPendingProposalSummary', 'readSourceState', 'sharedSkillPackTablePresent',
    // the write-time chronicle decision (engine-sql/chronicle-ledger.ts) and the chronicle executor (engine-sql/chronicle-executor.ts)
    'upsertChronicleRow', 'readChronicleRow', 'hasPendingAutoChronicleRow', 'countRecentChronicleReservations', 'reserveChronicleJudgeSlot', 'pruneChronicleReservations', 'chronicleStore', 'insertConfigIfAbsent', 'readPageTruthLead'],
  doctor_search: ['countAtomExtractionBacklog'],
  doctor_derived: ['readExtractKindRollup7d'],
  entity_reads: ['readIgnoredPrivacyLabelPages', 'readLivePageFrontmatter', 'readExtractionLagCounts'],
  owner_only: ['ownerOnlyMarkTriggers'],
  wanted_links: ['lockRegisteredSourceIds', 'replaceWantedLinkRows'],
  salience_enrich: ['batchLoadEmotionalInputs', 'setEmotionalWeightBatch', 'getRecentSalience', 'listEnrichCandidates', 'findAnomalies'],
  sync_routing_reads_direct: ['listQuarantinedSlugs','readSourceLocalPath','readReasonPurgeTombstones','isSourceClaimed','readSyncDispatchRow'],
  sync_routing_file_claims_direct: ['readSourceMaxPageId','listFileClaimCandidates','listMentionSourceIds','readPageStampTimes','readPageFileOrigin','readStoredPageHead','readPageDatabaseOnlyReason'],
  sync_routing_notifier_direct: ['recordNotifierSyncerHost','pruneSatisfiedWantedMarkers','claimNotifierLease','listNotifierHostSourceRows','holdsNotifierLease','releaseNotifierLease'],
  sync_routing_job_admission_direct: ['admitJob'],
  sync_movement_direct: ['listSourceBindingsForMovement', 'readSourceMovementRows', 'readLiveSyncJobId'],
  receipt_sweep_direct: ['listReservationsAfter'],
  managed_sync_backlog_direct: ['listManagedSyncBacklogHeaders'],
  checkout_heads_direct: ['listHostCheckoutBindings'],
  part7_facts_exact21: ['clearConversationPageFacts', 'deleteConversationOutcomeRows', 'expireAndDetachFact', 'expireFactInPlace',
    'expireFactsByIds', 'factsOrAliasesMayMatch', 'readStaleFactEmbeddingCensus', 'listStaleFactEmbeddingBatch',
    'installFactEmbeddings', 'linkConversationFact', 'lockPageById', 'maxConversationRowNum',
    'moveConversationSourceWindows', 'narrowConversationExpiredCopies', 'placeRelinkedFact', 'scanUnfencedFactRows',
    'setFactSupersededBy', 'stampConversationSourceWindows', 'updateFenceFactCells', 'adoptFactIntoFence',
    'clearFenceHoldRows', 'moveKeptFactRows', 'setRowTrustTier', 'settleFactsReconcile', 'lockReconcileRevision',
    'selectFactsReconcileDrain', 'expireFactsOfGonePages', 'heldEntityPageDeleted', 'heldTargetPageLive',
    'heldMoveDue', 'lockSourceShared', 'lockAgentWritebackSetting', 'linkSupersededFact', 'expireFactsByWithdrawal',
    'setPurgeEffectData', 'lockApprovedFacts', 'expireApprovedFacts', 'replaceVersionChangeReasons',
    'supersedeDuplicateFacts', 'linkStruckDuplicateFacts', 'restoreExtractorFact', 'moveFactClaimDates',
    'detachFenceRowFacts', 'setTakeSupersededBy'],
  part7_repair_exact21: ['replayPagePurges', 'restoreArchivedSource', 'writeReasonPurgeTombstones', 'expireCapturedFacts',
    'insertImpactLogRow', 'reattributeSessionFacts', 'rehomeEntityFacts', 'replaceOpCheckpointAtVersion', 'restoreOntologyFact',
    'retireSessionTakes', 'deriveAccessReaders', 'rewriteTimelineRow'],
  first_day_bindings: ['pruneHoldingPageVersions', 'readClaimWithdrawal', 'listLexicalContestCandidates',
    'listRestatedPrivateCopies', 'readPendingWriteReceipt', 'listFactsToRetireFromPage', 'readMemberPageWithdrawal',
    'readFactVisibility', 'readReplacementTarget', 'readFactForForget', 'countPageVersionRows',
    'findActiveSingleFact', 'listSingleFactMetadata', 'findActiveUnlinkedFactCopy', 'retireSupersededFact'],
  // session_state: context_pack, delta and the checkpoint manifest (engine-sql/session-state.ts)
  session_state: ['upsertSessionState', 'readSessionCursor', 'readDeltaSessionRow', 'readCheckpointManifestRow', 'writeCheckpointManifest', 'ageOutSessionState', 'capSessionStatePerClient'],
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
  load(join(import.meta.dir, '..', '..', 'src', 'core', 'engine-members', 'part6a-producers.ts'));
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

export function buildCoverage(methods = interfaceMethods()): CoverageReport {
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
    '# typed stop: insertSource, source ID outside native grammar (e.g. Bad Id): Rust engine_capability_missing/sources; SQL accepts; populated case in source-creation-holds-direct.test.ts.',
    '# typed stop: relationExists, 16 unstored tables (including query_cache): Rust engine_capability_missing/pages; SQL relation probes remain unchanged; relation-probe-direct.test.ts.',
    '# typed stop: readPurgeReplaySchema, a store name that is not a table or view both SQL engines have (an index, a sequence, a partition, another schema, a quoted spelling, a one-engine table): Rust engine_capability_missing; SQL resolves it with to_regclass; part7b-7375-p.test.ts.',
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
