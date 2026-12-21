/**
 * The grant notices a dispatched call carries: what the connection's own grant blocks, once per session (D4).
 */
import { tryLoadConfig } from '../cli/safe-config.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { Notice } from '../core/agent-output.ts';
import { processNoticeLedger } from '../core/notice-ledger.ts';
import { OperationError, type AuthInfo } from '../core/operations.ts';
import { skillsReadOnly } from '../core/scope.ts';
import type { DispatchOpts } from './dispatch.ts';

/** CX2-11: clamp an opaque session id to 256 chars (cache-key hygiene). */
export const SESSION_ID_MAX_CHARS = 256;

/** A refusal a grant explains: a missing scope or an operation outside the grant's snapshot or fence. */
export function refusedByGrant(e: unknown): boolean {
  return e instanceof OperationError && (e.code === 'insufficient_scope' || e.code === 'permission_denied');
}

/**
 * D4 `grant_blocked_operations` on the connection's own authenticated path:
 * the shared capabilities resolver diagnoses the verifier's principal
 * (never a display name) and the notice reaches it once per (principal,
 * transport session); a stateless call with no session id counts once per
 * (principal, grant revision), so three stateless calls get one notice and a
 * rescoped grant is diagnosed afresh. A missing scope is reported only on a
 * refused call. Never throws; a failure delivers nothing.
 */
export async function grantBlockedNotices(engine: BrainEngine, opts: DispatchOpts, refused: boolean): Promise<Notice[]> {
  const auth = opts.auth;
  const principal = auth?.principal;
  if (!auth || !principal || opts.remote === false || skillsReadOnly(auth.scopes)) return [];
  try {
    const { grantBlockedNotice } = await import('../core/harness/capabilities.ts');
    const notice = grantBlockedNotice(await sessionGrantDiagnosis(engine, opts), { refused });
    return notice && (opts.noticeLedger ?? processNoticeLedger()).claim(`grant_blocked_operations|${grantSessionKey(auth, principal, opts.sessionId)}`) ? [notice] : [];
  } catch {
    return [];
  }
}

/** The D4 session: (principal, transport session), or (principal, grant revision) for a stateless call. */
function grantSessionKey(auth: AuthInfo, principal: NonNullable<AuthInfo['principal']>, sessionId: string | undefined): string {
  const revision = Number.isSafeInteger(auth.grantRevision) ? String(auth.grantRevision) : 'none';
  return `${principal.kind}:${principal.id}|${sessionId ? `session:${sessionId.slice(0, SESSION_ID_MAX_CHARS)}` : `revision:${revision}`}`;
}

/** The shared capabilities resolver's diagnosis for this caller, computed once per D4 session and grant revision. */
export async function sessionGrantDiagnosis(engine: BrainEngine, opts: DispatchOpts) {
  const auth = opts.auth!;
  const { resolveGrantDiagnosis } = await import('../core/harness/capabilities.ts');
  const revision = Number.isSafeInteger(auth.grantRevision) ? String(auth.grantRevision) : 'none';
  const compute = () => resolveGrantDiagnosis(auth, engine, opts.config ?? tryLoadConfig() ?? { engine: 'postgres' }, { surfaceCeiling: opts.surfaceCeiling });
  if (!auth.principal) return compute();
  return (opts.noticeLedger ?? processNoticeLedger()).memoize(`grant_diagnosis|${grantSessionKey(auth, auth.principal, opts.sessionId)}|${revision}`, compute);
}
