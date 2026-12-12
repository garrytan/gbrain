/**
 * A rollback the store could not finish (its ids could not be written forward) leaves the transaction's outcome unknown to
 * its caller, so the call ends with that failure and never with the callback's own error alone, which would read as a clean
 * rollback. The callback's error (or the lost race's) rides along as `cause`.
 */
import { mapStoreError } from './store-errors.ts';

export function rollbackFailure(rollback: unknown, cause: unknown): unknown {
  const mapped = mapStoreError(rollback, { member: 'transaction' });
  if (mapped instanceof Error && cause !== undefined && mapped.cause === undefined) {
    Object.defineProperty(mapped, 'cause', { value: cause, configurable: true, writable: true });
  }
  return mapped;
}
