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
 *   - Honors explicit and ambient caller deadlines (readDeadline) and abort
 *     signals (readDeadlineSignal, requestSignal) without extending them or
 *     sleeping through remaining budget past the deadline.
 */
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { readDeadline, readDeadlineSignal } from './read-deadline.ts';
import { requestSignal } from './request-signal.ts';

export const DEFAULT_READ_DEADLOCK_ATTEMPTS = 3;
export const DEFAULT_READ_DEADLOCK_BASE_DELAY_MS = 50;

export interface ReadDeadlockRetryOpts {
  /** Total attempts including the initial try (default 3). */
  maxAttempts?: number;
  /** Base backoff in ms; attempt k waits base * k * (0.75..1.25), rethrowing immediately if remaining <= waitMs. */
  baseDelayMs?: number;
  /** Optional cancellation signal; combined with ambient readDeadlineSignal/requestSignal. */
  signal?: AbortSignal;
  /** Optional wall-clock deadline (epoch ms from `now()`); combined with ambient readDeadline. */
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

function effectiveSignal(explicit?: AbortSignal): AbortSignal | undefined {
  const signals = [explicit, readDeadlineSignal(), requestSignal()].filter((s): s is AbortSignal => Boolean(s));
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

function effectiveDeadline(explicit?: number): number | undefined {
  const ambient = readDeadline();
  if (explicit !== undefined && ambient !== undefined) return Math.min(explicit, ambient);
  return explicit ?? ambient;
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
  const signal = effectiveSignal(opts.signal);
  const deadlineAt = effectiveDeadline(opts.deadlineAt);

  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      rethrowCapabilityRefusal(err);
      if (inTx || attempt >= maxAttempts || !isDeadlockError(err) || signal?.aborted) throw err;
      const waitMs = Math.round(baseDelayMs * attempt * (0.75 + 0.5 * random()));
      if (deadlineAt !== undefined) {
        const remaining = deadlineAt - now();
        // Never sleep through remaining budget only to throw at the deadline without retrying.
        if (remaining <= waitMs) throw err;
      }
      await sleep(waitMs, signal);
      if (signal?.aborted) throw err;
      if (deadlineAt !== undefined && now() >= deadlineAt) throw err;
    }
  }
}
