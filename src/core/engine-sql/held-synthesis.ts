/**
 * #13989: dream synthesis children a checkout refresh stopped after a model was paid. A held child is `paused` in
 * HELD_SYNTHESIS_QUEUE with its answer, its tool rows and its idempotency key: no worker claims it, no recovery cancels it
 * and no run submits its transcript again. The source's next synthesis takes it into its private queue and sends the saves
 * again (cycle/synthesize-held.ts). HELD_MARK stays on the job, so a run that ends, dies or is stopped while it finishes
 * the child gives it back instead of cancelling it.
 */
import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';
import type { AdmissionRead } from './persistence-admission.ts';

export const HELD_SYNTHESIS_QUEUE = 'dream-held';
/** The history entry (`stacktrace`, append-only) of a child that was held once. */
export const HELD_MARK = 'refresh_held: a checkout refresh refused the pages of a synthesis that was already paid for; they are saved after it, without another model call';

/**
 * Hold a claimed child, no attempt counted, when a model was already paid for it. False when nothing was paid (or the
 * claim is lost): the caller defers it like any other job.
 */
export async function holdPaidSynthesis(exec: AdmissionRead, id: number, lockToken: string, note: string): Promise<boolean> {
  requireLegacyPart5Sql(exec, 'delayActiveJob');
  const rows = await exec.executeRaw(`UPDATE minion_jobs SET status = 'paused', queue = $1,
        stacktrace = CASE WHEN COALESCE(stacktrace, '[]'::jsonb) @> jsonb_build_array($2::text) THEN stacktrace
          ELSE COALESCE(stacktrace, '[]'::jsonb) || jsonb_build_array($2::text) END,
        private_queue_owner_job_id = NULL, private_queue_owner_token = NULL, private_queue_lease_until = NULL,
        started_at = NULL, timeout_at = NULL, delay_until = NULL, lock_token = NULL, lock_until = NULL, updated_at = now(), error_text = $3
     WHERE id = $4 AND status = 'active' AND lock_token = $5
       AND (tokens_input > 0 OR tokens_output > 0 OR EXISTS (SELECT 1 FROM subagent_tool_executions t WHERE t.job_id = minion_jobs.id))
     RETURNING id`, [HELD_SYNTHESIS_QUEUE, HELD_MARK, note, id, lockToken]);
  return rows.length > 0;
}

/** Give the once-held children a private queue still has back to HELD_SYNTHESIS_QUEUE; its other children are left alone. */
export async function giveBackHeldSynthesis(exec: AdmissionRead, queueName: string): Promise<number[]> {
  requireLegacyPart5Sql(exec, 'delayActiveJob');
  const rows = await exec.executeRaw<{ id: number }>(`UPDATE minion_jobs SET status = 'paused', queue = $1,
        private_queue_owner_job_id = NULL, private_queue_owner_token = NULL, private_queue_lease_until = NULL,
        started_at = NULL, timeout_at = NULL, delay_until = NULL, lock_token = NULL, lock_until = NULL, updated_at = now()
     WHERE queue = $3 AND name = 'subagent' AND status IN ('waiting', 'active', 'delayed', 'paused') AND stacktrace @> jsonb_build_array($2::text)
     RETURNING id`, [HELD_SYNTHESIS_QUEUE, HELD_MARK, queueName]);
  return rows.map(row => Number(row.id));
}

/** The held children whose key starts with `keyPrefix`, oldest first. */
export async function listHeldSynthesis(exec: AdmissionRead, keyPrefix: string): Promise<Array<{ id: number; key: string }>> {
  requireLegacyPart5Sql(exec, 'delayActiveJob');
  const rows = await exec.executeRaw<{ id: number; key: string }>(`SELECT id, idempotency_key AS key FROM minion_jobs
     WHERE queue = $1 AND status IN ('paused', 'waiting') AND name = 'subagent' AND left(idempotency_key, length($2)) = $2
     ORDER BY id`, [HELD_SYNTHESIS_QUEUE, keyPrefix]);
  return rows.map(row => ({ id: Number(row.id), key: row.key }));
}

/** Take held children into a running phase's private queue, under its lease. */
export async function releaseHeldSynthesis(exec: AdmissionRead, ids: number[], to: { queueName: string; ownerJobId: number | null; ownerToken: string; leaseMs: number }): Promise<void> {
  requireLegacyPart5Sql(exec, 'delayActiveJob');
  await exec.executeRaw(`UPDATE minion_jobs SET status = 'waiting', queue = $1, error_text = NULL, private_queue_owner_job_id = $2, private_queue_owner_token = $3,
        private_queue_lease_until = now() + ($4::double precision * interval '1 millisecond'), updated_at = now()
     WHERE id = ANY($5::bigint[]) AND queue = $6 AND status IN ('paused', 'waiting')`,
  [to.queueName, to.ownerJobId, to.ownerToken, to.leaseMs, ids, HELD_SYNTHESIS_QUEUE]);
}

/** Which of these jobs have not finished. */
export async function unfinishedJobIds(exec: AdmissionRead, ids: number[]): Promise<number[]> {
  requireLegacyPart5Sql(exec, 'delayActiveJob');
  const rows = await exec.executeRaw<{ id: number }>(`SELECT id FROM minion_jobs
     WHERE id = ANY($1::bigint[]) AND status NOT IN ('completed', 'failed', 'dead', 'cancelled')`, [ids]);
  return rows.map(row => Number(row.id));
}
