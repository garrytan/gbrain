/**
 * Bounded index-backed narrow-date scope detection for vector search (GST-6663).
 *
 * Calendar-date rescue (gbrain#11414) and caller date filters often target a
 * narrow window (days/weeks: < 1% of pages, tens to a few thousand chunks).
 * Without a narrow-date exact scope scan, date-bounded searchVector walks HNSW
 * (hitting max_scan_tuples), runs hasMoreSql, and escalates to a full
 * content_chunks sequential scan + sort.
 *
 * Uses the existing `pages_coalesce_date_idx` expression index
 * `COALESCE(effective_date, updated_at)` with an exact NULL fallback to
 * `created_at` (matching `COALESCE(effective_date, updated_at, created_at)`
 * for every row and constant-folded by Postgres when `updated_at NOT NULL`).
 */
import type { SearchOpts } from '../types.ts';
import { hnswIndexExpected } from '../vector-index.ts';
import { normalizeEngineColumn } from './embedding-column.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isDatetimeInputError } from '../utils.ts';
import type { VectorScope } from './vector-statement.ts';

/** Maximum live pages in a date window eligible for exact date-scope scan; probe stops one past it. */
export const DATE_SCOPE_MAX_PAGES = 4_000;

/** Maximum estimated chunks in a narrow date window eligible for exact date-scope scan (matches SCOPE_SCAN_FIRST_MAX_CHUNKS). */
export const DATE_SCOPE_SCAN_MAX_CHUNKS = 25_000;

/** Mirrors SCOPE_SCAN_MAX_SHARE / SCOPE_SCAN_MAX_CHUNKS / SCOPE_CHUNK_SAMPLE_PAGES without a runtime circular import. */
const DATE_SCOPE_MAX_SHARE = 0.3;
const SOURCE_SCOPE_SCAN_MAX_CHUNKS = 120_000;
const DATE_SCOPE_SAMPLE_PAGES = 400;

/** Statement timeout (ms) bounding the narrow-date probe on Postgres. */
export const DATE_SCOPE_PROBE_TIMEOUT_MS = 2_000;

export interface DateScopeProbeRow {
  pages: number | string;
  sampled: number | string;
  sample_chunks: number | string;
  all_pages: number | string;
}

/**
 * Index-backed date predicate matching `COALESCE(p.effective_date, p.updated_at, p.created_at)`
 * while driving `pages_coalesce_date_idx` on `COALESCE(p.effective_date, p.updated_at)`.
 * When both bounds are present, combines them into one range conjunction so Postgres executes
 * one B-tree range scan.
 */
export function buildIndexedDateFilter(
  opts: Pick<SearchOpts, 'afterDate' | 'afterDateInclusive' | 'beforeDate' | 'beforeDateInclusive'> | undefined,
  afterParam: string | undefined,
  beforeParam: string | undefined,
): string {
  const afterOp = opts?.afterDateInclusive ? '>=' : '>';
  const beforeOp = opts?.beforeDateInclusive ? '<=' : '<';
  const coalParts: string[] = [];
  const createdParts: string[] = [];
  if (afterParam) {
    const bound = `${afterParam}::text::timestamptz`;
    coalParts.push(`COALESCE(p.effective_date, p.updated_at) ${afterOp} ${bound}`);
    createdParts.push(`p.created_at ${afterOp} ${bound}`);
  }
  if (beforeParam) {
    const bound = `${beforeParam}::text::timestamptz`;
    coalParts.push(`COALESCE(p.effective_date, p.updated_at) ${beforeOp} ${bound}`);
    createdParts.push(`p.created_at ${beforeOp} ${bound}`);
  }
  if (coalParts.length === 0) return '';
  return `AND ((${coalParts.join(' AND ')}) OR (p.effective_date IS NULL AND p.updated_at IS NULL AND ${createdParts.join(' AND ')}))`;
}

/**
 * Bounded probe counting up to `DATE_SCOPE_MAX_PAGES + 1` live pages in the date window
 * via `pages_coalesce_date_idx`, sampling up to `SCOPE_CHUNK_SAMPLE_PAGES` of them to
 * estimate chunks only when the window fits within the page cap.
 */
export function buildDateScopeProbe(
  opts: Pick<SearchOpts, 'afterDate' | 'afterDateInclusive' | 'beforeDate' | 'beforeDateInclusive'> | undefined,
): { sql: string; params: unknown[] } | null {
  if (!opts?.afterDate && !opts?.beforeDate) return null;
  const params: unknown[] = [];
  const bind = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const afterParam = opts.afterDate ? bind(opts.afterDate) : undefined;
  const beforeParam = opts.beforeDate ? bind(opts.beforeDate) : undefined;
  const capParam = bind(DATE_SCOPE_MAX_PAGES);
  const dateFilter = buildIndexedDateFilter(opts, afterParam, beforeParam);
  // chunk-visibility-ok: planner size estimate; staged rows only nudge the sample count
  const sql = `WITH date_pages AS MATERIALIZED (
      SELECT p.id FROM pages p
      WHERE p.deleted_at IS NULL
        ${dateFilter}
      LIMIT ${capParam}::int + 1
    ),
    total AS (SELECT count(*)::int AS pages FROM date_pages),
    sample AS (SELECT id FROM date_pages, total WHERE total.pages <= ${capParam}::int AND (hashint4(id) & 2147483647) % GREATEST(1, total.pages / ${DATE_SCOPE_SAMPLE_PAGES}) = 0)
    SELECT (SELECT pages FROM total) AS pages,
      (SELECT count(*)::int FROM sample) AS sampled,
      (SELECT count(*)::int FROM content_chunks WHERE page_id = ANY(ARRAY(SELECT id FROM sample))) AS sample_chunks,
      (SELECT reltuples::float8 FROM pg_class WHERE oid = 'pages'::regclass) AS all_pages`;
  return { sql, params };
}

/** Convert a bounded probe row into a qualifying narrow-date VectorScope, or undefined to keep the pooled path. */
export function dateScopeFromProbe(row: DateScopeProbeRow | undefined): VectorScope | undefined {
  if (!row) return undefined;
  const pages = Number(row.pages ?? 0);
  const allPages = Number(row.all_pages ?? -1);
  if (!(allPages > 0) || !Number.isFinite(pages) || pages < 0 || pages > DATE_SCOPE_MAX_PAGES) return undefined;
  const share = Math.min(1, pages / allPages);
  if (share >= DATE_SCOPE_MAX_SHARE) return undefined;
  if (pages === 0) return { share: 0, chunks: 0 };
  const sampled = Number(row.sampled ?? 0);
  const sampleChunks = Number(row.sample_chunks ?? 0);
  if (!(sampled > 0) || !Number.isFinite(sampleChunks) || sampleChunks < 0) return undefined;
  const chunks = Math.round((pages * sampleChunks) / sampled);
  if (chunks > DATE_SCOPE_SCAN_MAX_CHUNKS) return undefined;
  return { share, chunks };
}

function isAbortLike(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown };
  return e.name === 'AbortError' || e.code === 'ABORT_ERR' || e.code === 'ERR_ABORTED';
}

/**
 * Run the bounded narrow-date probe when a date-bounded relaxed HNSW search is not
 * already covered by a small source scope scan. Rethrows invalid-datetime, capability,
 * and abort errors; fails open to undefined on probe timeout or transient planner errors.
 */
export async function probeDateVectorScope(
  opts: SearchOpts | undefined,
  scope: VectorScope | undefined,
  inPageTransaction: boolean,
  exec: (sql: string, params: unknown[]) => Promise<DateScopeProbeRow[]>,
): Promise<VectorScope | undefined> {
  if (inPageTransaction || (!opts?.afterDate && !opts?.beforeDate) || opts?.vectorLegacyGuard === true) return undefined;
  const resolvedCol = normalizeEngineColumn(opts?.embeddingColumn);
  if (resolvedCol.name !== 'embedding' || !hnswIndexExpected(resolvedCol.type, resolvedCol.dimensions)) return undefined;
  if (scope && scope.share < DATE_SCOPE_MAX_SHARE && scope.chunks !== undefined && scope.chunks <= SOURCE_SCOPE_SCAN_MAX_CHUNKS) {
    return undefined;
  }
  const probe = buildDateScopeProbe(opts);
  if (!probe) return undefined;
  try {
    const rows = await exec(probe.sql, probe.params);
    return dateScopeFromProbe(rows[0]);
  } catch (err: unknown) {
    if (isDatetimeInputError(err) || isAbortLike(err)) throw err;
    rethrowCapabilityRefusal(err);
    return undefined;
  }
}
