/**
 * The index walk for a search with a type or date filter on a large Postgres brain.
 *
 * The joined statement leaves such a search to the planner, which scores every chunk the filter keeps. On a brain of a
 * million chunks a filter that keeps a tenth of them means reading over 100,000 vectors, so with a cold cache the search
 * ran into the 8 s vector deadline and came back without vector results. Walking the vector index in distance order and
 * dropping the rows outside the filter reads a few thousand. The walk is the unfiltered search's own statement with the
 * caller's filters and visibility rules in it.
 */
import type { SearchOpts } from '../types.ts';
import { pageSatisfiesDateBounds } from './date-bounds.ts';
import { recordSearchArmAttempt, recordSearchArmSuccess, recordSpeculativeVectorTimeout } from './outcome-telemetry.ts';
import { emitVectorCascadeEvent, VECTOR_TOTAL_DEADLINE_MS, type VectorCascadeState } from './vector-fallback-admission.ts';
import { INDEX_WALK_WIDEN_FACTOR, POOL_MAX_SCAN_TUPLES, recordPartialWalkRows, type VectorPoolAttempt, type VectorPoolBatch } from './vector-pool.ts';
import { DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS, FILTERED_WALK_MIN_SHARE, hasFilteredWalkShape, scopeSourceIds, type VectorSearchStatement } from './vector-statement.ts';

/** Rows of the index the first, quick walk orders, about 3,000 blocks with a cold cache; also the walk after a joined statement that ran out of time. */
export const FILTERED_WALK_NEAR_ROWS = 500;

const SAMPLE_BLOCKS = 200;
const SAMPLE_REFRESH_MS = 600_000;
const SAMPLE_RETRY_MS = 30_000;
/** How long a search waits for the first sample; the read itself may take FILTER_SAMPLE_TIMEOUT_MS. */
const SAMPLE_WAIT_MS = 1_000;
export const FILTER_SAMPLE_TIMEOUT_MS = 10_000;

/**
 * The pages behind the chunks of a few hundred random blocks, none on a brain below the walk's size. Chunks, not
 * pages: a few long conversations can hold a tenth of a brain's chunks, which page statistics can't show.
 */
export const FILTER_SAMPLE_SQL = `SELECT p.type, p.source_id, p.effective_date, p.updated_at, p.created_at
    FROM content_chunks c TABLESAMPLE SYSTEM ((
      SELECT CASE WHEN reltuples < ${DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS} THEN 0 ELSE LEAST(100, ${SAMPLE_BLOCKS * 100}.0 / GREATEST(relpages, 1)) END
      FROM pg_class WHERE oid = 'content_chunks'::regclass))
    -- chunk-visibility-ok: a statistics sample; only the share of rows a filter keeps leaves this module
    CROSS JOIN LATERAL (SELECT pg.type, pg.source_id, pg.effective_date, pg.updated_at, pg.created_at FROM pages pg WHERE pg.id = c.page_id OFFSET 0) p`;

export interface FilterSampleRow { type: string; source_id: string; effective_date: Date | string | null; updated_at: Date | string | null; created_at: Date | string | null }

/** The share of sampled chunks the type, date and source filters keep together; unset without a sample or a match. */
export function sampledFilterShare(sample: FilterSampleRow[] | undefined, opts?: SearchOpts): number | undefined {
  if (!sample?.length || !hasFilteredWalkShape(opts)) return undefined;
  const sources = scopeSourceIds(opts);
  const kept = sample.filter(page => (!opts.type || page.type === opts.type)
    && (!opts.types?.length || opts.types.includes(page.type as never))
    && (!sources || sources.includes(page.source_id))
    && pageSatisfiesDateBounds(page, opts)).length;
  return kept > 0 ? kept / sample.length : undefined;
}

/**
 * The engine's sample. The first filtered search waits for it, but only briefly: a slow disk finishes it in the
 * background. Later searches get the last completed sample while an old one is read again. A failed read keeps the last
 * sample and is retried soon; without a sample the joined statement runs.
 * A caller with no `read` (a search inside a transaction) only reads the cache.
 */
export function filterSampleLoader(): (opts?: SearchOpts, read?: () => Promise<FilterSampleRow[]>) => Promise<number | undefined> {
  let last: FilterSampleRow[] | undefined, due = -Infinity, reading: Promise<void> | undefined;
  return async (opts, read) => {
    if (!hasFilteredWalkShape(opts)) return undefined;
    if (read && !reading && performance.now() >= due) {
      reading = read().then(rows => { last = rows; return SAMPLE_REFRESH_MS; }, () => SAMPLE_RETRY_MS)
        .then(wait => { due = performance.now() + wait; reading = undefined; });
    }
    if (read && !last && reading) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([reading, new Promise<void>(resolve => { timer = setTimeout(resolve, SAMPLE_WAIT_MS); })]);
      clearTimeout(timer);
    }
    return sampledFilterShare(last, opts);
  };
}

/**
 * One filtered-walk attempt. The scan cap counts rows the index visits, not rows it returns: a lower one loses near
 * pages. `hnsw.ef_search` follows the window alone (postgres-engine.ts), so the scan reads on only while the window
 * isn't full; sized for the rows the filter may drop, as in the unfiltered walk, it read up to four times the blocks.
 */
function walkAttempt(innerLimit: number, remainingMs: number): VectorPoolAttempt {
  return { innerLimit, maxScanTuples: POOL_MAX_SCAN_TUPLES, remainingMs, exact: false, filteredWalk: true };
}

/** The walk comes before the joined statement; under FILTERED_WALK_MIN_SHARE it only follows one that ran out of time. */
export function filteredWalkRunsFirst(stmt: Pick<VectorSearchStatement, 'filteredWalkSql' | 'filterShare'>): boolean {
  return !!stmt.filteredWalkSql && (stmt.filterShare ?? 0) >= FILTERED_WALK_MIN_SHARE;
}

/** The walk after a joined statement that ran out of time: a few nearest pages instead of none. */
export function lastFilteredWalk(stmt: Pick<VectorSearchStatement, 'indexWalkOverfetch'>, remainingMs: number): VectorPoolAttempt {
  return walkAttempt(Math.ceil(FILTERED_WALK_NEAR_ROWS / stmt.indexWalkOverfetch), remainingMs);
}

/**
 * Runs the statement's filtered walk before the pool, for a filter wide enough. Quick walks over the nearest rows come
 * first, each twice as far as the last over blocks that one loaded, and their pages are kept in case nothing else
 * finishes in time. Then the walk goes on until the search's whole window is full, and once more over a wider one when the window held too few pages (long pages crowd it). A full window that
 * fills the limit is the answer. Null leaves the rest of the shared deadline to the joined statement; with none left the
 * pool returns the kept pages and reports them as incomplete.
 * The walk cooldown stays out of it: it protects the unfiltered walk, and these timeouts say nothing about that one.
 */
export async function searchFilteredWalk(
  stmt: Pick<VectorSearchStatement, 'filteredWalkSql' | 'filterShare' | 'innerLimit' | 'indexWalkOverfetch'>,
  limit: number,
  run: (attempt: VectorPoolAttempt) => Promise<VectorPoolBatch>,
  cascade?: VectorCascadeState,
): Promise<Record<string, unknown>[] | null> {
  if (!filteredWalkRunsFirst(stmt)) return null;
  const deadline = cascade?.deadline ?? performance.now() + VECTOR_TOTAL_DEADLINE_MS;
  const windows = [stmt.innerLimit, stmt.innerLimit * INDEX_WALK_WIDEN_FACTOR];
  const near: number[] = [];
  for (let window = Math.ceil(FILTERED_WALK_NEAR_ROWS * stmt.filterShare!); window * 2 <= stmt.innerLimit; window *= 2) near.push(window);
  for (const innerLimit of [...near, ...windows]) {
    const remainingMs = Math.floor(deadline - performance.now());
    if (remainingMs <= 0) return null;
    recordSearchArmAttempt('vector_index_walk');
    emitVectorCascadeEvent(cascade, { kind: 'walk_start', innerLimit, remainingMs });
    const startedAt = performance.now();
    const elapsedMs = () => Math.max(0, Math.round(performance.now() - startedAt));
    let batch: VectorPoolBatch;
    try {
      batch = await run(walkAttempt(innerLimit, remainingMs));
    } catch (error) {
      if ((error as { code?: string }).code !== '57014') throw error;
      recordSpeculativeVectorTimeout('index_walk');
      emitVectorCascadeEvent(cascade, { kind: 'walk_timeout', innerLimit, remainingMs, elapsedMs: elapsedMs(), bypassArmed: false });
      return null;
    }
    emitVectorCascadeEvent(cascade, { kind: 'walk_ok', innerLimit, rows: batch.rows.length, candidatePool: batch.candidatePool, elapsedMs: elapsedMs() });
    recordPartialWalkRows(cascade, batch, innerLimit);
    if (innerLimit < stmt.innerLimit) continue;
    if (batch.candidatePool < stmt.innerLimit) return null;
    if (batch.rows.length >= limit) {
      recordSearchArmSuccess('vector');
      return batch.rows;
    }
  }
  return null;
}
