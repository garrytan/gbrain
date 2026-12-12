/**
 * Minion queue statements beyond admission (engine-sql/jobs.ts): the claim gate's review read, the sweeps (delayed
 * promotion, timeouts, stalls), the operator writes and the reads the worker loop and `gbrain jobs smoke` reach the
 * database through. SQL once for both SQL engines.
 *
 * `MinionQueue` (minions/queue.ts) keeps the policy around each statement (validation, the unreviewed-job gate, the
 * authorization of a resumed or retried job, the mapping of rows with `rowToMinionJob`); the statements, and the order
 * they run in inside one transaction, live here so a store that is not SQL can serve the same members.
 *
 * Every function takes the transaction (or the engine, for a single statement) it runs on. Rows come back raw.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** Statuses the claim gate covers: a row in one of them blocks every worker while its authority is unparsable. */
export const LIVE_JOB_STATUSES = ['waiting', 'active', 'delayed', 'waiting-children', 'paused'] as const;

/**
 * The claim gate's population predicate, shared by `assertNoUnreviewedJobs` and the doctor `legacy_job_authority`
 * check so their counts can never drift (both re-exported from minions/submission-authority.ts). Callers keep the rows
 * `parseSubmissionAuthority` rejects.
 */
export const UNREVIEWED_LIVE_JOBS_WHERE = `status IN (${LIVE_JOB_STATUSES.map(s => `'${s}'`).join(',')})
        AND submission_authority IS DISTINCT FROM '{"version":1,"kind":"application"}'::jsonb`;

/** Live jobs whose authority is not exactly the application authority, by id (the caller keeps the unparsable ones). */
export async function listUnreviewedJobs(tx: Raw): Promise<Array<{ id: number; submission_authority: unknown }>> {
  return tx.executeRaw<{ id: number; submission_authority: unknown }>(
    `SELECT id, submission_authority FROM minion_jobs
      WHERE ${UNREVIEWED_LIVE_JOBS_WHERE}
      ORDER BY id`);
}
