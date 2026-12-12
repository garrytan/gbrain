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
import type { ChildDoneMessage, JobActor, JobOwner } from '../minions/types.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import { CHILD_DONE_SQL, RESOLVE_PARENT_SQL, overdueSuspectFragment, type JobRow } from './jobs.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** Statuses the claim gate covers: a row in one of them blocks every worker while its authority is unparsable. */
export const LIVE_JOB_STATUSES = ['waiting', 'active', 'delayed', 'waiting-children', 'paused'] as const;

/**
 * The claim gate's population predicate, shared by `assertNoUnreviewedJobs` and the doctor `legacy_job_authority`
 * check so their counts can never drift (both re-exported from minions/submission-authority.ts). Callers keep the rows
 * `parseSubmissionAuthority` rejects.
 */
export const UNREVIEWED_LIVE_JOBS_WHERE = `status IN ('waiting','active','delayed','waiting-children','paused')
        AND submission_authority IS DISTINCT FROM '{"version":1,"kind":"application"}'::jsonb`;

/** Live jobs whose authority is not exactly the application authority, by id (the caller keeps the unparsable ones). */
export async function listUnreviewedJobs(tx: Raw): Promise<Array<{ id: number; submission_authority: unknown }>> {
  return tx.executeRaw<{ id: number; submission_authority: unknown }>(
    `SELECT id, submission_authority FROM minion_jobs
      WHERE ${UNREVIEWED_LIVE_JOBS_WHERE}
      ORDER BY id`);
}

/** Moves every `delayed` job whose `delay_until` has passed back to `waiting`; returns the promoted rows. */
export async function promoteDelayedJobs(tx: Raw): Promise<JobRow[]> {
  return tx.executeRaw<JobRow>(
    `UPDATE minion_jobs SET status = 'waiting', delay_until = NULL,
        started_at = NULL,
        lock_token = NULL, lock_until = NULL, updated_at = now()
       WHERE status = 'delayed' AND delay_until <= now()
       RETURNING *`
  );
}

/**
 * Whether a waiting job of `names` in `queue` carries the watchdog mark and was requeued at least `waitMs` ago
 * (GST-2529): the worker then passes `suspectWaitMs` to the claim. False for no names.
 */
export async function hasOverdueWatchdogSuspect(tx: Raw, queue: string, names: readonly string[], waitMs: number): Promise<boolean> {
  if (names.length === 0) return false;
  const { text, params } = renderFragment(sqlFragment`SELECT EXISTS (SELECT 1 FROM minion_jobs WHERE queue = ${queue} AND status = 'waiting' AND submission_authority IS NOT NULL AND name = ANY(${names})
         AND ${overdueSuspectFragment(waitMs)}) AS overdue`);
  const rows = await tx.executeRaw<{ overdue: boolean }>(text, params);
  return rows[0]?.overdue === true;
}

/** Deletes a job in a terminal status (`completed`, `dead`, `cancelled`, `failed`); false when it is live or gone. */
export async function deleteTerminalJob(tx: Raw, id: number): Promise<boolean> {
  const rows = await tx.executeRaw<JobRow>(
    `DELETE FROM minion_jobs WHERE id = $1 AND status IN ('completed', 'dead', 'cancelled', 'failed') RETURNING id`,
    [id]
  );
  return rows.length > 0;
}

/**
 * True when the job's accepted actor and audience equal `actor`: `jobActorSql` (minions/types.ts) as a fragment, so
 * the values are bound and the placeholders numbered by `renderFragment`.
 */
function jobActorFragment(actor: JobActor) {
  const [system, externalId, member, audience] = actor;
  const grant = trustedSql(`submission_authority->'grant'`);
  return sqlFragment`COALESCE(${grant}->'actor'->>'system', '') = ${system}::text AND COALESCE(${grant}->'actor'->>'external_id', '') = ${externalId}::text AND COALESCE(${grant}->'actor'->>'member', '') = ${member}::text AND COALESCE(CASE WHEN jsonb_typeof(${grant}->'actingFor') = 'array' THEN (SELECT string_agg(DISTINCT e COLLATE "C", ',' ORDER BY e COLLATE "C") FROM jsonb_array_elements_text(${grant}->'actingFor') e) WHEN ${grant}->'actingFor' IS NOT NULL THEN '!' END, '') = ${audience}::text`;
}

/**
 * True when the job belongs to `owner`: `jobOwnedSql` (minions/types.ts) as a fragment. A job with a recorded principal
 * matches on that principal only; a job with none matches only its `__owner_client_id` stamp. Either way its actor and
 * audience must equal the caller's.
 */
function jobOwnedFragment(owner: JobOwner) {
  const principal = trustedSql(`submission_authority->'principal'`);
  return sqlFragment`((${principal}->>'kind' = ${owner.principal?.kind ?? null}::text AND ${principal}->>'id' = ${owner.principal?.id ?? null}::text)
      OR (${principal} IS NULL AND data->>'__owner_client_id' = ${owner.clientId}::text)) AND ${jobActorFragment(owner.actor)}`;
}

/** `cancelJobs` options; each is optional. */
export interface CancelJobsSpec {
  /** Written to `error_text` of the requested roots only (an existing text is kept when null). */
  reason?: string | null;
  /** Cancel a root only while it is in one of these statuses, re-checked inside the statement. */
  rootStatuses?: readonly string[] | null;
  /** Cancel only roots this caller owns (`jobOwnedSql`); descendants of an owned root cascade regardless. */
  owner?: JobOwner | null;
}

/**
 * Cancels every live root in `ids` and its descendants (to depth 100) in the caller's transaction, then posts each
 * cancelled child's `child_done` (outcome and error 'cancelled') to its live parent and wakes a `waiting-children`
 * parent with no open child left. Returns the cancelled rows.
 */
export async function cancelJobs(tx: Raw, ids: readonly number[], spec: CancelJobsSpec = {}): Promise<JobRow[]> {
  if (ids.length === 0) return [];
  const idList = [...ids];
  const statusFence = spec.rootStatuses ? sqlFragment`
             AND status = ANY(${[...spec.rootStatuses]}::text[])` : sqlFragment``;
  const ownerFence = spec.owner ? sqlFragment`
             AND ${jobOwnedFragment(spec.owner)}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`WITH RECURSIVE descendants AS (
          SELECT id, 0 AS d FROM minion_jobs
           WHERE id = ANY(${idList}::int[])${statusFence}${ownerFence}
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
          error_text = CASE WHEN id = ANY(${idList}::int[]) THEN COALESCE(${spec.reason ?? null}::text, error_text) ELSE error_text END,
          finished_at = now(),
          updated_at = now()
         WHERE id IN (SELECT id FROM descendants)
           AND status IN ('waiting','active','delayed','waiting-children','paused')
         RETURNING *`);
  const rows = await tx.executeRaw<JobRow>(text, params);
  if (rows.length === 0) return [];
  // A child whose parent was cancelled in the same statement still posts: the EXISTS guard in CHILD_DONE_SQL skips a
  // finished parent, and the wake below only moves a parent still in waiting-children.
  const parentIds = new Set<number>();
  for (const r of rows) {
    const parentJobId = r.parent_job_id as number | null;
    if (parentJobId == null) continue;
    parentIds.add(parentJobId);
    const childDone: ChildDoneMessage = {
      type: 'child_done', child_id: r.id as number, job_name: r.name as string, result: null, outcome: 'cancelled', error: 'cancelled',
    };
    await tx.executeRaw(CHILD_DONE_SQL, [parentJobId, childDone]);
  }
  for (const parentId of parentIds) await tx.executeRaw(RESOLVE_PARENT_SQL, [parentId]);
  return rows;
}

/** Pauses a waiting, active or delayed job, clearing its lock so an active handler's lease renewal fails; null otherwise. */
export async function pauseJob(tx: Raw, id: number): Promise<JobRow | null> {
  const rows = await tx.executeRaw<JobRow>(
    `UPDATE minion_jobs SET status = 'paused',
        lock_token = NULL, lock_until = NULL, updated_at = now()
       WHERE id = $1 AND status IN ('waiting', 'active', 'delayed')
       RETURNING *`,
    [id]
  );
  return rows[0] ?? null;
}

/** Returns a paused job to `waiting`; null when it is not paused. The queue authorizes the job first. */
export async function resumeJob(tx: Raw, id: number): Promise<JobRow | null> {
  const rows = await tx.executeRaw<JobRow>(
    `UPDATE minion_jobs SET status = 'waiting',
        lock_token = NULL, lock_until = NULL, updated_at = now()
       WHERE id = $1 AND status = 'paused'
       RETURNING *`,
    [id]
  );
  return rows[0] ?? null;
}
