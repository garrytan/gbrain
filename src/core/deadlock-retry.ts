/**
 * Bounded retry on PostgreSQL SQLSTATE 40P01 (deadlock_detected) for strictly
 * read-only autocommit queries (GST-7031).
 *
 * Guarantees:
 *   - Retries ONLY SQLSTATE 40P01; non-deadlock errors (statement_timeout 57014,
 *     lock_timeout 55P03, AbortError, capability refusals, schema errors) throw
 *     immediately on the first failure.
 *   - Never retries inside an active Postgres transaction (_pageTransaction),
 *     where retrying after 40P01 would only hit 25P02 (current transaction is
 *     aborted) and mask the root cause.
 *   - Never raises or extends caller deadlines or AbortSignals.
 */
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';

export const DEFAULT_READ_DEADLOCK_ATTEMPTS = 3;
export const DEFAULT_READ_DEADLOCK_BASE_DELAY_MS = 50;

export interface ReadDeadlockRetryOpts {
  /** Total attempts including the initial try (default 3). */
  maxAttempts?: number;
  /** Base backoff in ms; attempt k waits min(base * k * (0.75..1.25), remaining budget). */
  baseDelayMs?: number;
  /** Optional cancellation signal; never retries once aborted. */
  signal?: AbortSignal;
  /** Optional wall-clock deadline (epoch ms from `now()`); never sleeps or retries past it. */
  deadlineAt?: number;
  /** Clock seam for tests (default Date.now). */
  now?: () => number;
  /** Jitter source in [0, 1) for tests (default Math.random). */
  random?: () => number;
  /** Sleep seam for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Detect Postgres SQLSTATE 40P01 (deadlock_detected) from driver or wrapped errors. */
export function isDeadlockError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && /40P01|deadlock detected/i.test(err);
  }
  const maybe = err as { code?: unknown; sqlState?: unknown; message?: unknown };
  if (maybe.code === '40P01' || maybe.sqlState === '40P01') return true;
  if (typeof maybe.code === 'string' && /^[0-9A-Z]{5}$/.test(maybe.code) && maybe.code !== '40P01') return false;
  const msg = typeof maybe.message === 'string' ? maybe.message : '';
  return /40P01|deadlock detected/i.test(msg);
}

/** True when `engine` is an active transaction handle (retrying after 40P01 would hit 25P02). */
export function isInActiveTransaction(engine: unknown): boolean {
  return Boolean(engine && typeof engine === 'object' && (engine as { _pageTransaction?: unknown })._pageTransaction === true);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run a strictly read-only autocommit query with bounded retry on SQLSTATE 40P01.
 * Inside an active transaction, after abort, past `deadlineAt`, or on any error
 * other than 40P01, the error is rethrown immediately without retry.
 */
export async function retryReadOnlyOnDeadlock<T>(
  engine: unknown,
  run: () => Promise<T>,
  opts: ReadDeadlockRetryOpts = {},
): Promise<T> {
  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? DEFAULT_READ_DEADLOCK_ATTEMPTS));
  const baseDelayMs = Math.max(0, opts.baseDelayMs ?? DEFAULT_READ_DEADLOCK_BASE_DELAY_MS);
  const now = opts.now ?? Date.now;
  const random = opts.random ?? Math.random;
  const sleep = opts.sleep ?? defaultSleep;
  const inTx = isInActiveTransaction(engine);

  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      rethrowCapabilityRefusal(err);
      if (inTx || attempt >= maxAttempts || !isDeadlockError(err) || opts.signal?.aborted) throw err;
      let waitMs = Math.round(baseDelayMs * attempt * (0.75 + 0.5 * random()));
      if (opts.deadlineAt !== undefined) {
        const remaining = opts.deadlineAt - now();
        if (remaining <= 0) throw err;
        waitMs = Math.min(waitMs, remaining);
      }
      await sleep(waitMs, opts.signal);
      if (opts.signal?.aborted) throw err;
      if (opts.deadlineAt !== undefined && now() >= opts.deadlineAt) throw err;
    }
  }
}
