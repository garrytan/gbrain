import type { SearchOpts } from '../types.ts';
import type { VectorSearchStatement } from './vector-statement.ts';
import { isTimeoutError } from './hybrid/degraded.ts';
import {
  recordSearchArmAttempt,
  recordSearchArmStatus,
  recordSearchArmSuccess,
  recordSpeculativeVectorTimeout,
  recordVectorPoolUnderfilled,
} from './outcome-telemetry.ts';

export interface VectorPoolBatch {
  rows: Record<string, unknown>[];
  /** Raw candidate rows the window returned; a short window means the index ran dry. */
  candidatePool: number;
  /** Candidates that passed the content-freshness filter outside the CTE; defaults to `candidatePool`. */
  eligiblePool?: number;
  exhausted?: boolean;
}

export interface VectorPoolAttempt {
  innerLimit: number;
  maxScanTuples: number;
  remainingMs: number;
  exact: boolean;
  /** Run the statement's `indexWalkSql` with INDEX_WALK_SETTINGS instead of `sql`. */
  indexWalk?: boolean;
  /** Run the statement's `scopeScanSql` instead of `sql`. */
  scopeScan?: boolean;
}

/**
 * Times the index walk widens its window (x4 each) when a full window held
 * enough fresh chunks to fill the limit but too few pages: the nearest
 * chunks crowd into a few long pages. 250 -> 1,000 -> 4,000 for a 50-row
 * search. The joined statement the pool would run instead can plan the
 * private-page rule as a full page filter rescanned per candidate (2-3 s per
 * attempt at 50k pages), so its escalations ran into the 8 s vector deadline.
 */
export const INDEX_WALK_ESCALATIONS = 2;
export const INDEX_WALK_ATTEMPT_BUDGET_MS = 2_000;
export const INDEX_WALK_WIDEN_FACTOR = 4;
/**
 * Maximum prior walk-attempt duration that still justifies a speculative 4x
 * window widening inside INDEX_WALK_ATTEMPT_BUDGET_MS. When a 1x walk already
 * consumed >= 1/4 of the 2,000 ms budget under contention, widening 4x would
 * project past 2,000 ms and cancel with 57014, so hand off directly to
 * scopeScanSql or the 8,000 ms searchVectorPool instead (GST-7032).
 */
export const INDEX_WALK_ESCALATION_MAX_ATTEMPT_MS = INDEX_WALK_ATTEMPT_BUDGET_MS / INDEX_WALK_WIDEN_FACTOR;

/**
 * Tuple scan budget for an index-walk or scope-scan attempt: covers the
 * over-fetched window up to POOL_MAX_SCAN_TUPLES so escalated narrow-scope
 * walks cannot scan unboundedly past pgvector's 20,000-tuple cap inside the
 * 2,000 ms speculative budget.
 */
export function indexWalkMaxScanTuples(innerLimit: number, overfetch: number): number {
  return Math.min(POOL_MAX_SCAN_TUPLES, Math.max(2_000, innerLimit * overfetch));
}

/**
 * Runs the statement's index walk, then its scope scan (each when present),
 * before the pool. Walk rows answer the search when its window is full and
 * they fill the limit; a full window whose fresh chunks could fill the limit
 * but whose pages fall short widens (INDEX_WALK_ESCALATIONS) while the prior
 * attempt stayed below INDEX_WALK_ESCALATION_MAX_ATTEMPT_MS. Scope-scan rows
 * answer when they fill the limit or the scope ran out of eligible chunks (a
 * short window). Otherwise, or past an attempt's 2 s budget, this returns
 * null and the caller runs the pool.
 */
export async function searchIndexWalk(
  stmt: Pick<VectorSearchStatement, 'indexWalkSql' | 'scopeScanSql' | 'innerLimit' | 'indexWalkOverfetch'>,
  limit: number,
  run: (attempt: VectorPoolAttempt) => Promise<VectorPoolBatch>,
): Promise<Record<string, unknown>[] | null> {
  const attempt = async (kind: { indexWalk: true } | { scopeScan: true }, innerLimit = stmt.innerLimit) => {
    recordSearchArmAttempt('indexWalk' in kind ? 'vector_index_walk' : 'vector_scope_scan');
    try {
      return await run({
        innerLimit,
        maxScanTuples: indexWalkMaxScanTuples(innerLimit, stmt.indexWalkOverfetch),
        remainingMs: INDEX_WALK_ATTEMPT_BUDGET_MS,
        exact: false,
        ...kind,
      });
    } catch (error) {
      if ((error as { code?: string }).code === '57014') {
        recordSpeculativeVectorTimeout('indexWalk' in kind ? 'index_walk' : 'scope_scan');
        return null;
      }
      throw error;
    }
  };
  if (stmt.indexWalkSql) {
    for (let innerLimit = stmt.innerLimit, escalations = 0; ; escalations++) {
      const startedAt = performance.now();
      const batch = await attempt({ indexWalk: true }, innerLimit);
      const elapsedMs = performance.now() - startedAt;
      if (!batch || batch.candidatePool < innerLimit) break;
      if (batch.rows.length >= limit) {
        recordSearchArmSuccess('vector');
        return batch.rows;
      }
      const nextInnerLimit = Math.min(innerLimit * INDEX_WALK_WIDEN_FACTOR, POOL_MAX_SCAN_TUPLES);
      if (
        (batch.eligiblePool ?? batch.candidatePool) < limit ||
        escalations >= INDEX_WALK_ESCALATIONS ||
        elapsedMs >= INDEX_WALK_ESCALATION_MAX_ATTEMPT_MS ||
        nextInnerLimit <= innerLimit
      ) break;
      innerLimit = nextInnerLimit;
    }
  }
  if (stmt.scopeScanSql) {
    const batch = await attempt({ scopeScan: true });
    if (batch && (batch.rows.length >= limit || batch.candidatePool < stmt.innerLimit)) {
      recordSearchArmSuccess('vector');
      return batch.rows;
    }
  }
  return null;
}

/**
 * `hnsw.max_scan_tuples` for every pooled attempt: pgvector's own default.
 * A filtered pooled attempt asks for `innerLimit` eligible chunks and is
 * accepted once they cover `limit` pages, so its scan budget decides how far
 * it can reach. At 2,000 tuples a 10% source or visibility filter found about
 * 200 eligible chunks: enough pages to be accepted, too shallow to hold the
 * true neighbours. At 20,000 the window fills down to about 1% selectivity
 * at limit 50: 10%-filter recall@50 rose from 0.52-0.63 to 0.96-0.99 on 1M and
 * 2M synthetic chunks and from 0.77 to 0.97 on 1M voyage-4 chunks under a
 * random filter, for 16 to 36 ms more p50 (docs/eval/hnsw-scale-bench.md).
 * An unfiltered scan stops at its LIMIT long before either budget, so only
 * filtered searches pay for the deeper visit.
 */
export const POOL_MAX_SCAN_TUPLES = 20_000;

export function remainingVectorBudget(deadline: number): number {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw Object.assign(new Error('Vector candidate deadline exhausted'), { code: '57014' });
  return remaining;
}

/**
 * The pooled attempts, widening the window x4 up to three times, then (Postgres,
 * indexed) the exact fallback. `hnswOrdered` says the attempts can only be
 * ordered by an iterative HNSW scan (HNSW_ORDERED_POOL_SETTINGS): a short
 * window then means the scan reached `hnsw.max_scan_tuples`, which a wider
 * window does not raise, so the exact fallback comes next with the rest of the
 * deadline. A non-iterative scan stops at `ef_search`, which widening raises,
 * so it keeps widening.
 */
export async function searchVectorPool(
  limit: number,
  initialLimit: number,
  iterative: boolean,
  indexed: boolean,
  engine: 'postgres' | 'pglite',
  run: (attempt: VectorPoolAttempt) => Promise<VectorPoolBatch>,
  hasMore: (pool: number, remainingMs: number) => Promise<boolean>,
  onMeta: SearchOpts['onVectorPoolMeta'],
  hnswOrdered = false,
): Promise<Record<string, unknown>[]> {
  const deadline = performance.now() + 8_000;
  const remaining = () => Math.max(0, Math.floor(deadline - performance.now()));
  let batch: VectorPoolBatch = { rows: [], candidatePool: 0 };
  let innerLimit = initialLimit;
  let escalations = 0;
  let exactFallback = false;
  let reason: 'candidate_budget' | 'iterative_scan_unavailable' | 'deadline' =
    indexed && !iterative ? 'iterative_scan_unavailable' : 'candidate_budget';
  try {
    for (;;) {
      if (remaining() === 0) { reason = 'deadline'; break; }
      recordSearchArmAttempt('vector_pool');
      batch = await run({ innerLimit, maxScanTuples: POOL_MAX_SCAN_TUPLES, remainingMs: remaining(), exact: false });
      if (batch.rows.length >= limit) {
        recordSearchArmSuccess('vector');
        return batch.rows;
      }
      if (batch.candidatePool < innerLimit) {
        if (!indexed) {
          recordSearchArmSuccess('vector');
          return batch.rows;
        }
        if (remaining() === 0) { reason = 'deadline'; break; }
        if (!(await hasMore(batch.eligiblePool ?? batch.candidatePool, remaining()))) {
          recordSearchArmSuccess('vector');
          return batch.rows;
        }
        if (hnswOrdered) break;
      }
      if (escalations >= 3 || (indexed && !iterative)) break;
      innerLimit = Math.min(innerLimit * 4, Math.max(initialLimit, 20_000));
      escalations++;
    }
    if (engine === 'postgres' && indexed && remaining() > 0) {
      exactFallback = true;
      recordSearchArmAttempt('vector_exact');
      batch = await run({ innerLimit, maxScanTuples: POOL_MAX_SCAN_TUPLES, remainingMs: remaining(), exact: true });
      if (batch.rows.length >= limit || batch.exhausted) {
        recordSearchArmSuccess('vector');
        return batch.rows;
      }
      reason = remaining() === 0 ? 'deadline' : 'candidate_budget';
    }
  } catch (error) {
    if (engine !== 'postgres' || (error as { code?: string }).code !== '57014') {
      recordSearchArmStatus('vector', isTimeoutError(error) ? 'timeout' : 'error');
      throw error;
    }
    reason = 'deadline';
  }
  if (reason === 'deadline') recordSearchArmStatus('vector', 'timeout');
  recordVectorPoolUnderfilled();
  onMeta?.({ underfilled: true, incomplete: true, reason, escalations, innerLimit, candidatePool: batch.candidatePool, exactFallback });
  return batch.rows;
}

export function readVectorPool(rows: Record<string, unknown>[]): VectorPoolBatch {
  const batch: VectorPoolBatch = {
    rows: rows.filter(row => row.page_id != null),
    candidatePool: Number(rows[0]?.candidate_pool ?? 0),
  };
  if (rows[0]?.eligible_pool != null) batch.eligiblePool = Number(rows[0].eligible_pool);
  return batch;
}
