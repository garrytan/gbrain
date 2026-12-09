import type { ReasonPurgeTombstone } from '../engine-sql/sources.ts';
import type { SyncDispatchRow } from '../engine-sql/sync-dispatch.ts';
import type { StoredPageHead } from '../engine-sql/page-mutation-reads.ts';
import type * as DreamCycleSql from '../engine-sql/dream-cycle.ts';
import type { SyncAdmissionEffectsInput } from '../engine-sql/sync-admission.ts';
import type { SyncCheckpointAdvance } from '../engine-sql/sources.ts';
import type { WriteRequest } from '../persistence/model.ts';
import type { OpCheckpointRecord } from '../engine-sql/write-misc.ts';
import type { FactPreimage, FenceProjectionTarget } from '../engine-sql/facts.ts';
import type { RevivalPageRow } from '../engine-sql/write-guards.ts';
import type * as AccessMembersSql from '../engine-sql/access-members.ts';
import type { SegmentedVectorInstall, SegmentedLivePageRow, SegmentedRechunkPageRow, SegmentedRewritePageRow, SegmentedStaleRowsOpts, SegmentedStaleRowRow, LiveEmbedSegmentRow, SegmentChunkRowRow } from '../engine-sql/segmented-writes.ts';
import type { ResolvedColumn } from '../types.ts';
import type { TitleHitRow } from '../engine-sql/alias-fanout-reads.ts';
import type { ProjectionPageRef, SegmentedProjectionClaimOutcome } from '../engine-sql/persistence-housekeeping.ts';
import type { SegmentedProjectionPage } from '../engine-sql/segmented-writes.ts';
import type { ChunkInputHash } from '../engine-sql/projection-rebuild.ts';
import type { OriginClaimRow } from '../engine-sql/write-guards.ts';
import type { PageWithdrawal } from '../page-state/types.ts';

/** Facade contract members added in Part 5; kept separate to preserve the engine interface size ratchet. */
export interface Part5FacadeMembers {
  /** Alias fan-out's exact-title lookup (SQL and contract in engine-sql/alias-fanout-reads.ts). */
  findPagesByTitles(titleNorms: readonly string[], sourceIds: readonly string[], types: readonly string[], opts?: { excludePrivate?: boolean }): Promise<TitleHitRow[]>;
  /** Whether any source is a guest source. */
  hasGuestSource(): Promise<boolean>;
  lockSourceForUpdate(sourceId: string): Promise<void>;
  readAdmittedWriteRequests(principalKind: string, principalId: string, requestIds: readonly string[], committedOnly: boolean): Promise<WriteRequest[]>;
  writeSyncAdmissionStamp(op: string, fingerprint: string, value: string): Promise<string>;
  readSyncAdmissionEffects(input: SyncAdmissionEffectsInput): Promise<{ pinned: boolean; destructive: boolean }>;
  insertSource(row: import('../engine-sql/sources.ts').SourceInsert): Promise<void>;
  readPageSizeRows(sourceId: string, maxBytes: number, slugs: readonly string[] | null): Promise<import('../engine-sql/sources.ts').PageSizeRow[]>;
  holdPageEmbedding(pageId: number, reason: string): Promise<void>;
  writeOpCheckpointKeys(op: string, fingerprint: string, keys: string[]): Promise<void>;
  appendOpCheckpointPaths(op: string, fingerprint: string, paths: string[]): Promise<void>;
  deleteOpCheckpointPaths(op: string, fingerprint: string): Promise<void>;

  /** Checkpoint JSON records, scoped by operation and fingerprint. */
  readOpCheckpointRecords(op: string, fingerprints: readonly string[]): Promise<unknown[]>;
  writeOpCheckpointRecords(op: string, rows: ReadonlyArray<{ fingerprint: string; record: unknown }>): Promise<void>;
  readOpCheckpointRecord(op: string, fingerprint: string, opts?: { freshWithinDays?: number }): Promise<OpCheckpointRecord | null>;

  /** The status of one job, or null when it is gone (the retriage pre-cancel re-check). Reads minion_jobs. */
  readDreamJobStatus(id: number): Promise<{ status: string } | null>;
  /** Creates the config row `key` holding an empty map when it is missing (dream breaker and write deferrals; run in a transaction). */
  ensureDreamMapConfigRow(key: string): Promise<void>;
  /** Locks the config row `key` until the transaction ends; returns its value and the database clock, or null when it is missing. */
  lockDreamMapConfigRow(key: string): Promise<DreamCycleSql.DreamMapConfigRow | null>;
  /** Writes the config row `key` (dream breaker and write deferrals). */
  writeDreamMapConfigRow(key: string, value: string): Promise<void>;

  readLatestVersionId(pageId: number): Promise<number | null>;
  stampVersionChangeReason(spec: { pageId: number; afterVersionId: number; reason: string }): Promise<number>;
  readFactPreimages(sourceId: string, ids: readonly number[]): Promise<FactPreimage[]>;
  restoreFactPreimage(sourceId: string, preimage: Record<string, unknown>): Promise<boolean>;
  listFactIdsBySourcePrefix(sourceId: string, slug: string, sourcePrefix: string): Promise<number[]>;
  expireFactRows(sourceId: string, ids: readonly number[]): Promise<void>;
  advanceSyncCheckpoint(input: SyncCheckpointAdvance): Promise<{ advanced: boolean; pinnedSlugMode: string | null }>;
  hasSegmentStorage(): Promise<boolean>;
  listRevivalPages(slug: string, sourceId: string | null): Promise<RevivalPageRow[]>;
  readDatabaseClock(): Promise<string>;
  listFenceRetireCandidates(target: FenceProjectionTarget): Promise<FactPreimage[]>;
  hasSharedSkillPack(sourceId: string, incarnation: string): Promise<boolean>;
  requestGitHoldRetry(sourceId: string, incarnation: string, paths: readonly string[], requestedAt: string): Promise<void>;
  setAccessMemberDisabled(id: string, disabled: boolean): Promise<void>;
  setAccessMemberEmail(id: string, email: string | null): Promise<boolean>;
  setAccessMemberKind(id: string, kind: AccessMembersSql.AccessMemberKind): Promise<void>;
  tombstoneAccessMember(id: string): Promise<void>;
  addAccessGroupMembers(groupId: string, memberIds: readonly string[]): Promise<boolean>;
  removeAccessGroupMembers(groupId: string, memberIds: readonly string[]): Promise<void>;
  deleteAccessGroup(id: string): Promise<void>;
  readSegmentedLivePage(pageId: number): Promise<SegmentedLivePageRow | null>;
  readSegmentedRechunkPage(pageId: number): Promise<SegmentedRechunkPageRow | null>;
  readSegmentedRewritePage(pageId: number): Promise<SegmentedRewritePageRow | null>;
  hasLiveSegmentedPage(sourceId: string, slug: string): Promise<boolean>;
  countSegmentedEmbedRows(pageId: number, column: string): Promise<{ total: number; stale: number }>;
  listSegmentedStaleRows(pageId: number, column: string, opts: SegmentedStaleRowsOpts): Promise<SegmentedStaleRowRow[]>;
  readSegmentChunkInputHashes(pageId: number, chunkIndexes: readonly number[]): Promise<Array<{ chunk_index: number; embedding_input_hash: string | null }>>;
  listLiveEmbedSegments(pageId: number): Promise<LiveEmbedSegmentRow[]>;
  listSegmentChunkRows(pageId: number, occurrenceId: number): Promise<SegmentChunkRowRow[]>;
  restorePageUpdatedAt(pageId: number, updatedUs: string): Promise<void>;
  restorePageDeletedAt(pageId: number, deletedAt: string): Promise<void>;
  splitManifestGeneration(pageId: number, generation: number, stagingId: string): Promise<void>;
  setSegmentedVersionHash(pageId: number, generation: number, contentHash: string, bodyBytes: number): Promise<void>;
  setMaterializingRevision(revision: string): Promise<void>;
  installSegmentedVectors(pageId: number, column: ResolvedColumn, model: string | null, vectors: readonly SegmentedVectorInstall[]): Promise<number>;
  listAccessMemberLinks(memberId: string | null): Promise<AccessMembersSql.AccessMemberLinkRow[]>;
  readCredentialBindingForUpdate(target: AccessMembersSql.CredentialTarget, opts: { readsUnscoped: boolean }): Promise<AccessMembersSql.CredentialBindingRow | undefined>;
  writeCredentialBinding(target: AccessMembersSql.CredentialTarget, binding: AccessMembersSql.CredentialBinding): Promise<void>;
  writeCredentialReadsUnscoped(target: AccessMembersSql.CredentialTarget, readsUnscoped: boolean): Promise<void>;
  /** Whether a writer binding claims the source's current incarnation (classic sync refuses a claimed source); false for an unknown source. */
  isSourceClaimed(sourceId: string): Promise<boolean>;
  /** The slugs of the source's live quarantined pages, in no set order. */
  listQuarantinedSlugs(sourceId: string): Promise<string[]>;
  /** The source's reason-purge tombstones: the one `pair` when given, else every pair by commit then path. */
  readReasonPurgeTombstones(sourceId: string, pair?: ReasonPurgeTombstone): Promise<ReasonPurgeTombstone[]>;
  /** The routing row a single-source sync reads before it takes the drain lease; undefined when it cannot be read. */
  readSyncDispatchRow(sourceId: string): Promise<SyncDispatchRow | undefined>;
  /** The stored type, tier, title, frontmatter and body storage of the page at (source, slug), soft-deleted or not; null for none. */
  readStoredPageHead(sourceId: string, slug: string): Promise<StoredPageHead | null>;
  /** The `database_only_reason` of the page at (source, slug), live or a tombstone; null for none or no reason. */
  readPageDatabaseOnlyReason(sourceId: string, slug: string): Promise<string | null>;
  /** Deletes the freshness and pull markers of `sourceIds` that name the head the source already reached. */
  pruneSatisfiedWantedMarkers(sourceIds: string[]): Promise<void>;
  /** Records the host that advanced a classic source's last_commit; writes nothing when it did not change or the source does not exist. */
  recordNotifierSyncerHost(sourceId: string, hostId: string): Promise<void>;

  // Typed segmented and code import members (part 5b-06).
  /** Claims the page's queued projection job for `claim` unless another live claim (60-second lease) holds it; 'absent' when the page has no queued job. */
  claimSegmentedProjection(ref: ProjectionPageRef, claim: string): Promise<SegmentedProjectionClaimOutcome>;
  /** Renews `claim` on the page's queued job; false when the job no longer carries it, changing nothing. */
  renewSegmentedProjectionClaim(ref: ProjectionPageRef, claim: string): Promise<boolean>;
  /** Puts the page's queued job back to `canonical_change` when it still carries `claim`. */
  releaseSegmentedProjectionClaim(ref: ProjectionPageRef, claim: string): Promise<void>;
  /** Every chunk row of the page with its recorded embedding input hash. */
  readChunkInputHashes(pageId: number): Promise<ChunkInputHash[]>;
  /** Deletes the edges leaving `chunkIds` from both edge tables and clears their `edges_backfilled_at`. */
  clearCodeEdgesLeavingChunks(chunkIds: readonly number[]): Promise<void>;
  /** The source's '*' purges of the claim fingerprints `hashes` as withdrawals, by (visibility, fingerprint); world rows only when `worldOnly`. */
  listGlobalPurgeWithdrawals(sourceId: string, hashes: readonly string[], worldOnly: boolean): Promise<PageWithdrawal[]>;
  /** Takes each origin lock of `opts.lockKeys` in order, then lists the source's live pages (other than `excludePageId`) that record one of `spellings`, by slug. */
  listOriginClaims(sourceId: string, spellings: readonly string[], opts: { lockKeys: readonly string[]; excludePageId?: number | null }): Promise<OriginClaimRow[]>;
  /** Locks the body staging until the transaction ends and returns its state; null when it is gone. */
  lockBodyStagingState(stagingId: string): Promise<string | null>;
  /** The seq of the page's live manifest row at `generation` holding stored byte `byteOffset`; null when no row starts at or before it. */
  readManifestSeqAt(pageId: number, generation: number, byteOffset: number): Promise<number | null>;
  /** The live segmented page at (source, slug) as the projector reads it; null when missing, deleted or inline. */
  readSegmentedProjectionPage(sourceId: string, slug: string): Promise<SegmentedProjectionPage | null>;
  /** Deletes up to `maxRows` chunk rows the page's `generation` (live occurrences `live`) does not hold; returns the count. Checks neither storage nor generation. */
  retireStaleSegmentChunks(pageId: number, generation: number, live: readonly number[], maxRows: number): Promise<number>;
}
