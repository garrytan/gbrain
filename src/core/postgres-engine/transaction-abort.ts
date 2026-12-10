/**
 * `transaction(fn, { signal })` on Postgres: aborting the signal cancels the
 * transaction's running statement, then discards its connection.
 *
 * postgres.js gives every `begin()` callback a handle whose `discard()` (the
 * vendored #5466/#5560 hunk, `sql.discard = reservation.discard` in
 * vendor/postgres/src/index.js) rejects the reservation's queue with
 * `CONNECTION_CLOSED`, drops the reservation and terminates the socket. A
 * Terminate on a busy socket does not stop the statement already running on
 * the backend, so a discard alone can leave it holding locks until its
 * statement timeout (#6598). The handle's `cancelAndDiscard()` (#6598 hunk)
 * sends the fenced statement's CancelRequest first, keeps the reservation
 * closed to successors until the statement settles, then discards; it rejects
 * `CANCEL_UNCONFIRMED` when the statement does not settle inside the settle
 * window (or ran without a cancel fence), and that rejection rides on the
 * abort as `cancelFailure`. `cause` stays the driver error the transaction
 * itself ended with, which callers classify for retry. The server rolls the
 * open transaction back when the socket closes, directly or behind a
 * transaction-mode pooler; the pool reconnects on its next checkout. An abort
 * that lands while `BEGIN` is still on the wire is applied as soon as the
 * handle exists. One that lands after `COMMIT` returned finds no owned
 * reservation, is a no-op in the driver, and keeps the committed result.
 */
export interface Discardable {
  discard?: () => void;
  cancelAndDiscard?: (opts?: { timeout?: number }) => Promise<void>;
}

/**
 * The rejection for an aborted transaction: an `AbortError` carrying the
 * signal's reason, the driver error that ended it (`cause`) and, when the
 * running statement's cancellation could not be confirmed, that failure
 * (`cancelFailure`).
 */
export function transactionAborted(signal: AbortSignal, cause?: unknown, cancelFailure?: unknown): Error {
  const reason = signal.reason;
  const error = new DOMException(reason instanceof Error ? reason.message : 'transaction aborted', 'AbortError');
  if (cause !== undefined) Object.defineProperty(error, 'cause', { value: cause, configurable: true, writable: true });
  if (cancelFailure !== undefined) Object.defineProperty(error, 'cancelFailure', { value: cancelFailure, configurable: true, writable: true, enumerable: true });
  return error;
}

/**
 * Runs `run`, whose `attach` callback hands over the transaction handle once
 * `begin()` has produced it. While `signal` is live, an abort cancels and
 * discards the attached handle (`discard()` alone on a driver without
 * `cancelAndDiscard()`); the helper waits for that to settle before it
 * returns. A rejection that follows an abort is rethrown as
 * `transactionAborted(signal, error, cancelFailure)`.
 */
export async function withTransactionAbort<T>(
  signal: AbortSignal | undefined,
  run: (attach: (handle: Discardable) => void) => Promise<T>,
  opts?: { cancelSettleMs?: number },
): Promise<T> {
  if (!signal) return run(() => {});
  let handle: Discardable | null = null;
  let aborting: Promise<void> | undefined;
  let abortFailure: unknown;
  const onAbort = () => {
    if (!handle || aborting) return;
    try {
      aborting = Promise.resolve(handle.cancelAndDiscard
        ? handle.cancelAndDiscard(opts?.cancelSettleMs === undefined ? undefined : { timeout: opts.cancelSettleMs })
        : handle.discard?.())
        .catch(error => { abortFailure = error; });
    } catch (error) {
      abortFailure = error;
      aborting = Promise.resolve();
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await run(h => {
      handle = h;
      if (signal.aborted) onAbort();
    });
    await aborting;
    return result;
  } catch (error) {
    await aborting;
    if (signal.aborted) throw transactionAborted(signal, error, abortFailure);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

import { hasPostgresCancellationCapability, postgresCancellationUnavailable } from './cancellation.ts';

export interface AbortableReservedHandle extends Discardable {
  unsafe: (query: string, params?: unknown[], opts?: { prepare?: boolean; cancelFence?: boolean }) => Promise<unknown[]> & { cancel: () => Promise<void> };
  release: () => void;
}

/**
 * Runs a reserved Postgres connection session with optional session- and call-level AbortSignals.
 * On session abort, cancels any fenced in-flight query and discards the socket so the pool slot frees immediately.
 */
export async function runReservedSession<T>(
  reserved: AbortableReservedHandle,
  fn: (executeRaw: <R = Record<string, unknown>>(query: string, params?: unknown[], callOpts?: { signal?: AbortSignal; prepare?: boolean }) => Promise<R[]>) => Promise<T>,
  opts: { signal?: AbortSignal; cancelSettleMs: () => number },
): Promise<T> {
  const sessionSignal = opts.signal;
  let discarded = false;
  let aborting: Promise<void> | undefined;
  const discardBestEffort = () => { try { reserved.discard?.(); } catch {} };
  const cancelSession = () => {
    if (discarded) return;
    discarded = true;
    aborting = typeof reserved.cancelAndDiscard === 'function'
      ? reserved.cancelAndDiscard({ timeout: opts.cancelSettleMs() }).catch(discardBestEffort)
      : (discardBestEffort(), Promise.resolve());
  };
  try {
    if (sessionSignal && !hasPostgresCancellationCapability(reserved)) throw postgresCancellationUnavailable();
    sessionSignal?.addEventListener('abort', cancelSession, { once: true });
    if (sessionSignal?.aborted) { cancelSession(); throw new DOMException('aborted', 'AbortError'); }
    return await fn(async <R = Record<string, unknown>>(query: string, params?: unknown[], callOpts?: { signal?: AbortSignal; prepare?: boolean }): Promise<R[]> => {
      const callSignal = callOpts?.signal;
      if (callSignal && !hasPostgresCancellationCapability(reserved)) throw postgresCancellationUnavailable();
      if (callSignal?.aborted || sessionSignal?.aborted) throw new DOMException('aborted', 'AbortError');
      const driverOpts = { prepare: callOpts?.prepare === true, ...(callSignal || sessionSignal ? { cancelFence: true } : {}) };
      const pending = reserved.unsafe(query, params, driverOpts);
      if (!callSignal || callSignal === sessionSignal) return await pending as unknown as R[];
      let settled = false, retired = false;
      let cancellation: Promise<void> | undefined;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      const onCallAbort = () => {
        if (settled || cancellation || discarded) return;
        pending.then(() => { settled = true; }, () => { settled = true; });
        settleTimer = setTimeout(() => { if (!settled && !discarded) { retired = true; discarded = true; discardBestEffort(); } }, opts.cancelSettleMs());
        try { cancellation = pending.cancel().catch(() => { retired = true; }); } catch { retired = true; }
      };
      callSignal.addEventListener('abort', onCallAbort, { once: true });
      try {
        return await pending as unknown as R[];
      } finally {
        settled = true;
        callSignal.removeEventListener('abort', onCallAbort);
        clearTimeout(settleTimer);
        if (cancellation) {
          let cancelTimer: ReturnType<typeof setTimeout> | undefined;
          const settledCancel = await Promise.race([
            cancellation.then(() => true),
            new Promise<false>(resolve => { cancelTimer = setTimeout(() => resolve(false), opts.cancelSettleMs()); }),
          ]);
          clearTimeout(cancelTimer);
          if (!settledCancel) retired = true;
        }
        if (retired && !discarded) { discarded = true; discardBestEffort(); }
      }
    });
  } catch (error) {
    if (sessionSignal?.aborted && hasPostgresCancellationCapability(reserved)) { cancelSession(); throw new DOMException('aborted', 'AbortError'); }
    throw error;
  } finally {
    sessionSignal?.removeEventListener('abort', cancelSession);
    if (aborting) await aborting;
    if (!discarded) { try { reserved.release(); } catch {} }
  }
}
