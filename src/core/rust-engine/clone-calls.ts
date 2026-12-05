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
 *  - A settings call (`applyTransactionSettings`, and the `readTransactionSettings` calls after it) waits for the writes
 *    that were running on its clone when it was called to settle before it sends its store call. A write that awaits
 *    work of its own first (`putPage` with a `source_path` reads the source) has not sent its store call yet, and a
 *    settings call sent now would overtake it: the page would be stored under the later trust tier, where PGLite and
 *    Postgres store it under the one current when `putPage` was called. A write settles on every path (its error, a
 *    refusal and an aborted transaction included), so the wait always ends. A write a pending nested transaction holds
 *    back is not waited for: it has not started, and the nested transaction's own callback may be waiting on this call.
 *  - A held settings call holds a gate (`scope.settingsGate`, one for the whole transaction) until it has finished. A
 *    write made after it waits for the gate before it sends its store call, so it runs under the new settings; a
 *    settings call made after it, on this clone or another one of the transaction, waits for it too, so the settings
 *    calls keep the order they were made in; and a savepoint waits for it before it saves the settings.
 *
 * Reads and the other transaction-control members (`OWN_ORDER`) do not wait: they write nothing a savepoint could
 * lose. A nested `transaction` call is not counted here; the savepoint counts it (`_nestedPending`).
 */
import type { RustTransactionScope } from '../rust-engine.ts';
import { isReadMember } from './member-access.ts';

/** The counts one clone keeps; made by `newCloneCalls` for each clone. */
export interface CloneCalls {
  /** Counted calls that have not settled, from the call, their wait included. */
  pending: number;
  /** Writes that passed their wait and may be reaching the store now. */
  running: number;
  /** Re-checked each time a count falls. */
  waiters: Array<() => void>;
  /** One promise per running write, settled when it ends however it ends: what a settings call called now waits for. */
  writes: Set<Promise<void>>;
}

/** What a transaction-bound clone carries for this module (store-members/transactions.ts `BoundEngine`). */
interface Clone {
  _txScope: RustTransactionScope;
  _cloneCalls: CloneCalls;
  _savepoints: Promise<unknown>;
  _nestedPending: { count: number };
}

/** Members that keep their own order on a clone: nested transactions, page-key locks and transaction settings. */
const OWN_ORDER: ReadonlySet<string> = new Set([
  'transaction', 'transactionDirect', 'lockPageKeys', 'applyTransactionSettings', 'readTransactionSettings',
]);

export function newCloneCalls(): CloneCalls {
  return { pending: 0, running: 0, waiters: [], writes: new Set() };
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
  const clone = cloneOf(engine);
  if (!clone || member === 'transaction' || member === 'transactionDirect') return call();
  return counted(clone, !OWN_ORDER.has(member) && !isReadMember(member), call, SETTINGS_MEMBERS.get(member));
}

/**
 * What each settings member waits for before it sends its store call: an update waits for the running writes and for
 * the settings call held back before it; a read waits for the held-back call only (a write changes no setting).
 */
const SETTINGS_MEMBERS: ReadonlyMap<string, boolean> = new Map([['applyTransactionSettings', true], ['readTransactionSettings', false]]);

/**
 * A settings call that has something to wait for (a running write, or the call held back before it, on any clone of
 * the transaction) takes the transaction's gate in its first synchronous step, and releases it when it has finished
 * however it ends. The writes and settings calls made after it wait for the gate, so nothing overtakes it and the
 * settings calls keep the order they were made in, whichever clone of the transaction made them.
 */
async function heldSettings<T>(calls: CloneCalls, scope: RustTransactionScope, forWrites: boolean, call: () => Promise<T>): Promise<T> {
  const waits: Array<Promise<unknown>> = forWrites ? [...calls.writes] : [];
  if (scope.settingsGate) waits.push(scope.settingsGate);
  if (waits.length === 0) return call();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  scope.settingsGate = gate;
  try {
    await Promise.all(waits);
    return await call();
  } finally {
    if (scope.settingsGate === gate) scope.settingsGate = null;
    release();
  }
}

async function counted<T>(clone: Clone, write: boolean, call: () => Promise<T>, settingsWaitsForWrites?: boolean): Promise<T> {
  const calls = clone._cloneCalls;
  const scope = clone._txScope;
  calls.pending++;
  try {
    if (!write) return await (settingsWaitsForWrites === undefined ? call() : heldSettings(calls, scope, settingsWaitsForWrites, call));
    // Read in the call's first synchronous step: a settings call held back before this write is waited for, one made
    // after it is not (it waits for this write).
    const behind = scope.settingsGate;
    // `_savepoints` settles when the newest nested transaction does; one started during the wait is waited for too.
    while (clone._nestedPending.count > 0) await clone._savepoints.catch(() => undefined);
    calls.running++;
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    calls.writes.add(settled);
    try {
      if (behind) await behind;
      return await call();
    } finally {
      calls.running--;
      calls.writes.delete(settled);
      settle();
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
