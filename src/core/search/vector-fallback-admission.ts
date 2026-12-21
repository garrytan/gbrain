/**
 * Per-engine bounded concurrent fallback admission, adaptive speculative-walk
 * pressure cooldown, and shared vector deadline state (FALLBACK-289975).
 *
 * Under concurrent cache/IOPS pressure, speculative 2 s HNSW index walks
 * (ef_search = 2x candidate window) that cross statement_timeout can overrun
 * wall time while blocked in disk reads (throwing away 100% of their graph
 * walk on SQLSTATE 57014) and trigger concurrent fallback scans that amplify
 * physical reads and page-cache refaults.
 *
 * Three coordinated controls bound this per PostgresEngine instance with zero
 * overhead on warm paths:
 *   1. One shared cumulative vector deadline (VECTOR_TOTAL_DEADLINE_MS) across
 *      indexWalk, scopeScan, pool, and exact fallback.
 *   2. Adaptive walk-pressure cooldown: when speculative indexWalkSql hits
 *      57014 with cancel overrun (elapsed > budget + 500 ms) or bursts
 *      (>=2 timeouts in 10 s), incoming queries skip the doomed speculative
 *      walk during a short cooldown (15 s) and run searchVectorPool directly
 *      against the same HNSW index; one probe query automatically clears the
 *      cooldown once walks succeed within budget again.
 *   3. Per-engine bounded FIFO admission for post-timeout / pressure pool
 *      scans and exact scans, honoring AbortSignal and remaining shared
 *      deadline, blocking full-table exact scans under walk pressure,
 *      preserving partial rows, and always disclosing incomplete coverage.
 */

import { hasRequestConfigSnapshot, peekRequestConfigValue, requestConfigValue, withLiveConfigReads, type BulkConfigReader } from '../config-snapshot.ts';
import { readDeadlineSignal } from '../read-deadline.ts';
import { requestSignal } from '../request-signal.ts';

/** Default-ON switch for bounded vector fallback admission and adaptive walk-pressure cooldown (DEFAULT-290115). */
export const VECTOR_BOUNDED_FALLBACK_KEY = 'search.vector_bounded_fallback';
export const VECTOR_BOUNDED_FALLBACK_DEFAULT = 'on' as const;
export type VectorBoundedFallbackMode = 'on' | 'off';
export const VECTOR_BOUNDED_FALLBACK_CACHE_TTL_MS = 15_000;

export function parseVectorBoundedFallback(raw: unknown): VectorBoundedFallbackMode | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const v = String(raw).trim().toLowerCase();
  if (v === 'on' || v === 'off') return v;
  return undefined;
}

export function vectorBoundedFallbackValueProblem(value: string): string | null {
  return parseVectorBoundedFallback(value) !== undefined
    ? null
    : `${VECTOR_BOUNDED_FALLBACK_KEY} must be 'on' or 'off' (got '${value}'). Nothing was written.`;
}

export const VECTOR_TOTAL_DEADLINE_MS = 8_000;
export const VECTOR_POST_TIMEOUT_POOL_MAX_CONCURRENT = 1;
export const VECTOR_EXACT_FALLBACK_MAX_CONCURRENT = 1;
export const VECTOR_FALLBACK_MAX_QUEUE_DEPTH = 8;
/** Max FIFO wait for a serialized fallback slot: covers up to 3 worst-case 8 s pool scans ahead in a c=4 burst without starving slow scans. */
export const VECTOR_FALLBACK_MAX_QUEUE_WAIT_MS = VECTOR_TOTAL_DEADLINE_MS * 3;
export const VECTOR_FALLBACK_MIN_EXECUTION_MS = 500;
export const VECTOR_WALK_BYPASS_COOLDOWN_MS = 15_000;
export const VECTOR_WALK_BYPASS_MAX_COOLDOWN_MS = 60_000;
export const VECTOR_WALK_OVERRUN_THRESHOLD_MS = 500;
/** Fresh pool execution budget once a post-walk / walk-bypassed request acquires the serialized per-engine fallback slot. */
export const VECTOR_SERIALIZED_POOL_EXECUTION_FLOOR_MS = VECTOR_TOTAL_DEADLINE_MS;
export const VECTOR_WALK_TIMEOUT_BURST_WINDOW_MS = 10_000;
export const VECTOR_WALK_TIMEOUT_BURST_COUNT = 2;

export interface VectorFallbackAdmissionConfig {
  maxPostTimeoutPool?: number;
  maxExact?: number;
  maxQueueDepth?: number;
  maxQueueWaitMs?: number;
  minExecutionMs?: number;
  walkBypassCooldownMs?: number;
  walkBypassMaxCooldownMs?: number;
  walkOverrunThresholdMs?: number;
  walkTimeoutBurstWindowMs?: number;
  walkTimeoutBurstCount?: number;
}

export type VectorFallbackPermit =
  | { acquired: true; release: () => void; queueWaitMs: number }
  | { acquired: false; queueWaitMs: number; shedReason: 'concurrency_cap' | 'queue_full' | 'queue_timeout' | 'insufficient_budget' };

export type VectorCascadeEvent =
  | { kind: 'walk_start'; innerLimit: number; remainingMs: number }
  | { kind: 'walk_ok'; innerLimit: number; rows: number; candidatePool: number; elapsedMs: number }
  | { kind: 'walk_timeout'; innerLimit: number; remainingMs: number; elapsedMs: number; bypassArmed: boolean }
  | { kind: 'walk_bypassed_pressure'; innerLimit: number }
  | { kind: 'walk_budget_exhausted'; innerLimit: number }
  | { kind: 'scope_start'; innerLimit: number; remainingMs: number }
  | { kind: 'scope_ok'; rows: number; candidatePool: number }
  | { kind: 'scope_timeout'; remainingMs: number }
  | { kind: 'pool_admission_shed'; remainingMs: number; queueWaitMs: number; shedReason: string; partialRows: number }
  | { kind: 'pool_start'; innerLimit: number; remainingMs: number; postTimeout: boolean; walkBypassed: boolean; queueWaitMs: number }
  | { kind: 'pool_ok'; rows: number; candidatePool: number }
  | { kind: 'pool_timeout'; innerLimit: number; partialRows: number }
  | { kind: 'exact_blocked_after_walk_timeout'; remainingMs: number; partialRows: number }
  | { kind: 'exact_admission_shed'; remainingMs: number; queueWaitMs: number; shedReason: string; partialRows: number }
  | { kind: 'exact_start'; remainingMs: number; queueWaitMs: number }
  | { kind: 'exact_ok'; rows: number }
  | { kind: 'exact_timeout'; partialRows: number };

interface QueueWaiter {
  grant: () => void;
  cancel: () => void;
}

function activeAbortSignal(explicit?: AbortSignal): AbortSignal | undefined {
  const rd = readDeadlineSignal();
  const req = requestSignal();
  const signals = [explicit, rd, req].filter((s): s is AbortSignal => s !== undefined);
  if (signals.length === 0) return undefined;
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

function abortErrorFor(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new DOMException(typeof reason === 'string' && reason ? reason : 'The operation was aborted.', 'AbortError');
}

class BoundedAdmissionLane {
  active = 0;
  readonly waiters: QueueWaiter[] = [];
  readonly maxConcurrent: number;
  readonly maxQueueDepth: number;
  readonly maxQueueWaitMs: number;
  readonly minExecutionMs: number;

  constructor(maxConcurrent: number, maxQueueDepth: number, maxQueueWaitMs: number, minExecutionMs: number) {
    this.maxConcurrent = Math.max(0, maxConcurrent);
    this.maxQueueDepth = Math.max(0, maxQueueDepth);
    this.maxQueueWaitMs = Math.max(0, maxQueueWaitMs);
    this.minExecutionMs = Math.max(0, minExecutionMs);
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      while (this.active < this.maxConcurrent && this.waiters.length > 0) {
        const next = this.waiters.shift()!;
        next.grant();
      }
    };
  }

  tryAcquireSync(): (() => void) | null {
    if (this.active >= this.maxConcurrent) return null;
    this.active++;
    return this.makeRelease();
  }

  acquire(remainingMs: number, signal?: AbortSignal, opts?: { freshExecutionBudget?: boolean }): Promise<VectorFallbackPermit> {
    if (signal?.aborted) return Promise.reject(abortErrorFor(signal));
    if (this.maxConcurrent <= 0) {
      return Promise.resolve({ acquired: false, queueWaitMs: 0, shedReason: 'concurrency_cap' });
    }
    const freshExecutionBudget = opts?.freshExecutionBudget === true;
    if (!freshExecutionBudget && remainingMs <= 0) {
      return Promise.resolve({ acquired: false, queueWaitMs: 0, shedReason: 'insufficient_budget' });
    }
    const immediate = this.tryAcquireSync();
    if (immediate) {
      return Promise.resolve({ acquired: true, release: immediate, queueWaitMs: 0 });
    }
    if (this.maxQueueDepth <= 0 || this.maxQueueWaitMs <= 0) {
      return Promise.resolve({ acquired: false, queueWaitMs: 0, shedReason: 'concurrency_cap' });
    }
    if (this.waiters.length >= this.maxQueueDepth) {
      return Promise.resolve({ acquired: false, queueWaitMs: 0, shedReason: 'queue_full' });
    }
    const waitBudgetMs = freshExecutionBudget
      ? this.maxQueueWaitMs
      : Math.min(this.maxQueueWaitMs, remainingMs - this.minExecutionMs);
    if (waitBudgetMs <= 0) {
      return Promise.resolve({ acquired: false, queueWaitMs: 0, shedReason: 'insufficient_budget' });
    }
    const queuedAt = performance.now();
    return new Promise<VectorFallbackPermit>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
        signal?.removeEventListener('abort', onAbort);
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortErrorFor(signal!));
      };
      const waiter: QueueWaiter = {
        grant: () => {
          if (settled) return;
          settled = true;
          cleanup();
          this.active++;
          resolve({
            acquired: true,
            release: this.makeRelease(),
            queueWaitMs: Math.max(0, Math.round(performance.now() - queuedAt)),
          });
        },
        cancel: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            acquired: false,
            queueWaitMs: Math.max(0, Math.round(performance.now() - queuedAt)),
            shedReason: 'queue_timeout',
          });
        },
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => waiter.cancel(), waitBudgetMs);
    });
  }
}

export class VectorFallbackAdmission {
  private readonly postTimeoutPool: BoundedAdmissionLane;
  private readonly exact: BoundedAdmissionLane;
  private readonly walkBypassCooldownMs: number;
  private readonly walkBypassMaxCooldownMs: number;
  private readonly walkOverrunThresholdMs: number;
  private readonly walkTimeoutBurstWindowMs: number;
  private readonly walkTimeoutBurstCount: number;
  private walkBypassUntil = 0;
  private walkBypassStreak = 0;
  private walkProbeInFlight = false;
  private walkPressureGeneration = 0;
  private recentWalkTimeouts: number[] = [];
  /** Optional observer invoked for every cascade stage event on this engine (zero overhead when unset). */
  onEvent?: (event: VectorCascadeEvent) => void;

  constructor(config?: VectorFallbackAdmissionConfig) {
    const maxQueueDepth = config?.maxQueueDepth ?? VECTOR_FALLBACK_MAX_QUEUE_DEPTH;
    const maxQueueWaitMs = config?.maxQueueWaitMs ?? VECTOR_FALLBACK_MAX_QUEUE_WAIT_MS;
    const minExecutionMs = config?.minExecutionMs ?? VECTOR_FALLBACK_MIN_EXECUTION_MS;
    this.postTimeoutPool = new BoundedAdmissionLane(
      config?.maxPostTimeoutPool ?? VECTOR_POST_TIMEOUT_POOL_MAX_CONCURRENT,
      maxQueueDepth,
      maxQueueWaitMs,
      minExecutionMs,
    );
    this.exact = new BoundedAdmissionLane(
      config?.maxExact ?? VECTOR_EXACT_FALLBACK_MAX_CONCURRENT,
      maxQueueDepth,
      maxQueueWaitMs,
      minExecutionMs,
    );
    this.walkBypassCooldownMs = Math.max(0, config?.walkBypassCooldownMs ?? VECTOR_WALK_BYPASS_COOLDOWN_MS);
    this.walkBypassMaxCooldownMs = Math.max(this.walkBypassCooldownMs, config?.walkBypassMaxCooldownMs ?? VECTOR_WALK_BYPASS_MAX_COOLDOWN_MS);
    this.walkOverrunThresholdMs = Math.max(0, config?.walkOverrunThresholdMs ?? VECTOR_WALK_OVERRUN_THRESHOLD_MS);
    this.walkTimeoutBurstWindowMs = Math.max(0, config?.walkTimeoutBurstWindowMs ?? VECTOR_WALK_TIMEOUT_BURST_WINDOW_MS);
    this.walkTimeoutBurstCount = Math.max(1, config?.walkTimeoutBurstCount ?? VECTOR_WALK_TIMEOUT_BURST_COUNT);
  }

  isWalkBypassActive(now = performance.now()): boolean {
    return this.walkBypassCooldownMs > 0 && now < this.walkBypassUntil;
  }

  beginIndexWalkAttempt(
    now = performance.now(),
  ): { bypass: true } | { bypass: false; isProbe: boolean; generation: number; finish: () => void } {
    if (this.walkBypassCooldownMs <= 0 || this.walkBypassUntil === 0) {
      return { bypass: false, isProbe: false, generation: this.walkPressureGeneration, finish: () => {} };
    }
    if (now < this.walkBypassUntil || this.walkProbeInFlight) {
      return { bypass: true };
    }
    this.walkProbeInFlight = true;
    const generation = this.walkPressureGeneration;
    let done = false;
    return {
      bypass: false,
      isProbe: true,
      generation,
      finish: () => {
        if (done) return;
        done = true;
        this.walkProbeInFlight = false;
      },
    };
  }

  recordWalkTimeout(elapsedMs: number, budgetMs: number, now = performance.now()): { bypassArmed: boolean; overran: boolean } {
    const overran = elapsedMs > budgetMs + this.walkOverrunThresholdMs;
    this.walkPressureGeneration++;
    if (this.walkBypassCooldownMs <= 0) return { bypassArmed: false, overran };
    const cutoff = now - this.walkTimeoutBurstWindowMs;
    this.recentWalkTimeouts = this.recentWalkTimeouts.filter(ts => ts >= cutoff);
    this.recentWalkTimeouts.push(now);
    const bursted = this.recentWalkTimeouts.length >= this.walkTimeoutBurstCount;
    const probeFailed = this.walkBypassUntil > 0;
    if (overran || bursted || probeFailed) {
      if (probeFailed && now >= this.walkBypassUntil) {
        this.walkBypassStreak = Math.min(this.walkBypassStreak + 1, 4);
      }
      const cooldown = Math.min(this.walkBypassMaxCooldownMs, this.walkBypassCooldownMs * (2 ** this.walkBypassStreak));
      this.walkBypassUntil = Math.max(this.walkBypassUntil, now + cooldown);
      return { bypassArmed: true, overran };
    }
    return { bypassArmed: false, overran };
  }

  recordWalkSuccess(expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && expectedGeneration !== this.walkPressureGeneration) {
      return;
    }
    this.walkBypassUntil = 0;
    this.walkBypassStreak = 0;
    this.recentWalkTimeouts.length = 0;
  }

  tryAcquirePostTimeoutPool(): (() => void) | null {
    return this.postTimeoutPool.tryAcquireSync();
  }

  acquirePostTimeoutPool(
    remainingMs: number,
    signal?: AbortSignal,
    opts?: { freshExecutionBudget?: boolean },
  ): Promise<VectorFallbackPermit> {
    return this.postTimeoutPool.acquire(remainingMs, activeAbortSignal(signal), opts);
  }

  acquireExact(remainingMs: number, signal?: AbortSignal): Promise<VectorFallbackPermit> {
    return this.exact.acquire(remainingMs, activeAbortSignal(signal));
  }

  snapshot(): {
    activePostTimeoutPool: number;
    queuedPostTimeoutPool: number;
    activeExact: number;
    queuedExact: number;
    walkBypassActive: boolean;
  } {
    return {
      activePostTimeoutPool: this.postTimeoutPool.active,
      queuedPostTimeoutPool: this.postTimeoutPool.waiters.length,
      activeExact: this.exact.active,
      queuedExact: this.exact.waiters.length,
      walkBypassActive: this.isWalkBypassActive(),
    };
  }
}

export interface VectorCascadeState {
  /** Shared monotonic performance.now() deadline across indexWalk, scopeScan, pool, and exact fallback. */
  readonly deadline: number;
  /** Nominal cascade budget (ms) used to bound execution recovery floors in both production and short-budget tests. */
  readonly totalBudgetMs: number;
  /** True once a speculative indexWalk or scopeScan hit SQLSTATE 57014 or exhausted the shared deadline. */
  walkTimedOut: boolean;
  /** True when an indexWalk 57014 overran its statement_timeout by > walkOverrunThresholdMs under I/O saturation. */
  walkOverran: boolean;
  /** True when indexWalkSql was skipped due to active engine-wide walk I/O-pressure cooldown. */
  walkBypassed: boolean;
  /** Best filtered row batch already gathered before a later escalation or fallback failed/shed. */
  partialRows: Record<string, unknown>[];
  partialCandidatePool: number;
  partialInnerLimit?: number;
  /** Per-engine concurrency bound and walk-pressure state. */
  readonly admission: VectorFallbackAdmission;
  /** Skip full-table exactSql after a broad walk timeout or during active walk pressure (default true). */
  readonly blockExactAfterWalkTimeout: boolean;
  /** Optional stage-execution observer for tests and offline benchmarks. */
  onEvent?: (event: VectorCascadeEvent) => void;
}

const VECTOR_FALLBACK_ADMISSION = Symbol('gbrain.vectorFallbackAdmission');
const VECTOR_BOUNDED_FALLBACK_CACHE = Symbol('gbrain.vectorBoundedFallbackCache');
const VECTOR_BOUNDED_FALLBACK_EPOCH = Symbol('gbrain.vectorBoundedFallbackEpoch');

interface CachedBoundedFallbackMode {
  mode: VectorBoundedFallbackMode;
  at: number;
}

interface AdmissionCarrier {
  checkoutGauge?: unknown;
  [VECTOR_FALLBACK_ADMISSION]?: VectorFallbackAdmission;
  [VECTOR_BOUNDED_FALLBACK_CACHE]?: CachedBoundedFallbackMode;
  [VECTOR_BOUNDED_FALLBACK_EPOCH]?: number;
}

function admissionKeyFor(engine: object): AdmissionCarrier {
  const gauge = (engine as AdmissionCarrier).checkoutGauge;
  return (gauge && typeof gauge === 'object' ? gauge : engine) as AdmissionCarrier;
}

export function vectorFallbackAdmissionFor(engine: object): VectorFallbackAdmission {
  const key = admissionKeyFor(engine);
  let admission = key[VECTOR_FALLBACK_ADMISSION];
  if (!admission) {
    admission = new VectorFallbackAdmission();
    Object.defineProperty(key, VECTOR_FALLBACK_ADMISSION, { value: admission, enumerable: false, configurable: true, writable: true });
  }
  return admission;
}

/**
 * @internal Programmatic test and offline-ablation seam (e.g. admission-only vs
 * cooldown-only benchmarks). Never exposed as a user config key so user config
 * cannot construct a deadline-only configuration.
 */
export function configureVectorFallbackAdmission(
  engine: object,
  config: VectorFallbackAdmissionConfig,
): VectorFallbackAdmission {
  const key = admissionKeyFor(engine);
  const admission = new VectorFallbackAdmission(config);
  Object.defineProperty(key, VECTOR_FALLBACK_ADMISSION, { value: admission, enumerable: false, configurable: true, writable: true });
  return admission;
}

export function invalidateVectorBoundedFallback(engine: object): void {
  const key = admissionKeyFor(engine);
  delete key[VECTOR_BOUNDED_FALLBACK_CACHE];
  const nextEpoch = (key[VECTOR_BOUNDED_FALLBACK_EPOCH] ?? 0) + 1;
  Object.defineProperty(key, VECTOR_BOUNDED_FALLBACK_EPOCH, {
    value: nextEpoch,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

function isPropagatedModeReadError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (requestSignal()?.aborted || readDeadlineSignal()?.aborted) return true;
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (code === 'read_deadline' || code === '57014' || code === '55P03') return true;
  }
  return false;
}

export async function resolveVectorBoundedFallbackMode(
  engine: object,
  now: () => number = () => performance.now(),
): Promise<VectorBoundedFallbackMode> {
  const inTransaction = (engine as { _pageTransaction?: boolean })._pageTransaction === true;
  const reader = engine as Partial<BulkConfigReader> & {
    transaction?: <T>(fn: (tx: BulkConfigReader) => Promise<T>) => Promise<T>;
  };
  if (inTransaction) {
    if (typeof reader.getConfig !== 'function') return VECTOR_BOUNDED_FALLBACK_DEFAULT;
    try {
      // Read live inside a savepoint when backed by a live SQL tx handle so a failing config probe never poisons
      // the caller's outer transaction (25P02), while honoring uncommitted in-transaction tx.setConfig() RYOW.
      const hasSavepoint = typeof reader.transaction === 'function'
        && (Object.prototype.hasOwnProperty.call(engine, 'transaction') || Boolean((engine as { _sql?: unknown })._sql));
      const raw = await withLiveConfigReads(() => hasSavepoint
        ? reader.transaction!(sp => sp.getConfig(VECTOR_BOUNDED_FALLBACK_KEY))
        : reader.getConfig!(VECTOR_BOUNDED_FALLBACK_KEY));
      return parseVectorBoundedFallback(raw) ?? VECTOR_BOUNDED_FALLBACK_DEFAULT;
    } catch (error) {
      if (isPropagatedModeReadError(error)) throw error;
      return VECTOR_BOUNDED_FALLBACK_DEFAULT;
    }
  }
  const peek = peekRequestConfigValue(engine, VECTOR_BOUNDED_FALLBACK_KEY);
  if (peek !== undefined) {
    return parseVectorBoundedFallback(peek) ?? VECTOR_BOUNDED_FALLBACK_DEFAULT;
  }
  if (hasRequestConfigSnapshot(engine) && typeof reader.getConfig === 'function') {
    const snap = await requestConfigValue(reader as BulkConfigReader, VECTOR_BOUNDED_FALLBACK_KEY);
    if (snap !== undefined) {
      return parseVectorBoundedFallback(snap) ?? VECTOR_BOUNDED_FALLBACK_DEFAULT;
    }
  }
  const key = admissionKeyFor(engine);
  const cached = key[VECTOR_BOUNDED_FALLBACK_CACHE];
  const ts = now();
  if (cached && ts - cached.at <= VECTOR_BOUNDED_FALLBACK_CACHE_TTL_MS) {
    return cached.mode;
  }
  if (typeof reader.getConfig !== 'function') {
    return VECTOR_BOUNDED_FALLBACK_DEFAULT;
  }
  const epochBefore = key[VECTOR_BOUNDED_FALLBACK_EPOCH] ?? 0;
  try {
    const raw = await reader.getConfig(VECTOR_BOUNDED_FALLBACK_KEY);
    const mode = parseVectorBoundedFallback(raw) ?? VECTOR_BOUNDED_FALLBACK_DEFAULT;
    if ((key[VECTOR_BOUNDED_FALLBACK_EPOCH] ?? 0) === epochBefore) {
      Object.defineProperty(key, VECTOR_BOUNDED_FALLBACK_CACHE, {
        value: { mode, at: ts },
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    return mode;
  } catch (error) {
    if (isPropagatedModeReadError(error)) throw error;
    return VECTOR_BOUNDED_FALLBACK_DEFAULT;
  }
}

export function emitVectorCascadeEvent(cascade: VectorCascadeState | undefined, event: VectorCascadeEvent): void {
  if (!cascade) return;
  cascade.onEvent?.(event);
  cascade.admission.onEvent?.(event);
}

export async function resolveVectorCascadeState(
  engine: object,
  opts?: {
    totalBudgetMs?: number;
    admission?: VectorFallbackAdmission;
    blockExactAfterWalkTimeout?: boolean;
    onEvent?: (event: VectorCascadeEvent) => void;
  },
): Promise<VectorCascadeState | undefined> {
  const mode = await resolveVectorBoundedFallbackMode(engine);
  return mode === 'off' ? undefined : createVectorCascadeState(engine, opts);
}

export function createVectorCascadeState(
  engine: object,
  opts?: {
    totalBudgetMs?: number;
    admission?: VectorFallbackAdmission;
    blockExactAfterWalkTimeout?: boolean;
    onEvent?: (event: VectorCascadeEvent) => void;
  },
): VectorCascadeState {
  const totalBudgetMs = opts?.totalBudgetMs ?? VECTOR_TOTAL_DEADLINE_MS;
  return {
    deadline: performance.now() + totalBudgetMs,
    totalBudgetMs,
    walkTimedOut: false,
    walkOverran: false,
    walkBypassed: false,
    partialRows: [],
    partialCandidatePool: 0,
    admission: opts?.admission ?? vectorFallbackAdmissionFor(engine),
    blockExactAfterWalkTimeout: opts?.blockExactAfterWalkTimeout ?? true,
    onEvent: opts?.onEvent,
  };
}
