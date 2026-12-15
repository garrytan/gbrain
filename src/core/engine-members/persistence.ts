import type { GraduationGateRow } from '../engine-sql/connect-gate.ts';
import type { ReservedConnection } from '../engine.ts';
import type { IdleProbeRow, IdleProbeSpec } from '../engine-sql/persistence-idle-probe.ts';
import type { EffectClaim, MirrorGateRow } from '../engine-sql/persistence-effect-worker.ts';
import type { NoopSettleCandidate, NoopSettleCandidateSpec, NoopSettledRow, NoopSettleWindow } from '../engine-sql/persistence-embedding-noop-settle.ts';
import type { FenceHoldRow } from '../engine-sql/fence-holds.ts';
import type { HeldHitQuery, HeldHitRow, WithdrawalEffectsSpec } from '../engine-sql/persistence-journal.ts';
import type { TopologyChangeInsert } from '../engine-sql/persistence-claims.ts';
import type { LaneHeadSpec, LaneHeadStamp, TransientCharge } from '../engine-sql/persistence-claims.ts';
import type { WriteWatermarkRow, SourceCheckoutRoot, UnembeddedPageSummary, SourceMovementBinding, SourceMovementRows } from '../engine-sql/applied-watermark-reads.ts';
import type { ConsumerRowRead } from '../engine-sql/persistence-claims.ts';
import type { ClaimExpiry, ClaimHeadSpec } from '../engine-sql/persistence-claims.ts';
import type { ReceiptBudget, ReservationWindowRow, TrueUpCandidate, TrueUpReservation } from '../engine-sql/persistence-housekeeping.ts';
import type { LocalWriterListRow, LocalWriterRotation } from '../engine-sql/persistence-state.ts';
import type { WriteRequestProgress, OutstandingBySource } from '../engine-sql/persistence-journal.ts';
import type { GitHoldRecordsQuery, GitHoldReportInputs } from '../engine-sql/sync-hold-reads.ts';
import type { GitHoldSummaryWeights, SyncConversion, SyncPassRowRead, SyncPassRowWrite, GitHoldListingRow, HeldCoverageRow } from '../engine-sql/sync-hold-store.ts';
import type { RefreshTiming, WorktreeAdmission, WorktreeAdmissionKey } from '../engine-sql/persistence-admission.ts';
/**
 * The persistence statements of BrainEngine: the write journal, sync holds, claims, housekeeping, effect worker and connect gate.
 * Declarations moved verbatim out of engine.ts; `BrainEngine` extends this interface, so the member set is unchanged.
 */
import type { AccessTokenWriteGrant, AdmissionRate, ClaimedWriteRow, CompletedWriteRow, CounterRow, OAuthClientWriteGrant, PublicationEffectsSpec, WriteCompletion, WriteRequestInsert } from '../engine-sql/persistence-journal.ts';
import type { CapacityForecastInputs, HousekeepingTurnClaim, ProjectionJobRef } from '../engine-sql/persistence-housekeeping.ts';
import type { ClaimRelease, ClaimRenewal, SourceMembership, TopologyChange } from '../engine-sql/persistence-claims.ts';
import type { EffectClaimRef, EffectWorktreeOwner } from '../engine-sql/persistence-effect-worker.ts';
import type { RequestEffectState } from '../engine-sql/persistence-effect-scans.ts';
import type { ManagedRootBindingRow, PersistenceTable } from '../engine-sql/connect-gate.ts';
import type { WriteContextInput, WriteContextResult } from '../engine-sql/transaction-settings.ts';
import type { WriteRequest } from '../persistence/model.ts';
import type { CounterColumn } from '../engine-sql/writer-release.ts';
import type { SegmentedGateEvidenceRow, WriterVersionRow } from '../engine-sql/writer-versions.ts';
import type { ActiveWorktreeRefreshRow, BlockingEffectRow, OnboardingSourceRow, WriterDiagnosticRows, WriterStatusRows } from '../engine-sql/writer-status.ts';
import type { ParkedGroupRow, StalledCatchupRow } from '../engine-sql/doctor-persistence.ts';
import type { TerminalIntentCompaction } from '../engine-sql/persistence-journal.ts';

import type { WriteRequestGroupInsert, WriteCancellation, WriteCancelResult, WriteRequestListFilter } from '../engine-sql/persistence-journal.ts';

import type { OverdueHoldKind, OverdueHoldLock } from '../engine-sql/persistence-owner-scans.ts';

import type { GenerationActivationRow, GenerationAttemptCount, GenerationLedgerRow, GenerationRowKey, GenerationValveRow, HeldGenerationInputRow, HeldInputRow, LiveGenerationRow } from '../engine-sql/derived-generations.ts';
import type { GenerationActivationRecord, GenerationActivationState, GenerationOrphanRow, PendingGenerationMemberRow } from '../engine-sql/generation-activations.ts';
import type { LedgerScrubCounts } from '../engine-sql/generation-ledger.ts';
import type { GenerationRepairFilter, HeldGenerationListRow, SourceIncarnationListRow } from '../engine-sql/generation-repair.ts';

import type { IncompleteSyncReceiptSpec, OpenPassWorkSpec, IncompleteSyncReceiptRow } from '../engine-sql/checkpoint-validation.ts';

export interface PersistenceMembers {
  readLiveSlugAliases(sourceId: string, targets: readonly string[]): Promise<import('../engine-sql/link-endpoints.ts').LiveSlugAlias[]>;
  /** Live origin endpoints plus missing or explicitly foreign targets; only origin rows carry the UTC update fence. */
  listLinkEndpointPages(sourceId: string, slugs: readonly string[], crossSourceSlugs: readonly string[]): Promise<import('../engine-sql/link-endpoints.ts').LinkEndpointPage[]>;

  recordRenameAlias(sourceId: string, oldSlug: string, newSlug: string): Promise<void>;
  readGraduationGateRow(opts?: { withRunSetting?: boolean }): Promise<GraduationGateRow | null>;
  probeIdleWork(spec: IdleProbeSpec, opts?: { signal?: AbortSignal; lane?: ReservedConnection; direct?: boolean }): Promise<IdleProbeRow | null>;
  stampEffectClaim<R = Record<string, unknown>>(claim: EffectClaim): Promise<R | null>;
  selectClaimableEffect<R = Record<string, unknown>>(hostId: string, deadOwners: readonly string[]): Promise<R | null>;
  advanceEffectRow(claim: EffectClaimRef & { slug: string }): Promise<void>;
  retryEffectRow(claim: EffectClaimRef & { reason: string; delayMs: number }): Promise<void>;
  retryBusyEffectRow(claim: EffectClaimRef & { dataJson: string; delayMs: number }): Promise<void>;
  requeueEffectRow(claim: EffectClaimRef & { dataJson: string; reason: string | null; delayMs: number }): Promise<void>;
  parkEffectRow(claim: EffectClaimRef & { dataJson: string }): Promise<void>;
  readMirrorGateRows(requestIds: readonly string[]): Promise<MirrorGateRow[]>;
  /** Whether one of these requests has a target parked under `code` that its committed withdrawal mirror re-arms (`hasRearmableTargets`). */
  hasRearmableTargets(requestIds: readonly string[], code: string): Promise<boolean>;
  /** Up to 100 requests on worktrees `hostId` owns whose parked mirror waits only on `gateCode` (`resumeGatedMirrors`). */
  listGatedMirrorRequests(hostId: string, gateCode: string, allowedCodes: readonly string[]): Promise<import('../engine-sql/persistence-effect-scans.ts').GatedMirrorRequest[]>;
  /** The due effects with a recovery record on worktrees `hostId` owns, after effect id `after`, in id order (`selectEffectRecoveries`). */
  listEffectRecoveries<R = Record<string, unknown>>(hostId: string, after: string | null, limit: number): Promise<R[]>;
  probeNoopEmbeddingSettle(from: string): Promise<boolean>;
  lockNoopEmbeddingWindow(spec: { from: string; limit: number }): Promise<NoopSettleWindow>;
  readNoopEmbeddingCandidates(spec: NoopSettleCandidateSpec): Promise<NoopSettleCandidate[]>;
  settleNoopEmbeddingRows(ids: readonly string[]): Promise<NoopSettledRow[]>;
  readCurrentWriteTrust(): Promise<{ tier: string | null; origin: string | null }>;
  setLocalStatementTimeout(ms: number): Promise<void>;
  listFenceHoldRows(sourceIds: readonly string[], kinds: readonly string[], ownerKey?: string): Promise<FenceHoldRow[]>;
  lockGenerationKey(lockKey: string): Promise<void>;
  insertWithdrawalEffects(spec: WithdrawalEffectsSpec): Promise<void>;
  insertRemirrorEffects(requestId: string, sourceId: string, data: Record<string, unknown>): Promise<void>;
  readRemirrorEffects(requestId: string): Promise<import('../engine-sql/segmented-mirror-effects.ts').RemirrorEffectState[]>;
  readTopologyChangeDigest(requestId: string, sourceId: string): Promise<string | null>;
  insertTopologyChange(row: TopologyChangeInsert): Promise<TopologyChange>;
  selectClaimableLaneHead<R = Record<string, unknown>>(spec: LaneHeadSpec): Promise<R | null>;
  stampLaneHeadClaim<R = Record<string, unknown>>(stamp: LaneHeadStamp): Promise<R | null>;
  reclaimReleasedWrite<R = Record<string, unknown>>(stamp: LaneHeadStamp): Promise<R | null>;
  chargeTransientInterruption(charge: TransientCharge): Promise<{ transient_interruptions: number } | null>;
  readWriteWatermarkRow(sourceId: string): Promise<WriteWatermarkRow>;
  readSourceCheckoutRoot(sourceId: string, hostId: string | null): Promise<SourceCheckoutRoot | null>;
  readUnembeddedPageSummary(sourceId: string, column: string): Promise<UnembeddedPageSummary>;
  readSourceMovementRows(binding: SourceMovementBinding): Promise<SourceMovementRows>;
  readLiveSyncJobId(sourceId: string): Promise<number | null>;
  expireStaleWriteClaims(expiry: ClaimExpiry, opts?: { signal?: AbortSignal; direct?: boolean }): Promise<void>;
  hasClaimableWrite(hostId: string, excludeRoots: string[], opts?: { priority?: boolean | null; signal?: AbortSignal }): Promise<boolean>;
  selectClaimableWrite<R = Record<string, unknown>>(spec: ClaimHeadSpec): Promise<R | null>;
  listHostConsumerRows(hostId: string, opts?: { signal?: AbortSignal; direct?: boolean }): Promise<ConsumerRowRead[]>;
  stampWorktreeHeartbeats(hostId: string, opts?: { signal?: AbortSignal }): Promise<void>;
  /** `{ id, sequence, compacted }` of up to `limit` requests after sequence `after`, in sequence order (the compacted-reservation sweep). */
  listReservationsAfter(after: string, limit: number): Promise<ReservationWindowRow[]>;
  // The settlement-time true-up (persistence/receipt-true-up.ts; engine-sql/persistence-housekeeping.ts). Non-uuid ids refuse, as `::uuid[]` does.
  /** The terminal requests among `ids`, with their effect bytes (text) and whether an effect is unsettled; in no fixed order. */
  listTrueUpRequests(ids: readonly string[]): Promise<TrueUpCandidate[]>;
  /** Shrinks each request still as it was read to `kept`, gives the bytes back to its counters (clamped at zero); the bytes given back, as text. */
  trueUpReservations(rows: readonly TrueUpReservation[]): Promise<string>;
  readReceiptBudget(retentionKey: string, floorDays: number): Promise<ReceiptBudget>;
  listCompactableReceipts<R = Record<string, unknown>>(retentionDays: number): Promise<R[]>;
  readIncompleteSyncReceipt(spec: IncompleteSyncReceiptSpec): Promise<string | null>;
  readOpenPassWork(spec: OpenPassWorkSpec): Promise<string | null>;
  readIncompleteSyncReceiptRows(spec: IncompleteSyncReceiptSpec): Promise<IncompleteSyncReceiptRow[]>;
  readLiveGenerationRow(key: GenerationRowKey): Promise<LiveGenerationRow | null>;
  readGenerationRestored(key: GenerationRowKey): Promise<boolean>;
  clearTieHeldGenerationRows(sourceId: string, kind: string, ownerPrefix: string): Promise<void>;
  listHeldGenerationRows(sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter): Promise<HeldGenerationListRow[]>;
  activateGenerationRows(key: GenerationRowKey, liveId: number | null, row: GenerationActivationRow, items: readonly GenerationLedgerRow[]): Promise<number>;
  /** publishGeneration's producer-path statements: held rows of one input, a held row's context, the identical replay, the attempt counter and the valve. */
  heldGenerationRowsForInput(key: GenerationRowKey, pin: string): Promise<HeldInputRow[]>;
  /** The held rows of `kind` of every source that name an input pin, in one read (`currentHoldIds`). */
  listHeldGenerationInputRows(kind: string): Promise<HeldGenerationInputRow[]>;
  readHeldGenerationContext(key: GenerationRowKey, holdId: string): Promise<{ held_context: Record<string, unknown> | null } | null>;
  liveGenerationForOperation(operationId: string): Promise<number | null>;
  countGenerationAttempt(key: GenerationRowKey, holdId: string, code: string): Promise<GenerationAttemptCount>;
  clearGenerationAttempts(holdId: string): Promise<void>;
  readGenerationValve(key: GenerationRowKey, windowKey: string): Promise<GenerationValveRow>;
  bumpGenerationValve(key: GenerationRowKey, windowKey: string, retired: number): Promise<void>;
  /** The purge scrubs of the generation ledger (generations/ledger-scrub.ts). */
  scrubGenerationPageRows(sourceId: string, fenceKinds: readonly string[], slug: string): Promise<LedgerScrubCounts>;
  scrubGenerationTextRows(sourceId: string, needles: readonly string[]): Promise<LedgerScrubCounts>;
  /** The managed generation activation statements (generations/managed.ts). */
  recordGenerationActivation(key: GenerationRowKey, row: GenerationActivationRecord): Promise<void>;
  markGenerationActivated(activationId: string, generationId: number): Promise<void>;
  readGenerationActivationState(activationId: string, slug: string, sourceId: string): Promise<GenerationActivationState | null>;
  settleGenerationMember(activationId: string, slug: string): Promise<void>;
  listPendingGenerationMembers(sourceIds: readonly string[], kind: string | null): Promise<PendingGenerationMemberRow[]>;
  listGenerationOrphanCandidates(sourceIds: readonly string[], kind: string | null): Promise<GenerationOrphanRow[]>;
  listGenerationSourceIncarnations(sourceIds: readonly string[]): Promise<SourceIncarnationListRow[]>;
  listOverdueHeldWrites<R = Record<string, unknown>>(hostId: string, maxWaitMs: number, hold: OverdueHoldKind, opts?: { signal?: AbortSignal }): Promise<R[]>;
  /** The refresh-barrier wait limit in ms (`persistence.refresh_barrier_max_wait_ms` when a positive integer of at most 15 digits, else 900000). */
  readRefreshBarrierMaxWaitMs(opts?: { signal?: AbortSignal }): Promise<number>;
  /** In the expiry's transaction: whether the scanned hold still stands, locking what the completion depends on. */
  lockOverdueHold(q: OverdueHoldLock): Promise<boolean>;
  listOwnerRecoveryHeads<R = Record<string, unknown>>(hostId: string, excluded: readonly string[], opts?: { signal?: AbortSignal; direct?: boolean }): Promise<R[]>;
  listSourceLastCommits(sourceIds: readonly string[]): Promise<{ last_commit: string | null }[]>;
  /** The interrupted refreshes of worktrees `hostId` owns, `syncing` last, oldest first, at most 16, each with `stale` once it has not moved for `budgetMs`. */
  listResumableRefreshes<R = Record<string, unknown>>(hostId: string, budgetMs: number): Promise<R[]>;
  writerReleaseStore(): Promise<import('../engine-sql/writer-release.ts').WriterReleaseStore>;
  groupPublishStore(): Promise<import('../engine-sql/group-publish-store.ts').GroupPublishStore>;
  listWriteRequestsByRequestIds(requestIds: readonly string[]): Promise<WriteRequest[]>;
  listWriteRequestRows(principalKind: string, principalId: string, sourceId: string, filter: WriteRequestListFilter): Promise<WriteRequest[]>;
  insertWriteRequestGroup(group: WriteRequestGroupInsert): Promise<WriteRequest[]>;
  cancelWriteRow(cancel: WriteCancellation): Promise<WriteCancelResult | null>;
  persistenceUpkeepStore(): Promise<import('../engine-sql/persistence-upkeep.ts').PersistenceUpkeepStore>;
  readWriteRequestProgress(id: string, opts?: { signal?: AbortSignal }): Promise<WriteRequestProgress | null>;
  /** The number of saved versions of a page. */
  countPageVersionRows(pageId: number): Promise<number>;
  countOutstandingBySource(principalKind: string, principalId: string): Promise<OutstandingBySource[]>;
  listTopologyRecoveries(hostId: string, after: string | null, limit: number): Promise<TopologyChange[]>;
  readTopologyChange(principalId: string, requestId: string): Promise<TopologyChange | null>;
  listLocalWriters(opts: { before: string | null; limit: number }): Promise<LocalWriterListRow[]>;
  revokeLocalWriterRow(id: string): Promise<boolean>;
  /** Replace a local writer on the caller's transaction: lock the old row, insert the next one, revoke the old one. False, nothing written, when the old row holds another lane or credential. */
  rotateLocalWriterRow(rotation: LocalWriterRotation): Promise<boolean>;
  readGitHoldRecords<R = Record<string, unknown>>(opts?: GitHoldRecordsQuery): Promise<Array<{ record: R }>>;
  /** The held-file summary rows of unarchived sources' current incarnations with a held file, by source id; null reads every source. */
  readGitHoldRetryRequest(fingerprint: string): Promise<Array<{ paths?: unknown }> | null>;
  readGitHoldReportInputs(sourceId: string, fingerprint: string): Promise<GitHoldReportInputs>;
  lockGitHoldSummary(sourceId: string, incarnation: string): Promise<number>;
  adjustGitHoldSummary(sourceId: string, incarnation: string, delta: number, weights: GitHoldSummaryWeights): Promise<void>;
  readGitHoldRow<R = Record<string, unknown>>(sourceId: string, incarnation: string, path: string): Promise<R | null>;
  writeGitHoldRow(sourceId: string, incarnation: string, path: string, record: object): Promise<void>;
  replaceGitHoldRow(sourceId: string, incarnation: string, path: string, expected: object, next: object): Promise<boolean>;
  deleteGitHoldRow(sourceId: string, incarnation: string, path: string): Promise<void>;
  countGitHolds(sourceId: string, incarnation: string): Promise<number>;
  readGitHoldListingRows<R = Record<string, unknown>>(sourceIds: readonly string[], limit: number): Promise<Array<GitHoldListingRow<R>>>;
  readGitHoldCodeCountRows(sourceIds: readonly string[]): Promise<Array<{ source_id: string; code: string | null; n: number }>>;
  readGitImageHoldCountRows(sourceIds: readonly string[]): Promise<Array<{ source_id: string; images: number }>>;
  /** held-reads.ts readHeldCoverage: the held-file summary counters of each live source with holds (all sources when `sourceIds` is null), by source. */
  readHeldCoverageRows(sourceIds: readonly string[] | null): Promise<HeldCoverageRow[]>;
  readSyncConversionRows<C = Record<string, unknown>>(sourceIds: readonly string[]): Promise<Array<{ source_id: string; conversions: C[] | null }>>;
  recordSyncConversion(sourceId: string, incarnation: string, conversion: SyncConversion): Promise<void>;
  readSyncPassRow<V = Record<string, unknown>>(sourceId: string, incarnation: string): Promise<SyncPassRowRead<V> | null>;
  readLiveSyncPassRows<V = Record<string, unknown>>(sourceIds: readonly string[] | null): Promise<Array<SyncPassRowRead<V> & { source_id: string }>>;
  writeSyncPassRow(sourceId: string, incarnation: string, value: { lease_token?: unknown }, opts?: SyncPassRowWrite): Promise<boolean>;
  runSyncStatement<R = Record<string, unknown>>(name: import('../engine-sql/managed-sync-store.ts').SyncStatementName, params?: readonly unknown[], opts?: import('../engine-sql/managed-sync-store.ts').SyncStatementOptions): Promise<R[]>;
  topologyStore(): Promise<import('../engine-sql/topology-store.ts').TopologyStore>;
  gitDurabilityStore(): Promise<import('../engine-sql/git-durability.ts').GitDurabilityStore>;
  readWorktreeAdmission(key: WorktreeAdmissionKey, opts?: { lockRefresh?: boolean }): Promise<WorktreeAdmission>;
  completeSyncedRefresh(refreshId: string): Promise<boolean>;
  hasDeferralRoom(worktreeId: string, capability: string, liveMs: number): Promise<boolean>;
  readRefreshTiming(refreshId: string): Promise<RefreshTiming | null>;
  countHeldBehindImport(sourceId: string, principal: { kind: string; id: string } | null): Promise<{ count: number; bytes: number }>;
  listSourceCheckpointRecords<R>(op: string, sourceIds: readonly string[] | null): Promise<import('../engine-sql/fence-repair-records.ts').SourceCheckpointRecord<R>[]>;
  insertOpCheckpointIfAbsent(op: string, fingerprint: string, completedKeys: readonly unknown[]): Promise<boolean>;
  upsertFenceTrendRunRecord(op: string, fingerprint: string, record: unknown): Promise<void>;
  /** Lease this host's housekeeping turn if no live resident consumer blocks it. */
  claimHousekeepingTurn(claim: HousekeepingTurnClaim, opts?: { signal?: AbortSignal; direct?: boolean }): Promise<boolean>;
  /** Complete only a leased turn, leaving unrelated checkpoint records untouched. */
  completeHousekeepingTurn(turn: { op: string; hostId: string }, opts?: { direct?: boolean }): Promise<void>;
  // Write-journal statements (engine-sql/persistence-journal.ts): the text journal.ts, limits.ts and held-reads.ts sent through executeRaw.
  /** The journal limit config rows, then one row with a null key: the largest page stored in segments, or 'unindexed'. */
  readJournalLimitRows(): Promise<Array<{ key: string | null; value: string | null }>>;
  /** The current-incarnation hold rows (`record`, page `revision`) naming these page ids, in fingerprint order. */
  readHeldPageRows<R = Record<string, unknown>>(pageIds: string[]): Promise<Array<{ record: R; revision: string | null }>>;
  /** The holds naming a read's hit pages (`record`, page `revision`) in fingerprint order, then one row with how many held files could affect the read (stampHeldHits). */
  readHeldHitRows<R = Record<string, unknown>>(query: HeldHitQuery): Promise<Array<HeldHitRow<R>>>;
  /** The source's purge epoch as stored, which every fact purge bumps, or null for an unknown source (SQL in engine-sql/sync-reason-reads.ts). */
  readSourcePurgeEpoch(sourceId: string): Promise<string | number | null>;
  /** The request a principal admitted under `requestId` (a uuid), or null. */
  readWriteRequest(principalKind: string, principalId: string, requestId: string): Promise<WriteRequest | null>;
  /** The requests a principal admitted under any of `requestIds` (uuids), in no order (a grouped admission's replays). */
  readWriteRequestsByRequestIds(principalKind: string, principalId: string, requestIds: readonly string[]): Promise<WriteRequest[]>;
  /** The request with journal id `id`, or null; `signal` cancels the read. */
  readWriteRequestById(id: string, opts?: { signal?: AbortSignal }): Promise<WriteRequest | null>;
  /** The live grant row of the OAuth client that owns a write, or null; `lock` holds it FOR SHARE so a revocation waits. */
  readOAuthClientWriteGrant(clientId: string, opts?: { lock?: boolean }): Promise<OAuthClientWriteGrant | null>;
  /** The live grant row of the legacy token that owns a write (the token grant columns this brain has, and revoked_at), or null; `lock` as above. */
  readAccessTokenWriteGrant(tokenId: string, opts?: { lock?: boolean }): Promise<AccessTokenWriteGrant | null>;
  /** Holds the OAuth client or legacy token row FOR SHARE for the caller's transaction (a missing row locks nothing). */
  shareLockWriteCredential(kind: 'oauth_client' | 'legacy_token', id: string): Promise<void>;
  /** The existing counter rows of `keys` in key byte order, without a lock (a missing key has no row). */
  readCounterRows(keys: readonly string[]): Promise<CounterRow[]>;
  /** The brain's first request id and a sample of the latest 1,000 admissions (one principal's, or the brain's): count, age of the oldest, mean reservation, mean compacted size. `{ sample: false }` reads only the first request id. */
  readAdmissionRate(principal: { kind: string; id: string } | null, opts?: { sample?: boolean }): Promise<AdmissionRate>;
  /** Creates the missing counter rows and locks them all FOR UPDATE in key order; returns the locked rows. */
  lockPersistenceCounters(keys: readonly string[]): Promise<CounterRow[]>;
  /** Adds `delta` to counter row `key`'s columns (an absent column adds 0); a sum below zero refuses (engine-sql/writer-release.ts). */
  addPersistenceCounters(key: string, delta: Partial<Record<CounterColumn, number>>): Promise<void>;
  /** Inserts an admitted request and charges its (already locked) counters; returns the stored row. */
  insertWriteRequest(row: WriteRequestInsert): Promise<WriteRequest>;
  /** The owner host's checkout path of worktree `worktreeId` (its host binding's `local_path`), or null without an owner or a binding. */
  readOwnerHostBinding(worktreeId: string): Promise<string | null>;
  /** Stamps a claim (running, token, lease, first phase) on request `id`; null when the refresh barrier refused it. */
  stampWriteClaim(id: string, token: string, leaseMs: number, phaseJson: string): Promise<ClaimedWriteRow | null>;
  /** Request `id` locked FOR UPDATE until the transaction ends, or null. */
  lockWriteRequest(id: string): Promise<WriteRequest | null>;
  /** Whether worktree `worktreeId` holds a recovery on a request other than `excludeId` or on an effect (coordinator.ts publishMutation's recheck before it publishes). */
  worktreeRecoveryBlocked(worktreeId: string, excludeId: string): Promise<boolean>;
  /** Locks source `sourceId` FOR UPDATE until the transaction ends (a source-exclusive publication); a store that runs one write transaction at a time takes no lock. */
  lockPublicationSource(sourceId: string): Promise<void>;
  /** Request `id` locked FOR UPDATE until the transaction ends, or null (the row a publication checks before it writes). */
  lockWriteRequestForPublication(id: string): Promise<WriteRequest | null>;
  /** Marks request `id` publication_started and returns the stamped row, or null for an unknown id (a recovery's publication). */
  startWriteRequestPublication(id: string): Promise<WriteRequest | null>;
  /** Records a request's terminal state and releases its counters; null when the result exceeds its reservation. */
  completeWriteRow(completion: WriteCompletion): Promise<CompletedWriteRow | null>;
  /** The requests with these ids, locked FOR UPDATE until the transaction ends, in id order (a purge's cancel of the writes holding a staging). */
  lockWriteRequestsById(ids: readonly string[]): Promise<WriteRequest[]>;
  /** Drops a terminal request's intent that carried purged content and shrinks its reservation (journal.ts finishTerminal); null for an unknown id. */
  compactTerminalIntent(compaction: TerminalIntentCompaction): Promise<WriteRequest | null>;
  /** Inserts a publication's effects in queue order (a gated one only while auto-linking is on); returns the kinds inserted. */
  insertPublicationEffects(spec: PublicationEffectsSpec): Promise<string[]>;
  // Write-claim statements (engine-sql/persistence-claims.ts): the text journal.ts, authority.ts and consumer.ts sent through executeRaw.
  /** A source's incarnation and archive flag, or null; `lock` reads it FOR SHARE (`'update'`: FOR UPDATE) until the transaction ends. */
  readSourceMembership(sourceId: string, opts?: { lock?: boolean | 'update' }): Promise<SourceMembership | null>;
  /** `[{ request_id }]` for the first of `requestIds` a topology change of local writer `principalId` used, or []. */
  findTopologyChanges(principalId: string, requestIds: string[]): Promise<Array<{ request_id: string }>>;
  /** Extends a claim's lease (and records its phase); true while the request is running under the token. Postgres sends it on the direct pool. */
  renewWriteClaim(renewal: ClaimRenewal, opts?: { signal?: AbortSignal }): Promise<boolean>;
  /** Returns a claim that never began to publish to queued under its token; `direct` sends it on the Postgres direct pool. */
  releaseUnpublishedClaim(release: ClaimRelease, opts?: { direct?: boolean }): Promise<void>;
  /** The capacity forecast's reads: counters, per-day principal and topology rows, history, reclaimable bytes and the table size. */
  readCapacityForecastInputs(opts?: { light?: boolean }): Promise<CapacityForecastInputs>;
  /** Deletes the job when it is still queued at `job.revision` (the page sealed at that revision). */
  deleteProjectionJob(job: ProjectionJobRef): Promise<void>;
  /**
   * The effects of journal request `requestId` as its receipt reads them (state, error code, outcome, whether a recovery
   * is open), in kind order, or only its Git effect when `kind` is `'git'`. `public` preserves the public helper's uncollated SQL ordering. A non-uuid request id refuses.
   */
  readLinkEffectStates(requestIds: readonly string[]): Promise<import('../engine-sql/persistence-effect-scans.ts').LinkEffectState[]>;
  readRequestEffects(requestId: string, kind?: 'git' | 'public'): Promise<RequestEffectState[]>;
  // A parked-effect retry's reads (engine-sql/effect-retry.ts). Non-uuid ids refuse, as `::uuid` does.
  /** Request row `id` of the source, or null. */
  readSourceRequestById(sourceId: string, id: string): Promise<import('../persistence/model.ts').WriteRequest | null>;
  /** At most two request rows of the source admitted under client request id `requestId` (two: the id is ambiguous). */
  listSourceRequestsByRequestId(sourceId: string, requestId: string): Promise<import('../persistence/model.ts').WriteRequest[]>;
  /** The effects of request row `requestRowId` a retry tracks, in kind order (engine-sql/effect-retry.ts RETRY_TRACKED_EFFECTS_SQL). */
  listRetryTrackedEffects(requestRowId: string, parkedOnly: boolean, failedCodes: readonly string[]): Promise<import('../persistence/effect-model.ts').PersistenceEffect[]>;
  /** Effect row `id`, row-locked for the caller's transaction, or null. */
  lockEffectRow(id: string | number): Promise<import('../persistence/effect-model.ts').PersistenceEffect | null>;
  /**
   * Extends an effect claim's lease by 2 minutes; true while it is running under the token with no recovery. `direct`
   * runs it on the Postgres direct lane (`executeRawDirect`), outside any pooled transaction.
   */
  renewEffectClaim(claim: EffectClaimRef, opts?: { direct?: boolean }): Promise<boolean>;
  /** Finishes a claimed effect (no recovery) with `outcomeJson`: committed, or failed `targets_parked` when it parked targets. */
  completeEffectRow(claim: EffectClaimRef & { outcomeJson: string }): Promise<void>;
  /** Fails a claimed effect (no recovery) with error code `reason`. */
  failEffectRow(claim: EffectClaimRef & { reason: string }): Promise<void>;
  /**
   * The effect guard's locks (`guardEffectSource`): share-locks the brain row, then the effect's worktree row, and
   * returns that worktree's owner and state; null without a worktree id or when the worktree row is gone.
   */
  lockEffectGuard(worktreeId: string | null): Promise<EffectWorktreeOwner | null>;
  /** Starts the current transaction as one snapshot (`REPEATABLE READ`, and `READ ONLY` with `readOnly`); call it first. */
  beginSnapshotRead(opts?: { readOnly?: boolean }): Promise<void>;

  /**
   * Establishes a coordinated write's context on the current transaction in one statement (persistence/context.ts
   * `withCoordinatedWrite`): source scope, actor (an enclosing actor is kept), trust (nests as min(outer, inner)) and the
   * git protocol. Sets nothing when the persistence identity row is missing (`brainId` null). `previous` holds the values
   * it replaced, '' where unset, in engine-sql/transaction-settings.ts WRITE_CONTEXT_SETTINGS order.
   */
  setWriteContext(input: WriteContextInput): Promise<WriteContextResult>;
  /** Every writer the segmented-storage gate saw in the last `days` (requests, ingest log, consumers), grouped with its mark, newest first. */
  readSegmentedGateEvidence(days: number): Promise<SegmentedGateEvidenceRow[]>;

  // The reads of `gbrain sources writer status` (engine-sql/writer-status.ts, engine-sql/doctor-persistence.ts,
  // engine-sql/writer-versions.ts). Each statement is the text its caller always sent, byte for byte.
  /**
   * The writer diagnostics row sets: worktrees, counters, blockers (a running claim not updated since `abandonedCutoff`
   * reads abandoned), the outstanding queue, the unsettled effects (with their Git effects that hold a head pin), the
   * recorded failures other than `excludedOrigins`, and the outstanding or recovering `fast_import_head` requests.
   */
  readWriterDiagnosticRows(abandonedCutoff: string | null, excludedOrigins: readonly string[]): Promise<WriterDiagnosticRows>;
  /** The source bindings (one source, or all) with `hostId`'s root and Git durability, and the stopped retire requests. */
  readWriterStatusRows(hostId: string | null, sourceId: string | null): Promise<WriterStatusRows>;
  /** The active sources (one, or all) the onboarding preflight reads, by id. */
  listOnboardingSources(sourceId: string | null): Promise<OnboardingSourceRow[]>;
  /** Effects that keep the brain from quiescing (queued or running unless `recoveringOnly`, or recovering), by id; at most `limit`. */
  listBlockingEffectRows(sourceId: string | null, limit: number, recoveringOnly: boolean): Promise<BlockingEffectRow[]>;
  /** The active worktree refreshes (of the source's worktree, or all), oldest first, with each worktree's owner and deferred writes. */
  listActiveWorktreeRefreshRows(sourceId: string | null): Promise<ActiveWorktreeRefreshRow[]>;
  /** Queued writer_busy effects per source (of `sourceIds`, or all): how many waited longer than `stallMs`, since when, and the most retries. */
  listStalledCatchupRows(sourceIds: string[] | null, stallMs: number): Promise<StalledCatchupRow[]>;
  /** Parked Git targets per source (of `sourceIds`, or all), error code and former binding. */
  listParkedGroupRows(sourceIds: string[] | null): Promise<ParkedGroupRow[]>;
  /** The latest admitter and consumer version per host and principal across all retained requests, newest first; at most `limit`. */
  listWriterVersions(limit: number): Promise<WriterVersionRow[]>;

  // The connect gate's persistence reads (engine-sql/connect-gate.ts): table probes, managed roots, graduation, retired epochs.
  /** Whether persistence table `table` exists (a brain before the persistence migrations has none). */
  hasPersistenceTable(table: PersistenceTable): Promise<boolean>;
  /** The managed roots host `hostId` binds, plus every source with a local path, in one snapshot. */
  listManagedRootBindings(hostId: string, opts?: { signal?: AbortSignal }): Promise<ManagedRootBindingRow[]>;
}
