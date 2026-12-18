/**
 * Queue health reads (lane 5, group A): what `gbrain doctor`'s queue checks, the advisor's stalled-jobs collector and
 * the submit-time queue probe ask of `minion_jobs`. SQL once for both engines; a store that is not SQL serves the same
 * members (rust/docs/store/jobs-health.md).
 *
 * Each read is the statement its caller ran through `executeRaw`, byte for byte, with the counts as numbers and the
 * rows put in the order a Rust store sorts in: ties the old statement left to the planner are broken bytewise here, in
 * JavaScript, so the statement text stays the text the caller sent. The windows the callers fixed in the statement text
 * (24 hours, 1 hour) stay fixed: `windowHours` and `stalledAfterHours` are for the store arm, and every caller passes
 * 24 and 1.
 *
 * Every function takes the engine (or a transaction) it runs on. `opts.signal` reaches the statement as it did on
 * `executeRaw`, so a timed-out probe still cancels its query.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;
type Signal = { signal?: AbortSignal };

const num = (v: unknown): number => Number(v ?? 0);
const numOrNull = (v: unknown): number | null => (v == null ? null : Number(v));
/** Bytewise order, the order a Rust store sorts strings in. */
const byteCmp = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

// ---------------------------------------------------------------- doctor: queue_health (Postgres and Rust branch)

/** The cut-offs of `computeQueueHealthCheck`'s statements; the check passes its own settings and 24 and 1 hours. */
export interface QueueHealthSpec {
  /** A name and queue is listed when more than this many jobs wait on it. */
  waitingThreshold: number;
  /** An `embed-backfill` queue is listed when its oldest waiting job is older than this many hours. */
  oldWaitingHours: number;
  /** The look-back of the watchdog-kill and prompt_too_long counts, in hours. */
  windowHours: number;
  /** An active job is stalled-forever when it started more than this many hours ago. */
  stalledAfterHours: number;
}

/** What the `queue_health` check reads, but not the per-queue waiting list (`listWaitingByQueue`). */
export interface QueueHealthSignals {
  /** The five oldest stalled-forever active jobs, oldest start first; `total` counts every one. */
  stalled: Array<{ id: number; name: string; total: number }>;
  /** Waiting depth per name and queue above the threshold, deepest first, at most five. */
  depth: Array<{ name: string; queue: string; depth: number }>;
  /** Jobs dead-lettered or failed by the RSS watchdog inside the window. */
  rss_kills: number;
  /** Dead `subagent` jobs with a `prompt_too_long:` error inside the window, by dream phase. */
  prompt_too_long: Array<{ phase: 'patterns' | 'synthesize' | 'other'; cnt: number }>;
  /** Waiting `embed-backfill` jobs per queue whose oldest is past `oldWaitingHours`, oldest first. */
  old_embed_backfill: Array<{ name: string; queue: string; depth: number; oldest_age_seconds: number }>;
}

export async function readQueueHealthSignals(tx: Raw, spec: QueueHealthSpec): Promise<QueueHealthSignals> {
  // issue #1801: column is `status`, not `state`. #7145: total counts every stalled job, not only the five listed.
  const stalled = await tx.executeRaw<{ id: number | string; name: string; total: number | string }>(
    `SELECT id, name, started_at::text AS started_at, count(*) OVER ()::int AS total
           FROM minion_jobs
          WHERE status = 'active'
            AND started_at IS NOT NULL
            AND started_at < now() - interval '1 hour'
          ORDER BY started_at ASC
          LIMIT 5`,
    );
  const depth = await tx.executeRaw<{ name: string; queue: string; depth: number | string }>(
    `SELECT name, queue, count(*)::int AS depth
           FROM minion_jobs
          WHERE status = 'waiting'
          GROUP BY name, queue
         HAVING count(*) > $1
          ORDER BY depth DESC
          LIMIT 5`,
    [spec.waitingThreshold]);
  const rss = await tx.executeRaw<{ cnt: number | string }>(
    `SELECT count(*)::int AS cnt
         FROM minion_jobs
        WHERE status IN ('dead', 'failed')
          AND finished_at > now() - interval '24 hours'
          AND error_text = 'aborted: watchdog'`,
  );
  const promptTooLong = await tx.executeRaw<{ phase: 'patterns' | 'synthesize' | 'other'; cnt: number | string }>(
    `SELECT CASE WHEN key LIKE 'dream:patterns:%' THEN 'patterns'
                   WHEN key LIKE 'dream:synth%' THEN 'synthesize'
                   ELSE 'other' END AS phase,
              count(*)::int AS cnt
         FROM (SELECT COALESCE(idempotency_key, data->>'__released_idempotency_key') AS key
                 FROM minion_jobs
                WHERE name = 'subagent'
                  AND status = 'dead'
                  AND finished_at > now() - interval '24 hours'
                  AND error_text LIKE 'prompt_too_long:%') dead
        GROUP BY 1`,
  );
  const oldWaiting = await tx.executeRaw<{ name: string; queue: string; depth: number | string; oldest_age_seconds: number | string }>(
    `SELECT name,
              queue,
              count(*)::int AS depth,
              EXTRACT(EPOCH FROM (now() - min(created_at)))::int AS oldest_age_seconds
         FROM minion_jobs
        WHERE status = 'waiting'
          AND name = 'embed-backfill'
        GROUP BY name, queue
       HAVING min(created_at) < now() - ($1::text::interval)
        ORDER BY oldest_age_seconds DESC`,
    [`${spec.oldWaitingHours} hours`]);
  return {
    stalled: stalled.map(r => ({ id: num(r.id), name: r.name, total: num(r.total) })),
    depth: depth.map(r => ({ name: r.name, queue: r.queue, depth: num(r.depth) }))
      .sort((a, b) => b.depth - a.depth || byteCmp(a.name, b.name) || byteCmp(a.queue, b.queue)),
    rss_kills: num(rss[0]?.cnt),
    prompt_too_long: promptTooLong.map(r => ({ phase: r.phase, cnt: num(r.cnt) })).sort((a, b) => byteCmp(a.phase, b.phase)),
    old_embed_backfill: oldWaiting.map(r => ({ name: r.name, queue: r.queue, depth: num(r.depth), oldest_age_seconds: num(r.oldest_age_seconds) }))
      .sort((a, b) => b.oldest_age_seconds - a.oldest_age_seconds || byteCmp(a.queue, b.queue)),
  };
}

/** One queue's waiting jobs: how many, and the age of the oldest in whole seconds. */
export interface WaitingByQueueRow { queue: string; depth: number; oldest_age_seconds: number | null }

/**
 * Waiting jobs per queue, deepest first and by name on a tie. The Postgres and Rust branch of `queue_health` sums them. The PGLite branch
 * keeps its own ordered statement in the check (its text differs from this one).
 *
 * Perf note (twin of buildQueueDepths in status.ts): WHERE constrains only `status` — the second column of the
 * (queue, status, updated_at) wedge index — so this GROUP BY full-scans minion_jobs today. Acceptable at doctor
 * frequency over pruned waiting sets; a partial (queue, created_at) WHERE status='waiting' index is the fix if hot.
 */
export async function listWaitingByQueue(tx: Raw): Promise<WaitingByQueueRow[]> {
  const rows = await tx.executeRaw<{ queue: string; depth: number | string; oldest_age_seconds: number | string | null }>(
    `SELECT queue,
              count(*)::int AS depth,
              EXTRACT(EPOCH FROM (now() - min(created_at)))::int AS oldest_age_seconds
         FROM minion_jobs
        WHERE status = 'waiting'
        GROUP BY queue`);
  return rows.map(r => ({ queue: r.queue, depth: num(r.depth), oldest_age_seconds: numOrNull(r.oldest_age_seconds) }))
    .sort((a, b) => b.depth - a.depth || byteCmp(a.queue, b.queue));
}

/** The cut-offs of the divergence read. */
export interface QueueDivergenceSpec {
  /** The look-back of intake, completions and cancellations, in hours. */
  windowHours: number;
  /** The `error_text` prefix of a waiting-TTL cancellation (`TTL_REASON_PREFIX`). */
  ttlReasonPrefix: string;
}

/** Per job name with work waiting: intake and completions inside the window, and the waiting-TTL cancellations. */
export interface QueueDivergence {
  /** One row per name with a waiting job, by name. */
  divergence: Array<{ name: string; intake: number; completed: number; waiting: number }>;
  /** Cancelled jobs whose reason starts with the prefix, finished inside the window, per name, by name. */
  ttl_cancelled: Array<{ name: string; count: number }>;
}

export async function readQueueDivergence(tx: Raw, spec: QueueDivergenceSpec): Promise<QueueDivergence> {
  const div = await tx.executeRaw<{ name: string; intake: string; completed: string; waiting: string }>(
    `SELECT w.name,
                COALESCE(i.intake, '0') AS intake,
                COALESCE(c.completed, '0') AS completed,
                w.waiting
           FROM (SELECT name, count(*)::text AS waiting FROM minion_jobs
                  WHERE status = 'waiting' GROUP BY name) w
           LEFT JOIN (SELECT name, count(*)::text AS intake FROM minion_jobs
                  WHERE created_at > now() - interval '24 hours' GROUP BY name) i ON i.name = w.name
           LEFT JOIN (SELECT name, count(*)::text AS completed FROM minion_jobs
                  WHERE finished_at > now() - interval '24 hours' AND status = 'completed'
                  GROUP BY name) c ON c.name = w.name`,
  );
  const ttl = await tx.executeRaw<{ name: string; count: string }>(
    `SELECT name, count(*)::text AS count FROM minion_jobs
          WHERE status = 'cancelled' AND error_text LIKE $1
            AND finished_at > now() - interval '24 hours'
          GROUP BY name`,
    [`${spec.ttlReasonPrefix}%`],
  );
  return {
    divergence: div.map(r => ({ name: r.name, intake: parseInt(r.intake, 10), completed: parseInt(r.completed, 10), waiting: parseInt(r.waiting, 10) }))
      .sort((a, b) => byteCmp(a.name, b.name)),
    ttl_cancelled: ttl.map(r => ({ name: r.name, count: parseInt(r.count, 10) })).sort((a, b) => byteCmp(a.name, b.name)),
  };
}

// ---------------------------------------------------------------- doctor: wedged_queue and orphaned_private_queue

/** One queue's wedge signature. `mins_since_completion` is null when nothing in the queue ever completed. */
export interface QueueWedgeRow { queue: string; active_healthy: number; waiting: number; mins_since_completion: number | null }

/**
 * Per queue (private dream queues excluded): live-lease active rows, waiting rows and the minutes since the latest
 * completion (by `updated_at`). `active_healthy` counts only live-lock rows, so an expired-lock active row (a worker
 * that died mid-job) does not mask a wedge (Codex #6).
 */
export async function listQueueWedgeCounts(tx: Raw): Promise<QueueWedgeRow[]> {
  // The queue names come from skipping along (queue, status, updated_at), then each queue's live jobs and newest completion
  // are index reads. Past 1024 queues one pass over the table is cheaper, and the second branch does that instead.
  const rows = await tx.executeRaw<{ queue: string; active_healthy: string | number; waiting: string | number; mins_since_completion: string | number | null }>(
    `WITH RECURSIVE queues(queue, n) AS (
       (SELECT queue, 1 FROM minion_jobs ORDER BY queue LIMIT 1)
       UNION ALL
       SELECT (SELECT m.queue FROM minion_jobs m WHERE m.queue > q.queue ORDER BY m.queue LIMIT 1), q.n + 1
         FROM queues q WHERE q.queue IS NOT NULL AND q.n <= 1024
     )
     SELECT q.queue, live.active_healthy, live.waiting,
            EXTRACT(EPOCH FROM (now() - (SELECT max(updated_at) FROM minion_jobs c WHERE c.queue = q.queue AND c.status = 'completed'))) / 60
              AS mins_since_completion
       FROM queues q,
            LATERAL (SELECT count(*) FILTER (WHERE l.status = 'active' AND l.lock_until > now()) AS active_healthy,
                            count(*) FILTER (WHERE l.status = 'waiting') AS waiting
                       FROM minion_jobs l WHERE l.queue = q.queue AND l.status IN ('active', 'waiting')) live
      WHERE q.queue IS NOT NULL AND q.queue NOT LIKE 'dream-inline-%'
        AND (SELECT count(queue) FROM queues) <= 1024
     UNION ALL
     SELECT queue,
         count(*) FILTER (WHERE status = 'active' AND lock_until > now()) AS active_healthy,
         count(*) FILTER (WHERE status = 'waiting') AS waiting,
         EXTRACT(EPOCH FROM (now() - max(updated_at) FILTER (WHERE status = 'completed'))) / 60
           AS mins_since_completion
       FROM minion_jobs
       WHERE queue NOT LIKE 'dream-inline-%'
         AND (SELECT count(queue) FROM queues) > 1024
       GROUP BY queue`);
  return rows.map(r => ({ queue: r.queue, active_healthy: num(r.active_healthy), waiting: num(r.waiting), mins_since_completion: numOrNull(r.mins_since_completion) }))
    .sort((a, b) => byteCmp(a.queue, b.queue));
}

/** One dream-inline private queue as the orphan check reads it. */
export interface PrivateQueueHealthRow {
  queue: string;
  /** The smallest `data.source_id` of the queue's jobs (bytewise), or null. */
  source_id: string | null;
  active_healthy: number;
  /** Waiting-class rows: `waiting` and `delayed`. */
  waiting: number;
  paused: number;
  /** Minutes since the oldest waiting-class row was created, or null with none. */
  oldest_waiting_minutes: number | null;
  /** The oldest row's `created_at` as epoch milliseconds (any status). */
  birth_epoch_ms: number | null;
}

/** Per private dream queue (`dream-inline-%`), by queue name. */
export async function listPrivateQueueHealth(tx: Raw): Promise<PrivateQueueHealthRow[]> {
  // Only the private queues' rows are read: their names come from skipping along (queue, status, updated_at), because
  // `LIKE` cannot seek that index under a linguistic collation. Past 1024 queues one pass over the table is cheaper.
  const rows = await tx.executeRaw<Record<string, unknown>>(
    `WITH RECURSIVE queues(queue, n) AS (
       (SELECT queue, 1 FROM minion_jobs ORDER BY queue LIMIT 1)
       UNION ALL
       SELECT (SELECT m.queue FROM minion_jobs m WHERE m.queue > q.queue ORDER BY m.queue LIMIT 1), q.n + 1
         FROM queues q WHERE q.queue IS NOT NULL AND q.n <= 1024
     )
     SELECT q.queue, p.*
       FROM queues q,
            LATERAL (SELECT min(data->>'source_id') AS source_id,
                            count(*) FILTER (WHERE status = 'active' AND lock_until > now()) AS active_healthy,
                            count(*) FILTER (WHERE status IN ('waiting','delayed')) AS waiting,
                            count(*) FILTER (WHERE status = 'paused') AS paused,
                            EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE status IN ('waiting','delayed')))) / 60
                              AS oldest_waiting_minutes,
                            EXTRACT(EPOCH FROM min(created_at)) * 1000 AS birth_epoch_ms
                       FROM minion_jobs j WHERE j.queue = q.queue) p
      WHERE q.queue IS NOT NULL AND q.queue LIKE 'dream-inline-%'
        AND (SELECT count(queue) FROM queues) <= 1024
     UNION ALL
     SELECT queue,
         min(data->>'source_id') AS source_id,
         count(*) FILTER (WHERE status = 'active' AND lock_until > now()) AS active_healthy,
         count(*) FILTER (WHERE status IN ('waiting','delayed')) AS waiting,
         count(*) FILTER (WHERE status = 'paused') AS paused,
         EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE status IN ('waiting','delayed')))) / 60
           AS oldest_waiting_minutes,
         EXTRACT(EPOCH FROM min(created_at)) * 1000 AS birth_epoch_ms
       FROM minion_jobs
       WHERE queue LIKE 'dream-inline-%'
         AND (SELECT count(queue) FROM queues) > 1024
       GROUP BY queue
       ORDER BY queue`);
  return rows.map(r => ({
    queue: String(r.queue), source_id: r.source_id == null ? null : String(r.source_id), active_healthy: num(r.active_healthy),
    waiting: num(r.waiting), paused: num(r.paused), oldest_waiting_minutes: numOrNull(r.oldest_waiting_minutes), birth_epoch_ms: numOrNull(r.birth_epoch_ms),
  })).sort((x, y) => byteCmp(x.queue, y.queue));
}

// ---------------------------------------------------------------- supervisor probe and advisor

/**
 * One queue's wedge signals (`WedgeSignals` in minions/supervisor.ts): stalled and live-lease active rows, waiting rows,
 * waiting rows a handler could claim now, and the latest completion overall and on the handled names.
 */
export interface QueueWedgeSignals {
  stalled: number;
  activeHealthy: number;
  waiting: number;
  waitingClaimable: number;
  lastCompleted: Date | null;
  lastCompletedClaimable: Date | null;
}

export async function readWedgeSignals(tx: Raw, queue: string, handlerNames: readonly string[], opts?: Signal): Promise<QueueWedgeSignals> {
  const rows = await tx.executeRaw<{
    stalled: string; active_healthy: string; waiting: string; waiting_claimable: string;
    last_completed: string | null; last_completed_claimable: string | null;
  }>(
    // Counts read the live statuses only, and each completion time is read from the newest end of
    // (queue, status, updated_at): an aggregate over `queue = $1` would read every job the queue ever ran.
    `SELECT
       count(*) FILTER (WHERE status = 'active' AND lock_until < now())::text AS stalled,
       count(*) FILTER (WHERE status = 'active' AND lock_until > now())::text AS active_healthy,
       count(*) FILTER (WHERE status = 'waiting')::text AS waiting,
       count(*) FILTER (WHERE (status = 'waiting'
                          OR (status = 'delayed' AND delay_until <= now()))
                         AND name = ANY($2::text[]))::text AS waiting_claimable,
       (SELECT max(updated_at) FROM minion_jobs
         WHERE queue = $1 AND status = 'completed')::text AS last_completed,
       (SELECT updated_at FROM minion_jobs
         WHERE queue = $1 AND status = 'completed' AND name = ANY($2::text[])
         ORDER BY updated_at DESC LIMIT 1)::text AS last_completed_claimable
     FROM minion_jobs
     WHERE queue = $1 AND status IN ('waiting', 'active', 'delayed')`,
    [queue, [...handlerNames]],
    opts,
  );
  const row = rows[0] ?? {
    stalled: '0', active_healthy: '0', waiting: '0',
    waiting_claimable: '0', last_completed: null, last_completed_claimable: null,
  };
  return {
    stalled: parseInt(row.stalled ?? '0', 10),
    activeHealthy: parseInt(row.active_healthy ?? '0', 10),
    waiting: parseInt(row.waiting ?? '0', 10),
    waitingClaimable: parseInt(row.waiting_claimable ?? '0', 10),
    lastCompleted: row.last_completed ? new Date(row.last_completed) : null,
    lastCompletedClaimable: row.last_completed_claimable ? new Date(row.last_completed_claimable) : null,
  };
}

/** The age in whole seconds of the oldest waiting job in `queue`, or null with none. */
export async function readOldestWaitingAge(tx: Raw, queue: string, opts?: Signal): Promise<number | null> {
  const rows = await tx.executeRaw<{ age: number | string | null }>(
    // OFFSET 0: read the waiting jobs, then take the minimum. Otherwise the planner walks idx_minion_jobs_created from
    // the oldest job to the first waiting one, which is the whole job history.
    `SELECT EXTRACT(EPOCH FROM (now() - min(created_at)))::int AS age
       FROM (SELECT created_at FROM minion_jobs WHERE queue = $1 AND status = 'waiting' OFFSET 0) waiting`,
    [queue],
    opts,
  );
  return numOrNull(rows[0]?.age);
}

/** Active jobs whose lock lapsed or whose stalled counter reached two, per name, most first and by name on a tie. */
export async function listStuckActiveJobsByName(tx: Raw): Promise<Array<{ name: string; n: number }>> {
  const rows = await tx.executeRaw<{ name: string; n: number | string }>(
    `SELECT name, count(*)::int AS n
           FROM minion_jobs
          WHERE status = 'active'
            AND (lock_until < now() OR stalled_counter >= 2)
          GROUP BY name
          ORDER BY n DESC`);
  return rows.map(r => ({ name: r.name, n: num(r.n) })).sort((a, b) => b.n - a.n || byteCmp(a.name, b.name));
}
