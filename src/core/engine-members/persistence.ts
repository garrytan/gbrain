/**
 * The persistence statements of BrainEngine: the write journal, sync holds, claims, housekeeping, effect worker and connect gate.
 * Declarations moved verbatim out of engine.ts; `BrainEngine` extends this interface, so the member set is unchanged.
 */
import type { AccessTokenWriteGrant, AdmissionRate, ClaimedWriteRow, CompletedWriteRow, CounterRow, OAuthClientWriteGrant, OutstandingBySource, PublicationEffectsSpec, WithdrawalEffectsSpec, WriteCancelResult, WriteCancellation, WriteCompletion, WriteRequestInsert, WriteRequestListFilter, WriteRequestProgress } from '../engine-sql/persistence-journal.ts';
import type { CapacityForecastInputs, HousekeepingTurnClaim, ProjectionJobRef, ReceiptBudget } from '../engine-sql/persistence-housekeeping.ts';
import type { ClaimExpiry, ClaimHeadSpec, ClaimRelease, ClaimRenewal, LaneHeadSpec, LaneHeadStamp, TransientCharge, ConsumerRowRead, SourceMembership, TopologyChange, TopologyChangeInsert } from '../engine-sql/persistence-claims.ts';
import type { GitDurabilityStore } from '../engine-sql/git-durability.ts';
import type { TopologyStore } from '../engine-sql/topology-store.ts';
import type { GroupPublishStore } from '../engine-sql/group-publish-store.ts';
import type { SyncStatementName, SyncStatementOptions } from '../engine-sql/managed-sync-store.ts';
import type { EffectClaim, EffectClaimRef, EffectWorktreeOwner } from '../engine-sql/persistence-effect-worker.ts';
import type { FenceHoldRow } from '../engine-sql/fence-holds.ts';
import type { GenerationRowKey, LiveGenerationRow } from '../engine-sql/derived-generations.ts';
import type { GenerationRepairFilter, HeldGenerationListRow } from '../engine-sql/generation-repair.ts';
import type { GitHoldRecordsQuery, GitHoldReportInputs } from '../engine-sql/sync-hold-reads.ts';
import type { GitHoldSummaryWeights, SyncConversion, SyncPassRowRead, SyncPassRowWrite } from '../engine-sql/sync-hold-store.ts';
import type { IdleProbeRow, IdleProbeSpec } from '../engine-sql/persistence-idle-probe.ts';
import type { LedgerSource } from '../engine-sql/belief.ts';
import type { OverdueHoldKind } from '../engine-sql/persistence-owner-scans.ts';
import type { PersistenceUpkeepStore } from '../engine-sql/persistence-upkeep.ts';
import type { ReservedConnection } from '../engine.ts';
import type { SourceCheckoutRoot, UnembeddedPageSummary, WriteWatermarkRow } from '../engine-sql/applied-watermark-reads.ts';
import type { WriteContextInput, WriteContextResult } from '../engine-sql/transaction-settings.ts';
import type { WriteRequest } from '../persistence/model.ts';
import type { CounterColumn } from '../engine-sql/writer-release.ts';
import type { GitHoldListingRow } from '../engine-sql/sync-hold-store.ts';
import type { RefreshTiming, WorktreeAdmission, WorktreeAdmissionKey } from '../engine-sql/persistence-admission.ts';
import type { TerminalIntentCompaction, WriteRequestGroupInsert } from '../engine-sql/persistence-journal.ts';
import type { IncompleteSyncReceiptRow, IncompleteSyncReceiptSpec, OpenPassWorkSpec } from '../engine-sql/checkpoint-validation.ts';
import type { RequestEffectState } from '../engine-sql/persistence-effect-scans.ts';
import type { ManagedRootBindingRow, PersistenceTable } from '../engine-sql/connect-gate.ts';
import type { SegmentedGateEvidenceRow } from '../engine-sql/writer-versions.ts';

export interface PersistenceMembers {
  // Write-journal statements (engine-sql/persistence-journal.ts): the text journal.ts, limits.ts and held-reads.ts sent through executeRaw.
  /** The journal limit config rows, then one row with a null key: the largest page stored in segments, or 'unindexed'. */
  readJournalLimitRows(): Promise<Array<{ key: string | null; value: string | null }>>;
  /** The held fence results of `kinds` in `sourceIds` (one owner with `ownerKey`), oldest first (`listFenceHolds`, engine-sql/fence-holds.ts). */
  listFenceHoldRows(sourceIds: readonly string[], kinds: readonly string[], ownerKey?: string): Promise<FenceHoldRow[]>;
  lockGenerationKey(lockKey: string): Promise<void>;
  /** The generation ledger statements of generations/publish.ts (engine-sql/derived-generations.ts): the live generation with its items, a new generation's activation, and a held result. */
  readLiveGenerationRow(key: GenerationRowKey): Promise<LiveGenerationRow | null>;
  /** The git sync hold records of each source's current incarnation, by source then fingerprint (SQL in engine-sql/sync-hold-reads.ts). */
  readGitHoldRecords<R = Record<string, unknown>>(opts?: GitHoldRecordsQuery): Promise<Array<{ record: R }>>;
  /** The pending `sources retry-held` request's keys for one source incarnation's fingerprint, or null (SQL in engine-sql/sync-hold-reads.ts). */
  readGitHoldRetryRequest(fingerprint: string): Promise<Array<{ paths?: unknown }> | null>;
  /** A sync hold report's summary counters (null when none) and the source's `mirror_read_only` text (SQL in engine-sql/sync-hold-reads.ts). */
  readGitHoldReportInputs(sourceId: string, fingerprint: string): Promise<GitHoldReportInputs>;
  /** The source's purge epoch as stored, which every fact purge bumps, or null for an unknown source (SQL in engine-sql/sync-reason-reads.ts). */
  readSourcePurgeEpoch(sourceId: string): Promise<string | number | null>;
  // The git sync hold store (SQL in engine-sql/sync-hold-store.ts); sync-holds.ts keeps the hold semantics.
  /** Creates the source incarnation's hold summary row when missing, else touches it (Postgres: locks it); returns its count. */
  lockGitHoldSummary(sourceId: string, incarnation: string): Promise<number>;
  /** Adds `delta` to the hold summary's count and each weight to its counter, none below zero; no summary row, no write. */
  adjustGitHoldSummary(sourceId: string, incarnation: string, delta: number, weights: GitHoldSummaryWeights): Promise<void>;
  /** The hold record at `path` of the source incarnation as stored, or null. */
  readGitHoldRow<R = Record<string, unknown>>(sourceId: string, incarnation: string, path: string): Promise<R | null>;
  /** Stores `record` as the hold at `path`, replacing any. */
  writeGitHoldRow(sourceId: string, incarnation: string, path: string, record: object): Promise<void>;
  /** Replaces the hold at `path` with `next` only while it is still `expected` (JSON equality); true when it landed. */
  replaceGitHoldRow(sourceId: string, incarnation: string, path: string, expected: object, next: object): Promise<boolean>;
  /** Deletes the hold at `path`; no hold, no change. */
  deleteGitHoldRow(sourceId: string, incarnation: string, path: string): Promise<void>;
  /** The source incarnation's outstanding holds (its summary's count), 0 without a summary. */
  countGitHolds(sourceId: string, incarnation: string): Promise<number>;
  /** Each listed source with outstanding holds and its first `limit` current-incarnation hold records by fingerprint (a null record when none is listed), by source then fingerprint. */
  readGitHoldListingRows<R = Record<string, unknown>>(sourceIds: readonly string[], limit: number): Promise<Array<GitHoldListingRow<R>>>;
  /** Each listed source's current-incarnation holds counted per code, in no set order. */
  readGitHoldCodeCountRows(sourceIds: readonly string[]): Promise<Array<{ source_id: string; code: string | null; n: number }>>;
  /** Each listed source whose hold summary counts unsupported-image holds, with that count, in no set order. */
  readGitImageHoldCountRows(sourceIds: readonly string[]): Promise<Array<{ source_id: string; images: number }>>;
  /** The stored conversion log of each listed source's current incarnation, in no set order. */
  readSyncConversionRows<C = Record<string, unknown>>(sourceIds: readonly string[]): Promise<Array<{ source_id: string; conversions: C[] | null }>>;
  /** Puts the conversion first in the source incarnation's log, keeping the newest SYNC_CONVERSION_KEEP (SQL in engine-sql/sync-hold-store.ts). */
  recordSyncConversion(sourceId: string, incarnation: string, conversion: SyncConversion): Promise<void>;
  /** The managed sync pass row of one source incarnation, or null (SQL in engine-sql/sync-hold-store.ts). */
  readSyncPassRow<V = Record<string, unknown>>(sourceId: string, incarnation: string): Promise<SyncPassRowRead<V> | null>;
  /** The managed sync pass rows of the sources' live incarnations (null: every source), in no set order. */
  readLiveSyncPassRows<V = Record<string, unknown>>(sourceIds: readonly string[] | null): Promise<Array<SyncPassRowRead<V> & { source_id: string }>>;
  /** Writes the managed sync pass row under its lease fence; false when it did not land (persistence/sync-pass-row.ts writePassRow). */
  writeSyncPassRow(sourceId: string, incarnation: string, value: { lease_token?: unknown }, opts?: SyncPassRowWrite): Promise<boolean>;
  /** A source's sync point and pending write requests, for the applied watermark (SQL in engine-sql/applied-watermark-reads.ts). */
  readWriteWatermarkRow(sourceId: string): Promise<WriteWatermarkRow>;
  /** A source's incarnation and its checkout on host `hostId` (else the source's path); null when absent. */
  readSourceCheckoutRoot(sourceId: string, hostId: string | null): Promise<SourceCheckoutRoot | null>;
  /** The source's pages still waiting for an embedding in `column`: count, oldest edit, budget-held count. */
  readUnembeddedPageSummary(sourceId: string, column: string): Promise<UnembeddedPageSummary>;
  /** The consolidation ledger statements of generations/adapters/fact-rows.ts: whether a key's live row is a restore, and the clear of one entity's `tie` holds (`ownerPrefix` is compared over its JavaScript length). */
  readGenerationRestored(key: GenerationRowKey): Promise<boolean>;
  clearTieHeldGenerationRows(sourceId: string, kind: string, ownerPrefix: string): Promise<void>;
  listHeldGenerationRows(sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter): Promise<HeldGenerationListRow[]>;
  /** The request a principal admitted under `requestId` (a uuid), or null. */
  readWriteRequest(principalKind: string, principalId: string, requestId: string): Promise<WriteRequest | null>;
  /** The requests a principal admitted under any of `requestIds` (uuids), in no order (a grouped admission's replays). */
  readWriteRequestsByRequestIds(principalKind: string, principalId: string, requestIds: readonly string[]): Promise<WriteRequest[]>;
  /** The request with journal id `id`, or null; `signal` cancels the read. */
  readWriteRequestById(id: string, opts?: { signal?: AbortSignal }): Promise<WriteRequest | null>;
  /** The requests admitted under any of the client request ids `requestIds` (uuids), any principal. */
  listWriteRequestsByRequestIds(requestIds: readonly string[]): Promise<WriteRequest[]>;
  /** A principal's requests in one live source, newest sequence first, through the cursor and fences (list_write_requests). */
  listWriteRequestRows(principalKind: string, principalId: string, sourceId: string, filter: WriteRequestListFilter): Promise<WriteRequest[]>;
  /** The progress columns of request `id` (state, error, outcome, deferral), or null; `signal` cancels the read. */
  readWriteRequestProgress(id: string, opts?: { signal?: AbortSignal }): Promise<WriteRequestProgress | null>;
  /** The sources holding outstanding (queued, deferred, running, recovering) requests of one principal, as `{ source_id, n }`: the most first, a tie in byte order of the source id. */
  countOutstandingBySource(principalKind: string, principalId: string): Promise<OutstandingBySource[]>;
  /** Inside the admission transaction: the managed worktree row (share-locked), its active refresh (locked with `lockRefresh`) and whether the source binding holds (engine-sql/persistence-admission.ts). */
  readWorktreeAdmission(key: WorktreeAdmissionKey, opts?: { lockRefresh?: boolean }): Promise<WorktreeAdmission>;
  /** Completes a `syncing` refresh whose member sources all reached its target head; true when it did. */
  completeSyncedRefresh(refreshId: string): Promise<boolean>;
  /** Whether every consumer renewed within `liveMs` on the worktree's owner host advertises `capability`. */
  hasDeferralRoom(worktreeId: string, capability: string, liveMs: number): Promise<boolean>;
  /** How long refresh `refreshId` has run and its worktree's typical refresh duration, or null when it does not exist. */
  readRefreshTiming(refreshId: string): Promise<RefreshTiming | null>;
  /** The deferred writes (of one principal, or all) held behind a source's managed sync, and their intent bytes. */
  countHeldBehindImport(sourceId: string, principal: { kind: string; id: string } | null): Promise<{ count: number; bytes: number }>;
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
  /** Inserts a grouped admission's page requests in item order and charges their (already locked) counters; returns the stored rows. */
  insertWriteRequestGroup(group: WriteRequestGroupInsert): Promise<WriteRequest[]>;
  /** The owner host's checkout path of worktree `worktreeId` (its host binding's `local_path`), or null without an owner or a binding. */
  readOwnerHostBinding(worktreeId: string): Promise<string | null>;
  /** Stamps a claim (running, token, lease, first phase) on request `id`; null when the refresh barrier refused it. */
  stampWriteClaim(id: string, token: string, leaseMs: number, phaseJson: string): Promise<ClaimedWriteRow | null>;
  /**
   * The lane head the next `claimNextLaneHead` takes (engine-sql/persistence-claims.ts `laneHeadText`), locked until the
   * transaction ends, or null.
   */
  selectClaimableLaneHead<R = Record<string, unknown>>(spec: LaneHeadSpec): Promise<R | null>;
  /** Stamps a lane head claim (running, token, lease, first phase); the claimed row with `seen_sequence`, or null for an unknown id. */
  stampLaneHeadClaim<R = Record<string, unknown>>(stamp: LaneHeadStamp): Promise<R | null>;
  /** Claims again a queued request this owner pass released itself, never before its backoff; null when it is not claimable now (`reclaimReleasedWrite`). */
  reclaimReleasedWrite<R = Record<string, unknown>>(stamp: LaneHeadStamp): Promise<R | null>;
  /** Counts one transient interruption on a claim still held under its token and schedules its next claim; the new count, or null when the claim is gone (`chargeTransientInterruption`). */
  chargeTransientInterruption(charge: TransientCharge): Promise<{ transient_interruptions: number } | null>;
  /** Request `id` locked FOR UPDATE until the transaction ends, or null. */
  lockWriteRequest(id: string): Promise<WriteRequest | null>;
  /** Records a request's terminal state and releases its counters; null when the result exceeds its reservation. */
  completeWriteRow(completion: WriteCompletion): Promise<CompletedWriteRow | null>;
  /** The requests with these ids, locked FOR UPDATE until the transaction ends, in id order (a purge's cancel of the writes holding a staging). */
  lockWriteRequestsById(ids: readonly string[]): Promise<WriteRequest[]>;
  /** Drops a terminal request's intent that carried purged content and shrinks its reservation (journal.ts finishTerminal); null for an unknown id. */
  compactTerminalIntent(compaction: TerminalIntentCompaction): Promise<WriteRequest | null>;
  /** Cancels a request still queued as the caller read it, in one step: lock, check, complete, release its counters; null when it does not exist. */
  cancelWriteRow(cancel: WriteCancellation): Promise<WriteCancelResult | null>;
  /** Inserts a publication's effects in queue order (a gated one only while auto-linking is on); returns the kinds inserted. */
  insertPublicationEffects(spec: PublicationEffectsSpec): Promise<string[]>;
  /** The write journal's upkeep statements: receipt compaction and the effect claim upkeep (engine-sql/persistence-upkeep.ts). */
  persistenceUpkeepStore(): Promise<PersistenceUpkeepStore>;
  /** Queues a managed-request withdrawal's three effects for its source; an unknown source queues none, a kind already queued is kept. */
  insertWithdrawalEffects(spec: WithdrawalEffectsSpec): Promise<void>;
  /** `gbrain repair segmented-mirror`: queues a re-mirror's `withdrawal-mirror` and `git` effects for request row `requestId` (engine-sql/segmented-mirror-effects.ts); run it in the re-mirror's write transaction. */
  insertRemirrorEffects(requestId: string, sourceId: string, data: Record<string, unknown>): Promise<void>;
  /** `gbrain repair segmented-mirror`: the effects of request row `requestId` the apply waits on, in kind order. */
  readRemirrorEffects(requestId: string): Promise<import('../engine-sql/segmented-mirror-effects.ts').RemirrorEffectState[]>;
  /** The first record of each `op` checkpoint naming one of `sourceIds` as `source_id` (all when null), in fingerprint byte order (engine-sql/fence-repair-records.ts). */
  listSourceCheckpointRecords<R>(op: string, sourceIds: readonly string[] | null): Promise<import('../engine-sql/fence-repair-records.ts').SourceCheckpointRecord<R>[]>;
  /** Stores the checkpoint parent when none exists; true when this call stored it (the fence repair attempt store's claim). */
  insertOpCheckpointIfAbsent(op: string, fingerprint: string, completedKeys: readonly unknown[]): Promise<boolean>;
  /** Stores the sync run's fence trend row, or rewrites it keeping the `day` of its first write (the sync run's total counts once). */
  upsertFenceTrendRunRecord(op: string, fingerprint: string, record: unknown): Promise<void>;
  // Write-claim statements (engine-sql/persistence-claims.ts): the text journal.ts, authority.ts and consumer.ts sent through executeRaw.
  /** A source's incarnation and archive flag, or null; `lock` reads it FOR SHARE (`'update'`: FOR UPDATE) until the transaction ends. */
  readSourceMembership(sourceId: string, opts?: { lock?: boolean | 'update' }): Promise<SourceMembership | null>;
  /** `[{ request_id }]` for the first of `requestIds` a topology change of local writer `principalId` used, or []. */
  findTopologyChanges(principalId: string, requestIds: string[]): Promise<Array<{ request_id: string }>>;
  /** The digest a topology change with this request id recorded for this source, or null (the `sources add` replay). */
  readTopologyChangeDigest(requestId: string, sourceId: string): Promise<string | null>;
  /** The topology changes with a recovery whose worktree host `hostId` owns, after change id `after`, in id order, at most `limit`. */
  listTopologyRecoveries(hostId: string, after: string | null, limit: number): Promise<TopologyChange[]>;
  readTopologyChange(principalId: string, requestId: string): Promise<TopologyChange | null>;
  insertTopologyChange(row: TopologyChangeInsert): Promise<TopologyChange>;
  /** Extends a claim's lease (and records its phase); true while the request is running under the token. Postgres sends it on the direct pool. */
  renewWriteClaim(renewal: ClaimRenewal, opts?: { signal?: AbortSignal }): Promise<boolean>;
  /** Returns a claim that never began to publish to queued under its token; `direct` sends it on the Postgres direct pool. */
  releaseUnpublishedClaim(release: ClaimRelease, opts?: { direct?: boolean }): Promise<void>;
  /** Returns expired claims and claims of dead owners to queued, at most 100; `direct` sends it on the Postgres direct pool. */
  expireStaleWriteClaims(expiry: ClaimExpiry, opts?: { signal?: AbortSignal; direct?: boolean }): Promise<void>;
  /** Whether a claim would find a row now; `priority` overrides the foreground-priority config row when set. */
  hasClaimableWrite(hostId: string, excludeRoots: string[], opts?: { priority?: boolean | null; signal?: AbortSignal }): Promise<boolean>;
  /** The request id of a receipt that blocks a managed sync run's checkpoint on a worktree, or null (engine-sql/checkpoint-validation.ts); the 57014 timeout stays with the caller. */
  readIncompleteSyncReceipt(spec: IncompleteSyncReceiptSpec): Promise<string | null>;
  /** The request id of the work that blocks a pass stamp on a worktree (a recovery row, or another open managed-sync request), or null. */
  readOpenPassWork(spec: OpenPassWorkSpec): Promise<string | null>;
  /** Every receipt (up to 20, in sequence order) that would block the run's checkpoint now, with what `sync status` shows. */
  readIncompleteSyncReceiptRows(spec: IncompleteSyncReceiptSpec): Promise<IncompleteSyncReceiptRow[]>;
  /** The request a FIFO claim takes next, locked FOR UPDATE SKIP LOCKED until the transaction ends, or null (journal.ts `claimNextWrite`). */
  selectClaimableWrite<R = Record<string, unknown>>(spec: ClaimHeadSpec): Promise<R | null>;
  /** Consumer rows (persistence/consumer-heartbeat.ts): the host's rows oldest first, and its live full rows other than the caller's. `direct`: the Postgres direct pool. */
  listHostConsumerRows(hostId: string, opts?: { signal?: AbortSignal; direct?: boolean }): Promise<ConsumerRowRead[]>;
  stampWorktreeHeartbeats(hostId: string, opts?: { signal?: AbortSignal }): Promise<void>;
  // Housekeeping statements (engine-sql/persistence-housekeeping.ts): the text housekeeping-turn.ts, compaction-pass.ts, journal.ts,
  // receipt-true-up.ts, capacity-forecast.ts and the projection queue readers sent through executeRaw after a write.
  /** Leases this host's housekeeping turn; true when it was free. `direct` sends it on the Postgres direct pool. */
  claimHousekeepingTurn(claim: HousekeepingTurnClaim, opts?: { signal?: AbortSignal; direct?: boolean }): Promise<boolean>;
  /** Marks this host's leased housekeeping turn finished. `direct` sends it on the Postgres direct pool. */
  completeHousekeepingTurn(turn: { op: string; hostId: string }, opts?: { direct?: boolean }): Promise<void>;
  /** The explicit receipt retention (null when unset), the brain's reserved terminal bytes and now minus `floorDays`, as text. */
  readReceiptBudget(retentionKey: string, floorDays: number): Promise<ReceiptBudget>;
  /** Up to 100 compactable receipts completed over `retentionDays` ago, oldest first, without unresolved caller refusals or open-sync rows. */
  listCompactableReceipts<R = Record<string, unknown>>(retentionDays: number): Promise<R[]>;
  /** The capacity forecast's reads: counters, per-day principal and topology rows, history, reclaimable bytes and the table size. */
  readCapacityForecastInputs(opts?: { light?: boolean }): Promise<CapacityForecastInputs>;
  /** Deletes the job when it is still queued at `job.revision` (the page sealed at that revision). */
  deleteProjectionJob(job: ProjectionJobRef): Promise<void>;
  /**
   * The effects of journal request `requestId` as its receipt reads them (state, error code, outcome, whether a recovery
   * is open), in kind order, or only its Git effect when `kind` is `'git'`. A non-uuid request id refuses.
   */
  readRequestEffects(requestId: string, kind?: 'git'): Promise<RequestEffectState[]>;

  // Owner scans (engine-sql/persistence-owner-scans.ts): the reads the write owner's housekeeping sent through executeRaw.
  /**
   * Up to 100 deferred writes on worktrees `hostId` owns whose `hold` (a refresh barrier, or an import that has not
   * landed) is past the wait limit `maxWaitMs`, in sequence order (`expireDeferredWrites`). A non-uuid host id refuses.
   */
  listOverdueHeldWrites<R = Record<string, unknown>>(hostId: string, maxWaitMs: number, hold: OverdueHoldKind, opts?: { signal?: AbortSignal }): Promise<R[]>;
  /**
   * The oldest recovering write of each worktree `hostId` owns that is not in `excluded`, at most 16 (the consumer's
   * recovery scan). `direct` takes the Postgres direct lane (the consumer passes `consumerOnDirectLane`). A non-uuid
   * host id refuses.
   */
  listOwnerRecoveryHeads<R = Record<string, unknown>>(hostId: string, excluded: readonly string[], opts?: { signal?: AbortSignal; direct?: boolean }): Promise<R[]>;
  /** The last commit of each named source that exists (null before its first sync), in source id order (the refresh resume's lag check). */
  listSourceLastCommits(sourceIds: readonly string[]): Promise<{ last_commit: string | null }[]>;

  // Effect worker (engine-sql/persistence-effect-worker.ts): the claim stamp and the statements that settle a claim,
  // which effect-journal.ts sent through executeRaw. Each settle statement matches only effect `id` still claimed under
  // `token` (a null token matches none), so a claim that moved changes nothing.
  /** Claims effect `id` under `token` (running, a 2-minute lease, one more attempt): the claimed row, or null when no effect has the id. */
  stampEffectClaim<R = Record<string, unknown>>(claim: EffectClaim): Promise<R | null>;

  // Managed mode on every engine (lane LM): the stores whose SQL moved out of persistence/ unchanged.
  /**
   * The managed Git durability statements (engine-sql/git-durability.ts): the skipped-effect catch-up plan and re-queue,
   * and the host binding's recorded setting. Called on a transaction engine, every store call runs in that transaction.
   */
  gitDurabilityStore(): Promise<GitDurabilityStore>;
  /**
   * The managed source topology statements (engine-sql/topology-store.ts): the topology locks, the lifecycle receipts and
   * writes, and the moved-checkout reads. Called on a transaction engine, every store call runs in that transaction.
   */
  topologyStore(): Promise<TopologyStore>;
  /** The statements of a grouped publication: the group's claims, its completion and the import path check (engine-sql/group-publish-store.ts). */
  groupPublishStore(): Promise<GroupPublishStore>;
  /**
   * One named statement of the managed sync (engine-sql/managed-sync-store.ts): the rows `gbrain sync` of a managed source reads and
   * writes. PGLite and Postgres run its text on their own `executeRaw`; a Rust brain answers by name from its records. Called on a
   * transaction engine, the statement runs in that transaction.
   */
  runSyncStatement<R = Record<string, unknown>>(name: SyncStatementName, params?: readonly unknown[], opts?: SyncStatementOptions): Promise<R[]>;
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
  /**
   * The persistence consumer's idle probe (`persistence-idle-probe.ts`): whether any worker a full tick fans out to has
   * work now, and where the resident projection window stands. Runs on `opts.lane` (the consumer's reserved idle lane)
   * when given, else on the Postgres direct lane when `opts.direct`, else on the engine; `opts.signal` cancels it.
   */
  probeIdleWork(spec: IdleProbeSpec, opts?: { signal?: AbortSignal; lane?: ReservedConnection; direct?: boolean }): Promise<IdleProbeRow | null>;

  /**
   * The current value of each named transaction-local setting (`current_setting(name, true)`), in `names` order, null
   * where unset. On a transaction engine it reads inside that transaction. Names are code constants (dotted lowercase).
   */
  readTransactionSettings(names: readonly string[]): Promise<Array<string | null>>;

  /** Sets each named setting to the value at its index for the rest of the current transaction (`set_config(name, value, true)`), in one statement. */
  applyTransactionSettings(names: readonly string[], values: readonly string[]): Promise<void>;
  /** Starts the current transaction as one snapshot (`REPEATABLE READ`, and `READ ONLY` with `readOnly`); call it first. */
  beginSnapshotRead(opts?: { readOnly?: boolean }): Promise<void>;
  /**
   * Bounds every later statement of the current transaction to `ms` milliseconds (`SET LOCAL statement_timeout`).
   * `ms` is a non-negative integer. On the Rust engine it does nothing: the store has no statement timeout.
   */
  setLocalStatementTimeout(ms: number): Promise<void>;

  /**
   * The writer's trust declaration in force on this transaction: the raw `gbrain.write_trust_tier` and
   * `gbrain.write_origin` settings, each null (or '') where unset (persistence/context.ts `currentWriteTrust` parses them).
   */
  readCurrentWriteTrust(): Promise<{ tier: string | null; origin: string | null }>;

  /**
   * Establishes a coordinated write's context on the current transaction in one statement (persistence/context.ts
   * `withCoordinatedWrite`): source scope, actor (an enclosing actor is kept), trust (nests as min(outer, inner)) and the
   * git protocol. Sets nothing when the persistence identity row is missing (`brainId` null). `previous` holds the values
   * it replaced, '' where unset, in engine-sql/transaction-settings.ts WRITE_CONTEXT_SETTINGS order.
   */
  setWriteContext(input: WriteContextInput): Promise<WriteContextResult>;
  /** Every writer the segmented-storage gate saw in the last `days` (requests, ingest log, consumers), grouped with its mark, newest first. */
  readSegmentedGateEvidence(days: number): Promise<SegmentedGateEvidenceRow[]>;

  // The connect gate's persistence reads (engine-sql/connect-gate.ts): table probes, managed roots, graduation, retired epochs.
  /** Whether persistence table `table` exists (a brain before the persistence migrations has none). */
  hasPersistenceTable(table: PersistenceTable): Promise<boolean>;
  /** The managed roots host `hostId` binds, plus every source with a local path, in one snapshot. */
  listManagedRootBindings(hostId: string, opts?: { signal?: AbortSignal }): Promise<ManagedRootBindingRow[]>;

  /**
   * What the belief ledger knows about one source (incarnation, purge epoch, newest coverage event, whether any purge
   * exists), or null for an unknown source. `batch` also returns the managed-mode rows and the plan-cache mode it
   * replaced, and switches the transaction to generic plans when coverage is active.
   */
  readLedgerSource(sourceId: string, opts?: { batch?: boolean }): Promise<LedgerSource | null>;
  /** The sources with a belief event about `subjectKey` in their current incarnation, by id (engine-sql/belief.ts). */
  listCoveredSources(subjectKey: string): Promise<string[]>;
}
