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
 * Members whose reads Postgres sends on its read pool, outside the transaction: a refusal of their input does not abort the
 * transaction there (PGLite's one connection does abort it). The Rust engine follows Postgres for these two, the ones
 * round 23 (mu-127) named. Every other member runs its statement on the transaction.
 */
const READ_POOL_MEMBERS: ReadonlySet<string> = new Set(['getTimeline', 'readNewestTimelineEntryId']);

/**
 * SQLSTATE classes of a statement the database refuses for its input: 22 (data exception: 22003 out of range, 22007 and
 * 22008 date text and range, 22009, 22021, 22P02 and the rest) and 23 (integrity violation: 23503, 23505, 23514 and the rest).
 */
const STATEMENT_INPUT_SQLSTATE = /^2[23][0-9A-Z]{3}$/;

/**
 * What the store says (`invalid_argument`) when it refuses an input the way a SQL cast or bind does, before it opens the
 * statement: a date or timestamp the cast cannot read (`parse_date`), a value outside the column's range, and an id outside int4.
 */
const STATEMENT_INPUT_MESSAGES: readonly RegExp[] = [
  /^invalid input syntax for type \w/, /^date\/time field value out of range/, /^integer out of range/,
  /^value "[^"]*" is out of range for type \w/, /must be an integer in the int4 range/,
];

/**
 * True when `error` is a refusal of the input of a statement: a SQLSTATE of class 22 or 23 in `code` (the codes the
 * adapters give the store's refusals, and the codes the store gives a constraint it ran), or the store's `invalid_argument`
 * with the text of a cast, range or int4 refusal. Decided by what the error is, never by the member that raised it: a
 * member that gains a refusal with another code (an int4 id as 22003) needs no new entry here.
 */
export function isStatementInputError(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code !== 'string') return false;
  if (STATEMENT_INPUT_SQLSTATE.test(code)) return true;
  return code === 'invalid_argument' && typeof message === 'string' && STATEMENT_INPUT_MESSAGES.some((pattern) => pattern.test(message));
}

/**
 * Fails `scope`'s transaction when `member` was refused for the input of its statement; passes the error on either way. The
 * Rust store reads such an input before it opens the statement, so its own statement handling never marks the transaction;
 * on PGLite and Postgres the refusal is a failed statement that aborts it.
 */
export function failedByStatement(scope: RustTransactionScope, member: string, error: unknown): never {
  if (!READ_POOL_MEMBERS.has(member) && isStatementInputError(error) && !scope.ended) failStatement(scope, error);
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
export function refusedOnceFailed<T>(scope: RustTransactionScope, member: string, store: T): T {
  if (store === null || typeof store !== 'object') return store;
  return new Proxy(store as object, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      return function (this: unknown, ...args: unknown[]): unknown {
        if (scope.failure) return Promise.reject(abortedError(scope));
        const result: unknown = Reflect.apply(value, this === receiver ? target : this, args);
        // A method that refuses the input of its statement fails the transaction, as the member that returned the store would.
        return result instanceof Promise ? result.catch((error: unknown) => failedByStatement(scope, member, error)) : result;
      };
    },
  }) as T;
}

/** A transaction that ends failed does not commit: the first failed statement's own error ends it, as Postgres reports it. */
export function throwIfFailedAtEnd(scope: RustTransactionScope): void {
  if (scope.failure) throw scope.failure.error;
}
