/**
 * #7241: the per-queue lines of `gbrain jobs stats` (`MinionQueue.getStats().by_queue`). Dream phases mint a private
 * `dream-inline-<ms>-<uuid8>` queue per run, so a busy brain has hundreds of them; they fold into one `dream-inline`
 * row whose `queues` counts them, beside one row per named queue. `--queue <name>` still scopes the wedge lines to one.
 */
import type { BrainEngine } from '../engine.ts';
import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';

export const DREAM_INLINE_PRIVATE_QUEUE_PREFIX = 'dream-inline-';
export const DEFAULT_PRIVATE_QUEUE_LEASE_MS = 10 * 60 * 1000;
export const PRIVATE_QUEUE_RECONCILE_REASON_PREFIX = 'private_queue_reconciled';

/**
 * #13989: where a synthesis child waits, `paused` and holding its idempotency key, when a checkout refresh refused pages a
 * model was already paid for. No worker claims it and no recovery cancels it; the source's next synthesis takes it back.
 */
export const HELD_SYNTHESIS_QUEUE = 'dream-held';

export function isDreamInlinePrivateQueue(queueName: string): boolean {
  return queueName.startsWith(DREAM_INLINE_PRIVATE_QUEUE_PREFIX);
}

export interface PrivateQueueRecoveryResult {
  scanned_queues: number;
  cancelled_queues: number;
  cancelled_jobs: number;
  skipped_live_queues: number;
  skipped_unowned_queues: number;
  skipped_non_orphan_queues: number;
}

/** Waiting/active now; total/completed/failed/dead among the rows created in the window (the `by_type` semantics). */
export interface QueueFamilyStats { queue: string; queues: number; waiting_now: number; active_now: number; total: number; completed: number; failed: number; dead: number }

export async function queueFamilyStats(engine: BrainEngine, since: Date): Promise<QueueFamilyStats[]> {
  requireLegacyPart5Sql(engine, 'readQueueFamilyStats');
  const rows = await engine.executeRaw<Record<string, string>>(
    `SELECT CASE WHEN queue LIKE '${DREAM_INLINE_PRIVATE_QUEUE_PREFIX}%' THEN '${DREAM_INLINE_PRIVATE_QUEUE_PREFIX.slice(0, -1)}' ELSE queue END AS queue,
       count(DISTINCT queue)::text AS queues,
       count(*) FILTER (WHERE status = 'waiting')::text AS waiting_now,
       count(*) FILTER (WHERE status = 'active')::text AS active_now,
       count(*) FILTER (WHERE created_at >= $1)::text AS total,
       count(*) FILTER (WHERE created_at >= $1 AND status = 'completed')::text AS completed,
       count(*) FILTER (WHERE created_at >= $1 AND status = 'failed')::text AS failed,
       count(*) FILTER (WHERE created_at >= $1 AND status = 'dead')::text AS dead
     FROM minion_jobs WHERE created_at >= $1 OR status IN ('waiting', 'active')
     GROUP BY 1 ORDER BY 1`,
    [since.toISOString()],
  );
  return rows.map(r => ({ queue: r.queue!, queues: Number(r.queues), waiting_now: Number(r.waiting_now), active_now: Number(r.active_now),
    total: Number(r.total), completed: Number(r.completed), failed: Number(r.failed), dead: Number(r.dead) }));
}

export function deriveWedgeSignal(wedge: {
  queue?: string;
  active_healthy: number;
  waiting: number;
  minutes_since_completion: number | null;
}, liveness: { workerAlive?: boolean } = {}, wedge_threshold_minutes = 15): { wedged: boolean; no_worker: boolean; wedge_threshold_minutes: number; private_queue: boolean } {
  const private_queue = wedge.queue !== undefined && isDreamInlinePrivateQueue(wedge.queue);
  const mins = wedge.minutes_since_completion;
  const no_worker = !private_queue && liveness.workerAlive === false && wedge.waiting > 0;
  const wedged = !private_queue && !no_worker && wedge.active_healthy === 0 && wedge.waiting > 0
    && (mins === null || mins > wedge_threshold_minutes);
  return { wedged, no_worker, wedge_threshold_minutes, private_queue };
}
