/**
 * How long a remote caller can still ask for a deleted page (`include_deleted`): `purge.retention_hours` after its deletion
 * (default 72). GBrain keeps the page's text until its owner deletes it for good, so the end of the window is a read rule
 * here, not a deletion: past it every remote read answers as if the page did not exist. The owner still finds it on their
 * own machine, and restore_page still restores it.
 */
import { readPurgeRetentionHours } from '../sync-reconcile.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';
import type { OperationContext } from './contract.ts';

/** The oldest deletion this caller may still read, or null when no window applies (a trusted local caller). */
export async function deletedReadableSince(ctx: OperationContext): Promise<Date | null> {
  if (!appliesRemoteReadPolicy(ctx.remote)) return null;
  return new Date(Date.now() - await readPurgeRetentionHours(ctx.engine) * 3_600_000);
}

/** True when `page` was deleted before `since`. */
export const deletedBefore = (since: Date | null, page: { deleted_at?: Date | string | null } | null | undefined): boolean =>
  since !== null && page?.deleted_at != null && new Date(page.deleted_at).getTime() < since.getTime();
