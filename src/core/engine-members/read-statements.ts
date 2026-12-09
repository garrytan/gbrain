import type {FileClaimCandidateRow,FileClaimCandidatesRead} from '../engine-sql/file-claims.ts';
import type {HeldRowsQuery,GuardedTakeRowsQuery,GuardedTakeRow} from '../engine-sql/trust-fence.ts';
import type {TakesLeavingFence} from '../engine-sql/takes-reads.ts';
import type {InlinePageRegionsRow} from '../engine-sql/write-guards.ts';
import type {PageTierRef} from '../engine-sql/takes-reads.ts';
import type {TimelineVersionWitness,TimelineVersionBody} from '../engine-sql/timeline-repair-reads.ts';
import type {PurgedSlugStoreRows} from '../engine-sql/purge-slug-stores.ts';
import type {SourceDeleteResult} from '../engine-sql/sources.ts';
import type {RelationshipKey,RelationshipEvidence} from '../link-relationships.ts';
import type {FenceRowsTarget,FenceFactRow} from '../engine-sql/trust-fence.ts';
import type {TimelineRepairPage,TimelineHistoryQuery} from '../engine-sql/timeline-repair-reads.ts';
import type {OriginPathPageRow} from '../engine-sql/repair-plan-scans.ts';
import type {McpLifetimeUsageRow} from '../engine-sql/telemetry.ts';
import type * as HandoverSql from '../engine-sql/handover-reads.ts';
import type { RetirementHopRow, RetirementPrivacy, SiblingCandidateQuery,SiblingCandidateRow } from '../engine-sql/entity-reads.ts';
import type { FactWithdrawalClaim, FactWithdrawalClaimSpec } from '../engine.ts';
import type { CallerPageAccessRow, PagePolicyPart } from '../engine-sql/page-visibility.ts';
import type { PrivateOnlySlugScope } from '../engine-sql/page-visibility.ts';
import type { ExactRescanChunkRow, ExactSnippetChunkRow, ExactSnippetKey, WantedPageRow } from '../engine-sql/cli-reads-ops.ts';
import type { ExactIdentityRow, ExactIdentityStatementOpts } from '../engine-sql/exact-identity.ts';
import type { PageReadPolicy } from '../types.ts';
import type { AttendanceLookup, AttendanceMatchRow } from '../engine-sql/attendance-pages.ts';
import type { PageDateFieldsByIdRow, PageDateFieldsRow, PageRefRow, RelationalPageRow } from '../engine-sql/relational-reads.ts';
import type { CoverageRelevance, ProjectionRebuildProgress, ScopedCount } from '../search/retrieval-coverage.ts';
import type { ProjectionReadinessRow, ProjectionReadinessScope } from '../search/projection-readiness.ts';
import type { ExactScanOpts, ExactBatchRow } from '../search/exact-scan.ts';
import type { PurgeTakesSpec } from '../engine-sql/takes-reads.ts';
import type { SourceWriteRow } from '../engine.ts';
import type { UnattributedFactRow } from '../engine-sql/cli-reads-ops.ts';
import type { PageChunkCounts, WindowChunkRow } from '../engine-sql/page-window-chunks.ts';
import type { StoredSpellingScope } from '../engine-sql/slug-spellings.ts';

import type { AmendmentNotAppliedRow, AmendmentsNotAppliedSpec, BeliefHistoryRowQuery, CorePageRow, CorePageRowSpec, CursorEditionRow, PageIdRef, PageVersionEditionRow, TrustScanRow, TrustScanRowSpec, TrustScanTable, UnscannedTrustSpec, ValidTimeIdentityRow, ValidTimeIdentitySpec, ValidTimePickSpec } from '../engine-sql/trust-tier-reads.ts';
import type { ReflexPageMatch, ReflexPageRow, ReflexScope } from '../engine-sql/reflex-reads.ts';
import type { FenceOverlayIncomingRow, FenceOverlayRow, FenceRowKey, FenceRowTrust, HeldFenceCellKey, HeldFenceCellRow } from '../engine-sql/cli-reads-ops.ts';
import type { PageKeyRef } from '../engine-sql/trust-tier-reads.ts';

export interface ReadStatementMembers {
  /** The text chunk a get_page window centers on, at the page's live generation. */
  readWindowChunk(chunkId: number, pageId: number): Promise<WindowChunkRow | null>;
  /** The live-generation chunk and embedded counts for get_page body none. */
  countPageChunks(pageId: number): Promise<PageChunkCounts>;
  /** A scalar slug read's stored-spelling scan, in byte order after `after`. */
  readStoredSlugSpellings(key: string, scope: StoredSpellingScope, after: string, keys?: readonly string[] | null): Promise<string[]>;
  listUntiledSegmentedPages(opts?:import('../engine-sql/repair-plan-scans.ts').UntiledPageQuery):Promise<import('../engine-sql/repair-plan-scans.ts').UntiledPage[]>;
  logMcpRequest(row:import('../engine-sql/telemetry.ts').McpRequestLogRow):Promise<void>;
  readOpCheckpointDoc(op: string, fingerprint: string): Promise<unknown>;
  listSourceIds(): Promise<string[]>;
  insertCanonicalTimelineRows(pageId:number,rows:readonly import('../engine-sql/timeline.ts').CanonicalTimelineRow[]):Promise<void>;
  listStoredTimelineRows(sourceId: string, slug: string): Promise<import('../engine.ts').StoredTimelineRow[]>;
  listGuardedTakeRows(q: GuardedTakeRowsQuery): Promise<GuardedTakeRow[]>;
  listHeldRows(q: HeldRowsQuery): Promise<Array<{ id: number; trust_tier: string }>>;
  writeFenceTakeResolutions(pageId: number, resolutions: string): Promise<void>;
  clearChangedTakeResolutions(pageId: number, claims: string): Promise<void>;
  moveGuardedFenceRows(moves: readonly import('../engine-sql/trust-fence.ts').FenceRowMove[]): Promise<void>;
  detachFenceFactRows(ids: readonly number[]): Promise<void>;
  refreshFenceFactFields(sourceId: string, slug: string, fieldRows: string): Promise<void>;
  expireFenceFacts(sourceId: string, slug: string, incoming: string, ids: readonly number[]): Promise<void>;
  listFactsAboveWriter(sourceId: string, slug: string): Promise<Array<{ id: number; trust_tier: string }>>;
  readLiveFenceFactAt(sourceId: string, slug: string, rowNum: number): Promise<{ id: number; trust_tier: string } | null>;
  listTrustedPrivateCopies(sourceId: string, slug: string, restated: readonly import('../engine-sql/trust-fence.ts').FenceRestatement[]): Promise<import('../engine-sql/trust-fence.ts').TrustedPrivateCopy[]>;
  listOccupiedFenceRowNums(sourceId: string, slug: string): Promise<number[]>;
  listPageTakeRowNums(pageId: number): Promise<number[]>;
  hasFenceAbsentHold(sourceId: string, kind: string, ownerKey: string): Promise<boolean>;
  hasPositionedPageFacts(sourceId: string, slug: string): Promise<boolean>;
  listPageFenceFactCells(sourceId: string, slug: string): Promise<import('../engine-sql/fence-projection.ts').PageFenceFactCell[]>;
  deleteTakesByIds(ids: readonly number[]): Promise<void>;
  listTakeIdsLeavingFence(pageId: number, fence: TakesLeavingFence): Promise<number[]>;
  readInlinePageRegions(pageId: number): Promise<InlinePageRegionsRow | null>;
  readStoredPageTier(sourceId: string, slug: string): Promise<string | null>;
  readPageChunkerVersion(pageId: number): Promise<{ chunker_version: number | null } | null>;
  pageHasFrontmatterKey(pageId: number, key: string): Promise<boolean>;
  readPageTierRows(ids: readonly number[]): Promise<Array<PageTierRef & { id: number }>>;
  readPageTierRef(pageId: number): Promise<PageTierRef | null>;
  readTimelineVersionBody(pageId: number, versionId: number): Promise<TimelineVersionBody | null>;
  listTimelineVersionWitnesses(sourceId: string, slug: string): Promise<TimelineVersionWitness[]>;
  deletePurgedSlugHolds(sourceId: string, pages: ReadonlyArray<{ slug: string; id?: number | null; deletedAt?: string | null }>): Promise<{ write_gate_holds: number; write_gate_receipts: number }>;
  listPageSecretOccurrences(pageIds: readonly number[]): Promise<Array<{ id: string; page_id: number }>>;
  deletePurgedSlugStoreRows(sourceId: string, slugs: readonly string[], opts?: { ifPresent?: boolean }): Promise<PurgedSlugStoreRows>;
  deleteSourceRecord(sourceId: string, opts?: { expiredArchiveOnly?: boolean }): Promise<SourceDeleteResult>;
  readLinkRelationshipEvidence(keys: readonly RelationshipKey[]): Promise<RelationshipEvidence>;
  listFenceFactRows(target: FenceRowsTarget): Promise<FenceFactRow[]>;
  listQuotedTakeRows(pageId: number, rowNums: readonly number[]): Promise<import('../engine-sql/fence-projection.ts').QuotedTakeRow[]>;
  listVectorlessChunkIndexes(pageId:number,column:string):Promise<number[]>;
  listTimelineHistoryPages(sourceIds: readonly string[], q: TimelineHistoryQuery): Promise<TimelineRepairPage[]>;
  recordConnectorSyncAttempt(sourceId: string, at: string, seed: readonly unknown[]): Promise<boolean>;
  wordLexemes(words: string[]): Promise<Map<string, string[]>>;
  listPagesByOriginPath(sourceId: string): Promise<OriginPathPageRow[]>;
  readMcpLifetimeUsage(tokenNames: readonly string[]): Promise<McpLifetimeUsageRow[]>;
  listMemberSourceRows(memberId: string | null): Promise<HandoverSql.MemberSourceRow[]>;
  listHandoverReaderPages(principals: readonly string[], limit: number): Promise<HandoverSql.HandoverReaderPage[]>;
  /** The live pages of `sourceId` a folder-rule prefix covers, at most 5000, in no set order. */
  listHandoverPrefixPages(sourceId: string, prefix: string): Promise<HandoverSql.HandoverPrefixPage[]>;
  /** The live pages, in any source, with this slug. */
  countMemberPage(slug: string): Promise<number>;
  /** The facts kept on a live page with this slug, in any source. */
  countMemberPageFacts(slug: string): Promise<number>;
  /** The member's tokens not revoked plus the OAuth clients bound to it. */
  countMemberBoundCredentials(memberId: string): Promise<number>;
  /** The member's most recently undone handover id, or null. */
  readLastUndoneHandoverId(memberId: string): Promise<string | null>;
  /** One `access_handovers` row by id or plan hash, or null. */
  readHandoverRow(by: 'id' | 'plan_hash', value: string): Promise<Record<string, unknown> | null>;
  readRetainedSources(sourceIds: readonly string[]): Promise<string[]>;
  countSourcePages(sourceId: string, opts?: { includeDeleted?: boolean }): Promise<number>;
  readSiblingGroupRows(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }): Promise<SiblingCandidateRow[]>;
  readIdentitySiblingCandidates(sourceId: string, q: SiblingCandidateQuery): Promise<SiblingCandidateRow[]>;
  findExactSlug(sourceId: string, slugs: readonly string[], opts?: { retired?: boolean }): Promise<string | null>;
  readRetirementHop(sourceId: string, slug: string, privacy: RetirementPrivacy): Promise<RetirementHopRow | null>;
  readFactWithdrawalClaim(spec: FactWithdrawalClaimSpec): Promise<FactWithdrawalClaim | null>;
  readPageWorldVisible(sourceId: string, slug: string): Promise<boolean>;
  readCallerPageAccess(pages: readonly { source_id: string; slug: string }[], opts: { policy: PagePolicyPart }): Promise<CallerPageAccessRow[]>;
  readPageHiddenFromCaller(sourceId: string, slug: string, opts: { policy: PagePolicyPart }): Promise<boolean>;
  readPrivateOnlySlugs(slugs: readonly string[], scope?: PrivateOnlySlugScope, opts?: { includeDeleted?: boolean }): Promise<string[]>;
  listWantedPages(opts: { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number }): Promise<{ total: number; rows: WantedPageRow[] }>;
  scanExactBatch(opts: ExactScanOpts, afterPageId: number, batchPages: number, timeoutMs: number): Promise<ExactBatchRow[] | null>;
  /** search_exact: per snippet key, its visible stored chunk when the chunk holds the snippet, by 1-based key position; `excludePrivate` drops the caller's private pages. */
  readExactSnippetChunks(keys: readonly ExactSnippetKey[], opts: { excludePrivate: boolean }): Promise<ExactSnippetChunkRow[]>;
  /** search_exact: the visible, safe-fenced chunks of `pageIds` by page id then chunk index; `excludePrivate` drops the caller's private pages. */
  listExactRescanChunks(pageIds: readonly number[], opts: { excludePrivate: boolean }): Promise<ExactRescanChunkRow[]>;
  countPendingProjectionPages(scope: ProjectionReadinessScope, relevance: CoverageRelevance): Promise<ScopedCount | null>;
  projectionRebuildProgress(scope: ProjectionReadinessScope): Promise<ProjectionRebuildProgress | null>;
  readProjectionReadinessGeneration(): Promise<string | null>;
  readProjectionReadiness(scope: ProjectionReadinessScope): Promise<ProjectionReadinessRow>;
  planFactPurgeTakes(spec: PurgeTakesSpec): Promise<Array<{ id: number; page_id: number }>>;
  readSourceWriteRow(sourceId: string): Promise<SourceWriteRow | null>;
  listUnattributedFacts(opts: { sourceIds: string[]; worldOnly: boolean; excludePrivateProvenance: boolean; limit: number; offset: number }): Promise<UnattributedFactRow[]>;
  nextLivePageAfter(afterPageId: number): Promise<{ id: number; slug: string; source_id: string } | null>;
  /** GST-2891: the fence cells among `keys` held from the current world-only fact reader (eligibility/fence-overlay.ts heldRowSql), one row per distinct held cell. */
  listHeldFenceCells(keys: readonly HeldFenceCellKey[]): Promise<HeldFenceCellRow[]>;
  /** The newest live fact at each fence row key: its tier, activation flag and pending supersede ref (eligibility/stamp.ts). */
  listFenceRowTrust(keys: readonly FenceRowKey[]): Promise<FenceRowTrust[]>;
  /** GBRA-156: the exact identity candidates of whois, the owner identity and contact linking (engine-sql/exact-identity.ts), by (source_id, slug) in C order. */
  listExactIdentityCandidates(opts: ExactIdentityStatementOpts): Promise<ExactIdentityRow[]>;
  /** relational-reads.ts `readAdmittedPageRefs`: the refs naming a live page `policy` admits, in no set order. */
  readAdmittedPageRefs(refs: readonly PageRefRow[], policy: PageReadPolicy): Promise<PageRefRow[]>;
  /** relational-reads.ts `readAdmittedPageDateFields`: the date inputs of the admitted refs' pages, in no set order. */
  readAdmittedPageDateFields(refs: readonly PageRefRow[], policy: PageReadPolicy): Promise<PageDateFieldsRow[]>;
  /** relational-reads.ts `readPageDateFieldsByIds`: the date inputs of each id's page row, in no set order. */
  readPageDateFieldsByIds(ids: readonly number[]): Promise<PageDateFieldsByIdRow[]>;
  /** relational-reads.ts `readPageSynopses`: title, type and bounded body prefix of each visible admitted ref. */
  readPageSynopses(refs: readonly PageRefRow[], policy?: PageReadPolicy): Promise<RelationalPageRow[]>;
  /** relational-reads.ts `readSeedTitleSlugs`: at most two slugs of live typed pages titled `title`. */
  readSeedTitleSlugs(sourceId: string, types: readonly string[], title: string): Promise<string[]>;
  /** attendance-pages.ts `listAttendanceMatches`: at most four live person pages of `sourceId` an attendee entry can name. */
  listAttendanceMatches(sourceId: string, lookup: AttendanceLookup): Promise<AttendanceMatchRow[]>;
  /** #5575 ENG-1: the fence overlay's read of one page's incoming world fence rows (eligibility/fence-overlay.ts loadFenceChunkOverlay), one row per incoming row in order; `hideHeld` adds heldRowSql for the caller in context. */
  readFenceOverlayRows(page: { sourceId: string; slug: string }, incoming: readonly FenceOverlayIncomingRow[], opts: { hideHeld: boolean }): Promise<FenceOverlayRow[]>;
  /** The retrieval reflex's alias live recheck: the live pages in the scope at `slugs`, as (slug, source_id), in no set order. */
  readReflexLiveKeys(scope: ReflexScope, slugs: readonly string[]): Promise<Array<{ slug: string; source_id: string }>>;
  /** The retrieval reflex's candidate pages in the scope that `match` names, with the bounded body prefix (engine-sql/reflex-reads.ts). */
  readReflexPages(scope: ReflexScope, match: ReflexPageMatch): Promise<ReflexPageRow[]>;
  // `gbrain extract takes` reads and delete (engine-sql/takes-reads.ts).
  /** The id of the live page `slug` in `sourceId`, or null. */
  readLivePageIdBySlug(slug: string, sourceId: string): Promise<number | null>;
  /** The id of the page's take at `rowNum`, or null. */
  findTakeId(pageId: number, rowNum: number): Promise<number | null>;
  // Group D (trust tier reads): the stamped-tier reads of core memory, the trust scan, belief history, page history and valid time.
  /** The live `always_load` pages, by source then slug, with the trust columns a delivery read asks for. */
  listCorePageRows(spec: CorePageRowSpec): Promise<CorePageRow[]>;
  /** Rows of one scanned table above an id whose stored tier is listed, by id. */
  listTrustScanRows(spec: TrustScanRowSpec): Promise<TrustScanRow[]>;
  /** How many rows of one scanned table above an id (and at or below a ceiling) have a listed stored tier. */
  countUnscannedTrustRows(spec: UnscannedTrustSpec): Promise<number>;
  /** The trust scan's cursor (`op_checkpoints` trust_scan/v1): its `completed_keys` JSON, or null when there is none. */
  readTrustScanCursor(): Promise<unknown>;
  /** Replace the trust scan's cursor keys and stamp the row now. */
  writeTrustScanCursor(completedKeys: readonly unknown[]): Promise<void>;
  /** The claimed sources whose lift has not finished, by id. */
  listClaimPendingSourceIds(): Promise<string[]>;
  /** Each table the trust scan reads, with its max id (0 when empty). */
  readTrustScanCeilings(): Promise<Record<TrustScanTable, number>>;
  /** One page of a source's belief events, with the per-row visibility facts the remote filter reads. */
  readBeliefHistoryRows(spec: BeliefHistoryRowQuery): Promise<Array<Record<string, unknown>>>;
  /** The listed page lifetimes that are live and whose page passes the remote read floor. */
  listVisibleBeliefLifetimes(lifetimes: readonly string[]): Promise<string[]>;
  /** The source, slug and stored type of each listed page, deleted or not, by id (the GST-687 quoting reads); unknown ids answer nothing. */
  listPageRefsByIds(ids: readonly number[]): Promise<PageIdRef[]>;
  /** The id and stored trust tier of each named page, deleted or not, in no set order (timeline projection). */
  listPageTrustTiersByKey(refs: readonly PageKeyRef[]): Promise<Array<{ id: number; source_id: string; slug: string; trust_tier: string | null }>>;
  /** The named pages that are live, each held FOR SHARE until the transaction ends, in no set order. */
  lockLivePagesByKey(refs: readonly PageKeyRef[]): Promise<PageKeyRef[]>;
  /** The live pages with a slug a valid-time read may follow, by source (at most six). */
  listValidTimeIdentities(spec: ValidTimeIdentitySpec): Promise<ValidTimeIdentityRow[]>;
  /** The valid-time pick over one page and its retained versions; null when the page is gone. */
  pickValidTimeEdition(spec: ValidTimePickSpec): Promise<Record<string, unknown> | null>;
  /** The amendment records dated after an edition took effect and on or before the date, by slug then source. */
  listAmendmentsNotApplied(spec: AmendmentsNotAppliedSpec): Promise<AmendmentNotAppliedRow[]>;
  /** A retained version of the page as an as-of read loads it; null when the page keeps no such version. */
  readPageVersionEdition(spec: { pageId: number; versionId: number }): Promise<PageVersionEditionRow | null>;
  /** Whether the page is still at the revision, and its newest version recorded at it; null when the page is gone. */
  readCursorEdition(spec: { pageId: number; revision: string }): Promise<CursorEditionRow | null>;
  /** Whether a purge hid the page until it is derived again (a `needs_rederive` row names it). */
  pageAwaitsRederive(pageId: number): Promise<boolean>;
  /** The highest page id of the source (0 for none): the upper bound of a file-claim scan. */
  readSourceMaxPageId(sourceId: string): Promise<number>;
  /** One window of the live pages whose recorded file could claim the target's file, ascending by id. */
  listFileClaimCandidates(read: FileClaimCandidatesRead): Promise<FileClaimCandidateRow[]>;
  /** A source's checkout path; null for no source or no path. */
  readSourceLocalPath(sourceId: string): Promise<string | null>;
}
