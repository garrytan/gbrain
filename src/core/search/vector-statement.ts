/**
 * The vector-search statement, built once for both engines, the doctor
 * `vector_plan` check and the plan-proof E2E so the SQL they run or EXPLAIN
 * can never drift (#5824).
 *
 * Content freshness (`embedded_text_hash = md5(chunk_text)`) is an expression
 * Postgres has no statistics for. Inside the HNSW candidate CTE the planner
 * estimates it at 0.5% selectivity, expects to walk most of the index for
 * `ORDER BY embedding <=> $q LIMIT n`, and picks a sequential scan that hits
 * the vector deadline on large brains. On an HNSW-indexed column the
 * candidate CTE therefore carries only the well-estimated model check
 * (relaxed variant); freshness is projected as `hash_current` and filtered in
 * `scored`, so a stale-text chunk still never reaches results. The guarded
 * variant (freshness inside the CTE) serves non-indexed columns, the legacy
 * guard rollback, the exact fallback and the `hasMore` exhaustion witness.
 *
 * `candidate_pool` counts raw candidate rows (a full raw window escalates, a
 * short one means the index ran dry); `eligible_pool` counts the fresh ones
 * and is what `hasMore` compares against its guarded count.
 *
 * `indexWalkSql` (relaxed variant only) runs first. Even with freshness out
 * of the CTE, the joined statement's plan sits on a cost knife edge: TOASTed
 * vectors make a sequential scan look cheap, the HNSW estimate grows with
 * `hnsw.ef_search` (the window), and the private-page rule's correlated
 * subplans price every page lookup so high that the planner filters all
 * pages up front. A 25k-chunk brain flips to a full scan, sort and
 * nested-loop join at a 50-row limit or on any remote read. The index walk
 * orders `content_chunks` alone (`ann`, chunk-level filters only, twice the
 * window, scaled by 1/share for a source scope), then joins pages and
 * sources by key and applies every page filter to those rows, keeping the
 * nearest `innerLimit` eligible ones: the same set the joined statement
 * selects whenever that many survive. Callers run it with sorting disabled so
 * the HNSW scan is the only ordered path, accept it when its window is full,
 * widen it when a full window's pages fall short of the limit
 * (searchIndexWalk), and otherwise run the joined statement as before, whose plans stay with the
 * planner for selective filters, with materialization off
 * (JOINED_STATEMENT_SETTINGS). A type or date filter skips the walk: it is
 * an explicit narrowing that usually leaves the window short, so the walk
 * would only add its cost. So does a source scope whose share of pages
 * (`pages.source_id` planner statistics, `scope.share`) is below
 * INDEX_WALK_MIN_SCOPE_SHARE: the nearest chunks overall rarely fill its
 * window.
 *
 * With dates that keep a small part of a large brain (`datedScan`), `sql` is
 * the scope scan's form below: page ids first, then ids and distances of all
 * their chunks, on several processes (DATED_SCAN_SETTINGS). Joined, one
 * process carried the text of 28,000 chunks through the sort and read their
 * pages one by one, and ran out of time with nothing in memory.
 *
 * `scopeScanSql` serves a source scope under SCOPE_SCAN_MAX_SHARE of pages
 * whose estimated chunk count (`scope.chunks`, SCOPE_CHUNKS_SQL's sampled
 * count) is at most SCOPE_SCAN_MAX_CHUNKS: an exact
 * distance scan over the scope's chunks with every filter applied, ordering
 * only chunk ids (`+ 0` keeps the index out), then the window joins back for
 * its columns. The eligible page ids come first as `= ANY(ARRAY(...))`, so
 * chunks are always reached through `idx_chunks_page`: joined inline, the
 * private-page rule's estimate flipped the scan to a sequential scan of every
 * chunk with a nested-loop join filter and ran the rule once per chunk
 * (1.1 s for a 40k-chunk scope at 50k pages, 9-22 s for a 74k-chunk one). It is complete by construction, where a filtered HNSW scan of
 * a mid-share scope returned a fraction of the true neighbours, and it costs
 * a few microseconds per scope chunk. Up to SCOPE_SCAN_FIRST_MAX_CHUNKS it
 * replaces the walk; above that the walk runs first (fast when the scope's
 * chunks spread through the space) and the scan answers when the walk comes
 * back short, as it does for a scope clustered away from the query. Callers
 * accept the scan when it fills the limit or its window is short (the scope
 * ran out of eligible chunks).
 */
import type { SearchOpts } from '../types.ts';
import { PGVECTOR_HNSW_HALFVEC_MAX_DIMS, hnswIndexExpected } from '../vector-index.ts';
import type { HalfvecStage1Plan } from './vector-halfvec-index.ts';
import { unverifiedExtractionFragment } from '../extraction-review.ts';
import { buildVectorCastFragment, normalizeEngineColumn } from './embedding-column.ts';
import { frontmatterWhereClauses } from './frontmatter-where.ts';
import { resolveBoostMap, resolveHardExcludes } from './source-boost.ts';
import { buildBestPerPagePoolCte, buildHardExcludeClause, buildSourceFactorCase, buildVisibilityClause } from './sql-ranking.ts';
import { chunkGenerationProbe } from './safe-chunks.ts';

export const VECTOR_EXTENSION_VERSION_SQL = `SELECT extversion FROM pg_extension WHERE extname = 'vector'`;

export interface VectorSearchStatementInput {
  dialect: 'postgres' | 'pglite';
  embedding: Float32Array;
  limit: number;
  offset: number;
  opts?: SearchOpts;
  /**
   * Estimated share of pages and chunks the source scope holds
   * (`vectorScopeLoader`): below INDEX_WALK_MIN_SCOPE_SHARE the walk is
   * omitted; at most SCOPE_SCAN_MAX_CHUNKS adds the scope scan.
   */
  scope?: VectorScope;
  /** chunkManifestReads; unset reads the manifest. */
  chunkManifest?: boolean;
  /** Estimated chunks in the whole brain (`brainChunkEstimateLoader`); read only for a date-bounded search. */
  brainChunks?: number;
  /** Estimated share of chunks a type or date filter keeps on a large brain (`filterSampleLoader`); unset builds no filtered walk. */
  filterShare?: number;
  /** Postgres halfvec Stage-1 candidate plan (HALFVEC-289839 / AUTOPLAN-290144). Default undefined (canonical fp32). */
  halfvecStage1?: HalfvecStage1Plan;
  /** The dimensions of the brain's complete sign-bit index (vector-bits-index.ts); the index walks then order it. */
  bitsDims?: number;
}

export interface VectorSearchStatement {
  /** ANN statement; `params[innerLimitIdx]` is the candidate window. */
  sql: string;
  /** Exact scan with the full guard (`+ 0` disables the index); bind `null` at innerLimitIdx. */
  exactSql: string;
  /** Guarded eligibility witness; bind `[...params.slice(0, innerLimitIdx), pool + 1]`. */
  hasMoreSql: string;
  params: unknown[];
  innerLimitIdx: number;
  innerLimit: number;
  indexed: boolean;
  /** True when freshness moved out of the candidate CTE (indexed `embedding`, legacy guard off). */
  relaxed: boolean;
  /** Index-walk statement (relaxed variant without a type or date filter), same parameters as `sql`; trusted when `candidate_pool` reaches the window. */
  indexWalkSql?: string;
  /** The index walk for a type or date filter on a large brain, same parameters as `sql` (filtered-walk.ts); the joined statement keeps its own settings. */
  filteredWalkSql?: string;
  /** `VectorSearchStatementInput.filterShare`, set with `filteredWalkSql`. */
  filterShare?: number;
  /** Raw rows the walk orders per window slot: INDEX_WALK_OVERFETCH, scaled by 1/share for a source scope; a filtered walk stops at FILTERED_WALK_MAX_ROWS. */
  indexWalkOverfetch: number;
  /** Exact scan over a small source scope's chunks (relaxed variant), same parameters as `sql`; runs after the walk when both exist. */
  scopeScanSql?: string;
  /** The joined statement's ANN attempts run with JOINED_STATEMENT_SETTINGS although it backs no walk (DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS). */
  dateFilterMaterialOff: boolean;
  /** `sql` finds the pages inside the dates first, then scores their chunks, with DATED_SCAN_SETTINGS. */
  datedScan?: boolean;
  /** The index walks order the sign-bit index and score its nearest rows with the whole vectors. */
  bitsWalk?: boolean;
  /** True when ANN search walks the Postgres halfvec expression HNSW index directly (Stage-1 halfvec cosine scores ~1e-3). */
  halfvecActive?: boolean;
}

/**
 * The page columns the index walk's candidates, page filters and visibility
 * read, probed by key per ANN row. Named, never `*`: the body columns stay out
 * of the probe (a segmented page has no body string).
 */
export const INDEX_WALK_PAGE_COLUMNS = ['id', 'slug', 'source_id', 'title', 'type', 'frontmatter', 'deleted_at', 'updated_at', 'effective_date',
  'effective_date_source', 'trust_tier', 'body_generation', 'chunker_version', 'knowledge_revision', 'text_projection_revision', 'page_readers', 'folder_rule_ids'] as const;

/**
 * The chunk columns the index walk reads for the surviving <= innerLimit hits,
 * probed by key after page/source/visibility filtering. Named, never `*`:
 * vectors and tsvectors stay out of the probe, and rejected rows never touch it.
 */
export const INDEX_WALK_CHUNK_COLUMNS = ['id', 'chunk_index', 'chunk_text', 'chunk_source', 'embedded_text_hash'] as const;

/** Raw rows the index walk orders per window slot, so page filters can drop some and still fill the window. */
export const INDEX_WALK_OVERFETCH = 2;

/**
 * Session settings for the index-walk attempt: with sorting disabled, the
 * HNSW scan is the only path that delivers `ann` in distance order.
 */
export const INDEX_WALK_SETTINGS: Readonly<Record<string, string>> = { enable_sort: 'off' };

/**
 * Session settings for the ANN attempts of a joined statement (`sql`) that
 * backs an index walk, run when the walk times out or comes back short. The
 * private-page rule's correlated subplans price each page lookup high and its
 * row estimate low, so under the HNSW scan the planner preferred to filter
 * every page once, materialize the survivors and rescan them for each
 * candidate chunk, a join on `p.id = cc.page_id` run as a filter: about
 * 12.7M comparisons and 3 GB of temp reads (the materialized pages pass
 * work_mem) for a 250-row window over 51k pages, 2.2 s warm and 3-4 s under
 * load. With materialization off, the same HNSW scan drives the same filters
 * through a `pages_pkey` probe per candidate (10 ms). Materialize nodes
 * Postgres needs for correctness stay. Statements without a walk (a type or
 * date filter, a small source scope) keep their plans: there the planner may
 * prefer an exact scope-first scan once the materialized join is ruled out,
 * which orders a different, exact window.
 */
export const JOINED_STATEMENT_SETTINGS: Readonly<Record<string, string>> = { enable_material: 'off' };

/**
 * GST-4006 / #9817 (gbrain-evals#671): a relaxed joined statement with a date
 * bound, alone or with a type filter, also runs its ANN attempts with
 * JOINED_STATEMENT_SETTINGS once the brain holds this many chunks
 * (`content_chunks` reltuples). On 1,490 Postgres 15-18 cells and 252 more on a
 * fresh corpus none of the flipped cells lost recall or slowed down, and many
 * got several times faster: on 1% date filters at limit 20 the materialized
 * plan walked the HNSW index and returned 60-87% of the true top 20, and with
 * materialization off the planner scored the filtered chunks exactly. Below
 * this size, and for frontmatter filters, turning it off slowed 75k-chunk
 * searches 2.3x warm and 5.9x cold, so they keep the planner's plan, as do the
 * shapes the evaluation did not measure (caller slug or prefix exclusions, language, symbol
 * kind, compiled-truth detail, and a source scope that is narrow or whose share
 * is not known yet). Only
 * materialization moves: HNSW_ORDERED_POOL_SETTINGS and the pool's exact
 * fallback routing still follow the index walk alone.
 */
export const DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS = 375_000;

/** The statement bound on the estimate's background refresh (`brainChunkEstimateLoader`). */
export const BRAIN_CHUNK_ESTIMATE_TIMEOUT_MS = 2_000;

/** `content_chunks` planner row estimate; -1 before the first ANALYZE. A catalog read, never a count. */
export const BRAIN_CHUNK_ESTIMATE_SQL = `SELECT reltuples::float8 AS chunks FROM pg_class WHERE oid = 'content_chunks'::regclass`;

/**
 * The engines' brain-wide chunk estimate. A search never waits for it: it gets the last completed value (undefined
 * until the first read lands, which keeps the planner's plan), and a stale value starts BRAIN_CHUNK_ESTIMATE_SQL in the
 * background through the caller's `refresh`, at most once a minute; a failed read keeps the last value. A caller with no
 * `refresh` (a search inside a transaction, whose connection a failed read would abort) only reads the cache.
 */
export function brainChunkEstimateLoader(): (refresh?: () => Promise<Array<{ chunks: unknown }>>) => number | undefined {
  let last: number | undefined, at = -Infinity, reading = false;
  return refresh => {
    if (refresh && !reading && performance.now() - at > 60_000) {
      reading = true;
      void refresh().then(rows => Number(rows[0]?.chunks ?? -1), () => last)
        .then(value => { last = value; }).finally(() => { at = performance.now(); reading = false; });
    }
    return last;
  };
}

/**
 * Postgres adds these to the same pooled attempts (#10500): with sorting off
 * the HNSW scan orders the candidates, as it does for the walk. A page filter
 * the planner cannot see through, such as a row-security policy
 * `page_id = ANY (ARRAY(SELECT p.id FROM pages p))` (priced at the default
 * array length of 10), or one it undercounts, made a scan of
 * `idx_chunks_page` and a sort over every visible chunk look cheap: 9 to 12 s
 * per attempt at about 51k visible chunks, past the 8 s pool deadline, so the
 * vector arm came back empty. A window the HNSW scan leaves short cannot fill
 * by widening (`hnsw.max_scan_tuples` bounds it), so the pool goes straight
 * to the exact fallback, which keeps its sort. PGLite keeps the planner's
 * choice: it has no exact fallback, so a sorted window is its only complete
 * answer, and no deadline or row security. Statements without a walk (a type
 * or date filter, a scope under INDEX_WALK_MIN_SCOPE_SHARE) keep the planner's
 * choice too: their filters are selective, where a sorted exact window is the
 * cheap plan.
 */
export const HNSW_ORDERED_POOL_SETTINGS: Readonly<Record<string, string>> = { enable_sort: 'off' };

/** Source scopes holding a smaller share of pages skip the index walk. */
export const INDEX_WALK_MIN_SCOPE_SHARE = 0.04;

/**
 * Source scopes under SCOPE_SCAN_MAX_SHARE of pages get the exact scope scan
 * up to SCOPE_SCAN_MAX_CHUNKS (counted, SCOPE_CHUNKS_SQL): first when at most
 * SCOPE_SCAN_FIRST_MAX_CHUNKS, otherwise after the walk comes back short.
 * The scan costs about 5 µs per scope chunk (75k chunks: 340 ms, 157k:
 * 760 ms on a 50k-page brain), so the 120k cap keeps the fallback near
 * 600 ms, under the joined statement's 820 ms on a clustered 75k-chunk scope
 * and well inside the attempt's 2 s budget. The cap was 60k when the count
 * was the page share of chunk reltuples, which put that 75k-chunk scope at
 * 39k.
 */
export const SCOPE_SCAN_MAX_SHARE = 0.3;
export const SCOPE_SCAN_FIRST_MAX_CHUNKS = 25_000;
export const SCOPE_SCAN_MAX_CHUNKS = 120_000;

/** Walk overfetch for a scope holding `share` of pages: the window keeps about INDEX_WALK_OVERFETCH in-scope rows per slot. */
export function indexWalkOverfetch(share: number | undefined): number {
  return share === undefined || share >= 1 ? INDEX_WALK_OVERFETCH : Math.ceil(INDEX_WALK_OVERFETCH / Math.max(share, INDEX_WALK_MIN_SCOPE_SHARE));
}

/**
 * The filtered walk (filtered-walk.ts): a type or date filter keeping at least
 * this share of a large brain's chunks walks the index first. Under it the
 * walk reaches FILTERED_WALK_MAX_ROWS before its window fills, and scoring the
 * few chunks the filter keeps reads no more.
 */
export const FILTERED_WALK_MIN_SHARE = 0.03;
/**
 * What the scan of the dated chunks (`datedScan`) runs with. Nearly all its time goes into fetching vectors that lie
 * outside the row, one at a time, and the planner expects a handful of chunks from the pages' ids, so on its own it uses
 * one process. A bitmap scan lets several share the chunks: 28,000 with nothing in memory take 2 s instead of 8 s.
 */
export const DATED_SCAN_SETTINGS: Readonly<Record<string, string>> = {
  enable_indexscan: 'off', max_parallel_workers_per_gather: '4', parallel_setup_cost: '0', parallel_tuple_cost: '0',
  min_parallel_table_scan_size: '0', min_parallel_index_scan_size: '0',
};
/** Raw rows a filtered walk orders at most for the default window: pgvector's own scan cap (POOL_MAX_SCAN_TUPLES). */
export const FILTERED_WALK_MAX_ROWS = 20_000;

/** Whether a filtered walk can serve the search: only a type or date filter; frontmatter, language and symbol filters are not in the sample. */
export function hasFilteredWalkShape(opts?: SearchOpts): opts is SearchOpts {
  return !!(opts?.type || opts?.types?.length || opts?.afterDate || opts?.beforeDate) && !opts.where && !opts.language && !opts.symbolKind;
}

/**
 * Rows of the sign-bit index a walk takes per window slot, each scored with its whole vector. Reading those vectors is
 * most of what a new question costs. With a million real 1,024-dimension embeddings the window then holds as many of
 * the true nearest chunks as after a walk of the full index, and its nearer half more.
 */
export const BITS_WALK_OVERFETCH = 6;
/**
 * The same for a search over most of the brain, whose own walk of the full index orders INDEX_WALK_OVERFETCH rows per
 * slot. Over about two million public web passages both find 94 % to 95 % of the true nearest 10, 20 and 50; with nothing in memory
 * the full index takes 2.1 s and the bits, with their whole vectors scored, 0.6 s.
 */
export const BITS_OPEN_WALK_OVERFETCH = 4;

/**
 * How far that walk may read past its window for a filter that drops most rows. pgvector stops at either number, and
 * its default memory (one `work_mem`) ends a scan before 20,000 rows. For a filter that keeps 4 %, this far finds
 * 98.7 % of the 20 nearest chunks; the full index, at the limits it can afford, finds 96.8 %.
 */
export const BITS_WALK_SETTINGS: Readonly<Record<string, string>> = { 'hnsw.max_scan_tuples': '40000', 'hnsw.scan_mem_multiplier': '8' };

/** Planner statistics for `pages.source_id`; PGLite analyzes `pages` itself (planner-stats.ts), Postgres through autovacuum. */
export const PAGE_SOURCE_STATS_SQL = `SELECT most_common_vals::text::text[] AS sources, most_common_freqs AS freqs, n_distinct, null_frac,
    (SELECT reltuples FROM pg_class WHERE oid = 'pages'::regclass) AS reltuples,
    (SELECT reltuples FROM pg_class WHERE oid = 'content_chunks'::regclass) AS chunk_reltuples
  FROM pg_stats WHERE schemaname = current_schema() AND tablename = 'pages' AND attname = 'source_id'`;

export interface PageSourceStats {
  sources: string[] | null;
  freqs: number[] | null;
  n_distinct: number;
  null_frac: number;
  reltuples: number;
  /** `content_chunks` reltuples; -1 or absent when never analyzed. */
  chunk_reltuples?: number;
}

export interface VectorScope {
  share: number;
  /**
   * Estimated chunks in the scope: SCOPE_CHUNKS_SQL's count for a scope under
   * SCOPE_SCAN_MAX_SHARE, else the share times `content_chunks` reltuples;
   * absent without either.
   */
  chunks?: number;
}

/** Pages of a source scope whose chunks SCOPE_CHUNKS_SQL counts; a smaller scope has every page counted. */
export const SCOPE_CHUNK_SAMPLE_PAGES = 400;

/**
 * Chunks in a source scope (`$1`, source ids): its live pages, and the chunks
 * of a hash-stride sample of about SCOPE_CHUNK_SAMPLE_PAGES of them through
 * `idx_chunks_page`. Page share alone undercounts a source of long pages (a
 * sessions-like source holds 9.4 chunks per page against a brain average of
 * 5), which sent a 74k-chunk scope down the path sized for 39k. The sample is
 * deterministic (`hashint4`, so interleaved page ids do not alias a stride)
 * and costs one pass over the scope's page ids plus ~400 index probes.
 */
// chunk-visibility-ok: planner size estimate; staged rows only nudge the sample count
export const SCOPE_CHUNKS_SQL = `WITH scope_pages AS MATERIALIZED (
    SELECT id FROM pages WHERE source_id = ANY($1::text[]) AND deleted_at IS NULL),
  total AS (SELECT count(*)::int AS pages FROM scope_pages),
  sample AS (SELECT id FROM scope_pages, total WHERE hashint4(id) % GREATEST(1, total.pages / ${SCOPE_CHUNK_SAMPLE_PAGES}) = 0)
  SELECT (SELECT pages FROM total) AS pages, (SELECT count(*)::int FROM sample) AS sampled,
    (SELECT count(*)::int FROM content_chunks WHERE page_id = ANY(ARRAY(SELECT id FROM sample))) AS sample_chunks`;

/** SCOPE_CHUNKS_SQL plus the live pages the connection sees (`all_pages`), counted only when `pg_stats` has no share for the scope. */
export const SCOPE_CHUNKS_TOTAL_SQL = `${SCOPE_CHUNKS_SQL},
    (SELECT count(*)::int FROM pages WHERE deleted_at IS NULL) AS all_pages`;

export interface ScopeChunkCount {
  pages: number;
  sampled: number;
  sample_chunks: number;
  /** SCOPE_CHUNKS_TOTAL_SQL only: live pages the connection sees, the share's denominator when `pg_stats` has no row for it. */
  all_pages?: number;
}

/**
 * Share of pages the source scope holds, or undefined without a scope or statistics. The float4
 * `most_common_freqs` of a scope covering every source sum to 0.99999997, which widened the walk by
 * half (#6728), so the sum is rounded to SCOPE_SHARE_PRECISION and capped at 1.
 */
export function sourceScopeShare(stats: PageSourceStats | undefined, opts?: SearchOpts): number | undefined {
  const scope = scopeSourceIds(opts);
  if (!scope || !stats) return undefined;
  const sources = stats.sources ?? [];
  const freqs = (stats.freqs ?? []).map(Number);
  const distinct = Number(stats.n_distinct) < 0 ? -Number(stats.n_distinct) * Number(stats.reltuples) : Number(stats.n_distinct);
  const unlisted = Math.max(0, 1 - Number(stats.null_frac) - freqs.reduce((sum, freq) => sum + freq, 0)) / Math.max(1, distinct - sources.length);
  const share = scope.reduce((sum, id) => sum + (sources.includes(id) ? freqs[sources.indexOf(id)]! : unlisted), 0);
  return Math.min(1, Math.round(share * SCOPE_SHARE_PRECISION) / SCOPE_SHARE_PRECISION);
}

const SCOPE_SHARE_PRECISION = 1e6;

export function scopeSourceIds(opts?: SearchOpts): string[] | undefined {
  const scope = opts?.sourceIds?.length ? opts.sourceIds : opts?.sourceId ? [opts.sourceId] : undefined;
  return scope && [...new Set(scope)];
}

/**
 * Share of pages and estimated chunks the source scope holds, or undefined
 * without a scope, or without both statistics and a count. A SCOPE_CHUNKS_SQL
 * count, when given and sampled, replaces the share-of-reltuples chunk
 * estimate, and without statistics SCOPE_CHUNKS_TOTAL_SQL's page counts give
 * the share: `pg_stats` hides `pages.source_id` from a role that reads
 * through row-level security (#10500), and has no row before the first
 * ANALYZE. Both counts are the pages the counting connection sees, as the
 * statistics count every page. A count that sees no scope page (a policy bound
 * per request, `app.scopes`, that the count's connection does not carry)
 * gives no share.
 */
export function sourceScope(stats: PageSourceStats | undefined, opts?: SearchOpts, counted?: ScopeChunkCount): VectorScope | undefined {
  const allPages = Number(counted?.all_pages ?? 0);
  const pages = Number(counted?.pages ?? 0);
  const share = sourceScopeShare(stats, opts)
    ?? (scopeSourceIds(opts) && pages > 0 && allPages > 0 ? Math.min(1, Math.round((pages / allPages) * SCOPE_SHARE_PRECISION) / SCOPE_SHARE_PRECISION) : undefined);
  if (share === undefined) return undefined;
  const sampled = Number(counted?.sampled ?? 0);
  if (sampled > 0) return { share, chunks: Math.round((Number(counted!.pages) * Number(counted!.sample_chunks)) / sampled) };
  const chunks = Number(stats?.chunk_reltuples ?? -1);
  return chunks > 0 ? { share, chunks: share * chunks } : { share };
}

/**
 * The engines' scope lookup, only for source-scoped searches:
 * PAGE_SOURCE_STATS_SQL through `load` at most once a minute, and for a scope
 * under SCOPE_SCAN_MAX_SHARE of pages (the only scopes whose chunk count picks
 * a path) SCOPE_CHUNKS_SQL through `count`, refreshed at most once a minute
 * per scope. The count never blocks a search: until a scope's first count
 * lands, and while a refresh runs, the search routes on the last count or the
 * share estimate. Without statistics every scope is counted with
 * SCOPE_CHUNKS_TOTAL_SQL, whose page totals give the share once it lands. (`count` runs on the engine's own pool, so a search inside
 * a caller's transaction on a one-connection pool would otherwise wait on
 * itself.) The estimate only picks the walk, the scope scan or the joined
 * statement, each of which falls back to the joined statement when it comes
 * back short, so stale or missing statistics, or a failed count, cost speed
 * at most.
 */
export function vectorScopeLoader(
  load: () => Promise<PageSourceStats[]>,
  count?: (sourceIds: string[], total: boolean) => Promise<ScopeChunkCount[]>,
): (opts?: SearchOpts) => Promise<VectorScope | undefined> {
  let cached: { at: number; stats: Promise<PageSourceStats | undefined> } | undefined;
  const counts = new Map<string, { at: number; value?: ScopeChunkCount }>();
  return async opts => {
    const ids = scopeSourceIds(opts);
    if (!ids) return undefined;
    if (!cached || performance.now() - cached.at > 60_000) cached = { at: performance.now(), stats: load().then(rows => rows[0], () => undefined) };
    const stats = await cached.stats;
    const share = sourceScopeShare(stats, opts);
    if (!count || (share !== undefined && share >= SCOPE_SCAN_MAX_SHARE)) return sourceScope(stats, opts);
    const key = [...ids].sort().join('\u0000');
    const entry = counts.get(key);
    if (!entry || performance.now() - entry.at > 60_000) {
      const next: { at: number; value?: ScopeChunkCount } = { at: performance.now(), value: entry?.value };
      counts.set(key, next);
      count(ids, share === undefined).then(rows => { if (rows[0]) next.value = rows[0]; }, () => { /* keep the last count or the share estimate */ });
    }
    return sourceScope(stats, opts, counts.get(key)!.value);
  };
}

/**
 * The statement in both chunkManifestReads forms, each built on first use. The forms differ only in SQL text, so
 * either one answers for the shape (windows, params, walk and scope-scan presence). A Postgres search attempt picks
 * its form with the probe it runs inside its own transaction, after the settings, so the attempt's statement_timeout
 * bounds the probe as well (a probe before the transaction waited on a content_chunks lock with no bound).
 */
export function vectorStatementForms(build: (chunkManifest: boolean) => VectorSearchStatement): (chunkManifest: boolean) => VectorSearchStatement {
  const forms = new Map<boolean, VectorSearchStatement>();
  return chunkManifest => {
    let stmt = forms.get(chunkManifest);
    if (!stmt) forms.set(chunkManifest, stmt = build(chunkManifest));
    return stmt;
  };
}

function buildHalfvecJoinedCandidates(p: {
  candidateColumns: string; hashCurrent: string; relax: boolean; hvDistance: string;
  candidateFrom: string; innerLimitParam: string;
}): string {
  return `
      WITH hnsw_candidates AS (
        SELECT
          ${p.candidateColumns}${p.relax ? `
          ${p.hashCurrent} AS hash_current,` : ''}
          1 - (${p.hvDistance}) AS raw_score
        ${p.candidateFrom}
        ORDER BY ${p.hvDistance}
        LIMIT ${p.innerLimitParam}
      ),`;
}

function buildHalfvecIndexWalkCandidates(p: {
  col: string; hvDistance: string; modalityFilter: string; chunkFilters: string[];
  relaxedGeneration: string; innerLimitParam: string; overfetch: number; pageFilters: string[];
  hardExcludeClause: string; walkVisibilityClause: string; candidateColumns: string; hashCurrent: string; walkPageColumns: string;
}): string {
  const hvDistanceOnC = p.hvDistance.replaceAll('cc.', 'c.');
  return `
      -- chunk-visibility-ok: walk_hits enforces p.walkVisibilityClause (buildVisibilityClause with chunkAlias 'ann') before any row exits
      WITH ann AS NOT MATERIALIZED (
        SELECT cc.id, cc.page_id, cc.body_generation
        FROM content_chunks cc
        WHERE cc.${p.col} IS NOT NULL ${p.modalityFilter}
          ${p.chunkFilters.join('\n          ')}
          ${p.relaxedGeneration}
        ORDER BY ${p.hvDistance}
        LIMIT ${p.innerLimitParam}::int * ${p.overfetch}
      ),
      walk_hits AS NOT MATERIALIZED (
        SELECT ann.id AS walk_chunk_id, p.*
        FROM ann
        CROSS JOIN LATERAL (SELECT ${p.walkPageColumns} FROM pages pg WHERE pg.id = ann.page_id OFFSET 0) p
        CROSS JOIN LATERAL (SELECT src.archived FROM sources src WHERE src.id = p.source_id OFFSET 0) s
        WHERE true
          ${p.pageFilters.join('\n          ')}
          ${p.hardExcludeClause}
          ${p.walkVisibilityClause}
        LIMIT ${p.innerLimitParam}::int
      ),
      hnsw_candidates AS (
        SELECT
          ${p.candidateColumns}
          ${p.hashCurrent} AS hash_current,
          cc.hv_score AS raw_score
        FROM walk_hits p
        -- chunk-visibility-ok: p comes from walk_hits after p.walkVisibilityClause; PK probe reads surviving chunk columns only (zero TOAST detoasts on rejected ann rows)
        CROSS JOIN LATERAL (
          SELECT ${INDEX_WALK_CHUNK_COLUMNS.map(c => `c.${c}`).join(', ')},
            1 - (${hvDistanceOnC}) AS hv_score
          FROM content_chunks c
          WHERE c.id = p.walk_chunk_id
          OFFSET 0
        ) cc
      ),`;
}

export function buildVectorSearchStatement(input: VectorSearchStatementInput): VectorSearchStatement {
  const { dialect, limit, offset, opts } = input;
  const resolvedCol = normalizeEngineColumn(opts?.embeddingColumn);
  const hv = dialect === 'postgres'
    && resolvedCol.name === 'embedding'
    && resolvedCol.type === 'vector'
    && input.halfvecStage1
    && Number.isInteger(input.halfvecStage1.dims)
    && input.halfvecStage1.dims >= 1
    && input.halfvecStage1.dims <= PGVECTOR_HNSW_HALFVEC_MAX_DIMS
    && input.embedding.length === input.halfvecStage1.dims
    ? { dims: input.halfvecStage1.dims }
    : undefined;
  const indexed = Boolean(hv) || hnswIndexExpected(resolvedCol.type, resolvedCol.dimensions);
  // innerLimit scales with offset to preserve the pagination contract.
  const innerLimit = offset + Math.max(limit * 5, 100);
  // issue #160: the guard predicate is projected as `unverified_stub` so
  // unverified auto-extracted stubs get factor 1.0 inside the re-rank.
  const sourceFactorCaseOnSlug = buildSourceFactorCase('slug', opts?.source_boosts ?? resolveBoostMap(), opts?.detail, 'unverified_stub');
  const hardExcludeClause = buildHardExcludeClause('p.slug', resolveHardExcludes(opts?.exclude_slug_prefixes, opts?.include_slug_prefixes));

  const params: unknown[] = ['[' + Array.from(input.embedding).join(',') + ']'];
  const bind = (value: unknown) => { params.push(value); return `$${params.length}`; };
  const filters: string[] = [];
  if (opts?.detail === 'low') filters.push(`AND cc.chunk_source = 'compiled_truth'`);
  if (opts?.type) filters.push(`AND p.type = ${bind(opts.type)}`);
  // v0.33: multi-type filter for whoknows, AND-applied with `type`.
  if (opts?.types && opts.types.length > 0) filters.push(`AND p.type = ANY(${bind(opts.types)}::text[])`);
  filters.push(...frontmatterWhereClauses('p', opts?.where, bind));
  if (opts?.exclude_slugs?.length) filters.push(`AND p.slug != ALL(${bind(opts.exclude_slugs)}::text[])`);
  if (opts?.language) filters.push(`AND cc.language = ${bind(opts.language)}`);
  if (opts?.symbolKind) filters.push(`AND cc.symbol_type = ${bind(opts.symbolKind)}`);
  // since/until filter by the page's date, else its last change (`updated_at` is never null). Spelled exactly as
  // `pages_coalesce_date_idx` is: the index finds the pages, and ANALYZE keeps statistics for the expression, so the
  // planner knows how many pages a filter keeps.
  const dateBound = (op: string, value: string) => `AND COALESCE(p.effective_date, p.updated_at) ${op} ${bind(value)}::text::timestamptz`;
  if (opts?.afterDate) filters.push(dateBound(opts.afterDateInclusive ? '>=' : '>', opts.afterDate));
  if (opts?.beforeDate) filters.push(dateBound(opts.beforeDateInclusive ? '<=' : '<', opts.beforeDate));
  // v0.34.1 (#861): source isolation in the INNER CTE narrows the HNSW
  // candidate set before re-rank. Array form wins over scalar.
  if (opts?.sourceIds && opts.sourceIds.length > 0) filters.push(`AND p.source_id = ANY(${bind(opts.sourceIds)}::text[])`);
  else if (opts?.sourceId) filters.push(`AND p.source_id = ${bind(opts.sourceId)}`);
  // The index walk applies chunk-level filters while it orders the index and page-level ones after the key joins.
  const chunkFilters = filters.filter(sql => sql.startsWith('AND cc.'));
  const pageFilters = filters.filter(sql => !sql.startsWith('AND cc.'));

  let modelParam: string | undefined;
  if (resolvedCol.name === 'embedding') modelParam = bind(resolvedCol.embeddingModel || null);
  const relaxed = indexed && modelParam !== undefined && opts?.vectorLegacyGuard !== true;
  // A type or date filter, or a source scope with a small share of pages, is
  // the caller narrowing the search; the walk would usually come back short,
  // so those keep the joined statement, on a large brain with a filtered walk
  // around it (filtered-walk.ts).
  const share = input.scope?.share, chunks = input.scope?.chunks;
  const narrowed = !!(opts?.type || opts?.types?.length || opts?.where || opts?.afterDate || opts?.beforeDate)
    || (share !== undefined && share < INDEX_WALK_MIN_SCOPE_SHARE);
  const scopeScan = relaxed && share !== undefined && share < SCOPE_SCAN_MAX_SHARE && chunks !== undefined && chunks <= SCOPE_SCAN_MAX_CHUNKS;
  const walk = relaxed && !narrowed && !(scopeScan && chunks! <= SCOPE_SCAN_FIRST_MAX_CHUNKS);
  const dateFilterMaterialOff = relaxed && !!(opts?.afterDate || opts?.beforeDate)
    && !(opts?.where || opts?.exclude_slugs?.length || opts?.exclude_slug_prefixes?.length || opts?.language || opts?.symbolKind || opts?.detail === 'low')
    && (opts?.sourceIds?.length || opts?.sourceId ? share !== undefined && share >= INDEX_WALK_MIN_SCOPE_SHARE : true)
    && (input.brainChunks ?? -1) >= DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS;
  const filteredWalk = dialect === 'postgres' && relaxed && !scopeScan && input.filterShare !== undefined && hasFilteredWalkShape(opts);
  // Joined, every chunk inside the dates carried its text and page through the sort, in one process.
  const datedScan = filteredWalk && !!(opts?.afterDate || opts?.beforeDate) && input.filterShare! < FILTERED_WALK_MIN_SHARE
    && input.filterShare! * (input.brainChunks ?? 0) <= SCOPE_SCAN_MAX_CHUNKS;
  const bitsDims = relaxed && dialect === 'postgres' && (filteredWalk || walk) && resolvedCol.name === 'embedding' && resolvedCol.type === 'vector'
    && opts?.hnswIterativeScan !== 'off' && input.bitsDims === input.embedding.length ? input.bitsDims : undefined;
  // Few rows fall outside a search over most of the brain, so fewer are ordered and only the nearest are looked up.
  const openBitsWalk = !!bitsDims && !filteredWalk && indexWalkOverfetch(share) < 2 * INDEX_WALK_OVERFETCH;
  const overfetch = openBitsWalk ? BITS_OPEN_WALK_OVERFETCH : bitsDims ? BITS_WALK_OVERFETCH : filteredWalk ? Math.ceil(FILTERED_WALK_MAX_ROWS / innerLimit) : indexWalkOverfetch(share);
  const preMigration = modelParam ? `(${modelParam}::text IS NULL AND NOT EXISTS(SELECT 1 FROM config WHERE key='embedding_migration.state'))` : '';
  const hashCurrent = `(cc.embedded_text_hash=md5(cc.chunk_text) OR cc.embedded_text_hash IS NULL)`;
  const guardedGeneration = modelParam ? `AND ((cc.model=${modelParam} AND ${hashCurrent})
        OR ${preMigration})` : '';
  const relaxedGeneration = modelParam ? `AND (cc.model=${modelParam} OR ${preMigration})` : '';

  const innerLimitParam = bind(innerLimit);
  const innerLimitIdx = params.length - 1;
  const limitParam = bind(limit);
  const offsetParam = bind(offset);

  // v0.36 Phase 3: 'embedding_multimodal' carries text and image content, so
  // the column itself is the discriminator; the others filter by modality.
  const { col, castSql } = buildVectorCastFragment(resolvedCol);
  const modalityFilter = resolvedCol.name === 'embedding_image' ? `AND cc.modality = 'image'`
    : resolvedCol.name === 'embedding_multimodal' ? '' : `AND cc.modality = 'text'`;
  // v0.26.5: visibility in the inner CTE so hidden rows never take candidate slots.
  const visibilityClause = buildVisibilityClause('p', 's', { ...opts, chunkAlias: 'cc' });
  const walkVisibilityClause = buildVisibilityClause('p', 's', { ...opts, chunkAlias: 'ann' });
  const pageVisibilityClause = buildVisibilityClause('p', 's', opts);
  const candidateFrom = (generation: string) => `FROM content_chunks cc
        JOIN pages p ON p.id = cc.page_id
        JOIN sources s ON s.id = p.source_id
        WHERE cc.${col} IS NOT NULL ${modalityFilter}
          ${filters.join('\n          ')}
          ${generation}
          ${hardExcludeClause}
          ${visibilityClause}`;
  const freshFilter = `${modelParam}::text IS NULL OR hash_current`;

  const candidateColumns = `p.slug, p.id as page_id, p.title, p.type, p.source_id,${dialect === 'pglite' ? ' p.updated_at,' : ''}
          p.effective_date, p.effective_date_source,
          CASE WHEN NULLIF(regexp_replace(p.frontmatter->>'message_id', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '') IS NOT NULL
            THEN p.frontmatter->>'message_id' END AS message_id, p.frontmatter->>'thread_id' AS thread_id,
          CASE WHEN NULLIF(regexp_replace(p.frontmatter->>'message_id', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '') IS NOT NULL
            THEN NULLIF(p.frontmatter->>'subject', '') END AS source_subject,
          cc.id as chunk_id, cc.chunk_index, cc.chunk_text, cc.chunk_source,
          (${unverifiedExtractionFragment('p')}) AS unverified_stub,`;

  const hvDistance = hv ? `(cc.${col}::halfvec(${hv.dims})) <=> $1::text::halfvec(${hv.dims})` : null;

  const joinedCandidates = (exact: boolean) => {
    const relax = relaxed && !exact;
    if (hv && !exact && hvDistance) {
      return buildHalfvecJoinedCandidates({ candidateColumns, hashCurrent, relax, hvDistance, candidateFrom: candidateFrom(relax ? relaxedGeneration : guardedGeneration), innerLimitParam });
    }
    return `
      WITH hnsw_candidates AS (
        SELECT
          ${candidateColumns}${relax ? `
          ${hashCurrent} AS hash_current,` : ''}
          1 - (cc.${col} <=> ${castSql}) AS raw_score
        ${candidateFrom(relax ? relaxedGeneration : guardedGeneration)}
        ORDER BY ${exact ? '(' : ''}cc.${col} <=> ${castSql}${exact ? ') + 0' : ''}
        LIMIT ${innerLimitParam}
      ),`;
  };

  // Postgres computes the distance of every row the scan returns, to a vector stored outside the row. Tested inside the
  // scan, the pages the filter drops never get that far; `walk_hits` applies every filter again, with the visibility rules.
  // The sign-bit walk tests the visibility rules there too, so each row it scores is one the caller may see.
  const annFilters = openBitsWalk ? chunkFilters : bitsDims ? [...chunkFilters, `AND (SELECT true FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.id = cc.page_id
            ${pageFilters.join('\n            ')}
            ${hardExcludeClause}
            ${visibilityClause})`] : filteredWalk ? [...chunkFilters, `AND (SELECT true FROM pages p WHERE p.id = cc.page_id
            ${pageFilters.join('\n            ')})`] : chunkFilters;
  const walkPageColumns = INDEX_WALK_PAGE_COLUMNS.map(c => `pg.${c}`).join(', ');
  const walkOrder = bitsDims ? `(binary_quantize(cc.${col})::bit(${bitsDims})) <~> binary_quantize(${castSql})::bit(${bitsDims})` : `cc.${col} <=> ${castSql}`;
  const indexWalkCandidates = hv && hvDistance && !bitsDims
    ? buildHalfvecIndexWalkCandidates({ col, hvDistance, modalityFilter, chunkFilters: annFilters, relaxedGeneration, innerLimitParam, overfetch, pageFilters, hardExcludeClause, walkVisibilityClause, candidateColumns, hashCurrent, walkPageColumns })
    : `
      WITH ann AS NOT MATERIALIZED (
        SELECT cc.id, cc.page_id, cc.body_generation, cc.${col} <=> ${castSql} AS distance
        FROM content_chunks cc
        WHERE cc.${col} IS NOT NULL ${modalityFilter}
          ${annFilters.join('\n          ')}
          ${relaxedGeneration}
        ORDER BY ${walkOrder}
        LIMIT ${innerLimitParam}::int * ${overfetch}
      ),
      walk_hits AS NOT MATERIALIZED (
        SELECT
          ann.id AS walk_chunk_id,
          ann.distance AS walk_distance,
          p.*
        FROM ${openBitsWalk ? '(SELECT * FROM ann ORDER BY distance, id) ann' : 'ann'}
        -- Key probes behind OFFSET 0 fences: one page and source lookup per
        -- streamed ANN row, then sort surviving (distance, id) hits to
        -- innerLimit so relaxed_order and equal-distance ties keep exact
        -- window cut order before probing content_chunks (#6728, GST-7032).
        CROSS JOIN LATERAL (SELECT ${walkPageColumns} FROM pages pg WHERE pg.id = ann.page_id OFFSET 0) p
        CROSS JOIN LATERAL (SELECT src.archived FROM sources src WHERE src.id = p.source_id OFFSET 0) s
        WHERE true
          ${pageFilters.join('\n          ')}
          ${hardExcludeClause}
          ${walkVisibilityClause}
        ORDER BY ann.distance, ann.id
        LIMIT ${innerLimitParam}::int
      ),
      hnsw_candidates AS (
        SELECT
          ${candidateColumns}
          ${hashCurrent} AS hash_current,
          1 - p.walk_distance AS raw_score
        FROM walk_hits p
        CROSS JOIN LATERAL (SELECT ${INDEX_WALK_CHUNK_COLUMNS.map(c => `c.${c}`).join(', ')} FROM content_chunks c WHERE c.id = p.walk_chunk_id OFFSET 0) cc
      ),`;

  const scopeScanCandidates = `
      WITH scope_scan AS MATERIALIZED (
        SELECT cc.id
        FROM content_chunks cc
        WHERE cc.page_id = ANY(ARRAY(
            SELECT p.id
            FROM pages p
            JOIN sources s ON s.id = p.source_id
            WHERE true
              ${pageFilters.join('\n              ')}
              ${hardExcludeClause}
              ${pageVisibilityClause}
          ))
          AND ${chunkGenerationProbe('cc', input.chunkManifest ?? true)}
          AND cc.${col} IS NOT NULL ${modalityFilter}
          ${chunkFilters.join('\n          ')}
          ${relaxedGeneration}
        ORDER BY (cc.${col} <=> ${castSql}) + 0, cc.id
        LIMIT ${innerLimitParam}
      ),
      hnsw_candidates AS (
        SELECT
          ${candidateColumns}
          ${hashCurrent} AS hash_current,
          1 - (cc.${col} <=> ${castSql}) AS raw_score
        FROM scope_scan
        JOIN content_chunks cc ON cc.id = scope_scan.id
        JOIN pages p ON p.id = cc.page_id
      ),`;

  const statement = (candidates: string, relax: boolean) => `${candidates}
      -- score computed as a select-list expr (NOT in the inner ORDER BY, which
      -- must stay pure-distance so the HNSW index is usable).
      scored AS (
        SELECT *, raw_score * ${sourceFactorCaseOnSlug} AS score
        FROM hnsw_candidates${relax ? `
        WHERE ${freshFilter}` : ''}
      ),
      -- Collapse to the best chunk PER PAGE over the full candidate set before
      -- the user LIMIT (shared with the keyword arm in both engines).
      ${buildBestPerPagePoolCte('scored')},
      page_results AS (
      SELECT
        bpp.slug, bpp.page_id, bpp.title, bpp.type, bpp.source_id,
        bpp.effective_date, bpp.effective_date_source,
        bpp.message_id, bpp.thread_id, bpp.source_subject,
        bpp.chunk_id, bpp.chunk_index, bpp.chunk_text, bpp.chunk_source,
        bpp.score,
        ${dialect === 'pglite' ? `CASE WHEN bpp.updated_at < (
          SELECT MAX(te.created_at) FROM timeline_entries te WHERE te.page_id = bpp.page_id
        ) THEN true ELSE false END` : 'false'} AS stale
      FROM best_per_page bpp
      -- v0.41.13: stable tiebreaker for tied scores (planner-independent order).
      ORDER BY bpp.score DESC, bpp.page_id ASC, bpp.chunk_id ASC
      LIMIT ${limitParam}
      OFFSET ${offsetParam}
      )
      SELECT page_results.*, pool.candidate_pool, pool.eligible_pool
      FROM (SELECT count(*)::int AS candidate_pool, ${relax ? `(count(*) FILTER (WHERE ${freshFilter}))::int` : 'count(*)::int'} AS eligible_pool
        FROM hnsw_candidates) pool
      LEFT JOIN page_results ON true
      ORDER BY score DESC NULLS LAST, page_id ASC, chunk_id ASC
    `;

  return {
    sql: statement(datedScan ? scopeScanCandidates : joinedCandidates(false), relaxed),
    exactSql: statement(joinedCandidates(true), false),
    hasMoreSql: `SELECT count(*)::int AS eligible FROM (
            SELECT 1 ${candidateFrom(guardedGeneration)} AND $1::text IS NOT NULL LIMIT $${innerLimitIdx + 1}
          ) eligible`,
    params,
    innerLimitIdx,
    innerLimit,
    indexed,
    relaxed,
    indexWalkOverfetch: overfetch,
    dateFilterMaterialOff: dateFilterMaterialOff && !datedScan,
    ...(datedScan ? { datedScan } : {}),
    ...(hv ? { halfvecActive: true } : {}),
    ...(bitsDims && (walk || filteredWalk) ? { bitsWalk: true } : {}),
    ...(walk ? { indexWalkSql: statement(indexWalkCandidates, true) } : {}),
    ...(filteredWalk ? { filteredWalkSql: statement(indexWalkCandidates, true), filterShare: input.filterShare } : {}),
    ...(scopeScan ? { scopeScanSql: statement(scopeScanCandidates, true) } : {}),
  };
}
