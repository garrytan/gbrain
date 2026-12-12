/**
 * #7241: the per-queue lines of `gbrain jobs stats` (`MinionQueue.getStats().by_queue`). Dream phases mint a private
 * `dream-inline-<ms>-<uuid8>` queue per run, so a busy brain has hundreds of them; they fold into one `dream-inline`
 * row whose `queues` counts them, beside one row per named queue. `--queue <name>` still scopes the wedge lines to one.
 */
import type { BrainEngine } from '../engine.ts';

export const DREAM_INLINE_PRIVATE_QUEUE_PREFIX = 'dream-inline-';
export const DEFAULT_PRIVATE_QUEUE_LEASE_MS = 10 * 60 * 1000;
export const PRIVATE_QUEUE_RECONCILE_REASON_PREFIX = 'private_queue_reconciled';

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

/** Families bytewise (engine-sql/jobs-queue.ts readQueueFamilyStats); master ordered by the database collation. */
export async function queueFamilyStats(engine: BrainEngine, since: Date): Promise<QueueFamilyStats[]> {
  return engine.readQueueFamilyStats(since);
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
