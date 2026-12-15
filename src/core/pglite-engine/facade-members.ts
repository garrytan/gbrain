import * as linkEndpointsImpl from '../engine-sql/link-endpoints.ts';
import * as decideProposals from '../engine-sql/decide-proposals.ts';
import * as chronicleReadsImpl from '../engine-sql/chronicle-reads.ts';
import * as segmentedWritesImpl from '../engine-sql/segmented-writes.ts';
import * as jobsAdmission from '../engine-sql/jobs.ts';
import * as segmentedRegionsImpl from '../engine-sql/segmented-regions.ts';
import * as catalogIdentityImpl from '../engine-sql/shared-catalog-identity.ts';
import * as originHoldDeleteImpl from '../engine-sql/origin-hold-delete.ts';
import * as staleOriginRelease from '../engine-sql/stale-origin-release.ts';
import * as originHoldsImpl from '../engine-sql/origin-holds.ts';
import * as retentionPurgeImpl from '../engine-sql/retention-purge.ts';
import type { DerivedOriginPark } from '../persistence/derived-origin-hold.ts';
import * as originPurgeReads from '../engine-sql/origin-purge-reads.ts';
import type {McpRequestLogRow} from '../engine-sql/telemetry.ts';
import * as takeProposals from '../engine-sql/take-proposals.ts';
import type {HeldRowsQuery,GuardedTakeRowsQuery} from '../engine-sql/trust-fence.ts';
import type {LegacyTokenGrantColumns,AccessTokenGrantWrite,AccessTokenPrivateAxis} from '../engine-sql/access-credentials.ts';
import type {ActiveTokenTarget} from '../engine-sql/access-credentials.ts';
import type {ActiveTokenGrantField} from '../engine-sql/access-credentials.ts';
import * as purgeSlugStores from '../engine-sql/purge-slug-stores.ts';
import type {OauthClientGrantPersist} from '../engine-sql/client-grants.ts';
import type {OauthTokenInsert} from '../engine-sql/access-credentials.ts';
import type {RelationshipKey} from '../link-relationships.ts';
import * as linkTemporalImpl from '../engine-sql/link-temporal.ts';
import * as trustFenceImpl from '../engine-sql/trust-fence.ts';
import * as fenceProjectionImpl from '../engine-sql/fence-projection.ts';
import * as withdrawalDiscoveryImpl from '../engine-sql/withdrawal-discovery.ts';
import * as withdrawalPagesImpl from '../engine-sql/withdrawal-pages.ts';
import * as pageSpendImpl from '../engine-sql/page-spend.ts';
import * as pagesImpl from '../engine-sql/pages.ts';
import * as accessGrantsImpl from '../engine-sql/access-grants.ts';
import * as factsBackstopImpl from '../engine-sql/facts-backstop.ts';
import * as jobsWake from '../engine-sql/jobs-wake.ts';
import * as timelineRepairImpl from '../engine-sql/timeline-repair-reads.ts';
import * as oauthRevocation from '../engine-sql/oauth-revocation.ts';
import * as connectorAttempts from '../engine-sql/connector-attempts.ts';
import * as clientGrants from '../engine-sql/client-grants.ts';
import * as chronicleLedger from '../engine-sql/chronicle-ledger.ts';
import * as chronicleExecutorImpl from '../engine-sql/chronicle-executor.ts';
import type {OauthCodeInsert} from '../engine-sql/access-credentials.ts';
import * as accessSetupImpl from '../engine-sql/access-setup.ts';
import * as repairPlanScansImpl from '../engine-sql/repair-plan-scans.ts';
import * as readSharedSources from '../engine-sql/read-shared-sources.ts';
import * as handoverReadsImpl from '../engine-sql/handover-reads.ts';
import * as doctorJoinImpl from '../engine-sql/doctor-join.ts';
import * as sourceArchiveImpl from '../engine-sql/source-archive.ts';
import * as pagePurgeSweepImpl from '../engine-sql/page-purge-sweep.ts';
import * as pagePurgeImpl from '../engine-sql/page-purge.ts';
import type * as AccessMembersSql from '../engine-sql/access-members.ts';
import * as renameAliasRows from '../engine-sql/rename-alias-rows.ts';
import * as accessPolicyImpl from '../engine-sql/access-policy.ts';
import * as ontologyRepairImpl from '../engine-sql/ontology-repair.ts';
import * as doctorAccImpl from '../engine-sql/doctor-acc.ts';
import * as doctorSourcesImpl from '../engine-sql/doctor-sources.ts';
import * as telemetryImpl from '../engine-sql/telemetry.ts';
import type { SearchTelemetryBucket } from '../engine-sql/telemetry.ts';
import * as retrievalFeedbackImpl from '../engine-sql/retrieval-feedback.ts';
import type { RetrievalEventInsert, RetrievalRatingBatch } from '../engine-sql/retrieval-feedback.ts';
import { runDerivationSweep } from '../page-body/segment-derive.ts';
import * as idleProbeImpl from '../engine-sql/persistence-idle-probe.ts';
import type { ExactScanOpts } from '../search/exact-scan.ts';
import type { ExactIdentityStatementOpts } from '../engine-sql/exact-identity.ts';
import type { RankCoverageStatementOpts, RankEntitiesStatementOpts } from '../engine-sql/graph-rank.ts';
import * as gitHoldsImpl from '../engine-sql/git-holds.ts';
import * as memoryMutationReads from '../engine-sql/memory-mutation-reads.ts';
import * as listReadsImpl from '../engine-sql/list-reads.ts';
import * as embeddingCatalogImpl from '../engine-sql/embedding-catalog.ts';
import * as contentSetupImpl from '../engine-sql/content-setup.ts';
import * as aliasFanoutReadsImpl from '../engine-sql/alias-fanout-reads.ts';
import * as pageWindowChunks from '../engine-sql/page-window-chunks.ts';
import * as slugSpellingsImpl from '../engine-sql/slug-spellings.ts';
import * as purgeReceiptImpl from '../engine-sql/purge-receipt.ts';
import * as fenceHoldsImpl from '../engine-sql/fence-holds.ts';
import * as remirrorEffects from '../engine-sql/segmented-mirror-effects.ts';
import * as versionReasons from '../engine-sql/version-reasons.ts';
import * as appliedWatermarkReadsImpl from '../engine-sql/applied-watermark-reads.ts';
import * as purgeStoresImpl from '../engine-sql/purge-stores.ts';
import * as syncRunReadsImpl from '../engine-sql/sync-run-reads.ts';
import * as syncAdmissionImpl from '../engine-sql/sync-admission.ts';
import type { SyncAdmissionEffectsInput } from '../engine-sql/sync-admission.ts';
import * as doctorPersistenceImpl from '../engine-sql/doctor-persistence.ts';
import * as checkpointValidationImpl from '../engine-sql/checkpoint-validation.ts';
import * as generationsImpl from '../engine-sql/derived-generations.ts';
import * as generationRepairImpl from '../engine-sql/generation-repair.ts';
import * as generationActivationsImpl from '../engine-sql/generation-activations.ts';
import * as generationLedgerImpl from '../engine-sql/generation-ledger.ts';
import * as ownerScansImpl from '../engine-sql/persistence-owner-scans.ts';
import * as pagePurgeJournalImpl from '../engine-sql/page-purge-journal.ts';
import * as groupPublishStoreImpl from '../engine-sql/group-publish-store.ts';
import * as persistenceUpkeepImpl from '../engine-sql/persistence-upkeep.ts';
import * as beliefPurgeLedgerImpl from '../engine-sql/belief-purge-ledger.ts';
import type { GitHoldRecordsQuery } from '../engine-sql/sync-hold-reads.ts';
import type { GitHoldSummaryWeights, SyncPassRowWrite } from '../engine-sql/sync-hold-store.ts';
import * as syncHoldStoreImpl from '../engine-sql/sync-hold-store.ts';
import * as syncHoldReadsImpl from '../engine-sql/sync-hold-reads.ts';
import * as managedSyncImpl from '../engine-sql/managed-sync-store.ts';
import * as topologyStoreImpl from '../engine-sql/topology-store.ts';
import * as gitDurabilityImpl from '../engine-sql/git-durability.ts';
import * as persistenceAdmissionImpl from '../engine-sql/persistence-admission.ts';
import * as fenceRepairRecordsImpl from '../engine-sql/fence-repair-records.ts';
import * as doctorCheckpointsImpl from '../engine-sql/doctor-checkpoints.ts';
import * as fenceCensusImpl from '../engine-sql/fence-census.ts';
import { moveSlugBindings, recordRenameAlias } from '../page-state/rename-alias.ts';
import type { PageReadPolicy } from '../types.ts';
import { validateSlug, contentHash, isBlankBody, rowToPage, rowToStalePage, rowToChunk, rowToSearchResult, isUndefinedTableError, warnOncePerProcess } from '../utils.ts';
import * as factsImpl from '../engine-sql/facts.ts';
import { scopedRead, unscopedExecutor } from '../engine-sql/brands.ts';
import * as pageExtractionStateImpl from '../engine-sql/page-extraction-state.ts';
import type { PageExtractionCommit, PageExtractionPipeline } from '../engine-sql/page-extraction-state.ts';
import * as extractBookkeeping from '../engine-sql/extract-bookkeeping.ts';
import * as attendancePages from '../engine-sql/attendance-pages.ts';
import * as atomBacklogImpl from '../engine-sql/atom-backlog.ts';
import * as doctorDerivedImpl from '../engine-sql/doctor-derived.ts';
import type { PageAtRevisionRef } from '../engine.ts';
import * as timelineImpl from '../engine-sql/timeline.ts';
import * as sourcesImpl from '../engine-sql/sources.ts';
import * as mentionPassImpl from '../engine-sql/mention-pass.ts';
import * as mentionReadsImpl from '../engine-sql/mention-reads.ts';
import * as pageMutationReadsImpl from '../engine-sql/page-mutation-reads.ts';
import * as syncDispatchImpl from '../engine-sql/sync-dispatch.ts';
import * as fileClaimsImpl from '../engine-sql/file-claims.ts';
import * as writeMiscImpl from '../engine-sql/write-misc.ts';
import * as persistenceStateImpl from '../engine-sql/persistence-state.ts';
import * as trustWriteGateImpl from '../engine-sql/trust-write-gate.ts';
import * as transactionSettingsImpl from '../engine-sql/transaction-settings.ts';
import * as beliefImpl from '../engine-sql/belief.ts';
import * as searchVectorImpl from '../engine-sql/search-vector.ts';
import * as accessControlImpl from '../engine-sql/access-control.ts';
import * as decideStoreImpl from '../engine-sql/decide-store.ts';
import type { BrainEngine, PageTrustLookup, RowTrustLookup } from '../engine.ts';
import type { SqlExecutor } from '../engine-sql/executor.ts';
import * as syncReasonReadsImpl from '../engine-sql/sync-reason-reads.ts';
import * as trustWithdrawalsImpl from '../engine-sql/trust-withdrawals.ts';
import * as fenceAppendTrustImpl from '../engine-sql/fence-append-trust.ts';
import * as sourceAddImpl from '../engine-sql/source-add.ts';
import * as syncAnchorImpl from '../engine-sql/sync-anchor.ts';
import * as crossEntityImpl from '../engine-sql/cross-entity-duplicate.ts';
import * as beliefLedgerImpl from '../engine-sql/belief-ledger.ts';
import * as beliefStateImpl from '../engine-sql/belief-state.ts';
import * as beliefPurgeImpl from '../engine-sql/belief-purge.ts';
import * as notifierImpl from '../engine-sql/notifier.ts';
import * as cliReadsImpl from '../engine-sql/cli-reads-import.ts';
import type { LinkPageMetadataRow } from '../engine-sql/cli-reads-import-part6a.ts';
import * as worktreeClaimImpl from '../engine-sql/worktree-claim.ts';
import type { WorktreeClaimStore } from '../engine-sql/worktree-claim.ts';
import type { WriterAdminStateOptions, WriterAdminStore } from '../engine-sql/writer-admin.ts';
import * as writerReleaseImpl from '../engine-sql/writer-release.ts';
import type { CounterColumn } from '../engine-sql/writer-release.ts';
import * as publicationJournalImpl from '../engine-sql/publication-journal.ts';
import type { StoredWorktreeManifest } from '../persistence/worktree-manifest.ts';
import * as opCheckpointImpl from '../engine-sql/op-checkpoint.ts';
import * as persistenceDeclarationImpl from '../engine-sql/persistence-declaration.ts';
import type { DurablePersistenceSettings } from '../engine-sql/persistence-declaration.ts';
import * as writeGuardsImpl from '../engine-sql/write-guards.ts';
import * as pageVisibilityImpl from '../engine-sql/page-visibility.ts';
import * as persistenceClaimsImpl from '../engine-sql/persistence-claims.ts';
import * as housekeepingImpl from '../engine-sql/persistence-housekeeping.ts';
import * as effectScansImpl from '../engine-sql/persistence-effect-scans.ts';
import * as effectWorkerImpl from '../engine-sql/persistence-effect-worker.ts';
import * as noopSettleImpl from '../engine-sql/persistence-embedding-noop-settle.ts';
import * as cliReadsOpsImpl from '../engine-sql/cli-reads-ops.ts';
import * as cliReadsRankingImpl from '../engine-sql/cli-reads-ranking.ts';
import * as retrievalCoverageImpl from '../engine-sql/retrieval-coverage.ts';
import * as dreamCycleImpl from '../engine-sql/dream-cycle.ts';
import * as writerAdminImpl from '../engine-sql/writer-admin.ts';
import * as persistenceJournalImpl from '../engine-sql/persistence-journal.ts';
import * as entityReadsImpl from '../engine-sql/entity-reads.ts';
import * as factsCycleImpl from '../engine-sql/facts-cycle.ts';
import * as factsPurgeImpl from '../engine-sql/facts-purge.ts';
import * as factsPurgePlanImpl from '../engine-sql/facts-purge-plan.ts';
import * as projectionRebuildImpl from '../engine-sql/projection-rebuild.ts';
import * as projectionQueueImpl from '../engine-sql/projection-queue.ts';
import type { ProjectionScanCursor } from '../page-state/projection-window.ts';
import * as factsRecallImpl from '../engine-sql/facts-recall.ts';
import * as factsTrustImpl from '../engine-sql/facts-trust.ts';
import * as writerVersionsImpl from '../engine-sql/writer-versions.ts';
import * as writerStatusImpl from '../engine-sql/writer-status.ts';
import * as connectGateImpl from '../engine-sql/connect-gate.ts';
import * as versionPrune from '../engine-sql/version-prune.ts';
import type { AccessMemberLookup, AccessMemberRow, AudiencePrincipalRows, MayActForVia, MemberBindingVia } from '../engine-sql/access-control.ts';
import * as oauthClients from '../engine-sql/oauth-clients.ts';
import * as takesReads from '../engine-sql/takes-reads.ts';
import * as segmentedPurgeWrites from '../engine-sql/segmented-purge-writes.ts';
import * as linkReadsImpl from '../engine-sql/link-reads.ts';
import * as chunkReadsImpl from '../engine-sql/chunk-reads.ts';
import type { UnsealedPageScope } from '../engine-sql/chunk-reads.ts';
import { ownerOnlyLineageReadable } from '../access/owner-only.ts';
import * as segmentDeriveStoreImpl from '../engine-sql/segment-derive-store.ts';
import * as accessMembersImpl from '../engine-sql/access-members.ts';
import * as accessCredentials from '../engine-sql/access-credentials.ts';
import * as accessTokens from '../engine-sql/access-tokens.ts';
import * as c1Privacy from '../engine-sql/c1-privacy.ts';
import * as c1Count from '../engine-sql/c1-count.ts';
import * as healthImpl from '../engine-sql/health.ts';
import * as sessionStateImpl from '../engine-sql/session-state.ts';
import * as effectRetryImpl from '../engine-sql/effect-retry.ts';
import * as c1FenceRowTrust from '../engine-sql/c1-fence-row-trust.ts';
import * as c1EntityCardRows from '../engine-sql/c1-entity-card-rows.ts';
import * as c1MentionCoverage from '../engine-sql/c1-mention-coverage.ts';
import * as c1EntityCardReads from '../engine-sql/c1-entity-card-reads.ts';
import * as c1NameVariants from '../engine-sql/c1-name-variants.ts';
import * as sweepReadsImpl from '../engine-sql/sweep-reads.ts';
import type { OauthClientGrantInsert, OauthTokenRung, TokenByHashCaller } from '../engine-sql/access-credentials.ts';
import type { ScopeSourceLock } from '../engine-sql/access-credentials.ts';

import type { ReservedConnection } from '../engine.ts';
import type { PageReadScope, ResolvedColumn } from '../types.ts';

// Pure method moves from pglite-engine.ts; descriptors preserve the engine receiver.
export class PgliteFacadeMembers {
  declare private readonly _pageTransaction: boolean;
  declare private readonly engineSql: SqlExecutor;
  declare private readonly rawRead: cliReadsOpsImpl.EngineRawRead;

  findPagesByTitles(titleNorms: readonly string[], sourceIds: readonly string[], types: readonly string[], opts?: { excludePrivate?: boolean }) {
    return aliasFanoutReadsImpl.findPagesByTitles(unscopedExecutor(this.engineSql, 'alias fan-out reads: master engine.executeRaw, unscoped'), titleNorms, sourceIds, types, opts);
  }
  declare private readonly untimedRead: entityReadsImpl.TimedRawRead;
  declare private readonly linkRead: ReturnType<typeof unscopedExecutor>;
  declare private readonly timelineRead: ReturnType<typeof unscopedExecutor>;
readDreamJobStatus(id: number) { return dreamCycleImpl.readDreamJobStatus(this.rawRead, id); }
    ensureDreamMapConfigRow(key: string) { return dreamCycleImpl.ensureDreamMapConfigRow(this.rawRead, key); }
    lockDreamMapConfigRow(key: string) { return dreamCycleImpl.lockDreamMapConfigRow(this.rawRead, key); }
    writeDreamMapConfigRow(key: string, value: string) { return dreamCycleImpl.writeDreamMapConfigRow(this.rawRead, key, value); }
    listDreamAtomPages(sourceId: string) { return dreamCycleImpl.listDreamAtomPages(this.rawRead, sourceId); }
    listSynthesisPageBodies(sourceId: string, slugs: string[]) { return dreamCycleImpl.listSynthesisPageBodies(this.rawRead, sourceId, slugs); }
    listHeldFenceCells(keys: readonly cliReadsOpsImpl.HeldFenceCellKey[]) { return cliReadsOpsImpl.listHeldFenceCells(this.rawRead, keys); }
    readFenceOverlayRows(page: { sourceId: string; slug: string }, incoming: readonly cliReadsOpsImpl.FenceOverlayIncomingRow[], opts: { hideHeld: boolean }) { return cliReadsOpsImpl.readFenceOverlayRows(this.rawRead, page, incoming, opts); }
    readLiveStoredBody(sourceId: string, slug: string, lock = false) { return factsCycleImpl.readLiveStoredBody(this.rawRead, sourceId, slug, lock); }

    // Facts statements, purge, withdrawal, relink and fence repair (engine-sql/facts-purge.ts), through executeRaw as before.

    countFactFingerprintLeftovers(sourceId: string, factHash: string, visibility: string, subject: string) { return factsPurgeImpl.countFactFingerprintLeftovers(this.rawRead, sourceId, factHash, visibility, subject); }
    loadPurgeTarget(id: number, sourceId: string) { return factsPurgeImpl.loadPurgeTarget(this.rawRead, id, sourceId); }
    insertFactPurge(row: factsPurgeImpl.FactPurgeInsert) { return factsPurgeImpl.insertFactPurge(this.rawRead, row); }
    insertTakePurge(row: factsPurgeImpl.TakePurgeInsert) { return factsPurgeImpl.insertTakePurge(this.rawRead, row); }
    listDerivedRows(frontier: ReadonlyArray<{ table: string; id: string }>, limit: number) { return factsPurgeImpl.listDerivedRows(this.rawRead, frontier, limit); }
    upsertPagePurges(row: factsPurgeImpl.PagePurgeUpsert) { return factsPurgeImpl.upsertPagePurges(this.rawRead, row); }
    listRequestsHoldingStagings(sourceId: string, stagingIds: readonly string[]) { return factsPurgePlanImpl.listRequestsHoldingStagings(this.rawRead, sourceId, stagingIds); }
    countPurgeProbe(probe: factsPurgePlanImpl.PurgeProbe, rows: number) { return factsPurgePlanImpl.countPurgeProbe(this.rawRead, probe, rows); }
    listPurgeProbeItems(probe: factsPurgePlanImpl.PurgeProbe & { kind: 'named' }) { return factsPurgePlanImpl.listPurgeProbeItems(this.rawRead, probe); }
    readChunkKeepState(pageId: number, provenanceModel: string | null, column: projectionRebuildImpl.KeepColumn) { return projectionRebuildImpl.readChunkKeepState(this.rawRead, pageId, provenanceModel, column); }
    clearUnkeptChunkVectors(pageId: number, provenanceModel: string | null, column: projectionRebuildImpl.KeepColumn, currentIds: readonly number[]) { return projectionRebuildImpl.clearUnkeptChunkVectors(this.rawRead, pageId, provenanceModel, column, currentIds); }
    readChunkInputHashes(pageId: number) { return projectionRebuildImpl.readChunkInputHashes(this.rawRead, pageId); }
    clearChunkEmbeddingsByIds(pageId: number, column: projectionRebuildImpl.KeepColumn, ids: readonly number[]) { return projectionRebuildImpl.clearChunkEmbeddingsByIds(this.rawRead, pageId, column, ids); }
    writeChunkInputHashes(pageId: number, ids: readonly number[], hashes: readonly string[]) { return projectionRebuildImpl.writeChunkInputHashes(this.rawRead, pageId, ids, hashes); }
    setProjectionChunkerVersion(sourceId: string, slug: string, version: number) { return projectionRebuildImpl.setProjectionChunkerVersion(this.rawRead, sourceId, slug, version); }
    hasDrainableProjectionJob(opts: { media?: boolean } = {}) { return projectionRebuildImpl.hasDrainableProjectionJob(this.rawRead, opts); }
    readChunkRowsFingerprint(pageId: number) { return projectionRebuildImpl.readChunkRowsFingerprint(this.rawRead, pageId); }
    deleteUnkeptChunks(pageId: number, keptIds: readonly number[]) { return projectionRebuildImpl.deleteUnkeptChunks(this.rawRead, pageId, keptIds); }
    listStaleChunkVectors(pageId: number, provenanceModel: string | null, column: projectionRebuildImpl.KeepColumn, currentIds: readonly number[]) { return projectionRebuildImpl.listStaleChunkVectors(this.rawRead, pageId, provenanceModel, column, currentIds); }
    clearChunkVectors(pageId: number, column: projectionRebuildImpl.KeepColumn, ids: readonly number[]) { return projectionRebuildImpl.clearChunkVectors(this.rawRead, pageId, column, ids); }
    countPendingTextChunks(pageId: number, column: projectionRebuildImpl.KeepColumn) { return projectionRebuildImpl.countPendingTextChunks(this.rawRead, pageId, column); }
    readProjectionHead(sourceId: string, slug: string) { return projectionRebuildImpl.readProjectionHead(this.rawRead, sourceId, slug); }
    isDeferredReplacementHeld(sourceId: string, slug: string, revision: string, claim: string) { return projectionRebuildImpl.isDeferredReplacementHeld(this.rawRead, sourceId, slug, revision, claim); }
    renewDeferredReplacementClaim(job: projectionRebuildImpl.ProjectionJobKey, claim: string) { return projectionRebuildImpl.renewDeferredReplacementClaim(this.rawRead, job, claim); }
    releaseDeferredReplacementClaim(slug: string, claim: string) { return projectionRebuildImpl.releaseDeferredReplacementClaim(this.rawRead, slug, claim); }
    queuePageProjectionJob(sourceId: string, slug: string, reason: string) { return projectionRebuildImpl.queuePageProjectionJob(this.rawRead, sourceId, slug, reason); }
    listPageGitEffectsForStrip(sourceId: string, slug: string) { return factsPurgeImpl.listPageGitEffectsForStrip(this.rawRead, sourceId, slug); }
    listPageChangeReasons(sourceId: string, slug: string, pageId: number) { return factsPurgeImpl.listPageChangeReasons(this.rawRead, sourceId, slug, pageId); }
    listRequestsRecordingReasons(sourceId: string, slug: string) { return factsPurgeImpl.listRequestsRecordingReasons(this.rawRead, sourceId, slug); }
    listSegmentedPageBodies(sourceId: string, limit: number) { return factsPurgeImpl.listSegmentedPageBodies(this.rawRead, sourceId, limit); }
    listSegmentedVersionBodies(sourceId: string, limit: number) { return factsPurgeImpl.listSegmentedVersionBodies(this.rawRead, sourceId, limit); }
    setPurgeProbeTimeout(ms: number) { return factsPurgeImpl.setPurgeProbeTimeout(this.rawRead, ms); }
    probePurgeDerivations(sourceId: string, needles: string[], pageIds: number[], patterns: string[], cursor: factsPurgeImpl.DerivationKey | null, rows: number) { return factsPurgeImpl.probePurgeDerivations(this.rawRead, sourceId, needles, pageIds, patterns, cursor, rows); }
    listBeliefEventsForPurgeProbe(sourceId: string, after: number) { return factsPurgeImpl.listBeliefEventsForPurgeProbe(this.rawRead, sourceId, after); }
    listFactContextsForPurgeProbe(sourceId: string, after: number) { return factsPurgeImpl.listFactContextsForPurgeProbe(this.rawRead, sourceId, after); }
    listPageSourcePathsForPurge(pageIds: number[]) { return factsPurgeImpl.listPageSourcePathsForPurge(this.rawRead, pageIds); }
    listNearestFactsForPurge(embedding: string, sourceId: string, model: string, fact: string) { return factsPurgeImpl.listNearestFactsForPurge(this.rawRead, embedding, sourceId, model, fact); }
    countLegacyDerivedPages(sourceId: string) { return factsPurgeImpl.countLegacyDerivedPages(this.rawRead, sourceId); }
    vacuumPurgedTables(withQueryCache: boolean) { return factsPurgeImpl.vacuumPurgedTables(this.rawRead, withQueryCache); }
    listPageProseHits(store: factsPurgeImpl.PageProseStore, sourceId: string, loweredNeedles: string[]) { return factsPurgeImpl.listPageProseHits(this.rawRead, store, sourceId, loweredNeedles); }
    readPurgeReceiptSourcePath(sourceId: string) { return factsPurgeImpl.readPurgeReceiptSourcePath(this.rawRead, sourceId); }
    countPagePurgeTombstones(sourceId: string, slug: string) { return factsPurgeImpl.countPagePurgeTombstones(this.rawRead, sourceId, slug); }
    readDeletePageRequest(sourceId: string, requestId: string) { return factsPurgeImpl.readDeletePageRequest(this.rawRead, sourceId, requestId); }
    listPurgeEffects(requestId: string) { return factsPurgeImpl.listPurgeEffects(this.rawRead, requestId); }
    countPurgeFingerprintResidue(sourceId: string, factHash: string, subject: string) { return factsPurgeImpl.countPurgeFingerprintResidue(this.rawRead, sourceId, factHash, subject); }
    countPurgeVersionsCarryingClaim(sourceId: string, needle: string, escaped: string, reason: string) { return factsPurgeImpl.countPurgeVersionsCarryingClaim(this.rawRead, sourceId, needle, escaped, reason); }
    countPurgeReviewRows(sourceId: string, refs: string[], factIds: number[]) { return factsPurgeImpl.countPurgeReviewRows(this.rawRead, sourceId, refs, factIds); }
    listPurgeStreamSlugs(factIds: number[]) { return factsPurgeImpl.listPurgeStreamSlugs(this.rawRead, factIds); }
    findPurgeBlockedPublication(sourceId: string, slugs: string[], ownRequest: string) { return factsPurgeImpl.findPurgeBlockedPublication(this.rawRead, sourceId, slugs, ownRequest); }
    setPurgeVersionBody(versionId: number, compiled: string, timeline: string | null) { return factsPurgeImpl.setPurgeVersionBody(this.rawRead, versionId, compiled, timeline); }
    redactVersionChangeReasons(sourceId: string, needle: string, reasonNeedle: string) { return factsPurgeImpl.redactVersionChangeReasons(this.rawRead, sourceId, needle, reasonNeedle); }
    listSegmentedVersionsForPurge(sourceId: string, needle: string, pageIds: number[], after: number) { return factsPurgeImpl.listSegmentedVersionsForPurge(this.rawRead, sourceId, needle, pageIds, after); }
    abortPurgedStagings(stagingIds: string[]) { return factsPurgeImpl.abortPurgedStagings(this.rawRead, stagingIds); }
    deletePurgedStagingParts(stagingIds: string[]) { return factsPurgeImpl.deletePurgedStagingParts(this.rawRead, stagingIds); }
    deletePageViewDigests(pageIds: number[]) { return factsPurgeImpl.deletePageViewDigests(this.rawRead, pageIds); }
    deleteUnreferencedPurgedTexts(sourceId: string, replaced: Uint8Array[], claim: string) { return factsPurgeImpl.deleteUnreferencedPurgedTexts(this.rawRead, sourceId, replaced, claim); }
    insertHoldingPagePurges(sourceId: string, visibility: string, factHash: string, requestId: string, actor: string, reason: string | null, factIds: number[]) { return factsPurgeImpl.insertHoldingPagePurges(this.rawRead, sourceId, visibility, factHash, requestId, actor, reason, factIds); }
    deletePurgeReviewQueue(sourceId: string, refs: string[]) { return factsPurgeImpl.deletePurgeReviewQueue(this.rawRead, sourceId, refs); }
    deletePurgeReviewProposals(sourceId: string, refs: string[]) { return factsPurgeImpl.deletePurgeReviewProposals(this.rawRead, sourceId, refs); }
    deletePurgeDecideProposals(sourceId: string, factIds: number[]) { return factsPurgeImpl.deletePurgeDecideProposals(this.rawRead, sourceId, factIds); }
    deletePurgeTakeProposals(sourceId: string, factHash: string) { return factsPurgeImpl.deletePurgeTakeProposals(this.rawRead, sourceId, factHash); }
    listPurgedPageRevisions(sourceId: string, pageIds: number[]) { return factsPurgeImpl.listPurgedPageRevisions(this.rawRead, sourceId, pageIds); }
    insertPurgeEffects(requestId: string, sourceId: string, data: unknown) { return factsPurgeImpl.insertPurgeEffects(this.rawRead, requestId, sourceId, data); }
    listFactProvenance(sourceId: string, ids: number[]) { return factsTrustImpl.listFactProvenance(this.rawRead, sourceId, ids); }
    expireDerivedFacts(ids: number[], sourceId: string) { return factsTrustImpl.expireDerivedFacts(this.rawRead, ids, sourceId); }
    deactivateDerivedTakes(ids: number[], sourceId: string) { return factsTrustImpl.deactivateDerivedTakes(this.rawRead, ids, sourceId); }
    softDeleteDerivedPages(ids: number[], sourceId: string) { return factsTrustImpl.softDeleteDerivedPages(this.rawRead, ids, sourceId); }
    markNeedsRederive(table: string, ids: string[], sourceId: string, requestId: string | null, reason: string, hiddenNow: string[]) { return factsTrustImpl.markNeedsRederive(this.rawRead, table, ids, sourceId, requestId, reason, hiddenNow); }
    listSlotRows(scope: factsTrustImpl.FactPoolScope, slots: ReadonlyArray<{ source_id: string; entity_slug: string; dimension: string }>, opts?: factsRecallImpl.SlotRowsOptions) { return factsRecallImpl.listSlotRows(this.rawRead, scope, slots, opts); }
    readUnslottedTransitionRows(q: factsRecallImpl.UnslottedTransitionQuery) { return factsRecallImpl.readUnslottedTransitionRows(this.rawRead, q); }
    listLinkPageMetadata(sourceId?: string): Promise<LinkPageMetadataRow[]> { return cliReadsImpl.listLinkPageMetadata(unscopedExecutor(this.engineSql, 'cli reads: link page metadata inherited unscoped executor'), sourceId); }
    listLinkPageMetadataForSlugs(sourceId: string, slugs: readonly string[]): Promise<LinkPageMetadataRow[]> { return cliReadsImpl.listLinkPageMetadataForSlugs(unscopedExecutor(this.engineSql, 'cli reads: link page metadata inherited unscoped executor'), sourceId, slugs); }
    getSourceStrictness(sourceId: string) { return persistenceStateImpl.getSourceStrictness(unscopedExecutor(this.engineSql, 'persistence: strict-source read ran unscoped through executeRaw'), sourceId); }
    readPersistenceBrainId() { return persistenceStateImpl.readPersistenceBrainId(unscopedExecutor(this.engineSql, 'persistence: brain identity read ran unscoped through executeRaw')); }
    declarePersistence(opts?: { durable?: DurablePersistenceSettings }) { return persistenceDeclarationImpl.declarePersistence(this, opts?.durable); }
    requireSynchronousCommit() { return persistenceDeclarationImpl.requireSynchronousCommit(this); }
    readLocalWriterRow(id: string, opts?: { lock?: boolean }) { return persistenceStateImpl.readLocalWriterRow(unscopedExecutor(this.engineSql, 'persistence: local writer read ran unscoped through executeRaw'), id, opts); }
    readLiveSlugAliases(sourceId: string, targets: readonly string[]) { return linkEndpointsImpl.readLiveSlugAliases(unscopedExecutor(this.engineSql, 'links: live alias preparation inherited an unscoped read'), sourceId, targets); }
    listLinkEndpointPages(sourceId: string, slugs: readonly string[], crossSourceSlugs: readonly string[]) { return linkEndpointsImpl.listLinkEndpointPages(unscopedExecutor(this.engineSql, 'links: endpoint preparation inherited an unscoped read'), sourceId, slugs, crossSourceSlugs); }
    localWriterReceiptGrant(id: string, opts?: { lock?: boolean }) { return persistenceStateImpl.localWriterReceiptGrant(unscopedExecutor(this.engineSql, 'persistence: receipt writer read ran unscoped through executeRaw'), id, opts); }
    insertLocalWriterRow(row: persistenceStateImpl.LocalWriterInsert) { return persistenceStateImpl.insertLocalWriterRow(this.engineSql, row); }
    ownsSchemaTables() { return persistenceJournalImpl.ownsSchemaTables(unscopedExecutor(this.engineSql, 'persistence: schema owner read ran unscoped through executeRaw')); }
    readJournalLimitRows() { return persistenceJournalImpl.readJournalLimitRows(unscopedExecutor(this.engineSql, 'persistence: journal limit read ran unscoped through executeRaw')); }
    readHeldPageRows<R = Record<string, unknown>>(pageIds: string[]) { return persistenceJournalImpl.readHeldPageRows<R>(unscopedExecutor(this.engineSql, 'persistence: hold read ran unscoped through executeRaw'), pageIds); }
    readHeldHitRows<R = Record<string, unknown>>(query: persistenceJournalImpl.HeldHitQuery) { return persistenceJournalImpl.readHeldHitRows<R>(unscopedExecutor(this.engineSql, 'persistence: held hit read ran unscoped through executeRaw'), query); }
    readSourcePurgeEpoch(sourceId: string) { return syncReasonReadsImpl.readSourcePurgeEpoch(this, sourceId); }
    readWriteRequest(principalKind: string, principalId: string, requestId: string) { return persistenceJournalImpl.readWriteRequest(unscopedExecutor(this.engineSql, 'persistence: request read ran unscoped through executeRaw'), principalKind, principalId, requestId); }
    readWriteRequestsByRequestIds(principalKind: string, principalId: string, requestIds: readonly string[]) { return persistenceJournalImpl.readWriteRequestsByRequestIds(unscopedExecutor(this.engineSql, 'persistence: grouped request read ran unscoped through executeRaw'), principalKind, principalId, requestIds); }
    readWriteRequestById(id: string, opts?: { signal?: AbortSignal }) { return persistenceJournalImpl.readWriteRequestById(unscopedExecutor(this.engineSql, 'persistence: request read ran unscoped through executeRaw'), id, opts); }
    readCounterRows(keys: readonly string[]) { return persistenceJournalImpl.readCounterRows(unscopedExecutor(this.engineSql, 'persistence: counter rows read ran unscoped through executeRaw'), keys); }
    readOAuthClientWriteGrant(clientId: string, opts?: { lock?: boolean }) { return persistenceJournalImpl.readOAuthClientWriteGrant(unscopedExecutor(this.engineSql, 'persistence: OAuth client grant read ran unscoped through executeRaw'), clientId, opts); }
    readAccessTokenWriteGrant(tokenId: string, opts?: { lock?: boolean }) { return persistenceJournalImpl.readAccessTokenWriteGrant(unscopedExecutor(this.engineSql, 'persistence: legacy token grant read ran unscoped through executeRaw'), tokenId, opts); }
    shareLockWriteCredential(kind: 'oauth_client' | 'legacy_token', id: string) { return persistenceJournalImpl.shareLockWriteCredential(unscopedExecutor(this.engineSql, 'persistence: credential lock ran unscoped through executeRaw'), kind, id); }
    readAdmissionRate(principal: { kind: string; id: string } | null, opts?: { sample?: boolean }) { return persistenceJournalImpl.readAdmissionRate(unscopedExecutor(this.engineSql, 'persistence: admission rate read ran unscoped through executeRaw'), principal, opts); }
    lockPersistenceCounters(keys: readonly string[]) { return persistenceJournalImpl.lockPersistenceCounters(this.engineSql, keys); }
    insertWriteRequest(row: persistenceJournalImpl.WriteRequestInsert) { return persistenceJournalImpl.insertWriteRequest(this.engineSql, row); }
    readOwnerHostBinding(worktreeId: string) { return persistenceJournalImpl.readOwnerHostBinding(unscopedExecutor(this.engineSql, 'persistence: owner binding read ran unscoped through executeRaw'), worktreeId); }
    stampWriteClaim(id: string, token: string, leaseMs: number, phaseJson: string) { return persistenceJournalImpl.stampWriteClaim(this.engineSql, id, token, leaseMs, phaseJson); }
    lockWriteRequest(id: string) { return persistenceJournalImpl.lockWriteRequest(this.engineSql, id); }
    worktreeRecoveryBlocked(worktreeId: string, excludeId: string) { return publicationJournalImpl.worktreeRecoveryBlocked(unscopedExecutor(this.engineSql, 'persistence: publication recovery recheck ran unscoped through executeRaw'), worktreeId, excludeId); }
    lockPublicationSource(sourceId: string) { return publicationJournalImpl.lockPublicationSource(this.engineSql, sourceId); }
    lockWriteRequestForPublication(id: string) { return persistenceJournalImpl.lockWriteRequest(this.engineSql, id); }
    startWriteRequestPublication(id: string) { return publicationJournalImpl.startWriteRequestPublication(this.engineSql, id); }
    lockWriteRequestsById(ids: readonly string[]) { return persistenceJournalImpl.lockWriteRequestsById(this.engineSql, ids); }
    compactTerminalIntent(compaction: persistenceJournalImpl.TerminalIntentCompaction) { return persistenceJournalImpl.compactTerminalIntent(this.engineSql, compaction); }
    completeWriteRow(completion: persistenceJournalImpl.WriteCompletion) { return persistenceJournalImpl.completeWriteRow(this.engineSql, completion); }
    insertPublicationEffects(spec: persistenceJournalImpl.PublicationEffectsSpec) { return persistenceJournalImpl.insertPublicationEffects(this.engineSql, spec); }
    readLinkEffectStates(ids: readonly string[]) { return effectScansImpl.readLinkEffectStates(this.engineSql, ids); }
    // A parked-effect retry's reads (engine-sql/effect-retry.ts).
    readSourceRequestById(sourceId: string, id: string) { return effectRetryImpl.readSourceRequestById(this.engineSql, sourceId, id); }
    listSourceRequestsByRequestId(sourceId: string, requestId: string) { return effectRetryImpl.listSourceRequestsByRequestId(this.engineSql, sourceId, requestId); }
    listRetryTrackedEffects(requestRowId: string, parkedOnly: boolean, failedCodes: readonly string[]) { return effectRetryImpl.listRetryTrackedEffects(this.engineSql, requestRowId, parkedOnly, failedCodes); }
    lockEffectRow(id: string | number) { return effectRetryImpl.lockEffectRow(this.engineSql, id); }
    readSourceMembership(sourceId: string, opts?: { lock?: boolean | 'update' }) { return persistenceClaimsImpl.readSourceMembership(this.engineSql, sourceId, opts); }
    findTopologyChanges(principalId: string, requestIds: string[]) { return persistenceClaimsImpl.findTopologyChanges(unscopedExecutor(this.engineSql, 'persistence: topology probe ran unscoped through executeRaw'), principalId, requestIds); }
    renewWriteClaim(renewal: persistenceClaimsImpl.ClaimRenewal, opts?: { signal?: AbortSignal }) { return persistenceClaimsImpl.renewWriteClaim(this.engineSql, renewal, opts); }
    releaseUnpublishedClaim(release: persistenceClaimsImpl.ClaimRelease, _opts?: { direct?: boolean }) { return persistenceClaimsImpl.releaseUnpublishedClaim(this, release); }
    readCapacityForecastInputs(opts?: { light?: boolean }) { return housekeepingImpl.readCapacityForecastInputs(unscopedExecutor(this.engineSql, 'persistence: capacity forecast read ran unscoped through executeRaw'), opts); }
    deleteProjectionJob(job: housekeepingImpl.ProjectionJobRef) { return housekeepingImpl.deleteProjectionJob(this.engineSql, job); }
    readRequestEffects(requestId: string, kind?: 'git' | 'public') { return effectScansImpl.readRequestEffects(unscopedExecutor(this.engineSql, 'persistence: receipt effect read ran unscoped through executeRaw'), requestId, kind); }
    renewEffectClaim(claim: effectWorkerImpl.EffectClaimRef, _opts?: { direct?: boolean }) { return effectWorkerImpl.renewEffectClaim(this, claim); }
    completeEffectRow(claim: effectWorkerImpl.EffectClaimRef & { outcomeJson: string }) { return effectWorkerImpl.completeEffectRow(this, claim); }
    failEffectRow(claim: effectWorkerImpl.EffectClaimRef & { reason: string }) { return effectWorkerImpl.failEffectRow(this, claim); }
    lockEffectGuard(worktreeId: string | null) { return effectWorkerImpl.lockEffectGuard(this, worktreeId); }
    readTransactionSettings(names: readonly string[]) { return transactionSettingsImpl.readTransactionSettings(unscopedExecutor(this.engineSql, 'transaction settings: read ran through the transaction executeRaw'), names); }
    setWriteContext(input: transactionSettingsImpl.WriteContextInput) { return transactionSettingsImpl.setWriteContext(this.engineSql, input); }
    readSegmentedGateEvidence(days: number) { return writerVersionsImpl.readSegmentedGateEvidence(unscopedExecutor(this.engineSql, 'writer versions: segmented gate read ran unscoped through executeRaw'), days); }
    applyTransactionSettings(names: readonly string[], values: readonly string[]) { return transactionSettingsImpl.applyTransactionSettings(this.engineSql, names, values); }
    beginSnapshotRead(opts?: { readOnly?: boolean }) { return transactionSettingsImpl.beginSnapshotRead(this, opts); }
    hasPersistenceTable(table: connectGateImpl.PersistenceTable) { return connectGateImpl.hasPersistenceTable(unscopedExecutor(this.engineSql, 'connect gate: persistence read ran unscoped through executeRaw'), table); }
    listManagedRootBindings(hostId: string, opts?: { signal?: AbortSignal }) { return connectGateImpl.listManagedRootBindings(unscopedExecutor(this.engineSql, 'connect gate: persistence read ran unscoped through executeRaw'), hostId, opts); }
    // Group A (decide store).
    readDecideState(key: string) { return decideStoreImpl.readDecideState(this, key); }
    upsertDecideState(key: string, value: string) { return decideStoreImpl.upsertDecideState(this, key, value); }
    deleteDecideState(key: string) { return decideStoreImpl.deleteDecideState(this, key); }
    ensureDecideState(key: string, value: string) { return decideStoreImpl.ensureDecideState(this, key, value); }
    insertDecideSpend(rows: readonly decideStoreImpl.DecideSpendInsert[]) { return decideStoreImpl.insertDecideSpend(this, rows); }
    dailyDecideSpend(since: Date) { return decideStoreImpl.dailyDecideSpend(this, since); }
    listDecideSpendBySlot() { return decideStoreImpl.listDecideSpendBySlot(this); }
    insertDecideReceipts(rows: readonly decideStoreImpl.DecideReceiptInsert[]) { return decideStoreImpl.insertDecideReceipts(this, rows); }
    pruneDecideReceipts(retentionDays: number) { return decideStoreImpl.pruneDecideReceipts(this, retentionDays); }
    listDecideReceiptStats(opts: { slot?: string; sinceHours: number }) { return decideStoreImpl.listDecideReceiptStats(this, opts); }
    decideSlotUsage(sinceHours: number) { return decideStoreImpl.decideSlotUsage(this, sinceHours); }
    decideConflictNoEntityCounts(sinceHours: number) { return decideStoreImpl.decideConflictNoEntityCounts(this, sinceHours); }
    listDecideReplayReceipts(slot: string, sinceHours: number) { return decideStoreImpl.listDecideReplayReceipts(this, slot, sinceHours); }
    listDecideResolvedModels(sinceHours: number) { return decideStoreImpl.listDecideResolvedModels(this, sinceHours); }
    listDecideMixedModelDecisions(sinceHours: number) { return decideStoreImpl.listDecideMixedModelDecisions(this, sinceHours); }
    insertDecideCalibration(row: decideStoreImpl.DecideCalibrationInsert) { return decideStoreImpl.insertDecideCalibration(this, row); }
    storeDecideQualification(id: number, q: decideStoreImpl.DecideQualification) { return decideStoreImpl.storeDecideQualification(this, id, q); }
    listDecideCalibrations(opts?: { slot?: string; includeRetired?: boolean }) { return decideStoreImpl.listDecideCalibrations(this, opts); }
    getDecideCalibration(id: number) { return decideStoreImpl.getDecideCalibration(this, id); }
    setDecideCalibrationRetired(id: number, retired: boolean) { return decideStoreImpl.setDecideCalibrationRetired(this, id, retired); }
    readLedgerSource(sourceId: string, opts?: { batch?: boolean }) { return beliefImpl.readLedgerSource(unscopedExecutor(this.engineSql, 'belief: ledger source probe ran unscoped through executeRaw'), sourceId, opts); }
    insertBeliefEvents(rows: readonly beliefLedgerImpl.BeliefEventInsertRow[]) { return beliefLedgerImpl.insertBeliefEvents(this.engineSql, rows); }
    markBeliefCommits(publicationIds: readonly string[]) { return beliefLedgerImpl.markBeliefCommits(this.engineSql, publicationIds); }
    readOpenBeliefLifetimes(pairs: readonly { incarnation: string; slug: string }[]) { return beliefLedgerImpl.readOpenBeliefLifetimes(unscopedExecutor(this.engineSql, 'belief: the ledger write path ran this read through executeRaw unscoped'), pairs); }
    endBeliefLifetime(lifetime: string) { return beliefLedgerImpl.endBeliefLifetime(this.engineSql, lifetime); }
    readBeliefStateRows(input: beliefStateImpl.BeliefStateRowsInput) { return beliefStateImpl.readBeliefStateRows(unscopedExecutor(this.engineSql, 'belief: the ledger state read ran this read through executeRaw unscoped'), input); }
    readBeliefFactsById(ids: readonly number[]) { return beliefStateImpl.readBeliefFactsById(unscopedExecutor(this.engineSql, 'belief: the ledger state read ran this read through executeRaw unscoped'), ids); }
    bumpSourcePurgeEpoch(sourceId: string) { return beliefPurgeImpl.bumpSourcePurgeEpoch(this.engineSql, sourceId); }
    hasBeliefEvents(sourceId: string) { return beliefPurgeImpl.hasBeliefEvents(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId); }
    countSearchVectorRows() { return searchVectorImpl.countSearchVectorRows(this); }
    private get chunkRead() { return unscopedExecutor(this.engineSql, 'chunk reads: master engine.executeRaw, unscoped'); }
    hasUnsealedPages(scope: UnsealedPageScope) { return chunkReadsImpl.hasUnsealedPages(this.chunkRead, scope); }
    resolveFrozenHits(hits: chunkReadsImpl.FrozenHitKey[], scope: PageReadScope) { return chunkReadsImpl.resolveFrozenHits(this.chunkRead, hits, scope, true); }
    async listCoveredSources(subjectKey: string) { return beliefImpl.listCoveredSources(this, subjectKey); }
    isFolderRestricted(sourceId: string, slug: string, _opts?: { timeoutMs?: number }) { return accessControlImpl.isFolderRestricted(unscopedExecutor(this.engineSql, 'access: folder rule read ran unscoped through executeRaw'), sourceId, slug); }
    readIgnoredPrivacyLabelPages(sourceId: string, scope: { slugs: readonly string[] } | { since: string }, opts?: { limit?: number; timeoutMs?: number; honorAliases?: boolean }) { return entityReadsImpl.readIgnoredPrivacyLabelPages(this.untimedRead, sourceId, scope, opts); }
    readLivePageFrontmatter(sourceId: string, slug: string, opts?: { timeoutMs?: number }) { return entityReadsImpl.readLivePageFrontmatter(this.untimedRead, sourceId, slug, opts); }
    listLocalPathSources() { return sourcesImpl.listLocalPathSources(this); }
    listSourceRoutingRows() { return sourcesImpl.listSourceRoutingRows(this); }
    countDefaultSourceSplit() { return sourcesImpl.countDefaultSourceSplit(this); }
    listImportOriginDirs(excludeSourceId: string) { return sourcesImpl.listImportOriginDirs(this, excludeSourceId); }
    sampleImportedDirSlugs(sourceId: string, dirUris: string[]) { return sourcesImpl.sampleImportedDirSlugs(this, sourceId, dirUris); }
    sampleDefaultHashTwinSlugs(targetSourceId: string) { return sourcesImpl.sampleDefaultHashTwinSlugs(this, targetSourceId); }
    readSourceRow(sourceId: string) { return sourcesImpl.readSourceRow(this, sourceId); }
    markSourceSynced(sourceId: string, opts?: sourcesImpl.SourceSyncStampOptions) { return sourcesImpl.markSourceSynced(this.engineSql, sourceId, opts); }
    readFolderAccess(readers: readonly string[]) { return accessControlImpl.readFolderAccess(this, readers); }
    readLiveMember(via: MemberBindingVia, key: string) { return accessControlImpl.readLiveMember(this, via, key); }
    readMayActFor(via: MayActForVia, key: string): Promise<string[] | string | null> { return accessControlImpl.readMayActFor(this, via, key); }
    readAudiencePrincipals(memberIds: readonly string[], groupIds: readonly string[]): Promise<AudiencePrincipalRows> { return accessControlImpl.readAudiencePrincipals(this, memberIds, groupIds); }
    readAccessMembers(by: AccessMemberLookup): Promise<AccessMemberRow[]> { return accessControlImpl.readAccessMembers(this, by); }
    readScopeSourceConfigs(ids: readonly string[], lock?: ScopeSourceLock) { return accessCredentials.readScopeSourceConfigs(this, ids, lock); }
    storeSegmentDerivationsIfLive(pageId: number, generation: number, rows: readonly segmentDeriveStoreImpl.SegmentDerivationStoreRow[]) { return segmentDeriveStoreImpl.storeSegmentDerivationsIfLive(this, pageId, generation, rows); }
    readOwnerOnlySourcesPresent() { return sourcesImpl.readOwnerOnlySourcesPresent(unscopedExecutor(this.engineSql, 'sources: the owner-only check read it unscoped through executeRaw'), ownerOnlyLineageReadable(this)); }
    readOwnerOnlySourceConfig(sourceId: string) { return sourcesImpl.readOwnerOnlySourceConfig(unscopedExecutor(this.engineSql, 'sources: the owner-only check read it unscoped through executeRaw'), sourceId); }
    lockSourceRow(sourceId: string) { return sourcesImpl.lockSourceRow(this.engineSql, sourceId); }

    async readNotifierStatusRows(sourceIds: string[] | null): Promise<notifierImpl.NotifierStatusRow[]> {
      return notifierImpl.readNotifierStatusRows(unscopedExecutor(this.engineSql, 'notifier: unscoped on master (the freshness notice read its status rows through executeRaw)'), sourceIds);
    }

    async hasNotifierCoverage(): Promise<boolean> {
      return notifierImpl.hasNotifierCoverage(this.engineSql);
    }
    async listSourceLocalPaths(): Promise<string[]> {
      return sourcesImpl.listSourceLocalPaths(unscopedExecutor(this.engineSql, 'sources: unscoped on master (the filesystem lock read it through executeRaw)'));
    }
    listSourceRecords() { return cliReadsImpl.listSourceRecords(this); }
    listActiveSourceConfigs() { return sourcesImpl.listActiveSourceConfigs(this); }
    readGuestSourceRow(sourceId: string) { return cliReadsImpl.readGuestSourceRow(this, sourceId); }

    // The CLI import and extract reads that ran unscoped through executeRaw (engine-sql/cli-reads-import.ts), on the current connection.
    private get cliReads() { return unscopedExecutor(this.engineSql, 'cli reads: the import and extract paths ran these unscoped through executeRaw'); }
    readSourceIncarnation(sourceId: string) { return cliReadsImpl.readSourceIncarnation(this.cliReads, sourceId); }
    hasCompanyBrainReceipt(sourceId: string) { return cliReadsImpl.hasCompanyBrainReceipt(this.cliReads, sourceId); }
    listGuestSourceIds(sourceIds: readonly string[]) { return cliReadsImpl.listGuestSourceIds(this.cliReads, sourceIds); }
    hasGuestSource() { return cliReadsImpl.hasGuestSource(this.cliReads); }
    readPageTrustRows(lookup: PageTrustLookup) { return cliReadsImpl.readPageTrustRows(this.cliReads, lookup); }
    readRowTrustRows(lookup: RowTrustLookup) { return cliReadsImpl.readRowTrustRows(this.cliReads, lookup); }

    /** Page-write reads (engine-sql/write-misc.ts). */
    private get writeMiscReads() { return unscopedExecutor(this.engineSql, 'write misc: page writes ran these unscoped through executeRaw'); }
    readSourceState(sourceId: string, opts?: writeMiscImpl.SourceStateOptions) { return writeMiscImpl.readSourceState(this.writeMiscReads, sourceId, opts); }
    readAdmissionSource(sourceId: string) { return writeMiscImpl.readAdmissionSource(this.writeMiscReads, sourceId); }
    sharedSkillPackTablePresent() { return writeMiscImpl.sharedSkillPackTablePresent(this.writeMiscReads); }
    listSharedSkillPackRoots(hostId: string) { return writeMiscImpl.listSharedSkillPackRoots(this.writeMiscReads, hostId); }
    getWorktreeBinding(sourceId: string, hostId: string | null) { return writeMiscImpl.getWorktreeBinding(this.writeMiscReads, sourceId, hostId); }
    worktreeClaimStore(): Promise<WorktreeClaimStore> { return worktreeClaimImpl.worktreeClaimStore(this); }
    readWriterAdminState(opts?: WriterAdminStateOptions): Promise<string> { return writerAdminImpl.readWriterAdminState(this, opts); }
    readWorktreeManifest(worktreeId: string): Promise<StoredWorktreeManifest | null> { return writerAdminImpl.readWorktreeManifest(this, worktreeId); }
    writerAdminStore(): Promise<WriterAdminStore> { return writerAdminImpl.writerAdminStore(this); }
    publicationJournalStore() { return publicationJournalImpl.publicationJournalStore(this); }
    /** The chronicle executor's ledger, campaign and event reads and writes (engine-sql/chronicle-executor.ts); on a transaction engine, in that transaction. */
    chronicleStore() { return chronicleExecutorImpl.chronicleStore(this); }
    async upsertChronicleRow(w: chronicleLedger.ChronicleRowUpsert) { return chronicleLedger.upsertChronicleRow(this, w); }
    async readChronicleRow(key: chronicleLedger.ChronicleRowKey) { return chronicleLedger.readChronicleRow(this, key); }
    async hasPendingAutoChronicleRow(sourceId: string, pageId: number, extractorVersion: number) { return chronicleLedger.hasPendingAutoChronicleRow(this, sourceId, pageId, extractorVersion); }
    async countRecentChronicleReservations() { return chronicleLedger.countRecentChronicleReservations(this); }
    async reserveChronicleJudgeSlot(limit: number, key: chronicleLedger.ChronicleJudgeKey) { return chronicleLedger.reserveChronicleJudgeSlot(this, limit, key); }
    async pruneChronicleReservations() { return chronicleLedger.pruneChronicleReservations(this); }
    async insertConfigIfAbsent(key: string, value: string) { return chronicleLedger.insertConfigIfAbsent(this, key, value); }
    async readPageTruthLead(pageId: number) { return chronicleLedger.readPageTruthLead(this, pageId); }
    addPersistenceCounters(key: string, delta: Partial<Record<CounterColumn, number>>): Promise<void> { return writerReleaseImpl.addPersistenceCounters(this, key, delta); }
    hasExtractedEvents(sourceId: string, pageId: number) { return writeMiscImpl.hasExtractedEvents(this.writeMiscReads, sourceId, pageId); }
    listActiveAccessMembers() { return writeMiscImpl.listActiveAccessMembers(this.writeMiscReads); }
    hasNonOwnerAccessHolder(ownerMemberId: string) { return writeMiscImpl.hasNonOwnerAccessHolder(this.writeMiscReads, ownerMemberId); }
    hasLabelledOnlyMember() { return writeMiscImpl.hasLabelledOnlyMember(this.writeMiscReads); }
    // Every column of every token, as `gbrain auth list` selected it (master's SELECT * rows).
    listAccessTokens() { return writeMiscImpl.listAccessTokens(this.writeMiscReads); }
    readOpCheckpointKeys(op: string, fingerprint: string) { return writeMiscImpl.readOpCheckpointKeys(this.writeMiscReads, op, fingerprint); }
    deleteOpCheckpoint(op: string, fingerprint: string) { return opCheckpointImpl.deleteOpCheckpoint(this, op, fingerprint); }
    writeOpCheckpointKeys(op: string, fingerprint: string, keys: string[]) { return opCheckpointImpl.writeOpCheckpointKeys(this, op, fingerprint, keys); }
    appendOpCheckpointPaths(op: string, fingerprint: string, paths: string[]) { return opCheckpointImpl.appendOpCheckpointPaths(this, op, fingerprint, paths); }
    deleteOpCheckpointPaths(op: string, fingerprint: string) { return opCheckpointImpl.deleteOpCheckpointPaths(this, op, fingerprint); }
    claimHousekeepingTurn(claim: housekeepingImpl.HousekeepingTurnClaim, opts?: { signal?: AbortSignal; direct?: boolean }) { return housekeepingImpl.claimHousekeepingTurn(this.engineSql, claim, { signal: opts?.signal }); }
    completeHousekeepingTurn(turn: { op: string; hostId: string }, _opts?: { direct?: boolean }) { return housekeepingImpl.completeHousekeepingTurn(this.engineSql, turn); }
    listFenceCandidateRecords(op: string, sourceIds?: readonly string[]) { return doctorCheckpointsImpl.listFenceCandidateRecords(this.rawRead, op, sourceIds); }
    listDerivedOriginParks(op: string) { return doctorCheckpointsImpl.listDerivedOriginParks(this.rawRead, op); }
    listManagedSyncBacklogHeaders() { return doctorCheckpointsImpl.listManagedSyncBacklogHeaders(this.rawRead); }
    listFenceCensusSources(sourceIds: readonly string[] | null) { return fenceCensusImpl.listFenceCensusSources(this.rawRead, sourceIds); }
    readFencePassHorizon(graceMs: number) { return fenceCensusImpl.readFencePassHorizon(this.rawRead, graceMs); }
    listFenceCensusPagesById(sourceId: string, afterId: number, limit: number) { return fenceCensusImpl.listFenceCensusPagesById(this.rawRead, sourceId, afterId, limit); }
    listFenceCensusPagesUpdated(sourceId: string, lower: string, after: { at: string; id: number } | null, limit: number) { return fenceCensusImpl.listFenceCensusPagesUpdated(this.rawRead, sourceId, lower, after, limit); }
    listLiveFencePageIds(pageIds: readonly number[]) { return fenceCensusImpl.listLiveFencePageIds(this.rawRead, pageIds); }
    readFenceScanRecord(op: string, fingerprint: string) { return fenceCensusImpl.readFenceScanRecord(this.rawRead, op, fingerprint); }
    writeFenceScanRecord(op: string, fingerprint: string, record: Parameters<typeof fenceCensusImpl.writeFenceScanRecord>[3]) { return fenceCensusImpl.writeFenceScanRecord(this.rawRead, op, fingerprint, record); }
    upsertFenceCandidatePart(op: string, fingerprint: string, ids: { sourceId: string; incarnation: string; key: string }, part: 'page' | 'file', finding: Parameters<typeof fenceCensusImpl.upsertFenceCandidatePart>[5]) { return fenceCensusImpl.upsertFenceCandidatePart(this.rawRead, op, fingerprint, ids, part, finding); }
    clearFenceCandidateParts(op: string, fingerprints: readonly string[], part: 'page' | 'file') { return fenceCensusImpl.clearFenceCandidateParts(this.rawRead, op, fingerprints, part); }
    readFenceTrendRecords(op: string, sourceIds: readonly string[], fromDay: string) { return fenceCensusImpl.readFenceTrendRecords(this.rawRead, op, sourceIds, fromDay); }
    listSourceCheckpointRecords<R>(op: string, sourceIds: readonly string[] | null) { return fenceRepairRecordsImpl.listSourceCheckpointRecords<R>(this, op, sourceIds); }
    insertOpCheckpointIfAbsent(op: string, fingerprint: string, completedKeys: readonly unknown[]) { return fenceRepairRecordsImpl.insertOpCheckpointIfAbsent(this, op, fingerprint, completedKeys); }
    upsertFenceTrendRunRecord(op: string, fingerprint: string, record: unknown) { return fenceRepairRecordsImpl.upsertFenceTrendRunRecord(this, op, fingerprint, record); }
    readWorktreeAdmission(key: persistenceAdmissionImpl.WorktreeAdmissionKey, opts?: { lockRefresh?: boolean }) { return persistenceAdmissionImpl.readWorktreeAdmission(this, key, opts); }
    completeSyncedRefresh(refreshId: string) { return persistenceAdmissionImpl.completeSyncedRefresh(this, refreshId); }
    hasDeferralRoom(worktreeId: string, capability: string, liveMs: number) { return persistenceAdmissionImpl.hasDeferralRoom(this, worktreeId, capability, liveMs); }
    readRefreshTiming(refreshId: string) { return persistenceAdmissionImpl.readRefreshTiming(this, refreshId); }
    countHeldBehindImport(sourceId: string, principal: { kind: string; id: string } | null) { return persistenceAdmissionImpl.countHeldBehindImport(this, sourceId, principal); }
    listRequestsForSlugs(sourceId: string, slugs: readonly string[], limit: number, after: string) { return pagePurgeJournalImpl.listRequestsForSlugs(this, sourceId, slugs, limit, after); }
    readJournalCeiling(sourceId: string) { return pagePurgeJournalImpl.readJournalCeiling(this, sourceId); }
    sweepJournalChunk(q: pagePurgeJournalImpl.JournalChunkQuery) { return pagePurgeJournalImpl.sweepJournalChunk(this.engineSql, q); }
    readEffectBytes(requestId: string) { return pagePurgeJournalImpl.readEffectBytes(this, requestId); }
    redactWriteRequestRow(redaction: pagePurgeJournalImpl.RequestRedaction) { return pagePurgeJournalImpl.redactWriteRequestRow(this, redaction); }
    releaseTerminalBytes(key: string, bytes: number) { return pagePurgeJournalImpl.releaseTerminalBytes(this, key, bytes); }
    listOverdueHeldWrites<R = Record<string, unknown>>(hostId: string, maxWaitMs: number, hold: ownerScansImpl.OverdueHoldKind, opts?: { signal?: AbortSignal }) { return ownerScansImpl.listOverdueHeldWrites<R>(unscopedExecutor(this.engineSql, 'persistence: overdue hold scan ran unscoped through executeRaw'), hostId, maxWaitMs, hold, opts); }
    readRefreshBarrierMaxWaitMs(opts?: { signal?: AbortSignal }) { return ownerScansImpl.readRefreshBarrierMaxWaitMs(unscopedExecutor(this.engineSql, 'persistence: refresh-barrier wait limit read ran unscoped through executeRaw'), opts); }
    lockOverdueHold(q: ownerScansImpl.OverdueHoldLock) { return ownerScansImpl.lockOverdueHold(this.engineSql, q); }
    listOwnerRecoveryHeads<R = Record<string, unknown>>(hostId: string, excluded: readonly string[], opts?: { signal?: AbortSignal; direct?: boolean }) { return ownerScansImpl.listOwnerRecoveryHeads<R>(unscopedExecutor(this.engineSql, 'persistence: owner recovery scan ran unscoped through executeRaw'), hostId, excluded, { signal: opts?.signal }); }
    listSourceLastCommits(sourceIds: readonly string[]) { return ownerScansImpl.listSourceLastCommits(unscopedExecutor(this.engineSql, 'persistence: refresh resume source read ran unscoped through executeRaw'), sourceIds); }
    listResumableRefreshes<R = Record<string, unknown>>(hostId: string, budgetMs: number) { return ownerScansImpl.listResumableRefreshes<R>(unscopedExecutor(this.engineSql, 'persistence: refresh resume scan ran unscoped through executeRaw'), hostId, budgetMs); }
    lockSourceForUpdate(sourceId: string) { return sourcesImpl.lockSourceForUpdate(this.engineSql, sourceId); }
    insertSource(row: sourcesImpl.SourceInsert) { return sourcesImpl.insertSource(this.engineSql, row); }
    readPageSizeRows(sourceId: string, maxBytes: number, slugs: readonly string[] | null) { return sourcesImpl.readPageSizeRows(unscopedExecutor(this.engineSql, 'sources: the sync size-state read ran it unscoped through executeRaw'), sourceId, maxBytes, slugs); }
    holdPageEmbedding(pageId: number, reason: string) { return sourcesImpl.holdPageEmbedding(this.engineSql, pageId, reason); }
    readLiveGenerationRow(key: generationsImpl.GenerationRowKey) { return generationsImpl.readLiveGenerationRow(this.rawRead, key); }
    readGenerationRestored(key: generationsImpl.GenerationRowKey) { return generationsImpl.readGenerationRestored(this.rawRead, key); }
    clearTieHeldGenerationRows(sourceId: string, kind: string, ownerPrefix: string) { return generationsImpl.clearTieHeldGenerationRows(this.rawRead, sourceId, kind, ownerPrefix); }
    listHeldGenerationRows(sourceIds: readonly string[], kind: string, filter: generationRepairImpl.GenerationRepairFilter) { return generationRepairImpl.listHeldGenerationRows(this.rawRead, sourceIds, kind, filter); }
    activateGenerationRows(key: generationsImpl.GenerationRowKey, liveId: number | null, row: generationsImpl.GenerationActivationRow, items: readonly generationsImpl.GenerationLedgerRow[]) { return generationsImpl.activateGenerationRows(this.rawRead, key, liveId, row, items); }
    heldGenerationRowsForInput(key: generationsImpl.GenerationRowKey, pin: string) { return generationsImpl.heldGenerationRowsForInput(this.rawRead, key, pin); }
    listHeldGenerationInputRows(kind: string) { return generationsImpl.listHeldGenerationInputRows(this.rawRead, kind); }
    readHeldGenerationContext(key: generationsImpl.GenerationRowKey, holdId: string) { return generationsImpl.readHeldGenerationContext(this.rawRead, key, holdId); }
    liveGenerationForOperation(operationId: string) { return generationsImpl.liveGenerationForOperation(this.rawRead, operationId); }
    countGenerationAttempt(key: generationsImpl.GenerationRowKey, holdId: string, code: string) { return generationsImpl.countGenerationAttempt(this.rawRead, key, holdId, code); }
    clearGenerationAttempts(holdId: string) { return generationsImpl.clearGenerationAttempts(this.rawRead, holdId); }
    readGenerationValve(key: generationsImpl.GenerationRowKey, windowKey: string) { return generationsImpl.readGenerationValve(this.rawRead, key, windowKey); }
    bumpGenerationValve(key: generationsImpl.GenerationRowKey, windowKey: string, retired: number) { return generationsImpl.bumpGenerationValve(this.rawRead, key, windowKey, retired); }
    scrubGenerationPageRows(sourceId: string, fenceKinds: readonly string[], slug: string) { return generationLedgerImpl.scrubGenerationPageRows(this.rawRead, sourceId, fenceKinds, slug); }
    scrubGenerationTextRows(sourceId: string, needles: readonly string[]) { return generationLedgerImpl.scrubGenerationTextRows(this.rawRead, sourceId, needles); }
    recordGenerationActivation(key: generationsImpl.GenerationRowKey, row: generationActivationsImpl.GenerationActivationRecord) { return generationActivationsImpl.recordGenerationActivation(this.rawRead, key, row); }
    markGenerationActivated(activationId: string, generationId: number) { return generationActivationsImpl.markGenerationActivated(this.rawRead, activationId, generationId); }
    readGenerationActivationState(activationId: string, slug: string, sourceId: string) { return generationActivationsImpl.readGenerationActivationState(this.rawRead, activationId, slug, sourceId); }
    settleGenerationMember(activationId: string, slug: string) { return generationActivationsImpl.settleGenerationMember(this.rawRead, activationId, slug); }
    listPendingGenerationMembers(sourceIds: readonly string[], kind: string | null) { return generationActivationsImpl.listPendingGenerationMembers(this.rawRead, sourceIds, kind); }
    listGenerationOrphanCandidates(sourceIds: readonly string[], kind: string | null) { return generationActivationsImpl.listGenerationOrphanCandidates(this.rawRead, sourceIds, kind); }
    listGenerationSourceIncarnations(sourceIds: readonly string[]) { return generationRepairImpl.listGenerationSourceIncarnations(this.rawRead, sourceIds); }
    readIncompleteSyncReceipt(spec: checkpointValidationImpl.IncompleteSyncReceiptSpec) { return checkpointValidationImpl.readIncompleteSyncReceipt(this, spec); }
    readOpenPassWork(spec: checkpointValidationImpl.OpenPassWorkSpec) { return checkpointValidationImpl.readOpenPassWork(this, spec); }
    readIncompleteSyncReceiptRows(spec: checkpointValidationImpl.IncompleteSyncReceiptSpec) { return checkpointValidationImpl.readIncompleteSyncReceiptRows(this, spec); }
    listCapacityCounters() { return doctorPersistenceImpl.listCapacityCounters(this.rawRead); }
    listSourceBindingsForMovement(sourceIds: string[] | null) { return doctorPersistenceImpl.listSourceBindingsForMovement(this.rawRead, sourceIds); }
    listHostCheckoutBindings(sourceIds: readonly string[], hostId: string) { return doctorPersistenceImpl.listHostCheckoutBindings(this.rawRead, sourceIds, hostId); }
    listReservationsAfter(after: string, limit: number) { return housekeepingImpl.listReservationsAfter(unscopedExecutor(this.engineSql, 'persistence: reservation sweep read ran unscoped through executeRaw'), after, limit); }
    // The settlement-time true-up (engine-sql/persistence-housekeeping.ts): the root's candidate read, the transaction's write.
    listTrueUpRequests(ids: readonly string[]) { return housekeepingImpl.listTrueUpRequests(this.engineSql, ids); }
    trueUpReservations(rows: readonly housekeepingImpl.TrueUpReservation[]) { return housekeepingImpl.trueUpReservations(this.engineSql, rows); }
    readReceiptBudget(retentionKey: string, floorDays: number) { return housekeepingImpl.readReceiptBudget(unscopedExecutor(this.engineSql, 'persistence: receipt budget read ran unscoped through executeRaw'), retentionKey, floorDays); }
    listCompactableReceipts<R = Record<string, unknown>>(retentionDays: number) { return housekeepingImpl.listCompactableReceipts<R>(unscopedExecutor(this.engineSql, 'persistence: compaction listing ran unscoped through executeRaw'), retentionDays); }
    readAdmittedWriteRequests(principalKind: string, principalId: string, requestIds: readonly string[], committedOnly: boolean) { return syncRunReadsImpl.readAdmittedWriteRequests(this, principalKind, principalId, requestIds, committedOnly); }
    writeSyncAdmissionStamp(op: string, fingerprint: string, value: string) { return syncAdmissionImpl.writeSyncAdmissionStamp(this, op, fingerprint, value); }
    readSyncAdmissionEffects(input: SyncAdmissionEffectsInput) { return syncAdmissionImpl.readSyncAdmissionEffects(this, input); }
    expireStaleWriteClaims(expiry: persistenceClaimsImpl.ClaimExpiry, opts?: { signal?: AbortSignal; direct?: boolean }) { return persistenceClaimsImpl.expireStaleWriteClaims(this.engineSql, expiry, { signal: opts?.signal }); }
    hasClaimableWrite(hostId: string, excludeRoots: string[], opts?: { priority?: boolean | null; signal?: AbortSignal }) { return persistenceClaimsImpl.hasClaimableWrite(unscopedExecutor(this.engineSql, 'persistence: claim check ran unscoped through executeRaw'), hostId, excludeRoots, opts); }
    selectClaimableWrite<R = Record<string, unknown>>(spec: persistenceClaimsImpl.ClaimHeadSpec) { return persistenceClaimsImpl.selectClaimableWrite<R>(unscopedExecutor(this.engineSql, 'persistence: FIFO head read ran unscoped through the transaction executeRaw'), spec); }
    listHostConsumerRows(hostId: string, opts?: { signal?: AbortSignal; direct?: boolean }) { return persistenceClaimsImpl.listHostConsumerRows(unscopedExecutor(this.engineSql, 'persistence: consumer rows read ran unscoped through executeRaw'), hostId, { signal: opts?.signal }); }
    stampWorktreeHeartbeats(hostId: string, opts?: { signal?: AbortSignal }) { return persistenceClaimsImpl.stampWorktreeHeartbeats(this.engineSql, hostId, opts); }
    readWriteWatermarkRow(sourceId: string) { return appliedWatermarkReadsImpl.readWriteWatermarkRow(this, sourceId); }
    readSourceCheckoutRoot(sourceId: string, hostId: string | null) { return appliedWatermarkReadsImpl.readSourceCheckoutRoot(this, sourceId, hostId); }
    readSourceMovementRows(binding: { source_id: string; worktree_id: string; source_incarnation: string }) { return appliedWatermarkReadsImpl.readSourceMovementRows(this, binding); }
    readLiveSyncJobId(sourceId: string) { return appliedWatermarkReadsImpl.readLiveSyncJobId(this, sourceId); }
    readUnembeddedPageSummary(sourceId: string, column: string) { return appliedWatermarkReadsImpl.readUnembeddedPageSummary(this, sourceId, column); }
    selectClaimableLaneHead<R = Record<string, unknown>>(spec: persistenceClaimsImpl.LaneHeadSpec) { return persistenceClaimsImpl.selectClaimableLaneHead<R>(unscopedExecutor(this.engineSql, 'persistence: lane head read ran unscoped through the transaction executeRaw'), spec); }
    chargeTransientInterruption(charge: persistenceClaimsImpl.TransientCharge) { return persistenceClaimsImpl.chargeTransientInterruption(this.engineSql, charge); }
    stampLaneHeadClaim<R = Record<string, unknown>>(stamp: persistenceClaimsImpl.LaneHeadStamp) { return persistenceClaimsImpl.stampLaneHeadClaim<R>(this.engineSql, stamp); }
    reclaimReleasedWrite<R = Record<string, unknown>>(stamp: persistenceClaimsImpl.LaneHeadStamp) { return persistenceClaimsImpl.reclaimReleasedWrite<R>(this.engineSql, stamp); }
    async listPurgeVersionBodies(query: segmentedPurgeWrites.PurgeVersionBodyQuery) { return segmentedPurgeWrites.listPurgeVersionBodies(this, query); }
    async readLatestVersionId(pageId: number) { return versionReasons.readLatestVersionId(this, pageId); }
    async stampVersionChangeReason(spec: { pageId: number; afterVersionId: number; reason: string }) { return versionReasons.stampVersionChangeReason(this, spec); }
    readBeliefTombstones(sourceId: string, factFps: readonly string[], takeFps: readonly string[]) { return beliefLedgerImpl.readBeliefTombstones(unscopedExecutor(this.engineSql, 'belief: the ledger write path ran this read through executeRaw unscoped'), sourceId, factFps, takeFps); }
    readLegacyClaimFingerprints(sourceId: string, claims: readonly string[]) { return beliefLedgerImpl.readLegacyClaimFingerprints(unscopedExecutor(this.engineSql, 'belief: the pre-v353 fingerprint probe ran this read through executeRaw unscoped'), sourceId, claims); }
    readTopologyChangeDigest(requestId: string, sourceId: string) { return persistenceClaimsImpl.readTopologyChangeDigest(unscopedExecutor(this.engineSql, 'persistence: sources add replay read ran unscoped through executeRaw'), requestId, sourceId); }
    insertTopologyChange(row: persistenceClaimsImpl.TopologyChangeInsert) { return persistenceClaimsImpl.insertTopologyChange(this.engineSql, row); }
    insertWithdrawalEffects(spec: persistenceJournalImpl.WithdrawalEffectsSpec) { return persistenceJournalImpl.insertWithdrawalEffects(this.engineSql, spec); }
    insertRemirrorEffects(requestId: string, sourceId: string, data: Record<string, unknown>) { return remirrorEffects.insertRemirrorEffects(this, requestId, sourceId, data); }
    readRemirrorEffects(requestId: string) { return remirrorEffects.readRemirrorEffects(this, requestId); }
readFactPreimages(sourceId: string, ids: readonly number[]) {
      return factsImpl.readFactPreimages(unscopedExecutor(this.engineSql, 'generation adapters: fact before-state read ran unscoped through executeRaw'), sourceId, ids);
    }
restoreFactPreimage(sourceId: string, preimage: Record<string, unknown>) {
      return factsImpl.restoreFactPreimage(this.rawRead, sourceId, preimage);
    }
listFactIdsBySourcePrefix(sourceId: string, slug: string, sourcePrefix: string) { return factsImpl.listFactIdsBySourcePrefix(this.rawRead, sourceId, slug, sourcePrefix); }
expireFactRows(sourceId: string, ids: readonly number[]) { return factsImpl.expireFactRows(this.rawRead, sourceId, ids); }

    listFenceHoldRows(sourceIds: readonly string[], kinds: readonly string[], ownerKey?: string) { return fenceHoldsImpl.listFenceHoldRows(this.rawRead, sourceIds, kinds, ownerKey); }
    lockGenerationKey(lockKey: string) { return fenceHoldsImpl.lockGenerationKey(this.rawRead, lockKey); }
    listActiveFactsForEntity(sourceId: string, entitySlug: string, limit: number) { return factsCycleImpl.listActiveFactsForEntity(this.rawRead, sourceId, entitySlug, limit); }
    readFactSubject(id: number) { return factsCycleImpl.readFactSubject(this.rawRead, id); }
    advanceSyncCheckpoint(input: sourcesImpl.SyncCheckpointAdvance) { return sourcesImpl.advanceSyncCheckpoint(this.engineSql, input); }
    readSyncAdmissionSettingRow(key: string, op: string, fingerprint: string) { return doctorCheckpointsImpl.readSyncAdmissionSettingRow(this.rawRead, key, op, fingerprint); }
    hasSegmentStorage() { return writeGuardsImpl.hasSegmentStorage(unscopedExecutor(this.engineSql, 'page body: segment storage probe ran unscoped through executeRaw')); }
    listRevivalPages(slug: string, sourceId: string | null) { return writeGuardsImpl.listRevivalPages(unscopedExecutor(this.engineSql, 'origin guard: revival read ran unscoped through executeRaw'), slug, sourceId); }
    readDatabaseClock() { return cliReadsImpl.readDatabaseClock(unscopedExecutor(this.engineSql, 'database clock read ran through executeRaw')); }
    setLocalStatementTimeout(ms: number) { return transactionSettingsImpl.setLocalStatementTimeout(this, ms); }
    readDerivationPurgeState(requestId: string) { return purgeReceiptImpl.readDerivationPurgeState(this, requestId); }
    recordDerivationPurgeRow(row: purgeReceiptImpl.DerivationPurgeRecord) { return purgeReceiptImpl.recordDerivationPurgeRow(this, row); }
    nextLivePageAfter(afterPageId: number) { return cliReadsOpsImpl.nextLivePageAfter(this.rawRead, afterPageId); }
    readFactActivity(id: number, sourceId: string) { return factsTrustImpl.readFactActivity(this.rawRead, id, sourceId); }
    readClaimWithdrawal(q: factsTrustImpl.ClaimWithdrawalQuery) { return factsTrustImpl.readClaimWithdrawal(this.rawRead, q); }
    listLexicalContestCandidates(opts: { sourceId: string; entitySlug: string; kind: string; visibility: string; pageSlug?: string; writer: import('../trust/tier.ts').TrustTier }) { return factsTrustImpl.listLexicalContestCandidates(this.rawRead, opts); }
    listRestatedPrivateCopies(opts: { sourceId: string; claim: string; entity: string | null; writer: import('../trust/tier.ts').TrustTier }) { return factsTrustImpl.listRestatedPrivateCopies(this.rawRead, opts); }
    findActiveSingleFact(opts: { sourceId: string; entitySlug: string | null; visibility: string; fact: string; attributedTo: string | null; pageSlug: string | null; remoteFloor: boolean; newest?: boolean }) { return factsPurgeImpl.findActiveSingleFact(this.rawRead, opts); }
    findActiveUnlinkedFactCopy(opts: { sourceId: string; visibility: string; fact: string; pageSlug: string | null; excludePrivate: boolean }) { return factsPurgeImpl.findActiveUnlinkedFactCopy(this.rawRead, opts); }
    listSingleFactMetadata(opts: { sourceId: string; ids: number[]; remoteFloor: boolean }) { return factsPurgeImpl.listSingleFactMetadata(this.rawRead, opts); }
    readPendingWriteReceipt(principalKind: string, principalId: string, requestId: string) { return factsTrustImpl.readPendingWriteReceipt(this.rawRead, principalKind, principalId, requestId); }
    lockSourceShared(sourceId: string) { return factsTrustImpl.lockSourceShared(this.rawRead, sourceId); }
    listFactsToRetireFromPage(sourceId: string, session: string, slug: string, pattern: string) { return factsTrustImpl.listFactsToRetireFromPage(this.rawRead, sourceId, session, slug, pattern); }
    readMemberPageWithdrawal(q: factsTrustImpl.MemberPageWithdrawalQuery) { return factsTrustImpl.readMemberPageWithdrawal(this.rawRead, q); }
    readFactVisibility(id: number, sourceId: string) { return factsTrustImpl.readFactVisibility(this.rawRead, id, sourceId); }
    readReplacementTarget(q: factsTrustImpl.ReplacementTargetQuery) { return factsTrustImpl.readReplacementTarget(this.rawRead, q); }
    readFactForForget(id: number) { return factsTrustImpl.readFactForForget(this.rawRead, id); }
    // The delete and its history marks commit together, on the engine itself too (a savepoint inside a transaction).
    pruneHoldingPageVersions(pageId: number) { return this.transaction(tx => versionPrune.pruneHoldingPageVersions(tx, pageId)); }
    pruneInlineVersionsById(page: { pageId: number; sourceId: string; slug: string; type?: string | null; keep?: number | null }, versionIds: readonly number[]) { return this.transaction(tx => versionPrune.pruneInlineVersionsById(tx, page, versionIds)); }
    countPageVersionRows(pageId: number) { return versionPrune.countPageVersionRows(this, pageId); }
    readCurrentWriteTrust() { return transactionSettingsImpl.readCurrentWriteTrust(unscopedExecutor(this.engineSql, 'transaction settings: write trust read ran through the transaction executeRaw')); }
    listLiveSlugSourceIds(slug: string) { return listReadsImpl.listLiveSlugSourceIds(this.rawRead, slug); }
    readChunkVectorColumn(column: string) { return embeddingCatalogImpl.readChunkVectorColumn(this.rawRead, column); }
    readEmbeddingIdentity() { return embeddingCatalogImpl.readEmbeddingIdentity(this.rawRead, () => this.getConfig('embedding_model')); }
    listEmbeddingStores() { return embeddingCatalogImpl.listEmbeddingStores(this.rawRead); }
    hasStoredVectors(store: embeddingCatalogImpl.EmbeddingStore) { return embeddingCatalogImpl.hasStoredVectors(this.rawRead, store); }
    readFreshContentDatabase() { return contentSetupImpl.readFreshContentDatabase(this.rawRead); }
    readContentSetupSource(sourceId: string) { return contentSetupImpl.readContentSetupSource(this.rawRead, sourceId); }
    listDerivationClaimForms(claims: readonly string[]) { return purgeReceiptImpl.listDerivationClaimForms(this, claims); }
    listFenceRetireCandidates(target: factsImpl.FenceProjectionTarget) {
      return factsImpl.listFenceRetireCandidates(unscopedExecutor(this.engineSql, 'fence projection: fact read ran unscoped through executeRaw'), target);
    }
    listUnattributedFacts(opts: { sourceIds: string[]; worldOnly: boolean; excludePrivateProvenance: boolean; limit: number; offset: number }) { return cliReadsOpsImpl.listUnattributedFacts(this.rawRead, opts); }
    async readSourceWriteRow(sourceId: string) { return memoryMutationReads.readSourceWriteRow(this, sourceId); }
    hasCoveringFactWithdrawal(sourceId: string, visibility: string, factHash: string, claim: string, subject: string) { return trustWithdrawalsImpl.hasCoveringFactWithdrawal(unscopedExecutor(this.engineSql, 'trust: the withdrawal ledger read ran through executeRaw unscoped'), sourceId, visibility, factHash, claim, subject); }
    readRequestIndexStates(names: readonly string[]) { return doctorPersistenceImpl.readRequestIndexStates(this.rawRead, names); }
    resolveChainAnchorRows(slug: string, policy: PageReadPolicy) { return listReadsImpl.resolveChainAnchorRows(this.rawRead, slug, policy); }
    probeTargetRows(slug: string, policy: PageReadPolicy, chunkManifest?: boolean) { return listReadsImpl.probeTargetRows(this.rawRead, slug, policy, chunkManifest); }
    hasSharedSkillPack(sourceId: string, incarnation: string) { return writeMiscImpl.hasSharedSkillPack(this.writeMiscReads, sourceId, incarnation); }
    async planFactPurgeTakes(spec: takesReads.PurgeTakesSpec) { return takesReads.planFactPurgeTakes(this, spec); }
    requestGitHoldRetry(sourceId: string, incarnation: string, paths: readonly string[], requestedAt: string) { return gitHoldsImpl.requestGitHoldRetry(this, sourceId, incarnation, paths, requestedAt); }
    scanExactBatch(opts: ExactScanOpts, afterPageId: number, batchPages: number, timeoutMs: number) { return cliReadsOpsImpl.scanExactBatch(this.rawRead, opts, afterPageId, batchPages, timeoutMs); }
    listExactIdentityCandidates(opts: ExactIdentityStatementOpts) { return cliReadsRankingImpl.listExactIdentityCandidates(this.rawRead, opts); }
    rankEntities(opts: RankEntitiesStatementOpts, timeoutMs: number) { return cliReadsRankingImpl.rankEntities(this.rawRead, opts, timeoutMs); }
    readRankCoverage(opts: RankCoverageStatementOpts, timeoutMs: number) { return cliReadsRankingImpl.readRankCoverage(this.rawRead, opts, timeoutMs); }
    readExactSnippetChunks(keys: readonly cliReadsOpsImpl.ExactSnippetKey[], opts: { excludePrivate: boolean }) { return cliReadsOpsImpl.readExactSnippetChunks(this.rawRead, keys, opts); }
    listExactRescanChunks(pageIds: readonly number[], opts: { excludePrivate: boolean }) { return cliReadsOpsImpl.listExactRescanChunks(this.rawRead, pageIds, opts); }
    countEmbeddingHeldPages(scope: import('../search/projection-readiness.ts').ProjectionReadinessScope, relevance: import('../search/retrieval-coverage.ts').CoverageRelevance) { return retrievalCoverageImpl.countEmbeddingHeldPages(this.rawRead, scope, relevance); }
    countPendingProjectionPages(scope: import('../search/projection-readiness.ts').ProjectionReadinessScope, relevance: import('../search/retrieval-coverage.ts').CoverageRelevance) { return retrievalCoverageImpl.countPendingProjectionPages(this.rawRead, scope, relevance); }
    projectionRebuildProgress(scope: import('../search/projection-readiness.ts').ProjectionReadinessScope) { return retrievalCoverageImpl.projectionRebuildProgress(this.rawRead, scope); }
    readProjectionReadinessGeneration() { return retrievalCoverageImpl.readProjectionReadinessGeneration(this.rawRead); }
    readProjectionReadiness(scope: import('../search/projection-readiness.ts').ProjectionReadinessScope) { return retrievalCoverageImpl.readProjectionReadiness(this.rawRead, scope); }
    readWindowChunk(chunkId: number, pageId: number) { return pageWindowChunks.readWindowChunk(this, chunkId, pageId); }
    countPageChunks(pageId: number) { return pageWindowChunks.countPageChunks(this, pageId); }
    readStoredSlugSpellings(key: string, scope: slugSpellingsImpl.StoredSpellingScope, after: string, keys?: readonly string[] | null) {
      return slugSpellingsImpl.readStoredSlugSpellings(unscopedExecutor(this.engineSql, 'slug params: the stored-spelling scan read unscoped through executeRaw'), key, scope, after, keys);
    }
    stampEffectClaim<R = Record<string, unknown>>(claim: effectWorkerImpl.EffectClaim) { return effectWorkerImpl.stampEffectClaim<R>(this, claim); }
    maxFenceRowNum(sourceId: string, slug: string) { return factsCycleImpl.maxFenceRowNum(this.rawRead, sourceId, slug); }
    selectClaimableEffect<R = Record<string, unknown>>(hostId: string, deadOwners: readonly string[]) { return effectScansImpl.selectClaimableEffect<R>(unscopedExecutor(this.engineSql, 'persistence: effect claim read ran unscoped through the transaction executeRaw'), hostId, deadOwners); }
    advanceEffectRow(claim: effectWorkerImpl.EffectClaimRef & { slug: string }) { return effectWorkerImpl.advanceEffectRow(this, claim); }
    retryEffectRow(claim: effectWorkerImpl.EffectClaimRef & { reason: string; delayMs: number }) { return effectWorkerImpl.retryEffectRow(this, claim); }
    retryBusyEffectRow(claim: effectWorkerImpl.EffectClaimRef & { dataJson: string; delayMs: number }) { return effectWorkerImpl.retryBusyEffectRow(this, claim); }
    requeueEffectRow(claim: effectWorkerImpl.EffectClaimRef & { dataJson: string; reason: string | null; delayMs: number }) { return effectWorkerImpl.requeueEffectRow(this, claim); }
    parkEffectRow(claim: effectWorkerImpl.EffectClaimRef & { dataJson: string }) { return effectWorkerImpl.parkEffectRow(this, claim); }
    readMirrorGateRows(requestIds: readonly string[]) { return effectWorkerImpl.readMirrorGateRows(this, requestIds); }
    hasRearmableTargets(requestIds: readonly string[], code: string) { return effectWorkerImpl.hasRearmableTargets(this, requestIds, code); }
    listGatedMirrorRequests(hostId: string, gateCode: string, allowedCodes: readonly string[]) { return effectScansImpl.listGatedMirrorRequests(unscopedExecutor(this.engineSql, 'persistence: gated mirror scan ran unscoped through the transaction executeRaw'), hostId, gateCode, allowedCodes); }
    listEffectRecoveries<R = Record<string, unknown>>(hostId: string, after: string | null, limit: number) { return effectScansImpl.listEffectRecoveries<R>(unscopedExecutor(this.engineSql, 'persistence: effect recovery scan ran unscoped through the transaction executeRaw'), hostId, after, limit); }
    readWriterDiagnosticRows(abandonedCutoff: string | null, excludedOrigins: readonly string[]) { return writerStatusImpl.readWriterDiagnosticRows(unscopedExecutor(this.engineSql, 'writer status: diagnostics read ran unscoped through executeRaw'), abandonedCutoff, excludedOrigins); }
    readWriterStatusRows(hostId: string | null, sourceId: string | null) { return writerStatusImpl.readWriterStatusRows(unscopedExecutor(this.engineSql, 'writer status: bindings read ran unscoped through executeRaw'), hostId, sourceId); }
    listOnboardingSources(sourceId: string | null) { return writerStatusImpl.listOnboardingSources(unscopedExecutor(this.engineSql, 'writer status: onboarding sources read ran unscoped through executeRaw'), sourceId); }
    listBlockingEffectRows(sourceId: string | null, limit: number, recoveringOnly: boolean) { return writerStatusImpl.listBlockingEffectRows(unscopedExecutor(this.engineSql, 'writer status: blocking effects read ran unscoped through executeRaw'), sourceId, limit, recoveringOnly); }
    listActiveWorktreeRefreshRows(sourceId: string | null) { return writerStatusImpl.listActiveWorktreeRefreshRows(unscopedExecutor(this.engineSql, 'writer status: active refreshes read ran unscoped through executeRaw'), sourceId); }
    listStalledCatchupRows(sourceIds: string[] | null, stallMs: number) { return doctorPersistenceImpl.listStalledCatchupRows(this.rawRead, sourceIds, stallMs); }
    listParkedGroupRows(sourceIds: string[] | null) { return doctorPersistenceImpl.listParkedGroupRows(this.rawRead, sourceIds); }
    listWriterVersions(limit: number) { return writerVersionsImpl.listWriterVersions(unscopedExecutor(this.engineSql, 'writer versions: version list ran unscoped through executeRaw'), limit); }
    probeNoopEmbeddingSettle(from: string) { return noopSettleImpl.probeNoopEmbeddingSettle(this, from); }
    lockNoopEmbeddingWindow(spec: { from: string; limit: number }) { return noopSettleImpl.lockNoopEmbeddingWindow(this, spec); }
    readNoopEmbeddingCandidates(spec: noopSettleImpl.NoopSettleCandidateSpec) { return noopSettleImpl.readNoopEmbeddingCandidates(this, spec); }
    settleNoopEmbeddingRows(ids: readonly string[]) { return noopSettleImpl.settleNoopEmbeddingRows(this, ids); }
    readStoredPageTier(sourceId: string, slug: string) { return writeGuardsImpl.readStoredPageTier(unscopedExecutor(this.engineSql, 'page write gate: stored tier read ran unscoped through executeRaw'), sourceId, slug); }
    probeIdleWork(spec: idleProbeImpl.IdleProbeSpec, opts?: { signal?: AbortSignal; lane?: ReservedConnection; direct?: boolean }) {
      return idleProbeImpl.probeIdleWork(opts?.lane ?? this, spec, { signal: opts?.signal });
    }
    relationExists(table: string) { return purgeReceiptImpl.relationExists(this, table); }
    listWantedPages(opts: { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number }) { return cliReadsOpsImpl.listWantedPages(this.rawRead, opts); }
    continueDerivationSweep(sourceId: string, opts: purgeReceiptImpl.DerivationSweepOptions, limits: purgeReceiptImpl.DerivationSweepLimits, hooks?: purgeReceiptImpl.DerivationSweepHooks) { return runDerivationSweep(this, sourceId, opts, limits, hooks); }
    readPrivateOnlySlugs(slugs: readonly string[], scope?: pageVisibilityImpl.PrivateOnlySlugScope, opts?: { includeDeleted?: boolean }) { return pageVisibilityImpl.readPrivateOnlySlugs(this.untimedRead, slugs, scope, opts); }
    isFactWithdrawn(sourceId: string, visibility: string | null, claim: string, entitySlug: string | null, memberPage: string | null) { return trustWithdrawalsImpl.isFactWithdrawn(unscopedExecutor(this.engineSql, 'trust: the withdrawn-claim check ran through executeRaw unscoped'), sourceId, visibility, claim, entitySlug, memberPage); }
    readPageTrustForFenceAppend(target: fenceAppendTrustImpl.FenceAppendPageTarget) { return fenceAppendTrustImpl.readPageTrustForFenceAppend(this, target); }
    restorePageTrust(pageId: number, trustTier: string, writeOrigin: string | null) { return fenceAppendTrustImpl.restorePageTrust(this, pageId, trustTier, writeOrigin); }
    readSourceIdAndPath(sourceId: string) { return sourceAddImpl.readSourceIdAndPath(this, sourceId); }
    listOtherSourcePaths(sourceId: string) { return sourceAddImpl.listOtherSourcePaths(this, sourceId); }
    insertPathSource(row: sourceAddImpl.PathSourceInsert) { return sourceAddImpl.insertPathSource(this, row); }
    attachSourceLocalPath(sourceId: string, localPath: string, name: string | null, federated: boolean | null) { return sourceAddImpl.attachSourceLocalPath(this, sourceId, localPath, name, federated); }
    readAddedSourceRow(sourceId: string) { return sourceAddImpl.readAddedSourceRow(this, sourceId); }
    readClientOpUsageRows(days: number) { return sourceAddImpl.readClientOpUsageRows(this, days); }
    readSourceSyncAnchor(sourceId: string, which: syncAnchorImpl.SourceSyncAnchor) { return syncAnchorImpl.readSourceSyncAnchor(this, sourceId, which); }
    readSourceAnchorPath(sourceId: string) { return syncAnchorImpl.readSourceAnchorPath(this, sourceId); }
    setSourceAnchorPath(sourceId: string, localPath: string) { return syncAnchorImpl.setSourceAnchorPath(this, sourceId, localPath); }
    findCrossEntityExactCandidates(q: crossEntityImpl.CrossEntityExactQuery) { return crossEntityImpl.findCrossEntityExactCandidates(this, q); }
    readFactEmbeddingForDuplicate(sourceId: string, savedId: number) { return crossEntityImpl.readFactEmbeddingForDuplicate(this, sourceId, savedId); }
    findCrossEntitySemanticCandidates(q: crossEntityImpl.CrossEntitySemanticQuery) { return crossEntityImpl.findCrossEntitySemanticCandidates(this, q); }
    listFactWithdrawalDates(sourceId: string, claims: readonly trustWithdrawalsImpl.WithdrawalClaimRow[], subject: string | null) { return trustWithdrawalsImpl.listFactWithdrawalDates(unscopedExecutor(this.engineSql, 'trust: the withdrawal and purge ledger read ran through executeRaw unscoped'), sourceId, claims, subject); }
    readPageHiddenFromCaller(sourceId: string, slug: string, opts: { policy: pageVisibilityImpl.PagePolicyPart }) { return pageVisibilityImpl.readPageHiddenFromCaller(unscopedExecutor(this.engineSql, 'page visibility: caller policy read ran unscoped through executeRaw'), sourceId, slug, opts); }
    readCallerPageAccess(pages: readonly { source_id: string; slug: string }[], opts: { policy: pageVisibilityImpl.PagePolicyPart }) { return pageVisibilityImpl.readCallerPageAccess(unscopedExecutor(this.engineSql, 'page visibility: caller policy read ran unscoped through executeRaw'), pages, opts); }
    readPageWorldVisible(sourceId: string, slug: string) { return pageVisibilityImpl.readPageWorldVisible(unscopedExecutor(this.engineSql, 'page visibility: world-visibility read ran unscoped through executeRaw'), sourceId, slug); }
    moveFactWithdrawalSubject(sourceId: string, oldSlug: string, newSlug: string) { return trustWithdrawalsImpl.moveFactWithdrawalSubject(this.engineSql, sourceId, oldSlug, newSlug); }
    async readFactWithdrawalClaim(spec: import('../engine.ts').FactWithdrawalClaimSpec) { return memoryMutationReads.readFactWithdrawalClaim(this, spec); }
    countOauthAccessTokens(from: number, to: number | null) { return accessCredentials.countOauthAccessTokens(this, from, to); }
    async insertAccessToken(row: accessTokens.AccessTokenInsert) { return accessTokens.insertAccessToken(this, row); }
    readLiveAccessTokenScope(id: string) { return c1Privacy.readLiveAccessTokenScope(this, id); }
    readLabelGuardTiers(pageId: number) { return c1Privacy.readLabelGuardTiers(this, pageId); }
    countBrainLivePages() { return c1Count.countBrainLivePages(this); }
    async readBrainMaturity() { return healthImpl.readBrainMaturity(unscopedExecutor(this.engineSql, 'search reads: master engine.executeRaw, unscoped')); }
    // Session state runs through this engine's executeRaw, as context/session-state.ts did (engine-sql/session-state.ts).
    upsertSessionState(sourceId: string, clientId: string, sessionId: string, write: sessionStateImpl.SessionStateWrite) { return sessionStateImpl.upsertSessionState(this, sourceId, clientId, sessionId, write); }
    readSessionCursor(sourceId: string, clientId: string, sessionId: string) { return sessionStateImpl.readSessionCursor(this, sourceId, clientId, sessionId); }
    readDeltaSessionRow(sourceId: string, clientId: string, sessionId: string) { return sessionStateImpl.readDeltaSessionRow(this, sourceId, clientId, sessionId); }
    readCheckpointManifestRow(sourceId: string, clientId: string, sessionId: string) { return sessionStateImpl.readCheckpointManifestRow(this, sourceId, clientId, sessionId); }
    writeCheckpointManifest(sourceId: string, clientId: string, sessionId: string, manifest: readonly unknown[]) { return sessionStateImpl.writeCheckpointManifest(this, sourceId, clientId, sessionId, manifest); }
    ageOutSessionState(olderThanDays: number) { return sessionStateImpl.ageOutSessionState(this, olderThanDays); }
    capSessionStatePerClient(maxRowsPerClient: number) { return sessionStateImpl.capSessionStatePerClient(this, maxRowsPerClient); }
    listFenceRowTrust(keys: readonly c1FenceRowTrust.FenceRowKey[]) { return c1FenceRowTrust.listFenceRowTrust(this.rawRead, keys); }
    readEntityCardRows(sourceId: string, match: c1EntityCardRows.EntityCardMatch, opts?: { excludePrivate?: boolean }) { return c1EntityCardRows.readEntityCardRows(unscopedExecutor(this.engineSql, 'entities: entity card candidates ran unscoped through executeRaw'), sourceId, match, opts); }
    readMentionIndexStatus(sourceIds: readonly string[]) { return c1MentionCoverage.readMentionIndexStatus(unscopedExecutor(this.engineSql, 'entities: mention-index status ran unscoped through executeRaw'), sourceIds); }
    countLivePagesInSource(sourceId: string, opts?: c1MentionCoverage.CoverageCountOpts) { return c1MentionCoverage.countLivePagesInSource(unscopedExecutor(this.engineSql, 'entities: live-page count ran unscoped through executeRaw'), sourceId, opts); }
    countMentionDueSince(sourceId: string, since: string, mentionVersion: number, opts?: c1MentionCoverage.CoverageCountOpts) { return c1MentionCoverage.countMentionDueSince(unscopedExecutor(this.engineSql, 'entities: mention due-since count ran unscoped through executeRaw'), sourceId, since, mentionVersion, opts); }
    recountMentionIndexStatus(sourceId: string, recount: c1MentionCoverage.MentionIndexRecount) { return c1MentionCoverage.recountMentionIndexStatus(this.engineSql, sourceId, recount); }
    countPagesDueForMentions(q: c1MentionCoverage.MentionDueQuery) { return c1MentionCoverage.countPagesDueForMentions(unscopedExecutor(this.engineSql, 'entities: mention-due count ran unscoped through executeRaw'), q); }
    countPagesDueForMentionsAt(q: c1MentionCoverage.MentionDueQuery) { return c1MentionCoverage.countPagesDueForMentionsAt(unscopedExecutor(this.engineSql, 'entities: mention-due count ran unscoped through executeRaw'), q); }
    countInboundLinks(slug: string, sourceId: string, opts: { excludePrivate: boolean; originSameSource: boolean }) { return c1EntityCardReads.countInboundLinks(unscopedExecutor(this.engineSql, 'link reads: master engine.executeRaw, unscoped'), slug, sourceId, opts); }
    readEntityInboundEdges(slug: string, sourceId: string, opts: { excludePrivate: boolean; originSameSource: boolean }) { return c1EntityCardReads.readEntityInboundEdges(unscopedExecutor(this.engineSql, 'link reads: master engine.executeRaw, unscoped'), slug, sourceId, opts); }
    countWorldFacts(opts: c1EntityCardReads.EntityFactCountOpts) { return c1EntityCardReads.countWorldFacts(this.rawRead, opts); }
    listNameVariantCandidates(sourceId: string, q: c1NameVariants.NameVariantCandidateQuery) { return c1NameVariants.listNameVariantCandidates(unscopedExecutor(this.engineSql, 'entities: name variant candidates ran unscoped through executeRaw'), sourceId, q); }
    listVisibleNameVariantCandidates(sourceId: string, q: c1NameVariants.NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }) { return c1NameVariants.listVisibleNameVariantCandidates(unscopedExecutor(this.engineSql, 'entities: visible name variant candidates ran unscoped through executeRaw'), sourceId, q, opts); }
    readVisibleVariantPages(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }) { return c1NameVariants.readVisibleVariantPages(unscopedExecutor(this.engineSql, 'entities: visible variant pages ran unscoped through executeRaw'), sourceId, slugs, opts); }
    listNameVariantCardCandidates(sourceId: string, q: c1NameVariants.NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }) { return c1EntityCardRows.listNameVariantCardCandidates(unscopedExecutor(this.engineSql, 'entities: name variant card candidates ran unscoped through executeRaw'), sourceId, q, opts); }
    listFactsFencePages(q: sweepReadsImpl.FactsFencePagesQuery) { return sweepReadsImpl.listFactsFencePages(this, q); }
    listSweepStalePages(q: sweepReadsImpl.SweepStalePagesQuery) { return sweepReadsImpl.listSweepStalePages(this, q); }
    listSweepDeferredPages(q: sweepReadsImpl.SweepDeferredPagesQuery) { return sweepReadsImpl.listSweepDeferredPages(this, q); }
    listPageRefsForSlugs(slugs: readonly string[]) { return sweepReadsImpl.listPageRefsForSlugs(this, slugs); }
    revokeAccessTokensNamed(name: string) { return accessCredentials.revokeAccessTokensNamed(this, name); }
    revokeAccessToken(id: string) { return accessCredentials.revokeAccessToken(this, id); }
    insertOauthClientGrant(row: OauthClientGrantInsert) { return accessCredentials.insertOauthClientGrant(this, row); }
    readOauthAccessTokenRows(hash: string, rung: OauthTokenRung) { return accessCredentials.readOauthAccessTokenRows(this, hash, rung); }
    readActiveAccessTokenByHash(hash: string, caller: TokenByHashCaller) { return accessCredentials.readActiveAccessTokenByHash(this, hash, caller); }
    deleteExpiredOauthCredentials(nowEpochSeconds: number) { return accessCredentials.deleteExpiredOauthCredentials(this, nowEpochSeconds); }
    readOauthCodeChallenge(codeHash: string, clientId: string, nowEpochSeconds: number) { return accessCredentials.readOauthCodeChallenge(this, codeHash, clientId, nowEpochSeconds); }
    readAccessTokenReceiptGrant(tokenId: string, opts?: { lock?: boolean }) { return accessGrantsImpl.readAccessTokenReceiptGrant(unscopedExecutor(this.engineSql, 'access grants: a receipt token grant read ran unscoped through executeRaw'), tokenId, opts); }
    insertRetrievalEvents(events: RetrievalEventInsert[]) { return this._pageTransaction ? retrievalFeedbackImpl.insertRetrievalEvents(this, events) : this.transaction(tx => tx.insertRetrievalEvents(events)); }
    readRetrievalEvent(id: string) { return retrievalFeedbackImpl.readRetrievalEvent(this, id); }
    applyRetrievalRatings(args: RetrievalRatingBatch) { return retrievalFeedbackImpl.applyRetrievalRatings(this, args); }
    recordSearchTelemetry(bucket: SearchTelemetryBucket) { return telemetryImpl.recordSearchTelemetry(this.engineSql, bucket); }
    readSearchStats(cutoffDate: string) { return telemetryImpl.readSearchStats(unscopedExecutor(this.engineSql, 'search telemetry has no source or caller policy'), cutoffDate); }
    isAccessStateUnreadable() { return doctorAccImpl.isAccessStateUnreadable(this.rawRead); }
    countAccessReaderDrift() { return doctorAccImpl.countAccessReaderDrift(this.rawRead); }
    countSharedSourcePaths(sourceId: string, otherSourceId: string) { return doctorSourcesImpl.countSharedSourcePaths(this.rawRead, sourceId, otherSourceId); }
    listAccessMemberRows(includeRemoved: boolean) { return doctorAccImpl.listAccessMemberRows(this.rawRead, includeRemoved); }
    readFeedbackStatus() { return doctorAccImpl.readFeedbackStatus(this.rawRead); }
    findExactSlug(sourceId: string, slugs: readonly string[], opts?: { retired?: boolean }) { return entityReadsImpl.findExactSlug(unscopedExecutor(this.engineSql, 'entities: exact slug ran unscoped through executeRaw'), sourceId, slugs, opts); }
    readRetirementHop(sourceId: string, slug: string, privacy: entityReadsImpl.RetirementPrivacy) { return entityReadsImpl.readRetirementHop(unscopedExecutor(this.engineSql, 'entities: retirement hop ran unscoped through executeRaw'), sourceId, slug, privacy); }
    findExactBasenameCandidates(sourceId: string, slugs: readonly string[]) { return entityReadsImpl.findExactBasenameCandidates(unscopedExecutor(this.engineSql, 'entities: exact basename ran unscoped through executeRaw'), sourceId, slugs); }
    readLiveSlugs(sourceId: string, slugs: readonly string[]) { return entityReadsImpl.readLiveSlugs(unscopedExecutor(this.engineSql, 'entities: live slug read ran unscoped through executeRaw'), sourceId, slugs); }
    readPrefixCandidates(sourceId: string, q: entityReadsImpl.PrefixCandidateQuery) { return entityReadsImpl.readPrefixCandidates(unscopedExecutor(this.engineSql, 'entities: prefix candidate read ran unscoped through executeRaw'), sourceId, q); }
    readPrefixDirs(sourceId: string, patterns: readonly string[]) { return entityReadsImpl.readPrefixDirs(unscopedExecutor(this.engineSql, 'entities: prefix directory read ran unscoped through executeRaw'), sourceId, patterns); }
    readPrefixTitleMatches(sourceId: string, patterns: readonly string[], title: string) { return entityReadsImpl.readPrefixTitleMatches(unscopedExecutor(this.engineSql, 'entities: prefix title read ran unscoped through executeRaw'), sourceId, patterns, title); }
    findFuzzyEntityCandidates(sourceId: string, title: string, fragment: string) { return entityReadsImpl.findFuzzyEntityCandidates(unscopedExecutor(this.engineSql, 'entities: fuzzy lookup ran unscoped through executeRaw'), sourceId, title, fragment); }
    readIdentitySiblingCandidates(sourceId: string, q: entityReadsImpl.SiblingCandidateQuery) { return entityReadsImpl.readIdentitySiblingCandidates(unscopedExecutor(this.engineSql, 'entities: sibling candidates ran unscoped through executeRaw'), sourceId, q); }
    readSiblingGroupRows(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }) { return entityReadsImpl.readSiblingGroupRows(unscopedExecutor(this.engineSql, 'entities: sibling group rows ran unscoped through executeRaw'), sourceId, slugs, opts); }
    clearOntologySlots(ids: number[]) { return ontologyRepairImpl.clearOntologySlots(this.rawRead, ids); }
    repointSupersededToKept(ids: number[], keeps: number[]) { return ontologyRepairImpl.repointSupersededToKept(this.rawRead, ids, keeps); }
    deleteRekeyLosers(ids: number[]) { return ontologyRepairImpl.deleteRekeyLosers(this.rawRead, ids); }
    listRekeyLosers(sourceId: string, move: ontologyRepairImpl.RekeyMove) { return ontologyRepairImpl.listRekeyLosers(this.rawRead, sourceId, move); }
    readAccessStoreConfig(sourceId: string) { return accessPolicyImpl.readAccessStoreConfig(this, sourceId); }
    readGraduationGateRow(opts?: { withRunSetting?: boolean }) { return connectGateImpl.readGraduationGateRow(unscopedExecutor(this.engineSql, 'connect gate: persistence read ran unscoped through executeRaw'), opts); }
    recordRenameAlias(sourceId: string, oldSlug: string, newSlug: string) { return renameAliasRows.recordRenameAliasRows(this, sourceId, oldSlug, newSlug); }
    insertAccessMember(spec: AccessMembersSql.AccessMemberInsert) { return accessMembersImpl.insertAccessMember(this.engineSql, spec); }
    deletePurgedPageTrustProposals(sourceId: string, pageId: number, factIds: number[], takeIds: number[]) { return pagePurgeSweepImpl.deletePurgedPageTrustProposals(this, sourceId, pageId, factIds, takeIds); }
    listPurgeClaimFacts(sourceId: string, slug: string) { return pagePurgeImpl.listPurgeClaimFacts(this, sourceId, slug); }
    listPurgeClaimTakes(pageId: number) { return pagePurgeImpl.listPurgeClaimTakes(this, pageId); }
    listPurgeSegmentClaims(sourceId: string, slug: string, pageId: number) { return pagePurgeImpl.listPurgeSegmentClaims(this, sourceId, slug, pageId); }
    listQueuedPagePurges(sourceId: string, afterSequence: string, limit: number) { return pagePurgeImpl.listQueuedPagePurges(this, sourceId, afterSequence, limit); }
    listPageLinkStreams(sourceId: string, pageId: number) { return pagePurgeImpl.listPageLinkStreams(this, sourceId, pageId); }
    insertPageFactPurges(sourceId: string, slug: string, requestId: string, actor: string) { return pagePurgeImpl.insertPageFactPurges(this, sourceId, slug, requestId, actor); }
    listPageVersionBodiesForPurge(pageId: number) { return pagePurgeImpl.listPageVersionBodiesForPurge(this, pageId); }
    readPurgePageBody(pageId: number) { return pagePurgeImpl.readPurgePageBody(this, pageId); }
    listPageMirrorFacts(sourceId: string, slug: string) { return pagePurgeImpl.listPageMirrorFacts(this, sourceId, slug); }
    listPageMirrorTakeHashes(pageId: number) { return pagePurgeImpl.listPageMirrorTakeHashes(this, pageId); }
    countPageCascadeRows(pageId: number) { return pagePurgeImpl.countPageCascadeRows(this, pageId); }
    listPageVersionSourcePaths(pageId: number) { return pagePurgeImpl.listPageVersionSourcePaths(this, pageId); }
    deletePurgedPageFacts(sourceId: string, slug: string) { return pagePurgeImpl.deletePurgedPageFacts(this, sourceId, slug); }
    deletePurgedPageGateReceipts(pageId: number, factIds: number[], takeIds: number[], holdIds: string[]) { return pagePurgeSweepImpl.deletePurgedPageGateReceipts(this, pageId, factIds, takeIds, holdIds); }
    deletePurgedPageFiles(sourceId: string, slug: string, pageId: number) { return pagePurgeSweepImpl.deletePurgedPageFiles(this, sourceId, slug, pageId); }
    listPageTimelineReceipts(sourceId: string, slugs: readonly string[], limit: number, after: string, withDiffs: boolean) { return pagePurgeSweepImpl.listPageTimelineReceipts(this, sourceId, slugs, limit, after, withDiffs); }
    listPageSegmentShas(sourceId: string, slug: string, pageId: number) { return pagePurgeSweepImpl.listPageSegmentShas(this, sourceId, slug, pageId); }
    countPageManifestRows(pageId: number) { return pagePurgeSweepImpl.countPageManifestRows(this, pageId); }
    deletePageStagings(sourceId: string, slug: string, pageId: number) { return pagePurgeSweepImpl.deletePageStagings(this, sourceId, slug, pageId); }
    sweepPageTextsForClaims(sourceId: string, cursor: string, forms: readonly string[], chunkBytes: number) { return pagePurgeSweepImpl.sweepPageTextsForClaims(this, sourceId, cursor, forms, chunkBytes); }
    private get rawTransaction(): factsTrustImpl.EngineRawTransaction { return fn => this.transaction(tx => fn((sql, params, opts) => tx.executeRaw(sql, params, opts))); }
    listFactsForRelevance(q: factsTrustImpl.FactRelevanceQuery) { return factsTrustImpl.listFactsForRelevance(this.rawRead, this.rawTransaction, q); }
    listFactQuotedPageMatches(q: Parameters<typeof factsTrustImpl.listFactQuotedPageMatches>[1]) { return factsTrustImpl.listFactQuotedPageMatches(this.rawRead, q); }
    countSourcePages(sourceId: string, opts?: { includeDeleted?: boolean }) { return sourcesImpl.countSourcePages(unscopedExecutor(this.engineSql, 'sources: source commands counted pages unscoped through executeRaw'), sourceId, opts); }
    archiveSource(sourceId: string, ttlHours: number) { return sourceArchiveImpl.archiveSource(this.engineSql, sourceId, ttlHours); }
    listArchivedSourceRows() { return sourceArchiveImpl.listArchivedSourceRows(unscopedExecutor(this.engineSql, 'source archive: the archive list read ran through executeRaw unscoped')); }
    listAccessMemberStatuses() { return doctorJoinImpl.listAccessMemberStatuses(this.rawRead); }
    listAccessGroupMemberships() { return doctorJoinImpl.listAccessGroupMemberships(this.rawRead); }
    readRetainedSources(sourceIds: readonly string[]) { return cliReadsImpl.readRetainedSources(this.cliReads, sourceIds); }
    readAccessGroups(id: string | null) { return accessControlImpl.readAccessGroups(this, id); }
    listHandoverReaderPages(principals: readonly string[], limit: number) { return handoverReadsImpl.listHandoverReaderPages(this.rawRead, principals, limit); }
    listMemberSourceRows(memberId: string | null) { return handoverReadsImpl.listMemberSourceRows(this.rawRead, memberId); }
    listHandoverPrefixPages(sourceId: string, prefix: string) { return handoverReadsImpl.listHandoverPrefixPages(this.rawRead, sourceId, prefix); }
    countMemberPage(slug: string) { return handoverReadsImpl.countMemberPage(this.rawRead, slug); }
    countMemberPageFacts(slug: string) { return handoverReadsImpl.countMemberPageFacts(this.rawRead, slug); }
    countMemberBoundCredentials(memberId: string) { return handoverReadsImpl.countMemberBoundCredentials(this.rawRead, memberId); }
    readLastUndoneHandoverId(memberId: string) { return handoverReadsImpl.readLastUndoneHandoverId(this.rawRead, memberId); }
    readHandoverRow(by: 'id' | 'plan_hash', value: string) { return handoverReadsImpl.readHandoverRow(this.rawRead, by, value); }
    readSharedSourceRows() { return readSharedSources.readSharedSourceRows(this); }
    readMcpLifetimeUsage(tokenNames: readonly string[]) { return telemetryImpl.readMcpLifetimeUsage(unscopedExecutor(this.engineSql, 'telemetry lifetime reads ran unscoped through executeRaw'), tokenNames); }
    listPagesByOriginPath(sourceId: string) { return repairPlanScansImpl.listPagesByOriginPath(unscopedExecutor(this.engineSql, 'repair origin scans ran unscoped through executeRaw'), sourceId); }
    listAccessPrefixSlugs(sourceId: string, prefixes: string | readonly string[]) { return accessPolicyImpl.listAccessPrefixSlugs(this, sourceId, prefixes); }
    wordLexemes(words: string[]) { return linkReadsImpl.wordLexemes(this.linkRead, words); }
    listPagesTitledIn(queryLower: string, scope: PageReadScope) { return linkReadsImpl.listPagesTitledIn(this.linkRead, queryLower, scope); }
    matchHeadStems(heads: readonly string[], terms: readonly string[]) { return factsTrustImpl.matchHeadStems(this.rawRead, heads, terms); }
    listUnboundTokenNames() { return accessSetupImpl.listUnboundTokenNames(this); }
    insertOauthCode(row: OauthCodeInsert) { return accessCredentials.insertOauthCode(this, row); }
    readOauthCodeForUpdate(codeHash: string, clientId: string) { return accessCredentials.readOauthCodeForUpdate(this, codeHash, clientId); }
    deleteOauthCode(codeHash: string, clientId: string) { return accessCredentials.deleteOauthCode(this, codeHash, clientId); }
    readSourceArchivedForShare(id: string) { return clientGrants.readSourceArchivedForShare(this, id); }
    recordConnectorSyncAttempt(sourceId: string, at: string, seed: readonly unknown[]) { return connectorAttempts.recordConnectorSyncAttempt(this, sourceId, at, seed); }
    async listOauthClients() { return oauthClients.listOauthClients(this); }
    readOauthClientForUpdate(clientId: string) { return clientGrants.readOauthClientForUpdate(this, clientId); }
    softDeleteOauthClient(clientId: string) { return oauthRevocation.softDeleteOauthClient(this, clientId); }
    setOauthClientReadSharedRevision(clientId: string, revision: number | null) { return oauthRevocation.setOauthClientReadSharedRevision(this, clientId, revision); }
    listTimelineHistoryPages(sourceIds: readonly string[], q: timelineRepairImpl.TimelineHistoryQuery) { return timelineRepairImpl.listTimelineHistoryPages(this.timelineRead, sourceIds, q); }
    oauthClientHoldsAuthorization(clientId: string) { return clientGrants.oauthClientHoldsAuthorization(this, clientId); }
    readOauthRefreshTokenForUpdate(tokenHash: string, clientId: string) { return accessCredentials.readOauthRefreshTokenForUpdate(this, tokenHash, clientId); }
    deleteOauthRefreshToken(tokenHash: string, clientId: string) { return accessCredentials.deleteOauthRefreshToken(this, tokenHash, clientId); }
    listWakeWatches(filter: jobsWake.WakeWatchFilter) { return jobsWake.listWakeWatches(this, filter); }
    openWakeWatch(watch: jobsWake.WakeWatchInsert) { return jobsWake.openWakeWatch(this, watch); }
    hasWakeTermsAcceptance(principalKey: string, termsVersion: string) { return jobsWake.hasWakeTermsAcceptance(this, principalKey, termsVersion); }
    recordWakeTermsAcceptance(principalKey: string, termsVersion: string) { return jobsWake.recordWakeTermsAcceptance(this, principalKey, termsVersion); }
    forgetWakeMember(memberId: string) { return this._pageTransaction ? jobsWake.forgetWakeMember(this, memberId) : this.transaction(tx => tx.forgetWakeMember(memberId)); }
    forgetWakeCredential(kind: jobsWake.WakeCredentialKind, id: string) { return this._pageTransaction ? jobsWake.forgetWakeCredential(this, kind, id) : this.transaction(tx => tx.forgetWakeCredential(kind, id)); }
    countPendingWakeForgets() { return jobsWake.countPendingWakeForgets(this); }
    readOAuthClientReceiptGrant(clientId: string, opts?: { lock?: boolean }) { return accessGrantsImpl.readOAuthClientReceiptGrant(unscopedExecutor(this.engineSql, 'access grants: a receipt client grant read ran unscoped through executeRaw'), clientId, opts); }
    hasPendingFactsExtraction(pageId: number | string, jobStates: readonly string[]) { return factsBackstopImpl.hasPendingFactsExtraction(unscopedExecutor(this.engineSql, 'facts backstop: the pending extraction read ran unscoped through executeRaw'), pageId, jobStates); }
    hasCompletedFactsExtraction(pageId: number | string) { return factsBackstopImpl.hasCompletedFactsExtraction(unscopedExecutor(this.engineSql, 'facts backstop: the completed extraction read ran unscoped through executeRaw'), pageId); }
    readAccessTokenMemberGrant(tokenId: string, opts?: { lock?: boolean }) { return accessGrantsImpl.readAccessTokenMemberGrant(unscopedExecutor(this.engineSql, 'access grants: a member token grant read ran unscoped through executeRaw'), tokenId, opts); }
    bumpPageRetrievals(pageIds: number[]) { return pagesImpl.bumpPageRetrievals(this.engineSql, pageIds); }
    listVectorlessChunkIndexes(pageId: number, column: string) { return pageSpendImpl.listVectorlessChunkIndexes(this, pageId, column); }
    listQuotedTakeRows(pageId: number, rowNums: readonly number[]) { return fenceProjectionImpl.listQuotedTakeRows(this, pageId, rowNums); }
    listFenceFactRows(target: trustFenceImpl.FenceRowsTarget) { return trustFenceImpl.listFenceFactRows(unscopedExecutor(this.engineSql, 'fence guard: locking fact read ran unscoped through executeRaw'), target); }
    readEntityNewestFacts(q: factsTrustImpl.EntityNewestFactsQuery) { return factsTrustImpl.readEntityNewestFacts(this.rawRead, q); }
    readLinkRelationshipEvidence(keys: readonly RelationshipKey[]) { return linkTemporalImpl.readLinkRelationshipEvidence(this.engineSql,keys); }
    countUncomparableFacts(q: factsTrustImpl.UncomparableFactsQuery) { return factsTrustImpl.countUncomparableFacts(this.rawRead, this.rawTransaction, q); }
    matchSavedFacts(q: factsTrustImpl.SavedFactsMatchQuery) { return factsTrustImpl.matchSavedFacts(this.rawRead, q); }
    issueOauthTokens(rows: readonly OauthTokenInsert[]) {
      return this._pageTransaction ? accessCredentials.issueOauthTokens(this, rows) : this.transaction(tx => tx.issueOauthTokens(rows));
    }
    deleteOauthClientCodes(clientId: string) { return oauthRevocation.deleteOauthClientCodes(this, clientId); }
    deleteOauthClientTokens(clientId: string) { return oauthRevocation.deleteOauthClientTokens(this, clientId); }
    deleteOauthTokenByHash(hash: string, clientId: string) { return oauthRevocation.deleteOauthTokenByHash(this, hash, clientId); }
    listAccessTokenRows() { return clientGrants.listAccessTokenRows(this); }
    persistOauthClientGrant(grant: OauthClientGrantPersist) {
      return this._pageTransaction ? clientGrants.persistOauthClientGrant(this, grant) : this.transaction(tx => tx.persistOauthClientGrant(grant));
    }
    readLatestCatalogProvenanceAudit(clientId: string) { return clientGrants.readLatestCatalogProvenanceAudit(this, clientId); }
    deleteSourceRecord(sourceId: string, opts?: { expiredArchiveOnly?: boolean }) { return sourcesImpl.deleteSourceRecord(this.engineSql, sourceId, opts); }
    async deletePurgedSlugStoreRows(sourceId: string, slugs: readonly string[], opts?: { ifPresent?: boolean }) { return purgeSlugStores.deletePurgedSlugStoreRows(this, sourceId, slugs, opts); }
    async listPageSecretOccurrences(pageIds: readonly number[]) { return purgeSlugStores.listPageSecretOccurrences(this, pageIds); }
    async deletePurgedSlugHolds(sourceId: string, pages: ReadonlyArray<{ slug: string; deletedAt?: string | null }>) { return purgeSlugStores.deletePurgedSlugHolds(this, sourceId, pages); }
    listTimelineVersionWitnesses(sourceId: string, slug: string) { return timelineRepairImpl.listTimelineVersionWitnesses(this.timelineRead, sourceId, slug); }
    readTimelineVersionBody(pageId: number, versionId: number) { return timelineRepairImpl.readTimelineVersionBody(this.timelineRead, pageId, versionId); }
    filterUnarchivedSourceIds(ids: readonly string[]) { return accessSetupImpl.filterUnarchivedSourceIds(this, ids); }
    countPeopleFolderPages() { return accessSetupImpl.countPeopleFolderPages(this); }
    async readPageTierRef(pageId: number) { return takesReads.readPageTierRef(this, pageId); }
    async readPageTierRows(ids: readonly number[]) { return takesReads.readPageTierRows(this, ids); }
    async pageHasFrontmatterKey(pageId: number, key: string) { return takesReads.pageHasFrontmatterKey(this, pageId, key); }
    async findLiveTakeId(sourceId: string, slug: string, rowNum: number) { return takesReads.findLiveTakeId(this, sourceId, slug, rowNum); }
    readPageChunkerVersion(pageId: number) { return entityReadsImpl.readPageChunkerVersion(this.untimedRead, pageId); }
    readInlinePageRegions(pageId: number) { return writeGuardsImpl.readInlinePageRegions(unscopedExecutor(this.engineSql, 'append tail digest: page body read ran unscoped through executeRaw'), pageId); }
    async listTakeIdsLeavingFence(pageId: number, fence: takesReads.TakesLeavingFence) { return takesReads.listTakeIdsLeavingFence(this, pageId, fence); }
    async deleteTakesByIds(ids: readonly number[]) { return takesReads.deleteTakesByIds(this, ids); }
    listAccessRules(sourceId: string) { return accessPolicyImpl.listAccessRules(this, sourceId); }
    readAccessPolicyRevisions(query: accessPolicyImpl.AccessRevisionQuery) { return accessPolicyImpl.readAccessPolicyRevisions(this, query); }
    listAccessCoverage(sourceId: string) { return accessPolicyImpl.listAccessCoverage(this, sourceId); }
    readAccessStateUnreadable() { return accessPolicyImpl.readAccessStateUnreadable(this); }
    listAppliedPolicyRevisions() { return accessPolicyImpl.listAppliedPolicyRevisions(this); }
    hasAccessPolicyState(sourceId: string) { return accessPolicyImpl.hasAccessPolicyState(this, sourceId); }
    readAccessPolicyMarks(sourceId: string, operationId?: string) { return accessPolicyImpl.readAccessPolicyMarks(this, sourceId, operationId); }
    writeAccessStoreConfig(sourceId: string, store: string) { return accessPolicyImpl.writeAccessStoreConfig(this, sourceId, store); }
    ensureAccessPolicyState(sourceId: string) { return accessPolicyImpl.ensureAccessPolicyState(this, sourceId); }
    lockAccessPolicy(sourceId: string) { return accessPolicyImpl.lockAccessPolicy(this, sourceId); }
    insertAccessPolicyRevision(row: accessPolicyImpl.AccessRevisionInsert) { return accessPolicyImpl.insertAccessPolicyRevision(this, row); }
    markAccessRevisionsApplied(sourceId: string, upTo?: number) { return accessPolicyImpl.markAccessRevisionsApplied(this, sourceId, upTo); }
    approveAccessPolicyRevision(sourceId: string, revision: number, actor: string) { return accessPolicyImpl.approveAccessPolicyRevision(this, sourceId, revision, actor); }
    applyAccessRuleChanges(sourceId: string, changes: accessPolicyImpl.AccessRuleChanges) {
      return this._pageTransaction ? accessPolicyImpl.applyAccessRuleChanges(this, sourceId, changes) : this.transaction(async tx => {
        await tx.lockAccessPolicy(sourceId);
        await tx.applyAccessRuleChanges(sourceId, changes);
      });
    }
    restampAccessWindow(sourceId: string, after: number, batch: number) { return accessPolicyImpl.restampAccessWindow(this, sourceId, after, batch); }
    finishAccessRestamp(sourceId: string) {
      return this._pageTransaction ? accessPolicyImpl.finishAccessRestamp(this, sourceId) : this.transaction(async tx => {
        await tx.lockAccessPolicy(sourceId);
        return tx.finishAccessRestamp(sourceId);
      });
    }
    replaceAccessInvalidCoverage(sourceId: string, prefixes: readonly string[], detail: unknown) {
      return this._pageTransaction ? accessPolicyImpl.replaceAccessInvalidCoverage(this, sourceId, prefixes, detail) : this.transaction(async tx => {
        await tx.lockAccessPolicy(sourceId);
        await tx.replaceAccessInvalidCoverage(sourceId, prefixes, detail);
      });
    }
    oauthClientLive(clientId: string) { return accessCredentials.oauthClientLive(this, clientId); }
    setOauthClientTokenTtl(clientId: string, ttlSeconds: number) { return accessCredentials.setOauthClientTokenTtl(this, clientId, ttlSeconds); }
    readTokenLifetimeClampedClients() { return accessCredentials.readTokenLifetimeClampedClients(this); }
    accessTokenLive(id: string) { return accessCredentials.accessTokenLive(this, id); }
    readActiveAccessTokenGrant(id: string, field: ActiveTokenGrantField) { return accessCredentials.readActiveAccessTokenGrant(this, id, field); }
    setAccessTokenReadSharedRevision(id: string, revision: number | null) { return accessCredentials.setAccessTokenReadSharedRevision(this, id, revision); }
    lockActiveAccessTokens(target: ActiveTokenTarget) { return accessCredentials.lockActiveAccessTokens(this, target); }
    lockLegacyAccessTokens() { return accessCredentials.lockLegacyAccessTokens(this); }
    touchAccessTokenLastUsed(id: string, unified: boolean) { return accessCredentials.touchAccessTokenLastUsed(this, id, unified); }
    convertLegacyAccessTokenGrant(id: string, columns: LegacyTokenGrantColumns) { return accessCredentials.convertLegacyAccessTokenGrant(this, id, columns); }
    writeAccessTokenGrant(id: string, write: AccessTokenGrantWrite) { return accessCredentials.writeAccessTokenGrant(this, id, write); }
    writeAccessTokenPrivateGrant(id: string, axis: AccessTokenPrivateAxis, value: string) { return accessCredentials.writeAccessTokenPrivateGrant(this, id, axis, value); }
    readLiveOauthClients() { return clientGrants.readLiveOauthClients(this); }
    readSourceAttestState(id: string) { return clientGrants.readSourceAttestState(this, id); }
    listPageFenceFactCells(sourceId: string, slug: string) { return fenceProjectionImpl.listPageFenceFactCells(this, sourceId, slug); }
    hasPositionedPageFacts(sourceId: string, slug: string) { return fenceProjectionImpl.hasPositionedPageFacts(this, sourceId, slug); }
    hasFenceAbsentHold(sourceId: string, kind: string, ownerKey: string) { return fenceProjectionImpl.hasFenceAbsentHold(this, sourceId, kind, ownerKey); }
    listPageTakeRowNums(pageId: number) { return fenceProjectionImpl.listPageTakeRowNums(this, pageId); }
    listOccupiedFenceRowNums(sourceId: string, slug: string) { return trustFenceImpl.listOccupiedFenceRowNums(this, sourceId, slug); }
    listTrustedPrivateCopies(sourceId: string, slug: string, restated: readonly trustFenceImpl.FenceRestatement[]) { return trustFenceImpl.listTrustedPrivateCopies(this, sourceId, slug, restated); }
    readLiveFenceFactAt(sourceId: string, slug: string, rowNum: number) { return trustFenceImpl.readLiveFenceFactAt(this, sourceId, slug, rowNum); }
    listFactsAboveWriter(sourceId: string, slug: string) { return trustFenceImpl.listFactsAboveWriter(this, sourceId, slug); }
    expireFenceFacts(sourceId: string, slug: string, incoming: string, ids: readonly number[]) { return fenceProjectionImpl.expireFenceFacts(this, sourceId, slug, incoming, ids); }
    refreshFenceFactFields(sourceId: string, slug: string, fieldRows: string) { return fenceProjectionImpl.refreshFenceFactFields(this, sourceId, slug, fieldRows); }
    detachFenceFactRows(ids: readonly number[]) { return trustFenceImpl.detachFenceFactRows(this, ids); }
    moveGuardedFenceRows(moves: readonly trustFenceImpl.FenceRowMove[]) { return trustFenceImpl.moveGuardedFenceRows(this, moves); }
    clearChangedTakeResolutions(pageId: number, claims: string) { return fenceProjectionImpl.clearChangedTakeResolutions(this, pageId, claims); }
    listWithdrawalChunks(sourceId: string, keys: withdrawalDiscoveryImpl.WithdrawalChunkKey[], opts: { after: number; limit: number; subjects: string[] | null }) { return withdrawalDiscoveryImpl.listWithdrawalChunks(this, sourceId, keys, opts); }
    deleteChunksForPages(pageIds: readonly number[]) { return withdrawalPagesImpl.deleteChunksForPages(this, pageIds); }
    writeFenceTakeResolutions(pageId: number, resolutions: string) { return fenceProjectionImpl.writeFenceTakeResolutions(this, pageId, resolutions); }
    listHeldRows(q: trustFenceImpl.HeldRowsQuery) { return trustFenceImpl.listHeldRows(unscopedExecutor(this.engineSql, 'fence guard: held-row read ran unscoped through executeRaw'), q); }
    listGuardedTakeRows(q: trustFenceImpl.GuardedTakeRowsQuery) { return trustFenceImpl.listGuardedTakeRows(unscopedExecutor(this.engineSql, 'fence guard: batch take guard ran unscoped through executeRaw'), q); }
    listStoredTimelineRows(sourceId: string, slug: string) { return cliReadsImpl.listStoredTimelineRows(this.cliReads, sourceId, slug); }
    insertCanonicalTimelineRows(pageId: number, rows: readonly timelineImpl.CanonicalTimelineRow[]) { return timelineImpl.insertCanonicalTimelineRows(this.engineSql, pageId, rows); }
    admitJob(spec: jobsAdmission.AdmitJobSpec, policy: jobsAdmission.AdmitJobPolicy) { return this.transaction(tx => jobsAdmission.admitJob(tx, spec, policy)); }
    listSourceIds() { return sourcesImpl.listSourceIds(unscopedExecutor(this.engineSql, 'sources: get_backlinks read it unscoped through executeRaw')); }
    isSourceClaimed(sourceId: string) { return sourcesImpl.isSourceClaimed(unscopedExecutor(this.engineSql, 'sources: sync-authority read the claim unscoped through executeRaw'), sourceId); }
    listQuarantinedSlugs(sourceId: string) { return sourcesImpl.listQuarantinedSlugs(unscopedExecutor(this.engineSql, 'sources: the link and timeline walk read quarantined slugs unscoped through executeRaw'), sourceId); }
    readReasonPurgeTombstones(sourceId: string, pair?: sourcesImpl.ReasonPurgeTombstone) { return sourcesImpl.readReasonPurgeTombstones(unscopedExecutor(this.engineSql, 'sources: reason tombstones were read unscoped through executeRaw'), sourceId, pair); }
    readSyncDispatchRow(sourceId: string) { return syncDispatchImpl.readSyncDispatchRow(this, sourceId); }
    readStoredPageHead(sourceId: string, slug: string) { return pageMutationReadsImpl.readStoredPageHead(this, sourceId, slug); }
    readPageDatabaseOnlyReason(sourceId: string, slug: string) { return writeGuardsImpl.readPageDatabaseOnlyReason(unscopedExecutor(this.engineSql, 'write guards: the database-only reason read ran unscoped through executeRaw'), sourceId, slug); }
    readSourceMaxPageId(sourceId: string) { return fileClaimsImpl.readSourceMaxPageId(unscopedExecutor(this.engineSql, 'file claims: the page-id ceiling read ran unscoped through executeRaw'), sourceId); }
    listFileClaimCandidates(read: fileClaimsImpl.FileClaimCandidatesRead) { return fileClaimsImpl.listFileClaimCandidates(unscopedExecutor(this.engineSql, 'file claims: the candidate census ran unscoped through executeRaw'), read); }
    readSourceLocalPath(sourceId: string) { return memoryMutationReads.readSourceLocalPath(this, sourceId); }
    async hasLiveFileBackedPage(sourceId: string, slugs: readonly string[]) { return memoryMutationReads.hasLiveFileBackedPage(this, sourceId, slugs); }
    listSimilarActiveFacts(opts: { sourceId: string; factId: number; remote: boolean; excludePrivate: boolean; minCosine: number; limit: number }) { return factsPurgeImpl.listSimilarActiveFacts(this.rawRead, opts); }
    appendFactForgetReason(id: number, sourceId: string, note: string) { return trustWithdrawalsImpl.appendFactForgetReason(this.engineSql, id, sourceId, note); }
    readPageFileOrigin(sourceId: string, slug: string, opts?: { includeDeleted?: boolean }) { return factsCycleImpl.readPageFileOrigin(this.rawRead, sourceId, slug, opts); }
    listMentionSourceIds() { return mentionPassImpl.listMentionSourceIds(this); }
    writeMentionIndexStatus(sourceId: string, patch: mentionPassImpl.MentionStatusPatch) { return mentionPassImpl.writeMentionIndexStatus(this, sourceId, patch); }
    readPageStampTimes(slugs: string[], sourceIds: string[]) { return mentionReadsImpl.readPageStampTimes(this, slugs, sourceIds); }
    readPageRevisionForShare(sourceId: string, slug: string) { return mentionReadsImpl.readPageRevisionForShare(this, sourceId, slug); }
    readExplainPage(sourceId: string, slug: string) { return mentionReadsImpl.readExplainPage(this, sourceId, slug); }
    readExplainScanPage(sourceId: string, slug: string, version: number) { return mentionReadsImpl.readExplainScanPage(this, sourceId, slug, version); }
    countMentionLinksTo(pageId: number, sourceId: string, targets: readonly string[]) { return mentionReadsImpl.countMentionLinksTo(this, pageId, sourceId, targets); }
    readPageNameText(sourceId: string, slug: string) { return mentionReadsImpl.readPageNameText(this, sourceId, slug); }
    listFrontmatterAliasNorms(sourceId: string, slug: string) { return mentionReadsImpl.listFrontmatterAliasNorms(this, sourceId, slug); }
    listRejectedDeclarationPages(sourceId: string, types: readonly string[], pattern: string) { return mentionReadsImpl.listRejectedDeclarationPages(this, sourceId, types, pattern); }
    pruneSatisfiedWantedMarkers(sourceIds: string[]) { return notifierImpl.pruneSatisfiedWantedMarkers(this.engineSql, sourceIds); }
    recordNotifierSyncerHost(sourceId: string, hostId: string) { return notifierImpl.recordNotifierSyncerHost(this.engineSql, sourceId, hostId); }
    claimNotifierLease(l: notifierImpl.NotifierLeaseClaimInput) { return notifierImpl.claimNotifierLease(this.engineSql, l); }
    holdsNotifierLease(hostId: string, ownerId: string, fence: number) { return notifierImpl.holdsNotifierLease(this.engineSql, hostId, ownerId, fence); }
    releaseNotifierLease(hostId: string, ownerId: string) { return notifierImpl.releaseNotifierLease(this.engineSql, hostId, ownerId); }
    listNotifierHostSourceRows() { return notifierImpl.listNotifierHostSourceRows(unscopedExecutor(this.engineSql, 'notifier: unscoped on master (the resident listed its host sources through executeRaw)')); }
    async readOpCheckpointDoc(op: string, fingerprint: string) { return takeProposals.readOpCheckpointDoc(this, op, fingerprint); }
    queueWakeForget(wakeUser: string, memberId: string | null) { return jobsWake.queueWakeForget(this, wakeUser, memberId); }
    claimWakeForgets(spec: { leaseSeconds: number; limit: number }) { return jobsWake.claimWakeForgets(this, spec); }
    settleWakeForget(settle: jobsWake.WakeForgetSettle) { return jobsWake.settleWakeForget(this, settle); }
    endWakeWatches(spec: jobsWake.EndWakeWatches) { return jobsWake.endWakeWatches(this, spec); }
    claimWakeWatch(id: number, leaseSeconds: number) { return jobsWake.claimWakeWatch(this, id, leaseSeconds); }
    settleWakeWatch(settle: jobsWake.WakeWatchSettle) { return jobsWake.settleWakeWatch(this, settle); }
    logMcpRequest(row: McpRequestLogRow) { return telemetryImpl.logMcpRequest(this.engineSql, row); }
    readChatCensusRows(sourceIds: readonly string[], chatTypes: readonly string[], dmTypes: readonly string[], hidePrivate: boolean) { return listReadsImpl.readChatCensusRows(this.rawRead, sourceIds, chatTypes, dmTypes, hidePrivate); }
    listUntiledSegmentedPages(opts?:repairPlanScansImpl.UntiledPageQuery){ return repairPlanScansImpl.listUntiledSegmentedPages(unscopedExecutor(this.engineSql,'repair tiling scan remains unscoped'),opts); }
    recordDerivationEdges(derived: factsTrustImpl.DerivationEdgeRef, sourceId: string | null, edges: readonly factsTrustImpl.DerivationEdgeRef[]) { return factsTrustImpl.recordDerivationEdges(this.rawRead, derived, sourceId, edges); }
    readSharedSkillServingEpoch() { return accessGrantsImpl.readSharedSkillServingEpoch(unscopedExecutor(this.engineSql, 'access grants: the serving epoch read ran unscoped through executeRaw')); }
    listPurgeOrigins(ids:readonly number[],recheckParked:boolean){return originPurgeReads.listPurgeOrigins(this,ids,recheckParked);}
    releaseStaleOriginParkHolds(op:string){return staleOriginRelease.releaseStaleOriginParkHolds(this,op);}
    upsertDerivedOriginPark(pageId: number, park: DerivedOriginPark) { return originHoldsImpl.upsertDerivedOriginPark(this, pageId, park); }
    recordOwedPurgeRows(pageId: number, requestId: string) { return originHoldsImpl.recordOwedPurgeRows(this, pageId, requestId); }
    listOwedPurgeRecords(op: string) { return retentionPurgeImpl.listOwedPurgeRecords(this, op); }
    pruneOwedPurgeRecords(op: string) { return retentionPurgeImpl.pruneOwedPurgeRecords(this, op); }
    pruneOriginParkRecords(op: string) { return retentionPurgeImpl.pruneOriginParkRecords(this, op); }
    prunePurgeParkRecords(op: string) { return retentionPurgeImpl.prunePurgeParkRecords(this, op); }
    recordPurgeFailureRecord(row: retentionPurgeImpl.PurgeFailureRow) { return retentionPurgeImpl.recordPurgeFailureRecord(this, row); }
    markPurgeParksInactive(op: string, sourceId: string) { return retentionPurgeImpl.markPurgeParksInactive(this, op, sourceId); }
    listReleasedPurgeOrigins(release: readonly number[], excludeIds: readonly number[], hours: string) { return retentionPurgeImpl.listReleasedPurgeOrigins(this, release, excludeIds, hours); }
    listRederiveHeldConceptIds() { return retentionPurgeImpl.listRederiveHeldConceptIds(this); }
    listExpiredPageIds(hours: string) { return retentionPurgeImpl.listExpiredPageIds(this, hours); }
    listDueWakeWatches(spec: { ids?: readonly number[] } = {}) { return jobsWake.listDueWakeWatches(this, spec); }
    readFactsEmbeddingColumn() { return factsRecallImpl.readFactsEmbeddingColumn(this.rawRead); }
    listPoolEntityPairs(scope: factsTrustImpl.FactPoolScope, filters: factsTrustImpl.FactPoolFilters) { return factsRecallImpl.listPoolEntityPairs(this.rawRead, scope, filters); }
    listPoolUnbackedKeys(scope: factsTrustImpl.FactPoolScope, keys: readonly string[], limit: number, filters?: factsTrustImpl.FactPoolFilters, history?: boolean) { return factsRecallImpl.listPoolUnbackedKeys(this.rawRead, scope, keys, limit, filters, history); }
    listPooledFactRows(scope: factsTrustImpl.FactPoolScope, filters: factsTrustImpl.FactPoolFilters | undefined, ids: readonly number[]) { return factsRecallImpl.listPooledFactRows(this.rawRead, scope, filters, ids); }
    listCallOffCueFacts(scope: factsTrustImpl.FactPoolScope, pairs: ReadonlyArray<{ source_id: string; entity_slug: string }>) { return factsRecallImpl.listCallOffCueFacts(this.rawRead, scope, pairs); }
    listNearestFacts(q: factsRecallImpl.NearestFactsQuery) { return factsRecallImpl.listNearestFacts(this.rawRead, this.rawTransaction, q); }
    lockOauthClientName(lockKey: string) { return clientGrants.lockOauthClientName(this, lockKey); }
    setAccessMemberDisabled(id: string, disabled: boolean) { return accessMembersImpl.setAccessMemberDisabled(this.engineSql, id, disabled); }
    setAccessMemberEmail(id: string, email: string | null) { return accessMembersImpl.setAccessMemberEmail(this.engineSql, id, email); }
    setAccessMemberKind(id: string, kind: AccessMembersSql.AccessMemberKind) { return accessMembersImpl.setAccessMemberKind(this.engineSql, id, kind); }
    tombstoneAccessMember(id: string) { return accessMembersImpl.tombstoneAccessMember(this.engineSql, id); }
    addAccessGroupMembers(groupId: string, memberIds: readonly string[]) { return accessMembersImpl.addAccessGroupMembers(this.engineSql, groupId, memberIds); }
    removeAccessGroupMembers(groupId: string, memberIds: readonly string[]) { return accessMembersImpl.removeAccessGroupMembers(this.engineSql, groupId, memberIds); }
    deleteAccessGroup(id: string) { return accessMembersImpl.deleteAccessGroup(this.engineSql, id); }
    readSharedSkillCatalogIdentity() { return catalogIdentityImpl.readSharedSkillCatalogIdentity(this.engineSql); }
    deleteOriginHoldRows(op: 'derived-origin-park' | 'owed-page-purge', pageIds: readonly number[]) { return originHoldDeleteImpl.deleteOriginHoldRows(this, op, pageIds); }
    deletePurgedPageHolds(sourceId: string, slug: string, pageId?: number | null) { return pagePurgeSweepImpl.deletePurgedPageHolds(this, sourceId, slug, pageId ?? null); }
    readSegmentedLivePage(pageId: number) { return segmentedWritesImpl.readSegmentedLivePage(this, pageId); }
    readSegmentRegions(hits: readonly segmentedRegionsImpl.SegmentRegionHit[]) { return this.keywordBoundedRead(db => segmentedRegionsImpl.readSegmentRegions(this, db, hits)); }
    readSegmentedRechunkPage(pageId: number) { return segmentedWritesImpl.readSegmentedRechunkPage(this, pageId); }
    readSegmentedRewritePage(pageId: number) { return segmentedWritesImpl.readSegmentedRewritePage(this, pageId); }
    hasLiveSegmentedPage(sourceId: string, slug: string) { return segmentedWritesImpl.hasLiveSegmentedPage(this, sourceId, slug); }
    countSegmentedEmbedRows(pageId: number, column: string) { return segmentedWritesImpl.countSegmentedEmbedRows(this, pageId, column); }
    listSegmentedStaleRows(pageId: number, column: string, opts: segmentedWritesImpl.SegmentedStaleRowsOpts) { return segmentedWritesImpl.listSegmentedStaleRows(this, pageId, column, opts); }
    readSegmentChunkInputHashes(pageId: number, chunkIndexes: readonly number[]) { return segmentedWritesImpl.readSegmentChunkInputHashes(this, pageId, chunkIndexes); }
    listLiveEmbedSegments(pageId: number) { return segmentedWritesImpl.listLiveEmbedSegments(this, pageId); }
    listSegmentChunkRows(pageId: number, occurrenceId: number) { return segmentedWritesImpl.listSegmentChunkRows(this, pageId, occurrenceId); }
    restorePageUpdatedAt(pageId: number, updatedUs: string) { return segmentedWritesImpl.restorePageUpdatedAt(this, pageId, updatedUs); }
    restorePageDeletedAt(pageId: number, deletedAt: string) { return segmentedWritesImpl.restorePageDeletedAt(this, pageId, deletedAt); }
    splitManifestGeneration(pageId: number, generation: number, stagingId: string) { return this._pageTransaction ? segmentedWritesImpl.splitManifestGeneration(this, pageId, generation, stagingId) : this.transaction(tx => tx.splitManifestGeneration(pageId, generation, stagingId)); }
    setSegmentedVersionHash(pageId: number, generation: number, contentHash: string, bodyBytes: number) { return segmentedWritesImpl.setSegmentedVersionHash(this, pageId, generation, contentHash, bodyBytes); }
    setMaterializingRevision(revision: string) { return segmentedWritesImpl.setMaterializingRevision(this, revision); }
    installSegmentedVectors(pageId: number, column: ResolvedColumn, model: string | null, vectors: readonly segmentedWritesImpl.SegmentedVectorInstall[]) { return segmentedWritesImpl.installSegmentedVectors(this, pageId, column, model, vectors); }
    listAccessMemberLinks(memberId: string | null) { return accessMembersImpl.listAccessMemberLinks(this.engineSql, memberId); }
    listAudienceAccessMembers(): Promise<string[]> { return accessControlImpl.listAudienceAccessMembers(this); }
    readCredentialBindingForUpdate(target: AccessMembersSql.CredentialTarget, opts: { readsUnscoped: boolean }) { return accessMembersImpl.readCredentialBindingForUpdate(this.engineSql, target, opts); }
    writeCredentialBinding(target: AccessMembersSql.CredentialTarget, binding: AccessMembersSql.CredentialBinding) { return accessMembersImpl.writeCredentialBinding(this.engineSql, target, binding); }
    writeCredentialReadsUnscoped(target: AccessMembersSql.CredentialTarget, readsUnscoped: boolean) { return accessMembersImpl.writeCredentialReadsUnscoped(this.engineSql, target, readsUnscoped); }
    async insertOauthClient(row: oauthClients.OauthClientInsert) { return oauthClients.insertOauthClient(this, row); }
    async patchOauthClient(clientId: string, patch: oauthClients.OauthClientPatch, guard?: oauthClients.OauthClientPatchGuard) { return oauthClients.patchOauthClient(this, clientId, patch, guard); }
    deleteOAuthClient(clientId: string) { return accessCredentials.deleteOAuthClient(this, clientId); }
    readOauthClientColumns(probe: accessCredentials.OauthClientProbe) { return accessCredentials.readOauthClientColumns(this, probe); }
    writerReleaseStore() { return writerReleaseImpl.writerReleaseStore(this); }
    groupPublishStore() { return groupPublishStoreImpl.groupPublishStore(this); }
    persistenceUpkeepStore() { return persistenceUpkeepImpl.persistenceUpkeepStore(this); }
    gitDurabilityStore() { return gitDurabilityImpl.gitDurabilityStore(this); }
    topologyStore() { return topologyStoreImpl.topologyStore(this); }
    runSyncStatement<R = Record<string, unknown>>(name: managedSyncImpl.SyncStatementName, params?: readonly unknown[], opts?: managedSyncImpl.SyncStatementOptions) { return managedSyncImpl.runSyncStatement<R>(this, name, params, opts); }
    readGitHoldRecords<R = Record<string, unknown>>(opts?: GitHoldRecordsQuery) { return syncHoldReadsImpl.readGitHoldRecords<R>(this, opts); }
    readGitHoldRetryRequest(fingerprint: string) { return syncHoldReadsImpl.readGitHoldRetryRequest(this, fingerprint); }
    readGitHoldReportInputs(sourceId: string, fingerprint: string) { return syncHoldReadsImpl.readGitHoldReportInputs(this, sourceId, fingerprint); }
    lockGitHoldSummary(sourceId: string, incarnation: string) { return syncHoldStoreImpl.lockGitHoldSummary(this, sourceId, incarnation); }
    adjustGitHoldSummary(sourceId: string, incarnation: string, delta: number, weights: GitHoldSummaryWeights) { return syncHoldStoreImpl.adjustGitHoldSummary(this, sourceId, incarnation, delta, weights); }
    readGitHoldRow<R = Record<string, unknown>>(sourceId: string, incarnation: string, path: string) { return syncHoldStoreImpl.readGitHoldRow<R>(this, sourceId, incarnation, path); }
    writeGitHoldRow(sourceId: string, incarnation: string, path: string, record: object) { return syncHoldStoreImpl.writeGitHoldRow(this, sourceId, incarnation, path, record); }
    replaceGitHoldRow(sourceId: string, incarnation: string, path: string, expected: object, next: object) { return syncHoldStoreImpl.replaceGitHoldRow(this, sourceId, incarnation, path, expected, next); }
    deleteGitHoldRow(sourceId: string, incarnation: string, path: string) { return syncHoldStoreImpl.deleteGitHoldRow(this, sourceId, incarnation, path); }
    countGitHolds(sourceId: string, incarnation: string) { return syncHoldStoreImpl.countGitHolds(this, sourceId, incarnation); }
    readGitHoldListingRows<R = Record<string, unknown>>(sourceIds: readonly string[], limit: number) { return syncHoldStoreImpl.readGitHoldListingRows<R>(this, sourceIds, limit); }
    readGitHoldCodeCountRows(sourceIds: readonly string[]) { return syncHoldStoreImpl.readGitHoldCodeCountRows(this, sourceIds); }
    readGitImageHoldCountRows(sourceIds: readonly string[]) { return syncHoldStoreImpl.readGitImageHoldCountRows(this, sourceIds); }
    readHeldCoverageRows(sourceIds: readonly string[] | null) { return syncHoldStoreImpl.readHeldCoverageRows(this, sourceIds); }
    readSyncConversionRows<C = Record<string, unknown>>(sourceIds: readonly string[]) { return syncHoldStoreImpl.readSyncConversionRows<C>(this, sourceIds); }
    recordSyncConversion(sourceId: string, incarnation: string, conversion: syncHoldStoreImpl.SyncConversion) { return syncHoldStoreImpl.recordSyncConversion(this, sourceId, incarnation, conversion); }
    readSyncPassRow<V = Record<string, unknown>>(sourceId: string, incarnation: string) { return syncHoldStoreImpl.readSyncPassRow<V>(this, sourceId, incarnation); }
    readLiveSyncPassRows<V = Record<string, unknown>>(sourceIds: readonly string[] | null) { return syncHoldStoreImpl.readLiveSyncPassRows<V>(this, sourceIds); }
    writeSyncPassRow(sourceId: string, incarnation: string, value: { lease_token?: unknown }, opts?: SyncPassRowWrite) { return syncHoldStoreImpl.writeSyncPassRow(this, sourceId, incarnation, value, opts); }
    listLocalWriters(opts: { before: string | null; limit: number }) { return persistenceStateImpl.listLocalWriters(unscopedExecutor(this.engineSql, 'persistence: local writer list ran unscoped through executeRaw'), opts); }
    revokeLocalWriterRow(id: string) { return persistenceStateImpl.revokeLocalWriterRow(this.engineSql, id); }
    listPendingSegmentedProjections(filter: projectionQueueImpl.SegmentedProjectionFilter) { return projectionQueueImpl.listPendingSegmentedProjections(this.rawRead, filter); }
    selectProjectionWindowJobs(cursor: Pick<ProjectionScanCursor, 'after' | 'highWater'>, retryCooldown: boolean) { return projectionQueueImpl.selectProjectionWindowJobs(this.rawRead, cursor, retryCooldown); }
    rotateLocalWriterRow(rotation: persistenceStateImpl.LocalWriterRotation) { return persistenceStateImpl.rotateLocalWriterRow(this.engineSql, rotation); }
    clearStalePageGateReceipts(sourceId: string, slug: string, contentHash: string | null) { return trustWriteGateImpl.clearStalePageGateReceipts(this.engineSql, sourceId, slug, contentHash); }
    listWriteRequestsByRequestIds(requestIds: readonly string[]) { return persistenceJournalImpl.listWriteRequestsByRequestIds(unscopedExecutor(this.engineSql, 'persistence: request read ran unscoped through executeRaw'), requestIds); }
    listWriteRequestRows(principalKind: string, principalId: string, sourceId: string, filter: persistenceJournalImpl.WriteRequestListFilter) { return persistenceJournalImpl.listWriteRequestRows(unscopedExecutor(this.engineSql, 'persistence: receipt list ran unscoped through executeRaw'), principalKind, principalId, sourceId, filter); }
    insertWriteRequestGroup(group: persistenceJournalImpl.WriteRequestGroupInsert) { return persistenceJournalImpl.insertWriteRequestGroup(this.engineSql, group); }
    cancelWriteRow(cancel: persistenceJournalImpl.WriteCancellation) { return persistenceJournalImpl.cancelWriteRow(this.engineSql, cancel); }
    readWriteRequestProgress(id: string, opts?: { signal?: AbortSignal }) { return persistenceJournalImpl.readWriteRequestProgress(unscopedExecutor(this.engineSql, 'persistence: request progress read ran unscoped through executeRaw'), id, opts); }
    countOutstandingBySource(principalKind: string, principalId: string) { return persistenceJournalImpl.countOutstandingBySource(unscopedExecutor(this.engineSql, 'persistence: outstanding-by-source read ran unscoped through executeRaw'), principalKind, principalId); }
    listTopologyRecoveries(hostId: string, after: string | null, limit: number) { return persistenceClaimsImpl.listTopologyRecoveries(unscopedExecutor(this.engineSql, 'persistence: topology recovery scan ran unscoped through executeRaw'), hostId, after, limit); }
    readTopologyChange(principalId: string, requestId: string) { return persistenceClaimsImpl.readTopologyChange(unscopedExecutor(this.engineSql, 'persistence: topology receipt read ran unscoped through executeRaw'), principalId, requestId); }
    listRequestsCarryingClaim(q: factsPurgePlanImpl.PurgeClaimNeedles & { limit: number }) { return factsPurgePlanImpl.listRequestsCarryingClaim(this.rawRead, q); }
    listStagingPartEdges(sourceId: string, keep: number, after: { id: string; part: number }) { return factsPurgeImpl.listStagingPartEdges(this.rawRead, sourceId, keep, after); }
    listStagingsHoldingClaim(sourceId: string, claim: string) { return factsPurgeImpl.listStagingsHoldingClaim(this.rawRead, sourceId, claim); }
    purgeSubjectPageLive(sourceId: string, slug: string) { return factsPurgeImpl.purgeSubjectPageLive(this.rawRead, sourceId, slug); }
    listPurgePagesById(sourceId: string, pageIds: number[]) { return factsPurgeImpl.listPurgePagesById(this.rawRead, sourceId, pageIds); }
    listPurgeMatchCandidates(sourceId: string, text: string) { return factsPurgeImpl.listPurgeMatchCandidates(this.rawRead, sourceId, text); }
    listLivePageTitles(sourceId: string, slugs: string[]) { return factsTrustImpl.listLivePageTitles(this.rawRead, sourceId, slugs); }
    computeFactFingerprints(texts: string[]) { return factsTrustImpl.computeFactFingerprints(this.rawRead, texts); }
    deletePurgedFeedbackRows(sourceId: string, slugs: readonly string[]) { return purgeStoresImpl.deletePurgedFeedbackRows(this, sourceId, slugs); }
    deletePurgedNameStoreRows(sourceId: string, slugs: readonly string[]) { return purgeStoresImpl.deletePurgedNameStoreRows(this, sourceId, slugs); }
    clearQueryCache(sourceId?: string) { return purgeStoresImpl.clearQueryCache(this, sourceId); }
    expireFactSuperseded(factId: number, validUntil: string | null) { return factsTrustImpl.expireFactSuperseded(this.rawRead, factId, validUntil); }
    retireSupersededFact(q: { oldId: number; sourceId: string; newId: number; until: Date | null }) { return factsTrustImpl.retireSupersededFact(this.rawRead, q); }
    expireFactAtDate(factId: number, today: string) { return factsTrustImpl.expireFactAtDate(this.rawRead, factId, today); }
    planFactPurgeIds(sourceId: string, visibility: string, factHash: string, subject: string) { return factsPurgeImpl.planFactPurgeIds(this.rawRead, sourceId, visibility, factHash, subject); }
    listPagesForPurgeRewrite(sourceId: string, pageIds: number[]) { return factsPurgeImpl.listPagesForPurgeRewrite(this.rawRead, sourceId, pageIds); }
    updatePageBodyForPurge(sourceId: string, pageId: number, compiled: string, timeline: string, hash: string) { return factsPurgeImpl.updatePageBodyForPurge(this.rawRead, sourceId, pageId, compiled, timeline, hash); }
    lockPurgeSource(sourceId: string) { return factsPurgeImpl.lockPurgeSource(this.rawRead, sourceId); }
    deletePurgedTakes(takeIds: number[]) { return factsPurgeImpl.deletePurgedTakes(this.rawRead, takeIds); }
    deletePurgeTrustProposals(sourceId: string, factIds: number[], takeIds: number[]) { return factsPurgeImpl.deletePurgeTrustProposals(this.rawRead, sourceId, factIds, takeIds); }
    deletePurgeOpenLoops(sourceId: string, factIds: number[]) { return factsPurgeImpl.deletePurgeOpenLoops(this.rawRead, sourceId, factIds); }
    deletePurgeWriteGateHolds(sourceId: string, factHash: string) { return factsPurgeImpl.deletePurgeWriteGateHolds(this.rawRead, sourceId, factHash); }
    deletePurgeWriteGateReceipts(factIds: string[], takeIds: string[], holdIds: string[]) { return factsPurgeImpl.deletePurgeWriteGateReceipts(this.rawRead, factIds, takeIds, holdIds); }
    blankPurgeCoreEditNotices(sourceId: string, loweredFact: string) { return factsPurgeImpl.blankPurgeCoreEditNotices(this.rawRead, sourceId, loweredFact); }
    deletePurgedFacts(factIds: number[], sourceId: string) { return factsPurgeImpl.deletePurgedFacts(this.rawRead, factIds, sourceId); }
    deletePurgedChunks(pageIds: number[]) { return factsPurgeImpl.deletePurgedChunks(this.rawRead, pageIds); }
    deleteProbePageFacts(sourceId: string, slugs: readonly string[]) { return factsPurgeImpl.deleteProbePageFacts(this.rawRead, sourceId, slugs); }
    readBeliefRedactions(sourceId: string, subjectKeys: readonly string[], fieldHashes: readonly string[]) { return beliefLedgerImpl.readBeliefRedactions(unscopedExecutor(this.engineSql, 'belief: the ledger write path ran this read through executeRaw unscoped'), sourceId, subjectKeys, fieldHashes); }
    registerPurgeRedaction(row: beliefPurgeImpl.PurgeRedactionInsert) { return beliefPurgeImpl.registerPurgeRedaction(this.engineSql, row); }
    releasePurgeRedactionsForField(row: beliefPurgeImpl.PurgeRedactionRelease) { return beliefPurgeImpl.releasePurgeRedactionsForField(this.engineSql, row); }
    listDerivedStreamSlugs(sourceId: string, factIds: readonly number[], takeIds: readonly number[], pageIds: readonly number[]) { return beliefPurgeLedgerImpl.listDerivedStreamSlugs(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, factIds, takeIds, pageIds); }
    listMissingPreimages(pageIds: readonly number[], revisions: readonly string[]) { return beliefPurgeLedgerImpl.listMissingPreimages(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), pageIds, revisions); }
    redactPurgedBeliefKeys(input: beliefPurgeLedgerImpl.RedactPurgedKeysInput) { return beliefPurgeLedgerImpl.redactPurgedBeliefKeys(this.engineSql, input); }
    listBeliefCarrierEvents(sourceId: string, after: number) { return beliefPurgeLedgerImpl.listBeliefCarrierEvents(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, after); }
    readBeliefEventValue(sourceId: string, id: number) { return beliefPurgeLedgerImpl.readBeliefEventValue(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, id); }
    rewriteBeliefEventFields(input: beliefPurgeLedgerImpl.BeliefEventRewrite) { return beliefPurgeLedgerImpl.rewriteBeliefEventFields(this.engineSql, input); }
    rechainBeliefPriorHash(input: beliefPurgeLedgerImpl.BeliefPriorRechain) { return beliefPurgeLedgerImpl.rechainBeliefPriorHash(this.engineSql, input); }
    listBeliefQuotingRows(kind: beliefPurgeLedgerImpl.BeliefQuotingKind, sourceId: string, after: number) { return beliefPurgeLedgerImpl.listBeliefQuotingRows(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), kind, sourceId, after); }
    listPageBeliefLifetimes(sourceId: string, slug: string, pageId: number) { return beliefPurgeLedgerImpl.listPageBeliefLifetimes(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, slug, pageId); }
    listPagePurgeLiveClaims(sourceId: string, slug: string, pageId: number) { return beliefPurgeLedgerImpl.listPagePurgeLiveClaims(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, slug, pageId); }
    listPageVersionFenceBodies(pageId: number, after: number) { return beliefPurgeLedgerImpl.listPageVersionFenceBodies(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), pageId, after); }
    listLifetimeClaimEvents(sourceId: string, lifetimes: readonly string[], after: number) { return beliefPurgeLedgerImpl.listLifetimeClaimEvents(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, lifetimes, after); }
    listPurgeCarrierVersions(sourceId: string, versionIds: readonly number[]) { return beliefPurgeLedgerImpl.listPurgeCarrierVersions(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, versionIds); }
    listKnownBeliefSubjectKeys(sourceId: string, keys: readonly string[]) { return beliefPurgeLedgerImpl.listKnownBeliefSubjectKeys(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, keys); }
    readOpCheckpointRecords(op: string, fingerprints: readonly string[]) { return opCheckpointImpl.readOpCheckpointRecords(this, op, fingerprints); }
    writeOpCheckpointRecords(op: string, rows: ReadonlyArray<{ fingerprint: string; record: unknown }>) { return opCheckpointImpl.writeOpCheckpointRecords(this, op, rows); }
    readOpCheckpointRecord(op: string, fingerprint: string, opts?: { freshWithinDays?: number }) { return writeMiscImpl.readOpCheckpointRecord(this.writeMiscReads, op, fingerprint, opts); }
    readHealthMemoClock() { return writeMiscImpl.readHealthMemoClock(this.writeMiscReads); }
    listSynopsisSourceIds() { return writeMiscImpl.listSynopsisSourceIds(this.writeMiscReads); }
    readLinkedMember(system: string, externalId: string) { return accessMembersImpl.readLinkedMember(this, system, externalId); }
    expireMemoryProposals(reason: string) { return writeMiscImpl.expireMemoryProposals(this.engineSql, reason); }
    listAwaitingMemoryProposals(limit: number) { return writeMiscImpl.listAwaitingMemoryProposals(this.writeMiscReads, limit); }
    readMemoryProposal(principalKind: string, principalId: string, requestId: string) { return writeMiscImpl.readMemoryProposal(this.writeMiscReads, principalKind, principalId, requestId); }
    purgeMemoryProposals(retentionDays: number) { return writeMiscImpl.purgeMemoryProposals(this.engineSql, retentionDays); }
    readPendingProposalSummary() { return writeMiscImpl.readPendingProposalSummary(this.writeMiscReads); }
    listMemoryProposalRows(query: writeMiscImpl.ProposalListQuery) { return writeMiscImpl.listMemoryProposalRows(this.writeMiscReads, query); }
    listOwnerProposalRows(requestId: string) { return writeMiscImpl.listOwnerProposalRows(this.writeMiscReads, requestId); }
    attachSourcePath(sourceId: string, localPath: string, opts?: writeMiscImpl.AttachSourcePathOptions) { return writeMiscImpl.attachSourcePath(this.engineSql, sourceId, localPath, opts); }

    // Extraction watermark, receipts and bookkeeping (engine-sql/page-extraction-state.ts, extract-bookkeeping.ts), the link-extraction lag row,
    // the ontology rival, the revision filter, the attendance lookup and the extract backlog and rollup reads.
    readPageExtractionWatermark(sourceId: string, slug: string, pipeline: PageExtractionPipeline) { return pageExtractionStateImpl.readPageExtractionWatermark(unscopedExecutor(this.engineSql, 'extraction watermark: read ran unscoped through executeRaw'), sourceId, slug, pipeline); }
    commitPageExtraction(commit: PageExtractionCommit) { return pageExtractionStateImpl.commitPageExtraction(this.engineSql, commit); }
    readPageExtractionReceipt(pageId: number, pipeline: PageExtractionPipeline) { return pageExtractionStateImpl.readPageExtractionReceipt(unscopedExecutor(this.engineSql, 'extraction receipt: read ran unscoped through executeRaw'), pageId, pipeline); }
    clearPageExtractionState(pageId: number, pipeline: PageExtractionPipeline) { return pageExtractionStateImpl.clearPageExtractionState(this.engineSql, pageId, pipeline); }
    writePageExtractionReceipt(pageId: number, pipeline: PageExtractionPipeline, pipelineVersion: number, receipt: Record<string, unknown>) { return pageExtractionStateImpl.writePageExtractionReceipt(this.engineSql, pageId, pipeline, pipelineVersion, receipt); }
    async readExtractReceiptSlot(sourceId: string, slug: string) { return extractBookkeeping.readExtractReceiptSlot(this, sourceId, slug); }
    async readExtractReceiptSeal(sourceId: string, slug: string, safeVersion: number) { return extractBookkeeping.readExtractReceiptSeal(this, sourceId, slug, safeVersion); }
    async upsertExtractRollupDay(d: extractBookkeeping.ExtractRollupDelta, opts?: { preV141?: boolean }) { return extractBookkeeping.upsertExtractRollupDay(this, d, opts); }
    readExtractionLagCounts(q: entityReadsImpl.ExtractionLagQuery) { return entityReadsImpl.readExtractionLagCounts(this.untimedRead, q); }
    readOntologyRival(sourceId: string, entitySlug: string, dimension: string, excludeId: number) { return factsTrustImpl.readOntologyRival(this.rawRead, sourceId, entitySlug, dimension, excludeId); }
    filterPagesAtRevision(refs: readonly PageAtRevisionRef[]) { return cliReadsImpl.filterPagesAtRevision(this.cliReads, refs); }
    listAttendanceMatches(sourceId: string, query: attendancePages.AttendanceMatchQuery) { return attendancePages.listAttendanceMatches(this, sourceId, query); }
    listExtractionPendingPages(opts: { sourceIds?: string[]; sourceId?: string; excludePrivate?: boolean; limit: number; offset: number }) { return cliReadsOpsImpl.listExtractionPendingPages(this.rawRead, opts); }
    readExtractKindRollup7d(kind: string) { return doctorDerivedImpl.readExtractKindRollup7d(this.rawRead, kind); }
    countAtomExtractionBacklog(query: atomBacklogImpl.AtomBacklogQuery, opts?: { signal?: AbortSignal }) {
      return atomBacklogImpl.countAtomExtractionBacklog((sql, params) => this.executeRaw(sql, params, opts?.signal ? { signal: opts.signal } : undefined), query);
    }
}

export interface PgliteFacadeMembers extends BrainEngine {}

// Receipt delegates are installed before the engine copies this facade's descriptors.
import * as peoplePromotions from '../engine-sql/people-promotions.ts';
import * as graduationCatalog from '../engine-sql/graduation-catalog.ts';
Object.assign(PgliteFacadeMembers.prototype, {
  readPeoplePromotionReceipt(this: BrainEngine, q: peoplePromotions.PeoplePromotionQuery) { return peoplePromotions.readPeoplePromotionReceipt(this.executeRaw.bind(this), q); },
  listPendingPeoplePromotions(this: BrainEngine, sourceIds?: readonly string[]) { return peoplePromotions.listPendingPeoplePromotions(this.executeRaw.bind(this), sourceIds); },
  insertPeoplePromotionReceipt(this: BrainEngine, row: peoplePromotions.PeoplePromotionInsert) { return peoplePromotions.insertPeoplePromotionReceipt(this.executeRaw.bind(this), row); },
  patchPeoplePromotionReceipt(this: BrainEngine, id: string, patch: peoplePromotions.PeoplePromotionPatch) { return peoplePromotions.patchPeoplePromotionReceipt(this.executeRaw.bind(this), id, patch); },
  acquirePeoplePromotionLease(this: BrainEngine, id: string, holder: string) { return peoplePromotions.acquirePeoplePromotionLease(this.executeRaw.bind(this), id, holder); },
  releasePeoplePromotionLease(this: BrainEngine, id: string, holder: string) { return peoplePromotions.releasePeoplePromotionLease(this.executeRaw.bind(this), id, holder); },

  // The graduation catalog's relation set and recorded schema version (SQL in engine-sql/graduation-catalog.ts).
  listCatalogRelations(this: BrainEngine) { return graduationCatalog.listCatalogRelations(this); },
  readCatalogSchemaVersion(this: BrainEngine) { return graduationCatalog.readCatalogSchemaVersion(this); },

  readChronicleBackfillBatch(this: BrainEngine, q: chronicleReadsImpl.ChronicleBackfillBatchQuery) { return chronicleReadsImpl.readChronicleBackfillBatch(this, q); },
  async setTakeSupersededBy(this: BrainEngine, pageId: number, rowNum: number, supersededBy: number | null) { return takesReads.setTakeSupersededBy(this, pageId, rowNum, supersededBy); },

  listDecideReviewProposals(this: BrainEngine, status: string) { return decideProposals.listDecideReviewProposals(this, status); },
  getDecideReviewProposal(this: BrainEngine, id: number, lock?: boolean) { return decideProposals.getDecideReviewProposal(this, id, lock); },
  transitionDecideReviewProposal(this: BrainEngine, id: number, from: string, to: string) { return decideProposals.transitionDecideReviewProposal(this, id, from, to); },
  listDecideReviewProposalIds(this: BrainEngine, sweepId: string, includeWithdrawals: boolean) { return decideProposals.listDecideReviewProposalIds(this, sweepId, includeWithdrawals); },
  readProposalReviewRates(this: BrainEngine) { return decideProposals.readProposalReviewRates(this); },
  listDueDecideReviewQueue(this: BrainEngine, kind: string, sourceId: string, limit: number) { return decideProposals.listDueDecideReviewQueue(this, kind, sourceId, limit); },
});
