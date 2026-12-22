/**
 * Single transactional continuity & side-effect admission store (HARNESS-287038 Phase A).
 *
 * Guarantees PGLite + PostgreSQL 16 parity via engine.transaction(tx => ...),
 * single-transaction CAS against shipped #12877 resolveCurrentRules /
 * preActionCheckAdapter, partial UNIQUE (owner_id, task_id, effect_slot) (CF-2 / NC-6),
 * strict worker/owner authority separation (CF-1 / NC-7), Cut C state machine (CF-4),
 * and non-refreshing approval expiry rechecks (CF-7).
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import {
  carryForwardApprovedLeaseEpoch,
  expireElapsedApprovedIntentsOnLease,
  insertProposedIntentRow,
  insertTaskCorrectionRow,
  insertTaskRow,
  invalidateStaleTaskIntents,
  markIntentExpiredAtClaim,
  markIntentInvalidatedAtClaim,
  selectIntentByIdForUpdate,
  selectIntentByOpForUpdate,
  selectIntentByOwnerOpForUpdate,
  selectLatestActiveTask,
  selectLatestActiveTaskBySource,
  selectLatestActiveTaskInSources,
  selectOccupiedEffectSlot,
  selectTaskById,
  selectTaskCorrections,
  selectTaskForUpdate,
  selectTaskIntents,
  updateIntentApproved,
  updateIntentClaiming,
  updateIntentReclaiming,
  updateIntentConfirmState,
  updateTaskCompleted,
  updateTaskCorrectionState,
  updateTaskLeaseEpoch,
  type RawCorrectionRow,
  type RawIntentRow,
  type RawTaskRow,
} from '../engine-sql/continuity.ts';
import { assertValidSourceId } from '../source-id.ts';
import { buildContinuityTurn1Envelope, formatUnauthorizedSilentWireResponse } from './envelope.ts';
import {
  assertAudienceAllowed,
  assertPayloadFactsValid,
  assertValidTaskConstraints,
  evaluateContinuityPolicyInTx,
  mergeTaskConstraints,
} from './policy-check.ts';
import {
  ACTIVE_EFFECT_SLOT_STATES,
  ContinuityError,
  DEFAULT_APPROVAL_TTL_MS,
  DEFAULT_CLAIM_LEASE_TTL_MS,
  MAX_APPROVAL_TTL_MS,
  SIGNED_MAIL_V1_MAX_TTL_MS,
  WORKER_FORBIDDEN_PROPOSE_KEYS,
  assertOwnerCaller,
  assertValidId,
  computeEffectSlot,
  computeLegacyJsonEffectSlot,
  computePayloadSha256,
  type ActionIntent,
  type ActionIntentState,
  type ContinuityCallerContext,
  type ContinuityTask,
  type ContinuityTurn1EnvelopeV1,
  type TaskConstraints,
  type TaskCorrection,
  type Turn1SnapshotSyncFn,
} from './types.ts';
import type { ConstantSilentWireEnvelope } from '../memory-moment/pre-action-check.ts';

export interface StoreClockOpts {
  now?: () => Date;
}

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return val;
  return new Date(0).toISOString();
}

function toIsoOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return toIso(val);
}

function parseJsonObject<T = Record<string, unknown>>(val: unknown): T {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val as T;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as T;
    } catch { /* silent-read-ok: malformed persisted JSONB string falls back to empty object */ }
  }
  return {} as T;
}

function parseJsonStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map((x) => String(x));
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x));
    } catch { /* silent-read-ok: malformed persisted JSONB string array falls back to empty array */ }
  }
  return [];
}

function mapTask(row: RawTaskRow): ContinuityTask {
  return {
    owner_id: row.owner_id,
    task_id: row.task_id,
    source_id: row.source_id,
    status: row.status as ContinuityTask['status'],
    title: row.title,
    summary: row.summary,
    correction_seq: Number(row.correction_seq),
    lease_epoch: Number(row.lease_epoch),
    active_harness: row.active_harness,
    rule_revision_digest: row.rule_revision_digest,
    constraints: parseJsonObject<TaskConstraints>(row.constraints_json),
    requires_confirmed_send: Boolean(row.requires_confirmed_send),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function mapCorrection(row: RawCorrectionRow): TaskCorrection {
  return {
    owner_id: row.owner_id,
    task_id: row.task_id,
    correction_seq: Number(row.correction_seq),
    actor_id: row.actor_id,
    actor_device_id: row.actor_device_id,
    summary: row.summary,
    patch: parseJsonObject<TaskConstraints>(row.patch_json),
    rule_revision_digest: row.rule_revision_digest,
    created_at: toIso(row.created_at),
  };
}

function isSourceAllowed(allowedSources: readonly string[] | undefined, sourceId: string): boolean {
  if (!allowedSources) return true;
  return allowedSources.includes('*') || allowedSources.includes(sourceId);
}

function assertTaskActive(task: ContinuityTask): void {
  if (task.status !== 'active') {
    throw new ContinuityError(
      'INVALID_INTENT_STATE',
      `Task "${task.task_id}" is "${task.status}" and no longer accepts mutations.`,
      { taskId: task.task_id },
    );
  }
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; cause?: { code?: unknown }; message?: unknown };
  const code = e.code ?? e.cause?.code;
  if (code === '23505') return true;
  return typeof e.message === 'string' && e.message.toLowerCase().includes('duplicate key value violates unique constraint');
}

async function verifyClaimInvariantsInTx(
  tx: BrainEngine,
  task: ContinuityTask,
  intent: ActionIntent,
  input: { expected_lease_epoch?: number },
  errCtx: { taskId: string; intentId: string; effectSlot: string },
): Promise<void> {
  if (input.expected_lease_epoch !== undefined && task.lease_epoch !== input.expected_lease_epoch) {
    throw new ContinuityError(
      'LEASE_EPOCH_MISMATCH',
      `Expected lease_epoch ${input.expected_lease_epoch}, current is ${task.lease_epoch}.`,
      errCtx,
    );
  }
  if (intent.approved_lease_epoch !== null && intent.approved_lease_epoch !== task.lease_epoch) {
    throw new ContinuityError(
      'LEASE_EPOCH_MISMATCH',
      `Intent was approved under lease_epoch ${intent.approved_lease_epoch}, current is ${task.lease_epoch}.`,
      errCtx,
    );
  }
  if (intent.approved_correction_seq !== task.correction_seq) {
    throw new ContinuityError(
      'STALE_CORRECTION_SEQ',
      `Intent approved at correction_seq ${intent.approved_correction_seq}, current is ${task.correction_seq} (NC-3).`,
      errCtx,
    );
  }
  const policy = await evaluateContinuityPolicyInTx(tx, {
    sourceId: task.source_id,
    remote: false,
    channel: intent.channel,
    intentKind: intent.intent_kind,
    audience: intent.audience,
    taskId: errCtx.taskId,
    intentId: errCtx.intentId,
    effectSlot: errCtx.effectSlot,
  });
  if (policy.revisionDigest !== intent.approved_rule_revision_digest) {
    throw new ContinuityError(
      'STALE_RULE_DIGEST',
      `Live rule_revision_digest "${policy.revisionDigest}" differs from approved "${intent.approved_rule_revision_digest}" (NC-3).`,
      errCtx,
    );
  }
  assertAudienceAllowed(intent.audience, task.constraints, errCtx);
  assertPayloadFactsValid(intent.payload, task.constraints, errCtx);
}

function buildClaimHandle(intentId: string, attempt: number): string {
  return `clm_${intentId}_${attempt}`;
}

function mapIntent(row: RawIntentRow): ActionIntent {
  return {
    owner_id: row.owner_id,
    intent_id: row.intent_id,
    task_id: row.task_id,
    op_id: row.op_id,
    channel: row.channel,
    intent_kind: row.intent_kind,
    audience: parseJsonStringArray(row.audience_json),
    audience_sha256: row.audience_sha256,
    effect_slot: row.effect_slot,
    payload: parseJsonObject<Record<string, unknown>>(row.payload_json),
    payload_sha256: row.payload_sha256,
    state: row.state as ActionIntentState,
    proposed_by_harness: row.proposed_by_harness,
    proposed_correction_seq: Number(row.proposed_correction_seq),
    proposed_rule_revision_digest: row.proposed_rule_revision_digest,
    approved_by: row.approved_by,
    approved_at: toIsoOrNull(row.approved_at),
    approval_expires_at: toIsoOrNull(row.approval_expires_at),
    approved_correction_seq: row.approved_correction_seq === null ? null : Number(row.approved_correction_seq),
    approved_rule_revision_digest: row.approved_rule_revision_digest,
    approved_lease_epoch: row.approved_lease_epoch === null ? null : Number(row.approved_lease_epoch),
    approval_signature_ref: row.approval_signature_ref,
    claim_attempt: Number(row.claim_attempt),
    claimed_at: toIsoOrNull(row.claimed_at),
    claimed_by_harness: row.claimed_by_harness,
    claim_lease_expires_at: toIsoOrNull(row.claim_lease_expires_at),
    provider_idempotency_key: row.provider_idempotency_key,
    provider_receipt: row.provider_receipt_json === null ? null : parseJsonObject<Record<string, unknown>>(row.provider_receipt_json),
    failure_code: row.failure_code,
    failure_detail: row.failure_detail,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function isUniqueConstraintError(err: unknown): { isUnique: boolean; constraint: string } {
  if (!err || typeof err !== 'object') return { isUnique: false, constraint: '' };
  const e = err as { code?: unknown; constraint?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  const msg = typeof e.message === 'string' ? e.message : '';
  const constraint = typeof e.constraint === 'string' ? e.constraint : msg;
  if (code === '23505' || /duplicate key value violates unique constraint/i.test(msg)) {
    return { isUnique: true, constraint };
  }
  return { isUnique: false, constraint: '' };
}

async function loadTaskForUpdate(
  tx: BrainEngine,
  ownerId: string,
  taskId: string,
): Promise<ContinuityTask> {
  const rows = await selectTaskForUpdate(tx, ownerId, taskId);
  if (rows.length === 0) {
    throw new ContinuityError('TASK_NOT_FOUND', `Task "${taskId}" not found.`, { taskId });
  }
  return mapTask(rows[0]!);
}

async function loadTaskChildren(
  tx: BrainEngine,
  ownerId: string,
  taskId: string,
): Promise<{ corrections: TaskCorrection[]; intents: ActionIntent[] }> {
  const [corrRows, intentRows] = await Promise.all([
    selectTaskCorrections(tx, ownerId, taskId),
    selectTaskIntents(tx, ownerId, taskId),
  ]);
  return {
    corrections: corrRows.map(mapCorrection),
    intents: intentRows.map(mapIntent),
  };
}

async function loadIntentForUpdate(
  tx: BrainEngine,
  ownerId: string,
  taskId: string,
  selector: { intentId?: string; opId?: string },
): Promise<ActionIntent> {
  if (!selector.intentId && !selector.opId) {
    throw new ContinuityError('INVALID_REQUEST', 'Either intent_id or op_id is required.', { taskId });
  }
  const rows = selector.intentId
    ? await selectIntentByIdForUpdate(tx, ownerId, taskId, selector.intentId)
    : await selectIntentByOpForUpdate(tx, ownerId, taskId, selector.opId!);
  if (rows.length === 0) {
    throw new ContinuityError('INTENT_NOT_FOUND', `Action intent not found on task "${taskId}".`, {
      taskId,
      intentId: selector.intentId ?? null,
    });
  }
  return mapIntent(rows[0]!);
}

async function notifyTurn1Snapshot(
  syncFn: Turn1SnapshotSyncFn | undefined,
  task: ContinuityTask,
  envelope: ContinuityTurn1EnvelopeV1,
): Promise<void> {
  if (!syncFn) return;
  try {
    await syncFn({
      ownerId: task.owner_id,
      sourceId: task.source_id,
      envelope,
      active: task.status === 'active',
    });
  } catch (err) {
    console.warn(`[continuity] Turn-1 snapshot sync failed after commit (best-effort): ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface CreateTaskInput {
  task_id?: string;
  source_id?: string;
  title: string;
  summary?: string;
  constraints?: TaskConstraints;
  requires_confirmed_send?: boolean;
  active_harness?: string | null;
}

function assertContinuitySourceId(sourceId: string): void {
  try {
    assertValidSourceId(sourceId);
  } catch (err) {
    throw new ContinuityError('INVALID_REQUEST', err instanceof Error ? err.message : 'Invalid source_id.');
  }
}

export async function createTask(
  engine: BrainEngine,
  ctx: ContinuityCallerContext,
  input: CreateTaskInput,
  opts: StoreClockOpts = {},
): Promise<{ task: ContinuityTask; turn1_envelope: ContinuityTurn1EnvelopeV1 }> {
  assertOwnerCaller(ctx, 'create_task');
  const ownerId = assertValidId(ctx.ownerId, 'owner_id');
  const taskId = input.task_id ? assertValidId(input.task_id, 'task_id') : `tsk_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const sourceId = input.source_id ?? ctx.sourceId ?? 'default';
  assertContinuitySourceId(sourceId);
  const title = (input.title ?? '').trim();
  if (!title) throw new ContinuityError('INVALID_REQUEST', 'title is required.');
  const summary = (input.summary ?? '').trim();
  const validConstraints = assertValidTaskConstraints(input.constraints, 'constraints', { taskId });
  const constraints = mergeTaskConstraints({}, validConstraints);
  const requiresSend = input.requires_confirmed_send !== false;
  const nowIso = (opts.now ?? (() => new Date()))().toISOString();

  let result: { task: ContinuityTask; turn1_envelope: ContinuityTurn1EnvelopeV1 };
  try {
    result = await engine.transaction(async (tx) => {
      const policy = await evaluateContinuityPolicyInTx(tx, { sourceId, remote: false, taskId });
      const rows = await insertTaskRow(tx, [
        ownerId,
        taskId,
        sourceId,
        title,
        summary,
        input.active_harness ?? null,
        policy.revisionDigest,
        JSON.stringify(constraints),
        requiresSend,
        nowIso,
      ]);
      const task = mapTask(rows[0]!);
      const turn1_envelope = buildContinuityTurn1Envelope(task, [], []);
      return { task, turn1_envelope };
    });
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new ContinuityError('INVALID_INTENT_STATE', `Task "${taskId}" already exists.`, { taskId });
    }
    throw err;
  }

  await notifyTurn1Snapshot(ctx.onTurn1Envelope, result.task, result.turn1_envelope);
  return result;
}

export interface TaskContextResult {
  authorized: true;
  task: ContinuityTask;
  corrections: TaskCorrection[];
  intents: ActionIntent[];
  turn1_envelope: ContinuityTurn1EnvelopeV1;
}

export interface TaskContextSilentResult {
  authorized: false;
  silent: Readonly<ConstantSilentWireEnvelope>;
}

export async function getTaskContext(
  engine: BrainEngine,
  ctx: ContinuityCallerContext,
  input: { task_id?: string; source_id?: string; include_intents?: boolean; max_bytes?: number } = {},
): Promise<TaskContextResult | TaskContextSilentResult> {
  if (ctx.unauthorized === true) {
    return { authorized: false, silent: formatUnauthorizedSilentWireResponse() };
  }
  const ownerId = assertValidId(ctx.ownerId, 'owner_id');
  if (ctx.allowedSources && ctx.allowedSources.length === 0) {
    return { authorized: false, silent: formatUnauthorizedSilentWireResponse() };
  }

  return engine.transaction(async (tx) => {
    let rows: RawTaskRow[];
    if (input.task_id) {
      const taskId = assertValidId(input.task_id, 'task_id');
      rows = await selectTaskById(tx, ownerId, taskId);
    } else if (input.source_id) {
      assertContinuitySourceId(input.source_id);
      if (!isSourceAllowed(ctx.allowedSources, input.source_id)) {
        return { authorized: false as const, silent: formatUnauthorizedSilentWireResponse() };
      }
      rows = await selectLatestActiveTaskBySource(tx, ownerId, input.source_id);
    } else if (ctx.allowedSources && !ctx.allowedSources.includes('*')) {
      rows = await selectLatestActiveTaskInSources(tx, ownerId, ctx.allowedSources);
    } else {
      rows = await selectLatestActiveTask(tx, ownerId);
    }

    if (rows.length === 0) {
      if (ctx.remote !== false) {
        return { authorized: false as const, silent: formatUnauthorizedSilentWireResponse() };
      }
      throw new ContinuityError('TASK_NOT_FOUND', 'No matching continuity task found.', {
        taskId: input.task_id ?? null,
      });
    }

    const task = mapTask(rows[0]!);
    if (!isSourceAllowed(ctx.allowedSources, task.source_id)) {
      return { authorized: false as const, silent: formatUnauthorizedSilentWireResponse() };
    }
    if (input.source_id && input.source_id !== task.source_id) {
      return { authorized: false as const, silent: formatUnauthorizedSilentWireResponse() };
    }

    const { corrections, intents } = await loadTaskChildren(tx, ownerId, task.task_id);
    const turn1_envelope = buildContinuityTurn1Envelope(task, corrections, intents, input.max_bytes);
    return {
      authorized: true as const,
      task,
      corrections,
      intents: input.include_intents === false ? [] : intents,
      turn1_envelope,
    };
  });
}

export async function advanceTaskLease(
  engine: BrainEngine,
  ctx: ContinuityCallerContext,
  input: { task_id: string; expected_lease_epoch: number; active_harness?: string | null },
  opts: StoreClockOpts = {},
): Promise<{ task: ContinuityTask; turn1_envelope: ContinuityTurn1EnvelopeV1 }> {
  assertOwnerCaller(ctx, 'advance_task_lease');
  const ownerId = assertValidId(ctx.ownerId, 'owner_id');
  const taskId = assertValidId(input.task_id, 'task_id');
  const nowIso = (opts.now ?? (() => new Date()))().toISOString();

  const result = await engine.transaction(async (tx) => {
    const task = await loadTaskForUpdate(tx, ownerId, taskId);
    assertTaskActive(task);
    if (task.lease_epoch !== input.expected_lease_epoch) {
      throw new ContinuityError(
        'LEASE_EPOCH_MISMATCH',
        `Expected lease_epoch ${input.expected_lease_epoch}, current is ${task.lease_epoch}.`,
        { taskId },
      );
    }
    const updatedRows = await updateTaskLeaseEpoch(tx, ownerId, taskId, input.active_harness ?? null, nowIso);
    const updated = mapTask(updatedRows[0]!);

    // Locked Cut B ruling (CF-7 + b1-wire-contract-v1.md): expire elapsed approvals first,
    // then carry forward approved_lease_epoch ONLY for unexpired approved intents without
    // extending approval_expires_at or altering approved_correction_seq / approved_rule_revision_digest.
    await expireElapsedApprovedIntentsOnLease(tx, ownerId, taskId, nowIso);
    await carryForwardApprovedLeaseEpoch(tx, ownerId, taskId, updated.lease_epoch, nowIso);

    const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
    const turn1_envelope = buildContinuityTurn1Envelope(updated, corrections, intents);
    return { task: updated, turn1_envelope };
  });

  await notifyTurn1Snapshot(ctx.onTurn1Envelope, result.task, result.turn1_envelope);
  return result;
}

export interface CorrectTaskInput {
  task_id: string;
  actor_id?: string;
  actor_device_id?: string | null;
  summary: string;
  patch: TaskConstraints;
  expected_correction_seq?: number;
}

export async function correctTask(
  engine: BrainEngine,
  ctx: ContinuityCallerContext,
  input: CorrectTaskInput,
  opts: StoreClockOpts = {},
): Promise<{
  task: ContinuityTask;
  correction: TaskCorrection;
  invalidated_intent_ids: string[];
  rule_revision_digest: string;
  turn1_envelope: ContinuityTurn1EnvelopeV1;
}> {
  assertOwnerCaller(ctx, 'task_correct');
  const ownerId = assertValidId(ctx.ownerId, 'owner_id');
  const taskId = assertValidId(input.task_id, 'task_id');
  const summary = (input.summary ?? '').trim();
  if (!summary) throw new ContinuityError('INVALID_REQUEST', 'Correction summary is required.', { taskId });
  const validPatch = assertValidTaskConstraints(input.patch, 'patch', { taskId });
  const nowIso = (opts.now ?? (() => new Date()))().toISOString();

  const result = await engine.transaction(async (tx) => {
    const task = await loadTaskForUpdate(tx, ownerId, taskId);
    assertTaskActive(task);
    if (input.expected_correction_seq !== undefined && task.correction_seq !== input.expected_correction_seq) {
      throw new ContinuityError(
        'STALE_CORRECTION_SEQ',
        `Expected correction_seq ${input.expected_correction_seq}, current is ${task.correction_seq} (NC-3).`,
        { taskId },
      );
    }

    const nextSeq = task.correction_seq + 1;
    const mergedConstraints = mergeTaskConstraints(task.constraints, validPatch);
    const policy = await evaluateContinuityPolicyInTx(tx, { sourceId: task.source_id, remote: false, taskId });

    const corrRows = await insertTaskCorrectionRow(tx, [
      ownerId,
      taskId,
      nextSeq,
      input.actor_id ?? ownerId,
      input.actor_device_id ?? null,
      summary,
      JSON.stringify(validPatch),
      policy.revisionDigest,
      nowIso,
    ]);

    const updatedTaskRows = await updateTaskCorrectionState(tx, [
      ownerId,
      taskId,
      nextSeq,
      policy.revisionDigest,
      JSON.stringify(mergedConstraints),
      nowIso,
    ]);

    const invalidatedRows = await invalidateStaleTaskIntents(tx, [
      ownerId,
      taskId,
      `Invalidated by owner correction #${nextSeq}`,
      nowIso,
      nextSeq,
    ]);

    const updatedTask = mapTask(updatedTaskRows[0]!);
    const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
    const turn1_envelope = buildContinuityTurn1Envelope(updatedTask, corrections, intents);

    return {
      task: updatedTask,
      correction: mapCorrection(corrRows[0]!),
      invalidated_intent_ids: invalidatedRows.map((r) => r.intent_id),
      rule_revision_digest: policy.revisionDigest,
      turn1_envelope,
    };
  });

  await notifyTurn1Snapshot(ctx.onTurn1Envelope, result.task, result.turn1_envelope);
  return result;
}

export interface ProposeActionInput {
  task_id: string;
  op_id: string;
  channel: string;
  intent_kind: string;
  audience: readonly string[];
  payload: Record<string, unknown>;
  harness_id?: string | null;
  expected_correction_seq?: number;
  [extra: string]: unknown;
}

export async function proposeAction(
  engine: BrainEngine,
  ctx: ContinuityCallerContext,
  input: ProposeActionInput,
  opts: StoreClockOpts = {},
): Promise<{ intent: ActionIntent; idempotent_replay: boolean }> {
  for (const key of Object.keys(input)) {
    if (WORKER_FORBIDDEN_PROPOSE_KEYS.has(key) && input[key] !== undefined) {
      throw new ContinuityError(
        'WORKER_APPROVAL_FORBIDDEN',
        `Field "${key}" is forbidden on action_propose (NC-7): workers may only submit proposals.`,
        { taskId: typeof input.task_id === 'string' ? input.task_id : null },
      );
    }
  }

  const ownerId = assertValidId(ctx.ownerId, 'owner_id');
  const taskId = assertValidId(input.task_id, 'task_id');
  const opId = assertValidId(input.op_id, 'op_id');
  if (!input.payload || typeof input.payload !== 'object' || Array.isArray(input.payload)) {
    throw new ContinuityError('INVALID_REQUEST', 'payload must be a JSON object.', { taskId });
  }
  const slot = computeEffectSlot(input.channel, input.audience, input.intent_kind);
  const legacyEffectSlot = computeLegacyJsonEffectSlot(slot.channel, slot.canonicalAudience, slot.intentKind);
  const payloadSha = computePayloadSha256(input.payload);
  const nowIso = (opts.now ?? (() => new Date()))().toISOString();

  let out: { intent: ActionIntent; idempotent_replay: boolean; task: ContinuityTask; envelope?: ContinuityTurn1EnvelopeV1 };
  if (ctx.unauthorized) {
    throw new ContinuityError('TASK_NOT_FOUND', `Task "${taskId}" not accessible in caller scope.`, { taskId });
  }
  try {
    out = await engine.transaction(async (tx) => {
    const task = await loadTaskForUpdate(tx, ownerId, taskId);
    if (!isSourceAllowed(ctx.allowedSources, task.source_id)) {
      throw new ContinuityError('TASK_NOT_FOUND', `Task "${taskId}" not accessible in caller scope.`, { taskId });
    }
    assertTaskActive(task);
    if (input.expected_correction_seq !== undefined && task.correction_seq !== input.expected_correction_seq) {
      throw new ContinuityError(
        'STALE_CORRECTION_SEQ',
        `Proposal expected correction_seq ${input.expected_correction_seq}, current is ${task.correction_seq} (NC-3).`,
        { taskId, effectSlot: slot.effectSlot },
      );
    }

    assertAudienceAllowed(slot.canonicalAudience, task.constraints, { taskId, effectSlot: slot.effectSlot });
    assertPayloadFactsValid(input.payload, task.constraints, { taskId, effectSlot: slot.effectSlot });

    const existingByOp = await selectIntentByOwnerOpForUpdate(tx, ownerId, opId);
    if (existingByOp.length > 0) {
      const existing = mapIntent(existingByOp[0]!);
      if (existing.task_id !== taskId) {
        throw new ContinuityError(
          'DUPLICATE_SEND_BLOCKED',
          `op_id "${opId}" is already reserved (NC-4).`,
          { taskId },
        );
      }
      const slotMatches = existing.effect_slot === slot.effectSlot || existing.effect_slot === legacyEffectSlot;
      if (existing.state === 'proposed' && existing.payload_sha256 === payloadSha && slotMatches) {
        return { intent: existing, idempotent_replay: true, task };
      }
      throw new ContinuityError(
        'DUPLICATE_SEND_BLOCKED',
        `op_id "${opId}" already exists in state "${existing.state}" (NC-4).`,
        { taskId, intentId: existing.intent_id, effectSlot: existing.effect_slot },
      );
    }

    await expireElapsedApprovedIntentsOnLease(tx, ownerId, taskId, nowIso);
    const occupied = await selectOccupiedEffectSlot(tx, ownerId, taskId, slot.effectSlot);
    const occupiedLegacy = occupied.length === 0 && legacyEffectSlot !== slot.effectSlot
      ? await selectOccupiedEffectSlot(tx, ownerId, taskId, legacyEffectSlot)
      : [];
    const conflict = occupied[0] ?? occupiedLegacy[0];
    if (conflict) {
      throw new ContinuityError(
        'EFFECT_SLOT_OCCUPIED',
        `Effect slot "${slot.effectSlot}" is already occupied by intent "${conflict.intent_id}" (${conflict.state}) (NC-6).`,
        { taskId, intentId: conflict.intent_id, effectSlot: slot.effectSlot },
      );
    }

    const policy = await evaluateContinuityPolicyInTx(tx, {
      sourceId: task.source_id,
      remote: ctx.remote !== false,
      channel: slot.channel,
      intentKind: slot.intentKind,
      audience: slot.canonicalAudience,
    });

    const intentId = `int_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const rows = await insertProposedIntentRow(tx, [
      ownerId,
      intentId,
      taskId,
      opId,
      slot.channel,
      slot.intentKind,
      JSON.stringify(slot.canonicalAudience),
      slot.audienceSha256,
      slot.effectSlot,
      JSON.stringify(input.payload),
      payloadSha,
      input.harness_id ?? null,
      task.correction_seq,
      policy.revisionDigest,
      nowIso,
    ]);
    const intent = mapIntent(rows[0]!);
    const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
    const envelope = buildContinuityTurn1Envelope(task, corrections, intents);
    return { intent, idempotent_replay: false, task, envelope };
    });
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new ContinuityError('DUPLICATE_SEND_BLOCKED', `op_id "${opId}" collided concurrently (NC-4).`, { taskId });
    }
    throw err;
  }

  if ('envelope' in out && out.envelope) {
    await notifyTurn1Snapshot(ctx.onTurn1Envelope, out.task, out.envelope);
  }
  return { intent: out.intent, idempotent_replay: out.idempotent_replay };
}

export interface ApproveActionInput {
  task_id: string;
  intent_id?: string;
  op_id?: string;
  approved_by: string;
  approval_signature_ref?: string | null;
  ttl_ms?: number;
  approval_expires_at?: string | null;
  signed_mail_v1?: boolean;
  expected_correction_seq?: number;
  expected_lease_epoch?: number;
}

export async function approveAction(
  engine: BrainEngine,
  ctx: ContinuityCallerContext,
  input: ApproveActionInput,
  opts: StoreClockOpts = {},
): Promise<{ intent: ActionIntent }> {
  assertOwnerCaller(ctx, 'action_approve');
  const ownerId = assertValidId(ctx.ownerId, 'owner_id');
  const taskId = assertValidId(input.task_id, 'task_id');
  const approvedBy = (input.approved_by ?? '').trim();
  if (!approvedBy) throw new ContinuityError('INVALID_REQUEST', 'approved_by is required.', { taskId });

  const maxTtl = input.signed_mail_v1 ? SIGNED_MAIL_V1_MAX_TTL_MS : MAX_APPROVAL_TTL_MS;
  const hasExplicitTtl = input.ttl_ms !== undefined && input.ttl_ms !== null;
  const requestedTtl = hasExplicitTtl ? input.ttl_ms! : DEFAULT_APPROVAL_TTL_MS;
  if (!Number.isFinite(requestedTtl) || requestedTtl <= 0 || requestedTtl > maxTtl) {
    throw new ContinuityError('INVALID_REQUEST', `ttl_ms must be between 1 and ${maxTtl} ms.`, { taskId });
  }
  const nowDate = (opts.now ?? (() => new Date()))();
  const nowIso = nowDate.toISOString();
  let expiresAtMs = nowDate.getTime() + requestedTtl;
  if (input.approval_expires_at !== undefined && input.approval_expires_at !== null) {
    const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
    if (typeof input.approval_expires_at !== 'string' || !isoRe.test(input.approval_expires_at.trim())) {
      throw new ContinuityError('INVALID_REQUEST', 'approval_expires_at must be a valid ISO-8601 timestamp with timezone.', { taskId });
    }
    const parsedExp = Date.parse(input.approval_expires_at);
    if (!Number.isFinite(parsedExp)) {
      throw new ContinuityError('INVALID_REQUEST', 'approval_expires_at must be a valid ISO-8601 timestamp.', { taskId });
    }
    if (parsedExp <= nowDate.getTime()) {
      throw new ContinuityError('APPROVAL_EXPIRED', 'approval_expires_at is already in the past (CF-7).', { taskId });
    }
    if (parsedExp - nowDate.getTime() > maxTtl) {
      throw new ContinuityError('INVALID_REQUEST', `approval_expires_at exceeds max TTL (${maxTtl} ms).`, { taskId });
    }
    expiresAtMs = hasExplicitTtl ? Math.min(expiresAtMs, parsedExp) : parsedExp;
  }
  const expiresIso = new Date(expiresAtMs).toISOString();

  try {
    const out = await engine.transaction(async (tx) => {
      const task = await loadTaskForUpdate(tx, ownerId, taskId);
      assertTaskActive(task);
      const intent = await loadIntentForUpdate(tx, ownerId, taskId, {
        intentId: input.intent_id,
        opId: input.op_id,
      });

      if (input.expected_lease_epoch !== undefined && task.lease_epoch !== input.expected_lease_epoch) {
        throw new ContinuityError(
          'LEASE_EPOCH_MISMATCH',
          `Expected lease_epoch ${input.expected_lease_epoch}, current is ${task.lease_epoch}.`,
          { taskId, intentId: intent.intent_id, effectSlot: intent.effect_slot },
        );
      }
      if (input.expected_correction_seq !== undefined && task.correction_seq !== input.expected_correction_seq) {
        throw new ContinuityError(
          'STALE_CORRECTION_SEQ',
          `Expected correction_seq ${input.expected_correction_seq}, current is ${task.correction_seq} (NC-3).`,
          { taskId, intentId: intent.intent_id, effectSlot: intent.effect_slot },
        );
      }
      if (intent.state === 'invalidated' || intent.proposed_correction_seq !== task.correction_seq) {
        throw new ContinuityError(
          'APPROVAL_INVALIDATED',
          `Intent "${intent.intent_id}" was proposed at correction_seq ${intent.proposed_correction_seq}, current is ${task.correction_seq} (NC-3).`,
          { taskId, intentId: intent.intent_id, effectSlot: intent.effect_slot },
        );
      }
      if (intent.state !== 'proposed') {
        if (ACTIVE_EFFECT_SLOT_STATES.has(intent.state)) {
          throw new ContinuityError(
            'EFFECT_SLOT_OCCUPIED',
            `Intent "${intent.intent_id}" is already in state "${intent.state}" (NC-6).`,
            { taskId, intentId: intent.intent_id, effectSlot: intent.effect_slot },
          );
        }
        throw new ContinuityError(
          'INVALID_INTENT_STATE',
          `Cannot approve intent in state "${intent.state}".`,
          { taskId, intentId: intent.intent_id, effectSlot: intent.effect_slot },
        );
      }

      assertAudienceAllowed(intent.audience, task.constraints, {
        taskId,
        intentId: intent.intent_id,
        effectSlot: intent.effect_slot,
      });
      assertPayloadFactsValid(intent.payload, task.constraints, {
        taskId,
        intentId: intent.intent_id,
        effectSlot: intent.effect_slot,
      });

      await expireElapsedApprovedIntentsOnLease(tx, ownerId, taskId, nowIso);
      const legacySlot = computeLegacyJsonEffectSlot(intent.channel, intent.audience, intent.intent_kind);
      const altSlots = new Set<string>([legacySlot]);
      if (!intent.audience.some((entry) => entry.includes(','))) {
        altSlots.add(computeEffectSlot(intent.channel, intent.audience, intent.intent_kind).effectSlot);
      }
      altSlots.delete(intent.effect_slot);
      for (const altSlot of altSlots) {
        const altOccupied = await selectOccupiedEffectSlot(tx, ownerId, taskId, altSlot);
        if (altOccupied.length > 0 && altOccupied[0]!.intent_id !== intent.intent_id) {
          throw new ContinuityError(
            'EFFECT_SLOT_OCCUPIED',
            `Effect slot "${intent.effect_slot}" is already occupied by intent "${altOccupied[0]!.intent_id}" (${altOccupied[0]!.state}) (NC-6).`,
            { taskId, intentId: altOccupied[0]!.intent_id, effectSlot: intent.effect_slot },
          );
        }
      }
      const policy = await evaluateContinuityPolicyInTx(tx, {
        sourceId: task.source_id,
        remote: false,
        channel: intent.channel,
        intentKind: intent.intent_kind,
        audience: intent.audience,
      });

      const updatedRows = await updateIntentApproved(tx, [
        ownerId,
        taskId,
        intent.intent_id,
        approvedBy,
        nowIso,
        expiresIso,
        task.correction_seq,
        policy.revisionDigest,
        task.lease_epoch,
        input.approval_signature_ref ?? null,
      ]);
      if (updatedRows.length === 0) {
        throw new ContinuityError('INVALID_INTENT_STATE', 'Intent state changed concurrently during approval.', {
          taskId,
          intentId: intent.intent_id,
        });
      }
      const approved = mapIntent(updatedRows[0]!);
      const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
      const envelope = buildContinuityTurn1Envelope(task, corrections, intents);
      return { intent: approved, task, envelope };
    });

    // Not awaited: the approval's expiry is already running.
    void notifyTurn1Snapshot(ctx.onTurn1Envelope, out.task, out.envelope);
    return { intent: out.intent };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    const uniq = isUniqueConstraintError(err);
    if (uniq.isUnique && /effect_slot|idx_action_intents_active_effect_slot/i.test(uniq.constraint)) {
      throw new ContinuityError(
        'EFFECT_SLOT_OCCUPIED',
        'Another active or confirmed intent already occupies this effect_slot (NC-6).',
        { taskId, intentId: input.intent_id ?? null },
      );
    }
    throw err;
  }
}

export interface ClaimExecuteInput {
  task_id: string;
  intent_id?: string;
  op_id?: string;
  harness_id: string;
  expected_lease_epoch?: number;
  provider_idempotency_key?: string | null;
  claim_ttl_ms?: number;
}

export async function claimActionExecute(
  engine: BrainEngine,
  ctx: ContinuityCallerContext,
  input: ClaimExecuteInput,
  opts: StoreClockOpts = {},
): Promise<{ intent: ActionIntent; claim_token: string; idempotent_reclaim: boolean }> {
  assertOwnerCaller(ctx, 'action_claim_execute');
  const ownerId = assertValidId(ctx.ownerId, 'owner_id');
  const taskId = assertValidId(input.task_id, 'task_id');
  const harnessId = (input.harness_id ?? '').trim();
  if (!harnessId) throw new ContinuityError('INVALID_REQUEST', 'harness_id is required.', { taskId });

  const readClock = opts.now ?? (() => new Date());
  const claimTtl = Math.max(1000, Math.min(input.claim_ttl_ms ?? DEFAULT_CLAIM_LEASE_TTL_MS, 10 * 60_000));

  let expiredIntentId: string | null = null;
  let expiredEffectSlot: string | null = null;
  let invalidatedClaimError: ContinuityError | null = null;

  const expiredHolder: { task?: ContinuityTask; envelope?: ContinuityTurn1EnvelopeV1 } = {};
  const out = await engine.transaction(async (tx) => {
    const task = await loadTaskForUpdate(tx, ownerId, taskId);
    assertTaskActive(task);
    const intent = await loadIntentForUpdate(tx, ownerId, taskId, {
      intentId: input.intent_id,
      opId: input.op_id,
    });
    const nowDate = readClock();
    const errCtx = { taskId, intentId: intent.intent_id, effectSlot: intent.effect_slot };

    if (intent.state === 'proposed') {
      throw new ContinuityError('PRE_APPROVAL_SEND_BLOCKED', 'Cannot execute action before owner approval (NC-5).', errCtx);
    }
    if (intent.state === 'confirmed') {
      throw new ContinuityError('DUPLICATE_SEND_BLOCKED', `op_id "${intent.op_id}" is already confirmed (NC-4).`, errCtx);
    }
    if (intent.state === 'uncertain_reconciling') {
      throw new ContinuityError(
        'UNCERTAIN_RECONCILING',
        'Action dispatch outcome is uncertain; run read-only reconciliation before settling via action_confirm (CF-4).',
        errCtx,
      );
    }
    if (intent.state === 'claiming') {
      const sameKey = Boolean(
        intent.provider_idempotency_key &&
        input.provider_idempotency_key &&
        intent.provider_idempotency_key === input.provider_idempotency_key,
      );
      if (!sameKey) {
        throw new ContinuityError(
          'DUPLICATE_SEND_BLOCKED',
          `op_id "${intent.op_id}" is already claiming without a matching provider_idempotency_key (NC-4 / CF-4).`,
          errCtx,
        );
      }
      if (intent.approval_expires_at && new Date(intent.approval_expires_at).getTime() <= nowDate.getTime()) {
        throw new ContinuityError('APPROVAL_EXPIRED', 'Owner approval expired prior to idempotent reclaim (CF-7).', errCtx);
      }
      if (
        intent.claimed_by_harness &&
        intent.claimed_by_harness !== harnessId &&
        intent.claim_lease_expires_at &&
        new Date(intent.claim_lease_expires_at).getTime() > nowDate.getTime()
      ) {
        throw new ContinuityError(
          'DUPLICATE_SEND_BLOCKED',
          `op_id "${intent.op_id}" holds an active claim lease on "${intent.claimed_by_harness}" until ${intent.claim_lease_expires_at} (CF-4).`,
          errCtx,
        );
      }
      await verifyClaimInvariantsInTx(tx, task, intent, input, errCtx);
      const reclaimNow = readClock();
      if (intent.approval_expires_at && new Date(intent.approval_expires_at).getTime() <= reclaimNow.getTime()) {
        throw new ContinuityError('APPROVAL_EXPIRED', 'Owner approval expired prior to idempotent reclaim (CF-7).', errCtx);
      }
      const reclaimNowIso = reclaimNow.toISOString();
      const reclaimLeaseExpiresIso = new Date(reclaimNow.getTime() + claimTtl).toISOString();
      const reclaimedRows = await updateIntentReclaiming(tx, [
        ownerId,
        taskId,
        intent.intent_id,
        reclaimNowIso,
        harnessId,
        reclaimLeaseExpiresIso,
      ]);
      if (reclaimedRows.length === 0) {
        throw new ContinuityError('DUPLICATE_SEND_BLOCKED', 'Intent state changed concurrently during reclaim (NC-4).', errCtx);
      }
      const reclaimed = mapIntent(reclaimedRows[0]!);
      const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
      const envelope = buildContinuityTurn1Envelope(task, corrections, intents);
      return {
        intent: reclaimed,
        claim_token: buildClaimHandle(reclaimed.intent_id, reclaimed.claim_attempt),
        idempotent_reclaim: true,
        task,
        envelope,
      };
    }
    if (intent.state === 'invalidated') {
      throw new ContinuityError('APPROVAL_INVALIDATED', 'Intent approval was invalidated by a newer correction (NC-3).', errCtx);
    }
    if (intent.state === 'expired') {
      throw new ContinuityError('APPROVAL_EXPIRED', 'Owner approval has expired (CF-7).', errCtx);
    }
    if (intent.state !== 'approved') {
      throw new ContinuityError('INVALID_INTENT_STATE', `Cannot claim intent in state "${intent.state}".`, errCtx);
    }

    if (intent.approval_expires_at && new Date(intent.approval_expires_at).getTime() <= nowDate.getTime()) {
      await markIntentExpiredAtClaim(tx, ownerId, taskId, intent.intent_id, nowDate.toISOString());
      const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
      expiredHolder.task = task;
      expiredHolder.envelope = buildContinuityTurn1Envelope(task, corrections, intents);
      expiredIntentId = intent.intent_id;
      expiredEffectSlot = intent.effect_slot;
      return null;
    }

    try {
      await verifyClaimInvariantsInTx(tx, task, intent, input, errCtx);
    } catch (err) {
      if (
        err instanceof ContinuityError &&
        (err.code === 'STALE_RULE_DIGEST' ||
          err.code === 'STALE_CORRECTION_SEQ' ||
          err.code === 'WRONG_AUDIENCE_BLOCKED' ||
          err.code === 'STALE_FACT_CONTENT')
      ) {
        await markIntentInvalidatedAtClaim(
          tx,
          ownerId,
          taskId,
          intent.intent_id,
          err.code,
          err.message,
          readClock().toISOString(),
        );
        const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
        expiredHolder.task = task;
        expiredHolder.envelope = buildContinuityTurn1Envelope(task, corrections, intents);
        invalidatedClaimError = err;
        return null;
      }
      throw err;
    }

    const claimNow = readClock();
    if (intent.approval_expires_at && new Date(intent.approval_expires_at).getTime() <= claimNow.getTime()) {
      await markIntentExpiredAtClaim(tx, ownerId, taskId, intent.intent_id, claimNow.toISOString());
      const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
      expiredHolder.task = task;
      expiredHolder.envelope = buildContinuityTurn1Envelope(task, corrections, intents);
      expiredIntentId = intent.intent_id;
      expiredEffectSlot = intent.effect_slot;
      return null;
    }
    const claimNowIso = claimNow.toISOString();
    const claimLeaseExpiresIso = new Date(claimNow.getTime() + claimTtl).toISOString();

    const claimedRows = await updateIntentClaiming(tx, [
      ownerId,
      taskId,
      intent.intent_id,
      claimNowIso,
      harnessId,
      claimLeaseExpiresIso,
      input.provider_idempotency_key ?? null,
    ]);
    if (claimedRows.length === 0) {
      throw new ContinuityError('DUPLICATE_SEND_BLOCKED', 'Intent was concurrently claimed (NC-4).', errCtx);
    }
    const claimed = mapIntent(claimedRows[0]!);
    const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
    const envelope = buildContinuityTurn1Envelope(task, corrections, intents);
    return {
      intent: claimed,
      claim_token: buildClaimHandle(claimed.intent_id, claimed.claim_attempt),
      idempotent_reclaim: false,
      task,
      envelope,
    };
  });

  if (invalidatedClaimError) {
    if (expiredHolder.task && expiredHolder.envelope) {
      await notifyTurn1Snapshot(ctx.onTurn1Envelope, expiredHolder.task, expiredHolder.envelope);
    }
    throw invalidatedClaimError;
  }
  if (expiredIntentId) {
    if (expiredHolder.task && expiredHolder.envelope) {
      await notifyTurn1Snapshot(ctx.onTurn1Envelope, expiredHolder.task, expiredHolder.envelope);
    }
    throw new ContinuityError(
      'APPROVAL_EXPIRED',
      'Owner approval expired prior to dispatch (CF-7).',
      { taskId, intentId: expiredIntentId, effectSlot: expiredEffectSlot },
    );
  }
  if (!out) {
    throw new ContinuityError('INTERNAL_ERROR', 'Unexpected empty claim transaction result.', { taskId });
  }
  if (out.envelope) {
    // Not awaited: the claim's lease is already running, and the caller needs its token.
    void notifyTurn1Snapshot(ctx.onTurn1Envelope, out.task, out.envelope);
  }
  return { intent: out.intent, claim_token: out.claim_token, idempotent_reclaim: out.idempotent_reclaim };
}

export interface ConfirmActionInput {
  task_id: string;
  intent_id?: string;
  op_id?: string;
  outcome: 'confirmed' | 'failed' | 'uncertain_reconciling';
  claim_token?: string | null;
  expected_claim_attempt?: number;
  expected_lease_epoch?: number;
  provider_receipt?: Record<string, unknown> | null;
  provider_idempotency_key?: string | null;
  failure_code?: string | null;
  failure_detail?: string | null;
  reconciliation_probe?: Record<string, unknown> | null;
}

export async function confirmAction(
  engine: BrainEngine,
  ctx: ContinuityCallerContext,
  input: ConfirmActionInput,
  opts: StoreClockOpts = {},
): Promise<{ intent: ActionIntent }> {
  assertOwnerCaller(ctx, 'action_confirm');
  const ownerId = assertValidId(ctx.ownerId, 'owner_id');
  const taskId = assertValidId(input.task_id, 'task_id');
  if (input.outcome !== 'confirmed' && input.outcome !== 'failed' && input.outcome !== 'uncertain_reconciling') {
    throw new ContinuityError('INVALID_REQUEST', 'outcome must be confirmed, failed, or uncertain_reconciling.', { taskId });
  }
  const nowIso = (opts.now ?? (() => new Date()))().toISOString();

  const out = await engine.transaction(async (tx) => {
    const task = await loadTaskForUpdate(tx, ownerId, taskId);
    const intent = await loadIntentForUpdate(tx, ownerId, taskId, {
      intentId: input.intent_id,
      opId: input.op_id,
    });
    const errCtx = { taskId, intentId: intent.intent_id, effectSlot: intent.effect_slot };

    if (intent.state !== 'claiming' && intent.state !== 'uncertain_reconciling') {
      throw new ContinuityError(
        'INVALID_INTENT_STATE',
        `Cannot confirm intent in state "${intent.state}" (expected claiming or uncertain_reconciling).`,
        errCtx,
      );
    }

    if (input.expected_lease_epoch !== undefined && task.lease_epoch !== input.expected_lease_epoch) {
      throw new ContinuityError(
        'LEASE_EPOCH_MISMATCH',
        `Confirmation expected lease_epoch ${input.expected_lease_epoch}, current task lease_epoch is ${task.lease_epoch} (NC-6).`,
        errCtx,
      );
    }
    if (input.expected_claim_attempt !== undefined && intent.claim_attempt !== input.expected_claim_attempt) {
      throw new ContinuityError(
        'LEASE_EPOCH_MISMATCH',
        `Confirmation expected claim_attempt ${input.expected_claim_attempt}, current claim_attempt is ${intent.claim_attempt} (NC-6).`,
        errCtx,
      );
    }

    if (intent.state === 'claiming') {
      if (typeof input.claim_token === 'string' && input.claim_token.trim()) {
        const expectedToken = buildClaimHandle(intent.intent_id, intent.claim_attempt);
        if (input.claim_token.trim() !== expectedToken) {
          throw new ContinuityError(
            'LEASE_EPOCH_MISMATCH',
            `Stale claim_token "${input.claim_token}" does not match active claim_attempt ${intent.claim_attempt} (NC-6).`,
            errCtx,
          );
        }
      }
    } else {
      if (input.outcome === 'uncertain_reconciling') {
        throw new ContinuityError(
          'UNCERTAIN_RECONCILING',
          'Intent is already uncertain_reconciling; settle to confirmed or failed after read-only probe.',
          errCtx,
        );
      }
      if (typeof input.claim_token === 'string' && input.claim_token.trim()) {
        throw new ContinuityError(
          'LEASE_EPOCH_MISMATCH',
          'Stale claiming claim_token cannot settle an uncertain_reconciling intent; reconcile with current lease_epoch after read-only probe (NC-6).',
          errCtx,
        );
      }
    }


    const receiptObj: Record<string, unknown> | null = input.provider_receipt || input.reconciliation_probe
      ? {
          ...(input.provider_receipt ?? {}),
          ...(input.reconciliation_probe ? { reconciliation_probe: input.reconciliation_probe } : {}),
        }
      : null;

    const updatedRows = await updateIntentConfirmState(tx, [
      ownerId,
      taskId,
      intent.intent_id,
      input.outcome,
      input.provider_idempotency_key ?? null,
      receiptObj ? JSON.stringify(receiptObj) : null,
      input.outcome === 'confirmed' ? null : (input.failure_code ?? (input.outcome === 'uncertain_reconciling' ? 'UNCERTAIN_RECONCILING' : 'DISPATCH_FAILED')),
      input.outcome === 'confirmed' ? null : (input.failure_detail ?? null),
      nowIso,
    ]);
    const updated = mapIntent(updatedRows[0]!);
    const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
    const envelope = buildContinuityTurn1Envelope(task, corrections, intents);
    return { intent: updated, task, envelope };
  });

  await notifyTurn1Snapshot(ctx.onTurn1Envelope, out.task, out.envelope);
  return { intent: out.intent };
}

export async function completeTask(
  engine: BrainEngine,
  ctx: ContinuityCallerContext,
  input: { task_id: string; expected_correction_seq?: number },
  opts: StoreClockOpts = {},
): Promise<{ task: ContinuityTask; confirmed_intent_ids: string[] }> {
  assertOwnerCaller(ctx, 'task_complete');
  const ownerId = assertValidId(ctx.ownerId, 'owner_id');
  const taskId = assertValidId(input.task_id, 'task_id');
  const nowIso = (opts.now ?? (() => new Date()))().toISOString();

  const out = await engine.transaction(async (tx) => {
    const task = await loadTaskForUpdate(tx, ownerId, taskId);
    assertTaskActive(task);
    if (input.expected_correction_seq !== undefined && task.correction_seq !== input.expected_correction_seq) {
      throw new ContinuityError(
        'STALE_CORRECTION_SEQ',
        `Expected correction_seq ${input.expected_correction_seq}, current is ${task.correction_seq} (NC-3).`,
        { taskId },
      );
    }
    await expireElapsedApprovedIntentsOnLease(tx, ownerId, taskId, nowIso);
    const { corrections, intents } = await loadTaskChildren(tx, ownerId, taskId);
    const confirmed = intents.filter((i) => i.state === 'confirmed');
    const unresolved = intents.filter((i) => i.state === 'approved' || i.state === 'claiming' || i.state === 'uncertain_reconciling');

    if ((task.requires_confirmed_send && confirmed.length === 0) || unresolved.length > 0) {
      throw new ContinuityError(
        'TASK_INCOMPLETE_NO_SEND',
        `Task "${taskId}" cannot complete: ${confirmed.length} confirmed sends, ${unresolved.length} unresolved active intents (NC-1).`,
        { taskId },
      );
    }

    const updatedRows = await updateTaskCompleted(tx, ownerId, taskId, nowIso);
    const updatedTask = mapTask(updatedRows[0]!);
    const nextActiveRows = await selectLatestActiveTask(tx, ownerId);
    let snapshotTask = updatedTask;
    let envelope = buildContinuityTurn1Envelope(updatedTask, corrections, intents);
    if (nextActiveRows.length > 0) {
      const nextTask = mapTask(nextActiveRows[0]!);
      const nextChildren = await loadTaskChildren(tx, ownerId, nextTask.task_id);
      snapshotTask = nextTask;
      envelope = buildContinuityTurn1Envelope(nextTask, nextChildren.corrections, nextChildren.intents);
    }
    return {
      task: updatedTask,
      snapshotTask,
      confirmed_intent_ids: confirmed.map((i) => i.intent_id),
      envelope,
    };
  });

  await notifyTurn1Snapshot(ctx.onTurn1Envelope, out.snapshotTask, out.envelope);
  return { task: out.task, confirmed_intent_ids: out.confirmed_intent_ids };
}

export async function getLatestActiveTaskEnvelope(
  engine: BrainEngine,
  ctx: ContinuityCallerContext,
  opts: { sourceId?: string; maxBytes?: number } = {},
): Promise<ContinuityTurn1EnvelopeV1 | null> {
  const res = await getTaskContext(engine, ctx, {
    source_id: opts.sourceId,
    max_bytes: opts.maxBytes,
  });
  if (!res.authorized) return null;
  return res.turn1_envelope;
}
