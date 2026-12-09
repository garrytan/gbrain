# Surface coverage ownership ledger — 291 methods

This is a read-only ownership ledger for the exact 291 methods reported by the current surface gate after its runtime-enforced `parityTest(..., { methods })` declaration union. It does not add exemptions, waivers, tests, or coverage claims.

Ownership is taken only from the closest matching unit in `/code/.plans/rust-cut-plan-source.json`, prioritizing `interface:BrainEngine / <method>`, then a typed interface-member declaration, then engine adapter/member-registration/family units. Ember caller-confirmed the three rows without a matching manifest unit as Part 6; those rows say so explicitly.

**Accounted methods:** 291

## Counts

| Owning part | Methods |
|---|---:|
| part 5 | 112 |
| part 6 | 59 |
| part 7 | 109 |
| part 8 | 11 |
| part 9 | 0 |
| uncertain | 0 |

### Parts 8 and 9 by slice

| Slice | Methods |
|---|---:|
| 8.1 | 0 |
| 8.2 | 1 |
| 8.3 | 1 |
| 8.4 | 1 |
| 8.5 | 3 |
| 8.6 | 5 |
| 8.7 | 0 |
| 9.1 | 0 |
| 9.2 | 0 |
| 9.3 | 0 |
| 9.4 | 0 |

### Exposed methods owned outside Parts 8 and 9

#### part 5 (112)

`computeFactFingerprints`, `countBrainLivePages`, `countConversationPipelinePages`, `countLegacyUnknownBySource`, `countLivePagesAtPathPrefix`, `deleteAccessGroup`, `deleteOpCheckpointPaths`, `invalidateQueryCacheRows`, `listActiveSourceIds`, `listArchivedSourceRows`, `listGitEffectsCarryingReason`, `listTimelineHistoryPages`, `listTimelineVersionWitnesses`, `listUnreviewedSyncTombstones`, `patchOauthClient`, `probeUntypedPathPrefix`, `readFactActivity`, `readIncompleteSyncReceipt`, `readIncompleteSyncReceiptRows`, `readPurgeSourceLocalPath`, `readRequestIndexStates`, `readRetrievalEvent`, `readTimelineVersionBody`, `recordRenameAlias`, `releasePurgeRedactionsForField`, `removeAccessGroupMembers`, `setAccessMemberKind`, `setSourceContextualMode`, `countKeptAtomRetirements`, `listRestorableAtoms`, `listSupportedChunkIds`, `listSymbolChunkIds`, `listSymbolLanguages`, `listWalkChunkRows`, `readSegmentRegions`, `hasSegmentedHistory`, `listLivePagesByFileName`, `listLivePagesBySourcePaths`, `listLivePagesSharingFrontmatterId`, `listStaleAtoms`, `readLivePagesByIds`, `hasSynopsisFrontmatterOverride`, `readPageViewDigest`, `readSynopsisTierSources`, `writePageViewDigest`, `deleteUnreferencedSecretEntry`, `findSecretEntryByMac`, `insertBackupSecretEntry`, `insertBackupSecretOccurrence`, `insertSecretEntry`, `insertSecretOccurrence`, `listAllowedSecretMacs`, `listSecretEntrySummaries`, `listSecretHoldingPages`, `listSecretOccurrences`, `readBackupEntryHold`, `readLiveAccessTokenScope`, `readSecretEntry`, `secretEntryExists`, `countOpenFactReasons`, `countPageVersionRows`, `deleteChunksByIds`, `listAliasOnlyPrivatePages`, `listAtomLineageRows`, `listChronicleEventVisibilityRows`, `listChunkTextsForRedaction`, `listClearDependents`, `listConceptInputRows`, `listConceptLineageRows`, `listContextualRetrievalModes`, `listLabelledPages`, `listLiveLabelRows`, `listNamedVisibilityRows`, `listOpenFactsWindow`, `listOpenTwinRows`, `listTimelineDedupRows`, `listUnembeddedChunkPages`, `listVersionBodiesForRedaction`, `markSecretEntryAllowed`, `readPageRedactionRow`, `readRawDataValue`, `readRestorePageHit`, `restoreConsolidationTie`, `setRedactedPageFields`, `setRedactedRowText`, `setRetainedVersionBody`, `tightenDatabaseFactVisibility`, `chronicleStore`, `closedLoopWithActiveFact`, `delayActiveJob`, `deleteJobAttachment`, `detachChildJob`, `failParentJob`, `getJobAttachment`, `killTimedOutJobs`, `killWallClockJobs`, `listJobAttachmentNames`, `listJobAttachments`, `listOpenJobIdsInQueue`, `listOwnedPrivateQueues`, `listRecentSynthesisCompletions`, `listStaleWaitingJobIds`, `listSynthesisCompletionKeys`, `pruneJobs`, `readJobInbox`, `readJobStats`, `readLabelGuardTiers`, `readPrivateQueueState`, `readQueueFamilyStats`, `releaseWatchdogClaim`, `resolveParentJob`, `resolveStrandedParents`

#### part 6 (59)

`countOpenJobsByOwner`, `countTtlExpiredWaiting`, `getFailedJobForRetry`, `listJobPage`, `lockOAuthClient`, `markJobWatchdogSuspect`, `setAccessTokenMinTrust`, `listRetryTrackedEffects`, `listSourceRequestsByRequestId`, `lockEffectRow`, `readAtomGeneration`, `readSourceRequestById`, `recordAtomGenerationBump`, `applyManagedSyncRetireLimits`, `countConnectorCheckpointsKeyed`, `deleteManagedSyncFailureObservation`, `deleteManagedSyncFailureRow`, `deleteManagedSyncManifest`, `deleteOrphanBinding`, `deleteOrphanConnectorCheckpoint`, `deleteStalePageWriteGateReceipts`, `expireSourceFactNow`, `listArchivedSourceIds`, `listConnectorSources`, `listManagedSyncFailureKeys`, `listManagedSyncOrphanRows`, `listOpenPassCheckpointBlockers`, `listOrphanBindings`, `listOverwriteLivePages`, `listPageAccessKeys`, `listSourceManagedSyncFailures`, `listTerminalFailureBatch`, `listVersionsAfter`, `listWorktreeBlockerRequests`, `movePageVersions`, `moveTwinFacts`, `moveTwinPageChildren`, `moveTwinRelationships`, `readFactEntitySlugById`, `readHeldHitRows`, `readLoopFactState`, `readPageVersionRow`, `readTerminalFailureGroups`, `readTrustAllowRule`, `retireManagedSyncCursor`, `retireManagedSyncPassSlugMode`, `countClaimLiftedRows`, `countReadersNoncanonicalHolds`, `countRowTrustTiers`, `countSegmentedCensusPages`, `listAtomBacklogSourceIds`, `listPersistentWriterContention`, `listReaderCandidatePages`, `listTrustClaimTargets`, `listTrustColumns`, `readFactTableCatalog`, `listActivationSuppressedPageIds`, `listFlaggedPages`, `listOrphanedAliases`

#### part 7 (109)

`countClaimConflictPairs`, `expireFactsOfGonePages`, `factsOrAliasesMayMatch`, `heldEntityPageDeleted`, `heldMoveDue`, `heldTargetPageLive`, `listAllUnarchivedSourceIds`, `listClaimConflictPairs`, `listFactHoldingRefs`, `listFactSourcePages`, `listHeldMoveRows`, `listStruckHeldRows`, `listTypedClaimFactsAtPages`, `listUnarchivedSourceRows`, `lockAgentWritebackSetting`, `readFactForForget`, `readFactWrittenDates`, `readHeldAccessState`, `readHeldConfigValue`, `readHeldPageLocation`, `readHeldRowVisibility`, `readHeldVersionsEdited`, `readLiveFactEntityPage`, `hasActiveFactText`, `hasTakeClaim`, `linkSupersededFact`, `listFactsHomeCandidates`, `listFactsToRetireFromPage`, `listFenceFactRowNums`, `listHeldHomeRows`, `listInlineVersionTexts`, `listLivePersonTitles`, `listOrphanedFenceRows`, `listRetiredFenceItems`, `listTakeRowNums`, `readClaimWithdrawal`, `readFactTrustTier`, `readLiveFactRowTier`, `readMemberPageWithdrawal`, `readPendingWriteReceipt`, `readReviewAcceptedMark`, `readSupersessionReplacement`, `readTakeRowTierByClaim`, `readWithdrawalAnchor`, `expireApprovedFacts`, `listActivePositionedFactIds`, `listPurgedPageFactCandidates`, `listVersionsByChangeReason`, `lockApprovedFacts`, `readPurgeReplaySchema`, `replaceVersionChangeReasons`, `replayPagePurges`, `restoreArchivedSource`, `setPurgeEffectData`, `detachFenceRowFacts`, `expireCapturedFacts`, `expireFactWithNote`, `expirePageFactsBySource`, `hasActiveAuditMarker`, `hasDatabaseOnlyClaim`, `insertImpactLogRow`, `linkStruckDuplicateFacts`, `listAgentSessionTakeCandidates`, `listCapturedFactsForClassification`, `listCommittedRestorePages`, `listExpiredFactIds`, `listFactRowsByIds`, `listFactsOnValidDay`, `listFenceRewriteRows`, `listInactiveTakeIds`, `listLabelFactCandidates`, `listLiveDuplicateRows`, `listOtherAttributedFactIds`, `listProjectedFenceRows`, `listRedactedFactCandidates`, `listSegmentedLabelPages`, `listSessionFactTwins`, `listSessionFactsForClassification`, `listSettledSessionFacts`, `listUnexpiredFactIds`, `lockFactRows`, `moveFactClaimDates`, `readEntityRehomeState`, `readFactRestorePage`, `readLivePageByPath`, `readMaxFactRowNum`, `readReindexSpendInputs`, `readRepairBrainId`, `readSourceCloneRow`, `reattributeSessionFacts`, `restoreExtractorFact`, `restoreRedactedFactTexts`, `retireSessionTakes`, `supersedeDuplicateFacts`, `listAcceptedTakeRemovals`, `listConnectorFencePages`, `listDateBulletPages`, `listMaterializedMarkerPages`, `listRetainedVersionBodies`, `listTakePointers`, `listTakeSupersedeReceipts`, `listTakeSupersessionCandidates`, `listTimelineMarkupRows`, `readArchivedVersionBody`, `readConfigForUpdate`, `readTakeRowTier`, `readVersionContent`, `rewriteTimelineRow`, `setTakeSupersededBy`

## Complete method table

| Method | Owning slice | Owning part | Manifest owner | Status | Manifest unit |
|---|---|---|---|---|---|
| `computeFactFingerprints` | — | part 5 | 5.1a | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / computeFactFingerprints → 5.1a` |
| `countBrainLivePages` | — | part 5 | 5.1g | confirmed | `src/core/engine.ts :: interface:BrainEngine / countBrainLivePages → 5.1g` |
| `countConversationPipelinePages` | — | part 5 | 5.1h | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / countConversationPipelinePages → 5.1h` |
| `countLegacyUnknownBySource` | — | part 5 | 5.1h | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / countLegacyUnknownBySource → 5.1h` |
| `countLivePagesAtPathPrefix` | — | part 5 | 5.1h | confirmed | `src/core/engine-members/surfaced-reads.ts :: interface:SurfacedReadMembers / countLivePagesAtPathPrefix → 5.1h` |
| `deleteAccessGroup` | — | part 5 | 5.1g | confirmed | `src/core/engine.ts :: interface:BrainEngine / deleteAccessGroup → 5.1g` |
| `deleteOpCheckpointPaths` | — | part 5 | 5.1h | confirmed | `src/core/engine.ts :: interface:BrainEngine / deleteOpCheckpointPaths → 5.1h` |
| `invalidateQueryCacheRows` | — | part 5 | 5.1h | confirmed | `src/core/engine-members/surfaced-reads.ts :: interface:SurfacedReadMembers / invalidateQueryCacheRows → 5.1h` |
| `listActiveSourceIds` | — | part 5 | 5.1g | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listActiveSourceIds → 5.1g` |
| `listArchivedSourceRows` | — | part 5 | 5.1e | confirmed | `src/core/engine-members/governance.ts :: interface:GovernanceMembers / listArchivedSourceRows → 5.1e` |
| `listGitEffectsCarryingReason` | — | part 5 | 5.1g | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listGitEffectsCarryingReason → 5.1g` |
| `listTimelineHistoryPages` | — | part 5 | 5.1e | confirmed | `src/core/engine.ts :: interface:BrainEngine / listTimelineHistoryPages → 5.1e` |
| `listTimelineVersionWitnesses` | — | part 5 | 5.1f | confirmed | `src/core/engine.ts :: interface:BrainEngine / listTimelineVersionWitnesses → 5.1f` |
| `listUnreviewedSyncTombstones` | — | part 5 | 5.1g | confirmed | `src/core/engine.ts :: interface:BrainEngine / listUnreviewedSyncTombstones → 5.1g` |
| `patchOauthClient` | — | part 5 | 5.1g | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / patchOauthClient → 5.1g` |
| `probeUntypedPathPrefix` | — | part 5 | 5.1h | confirmed | `src/core/engine-members/surfaced-reads.ts :: interface:SurfacedReadMembers / probeUntypedPathPrefix → 5.1h` |
| `readFactActivity` | — | part 5 | 5.1a | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readFactActivity → 5.1a` |
| `readIncompleteSyncReceipt` | — | part 5 | 5.1a | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / readIncompleteSyncReceipt → 5.1a` |
| `readIncompleteSyncReceiptRows` | — | part 5 | 5.1a | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / readIncompleteSyncReceiptRows → 5.1a` |
| `readPurgeSourceLocalPath` | — | part 5 | 5.1g | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readPurgeSourceLocalPath → 5.1g` |
| `readRequestIndexStates` | — | part 5 | 5.1a | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / readRequestIndexStates → 5.1a` |
| `readRetrievalEvent` | — | part 5 | 5.1d | confirmed | `src/core/engine-members/ledgers.ts :: interface:LedgerMembers / readRetrievalEvent → 5.1d` |
| `readTimelineVersionBody` | — | part 5 | 5.1f | confirmed | `src/core/engine.ts :: interface:BrainEngine / readTimelineVersionBody → 5.1f` |
| `recordRenameAlias` | — | part 5 | 5.1d | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / recordRenameAlias → 5.1d` |
| `releasePurgeRedactionsForField` | — | part 5 | 5.1a | confirmed | `src/core/engine-members/ledgers.ts :: interface:LedgerMembers / releasePurgeRedactionsForField → 5.1a` |
| `removeAccessGroupMembers` | — | part 5 | 5.1g | confirmed | `src/core/engine.ts :: interface:BrainEngine / removeAccessGroupMembers → 5.1g` |
| `setAccessMemberKind` | — | part 5 | 5.1g | confirmed | `src/core/engine.ts :: interface:BrainEngine / setAccessMemberKind → 5.1g` |
| `setSourceContextualMode` | — | part 5 | 5.1g | confirmed | `src/core/engine.ts :: interface:BrainEngine / setSourceContextualMode → 5.1g` |
| `countKeptAtomRetirements` | — | part 5 | 5.3 | confirmed | `src/core/engine.ts :: interface:BrainEngine / countKeptAtomRetirements → 5.3` |
| `listRestorableAtoms` | — | part 5 | 5.3 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listRestorableAtoms → 5.3` |
| `listSupportedChunkIds` | — | part 5 | 5.3 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / listSupportedChunkIds → 5.3` |
| `listSymbolChunkIds` | — | part 5 | 5.3 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / listSymbolChunkIds → 5.3` |
| `listSymbolLanguages` | — | part 5 | 5.3 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / listSymbolLanguages → 5.3` |
| `listWalkChunkRows` | — | part 5 | 5.3 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / listWalkChunkRows → 5.3` |
| `readSegmentRegions` | — | part 5 | 5.3 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readSegmentRegions → 5.3` |
| `hasSegmentedHistory` | — | part 5 | 5.4 | confirmed | `src/core/engine.ts :: interface:BrainEngine / hasSegmentedHistory → 5.4` |
| `listLivePagesByFileName` | — | part 5 | 5.4 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listLivePagesByFileName → 5.4` |
| `listLivePagesBySourcePaths` | — | part 5 | 5.4 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listLivePagesBySourcePaths → 5.4` |
| `listLivePagesSharingFrontmatterId` | — | part 5 | 5.4 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listLivePagesSharingFrontmatterId → 5.4` |
| `listStaleAtoms` | — | part 5 | 5.4 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listStaleAtoms → 5.4` |
| `readLivePagesByIds` | — | part 5 | 5.4 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readLivePagesByIds → 5.4` |
| `hasSynopsisFrontmatterOverride` | — | part 5 | 5.6 | confirmed | `src/core/engine.ts :: interface:BrainEngine / hasSynopsisFrontmatterOverride → 5.6` |
| `readPageViewDigest` | — | part 5 | 5.6 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readPageViewDigest → 5.6` |
| `readSynopsisTierSources` | — | part 5 | 5.6 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readSynopsisTierSources → 5.6` |
| `writePageViewDigest` | — | part 5 | 5.6 | confirmed | `src/core/engine.ts :: interface:BrainEngine / writePageViewDigest → 5.6` |
| `deleteUnreferencedSecretEntry` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / deleteUnreferencedSecretEntry → 5.7` |
| `findSecretEntryByMac` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / findSecretEntryByMac → 5.7` |
| `insertBackupSecretEntry` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / insertBackupSecretEntry → 5.7` |
| `insertBackupSecretOccurrence` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / insertBackupSecretOccurrence → 5.7` |
| `insertSecretEntry` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / insertSecretEntry → 5.7` |
| `insertSecretOccurrence` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / insertSecretOccurrence → 5.7` |
| `listAllowedSecretMacs` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / listAllowedSecretMacs → 5.7` |
| `listSecretEntrySummaries` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / listSecretEntrySummaries → 5.7` |
| `listSecretHoldingPages` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / listSecretHoldingPages → 5.7` |
| `listSecretOccurrences` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / listSecretOccurrences → 5.7` |
| `readBackupEntryHold` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / readBackupEntryHold → 5.7` |
| `readLiveAccessTokenScope` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / readLiveAccessTokenScope → 5.7` |
| `readSecretEntry` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / readSecretEntry → 5.7` |
| `secretEntryExists` | — | part 5 | 5.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / secretEntryExists → 5.7` |
| `countOpenFactReasons` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / countOpenFactReasons → 5.8` |
| `countPageVersionRows` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / countPageVersionRows → 5.8` |
| `deleteChunksByIds` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / deleteChunksByIds → 5.8` |
| `listAliasOnlyPrivatePages` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listAliasOnlyPrivatePages → 5.8` |
| `listAtomLineageRows` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listAtomLineageRows → 5.8` |
| `listChronicleEventVisibilityRows` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listChronicleEventVisibilityRows → 5.8` |
| `listChunkTextsForRedaction` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / listChunkTextsForRedaction → 5.8` |
| `listClearDependents` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listClearDependents → 5.8` |
| `listConceptInputRows` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listConceptInputRows → 5.8` |
| `listConceptLineageRows` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listConceptLineageRows → 5.8` |
| `listContextualRetrievalModes` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listContextualRetrievalModes → 5.8` |
| `listLabelledPages` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listLabelledPages → 5.8` |
| `listLiveLabelRows` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listLiveLabelRows → 5.8` |
| `listNamedVisibilityRows` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listNamedVisibilityRows → 5.8` |
| `listOpenFactsWindow` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listOpenFactsWindow → 5.8` |
| `listOpenTwinRows` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listOpenTwinRows → 5.8` |
| `listTimelineDedupRows` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / listTimelineDedupRows → 5.8` |
| `listUnembeddedChunkPages` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listUnembeddedChunkPages → 5.8` |
| `listVersionBodiesForRedaction` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / listVersionBodiesForRedaction → 5.8` |
| `markSecretEntryAllowed` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / markSecretEntryAllowed → 5.8` |
| `readPageRedactionRow` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / readPageRedactionRow → 5.8` |
| `readRawDataValue` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / readRawDataValue → 5.8` |
| `readRestorePageHit` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / readRestorePageHit → 5.8` |
| `restoreConsolidationTie` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / restoreConsolidationTie → 5.8` |
| `setRedactedPageFields` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / setRedactedPageFields → 5.8` |
| `setRedactedRowText` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / setRedactedRowText → 5.8` |
| `setRetainedVersionBody` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / setRetainedVersionBody → 5.8` |
| `tightenDatabaseFactVisibility` | — | part 5 | 5.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / tightenDatabaseFactVisibility → 5.8` |
| `chronicleStore` | — | part 5 | 5.10 | confirmed | `src/core/engine.ts :: interface:BrainEngine / chronicleStore → 5.10` |
| `closedLoopWithActiveFact` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / closedLoopWithActiveFact → 5.10` |
| `delayActiveJob` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / delayActiveJob → 5.10` |
| `deleteJobAttachment` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / deleteJobAttachment → 5.10` |
| `detachChildJob` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / detachChildJob → 5.10` |
| `failParentJob` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / failParentJob → 5.10` |
| `getJobAttachment` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / getJobAttachment → 5.10` |
| `killTimedOutJobs` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / killTimedOutJobs → 5.10` |
| `killWallClockJobs` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / killWallClockJobs → 5.10` |
| `listJobAttachmentNames` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / listJobAttachmentNames → 5.10` |
| `listJobAttachments` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / listJobAttachments → 5.10` |
| `listOpenJobIdsInQueue` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / listOpenJobIdsInQueue → 5.10` |
| `listOwnedPrivateQueues` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / listOwnedPrivateQueues → 5.10` |
| `listRecentSynthesisCompletions` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / listRecentSynthesisCompletions → 5.10` |
| `listStaleWaitingJobIds` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / listStaleWaitingJobIds → 5.10` |
| `listSynthesisCompletionKeys` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / listSynthesisCompletionKeys → 5.10` |
| `pruneJobs` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / pruneJobs → 5.10` |
| `readJobInbox` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / readJobInbox → 5.10` |
| `readJobStats` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / readJobStats → 5.10` |
| `readLabelGuardTiers` | — | part 5 | 5.10 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readLabelGuardTiers → 5.10` |
| `readPrivateQueueState` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / readPrivateQueueState → 5.10` |
| `readQueueFamilyStats` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / readQueueFamilyStats → 5.10` |
| `releaseWatchdogClaim` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / releaseWatchdogClaim → 5.10` |
| `resolveParentJob` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / resolveParentJob → 5.10` |
| `resolveStrandedParents` | — | part 5 | 5.10 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / resolveStrandedParents → 5.10` |
| `countOpenJobsByOwner` | — | part 6 | 6.3 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / countOpenJobsByOwner → 6.3` |
| `countTtlExpiredWaiting` | — | part 6 | 6.3 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / countTtlExpiredWaiting → 6.3` |
| `getFailedJobForRetry` | — | part 6 | 6.3 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / getFailedJobForRetry → 6.3` |
| `listJobPage` | — | part 6 | 6.3 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / listJobPage → 6.3` |
| `lockOAuthClient` | — | part 6 | 6.3 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / lockOAuthClient → 6.3` |
| `markJobWatchdogSuspect` | — | part 6 | 6.3 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / markJobWatchdogSuspect → 6.3` |
| `setAccessTokenMinTrust` | — | part 6 | 6.3 | confirmed | `src/core/engine-members/jobs.ts :: interface:JobsMembers / setAccessTokenMinTrust → 6.3` |
| `listRetryTrackedEffects` | — | part 6 | 6.5 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / listRetryTrackedEffects → 6.5` |
| `listSourceRequestsByRequestId` | — | part 6 | 6.5 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / listSourceRequestsByRequestId → 6.5` |
| `lockEffectRow` | — | part 6 | 6.5 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / lockEffectRow → 6.5` |
| `readAtomGeneration` | — | part 6 | 6.5 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / readAtomGeneration → 6.5` |
| `readSourceRequestById` | — | part 6 | 6.5 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / readSourceRequestById → 6.5` |
| `recordAtomGenerationBump` | — | part 6 | 6.5 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / recordAtomGenerationBump → 6.5` |
| `applyManagedSyncRetireLimits` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / applyManagedSyncRetireLimits → 6.7` |
| `countConnectorCheckpointsKeyed` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / countConnectorCheckpointsKeyed → 6.7` |
| `deleteManagedSyncFailureObservation` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / deleteManagedSyncFailureObservation → 6.7` |
| `deleteManagedSyncFailureRow` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / deleteManagedSyncFailureRow → 6.7` |
| `deleteManagedSyncManifest` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / deleteManagedSyncManifest → 6.7` |
| `deleteOrphanBinding` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / deleteOrphanBinding → 6.7` |
| `deleteOrphanConnectorCheckpoint` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / deleteOrphanConnectorCheckpoint → 6.7` |
| `deleteStalePageWriteGateReceipts` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/governance.ts :: interface:GovernanceMembers / deleteStalePageWriteGateReceipts → 6.7` |
| `expireSourceFactNow` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / expireSourceFactNow → 6.7` |
| `listArchivedSourceIds` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listArchivedSourceIds → 6.7` |
| `listConnectorSources` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listConnectorSources → 6.7` |
| `listManagedSyncFailureKeys` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listManagedSyncFailureKeys → 6.7` |
| `listManagedSyncOrphanRows` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listManagedSyncOrphanRows → 6.7` |
| `listOpenPassCheckpointBlockers` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / listOpenPassCheckpointBlockers → 6.7` |
| `listOrphanBindings` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listOrphanBindings → 6.7` |
| `listOverwriteLivePages` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listOverwriteLivePages → 6.7` |
| `listPageAccessKeys` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listPageAccessKeys → 6.7` |
| `listSourceManagedSyncFailures` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listSourceManagedSyncFailures → 6.7` |
| `listTerminalFailureBatch` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / listTerminalFailureBatch → 6.7` |
| `listVersionsAfter` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listVersionsAfter → 6.7` |
| `listWorktreeBlockerRequests` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / listWorktreeBlockerRequests → 6.7` |
| `movePageVersions` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / movePageVersions → 6.7` |
| `moveTwinFacts` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / moveTwinFacts → 6.7` |
| `moveTwinPageChildren` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / moveTwinPageChildren → 6.7` |
| `moveTwinRelationships` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / moveTwinRelationships → 6.7` |
| `readFactEntitySlugById` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readFactEntitySlugById → 6.7` |
| `readHeldHitRows` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/persistence.ts :: interface:PersistenceMembers / readHeldHitRows → 6.7` |
| `readLoopFactState` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readLoopFactState → 6.7` |
| `readPageVersionRow` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / readPageVersionRow → 6.7` |
| `readTerminalFailureGroups` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / readTerminalFailureGroups → 6.7` |
| `readTrustAllowRule` | — | part 6 | 6.7 | confirmed | `src/core/engine-members/governance.ts :: interface:GovernanceMembers / readTrustAllowRule → 6.7` |
| `retireManagedSyncCursor` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / retireManagedSyncCursor → 6.7` |
| `retireManagedSyncPassSlugMode` | — | part 6 | 6.7 | confirmed | `src/core/engine.ts :: interface:BrainEngine / retireManagedSyncPassSlugMode → 6.7` |
| `countClaimLiftedRows` | — | part 6 | 6.8 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / countClaimLiftedRows → 6.8` |
| `countReadersNoncanonicalHolds` | — | part 6 | 6.8 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / countReadersNoncanonicalHolds → 6.8` |
| `countRowTrustTiers` | — | part 6 | 6.8 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / countRowTrustTiers → 6.8` |
| `countSegmentedCensusPages` | — | part 6 | 6.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / countSegmentedCensusPages → 6.8` |
| `listAtomBacklogSourceIds` | — | part 6 | 6.8 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / listAtomBacklogSourceIds → 6.8` |
| `listPersistentWriterContention` | — | part 6 | 6.8 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / listPersistentWriterContention → 6.8` |
| `listReaderCandidatePages` | — | part 6 | 6.8 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / listReaderCandidatePages → 6.8` |
| `listTrustClaimTargets` | — | part 6 | 6.8 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / listTrustClaimTargets → 6.8` |
| `listTrustColumns` | — | part 6 | 6.8 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / listTrustColumns → 6.8` |
| `readFactTableCatalog` | — | part 6 | 6.8 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readFactTableCatalog → 6.8` |
| `countClaimConflictPairs` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / countClaimConflictPairs → 7.1` |
| `expireFactsOfGonePages` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / expireFactsOfGonePages → 7.1` |
| `factsOrAliasesMayMatch` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / factsOrAliasesMayMatch → 7.1` |
| `heldEntityPageDeleted` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / heldEntityPageDeleted → 7.1` |
| `heldMoveDue` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / heldMoveDue → 7.1` |
| `heldTargetPageLive` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / heldTargetPageLive → 7.1` |
| `listAllUnarchivedSourceIds` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listAllUnarchivedSourceIds → 7.1` |
| `listClaimConflictPairs` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listClaimConflictPairs → 7.1` |
| `listFactHoldingRefs` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listFactHoldingRefs → 7.1` |
| `listFactSourcePages` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listFactSourcePages → 7.1` |
| `listHeldMoveRows` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listHeldMoveRows → 7.1` |
| `listStruckHeldRows` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listStruckHeldRows → 7.1` |
| `listTypedClaimFactsAtPages` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listTypedClaimFactsAtPages → 7.1` |
| `listUnarchivedSourceRows` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listUnarchivedSourceRows → 7.1` |
| `lockAgentWritebackSetting` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / lockAgentWritebackSetting → 7.1` |
| `readFactForForget` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readFactForForget → 7.1` |
| `readFactWrittenDates` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readFactWrittenDates → 7.1` |
| `readHeldAccessState` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readHeldAccessState → 7.1` |
| `readHeldConfigValue` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readHeldConfigValue → 7.1` |
| `readHeldPageLocation` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readHeldPageLocation → 7.1` |
| `readHeldRowVisibility` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readHeldRowVisibility → 7.1` |
| `readHeldVersionsEdited` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readHeldVersionsEdited → 7.1` |
| `readLiveFactEntityPage` | — | part 7 | 7.1 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readLiveFactEntityPage → 7.1` |
| `hasActiveFactText` | — | part 7 | 7.2 | confirmed | `src/core/engine.ts :: interface:BrainEngine / hasActiveFactText → 7.2` |
| `hasTakeClaim` | — | part 7 | 7.2 | confirmed | `src/core/engine.ts :: interface:BrainEngine / hasTakeClaim → 7.2` |
| `linkSupersededFact` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / linkSupersededFact → 7.2` |
| `listFactsHomeCandidates` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listFactsHomeCandidates → 7.2` |
| `listFactsToRetireFromPage` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listFactsToRetireFromPage → 7.2` |
| `listFenceFactRowNums` | — | part 7 | 7.2 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listFenceFactRowNums → 7.2` |
| `listHeldHomeRows` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listHeldHomeRows → 7.2` |
| `listInlineVersionTexts` | — | part 7 | 7.2 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listInlineVersionTexts → 7.2` |
| `listLivePersonTitles` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listLivePersonTitles → 7.2` |
| `listOrphanedFenceRows` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listOrphanedFenceRows → 7.2` |
| `listRetiredFenceItems` | — | part 7 | 7.2 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listRetiredFenceItems → 7.2` |
| `listTakeRowNums` | — | part 7 | 7.2 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listTakeRowNums → 7.2` |
| `readClaimWithdrawal` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readClaimWithdrawal → 7.2` |
| `readFactTrustTier` | — | part 7 | 7.2 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readFactTrustTier → 7.2` |
| `readLiveFactRowTier` | — | part 7 | 7.2 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readLiveFactRowTier → 7.2` |
| `readMemberPageWithdrawal` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readMemberPageWithdrawal → 7.2` |
| `readPendingWriteReceipt` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readPendingWriteReceipt → 7.2` |
| `readReviewAcceptedMark` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readReviewAcceptedMark → 7.2` |
| `readSupersessionReplacement` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readSupersessionReplacement → 7.2` |
| `readTakeRowTierByClaim` | — | part 7 | 7.2 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readTakeRowTierByClaim → 7.2` |
| `readWithdrawalAnchor` | — | part 7 | 7.2 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readWithdrawalAnchor → 7.2` |
| `expireApprovedFacts` | — | part 7 | 7.3 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / expireApprovedFacts → 7.3` |
| `listActivePositionedFactIds` | — | part 7 | 7.3 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listActivePositionedFactIds → 7.3` |
| `listPurgedPageFactCandidates` | — | part 7 | 7.3 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listPurgedPageFactCandidates → 7.3` |
| `listVersionsByChangeReason` | — | part 7 | 7.3 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listVersionsByChangeReason → 7.3` |
| `lockApprovedFacts` | — | part 7 | 7.3 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / lockApprovedFacts → 7.3` |
| `readPurgeReplaySchema` | — | part 7 | 7.3 | confirmed | `src/core/engine-members/ledgers.ts :: interface:LedgerMembers / readPurgeReplaySchema → 7.3` |
| `replaceVersionChangeReasons` | — | part 7 | 7.3 | confirmed | `src/core/engine.ts :: interface:BrainEngine / replaceVersionChangeReasons → 7.3` |
| `replayPagePurges` | — | part 7 | 7.3 | confirmed | `src/core/engine-members/ledgers.ts :: interface:LedgerMembers / replayPagePurges → 7.3` |
| `restoreArchivedSource` | — | part 7 | 7.3 | confirmed | `src/core/engine-members/governance.ts :: interface:GovernanceMembers / restoreArchivedSource → 7.3` |
| `setPurgeEffectData` | — | part 7 | 7.3 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / setPurgeEffectData → 7.3` |
| `detachFenceRowFacts` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / detachFenceRowFacts → 7.4` |
| `expireCapturedFacts` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / expireCapturedFacts → 7.4` |
| `expireFactWithNote` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / expireFactWithNote → 7.4` |
| `expirePageFactsBySource` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / expirePageFactsBySource → 7.4` |
| `hasActiveAuditMarker` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / hasActiveAuditMarker → 7.4` |
| `hasDatabaseOnlyClaim` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / hasDatabaseOnlyClaim → 7.4` |
| `insertImpactLogRow` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / insertImpactLogRow → 7.4` |
| `linkStruckDuplicateFacts` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / linkStruckDuplicateFacts → 7.4` |
| `listAgentSessionTakeCandidates` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listAgentSessionTakeCandidates → 7.4` |
| `listCapturedFactsForClassification` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listCapturedFactsForClassification → 7.4` |
| `listCommittedRestorePages` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listCommittedRestorePages → 7.4` |
| `listExpiredFactIds` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listExpiredFactIds → 7.4` |
| `listFactRowsByIds` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listFactRowsByIds → 7.4` |
| `listFactsOnValidDay` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listFactsOnValidDay → 7.4` |
| `listFenceRewriteRows` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listFenceRewriteRows → 7.4` |
| `listInactiveTakeIds` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listInactiveTakeIds → 7.4` |
| `listLabelFactCandidates` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listLabelFactCandidates → 7.4` |
| `listLiveDuplicateRows` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listLiveDuplicateRows → 7.4` |
| `listOtherAttributedFactIds` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listOtherAttributedFactIds → 7.4` |
| `listProjectedFenceRows` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listProjectedFenceRows → 7.4` |
| `listRedactedFactCandidates` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listRedactedFactCandidates → 7.4` |
| `listSegmentedLabelPages` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listSegmentedLabelPages → 7.4` |
| `listSessionFactTwins` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listSessionFactTwins → 7.4` |
| `listSessionFactsForClassification` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listSessionFactsForClassification → 7.4` |
| `listSettledSessionFacts` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listSettledSessionFacts → 7.4` |
| `listUnexpiredFactIds` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / listUnexpiredFactIds → 7.4` |
| `lockFactRows` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / lockFactRows → 7.4` |
| `moveFactClaimDates` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / moveFactClaimDates → 7.4` |
| `readEntityRehomeState` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readEntityRehomeState → 7.4` |
| `readFactRestorePage` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readFactRestorePage → 7.4` |
| `readLivePageByPath` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readLivePageByPath → 7.4` |
| `readMaxFactRowNum` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readMaxFactRowNum → 7.4` |
| `readReindexSpendInputs` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/doctor.ts :: interface:DoctorMembers / readReindexSpendInputs → 7.4` |
| `readRepairBrainId` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readRepairBrainId → 7.4` |
| `readSourceCloneRow` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readSourceCloneRow → 7.4` |
| `reattributeSessionFacts` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / reattributeSessionFacts → 7.4` |
| `restoreExtractorFact` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / restoreExtractorFact → 7.4` |
| `restoreRedactedFactTexts` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / restoreRedactedFactTexts → 7.4` |
| `retireSessionTakes` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / retireSessionTakes → 7.4` |
| `supersedeDuplicateFacts` | — | part 7 | 7.4 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / supersedeDuplicateFacts → 7.4` |
| `listAcceptedTakeRemovals` | — | part 7 | 7.5 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / listAcceptedTakeRemovals → 7.5` |
| `listConnectorFencePages` | — | part 7 | 7.5 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listConnectorFencePages → 7.5` |
| `listDateBulletPages` | — | part 7 | 7.5 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listDateBulletPages → 7.5` |
| `listMaterializedMarkerPages` | — | part 7 | 7.5 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listMaterializedMarkerPages → 7.5` |
| `listRetainedVersionBodies` | — | part 7 | 7.5 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listRetainedVersionBodies → 7.5` |
| `listTakePointers` | — | part 7 | 7.5 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / listTakePointers → 7.5` |
| `listTakeSupersedeReceipts` | — | part 7 | 7.5 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / listTakeSupersedeReceipts → 7.5` |
| `listTakeSupersessionCandidates` | — | part 7 | 7.5 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / listTakeSupersessionCandidates → 7.5` |
| `listTimelineMarkupRows` | — | part 7 | 7.5 | confirmed | `src/core/engine.ts :: interface:BrainEngine / listTimelineMarkupRows → 7.5` |
| `readArchivedVersionBody` | — | part 7 | 7.5 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readArchivedVersionBody → 7.5` |
| `readConfigForUpdate` | — | part 7 | 7.5 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readConfigForUpdate → 7.5` |
| `readTakeRowTier` | — | part 7 | 7.5 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / readTakeRowTier → 7.5` |
| `readVersionContent` | — | part 7 | 7.5 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readVersionContent → 7.5` |
| `rewriteTimelineRow` | — | part 7 | 7.5 | confirmed | `src/core/engine.ts :: interface:BrainEngine / rewriteTimelineRow → 7.5` |
| `setTakeSupersededBy` | — | part 7 | 7.5 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / setTakeSupersededBy → 7.5` |
| `hasChunkImageVectors` | 8.2 | part 8 | 8.2 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / hasChunkImageVectors → 8.2` |
| `readSourcesNotReadable` | 8.3 | part 8 | 8.3 | confirmed | `src/core/engine.ts :: interface:BrainEngine / readSourcesNotReadable → 8.3` |
| `hasFactWithdrawalForSubject` | 8.4 | part 8 | 8.4 | confirmed | `src/core/engine-members/governance.ts :: interface:GovernanceMembers / hasFactWithdrawalForSubject → 8.4` |
| `deleteStaleWriteGateReceipts` | 8.5 | part 8 | 8.5 | confirmed | `src/core/engine-members/governance.ts :: interface:GovernanceMembers / deleteStaleWriteGateReceipts → 8.5` |
| `readPairFactRow` | 8.5 | part 8 | 8.5 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / readPairFactRow → 8.5` |
| `restoreSupersededFact` | 8.5 | part 8 | 8.5 | confirmed | `src/core/engine-members/facts-statements.ts :: interface:FactsStatementMembers / restoreSupersededFact → 8.5` |
| `listLatestTakeGrades` | 8.6 | part 8 | 8.6 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / listLatestTakeGrades → 8.6` |
| `listWaveAppliedTakeIds` | 8.6 | part 8 | 8.6 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / listWaveAppliedTakeIds → 8.6` |
| `readLiveTakePage` | 8.6 | part 8 | 8.6 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / readLiveTakePage → 8.6` |
| `revertWaveTakeResolutions` | 8.6 | part 8 | 8.6 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / revertWaveTakeResolutions → 8.6` |
| `unapplyWaveTakeGrades` | 8.6 | part 8 | 8.6 | confirmed | `src/core/engine-members/read-statements.ts :: interface:ReadStatementMembers / unapplyWaveTakeGrades → 8.6` |
| `listActivationSuppressedPageIds` | — | part 6 | 6 | confirmed by ruling: Ember caller-confirmed ownership ruling; manifest has no method unit. | `Ember ownership ruling` |
| `listFlaggedPages` | — | part 6 | 6 | confirmed by ruling: Ember caller-confirmed ownership ruling; manifest has no method unit. | `Ember ownership ruling` |
| `listOrphanedAliases` | — | part 6 | 6 | confirmed by ruling: Ember caller-confirmed ownership ruling; manifest has no method unit. | `Ember ownership ruling` |
