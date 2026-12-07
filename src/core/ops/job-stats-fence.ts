/**
 * N6 — owner-fenced `get_job_stats` (ops/jobs.ts agentOwnerFence): a non-owner admin sees only its
 * own counts, names and queues. The global rollup (MinionQueue.getStats -> engine.readJobStats)
 * has no owner predicate on any engine surface, and adding one would be a new Rust addon surface;
 * instead this folds the same statistics from the owner-scoped reads every engine already serves
 * (`listJobPage` with the `jobOwnedSql` predicate), so the fenced answer costs a pass over the
 * caller's own jobs — the same data `list_jobs` pages for the same caller — and never reads
 * another principal's rows.
 */
import type { BrainEngine } from '../engine.ts';
import type { JobOwner, MinionJob } from '../minions/types.ts';
import type { QueueFamilyStats } from '../minions/queue-families.ts';
import { DREAM_INLINE_PRIVATE_QUEUE_PREFIX } from '../engine-sql/jobs-queue.ts';
import { listJobPage } from '../minions/job-list-page.ts';

/** The `MinionQueue.getStats` shape, recomputed for one JobOwner's own rows. */
export interface FencedJobStats {
  by_status: Record<string, number>;
  by_type: Array<{ name: string; total: number; completed: number; failed: number; dead: number; avg_duration_ms: number | null;
    drained_completed: number; drained_failed: number; drained_dead: number; drained_cancelled: number;
    waiting_now: number; oldest_waiting_minutes: number | null }>;
  queue_health: { waiting: number; active: number; stalled: number };
  by_queue: QueueFamilyStats[];
  wedge: { queue: string; active_healthy: number; waiting: number; last_completed_at: string | null; minutes_since_completion: number | null };
}

const TERMINAL = new Set(['completed', 'failed', 'dead', 'cancelled']);
const PAGE = 500;

/** Every job the owner fence matches, newest first (listJobPage's order), paged to the end. */
async function ownJobs(engine: BrainEngine, owner: JobOwner): Promise<MinionJob[]> {
  const out: MinionJob[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await listJobPage(engine, { owner, limit: PAGE, ...(cursor !== undefined ? { cursor } : {}) });
    out.push(...page.jobs);
    if (page.next_cursor === undefined) return out;
    cursor = page.next_cursor;
  }
}

/** `dream-inline-<ms>-<uuid>` queues fold into one `dream-inline` row, as the global rollup folds them. */
function familyOf(queue: string): { queue: string; queues: number } {
  return queue.startsWith(DREAM_INLINE_PRIVATE_QUEUE_PREFIX)
    ? { queue: 'dream-inline', queues: 1 }
    : { queue, queues: 1 };
}

/** The same statistics `MinionQueue.getStats` answers, computed only from `owner`'s own rows. */
export async function fencedJobStats(engine: BrainEngine, owner: JobOwner, since: Date, wedgeQueue: string): Promise<FencedJobStats> {
  const jobs = await ownJobs(engine, owner);
  const by_status: Record<string, number> = {};
  const types = new Map<string, { total: number; completed: number; failed: number; dead: number; durations: number[]; drained: Record<string, number>; waiting: number; oldest: Date | null }>();
  const queues = new Map<string, QueueFamilyStats & { members: Set<string> }>();
  const health = { waiting: 0, active: 0, stalled: 0 };
  const wedge = { queue: wedgeQueue, active_healthy: 0, waiting: 0, last: null as Date | null };
  for (const job of jobs) {
    by_status[job.status] = (by_status[job.status] ?? 0) + 1;
    const type = types.get(job.name) ?? { total: 0, completed: 0, failed: 0, dead: 0, durations: [], drained: { completed: 0, failed: 0, dead: 0, cancelled: 0 }, waiting: 0, oldest: null as Date | null };
    types.set(job.name, type);
    if (job.created_at >= since) {
      type.total += 1;
      if (job.status === 'completed') type.completed += 1;
      else if (job.status === 'failed') type.failed += 1;
      else if (job.status === 'dead') type.dead += 1;
    }
    if (job.finished_at != null && job.finished_at >= since && TERMINAL.has(job.status)) type.drained[job.status] += 1;
    if (job.finished_at != null && job.started_at != null) type.durations.push(job.finished_at.getTime() - job.started_at.getTime());
    if (job.status === 'waiting') {
      type.waiting += 1;
      if (type.oldest === null || job.created_at < type.oldest) type.oldest = job.created_at;
    }
    const family = familyOf(job.queue);
    const row = queues.get(family.queue) ?? { queue: family.queue, queues: 0, members: new Set<string>(), waiting_now: 0, active_now: 0, total: 0, completed: 0, failed: 0, dead: 0 };
    row.members.add(job.queue);
    if (job.status === 'waiting') row.waiting_now += 1;
    else if (job.status === 'active') row.active_now += 1;
    if (job.created_at >= since) {
      row.total += 1;
      if (job.status === 'completed') row.completed += 1;
      else if (job.status === 'failed') row.failed += 1;
      else if (job.status === 'dead') row.dead += 1;
    }
    queues.set(family.queue, row);
    if (job.status === 'waiting') health.waiting += 1;
    else if (job.status === 'active') {
      health.active += 1;
      if (job.lock_until != null && job.lock_until.getTime() < Date.now()) health.stalled += 1;
    }
    if (job.queue === wedgeQueue) {
      if (job.status === 'waiting') wedge.waiting += 1;
      else if (job.status === 'active' && job.lock_until != null && job.lock_until.getTime() > Date.now()) wedge.active_healthy += 1;
      if (job.status === 'completed' && (wedge.last === null || job.updated_at > wedge.last)) wedge.last = job.updated_at;
    }
  }
  return {
    by_status,
    by_type: [...types.entries()].map(([name, t]) => ({
      name, total: t.total, completed: t.completed, failed: t.failed, dead: t.dead,
      avg_duration_ms: t.durations.length > 0 ? Math.round(t.durations.reduce((a, b) => a + b, 0) / t.durations.length) : null,
      drained_completed: t.drained.completed, drained_failed: t.drained.failed, drained_dead: t.drained.dead, drained_cancelled: t.drained.cancelled,
      waiting_now: t.waiting, oldest_waiting_minutes: t.oldest ? Math.round((Date.now() - t.oldest.getTime()) / 60_000) : null,
    })).sort((a, b) => b.total - a.total || (a.name < b.name ? -1 : 1)),
    queue_health: health,
    by_queue: [...queues.values()].map(({ members, ...row }) => ({ ...row, queues: members.size }))
      .sort((a, b) => a.queue < b.queue ? -1 : 1),
    wedge: {
      queue: wedgeQueue, active_healthy: wedge.active_healthy, waiting: wedge.waiting,
      last_completed_at: wedge.last ? wedge.last.toISOString() : null,
      minutes_since_completion: wedge.last ? Math.round((Date.now() - wedge.last.getTime()) / 60_000) : null,
    },
  };
}
