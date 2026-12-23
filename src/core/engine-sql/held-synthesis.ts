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
/** The history entry of a once-held child whose finished pages are recorded for postprocessing. */
const HANDED_ON_MARK = 'refresh_held: its saved pages were handed to postprocessing';
/** `jobs prune` keeps a completed held child until its pages are handed on: only its row says which ones they are. */
export const NOT_AWAITING_HANDOFF = `NOT (status = 'completed' AND COALESCE(stacktrace, '[]'::jsonb) @> '["${HELD_MARK}"]'::jsonb AND NOT stacktrace @> '["${HANDED_ON_MARK}"]'::jsonb)`;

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

export interface HeldChild { id: number; key: string; raw_source: string | null; transcript_hash: string | null; seat: string | null; status: string }

/** The children this and other sources have held, oldest first (few rows; the caller picks its own by key). */
export async function listHeldSynthesis(exec: AdmissionRead): Promise<HeldChild[]> {
  requireLegacyPart5Sql(exec, 'delayActiveJob');
  return childRows(await exec.executeRaw<HeldChild>(`SELECT id, idempotency_key AS key, data->'dream_output'->>'raw_source' AS raw_source,
       data->'dream_output'->>'transcript_hash' AS transcript_hash, data->'dream_output'->>'seat' AS seat, status FROM minion_jobs
     WHERE queue = $1 AND status IN ('paused', 'waiting') AND name = 'subagent' ORDER BY id`, [HELD_SYNTHESIS_QUEUE]));
}

/** The once-held children that have completed and whose pages no run has handed to postprocessing yet (HANDED_ON_MARK). */
export async function finishedHeldSynthesis(exec: AdmissionRead): Promise<HeldChild[]> {
  requireLegacyPart5Sql(exec, 'delayActiveJob');
  return childRows(await exec.executeRaw<HeldChild>(`SELECT id, idempotency_key AS key, data->'dream_output'->>'raw_source' AS raw_source,
       data->'dream_output'->>'transcript_hash' AS transcript_hash, data->'dream_output'->>'seat' AS seat, status FROM minion_jobs
     WHERE status = 'completed' AND name = 'subagent' AND stacktrace @> jsonb_build_array($1::text) AND NOT stacktrace @> jsonb_build_array($2::text)
     ORDER BY id`, [HELD_MARK, HANDED_ON_MARK]));
}

export async function markHandedOn(exec: AdmissionRead, ids: number[]): Promise<void> {
  requireLegacyPart5Sql(exec, 'delayActiveJob');
  await exec.executeRaw(`UPDATE minion_jobs SET stacktrace = stacktrace || jsonb_build_array($1::text)
     WHERE id = ANY($2::bigint[]) AND status = 'completed' AND NOT stacktrace @> jsonb_build_array($1::text)`, [HANDED_ON_MARK, ids]);
}

const childRows = (rows: HeldChild[]): HeldChild[] => rows.map(row => ({ ...row, id: Number(row.id) }));

/** Whether the gateway loop wrote this job's turns: only it can replay them, whatever `agent.use_gateway_loop` says by now. */
export async function hasGatewayTurns(exec: AdmissionRead, jobId: number): Promise<boolean> {
  return (await exec.executeRaw(`SELECT 1 FROM subagent_messages WHERE job_id = $1 AND content_blocks @> '[{"type":"tool-call"}]'::jsonb LIMIT 1`, [jobId])).length > 0;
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
