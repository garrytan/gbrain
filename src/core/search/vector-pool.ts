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
import {
  VECTOR_SERIALIZED_POOL_EXECUTION_FLOOR_MS,
  VECTOR_TOTAL_DEADLINE_MS,
  createVectorCascadeState,
  emitVectorCascadeEvent,
  vectorFallbackAdmissionFor,
  VectorFallbackAdmission,
  type VectorCascadeEvent,
  type VectorCascadeState,
  type VectorFallbackAdmissionConfig,
} from './vector-fallback-admission.ts';

export {
  VECTOR_BOUNDED_FALLBACK_KEY,
  VECTOR_BOUNDED_FALLBACK_DEFAULT,
  VECTOR_BOUNDED_FALLBACK_CACHE_TTL_MS,
  parseVectorBoundedFallback,
  vectorBoundedFallbackValueProblem,
  invalidateVectorBoundedFallback,
  resolveVectorBoundedFallbackMode,
  resolveVectorCascadeState,
  configureVectorFallbackAdmission,
  type VectorBoundedFallbackMode,
  VECTOR_TOTAL_DEADLINE_MS,
  VECTOR_POST_TIMEOUT_POOL_MAX_CONCURRENT,
  VECTOR_EXACT_FALLBACK_MAX_CONCURRENT,
  VECTOR_FALLBACK_MAX_QUEUE_DEPTH,
  VECTOR_FALLBACK_MAX_QUEUE_WAIT_MS,
  VECTOR_FALLBACK_MIN_EXECUTION_MS,
  VECTOR_WALK_BYPASS_COOLDOWN_MS,
  VECTOR_WALK_BYPASS_MAX_COOLDOWN_MS,
  VECTOR_WALK_OVERRUN_THRESHOLD_MS,
  VECTOR_SERIALIZED_POOL_EXECUTION_FLOOR_MS,
  VECTOR_WALK_TIMEOUT_BURST_WINDOW_MS,
  VECTOR_WALK_TIMEOUT_BURST_COUNT,
  createVectorCascadeState,
  emitVectorCascadeEvent,
  vectorFallbackAdmissionFor,
  VectorFallbackAdmission,
  type VectorCascadeEvent,
  type VectorCascadeState,
  type VectorFallbackAdmissionConfig,
  type VectorFallbackPermit,
} from './vector-fallback-admission.ts';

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
  /** Run the statement's `filteredWalkSql` with INDEX_WALK_SETTINGS instead of `sql`. */
  filteredWalk?: boolean;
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
/** For a walk over the sign-bit index: after a restart it also loads that index, which the next searches then find in memory. */
export const BITS_WALK_ATTEMPT_BUDGET_MS = 4_000;
export const INDEX_WALK_WIDEN_FACTOR = 4;

/**
 * Tuple scan budget for an index-walk or scope-scan attempt: covers the
 * over-fetched window up to POOL_MAX_SCAN_TUPLES so escalated narrow-scope
 * walks cannot scan unboundedly past pgvector's 20,000-tuple cap inside the
 * 2,000 ms speculative budget.
 */
export function indexWalkMaxScanTuples(innerLimit: number, overfetch: number): number {
  return Math.min(POOL_MAX_SCAN_TUPLES, Math.max(2_000, innerLimit * overfetch));
}

export function recordPartialWalkRows(
  cascade: VectorCascadeState | undefined,
  batch: VectorPoolBatch,
  innerLimit: number,
): void {
  if (!cascade || batch.rows.length <= cascade.partialRows.length) return;
  cascade.partialRows = batch.rows;
  cascade.partialCandidatePool = batch.candidatePool;
  cascade.partialInnerLimit = innerLimit;
}

/**
 * Runs the statement's index walk, then its scope scan (each when present),
 * before the pool. Walk rows answer the search when its window is full and
 * they fill the limit; a full window whose fresh chunks could fill the limit
 * but whose pages fall short widens (INDEX_WALK_ESCALATIONS, up to
 * POOL_MAX_SCAN_TUPLES). Scope-scan rows answer when they fill the limit or
 * the scope ran out of eligible chunks (a short window). Otherwise, or past an
 * attempt's 2 s budget (bounded by `cascade.deadline` when supplied), or during
 * an active walk I/O-pressure cooldown, this returns null and the caller runs
 * the pool.
 *
 * A walk over the sign-bit index (`stmt.bitsWalk`) has twice that budget
 * (BITS_WALK_ATTEMPT_BUDGET_MS) and neither starts nor obeys the cooldown: the
 * pool's statement would read more blocks, from the larger index.
 */
export async function searchIndexWalk(
  stmt: Pick<VectorSearchStatement, 'indexWalkSql' | 'scopeScanSql' | 'innerLimit' | 'indexWalkOverfetch' | 'bitsWalk'>,
  limit: number,
  run: (attempt: VectorPoolAttempt) => Promise<VectorPoolBatch>,
  cascade?: VectorCascadeState,
): Promise<Record<string, unknown>[] | null> {
  const attemptBudget = (bits: boolean) => {
    const most = bits ? BITS_WALK_ATTEMPT_BUDGET_MS : INDEX_WALK_ATTEMPT_BUDGET_MS;
    return cascade ? Math.min(most, Math.max(0, Math.floor(cascade.deadline - performance.now()))) : most;
  };
  const attempt = async (kind: { indexWalk: true } | { scopeScan: true }, innerLimit = stmt.innerLimit) => {
    const isWalk = 'indexWalk' in kind;
    const remainingMs = attemptBudget(isWalk && !!stmt.bitsWalk);
    if (remainingMs <= 0) {
      if (cascade) {
        cascade.walkTimedOut = true;
        emitVectorCascadeEvent(cascade, { kind: 'walk_budget_exhausted', innerLimit });
      }
      return null;
    }
    recordSearchArmAttempt(isWalk ? 'vector_index_walk' : 'vector_scope_scan');
    emitVectorCascadeEvent(cascade, isWalk ? { kind: 'walk_start', innerLimit, remainingMs } : { kind: 'scope_start', innerLimit, remainingMs });
    const startedAt = performance.now();
    try {
      const batch = await run({
        innerLimit,
        maxScanTuples: indexWalkMaxScanTuples(innerLimit, stmt.indexWalkOverfetch),
        remainingMs,
        exact: false,
        ...kind,
      });
      const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
      emitVectorCascadeEvent(cascade, isWalk
        ? { kind: 'walk_ok', innerLimit, rows: batch.rows.length, candidatePool: batch.candidatePool, elapsedMs }
        : { kind: 'scope_ok', rows: batch.rows.length, candidatePool: batch.candidatePool });
      return batch;
    } catch (error) {
      if ((error as { code?: string }).code === '57014') {
        recordSpeculativeVectorTimeout(isWalk ? 'index_walk' : 'scope_scan');
        const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
        if (cascade) {
          if (isWalk) {
            cascade.walkTimedOut = true;
            const recorded = stmt.bitsWalk ? { overran: false, bypassArmed: false } : cascade.admission.recordWalkTimeout(elapsedMs, remainingMs);
            if (recorded.overran) cascade.walkOverran = true;
            emitVectorCascadeEvent(cascade, { kind: 'walk_timeout', innerLimit, remainingMs, elapsedMs, bypassArmed: recorded.bypassArmed });
          } else {
            emitVectorCascadeEvent(cascade, { kind: 'scope_timeout', remainingMs });
          }
        }
        return null;
      }
      throw error;
    }
  };
  if (stmt.indexWalkSql) {
    const gate = stmt.bitsWalk ? undefined : cascade?.admission.beginIndexWalkAttempt();
    if (gate?.bypass) {
      cascade!.walkBypassed = true;
      emitVectorCascadeEvent(cascade, { kind: 'walk_bypassed_pressure', innerLimit: stmt.innerLimit });
    } else {
      try {
        let walkSucceeded = false;
        for (let innerLimit = stmt.innerLimit, escalations = 0; ; escalations++) {
          const batch = await attempt({ indexWalk: true }, innerLimit);
          if (!batch) { walkSucceeded = false; break; }
          walkSucceeded = true;
          recordPartialWalkRows(cascade, batch, innerLimit);
          if (batch.candidatePool < innerLimit) break;
          if (batch.rows.length >= limit) {
            if (gate && !gate.bypass) cascade?.admission.recordWalkSuccess(gate.generation);
            recordSearchArmSuccess('vector');
            return batch.rows;
          }
          const nextInnerLimit = Math.min(innerLimit * INDEX_WALK_WIDEN_FACTOR, POOL_MAX_SCAN_TUPLES);
          if (
            (batch.eligiblePool ?? batch.candidatePool) < limit ||
            escalations >= INDEX_WALK_ESCALATIONS ||
            nextInnerLimit <= innerLimit
          ) break;
          innerLimit = nextInnerLimit;
        }
        if (gate && !gate.bypass && walkSucceeded && !cascade?.walkTimedOut) {
          cascade?.admission.recordWalkSuccess(gate.generation);
        }
      } finally {
        gate?.finish();
      }
    }
  }
  if (stmt.scopeScanSql) {
    const batch = await attempt({ scopeScan: true });
    if (batch) {
      recordPartialWalkRows(cascade, batch, stmt.innerLimit);
      if (batch.rows.length >= limit || batch.candidatePool < stmt.innerLimit) {
        recordSearchArmSuccess('vector');
        return batch.rows;
      }
    }
  }
  return null;
}

/**
 * `hnsw.max_scan_tuples` for every pooled attempt: pgvector's own default.
 */
export const POOL_MAX_SCAN_TUPLES = 20_000;

/**
 * How long a full page from a short HNSW-ordered window waits for the exact scan (#14616). The scan reads every chunk,
 * so on a large brain, where the window is short because the walk stopped at POOL_MAX_SCAN_TUPLES, it can't finish in
 * time and the page the walk found is the answer.
 */
export const SHORT_WINDOW_EXACT_BUDGET_MS = 300;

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
 * deadline. Rows that fill the limit don't change that: the walk can miss the
 * nearest chunks and fill the page with far ones (#14616), so they answer only
 * if no other chunk is eligible or the exact scan doesn't finish within
 * SHORT_WINDOW_EXACT_BUDGET_MS. After a timeout or under pressure they answer
 * at once. A non-iterative scan stops at `ef_search`, which widening raises,
 * so it keeps widening.
 *
 * When `cascade` is supplied (Postgres), walk/scopeScan/pool/exact share one
 * cumulative deadline, post-timeout and walk-pressure pool fallbacks plus exact
 * scans are bounded per engine via `cascade.admission`, full-table exact scans
 * are skipped under walk timeout/pressure, and any partial rows gathered before
 * failure/shedding are returned with explicit `underfilled: true, incomplete: true`
 * metadata.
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
  cascade?: VectorCascadeState,
): Promise<Record<string, unknown>[]> {
  const isPostgres = engine === 'postgres';
  const postTimeout = isPostgres && cascade?.walkTimedOut === true;
  const walkBypassed = isPostgres && cascade?.walkBypassed === true;
  const needsSerializedPool = postTimeout || walkBypassed;
  // Live check: distinguish genuine walk I/O pressure (cancel overrun, timeout burst arming cooldown, or active bypass)
  // from an isolated single non-overrun walk timeout on a healthy brain so selective queries keep widening + exact fallback.
  const isUnderWalkPressure = () =>
    isPostgres && (walkBypassed || cascade?.walkOverran === true || cascade?.admission.isWalkBypassActive() === true);
  let deadline = cascade?.deadline ?? (performance.now() + VECTOR_TOTAL_DEADLINE_MS);
  const remaining = () => Math.max(0, Math.floor(deadline - performance.now()));
  let bestBatch: VectorPoolBatch = cascade?.partialRows.length
    ? { rows: cascade.partialRows, candidatePool: cascade.partialCandidatePool }
    : { rows: [], candidatePool: 0 };
  let batch: VectorPoolBatch = bestBatch;
  let innerLimit = initialLimit;
  let escalations = 0;
  let exactFallback = false;
  let reason: 'candidate_budget' | 'iterative_scan_unavailable' | 'deadline' =
    postTimeout ? 'deadline' : indexed && !iterative ? 'iterative_scan_unavailable' : 'candidate_budget';
  let releasePostTimeoutPool: (() => void) | null = null;
  let filled: Record<string, unknown>[] | null = null;

  const updateBest = (candidate: VectorPoolBatch) => {
    if (candidate.rows.length > bestBatch.rows.length) {
      bestBatch = candidate;
    } else if (candidate.rows.length === bestBatch.rows.length && candidate.rows.length > 0) {
      bestBatch = candidate;
    } else if (bestBatch.rows.length === 0 && candidate.candidatePool >= bestBatch.candidatePool) {
      bestBatch = candidate;
    }
  };

  let poolQueueWaitMs = 0;
  if (needsSerializedPool) {
    // Once the speculative walk fails or is bypassed, serialize fallback concurrency via FIFO admission
    // and give the acquired pool scan a fresh execution budget (capped by cascade.totalBudgetMs) so
    // neither walk elapsed/overrun time nor FIFO queue wait starves slow scans into empty cliffs (GBRA-1876).
    const permit = await cascade!.admission.acquirePostTimeoutPool(remaining(), undefined, { freshExecutionBudget: true });
    if (!permit.acquired) {
      emitVectorCascadeEvent(cascade, {
        kind: 'pool_admission_shed',
        remainingMs: remaining(),
        queueWaitMs: permit.queueWaitMs,
        shedReason: permit.shedReason,
        partialRows: bestBatch.rows.length,
      });
      reason = 'deadline';
      recordSearchArmStatus('vector', 'timeout');
      recordVectorPoolUnderfilled();
      onMeta?.({ underfilled: true, incomplete: true, reason, escalations, innerLimit: cascade!.partialInnerLimit ?? innerLimit, candidatePool: bestBatch.candidatePool, exactFallback: false });
      return bestBatch.rows;
    }
    releasePostTimeoutPool = permit.release;
    poolQueueWaitMs = permit.queueWaitMs;
    const freshPoolBudgetMs = Math.min(VECTOR_SERIALIZED_POOL_EXECUTION_FLOOR_MS, cascade!.totalBudgetMs);
    deadline = Math.max(deadline, performance.now() + freshPoolBudgetMs);
  }

  try {
    for (;;) {
      const rem = remaining();
      if (rem === 0) { reason = 'deadline'; break; }
      recordSearchArmAttempt('vector_pool');
      emitVectorCascadeEvent(cascade, { kind: 'pool_start', innerLimit, remainingMs: rem, postTimeout, walkBypassed, queueWaitMs: poolQueueWaitMs });
      poolQueueWaitMs = 0;
      batch = await run({ innerLimit, maxScanTuples: POOL_MAX_SCAN_TUPLES, remainingMs: rem, exact: false });
      updateBest(batch);
      emitVectorCascadeEvent(cascade, { kind: 'pool_ok', rows: batch.rows.length, candidatePool: batch.candidatePool });
      const pressureNow = isUnderWalkPressure();
      if (batch.rows.length >= limit) {
        if (!hnswOrdered || batch.candidatePool >= innerLimit || needsSerializedPool || pressureNow) {
          recordSearchArmSuccess('vector');
          return batch.rows;
        }
        filled = batch.rows;
        deadline = Math.min(deadline, performance.now() + SHORT_WINDOW_EXACT_BUDGET_MS);
      }
      if (batch.candidatePool < innerLimit) {
        if (!indexed) {
          recordSearchArmSuccess('vector');
          return batch.rows;
        }
        if (pressureNow) { reason = 'deadline'; break; }
        if (remaining() === 0) { reason = 'deadline'; break; }
        if (!(await hasMore(batch.eligiblePool ?? batch.candidatePool, remaining()))) {
          recordSearchArmSuccess('vector');
          return batch.rows;
        }
        if (hnswOrdered) break;
      }
      if (postTimeout && pressureNow) { reason = 'deadline'; break; }
      if (walkBypassed && (escalations >= 1 || remaining() < 2_500)) { reason = 'deadline'; break; }
      if (escalations >= 3 || (indexed && !iterative)) break;
      innerLimit = Math.min(innerLimit * 4, Math.max(initialLimit, 20_000));
      escalations++;
    }
    if (releasePostTimeoutPool) {
      releasePostTimeoutPool();
      releasePostTimeoutPool = null;
    }
    if (isPostgres && indexed && remaining() > 0) {
      if (isUnderWalkPressure() && cascade!.blockExactAfterWalkTimeout) {
        emitVectorCascadeEvent(cascade, { kind: 'exact_blocked_after_walk_timeout', remainingMs: remaining(), partialRows: bestBatch.rows.length });
        reason = 'deadline';
      } else {
        const exactPermit = cascade
          ? await cascade.admission.acquireExact(remaining())
          : ({ acquired: true as const, release: () => {}, queueWaitMs: 0 });
        if (!exactPermit.acquired) {
          emitVectorCascadeEvent(cascade, {
            kind: 'exact_admission_shed',
            remainingMs: remaining(),
            queueWaitMs: exactPermit.queueWaitMs,
            shedReason: exactPermit.shedReason,
            partialRows: bestBatch.rows.length,
          });
          reason = 'deadline';
        } else {
          try {
            const rem = remaining();
            if (rem === 0) {
              reason = 'deadline';
            } else {
              exactFallback = true;
              recordSearchArmAttempt('vector_exact');
              emitVectorCascadeEvent(cascade, { kind: 'exact_start', remainingMs: rem, queueWaitMs: exactPermit.queueWaitMs });
              batch = await run({ innerLimit, maxScanTuples: POOL_MAX_SCAN_TUPLES, remainingMs: rem, exact: true });
              updateBest(batch);
              emitVectorCascadeEvent(cascade, { kind: 'exact_ok', rows: batch.rows.length });
              if (batch.rows.length >= limit || batch.exhausted) {
                recordSearchArmSuccess('vector');
                return batch.rows;
              }
              reason = remaining() === 0 ? 'deadline' : 'candidate_budget';
            }
          } finally {
            exactPermit.release();
          }
        }
      }
    }
  } catch (error) {
    if (engine !== 'postgres' || (error as { code?: string }).code !== '57014') {
      recordSearchArmStatus('vector', isTimeoutError(error) ? 'timeout' : 'error');
      throw error;
    }
    emitVectorCascadeEvent(cascade, exactFallback
      ? { kind: 'exact_timeout', partialRows: bestBatch.rows.length }
      : { kind: 'pool_timeout', innerLimit, partialRows: bestBatch.rows.length });
    reason = 'deadline';
  } finally {
    releasePostTimeoutPool?.();
  }
  if (filled) {
    recordSearchArmSuccess('vector');
    return filled;
  }
  if (reason === 'deadline') recordSearchArmStatus('vector', 'timeout');
  recordVectorPoolUnderfilled();
  onMeta?.({ underfilled: true, incomplete: true, reason, escalations, innerLimit, candidatePool: bestBatch.candidatePool, exactFallback });
  return bestBatch.rows;
}

export function readVectorPool(rows: Record<string, unknown>[]): VectorPoolBatch {
  const batch: VectorPoolBatch = {
    rows: rows.filter(row => row.page_id != null),
    candidatePool: Number(rows[0]?.candidate_pool ?? 0),
  };
  if (rows[0]?.eligible_pool != null) batch.eligiblePool = Number(rows[0].eligible_pool);
  return batch;
}
