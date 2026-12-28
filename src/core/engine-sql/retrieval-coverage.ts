/**
 * #7165: query-scoped coverage for search and query. A pending text projection
 * or a held file is brain state; whether it can change THIS answer depends on
 * the query. An item could affect a query when it is one of the returned pages,
 * its page type is one of the result types or the query's types, or its title,
 * slug or file path holds a query word. An empty result counts every item:
 * nothing rules it out, and an empty answer must never read as complete.
 *
 * #7492: a query word counts only as a whole token of the title, slug or path
 * (bounded by characters other than letters and digits), so "412" no longer
 * matches an image frame named `t004120` and short words no longer match
 * inside longer ones. An image page counts only when an image arm ran or the
 * page was returned: text search never reads image chunks, so a pending image
 * cannot change a text-only answer, empty or not. The pending pages that could
 * affect the query are also counted by class (`could_affect.pending_images`:
 * images in the `sealable` or `reimport` class, which wait for an operator,
 * not for indexing), so the notice can say which wait applies.
 *
 * Counted here: pending text projections (the readiness probe's unsealed pages
 * that need work) and pages held from embedding (a held or capped
 * page_embedding_budget row that still applies: no vectors, so the vector arm
 * cannot find them). Held files are counted by persistence/held-reads.ts.
 */
import { joinFragments, renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import type { BrainEngine } from '../engine.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import { RETIRED_ATOMS_EXCLUDE_PREFIX } from '../search/source-boost.ts';
import { budgetRowAppliesFilter } from '../page-size-policy.ts';
import { projectionClassSql } from '../page-state/projection-class.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import { FACT_WORD_RE } from '../word-pattern.ts';
import { ACTIVATION_SERVED_REVISION } from '../search/safe-chunks.ts';
import type { ProjectionReadinessScope } from '../search/projection-readiness.ts';

/** Counts stop here (one bounded scan per call); a capped count reports `capped`. */
export const COVERAGE_COUNT_CAP = 1000;

export interface CoverageRelevance {
  all: boolean;
  types: string[];
  /** POSIX regular expressions matching one query word as a whole token, one per word. */
  patterns: string[];
  pageIds: number[];
  /** The top result's page when it is an exact slug, title or alias match for the query, else null. */
  exactTopPageId: number | null;
  /** Whether an image arm ran: otherwise an image page counts only when it was returned. */
  imageArm: boolean;
}

/** `_meta.retrieval.coverage`: counts in the read scope and how many of them could affect this query. */
export interface RetrievalCoverage {
  pending_projection?: number;
  held_files?: number;
  embedding_held?: number;
  could_affect: {
    pending_projection?: number; held_files?: number; embedding_held?: number;
    /** Of `pending_projection`, image pages in the `sealable` or `reimport` class (absent when none): they wait for an operator. */
    pending_images?: number;
  };
  capped?: true;
  /** The top result is the page the query named (exact slug, title or alias) and its projection is current: pending pages are not counted as able to affect this answer. */
  top_hit_exact?: true;
  /** #9192: while the upgrade's index rebuild (v153 activation) drains, pages in scope done of total and the rate measured since it started. */
  rebuild?: ProjectionRebuildProgress;
}

export interface ProjectionRebuildProgress { done: number; total: number; pages_per_second: number | null }

/**
 * Whether a pending-projection zero is inconclusive because the scan hit `COVERAGE_COUNT_CAP`
 * before inspecting later pages in index order (unless an uncapped exact-top-hit check already
 * ruled out impact). Checks `pending_projection >= COVERAGE_COUNT_CAP` when present so a cap
 * tripped only by `embedding_held` does not mask an uncapped pending count.
 */
export function isPendingProjectionCappedZero(coverage: RetrievalCoverage | undefined): boolean {
  if (!coverage || coverage.capped !== true || coverage.top_hit_exact === true) return false;
  if (coverage.could_affect?.pending_projection !== 0) return false;
  return coverage.pending_projection === undefined || coverage.pending_projection >= COVERAGE_COUNT_CAP;
}

export interface ScopedCount {
  total: number; could_affect: number; capped: boolean;
  /** With an exact top hit: whether that page is itself counted. */
  top_counted?: boolean;
  /** Pending counts: the could-affect images in the `sealable` or `reimport` class. */
  could_affect_images?: number;
}

/** What could make a pending or held item relevant to this query (see the module comment). */
export function coverageRelevance(
  results: ReadonlyArray<{ type?: unknown; page_id?: unknown; exact_lookup?: unknown; alias_hit?: unknown }>,
  queryText: string,
  queryTypes: readonly string[] | undefined,
  stopwords: ReadonlySet<string>,
  imageArm = false,
): CoverageRelevance {
  const terms = [...new Set(queryText.toLowerCase().match(FACT_WORD_RE) ?? [])]
    .filter(t => t.length >= 3 && !stopwords.has(t)).slice(0, 12);
  return {
    all: results.length === 0,
    types: [...new Set([...(queryTypes ?? []), ...results.flatMap(r => (typeof r.type === 'string' ? [r.type] : []))])],
    patterns: terms.map(t => `(^|[^[:alnum:]])${t.replace(/[.*+?^${}()|[\]\\]/g, m => `\\${m}`)}([^[:alnum:]]|$)`),
    pageIds: [...new Set(results.flatMap(r => (typeof r.page_id === 'number' ? [r.page_id] : [])))],
    exactTopPageId: results[0] && (results[0].exact_lookup || results[0].alias_hit === true) && typeof results[0].page_id === 'number' ? results[0].page_id : null,
    imageArm,
  };
}

/** The readiness probe's scope predicates over `pages p` (sources, visibility, kind, types, excluded prefixes), binding values through fragments. */
function coverageScopeFilters(scope: ProjectionReadinessScope, includeSource = true): SqlFragment {
  const filters = [sqlFragment`${trustedSql(pageReadFilter('p', { ...scope, sourceId: undefined, sourceIds: undefined, beforeDate: undefined, beforeDateInclusive: undefined }, [], true))}`];
  if (scope.beforeDate) {
    const op = trustedSql(scope.beforeDateInclusive ? '<=' : '<');
    filters.push(sqlFragment`COALESCE(p.effective_date, p.updated_at, p.created_at) ${op} ${scope.beforeDate}::text::timestamptz`);
  }
  if (includeSource) {
    if (scope.sourceIds) filters.push(sqlFragment`p.source_id = ANY(${scope.sourceIds}::text[])`);
    else if (scope.sourceId) filters.push(sqlFragment`p.source_id = ${scope.sourceId}`);
  }
  if (scope.pageKind) filters.push(sqlFragment`p.page_kind = ${scope.pageKind}`);
  if (scope.types) filters.push(sqlFragment`p.type = ANY(${scope.types}::text[])`);
  for (const prefix of (scope.excludeSlugPrefixes ?? []).filter(Boolean)) {
    if (prefix === RETIRED_ATOMS_EXCLUDE_PREFIX) {
      filters.push(sqlFragment`NOT (starts_with(p.slug, 'atoms/') AND strpos(p.slug, '/_') > 0)`);
    } else {
      filters.push(sqlFragment`LEFT(p.slug, LENGTH(${prefix}::text)) <> ${prefix}`);
    }
  }
  return joinFragments(filters, ' AND ');
}

/**
 * Pages in scope matching `where` (over `pages p` joined to `sources s` and `join`), up to the cap, and how many could affect the query.
 * `classed` also counts the could-affect images in the `sealable` or `reimport` class. Null when the count fails: unknown, never zero.
 * The classed count runs JIT off, as the readiness probe does (#8033): the class's per-page subplans and a remote caller's
 * visibility subplans lift its estimate past `jit_above_cost`, and on a large brain compiling them cost more than a second
 * on every search while the read itself took a fraction of that. The unclassed count stays a plain statement.
 */
async function countInScope(raw: EngineRawRead, scope: ProjectionReadinessScope, relevance: CoverageRelevance,
  join: SqlFragment, where: SqlFragment, classed = false, orderBy = sqlFragment``): Promise<ScopedCount | null> {
  const filters = coverageScopeFilters(scope);
  const could = sqlFragment`((${relevance.all}::boolean OR x.type = ANY(${relevance.types}::text[]) OR x.haystack ~ ANY(${relevance.patterns}::text[]) OR x.id = ANY(${relevance.pageIds}::int[]))
    AND (${relevance.imageArm}::boolean OR x.page_kind IS DISTINCT FROM 'image' OR x.id = ANY(${relevance.pageIds}::int[])))`;
  const top = relevance.exactTopPageId;
  try {
    const classGuard = classed ? sqlFragment` AND ${trustedSql(projectionClassSql('p', 's'))} NOT IN ('protected','archived')` : sqlFragment``;
    const { text, params } = renderFragment(sqlFragment`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE ${could})::int AS could_affect${classed ? sqlFragment`,
        count(*) FILTER (WHERE ${could} AND x.class IN ('sealable','reimport'))::int AS could_affect_images` : sqlFragment``}${top === null ? sqlFragment`` : sqlFragment`,
        EXISTS (SELECT 1 FROM pages p JOIN sources s ON s.id = p.source_id ${join} WHERE p.id = ${top}::int AND p.deleted_at IS NULL AND ${where}${classGuard}) AS top_counted`}
      FROM (SELECT p.id, p.type, p.page_kind, lower(COALESCE(p.title, '') || ' ' || p.slug) AS haystack${classed ? sqlFragment`, cls.class AS class` : sqlFragment``}
        FROM pages p JOIN sources s ON s.id = p.source_id ${join}${classed ? sqlFragment`
        CROSS JOIN LATERAL (SELECT ${trustedSql(projectionClassSql('p', 's'))} AS class OFFSET 0) cls` : sqlFragment``}
        WHERE p.deleted_at IS NULL AND ${where}${classed ? sqlFragment` AND cls.class NOT IN ('protected','archived')` : sqlFragment``} AND ${filters}
        ${orderBy}LIMIT ${COVERAGE_COUNT_CAP}) x`);
    const [row] = await raw<{ total: number | string; could_affect: number | string; could_affect_images?: number | string; top_counted?: boolean | null }>(
      text, params, classed ? { jitOff: true } : undefined,
    );
    const total = Number(row?.total), couldAffect = Number(row?.could_affect);
    if (!Number.isFinite(total) || !Number.isFinite(couldAffect)) return null;
    return { total, could_affect: couldAffect, capped: total >= COVERAGE_COUNT_CAP, ...(top === null ? {} : { top_counted: row?.top_counted === true }),
      ...(classed ? { could_affect_images: Number(row?.could_affect_images ?? 0) } : {}) };
  } catch {
    return null;
  }
}

/**
 * The pending pages the readiness probe found (unsealed, needing work) in the same scope.
 * Ordered by the `idx_pages_projection_waiting` key under `LIMIT` (matching `probeProjectionReadiness`):
 * Postgres has no column-to-column selectivity for `IS DISTINCT FROM`, so an unordered bounded scan
 * otherwise prices `idx_pages_source_id` or a sequential scan cheaper on sealed tables and after stale
 * `pg_statistic` survives `TRUNCATE`.
 */
export function countPendingProjectionPages(raw: EngineRawRead, scope: ProjectionReadinessScope, relevance: CoverageRelevance): Promise<ScopedCount | null> {
  return countInScope(raw, scope, relevance, sqlFragment``,
    sqlFragment`p.text_projection_revision IS DISTINCT FROM p.knowledge_revision AND p.text_projection_revision IS DISTINCT FROM ${ACTIVATION_SERVED_REVISION}::uuid`,
    true, sqlFragment`ORDER BY p.source_id, p.page_kind, p.slug `);
}

/**
 * Pages in scope held from embedding: a held or capped budget row that still applies, on a page no `embed_skip` marker keeps out of
 * embedding for good. Null on a brain with embeddings off on purpose, where a held page is no degradation.
 */
export function countEmbeddingHeldPages(raw: EngineRawRead, scope: ProjectionReadinessScope, relevance: CoverageRelevance): Promise<ScopedCount | null> {
  return countInScope(raw, scope, relevance, sqlFragment`JOIN page_embedding_budget b ON b.page_id = p.id`,
    sqlFragment`${trustedSql(budgetRowAppliesFilter('b', 'p'))} AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip')`);
}

/**
 * #9192: progress of the index rebuild an upgrade's activation queued (rows still queued with reason
 * `protocol_activation`), over the pages in scope: how many are done of the total, and the rate measured from the
 * start of the rebuild. Null when no such rebuild is running or the count fails.
 *
 * The rebuild runs while an activation row waits on a `text` page in scope: the resident drain rebuilds only those.
 * Rows left on images (`sealable`, `reimport`) wait for an operator, whom the pending-images notice already names,
 * so they never make a rebuild look like it runs for good. That check reads the queue first, on its own (#10367: a
 * materialized read, so its rows reach pages through the (source_id, slug) key; joined on incarnation alongside the
 * pages, the planner could pair every queued row with every page of a source list and filter on slug afterwards, about
 * 3 s a search while image rows sat in the queue). GST-6297: source and live-source predicates sit inside `queued`,
 * and each queued row resolves `k.id` through a scalar `pages_source_slug_key` range probe (`k.slug >= q.slug AND
 * k.slug <= q.slug ORDER BY k.source_id, k.slug LIMIT 1`) feeding `p.id = (...)` inside `LATERAL (... OFFSET 0)`
 * (the same PK fence as `projectionJobProbes`): `gin_trgm_ops` has no range operators or sort order so
 * `idx_pages_slug_trgm` can never be picked after autovacuum flushes its GIN pending list, and fetching `p` by
 * `pages_pkey` keeps the outer filter estimate at 1 row so `types`/`pageKind` + privacy subplans never flip onto
 * `BitmapAnd` or `idx_pages_type`. The count of every
 * page in scope, a read of the whole pages table, sits behind it (a filter on the outer row alone, so Postgres never
 * starts the scan when no rebuild runs): it runs only while the rebuild runs, never on every search. JIT off for the
 * same reason as the classed `countInScope`: the never-run count still prices into the estimate.
 */
export async function projectionRebuildProgress(raw: EngineRawRead, scope: ProjectionReadinessScope): Promise<ProjectionRebuildProgress | null> {
  const filters = coverageScopeFilters(scope);
  const startedFilters = coverageScopeFilters(scope, false);
  const queuedSourceFilter = scope.sourceIds
    ? sqlFragment` AND s.id = ANY(${scope.sourceIds}::text[])`
    : scope.sourceId
      ? sqlFragment` AND s.id = ${scope.sourceId}`
      : sqlFragment``;
  try {
    const { text, params } = renderFragment(sqlFragment`WITH queued AS MATERIALIZED (SELECT s.id AS source_id, j.slug, j.updated_at
          FROM page_projection_jobs j JOIN sources s ON s.incarnation = j.source_incarnation
          WHERE j.reason = 'protocol_activation' AND NOT s.archived${queuedSourceFilter}),
        started AS (SELECT EXTRACT(EPOCH FROM now() - min(q.updated_at))::float8 AS seconds
        FROM queued q CROSS JOIN LATERAL (SELECT 1
          FROM pages p
          WHERE p.id = (SELECT k.id FROM pages k
            WHERE k.source_id = q.source_id AND k.slug >= q.slug AND k.slug <= q.slug
            ORDER BY k.source_id, k.slug LIMIT 1)
            AND p.deleted_at IS NULL AND (p.page_kind IS DISTINCT FROM 'image' OR p.body_storage = 'segmented') AND ${startedFilters}
          OFFSET 0) p)
      SELECT started.seconds, c.total, c.done FROM started, LATERAL (SELECT count(p.id)::int AS total,
          count(p.id) FILTER (WHERE p.text_projection_revision IS NOT DISTINCT FROM p.knowledge_revision)::int AS done
        FROM pages p JOIN sources s ON s.id = p.source_id
        WHERE started.seconds IS NOT NULL AND p.deleted_at IS NULL AND ${trustedSql(projectionClassSql('p', 's'))} NOT IN ('protected','archived') AND ${filters}) c`);
    const [row] = await raw<{ seconds: number | null; total: number; done: number }>(text, params, { jitOff: true });
    if (row?.seconds === null || row?.seconds === undefined) return null;
    const done = Number(row.done), total = Number(row.total), seconds = Number(row.seconds);
    return { done, total, pages_per_second: seconds > 0 && done > 0 ? done / seconds : null };
  } catch {
    return null;
  }
}

/** The generation the readiness cache depends on, or null while a page write is in flight. */
export async function readProjectionReadinessGeneration(raw: EngineRawRead): Promise<string | null> {
  try {
    const [row] = await raw<{ generation: string | null; quiescent: boolean }>(
      `SELECT (SELECT last_value FROM page_generation_clock_seq)::text || '/' || pg_relation_filenode('pages')::text || '/'
          || md5(COALESCE((SELECT string_agg(id || ':' || archived::text, ',' ORDER BY id) FROM sources), '')) AS generation,
        pg_snapshot_xmin(pg_current_snapshot()) = pg_snapshot_xmax(pg_current_snapshot()) AS quiescent`);
    return row?.quiescent === true && typeof row.generation === 'string' ? row.generation : null;
  } catch {
    return null;
  }
}

/** The readiness row for a scope. Throws when the database read cannot produce a boolean. */
export async function readProjectionReadiness(raw: EngineRawRead, scope: ProjectionReadinessScope): Promise<{ pending: boolean; by_design: boolean }> {
  const filters = coverageScopeFilters(scope);
  const unsealed = (cond: SqlFragment) => sqlFragment`(SELECT true FROM pages p JOIN sources s ON s.id = p.source_id
      WHERE p.deleted_at IS NULL
        AND p.text_projection_revision IS DISTINCT FROM p.knowledge_revision
        AND p.text_projection_revision IS DISTINCT FROM ${ACTIVATION_SERVED_REVISION}::uuid
        AND ${filters} AND ${cond}
      ORDER BY p.source_id, p.page_kind, p.slug LIMIT 1) IS NOT NULL`;
  const cls = trustedSql(projectionClassSql('p', 's'));
  const { text, params } = renderFragment(sqlFragment`WITH r AS MATERIALIZED (SELECT ${unsealed(sqlFragment`${cls} NOT IN ('protected','archived')`)} AS pending)
    SELECT r.pending, CASE WHEN r.pending THEN false ELSE ${unsealed(sqlFragment`${cls} IN ('protected','archived')`)} END AS by_design FROM r`);
  const rows = await raw<{ pending: unknown; by_design: unknown }>(text, params, { jitOff: true });
  if (typeof rows[0]?.pending !== 'boolean') throw new Error('Invalid readiness result');
  return { pending: rows[0].pending, by_design: rows[0].by_design === true };
}

/**
 * The readiness row and generation read through an engine's own `executeRaw` — the transport these reads ran on
 * master before the typed members. `probeProjectionReadiness` (search/projection-readiness.ts) falls back here for
 * an engine that does not serve the typed member (an engine built before it, or a partial engine in a test), so
 * no raw-SQL call site grows outside engine-sql. The raw read throws when the engine has no executeRaw either.
 */
type EngineWithOptionalRaw = { executeRaw?: BrainEngine['executeRaw'] };
function viaRaw(engine: EngineWithOptionalRaw): EngineRawRead {
  return (sql, params, opts) => {
    if (typeof engine.executeRaw !== 'function') return Promise.reject(new TypeError('no executeRaw on this engine'));
    return engine.executeRaw(sql, params, opts);
  };
}

/** The readiness row read through an engine's own `executeRaw` (see `EngineWithOptionalRaw`). */
export function readProjectionReadinessViaRaw(engine: EngineWithOptionalRaw, scope: ProjectionReadinessScope): Promise<{ pending: boolean; by_design: boolean }> {
  return readProjectionReadiness(viaRaw(engine), scope);
}

/** The generation read through an engine's own `executeRaw` (see `EngineWithOptionalRaw`). */
export function readProjectionReadinessGenerationViaRaw(engine: EngineWithOptionalRaw): Promise<string | null> {
  return readProjectionReadinessGeneration(viaRaw(engine));
}
