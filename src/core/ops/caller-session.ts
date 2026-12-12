/**
 * The session namespace a read keeps its cursor under (`delta`'s per-session cursor). Reads belong to the caller that
 * made them, so each reader has its own: the trusted local CLI keeps the reserved 'local' namespace (null here), a remote
 * key its client id, and an operator's `--as <member>` preview its own `as:<member>` namespace. A preview never shares
 * the operator's 'local' cursor (it would read and move it) and has no key of its own to borrow the member's. The local
 * writer identity (who a write is attributed to) is separate and unchanged.
 */
import { callerSessionKey, callerMember } from '../access/member-facts.ts';
import { appliesHiddenCitationPolicy, currentCallerAccess } from '../search/private-visibility.ts';
import type { OperationContext } from './contract.ts';

export function readerSessionNamespace(ctx: Pick<OperationContext, 'remote' | 'applyRemoteReadPolicy' | 'auth'>): string | null {
  if (!appliesHiddenCitationPolicy(ctx)) return null;
  const clientId = ctx.auth?.clientId?.trim();
  if (clientId) return callerSessionKey(clientId);
  const preview = ctx.applyRemoteReadPolicy === true || currentCallerAccess().applyRemoteReadPolicy === true;
  return callerSessionKey(preview ? `as:${callerMember() ?? 'preview'}` : 'remote');
}
