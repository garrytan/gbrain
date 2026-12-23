/**
 * Which gbrain operations carry a policy verb, and the typed effect each derives from its validated parameters
 * (three-features plan PR 3, item 8). A call whose parameters derive no effect (a soft delete, a dry run) is not an
 * outside action and passes untouched; missing inputs are never invented. Import-light: operation-load.ts reads it to
 * stamp `policyVerb` and `effect` into every operation (and so into the generated manifest).
 *
 * delete_page: a purge removes the page with no 72-hour restore, so it counts as delete (decision E); a soft delete
 * does not. A remote purge derives no effect: admission refuses it with permission_denied whatever the policy says, so
 * guarding it would only spend an owner approval on a call that cannot run. The purge an agent can cause is the local
 * CLI from an agent session (dispatch-guard.ts).
 *
 * purge_deleted_pages: a cutoff inside the soft-delete restore window (72 hours, SOFT_DELETE_TTL_HOURS) hard-deletes
 * pages the owner could still restore, so soft delete plus purge is a delete too. A cutoff at or past the window purges
 * only what the autopilot purge phase would, unless the set holds pages that phase keeps (`purges_kept_pages`: merged pages,
 * #13156, and unreviewed sync deletions, #7130), and then it is a delete too. Its guard runs after the purge set is selected and consented to
 * (persistence/purge-deleted.ts guardPurgeSet, for the op and for gbrain pages purge-deleted), so the approval binds
 * the exact pages and a page soft-deleted after the request waits for a new one.
 */
import type { AgentVerb } from '../agent-verbs.ts';
import type { PolicyQuery } from './evaluate.ts';

export interface PolicyEffect { verb: AgentVerb; effectOf: (params: Record<string, unknown>, remote: boolean) => PolicyQuery | null; guardedByHandler?: true }

export const POLICY_EFFECTS: Readonly<Record<string, PolicyEffect>> = {
  delete_page: { verb: 'delete', effectOf: (p, remote) => (p.purge === true && !remote ? { verb: 'delete' } : null) },
  purge_deleted_pages: { verb: 'delete', effectOf: (p, remote) => (!remote && (p.purges_kept_pages === true || purgeInsideRestoreWindow(p.older_than_hours)) ? { verb: 'delete' } : null), guardedByHandler: true },
};

/** The soft-delete restore window (destructive-guard.ts SOFT_DELETE_TTL_HOURS, copied so this module stays import-light). */
const RESTORE_WINDOW_HOURS = 72;

export function purgeInsideRestoreWindow(olderThanHours: unknown): boolean {
  return typeof olderThanHours === 'number' && olderThanHours < RESTORE_WINDOW_HOURS;
}
