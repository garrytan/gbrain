import type { ReasonPurgeTombstone } from '../engine-sql/sources.ts';
import type { SyncDispatchRow } from '../engine-sql/sync-dispatch.ts';
import type { StoredPageHead, StoredPageLabels } from '../engine-sql/page-mutation-reads.ts';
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
  /** The live atom pages of `sourceId` that were not imported, each with whether it is private (synthesize concepts). Reads pages. */
  listDreamAtomPages(sourceId: string): Promise<DreamCycleSql.DreamAtomPage[]>;
  /** The slug, title and body of each live non-segmented page of `slugs` in `sourceId`, by slug (synthesize generations). Reads pages. */
  listSynthesisPageBodies(sourceId: string, slugs: string[]): Promise<Array<{ slug: string; title: string | null; body: string | null }>>;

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
  /** The stored label columns of the page at (source, slug), soft-deleted or not, with no withdrawal overlay; null for none (the enforced member CLI's label check). */
  readStoredPageLabels(sourceId: string, slug: string): Promise<StoredPageLabels | null>;
  /** Whether the member's read policy for `identity` and the rules it satisfies (and, labelled, the labelled-only conjunct) admits the page at (source, slug), soft-deleted or not; null when no row is there. */
  readMemberPageReadable(sourceId: string, slug: string, identity: readonly string[], satisfied: readonly string[], labelled: boolean): Promise<boolean | null>;
  /** The source-qualified ids of the folder rules of `sourceId` that cover `slug`, whether or not a page exists there; null when none does. */
  readSlugFolderRules(sourceId: string, slug: string): Promise<string[] | null>;
  /** Each of `slugs` that names a page in some source and no page the current caller record reads outside `hiddenSources`, in byte order (the output guard). */
  readHiddenPageSlugs(slugs: readonly string[], hiddenSources: readonly string[]): Promise<string[]>;
  /** The `database_only_reason` of the page at (source, slug), live or a tombstone; null for none or no reason. */
  readPageDatabaseOnlyReason(sourceId: string, slug: string): Promise<string | null>;
  /** Deletes the freshness and pull markers of `sourceIds` that name the head the source already reached. */
  pruneSatisfiedWantedMarkers(sourceIds: string[]): Promise<void>;
  /** Records the host that advanced a classic source's last_commit; writes nothing when it did not change or the source does not exist. */
  recordNotifierSyncerHost(sourceId: string, hostId: string): Promise<void>;
}
