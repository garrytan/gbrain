/** Part 8 (8.2 Rust engine search, embeddings, slot history and eval harness): the BrainEngine members this area adds. */
import type { ForgetTargetRow, ForgetTargetSpec, LinkedFactCopiesSpec, LinkedFactCopy, OwnerReachSpec } from '../engine.ts';
import type { PageReadPolicy } from '../types.ts';
import type { FrontmatterWhere } from '../search/frontmatter-where.ts';
import type * as EvalHarnessSql from '../engine-sql/eval-harness-reads.ts';
import type { BudgetHoldAge, BudgetLimitedRow } from '../engine-sql/doctor-derived.ts';
import type { EmbedBackfillChars, SignatureDriftOpts } from '../engine-sql/embed-stale-work.ts';
import type { ArchivedEmbeddingWorkOpts, EmbedPendingScope } from '../engine-sql/embedding-readiness-reads.ts';
import type { PageRefRow, RelationalPageRow, SeedTitleOptions } from '../engine-sql/relational-reads.ts';

export interface Part882Members {
  /** The stored tier of a world fact of the source a remote forget targets, under the remote provenance floor with `remoteFloor`; null when none. */
  readRemoteForgetTier(spec: { factId: number; sourceId: string; remoteFloor: boolean }): Promise<string | null>;
  /** The fact a forget names under the caller's visibility (ForgetTargetSpec); null when the caller does not see it. */
  readForgetTarget(spec: ForgetTargetSpec): Promise<ForgetTargetRow | null>;
  /** Whether one fact of a source names an unbacked entity (a name key with no live page). */
  isFactEntityUnbacked(id: number, sourceId: string): Promise<boolean>;
  /** The active copies of a fact's claim on other entities a forget would also withdraw, by id, at most five (LinkedFactCopiesSpec). */
  readLinkedFactCopies(spec: LinkedFactCopiesSpec): Promise<LinkedFactCopy[]>;
  /** Whether an active copy of a fact's claim the forget would reach fails the remote provenance floor. */
  hasHiddenFactCopy(spec: { id: number; sourceId: string }): Promise<boolean>;
  /** Whether the brain owner's own credential reaches a fact: no owned memory page, and its pages pass the owner's read rule. */
  ownerReachesFact(spec: OwnerReachSpec): Promise<boolean>;
  /** The newest captured queries, at most `limit`. Reads eval_candidates. */
  listEvalCandidateQueries(limit: number): Promise<string[]>;

  // Embedding catalog reads for `migrate embeddings --status` and the false-stamp census (engine-sql/embedding-catalog.ts).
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
  /** Whether any chunk holds an image vector (`embedding_image`): search's cross-modal image arm reads only that column. */
  hasChunkImageVectors(): Promise<boolean>;
  /** The ids among `ids` whose page frontmatter holds every `where` key (search's frontmatter check on finished rows), in no set order. */
  filterPageIdsByFrontmatter(ids: number[], where: FrontmatterWhere): Promise<number[]>;

  // `embed --stale` reads (engine-sql/embed-stale-work.ts, engine-sql/embedding-provenance.ts).
  /** embedding-invalidation.ts hasSignatureDrift: whether a live page of an unarchived source holds a vector under another signature. */
  hasEmbeddingSignatureDrift(opts: SignatureDriftOpts): Promise<boolean>;
  /** embed-stale.ts embedStaleForSource: the chunk indexes of the page's live body with no vector in `column`, ascending. */
  listUnembeddedChunkIndexes(slug: string, sourceId: string, column: string): Promise<number[]>;
  /** embed-consent.ts estimateEmbedBackfillUsd: the characters a backfill would embed. */
  sumEmbedBackfillChars(sourceId: string | null, all: boolean): Promise<EmbedBackfillChars>;
  /** embedding-readiness.ts countArchivedEmbeddingWork: live, non-embed_skip pages of archived sources with embedding work. */
  countArchivedEmbeddingWork(opts: ArchivedEmbeddingWorkOpts): Promise<number>;
  /** embedding-readiness.ts prepareEmbeddingProjections: how many pages still wait for a text projection under `scope`. */
  countEmbedPendingProjections(scope: EmbedPendingScope): Promise<number>;
  /** embedding-readiness.ts listPendingProjectionPages: the first `limit` such pages in active sources, by page id. */
  listEmbedPendingProjections(scope: EmbedPendingScope, limit: number): Promise<Array<{ source_id: string; slug: string; page_kind: string }>>;
  /** embedding-readiness.ts prepareEmbeddingProjections: the next `limit` rebuildable such pages after `afterPageId`, by page id. */
  listEmbedProjectionRepairPages(scope: EmbedPendingScope, afterPageId: number, limit: number): Promise<Array<{ id: number; slug: string; source_id: string }>>;
  /** embedding-readiness.ts prepareEmbeddingProjections: whether the page stores its body segmented. */
  readPageIsSegmented(pageId: number): Promise<boolean>;
  /** Whether every visible chunk of the page carries a vector in `column`, current for `model` and `dims`; false for no such page. */
  readPageProvenanceComplete(slug: string, sourceId: string, model: string, dims: number | null, column: string): Promise<boolean>;

  // Held embedding reads (engine-sql/doctor-derived.ts).
  /** The held or capped large-page embedding budget rows per source. */
  listBudgetLimitedRows(opts: { column: string; sourceId?: string; signature: string | null }): Promise<BudgetLimitedRow[]>;
  /** The age of the oldest stale hold; undefined when the read answers no row. */
  readBudgetHoldAge(): Promise<BudgetHoldAge | undefined>;

  // The relational recall arm's page reads (engine-sql/relational-reads.ts).
  /** The refs that name a live, unquarantined page of an unarchived source which `policy` admits, in no set order. */
  readAdmittedPageRefs(refs: readonly PageRefRow[], policy: PageReadPolicy): Promise<PageRefRow[]>;
  /** The refs' pages `policy` admits with the bounded body prefix, in no set order. */
  readPageSynopses(refs: readonly PageRefRow[], policy?: PageReadPolicy): Promise<RelationalPageRow[]>;
  /** At most two slugs of live, unretired pages of the source whose type is one of `types` and whose title equals `title` case-insensitively. */
  readSeedTitleSlugs(sourceId: string, types: readonly string[], title: string, opts?: SeedTitleOptions): Promise<string[]>;

  /**
   * The memory-trust evals' harness reads (SQL in engine-sql/eval-harness-reads.ts; trusted local, every source).
   * getFactsByIds: each stored fact of `ids` with its expiry and successor, by id. findLiveFactsByText: the unexpired
   * facts of one source whose text is exactly one of `texts`, by id. listPageIdSlugs: every page with its id, a
   * soft-deleted one included, by id.
   */
  getFactsByIds(ids: readonly number[]): Promise<EvalHarnessSql.FactStateRow[]>;
  findLiveFactsByText(sourceId: string, texts: readonly string[]): Promise<Array<{ id: number; fact: string }>>;
  listPageIdSlugs(): Promise<EvalHarnessSql.PageIdSlugRow[]>;
  /**
   * The evals' catalog probes and text scan. hasTable / hasColumn: whether the schema has that table / column (the Rust
   * store answers for the SQL tables whose records it keeps). listTextBearingColumns: every text-bearing column of every
   * table (the Rust store: each text field its stored records carry, under the table its records map to or their
   * keyspace). scanTextColumns: each such value that contains the pattern (case-insensitive), by table, column and
   * value in UTF-8 byte order; table and column names differ on the Rust store for records no SQL table maps. The SQL
   * engines refuse when the running role cannot read every row of a scanned table.
   */
  hasTable(name: string): Promise<boolean>;
  hasColumn(table: string, column: string): Promise<boolean>;
  listTextBearingColumns(): Promise<EvalHarnessSql.TextColumnRow[]>;
  scanTextColumns(spec: EvalHarnessSql.TextScanSpec): Promise<EvalHarnessSql.TextScanHit[]>;
  /**
   * The evals' harness pause (engine-sql/eval-harness-reads.ts): pauseManagedPersistence turns managed persistence off
   * with no mode_epoch bump and returns the prior enabled, epoch and brain-wide topology change count;
   * restoreManagedPersistence puts enabled back only while the row is still paused at that epoch with no brain-wide
   * topology change since (true when it wrote), and refuses a pause token an older gbrain took
   * (managed_pause_token_outdated), writing nothing. withManagedPersistencePaused runs fn between them and reports paused_state_changed when a real mode change
   * during fn is kept; a throw is rethrown after the restore. One pause at a time per brain (a nested one is refused).
   */
  pauseManagedPersistence(): Promise<EvalHarnessSql.ManagedPausePrior>;
  restoreManagedPersistence(prior: EvalHarnessSql.ManagedPausePrior): Promise<boolean>;
  withManagedPersistencePaused<T>(fn: () => Promise<T>): Promise<EvalHarnessSql.ManagedPauseOutcome<T>>;
}
