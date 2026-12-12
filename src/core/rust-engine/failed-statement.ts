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

/** A transaction that ends failed does not commit: the first failed statement's own error ends it, as Postgres reports it. */
export function throwIfFailedAtEnd(scope: RustTransactionScope): void {
  if (scope.failure) throw scope.failure.error;
}
