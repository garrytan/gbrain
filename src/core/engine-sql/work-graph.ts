/**
 * Shared SQL statements for the GBrain Work Graph (v360).
 *
 * Lives under src/core/engine-sql/ so SQL stays once for both PGLite and
 * PostgreSQL without violating the raw-SQL ratchet outside the engines.
 *
 * No statement about a work item takes a bare id: each takes a WorkHandle,
 * WorkPermit, WorkLimits or SweepScope, which only work-graph/access.ts makes.
 *
 * INVARIANT: There is intentionally ZERO SQL statement to clear, deactivate,
 * or delete rows from work_holds in this module (ERR_HOLD_RELEASE_FORBIDDEN).
 */
import type { BrainEngine } from '../engine.ts';
import type { SweepScope, UnresolvedWork, WorkHandle, WorkLimits, WorkPermit } from '../work-graph/access.ts';
import { renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';

export type WorkGraphSqlExec = Pick<BrainEngine, 'executeRaw'>;

export interface RawWorkPrincipalRow {
  token_sha256: string;
  principal_id: string;
  role: string;
  scopes: string[];
  isolation_domains: string[];
  project_id: string | null;
  task_id: string | null;
  objective_id: string | null;
  thread_id: string | null;
  expires_at: unknown;
  revoked: boolean;
  revoked_at: unknown;
  created_at: unknown;
  updated_at: unknown;
}

export interface RawWorkObjectiveRow {
  objective_id: string;
  isolation_domain: string;
  project_id: string;
  task_id: string | null;
  revision: number;
  state: string;
  state_rank: number;
  owner_principal: string | null;
  worker_principal: string | null;
  verifier_principal: string | null;
  thread_id: string | null;
  worker_operation_id: string | null;
  next_action_owner: string | null;
  next_deadline_utc: unknown;
  pinned_skill_refs: unknown;
  decision_context: unknown;
  authority_level: string;
  native_approval_granted: boolean;
  effect_count: number;
  dispatched_at: unknown;
  depends_on: string[];
  pickup_grace_seconds: number;
  progress_grace_seconds: number | null;
  last_progress_at: unknown;
  progress_deadline_at: unknown;
  closed_at: unknown;
  created_at: unknown;
  updated_at: unknown;
}

export interface RawActionableObjectiveRow extends RawWorkObjectiveRow {
  total_count: number;
  sort_at: string;
  lease_expires_at: unknown;
  recovery_event_count: number;
  open_external_subscriptions: number;
  unclaimed_ready: boolean;
  overdue_pickup: boolean;
  stalled_progress: boolean;
  expired_lease: boolean;
  ready_to_verify: boolean;
  stranded_completion: boolean;
}

export interface RawWorkRouteRow {
  source_repo: string;
  project_id: string;
  isolation_domain: string;
  captain_principal: string;
}

export interface RawWorkClaimRow {
  claim_id: string;
  objective_id: string;
  isolation_domain: string;
  project_id: string;
  claimed_revision: number;
  resulting_revision: number;
  idempotency_key: string;
  claimer_principal: string;
  thread_id: string;
  worker_operation_id: string;
  active: boolean;
  lease_expires_at: unknown;
  created_at: unknown;
}

export interface RawWorkEvidenceRow {
  seq: string | number;
  evidence_id: string;
  objective_id: string;
  project_id: string;
  revision: number;
  idempotency_key: string;
  artifact_ref: string;
  sha256: string;
  provenance: string;
  worker_operation_id: string;
  evidence_kind: 'verification_result' | 'pr_link_only' | 'gate_result';
  verification_result: 'passed' | 'failed' | null;
  eligible_count: number | null;
  failure_count: number | null;
  gate_status: 'passed' | 'failed' | 'insufficient_evidence' | null;
  storage_kind: 'ephemeral_vm' | null;
  storage_expires_at: unknown;
  attached_by_principal: string;
  observed_at_utc: unknown;
  created_at: unknown;
}

export interface RawWorkHoldRow {
  hold_id: string;
  objective_id: string;
  project_id: string;
  reason: string;
  hold_kind: string;
  waiting_on: 'owner_decision' | null;
  placed_by_principal: string;
  active: boolean;
  created_at: unknown;
}

export interface RawWorkEventRow {
  seq: string | number;
  event_id: string;
  idempotency_key: string | null;
  objective_id: string | null;
  isolation_domain: string;
  project_id: string;
  revision: number;
  event_kind: string;
  actor_principal: string;
  worker_operation_id: string | null;
  state_before: string | null;
  state_after: string | null;
  state_rank_before: number | null;
  state_rank_after: number | null;
  regressed: boolean;
  payload_json: unknown;
  result_json: unknown;
  observed_at_utc: unknown;
  created_at: unknown;
}

export interface RawWorkWatchRow {
  watch_id: string;
  objective_id: string;
  project_id: string;
  watch_kind: string;
  status: string;
  watch_disposition: string;
  active_schedule_version: number;
  fire_count: number;
  skipped_events_json: unknown;
  rearmed_at: unknown;
  cancelled_at: unknown;
  expires_at: unknown;
  updated_at: unknown;
}

/** Authoritative clock for every lease, grace, and token-expiry decision. */
export async function selectWorkServerNow(exec: WorkGraphSqlExec): Promise<Date> {
  const rows = await exec.executeRaw<{ server_now: string | Date }>(`SELECT clock_timestamp() AS server_now`);
  return new Date(rows[0]!.server_now);
}

export function selectWorkPrincipalByTokenHash(
  exec: WorkGraphSqlExec,
  tokenSha256: string,
): Promise<RawWorkPrincipalRow[]> {
  return exec.executeRaw<RawWorkPrincipalRow>(
    `SELECT * FROM work_principals WHERE token_sha256 = $1`,
    [tokenSha256],
  );
}

/** Waits for a change to this login that is under way, and keeps it unchanged until the transaction ends. */
export function lockWorkPrincipal(exec: WorkGraphSqlExec, tokenSha256: string): Promise<RawWorkPrincipalRow[]> {
  return exec.executeRaw<RawWorkPrincipalRow>(
    `SELECT * FROM work_principals WHERE token_sha256 = $1 FOR SHARE`,
    [tokenSha256],
  );
}

export function upsertWorkPrincipal(
  exec: WorkGraphSqlExec,
  params: [
    string,
    string,
    string,
    string[],
    string[],
    string | null,
    string | null,
    string | null,
    string | null,
    string | null,
    boolean,
  ],
): Promise<RawWorkPrincipalRow[]> {
  return exec.executeRaw<RawWorkPrincipalRow>(
    `INSERT INTO work_principals (
       token_sha256, principal_id, role, scopes, isolation_domains,
       project_id, task_id, objective_id, thread_id, expires_at, revoked
     ) VALUES ($1, $2, $3, $4::text[], $5::text[], $6, $7, $8, $9, $10::timestamptz, $11)
     ON CONFLICT (token_sha256) DO UPDATE SET
       principal_id = EXCLUDED.principal_id,
       role = EXCLUDED.role,
       scopes = EXCLUDED.scopes,
       isolation_domains = EXCLUDED.isolation_domains,
       project_id = EXCLUDED.project_id,
       task_id = EXCLUDED.task_id,
       objective_id = EXCLUDED.objective_id,
       thread_id = EXCLUDED.thread_id,
       expires_at = EXCLUDED.expires_at,
       revoked = EXCLUDED.revoked,
       updated_at = now()
     RETURNING *`,
    params,
  );
}

export function revokeWorkPrincipalByTokenHash(
  exec: WorkGraphSqlExec,
  tokenSha256: string,
): Promise<unknown[]> {
  return exec.executeRaw(
    `UPDATE work_principals SET revoked = true, revoked_at = now(), updated_at = now() WHERE token_sha256 = $1`,
    [tokenSha256],
  );
}

/**
 * The limits of a login on a work item `o`, written once.
 * Work without a task is outside every task. An empty domain list means no domain limit.
 */
export function withinWorkLimits(limits: WorkLimits): SqlFragment {
  return sqlFragment`o.project_id = ${limits.project_id}
          AND (${limits.task_id}::text IS NULL OR o.task_id = ${limits.task_id})
          AND (${limits.objective_id}::text IS NULL OR o.objective_id = ${limits.objective_id})
          AND (cardinality(${limits.isolation_domains}::text[]) = 0 OR o.isolation_domain = ANY (${limits.isolation_domains}::text[]))`;
}

export function selectWorkObjective(
  exec: WorkGraphSqlExec,
  limits: WorkLimits,
  objectiveId: string,
): Promise<RawWorkObjectiveRow[]> {
  const { text, params } = renderFragment(
    sqlFragment`SELECT o.* FROM work_objectives o WHERE ${withinWorkLimits(limits)} AND o.objective_id = ${objectiveId}`,
  );
  return exec.executeRaw<RawWorkObjectiveRow>(text, params);
}

/** NO KEY: writers still exclude each other, but an event insert elsewhere only needs the key and must not wait. */
export function selectWorkObjectiveForUpdate(
  exec: WorkGraphSqlExec,
  limits: WorkLimits,
  objectiveId: string,
): Promise<RawWorkObjectiveRow[]> {
  const { text, params } = renderFragment(
    sqlFragment`SELECT o.* FROM work_objectives o WHERE ${withinWorkLimits(limits)} AND o.objective_id = ${objectiveId} FOR NO KEY UPDATE`,
  );
  return exec.executeRaw<RawWorkObjectiveRow>(text, params);
}

/** Which of these work items the login may open. */
export async function selectOpenableWorkIds(exec: WorkGraphSqlExec, limits: WorkLimits, objectiveIds: readonly string[]): Promise<string[]> {
  const { text, params } = renderFragment(
    sqlFragment`SELECT o.objective_id FROM work_objectives o WHERE ${withinWorkLimits(limits)} AND o.objective_id = ANY (${objectiveIds}::text[])`,
  );
  return (await exec.executeRaw<{ objective_id: string }>(text, params)).map((row) => row.objective_id);
}

/** Asks about work that does not exist yet. */
export async function isWithinWorkLimits(
  exec: WorkGraphSqlExec,
  limits: WorkLimits,
  [projectId, taskId, objectiveId, isolationDomain]: [projectId: string, taskId: string | null, objectiveId: string, isolationDomain: string],
): Promise<boolean> {
  const { text, params } = renderFragment(sqlFragment`
    SELECT 1 FROM (SELECT ${projectId}::text AS project_id, ${taskId}::text AS task_id,
                          ${objectiveId}::text AS objective_id, ${isolationDomain}::text AS isolation_domain) o
     WHERE ${withinWorkLimits(limits)}`);
  const rows = await exec.executeRaw(text, params);
  return rows.length > 0;
}

/** Two sends of one request at the same moment take turns, so the second finds the work the first made. Held until the transaction ends. */
export function lockWorkRequest(exec: WorkGraphSqlExec, limits: WorkLimits, requestKey: string): Promise<unknown[]> {
  return exec.executeRaw(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`work-request:${limits.project_id}:${requestKey}`]);
}

/** The id the server gave the work this request made. */
export async function selectRequestedWorkId(exec: WorkGraphSqlExec, limits: WorkLimits, requestKey: string): Promise<string | null> {
  const { text, params } = renderFragment(sqlFragment`
    SELECT o.objective_id FROM work_events e JOIN work_objectives o ON o.project_id = e.project_id AND o.objective_id = e.objective_id
     WHERE e.project_id = ${limits.project_id} AND e.idempotency_key = ${requestKey} AND e.event_kind = 'objective_created'
       AND ${withinWorkLimits(limits)}`);
  const rows = await exec.executeRaw<{ objective_id: string }>(text, params);
  return rows[0]?.objective_id ?? null;
}

export function updateWorkObjectiveClaim(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  params: [
    number,
    number,
    string,
    number,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ],
): Promise<RawWorkObjectiveRow[]> {
  return exec.executeRaw<RawWorkObjectiveRow>(
    `UPDATE work_objectives
       SET revision = $3,
           state = $4,
           state_rank = $5,
           owner_principal = $6,
           worker_principal = $7,
           thread_id = $8,
           worker_operation_id = $9,
           next_action_owner = $10,
           next_deadline_utc = $11::timestamptz,
           pinned_skill_refs = $12::text::jsonb,
           effect_count = effect_count + 1,
           dispatched_at = $13::timestamptz,
           last_progress_at = NULL,
           progress_deadline_at = NULL,
           updated_at = $14::timestamptz
     WHERE objective_id = $1 AND project_id = $15
       AND revision = $2
       AND state_rank < 2
     RETURNING *`,
    [work.objective_id, ...params, work.project_id],
  );
}

export function updateWorkObjectiveState(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  params: [string, number, string | null, string],
): Promise<RawWorkObjectiveRow[]> {
  return exec.executeRaw<RawWorkObjectiveRow>(
    `UPDATE work_objectives
       SET state = $2,
           state_rank = $3,
           next_action_owner = COALESCE($4, next_action_owner),
           updated_at = $5::timestamptz
     WHERE objective_id = $1 AND project_id = $6
     RETURNING *`,
    [work.objective_id, ...params, work.project_id],
  );
}

export function updateWorkObjectiveGenerationClaim(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  params: [
    number,
    number,
    string,
    number,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string | null,
    boolean,
  ],
): Promise<RawWorkObjectiveRow[]> {
  return exec.executeRaw<RawWorkObjectiveRow>(
    `UPDATE work_objectives
       SET revision = $3,
           state = $4,
           state_rank = $5,
           owner_principal = $6,
           worker_principal = $7,
           verifier_principal = NULL,
           thread_id = $8,
           worker_operation_id = $9,
           next_action_owner = $10,
           next_deadline_utc = $11::timestamptz,
           pinned_skill_refs = $12::text::jsonb,
           dispatched_at = $13::timestamptz,
           last_progress_at = NULL,
           progress_deadline_at = NULL,
           updated_at = $14::timestamptz,
           decision_context = COALESCE($15::text::jsonb, decision_context),
           effect_count = CASE WHEN $16 THEN GREATEST(effect_count, 1) ELSE effect_count + 1 END
     WHERE objective_id = $1 AND project_id = $17
       AND revision = $2
       AND state <> 'verified_closed'
     RETURNING *`,
    [work.objective_id, ...params, work.project_id],
  );
}

export function updateWorkObjectiveVerifiedClose(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  params: [string, string],
): Promise<RawWorkObjectiveRow[]> {
  return exec.executeRaw<RawWorkObjectiveRow>(
    `UPDATE work_objectives
       SET state = 'verified_closed',
           state_rank = 7,
           verifier_principal = $2,
           closed_at = $3::timestamptz,
           updated_at = $3::timestamptz
     WHERE objective_id = $1 AND project_id = $4
     RETURNING *`,
    [work.objective_id, ...params, work.project_id],
  );
}

export function releaseWorkObjectiveForReclaim(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  params: [number, number, string | null, string],
): Promise<RawWorkObjectiveRow[]> {
  return exec.executeRaw<RawWorkObjectiveRow>(
    `UPDATE work_objectives
       SET revision = $3,
           state = 'unclaimed',
           state_rank = 0,
           owner_principal = NULL,
           worker_principal = NULL,
           verifier_principal = NULL,
           worker_operation_id = NULL,
           next_action_owner = $4,
           last_progress_at = NULL,
           progress_deadline_at = NULL,
           closed_at = NULL,
           updated_at = $5::timestamptz
     WHERE objective_id = $1 AND project_id = $6
       AND revision = $2
       AND state <> 'verified_closed'
     RETURNING *`,
    [work.objective_id, ...params, work.project_id],
  );
}

export function selectActiveWorkClaim(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
): Promise<RawWorkClaimRow[]> {
  return exec.executeRaw<RawWorkClaimRow>(
    `SELECT * FROM work_claims WHERE objective_id = $1 AND project_id = $2 AND active = true ORDER BY created_at DESC LIMIT 1`,
    [work.objective_id, work.project_id],
  );
}

export function deactivateActiveWorkClaims(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
): Promise<unknown[]> {
  return exec.executeRaw(
    `UPDATE work_claims SET active = false WHERE objective_id = $1 AND project_id = $2 AND active = true`,
    [work.objective_id, work.project_id],
  );
}

export function insertWorkClaim(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  [claimId, ...claim]: [
    claimId: string, claimedRevision: number, resultingRevision: number, idempotencyKey: string,
    claimerPrincipal: string, threadId: string, workerOperationId: string, leaseExpiresAt: string | null,
  ],
): Promise<unknown[]> {
  return exec.executeRaw(
    `INSERT INTO work_claims (
       claim_id, objective_id, isolation_domain, project_id,
       claimed_revision, resulting_revision, idempotency_key,
       claimer_principal, thread_id, worker_operation_id, active, lease_expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, $11::timestamptz)`,
    [claimId, work.objective_id, work.isolation_domain, work.project_id, ...claim],
  );
}

export function selectWorkEvidence(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
): Promise<RawWorkEvidenceRow[]> {
  return exec.executeRaw<RawWorkEvidenceRow>(
    `SELECT * FROM work_evidence WHERE objective_id = $1 AND project_id = $2 ORDER BY seq ASC`,
    [work.objective_id, work.project_id],
  );
}

export async function countWorkEvidence(exec: WorkGraphSqlExec, work: WorkHandle): Promise<number> {
  const rows = await exec.executeRaw<{ cnt: string | number }>(
    `SELECT COUNT(*)::int AS cnt FROM work_evidence WHERE objective_id = $1 AND project_id = $2`,
    [work.objective_id, work.project_id],
  );
  return Number(rows[0]?.cnt ?? 0);
}

export function insertWorkEvidence(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  [evidenceId, ...evidence]: [
    evidenceId: string, revision: number, idempotencyKey: string, artifactRef: string, sha256: string, provenance: string,
    workerOperationId: string, attachedBy: string, observedAt: string, evidenceKind: string, verificationResult: string | null,
    eligibleCount: number | null, failureCount: number | null, gateStatus: string | null,
    storageKind: string | null, storageExpiresAt: string | null,
  ],
): Promise<RawWorkEvidenceRow[]> {
  return exec.executeRaw<RawWorkEvidenceRow>(
    `INSERT INTO work_evidence (
       evidence_id, objective_id, project_id, revision, idempotency_key,
       artifact_ref, sha256, provenance, worker_operation_id,
       attached_by_principal, observed_at_utc, evidence_kind, verification_result,
       eligible_count, failure_count, gate_status, storage_kind, storage_expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz, $12, $13, $14, $15, $16, $17, $18::timestamptz)
     RETURNING *`,
    [evidenceId, work.objective_id, work.project_id, ...evidence],
  );
}

export function selectActiveWorkHolds(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
): Promise<RawWorkHoldRow[]> {
  return exec.executeRaw<RawWorkHoldRow>(
    `SELECT * FROM work_holds WHERE objective_id = $1 AND project_id = $2 AND active = true ORDER BY created_at ASC, hold_id ASC`,
    [work.objective_id, work.project_id],
  );
}

export async function countActiveWorkHolds(exec: WorkGraphSqlExec, work: WorkHandle): Promise<number> {
  const rows = await exec.executeRaw<{ cnt: string | number }>(
    `SELECT COUNT(*)::int AS cnt FROM work_holds WHERE objective_id = $1 AND project_id = $2 AND active = true`,
    [work.objective_id, work.project_id],
  );
  return Number(rows[0]?.cnt ?? 0);
}

export function insertWorkHold(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  [holdId, ...hold]: [holdId: string, reason: string, holdKind: string, placedBy: string, waitingOn: string | null],
): Promise<RawWorkHoldRow[]> {
  return exec.executeRaw<RawWorkHoldRow>(
    `INSERT INTO work_holds (
       hold_id, objective_id, project_id, reason, hold_kind, placed_by_principal, waiting_on, active
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, true)
     ON CONFLICT (project_id, objective_id, hold_id) DO NOTHING
     RETURNING *`,
    [holdId, work.objective_id, work.project_id, ...hold],
  );
}

export function selectWorkEventByIdempotencyKey(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  idempotencyKey: string,
): Promise<RawWorkEventRow[]> {
  return exec.executeRaw<RawWorkEventRow>(
    `SELECT * FROM work_events WHERE idempotency_key = $1 AND objective_id = $2 AND project_id = $3`,
    [idempotencyKey, work.objective_id, work.project_id],
  );
}

/** One alert id is used once per login limits, whichever work it named, so this looks past the work it is asked about. */
export function selectWorkAlertByKey(
  exec: WorkGraphSqlExec,
  target: WorkHandle | UnresolvedWork,
  idempotencyKey: string,
): Promise<Array<Pick<RawWorkEventRow, 'objective_id' | 'result_json'>>> {
  return exec.executeRaw<Pick<RawWorkEventRow, 'objective_id' | 'result_json'>>(
    `SELECT objective_id, result_json FROM work_events WHERE idempotency_key = $1 AND project_id = $2`,
    [idempotencyKey, target.project_id],
  );
}

export function selectWorkLateAcks(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
): Promise<RawWorkEventRow[]> {
  return exec.executeRaw<RawWorkEventRow>(
    `SELECT * FROM work_events WHERE objective_id = $1 AND project_id = $2 AND event_kind = 'late_ack' ORDER BY seq ASC`,
    [work.objective_id, work.project_id],
  );
}

export function selectWorkEventsByKind(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  eventKind: string,
): Promise<RawWorkEventRow[]> {
  return exec.executeRaw<RawWorkEventRow>(
    `SELECT * FROM work_events WHERE objective_id = $1 AND project_id = $3 AND event_kind = $2 ORDER BY seq ASC`,
    [work.objective_id, eventKind, work.project_id],
  );
}

export function selectWorkEventsForObjective(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
): Promise<RawWorkEventRow[]> {
  return exec.executeRaw<RawWorkEventRow>(
    `SELECT * FROM work_events WHERE objective_id = $1 AND project_id = $2 ORDER BY seq ASC`,
    [work.objective_id, work.project_id],
  );
}

export type WorkEventParams = [
  eventId: string,
  idempotencyKey: string,
  revision: number,
  eventKind: string,
  actorPrincipal: string,
  workerOperationId: string | null,
  stateBefore: string | null,
  stateAfter: string | null,
  stateRankBefore: number | null,
  stateRankAfter: number | null,
  regressed: boolean,
  payloadJson: string,
  resultJson: string | null,
  observedAtUtc: string | null,
];

function eventValues(work: WorkHandle | UnresolvedWork, [eventId, idempotencyKey, ...event]: WorkEventParams): unknown[] {
  return [eventId, idempotencyKey, work.objective_id, work.isolation_domain, work.project_id, ...event];
}

/** Stamped when written, not when its transaction began, so a recorded deadline miss is never dated before the deadline. */
export function insertWorkEvent(exec: WorkGraphSqlExec, work: WorkHandle, params: WorkEventParams): Promise<RawWorkEventRow[]> {
  return exec.executeRaw<RawWorkEventRow>(
    `INSERT INTO work_events (
       event_id, idempotency_key, objective_id, isolation_domain, project_id,
       revision, event_kind, actor_principal, worker_operation_id,
       state_before, state_after, state_rank_before, state_rank_after,
       regressed, payload_json, result_json, observed_at_utc, created_at
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       $10, $11, $12, $13,
       $14, $15::text::jsonb, $16::text::jsonb, $17::timestamptz, clock_timestamp()
     )
     RETURNING *`,
    eventValues(work, params),
  );
}

/** Adds nothing and returns no row when the key is already recorded, including by a caller committing at the same moment. */
export function insertWorkEventOnce(exec: WorkGraphSqlExec, work: WorkHandle | UnresolvedWork, params: WorkEventParams): Promise<RawWorkEventRow[]> {
  return exec.executeRaw<RawWorkEventRow>(
    `INSERT INTO work_events (
       event_id, idempotency_key, objective_id, isolation_domain, project_id,
       revision, event_kind, actor_principal, worker_operation_id,
       state_before, state_after, state_rank_before, state_rank_after,
       regressed, payload_json, result_json, observed_at_utc, created_at
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       $10, $11, $12, $13,
       $14, $15::text::jsonb, $16::text::jsonb, $17::timestamptz, clock_timestamp()
     )
     ON CONFLICT (project_id, idempotency_key) DO NOTHING
     RETURNING *`,
    eventValues(work, params),
  );
}

export function selectWorkWatch(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  watchId: string,
): Promise<RawWorkWatchRow[]> {
  return exec.executeRaw<RawWorkWatchRow>(
    `SELECT * FROM work_watches WHERE objective_id = $1 AND project_id = $3 AND watch_id = $2`,
    [work.objective_id, watchId, work.project_id],
  );
}

export function selectWorkWatchesForObjective(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
): Promise<RawWorkWatchRow[]> {
  return exec.executeRaw<RawWorkWatchRow>(
    `SELECT * FROM work_watches WHERE objective_id = $1 AND project_id = $2 ORDER BY updated_at ASC, watch_id ASC`,
    [work.objective_id, work.project_id],
  );
}

export function upsertWorkWatch(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  [watchId, ...watch]: [
    watchId: string, watchKind: string, status: string, disposition: string, scheduleVersion: number, fireCount: number,
    skippedEvents: string, rearmedAt: string | null, cancelledAt: string | null, updatedAt: string, expiresAt: string | null,
  ],
): Promise<RawWorkWatchRow[]> {
  return exec.executeRaw<RawWorkWatchRow>(
    `INSERT INTO work_watches (
       watch_id, objective_id, project_id, watch_kind, status, watch_disposition,
       active_schedule_version, fire_count, skipped_events_json,
       rearmed_at, cancelled_at, updated_at, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb, $10::timestamptz, $11::timestamptz, $12::timestamptz, $13::timestamptz)
     ON CONFLICT (project_id, objective_id, watch_id) DO UPDATE SET
       watch_kind = EXCLUDED.watch_kind,
       status = EXCLUDED.status,
       watch_disposition = EXCLUDED.watch_disposition,
       active_schedule_version = EXCLUDED.active_schedule_version,
       fire_count = EXCLUDED.fire_count,
       skipped_events_json = EXCLUDED.skipped_events_json,
       rearmed_at = COALESCE(EXCLUDED.rearmed_at, work_watches.rearmed_at),
       cancelled_at = COALESCE(EXCLUDED.cancelled_at, work_watches.cancelled_at),
       expires_at = EXCLUDED.expires_at,
       updated_at = EXCLUDED.updated_at
     RETURNING *`,
    [watchId, work.objective_id, work.project_id, ...watch],
  );
}

/**
 * Project-pinned work a caller could act on now. Buckets are computed in SQL so
 * the limit applies to actionable rows, never to rows the caller cannot use.
 * total_count is the whole bucket on every page; one row with no objective_id
 * carries it when the page is empty. sort_at keeps the microseconds a JS Date drops.
 */
export function selectActionableWorkObjectives(
  exec: WorkGraphSqlExec,
  limits: WorkLimits,
  [callerPrincipal, serverNow, bucket, limit, afterCreatedAt, afterObjectiveId]: [
    callerPrincipal: string,
    serverNow: string,
    bucket: string | null,
    limit: number,
    afterCreatedAt: string | null,
    afterObjectiveId: string | null,
  ],
): Promise<RawActionableObjectiveRow[]> {
  const { text, params } = renderFragment(
    sqlFragment`WITH scoped AS (
       SELECT o.*,
              COALESCE(c.lease_expires_at, o.next_deadline_utc) AS lease_expires_at,
              EXISTS (SELECT 1 FROM work_evidence e
                       WHERE e.project_id = o.project_id AND e.objective_id = o.objective_id AND e.revision = o.revision
                         AND e.worker_operation_id = o.worker_operation_id
                         AND e.evidence_kind = 'verification_result' AND e.verification_result = 'passed'
                         AND NOT EXISTS (SELECT 1 FROM work_evidence g
                                          WHERE g.project_id = o.project_id AND g.objective_id = o.objective_id AND g.evidence_kind = 'gate_result' AND g.sha256 = e.sha256))
                AND COALESCE((SELECT g.gate_status FROM work_evidence g
                               WHERE g.project_id = o.project_id AND g.objective_id = o.objective_id AND g.evidence_kind = 'gate_result'
                               ORDER BY g.seq DESC LIMIT 1), 'passed') = 'passed' AS finished,
              EXISTS (SELECT 1 FROM work_evidence s
                       WHERE s.project_id = o.project_id AND s.objective_id = o.objective_id AND s.revision = o.revision
                         AND s.worker_operation_id = o.worker_operation_id AND s.storage_kind = 'ephemeral_vm'
                         AND NOT EXISTS (SELECT 1 FROM work_events d
                                          WHERE d.project_id = o.project_id AND d.objective_id = o.objective_id AND d.event_kind = 'durable_copy_recorded'
                                            AND d.payload_json->>'artifact_sha256' = s.sha256)) AS sole_copy,
              cardinality(o.depends_on) > 0
                AND NOT EXISTS (SELECT 1 FROM work_events u WHERE u.project_id = o.project_id AND u.idempotency_key = 'unblock:' || o.objective_id) AS dependency_open,
              EXISTS (SELECT 1 FROM work_events r
                       WHERE r.project_id = o.project_id AND r.objective_id = o.objective_id AND r.revision = o.revision
                         AND r.event_kind = 'stalled_progress_recovery') AS just_stalled,
              EXISTS (SELECT 1 FROM work_events r
                       WHERE r.project_id = o.project_id AND r.objective_id = o.objective_id AND r.revision = o.revision
                         AND r.event_kind = 'unbound_pickup_recovery') AS just_recovered,
              (SELECT COUNT(*)::int FROM work_events r
                WHERE r.project_id = o.project_id AND r.objective_id = o.objective_id AND r.event_kind IN ('unbound_pickup_recovery', 'stalled_progress_recovery')) AS recovery_event_count,
              (SELECT COUNT(*)::int FROM work_watches w
                WHERE w.project_id = o.project_id AND w.objective_id = o.objective_id AND w.watch_kind = 'external_subscription' AND w.status = 'open') AS open_external_subscriptions
         FROM work_objectives o
         LEFT JOIN work_claims c ON c.project_id = o.project_id AND c.objective_id = o.objective_id AND c.active = true
        WHERE ${withinWorkLimits(limits)}
          AND o.state <> 'verified_closed'
          AND NOT EXISTS (SELECT 1 FROM work_holds h WHERE h.project_id = o.project_id AND h.objective_id = o.objective_id AND h.active = true)
     ), bucketed AS (
       SELECT s.*,
              (s.state = 'unclaimed' AND NOT s.dependency_open) AS unclaimed_ready,
              (s.state = 'unclaimed' AND s.just_recovered) AS overdue_pickup,
              (s.state = 'unclaimed' AND s.just_stalled) AS stalled_progress,
              COALESCE(s.state_rank BETWEEN 2 AND 6
                AND s.lease_expires_at <= ${serverNow}::timestamptz
                AND NOT (s.state = 'verification_pending' AND s.finished), false) AS expired_lease,
              (s.state = 'verification_pending' AND s.finished AND NOT s.sole_copy
                AND s.owner_principal IS DISTINCT FROM ${callerPrincipal} AND s.worker_principal IS DISTINCT FROM ${callerPrincipal}) AS ready_to_verify
         FROM scoped s
     ), matched AS (
       SELECT b.*, (b.ready_to_verify AND b.open_external_subscriptions > 0) AS stranded_completion
         FROM bucketed b
        WHERE CASE COALESCE(${bucket}::text, 'any')
                WHEN 'unclaimed_ready' THEN b.unclaimed_ready
                WHEN 'overdue_pickup' THEN b.overdue_pickup
                WHEN 'stalled_progress' THEN b.stalled_progress
                WHEN 'expired_lease' THEN b.expired_lease
                WHEN 'ready_to_verify' THEN b.ready_to_verify
                WHEN 'stranded_completion' THEN b.ready_to_verify AND b.open_external_subscriptions > 0
                ELSE b.unclaimed_ready OR b.overdue_pickup OR b.stalled_progress OR b.expired_lease OR b.ready_to_verify
              END
     ), page AS (
       SELECT m.*, m.created_at::text AS sort_at
         FROM matched m
        WHERE ${afterCreatedAt}::text IS NULL OR (m.created_at, m.objective_id) > (${afterCreatedAt}::text::timestamptz, ${afterObjectiveId}::text)
        ORDER BY m.created_at ASC, m.objective_id ASC
        LIMIT ${limit}
     )
     SELECT p.*, t.total_count
       FROM (SELECT COUNT(*)::int AS total_count FROM matched) t
       LEFT JOIN page p ON true
      ORDER BY p.created_at ASC, p.objective_id ASC`,
  );
  return exec.executeRaw<RawActionableObjectiveRow>(text, params);
}

/**
 * Locks overdue pickups for this sweeper; rows another sweeper or a live caller holds are skipped, not waited on.
 * An ACK is not pickup, so acked work runs on the grace window. A worker that claimed for itself keeps its lease.
 */
export function lockOverdueWorkPickups(
  exec: WorkGraphSqlExec,
  _sweep: SweepScope,
  params: [serverNow: string, limit: number],
): Promise<RawWorkObjectiveRow[]> {
  return exec.executeRaw<RawWorkObjectiveRow>(
    `SELECT o.* FROM work_objectives o
      WHERE o.dispatched_at + make_interval(secs => o.pickup_grace_seconds) <= $1::timestamptz
        AND (o.state IN ('queued', 'assigned', 'acked')
             OR (o.state = 'claimed'
                 AND COALESCE((SELECT c.lease_expires_at FROM work_claims c WHERE c.project_id = o.project_id AND c.objective_id = o.objective_id AND c.active = true),
                              o.next_deadline_utc) <= $1::timestamptz))
        AND NOT EXISTS (SELECT 1 FROM work_holds h WHERE h.project_id = o.project_id AND h.objective_id = o.objective_id AND h.active = true)
        AND NOT EXISTS (SELECT 1 FROM work_evidence e
                         WHERE e.project_id = o.project_id AND e.objective_id = o.objective_id AND e.revision = o.revision
                           AND e.worker_operation_id = o.worker_operation_id)
      ORDER BY o.dispatched_at ASC
      LIMIT $2
      FOR NO KEY UPDATE OF o SKIP LOCKED`,
    params,
  );
}

/** Work whose worker reported progress once and then went quiet. Blocked and submitted work waits on someone else, so it is left alone. */
export function lockStalledWork(
  exec: WorkGraphSqlExec,
  _sweep: SweepScope,
  params: [serverNow: string, limit: number],
): Promise<RawWorkObjectiveRow[]> {
  return exec.executeRaw<RawWorkObjectiveRow>(
    `SELECT o.* FROM work_objectives o
      WHERE o.progress_deadline_at <= $1::timestamptz
        AND o.state IN ('queued', 'claimed', 'assigned', 'acked', 'worker_running')
        AND NOT EXISTS (SELECT 1 FROM work_holds h WHERE h.project_id = o.project_id AND h.objective_id = o.objective_id AND h.active = true)
      ORDER BY o.progress_deadline_at ASC
      LIMIT $2
      FOR NO KEY UPDATE OF o SKIP LOCKED`,
    params,
  );
}

/** Progress is dated by the server and never moves back, even when two reports commit out of order. */
export function updateWorkProgress(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  params: [serverNow: string],
): Promise<unknown[]> {
  return exec.executeRaw(
    `UPDATE work_objectives
        SET last_progress_at = GREATEST(last_progress_at, $2::timestamptz),
            progress_deadline_at = GREATEST(last_progress_at, $2::timestamptz) + make_interval(secs => progress_grace_seconds)
      WHERE objective_id = $1 AND project_id = $3`,
    [work.objective_id, ...params, work.project_id],
  );
}

export function updateWorkGrace(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  params: [pickupGraceSeconds: number | null, progressGraceSeconds: number | null],
): Promise<unknown[]> {
  return exec.executeRaw(
    `UPDATE work_objectives
        SET pickup_grace_seconds = COALESCE($2::int, pickup_grace_seconds),
            progress_grace_seconds = COALESCE($3::int, progress_grace_seconds)
      WHERE objective_id = $1 AND project_id = $4`,
    [work.objective_id, ...params, work.project_id],
  );
}

export function selectWorkRoute(exec: WorkGraphSqlExec, sourceRepo: string): Promise<RawWorkRouteRow[]> {
  return exec.executeRaw<RawWorkRouteRow>(
    `SELECT source_repo, project_id, isolation_domain, captain_principal FROM work_routes WHERE source_repo = $1`,
    [sourceRepo],
  );
}

export function insertWorkRouteIfAbsent(
  exec: WorkGraphSqlExec,
  params: [sourceRepo: string, projectId: string, isolationDomain: string, captainPrincipal: string],
): Promise<unknown[]> {
  return exec.executeRaw(
    `INSERT INTO work_routes (source_repo, project_id, isolation_domain, captain_principal)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (source_repo) DO NOTHING`,
    params,
  );
}

/** Whether a worker has an active login that can open this work and report on it in this thread. */
export async function canWorkerTakeWork(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  [principalId, serverNow, threadId]: [principalId: string, serverNow: string, threadId: string],
): Promise<boolean> {
  const rows = await exec.executeRaw(
    `SELECT 1 FROM work_principals p JOIN work_objectives o ON o.project_id = p.project_id
      WHERE p.principal_id = $1 AND o.project_id = $2 AND o.objective_id = $3 AND p.revoked = false
        AND 'work_report' = ANY (p.scopes)
        AND (p.expires_at IS NULL OR p.expires_at > $4::timestamptz)
        AND (p.task_id IS NULL OR p.task_id = o.task_id)
        AND (p.objective_id IS NULL OR p.objective_id = o.objective_id)
        AND (p.thread_id IS NULL OR p.thread_id = $5)
        AND (cardinality(p.isolation_domains) = 0 OR o.isolation_domain = ANY (p.isolation_domains))
      LIMIT 1`,
    [principalId, work.project_id, work.objective_id, serverNow, threadId],
  );
  return rows.length > 0;
}

export interface NewWorkDetails {
  pinnedSkillRefs?: string;
  decisionContext?: string;
  nextActionOwner: string | null;
  pickupGraceSeconds: number;
  progressGraceSeconds?: number | null;
  dependsOn?: readonly WorkHandle[];
}

export function insertWorkObjective(exec: WorkGraphSqlExec, permit: WorkPermit, details: NewWorkDetails): Promise<RawWorkObjectiveRow[]> {
  return exec.executeRaw<RawWorkObjectiveRow>(
    `INSERT INTO work_objectives (
       objective_id, isolation_domain, project_id, task_id, pinned_skill_refs, decision_context,
       next_action_owner, pickup_grace_seconds, progress_grace_seconds, depends_on
     ) VALUES ($1, $2, $3, $4, $5::text::jsonb, $6::text::jsonb, $7, $8, $9, $10::text[])
     ON CONFLICT (project_id, objective_id) DO NOTHING
     RETURNING *`,
    [
      permit.objective_id, permit.isolation_domain, permit.project_id, permit.task_id,
      details.pinnedSkillRefs ?? '[]', details.decisionContext ?? '{}',
      details.nextActionOwner, details.pickupGraceSeconds, details.progressGraceSeconds ?? null,
      (details.dependsOn ?? []).map((work) => work.objective_id),
    ],
  );
}

export function insertWorkOutbox(
  exec: WorkGraphSqlExec,
  work: WorkHandle,
  [idempotencyKey, ...notice]: [
    idempotencyKey: string,
    revision: number,
    kind: 'objective_routed' | 'pickup_recovered' | 'verification_ready',
    targetPrincipal: string | null,
  ],
): Promise<unknown[]> {
  return exec.executeRaw(
    `INSERT INTO work_outbox (idempotency_key, objective_id, project_id, revision, kind, target_principal)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (project_id, idempotency_key) DO NOTHING`,
    [idempotencyKey, work.objective_id, work.project_id, ...notice],
  );
}
