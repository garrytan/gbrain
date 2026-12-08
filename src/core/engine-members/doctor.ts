
import type * as DoctorAccSql from '../engine-sql/doctor-acc.ts';
import type * as DoctorCheckpointsSql from '../engine-sql/doctor-checkpoints.ts';
import type * as DoctorDerivedSql from '../engine-sql/doctor-derived.ts';
import type * as DoctorFactsTrustSql from '../engine-sql/doctor-facts-trust.ts';
import type * as DoctorPagesSql from '../engine-sql/doctor-pages.ts';
import type * as DoctorPersistenceSql from '../engine-sql/doctor-persistence.ts';
import type * as DoctorReadsSql from '../engine-sql/doctor-reads.ts';
import type * as DoctorSearchSql from '../engine-sql/doctor-search.ts';
import type * as DoctorSourcesSql from '../engine-sql/doctor-sources.ts';
import type * as DoctorTerminalSql from '../engine-sql/doctor-terminal.ts';
import type * as FenceCensusSql from '../engine-sql/fence-census.ts';
import type { FileFinding, PageFinding, ScanRecord } from '../fence-repair/census-store.ts';
import type { PageReadScope } from '../types.ts';
import type * as ProjectionBacklogSql from '../engine-sql/projection-backlog.ts';
import type * as DoctorJoinSql from '../engine-sql/doctor-join.ts';
import type * as SlugSpellingRepairSql from '../engine-sql/slug-spelling-repair.ts';

export interface DoctorMembers {
  // The legacy_slug_spellings check and gbrain repair slug-spelling (engine-sql/slug-spelling-repair.ts).
  /** The tables of `tables` that row-level security applies to for the running role, in name order. */
  readRowSecurityTables(tables: readonly string[]): Promise<string[]>;
  /** Pages of every source (deleted included) whose slug has a capital or a non-printable-ASCII character, id above `afterId`, id order, 5000 a call. */
  listSlugSpellingCandidates(afterId: number): Promise<SlugSpellingRepairSql.SlugSpellingCandidateRow[]>;
  /** The database's server encoding (`SHOW server_encoding`; the spelling key needs UTF8). */
  readServerEncoding(): Promise<string>;
  /** The tables on the search path that row-level security applies to for the running role, in name order. */
  readRowSecurityBrainTables(): Promise<string[]>;
  /** The source row the slug-spelling preview reads (checkout, incarnation, slug-root mode), or null. */
  readSlugRepairSource(sourceId: string): Promise<SlugSpellingRepairSql.SlugRepairSourceRow | null>;
  /** One source's pages (deleted included) that may not be normal, id above `afterId`, id order, 5000 a call. */
  listSourceSlugSpellingCandidates(sourceId: string, afterId: number): Promise<SlugSpellingRepairSql.SourceSlugSpellingCandidateRow[]>;
  /** The source's pages other than `excludeId` whose spelling index key is one of `keys` (or, keys null, whose scan key is `scanKey`), id order. */
  readSpellingKeyPages(sourceId: string, keys: readonly string[] | null, scanKey: string, excludeId: number): Promise<SlugSpellingRepairSql.SpellingKeyPageRow[]>;
  /** The page row the slug-spelling move re-reads under its locks, or null. */
  readSlugRepairPage(pageId: number, sourceId: string): Promise<SlugSpellingRepairSql.SourceSlugSpellingCandidateRow | null>;
  /** The slug of page `pageId` when it belongs to `sourceId`, or null. */
  readPageSlugInSource(pageId: number, sourceId: string): Promise<string | null>;
  // Doctor reads (engine-sql/doctor-reads.ts): the statements doctor checks ran through executeRaw.
  /** The `schema_pack.source.<id>` config rows: of `sourceIds` when named (`[]` names none), else every source's; unordered. */
  listSchemaPackSourceOverrides(sourceIds: readonly string[] | null): Promise<DoctorReadsSql.SchemaPackSourceOverrideRow[]>;
  /** Live pages of unarchived sources chunked below the safe-chunk fence: the ones a repair rebuilds and the ones it keeps. */
  countSafeIndexPending(sourceIds?: string[]): Promise<DoctorDerivedSql.RebuildableCounts>;
  /** Live pages whose text projection is behind and whose body holds a private key block: rebuildable and kept. */
  countCredentialProjectionPending(sourceIds?: string[]): Promise<DoctorDerivedSql.RebuildableCounts>;
  /** Expired tombstones of a source the belief ledger records, in scan order. */
  listRecordedTombstones(hours: string, released: readonly number[]): Promise<DoctorDerivedSql.RecordedTombstoneRow[]>;
  /** The derived-page visibility counts of `sourceIds` under a statement deadline. */
  countDerivedVisibility(sourceIds: string[], timeoutMs: number): Promise<DoctorDerivedSql.DerivedVisibilityCounts>;
  // Doctor persistence reads (engine-sql/doctor-persistence.ts): the statements the persistence checks ran through executeRaw.
  /** Every counter row of the brain and of each principal, in key order. */
  listCapacityCounters(): Promise<DoctorPersistenceSql.CapacityCounterRow[]>;
  /** Held Git effects per source and worktree: retrying and parked counts, the codes of `codes` that hold them and the oldest request. */
  listGitPushHoldRows(codes: string[], sourceIds: string[] | null): Promise<DoctorPersistenceSql.GitPushHoldRow[]>;
  /** Queued writer_busy effects per source: how many waited longer than `stallMs`, how many are busy, since when, and the most retries. */
  listStalledCatchupRows(sourceIds: string[] | null, stallMs: number): Promise<DoctorPersistenceSql.StalledCatchupRow[]>;
  /** Parked Git targets per source, error code and former binding. */
  listParkedGroupRows(sourceIds: string[] | null): Promise<DoctorPersistenceSql.ParkedGroupRow[]>;
  /** The online-built request indexes by name, in order: valid, missing (valid null) or building (phase set); a purge's preparation read too. */
  readRequestIndexStates(names: readonly string[]): Promise<DoctorPersistenceSql.RequestIndexRow[]>;
  /** Active worktree refreshes older than `minutes`. */
  listStuckWorktreeRefreshes(minutes: number): Promise<DoctorPersistenceSql.StuckWorktreeRefreshRow[]>;
  /** Every active source's binding with its worktree owner (of `sourceIds` when given). */
  listSourceBindingsForMovement(sourceIds: string[] | null): Promise<DoctorPersistenceSql.MovementBindingRow[]>;
  /** The first 500 running claims that carry an owner, on worktrees `hostId` owns or on no worktree. */
  listRunningClaimOwners(hostId: string): Promise<DoctorPersistenceSql.RunningClaimOwnerRow[]>;
  /** Worktree bindings owned by a host other than `hostId`. */
  listOwnerBindings(hostId: string): Promise<DoctorPersistenceSql.OwnerBindingRow[]>;
  /** The newest consumer heartbeat of each of `hostIds`. */
  listConsumerOwners(hostIds: string[]): Promise<DoctorPersistenceSql.ConsumerOwnerRow[]>;
  // Doctor page reads (engine-sql/doctor-pages.ts): the page-table statements doctor checks ran through executeRaw.
  /** Live pages without an `embed_skip` marker whose body and timeline are over `minBytes` bytes, largest first (at most 101). */
  listOversizedPages(minBytes: number): Promise<DoctorPagesSql.OversizedPageRow[]>;
  /** Live pages with at least one outgoing `mentions` link. */
  countPagesWithMentionLinks(): Promise<number>;
  /** The projection queue by class (pending text, failed, sealable and reimport images, protected, archived) in a read scope, the age of the oldest job that needs work, and the database time of the count. */
  readProjectionBacklog(scope: PageReadScope): Promise<ProjectionBacklogSql.ProjectionBacklogCounts>;
  // Doctor search and knowledge reads (engine-sql/doctor-search.ts): the statements the alias, type, entity, body, link, search-policy, hold, projection and atom doctor checks ran through executeRaw.
  /** Alias rows (both tables) whose target page row is absent, per source, in source order. */
  listOrphanedAliasCounts(): Promise<DoctorSearchSql.OrphanedAliasCount[]>;
  // Doctor reads of the checks from the rust-engine/main join (engine-sql/doctor-join.ts): access_pages_read_by_nobody and owner_identity.
  /** Every access member by id, with its status: removed (tombstoned), disabled, or enabled. */
  listAccessMemberStatuses(): Promise<DoctorJoinSql.AccessMemberStatusRow[]>;
  /** Every group membership, in no defined order. */
  listAccessGroupMemberships(): Promise<DoctorJoinSql.AccessGroupMembershipRow[]>;
  /** The Google sources that are not archived, by id in byte order, with their account and bound members. */
  listGoogleSourceMembers(): Promise<DoctorJoinSql.GoogleSourceMembersRow[]>;
  /** One member's external ids (access_member_links), by system and external id. */
  listOwnerMemberLinks(memberId: string): Promise<DoctorJoinSql.OwnerMemberLinkRow[]>;
  /** The live sources (or the one `sourceId`) with their incarnation and the `op` checkpoint record kept for each, by source id. */
  listSourceOwnerRecordRows(op: string, sourceId: string | null): Promise<DoctorJoinSql.SourceOwnerRecordRow[]>;
  /** The ids of the members bound to one source, by member id (none on a Rust brain: the store keeps no member-source bindings). */
  listSourceBoundMemberIds(sourceId: string): Promise<string[]>;
  /** The entity slugs among `slugs` that hold a live conversation-extracted fact of `sourceId` (audit rows aside), by slug. */
  listActiveDerivedOwnerEntities(sourceId: string, slugs: readonly string[]): Promise<string[]>;
  // Doctor reads, second set (engine-sql/doctor-acc.ts): the access, token, OAuth, request-log, decide, chronicle, feedback, belief and volunteer statements doctor checks ran through executeRaw.
  /** Whether the database role cannot read the folder access tables (row-level security hides them). */
  isAccessStateUnreadable(): Promise<boolean>;
  /** Enabled members that carry the labelled-only grant, by id. */
  listLabelledOnlyMemberIds(): Promise<string[]>;
  /** Every access member row with its groups, removed members only with `includeRemoved`. */
  listAccessMemberRows(includeRemoved: boolean): Promise<DoctorAccSql.Row[]>;
  /** `pages.knowledge_revision`: null when absent, else whether the column is NOT NULL (the revision backfill finished). */
  readKnowledgeRevisionNotNull(): Promise<boolean | null>;
  /** Which columns the provenance drift scan can read: trust tiers, then write attribution. */
  readDriftSchema(): Promise<DoctorAccSql.DriftSchema>;
  /** One batch of a source's live pages after page id `at.after`, or the page at `at.slug`, with the writer of its revision. */
  listDriftLiveRows(schema: DoctorAccSql.DriftSchema, sourceId: string, at: { after?: number; slug?: string }): Promise<DoctorAccSql.DriftLiveRow[]>;
  /** The versions of the given pages, oldest first, with the writer of each. */
  listDriftVersionRows(schema: DoctorAccSql.DriftSchema, pageIds: number[]): Promise<DoctorAccSql.DriftVersionRow[]>;
  /** Life Chronicle ledger rollups of the automatic rows. */
  readChronicleLedgerStats(): Promise<DoctorAccSql.ChronicleLedgerStats>;
  /** Pages holding live events a newer chronicle extraction did not produce, and how many such events. */
  readChronicleDuplicateEvents(): Promise<DoctorAccSql.ChronicleDuplicateEvents>;
  /** Retrieval feedback counts, last rating time, the busiest client's share and the lowest and highest page weights. */
  readFeedbackStatus(): Promise<DoctorAccSql.FeedbackStatusRow>;
  // Doctor checkpoint reads (engine-sql/doctor-checkpoints.ts): the op_checkpoints and ingest_log statements doctor ran through executeRaw.
  /** The fence candidate records of live source incarnations (one source's when `sourceIds` is given), by fingerprint. */
  listFenceCandidateRecords(op: string, sourceIds?: readonly string[]): Promise<DoctorCheckpointsSql.CandidateRecord[]>;
  /** Every derived-origin park whose page is still a tombstone, oldest first. */
  listDerivedOriginParks(op: string): Promise<DoctorCheckpointsSql.DerivedOriginPark[]>;
  /** Every purge-failure record whose tombstone still exists as recorded, by fingerprint. */
  listPurgeParks(op: string): Promise<DoctorCheckpointsSql.PurgeParkRow[]>;
  /** The sync soak counter record of each of the given UTC days (a day with none is absent). */
  readSoakCounterRows(op: string, days: readonly string[]): Promise<Array<Record<string, unknown>>>;
  /** The fingerprints of unfinished managed-sync cursors that no newer failure row explains. */
  listUnfinishedManagedSyncCursors(): Promise<string[]>;
  /** The managed-sync failure rows of live source incarnations that have no cursor row (the stops a pass left). */
  listManagedSyncPassStops(sourceIds?: readonly string[]): Promise<DoctorCheckpointsSql.ManagedSyncPassStopRow[]>;
  /** The headers of unfinished managed-sync cursors of registered sources. */
  listManagedSyncBacklogHeaders(): Promise<DoctorCheckpointsSql.ManagedSyncBacklogHeader[]>;
  /** The non-archived sources whose unfinished managed-sync cursor waits at its checkpoint step. */
  listCheckpointBlockedSources(sourceIds?: readonly string[]): Promise<string[]>;
  /** The held managed-atom rows of the sources' current incarnations that no later run completed, excluding sources of role `excludedRole`. */
  listHeldManagedAtomRows(sourceIds: readonly string[] | undefined, excludedRole: string): Promise<DoctorCheckpointsSql.HeldManagedAtomRow[]>;
  /** The sync-admission setting: the config value at `key` and the dating row's value and `set_at` (null when none). */
  readSyncAdmissionSettingRow(key: string, op: string, fingerprint: string): Promise<DoctorCheckpointsSql.SyncAdmissionSettingRecord>;
  /** The credential re-chunk holds that still apply at chunker generation `producer`, oldest page first (doctor credential_projection_pending, text_projection_readiness). */
  listCredentialResealHoldRows(producer: string, sourceIds?: readonly string[]): Promise<DoctorCheckpointsSql.CredentialResealHoldRow[]>;
  // Doctor terminal reads: the grouped terminal write failure aggregate, its drill-down batch and the open-pass blocker statements doctor ran through executeRaw
  /** The terminal receipts of the window and every receipt holding a recovery record, grouped on the columns the classifier reads, with the per-source totals row (`opts` bounds the statement on Postgres). */
  readTerminalFailureGroups(query: DoctorTerminalSql.TerminalGroupsQuery, opts?: DoctorTerminalSql.TerminalReadOpts): Promise<DoctorTerminalSql.TerminalGroupRow[]>;
  /** One source's terminal receipts and recovery holders, newest first by sequence, each with the later request that made it moot. */
  listTerminalFailureBatch(query: DoctorTerminalSql.TerminalBatchQuery, opts?: DoctorTerminalSql.TerminalReadOpts): Promise<DoctorTerminalSql.TerminalBatchRow[]>;
  /** Non-archived sources whose open pass has its managed-sync checkpoint request pending, with the worktree and checkpoint request. */
  listOpenPassCheckpointBlockers(passOp: string, sourceIds: readonly string[] | null): Promise<DoctorTerminalSql.OpenPassCheckpoint[]>;
  /** The recovery rows and pending sync page or checkpoint requests of a worktree that block its pass checkpoint, other than the checkpoint itself. */
  listWorktreeBlockerRequests(worktreeId: string, checkpoint: string): Promise<DoctorTerminalSql.WorktreeBlockerRequest[]>;
  // Doctor reads over `sources` (engine-sql/doctor-sources.ts).
  /** The rows of one doctor `sources` read (`variant` names the statement; `scope` confines it to some ids or one source). */
  readDoctorSources<V extends DoctorSourcesSql.DoctorSourceVariant>(variant: V, scope?: DoctorSourcesSql.DoctorSourceScope): Promise<DoctorSourcesSql.DoctorSourceRows[V][]>;
  // Doctor facts, fence and trust reads (engine-sql/doctor-facts-trust.ts).
  /** Live pages of the conversation-pipeline `types` whose slug matches none of the LIKE `slugPatterns`. */
  countConversationPipelinePages(types: readonly string[], slugPatterns: readonly string[]): Promise<number>;
  countLegacyUnknownBySource(ceilings: DoctorFactsTrustSql.LegacyIdCeilings, sourceIds?: readonly string[]): Promise<DoctorFactsTrustSql.LegacyUnknownRow[]>;
  // Fence census reads and writes (engine-sql/fence-census.ts).
  listFenceCensusSources(sourceIds: readonly string[] | null): Promise<FenceCensusSql.FenceCensusSource[]>;
  readFencePassHorizon(graceMs: number): Promise<string>;
  listFenceCensusPagesById(sourceId: string, afterId: number, limit: number): Promise<FenceCensusSql.FenceCensusPage[]>;
  listFenceCensusPagesUpdated(sourceId: string, lower: string, after: { at: string; id: number } | null, limit: number): Promise<FenceCensusSql.FenceCensusPage[]>;
  listLiveFencePageIds(pageIds: readonly number[]): Promise<number[]>;
  readFenceScanRecord(op: string, fingerprint: string): Promise<ScanRecord | null>;
  writeFenceScanRecord(op: string, fingerprint: string, record: ScanRecord): Promise<void>;
  upsertFenceCandidatePart(op: string, fingerprint: string, ids: { sourceId: string; incarnation: string; key: string }, part: 'page' | 'file', finding: PageFinding | FileFinding): Promise<void>;
  clearFenceCandidateParts(op: string, fingerprints: readonly string[], part: 'page' | 'file'): Promise<void>;
  readFenceTrendRecords(op: string, sourceIds: readonly string[], fromDay: string): Promise<FenceCensusSql.FenceTrendRecord[]>;
  readBudgetLedgerDay(scope: string, resolver: string, day: string): Promise<FenceCensusSql.BudgetLedgerDayRow | null>;
}
