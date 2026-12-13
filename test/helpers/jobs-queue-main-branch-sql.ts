/**
 * The statements the queue lane moved into engine-sql/jobs.ts and engine-sql/jobs-queue.ts, as the main branch at
 * 1e6fb5f1df sent them. Every builder below is a verbatim copy of the main-branch code (minions/queue.ts,
 * minions/job-insight.ts, minions/queue-families.ts, commands/jobs/stats.ts, minions/submission-authority.ts and the
 * owner helpers of minions/types.ts); none is produced from the engine-sql helpers, so a drift in those helpers cannot
 * hide here. Each builder returns the statements in the order the main branch sent them, with the parameter list as it
 * was passed (`undefined` where the main branch passed none).
 *
 * Used by test/jobs-queue-master-sql-pin.test.ts.
 */
import type { JobActor, JobOwner } from '../../src/core/minions/types.ts';

export type SentStatement = { text: string; params: unknown[] | undefined };

// ---- minions/types.ts (owner fence) -------------------------------------------------------------------------------

function jobActorSql(first: number, alias?: string): string {
  const grant = `${alias ? alias + '.' : ''}submission_authority->'grant'`;
  const actingFor = `${grant}->'actingFor'`;
  const audience = `COALESCE(CASE WHEN jsonb_typeof(${actingFor}) = 'array' THEN (SELECT string_agg(DISTINCT e COLLATE "C", ',' ORDER BY e COLLATE "C") FROM jsonb_array_elements_text(${actingFor}) e) WHEN ${actingFor} IS NOT NULL THEN '!' END, '') = $${first + 3}::text`;
  return [...['system', 'external_id', 'member'].map((key, i) => `COALESCE(${grant}->'actor'->>'${key}', '') = $${first + i}::text`), audience].join(' AND ');
}

function jobOwnedSql(first: number, alias?: string): string {
  const t = alias ? `${alias}.` : '';
  const principal = `${t}submission_authority->'principal'`;
  return `((${principal}->>'kind' = $${first}::text AND ${principal}->>'id' = $${first + 1}::text)
      OR (${principal} IS NULL AND ${t}data->>'__owner_client_id' = $${first + 2}::text)) AND ${jobActorSql(first + 3, alias)}`;
}

function jobOwnerParams(owner: JobOwner): unknown[] {
  return [owner.principal?.kind ?? null, owner.principal?.id ?? null, owner.clientId, ...owner.actor];
}

// ---- minions/submission-authority.ts (assertNoUnreviewedJobs) ----------------------------------------------------

const LIVE_JOB_STATUSES = ['waiting', 'active', 'delayed', 'waiting-children', 'paused'] as const;
const UNREVIEWED_LIVE_JOBS_WHERE = `status IN (${LIVE_JOB_STATUSES.map(s => `'${s}'`).join(',')})
        AND submission_authority IS DISTINCT FROM '{"version":1,"kind":"application"}'::jsonb`;

export function mainUnreviewedJobs(): SentStatement {
  return {
    text: `SELECT id, submission_authority FROM minion_jobs
      WHERE ${UNREVIEWED_LIVE_JOBS_WHERE}`,
    params: undefined,
  };
}

// ---- minions/queue.ts ---------------------------------------------------------------------------------------------

function markedJobSql(param: string): string {
  return `(COALESCE(stacktrace, '[]'::jsonb) @> jsonb_build_array(${param}::text))`;
}

function overdueSuspectSql(mark: string, waitMs: string): string {
  return `(${markedJobSql(mark)} AND updated_at <= now() - (${waitMs}::double precision * interval '1 millisecond'))`;
}

export function mainPromoteDelayed(): SentStatement {
  return {
    text: `UPDATE minion_jobs SET status = 'waiting', delay_until = NULL,
        started_at = NULL,
        lock_token = NULL, lock_until = NULL, updated_at = now()
       WHERE status = 'delayed' AND delay_until <= now()
       RETURNING *`,
    params: undefined,
  };
}

export function mainHasOverdueWatchdogSuspect(queue: string, registeredNames: string[], mark: string, suspectWaitMs: number): SentStatement {
  return {
    text: `SELECT EXISTS (SELECT 1 FROM minion_jobs WHERE queue = $1 AND status = 'waiting' AND submission_authority IS NOT NULL AND name = ANY($2)
         AND ${overdueSuspectSql('$3', '$4')}) AS overdue`,
    params: [queue, registeredNames, mark, suspectWaitMs],
  };
}

export function mainGetJob(id: number): SentStatement {
  return { text: 'SELECT * FROM minion_jobs WHERE id = $1', params: [id] };
}

export function mainRemoveJob(id: number): SentStatement {
  return { text: `DELETE FROM minion_jobs WHERE id = $1 AND status IN ('completed', 'dead', 'cancelled', 'failed') RETURNING id`, params: [id] };
}

export function mainPauseJob(id: number): SentStatement {
  return {
    text: `UPDATE minion_jobs SET status = 'paused',
        lock_token = NULL, lock_until = NULL, updated_at = now()
       WHERE id = $1 AND status IN ('waiting', 'active', 'delayed')
       RETURNING *`,
    params: [id],
  };
}

export function mainResumeJob(id: number): SentStatement {
  return {
    text: `UPDATE minion_jobs SET status = 'waiting',
        lock_token = NULL, lock_until = NULL, updated_at = now()
       WHERE id = $1 AND status = 'paused'
       RETURNING *`,
    params: [id],
  };
}

export function mainRenewLock(id: number, lockToken: string, lockDurationMs: number): SentStatement {
  return {
    text: `UPDATE minion_jobs SET lock_until = now() + ($1::double precision * interval '1 millisecond'), updated_at = now()
       WHERE id = $2 AND lock_token = $3 AND status = 'active'
       RETURNING id`,
    params: [lockDurationMs, id, lockToken],
  };
}

export function mainGetJobs(opts?: { status?: string; queue?: string; name?: string; limit?: number; offset?: number; ownerClientId?: string }): SentStatement {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  if (opts?.status) {
    conditions.push(`status = $${idx++}`);
    params.push(opts.status);
  }
  if (opts?.queue) {
    conditions.push(`queue = $${idx++}`);
    params.push(opts.queue);
  }
  if (opts?.name) {
    conditions.push(`name = $${idx++}`);
    params.push(opts.name);
  }
  if (opts?.ownerClientId) {
    conditions.push(`data->>'__owner_client_id' = $${idx++}`);
    params.push(opts.ownerClientId);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const limit = opts?.limit ?? 50;
  const offset = opts?.offset ?? 0;

  return {
    text: `SELECT * FROM minion_jobs ${where} ORDER BY created_at DESC LIMIT $${idx++} OFFSET $${idx}`,
    params: [...params, limit, offset],
  };
}

const CHILD_DONE = `INSERT INTO minion_inbox (job_id, sender, payload)
           SELECT $1, 'minions', $2::jsonb
           WHERE EXISTS (
             SELECT 1 FROM minion_jobs
             WHERE id = $1 AND status NOT IN ('completed','failed','dead','cancelled')
           )`;

/** completeJob's and cancelJobs' parent wake (11-space indent). */
const RESOLVE_PARENT = `UPDATE minion_jobs SET status = 'waiting', started_at = NULL, updated_at = now()
           WHERE id = $1 AND status = 'waiting-children'
             AND NOT EXISTS (
               SELECT 1 FROM minion_jobs
               WHERE parent_job_id = $1
                 AND status NOT IN ('completed', 'failed', 'dead', 'cancelled')
             )`;

/** failJob's parent wake after `remove_dep`, `ignore` or `continue` (13-space indent on the main branch). */
const RESOLVE_PARENT_AFTER_FAIL = `UPDATE minion_jobs SET status = 'waiting', started_at = NULL, updated_at = now()
             WHERE id = $1 AND status = 'waiting-children'
               AND NOT EXISTS (
                 SELECT 1 FROM minion_jobs
                 WHERE parent_job_id = $1
                   AND status NOT IN ('completed', 'failed', 'dead', 'cancelled')
               )`;

/** A finished job row as the main branch decoded it: the fields the statements after the UPDATE read. */
export interface FinishedRow { id: number; name: string; parent_job_id: number | null; tokens_input?: number; tokens_output?: number; tokens_cache_read?: number; remove_on_complete?: boolean; remove_on_fail?: boolean; on_child_fail?: string }

export function mainCompleteJob(id: number, lockToken: string, result: Record<string, unknown> | undefined, peekParent: number | null, completed: FinishedRow | null): SentStatement[] {
  const out: SentStatement[] = [{ text: `SELECT parent_job_id FROM minion_jobs WHERE id = $1`, params: [id] }];
  if (peekParent) out.push({ text: `SELECT id FROM minion_jobs WHERE id = $1 FOR UPDATE`, params: [peekParent] });
  out.push({
    text: `UPDATE minion_jobs SET status = 'completed', result = $1::jsonb,
          finished_at = now(), lock_token = NULL, lock_until = NULL, updated_at = now()
         WHERE id = $2 AND status = 'active' AND lock_token = $3
         RETURNING *`,
    params: [result ?? null, id, lockToken],
  });
  if (!completed) return out;
  const tokensInput = completed.tokens_input ?? 0, tokensOutput = completed.tokens_output ?? 0, tokensCacheRead = completed.tokens_cache_read ?? 0;
  if (completed.parent_job_id) {
    if (tokensInput > 0 || tokensOutput > 0 || tokensCacheRead > 0) {
      out.push({
        text: `UPDATE minion_jobs SET
              tokens_input = tokens_input + $1,
              tokens_output = tokens_output + $2,
              tokens_cache_read = tokens_cache_read + $3,
              updated_at = now()
             WHERE id = $4 AND status NOT IN ('completed', 'failed', 'dead', 'cancelled')`,
        params: [tokensInput, tokensOutput, tokensCacheRead, completed.parent_job_id],
      });
    }
    const childDone = { type: 'child_done', child_id: completed.id, job_name: completed.name, result: result ?? null, outcome: 'complete' };
    out.push({ text: CHILD_DONE, params: [completed.parent_job_id, childDone] });
    out.push({ text: RESOLVE_PARENT, params: [completed.parent_job_id] });
  }
  if (completed.remove_on_complete) out.push({ text: `DELETE FROM minion_jobs WHERE id = $1`, params: [completed.id] });
  return out;
}

export function mainFailJob(
  id: number, lockToken: string, errorText: string, newStatus: 'delayed' | 'failed' | 'dead', backoffMs: number | undefined,
  result: Record<string, unknown> | undefined, peekParent: number | null, failed: FinishedRow | null,
): SentStatement[] {
  const out: SentStatement[] = [{ text: `SELECT parent_job_id FROM minion_jobs WHERE id = $1`, params: [id] }];
  if (peekParent) out.push({ text: `SELECT id FROM minion_jobs WHERE id = $1 FOR UPDATE`, params: [peekParent] });
  out.push({
    text: `UPDATE minion_jobs SET
          status = $1, error_text = $2, attempts_made = attempts_made + 1,
          stacktrace = COALESCE(stacktrace, '[]'::jsonb) || to_jsonb($3::text),
          delay_until = CASE WHEN $1 = 'delayed' THEN now() + ($4::double precision * interval '1 millisecond') ELSE NULL END,
          finished_at = CASE WHEN $1 IN ('failed', 'dead') THEN now() ELSE NULL END,
          started_at = CASE WHEN $1 = 'delayed' THEN NULL ELSE started_at END,
          result = COALESCE($7::jsonb, result),
          lock_token = NULL, lock_until = NULL, updated_at = now()
         WHERE id = $5 AND status = 'active' AND lock_token = $6
         RETURNING *`,
    params: [newStatus, errorText, errorText, backoffMs ?? 0, id, lockToken, result ?? null],
  });
  if (!failed) return out;
  const terminal = newStatus === 'failed' || newStatus === 'dead';
  if (terminal && failed.parent_job_id) {
    const childDone = { type: 'child_done', child_id: failed.id, job_name: failed.name, result: null, outcome: newStatus === 'dead' ? 'dead' : 'failed', error: errorText };
    out.push({ text: CHILD_DONE, params: [failed.parent_job_id, childDone] });
    if (failed.on_child_fail === 'fail_parent') {
      out.push({
        text: `UPDATE minion_jobs SET status = 'failed', lock_token = NULL, lock_until = NULL,
              error_text = $1, finished_at = now(), updated_at = now()
             WHERE id = $2 AND status = 'waiting-children'`,
        params: [`child job ${failed.id} failed: ${errorText}`, failed.parent_job_id],
      });
    } else if (failed.on_child_fail === 'remove_dep') {
      out.push({ text: `UPDATE minion_jobs SET parent_job_id = NULL, updated_at = now() WHERE id = $1`, params: [failed.id] });
      out.push({ text: RESOLVE_PARENT_AFTER_FAIL, params: [failed.parent_job_id] });
    } else {
      out.push({ text: RESOLVE_PARENT_AFTER_FAIL, params: [failed.parent_job_id] });
    }
  }
  if (terminal && failed.remove_on_fail) out.push({ text: `DELETE FROM minion_jobs WHERE id = $1`, params: [failed.id] });
  return out;
}

/** cancelJobs: the cancel walk, then per cancelled child its child_done and per parent the wake. */
export function mainCancelJobs(ids: number[], opts: { reason?: string; rootStatuses?: string[]; owner?: JobOwner }, cancelled: Array<{ id: number; name: string; parent_job_id: number | null }>): SentStatement[] {
  const rootStatuses = opts?.rootStatuses ?? null;
  const owner = opts?.owner;
  const out: SentStatement[] = [{
    text: `WITH RECURSIVE descendants AS (
          SELECT id, 0 AS d FROM minion_jobs
           WHERE id = ANY($1::int[])
             AND ($3::text[] IS NULL OR status = ANY($3::text[]))
             ${owner ? `AND ${jobOwnedSql(4)}` : ''}
          UNION ALL
          SELECT m.id, descendants.d + 1
            FROM minion_jobs m
            JOIN descendants ON m.parent_job_id = descendants.id
            WHERE descendants.d < 100
        )
        UPDATE minion_jobs SET
          status = 'cancelled',
          lock_token = NULL,
          lock_until = NULL,
          -- Reason stamps ROOT ids only: a descendant is bookkeeping-cancelled
          -- because its parent went away, not because IT hit the caller's
          -- reason (e.g. a waiting-TTL child would otherwise carry a factually
          -- false 'waited > Nh' text AND inflate the LIKE-prefix stats the
          -- alerting surfaces count).
          error_text = CASE WHEN id = ANY($1::int[]) THEN COALESCE($2, error_text) ELSE error_text END,
          finished_at = now(),
          updated_at = now()
         WHERE id IN (SELECT id FROM descendants)
           AND status IN ('waiting','active','delayed','waiting-children','paused')
         RETURNING *`,
    params: [ids, opts?.reason ?? null, rootStatuses, ...(owner ? jobOwnerParams(owner) : [])],
  }];
  const parentIds = new Set<number>();
  for (const r of cancelled) {
    if (r.parent_job_id == null) continue;
    parentIds.add(r.parent_job_id);
    const childDone = { type: 'child_done', child_id: r.id, job_name: r.name, result: null, outcome: 'cancelled', error: 'cancelled' };
    out.push({ text: CHILD_DONE, params: [r.parent_job_id, childDone] });
  }
  for (const parentId of parentIds) out.push({ text: RESOLVE_PARENT, params: [parentId] });
  return out;
}

/** getStats: status, type, drain, depth, stalled and wedge reads, in that order. */
export function mainGetStats(sinceIso: string, wedgeQueue: string): SentStatement[] {
  return [
    { text: `SELECT status, count(*)::text as count FROM minion_jobs GROUP BY status`, params: undefined },
    {
      text: `SELECT name,
        count(*)::text as total,
        count(*) FILTER (WHERE status = 'completed')::text as completed,
        count(*) FILTER (WHERE status = 'failed')::text as failed,
        count(*) FILTER (WHERE status = 'dead')::text as dead,
        avg(EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000) FILTER (WHERE finished_at IS NOT NULL AND started_at IS NOT NULL) as avg_duration_ms
       FROM minion_jobs WHERE created_at >= $1
       GROUP BY name ORDER BY total DESC`,
      params: [sinceIso],
    },
    {
      text: `SELECT name,
        count(*) FILTER (WHERE status = 'completed')::text AS d_completed,
        count(*) FILTER (WHERE status = 'failed')::text AS d_failed,
        count(*) FILTER (WHERE status = 'dead')::text AS d_dead,
        count(*) FILTER (WHERE status = 'cancelled')::text AS d_cancelled
       FROM minion_jobs
       WHERE finished_at IS NOT NULL AND finished_at >= $1
         AND status IN ('completed','failed','dead','cancelled')
       GROUP BY name`,
      params: [sinceIso],
    },
    {
      text: `SELECT name,
        count(*)::text AS waiting_now,
        EXTRACT(EPOCH FROM (now() - min(created_at)))::text AS oldest_waiting_seconds
       FROM minion_jobs WHERE status = 'waiting'
       GROUP BY name`,
      params: [],
    },
    { text: `SELECT count(*)::text as count FROM minion_jobs WHERE status = 'active' AND lock_until < now()`, params: undefined },
    {
      text: `SELECT
         count(*) FILTER (WHERE status = 'active' AND lock_until > now())::text AS active_healthy,
         count(*) FILTER (WHERE status = 'waiting')::text AS waiting,
         max(updated_at) FILTER (WHERE status = 'completed')::text AS last_completed
       FROM minion_jobs
       WHERE queue = $1`,
      params: [wedgeQueue],
    },
  ];
}

// ---- minions/queue-families.ts ------------------------------------------------------------------------------------

const DREAM_INLINE_PRIVATE_QUEUE_PREFIX = 'dream-inline-';

export function mainQueueFamilyStats(sinceIso: string): SentStatement {
  return {
    text: `SELECT CASE WHEN queue LIKE '${DREAM_INLINE_PRIVATE_QUEUE_PREFIX}%' THEN '${DREAM_INLINE_PRIVATE_QUEUE_PREFIX.slice(0, -1)}' ELSE queue END AS queue,
       count(DISTINCT queue)::text AS queues,
       count(*) FILTER (WHERE status = 'waiting')::text AS waiting_now,
       count(*) FILTER (WHERE status = 'active')::text AS active_now,
       count(*) FILTER (WHERE created_at >= $1)::text AS total,
       count(*) FILTER (WHERE created_at >= $1 AND status = 'completed')::text AS completed,
       count(*) FILTER (WHERE created_at >= $1 AND status = 'failed')::text AS failed,
       count(*) FILTER (WHERE created_at >= $1 AND status = 'dead')::text AS dead
     FROM minion_jobs WHERE created_at >= $1 OR status IN ('waiting', 'active')
     GROUP BY 1 ORDER BY 1`,
    params: [sinceIso],
  };
}

// ---- minions/job-insight.ts (describeJobs) ------------------------------------------------------------------------

/** describeJobs' reads after the clock read, in order: meta, then (waiting) ahead and holders, children, locks, spend, foreign tokens. */
export function mainDescribeJobsReads(input: {
  ids: number[]; waitingIds: number[]; waitingQueues: string[]; parentIds: number[]; lockIds: string[]; holderQueue: string; owner: JobOwner | null;
}): SentStatement[] {
  const { ids, owner } = input;
  const HOLDER_ROW_QUEUE = input.holderQueue;
  const ownerArgs = owner ? jobOwnerParams(owner) : [];
  const owned = (alias: string, first: number) => owner ? `COALESCE((${jobOwnedSql(first, alias)}), false)` : 'true';
  const out: SentStatement[] = [];
  out.push({
    text: `SELECT j.id, CASE WHEN j.submission_authority->>'kind' = 'application' THEN j.data->>'__submitter' END AS submitter,
            ${owned('j', 2)} AS owned, ${owned('p', 2)} AS parent_owned
       FROM minion_jobs j LEFT JOIN minion_jobs p ON p.id = j.parent_job_id
      WHERE j.id = ANY($1::int[])`, params: [ids, ...ownerArgs],
  });
  if (input.waitingIds.length > 0) {
    out.push({
      text: `SELECT j.id, (SELECT count(*) FROM minion_jobs w
                      WHERE w.queue = j.queue AND w.status = 'waiting'
                        AND (w.priority, w.created_at, w.id) < (j.priority, j.created_at, j.id)) AS ahead
         FROM minion_jobs j WHERE j.id = ANY($1::int[])`, params: [input.waitingIds],
    });
    out.push({
      text: `SELECT a.id, a.name, a.queue, ${owned('a', 3)} AS owned FROM minion_jobs a
        WHERE a.status = 'active' AND a.queue = ANY($1::text[]) AND a.queue <> $2 ORDER BY a.started_at ASC NULLS LAST, a.id ASC LIMIT 500`,
      params: [input.waitingQueues, HOLDER_ROW_QUEUE, ...ownerArgs],
    });
  }
  if (input.parentIds.length > 0) {
    out.push({
      text: `SELECT c.id, c.parent_job_id, ${owned('c', 2)} AS owned FROM minion_jobs c
        WHERE c.parent_job_id = ANY($1::int[]) AND c.status NOT IN ('completed','failed','dead','cancelled') ORDER BY c.id ASC`,
      params: [input.parentIds, ...ownerArgs],
    });
  }
  if (input.lockIds.length > 0) {
    out.push({
      text: `SELECT l.id, l.holder_pid, l.holder_host, l.acquired_at, l.ttl_expires_at, b.data->'drain_lease_beacon' AS beacon,
              ${owned('h', 3)} AS holder_owned
         FROM gbrain_cycle_locks l
         LEFT JOIN minion_jobs b ON b.queue = $2 AND b.lock_token = l.acquisition_token::text
         LEFT JOIN minion_jobs h ON (b.data->'drain_lease_beacon'->>'kind') = 'job'
                                AND h.id::text = (b.data->'drain_lease_beacon'->>'id')
        WHERE l.id = ANY($1::text[]) AND l.ttl_expires_at > now()`, params: [input.lockIds, HOLDER_ROW_QUEUE, ...ownerArgs],
    });
  }
  out.push({
    text: `WITH RECURSIVE tree(root, id, owned, depth) AS (
       SELECT s.id, s.id, ${owned('s', 2)}, 0 FROM minion_jobs s WHERE s.id = ANY($1::int[])
       UNION ALL
       SELECT t.root, c.id, ${owned('c', 2)}, t.depth + 1 FROM minion_jobs c JOIN tree t ON c.parent_job_id = t.id WHERE t.depth < 20
     )
     SELECT t.root, (t.id = t.root) AS self,
            sum(r.actual_cents) FILTER (WHERE r.status = 'settled' AND r.actual_cents IS NOT NULL) AS settled_cents,
            count(*) FILTER (WHERE r.status = 'settled' AND r.actual_cents IS NOT NULL) AS priced,
            count(*) FILTER (WHERE r.status <> 'settled' OR r.actual_cents IS NULL) AS unsettled
       FROM tree t JOIN mcp_spend_reservations r ON r.job_id = t.id
      WHERE t.id = t.root OR t.owned
      GROUP BY 1, 2`, params: [ids, ...ownerArgs],
  });
  if (owner !== null) {
    out.push({
      text: `WITH RECURSIVE walk(root, id, depth) AS (
         SELECT s.id, s.id, 0 FROM minion_jobs s WHERE s.id = ANY($1::int[])
         UNION ALL
         SELECT w.root, k.id, w.depth + 1 FROM minion_jobs k JOIN walk w ON k.parent_job_id = w.id
          WHERE w.depth < 20 AND k.status = 'completed' AND ${owned('k', 2)}
       )
       SELECT w.root AS parent_job_id, sum(c.tokens_input) AS i, sum(c.tokens_output) AS o, sum(c.tokens_cache_read) AS c
         FROM walk w JOIN minion_jobs c ON c.parent_job_id = w.id
        WHERE c.status = 'completed' AND NOT ${owned('c', 2)}
        GROUP BY 1`, params: [ids, ...ownerArgs],
    });
  }
  return out;
}

// ---- commands/jobs/stats.ts (side reads) --------------------------------------------------------------------------

export function mainTtlCancelledByName(ttlReasonPrefix: string): SentStatement {
  return {
    text: `SELECT name, count(*)::text AS count FROM minion_jobs
            WHERE status = 'cancelled' AND error_text LIKE $1
              AND finished_at > now() - interval '24 hours'
            GROUP BY name ORDER BY count(*) DESC`,
    params: [`${ttlReasonPrefix}%`],
  };
}

export function mainWaitingScopeState(name: string, statsQueue: string, lastReturnedJobId: number): SentStatement {
  return {
    text: `WITH target AS (
                   SELECT id, started_at, status, lock_until,
                          COALESCE(data->>'sourceId', data->>'source_id') AS scope
                     FROM minion_jobs WHERE id = $3 AND name = $1 AND queue = $2
                 )
                 SELECT (SELECT count(*)::text FROM minion_jobs m, target t
                          WHERE m.name = $1 AND m.queue = $2 AND m.status = 'waiting'
                            AND COALESCE(m.data->>'sourceId', m.data->>'source_id') IS NOT DISTINCT FROM t.scope) AS waiting,
                        (SELECT id::text FROM target WHERE status = 'active' AND lock_until > now()) AS live_id,
                        (SELECT floor(EXTRACT(EPOCH FROM (now() - started_at)) / 60)::text FROM target
                          WHERE status = 'active' AND lock_until > now()) AS age_min`,
    params: [name, statsQueue, lastReturnedJobId],
  };
}

export function mainLeasePressure(): SentStatement {
  return {
    text: `SELECT count(*)::text AS count FROM minion_lease_pressure_log
            WHERE bounced_at > now() - interval '1 hour'`,
    params: undefined,
  };
}

export function mainRecentCompletedSubagents(): SentStatement {
  return {
    text: `SELECT count(*)::text AS count FROM minion_jobs
              WHERE finished_at > now() - interval '1 hour'
                AND status = 'completed' AND name = 'subagent'`,
    params: undefined,
  };
}

export function mainRecentFailedJobErrors(): SentStatement {
  return {
    text: `SELECT id, error_text AS last_error FROM minion_jobs
              WHERE status IN ('dead', 'failed')
                AND updated_at > now() - interval '24 hours'`,
    params: undefined,
  };
}

/** A fenced caller's owner, for the owner-fenced builders above. */
export function sampleOwner(actor: JobActor = ['sys', 'ext', 'member', 'a,b']): JobOwner {
  return { principal: { kind: 'oauth_client', id: 'client-1' }, clientId: 'client-1', actor };
}
