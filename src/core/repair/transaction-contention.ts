/**
 * A repair item whose page write lost to concurrent writers after its retries.
 *
 * With multi-user on, the Rust engine runs a page write as an optimistic transaction; one that loses every rerun ends
 * `revision_conflict` with reason `transaction_contention` (rust-engine/optimistic-transaction.ts, served/errors.ts).
 * The page did not change since the preview, so a repair reports it failed with the resume command instead of skipped.
 * Every other `revision_conflict` (the page changed since it was read) stays skipped. PGLite, Postgres and the
 * single-user Rust engine never give that reason.
 */
import { OperationError } from '../ops/contract.ts';

/** True for a `revision_conflict` that lost to concurrent writers after its retries (reason `transaction_contention`). */
export function isTransactionContention(error: unknown): boolean {
  return error instanceof OperationError && error.code === 'revision_conflict' && error.reason === 'transaction_contention';
}

/**
 * The same, read from a write receipt (`write_requests` keeps the code and the message, not the reason): the message both
 * contention errors open with.
 */
export function isContentionReceipt(code: string | null, message: string | null): boolean {
  return code === 'revision_conflict' && /^The transaction lost to concurrent writers \d+ times in a row\b/.test(message ?? '');
}
