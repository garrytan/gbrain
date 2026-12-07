/**
 * The one `permission_denied` every session refusal gives (principal-session.ts, the served client's gate in
 * served/http-session.ts, and a refused transaction begin in optimistic-transaction.ts): the same words for an unknown,
 * revoked or unbound key, a disabled or missing member and a brain with no owner member. A leaf module, so the transaction
 * code can raise it without importing principal-session.ts, whose imports reach operations.ts and would form a load cycle.
 */
import { opError } from '../ops/contract.ts';

const DENIED = 'This credential cannot open a multi-user session on this brain.';

export function denied(detail: string) {
  return opError('permission_denied', DENIED, 'Connect with a live key bound to an enabled member of this brain, or run the call on the brain host.', { detail });
}
