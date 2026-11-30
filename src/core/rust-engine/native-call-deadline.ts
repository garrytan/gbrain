/**
 * F-L1-deadline: the deadline a client sent with its call (`deadline_at` on the owner socket and over the wire), for
 * the store work the owner runs for that call.
 *
 * The owner's own reply timer ends the caller's wait at `deadline_at`, but the store call it started kept running: a
 * multi-user write that waited for a key another writer held could still commit after its caller had its timeout. The
 * owner runs each call it dispatches inside `withNativeCallDeadline(deadline_at, ...)`; `brainWithCallDeadline`
 * and `transactionDeadlineAt` (optimistic-transaction.ts) take the earlier of this deadline and the caller's own
 * (`callDeadline`), so in multi-user mode the store's key waits, and a transaction the call opens, end at it with
 * `timeout` and nothing committed.
 *
 * Only the native store handle reads it: reads, Postgres statements and calls this process sends on are unchanged.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage<number>();

/** Runs `fn` with the native call deadline `deadlineAt` (the earlier one when a deadline is already set); none: `fn` as is. */
export function withNativeCallDeadline<T>(deadlineAt: number | undefined, fn: () => T): T {
  if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt)) return fn();
  const outer = store.getStore();
  return store.run(outer === undefined ? deadlineAt : Math.min(outer, deadlineAt), fn);
}

/** The epoch-millisecond deadline of the client call this work runs for, or undefined. */
export function nativeCallDeadline(): number | undefined {
  return store.getStore();
}
