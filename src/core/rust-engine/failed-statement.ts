/**
 * A statement this engine refused in TypeScript, before the store saw it, aborts its transaction as a failed statement
 * does on PGLite and Postgres (SQLSTATE 25P02): every later call on the transaction is refused until the savepoint it
 * failed in is rolled back, or the transaction ends. The store marks a transaction aborted only for a statement it ran
 * (rust/docs/store/transactions.md); this is the same mark for a refusal that never reached it, such as a planner
 * setting value the engine does not accept (`applyTransactionSettings`).
 *
 * The mark records the savepoint depth it was made at (`RustTransactionScope.savepointDepth`, 0 at the transaction's
 * own level). A savepoint rolled back clears a mark made at its depth or deeper, as ROLLBACK TO SAVEPOINT clears the
 * aborted state; a savepoint released keeps the mark, as the state belongs to the transaction.
 */
import type { RustTransactionScope } from '../rust-engine.ts';

/** Marks `scope` failed at its current savepoint depth; the first failure of a depth is the one kept. */
export function failStatement(scope: RustTransactionScope, error: unknown): void {
  scope.failure ??= { depth: scope.savepointDepth ?? 0, error };
}

/**
 * The timeline writes that cast a caller's date text in their SQL (`$n::date`). The reads that cast one (getTimeline,
 * readNewestTimelineEntryId) go to Postgres's read pool, outside the transaction, so they do not abort it there. The Rust store reads the date before it opens the
 * statement, so a refusal never reaches the store's own statement handling; on PGLite and Postgres the failed cast is a failed
 * statement that aborts the transaction.
 */
export const DATE_CAST_MEMBERS: ReadonlySet<string> = new Set(['addTimelineEntry', 'addTimelineEntriesBatch']);

/** A refusal of the `::date` cast (`parse_date`): the syntax error (SQLSTATE 22007) or the range error (22008). */
function isDateCastRefusal(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === 'invalid_argument' && typeof message === 'string'
    && (message.startsWith('invalid input syntax for type date') || message.startsWith('date/time field value out of range'));
}

/** Fails `scope`'s transaction when `member` was refused for a date the cast cannot read; passes the error on either way. */
export function failedByDateCast(scope: RustTransactionScope, member: string, error: unknown): never {
  if (DATE_CAST_MEMBERS.has(member) && isDateCastRefusal(error) && !scope.ended) failStatement(scope, error);
  throw error;
}

/** The error every call on a failed transaction gets: the store's aborted error (store-errors.ts `isAbortedTransaction`). */
function abortedError(scope: RustTransactionScope): Error {
  return Object.assign(
    new Error('the transaction is aborted: a statement was refused; only a rollback of its savepoint or of the transaction can end it', { cause: scope.failure?.error }),
    { code: 'invalid_state' },
  );
}

/** Refuses the call when the transaction is failed. */
export function assertNotFailed(scope: RustTransactionScope): void {
  if (scope.failure) throw abortedError(scope);
}

/** The savepoint at `depth` was rolled back: a failure made inside it is over. */
export function clearFailureAt(scope: RustTransactionScope, depth: number): void {
  if (scope.failure && scope.failure.depth >= depth) scope.failure = undefined;
}

/** The savepoint at `depth` ended with its callback resolved but failed inside it: it ends as a failed one, with the aborted error. */
export function assertSavepointNotFailed(scope: RustTransactionScope, depth: number): void {
  if (scope.failure && scope.failure.depth >= depth) throw abortedError(scope);
}

/**
 * A store a member returned on a transaction (served/store-returning.ts STORE_RETURNING_MEMBERS) sends each method call as
 * a statement on that transaction, so once the transaction is failed every method call refuses too, the store obtained
 * before the failure included, as the SQL engines' executors do on the aborted connection (and as the served client's
 * calls do: each one fetches the store again through the member).
 */
export function refusedOnceFailed<T>(scope: RustTransactionScope, store: T): T {
  if (store === null || typeof store !== 'object') return store;
  return new Proxy(store as object, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      return function (this: unknown, ...args: unknown[]): unknown {
        if (scope.failure) return Promise.reject(abortedError(scope));
        return Reflect.apply(value, this === receiver ? target : this, args);
      };
    },
  }) as T;
}

/** A transaction that ends failed does not commit: the first failed statement's own error ends it, as Postgres reports it. */
export function throwIfFailedAtEnd(scope: RustTransactionScope): void {
  if (scope.failure) throw scope.failure.error;
}
