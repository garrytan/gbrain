/**
 * Whether the current served call came from a member key (served/auth.ts memberPrincipal, kind `member_token`): a
 * credential bound to a brain member that may send any read on the remote read list as raw frames. The served session
 * sets the mark per call on both call paths (an ordinary call frame and a call in a transaction the caller holds); a
 * local caller, an owner token and the owner's own process never carry it. The source-registry and config guards
 * (served/remote-registry-guard.ts) read it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const memberKey = new AsyncLocalStorage<true>();

/**
 * `fn` run with the member-key mark set when `isMemberKey`, and cleared otherwise. The session sets it for every served
 * call, so an owner token's call never runs under a mark that work started by a member key's call carried forward.
 */
export function withMemberKeyCaller<T>(isMemberKey: boolean, fn: () => T): T {
  return isMemberKey ? memberKey.run(true, fn) : memberKey.exit(fn);
}

/** True inside a call a member key sent. */
export function callerIsMemberKey(): boolean {
  return memberKey.getStore() === true;
}
