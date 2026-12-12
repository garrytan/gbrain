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
import { joinFragments, numberedParams, renderFragment, renderNumbered, sqlFragment, trustedSql, type NumberedParam, type NumberedParams, type SqlFragment } from './fragment.ts';
import { CHILD_DONE_SQL, RESOLVE_PARENT_SQL, overdueSuspectFragment, readsBackAsJob, type JobRow } from './jobs.ts';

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

/** The table aliases the insight and spend reads fence on: code-provided column prefixes, never caller text. */
const JOB_ALIAS_PREFIX = { j: 'j.', p: 'p.', a: 'a.', c: 'c.', h: 'h.', k: 'k.', s: 's.' } as const;
type JobAlias = keyof typeof JOB_ALIAS_PREFIX;

/** A fenced caller's owner bound once into a statement's numbered list (`jobOwnerParams` order: kind, id, client id, actor). */
interface OwnerHandles {
  kind: NumberedParam;
  id: NumberedParam;
  clientId: NumberedParam;
  actor: readonly [NumberedParam, NumberedParam, NumberedParam, NumberedParam];
}

/** Binds `owner` as the next seven parameters of `p`, as the main branch appended `jobOwnerParams(owner)`. */
function bindOwner(p: NumberedParams, owner: JobOwner): OwnerHandles {
  const kind = p.bind(owner.principal?.kind ?? null);
  const id = p.bind(owner.principal?.id ?? null);
  const clientId = p.bind(owner.clientId);
  const actor: JobActor = owner.actor;
  return { kind, id, clientId, actor: [p.bind(actor[0]), p.bind(actor[1]), p.bind(actor[2]), p.bind(actor[3])] };
}

/**
 * True when the job's accepted actor and audience equal the bound actor: `jobActorSql` (minions/types.ts) as a
 * fragment, each value named by its handle so one binding serves every alias of the statement.
 */
function jobActorFragment(actor: OwnerHandles['actor'], alias?: JobAlias) {
  const [system, externalId, member, audience] = actor;
  const prefix = alias ? JOB_ALIAS_PREFIX[alias] : '';
  const grant = trustedSql(`${prefix}submission_authority->'grant'`);
  return sqlFragment`COALESCE(${grant}->'actor'->>'system', '') = ${system}::text AND COALESCE(${grant}->'actor'->>'external_id', '') = ${externalId}::text AND COALESCE(${grant}->'actor'->>'member', '') = ${member}::text AND COALESCE(CASE WHEN jsonb_typeof(${grant}->'actingFor') = 'array' THEN (SELECT string_agg(DISTINCT e COLLATE "C", ',' ORDER BY e COLLATE "C") FROM jsonb_array_elements_text(${grant}->'actingFor') e) WHEN ${grant}->'actingFor' IS NOT NULL THEN '!' END, '') = ${audience}::text`;
}

/**
 * True when the job belongs to the bound owner: `jobOwnedSql` (minions/types.ts) as a fragment. A job with a recorded
 * principal matches on that principal only; a job with none matches only its `__owner_client_id` stamp. Either way its
 * actor and audience must equal the caller's.
 */
function jobOwnedFragment(owner: OwnerHandles, alias?: JobAlias) {
  const t = alias ? JOB_ALIAS_PREFIX[alias] : '';
  const principal = trustedSql(`${t}submission_authority->'principal'`);
  const stamp = trustedSql(`${t}data->>'__owner_client_id'`);
  return sqlFragment`((${principal}->>'kind' = ${owner.kind}::text AND ${principal}->>'id' = ${owner.id}::text)
      OR (${principal} IS NULL AND ${stamp} = ${owner.clientId}::text)) AND ${jobActorFragment(owner.actor, alias)}`;
}

/** The row behind `alias` is the fenced caller's (`jobOwnedFragment`); always true when unfenced. */
function ownedBy(owner: OwnerHandles | null, alias: JobAlias) {
  return owner ? sqlFragment`COALESCE((${jobOwnedFragment(owner, alias)}), false)` : sqlFragment`true`;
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
  // The main branch's numbering: $1 the roots, $2 the reason, $3 the root statuses, then the owner.
  const p = numberedParams();
  const idList = p.bind([...ids]);
  const reason = p.bind(spec.reason ?? null);
  const statuses = p.bind(spec.rootStatuses ? [...spec.rootStatuses] : null);
  const ownerFence = spec.owner ? sqlFragment`AND ${jobOwnedFragment(bindOwner(p, spec.owner))}` : sqlFragment``;
  const { text, params } = renderNumbered(sqlFragment`WITH RECURSIVE descendants AS (
          SELECT id, 0 AS d FROM minion_jobs
           WHERE id = ANY(${idList}::int[])
             AND (${statuses}::text[] IS NULL OR status = ANY(${statuses}::text[]))
             ${ownerFence}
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
          error_text = CASE WHEN id = ANY(${idList}::int[]) THEN COALESCE(${reason}, error_text) ELSE error_text END,
          finished_at = now(),
          updated_at = now()
         WHERE id IN (SELECT id FROM descendants)
           AND status IN ('waiting','active','delayed','waiting-children','paused')
         RETURNING *`, p);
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
  // Still inside the transaction: a cancelled row that does not read back as a job rolls the whole cancel back.
  for (const r of rows) readsBackAsJob(r);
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

/** `listJobs` filters; an empty or absent filter matches every job. */
export interface ListJobsFilter {
  status?: string;
  queue?: string;
  name?: string;
  /** Only jobs whose `data->>'__owner_client_id'` is this OAuth client id (#4098: in SQL, never a filter after the read). */
  ownerClientId?: string;
  limit?: number;
  offset?: number;
}

/** Jobs matching every given filter, newest first, a created_at tie newest id first (default 50 from offset 0). */
export async function listJobs(tx: Raw, filter: ListJobsFilter = {}): Promise<JobRow[]> {
  const conditions: SqlFragment[] = [];
  if (filter.status) conditions.push(sqlFragment`status = ${filter.status}`);
  if (filter.queue) conditions.push(sqlFragment`queue = ${filter.queue}`);
  if (filter.name) conditions.push(sqlFragment`name = ${filter.name}`);
  if (filter.ownerClientId) conditions.push(sqlFragment`data->>'__owner_client_id' = ${filter.ownerClientId}`);
  const where = conditions.length > 0 ? sqlFragment`WHERE ${joinFragments(conditions, ' AND ')}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT * FROM minion_jobs ${where} ORDER BY created_at DESC, id DESC LIMIT ${filter.limit ?? 50} OFFSET ${filter.offset ?? 0}`);
  return tx.executeRaw<JobRow>(text, params);
}

/** What `readJobInsight` reads for one batch of described jobs (minions/job-insight.ts describeJobs). Each empty list skips its part. */
export interface JobInsightSpec {
  /** Every described job. */
  jobIds: readonly number[];
  /** The described jobs that are `waiting`: their queue position is counted. */
  waitingIds: readonly number[];
  /** The distinct queues of the waiting jobs: their active holders are listed. */
  waitingQueues: readonly string[];
  /** The described jobs that are `waiting-children`: their live children are listed. */
  parentIds: readonly number[];
  /** The `gbrain_cycle_locks` ids a waiting or delayed job would take when it runs. */
  lockIds: readonly string[];
  /** The queue of drain-lease beacon rows: never listed as a slot holder, and the lock beacon is read from it. */
  holderQueue: string;
  /** At most this many active holders, across the waiting queues. */
  holderLimit: number;
  /** An owner-fenced caller: each row reads back whether the caller owns it, and foreign tokens are summed only when set. Null is unfenced. */
  owner: JobOwner | null;
}

export interface JobInsightRows {
  /** One row per described job that exists: its application submitter label, whether the caller owns it and its parent. */
  meta: Array<{ id: number; submitter: string | null; owned: boolean; parent_owned: boolean }>;
  /** Waiting jobs of the same queue ordered before the job (priority, then age, then id). */
  ahead: Array<{ id: number; ahead: number }>;
  /** Active jobs of the waiting queues (never the holder queue), oldest start first, nulls last, then id. */
  holders: Array<{ id: number; name: string; queue: string; owned: boolean }>;
  /** The children of the parents that are not finished, by id. */
  children: Array<{ id: number; parent_job_id: number; owned: boolean }>;
  /** Live (unexpired) leases among `lockIds`, with the beacon job's record and whether the caller owns the job it names. */
  locks: Array<{ id: string; holder_pid: number; holder_host: string | null; acquired_at: Date; ttl_expires_at: Date; beacon: unknown; holder_owned: boolean }>;
  /** Per described job: the tokens of completed descendants the caller does not own, reached through completed children it owns. */
  foreign_tokens: Array<{ parent_job_id: number; i: number; o: number; c: number }>;
}

const num = (v: unknown): number => (v == null ? 0 : Number(v));

/** A statement's numbered list with the owner bound next, or no owner handles when unfenced. */
function bindOwnerOrNull(p: NumberedParams, owner: JobOwner | null): OwnerHandles | null {
  return owner ? bindOwner(p, owner) : null;
}

/** `LIMIT <n>` as constant text: the main branch spelled the holder limit into the statement, never bound. */
function limitText(limit: number) {
  if (!Number.isFinite(limit) || !Number.isSafeInteger(limit) || limit < 0) throw new RangeError(`readJobInsight: holderLimit must be a whole number >= 0, got ${limit}`);
  return trustedSql(`LIMIT ${limit}`);
}

/**
 * The reads behind `describeJobs`, each part skipped when its input list is empty. Every part but `foreign_tokens` is
 * ordered; the caller keys foreign tokens by job id, so that read keeps the main branch's unordered text. Each statement
 * numbers its parameters as the main branch did: its lists first, then the owner, bound once for every alias.
 */
export async function readJobInsight(tx: Raw, spec: JobInsightSpec): Promise<JobInsightRows> {
  const out: JobInsightRows = { meta: [], ahead: [], holders: [], children: [], locks: [], foreign_tokens: [] };
  const run = <T>(fragment: SqlFragment, p: NumberedParams) => { const { text, params } = renderNumbered(fragment, p); return tx.executeRaw<T>(text, params); };
  const { owner } = spec;
  if (spec.jobIds.length > 0) {
    const p = numberedParams();
    const ids = p.bind([...spec.jobIds]);
    const o = bindOwnerOrNull(p, owner);
    const rows = await run<{ id: number; submitter: string | null; owned: boolean; parent_owned: boolean }>(
      sqlFragment`SELECT j.id, CASE WHEN j.submission_authority->>'kind' = 'application' THEN j.data->>'__submitter' END AS submitter,
            ${ownedBy(o, 'j')} AS owned, ${ownedBy(o, 'p')} AS parent_owned
       FROM minion_jobs j LEFT JOIN minion_jobs p ON p.id = j.parent_job_id
      WHERE j.id = ANY(${ids}::int[]) ORDER BY j.id`, p);
    out.meta = rows.map(r => ({ id: Number(r.id), submitter: r.submitter, owned: r.owned === true, parent_owned: r.parent_owned === true }));
  }
  if (spec.waitingIds.length > 0) {
    const p = numberedParams();
    const waiting = p.bind([...spec.waitingIds]);
    const ahead = await run<{ id: number; ahead: number | string }>(
      sqlFragment`SELECT j.id, (SELECT count(*) FROM minion_jobs w
                      WHERE w.queue = j.queue AND w.status = 'waiting'
                        AND (w.priority, w.created_at, w.id) < (j.priority, j.created_at, j.id)) AS ahead
         FROM minion_jobs j WHERE j.id = ANY(${waiting}::int[]) ORDER BY j.id`, p);
    out.ahead = ahead.map(r => ({ id: Number(r.id), ahead: num(r.ahead) }));
    const q = numberedParams();
    const queues = q.bind([...spec.waitingQueues]);
    const holderQueue = q.bind(spec.holderQueue);
    const o = bindOwnerOrNull(q, owner);
    const active = await run<{ id: number; name: string; queue: string; owned: boolean }>(
      sqlFragment`SELECT a.id, a.name, a.queue, ${ownedBy(o, 'a')} AS owned FROM minion_jobs a
        WHERE a.status = 'active' AND a.queue = ANY(${queues}::text[]) AND a.queue <> ${holderQueue} ORDER BY a.started_at ASC NULLS LAST, a.id ASC ${limitText(spec.holderLimit)}`, q);
    out.holders = active.map(r => ({ id: Number(r.id), name: r.name, queue: r.queue, owned: r.owned === true }));
  }
  if (spec.parentIds.length > 0) {
    const p = numberedParams();
    const parents = p.bind([...spec.parentIds]);
    const o = bindOwnerOrNull(p, owner);
    const rows = await run<{ id: number; parent_job_id: number; owned: boolean }>(
      sqlFragment`SELECT c.id, c.parent_job_id, ${ownedBy(o, 'c')} AS owned FROM minion_jobs c
        WHERE c.parent_job_id = ANY(${parents}::int[]) AND c.status NOT IN ('completed','failed','dead','cancelled') ORDER BY c.id ASC`, p);
    out.children = rows.map(r => ({ id: Number(r.id), parent_job_id: Number(r.parent_job_id), owned: r.owned === true }));
  }
  if (spec.lockIds.length > 0) {
    const p = numberedParams();
    const lockIds = p.bind([...spec.lockIds]);
    const holderQueue = p.bind(spec.holderQueue);
    const o = bindOwnerOrNull(p, owner);
    const rows = await run<{ id: string; holder_pid: number | string; holder_host: string | null; acquired_at: Date | string; ttl_expires_at: Date | string; beacon: unknown; holder_owned: boolean }>(
      sqlFragment`SELECT l.id, l.holder_pid, l.holder_host, l.acquired_at, l.ttl_expires_at, b.data->'drain_lease_beacon' AS beacon,
              ${ownedBy(o, 'h')} AS holder_owned
         FROM gbrain_cycle_locks l
         LEFT JOIN minion_jobs b ON b.queue = ${holderQueue} AND b.lock_token = l.acquisition_token::text
         LEFT JOIN minion_jobs h ON (b.data->'drain_lease_beacon'->>'kind') = 'job'
                                AND h.id::text = (b.data->'drain_lease_beacon'->>'id')
        WHERE l.id = ANY(${lockIds}::text[]) AND l.ttl_expires_at > now() ORDER BY l.id COLLATE "C"`, p);
    out.locks = rows.map(r => ({
      id: r.id, holder_pid: Number(r.holder_pid), holder_host: r.holder_host, acquired_at: new Date(r.acquired_at),
      ttl_expires_at: new Date(r.ttl_expires_at), beacon: r.beacon ?? null, holder_owned: r.holder_owned === true,
    }));
  }
  if (owner !== null && spec.jobIds.length > 0) {
    // The walk follows completed children the caller owns (to depth 20); a completed child of any of those it does not own is foreign.
    const p = numberedParams();
    const ids = p.bind([...spec.jobIds]);
    const o = bindOwner(p, owner);
    const rows = await run<{ parent_job_id: number; i: number | string; o: number | string; c: number | string }>(
      sqlFragment`WITH RECURSIVE walk(root, id, depth) AS (
         SELECT s.id, s.id, 0 FROM minion_jobs s WHERE s.id = ANY(${ids}::int[])
         UNION ALL
         SELECT w.root, k.id, w.depth + 1 FROM minion_jobs k JOIN walk w ON k.parent_job_id = w.id
          WHERE w.depth < 20 AND k.status = 'completed' AND ${ownedBy(o, 'k')}
       )
       SELECT w.root AS parent_job_id, sum(c.tokens_input) AS i, sum(c.tokens_output) AS o, sum(c.tokens_cache_read) AS c
         FROM walk w JOIN minion_jobs c ON c.parent_job_id = w.id
        WHERE c.status = 'completed' AND NOT ${ownedBy(o, 'c')}
        GROUP BY 1`, p);
    out.foreign_tokens = rows.map(r => ({ parent_job_id: Number(r.parent_job_id), i: num(r.i), o: num(r.o), c: num(r.c) }));
  }
  return out;
}

/** What `readJobSpendTree` reads: the described jobs and the owner-fenced caller (null for none). */
export interface JobSpendTreeSpec {
  jobIds: readonly number[];
  owner: JobOwner | null;
}

/** One described job's spend over one part of its tree: itself (`self`) or its descendants. */
export interface SpendTreeRow {
  root: number;
  self: boolean;
  /** Settled actual cents, null when no priced reservation is in this part. */
  settled_cents: number | null;
  priced: number;
  unsettled: number;
}

/**
 * Per described job, the `mcp_spend_reservations` held by the job (`self`) and by its descendants (to depth 20): settled
 * cents, the count of priced reservations and the count still unsettled. A fenced caller counts only the descendants it
 * owns. A part with no reservation has no row. By job id, then the descendants before the job itself.
 */
export async function readJobSpendTree(tx: Raw, spec: JobSpendTreeSpec): Promise<SpendTreeRow[]> {
  if (spec.jobIds.length === 0) return [];
  // The main branch's numbering: $1 the described jobs, then the owner, bound once for both aliases.
  const p = numberedParams();
  const ids = p.bind([...spec.jobIds]);
  const o = bindOwnerOrNull(p, spec.owner);
  const { text, params } = renderNumbered(sqlFragment`WITH RECURSIVE tree(root, id, owned, depth) AS (
       SELECT s.id, s.id, ${ownedBy(o, 's')}, 0 FROM minion_jobs s WHERE s.id = ANY(${ids}::int[])
       UNION ALL
       SELECT t.root, c.id, ${ownedBy(o, 'c')}, t.depth + 1 FROM minion_jobs c JOIN tree t ON c.parent_job_id = t.id WHERE t.depth < 20
     )
     SELECT t.root, (t.id = t.root) AS self,
            sum(r.actual_cents) FILTER (WHERE r.status = 'settled' AND r.actual_cents IS NOT NULL) AS settled_cents,
            count(*) FILTER (WHERE r.status = 'settled' AND r.actual_cents IS NOT NULL) AS priced,
            count(*) FILTER (WHERE r.status <> 'settled' OR r.actual_cents IS NULL) AS unsettled
       FROM tree t JOIN mcp_spend_reservations r ON r.job_id = t.id
      WHERE t.id = t.root OR t.owned
      GROUP BY 1, 2 ORDER BY 1, 2`, p);
  const rows = await tx.executeRaw<{ root: number | string; self: boolean; settled_cents: number | string | null; priced: number | string; unsettled: number | string }>(text, params);
  return rows.map(r => ({
    root: Number(r.root), self: r.self, settled_cents: r.settled_cents == null ? null : Number(r.settled_cents),
    priced: num(r.priced), unsettled: num(r.unsettled),
  }));
}

// ---------------------------------------------------------------- `jobs stats`

/** The raw counts behind `MinionQueue.getStats` (the queue merges, sorts and rounds them). Every list is by name (or status) bytewise. */
export interface JobStatsRead {
  by_status: Array<{ status: string; count: number }>;
  /** Jobs created since `since`, per name; `avg_duration_ms` over the finished ones. */
  types: Array<{ name: string; total: number; completed: number; failed: number; dead: number; avg_duration_ms: number | null }>;
  /** Jobs finished since `since`, per name and terminal status. */
  drained: Array<{ name: string; completed: number; failed: number; dead: number; cancelled: number }>;
  /** Jobs waiting now, per name, and the age of the oldest in seconds. */
  depth: Array<{ name: string; waiting_now: number; oldest_waiting_seconds: number }>;
  /** Active jobs whose lease expired. */
  stalled: number;
  /** One queue's live-lease active rows, waiting rows and latest completion (Postgres timestamptz text). */
  wedge: { active_healthy: number; waiting: number; last_completed: string | null };
}

/** The job statistics of the whole table, with the wedge signature of `queue`. */
export async function readJobStats(tx: Raw, since: Date, queue: string): Promise<JobStatsRead> {
  const sinceIso = since.toISOString();
  const statusRows = await tx.executeRaw<{ status: string; count: string }>(
    `SELECT status, count(*)::text as count FROM minion_jobs GROUP BY status ORDER BY status COLLATE "C"`);
  const typeRows = await tx.executeRaw<Record<string, unknown>>(
    `SELECT name,
        count(*)::text as total,
        count(*) FILTER (WHERE status = 'completed')::text as completed,
        count(*) FILTER (WHERE status = 'failed')::text as failed,
        count(*) FILTER (WHERE status = 'dead')::text as dead,
        avg(EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000) FILTER (WHERE finished_at IS NOT NULL AND started_at IS NOT NULL) as avg_duration_ms
       FROM minion_jobs WHERE created_at >= $1
       GROUP BY name ORDER BY name COLLATE "C"`,
    [sinceIso]);
  const drainRows = await tx.executeRaw<Record<string, unknown>>(
    `SELECT name,
        count(*) FILTER (WHERE status = 'completed')::text AS d_completed,
        count(*) FILTER (WHERE status = 'failed')::text AS d_failed,
        count(*) FILTER (WHERE status = 'dead')::text AS d_dead,
        count(*) FILTER (WHERE status = 'cancelled')::text AS d_cancelled
       FROM minion_jobs
       WHERE finished_at IS NOT NULL AND finished_at >= $1
         AND status IN ('completed','failed','dead','cancelled')
       GROUP BY name ORDER BY name COLLATE "C"`,
    [sinceIso]);
  const depthRows = await tx.executeRaw<Record<string, unknown>>(
    `SELECT name,
        count(*)::text AS waiting_now,
        EXTRACT(EPOCH FROM (now() - min(created_at)))::text AS oldest_waiting_seconds
       FROM minion_jobs WHERE status = 'waiting'
       GROUP BY name ORDER BY name COLLATE "C"`,
    []);
  const stalledRows = await tx.executeRaw<{ count: string }>(
    `SELECT count(*)::text as count FROM minion_jobs WHERE status = 'active' AND lock_until < now()`);
  const [wedge] = await tx.executeRaw<{ active_healthy: string; waiting: string; last_completed: string | null }>(
    `SELECT
         count(*) FILTER (WHERE status = 'active' AND lock_until > now())::text AS active_healthy,
         count(*) FILTER (WHERE status = 'waiting')::text AS waiting,
         max(updated_at) FILTER (WHERE status = 'completed')::text AS last_completed
       FROM minion_jobs
       WHERE queue = $1`,
    [queue]);
  return {
    by_status: statusRows.map(r => ({ status: r.status, count: num(r.count) })),
    types: typeRows.map(r => ({
      name: String(r.name), total: num(r.total), completed: num(r.completed), failed: num(r.failed), dead: num(r.dead),
      avg_duration_ms: r.avg_duration_ms == null ? null : Number(r.avg_duration_ms),
    })),
    drained: drainRows.map(r => ({
      name: String(r.name), completed: num(r.d_completed), failed: num(r.d_failed), dead: num(r.d_dead), cancelled: num(r.d_cancelled),
    })),
    depth: depthRows.map(r => ({ name: String(r.name), waiting_now: num(r.waiting_now), oldest_waiting_seconds: Number(r.oldest_waiting_seconds) })),
    stalled: num(stalledRows[0]?.count),
    wedge: { active_healthy: num(wedge?.active_healthy), waiting: num(wedge?.waiting), last_completed: wedge?.last_completed ?? null },
  };
}

/** One `by_queue` line: a named queue, or every private `dream-inline-*` queue folded into `dream-inline`. */
export interface QueueFamilyRow { queue: string; queues: number; waiting_now: number; active_now: number; total: number; completed: number; failed: number; dead: number }

/**
 * Per queue family: live waiting and active counts now, and the intake since `since` by terminal status. Private
 * queues fold into one family; families sort bytewise.
 */
export async function readQueueFamilyStats(tx: Raw, since: Date): Promise<QueueFamilyRow[]> {
  const rows = await tx.executeRaw<Record<string, string>>(
    `SELECT CASE WHEN queue LIKE 'dream-inline-%' THEN 'dream-inline' ELSE queue END AS queue,
       count(DISTINCT queue)::text AS queues,
       count(*) FILTER (WHERE status = 'waiting')::text AS waiting_now,
       count(*) FILTER (WHERE status = 'active')::text AS active_now,
       count(*) FILTER (WHERE created_at >= $1)::text AS total,
       count(*) FILTER (WHERE created_at >= $1 AND status = 'completed')::text AS completed,
       count(*) FILTER (WHERE created_at >= $1 AND status = 'failed')::text AS failed,
       count(*) FILTER (WHERE created_at >= $1 AND status = 'dead')::text AS dead
     FROM minion_jobs WHERE created_at >= $1 OR status IN ('waiting', 'active')
     GROUP BY 1 ORDER BY (CASE WHEN queue LIKE 'dream-inline-%' THEN 'dream-inline' ELSE queue END) COLLATE "C"`,
    [since.toISOString()]);
  return rows.map(r => ({ queue: r.queue!, queues: Number(r.queues), waiting_now: Number(r.waiting_now), active_now: Number(r.active_now),
    total: Number(r.total), completed: Number(r.completed), failed: Number(r.failed), dead: Number(r.dead) }));
}

// The `jobs stats` side reads: waiting-TTL cancellations, the backpressure hint's scope state, lease pressure, recent
// subagent completions and the `--cluster-errors` input. SELECTs only.

/** Waiting-TTL cancellations of one job name in the window. */
export interface TtlCancelledCount { name: string; count: number }

/**
 * A window of `amount` `unit` as an interval literal, spelled as the main branch spelled it: a whole number of hours as
 * `interval '1 hour'` or `interval '<n> hours'`, any other amount in the unit itself. The amount is constant text, so a
 * value that is not a plain decimal (NaN, an infinity, an exponent form) is refused.
 */
function intervalLiteral(amount: number, unit: 'seconds' | 'milliseconds') {
  const hours = amount / (unit === 'seconds' ? 3600 : 3_600_000);
  if (!Number.isFinite(amount) || !Number.isFinite(hours) || !/^-?\d+(\.\d+)?$/.test(String(amount))) {
    throw new RangeError(`interval window must be a finite plain decimal, got ${amount}`);
  }
  if (Number.isInteger(hours)) return trustedSql(hours === 1 ? `interval '1 hour'` : `interval '${hours} hours'`);
  return trustedSql(unit === 'seconds' ? `interval '${amount} seconds'` : `interval '${amount} milliseconds'`);
}

/**
 * Cancelled jobs whose `error_text` matches the LIKE pattern `reasonLike` and that finished within the last
 * `withinSeconds`, counted by job name, most first (ties by name, bytewise). The waiting-TTL sweep writes the reason
 * prefix.
 */
export async function countTtlCancelledByName(tx: Raw, reasonLike: string, withinSeconds: number): Promise<TtlCancelledCount[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT name, count(*)::text AS count FROM minion_jobs
            WHERE status = 'cancelled' AND error_text LIKE ${reasonLike}
              AND finished_at > now() - ${intervalLiteral(withinSeconds, 'seconds')}
            GROUP BY name ORDER BY count(*) DESC, name COLLATE "C"`);
  const rows = await tx.executeRaw<{ name: string; count: number | string }>(text, params);
  return rows.map(r => ({ name: String(r.name), count: num(r.count) }));
}

/** The scope state behind a returned job: waiting jobs in its scope, and its id and age when its lease is live. */
export interface WaitingScopeState { waiting: number; live_id: number | null; age_min: number | null }

/**
 * The scope state behind a returned job (`gbrain jobs stats` backpressure hints). The target is the job `jobId` when
 * it has this name and queue; its scope is its `sourceId` (or `source_id`). `waiting` counts the waiting jobs of the
 * name and queue in that scope (0 when there is no target); `live_id` and `age_min` are set only when the target is
 * active with a live lease: its id and its age in whole minutes (null without a start time).
 */
export async function readWaitingScopeState(tx: Raw, spec: { name: string; queue: string; jobId: number }): Promise<WaitingScopeState> {
  const [row] = await tx.executeRaw<{ waiting: number | string; live_id: number | string | null; age_min: number | string | null }>(
    `WITH target AS (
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
    [spec.name, spec.queue, spec.jobId]);
  return {
    waiting: num(row?.waiting),
    live_id: row?.live_id == null ? null : Number(row.live_id),
    age_min: row?.age_min == null ? null : Number(row.age_min),
  };
}

/** Which bounces `countLeasePressure` counts: those that match every field given (none given counts them all). */
export interface LeasePressureFilter {
  /** Bounced within the last this many milliseconds. */
  windowMs?: number;
  jobId?: number;
  leaseKey?: string;
}

/** The lease-pressure bounces (minion_lease_pressure_log) that match `filter`. */
export async function countLeasePressure(tx: Raw, filter: LeasePressureFilter = {}): Promise<number> {
  const where: SqlFragment[] = [];
  if (filter.windowMs !== undefined) where.push(sqlFragment`bounced_at > now() - ${intervalLiteral(filter.windowMs, 'milliseconds')}`);
  if (filter.jobId !== undefined) where.push(sqlFragment`job_id = ${filter.jobId}`);
  if (filter.leaseKey !== undefined) where.push(sqlFragment`lease_key = ${filter.leaseKey}`);
  const filtered = where.length > 0 ? sqlFragment`
            WHERE ${joinFragments(where, ' AND ')}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT count(*)::text AS count FROM minion_lease_pressure_log${filtered}`);
  // The main branch passed no parameter list when nothing was bound.
  const [row] = await (params.length > 0 ? tx.executeRaw<{ count: number | string }>(text, params) : tx.executeRaw<{ count: number | string }>(text));
  return num(row?.count);
}

/**
 * Subagent jobs that completed within the last `withinSeconds` (the lease-pressure hint of `jobs stats`). The job name
 * is the constant `'subagent'`, written into the text as the main branch wrote it, so nothing is bound.
 */
export async function countRecentCompletedJobs(tx: Raw, withinSeconds: number): Promise<number> {
  const { text } = renderFragment(sqlFragment`SELECT count(*)::text AS count FROM minion_jobs
              WHERE finished_at > now() - ${intervalLiteral(withinSeconds, 'seconds')}
                AND status = 'completed' AND name = 'subagent'`);
  const [row] = await tx.executeRaw<{ count: number | string }>(text);
  return num(row?.count);
}

/** One dead or failed job's id and failure text. */
export interface FailedJobError { id: number; last_error: string | null }

/** The id and failure text of every dead or failed job updated within the last `withinSeconds`, by id. */
export async function listRecentFailedJobErrors(tx: Raw, withinSeconds: number): Promise<FailedJobError[]> {
  const { text } = renderFragment(sqlFragment`SELECT id, error_text AS last_error FROM minion_jobs
              WHERE status IN ('dead', 'failed')
                AND updated_at > now() - ${intervalLiteral(withinSeconds, 'seconds')} ORDER BY id`);
  const rows = await tx.executeRaw<{ id: number | string; last_error: string | null }>(text);
  return rows.map(r => ({ id: Number(r.id), last_error: r.last_error }));
}
