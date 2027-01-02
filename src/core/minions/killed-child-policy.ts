/**
 * The on_child_fail step of MinionQueue.killJobs (the shared tail of the
 * timeout, wall-clock and stall reapers): a killed child applies its policy
 * exactly as failJob applies it to a child that fails normally.
 *
 * - 'fail_parent' (the schema default) fails a 'waiting-children' parent with
 *   `child job <id> failed: <errorText>`.
 * - 'remove_dep' detaches the child from its parent.
 * - 'ignore' / 'continue' change nothing here; killJobs then wakes the parent
 *   once no child is left open.
 *
 * Runs AFTER killJobs posts every child_done: the inbox insert skips a parent
 * that is already terminal, so failing the parent first would drop messages.
 * Parents are visited in ascending id order, matching the reapers' lock order.
 */
import type { BrainEngine } from '../engine.ts';

export async function applyKilledChildPolicy(
  tx: Pick<BrainEngine, 'executeRaw'>,
  rows: Array<Record<string, unknown>>,
  errorText: string,
): Promise<void> {
  const children = rows
    .filter(r => r.parent_job_id != null)
    .sort((a, b) => Number(a.parent_job_id) - Number(b.parent_job_id) || Number(a.id) - Number(b.id));
  for (const r of children) {
    if (r.on_child_fail === 'fail_parent') {
      await tx.executeRaw(
        `UPDATE minion_jobs SET status = 'failed', lock_token = NULL, lock_until = NULL,
          error_text = $1, finished_at = now(), updated_at = now()
         WHERE id = $2 AND status = 'waiting-children'`,
        [`child job ${Number(r.id)} failed: ${errorText}`, Number(r.parent_job_id)]
      );
    } else if (r.on_child_fail === 'remove_dep') {
      await tx.executeRaw(
        `UPDATE minion_jobs SET parent_job_id = NULL, updated_at = now() WHERE id = $1`,
        [Number(r.id)]
      );
    }
  }
}
