/**
 * Who a read answers as.
 *
 * A trusted local CLI call (remote strictly false, no member preview) reads the stored brain. Every other caller reads
 * through the remote read policy: a remote caller, and a local member preview (`--as`, which keeps remote false and sets
 * applyRemoteReadPolicy). The hidden-citation filters, the keyword visibility hooks and the tail digests decide with
 * readsAsRemote, so a member preview answers exactly as that member's remote read would. Refusals that exist only for
 * non-owners (the segmented-page refusal) decide with readsAsNonOwner.
 */
import type { OperationContext } from '../ops/contract.ts';
import { callerIsOwner } from '../search/private-visibility.ts';

export type ReadAudienceContext = Pick<OperationContext, 'remote' | 'applyRemoteReadPolicy'>;

/** Whether this read applies the remote read policy: any remote caller, and a local member preview (`--as`). */
export function readsAsRemote(ctx: ReadAudienceContext): boolean {
  return ctx.remote !== false || ctx.applyRemoteReadPolicy === true;
}

/** Whether this read is a non-owner read under the remote read policy: readsAsRemote, and the caller is not the brain owner. */
export function readsAsNonOwner(ctx: ReadAudienceContext): boolean {
  return readsAsRemote(ctx) && !callerIsOwner();
}
