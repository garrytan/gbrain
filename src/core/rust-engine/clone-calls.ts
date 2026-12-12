/**
 * The served member calls made on one transaction-bound clone (store-members/transactions.ts `boundEngine`), so the
 * clone's calls and its nested transactions keep the order PGLite and Postgres give them on their one connection:
 *
 *  - A write on the clone waits while a nested transaction started on that clone is pending, as a write that opens its
 *    own nested transaction there queues behind the open one. Otherwise the write would land inside the nested
 *    transaction's savepoint and be lost when that nested transaction rolls back.
 *  - A nested transaction opens its savepoint only after the writes already running on its clone have settled, so a
 *    write that started before it can never land inside it.
 *  - A savepoint ends only after the calls made on its own clone have settled, so a write still pending when the
 *    nested transaction's callback ends is rolled back or kept with it, never written into its parent afterwards.
 *
 * A call made through an enclosing clone from inside a nested callback is that nested transaction's (runServedCall).
 *
 * Reads and the transaction-control members (`OWN_ORDER`) do not wait: they write nothing a savepoint could lose, or,
 * for the derived-link writes, they write only inside their own savepoint, which keeps the order above. A nested
 * `transaction` call is not counted here; the savepoint counts it (`_nestedPending`).
 */
import type { RustTransactionScope } from '../rust-engine.ts';
import { assertNotFailed } from './failed-statement.ts';
import { isReadMember } from './member-access.ts';
import { innermostNestedChild, insideNestedCallback } from './nested-callback.ts';

/** The counts one clone keeps; made by `newCloneCalls` for each clone. */
export interface CloneCalls {
  /** Counted calls that have not settled, from the call, their wait included. */
  pending: number;
  /** Writes that passed their wait and may be reaching the store now. */
  running: number;
  /** Re-checked each time a count falls. */
  waiters: Array<() => void>;
}

/** What a transaction-bound clone carries for this module (store-members/transactions.ts `BoundEngine`). */
interface Clone {
  _cloneCalls: CloneCalls;
  _savepoints: Promise<unknown>;
  _nestedPending: { count: number };
  _txScope?: RustTransactionScope;
}

/**
 * Members that keep their own order on a clone: nested transactions, page-key locks, transaction settings and the
 * persistence declaration (which reads only, and from inside a nested callback must not wait for that callback), and the
 * derived-link writes that run their body in a nested transaction (store-members/link-queries.ts `atomically`). The
 * savepoint those writes open orders them; counted as a running write here, each would wait for itself.
 */
const OWN_ORDER: ReadonlySet<string> = new Set([
  'transaction', 'transactionDirect', 'lockPageKeys', 'applyTransactionSettings', 'readTransactionSettings', 'declarePersistence',
  'replaceDerivedLinks', 'replaceDerivedLinksBatch', 'removeLinksByPagesAndSource',
]);

/**
 * Members a parent's own flow makes while a nested transaction is open run after that nested transaction ends, as a
 * statement sent on the one connection of PGLite and Postgres does: otherwise a settings call or a page lock the parent
 * makes then would land inside the nested transaction's savepoint and be lost, or restored, when it rolls back.
 */
const HELD_WHILE_NESTED: ReadonlySet<string> = new Set(['lockPageKeys', 'applyTransactionSettings', 'readTransactionSettings', 'declarePersistence']);

export function newCloneCalls(): CloneCalls {
  return { pending: 0, running: 0, waiters: [] };
}

function cloneOf(engine: object): Clone | null {
  const clone = engine as Partial<Clone>;
  return clone._cloneCalls ? clone as Clone : null;
}

function wake(calls: CloneCalls): void {
  for (const waiter of calls.waiters.splice(0)) waiter();
}

async function until(calls: CloneCalls, done: () => boolean): Promise<void> {
  while (!done()) await new Promise<void>((resolve) => { calls.waiters.push(resolve); });
}

/**
 * Runs one served call of `member` on `engine`. On the engine itself it returns `call()` at once; on a clone it
 * counts the call from here and, for a write, first waits for the clone's pending nested transactions.
 */
export function runServedCall<T>(engine: object, member: string, call: () => Promise<T>): Promise<T> {
  const own = cloneOf(engine);
  if (!own || member === 'transaction' || member === 'transactionDirect') return call();
  // From inside a nested callback a call through this enclosing clone runs inside the innermost open nested transaction, as a
  // statement on one connection does: it is counted, and waits, on that nested transaction's clone, never for the nested
  // transaction that is waiting for it.
  const clone = (insideNestedCallback(engine) ? cloneOf((innermostNestedChild(engine) ?? {}) as object) : null) ?? own;
  // A transaction a refused statement aborted refuses every call until its savepoint is rolled back (failed-statement.ts).
  try { if (clone._txScope) assertNotFailed(clone._txScope); } catch (error) { return Promise.reject(error); }
  return counted(clone, !OWN_ORDER.has(member) && !isReadMember(member), call, HELD_WHILE_NESTED.has(member) && !insideNestedCallback(engine));
}

async function counted<T>(clone: Clone, write: boolean, call: () => Promise<T>, held = false): Promise<T> {
  const calls = clone._cloneCalls;
  calls.pending++;
  try {
    // `_savepoints` settles when the newest nested transaction does; one started during the wait is waited for too.
    if (held) while (clone._nestedPending.count > 0) await clone._savepoints.catch(() => undefined);
    if (!write) return await call();
    while (clone._nestedPending.count > 0) await clone._savepoints.catch(() => undefined);
    calls.running++;
    try {
      return await call();
    } finally {
      calls.running--;
      wake(calls);
    }
  } finally {
    calls.pending--;
    wake(calls);
  }
}

/** Settles once no write on `engine` (a clone) is running: before a nested transaction opens its savepoint there. */
export function cloneWritesSettled(engine: object): Promise<void> {
  const clone = cloneOf(engine);
  return clone ? until(clone._cloneCalls, () => clone._cloneCalls.running === 0) : Promise.resolve();
}

/** Settles once every counted call on `engine` (a clone) has settled: before its savepoint rolls back or is released. */
export function cloneCallsSettled(engine: object): Promise<void> {
  const clone = cloneOf(engine);
  return clone ? until(clone._cloneCalls, () => clone._cloneCalls.pending === 0) : Promise.resolve();
}
