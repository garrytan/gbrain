import * as segmentedWritesImpl from '../engine-sql/segmented-writes.ts';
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
import * as jobsAdmission from '../engine-sql/jobs.ts';
import * as timelineRepairImpl from '../engine-sql/timeline-repair-reads.ts';
import * as oauthRevocation from '../engine-sql/oauth-revocation.ts';
import * as connectorAttempts from '../engine-sql/connector-attempts.ts';
import * as clientGrants from '../engine-sql/client-grants.ts';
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
import * as chronicleLedger from '../engine-sql/chronicle-ledger.ts';
import * as chronicleExecutorImpl from '../engine-sql/chronicle-executor.ts';
import * as chronicleReadsImpl from '../engine-sql/chronicle-reads.ts';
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
import { requestSignal, throwIfRequestAborted } from '../request-signal.ts';
import { refuseAborted, refuseRawWrites, refuseWrites } from '../engine-sql/abort-aware.ts';
import { validateSlug, contentHash, isBlankBody, rowToPage, rowToStalePage, rowToChunk, rowToSearchResult, parseEmbedding, tryParseEmbedding, isUndefinedTableError, warnOncePerProcess } from '../utils.ts';
import * as factsImpl from '../engine-sql/facts.ts';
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
import { scopedRead, unscopedExecutor } from '../engine-sql/brands.ts';
import * as entityReadsImpl from '../engine-sql/entity-reads.ts';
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
import * as worktreeClaimImpl from '../engine-sql/worktree-claim.ts';
import type { WorktreeClaimStore } from '../engine-sql/worktree-claim.ts';
import * as writerAdminImpl from '../engine-sql/writer-admin.ts';
import type { WriterAdminStateOptions, WriterAdminStore } from '../engine-sql/writer-admin.ts';
import * as writerReleaseImpl from '../engine-sql/writer-release.ts';
import type { CounterColumn } from '../engine-sql/writer-release.ts';
import * as publicationJournalImpl from '../engine-sql/publication-journal.ts';
import type { StoredWorktreeManifest } from '../persistence/worktree-manifest.ts';
import * as opCheckpointImpl from '../engine-sql/op-checkpoint.ts';
import * as persistenceDeclarationImpl from '../engine-sql/persistence-declaration.ts';
import type { DurablePersistenceSettings } from '../engine-sql/persistence-declaration.ts';
import * as persistenceJournalImpl from '../engine-sql/persistence-journal.ts';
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
import * as factsCycleImpl from '../engine-sql/facts-cycle.ts';
import * as factsPurgeImpl from '../engine-sql/facts-purge.ts';
import * as factsPurgePlanImpl from '../engine-sql/facts-purge-plan.ts';
import * as projectionRebuildImpl from '../engine-sql/projection-rebuild.ts';
import * as projectionQueueImpl from '../engine-sql/projection-queue.ts';
import type { ProjectionScanCursor } from '../page-state/projection-window.ts';
import * as factsRecallImpl from '../engine-sql/facts-recall.ts';
import * as factsTrustImpl from '../engine-sql/facts-trust.ts';
import * as versionPrune from '../engine-sql/version-prune.ts';
import * as writerVersionsImpl from '../engine-sql/writer-versions.ts';
import * as writerStatusImpl from '../engine-sql/writer-status.ts';
import * as connectGateImpl from '../engine-sql/connect-gate.ts';
import type { AccessMemberLookup, AccessMemberRow, AudiencePrincipalRows, MayActForVia, MemberBindingVia } from '../engine-sql/access-control.ts';
import * as oauthClients from '../engine-sql/oauth-clients.ts';
import * as takesReads from '../engine-sql/takes-reads.ts';
import * as trustTierReads from '../engine-sql/trust-tier-reads.ts';
import * as trustScan from '../engine-sql/trust-scan.ts';
import * as segmentedPurgeWrites from '../engine-sql/segmented-purge-writes.ts';
import * as linkReadsImpl from '../engine-sql/link-reads.ts';
import * as chunkReadsImpl from '../engine-sql/chunk-reads.ts';
import { chunkManifestReads } from '../search/safe-chunks.ts';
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

async function whenNotAborted<T>(fn: () => Promise<T>): Promise<T> { throwIfRequestAborted(); return fn(); }

// Pure method moves from postgres-engine.ts; descriptors preserve the engine receiver.
export class PostgresFacadeMembers {
  declare private readonly chunkRead: ReturnType<typeof unscopedExecutor>;
  declare private readonly cliReads: ReturnType<typeof unscopedExecutor>;
  declare private readonly writeMiscReads: ReturnType<typeof unscopedExecutor>;
  declare private readonly decideRead: <T>(fn: (exec: ReturnType<typeof unscopedExecutor>) => Promise<T>) => Promise<T>;
  declare private readonly writeMiscRead: <T>(fn: (exec: ReturnType<typeof unscopedExecutor>) => Promise<T>) => Promise<T>;
  declare private readonly _pageTransaction: boolean;
  declare private readonly engineSql: SqlExecutor;
  declare private readonly autocommitSql: SqlExecutor;
  declare private readonly directRawSql: SqlExecutor;
  declare private readonly linkRead: ReturnType<typeof unscopedExecutor>;
  declare private readonly timelineRead: ReturnType<typeof unscopedExecutor>;
  declare private readonly ownRawRead: <T>(fn: (exec: Pick<BrainEngine, 'executeRaw'>) => Promise<T>) => Promise<T>;
  declare private readonly preparationRead: <T>(fn: (exec: SqlExecutor) => Promise<T>, unbounded?: boolean) => Promise<T>;
  declare private readonly engineSqlRead: <T>(fn: (exec: SqlExecutor) => Promise<T>) => Promise<T>;
  declare private readonly engineRead: <T>(fn: (exec: ReturnType<typeof unscopedExecutor>) => Promise<T>) => Promise<T>;

  findPagesByTitles(titleNorms: readonly string[], sourceIds: readonly string[], types: readonly string[], opts?: { excludePrivate?: boolean }) {
    return this.engineRead(exec => aliasFanoutReadsImpl.findPagesByTitles(exec, titleNorms, sourceIds, types, opts));
  }
readDreamJobStatus(id: number) { return dreamCycleImpl.readDreamJobStatus(this.executeRaw.bind(this), id); }
    ensureDreamMapConfigRow(key: string) { return dreamCycleImpl.ensureDreamMapConfigRow(this.executeRaw.bind(this), key); }
    lockDreamMapConfigRow(key: string) { return dreamCycleImpl.lockDreamMapConfigRow(this.executeRaw.bind(this), key); }
    writeDreamMapConfigRow(key: string, value: string) { return dreamCycleImpl.writeDreamMapConfigRow(this.executeRaw.bind(this), key, value); }

    // Facts statements, purge, withdrawal, relink and fence repair (engine-sql/facts-purge.ts), through executeRaw as before.

    // The renewal ran on executeRawDirect (consumer.ts); the expiry on the consumer's statement engine, direct while its route is.
    // Group A (decide store). The reads a doctor check reaches run bounded: they honour a read deadline as the typed preparation reads do (statement-deadline.ts BOUNDED_TYPED_READS).

    // autocommitSql keeps executeRaw's read-only-default retry (#7183); refuseAborted keeps executeRaw's refusal of a cancelled request, which sends no UPDATE.
    // The member lookup and the folder access read run through this engine's executeRaw, as access/caller.ts did; under a
    // preparer's read deadline they run as the other typed preparation reads do (preparationRead), ending at the deadline.



    // Each fallback shape is its own bounded read: under a read deadline a shared transaction would stay failed after the first missing-column error (25P02).

    // The CLI import and extract reads that ran unscoped through executeRaw (engine-sql/cli-reads-import.ts), on the current connection.
    /** Page-write reads (engine-sql/write-misc.ts); a preparation read ends at its deadline, a locked read runs in the caller's transaction. */
    // Every column of every token, as `gbrain auth list` selected it (master's SELECT * rows).
    writeOpCheckpointKeys(op: string, fingerprint: string, keys: string[]) { return opCheckpointImpl.writeOpCheckpointKeys(this, op, fingerprint, keys); }
    appendOpCheckpointPaths(op: string, fingerprint: string, paths: string[]) { return opCheckpointImpl.appendOpCheckpointPaths(this, op, fingerprint, paths); }
    deleteOpCheckpointPaths(op: string, fingerprint: string) { return opCheckpointImpl.deleteOpCheckpointPaths(this, op, fingerprint); }
    claimHousekeepingTurn(claim: housekeepingImpl.HousekeepingTurnClaim, opts?: { signal?: AbortSignal; direct?: boolean }) { return housekeepingImpl.claimHousekeepingTurn(opts?.direct ? this.directRawSql : this.autocommitSql, claim, { signal: opts?.signal }); }
    completeHousekeepingTurn(turn: { op: string; hostId: string }, opts?: { direct?: boolean }) { return housekeepingImpl.completeHousekeepingTurn(opts?.direct ? this.directRawSql : this.autocommitSql, turn); }
    listFenceCandidateRecords(op: string, sourceIds?: readonly string[]) { return doctorCheckpointsImpl.listFenceCandidateRecords(this.executeRaw.bind(this), op, sourceIds); }
    listDerivedOriginParks(op: string) { return doctorCheckpointsImpl.listDerivedOriginParks(this.executeRaw.bind(this), op); }
    listManagedSyncBacklogHeaders() { return doctorCheckpointsImpl.listManagedSyncBacklogHeaders(this.executeRaw.bind(this)); }
    listFenceCensusSources(sourceIds: readonly string[] | null) { return fenceCensusImpl.listFenceCensusSources(this.executeRaw.bind(this), sourceIds); }
    readFencePassHorizon(graceMs: number) { return fenceCensusImpl.readFencePassHorizon(this.executeRaw.bind(this), graceMs); }
    listFenceCensusPagesById(sourceId: string, afterId: number, limit: number) { return fenceCensusImpl.listFenceCensusPagesById(this.executeRaw.bind(this), sourceId, afterId, limit); }
    listFenceCensusPagesUpdated(sourceId: string, lower: string, after: { at: string; id: number } | null, limit: number) { return fenceCensusImpl.listFenceCensusPagesUpdated(this.executeRaw.bind(this), sourceId, lower, after, limit); }
    listLiveFencePageIds(pageIds: readonly number[]) { return fenceCensusImpl.listLiveFencePageIds(this.executeRaw.bind(this), pageIds); }
    readFenceScanRecord(op: string, fingerprint: string) { return fenceCensusImpl.readFenceScanRecord(this.executeRaw.bind(this), op, fingerprint); }
    writeFenceScanRecord(op: string, fingerprint: string, record: Parameters<typeof fenceCensusImpl.writeFenceScanRecord>[3]) { return fenceCensusImpl.writeFenceScanRecord(this.executeRaw.bind(this), op, fingerprint, record); }
    upsertFenceCandidatePart(op: string, fingerprint: string, ids: { sourceId: string; incarnation: string; key: string }, part: 'page' | 'file', finding: Parameters<typeof fenceCensusImpl.upsertFenceCandidatePart>[5]) { return fenceCensusImpl.upsertFenceCandidatePart(this.executeRaw.bind(this), op, fingerprint, ids, part, finding); }
    clearFenceCandidateParts(op: string, fingerprints: readonly string[], part: 'page' | 'file') { return fenceCensusImpl.clearFenceCandidateParts(this.executeRaw.bind(this), op, fingerprints, part); }
    readFenceTrendRecords(op: string, sourceIds: readonly string[], fromDay: string) { return fenceCensusImpl.readFenceTrendRecords(this.executeRaw.bind(this), op, sourceIds, fromDay); }
    listSourceCheckpointRecords<R>(op: string, sourceIds: readonly string[] | null) { return fenceRepairRecordsImpl.listSourceCheckpointRecords<R>(this, op, sourceIds); }
    insertOpCheckpointIfAbsent(op: string, fingerprint: string, completedKeys: readonly unknown[]) { return fenceRepairRecordsImpl.insertOpCheckpointIfAbsent(this, op, fingerprint, completedKeys); }
    upsertFenceTrendRunRecord(op: string, fingerprint: string, record: unknown) { return fenceRepairRecordsImpl.upsertFenceTrendRunRecord(this, op, fingerprint, record); }
    readWorktreeAdmission(key: persistenceAdmissionImpl.WorktreeAdmissionKey, opts?: { lockRefresh?: boolean }) { return persistenceAdmissionImpl.readWorktreeAdmission(this, key, opts); }
    completeSyncedRefresh(refreshId: string) { return persistenceAdmissionImpl.completeSyncedRefresh(this, refreshId); }
    hasDeferralRoom(worktreeId: string, capability: string, liveMs: number) { return this.ownRawRead(exec => persistenceAdmissionImpl.hasDeferralRoom(exec, worktreeId, capability, liveMs)); }
    readRefreshTiming(refreshId: string) { return this.ownRawRead(exec => persistenceAdmissionImpl.readRefreshTiming(exec, refreshId)); }
    countHeldBehindImport(sourceId: string, principal: { kind: string; id: string } | null) { return this.ownRawRead(exec => persistenceAdmissionImpl.countHeldBehindImport(exec, sourceId, principal)); }
    listRequestsForSlugs(sourceId: string, slugs: readonly string[], limit: number, after: string) { return pagePurgeJournalImpl.listRequestsForSlugs(this, sourceId, slugs, limit, after); }
    readJournalCeiling(sourceId: string) { return this.ownRawRead(exec => pagePurgeJournalImpl.readJournalCeiling(exec, sourceId)); }
    sweepJournalChunk(q: pagePurgeJournalImpl.JournalChunkQuery) { return pagePurgeJournalImpl.sweepJournalChunk(this.autocommitSql, q); }
    readEffectBytes(requestId: string) { return pagePurgeJournalImpl.readEffectBytes(this, requestId); }
    redactWriteRequestRow(redaction: pagePurgeJournalImpl.RequestRedaction) { return pagePurgeJournalImpl.redactWriteRequestRow(this, redaction); }
    releaseTerminalBytes(key: string, bytes: number) { return pagePurgeJournalImpl.releaseTerminalBytes(this, key, bytes); }
    listOverdueHeldWrites<R = Record<string, unknown>>(hostId: string, maxWaitMs: number, hold: ownerScansImpl.OverdueHoldKind, opts?: { signal?: AbortSignal }) { return ownerScansImpl.listOverdueHeldWrites<R>(unscopedExecutor(this.autocommitSql, 'persistence: overdue hold scan ran unscoped through executeRaw'), hostId, maxWaitMs, hold, opts); }
    readRefreshBarrierMaxWaitMs(opts?: { signal?: AbortSignal }) { return ownerScansImpl.readRefreshBarrierMaxWaitMs(unscopedExecutor(this.autocommitSql, 'persistence: refresh-barrier wait limit read ran unscoped through executeRaw'), opts); }
    lockOverdueHold(q: ownerScansImpl.OverdueHoldLock) { return ownerScansImpl.lockOverdueHold(refuseAborted(this.autocommitSql), q); }
    worktreeRecoveryBlocked(worktreeId: string, excludeId: string) { return publicationJournalImpl.worktreeRecoveryBlocked(unscopedExecutor(refuseAborted(this.autocommitSql), 'persistence: publication recovery recheck ran unscoped through executeRaw'), worktreeId, excludeId); }
    lockPublicationSource(sourceId: string) { return publicationJournalImpl.lockPublicationSource(refuseAborted(this.autocommitSql), sourceId); }
    lockWriteRequestForPublication(id: string) { return persistenceJournalImpl.lockWriteRequest(refuseAborted(this.autocommitSql), id); }
    startWriteRequestPublication(id: string) { return publicationJournalImpl.startWriteRequestPublication(refuseAborted(this.autocommitSql), id); }
    listOwnerRecoveryHeads<R = Record<string, unknown>>(hostId: string, excluded: readonly string[], opts?: { signal?: AbortSignal; direct?: boolean }) { return ownerScansImpl.listOwnerRecoveryHeads<R>(unscopedExecutor(opts?.direct ? this.directRawSql : this.engineSql, 'persistence: owner recovery scan ran unscoped through executeRaw'), hostId, excluded, { signal: opts?.signal }); }
    listSourceLastCommits(sourceIds: readonly string[]) { return ownerScansImpl.listSourceLastCommits(unscopedExecutor(this.engineSql, 'persistence: refresh resume source read ran unscoped through executeRaw'), sourceIds); }
    listResumableRefreshes<R = Record<string, unknown>>(hostId: string, budgetMs: number) { return ownerScansImpl.listResumableRefreshes<R>(unscopedExecutor(this.engineSql, 'persistence: refresh resume scan ran unscoped through executeRaw'), hostId, budgetMs); }
    lockSourceForUpdate(sourceId: string) { return sourcesImpl.lockSourceForUpdate(this.autocommitSql, sourceId); }
    insertSource(row: sourcesImpl.SourceInsert) { return sourcesImpl.insertSource(this.autocommitSql, row); }
    readPageSizeRows(sourceId: string, maxBytes: number, slugs: readonly string[] | null) { return this.engineSqlRead(exec => sourcesImpl.readPageSizeRows(unscopedExecutor(exec, 'sources: the sync size-state read ran it unscoped through executeRaw'), sourceId, maxBytes, slugs)); }
    holdPageEmbedding(pageId: number, reason: string) { return sourcesImpl.holdPageEmbedding(this.autocommitSql, pageId, reason); }
    readLiveGenerationRow(key: generationsImpl.GenerationRowKey) { return generationsImpl.readLiveGenerationRow(this.executeRaw.bind(this), key); }
    readGenerationRestored(key: generationsImpl.GenerationRowKey) { return generationsImpl.readGenerationRestored(this.executeRaw.bind(this), key); }
    clearTieHeldGenerationRows(sourceId: string, kind: string, ownerPrefix: string) { return generationsImpl.clearTieHeldGenerationRows(this.executeRaw.bind(this), sourceId, kind, ownerPrefix); }
    listHeldGenerationRows(sourceIds: readonly string[], kind: string, filter: generationRepairImpl.GenerationRepairFilter) { return generationRepairImpl.listHeldGenerationRows(this.executeRaw.bind(this), sourceIds, kind, filter); }
    readIncompleteSyncReceipt(spec: checkpointValidationImpl.IncompleteSyncReceiptSpec) { return checkpointValidationImpl.readIncompleteSyncReceipt(this, spec); }
    readOpenPassWork(spec: checkpointValidationImpl.OpenPassWorkSpec) { return checkpointValidationImpl.readOpenPassWork(this, spec); }
    readIncompleteSyncReceiptRows(spec: checkpointValidationImpl.IncompleteSyncReceiptSpec) { return checkpointValidationImpl.readIncompleteSyncReceiptRows(this, spec); }
    listCapacityCounters() { return doctorPersistenceImpl.listCapacityCounters(this.executeRaw.bind(this)); }
    listSourceBindingsForMovement(sourceIds: string[] | null) { return doctorPersistenceImpl.listSourceBindingsForMovement(this.executeRaw.bind(this), sourceIds); }
    listHostCheckoutBindings(sourceIds: readonly string[], hostId: string) { return doctorPersistenceImpl.listHostCheckoutBindings(this.executeRaw.bind(this), sourceIds, hostId); }
    listReservationsAfter(after: string, limit: number) { return this.preparationRead(exec => housekeepingImpl.listReservationsAfter(unscopedExecutor(exec, 'persistence: reservation sweep read ran unscoped through executeRaw'), after, limit)); }
    // The settlement-time true-up (engine-sql/persistence-housekeeping.ts): the root's candidate read, the transaction's write.
    listTrueUpRequests(ids: readonly string[]) { return housekeepingImpl.listTrueUpRequests(this.engineSql, ids); }
    trueUpReservations(rows: readonly housekeepingImpl.TrueUpReservation[]) { return housekeepingImpl.trueUpReservations(this.engineSql, rows); }
    readReceiptBudget(retentionKey: string, floorDays: number) { return this.preparationRead(exec => housekeepingImpl.readReceiptBudget(unscopedExecutor(exec, 'persistence: receipt budget read ran unscoped through executeRaw'), retentionKey, floorDays)); }
    listCompactableReceipts<R = Record<string, unknown>>(retentionDays: number) { return this.preparationRead(exec => housekeepingImpl.listCompactableReceipts<R>(unscopedExecutor(exec, 'persistence: compaction listing ran unscoped through executeRaw'), retentionDays)); }
    readAdmittedWriteRequests(principalKind: string, principalId: string, requestIds: readonly string[], committedOnly: boolean) { return syncRunReadsImpl.readAdmittedWriteRequests(this, principalKind, principalId, requestIds, committedOnly); }
    writeSyncAdmissionStamp(op: string, fingerprint: string, value: string) { return syncAdmissionImpl.writeSyncAdmissionStamp(this, op, fingerprint, value); }
    readSyncAdmissionEffects(input: SyncAdmissionEffectsInput) { return syncAdmissionImpl.readSyncAdmissionEffects(this, input); }
    expireStaleWriteClaims(expiry: persistenceClaimsImpl.ClaimExpiry, opts?: { signal?: AbortSignal; direct?: boolean }) { return persistenceClaimsImpl.expireStaleWriteClaims(opts?.direct ? this.directRawSql : this.autocommitSql, expiry, { signal: opts?.signal }); }
    hasClaimableWrite(hostId: string, excludeRoots: string[], opts?: { priority?: boolean | null; signal?: AbortSignal }) { return persistenceClaimsImpl.hasClaimableWrite(unscopedExecutor(this.autocommitSql, 'persistence: claim check ran unscoped through executeRaw'), hostId, excludeRoots, opts); }
    selectClaimableWrite<R = Record<string, unknown>>(spec: persistenceClaimsImpl.ClaimHeadSpec) { return persistenceClaimsImpl.selectClaimableWrite<R>(unscopedExecutor(this.engineSql, 'persistence: FIFO head read ran unscoped through the transaction executeRaw'), spec); }
    listHostConsumerRows(hostId: string, opts?: { signal?: AbortSignal; direct?: boolean }) { return persistenceClaimsImpl.listHostConsumerRows(unscopedExecutor(opts?.direct ? this.directRawSql : this.engineSql, 'persistence: consumer rows read ran unscoped through executeRaw'), hostId, { signal: opts?.signal }); }
    stampWorktreeHeartbeats(hostId: string, opts?: { signal?: AbortSignal }) { return persistenceClaimsImpl.stampWorktreeHeartbeats(this.directRawSql, hostId, opts); }
    readWriteWatermarkRow(sourceId: string) { return appliedWatermarkReadsImpl.readWriteWatermarkRow(this, sourceId); }
    readSourceCheckoutRoot(sourceId: string, hostId: string | null) { return appliedWatermarkReadsImpl.readSourceCheckoutRoot(this, sourceId, hostId); }
    readSourceMovementRows(binding: { source_id: string; worktree_id: string; source_incarnation: string }) { return appliedWatermarkReadsImpl.readSourceMovementRows(this, binding); }
    readLiveSyncJobId(sourceId: string) { return appliedWatermarkReadsImpl.readLiveSyncJobId(this, sourceId); }
    readUnembeddedPageSummary(sourceId: string, column: string) { return appliedWatermarkReadsImpl.readUnembeddedPageSummary(this, sourceId, column); }
    selectClaimableLaneHead<R = Record<string, unknown>>(spec: persistenceClaimsImpl.LaneHeadSpec) { return persistenceClaimsImpl.selectClaimableLaneHead<R>(unscopedExecutor(this.engineSql, 'persistence: lane head read ran unscoped through the transaction executeRaw'), spec); }
    chargeTransientInterruption(charge: persistenceClaimsImpl.TransientCharge) { return persistenceClaimsImpl.chargeTransientInterruption(this.autocommitSql, charge); }
    stampLaneHeadClaim<R = Record<string, unknown>>(stamp: persistenceClaimsImpl.LaneHeadStamp) { return persistenceClaimsImpl.stampLaneHeadClaim<R>(this.autocommitSql, stamp); }
    reclaimReleasedWrite<R = Record<string, unknown>>(stamp: persistenceClaimsImpl.LaneHeadStamp) { return persistenceClaimsImpl.reclaimReleasedWrite<R>(this.directRawSql, stamp); }
    async listPurgeVersionBodies(query: segmentedPurgeWrites.PurgeVersionBodyQuery) { return segmentedPurgeWrites.listPurgeVersionBodies(this, query); }
    async readLatestVersionId(pageId: number) { return versionReasons.readLatestVersionId(this, pageId); }
    async stampVersionChangeReason(spec: { pageId: number; afterVersionId: number; reason: string }) { return versionReasons.stampVersionChangeReason(this, spec); }
    readBeliefTombstones(sourceId: string, factFps: readonly string[], takeFps: readonly string[]) { return beliefLedgerImpl.readBeliefTombstones(unscopedExecutor(this.engineSql, 'belief: the ledger write path ran this read through executeRaw unscoped'), sourceId, factFps, takeFps); }
    readLegacyClaimFingerprints(sourceId: string, claims: readonly string[]) { return beliefLedgerImpl.readLegacyClaimFingerprints(unscopedExecutor(this.engineSql, 'belief: the pre-v353 fingerprint probe ran this read through executeRaw unscoped'), sourceId, claims); }
    readTopologyChangeDigest(requestId: string, sourceId: string) { return persistenceClaimsImpl.readTopologyChangeDigest(unscopedExecutor(this.engineSql, 'persistence: sources add replay read ran unscoped through executeRaw'), requestId, sourceId); }
    insertTopologyChange(row: persistenceClaimsImpl.TopologyChangeInsert) { return persistenceClaimsImpl.insertTopologyChange(this.autocommitSql, row); }
    insertWithdrawalEffects(spec: persistenceJournalImpl.WithdrawalEffectsSpec) { return persistenceJournalImpl.insertWithdrawalEffects(this.autocommitSql, spec); }
    insertRemirrorEffects(requestId: string, sourceId: string, data: Record<string, unknown>) { return remirrorEffects.insertRemirrorEffects(this, requestId, sourceId, data); }
    readRemirrorEffects(requestId: string) { return remirrorEffects.readRemirrorEffects(this, requestId); }
readFactPreimages(sourceId: string, ids: readonly number[]) {
      return factsImpl.readFactPreimages(unscopedExecutor(this.engineSql, 'generation adapters: fact before-state read ran unscoped through executeRaw'), sourceId, ids);
    }
restoreFactPreimage(sourceId: string, preimage: Record<string, unknown>) {
      return factsImpl.restoreFactPreimage(this.executeRaw.bind(this), sourceId, preimage);
    }
listFactIdsBySourcePrefix(sourceId: string, slug: string, sourcePrefix: string) { return factsImpl.listFactIdsBySourcePrefix(this.executeRaw.bind(this), sourceId, slug, sourcePrefix); }
expireFactRows(sourceId: string, ids: readonly number[]) { return factsImpl.expireFactRows(this.executeRaw.bind(this), sourceId, ids); }

    listFenceHoldRows(sourceIds: readonly string[], kinds: readonly string[], ownerKey?: string) { return this.ownRawRead(exec => fenceHoldsImpl.listFenceHoldRows(exec.executeRaw.bind(exec), sourceIds, kinds, ownerKey)); }
    lockGenerationKey(lockKey: string) { return fenceHoldsImpl.lockGenerationKey(this.executeRaw.bind(this), lockKey); }
    listActiveFactsForEntity(sourceId: string, entitySlug: string, limit: number) { return factsCycleImpl.listActiveFactsForEntity(this.executeRaw.bind(this), sourceId, entitySlug, limit); }
    readFactSubject(id: number) { return factsCycleImpl.readFactSubject(this.executeRaw.bind(this), id); }
    advanceSyncCheckpoint(input: sourcesImpl.SyncCheckpointAdvance) { return sourcesImpl.advanceSyncCheckpoint(this.autocommitSql, input); }
    readSyncAdmissionSettingRow(key: string, op: string, fingerprint: string) { return doctorCheckpointsImpl.readSyncAdmissionSettingRow(this.executeRaw.bind(this), key, op, fingerprint); }
    hasSegmentStorage() { return this.preparationRead(exec => writeGuardsImpl.hasSegmentStorage(unscopedExecutor(exec, 'page body: segment storage probe ran unscoped through executeRaw'))); }
    listRevivalPages(slug: string, sourceId: string | null) { return this.preparationRead(exec => writeGuardsImpl.listRevivalPages(unscopedExecutor(exec, 'origin guard: revival read ran unscoped through executeRaw'), slug, sourceId)); }
    readDatabaseClock() { return this.preparationRead(exec => cliReadsImpl.readDatabaseClock(unscopedExecutor(exec, 'cli reads: the import and extract paths ran these unscoped through executeRaw'))); }
    hasGuestSource() { return cliReadsImpl.hasGuestSource(this.cliReads); }
    setLocalStatementTimeout(ms: number) { return transactionSettingsImpl.setLocalStatementTimeout(this, ms); }
    readDerivationPurgeState(requestId: string) { return purgeReceiptImpl.readDerivationPurgeState(this, requestId); }
    recordDerivationPurgeRow(row: purgeReceiptImpl.DerivationPurgeRecord) { return purgeReceiptImpl.recordDerivationPurgeRow(this, row); }
    nextLivePageAfter(afterPageId: number) { return cliReadsOpsImpl.nextLivePageAfter(this.executeRaw.bind(this), afterPageId); }
    readFactActivity(id: number, sourceId: string) { return factsTrustImpl.readFactActivity(this.executeRaw.bind(this), id, sourceId); }
    readClaimWithdrawal(q: factsTrustImpl.ClaimWithdrawalQuery) { return factsTrustImpl.readClaimWithdrawal(this.executeRaw.bind(this), q); }
    listLexicalContestCandidates(opts: { sourceId: string; entitySlug: string; kind: string; visibility: string; pageSlug?: string; writer: import('../trust/tier.ts').TrustTier }) { return factsTrustImpl.listLexicalContestCandidates(this.executeRaw.bind(this), opts); }
    listRestatedPrivateCopies(opts: { sourceId: string; claim: string; entity: string | null; writer: import('../trust/tier.ts').TrustTier }) { return factsTrustImpl.listRestatedPrivateCopies(this.executeRaw.bind(this), opts); }
    findActiveSingleFact(opts: { sourceId: string; entitySlug: string | null; visibility: string; fact: string; attributedTo: string | null; pageSlug: string | null; remoteFloor: boolean; newest?: boolean }) { return factsPurgeImpl.findActiveSingleFact(this.executeRaw.bind(this), opts); }
    findActiveUnlinkedFactCopy(opts: { sourceId: string; visibility: string; fact: string; pageSlug: string | null; excludePrivate: boolean }) { return factsPurgeImpl.findActiveUnlinkedFactCopy(this.executeRaw.bind(this), opts); }
    listSingleFactMetadata(opts: { sourceId: string; ids: number[]; remoteFloor: boolean }) { return factsPurgeImpl.listSingleFactMetadata(this.executeRaw.bind(this), opts); }
    readPendingWriteReceipt(principalKind: string, principalId: string, requestId: string) { return factsTrustImpl.readPendingWriteReceipt(this.executeRaw.bind(this), principalKind, principalId, requestId); }
    lockSourceShared(sourceId: string) { return factsTrustImpl.lockSourceShared(this.executeRaw.bind(this), sourceId); }
    listFactsToRetireFromPage(sourceId: string, session: string, slug: string, pattern: string) { return factsTrustImpl.listFactsToRetireFromPage(this.executeRaw.bind(this), sourceId, session, slug, pattern); }
    readMemberPageWithdrawal(q: factsTrustImpl.MemberPageWithdrawalQuery) { return factsTrustImpl.readMemberPageWithdrawal(this.executeRaw.bind(this), q); }
    readFactVisibility(id: number, sourceId: string) { return factsTrustImpl.readFactVisibility(this.executeRaw.bind(this), id, sourceId); }
    readReplacementTarget(q: factsTrustImpl.ReplacementTargetQuery) { return factsTrustImpl.readReplacementTarget(this.executeRaw.bind(this), q); }
    readFactForForget(id: number) { return factsTrustImpl.readFactForForget(this.executeRaw.bind(this), id); }
    // The delete and its history marks commit together, on the engine itself too (a savepoint inside a transaction).
    pruneHoldingPageVersions(pageId: number) { return this.transaction(tx => versionPrune.pruneHoldingPageVersions(tx, pageId)); }
    countPageVersionRows(pageId: number) { return versionPrune.countPageVersionRows(this, pageId); }
    readCurrentWriteTrust() { return transactionSettingsImpl.readCurrentWriteTrust(unscopedExecutor(this.engineSql, 'transaction settings: write trust read ran through the transaction executeRaw')); }
    listLiveSlugSourceIds(slug: string) { return listReadsImpl.listLiveSlugSourceIds(this.executeRaw.bind(this), slug); }
    readChunkVectorColumn(column: string) { return embeddingCatalogImpl.readChunkVectorColumn(this.executeRaw.bind(this), column); }
    readEmbeddingIdentity() { return embeddingCatalogImpl.readEmbeddingIdentity(this.executeRaw.bind(this), () => this.getConfig('embedding_model')); }
    listEmbeddingStores() { return embeddingCatalogImpl.listEmbeddingStores(this.executeRaw.bind(this)); }
    hasStoredVectors(store: embeddingCatalogImpl.EmbeddingStore) { return embeddingCatalogImpl.hasStoredVectors(this.executeRaw.bind(this), store); }
    readFreshContentDatabase() { return contentSetupImpl.readFreshContentDatabase(this.executeRaw.bind(this)); }
    readContentSetupSource(sourceId: string) { return contentSetupImpl.readContentSetupSource(this.executeRaw.bind(this), sourceId); }
    listDerivationClaimForms(claims: readonly string[]) { return purgeReceiptImpl.listDerivationClaimForms(this, claims); }
    listFenceRetireCandidates(target: factsImpl.FenceProjectionTarget) {
      return factsImpl.listFenceRetireCandidates(unscopedExecutor(this.engineSql, 'fence projection: fact read ran unscoped through executeRaw'), target);
    }
    listUnattributedFacts(opts: { sourceIds: string[]; worldOnly: boolean; excludePrivateProvenance: boolean; limit: number; offset: number }) { return cliReadsOpsImpl.listUnattributedFacts(this.executeRaw.bind(this), opts); }
    async readSourceWriteRow(sourceId: string) { return memoryMutationReads.readSourceWriteRow(this, sourceId); }
    hasCoveringFactWithdrawal(sourceId: string, visibility: string, factHash: string, claim: string, subject: string) { return trustWithdrawalsImpl.hasCoveringFactWithdrawal(unscopedExecutor(this.engineSql, 'trust: the withdrawal ledger read ran through executeRaw unscoped'), sourceId, visibility, factHash, claim, subject); }
    readRequestIndexStates(names: readonly string[]) { return this.ownRawRead(exec => doctorPersistenceImpl.readRequestIndexStates(exec.executeRaw.bind(exec), names)); }
    resolveChainAnchorRows(slug: string, policy: PageReadPolicy) { return listReadsImpl.resolveChainAnchorRows(this.executeRaw.bind(this), slug, policy); }
    probeTargetRows(slug: string, policy: PageReadPolicy, chunkManifest?: boolean) { return listReadsImpl.probeTargetRows(this.executeRaw.bind(this), slug, policy, chunkManifest); }
    async resolveFrozenHits(hits: chunkReadsImpl.FrozenHitKey[], scope: PageReadScope) { return chunkReadsImpl.resolveFrozenHits(this.chunkRead, hits, scope, await chunkManifestReads(this)); }
    hasSharedSkillPack(sourceId: string, incarnation: string) { return this.writeMiscRead(exec => writeMiscImpl.hasSharedSkillPack(exec, sourceId, incarnation)); }
    async planFactPurgeTakes(spec: takesReads.PurgeTakesSpec) { return takesReads.planFactPurgeTakes(this, spec); }
    requestGitHoldRetry(sourceId: string, incarnation: string, paths: readonly string[], requestedAt: string) { return gitHoldsImpl.requestGitHoldRetry(this, sourceId, incarnation, paths, requestedAt); }
    scanExactBatch(opts: ExactScanOpts, afterPageId: number, batchPages: number, timeoutMs: number) { return cliReadsOpsImpl.scanExactBatch(this.executeRaw.bind(this), opts, afterPageId, batchPages, timeoutMs); }
    listExactIdentityCandidates(opts: ExactIdentityStatementOpts) { return cliReadsRankingImpl.listExactIdentityCandidates(this.executeRaw.bind(this), opts); }
    rankEntities(opts: RankEntitiesStatementOpts, timeoutMs: number) { return cliReadsRankingImpl.rankEntities(this.executeRaw.bind(this), opts, timeoutMs); }
    readRankCoverage(opts: RankCoverageStatementOpts, timeoutMs: number) { return cliReadsRankingImpl.readRankCoverage(this.executeRaw.bind(this), opts, timeoutMs); }
    readExactSnippetChunks(keys: readonly cliReadsOpsImpl.ExactSnippetKey[], opts: { excludePrivate: boolean }) { return cliReadsOpsImpl.readExactSnippetChunks(this.executeRaw.bind(this), keys, opts); }
    listExactRescanChunks(pageIds: readonly number[], opts: { excludePrivate: boolean }) { return cliReadsOpsImpl.listExactRescanChunks(this.executeRaw.bind(this), pageIds, opts); }
    countEmbeddingHeldPages(scope: import('../search/projection-readiness.ts').ProjectionReadinessScope, relevance: import('../search/retrieval-coverage.ts').CoverageRelevance) { return retrievalCoverageImpl.countEmbeddingHeldPages(this.executeRaw.bind(this), scope, relevance); }
    countPendingProjectionPages(scope: import('../search/projection-readiness.ts').ProjectionReadinessScope, relevance: import('../search/retrieval-coverage.ts').CoverageRelevance) { return retrievalCoverageImpl.countPendingProjectionPages(this.executeRaw.bind(this), scope, relevance); }
    projectionRebuildProgress(scope: import('../search/projection-readiness.ts').ProjectionReadinessScope) { return retrievalCoverageImpl.projectionRebuildProgress(this.executeRaw.bind(this), scope); }
    readProjectionReadinessGeneration() { return retrievalCoverageImpl.readProjectionReadinessGeneration(this.executeRaw.bind(this)); }
    readProjectionReadiness(scope: import('../search/projection-readiness.ts').ProjectionReadinessScope) { return retrievalCoverageImpl.readProjectionReadiness(this.executeRaw.bind(this), scope); }
    async readWindowChunk(chunkId: number, pageId: number) {
      const chunkManifest = await chunkManifestReads(this as never);
      return pageWindowChunks.readWindowChunk(this, chunkId, pageId, chunkManifest);
    }
    async countPageChunks(pageId: number) {
      const chunkManifest = await chunkManifestReads(this as never);
      return pageWindowChunks.countPageChunks(this, pageId, chunkManifest);
    }
    readStoredSlugSpellings(key: string, scope: slugSpellingsImpl.StoredSpellingScope, after: string, keys?: readonly string[] | null) {
      return this.preparationRead(exec => slugSpellingsImpl.readStoredSlugSpellings(unscopedExecutor(exec, 'slug params: the stored-spelling scan read unscoped through executeRaw'), key, scope, after, keys));
    }
    stampEffectClaim<R = Record<string, unknown>>(claim: effectWorkerImpl.EffectClaim) { return effectWorkerImpl.stampEffectClaim<R>(this, claim); }
    maxFenceRowNum(sourceId: string, slug: string) { return factsCycleImpl.maxFenceRowNum(this.executeRaw.bind(this), sourceId, slug); }
    readLinkEffectStates(ids: readonly string[]) { return effectScansImpl.readLinkEffectStates(this.engineSql, ids); }
    // A parked-effect retry's reads (engine-sql/effect-retry.ts).
    readSourceRequestById(sourceId: string, id: string) { return effectRetryImpl.readSourceRequestById(this.engineSql, sourceId, id); }
    listSourceRequestsByRequestId(sourceId: string, requestId: string) { return effectRetryImpl.listSourceRequestsByRequestId(this.engineSql, sourceId, requestId); }
    listRetryTrackedEffects(requestRowId: string, parkedOnly: boolean, failedCodes: readonly string[]) { return effectRetryImpl.listRetryTrackedEffects(this.engineSql, requestRowId, parkedOnly, failedCodes); }
    lockEffectRow(id: string | number) { return effectRetryImpl.lockEffectRow(this.engineSql, id); }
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
    listStalledCatchupRows(sourceIds: string[] | null, stallMs: number) { return doctorPersistenceImpl.listStalledCatchupRows(this.executeRaw.bind(this), sourceIds, stallMs); }
    listParkedGroupRows(sourceIds: string[] | null) { return doctorPersistenceImpl.listParkedGroupRows(this.executeRaw.bind(this), sourceIds); }
    listWriterVersions(limit: number) { return writerVersionsImpl.listWriterVersions(unscopedExecutor(this.engineSql, 'writer versions: version list ran unscoped through executeRaw'), limit); }
    probeNoopEmbeddingSettle(from: string) { return noopSettleImpl.probeNoopEmbeddingSettle(this, from); }
    lockNoopEmbeddingWindow(spec: { from: string; limit: number }) { return noopSettleImpl.lockNoopEmbeddingWindow(this, spec); }
    readNoopEmbeddingCandidates(spec: noopSettleImpl.NoopSettleCandidateSpec) { return noopSettleImpl.readNoopEmbeddingCandidates(this, spec); }
    settleNoopEmbeddingRows(ids: readonly string[]) { return noopSettleImpl.settleNoopEmbeddingRows(this, ids); }
    readStoredPageTier(sourceId: string, slug: string) { return this.preparationRead(exec => writeGuardsImpl.readStoredPageTier(unscopedExecutor(exec, 'page write gate: stored tier read ran unscoped through executeRaw'), sourceId, slug)); }
    probeIdleWork(spec: idleProbeImpl.IdleProbeSpec, opts?: { signal?: AbortSignal; lane?: ReservedConnection; direct?: boolean }) {
      const exec: idleProbeImpl.IdleProbeExec = opts?.lane ?? (opts?.direct ? { executeRaw: (sql, params, o) => this.executeRawDirect(sql, params, o) } : this);
      return idleProbeImpl.probeIdleWork(exec, spec, { signal: opts?.signal });
    }
    relationExists(table: string) { return purgeReceiptImpl.relationExists(this, table); }
    listWantedPages(opts: { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number }) { return cliReadsOpsImpl.listWantedPages(this.executeRaw.bind(this), opts); }
    continueDerivationSweep(sourceId: string, opts: purgeReceiptImpl.DerivationSweepOptions, limits: purgeReceiptImpl.DerivationSweepLimits, hooks?: purgeReceiptImpl.DerivationSweepHooks) { return runDerivationSweep(this, sourceId, opts, limits, hooks); }
    readPrivateOnlySlugs(slugs: readonly string[], scope?: pageVisibilityImpl.PrivateOnlySlugScope, opts?: { includeDeleted?: boolean }) { return this.ownRawRead(exec => pageVisibilityImpl.readPrivateOnlySlugs(exec, slugs, scope, opts)); }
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
    listFactWithdrawalDates(sourceId: string, claims: readonly trustWithdrawalsImpl.WithdrawalClaimRow[], subject: string | null) { return this.engineSqlRead(exec => trustWithdrawalsImpl.listFactWithdrawalDates(unscopedExecutor(exec, 'trust: the withdrawal and purge ledger read ran through executeRaw unscoped'), sourceId, claims, subject)); }
    readPageHiddenFromCaller(sourceId: string, slug: string, opts: { policy: pageVisibilityImpl.PagePolicyPart }) { return this.preparationRead(exec => pageVisibilityImpl.readPageHiddenFromCaller(unscopedExecutor(exec, 'page visibility: caller policy read ran unscoped through executeRaw'), sourceId, slug, opts)); }
    readCallerPageAccess(pages: readonly { source_id: string; slug: string }[], opts: { policy: pageVisibilityImpl.PagePolicyPart }) { return this.preparationRead(exec => pageVisibilityImpl.readCallerPageAccess(unscopedExecutor(exec, 'page visibility: caller policy read ran unscoped through executeRaw'), pages, opts)); }
    readPageWorldVisible(sourceId: string, slug: string) { return this.preparationRead(exec => pageVisibilityImpl.readPageWorldVisible(unscopedExecutor(exec, 'page visibility: world-visibility read ran unscoped through executeRaw'), sourceId, slug)); }
    moveFactWithdrawalSubject(sourceId: string, oldSlug: string, newSlug: string) { return trustWithdrawalsImpl.moveFactWithdrawalSubject(this.autocommitSql, sourceId, oldSlug, newSlug); }
    async readFactWithdrawalClaim(spec: import('../engine.ts').FactWithdrawalClaimSpec) { return memoryMutationReads.readFactWithdrawalClaim(this, spec); }
    countOauthAccessTokens(from: number, to: number | null) { return accessCredentials.countOauthAccessTokens(this, from, to); }
    async insertAccessToken(row: accessTokens.AccessTokenInsert) { return accessTokens.insertAccessToken(this, row); }
    readLiveAccessTokenScope(id: string) { return c1Privacy.readLiveAccessTokenScope(this, id); }
    readLabelGuardTiers(pageId: number) { return c1Privacy.readLabelGuardTiers(this, pageId); }
    countBrainLivePages() { return c1Count.countBrainLivePages(this); }
    async readBrainMaturity() { return this.engineSqlRead(exec => healthImpl.readBrainMaturity(unscopedExecutor(exec, 'search reads: master engine.executeRaw, unscoped'))); }
    // Session state runs through this engine's executeRaw, as context/session-state.ts did (engine-sql/session-state.ts).
    upsertSessionState(sourceId: string, clientId: string, sessionId: string, write: sessionStateImpl.SessionStateWrite) { return sessionStateImpl.upsertSessionState(this, sourceId, clientId, sessionId, write); }
    readSessionCursor(sourceId: string, clientId: string, sessionId: string) { return this.ownRawRead(exec => sessionStateImpl.readSessionCursor(exec, sourceId, clientId, sessionId)); }
    readDeltaSessionRow(sourceId: string, clientId: string, sessionId: string) { return this.ownRawRead(exec => sessionStateImpl.readDeltaSessionRow(exec, sourceId, clientId, sessionId)); }
    readCheckpointManifestRow(sourceId: string, clientId: string, sessionId: string) { return this.ownRawRead(exec => sessionStateImpl.readCheckpointManifestRow(exec, sourceId, clientId, sessionId)); }
    writeCheckpointManifest(sourceId: string, clientId: string, sessionId: string, manifest: readonly unknown[]) { return sessionStateImpl.writeCheckpointManifest(this, sourceId, clientId, sessionId, manifest); }
    ageOutSessionState(olderThanDays: number) { return sessionStateImpl.ageOutSessionState(this, olderThanDays); }
    capSessionStatePerClient(maxRowsPerClient: number) { return sessionStateImpl.capSessionStatePerClient(this, maxRowsPerClient); }
    listFenceRowTrust(keys: readonly c1FenceRowTrust.FenceRowKey[]) { return c1FenceRowTrust.listFenceRowTrust(this.executeRaw.bind(this), keys); }
    readEntityCardRows(sourceId: string, match: c1EntityCardRows.EntityCardMatch, opts?: { excludePrivate?: boolean }) { return this.preparationRead(exec => c1EntityCardRows.readEntityCardRows(unscopedExecutor(exec, 'entities: entity card candidates ran unscoped through executeRaw'), sourceId, match, opts)); }
    readMentionIndexStatus(sourceIds: readonly string[]) { return this.preparationRead(exec => c1MentionCoverage.readMentionIndexStatus(unscopedExecutor(exec, 'entities: mention-index status ran unscoped through executeRaw'), sourceIds)); }
    countLivePagesInSource(sourceId: string, opts?: c1MentionCoverage.CoverageCountOpts) { return this.preparationRead(exec => c1MentionCoverage.countLivePagesInSource(unscopedExecutor(exec, 'entities: live-page count ran unscoped through executeRaw'), sourceId, opts)); }
    countMentionDueSince(sourceId: string, since: string, mentionVersion: number, opts?: c1MentionCoverage.CoverageCountOpts) { return this.preparationRead(exec => c1MentionCoverage.countMentionDueSince(unscopedExecutor(exec, 'entities: mention due-since count ran unscoped through executeRaw'), sourceId, since, mentionVersion, opts)); }
    recountMentionIndexStatus(sourceId: string, recount: c1MentionCoverage.MentionIndexRecount) { return c1MentionCoverage.recountMentionIndexStatus(this.autocommitSql, sourceId, recount); }
    countPagesDueForMentions(q: c1MentionCoverage.MentionDueQuery) { return this.preparationRead(exec => c1MentionCoverage.countPagesDueForMentions(unscopedExecutor(exec, 'entities: mention-due count ran unscoped through executeRaw'), q)); }
    countPagesDueForMentionsAt(q: c1MentionCoverage.MentionDueQuery) { return this.preparationRead(exec => c1MentionCoverage.countPagesDueForMentionsAt(unscopedExecutor(exec, 'entities: mention-due count ran unscoped through executeRaw'), q)); }
    countInboundLinks(slug: string, sourceId: string, opts: { excludePrivate: boolean; originSameSource: boolean }) { return c1EntityCardReads.countInboundLinks(unscopedExecutor(refuseAborted(this.engineSql), 'link reads: master engine.executeRaw, unscoped'), slug, sourceId, opts); }
    readEntityInboundEdges(slug: string, sourceId: string, opts: { excludePrivate: boolean; originSameSource: boolean }) { return c1EntityCardReads.readEntityInboundEdges(unscopedExecutor(refuseAborted(this.engineSql), 'link reads: master engine.executeRaw, unscoped'), slug, sourceId, opts); }
    countWorldFacts(opts: c1EntityCardReads.EntityFactCountOpts) { return c1EntityCardReads.countWorldFacts(this.executeRaw.bind(this), opts); }
    listNameVariantCandidates(sourceId: string, q: c1NameVariants.NameVariantCandidateQuery) { return this.preparationRead(exec => c1NameVariants.listNameVariantCandidates(unscopedExecutor(exec, 'entities: name variant candidates ran unscoped through executeRaw'), sourceId, q)); }
    listVisibleNameVariantCandidates(sourceId: string, q: c1NameVariants.NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }) { return this.preparationRead(exec => c1NameVariants.listVisibleNameVariantCandidates(unscopedExecutor(exec, 'entities: visible name variant candidates ran unscoped through executeRaw'), sourceId, q, opts)); }
    readVisibleVariantPages(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }) { return this.preparationRead(exec => c1NameVariants.readVisibleVariantPages(unscopedExecutor(exec, 'entities: visible variant pages ran unscoped through executeRaw'), sourceId, slugs, opts)); }
    listNameVariantCardCandidates(sourceId: string, q: c1NameVariants.NameVariantCandidateQuery, opts?: { excludePrivate?: boolean }) { return this.preparationRead(exec => c1EntityCardRows.listNameVariantCardCandidates(unscopedExecutor(exec, 'entities: name variant card candidates ran unscoped through executeRaw'), sourceId, q, opts)); }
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
    readAccessTokenReceiptGrant(tokenId: string, opts?: { lock?: boolean }) { return this.preparationRead(exec => accessGrantsImpl.readAccessTokenReceiptGrant(unscopedExecutor(exec, 'access grants: a receipt token grant read ran unscoped through executeRaw'), tokenId, opts), opts?.lock); }
    insertRetrievalEvents(events: RetrievalEventInsert[]) { return this._pageTransaction ? retrievalFeedbackImpl.insertRetrievalEvents(this, events) : this.transaction(tx => tx.insertRetrievalEvents(events)); }
    readRetrievalEvent(id: string) { return retrievalFeedbackImpl.readRetrievalEvent(this, id); }
    applyRetrievalRatings(args: RetrievalRatingBatch) { return retrievalFeedbackImpl.applyRetrievalRatings(this, args); }
    recordSearchTelemetry(bucket: SearchTelemetryBucket) { return telemetryImpl.recordSearchTelemetry(this.autocommitSql, bucket); }
    readSearchStats(cutoffDate: string) { return telemetryImpl.readSearchStats(unscopedExecutor(this.engineSql, 'search telemetry has no source or caller policy'), cutoffDate); }
    isAccessStateUnreadable() { return doctorAccImpl.isAccessStateUnreadable(this.executeRaw.bind(this)); }
    listAccessMemberRows(includeRemoved: boolean) { return doctorAccImpl.listAccessMemberRows(this.executeRaw.bind(this), includeRemoved); }
    readFeedbackStatus() { return doctorAccImpl.readFeedbackStatus(this.executeRaw.bind(this)); }
    findExactSlug(sourceId: string, slugs: readonly string[], opts?: { retired?: boolean }) { return this.preparationRead(exec => entityReadsImpl.findExactSlug(unscopedExecutor(exec, 'entities: exact slug ran unscoped through executeRaw'), sourceId, slugs, opts)); }
    readRetirementHop(sourceId: string, slug: string, privacy: entityReadsImpl.RetirementPrivacy) { return this.preparationRead(exec => entityReadsImpl.readRetirementHop(unscopedExecutor(exec, 'entities: retirement hop ran unscoped through executeRaw'), sourceId, slug, privacy)); }
    findExactBasenameCandidates(sourceId: string, slugs: readonly string[]) { return this.preparationRead(exec => entityReadsImpl.findExactBasenameCandidates(unscopedExecutor(exec, 'entities: exact basename ran unscoped through executeRaw'), sourceId, slugs)); }
    readLiveSlugs(sourceId: string, slugs: readonly string[]) { return this.preparationRead(exec => entityReadsImpl.readLiveSlugs(unscopedExecutor(exec, 'entities: live slug read ran unscoped through executeRaw'), sourceId, slugs)); }
    readPrefixCandidates(sourceId: string, q: entityReadsImpl.PrefixCandidateQuery) { return this.preparationRead(exec => entityReadsImpl.readPrefixCandidates(unscopedExecutor(exec, 'entities: prefix candidate read ran unscoped through executeRaw'), sourceId, q)); }
    readPrefixDirs(sourceId: string, patterns: readonly string[]) { return this.preparationRead(exec => entityReadsImpl.readPrefixDirs(unscopedExecutor(exec, 'entities: prefix directory read ran unscoped through executeRaw'), sourceId, patterns)); }
    readPrefixTitleMatches(sourceId: string, patterns: readonly string[], title: string) { return this.preparationRead(exec => entityReadsImpl.readPrefixTitleMatches(unscopedExecutor(exec, 'entities: prefix title read ran unscoped through executeRaw'), sourceId, patterns, title)); }
    findFuzzyEntityCandidates(sourceId: string, title: string, fragment: string) { return this.preparationRead(exec => entityReadsImpl.findFuzzyEntityCandidates(unscopedExecutor(exec, 'entities: fuzzy lookup ran unscoped through executeRaw'), sourceId, title, fragment)); }
    readIdentitySiblingCandidates(sourceId: string, q: entityReadsImpl.SiblingCandidateQuery) { return this.preparationRead(exec => entityReadsImpl.readIdentitySiblingCandidates(unscopedExecutor(exec, 'entities: sibling candidates ran unscoped through executeRaw'), sourceId, q)); }
    readSiblingGroupRows(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }) { return this.preparationRead(exec => entityReadsImpl.readSiblingGroupRows(unscopedExecutor(exec, 'entities: sibling group rows ran unscoped through executeRaw'), sourceId, slugs, opts)); }
    clearOntologySlots(ids: number[]) { return ontologyRepairImpl.clearOntologySlots(this.executeRaw.bind(this), ids); }
    repointSupersededToKept(ids: number[], keeps: number[]) { return ontologyRepairImpl.repointSupersededToKept(this.executeRaw.bind(this), ids, keeps); }
    deleteRekeyLosers(ids: number[]) { return ontologyRepairImpl.deleteRekeyLosers(this.executeRaw.bind(this), ids); }
    listRekeyLosers(sourceId: string, move: ontologyRepairImpl.RekeyMove) { return ontologyRepairImpl.listRekeyLosers(this.executeRaw.bind(this), sourceId, move); }
    readAccessStoreConfig(sourceId: string) { return accessPolicyImpl.readAccessStoreConfig(this, sourceId); }
    readGraduationGateRow(opts?: { withRunSetting?: boolean }) { return connectGateImpl.readGraduationGateRow(unscopedExecutor(this.engineSql, 'connect gate: persistence read ran unscoped through executeRaw'), opts); }
    recordRenameAlias(sourceId: string, oldSlug: string, newSlug: string) { return renameAliasRows.recordRenameAliasRows(this, sourceId, oldSlug, newSlug); }
    insertAccessMember(spec: AccessMembersSql.AccessMemberInsert) { return accessMembersImpl.insertAccessMember(this.autocommitSql, spec); }
    deletePurgedPageTrustProposals(sourceId: string, pageId: number, factIds: number[], takeIds: number[]) { return pagePurgeSweepImpl.deletePurgedPageTrustProposals(this, sourceId, pageId, factIds, takeIds); }
    listPurgeClaimFacts(sourceId: string, slug: string) { return this.ownRawRead(exec => pagePurgeImpl.listPurgeClaimFacts(exec, sourceId, slug)); }
    listPurgeClaimTakes(pageId: number) { return this.ownRawRead(exec => pagePurgeImpl.listPurgeClaimTakes(exec, pageId)); }
    listPurgeSegmentClaims(sourceId: string, slug: string, pageId: number) { return pagePurgeImpl.listPurgeSegmentClaims(this, sourceId, slug, pageId); }
    listQueuedPagePurges(sourceId: string, afterSequence: string, limit: number) { return this.ownRawRead(exec => pagePurgeImpl.listQueuedPagePurges(exec, sourceId, afterSequence, limit)); }
    listPageLinkStreams(sourceId: string, pageId: number) { return this.ownRawRead(exec => pagePurgeImpl.listPageLinkStreams(exec, sourceId, pageId)); }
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
    listFactsForRelevance(q: factsTrustImpl.FactRelevanceQuery) { return factsTrustImpl.listFactsForRelevance(this.executeRaw.bind(this), this.rawTransaction, q); }
    listFactQuotedPageMatches(q: Parameters<typeof factsTrustImpl.listFactQuotedPageMatches>[1]) { return factsTrustImpl.listFactQuotedPageMatches(this.executeRaw.bind(this), q); }
    countSourcePages(sourceId: string, opts?: { includeDeleted?: boolean }) { return sourcesImpl.countSourcePages(unscopedExecutor(this.engineSql, 'sources: source commands counted pages unscoped through executeRaw'), sourceId, opts); }
    archiveSource(sourceId: string, ttlHours: number) { return sourceArchiveImpl.archiveSource(this.autocommitSql, sourceId, ttlHours); }
    listArchivedSourceRows() { return sourceArchiveImpl.listArchivedSourceRows(unscopedExecutor(this.engineSql, 'source archive: the archive list read ran through executeRaw unscoped')); }
    listAccessMemberStatuses() { return doctorJoinImpl.listAccessMemberStatuses(this.executeRaw.bind(this)); }
    listAccessGroupMemberships() { return doctorJoinImpl.listAccessGroupMemberships(this.executeRaw.bind(this)); }
    readRetainedSources(sourceIds: readonly string[]) { return this.engineSqlRead(exec => cliReadsImpl.readRetainedSources(unscopedExecutor(exec, 'cli reads: the import and extract paths ran these unscoped through executeRaw'), sourceIds)); }
    readAccessGroups(id: string | null) { return accessControlImpl.readAccessGroups(this, id); }
    listHandoverReaderPages(principals: readonly string[], limit: number) { return handoverReadsImpl.listHandoverReaderPages(this.executeRaw.bind(this), principals, limit); }
    listMemberSourceRows(memberId: string | null) { return handoverReadsImpl.listMemberSourceRows(this.executeRaw.bind(this), memberId); }
    listHandoverPrefixPages(sourceId: string, prefix: string) { return handoverReadsImpl.listHandoverPrefixPages(this.executeRaw.bind(this), sourceId, prefix); }
    countMemberPage(slug: string) { return handoverReadsImpl.countMemberPage(this.executeRaw.bind(this), slug); }
    countMemberPageFacts(slug: string) { return handoverReadsImpl.countMemberPageFacts(this.executeRaw.bind(this), slug); }
    countMemberBoundCredentials(memberId: string) { return handoverReadsImpl.countMemberBoundCredentials(this.executeRaw.bind(this), memberId); }
    readLastUndoneHandoverId(memberId: string) { return handoverReadsImpl.readLastUndoneHandoverId(this.executeRaw.bind(this), memberId); }
    readHandoverRow(by: 'id' | 'plan_hash', value: string) { return handoverReadsImpl.readHandoverRow(this.executeRaw.bind(this), by, value); }
    readSharedSourceRows() { return readSharedSources.readSharedSourceRows(this); }
    readMcpLifetimeUsage(tokenNames: readonly string[]) { return telemetryImpl.readMcpLifetimeUsage(unscopedExecutor(this.engineSql, 'telemetry lifetime reads ran unscoped through executeRaw'), tokenNames); }
    listPagesByOriginPath(sourceId: string) { return repairPlanScansImpl.listPagesByOriginPath(unscopedExecutor(this.engineSql, 'repair origin scans ran unscoped through executeRaw'), sourceId); }
    listAccessPrefixSlugs(sourceId: string, prefixes: string | readonly string[]) { return accessPolicyImpl.listAccessPrefixSlugs(this, sourceId, prefixes); }
    wordLexemes(words: string[]) { return linkReadsImpl.wordLexemes(this.linkRead, words); }
    listPagesTitledIn(queryLower: string, scope: PageReadScope) { return linkReadsImpl.listPagesTitledIn(this.linkRead, queryLower, scope); }
    matchHeadStems(heads: readonly string[], terms: readonly string[]) { return factsTrustImpl.matchHeadStems(this.executeRaw.bind(this), heads, terms); }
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
    readOAuthClientReceiptGrant(clientId: string, opts?: { lock?: boolean }) { return this.preparationRead(exec => accessGrantsImpl.readOAuthClientReceiptGrant(unscopedExecutor(exec, 'access grants: a receipt client grant read ran unscoped through executeRaw'), clientId, opts), opts?.lock); }
    hasPendingFactsExtraction(pageId: number | string, jobStates: readonly string[]) { return this.preparationRead(exec => factsBackstopImpl.hasPendingFactsExtraction(unscopedExecutor(exec, 'facts backstop: the pending extraction read ran unscoped through executeRaw'), pageId, jobStates)); }
    hasCompletedFactsExtraction(pageId: number | string) { return this.preparationRead(exec => factsBackstopImpl.hasCompletedFactsExtraction(unscopedExecutor(exec, 'facts backstop: the completed extraction read ran unscoped through executeRaw'), pageId)); }
    readAccessTokenMemberGrant(tokenId: string, opts?: { lock?: boolean }) { return this.preparationRead(exec => accessGrantsImpl.readAccessTokenMemberGrant(unscopedExecutor(exec, 'access grants: a member token grant read ran unscoped through executeRaw'), tokenId, opts), opts?.lock !== false); }
    bumpPageRetrievals(pageIds: number[]) { return pagesImpl.bumpPageRetrievals(this.autocommitSql, pageIds); }
    listVectorlessChunkIndexes(pageId: number, column: string) { return pageSpendImpl.listVectorlessChunkIndexes(this, pageId, column); }
    listQuotedTakeRows(pageId: number, rowNums: readonly number[]) { return fenceProjectionImpl.listQuotedTakeRows(this, pageId, rowNums); }
    listFenceFactRows(target: trustFenceImpl.FenceRowsTarget) { return trustFenceImpl.listFenceFactRows(unscopedExecutor(this.engineSql, 'fence guard: locking fact read ran unscoped through executeRaw'), target); }
    readEntityNewestFacts(q: factsTrustImpl.EntityNewestFactsQuery) { return factsTrustImpl.readEntityNewestFacts(this.executeRaw.bind(this), q); }
    readLinkRelationshipEvidence(keys: readonly RelationshipKey[]) { return linkTemporalImpl.readLinkRelationshipEvidence(this.engineSql,keys); }
    countUncomparableFacts(q: factsTrustImpl.UncomparableFactsQuery) { return factsTrustImpl.countUncomparableFacts(this.executeRaw.bind(this), this.rawTransaction, q); }
    matchSavedFacts(q: factsTrustImpl.SavedFactsMatchQuery) { return factsTrustImpl.matchSavedFacts(this.executeRaw.bind(this), q); }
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
    deleteSourceRecord(sourceId: string, opts?: { expiredArchiveOnly?: boolean }) { return sourcesImpl.deleteSourceRecord(this.autocommitSql, sourceId, opts); }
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
    readPageChunkerVersion(pageId: number) { return this.ownRawRead(exec => entityReadsImpl.readPageChunkerVersion(exec, pageId)); }
    readInlinePageRegions(pageId: number) { return this.preparationRead(exec => writeGuardsImpl.readInlinePageRegions(unscopedExecutor(exec, 'append tail digest: page body read ran unscoped through executeRaw'), pageId)); }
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
    insertCanonicalTimelineRows(pageId: number, rows: readonly timelineImpl.CanonicalTimelineRow[]) { return timelineImpl.insertCanonicalTimelineRows(this.autocommitSql, pageId, rows); }
    admitJob(spec: jobsAdmission.AdmitJobSpec, policy: jobsAdmission.AdmitJobPolicy) { return this.transaction(tx => jobsAdmission.admitJob(tx, spec, policy)); }
    listSourceIds() { return this.engineSqlRead(exec => sourcesImpl.listSourceIds(unscopedExecutor(exec, 'sources: get_backlinks read it unscoped through executeRaw'))); }
    isSourceClaimed(sourceId: string) { return this.engineSqlRead(exec => sourcesImpl.isSourceClaimed(unscopedExecutor(exec, 'sources: sync-authority read the claim unscoped through executeRaw'), sourceId)); }
    listQuarantinedSlugs(sourceId: string) { return this.engineSqlRead(exec => sourcesImpl.listQuarantinedSlugs(unscopedExecutor(exec, 'sources: the link and timeline walk read quarantined slugs unscoped through executeRaw'), sourceId)); }
    readReasonPurgeTombstones(sourceId: string, pair?: sourcesImpl.ReasonPurgeTombstone) { return this.engineSqlRead(exec => sourcesImpl.readReasonPurgeTombstones(unscopedExecutor(exec, 'sources: reason tombstones were read unscoped through executeRaw'), sourceId, pair)); }
    readSyncDispatchRow(sourceId: string) { return syncDispatchImpl.readSyncDispatchRow(this, sourceId); }
    readStoredPageHead(sourceId: string, slug: string) { return this.preparationRead(exec => pageMutationReadsImpl.readStoredPageHead(exec, sourceId, slug)); }
    readPageDatabaseOnlyReason(sourceId: string, slug: string) { return this.preparationRead(exec => writeGuardsImpl.readPageDatabaseOnlyReason(unscopedExecutor(exec, 'write guards: the database-only reason read ran unscoped through executeRaw'), sourceId, slug)); }
    readSourceMaxPageId(sourceId: string) { return this.preparationRead(exec => fileClaimsImpl.readSourceMaxPageId(unscopedExecutor(exec, 'file claims: the page-id ceiling read ran unscoped through executeRaw'), sourceId)); }
    listFileClaimCandidates(read: fileClaimsImpl.FileClaimCandidatesRead) { return this.preparationRead(exec => fileClaimsImpl.listFileClaimCandidates(unscopedExecutor(exec, 'file claims: the candidate census ran unscoped through executeRaw'), read)); }
    readSourceLocalPath(sourceId: string) { return memoryMutationReads.readSourceLocalPath(this, sourceId); }
    async hasLiveFileBackedPage(sourceId: string, slugs: readonly string[]) { return memoryMutationReads.hasLiveFileBackedPage(this, sourceId, slugs); }
    listSimilarActiveFacts(opts: { sourceId: string; factId: number; remote: boolean; excludePrivate: boolean; minCosine: number; limit: number }) { return factsPurgeImpl.listSimilarActiveFacts(this.executeRaw.bind(this), opts); }
    appendFactForgetReason(id: number, sourceId: string, note: string) { return trustWithdrawalsImpl.appendFactForgetReason(this.autocommitSql, id, sourceId, note); }
    readPageFileOrigin(sourceId: string, slug: string, opts?: { includeDeleted?: boolean }) { return factsCycleImpl.readPageFileOrigin(this.executeRaw.bind(this), sourceId, slug, opts); }
    listMentionSourceIds() { return mentionPassImpl.listMentionSourceIds(this); }
    writeMentionIndexStatus(sourceId: string, patch: mentionPassImpl.MentionStatusPatch) { return mentionPassImpl.writeMentionIndexStatus(this, sourceId, patch); }
    readPageStampTimes(slugs: string[], sourceIds: string[]) { return mentionReadsImpl.readPageStampTimes(this, slugs, sourceIds); }
    pruneSatisfiedWantedMarkers(sourceIds: string[]) { return notifierImpl.pruneSatisfiedWantedMarkers(this.autocommitSql, sourceIds); }
    recordNotifierSyncerHost(sourceId: string, hostId: string) { return notifierImpl.recordNotifierSyncerHost(this.autocommitSql, sourceId, hostId); }
    claimNotifierLease(l: notifierImpl.NotifierLeaseClaimInput) { return notifierImpl.claimNotifierLease(this.autocommitSql, l); }
    holdsNotifierLease(hostId: string, ownerId: string, fence: number) { return notifierImpl.holdsNotifierLease(this.autocommitSql, hostId, ownerId, fence); }
    releaseNotifierLease(hostId: string, ownerId: string) { return notifierImpl.releaseNotifierLease(this.autocommitSql, hostId, ownerId); }
    listNotifierHostSourceRows() { return notifierImpl.listNotifierHostSourceRows(unscopedExecutor(this.autocommitSql, 'notifier: unscoped on master (the resident listed its host sources through executeRaw)')); }
    async readOpCheckpointDoc(op: string, fingerprint: string) { return takeProposals.readOpCheckpointDoc(this, op, fingerprint); }
    queueWakeForget(wakeUser: string, memberId: string | null) { return jobsWake.queueWakeForget(this, wakeUser, memberId); }
    claimWakeForgets(spec: { leaseSeconds: number; limit: number }) { return jobsWake.claimWakeForgets(this, spec); }
    settleWakeForget(settle: jobsWake.WakeForgetSettle) { return jobsWake.settleWakeForget(this, settle); }
    endWakeWatches(spec: jobsWake.EndWakeWatches) { return jobsWake.endWakeWatches(this, spec); }
    claimWakeWatch(id: number, leaseSeconds: number) { return jobsWake.claimWakeWatch(this, id, leaseSeconds); }
    settleWakeWatch(settle: jobsWake.WakeWatchSettle) { return jobsWake.settleWakeWatch(this, settle); }
    logMcpRequest(row: McpRequestLogRow) { return telemetryImpl.logMcpRequest(this.autocommitSql, row); }
    readChatCensusRows(sourceIds: readonly string[], chatTypes: readonly string[], dmTypes: readonly string[], hidePrivate: boolean) { return listReadsImpl.readChatCensusRows(this.executeRaw.bind(this), sourceIds, chatTypes, dmTypes, hidePrivate); }
    listUntiledSegmentedPages(opts?:repairPlanScansImpl.UntiledPageQuery){ return repairPlanScansImpl.listUntiledSegmentedPages(unscopedExecutor(this.engineSql,'repair tiling scan remains unscoped'),opts); }
    recordDerivationEdges(derived: factsTrustImpl.DerivationEdgeRef, sourceId: string | null, edges: readonly factsTrustImpl.DerivationEdgeRef[]) { return factsTrustImpl.recordDerivationEdges(this.executeRaw.bind(this), derived, sourceId, edges); }
    readSharedSkillServingEpoch() { return this.preparationRead(exec => accessGrantsImpl.readSharedSkillServingEpoch(unscopedExecutor(exec, 'access grants: the serving epoch read ran unscoped through executeRaw'))); }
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
    readFactsEmbeddingColumn() { return factsRecallImpl.readFactsEmbeddingColumn(this.executeRaw.bind(this)); }
    listPoolEntityPairs(scope: factsTrustImpl.FactPoolScope, filters: factsTrustImpl.FactPoolFilters) { return factsRecallImpl.listPoolEntityPairs(this.executeRaw.bind(this), scope, filters); }
    listPoolUnbackedKeys(scope: factsTrustImpl.FactPoolScope, keys: readonly string[], limit: number, filters?: factsTrustImpl.FactPoolFilters, history?: boolean) { return factsRecallImpl.listPoolUnbackedKeys(this.executeRaw.bind(this), scope, keys, limit, filters, history); }
    listPooledFactRows(scope: factsTrustImpl.FactPoolScope, filters: factsTrustImpl.FactPoolFilters | undefined, ids: readonly number[]) { return factsRecallImpl.listPooledFactRows(this.executeRaw.bind(this), scope, filters, ids); }
    listCallOffCueFacts(scope: factsTrustImpl.FactPoolScope, pairs: ReadonlyArray<{ source_id: string; entity_slug: string }>) { return factsRecallImpl.listCallOffCueFacts(this.executeRaw.bind(this), scope, pairs); }
    listNearestFacts(q: factsRecallImpl.NearestFactsQuery) { return factsRecallImpl.listNearestFacts(this.executeRaw.bind(this), this.rawTransaction, q); }
    lockOauthClientName(lockKey: string) { return clientGrants.lockOauthClientName(this, lockKey); }
    setAccessMemberDisabled(id: string, disabled: boolean) { return accessMembersImpl.setAccessMemberDisabled(this.autocommitSql, id, disabled); }
    setAccessMemberEmail(id: string, email: string | null) { return accessMembersImpl.setAccessMemberEmail(this.autocommitSql, id, email); }
    setAccessMemberKind(id: string, kind: AccessMembersSql.AccessMemberKind) { return accessMembersImpl.setAccessMemberKind(this.autocommitSql, id, kind); }
    tombstoneAccessMember(id: string) { return accessMembersImpl.tombstoneAccessMember(this.autocommitSql, id); }
    addAccessGroupMembers(groupId: string, memberIds: readonly string[]) { return accessMembersImpl.addAccessGroupMembers(this.autocommitSql, groupId, memberIds); }
    removeAccessGroupMembers(groupId: string, memberIds: readonly string[]) { return accessMembersImpl.removeAccessGroupMembers(this.autocommitSql, groupId, memberIds); }
    deleteAccessGroup(id: string) { return accessMembersImpl.deleteAccessGroup(this.autocommitSql, id); }
    readSharedSkillCatalogIdentity() { return catalogIdentityImpl.readSharedSkillCatalogIdentity(this.autocommitSql); }
    deleteOriginHoldRows(op: 'derived-origin-park' | 'owed-page-purge', pageIds: readonly number[]) { return originHoldDeleteImpl.deleteOriginHoldRows(this, op, pageIds); }
    deletePurgedPageHolds(sourceId: string, slug: string, pageId?: number | null) { return pagePurgeSweepImpl.deletePurgedPageHolds(this, sourceId, slug, pageId ?? null); }
    readSegmentedLivePage(pageId: number) { return this.ownRawRead(exec => segmentedWritesImpl.readSegmentedLivePage(exec, pageId)); }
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
    writeCredentialBinding(target: AccessMembersSql.CredentialTarget, binding: AccessMembersSql.CredentialBinding) { return accessMembersImpl.writeCredentialBinding(this.autocommitSql, target, binding); }
    writeCredentialReadsUnscoped(target: AccessMembersSql.CredentialTarget, readsUnscoped: boolean) { return accessMembersImpl.writeCredentialReadsUnscoped(this.autocommitSql, target, readsUnscoped); }
    async insertOauthClient(row: oauthClients.OauthClientInsert) { return oauthClients.insertOauthClient(this, row); }
    async patchOauthClient(clientId: string, patch: oauthClients.OauthClientPatch, guard?: oauthClients.OauthClientPatchGuard) { return oauthClients.patchOauthClient(this, clientId, patch, guard); }
    deleteOAuthClient(clientId: string) { return accessCredentials.deleteOAuthClient(this, clientId); }
    readOauthClientColumns(probe: accessCredentials.OauthClientProbe) { return accessCredentials.readOauthClientColumns(this, probe); }
    writerReleaseStore() { return writerReleaseImpl.writerReleaseStore(this); }
    groupPublishStore() { return groupPublishStoreImpl.groupPublishStore(this); }
    persistenceUpkeepStore() { return persistenceUpkeepImpl.persistenceUpkeepStore(this, { executeRaw: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => this.executeRawDirect<T>(sql, params) }); }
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
    listLocalWriters(opts: { before: string | null; limit: number }) { return this.preparationRead(exec => persistenceStateImpl.listLocalWriters(unscopedExecutor(exec, 'persistence: local writer list ran unscoped through executeRaw'), opts)); }
    revokeLocalWriterRow(id: string) { return persistenceStateImpl.revokeLocalWriterRow(this.autocommitSql, id); }
    listPendingSegmentedProjections(filter: projectionQueueImpl.SegmentedProjectionFilter) { return projectionQueueImpl.listPendingSegmentedProjections(this.executeRaw.bind(this), filter); }
    selectProjectionWindowJobs(cursor: Pick<ProjectionScanCursor, 'after' | 'highWater'>, retryCooldown: boolean) { return projectionQueueImpl.selectProjectionWindowJobs(this.executeRaw.bind(this), cursor, retryCooldown); }
    rotateLocalWriterRow(rotation: persistenceStateImpl.LocalWriterRotation) { return persistenceStateImpl.rotateLocalWriterRow(refuseAborted(this.autocommitSql), rotation); }
    clearStalePageGateReceipts(sourceId: string, slug: string, contentHash: string | null) { return trustWriteGateImpl.clearStalePageGateReceipts(refuseAborted(this.autocommitSql), sourceId, slug, contentHash); }
    listWriteRequestsByRequestIds(requestIds: readonly string[]) { return this.preparationRead(exec => persistenceJournalImpl.listWriteRequestsByRequestIds(unscopedExecutor(exec, 'persistence: request read ran unscoped through executeRaw'), requestIds)); }
    listWriteRequestRows(principalKind: string, principalId: string, sourceId: string, filter: persistenceJournalImpl.WriteRequestListFilter) { return persistenceJournalImpl.listWriteRequestRows(unscopedExecutor(this.engineSql, 'persistence: receipt list ran unscoped through executeRaw'), principalKind, principalId, sourceId, filter); }
    insertWriteRequestGroup(group: persistenceJournalImpl.WriteRequestGroupInsert) { return persistenceJournalImpl.insertWriteRequestGroup(this.autocommitSql, group); }
    cancelWriteRow(cancel: persistenceJournalImpl.WriteCancellation) { return persistenceJournalImpl.cancelWriteRow(this.autocommitSql, cancel); }
    readWriteRequestProgress(id: string, opts?: { signal?: AbortSignal }) { return this.preparationRead(exec => persistenceJournalImpl.readWriteRequestProgress(unscopedExecutor(exec, 'persistence: request progress read ran unscoped through executeRaw'), id, opts)); }
    countOutstandingBySource(principalKind: string, principalId: string) { return this.preparationRead(exec => persistenceJournalImpl.countOutstandingBySource(unscopedExecutor(exec, 'persistence: outstanding-by-source read ran unscoped through executeRaw'), principalKind, principalId)); }
    listTopologyRecoveries(hostId: string, after: string | null, limit: number) { return this.preparationRead(exec => persistenceClaimsImpl.listTopologyRecoveries(unscopedExecutor(exec, 'persistence: topology recovery scan ran unscoped through executeRaw'), hostId, after, limit)); }
    readTopologyChange(principalId: string, requestId: string) { return this.preparationRead(exec => persistenceClaimsImpl.readTopologyChange(unscopedExecutor(exec, 'persistence: topology receipt read ran unscoped through executeRaw'), principalId, requestId)); } // the lifecycle id check a page preparation makes: ends at its deadline (TYPED_PREPARATION_READS)
    listRequestsCarryingClaim(q: factsPurgePlanImpl.PurgeClaimNeedles & { limit: number }) { return factsPurgePlanImpl.listRequestsCarryingClaim(this.executeRaw.bind(this), q); }
    listStagingPartEdges(sourceId: string, keep: number, after: { id: string; part: number }) { return factsPurgeImpl.listStagingPartEdges(this.executeRaw.bind(this), sourceId, keep, after); }
    listStagingsHoldingClaim(sourceId: string, claim: string) { return factsPurgeImpl.listStagingsHoldingClaim(this.executeRaw.bind(this), sourceId, claim); }
    purgeSubjectPageLive(sourceId: string, slug: string) { return factsPurgeImpl.purgeSubjectPageLive(this.executeRaw.bind(this), sourceId, slug); }
    listPurgePagesById(sourceId: string, pageIds: number[]) { return factsPurgeImpl.listPurgePagesById(this.executeRaw.bind(this), sourceId, pageIds); }
    listPurgeMatchCandidates(sourceId: string, text: string) { return factsPurgeImpl.listPurgeMatchCandidates(this.executeRaw.bind(this), sourceId, text); }
    listLivePageTitles(sourceId: string, slugs: string[]) { return factsTrustImpl.listLivePageTitles(this.executeRaw.bind(this), sourceId, slugs); }
    computeFactFingerprints(texts: string[]) { return factsTrustImpl.computeFactFingerprints(this.executeRaw.bind(this), texts); }
    deletePurgedFeedbackRows(sourceId: string, slugs: readonly string[]) { return purgeStoresImpl.deletePurgedFeedbackRows(this, sourceId, slugs); }
    deletePurgedNameStoreRows(sourceId: string, slugs: readonly string[]) { return purgeStoresImpl.deletePurgedNameStoreRows(this, sourceId, slugs); }
    clearQueryCache(sourceId?: string) { return purgeStoresImpl.clearQueryCache(this, sourceId); }
    expireFactSuperseded(factId: number, validUntil: string | null) { return factsTrustImpl.expireFactSuperseded(this.executeRaw.bind(this), factId, validUntil); }
    retireSupersededFact(q: { oldId: number; sourceId: string; newId: number; until: Date | null }) { return factsTrustImpl.retireSupersededFact(this.executeRaw.bind(this), q); }
    expireFactAtDate(factId: number, today: string) { return factsTrustImpl.expireFactAtDate(this.executeRaw.bind(this), factId, today); }
    planFactPurgeIds(sourceId: string, visibility: string, factHash: string, subject: string) { return factsPurgeImpl.planFactPurgeIds(this.executeRaw.bind(this), sourceId, visibility, factHash, subject); }
    listPagesForPurgeRewrite(sourceId: string, pageIds: number[]) { return factsPurgeImpl.listPagesForPurgeRewrite(this.executeRaw.bind(this), sourceId, pageIds); }
    updatePageBodyForPurge(sourceId: string, pageId: number, compiled: string, timeline: string, hash: string) { return factsPurgeImpl.updatePageBodyForPurge(this.executeRaw.bind(this), sourceId, pageId, compiled, timeline, hash); }
    lockPurgeSource(sourceId: string) { return factsPurgeImpl.lockPurgeSource(this.executeRaw.bind(this), sourceId); }
    deletePurgedTakes(takeIds: number[]) { return factsPurgeImpl.deletePurgedTakes(this.executeRaw.bind(this), takeIds); }
    deletePurgeTrustProposals(sourceId: string, factIds: number[], takeIds: number[]) { return factsPurgeImpl.deletePurgeTrustProposals(this.executeRaw.bind(this), sourceId, factIds, takeIds); }
    deletePurgeOpenLoops(sourceId: string, factIds: number[]) { return factsPurgeImpl.deletePurgeOpenLoops(this.executeRaw.bind(this), sourceId, factIds); }
    deletePurgeWriteGateHolds(sourceId: string, factHash: string) { return factsPurgeImpl.deletePurgeWriteGateHolds(this.executeRaw.bind(this), sourceId, factHash); }
    deletePurgeWriteGateReceipts(factIds: string[], takeIds: string[], holdIds: string[]) { return factsPurgeImpl.deletePurgeWriteGateReceipts(this.executeRaw.bind(this), factIds, takeIds, holdIds); }
    blankPurgeCoreEditNotices(sourceId: string, loweredFact: string) { return factsPurgeImpl.blankPurgeCoreEditNotices(this.executeRaw.bind(this), sourceId, loweredFact); }
    deletePurgedFacts(factIds: number[], sourceId: string) { return factsPurgeImpl.deletePurgedFacts(this.executeRaw.bind(this), factIds, sourceId); }
    deletePurgedChunks(pageIds: number[]) { return factsPurgeImpl.deletePurgedChunks(this.executeRaw.bind(this), pageIds); }
    deleteProbePageFacts(sourceId: string, slugs: readonly string[]) { return factsPurgeImpl.deleteProbePageFacts(this.executeRaw.bind(this), sourceId, slugs); }
    readBeliefRedactions(sourceId: string, subjectKeys: readonly string[], fieldHashes: readonly string[]) { return beliefLedgerImpl.readBeliefRedactions(unscopedExecutor(this.engineSql, 'belief: the ledger write path ran this read through executeRaw unscoped'), sourceId, subjectKeys, fieldHashes); }
    registerPurgeRedaction(row: beliefPurgeImpl.PurgeRedactionInsert) { return beliefPurgeImpl.registerPurgeRedaction(this.autocommitSql, row); }
    releasePurgeRedactionsForField(row: beliefPurgeImpl.PurgeRedactionRelease) { return beliefPurgeImpl.releasePurgeRedactionsForField(this.autocommitSql, row); }
    listDerivedStreamSlugs(sourceId: string, factIds: readonly number[], takeIds: readonly number[], pageIds: readonly number[]) { return beliefPurgeLedgerImpl.listDerivedStreamSlugs(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, factIds, takeIds, pageIds); }
    listMissingPreimages(pageIds: readonly number[], revisions: readonly string[]) { return beliefPurgeLedgerImpl.listMissingPreimages(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), pageIds, revisions); }
    redactPurgedBeliefKeys(input: beliefPurgeLedgerImpl.RedactPurgedKeysInput) { return beliefPurgeLedgerImpl.redactPurgedBeliefKeys(this.autocommitSql, input); }
    listBeliefCarrierEvents(sourceId: string, after: number) { return beliefPurgeLedgerImpl.listBeliefCarrierEvents(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, after); }
    readBeliefEventValue(sourceId: string, id: number) { return beliefPurgeLedgerImpl.readBeliefEventValue(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, id); }
    rewriteBeliefEventFields(input: beliefPurgeLedgerImpl.BeliefEventRewrite) { return beliefPurgeLedgerImpl.rewriteBeliefEventFields(this.autocommitSql, input); }
    rechainBeliefPriorHash(input: beliefPurgeLedgerImpl.BeliefPriorRechain) { return beliefPurgeLedgerImpl.rechainBeliefPriorHash(this.autocommitSql, input); }
    listBeliefQuotingRows(kind: beliefPurgeLedgerImpl.BeliefQuotingKind, sourceId: string, after: number) { return beliefPurgeLedgerImpl.listBeliefQuotingRows(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), kind, sourceId, after); }
    listPageBeliefLifetimes(sourceId: string, slug: string, pageId: number) { return beliefPurgeLedgerImpl.listPageBeliefLifetimes(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, slug, pageId); }
    listPagePurgeLiveClaims(sourceId: string, slug: string, pageId: number) { return beliefPurgeLedgerImpl.listPagePurgeLiveClaims(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, slug, pageId); }
    listPageVersionFenceBodies(pageId: number, after: number) { return beliefPurgeLedgerImpl.listPageVersionFenceBodies(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), pageId, after); }
    listLifetimeClaimEvents(sourceId: string, lifetimes: readonly string[], after: number) { return beliefPurgeLedgerImpl.listLifetimeClaimEvents(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, lifetimes, after); }
    listPurgeCarrierVersions(sourceId: string, versionIds: readonly number[]) { return beliefPurgeLedgerImpl.listPurgeCarrierVersions(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, versionIds); }
    listKnownBeliefSubjectKeys(sourceId: string, keys: readonly string[]) { return beliefPurgeLedgerImpl.listKnownBeliefSubjectKeys(unscopedExecutor(this.engineSql, 'belief: the purge ran this read through executeRaw unscoped'), sourceId, keys); }
    readOpCheckpointRecords(op: string, fingerprints: readonly string[]) { return opCheckpointImpl.readOpCheckpointRecords(this, op, fingerprints); }
    writeOpCheckpointRecords(op: string, rows: ReadonlyArray<{ fingerprint: string; record: unknown }>) { return opCheckpointImpl.writeOpCheckpointRecords(this, op, rows); }
    readOpCheckpointRecord(op: string, fingerprint: string, opts?: { freshWithinDays?: number }) { return this.writeMiscRead(exec => writeMiscImpl.readOpCheckpointRecord(exec, op, fingerprint, opts)); } // the busy set's manifest read: ends at a preparation's deadline
  readPeoplePromotionReceipt(q: peoplePromotions.PeoplePromotionQuery) { return this.engineRead(exec => peoplePromotions.readPeoplePromotionReceipt((sql, params) => exec.executeRaw(sql, params), q)); }
  listPendingPeoplePromotions(sourceIds?: readonly string[]) { return this.engineRead(exec => peoplePromotions.listPendingPeoplePromotions((sql, params) => exec.executeRaw(sql, params), sourceIds)); }
  readChronicleBackfillBatch(q: chronicleReadsImpl.ChronicleBackfillBatchQuery) { return chronicleReadsImpl.readChronicleBackfillBatch(this, q); }
  async setTakeSupersededBy(pageId: number, rowNum: number, supersededBy: number | null) { return takesReads.setTakeSupersededBy(this, pageId, rowNum, supersededBy); }
  chronicleStore() { return chronicleExecutorImpl.chronicleStore(this); }
  async upsertChronicleRow(w: chronicleLedger.ChronicleRowUpsert) { return chronicleLedger.upsertChronicleRow(this, w); }
  async readChronicleRow(key: chronicleLedger.ChronicleRowKey) { return chronicleLedger.readChronicleRow(this, key); }
  async hasPendingAutoChronicleRow(sourceId: string, pageId: number, extractorVersion: number) { return chronicleLedger.hasPendingAutoChronicleRow(this, sourceId, pageId, extractorVersion); }
  async countRecentChronicleReservations() { return chronicleLedger.countRecentChronicleReservations(this); }
  async reserveChronicleJudgeSlot(limit: number, key: chronicleLedger.ChronicleJudgeKey) { return chronicleLedger.reserveChronicleJudgeSlot(this, limit, key); }
  async pruneChronicleReservations() { return chronicleLedger.pruneChronicleReservations(this); }
  async insertConfigIfAbsent(key: string, value: string) { return chronicleLedger.insertConfigIfAbsent(this, key, value); }
  async readPageTruthLead(pageId: number) { return chronicleLedger.readPageTruthLead(this, pageId); }
  async listTrustScanRows(spec: trustTierReads.TrustScanRowSpec) { return trustTierReads.listTrustScanRows(this, spec); }
  async countUnscannedTrustRows(spec: trustTierReads.UnscannedTrustSpec) { return trustTierReads.countUnscannedTrustRows(this, spec); }
  async readTrustScanCursor() { return trustScan.readTrustScanCursor(this); }
  async writeTrustScanCursor(completedKeys: readonly unknown[]) { return trustScan.writeTrustScanCursor(this, completedKeys); }
  async listClaimPendingSourceIds() { return trustScan.listClaimPendingSourceIds(this); }
  async readTrustScanCeilings() { return trustScan.readTrustScanCeilings(this); }
  async readBeliefHistoryRows(spec: trustTierReads.BeliefHistoryRowQuery) { return trustTierReads.readBeliefHistoryRows(this, spec); }
  async listVisibleBeliefLifetimes(lifetimes: readonly string[]) { return trustTierReads.listVisibleBeliefLifetimes(this, lifetimes); }
  async listVersionTrustTiers(ids: readonly number[]) { return trustTierReads.listVersionTrustTiers(this, ids); }
  async listVersionReasonWriters(ids: readonly number[]) { return trustTierReads.listVersionReasonWriters(this, ids); }
  async listPageRefsByIds(ids: readonly number[]) { return trustTierReads.listPageRefsByIds(this, ids); }
  async listPageTrustTiersByKey(refs: readonly trustTierReads.PageKeyRef[]) { return trustTierReads.listPageTrustTiersByKey(this, refs); }
  async lockLivePagesByKey(refs: readonly trustTierReads.PageKeyRef[]) { return trustTierReads.lockLivePagesByKey(this, refs); }
  async readLivePageIdBySlug(slug: string, sourceId: string) { return takesReads.readLivePageIdBySlug(this, slug, sourceId); }
  async findTakeId(pageId: number, rowNum: number) { return takesReads.findTakeId(this, pageId, rowNum); }
  async findLiveTakeId(sourceId: string, slug: string, rowNum: number) { return takesReads.findLiveTakeId(this, sourceId, slug, rowNum); }

}

export interface PostgresFacadeMembers extends BrainEngine {}

// Receipt delegates are installed before the engine copies this facade's descriptors.
import * as peoplePromotions from '../engine-sql/people-promotions.ts';
Object.assign(PostgresFacadeMembers.prototype, {
  insertPeoplePromotionReceipt(this: BrainEngine, row: peoplePromotions.PeoplePromotionInsert) { return peoplePromotions.insertPeoplePromotionReceipt(this.executeRaw.bind(this), row); },
  patchPeoplePromotionReceipt(this: BrainEngine, id: string, patch: peoplePromotions.PeoplePromotionPatch) { return peoplePromotions.patchPeoplePromotionReceipt(this.executeRaw.bind(this), id, patch); },
  acquirePeoplePromotionLease(this: BrainEngine, id: string, holder: string) { return peoplePromotions.acquirePeoplePromotionLease(this.executeRaw.bind(this), id, holder); },
  releasePeoplePromotionLease(this: BrainEngine, id: string, holder: string) { return peoplePromotions.releasePeoplePromotionLease(this.executeRaw.bind(this), id, holder); },
});
