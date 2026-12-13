/**
 * The served member calls made on one transaction-bound clone (store-members/transactions.ts `boundEngine`), so the
 * clone's calls and its nested transactions keep the order PGLite and Postgres give them on their one connection:
 *
 *  - The writes and the held members (`HELD_WHILE_NESTED`) made on the clone and its nested transactions are one stream,
 *    each with its place in it, as the statements and savepoints sent on one connection are (page-state/transactions.ts
 *    `childEnded`). Such a call waits for the nested transactions started on that clone before it, as a statement sent
 *    while a nested transaction is open is held until it ends; otherwise a write would land inside the nested
 *    transaction's savepoint and be lost when that nested transaction rolls back. It does not wait for a nested
 *    transaction started after it.
 *  - A nested transaction opens its savepoint only after those calls made on its clone before it have settled, so a write
 *    or a held setting made before it can never land inside it, and its callback sees them.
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
import { innermostNestedChild, insideNestedCallback, refusedNestedCall, type NestedScope } from './nested-callback.ts';
import { throughEnclosingError } from '../page-state/transactions.ts';
import { isTemporalLinkType } from '../link-validity.ts';

/** The counts one clone keeps; made by `newCloneCalls` for each clone. */
export interface CloneCalls {
  /** Counted calls that have not settled, from the call, their wait included. */
  pending: number;
  /** Writes that passed their wait and may be reaching the store now. */
  running: number;
  /** Re-checked each time a count falls. */
  waiters: Array<() => void>;
  /** The next place in the clone's stream: each write, held member call and nested transaction takes one. */
  next: number;
  /** The places of the writes and held member calls that have not settled. */
  ordered: Set<number>;
  /** The places of the nested transactions that have started and not ended (store-members/transactions.ts `savepoint`). */
  nested: Set<number>;
  /** The nested transaction this clone is the handle of, so its handle stops sending once the callback has ended; none for a top-level one. */
  scope?: NestedScope;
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

/**
 * Members that open a nested transaction of their own on PGLite and Postgres (each runs its body in `this.transaction` or
 * a page transaction; the derived-link writes open theirs as `atomically` does), whatever their arguments. Called through an
 * enclosing handle from inside a nested callback they refuse as `transaction` does (page-state/transactions.ts `openNested`):
 * they would run inside that nested transaction but count for the enclosing one. `lockPageKeys` refuses in its own code, and
 * `removeLinksByPagesAndSource` is one statement there, so neither is listed.
 *
 * `deletePages` and `replaceDerivedLinksBatch` stay here for a caller that still decides by name (served/engine.ts): SQL
 * answers an empty list before it opens anything, so `opensNestedTransaction` is the rule that decides, with the arguments.
 * Members that open one only for some arguments are in `OPENS_FOR_SOME_ARGUMENTS`, not here.
 */
export const NESTED_OPENING_MEMBERS: ReadonlySet<string> = new Set([
  'putPage', 'addTag', 'removeTag', 'createVersion', 'updateSlug', 'restorePage', 'deletePages', 'upsertChunks', 'sealChunks',
  'replaceDerivedLinks', 'replaceDerivedLinksBatch', 'setPageAliases', 'invalidateStaleSignatureEmbeddings', 'invalidateContentDriftEmbeddings', 'applyIdentityDecisions',
  'admitJob', 'completeJob', 'failJob', 'reclaimStalledJobs', 'cancelJobs', 'killTimedOutJobs', 'killWallClockJobs', 'retryJob',
  'reserveClientSpend', 'reserveGroupSpend', 'settleSpendWithLog', 'recordSubagentToolExecutions', 'failSubagentToolExecution',
  // Round 24 (engine-sql: facts-trust.ts, takes.ts, access-members.ts, page-embedding-budget.ts, chronicle-ledger.ts,
  // eval-harness-reads.ts, entity-identities.ts, pglite-engine.ts and postgres-engine.ts searchVector).
  'countUncomparableFacts', 'supersedeTake', 'insertAccessMember', 'tombstoneAccessMember', 'addAccessGroupMembers',
  'reservePageEmbedding', 'reserveChronicleJudgeSlot', 'pauseManagedPersistence', 'restoreManagedPersistence', 'searchVector',
  'linkEntityIdentityRow',
]);

type CallArgs = readonly unknown[];
const isEmptyList = (value: unknown): boolean => Array.isArray(value) && value.length === 0;
const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' ? value as Record<string, unknown> : {});

/**
 * Members whose SQL body opens a nested transaction for some arguments only, each with the rule that decides it (the check
 * the SQL body makes before its `transaction` call; the file and condition are in the round 24 sweep of the matrix). An
 * argument that is not what the member takes opens, so the member's own validation answers it.
 */
const OPENS_FOR_SOME_ARGUMENTS: ReadonlyMap<string, (args: CallArgs) => boolean> = new Map<string, (args: CallArgs) => boolean>([
  // engine-sql/pages.ts and link-queries: an empty list is answered before anything opens.
  ['deletePages', args => !isEmptyList(args[0])],
  ['replaceDerivedLinksBatch', args => !isEmptyList(args[0])],
  // engine-sql/facts.ts: no rows returns before the transaction; a plain insert opens one only with `supersedeId`.
  ['insertFacts', args => !isEmptyList(args[0])],
  ['insertFact', args => record(args[1]).supersedeId !== undefined],
  // engine-sql/pages.ts: a dry run only reads.
  ['purgeDeletedPages', args => !record(args[1]).dryRun],
  // engine-sql/page-body.ts: no chunks returns before the transaction; a flip that is not generation + 1 throws first.
  ['stageSegmentChunks', args => !isEmptyList(args[2])],
  ['flipBodyGeneration', args => { const input = record(args[0]); return input.newGeneration === Number(input.expectedGeneration) + 1; }],
  // engine-sql/facts-trust.ts and facts-recall.ts: only the keyword arm, and only a read with an iterative scan, wrap theirs.
  ['listFactsForRelevance', args => record(args[0]).arm === 'keyword'],
  ['listNearestFacts', args => !!record(args[0]).hnswIterativeScan],
  // engine-sql/links.ts: only a batch with a temporal relation type refreshes its relationship state in one.
  ['addLinksBatch', args => !Array.isArray(args[0]) || args[0].some(link => isTemporalLinkType(record(link).link_type as string | undefined))],
  // engine-sql/rename-alias-rows.ts: a slug that did not change records nothing.
  ['recordRenameAlias', args => args[1] !== args[2]],
]);

/**
 * True when a call of `member` with `args` opens a nested transaction on PGLite and Postgres: a member that always does, or
 * one that does for these arguments (`OPENS_FOR_SOME_ARGUMENTS`). Not listed: `insertFact` without `supersedeId` and
 * `searchKeyword`, which Postgres wraps in a transaction and PGLite does not (the SQL engines disagree).
 */
export function opensNestedTransaction(member: string, args: CallArgs = []): boolean {
  const rule = OPENS_FOR_SOME_ARGUMENTS.get(member);
  return rule ? rule(args) : NESTED_OPENING_MEMBERS.has(member);
}

export function newCloneCalls(scope?: NestedScope): CloneCalls {
  return { pending: 0, running: 0, waiters: [], next: 0, ordered: new Set(), nested: new Set(), ...(scope ? { scope } : {}) };
}

/**
 * Why a call of `member` made now on `engine` is refused before it counts, or undefined: its nested transaction's handle
 * has ended, it is a continuation of a nested callback that rolled back, or it opens a nested transaction through an
 * enclosing handle from inside a nested callback (`opensNestedTransaction`).
 */
export function refusedCloneCall(engine: object, member: string, args: CallArgs = []): Error | undefined {
  const own = cloneOf(engine);
  if (!own) return undefined;
  return refusedNestedCall(engine, own._cloneCalls.scope)
    ?? (insideNestedCallback(engine) && opensNestedTransaction(member, args) ? throughEnclosingError('Opening a nested transaction') : undefined);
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
export function runServedCall<T>(engine: object, member: string, call: () => Promise<T>, args: CallArgs = []): Promise<T> {
  const own = cloneOf(engine);
  if (!own) return call();
  const refusal = refusedCloneCall(engine, member, args);
  if (refusal) return Promise.reject(refusal);
  if (member === 'transaction' || member === 'transactionDirect') return call();
  // From inside a nested callback a call through this enclosing clone runs inside the innermost open nested transaction, as a
  // statement on one connection does: it is counted, and waits, on that nested transaction's clone, never for the nested
  // transaction that is waiting for it.
  const clone = (insideNestedCallback(engine) ? cloneOf((innermostNestedChild(engine) ?? {}) as object) : null) ?? own;
  // A transaction a refused statement aborted refuses every call until its savepoint is rolled back (failed-statement.ts).
  try { if (clone._txScope) assertNotFailed(clone._txScope); } catch (error) { return Promise.reject(error); }
  return counted(clone, !OWN_ORDER.has(member) && !isReadMember(member), call, HELD_WHILE_NESTED.has(member) && !insideNestedCallback(engine));
}

/**
 * The store `member` returned on `engine`, with each of its methods run as a call of that member on `engine`: on a
 * transaction-bound clone a method keeps its order with the clone's nested transactions, as the call that returned the store
 * did (and, from inside a nested callback, goes to the innermost one); on the engine itself it runs at once. Without this a
 * method ran on the transaction's store handle whenever it was called, so a write made while a nested transaction was open
 * landed inside that nested transaction's savepoint and was lost when it rolled back.
 */
export function orderedStore<T>(engine: object, member: string, store: T): T {
  if (!cloneOf(engine) || store === null || typeof store !== 'object') return store;
  return new Proxy(store as object, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      // Applied to the store itself: a method's own calls to its sibling methods are part of its one call, never counted again.
      return (...args: unknown[]): Promise<unknown> => runServedCall(engine, member, async () => Reflect.apply(value, target, args));
    },
  }) as T;
}

/** True when `places` holds a place before `place`. */
function anyBefore(places: ReadonlySet<number>, place: number): boolean {
  for (const other of places) if (other < place) return true;
  return false;
}

async function counted<T>(clone: Clone, write: boolean, call: () => Promise<T>, held = false): Promise<T> {
  const calls = clone._cloneCalls;
  calls.pending++;
  // Its place in the clone's stream, taken at the call: the nested transactions started before it end first, and one
  // started after it opens only once it has settled (`orderedCallsBefore`).
  const place = write || held ? calls.next++ : undefined;
  if (place !== undefined) calls.ordered.add(place);
  try {
    if (place !== undefined) await until(calls, () => !anyBefore(calls.nested, place));
    if (!write) return await call();
    calls.running++;
    try {
      return await call();
    } finally {
      calls.running--;
      wake(calls);
    }
  } finally {
    if (place !== undefined) calls.ordered.delete(place);
    calls.pending--;
    wake(calls);
  }
}

/** A nested transaction starts on `engine` (a clone): its place in the clone's stream, given back with `nestedEnded`. */
export function nestedStarted(engine: object): number | undefined {
  const clone = cloneOf(engine);
  if (!clone) return undefined;
  const place = clone._cloneCalls.next++;
  clone._cloneCalls.nested.add(place);
  return place;
}

/** The nested transaction at `place` on `engine` (a clone) has ended: the calls waiting for it go on. */
export function nestedEnded(engine: object, place: number | undefined): void {
  const clone = cloneOf(engine);
  if (!clone || place === undefined) return;
  clone._cloneCalls.nested.delete(place);
  wake(clone._cloneCalls);
}

/** Settles once every write and held member call made on `engine` (a clone) before `place` has settled. */
export function orderedCallsBefore(engine: object, place: number | undefined): Promise<void> {
  const clone = cloneOf(engine);
  if (!clone || place === undefined) return Promise.resolve();
  return until(clone._cloneCalls, () => !anyBefore(clone._cloneCalls.ordered, place));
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
