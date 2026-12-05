/**
 * The read-command, embedding-catalog, entity, takes, trust-tier and memory-mutation statements of BrainEngine.
 * Declarations moved verbatim out of engine.ts; `BrainEngine` extends this interface, so the member set is unchanged.
 */
import type { TakeTrustRef } from '../engine-sql/takes-reads.ts';
import type { AmendmentNotAppliedRow, AmendmentsNotAppliedSpec, BeliefHistoryRowQuery, CorePageRow, CorePageRowSpec, CursorEditionRow, PageIdRef, PageVersionEditionRow, TrustScanRow, TrustScanRowSpec, TrustScanTable, UnscannedTrustSpec, ValidTimeIdentityRow, ValidTimeIdentitySpec, ValidTimePickSpec } from '../engine-sql/trust-tier-reads.ts';
import type { ReflexPageMatch, ReflexPageRow, ReflexScope } from '../engine-sql/reflex-reads.ts';
import type * as ConceptRebuildSql from '../engine-sql/concept-rebuild.ts';
import type * as EmbeddingCatalogSql from '../engine-sql/embedding-catalog.ts';
import type * as FileClaimsSql from '../engine-sql/file-claims.ts';
import type { RetirementHopRow, RetirementPrivacy } from '../engine-sql/entity-reads.ts';
import type { ExactBatchRow, ExactScanOpts } from '../search/exact-scan.ts';
import type { FenceOverlayIncomingRow, FenceOverlayRow, HeldFenceCellKey, HeldFenceCellRow } from '../engine-sql/cli-reads-ops.ts';
import type { ForgetTargetRow, ForgetTargetSpec } from '../engine.ts';
import type { PrivateOnlySlugScope } from '../engine-sql/page-visibility.ts';
import type { PageKeyRef } from '../engine-sql/trust-tier-reads.ts';
import type { PurgedSlugStoreRows } from '../engine-sql/purge-slug-stores.ts';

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
  /** GST-2891: the fence cells among `keys` held from the current world-only fact reader (eligibility/fence-overlay.ts heldRowSql), one row per distinct held cell. */
  listHeldFenceCells(keys: readonly HeldFenceCellKey[]): Promise<HeldFenceCellRow[]>;
  /** #5575 ENG-1: the fence overlay's read of one page's incoming world fence rows (eligibility/fence-overlay.ts loadFenceChunkOverlay), one row per incoming row in order; `hideHeld` adds heldRowSql for the caller in context. */
  readFenceOverlayRows(page: { sourceId: string; slug: string }, incoming: readonly FenceOverlayIncomingRow[], opts: { hideHeld: boolean }): Promise<FenceOverlayRow[]>;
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
  /** migrate embeddings --status: the declared width of `table`.embedding (one row, or none when absent). */
  readEmbeddingColumnTypmod(table: string): Promise<Array<{ dim: number | null }>>;
  /** migrate embeddings --status: live pages per stored embedding signature, the five largest groups. */
  readEmbeddingSignatureCensus(): Promise<Array<{ signature: string | null; pages: number }>>;
  /** migrate embeddings --status: unexpired facts with no vector outside `excludedSources`. */
  countUnembeddedLiveFacts(excludedSources: readonly string[]): Promise<number>;
  /** migrate embeddings --status: live pages on the per-chunk synopsis tier. */
  countSynopsisTierPages(): Promise<number>;
  /** migrate embeddings --status: chunks with no vector on embed_skip pages. */
  countEmbedSkipNullChunks(): Promise<number>;
  /** #4305: live pages stamped `signature` whose embedded chunks in `column` carry another model, with those chunks. */
  readFalseStampedChunkCounts(column: string, signature: string, model: string): Promise<{ pages: number; chunks: number; chars: number }>;
  /** The stored embedding identity (model and width of `content_chunks.embedding`); null when the brain has no vector column. Postgres and PGLite throw when the width is unknown. */
  readEmbeddingIdentity(): Promise<EmbeddingCatalogSql.EmbeddingIdentity | null>;
  /** The tables that carry an `embedding` vector column, in PRIMARY_EMBEDDING_TABLES order. */
  listEmbeddingStores(): Promise<EmbeddingCatalogSql.EmbeddingStore[]>;
  /** Whether any row of `store` holds a vector. */
  hasStoredVectors(store: EmbeddingCatalogSql.EmbeddingStore): Promise<boolean>;
  /** Whether any chunk holds an image vector (`embedding_image`): search's cross-modal image arm reads only that column. */
  hasChunkImageVectors(): Promise<boolean>;
  /** Per source with chunks, the chunk count and how many hold a vector in a fixed column (`embedding_image`, `embedding_multimodal`), in source id order. */
  countChunkVectorCoverage(column: EmbeddingCatalogSql.FixedVectorColumn): Promise<EmbeddingCatalogSql.ChunkVectorCoverageRow[]>;
  /** doctor embedding_column_registry: the type of each named `content_chunks` column that exists (`vector(1024)`), in no set order. */
  readChunkColumnTypes(columns: string[]): Promise<EmbeddingCatalogSql.ChunkColumnType[]>;
  /** doctor embedding_column_registry: every `content_chunks` row and the percent holding a value in `column` (pct null with no row). Throws when the column is missing. */
  countChunkColumnCoverage(column: string): Promise<EmbeddingCatalogSql.ChunkColumnCoverage>;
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
  /** The languages of the served chunks of `sourceId` that define `qualified`, in byte order (the code walk's language gate). */
  listSymbolLanguages(sourceId: string, qualified: string): Promise<string[]>;
  /** The chunks among `chunkIds` written in one of `languages`, in id order (the code walk's mixed-language filter). */
  listSupportedChunkIds(chunkIds: readonly number[], languages: readonly string[]): Promise<number[]>;
  /** The two-pass walk's chunk ids defining the near symbol or the unresolved edge targets, of `sourceId` when named, at most 50. */
  listSymbolChunkIds(lookup: 'near_symbol' | 'edge_targets', symbols: readonly string[], sourceId?: string): Promise<number[]>;
  /** The visible chunks among `chunkIds` with their pages, in `chunkIds` order (the structural walk's hydration). */
  listWalkChunkRows(chunkIds: readonly number[]): Promise<import('../engine-sql/chunk-reads.ts').WalkChunkRow[]>;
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
  isConceptStillHeld(pageId: number, deletedUs: string): Promise<boolean>;
  lockHeldConcept(pageId: number, sourceId: string, slug: string, deletedUs: string): Promise<boolean>;
  /** How many of `members` are live at their named revision (FOR SHARE on the publication transaction). */
  lockLiveConceptMembers(sourceId: string, members: ReadonlyArray<{ slug: string; revision: string }>): Promise<number>;
  /** The live pages among `slugs`, with their revisions. */
  listLiveConceptMemberRevisions(sourceId: string, slugs: readonly string[]): Promise<Array<{ slug: string; revision: string }>>;
  /** Links into the page from other live pages, except concept provenance, as JSON rows of the carried columns. */
  listConceptIncomingLinks(pageId: number): Promise<unknown[]>;
  /** Point `incoming` (from listConceptIncomingLinks of `oldId`) at the live page at `slug`; null when no page is live there. */
  carryConceptIncomingLinks(sourceId: string, slug: string, incoming: readonly unknown[], oldId: number): Promise<{ id: number; carried: number } | null>;
  /** When a tombstone's `hours` recovery window ends (ISO, UTC) and whether it has; null for a live or missing page. */
  readTombstoneWindow(pageId: number, hours: number): Promise<{ until: string; past: boolean } | null>;
  /** What on or about the concept row synthesis did not write (the stated kinds), with its bounded lead and segmented mark. */
  readConceptStatedKinds(pageId: number, sourceId: string, slug: string, lists: ConceptRebuildSql.StatedKindLists): Promise<ConceptRebuildSql.ConceptStatedRow>;
  /** Who may read the page row with the id, live or deleted, as the read predicate decides it; null when no row has it. */
  readRebuildAccess(pageId: number): Promise<ConceptRebuildSql.RebuildAccess | null>;
  /** Every held concept, by source then slug, with whether it is private and whether a live member page is. */
  readHeldConceptRows(): Promise<ConceptRebuildSql.HeldConceptRow[]>;
  /** A take by id with its page's source, its trust tier and origin, whether it is active and its page quarantined. */
  readTakeTrustRef(id: number): Promise<TakeTrustRef | null>;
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
  /** The fact a forget names under the caller's visibility (ForgetTargetSpec); null when the caller does not see it. */
  readForgetTarget(spec: ForgetTargetSpec): Promise<ForgetTargetRow | null>;
}
