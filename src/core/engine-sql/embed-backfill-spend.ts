import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { EmbedBackfillSpendAttempt } from '../embed-backfill-spend.ts';

type Executor = Pick<BrainEngine, 'executeRaw'>;

export const REMOVED_BACKFILL_SPEND = `CASE WHEN name = 'embed-backfill'
  AND GREATEST(finished_at, updated_at) > now() - interval '24 hours' THEN jsonb_build_object(
    'id', id, 'name', name, 'status', status, 'created_at', created_at, 'started_at', started_at,
    'updated_at', updated_at, 'finished_at', finished_at,
    'data', jsonb_build_object('sourceId', data->'sourceId', 'maxCostUsd', data->'maxCostUsd', 'reservedBudgetUsd', data->'reservedBudgetUsd'),
    'progress', jsonb_build_object('spend_attempts', progress->'spend_attempts', 'spentUsd', progress->'spentUsd'),
    'result', jsonb_build_object('spentUsd', result->'spentUsd')) END AS backfill`;

export async function reserveBackfill(tx: Executor, sourceId: string, jobId: number, attempt: EmbedBackfillSpendAttempt, capUsd: number) {
  await tx.executeRaw(
    `INSERT INTO mcp_spend_reservations
       (reservation_id, budget_key, provider, model, estimated_cents, actual_cents, status, created_at, expires_at)
     VALUES ($1, $2, 'embed-backfill:hold', $3, $4, 0, 'pending', $5, $5::timestamptz + interval '24 hours')`,
    [attempt.execution_id, `embed-backfill:${sourceId}`, `job:${jobId}`, capUsd * 100, attempt.started_at]);
}

export async function saveBackfill(tx: Executor, sourceId: string, jobId: number, token: string | null,
  executionId: string, progress: Record<string, unknown>, at: string, spentCents: number, deltaCents: number, settled: boolean) {
  await tx.executeRaw(
    `WITH owned AS (
       UPDATE minion_jobs SET progress = $1::jsonb, updated_at = now()
        WHERE id = $2 AND status = 'active' AND lock_token IS NOT DISTINCT FROM $3
          AND progress #>> '{spend_attempts,-1,execution_id}' = $4::text
        RETURNING id
     ), charged AS (
       INSERT INTO mcp_spend_reservations
         (reservation_id, budget_key, provider, model, estimated_cents, actual_cents, status, created_at, settled_at, expires_at)
       SELECT $5, $6, 'embed-backfill:charge', $7, 0, $8, 'settled', $9, $9, $9::timestamptz + interval '24 hours'
        WHERE $8::numeric > 0
     )
     UPDATE mcp_spend_reservations SET actual_cents = $10, expires_at = $9::timestamptz + interval '24 hours',
       estimated_cents = CASE WHEN $11 THEN $10 ELSE estimated_cents END,
       status = CASE WHEN $11 THEN 'settled' ELSE status END, settled_at = CASE WHEN $11 THEN $9 ELSE NULL END
      WHERE reservation_id = $4::text::uuid AND budget_key = $6 AND status = 'pending' AND EXISTS (SELECT FROM owned)`,
    [progress, jobId, token, executionId, randomUUID(), `embed-backfill:${sourceId}`, `job:${jobId}:${executionId}`,
      deltaCents, at, spentCents, settled]);
}

/**
 * Raise a running attempt's hold to `holdUsd`, in the job's progress and the durable reservation together. False when
 * the claim moved on (the job was reclaimed, cancelled or finished) or the source's lock did: that worker may not spend
 * any more. The lock row stays locked until the raise commits, so the next holder reads either this hold or none to come.
 */
export async function raiseBackfillHold(tx: Executor, jobId: number, token: string | null, executionId: string, holdUsd: number, sourceLock?: { id: string; acquisitionToken: string }): Promise<boolean> {
  const rows = await tx.executeRaw(
    `WITH lease AS (
       SELECT id FROM gbrain_cycle_locks WHERE id = $5 AND acquisition_token = $6::uuid FOR SHARE
     ), owned AS (
       UPDATE minion_jobs SET progress = jsonb_set(progress, '{spend_attempts,-1,reserved_usd}', to_jsonb($4::numeric)), updated_at = now()
        WHERE id = $1 AND status = 'active' AND lock_token IS NOT DISTINCT FROM $2
          AND progress #>> '{spend_attempts,-1,execution_id}' = $3::text
          AND ($5::text IS NULL OR EXISTS (SELECT FROM lease))
        RETURNING id
     )
     UPDATE mcp_spend_reservations SET estimated_cents = GREATEST(estimated_cents, $4::numeric * 100)
      WHERE reservation_id = $3::text::uuid AND provider = 'embed-backfill:hold' AND status = 'pending' AND EXISTS (SELECT FROM owned)
      RETURNING reservation_id`,
    [jobId, token, executionId, holdUsd, sourceLock?.id ?? null, sourceLock?.acquisitionToken ?? null]);
  return rows.length === 1;
}

/**
 * What each attempt of a job holds, by execution id. Only this row can never go down while the attempt runs: a write
 * whose reply was lost may still land later and put an older amount back into the job's progress.
 */
export async function readBackfillHolds(tx: Executor, sourceId: string, jobId: number): Promise<Map<string, number>> {
  const rows = await tx.executeRaw<{ id: string; usd: number }>(
    `SELECT reservation_id::text AS id, (estimated_cents / 100)::float AS usd FROM mcp_spend_reservations
      WHERE budget_key = $1 AND model = $2 AND provider = 'embed-backfill:hold'`, [`embed-backfill:${sourceId}`, `job:${jobId}`]);
  return new Map(rows.map(row => [row.id, row.usd]));
}

export async function interruptBackfills(tx: Executor, rows: Record<string, unknown>[]) {
  for (const row of rows) {
    if (row.name !== 'embed-backfill') continue;
    const attempts = (row.progress as { spend_attempts?: EmbedBackfillSpendAttempt[] } | null)?.spend_attempts;
    const last = Array.isArray(attempts) ? attempts.at(-1) : undefined;
    if (!last || last.settled || last.interrupted_at) continue;
    const transition = row.finished_at ?? row.updated_at;
    const at = transition ? new Date(transition as string | Date).toISOString() : last.updated_at ?? last.started_at;
    await tx.executeRaw(
      `WITH interrupted AS (
         UPDATE minion_jobs SET progress = jsonb_set(progress, '{spend_attempts,-1,interrupted_at}', to_jsonb($2::text))
          WHERE id = $1 AND progress #>> '{spend_attempts,-1,execution_id}' = $3 AND status = $4
            AND progress #>> '{spend_attempts,-1,interrupted_at}' IS NULL
          RETURNING data->>'sourceId' AS source_id, COALESCE(finished_at, updated_at) AS interrupted_at
       )
       UPDATE mcp_spend_reservations SET status = 'expired',
         expires_at = COALESCE(interrupted.interrupted_at + interval '24 hours', expires_at)
         FROM interrupted WHERE budget_key = 'embed-backfill:' || interrupted.source_id
          AND provider = 'embed-backfill:hold' AND reservation_id::text = $3 AND status = 'pending'`,
      [row.id, at, last.execution_id, row.status]);
    last.interrupted_at = at;
  }
}

export async function keepBackfillEvidence(tx: Executor, sourceId: string, jobId: number, finishedAt: string | null,
  lastExecution: string | undefined, legacy: (durable: Map<string, string>) => Array<{ usd: number; at: string; uncertain: boolean }>) {
  const key = `embed-backfill:${sourceId}`;
  const model = `job:${jobId}`;
  const holds = await tx.executeRaw<{ id: string; status: string }>(
    `WITH frozen AS (
       UPDATE mcp_spend_reservations SET status = 'expired',
         expires_at = CASE WHEN reservation_id::text = $3 AND $4::timestamptz IS NOT NULL
                           THEN $4::timestamptz + interval '24 hours' ELSE expires_at END
        WHERE budget_key = $1 AND model = $2 AND provider = 'embed-backfill:hold' AND status = 'pending'
     )
     SELECT reservation_id::text AS id, status FROM mcp_spend_reservations
      WHERE budget_key = $1 AND model = $2 AND provider = 'embed-backfill:hold'`,
    [key, model, lastExecution ?? null, finishedAt]);
  const events = legacy(new Map(holds.map(h => [h.id, h.status])));
  if (!events.length) return;
  await tx.executeRaw(
    `INSERT INTO mcp_spend_reservations
       (reservation_id, budget_key, provider, model, estimated_cents, actual_cents, status, created_at, settled_at, expires_at)
     SELECT gen_random_uuid(), $1, CASE WHEN uncertain THEN 'embed-backfill:hold' ELSE 'embed-backfill:charge' END,
       CASE WHEN uncertain THEN $2 ELSE $2 || ':' || gen_random_uuid() END,
       CASE WHEN uncertain THEN usd * 100 ELSE 0 END, CASE WHEN uncertain THEN 0 ELSE usd * 100 END,
       CASE WHEN uncertain THEN 'expired' ELSE 'settled' END, at, CASE WHEN NOT uncertain THEN at END, at + interval '24 hours'
       FROM jsonb_to_recordset($3::text::jsonb) AS e(at timestamptz, usd numeric, uncertain boolean)
      WHERE at > now() - interval '24 hours'`, [key, model, JSON.stringify(events)]);
}

export async function freezeInactiveBackfills(tx: Executor, sourceId: string, startingJob?: number) {
  const key = `embed-backfill:${sourceId}`;
  await tx.executeRaw(
    `WITH inactive AS (
       SELECT h.reservation_id,
         COALESCE(NULLIF(j.progress #>> '{spend_attempts,-1,interrupted_at}', '')::timestamptz, j.finished_at, j.updated_at) AS interrupted_at
       FROM mcp_spend_reservations h
       LEFT JOIN minion_jobs j ON h.model = 'job:' || j.id AND j.name = 'embed-backfill' AND j.data->>'sourceId' = $1
         AND j.progress #>> '{spend_attempts,-1,execution_id}' = h.reservation_id::text
       WHERE h.budget_key = $2 AND h.provider = 'embed-backfill:hold' AND h.status = 'pending'
         AND (j.status IS DISTINCT FROM 'active' OR j.id = $3 OR j.progress #>> '{spend_attempts,-1,interrupted_at}' IS NOT NULL)
     )
     UPDATE mcp_spend_reservations h SET status = 'expired',
       expires_at = COALESCE(inactive.interrupted_at + interval '24 hours', h.expires_at)
       FROM inactive WHERE h.reservation_id = inactive.reservation_id AND h.status = 'pending'`,
    [sourceId, key, startingJob ?? null]);
}

export const BACKFILL_LEDGER_SQL = `WITH jobs AS (
    SELECT id, status, data, progress, result, started_at, finished_at, updated_at, created_at
      FROM minion_jobs WHERE name = 'embed-backfill' AND data->>'sourceId' = $1
       AND (status IN ('waiting','active','delayed','paused','waiting-children')
         OR GREATEST(finished_at, updated_at, created_at) > $2::timestamptz - interval '24 hours')
  )
  SELECT to_jsonb(jobs) AS job, NULL AS execution_id, NULL::bigint AS job_id, NULL AS status, NULL::timestamptz AS expires_at,
    NULL::float AS usd FROM jobs
  UNION ALL
  SELECT NULL, reservation_id::text, split_part(model, ':', 2)::bigint, status, expires_at,
    (GREATEST(estimated_cents - actual_cents, 0) / 100)::float
    FROM mcp_spend_reservations WHERE budget_key = 'embed-backfill:' || $1 AND provider = 'embed-backfill:hold'
      AND (expires_at > $2 OR status = 'pending' OR model IN (SELECT 'job:' || id FROM jobs))
  UNION ALL
  SELECT NULL, NULL, NULL, 'charge', MIN(expires_at), (SUM(actual_cents) / 100)::float
    FROM mcp_spend_reservations WHERE budget_key = 'embed-backfill:' || $1 AND provider = 'embed-backfill:charge'
      AND expires_at > $2 AND actual_cents > 0 HAVING count(*) > 0`;
