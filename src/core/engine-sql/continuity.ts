/**
 * Shared SQL statements for the multi-harness continuity ledger (v357, HARNESS-287038 Phase A).
 *
 * Lives under src/core/engine-sql/ so SQL stays once for both PGLite and PostgreSQL
 * without violating the raw-SQL ratchet outside the engines.
 */
import type { BrainEngine } from '../engine.ts';

export type ContinuitySqlExec = Pick<BrainEngine, 'executeRaw'>;

export interface RawTaskRow {
  owner_id: string;
  task_id: string;
  source_id: string;
  status: string;
  title: string;
  summary: string;
  correction_seq: number;
  lease_epoch: number;
  active_harness: string | null;
  rule_revision_digest: string;
  constraints_json: unknown;
  requires_confirmed_send: boolean;
  created_at: unknown;
  updated_at: unknown;
}

export interface RawCorrectionRow {
  owner_id: string;
  task_id: string;
  correction_seq: number;
  actor_id: string;
  actor_device_id: string | null;
  summary: string;
  patch_json: unknown;
  rule_revision_digest: string;
  created_at: unknown;
}

export interface RawIntentRow {
  owner_id: string;
  intent_id: string;
  task_id: string;
  op_id: string;
  channel: string;
  intent_kind: string;
  audience_json: unknown;
  audience_sha256: string;
  effect_slot: string;
  payload_json: unknown;
  payload_sha256: string;
  state: string;
  proposed_by_harness: string | null;
  proposed_correction_seq: number;
  proposed_rule_revision_digest: string;
  approved_by: string | null;
  approved_at: unknown;
  approval_expires_at: unknown;
  approved_correction_seq: number | null;
  approved_rule_revision_digest: string | null;
  approved_lease_epoch: number | null;
  approval_signature_ref: string | null;
  claim_attempt: number;
  claimed_at: unknown;
  claimed_by_harness: string | null;
  claim_lease_expires_at: unknown;
  provider_idempotency_key: string | null;
  provider_receipt_json: unknown;
  failure_code: string | null;
  failure_detail: string | null;
  created_at: unknown;
  updated_at: unknown;
}

export function selectTaskForUpdate(tx: ContinuitySqlExec, ownerId: string, taskId: string): Promise<RawTaskRow[]> {
  return tx.executeRaw<RawTaskRow>(
    `SELECT * FROM tasks WHERE owner_id = $1 AND task_id = $2 FOR UPDATE`,
    [ownerId, taskId],
  );
}

export function selectTaskById(tx: ContinuitySqlExec, ownerId: string, taskId: string): Promise<RawTaskRow[]> {
  return tx.executeRaw<RawTaskRow>(
    `SELECT * FROM tasks WHERE owner_id = $1 AND task_id = $2`,
    [ownerId, taskId],
  );
}

export function selectLatestActiveTaskBySource(tx: ContinuitySqlExec, ownerId: string, sourceId: string): Promise<RawTaskRow[]> {
  return tx.executeRaw<RawTaskRow>(
    `SELECT * FROM tasks WHERE owner_id = $1 AND source_id = $2 AND status = 'active' ORDER BY updated_at DESC LIMIT 1`,
    [ownerId, sourceId],
  );
}

export function selectLatestActiveTask(tx: ContinuitySqlExec, ownerId: string): Promise<RawTaskRow[]> {
  return tx.executeRaw<RawTaskRow>(
    `SELECT * FROM tasks WHERE owner_id = $1 AND status = 'active' ORDER BY updated_at DESC LIMIT 1`,
    [ownerId],
  );
}

export function selectLatestActiveTaskInSources(
  tx: ContinuitySqlExec,
  ownerId: string,
  sourceIds: readonly string[],
): Promise<RawTaskRow[]> {
  return tx.executeRaw<RawTaskRow>(
    `SELECT * FROM tasks WHERE owner_id = $1 AND source_id = ANY($2::text[]) AND status = 'active' ORDER BY updated_at DESC LIMIT 1`,
    [ownerId, [...sourceIds]],
  );
}

export function selectTaskCorrections(tx: ContinuitySqlExec, ownerId: string, taskId: string): Promise<RawCorrectionRow[]> {
  return tx.executeRaw<RawCorrectionRow>(
    `SELECT * FROM task_corrections WHERE owner_id = $1 AND task_id = $2 ORDER BY correction_seq ASC`,
    [ownerId, taskId],
  );
}

export function selectTaskIntents(tx: ContinuitySqlExec, ownerId: string, taskId: string): Promise<RawIntentRow[]> {
  return tx.executeRaw<RawIntentRow>(
    `SELECT * FROM action_intents WHERE owner_id = $1 AND task_id = $2 ORDER BY created_at ASC, intent_id ASC`,
    [ownerId, taskId],
  );
}

export function selectIntentByIdForUpdate(tx: ContinuitySqlExec, ownerId: string, taskId: string, intentId: string): Promise<RawIntentRow[]> {
  return tx.executeRaw<RawIntentRow>(
    `SELECT * FROM action_intents WHERE owner_id = $1 AND task_id = $2 AND intent_id = $3 FOR UPDATE`,
    [ownerId, taskId, intentId],
  );
}

export function selectIntentByOpForUpdate(tx: ContinuitySqlExec, ownerId: string, taskId: string, opId: string): Promise<RawIntentRow[]> {
  return tx.executeRaw<RawIntentRow>(
    `SELECT * FROM action_intents WHERE owner_id = $1 AND task_id = $2 AND op_id = $3 FOR UPDATE`,
    [ownerId, taskId, opId],
  );
}

export function selectIntentByOwnerOpForUpdate(tx: ContinuitySqlExec, ownerId: string, opId: string): Promise<RawIntentRow[]> {
  return tx.executeRaw<RawIntentRow>(
    `SELECT * FROM action_intents WHERE owner_id = $1 AND op_id = $2 FOR UPDATE`,
    [ownerId, opId],
  );
}

export function selectOccupiedEffectSlot(tx: ContinuitySqlExec, ownerId: string, taskId: string, effectSlot: string): Promise<RawIntentRow[]> {
  return tx.executeRaw<RawIntentRow>(
    `SELECT * FROM action_intents
      WHERE owner_id = $1 AND task_id = $2 AND effect_slot = $3
        AND state IN ('approved', 'claiming', 'confirmed', 'uncertain_reconciling')
      LIMIT 1`,
    [ownerId, taskId, effectSlot],
  );
}

export function insertTaskRow(
  tx: ContinuitySqlExec,
  params: [string, string, string, string, string, string | null, string, string, boolean, string],
): Promise<RawTaskRow[]> {
  return tx.executeRaw<RawTaskRow>(
    `INSERT INTO tasks (
       owner_id, task_id, source_id, status, title, summary,
       correction_seq, lease_epoch, active_harness, rule_revision_digest,
       constraints_json, requires_confirmed_send, created_at, updated_at
     ) VALUES ($1, $2, $3, 'active', $4, $5, 0, 1, $6, $7, $8::text::jsonb, $9, $10::timestamptz, $10::timestamptz)
     RETURNING *`,
    params,
  );
}

export function updateTaskLeaseEpoch(
  tx: ContinuitySqlExec,
  ownerId: string,
  taskId: string,
  activeHarness: string | null,
  nowIso: string,
): Promise<RawTaskRow[]> {
  return tx.executeRaw<RawTaskRow>(
    `UPDATE tasks
       SET lease_epoch = lease_epoch + 1,
           active_harness = COALESCE($3, active_harness),
           updated_at = $4::timestamptz
     WHERE owner_id = $1 AND task_id = $2
     RETURNING *`,
    [ownerId, taskId, activeHarness, nowIso],
  );
}

export function expireElapsedApprovedIntentsOnLease(
  tx: ContinuitySqlExec,
  ownerId: string,
  taskId: string,
  nowIso: string,
): Promise<unknown[]> {
  return tx.executeRaw(
    `UPDATE action_intents
       SET state = 'expired',
           failure_code = 'APPROVAL_EXPIRED',
           failure_detail = 'Approval expired prior to lease handoff (CF-7)',
           updated_at = $3::timestamptz
     WHERE owner_id = $1
       AND task_id = $2
       AND state = 'approved'
       AND approval_expires_at IS NOT NULL
       AND approval_expires_at <= $3::timestamptz`,
    [ownerId, taskId, nowIso],
  );
}

export function carryForwardApprovedLeaseEpoch(
  tx: ContinuitySqlExec,
  ownerId: string,
  taskId: string,
  newLeaseEpoch: number,
  nowIso: string,
): Promise<unknown[]> {
  return tx.executeRaw(
    `UPDATE action_intents
       SET approved_lease_epoch = $3,
           updated_at = $4::timestamptz
     WHERE owner_id = $1
       AND task_id = $2
       AND (state = 'approved' OR (state = 'claiming' AND provider_idempotency_key IS NOT NULL))
       AND (approval_expires_at IS NULL OR approval_expires_at > $4::timestamptz)`,
    [ownerId, taskId, newLeaseEpoch, nowIso],
  );
}

export function insertTaskCorrectionRow(
  tx: ContinuitySqlExec,
  params: [string, string, number, string, string | null, string, string, string, string],
): Promise<RawCorrectionRow[]> {
  return tx.executeRaw<RawCorrectionRow>(
    `INSERT INTO task_corrections (
       owner_id, task_id, correction_seq, actor_id, actor_device_id,
       summary, patch_json, rule_revision_digest, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::text::jsonb, $8, $9::timestamptz)
     RETURNING *`,
    params,
  );
}

export function updateTaskCorrectionState(
  tx: ContinuitySqlExec,
  params: [string, string, number, string, string, string],
): Promise<RawTaskRow[]> {
  return tx.executeRaw<RawTaskRow>(
    `UPDATE tasks
       SET correction_seq = $3,
           rule_revision_digest = $4,
           constraints_json = $5::text::jsonb,
           updated_at = $6::timestamptz
     WHERE owner_id = $1 AND task_id = $2
     RETURNING *`,
    params,
  );
}

export function invalidateStaleTaskIntents(
  tx: ContinuitySqlExec,
  params: [string, string, string, string, number],
): Promise<{ intent_id: string }[]> {
  return tx.executeRaw<{ intent_id: string }>(
    `UPDATE action_intents
       SET state = 'invalidated',
           failure_code = 'APPROVAL_INVALIDATED',
           failure_detail = $3,
           updated_at = $4::timestamptz
     WHERE owner_id = $1
       AND task_id = $2
       AND state IN ('proposed', 'approved')
       AND (proposed_correction_seq < $5 OR COALESCE(approved_correction_seq, -1) < $5)
     RETURNING intent_id`,
    params,
  );
}

export function insertProposedIntentRow(
  tx: ContinuitySqlExec,
  params: [string, string, string, string, string, string, string, string, string, string, string, string | null, number, string, string],
): Promise<RawIntentRow[]> {
  return tx.executeRaw<RawIntentRow>(
    `INSERT INTO action_intents (
       owner_id, intent_id, task_id, op_id, channel, intent_kind,
       audience_json, audience_sha256, effect_slot, payload_json, payload_sha256,
       state, proposed_by_harness, proposed_correction_seq, proposed_rule_revision_digest,
       created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7::text::jsonb, $8, $9, $10::text::jsonb, $11,
       'proposed', $12, $13, $14,
       $15::timestamptz, $15::timestamptz
     ) RETURNING *`,
    params,
  );
}

export function updateIntentApproved(
  tx: ContinuitySqlExec,
  params: [string, string, string, string, string, string, number, string, number, string | null],
): Promise<RawIntentRow[]> {
  return tx.executeRaw<RawIntentRow>(
    `UPDATE action_intents
       SET state = 'approved',
           approved_by = $4,
           approved_at = $5::timestamptz,
           approval_expires_at = $6::timestamptz,
           approved_correction_seq = $7,
           approved_rule_revision_digest = $8,
           approved_lease_epoch = $9,
           approval_signature_ref = $10,
           updated_at = $5::timestamptz
     WHERE owner_id = $1 AND task_id = $2 AND intent_id = $3 AND state = 'proposed'
     RETURNING *`,
    params,
  );
}

export function markIntentExpiredAtClaim(
  tx: ContinuitySqlExec,
  ownerId: string,
  taskId: string,
  intentId: string,
  nowIso: string,
): Promise<unknown[]> {
  return tx.executeRaw(
    `UPDATE action_intents
       SET state = 'expired',
           failure_code = 'APPROVAL_EXPIRED',
           failure_detail = 'Approval expired prior to dispatch (CF-7)',
           updated_at = $4::timestamptz
     WHERE owner_id = $1 AND task_id = $2 AND intent_id = $3 AND state = 'approved'`,
    [ownerId, taskId, intentId, nowIso],
  );
}

export function markIntentInvalidatedAtClaim(
  tx: ContinuitySqlExec,
  ownerId: string,
  taskId: string,
  intentId: string,
  failureCode: string,
  failureDetail: string,
  nowIso: string,
): Promise<unknown[]> {
  return tx.executeRaw(
    `UPDATE action_intents
       SET state = 'invalidated',
           failure_code = $4,
           failure_detail = $5,
           updated_at = $6::timestamptz
     WHERE owner_id = $1 AND task_id = $2 AND intent_id = $3 AND state = 'approved'`,
    [ownerId, taskId, intentId, failureCode, failureDetail, nowIso],
  );
}

export function updateIntentClaiming(
  tx: ContinuitySqlExec,
  params: [string, string, string, string, string, string, string | null],
): Promise<RawIntentRow[]> {
  return tx.executeRaw<RawIntentRow>(
    `UPDATE action_intents
       SET state = 'claiming',
           claim_attempt = claim_attempt + 1,
           claimed_at = $4::timestamptz,
           claimed_by_harness = $5,
           claim_lease_expires_at = $6::timestamptz,
           provider_idempotency_key = COALESCE($7, provider_idempotency_key),
           updated_at = $4::timestamptz
     WHERE owner_id = $1 AND task_id = $2 AND intent_id = $3 AND state = 'approved'
     RETURNING *`,
    params,
  );
}

export function updateIntentReclaiming(
  tx: ContinuitySqlExec,
  params: [string, string, string, string, string, string],
): Promise<RawIntentRow[]> {
  return tx.executeRaw<RawIntentRow>(
    `UPDATE action_intents
       SET claim_attempt = claim_attempt + 1,
           claimed_at = $4::timestamptz,
           claimed_by_harness = $5,
           claim_lease_expires_at = $6::timestamptz,
           updated_at = $4::timestamptz
     WHERE owner_id = $1 AND task_id = $2 AND intent_id = $3 AND state = 'claiming'
     RETURNING *`,
    params,
  );
}

export function updateIntentConfirmState(
  tx: ContinuitySqlExec,
  params: [string, string, string, string, string | null, string | null, string | null, string | null, string],
): Promise<RawIntentRow[]> {
  return tx.executeRaw<RawIntentRow>(
    `UPDATE action_intents
       SET state = $4,
           provider_idempotency_key = COALESCE($5, provider_idempotency_key),
           provider_receipt_json = CASE WHEN $6::text IS NULL THEN provider_receipt_json ELSE $6::text::jsonb END,
           failure_code = $7,
           failure_detail = $8,
           updated_at = $9::timestamptz
     WHERE owner_id = $1 AND task_id = $2 AND intent_id = $3
     RETURNING *`,
    params,
  );
}

export function updateTaskCompleted(
  tx: ContinuitySqlExec,
  ownerId: string,
  taskId: string,
  nowIso: string,
): Promise<RawTaskRow[]> {
  return tx.executeRaw<RawTaskRow>(
    `UPDATE tasks
       SET status = 'completed', updated_at = $3::timestamptz
     WHERE owner_id = $1 AND task_id = $2
     RETURNING *`,
    [ownerId, taskId, nowIso],
  );
}
