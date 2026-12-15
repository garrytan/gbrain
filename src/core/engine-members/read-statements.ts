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
import type {TitledPage} from '../engine-sql/link-reads.ts';
import type {PageReadScope} from '../types.ts';
import type * as ChronicleReadsSql from '../engine-sql/chronicle-reads.ts';
import type * as HandoverSql from '../engine-sql/handover-reads.ts';
import type { FuzzyEntityCandidateRow, PrefixCandidateQuery, PrefixCandidateRow, PrefixTitleRow, RetirementHopRow, RetirementPrivacy, SiblingCandidateQuery,SiblingCandidateRow } from '../engine-sql/entity-reads.ts';
import type { FactWithdrawalClaim, FactWithdrawalClaimSpec } from '../engine.ts';
import type { CallerPageAccessRow, PagePolicyPart } from '../engine-sql/page-visibility.ts';
import type { PrivateOnlySlugScope } from '../engine-sql/page-visibility.ts';
import type { ExactRescanChunkRow, ExactSnippetChunkRow, ExactSnippetKey, RankCoverageRow, WantedPageRow } from '../engine-sql/cli-reads-ops.ts';
import type { ExactIdentityRow, ExactIdentityStatementOpts } from '../engine-sql/exact-identity.ts';
import type { RankCoverageStatementOpts, RankEntitiesStatementOpts, RankEntityRow } from '../engine-sql/graph-rank.ts';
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
import type { FenceOverlayIncomingRow, FenceOverlayRow, HeldFenceCellKey, HeldFenceCellRow } from '../engine-sql/cli-reads-ops.ts';
import type { PageKeyRef } from '../engine-sql/trust-tier-reads.ts';
import type { ExtractReceiptSlot, ExtractRollupDelta } from '../engine-sql/extract-bookkeeping.ts';
import type { ExtractionLagCounts, ExtractionLagQuery } from '../engine-sql/entity-reads.ts';
import type { ExtractionPendingRow } from '../engine-sql/cli-reads-ops.ts';
import type * as SweepReadsSql from '../engine-sql/sweep-reads.ts';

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
  /** The chunk scan of withdrawal discovery: chunks after `after` by id whose lowered text matches every pattern of a key of their page. */
  listWithdrawalChunks(sourceId: string, keys: import('../engine-sql/withdrawal-discovery.ts').WithdrawalChunkKey[], opts: { after: number; limit: number; subjects: string[] | null }): Promise<import('../engine-sql/withdrawal-discovery.ts').WithdrawalChunkRow[]>;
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
  /** Live pages `scope` reads whose title (three characters or more) `queryLower` contains, by source and slug, at most 50 (the entity anchor's named entity). */
  listPagesTitledIn(queryLower: string, scope: PageReadScope): Promise<TitledPage[]>;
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
  /** At most two of `slugs` holding a live page of the source, retired or not (the exact-basename step of entity resolution). */
  findExactBasenameCandidates(sourceId: string, slugs: readonly string[]): Promise<string[]>;
  /** The slugs among `slugs` holding a live page of the source, retired or not, each once, in no set order. */
  readLiveSlugs(sourceId: string, slugs: readonly string[]): Promise<string[]>;
  /** The resolver's prefix candidates (slug LIKE a pattern, or any of the patterns), most connected first. */
  readPrefixCandidates(sourceId: string, q: PrefixCandidateQuery): Promise<PrefixCandidateRow[]>;
  /** The distinct entity directories of the resolver's live, non-retired prefix pages, at most two. */
  readPrefixDirs(sourceId: string, patterns: readonly string[]): Promise<string[]>;
  /** The resolver's live, non-retired prefix pages whose title is `title` ignoring case, at most three. */
  readPrefixTitleMatches(sourceId: string, patterns: readonly string[], title: string): Promise<PrefixTitleRow[]>;
  /**
   * Up to five live, unretired pages of one source whose lowercased title is pg_trgm-similar to `title` or whose slug
   * contains `fragment`, scored by the greater pg_trgm similarity, best first then by slug (the fuzzy entity lookup).
   */
  findFuzzyEntityCandidates(sourceId: string, title: string, fragment: string): Promise<FuzzyEntityCandidateRow[]>;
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
  /** whois: live pages whose title, slug basename, page alias, email or phone digits equal a probe, inside the named sources and types; a remote caller's page policy applies before the limit. */
  listExactIdentityCandidates(opts: ExactIdentityStatementOpts): Promise<ExactIdentityRow[]>;
  /** rank_entities: pages ranked by distinct in-scope edges with retired pages folded in, under a `timeoutMs` statement deadline. */
  rankEntities(opts: RankEntitiesStatementOpts, timeoutMs: number): Promise<RankEntityRow[]>;
  /** rank_entities' remote coverage of one source: whether a readable page still owes link extraction or (with mention types) a mention pass. */
  readRankCoverage(opts: RankCoverageStatementOpts, timeoutMs: number): Promise<RankCoverageRow>;
  countEmbeddingHeldPages(scope: ProjectionReadinessScope, relevance: CoverageRelevance): Promise<ScopedCount | null>;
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
  /** The id of the take at `rowNum` on the live page `slug` in `sourceId`, or null: one statement, so the page and the take match at one moment. */
  findLiveTakeId(sourceId: string, slug: string, rowNum: number): Promise<number | null>;
  /** One page batch of `chronicle-backfill`: chronicle-shaped live pages after `q.afterId`, in id order (engine-sql/chronicle-reads.ts). */
  readChronicleBackfillBatch(q: ChronicleReadsSql.ChronicleBackfillBatchQuery): Promise<ChronicleReadsSql.ChronicleBackfillPage[]>;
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
  /** Whether a live page of the source among the slugs has a source file. */
  hasLiveFileBackedPage(sourceId: string, slugs: readonly string[]): Promise<boolean>;
  /** The page an extract receipt's slug holds, live or a tombstone (SQL in engine-sql/extract-bookkeeping.ts), or null. */
  readExtractReceiptSlot(sourceId: string, slug: string): Promise<ExtractReceiptSlot | null>;
  /** Whether the page's chunks are sealed at `safeVersion` with its current text; null for no page or a NULL answer. */
  readExtractReceiptSeal(sourceId: string, slug: string, safeVersion: number): Promise<boolean | null>;
  /** Add one extract event's deltas to its `(kind, source_id, day)` extract_rollup_7d row (the pre-v141 statement on request). */
  upsertExtractRollupDay(d: ExtractRollupDelta, opts?: { preV141?: boolean }): Promise<void>;
  /** The link-extraction lag row (live pages, stale, attendance-blocked and held counts) under a statement deadline (SQL in engine-sql/entity-reads.ts). */
  readExtractionLagCounts(q: ExtractionLagQuery): Promise<ExtractionLagCounts | undefined>;
  /** The unverified auto-extracted pages waiting for review, newest first (`excludePrivate` adds the caller's page policy; SQL in engine-sql/cli-reads-ops.ts). */
  listExtractionPendingPages(opts: { sourceIds?: string[]; sourceId?: string; excludePrivate?: boolean; limit: number; offset: number }): Promise<ExtractionPendingRow[]>;
  // The maintenance sweep's page reads (engine-sql/sweep-reads.ts; master text pinned by test/c1-carry-sweep-reads-sql-pin.test.ts).
  /** Of the newest `scanCap` recent live pages of the source, the slugs of the fenced ones, newest first, at most `limit`. */
  listFactsFencePages(q: SweepReadsSql.FactsFencePagesQuery): Promise<string[]>;
  /** The recent link-stale live pages of the source, less `exclude`, newest first, at most `limit`, with the kind of their source. */
  listSweepStalePages(q: SweepReadsSql.SweepStalePagesQuery): Promise<SweepReadsSql.SweepStalePageRow[]>;
  /** Of the sweep's deferred segmented `slugs`, those still recent and stale. */
  listSweepDeferredPages(q: SweepReadsSql.SweepDeferredPagesQuery): Promise<SweepReadsSql.SweepDeferredPageRow[]>;
  /** The live pages of any source whose slug is in `slugs` (the links pass's refs), 200 slugs to a statement, in no set order. */
  listPageRefsForSlugs(slugs: readonly string[]): Promise<SweepReadsSql.SweepPageRefRow[]>;
}
