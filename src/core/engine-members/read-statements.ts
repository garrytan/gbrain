/**
 * The read-command, embedding-catalog, entity, takes, trust-tier and memory-mutation statements of BrainEngine.
 * Declarations moved verbatim out of engine.ts; `BrainEngine` extends this interface, so the member set is unchanged.
 */
import type { PageTierRef, PurgeTakesSpec, TakesLeavingFence } from '../engine-sql/takes-reads.ts';
import type * as EvalHarnessSql from '../engine-sql/eval-harness-reads.ts';
import type { NormalizedFenceLines, SegmentedPageHead } from '../engine-sql/export-reads.ts';
import type * as EmbeddingCatalogSql from '../engine-sql/embedding-catalog.ts';
import type * as FileClaimsSql from '../engine-sql/file-claims.ts';
import type { RetirementHopRow, RetirementPrivacy, SiblingCandidateQuery, SiblingCandidateRow } from '../engine-sql/entity-reads.ts';
import type { ExactBatchRow, ExactScanOpts } from '../search/exact-scan.ts';
import type { FenceOverlayIncomingRow, FenceOverlayRow, FenceRowKey, FenceRowTrust, HeldFenceCellKey, HeldFenceCellRow, LongPageSizeRow, UnattributedFactRow, WantedPageRow } from '../engine-sql/cli-reads-ops.ts';
import type { SourceWriteRow } from '../engine.ts';
import type { PageReadScope } from '../types.ts';
import type { PrivateOnlySlugScope } from '../engine-sql/page-visibility.ts';
import type { PurgedSlugStoreRows } from '../engine-sql/purge-slug-stores.ts';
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
  /** The long-page size preflight (engine-sql/cli-reads-ops.ts): each served page's body length; `includeTimeline` counts the timeline. */
  readLongPageSizes(ids: readonly number[], scope: PageReadScope, opts: { includeTimeline: boolean }): Promise<LongPageSizeRow[]>;
  /** The first live page after `afterPageId` in id order, in any source, or null. */
  nextLivePageAfter(afterPageId: number): Promise<{ id: number; slug: string; source_id: string } | null>;
  /** gbrain export: each body and timeline lower-cased with whitespace runs made one space, line by line (engine-sql/export-reads.ts). */
  normalizeFenceLines(bodies: readonly string[], timelines: readonly string[]): Promise<NormalizedFenceLines[]>;
  /** A segmented body read: page `pageId`'s body columns and revision, deleted or not, or undefined (engine-sql/export-reads.ts). */
  readSegmentedPageHead(pageId: number): Promise<SegmentedPageHead | undefined>;
  /** A segmented body read: the seqs of one published generation's rows that end at a forced cut, in seq order (engine-sql/export-reads.ts). */
  listForcedCutSeqs(pageId: number, generation: number): Promise<number[]>;
  /** A segmented body read: body_bytes of the newest segmented version that references `generation` and records a size, or null (engine-sql/export-reads.ts). */
  readSegmentedVersionBodyBytes(pageId: number, generation: number): Promise<number | null>;
  /** GST-2891: the fence cells among `keys` held from the current world-only fact reader (eligibility/fence-overlay.ts heldRowSql), one row per distinct held cell. */
  listHeldFenceCells(keys: readonly HeldFenceCellKey[]): Promise<HeldFenceCellRow[]>;
  /** #5575 ENG-1: the fence overlay's read of one page's incoming world fence rows (eligibility/fence-overlay.ts loadFenceChunkOverlay), one row per incoming row in order; `hideHeld` adds heldRowSql for the caller in context. */
  readFenceOverlayRows(page: { sourceId: string; slug: string }, incoming: readonly FenceOverlayIncomingRow[], opts: { hideHeld: boolean }): Promise<FenceOverlayRow[]>;
  /** #5575 37-1/37-2/A5: the newest live fact at each fence row key (eligibility/stamp.ts applyFenceRowTrust): tier, activation flag, pending supersede ref. */
  listFenceRowTrust(keys: readonly FenceRowKey[]): Promise<FenceRowTrust[]>;
  /** Active facts with no entity in `sourceIds`, newest id first; `worldOnly` keeps world facts, `excludePrivateProvenance` drops private-provenance facts. */
  listUnattributedFacts(opts: { sourceIds: string[]; worldOnly: boolean; excludePrivateProvenance: boolean; limit: number; offset: number }): Promise<UnattributedFactRow[]>;
  /** Missing link targets in scope, most-referenced first, with their total; `excludePrivate` drops private origins and private bare-name matches. */
  listWantedPages(opts: { sourceId?: string; sourceIds?: string[]; excludePrivate?: boolean; limit: number; offset: number }): Promise<{ total: number; rows: WantedPageRow[] }>;
  // The recorded-origin census (engine-sql/file-claims.ts): persistence/file-claims.ts findLiveFileClaimants ran both
  // through executeRaw. The Rust engine scans the source's page records with the same name predicates.
  /** The highest page id the source has ever kept (soft-deleted pages included), or 0 for a source with no page. */
  readSourceMaxPageId(sourceId: string): Promise<number>;
  /** Up to 100 live pages of the source in the id window, other than the asking page, that name the file by name, in id order. */
  listFileClaimCandidates(read: FileClaimsSql.FileClaimCandidatesRead): Promise<FileClaimsSql.FileClaimCandidateRow[]>;

  // Embedding catalog (engine-sql/embedding-catalog.ts): what the embedding commands read about the vector columns. Postgres
  // and PGLite read their catalog; the Rust engine reads its per-vector records (an empty store has no column yet).
  /** A `content_chunks` vector column: whether it exists and its width (null when the type is not a vector type). */
  readChunkVectorColumn(column: string): Promise<EmbeddingCatalogSql.ChunkVectorColumn>;
  /**
   * Live pages of one source of the given types whose lowercased title is `subject` or ends with `: ` and it, by slug,
   * at most `limit`, with frontmatter `identity` as text. `excludePrivate` and `excludeQuarantined` filter candidates.
   */
  readIdentitySiblingCandidates(sourceId: string, q: SiblingCandidateQuery): Promise<SiblingCandidateRow[]>;
  /** mentions/siblings.ts siblingCanonical: the live pages of the source at `slugs`, with frontmatter identity as text. */
  readSiblingGroupRows(sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }): Promise<SiblingCandidateRow[]>;
  /** The first of `slugs` holding a live page that is (`retired: true`), is not (`false`) or is either (omitted) a retired page (`retiredPageSql`). */
  findExactSlug(sourceId: string, slugs: readonly string[], opts?: { retired?: boolean }): Promise<string | null>;
  /**
   * One hop of a retirement chain (entities/resolve.ts `followRetirement`): the live page at `slug`, whether it is
   * retired (`retiredPageSql`) and its trimmed `superseded_by` (else `merged_into`) target; null when no live page sits
   * there or the `privacy` page policy, rendered in the caller's access record, hides it.
   */
  readRetirementHop(sourceId: string, slug: string, privacy: RetirementPrivacy): Promise<RetirementHopRow | null>;
  /** The stored chunker version of the page row with the id (live, deleted or segmented), or null when no row has it. */
  readPageChunkerVersion(pageId: number): Promise<{ chunker_version: number | null } | null>;
  /** The slugs whose every in-scope page row (live unless `includeDeleted`) the caller's page policy hides, in no set order. */
  readPrivateOnlySlugs(slugs: readonly string[], scope?: PrivateOnlySlugScope, opts?: { includeDeleted?: boolean }): Promise<string[]>;
  /** The retrieval reflex's alias live recheck: the live pages in the scope at `slugs`, as (slug, source_id), in no set order. */
  readReflexLiveKeys(scope: ReflexScope, slugs: readonly string[]): Promise<Array<{ slug: string; source_id: string }>>;
  /** The retrieval reflex's candidate pages in the scope that `match` names, with the bounded body prefix (engine-sql/reflex-reads.ts). */
  readReflexPages(scope: ReflexScope, match: ReflexPageMatch): Promise<ReflexPageRow[]>;
  /** The takes a fact purge removes: consolidated from a purged fact, or echoing the purged claim. */
  planFactPurgeTakes(spec: PurgeTakesSpec): Promise<Array<{ id: number; page_id: number }>>;
  /** The one JSON document an op checkpoint row holds (`completed_keys[0]`), or null. */
  readOpCheckpointDoc(op: string, fingerprint: string): Promise<unknown>;
  /**
   * Delete the rows of purged `slugs` in `sourceId` from the stores keyed to a page by slug with no foreign key (take
   * proposals, open loops, core-edit notices, page and slug aliases, rename history; SQL in
   * engine-sql/purge-slug-stores.ts). `ifPresent` skips a store the database lacks and reports whether the secret store
   * exists. Run it on the purge transaction.
   */
  deletePurgedSlugStoreRows(sourceId: string, slugs: readonly string[], opts?: { ifPresent?: boolean }): Promise<PurgedSlugStoreRows>;
  /** The uncommitted page-level secret store occurrences of these pages (read before their rows go). */
  listPageSecretOccurrences(pageIds: readonly number[]): Promise<Array<{ id: string; page_id: number }>>;
  /** Delete the write-gate holds of purged slugs (up to each page's `deletedAt` when given) and the holds' receipts. */
  deletePurgedSlugHolds(sourceId: string, pages: ReadonlyArray<{ slug: string; id?: number | null; deletedAt?: string | null }>): Promise<{ write_gate_holds: number; write_gate_receipts: number }>;
  /**
   * The held-concept rebuild's reads and link carry (SQL in engine-sql/concept-rebuild.ts). A held concept is a
   * synthesized concept tombstone whose needs_rederive mark is open at its delete and on which no owner purge is owed.
   * readHeldConcept returns its delete instant (epoch microseconds as text); isConceptStillHeld and lockHeldConcept
   * (FOR UPDATE, on the purge transaction) check one delete instant.
   */
  readHeldConcept(pageId: number): Promise<{ deleted_us: string } | null>;
  // `gbrain extract takes` reads and delete (engine-sql/takes-reads.ts).
  /** The id of the live page `slug` in `sourceId`, or null. */
  readLivePageIdBySlug(slug: string, sourceId: string): Promise<number | null>;
  /** Page `pageId`'s source, slug and stored trust tier, deleted or not, or null. */
  readPageTierRef(pageId: number): Promise<PageTierRef | null>;
  /** The pages among `ids`, deleted or not, with source, slug and stored trust tier, in no set order. */
  readPageTierRows(ids: readonly number[]): Promise<Array<PageTierRef & { id: number }>>;
  /** Whether page `pageId`'s frontmatter has the top-level key `key`, deleted or not. */
  pageHasFrontmatterKey(pageId: number, key: string): Promise<boolean>;
  /** The ids of the page's takes that leave its fence (TakesLeavingFence), in no set order. */
  listTakeIdsLeavingFence(pageId: number, fence: TakesLeavingFence): Promise<number[]>;
  /** Delete the takes `ids`, whatever their page, with their synthesis evidence; an empty list deletes nothing. */
  deleteTakesByIds(ids: readonly number[]): Promise<void>;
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
  /** A source's checkout path; null for an unknown id or a source with none. */
  readSourceLocalPath(sourceId: string): Promise<string | null>;
  pauseManagedPersistence(): Promise<EvalHarnessSql.ManagedPausePrior>;
  restoreManagedPersistence(prior: EvalHarnessSql.ManagedPausePrior): Promise<boolean>;
  withManagedPersistencePaused<T>(fn: () => Promise<T>): Promise<EvalHarnessSql.ManagedPauseOutcome<T>>;

}
