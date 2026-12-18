/**
 * Minion job admission: the `minion_jobs` submission statements, SQL once for every engine.
 *
 * `MinionQueue.add` (minions/queue.ts) keeps the policy that runs before and after the statements: validation, the
 * admission policy lookup, the parameter hash, the coalesce audit flush and spend adoption. The statements, and the
 * order they run in inside the transaction, live here, so a store that is not SQL can serve the same member.
 * Rows come back raw; the queue maps them with `rowToMinionJob`.
 */
import { isEngineCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { BrainEngine } from '../engine.ts';
import { QueueQuotaExceededError } from '../minions/admission.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

export type JobRow = Record<string, unknown>;
type Raw = Pick<BrainEngine, 'executeRaw'>;

/** Audit payload of a coalesced submission, flushed by the queue after commit. */
export type CoalesceAuditEvent = {
  queue: string; name: string; returned_job_id: number;
  waiting_count?: number; max_waiting?: number;
  pending_count?: number; max_pending?: number;
  /** Set when the coalesce matched on an identical payload hash (admission). */
  param_hash?: string;
};

/** The INSERT values of a submission, defaults already applied by the queue. `depth` comes from the parent. */
export interface JobInsertValues {
  name: string;
  queue: string;
  status: 'waiting' | 'delayed';
  priority: number;
  data: unknown;
  max_attempts: number;
  backoff_type: string;
  backoff_delay: number;
  backoff_jitter: number;
  delay_until: string | null;
  parent_job_id: number | null;
  on_child_fail: string;
  max_children: number | null;
  timeout_ms: number | null;
  lock_duration_ms: number | null;
  remove_on_complete: boolean;
  remove_on_fail: boolean;
  idempotency_key: string | null;
  quiet_hours: unknown;
  stagger_key: string | null;
  private_queue_owner_job_id: number | null;
  private_queue_owner_token: string | null;
  private_queue_lease_until: string | null;
  submission_authority: unknown;
  /** JSON text of the spend authorization record, or null. */
  spend_authorization: string | null;
  /** Clamped `max_stalled`; null leaves the column to its schema default. */
  max_stalled: number | null;
}

/** One admission: the row to insert and every check that may return an existing row or refuse it. */
export interface AdmitJobSpec {
  insert: JobInsertValues;
  /** Return the newest identical waiting row (same name, queue and payload hash) instead of inserting. */
  paramCoalesce?: { paramHash: string; maxAgeHours: number | null } | null;
  /** Refuse when this many rows of the name already wait, across every queue. */
  quotaMaxWaiting?: number | null;
  /** Return an existing row when the (name, queue, source) scope is at its pending or waiting cap. */
  backpressure?: { sourceId: string | null; maxPending?: number; maxWaiting?: number } | null;
  maxSpawnDepth: number;
}

/** Caller policy run inside the admission transaction. */
export interface AdmitJobPolicy {
  /** Takes the delegated client's lock; returns its concurrency limit (null: none). */
  lock?: (tx: BrainEngine) => Promise<number | null>;
  /** Refuses when the delegated client is at `limit`. */
  checkCapacity?: (tx: BrainEngine, limit: number | null) => Promise<void>;
  /** Whether an existing row (selected with `legacy_authority_is_null`) is returned or its key released. */
  decide: (tx: BrainEngine, row: JobRow) => Promise<'coalesce' | 'release'>;
  /** The parent's authority kind from its raw column (null: none or unparseable). Default: the JSON object's `kind`. */
  parentAuthorityKind?: (raw: unknown) => string | null;
}

export interface AdmitJobResult {
  row: JobRow;
  coalesced: boolean;
  /** Set when a backpressure or parameter coalesce returned the row. */
  audit: CoalesceAuditEvent | null;
}

const NON_TERMINAL = new Set(['waiting', 'active', 'delayed', 'waiting-children', 'paused']);
const KEYED_ROW_SQL = 'SELECT *, submission_authority IS NULL AS legacy_authority_is_null FROM minion_jobs WHERE idempotency_key = $1';
const PARENT_FOR_UPDATE_SQL = 'SELECT * FROM minion_jobs WHERE id = $1 FOR UPDATE';
function defaultAuthorityKind(raw: unknown): string | null {
  const value = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
  return value && typeof value === 'object' && typeof (value as { kind?: unknown }).kind === 'string' ? (value as { kind: string }).kind : null;
}

/** Frees a dead or cancelled row's key, keeping it in the row's data; rechecks key, status and authority NULL-ness. */
async function releaseIdempotencyKey(tx: Raw, row: JobRow, key: string): Promise<void> {
  await tx.executeRaw(
    `UPDATE minion_jobs SET idempotency_key = NULL, data = data || $2::text::jsonb
      WHERE id = $1 AND idempotency_key = $3 AND status IN ('dead','cancelled')
        AND (submission_authority IS NULL) = $4::boolean`,
    [row.id, JSON.stringify({ __released_idempotency_key: key }), key, row.legacy_authority_is_null === true],
  );
}

/** The row holding `key`, when `decide` coalesces onto it; null once a releasable key was freed (or none exists). */
export async function coalesceOnIdempotencyKey(tx: BrainEngine, key: string, decide: AdmitJobPolicy['decide']): Promise<JobRow | null> {
  const [existing] = await tx.executeRaw<JobRow>(KEYED_ROW_SQL, [key]);
  if (!existing) return null;
  if (await decide(tx, existing) === 'coalesce') return existing;
  await releaseIdempotencyKey(tx, existing, key);
  return null;
}

/** Runs the INSERT; on an `ON CONFLICT DO NOTHING` miss applies `decide` to the winner, releasing and retrying once. */
async function insertOrCoalesce(
  tx: BrainEngine, insertSql: string, params: unknown[], key: string | null, decide: AdmitJobPolicy['decide'],
): Promise<{ inserted: JobRow } | { coalesced: JobRow }> {
  let [inserted] = await tx.executeRaw<JobRow>(insertSql, params);
  for (let retried = false; !inserted && key; retried = true) {
    const [winner] = await tx.executeRaw<JobRow>(KEYED_ROW_SQL, [key]);
    if (!winner) throw new Error(`idempotency_key ${key} insert returned no row and no existing row found`);
    if (await decide(tx, winner) === 'coalesce') return { coalesced: winner };
    if (retried) throw new Error(`idempotency_key ${key} was released but the retried insert still conflicted`);
    await releaseIdempotencyKey(tx, winner, key);
    [inserted] = await tx.executeRaw<JobRow>(insertSql, params);
  }
  return { inserted: inserted! };
}

const INSERT_COLUMNS = `name, queue, status, priority, data, max_attempts, backoff_type,
            backoff_delay, backoff_jitter, delay_until, parent_job_id, on_child_fail,
            depth, max_children, timeout_ms, lock_duration_ms, remove_on_complete, remove_on_fail, idempotency_key,
            quiet_hours, stagger_key, private_queue_owner_job_id, private_queue_owner_token, private_queue_lease_until, submission_authority, spend_authorization`;

function insertStatement(v: JobInsertValues, depth: number): { text: string; params: unknown[] } {
  const stalled = v.max_stalled !== null;
  const values = sqlFragment`${v.name}, ${v.queue}, ${v.status}, ${v.priority}, ${v.data}::jsonb, ${v.max_attempts}, ${v.backoff_type}, ${v.backoff_delay}, ${v.backoff_jitter}, ${v.delay_until}, ${v.parent_job_id}, ${v.on_child_fail}, ${depth}, ${v.max_children}, ${v.timeout_ms}, ${v.lock_duration_ms}, ${v.remove_on_complete}, ${v.remove_on_fail}, ${v.idempotency_key}, ${v.quiet_hours}::jsonb, ${v.stagger_key}, ${v.private_queue_owner_job_id}, ${v.private_queue_owner_token}, ${v.private_queue_lease_until}, ${v.submission_authority}::jsonb, ${v.spend_authorization}::text::jsonb`;
  const conflict = v.idempotency_key ? sqlFragment`
           ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING` : sqlFragment``;
  return renderFragment(sqlFragment`INSERT INTO minion_jobs (${trustedSql(INSERT_COLUMNS)}${stalled ? trustedSql(', max_stalled') : trustedSql('')})
           VALUES (${values}${stalled ? sqlFragment`, ${v.max_stalled}` : sqlFragment``})${conflict}
           RETURNING *`);
}

/*
 * Backpressure reads of one (name, queue, source) scope. The source is compared with `=` or `IS NULL`, in one statement
 * each, because idx_minion_jobs_waiting_scope cannot serve `IS NOT DISTINCT FROM`; `$3` is bound only for a named source.
 */
const PENDING_COUNT_SQL = {
  named: `SELECT ((SELECT count(*) FROM minion_jobs
                WHERE name = $1 AND queue = $2 AND status = 'waiting' AND COALESCE(data->>'sourceId', data->>'source_id') = $3)
             + (SELECT count(*) FROM minion_jobs
                WHERE name = $1 AND queue = $2 AND status = 'active' AND lock_until > now() AND COALESCE(data->>'sourceId', data->>'source_id') = $3))::text AS count`,
  sourceless: `SELECT ((SELECT count(*) FROM minion_jobs
                WHERE name = $1 AND queue = $2 AND status = 'waiting' AND COALESCE(data->>'sourceId', data->>'source_id') IS NULL)
             + (SELECT count(*) FROM minion_jobs
                WHERE name = $1 AND queue = $2 AND status = 'active' AND lock_until > now() AND COALESCE(data->>'sourceId', data->>'source_id') IS NULL))::text AS count`,
} as const;
const PENDING_ROW_SQL = {
  named: `SELECT * FROM (
               SELECT *, submission_authority IS NULL AS legacy_authority_is_null FROM minion_jobs
               WHERE name = $1 AND queue = $2 AND status = 'waiting' AND COALESCE(data->>'sourceId', data->>'source_id') = $3
               UNION ALL
               SELECT *, submission_authority IS NULL AS legacy_authority_is_null FROM minion_jobs
               WHERE name = $1 AND queue = $2 AND status = 'active' AND lock_until > now() AND COALESCE(data->>'sourceId', data->>'source_id') = $3
             ) matches
             ORDER BY CASE WHEN status = 'waiting' THEN 0 ELSE 1 END, created_at DESC, id DESC
             LIMIT 1`,
  sourceless: `SELECT * FROM (
               SELECT *, submission_authority IS NULL AS legacy_authority_is_null FROM minion_jobs
               WHERE name = $1 AND queue = $2 AND status = 'waiting' AND COALESCE(data->>'sourceId', data->>'source_id') IS NULL
               UNION ALL
               SELECT *, submission_authority IS NULL AS legacy_authority_is_null FROM minion_jobs
               WHERE name = $1 AND queue = $2 AND status = 'active' AND lock_until > now() AND COALESCE(data->>'sourceId', data->>'source_id') IS NULL
             ) matches
             ORDER BY CASE WHEN status = 'waiting' THEN 0 ELSE 1 END, created_at DESC, id DESC
             LIMIT 1`,
} as const;
const WAITING_COUNT_SQL = {
  named: `SELECT count(*)::text AS count FROM minion_jobs
             WHERE name = $1 AND queue = $2 AND status = 'waiting' AND COALESCE(data->>'sourceId', data->>'source_id') = $3`,
  anySource: `SELECT count(*)::text AS count FROM minion_jobs
             WHERE name = $1 AND queue = $2 AND status = 'waiting'`,
} as const;
const WAITING_ROW_SQL = {
  named: `SELECT * FROM (
               SELECT *, submission_authority IS NULL AS legacy_authority_is_null FROM minion_jobs
               WHERE name = $1 AND queue = $2 AND status = 'waiting' AND COALESCE(data->>'sourceId', data->>'source_id') = $3
               OFFSET 0) matches
               ORDER BY created_at DESC, id DESC
               LIMIT 1`,
  anySource: `SELECT * FROM (
               SELECT *, submission_authority IS NULL AS legacy_authority_is_null FROM minion_jobs
               WHERE name = $1 AND queue = $2 AND status = 'waiting'
               OFFSET 0) matches
               ORDER BY created_at DESC, id DESC
               LIMIT 1`,
} as const;

/**
 * Submission: idempotency fast path, parameter coalesce, delegated capacity, name quota, backpressure caps, parent
 * checks, the insert and the parent flip to `waiting-children`, in one transaction and in that order. The advisory
 * locks serialize each check with its insert for the same scope.
 */
export async function admitJob(tx: BrainEngine, spec: AdmitJobSpec, policy: AdmitJobPolicy): Promise<AdmitJobResult> {
  const v = spec.insert;
  const coalesce = async (row: JobRow, audit: Omit<CoalesceAuditEvent, 'returned_job_id'>): Promise<AdmitJobResult> => {
    if (await policy.decide(tx, row) !== 'coalesce') throw new Error(`job ${String(row.id)} is ${String(row.status)} and cannot be a coalesce target`);
    return { row, coalesced: true, audit: { ...audit, returned_job_id: Number(row.id) } };
  };
  const delegatedLimit = policy.lock ? await policy.lock(tx) : null;
  if (v.idempotency_key) {
    const existing = await coalesceOnIdempotencyKey(tx, v.idempotency_key, policy.decide);
    if (existing) return { row: existing, coalesced: true, audit: null };
  }

  if (spec.paramCoalesce) {
    const { paramHash, maxAgeHours } = spec.paramCoalesce;
    await tx.executeRaw(
      `SELECT pg_advisory_xact_lock(hashtext('minion_admission:' || $1 || ':' || $2 || ':' || $3))`, [v.name, v.queue, paramHash]);
    const age = maxAgeHours != null ? sqlFragment`
              AND updated_at > now() - (${maxAgeHours} * interval '1 hour')` : sqlFragment``;
    // OFFSET 0: match first, then sort. Otherwise the planner walks idx_minion_jobs_created for the newest match, and a
    // payload that matches nothing, the usual case, reads the whole job history.
    const { text, params } = renderFragment(sqlFragment`SELECT * FROM (
            SELECT *, submission_authority IS NULL AS legacy_authority_is_null FROM minion_jobs
            WHERE name = ${v.name} AND queue = ${v.queue} AND status = 'waiting'
              AND parent_job_id IS NULL
              AND data->>'__param_hash' = ${paramHash}${age}
            OFFSET 0) matches
            ORDER BY created_at DESC, id DESC
            LIMIT 1`);
    const [match] = await tx.executeRaw<JobRow>(text, params);
    if (match) return coalesce(match, { queue: v.queue, name: v.name, param_hash: paramHash });
  }

  if (policy.checkCapacity) await policy.checkCapacity(tx, delegatedLimit);

  if (spec.quotaMaxWaiting != null) {
    await tx.executeRaw(`SELECT pg_advisory_xact_lock(hashtext('minion_quota:' || $1))`, [v.name]);
    const [quota] = await tx.executeRaw<{ count: string }>(`SELECT count(*)::text AS count FROM minion_jobs WHERE name = $1 AND status = 'waiting'`, [v.name]);
    const waiting = parseInt(quota?.count ?? '0', 10);
    if (waiting >= spec.quotaMaxWaiting) throw new QueueQuotaExceededError(v.name, waiting, spec.quotaMaxWaiting);
  }

  const bp = spec.backpressure;
  if (bp && (bp.maxPending !== undefined || bp.maxWaiting !== undefined)) {
    const scope = [v.name, v.queue, bp.sourceId];
    await tx.executeRaw(
      `SELECT pg_advisory_xact_lock(hashtext('minion_maxwaiting:' || $1 || ':' || $2 || ':' || coalesce($3, '')))`, scope);
    const named = bp.sourceId !== null;
    const bound = named ? scope : [v.name, v.queue];
    if (bp.maxPending !== undefined) {
      const maxPending = Math.max(1, Math.floor(bp.maxPending));
      const [counted] = await tx.executeRaw<{ count: string }>(named ? PENDING_COUNT_SQL.named : PENDING_COUNT_SQL.sourceless, bound);
      const pending = parseInt(counted?.count ?? '0', 10);
      if (pending >= maxPending) {
        const [existing] = await tx.executeRaw<JobRow>(named ? PENDING_ROW_SQL.named : PENDING_ROW_SQL.sourceless, bound);
        if (existing) return coalesce(existing, { queue: v.queue, name: v.name, pending_count: pending, max_pending: maxPending });
      }
    }
    if (bp.maxWaiting !== undefined) {
      const maxWaiting = Math.max(1, Math.floor(bp.maxWaiting));
      const [counted] = await tx.executeRaw<{ count: string }>(named ? WAITING_COUNT_SQL.named : WAITING_COUNT_SQL.anySource, bound);
      const waiting = parseInt(counted?.count ?? '0', 10);
      if (waiting >= maxWaiting) {
        const [existing] = await tx.executeRaw<JobRow>(named ? WAITING_ROW_SQL.named : WAITING_ROW_SQL.anySource, bound);
        if (existing) return coalesce(existing, { queue: v.queue, name: v.name, waiting_count: waiting, max_waiting: maxWaiting });
      }
    }
  }

  let depth = 0;
  if (v.parent_job_id) {
    const [parent] = await tx.executeRaw<JobRow>(PARENT_FOR_UPDATE_SQL, [v.parent_job_id]);
    if (!parent) throw new Error(`parent_job_id ${v.parent_job_id} not found`);
    const kind = policy.parentAuthorityKind ? policy.parentAuthorityKind(parent.submission_authority) : defaultAuthorityKind(parent.submission_authority);
    if (kind !== null && kind !== 'application') throw new Error('Remote jobs cannot have descendants');
    if (!NON_TERMINAL.has(String(parent.status))) throw new Error(`parent job ${v.parent_job_id} is ${String(parent.status)}; a finished job cannot get new children`);
    depth = Number(parent.depth ?? 0) + 1;
    if (depth > spec.maxSpawnDepth) throw new Error(`spawn depth ${depth} exceeds maxSpawnDepth ${spec.maxSpawnDepth}`);
    const maxChildren = parent.max_children == null ? null : Number(parent.max_children);
    if (maxChildren !== null) {
      const [counted] = await tx.executeRaw<{ count: string }>(
        `SELECT count(*)::text as count FROM minion_jobs
             WHERE parent_job_id = $1 AND status NOT IN ('completed','failed','dead','cancelled')`, [v.parent_job_id]);
      const live = parseInt(counted?.count ?? '0', 10);
      if (live >= maxChildren) throw new Error(`parent ${v.parent_job_id} already has ${live} live children (max_children=${maxChildren})`);
    }
  }

  const { text, params } = insertStatement(v, depth);
  const outcome = await insertOrCoalesce(tx, text, params, v.idempotency_key, policy.decide);
  if ('coalesced' in outcome) return { row: outcome.coalesced, coalesced: true, audit: null };
  if (v.parent_job_id) {
    await tx.executeRaw(
      `UPDATE minion_jobs SET status = 'waiting-children', updated_at = now()
           WHERE id = $1 AND status IN ('waiting','active','delayed')`, [v.parent_job_id]);
  }
  return { row: outcome.inserted, coalesced: false, audit: null };
}

/**
 * One admission inside the caller's engine transaction, as `MinionQueue.add` always opened it: the statements run
 * on the transaction handle the caller's engine yields, so a caller-wrapped engine still observes (and can
 * interleave with) them. An engine without raw SQL (the Rust store) refuses the first statement before anything
 * reads or writes, and its native `admitJob` member then serves the same admission inside this transaction.
 */
export async function admitJobInTransaction(engine: BrainEngine, spec: AdmitJobSpec, policy: AdmitJobPolicy): Promise<AdmitJobResult> {
  return engine.transaction(async tx => {
    try {
      return await admitJob(tx, spec, policy);
    } catch (error) {
      if (!isEngineCapabilityRefusal(error)) throw error;
      return await tx.admitJob(spec, policy);
    }
  });
}
