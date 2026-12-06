/**
 * The read-command, embedding-catalog, entity, takes, trust-tier and memory-mutation statements of BrainEngine.
 * Declarations moved verbatim out of engine.ts; `BrainEngine` extends this interface, so the member set is unchanged.
 */
import type { PurgeTakesSpec } from '../engine-sql/takes-reads.ts';
import type { SegmentedPageHead } from '../engine-sql/export-reads.ts';
import type { ExactBatchRow, ExactScanOpts } from '../search/exact-scan.ts';
import type { FenceOverlayIncomingRow, FenceOverlayRow, HeldFenceCellKey, HeldFenceCellRow, UnattributedFactRow, WantedPageRow } from '../engine-sql/cli-reads-ops.ts';
import type { SourceWriteRow } from '../engine.ts';
import type { PrivateOnlySlugScope } from '../engine-sql/page-visibility.ts';
import type { AmendmentNotAppliedRow, AmendmentsNotAppliedSpec, BeliefHistoryRowQuery, CorePageRow, CorePageRowSpec, CursorEditionRow, PageIdRef, PageVersionEditionRow, TrustScanRow, TrustScanRowSpec, TrustScanTable, UnscannedTrustSpec, ValidTimeIdentityRow, ValidTimeIdentitySpec, ValidTimePickSpec, PageKeyRef } from '../engine-sql/trust-tier-reads.ts';
import type { ReflexPageMatch, ReflexPageRow, ReflexScope } from '../engine-sql/reflex-reads.ts';

export interface ReadStatementMembers {
  // Read-command statements (engine-sql/cli-reads-ops.ts). Each runs the statement its op ran through executeRaw.
  /**
   * One exact-phrase scan batch: the next `batchPages` in-scope pages after `afterPageId`, in id order, with their
   * matches or the reason their text could not be read. Null when the phrase has no searchable word. Postgres runs it
   * with JIT off under a `timeoutMs` statement deadline; a timeout throws the statement-timeout error.
   */
  scanExactBatch(opts: ExactScanOpts, afterPageId: number, batchPages: number, timeoutMs: number): Promise<ExactBatchRow[] | null>;
  /** The first live page after `afterPageId` in id order, in any source, or null. */
  nextLivePageAfter(afterPageId: number): Promise<{ id: number; slug: string; source_id: string } | null>;
  /** A segmented body read: page `pageId`'s body columns and revision, deleted or not, or undefined (engine-sql/export-reads.ts). */
  readSegmentedPageHead(pageId: number): Promise<SegmentedPageHead | undefined>;
  /** GST-2891: the fence cells among `keys` held from the current world-only fact reader (eligibility/fence-overlay.ts heldRowSql), one row per distinct held cell. */
  listHeldFenceCells(keys: readonly HeldFenceCellKey[]): Promise<HeldFenceCellRow[]>;
  /** #5575 ENG-1: the fence overlay's read of one page's incoming world fence rows (eligibility/fence-overlay.ts loadFenceChunkOverlay), one row per incoming row in order; `hideHeld` adds heldRowSql for the caller in context. */
  readFenceOverlayRows(page: { sourceId: string; slug: string }, incoming: readonly FenceOverlayIncomingRow[], opts: { hideHeld: boolean }): Promise<FenceOverlayRow[]>;
  /** Active facts with no entity in `sourceIds`, newest id first; `worldOnly` keeps world facts, `excludePrivateProvenance` drops private-provenance facts. */
  listUnattributedFacts(opts: { sourceIds: string[]; worldOnly: boolean; excludePrivateProvenance: boolean; limit: number; offset: number }): Promise<UnattributedFactRow[]>;
  /** Missing link targets in scope, most-referenced first, with their total; `excludePrivate` drops private origins and private bare-name matches. */
  listWantedPages(opts: { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number }): Promise<{ total: number; rows: WantedPageRow[] }>;
  /** The slugs whose every in-scope page row (live unless `includeDeleted`) the caller's page policy hides, in no set order. */
  readPrivateOnlySlugs(slugs: readonly string[], scope?: PrivateOnlySlugScope, opts?: { includeDeleted?: boolean }): Promise<string[]>;
  /** The retrieval reflex's alias live recheck: the live pages in the scope at `slugs`, as (slug, source_id), in no set order. */
  readReflexLiveKeys(scope: ReflexScope, slugs: readonly string[]): Promise<Array<{ slug: string; source_id: string }>>;
  /** The retrieval reflex's candidate pages in the scope that `match` names, with the bounded body prefix (engine-sql/reflex-reads.ts). */
  readReflexPages(scope: ReflexScope, match: ReflexPageMatch): Promise<ReflexPageRow[]>;
  /** The takes a fact purge removes: consolidated from a purged fact, or echoing the purged claim. */
  planFactPurgeTakes(spec: PurgeTakesSpec): Promise<Array<{ id: number; page_id: number }>>;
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
  // Memory mutation reads (engine-sql/memory-mutation-reads.ts): the reads remember and forget make before admission.
  /** The source row a memory write admits against; null for an unknown id. */
  readSourceWriteRow(sourceId: string): Promise<SourceWriteRow | null>;
}
