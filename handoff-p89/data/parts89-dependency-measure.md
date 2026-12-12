# Parts 8 and 9: donor members their callers call that origin/master 509054b0be lacks

Method: for every src/ file the manifest assigns to cuts 8.1-9.4, take its donor text (part 8 backup 914f9cfd1b, part 9 backup 0f9a2f55e2), collect `.<name>(` calls, keep names that are BrainEngine members on the donor but not on master, drop members the same part declares, and map each to the cut that declares it (docs/handoff/parts-5-9-units.tsv). Identifier-level measure; tsc on the port is the exact check.

## Part 8: 103 members

| declaring cut | member | caller files |
|---|---|---|
| 5.10 | `getJob` | core/ops/wakeshift.ts |
| 5.10 | `listDreamAtomPages` | core/cycle/synthesize-concepts.ts |
| 5.10 | `listFactsForPage` | core/bootstrap/verify.ts |
| 5.10 | `listFileRowsForVerify` | commands/files.ts |
| 5.10 | `listOrphanLifetimes` | core/belief/coverage-report.ts |
| 5.10 | `listSynthesisPageBodies` | core/cycle/synthesize-generations.ts |
| 5.10 | `pendingTrustProposalsFor` | core/trust/proposals.ts |
| 5.10 | `readFactForOwnerAction` | core/trust/owner-actions.ts |
| 5.10 | `readPageIdInSource` | core/ops/files.ts |
| 5.10 | `readTakePreimages` | core/generations/adapters/take-rows.ts |
| 5.10 | `readTextMentionPages` | core/ops/put-page-revision-source.ts |
| 5.1g | `readChunkInputHashes` | core/page-state/contextual-proof.ts |
| 5.1h | `countChunksBySource` | core/source-health.ts |
| 5.1h | `countLivePagesBySource` | core/source-health.ts |
| 5.1h | `listFactWithdrawalDates` | core/facts/withdrawal.ts |
| 5.1h | `listWithdrawalChunks` | core/facts/withdrawal-discovery.ts |
| 5.1h | `readDoctorSources` | commands/google.ts, core/source-health.ts |
| 5.1h | `readPageProvenanceComplete` | core/embed-stale.ts |
| 5.1h | `readRetiredChunkVectors` | core/import-chunk-reuse.ts |
| 5.1h | `readSharedSkillRevision` | core/shared-skills/catalog.ts |
| 5.1h | `scrubGenerationPageRows` | core/generations/ledger-scrub.ts |
| 5.1h | `scrubGenerationTextRows` | core/generations/ledger-scrub.ts |
| 5.3 | `deleteChunksForPages` | core/facts/withdrawal.ts |
| 5.3 | `listAttendanceMatches` | core/link-extraction.ts |
| 5.3 | `listEmailAliasPages` | core/google/counterparty.ts |
| 5.3 | `listExtractionPendingPages` | core/ops/extraction.ts |
| 5.3 | `listLiveSlugOrigins` | core/sync-git.ts |
| 5.3 | `listPathTwinSlugs` | core/sync-git.ts |
| 5.3 | `listQualifiedSymbolNames` | core/code-intel/recursive-walk.ts |
| 5.3 | `listSupportedChunkIds` | core/code-intel/recursive-walk.ts |
| 5.3 | `listSymbolChunkIds` | core/search/two-pass.ts |
| 5.3 | `listSymbolLanguages` | core/code-intel/recursive-walk.ts |
| 5.3 | `listWalkChunkRows` | core/search/two-pass.ts |
| 5.3 | `readBeliefCoverageEvents` | core/belief/coverage-report.ts |
| 5.3 | `readFirstLiveSlugAtPath` | core/sync-git.ts |
| 5.3 | `readMeetingPage` | core/meetings/meetings-source.ts |
| 5.4 | `listAliasTargets` | core/onboard/checks.ts |
| 5.4 | `listRepairScanPages` | core/repair/legacy-twins.ts, core/repair/origin-twins.ts |
| 5.4 | `readAdmittedPageRefs` | core/search/relational-recall.ts |
| 5.4 | `readPageSynopses` | core/search/relational-recall.ts |
| 5.4 | `readSeedTitleSlugs` | core/search/relational-recall.ts |
| 5.6 | `detachPageOrigin` | core/repair/origin-twins.ts |
| 5.7 | `readLocalWriterMemberGrant` | core/shared-skills/membership-authority.ts |
| 5.7 | `readOAuthClientMemberGrant` | core/shared-skills/membership-authority.ts |
| 5.8 | `listOpenTwinRows` | core/access/open-twins.ts |
| 5.8 | `readRenameIdentityRows` | commands/sync/holds.ts, commands/sync/rename-reconcile.ts |
| 5.8 | `writeOpCheckpointRecord` | core/connectors/api-source.ts |
| 5.9,6.3 | `addWakeCron` | commands/wakeshift.ts |
| 5.9,6.3 | `countWakeWatches` | commands/wakeshift.ts |
| 5.9,6.3 | `hasWakeCron` | core/ops/wakeshift.ts |
| 5.9,6.3 | `listWakeCrons` | commands/wakeshift.ts |
| 5.9,6.3 | `recordWakeCronRun` | core/wakeshift/spool.ts |
| 5.9,6.3 | `removeWakeCron` | commands/wakeshift.ts |
| 6.1 | `backfillSearchVectors` | commands/reindex-search-vector.ts |
| 6.1 | `countDatedMeetingPages` | core/onboard/checks.ts |
| 6.1 | `countEntityPages` | core/onboard/checks.ts |
| 6.1 | `ensureFactsKeywordIndex` | commands/reindex-search-vector.ts |
| 6.1 | `entityFeatureCoverage` | core/onboard/checks.ts, core/onboard/impact-capture.ts |
| 6.1 | `probePageTypes` | core/ops/search-type-filter.ts |
| 6.1 | `readCanonicalTwin` | core/google/counterparty.ts |
| 6.1 | `readImageSealProbe` | core/import-file.ts |
| 6.1 | `readLongPageSizes` | core/search/evidence-delivery.ts |
| 6.1 | `replaceSearchVectorTriggerFunction` | commands/reindex-search-vector.ts |
| 6.2 | `countMentionLinksTo` | commands/extract-mentions-explain.ts |
| 6.2 | `listFrontmatterAliasNorms` | commands/extract-mentions-explain.ts |
| 6.2 | `listRejectedDeclarationPages` | commands/extract-mentions-explain.ts |
| 6.2 | `readExplainPage` | commands/extract-mentions-explain.ts |
| 6.2 | `readExplainScanPage` | commands/extract-mentions-explain.ts |
| 6.2 | `readPageNameText` | commands/extract-mentions-explain.ts |
| 6.2 | `readPageRevisionForShare` | commands/extract.ts |
| 6.3 | `countJobsByStatus` | core/sync-cost-gate.ts |
| 6.3 | `expireAllOauthCredentials` | core/shared-skills/restore.ts |
| 6.3 | `findActiveAccessTokens` | core/trust/min-trust.ts |
| 6.3 | `readEmbedBackfillBySource` | core/sync-status-report.ts |
| 6.3 | `readLastSyncJob` | core/sync-attempt.ts |
| 6.3 | `readSourceJobCounts` | core/source-health.ts |
| 6.3 | `setAccessTokenMinTrust` | core/trust/min-trust.ts |
| 6.4 | `readFirstDue` | core/sync-pending.ts |
| 6.4 | `readSoleSourceId` | core/context/corpus-source.ts |
| 6.7 | `deleteStalePageWriteGateReceipts` | core/write-gate-store.ts |
| 6.7 | `listLiveOriginPages` | core/repair/origin-twins.ts |
| 6.8 | `countAtomExtractionBacklog` | core/cycle/extract-atoms.ts |
| 6.8 | `countClaimLiftedRows` | core/trust/backfill.ts |
| 6.8 | `countPageTrustTiers` | core/trust/backfill.ts |
| 6.8 | `countRowTrustTiers` | core/trust/backfill.ts |
| 6.8 | `listBudgetLimitedRows` | core/held-embedding.ts |
| 6.8 | `listPageTypePairs` | core/onboard/checks.ts |
| 6.8 | `listPendingRoster` | core/sync-pending.ts |
| 6.8 | `listTrustClaimTargets` | core/trust/backfill.ts |
| 6.8 | `listTrustColumns` | core/trust/backfill.ts |
| 6.8 | `probeSlugSources` | core/multi-source-drift.ts |
| 6.8 | `readBudgetHoldAge` | core/held-embedding.ts |
| 6.8 | `readEmbedBacklogRows` | core/sync-pending.ts |
| 6.8 | `readExtractKindRollup7d` | commands/extract-explain.ts |
| 7.1 | `listReadablePageSlugs` | core/search/slot-history.ts |
| 7.1 | `readFactWrittenDates` | core/ops/qm-memory.ts |
| 7.2 | `readRowTrustTier` | core/trust/page-handlers.ts |
| 7.3 | `listWithdrawalSlugs` | core/facts/withdrawal.ts |
| 7.5 | `countLiveFileBackedPages` | core/repair/legacy-twins.ts, core/repair/origin-twins.ts |
| 7.5 | `listLegacyOriginPairs` | core/repair/origin-twins.ts |
| 7.5 | `listOriginTwinGroups` | core/repair/origin-twins.ts |
| ? | `listActivationSuppressedPageIds` | core/trust/review.ts |
| ? | `listFlaggedPages` | core/trust/review.ts |

## Part 9: 37 members

| declaring cut | member | caller files |
|---|---|---|
| 5.1h | `pingStore` | commands/serve-http-metrics.ts |
| 5.1h | `readSlugFolderRules` | cli/enforced-member.ts |
| 5.2 | `readMigrationRederiveState` | commands/migrate-needs-rederive.ts |
| 5.3 | `findCodeDefinitions` | commands/code-def.ts |
| 5.3 | `findCodeRefChunks` | commands/code-refs.ts |
| 5.3 | `listSymbolTypesForName` | commands/code-def.ts |
| 5.3 | `readCompanyBrainEvidenceRows` | core/company-brain/evidence.ts |
| 5.3 | `readHiddenPageSlugs` | cli/enforced-member.ts |
| 5.3 | `readMemberPageReadable` | cli/enforced-member.ts |
| 5.3 | `readStoredPageLabels` | cli/enforced-member.ts |
| 5.4 | `readPageRevisionAttribution` | core/policy/store.ts |
| 5.4 | `readRowAttribution` | core/engine-swap/failback-read.ts |
| 5.5,6.3 | `listAdminClientRows` | commands/serve-http-clients.ts |
| 5.7 | `countCompanyPages` | commands/access-serves.ts |
| 5.7 | `listKeysReadingSource` | commands/access-serves.ts |
| 5.7 | `listUnboundClientIds` | commands/access-serves.ts |
| 5.7 | `readLiveAccessToken` | commands/access-serves.ts |
| 5.7 | `recordTokenSetupReads` | commands/access-serves.ts |
| 5.7 | `revokeAccessTokenById` | commands/access-serves.ts |
| 6.1 | `listLivePageSummaries` | commands/orphans.ts |
| 6.3 | `countJobsByStatus` | commands/autopilot.ts, commands/status.ts |
| 6.3 | `listRecentSourceCycleFailures` | commands/autopilot-fanout.ts |
| 6.3 | `readJobDataByIdempotencyKey` | commands/serve-http-webhooks.ts |
| 6.3 | `readLastAutopilotCycles` | commands/status.ts |
| 6.3 | `readLastCompletedJobAt` | commands/status.ts |
| 6.3 | `readWaitingQueueDepths` | commands/status.ts |
| 6.8 | `countChunkColumnCoverage` | commands/config.ts |
| 6.8 | `listRefusalBreakerRows` | core/persistence/refusal-breaker.ts |
| 6.8 | `readOldestPageCreatedAt` | core/maintenance/status.ts |
| 6.8 | `readPersistenceBrainIdText` | commands/upgrade.ts |
| 7.1 | `listFenceRowGroups` | commands/migrations/v0_32_2.ts |
| 7.4 | `readReindexSpendInputs` | core/reindex-consent.ts |
| 7.4 | `readSourceCloneRow` | core/url-clone.ts |
| 8.6 | `listWaveAppliedTakeIds` | core/calibration/undo-wave.ts |
| 8.6 | `purgeTakeNudgesByWave` | core/calibration/undo-wave.ts |
| 8.6 | `revertWaveTakeResolutions` | core/calibration/undo-wave.ts |
| 8.6 | `unapplyWaveTakeGrades` | core/calibration/undo-wave.ts |

