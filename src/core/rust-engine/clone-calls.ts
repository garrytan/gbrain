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
 *
 * Reads and the other transaction-control members (`OWN_ORDER`) do not wait: they write nothing a savepoint could
 * lose. A nested `transaction` call is not counted here; the savepoint counts it (`_nestedPending`).
 */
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
  /** Settles when the settings call last held back may send its store call; later settings calls queue behind it. */
  settingsGate: Promise<void> | null;
}

/** What a transaction-bound clone carries for this module (store-members/transactions.ts `BoundEngine`). */
interface Clone {
  _cloneCalls: CloneCalls;
  _savepoints: Promise<unknown>;
  _nestedPending: { count: number };
}

/** Members that keep their own order on a clone: nested transactions, page-key locks and transaction settings. */
const OWN_ORDER: ReadonlySet<string> = new Set([
  'transaction', 'transactionDirect', 'lockPageKeys', 'applyTransactionSettings', 'readTransactionSettings',
]);

export function newCloneCalls(): CloneCalls {
  return { pending: 0, running: 0, waiters: [], writes: new Set(), settingsGate: null };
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
 * The wait a settings call called now must make, or null when it may send its store call at once. It is read in the
 * call's first synchronous step: a write called after it is not waited for, and one called before it is.
 */
function heldBehind(calls: CloneCalls, forWrites: boolean): Promise<void> | null {
  const waits: Array<Promise<unknown>> = forWrites ? [...calls.writes] : [];
  if (calls.settingsGate) waits.push(calls.settingsGate);
  if (waits.length === 0) return null;
  const gate = Promise.all(waits).then(() => undefined);
  calls.settingsGate = gate;
  return gate;
}

async function counted<T>(clone: Clone, write: boolean, call: () => Promise<T>, settingsWaitsForWrites?: boolean): Promise<T> {
  const calls = clone._cloneCalls;
  calls.pending++;
  try {
    if (!write) {
      const gate = settingsWaitsForWrites === undefined ? null : heldBehind(calls, settingsWaitsForWrites);
      if (gate) {
        await gate;
        if (calls.settingsGate === gate) calls.settingsGate = null;
      }
      return await call();
    }
    // `_savepoints` settles when the newest nested transaction does; one started during the wait is waited for too.
    while (clone._nestedPending.count > 0) await clone._savepoints.catch(() => undefined);
    calls.running++;
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    calls.writes.add(settled);
    try {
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
