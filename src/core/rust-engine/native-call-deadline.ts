/**
 * F-L1-deadline: the deadline a client sent with its call (`deadline_at` on the owner socket and over the wire), for
 * the store work the owner runs for that call.
 *
 * The owner's own reply timer ends the caller's wait at `deadline_at`, but the store call it started kept running: a
 * multi-user write that waited for a key another writer held could still commit after its caller had its timeout. The
 * owner runs each call it dispatches inside `withNativeCallDeadline(deadline_at, ...)`; `brainWithCallDeadline`
 * and `transactionDeadlineAt` (optimistic-transaction.ts) take the earlier of this deadline and the caller's own
 * (`callDeadline`), so in multi-user mode a store key wait that reaches it ends `timeout` (reason `key_wait`) before
 * the call is admitted, and nothing of that call commits. A transaction the call opens takes the earlier of it and the
 * transaction's own budget. A commit the native store has already taken is not stopped: it can still finish after the
 * deadline, while the owner's reply timer answers the caller `timeout` reason `outcome_unknown`.
 *
 * A deadline more than MAX_TIMER_DELAY_MS (about 24.8 days) away sets no native deadline: the binding cannot hold every
 * finite number, and the owner's reply timer still ends the caller's wait at it.
 *
 * Only the native store handle reads it: reads, Postgres statements and calls this process sends on are unchanged.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { MAX_TIMER_DELAY_MS } from './owner-ipc/timer.ts';

const store = new AsyncLocalStorage<number>();

/** Runs `fn` with the native call deadline `deadlineAt` (the earlier one when a deadline is already set); none: `fn` as is. */
export function withNativeCallDeadline<T>(deadlineAt: number | undefined, fn: () => T): T {
  if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt) || deadlineAt - Date.now() > MAX_TIMER_DELAY_MS) return fn();
  const outer = store.getStore();
  return store.run(outer === undefined ? deadlineAt : Math.min(outer, deadlineAt), fn);
}

/** The epoch-millisecond deadline of the client call this work runs for, or undefined. */
export function nativeCallDeadline(): number | undefined {
  return store.getStore();
}
