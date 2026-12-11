/**
 * All 4 explicit route-specific transactional fences (A/B/C/D) and ACK state
 * transitions for GBrain Agent Relay v2 Worker Wire RPC (Section 5.4).
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import { randomUUID } from 'node:crypto';
import type { RelayV2Store } from './store.ts';
import { enqueueWebhookDeliveriesForEventInTx } from './webhooks.ts';
import {
  ackStartCommandAndScrubToken,
  confirmSessionCancelled,
  getActiveHandoffForSession,
  mapCommandRow,
  mapHandoffRow,
  markApprovalDelivered,
  type RelayV2CommandRecord,
  type RelayV2HandoffRecord,
} from './store-ops.ts';
import { buildHandoffRemoteRefName } from './handoff-git.ts';
import { extractAdvertisedCapabilityId, sha256Hex } from './store-rows.ts';
import type {
  RelayV2CommandKind,
  RelayV2GrantRecord,
  RelayV2SessionRecord,
  RelayV2SessionStatus,
  RelayV2TargetRecord,
} from './types.ts';

export const RELAY_V2_WORKER_LEASE_TTL_MS = 30_000;
export const RELAY_V2_COMMAND_ATTEMPT_TTL_MS = 60_000;

export const FENCE_B_ACK_KINDS: ReadonlySet<RelayV2CommandKind> = new Set([
  'start',
  'resume',
  'steer',
  'approve',
  'handoff_export',
]);
export const FENCE_C_ACK_KINDS: ReadonlySet<RelayV2CommandKind> = new Set([
  'handoff_stage',
  'handoff_activate',
  'handoff_abort',
]);
export const FENCE_D_ACK_KINDS: ReadonlySet<RelayV2CommandKind> = new Set([
  'stop',
  'reconcile',
]);

export type FenceOk<T> = { ok: true } & T;
export type FenceErr = { ok: false; status: 400 | 401 | 403 | 404 | 409; code: string; message: string };
export type FenceResult<T> = FenceOk<T> | FenceErr;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function asNonEmptyString(v: unknown, maxLen = 256): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length > 0 && t.length <= maxLen ? t : null;
}

/** Fence A: worker grant active, role='worker', bound_target_id === target_id. */
export function verifyFenceAInTx(
  store: RelayV2Store,
  grantId: string,
  targetId: string,
  nowMs: number,
): FenceResult<{ grant: RelayV2GrantRecord }> {
  const grant = store.getGrantById(grantId);
  if (!grant || grant.revoked_at !== null || !(Date.parse(grant.expires_at) > nowMs)) {
    return { ok: false, status: 401, code: 'grant_revoked', message: 'Worker grant is revoked or expired' };
  }
  if (grant.role !== 'worker') {
    return { ok: false, status: 403, code: 'worker_role_required', message: 'Worker role required' };
  }
  if (grant.bound_target_id !== targetId) {
    return { ok: false, status: 403, code: 'target_not_bound', message: 'Worker grant is not bound to target_id' };
  }
  return { ok: true, grant };
}

/** Fence A + target registration + worker_incarnation_id verification. */
export function verifyFenceAWithIncarnationInTx(
  store: RelayV2Store,
  grantId: string,
  targetId: string,
  workerIncarnationId: string,
  nowMs: number,
): FenceResult<{ grant: RelayV2GrantRecord; target: RelayV2TargetRecord }> {
  const a = verifyFenceAInTx(store, grantId, targetId, nowMs);
  if (!a.ok) return a;
  const target = store.getTarget(targetId);
  if (!target) {
    return { ok: false, status: 404, code: 'target_not_registered', message: 'Target is not registered' };
  }
  if (target.grant_id !== grantId) {
    return { ok: false, status: 403, code: 'target_grant_mismatch', message: 'Target belongs to a different worker grant' };
  }
  if (target.worker_incarnation_id !== workerIncarnationId) {
    return { ok: false, status: 409, code: 'incarnation_superseded', message: 'Worker incarnation has been replaced' };
  }
  return { ok: true, grant: a.grant, target };
}

/** Fence B: Active Lease (events, approvals, artifacts, heartbeat, and ack for start|resume|steer|approve|handoff_export). */
export function verifyFenceBInTx(
  store: RelayV2Store,
  params: {
    grantId: string;
    targetId: string;
    workerIncarnationId: string;
    sessionId: string;
    leaseEpoch: number;
    commandId?: string;
    attemptToken?: string;
    requireHandoffExport?: boolean;
    nowMs: number;
  },
): FenceResult<{
  grant: RelayV2GrantRecord;
  target: RelayV2TargetRecord;
  session: RelayV2SessionRecord;
  command?: RelayV2CommandRecord;
  handoff?: RelayV2HandoffRecord;
}> {
  const inc = verifyFenceAWithIncarnationInTx(
    store,
    params.grantId,
    params.targetId,
    params.workerIncarnationId,
    params.nowMs,
  );
  if (!inc.ok) return inc;

  const session = store.getSession(params.sessionId);
  if (!session) {
    return { ok: false, status: 404, code: 'session_not_found', message: 'Session not found' };
  }
  if (session.lease_owner_target_id !== params.targetId) {
    return { ok: false, status: 409, code: 'not_lease_owner', message: 'Target does not own this session lease' };
  }
  if (session.lease_epoch !== params.leaseEpoch) {
    return { ok: false, status: 409, code: 'epoch_mismatch', message: 'Session lease_epoch mismatch' };
  }
  if (!(Date.parse(session.lease_expires_at) >= params.nowMs)) {
    return { ok: false, status: 409, code: 'lease_expired', message: 'Session lease has expired' };
  }
  if (session.status === 'reconciling' && session.stop_requested_at === null) {
    return { ok: false, status: 409, code: 'session_reconciling', message: 'Session is reconciling; pause mutations until reconcile settles' };
  }
  if (
    session.status !== 'starting' &&
    session.status !== 'running' &&
    session.status !== 'idle' &&
    session.status !== 'handing_off'
  ) {
    return { ok: false, status: 409, code: 'status_forbidden', message: `Session status ${session.status} rejected by Fence B` };
  }
  if (session.stop_requested_at !== null) {
    return { ok: false, status: 409, code: 'stop_requested', message: 'Session stop has been requested' };
  }

  let command: RelayV2CommandRecord | undefined;
  if (params.commandId !== undefined) {
    const cmdRow = store
      .prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?')
      .get(params.commandId) as Record<string, unknown> | null;
    if (!cmdRow) {
      return { ok: false, status: 404, code: 'command_not_found', message: 'Command not found' };
    }
    command = mapCommandRow(cmdRow);
    if (command.session_id !== params.sessionId || command.target_id !== params.targetId) {
      return { ok: false, status: 409, code: 'command_binding_mismatch', message: 'Command does not match session/target' };
    }
    if (command.status !== 'leased') {
      return { ok: false, status: 409, code: 'command_not_leased', message: `Command status is ${command.status}` };
    }
    if (!params.attemptToken || !command.attempt_token || command.attempt_token !== params.attemptToken) {
      return { ok: false, status: 409, code: 'attempt_token_mismatch', message: 'Command attempt_token mismatch' };
    }
    if (!command.attempt_expires_at || !(Date.parse(command.attempt_expires_at) >= params.nowMs)) {
      return { ok: false, status: 409, code: 'attempt_expired', message: 'Command attempt lease expired' };
    }
  }

  let handoff: RelayV2HandoffRecord | undefined;
  if (params.requireHandoffExport) {
    const active = getActiveHandoffForSession(store, params.sessionId);
    if (!active || active.phase !== 'exporting' || active.from_target_id !== params.targetId) {
      return {
        ok: false,
        status: 409,
        code: 'handoff_export_fence_rejected',
        message: 'Session is not in exporting handoff phase for this source target',
      };
    }
    handoff = active;
  }

  return { ok: true, grant: inc.grant, target: inc.target, session, command, handoff };
}

/** Fence C: Destination Handoff (artifacts/read, ack & heartbeat for handoff_stage|handoff_activate|handoff_abort). */
export function verifyFenceCInTx(
  store: RelayV2Store,
  params: {
    grantId: string;
    targetId: string;
    workerIncarnationId: string;
    sessionId: string;
    leaseEpoch: number;
    commandId: string;
    attemptToken?: string;
    kind: 'handoff_stage' | 'handoff_activate' | 'handoff_abort';
    activationReceiptId?: string;
    artifactRef?: string;
    allowLateReceiptClose?: boolean;
    nowMs: number;
  },
): FenceResult<{
  grant: RelayV2GrantRecord;
  target: RelayV2TargetRecord;
  session: RelayV2SessionRecord;
  handoff: RelayV2HandoffRecord;
  command: RelayV2CommandRecord;
  lateReceiptClose: boolean;
}> {
  const inc = verifyFenceAWithIncarnationInTx(
    store,
    params.grantId,
    params.targetId,
    params.workerIncarnationId,
    params.nowMs,
  );
  if (!inc.ok) return inc;

  const session = store.getSession(params.sessionId);
  if (!session) {
    return { ok: false, status: 404, code: 'session_not_found', message: 'Session not found' };
  }

  const cmdRow = store
    .prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?')
    .get(params.commandId) as Record<string, unknown> | null;
  if (!cmdRow) {
    return { ok: false, status: 404, code: 'command_not_found', message: 'Command not found' };
  }
  const command = mapCommandRow(cmdRow);
  if (
    command.session_id !== params.sessionId ||
    command.target_id !== params.targetId ||
    command.kind !== params.kind
  ) {
    return { ok: false, status: 409, code: 'command_binding_mismatch', message: 'Command binding mismatch for Fence C' };
  }

  const handoffIdFromCmd = typeof command.payload.handoff_id === 'string' ? command.payload.handoff_id : null;
  const hoRow = (handoffIdFromCmd
    ? store
        .prepareStatement('SELECT * FROM relay_v2_handoffs WHERE handoff_id = ? AND session_id = ?')
        .get(handoffIdFromCmd, params.sessionId)
    : store
        .prepareStatement(
          'SELECT * FROM relay_v2_handoffs WHERE session_id = ? AND to_target_id = ? AND to_epoch = ? ORDER BY created_at DESC LIMIT 1',
        )
        .get(params.sessionId, params.targetId, params.leaseEpoch)) as Record<string, unknown> | null;
  if (!hoRow) {
    return { ok: false, status: 404, code: 'handoff_not_found', message: 'Handoff record not found' };
  }
  const handoff = mapHandoffRow(hoRow);
  if (handoff.to_target_id !== params.targetId || handoff.to_epoch !== params.leaseEpoch) {
    return { ok: false, status: 409, code: 'handoff_destination_mismatch', message: 'Handoff to_target_id or to_epoch mismatch' };
  }

  const hasValidAttempt =
    command.status === 'leased' &&
    Boolean(params.attemptToken) &&
    command.attempt_token === params.attemptToken &&
    Boolean(command.attempt_expires_at) &&
    Date.parse(command.attempt_expires_at!) >= params.nowMs;

  if (params.kind === 'handoff_stage') {
    if (session.status !== 'handing_off' || session.stop_requested_at !== null) {
      return { ok: false, status: 409, code: 'session_not_handing_off', message: `Cannot stage handoff while session is ${session.status}` };
    }
    if (handoff.phase !== 'staging') {
      return { ok: false, status: 409, code: 'handoff_phase_mismatch', message: `Expected staging phase, got ${handoff.phase}` };
    }
    if (!hasValidAttempt) {
      return { ok: false, status: 409, code: 'attempt_token_or_expiry_invalid', message: 'Invalid or expired staging attempt lease' };
    }
    if (params.artifactRef !== undefined) {
      const allowedRefs = new Set<string>();
      if (handoff.bundle_artifact_ref) allowedRefs.add(handoff.bundle_artifact_ref);
      if (handoff.transcript_artifact_ref) allowedRefs.add(handoff.transcript_artifact_ref);
      if (!allowedRefs.has(params.artifactRef)) {
        return { ok: false, status: 403, code: 'artifact_not_in_handoff', message: 'Requested artifact_ref is not bound to this handoff' };
      }
    }
    return { ok: true, grant: inc.grant, target: inc.target, session, handoff, command, lateReceiptClose: false };
  }

  if (params.kind === 'handoff_activate') {
    const expectedReceipt =
      typeof command.payload.expected_activation_receipt_id === 'string'
        ? command.payload.expected_activation_receipt_id
        : null;
    if (
      handoff.phase === 'activating' &&
      hasValidAttempt &&
      session.status === 'handing_off' &&
      session.stop_requested_at === null &&
      session.lease_owner_target_id === params.targetId &&
      session.lease_epoch === params.leaseEpoch
    ) {
      if (params.activationReceiptId && expectedReceipt && params.activationReceiptId !== expectedReceipt) {
        return { ok: false, status: 409, code: 'activation_receipt_mismatch', message: 'handoff_activate activation_receipt_id does not match expected_activation_receipt_id' };
      }
      return { ok: true, grant: inc.grant, target: inc.target, session, handoff, command, lateReceiptClose: false };
    }
    if (
      params.allowLateReceiptClose === true &&
      handoff.phase === 'failed_uncertain' &&
      session.status === 'reconciling' &&
      session.stop_requested_at === null &&
      session.lease_owner_target_id === params.targetId &&
      session.lease_epoch === params.leaseEpoch &&
      expectedReceipt &&
      params.activationReceiptId &&
      expectedReceipt === params.activationReceiptId
    ) {
      return { ok: true, grant: inc.grant, target: inc.target, session, handoff, command, lateReceiptClose: true };
    }
    return { ok: false, status: 409, code: 'handoff_activate_fence_rejected', message: `Cannot activate handoff in phase ${handoff.phase}` };
  }

  // handoff_abort
  if (handoff.phase !== 'rolled_back' && handoff.phase !== 'failed_uncertain') {
    return {
      ok: false,
      status: 409,
      code: 'handoff_phase_mismatch',
      message: `Expected rolled_back or failed_uncertain for handoff_abort, got ${handoff.phase}`,
    };
  }
  if (!hasValidAttempt) {
    return { ok: false, status: 409, code: 'attempt_token_or_expiry_invalid', message: 'Invalid or expired handoff_abort attempt lease' };
  }
  return { ok: true, grant: inc.grant, target: inc.target, session, handoff, command, lateReceiptClose: false };
}

/** Fence D: Stop confirmation & lease-expiry reconciliation (permits stopping and expired-lease reconciling!). */
export function verifyFenceDInTx(
  store: RelayV2Store,
  params: {
    grantId: string;
    targetId: string;
    workerIncarnationId: string;
    sessionId: string;
    commandId: string;
    attemptToken: string;
    kind: 'stop' | 'reconcile';
    nowMs: number;
  },
): FenceResult<{
  grant: RelayV2GrantRecord;
  target: RelayV2TargetRecord;
  session: RelayV2SessionRecord;
  command: RelayV2CommandRecord;
}> {
  const inc = verifyFenceAWithIncarnationInTx(
    store,
    params.grantId,
    params.targetId,
    params.workerIncarnationId,
    params.nowMs,
  );
  if (!inc.ok) return inc;

  const session = store.getSession(params.sessionId);
  if (!session) {
    return { ok: false, status: 404, code: 'session_not_found', message: 'Session not found' };
  }
  const cmdRow = store
    .prepareStatement('SELECT * FROM relay_v2_commands WHERE command_id = ?')
    .get(params.commandId) as Record<string, unknown> | null;
  if (!cmdRow) {
    return { ok: false, status: 404, code: 'command_not_found', message: 'Command not found' };
  }
  const command = mapCommandRow(cmdRow);
  if (
    command.session_id !== params.sessionId ||
    command.target_id !== params.targetId ||
    command.kind !== params.kind
  ) {
    return { ok: false, status: 409, code: 'command_binding_mismatch', message: 'Command binding mismatch for Fence D' };
  }
  if (command.status !== 'leased') {
    return { ok: false, status: 409, code: 'command_not_leased', message: `Command status is ${command.status}` };
  }
  if (!command.attempt_token || command.attempt_token !== params.attemptToken) {
    return { ok: false, status: 409, code: 'attempt_token_mismatch', message: 'Command attempt_token mismatch' };
  }
  if (!command.attempt_expires_at || !(Date.parse(command.attempt_expires_at) >= params.nowMs)) {
    return { ok: false, status: 409, code: 'attempt_expired', message: 'Command attempt lease expired' };
  }

  if (params.kind === 'reconcile') {
    if (session.lease_owner_target_id !== params.targetId) {
      return { ok: false, status: 409, code: 'not_lease_owner', message: 'Reconcile target does not own session' };
    }
    if (session.status !== 'reconciling') {
      return { ok: false, status: 409, code: 'status_not_reconciling', message: `Expected reconciling status, got ${session.status}` };
    }
  } else {
    const mode = command.payload.mode === 'interrupt_turn' ? 'interrupt_turn' : 'stop_session';
    if (mode === 'stop_session') {
      if (session.lease_owner_target_id !== params.targetId && session.status !== 'cancelled') {
        return { ok: false, status: 409, code: 'not_lease_owner', message: 'Stop ACK target does not own session' };
      }
      if (
        session.status !== 'stopping' &&
        session.status !== 'cancelled' &&
        session.status !== 'reconciling'
      ) {
        return { ok: false, status: 409, code: 'status_not_stopping', message: `Stop ACK rejected in status ${session.status}` };
      }
    } else {
      if (session.lease_owner_target_id !== params.targetId) {
        return { ok: false, status: 409, code: 'not_lease_owner', message: 'Interrupt ACK target does not own session' };
      }
      if (command.expected_epoch !== null && session.lease_epoch !== command.expected_epoch) {
        return { ok: false, status: 409, code: 'lease_epoch_mismatch', message: 'Interrupt ACK epoch mismatch' };
      }
      if (session.status !== 'running' && session.status !== 'idle') {
        return { ok: false, status: 409, code: 'status_not_interruptible', message: `Interrupt ACK rejected in status ${session.status}` };
      }
    }
  }

  return { ok: true, grant: inc.grant, target: inc.target, session, command };
}

export function isAllowedWorkerStateTransition(
  prior: RelayV2SessionStatus,
  next: string,
): next is 'running' | 'idle' | 'completed' | 'failed' {
  if (prior === 'starting') return next === 'running' || next === 'idle' || next === 'completed' || next === 'failed';
  if (prior === 'running') return next === 'running' || next === 'idle' || next === 'completed' || next === 'failed';
  if (prior === 'idle') return next === 'idle' || next === 'running' || next === 'completed' || next === 'failed';
  return false;
}

export function commandPriorityRank(kind: RelayV2CommandKind): number {
  if (kind === 'stop' || kind === 'handoff_abort') return 0;
  if (
    kind === 'handoff_stage' ||
    kind === 'handoff_activate' ||
    kind === 'handoff_export' ||
    kind === 'start' ||
    kind === 'resume' ||
    kind === 'reconcile'
  ) {
    return 1;
  }
  if (kind === 'approve') return 2;
  return 3; // steer
}

export function driverSupportsMidTurnOrQueue(target: RelayV2TargetRecord, driverId: string): boolean {
  for (const entry of target.drivers) {
    if (isPlainObject(entry)) {
      const id = extractAdvertisedCapabilityId(entry, ['driver_id', 'id']);
      if (id === driverId) {
        return Boolean(entry.supports_proven_mid_turn_steer) || Boolean(entry.supports_queued_prompt);
      }
    }
  }
  return false;
}

export function driverSupportsQueuedPrompt(target: RelayV2TargetRecord, driverId: string): boolean {
  for (const entry of target.drivers) {
    if (isPlainObject(entry)) {
      const id = extractAdvertisedCapabilityId(entry, ['driver_id', 'id']);
      if (id === driverId) return Boolean(entry.supports_queued_prompt);
    }
  }
  return false;
}

function applyFenceBHandoffExportAckInTx(
  store: RelayV2Store,
  session: RelayV2SessionRecord,
  handoff: RelayV2HandoffRecord,
  ctx: {
    sessionId: string;
    commandId: string;
    cmd: RelayV2CommandRecord;
    outcome: 'applied' | 'rejected' | 'outcome_unknown';
    cleanReceipt: Record<string, unknown> | null;
    cleanResult: Record<string, unknown> | null;
    errorCode: string | null;
    body: Record<string, unknown>;
    nowMs: number;
    nowIso: string;
  },
  wakeTargets: string[],
): FenceResult<{ sessionStatus: RelayV2SessionStatus; handoffPhase?: string; wakeTargets: string[] }> {
  if (ctx.outcome === 'rejected') {
    const wasQuiesced = ctx.body.source_quiesced === true;
    const priorStatus: RelayV2SessionStatus =
      !wasQuiesced && ctx.cmd.payload.handoff_prior_status === 'running' ? 'running' : 'idle';
    const graceLeaseIso = new Date(ctx.nowMs + RELAY_V2_WORKER_LEASE_TTL_MS).toISOString();
    store
      .prepareStatement("UPDATE relay_v2_handoffs SET phase = 'rolled_back', error_code = ?, updated_at = ? WHERE handoff_id = ?")
      .run(ctx.errorCode ?? 'export_rejected', ctx.nowIso, handoff.handoff_id);
    store
      .prepareStatement("UPDATE relay_v2_commands SET status = 'rejected', error_code = ?, native_receipt_json = ?, result_json = ?, updated_at = ? WHERE command_id = ?")
      .run(ctx.errorCode ?? 'export_rejected', ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null, ctx.cleanResult ? JSON.stringify(ctx.cleanResult) : null, ctx.nowIso, ctx.commandId);
    if (wasQuiesced) {
      const nextMeta = { ...session.workspace_meta, quiesced_after_rollback: true };
      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = 'idle', lease_expires_at = ?, workspace_meta_json = ?, updated_at = ? WHERE session_id = ? AND status = 'handing_off'")
        .run(graceLeaseIso, JSON.stringify(nextMeta), ctx.nowIso, ctx.sessionId);
    } else {
      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = ?, lease_expires_at = ?, updated_at = ? WHERE session_id = ? AND status = 'handing_off'")
        .run(priorStatus, graceLeaseIso, ctx.nowIso, ctx.sessionId);
    }
    return { ok: true, sessionStatus: priorStatus, handoffPhase: 'rolled_back', wakeTargets };
  }

  if (ctx.body.source_quiesced !== true) {
    return { ok: false, status: 400, code: 'source_quiescence_required', message: 'handoff_export applied ack requires source_quiesced: true' };
  }
  const bundleRef = asNonEmptyString(ctx.body.bundle_artifact_ref, 256);
  const transcriptRef = asNonEmptyString(ctx.body.transcript_artifact_ref, 256);
  let manifestSha: string | null = null;
  if (ctx.body.manifest_sha256 !== undefined && ctx.body.manifest_sha256 !== null) {
    const rawSha = typeof ctx.body.manifest_sha256 === 'string' ? ctx.body.manifest_sha256.trim() : '';
    if (!/^[0-9a-f]{64}$/i.test(rawSha)) {
      return { ok: false, status: 400, code: 'invalid_manifest_sha256', message: 'manifest_sha256 must be a 64-character hex SHA-256 digest' };
    }
    manifestSha = rawSha.toLowerCase();
  }
  const transport =
    ctx.body.resolved_transport === 'git_ref' ||
    ctx.body.resolved_transport === 'patch_bundle' ||
    ctx.body.resolved_transport === 'transcript_only'
      ? ctx.body.resolved_transport
      : 'transcript_only';
  if (handoff.strategy !== 'auto' && transport !== handoff.strategy) {
    return { ok: false, status: 400, code: 'handoff_strategy_mismatch', message: `resolved_transport ${transport} does not match requested strategy ${handoff.strategy}` };
  }
  if (bundleRef && manifestSha) {
    const artRow = store
      .prepareStatement('SELECT kind, whole_sha256 FROM relay_v2_artifacts WHERE session_id = ? AND artifact_ref = ?')
      .get(ctx.sessionId, bundleRef) as { kind: string; whole_sha256: string } | null;
    if (artRow && (artRow.kind !== 'handoff_manifest' || artRow.whole_sha256.toLowerCase() !== manifestSha)) {
      return { ok: false, status: 400, code: 'manifest_sha256_mismatch', message: 'bundle_artifact_ref hash or kind does not match manifest_sha256' };
    }
  }
  const rawRemoteRef = asNonEmptyString(ctx.body.remote_ref_name, 256);
  const expectedCanonicalRef = buildHandoffRemoteRefName(ctx.sessionId, handoff.to_epoch);
  let remoteRef: string | null = null;
  if (transport === 'git_ref') {
    if (!rawRemoteRef || rawRemoteRef !== expectedCanonicalRef) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_remote_ref_name',
        message: 'git_ref remote_ref_name must exactly equal ' + expectedCanonicalRef,
      };
    }
    remoteRef = rawRemoteRef;
  } else if (rawRemoteRef !== null) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_remote_ref_name',
      message: 'remote_ref_name is only permitted for git_ref transport',
    };
  }
  const stageDeadline = new Date(ctx.nowMs + 60_000).toISOString();

  store
    .prepareStatement(
      `UPDATE relay_v2_handoffs
       SET phase = 'staging', source_quiesced_at = ?, source_quiesce_receipt_json = ?,
           bundle_artifact_ref = ?, transcript_artifact_ref = ?, manifest_sha256 = ?,
           resolved_transport = ?, remote_ref_name = ?, stage_deadline_at = ?, updated_at = ?
       WHERE handoff_id = ?`,
    )
    .run(ctx.nowIso, ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : JSON.stringify({ quiesced: true }), bundleRef, transcriptRef, manifestSha, transport, remoteRef, stageDeadline, ctx.nowIso, handoff.handoff_id);
  store
    .prepareStatement("UPDATE relay_v2_commands SET status = 'applied', native_receipt_json = ?, result_json = ?, updated_at = ? WHERE command_id = ?")
    .run(ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null, ctx.cleanResult ? JSON.stringify(ctx.cleanResult) : null, ctx.nowIso, ctx.commandId);

  const stageIdem = `handoff_stage:${handoff.handoff_id}`;
  store
    .prepareStatement(
      "INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'handoff_stage', ?, ?, ?, ?, 'queued', ?, ?, ?)",
    )
    .run(
      'cmd_' + randomUUID().replace(/-/g, ''),
      ctx.sessionId,
      ctx.cmd.principal_id,
      ctx.cmd.grant_id,
      handoff.to_target_id,
      stageIdem,
      sha256Hex(stageIdem),
      handoff.to_epoch,
      JSON.stringify({
        handoff_id: handoff.handoff_id,
        bundle_artifact_ref: bundleRef,
        transcript_artifact_ref: transcriptRef,
        manifest_sha256: manifestSha,
        resolved_transport: transport,
        remote_ref_name: remoteRef,
        allow_sensitive_config_files: ctx.cmd.payload.allow_sensitive_config_files === true,
      }),
      ctx.nowIso,
      ctx.nowIso,
      stageDeadline,
    );
  wakeTargets.push(handoff.to_target_id);
  return { ok: true, sessionStatus: 'handing_off', handoffPhase: 'staging', wakeTargets };
}

export function applyFenceBAckInTx(
  store: RelayV2Store,
  ephemeralInjectedTokens: Map<string, string>,
  ctx: {
    grant: RelayV2GrantRecord;
    targetId: string;
    workerIncarnationId: string;
    sessionId: string;
    leaseEpoch: number;
    commandId: string;
    attemptToken: string;
    cmd: RelayV2CommandRecord;
    outcome: 'applied' | 'rejected' | 'outcome_unknown';
    cleanReceipt: Record<string, unknown> | null;
    cleanResult: Record<string, unknown> | null;
    errorCode: string | null;
    nativeSessionId: string | null;
    body: Record<string, unknown>;
    nowMs: number;
    nowIso: string;
  },
): FenceResult<{ sessionStatus: RelayV2SessionStatus; handoffPhase?: string; wakeTargets: string[] }> {
  const fb = verifyFenceBInTx(store, {
    grantId: ctx.grant.grant_id,
    targetId: ctx.targetId,
    workerIncarnationId: ctx.workerIncarnationId,
    sessionId: ctx.sessionId,
    leaseEpoch: ctx.leaseEpoch,
    commandId: ctx.commandId,
    attemptToken: ctx.attemptToken,
    requireHandoffExport: ctx.cmd.kind === 'handoff_export',
    nowMs: ctx.nowMs,
  });
  if (!fb.ok) return fb;

  const wakeTargets: string[] = [];
  if (ctx.cmd.kind === 'start') {
    ephemeralInjectedTokens.delete(ctx.commandId);
  }
  if (ctx.outcome === 'outcome_unknown') {
    if (ctx.cmd.kind === 'approve') {
      store
        .prepareStatement("UPDATE relay_v2_approvals SET delivery_status = 'invalidated' WHERE delivery_command_id = ? AND delivery_status = 'queued'")
        .run(ctx.commandId);
    }
    let rolledBackHandoff = false;
    if (ctx.cmd.kind === 'handoff_export' && fb.handoff) {
      store
        .prepareStatement("UPDATE relay_v2_handoffs SET phase = 'rolled_back', error_code = ?, updated_at = ? WHERE handoff_id = ? AND phase = 'exporting'")
        .run(ctx.errorCode ?? 'export_outcome_unknown', ctx.nowIso, fb.handoff.handoff_id);
      rolledBackHandoff = true;
    }
    store
      .prepareStatement(
        "UPDATE relay_v2_commands SET status = 'outcome_unknown', native_receipt_json = ?, error_code = ?, updated_at = ? WHERE command_id = ?",
      )
      .run(
        ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null,
        ctx.errorCode ?? 'outcome_unknown',
        ctx.nowIso,
        ctx.commandId,
      );
    store
      .prepareStatement(
        "UPDATE relay_v2_sessions SET status = 'reconciling', native_session_id = COALESCE(native_session_id, ?), updated_at = ? WHERE session_id = ?",
      )
      .run(ctx.nativeSessionId, ctx.nowIso, ctx.sessionId);
    const idem = `reconcile:unknown:${ctx.commandId}`;
    store
      .prepareStatement(
        "INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'reconcile', ?, ?, ?, ?, 'queued', ?, ?, ?)",
      )
      .run(
        'cmd_' + randomUUID().replace(/-/g, ''),
        ctx.sessionId,
        fb.session.owner_principal_id,
        fb.session.grant_id,
        ctx.targetId,
        idem,
        sha256Hex(idem),
        ctx.leaseEpoch,
        JSON.stringify({ reason: 'command_outcome_unknown', command_id: ctx.commandId, command_idempotency_key: ctx.cmd.idempotency_key }),
        ctx.nowIso,
        ctx.nowIso,
        new Date(ctx.nowMs + 300_000).toISOString(),
      );
    wakeTargets.push(ctx.targetId);
    return { ok: true, sessionStatus: 'reconciling', ...(rolledBackHandoff ? { handoffPhase: 'rolled_back' } : {}), wakeTargets };
  }

  if (ctx.cmd.kind === 'start') {
    ephemeralInjectedTokens.delete(ctx.commandId);
    if (ctx.outcome === 'applied') {
      const nsid =
        ctx.nativeSessionId ??
        (typeof ctx.cleanReceipt?.native_session_id === 'string' ? ctx.cleanReceipt.native_session_id : null) ??
        'native_' + ctx.sessionId;
      ackStartCommandAndScrubToken(store, ctx.commandId, nsid, ctx.nowIso);
      if (ctx.cleanResult) {
        store
          .prepareStatement('UPDATE relay_v2_commands SET result_json = ?, updated_at = ? WHERE command_id = ?')
          .run(JSON.stringify(ctx.cleanResult), ctx.nowIso, ctx.commandId);
      }
    } else {
      const cleanPayload = { ...ctx.cmd.payload };
      if ('injected_relay_grant_token' in cleanPayload) cleanPayload.injected_relay_grant_token = null;
      const injectedGrantId = typeof ctx.cmd.payload.injected_grant_id === 'string' ? ctx.cmd.payload.injected_grant_id : null;
      if (injectedGrantId) {
        store
          .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL')
          .run(ctx.nowIso, injectedGrantId);
      }
      store
        .prepareStatement(
          "UPDATE relay_v2_commands SET payload_json = ?, status = 'rejected', error_code = ?, native_receipt_json = ?, updated_at = ? WHERE command_id = ?",
        )
        .run(
          JSON.stringify(cleanPayload),
          ctx.errorCode ?? 'start_rejected',
          ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null,
          ctx.nowIso,
          ctx.commandId,
        );
      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = 'failed', updated_at = ? WHERE session_id = ? AND status = 'starting'")
        .run(ctx.nowIso, ctx.sessionId);
    }
    return { ok: true, sessionStatus: store.getSession(ctx.sessionId)!.status, wakeTargets };
  }

  if (ctx.cmd.kind === 'approve') {
    const approvalId = typeof ctx.cmd.payload.approval_id === 'string' ? ctx.cmd.payload.approval_id : null;
    if (ctx.outcome === 'applied' && approvalId) {
      markApprovalDelivered(store, approvalId, ctx.commandId, ctx.nowIso);
    } else {
      store
        .prepareStatement("UPDATE relay_v2_commands SET status = 'rejected', error_code = ?, updated_at = ? WHERE command_id = ?")
        .run(ctx.errorCode ?? 'approve_rejected', ctx.nowIso, ctx.commandId);
      if (approvalId) {
        store
          .prepareStatement("UPDATE relay_v2_approvals SET delivery_status = 'invalidated' WHERE approval_id = ? AND delivery_command_id = ?")
          .run(approvalId, ctx.commandId);
      }
    }
    return { ok: true, sessionStatus: store.getSession(ctx.sessionId)!.status, wakeTargets };
  }

  if (ctx.cmd.kind === 'handoff_export' && fb.handoff) {
    return applyFenceBHandoffExportAckInTx(store, fb.session, fb.handoff, ctx, wakeTargets);
  }

  // steer or resume
  if (ctx.cmd.kind === 'resume' && ctx.outcome === 'applied') {
    const nextMeta = { ...fb.session.workspace_meta };
    delete nextMeta.quiesced_after_rollback;
    store
      .prepareStatement(
        'UPDATE relay_v2_sessions SET workspace_meta_json = ?, native_session_id = COALESCE(?, native_session_id), updated_at = ? WHERE session_id = ?',
      )
      .run(JSON.stringify(nextMeta), ctx.nativeSessionId, ctx.nowIso, ctx.sessionId);
  }
  store
    .prepareStatement(
      'UPDATE relay_v2_commands SET status = ?, native_receipt_json = ?, result_json = ?, error_code = ?, updated_at = ? WHERE command_id = ?',
    )
    .run(
      ctx.outcome,
      ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null,
      ctx.cleanResult ? JSON.stringify(ctx.cleanResult) : null,
      ctx.outcome === 'rejected' ? (ctx.errorCode ?? 'command_rejected') : null,
      ctx.nowIso,
      ctx.commandId,
    );
  return { ok: true, sessionStatus: store.getSession(ctx.sessionId)!.status, wakeTargets };
}

export function applyFenceCAckInTx(
  store: RelayV2Store,
  ctx: {
    grant: RelayV2GrantRecord;
    targetId: string;
    workerIncarnationId: string;
    sessionId: string;
    leaseEpoch: number;
    commandId: string;
    attemptToken?: string;
    cmd: RelayV2CommandRecord;
    outcome: 'applied' | 'rejected' | 'outcome_unknown';
    cleanReceipt: Record<string, unknown> | null;
    cleanResult: Record<string, unknown> | null;
    errorCode: string | null;
    nativeSessionId: string | null;
    activationReceiptId?: string;
    body: Record<string, unknown>;
    nowMs: number;
    nowIso: string;
  },
): FenceResult<{ sessionStatus: RelayV2SessionStatus; handoffPhase: string; wakeTargets: string[] }> {
  const fc = verifyFenceCInTx(store, {
    grantId: ctx.grant.grant_id,
    targetId: ctx.targetId,
    workerIncarnationId: ctx.workerIncarnationId,
    sessionId: ctx.sessionId,
    leaseEpoch: ctx.leaseEpoch,
    commandId: ctx.commandId,
    attemptToken: ctx.attemptToken,
    kind: ctx.cmd.kind as 'handoff_stage' | 'handoff_activate' | 'handoff_abort',
    activationReceiptId: ctx.activationReceiptId,
    allowLateReceiptClose: ctx.cmd.kind === 'handoff_activate' && ctx.outcome === 'applied',
    nowMs: ctx.nowMs,
  });
  if (!fc.ok) return fc;

  const wakeTargets: string[] = [];
  const graceLeaseIso = new Date(ctx.nowMs + RELAY_V2_WORKER_LEASE_TTL_MS).toISOString();

  if (ctx.cmd.kind === 'handoff_stage') {
    if (ctx.outcome !== 'applied') {
      store
        .prepareStatement("UPDATE relay_v2_handoffs SET phase = 'rolled_back', error_code = ?, updated_at = ? WHERE handoff_id = ?")
        .run(ctx.errorCode ?? 'stage_rejected', ctx.nowIso, fc.handoff.handoff_id);
      store
        .prepareStatement('UPDATE relay_v2_commands SET status = ?, error_code = ?, updated_at = ? WHERE command_id = ?')
        .run(ctx.outcome, ctx.errorCode ?? 'stage_rejected', ctx.nowIso, ctx.commandId);
      const nextMeta = { ...fc.session.workspace_meta, quiesced_after_rollback: true };
      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = 'idle', lease_expires_at = ?, workspace_meta_json = ?, updated_at = ? WHERE session_id = ? AND status = 'handing_off'")
        .run(graceLeaseIso, JSON.stringify(nextMeta), ctx.nowIso, ctx.sessionId);
      const abortIdem = `handoff_abort:stage_fail:${fc.handoff.handoff_id}`;
      store
        .prepareStatement(
          "INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'handoff_abort', ?, ?, ?, ?, 'queued', ?, ?, ?)",
        )
        .run(
          'cmd_' + randomUUID().replace(/-/g, ''),
          ctx.sessionId,
          fc.session.owner_principal_id,
          fc.session.grant_id,
          fc.handoff.to_target_id,
          abortIdem,
          sha256Hex(abortIdem),
          fc.handoff.to_epoch,
          JSON.stringify({ handoff_id: fc.handoff.handoff_id, remote_ref_name: fc.handoff.remote_ref_name, to_epoch: fc.handoff.to_epoch, reason: ctx.errorCode ?? 'stage_rejected' }),
          ctx.nowIso,
          ctx.nowIso,
          new Date(ctx.nowMs + 300_000).toISOString(),
        );
      wakeTargets.push(fc.handoff.to_target_id, fc.handoff.from_target_id);
      return { ok: true, sessionStatus: 'idle', handoffPhase: 'rolled_back', wakeTargets };
    }

    if (!fc.handoff.source_quiesced_at) {
      return { ok: false, status: 409, code: 'source_not_quiesced', message: 'Cannot flip lease before source_quiesced_at is recorded' };
    }
    const activateDeadline = new Date(ctx.nowMs + 30_000).toISOString();
    const expectedActReceipt = 'act_' + randomUUID().replace(/-/g, '');
    store
      .prepareStatement(
        "UPDATE relay_v2_approvals SET status = CASE WHEN status = 'pending' THEN 'cancelled' ELSE status END, delivery_status = 'invalidated', resolved_at = CASE WHEN status = 'pending' THEN ? ELSE resolved_at END WHERE session_id = ? AND lease_epoch = ? AND (status = 'pending' OR delivery_status = 'queued')",
      )
      .run(ctx.nowIso, ctx.sessionId, fc.handoff.from_epoch);
    const flippedMeta = { ...fc.session.workspace_meta };
    delete flippedMeta.quiesced_after_rollback;
    store
      .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE bound_session_id = ? AND revoked_at IS NULL')
      .run(ctx.nowIso, ctx.sessionId);
    store
      .prepareStatement(
        'UPDATE relay_v2_sessions SET lease_epoch = ?, lease_owner_target_id = ?, harness_id = ?, driver_id = ?, lease_expires_at = ?, workspace_meta_json = ?, updated_at = ? WHERE session_id = ?',
      )
      .run(
        fc.handoff.to_epoch,
        fc.handoff.to_target_id,
        fc.handoff.to_harness_id,
        fc.handoff.to_driver_id,
        graceLeaseIso,
        JSON.stringify(flippedMeta),
        ctx.nowIso,
        ctx.sessionId,
      );
    store
      .prepareStatement("UPDATE relay_v2_commands SET target_id = ?, updated_at = ? WHERE session_id = ? AND status = 'queued' AND expected_epoch IS NULL")
      .run(fc.handoff.to_target_id, ctx.nowIso, ctx.sessionId);
    store
      .prepareStatement("UPDATE relay_v2_handoffs SET phase = 'activating', activate_deadline_at = ?, updated_at = ? WHERE handoff_id = ?")
      .run(activateDeadline, ctx.nowIso, fc.handoff.handoff_id);
    store
      .prepareStatement("UPDATE relay_v2_commands SET status = 'applied', native_receipt_json = ?, result_json = ?, updated_at = ? WHERE command_id = ?")
      .run(
        ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null,
        ctx.cleanResult ? JSON.stringify(ctx.cleanResult) : null,
        ctx.nowIso,
        ctx.commandId,
      );

    const actIdem = `handoff_activate:${fc.handoff.handoff_id}`;
    store
      .prepareStatement(
        "INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'handoff_activate', ?, ?, ?, ?, 'queued', ?, ?, ?)",
      )
      .run(
        'cmd_' + randomUUID().replace(/-/g, ''),
        ctx.sessionId,
        ctx.cmd.principal_id,
        ctx.cmd.grant_id,
        fc.handoff.to_target_id,
        actIdem,
        sha256Hex(actIdem),
        fc.handoff.to_epoch,
        JSON.stringify({
          handoff_id: fc.handoff.handoff_id,
          expected_activation_receipt_id: expectedActReceipt,
          remote_ref_name: fc.handoff.remote_ref_name,
          resolved_transport: fc.handoff.resolved_transport,
          transcript_artifact_ref: fc.handoff.transcript_artifact_ref,
        }),
        ctx.nowIso,
        ctx.nowIso,
        activateDeadline,
      );
    wakeTargets.push(fc.handoff.to_target_id);
    return { ok: true, sessionStatus: 'handing_off', handoffPhase: 'activating', wakeTargets };
  }

  if (ctx.cmd.kind === 'handoff_activate') {
    if (ctx.outcome !== 'applied') {
      store
        .prepareStatement("UPDATE relay_v2_handoffs SET phase = 'failed_uncertain', error_code = ?, updated_at = ? WHERE handoff_id = ?")
        .run(ctx.errorCode ?? 'activate_failed', ctx.nowIso, fc.handoff.handoff_id);
      store
        .prepareStatement('UPDATE relay_v2_commands SET status = ?, error_code = ?, updated_at = ? WHERE command_id = ?')
        .run(ctx.outcome, ctx.errorCode ?? 'activate_failed', ctx.nowIso, ctx.commandId);
      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling', updated_at = ? WHERE session_id = ? AND status = 'handing_off'")
        .run(ctx.nowIso, ctx.sessionId);
      const recIdem = `reconcile:activate_failed:${fc.handoff.handoff_id}`;
      store
        .prepareStatement(
          "INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'reconcile', ?, ?, ?, ?, 'queued', ?, ?, ?)",
        )
        .run(
          'cmd_' + randomUUID().replace(/-/g, ''),
          ctx.sessionId,
          fc.session.owner_principal_id,
          fc.session.grant_id,
          fc.handoff.to_target_id,
          recIdem,
          sha256Hex(recIdem),
          fc.handoff.to_epoch,
          JSON.stringify({ reason: ctx.errorCode ?? 'activate_failed', handoff_id: fc.handoff.handoff_id }),
          ctx.nowIso,
          ctx.nowIso,
          new Date(ctx.nowMs + 300_000).toISOString(),
        );
      wakeTargets.push(fc.handoff.to_target_id);
      return { ok: true, sessionStatus: 'reconciling', handoffPhase: 'failed_uncertain', wakeTargets };
    }

    if (!ctx.nativeSessionId) {
      return { ok: false, status: 400, code: 'native_session_id_required', message: 'handoff_activate applied ack requires native_session_id' };
    }
    const nextStatus: RelayV2SessionStatus = ctx.body.resumed_running === true ? 'running' : 'idle';
    const receiptId = ctx.activationReceiptId ?? ('act_' + randomUUID().replace(/-/g, ''));
    store
      .prepareStatement(
        "UPDATE relay_v2_handoffs SET phase = 'completed', activation_receipt_id = ?, activation_receipt_json = ?, updated_at = ? WHERE handoff_id = ?",
      )
      .run(
        receiptId,
        JSON.stringify({ ...(ctx.cleanReceipt ?? {}), native_session_id: ctx.nativeSessionId, activation_receipt_id: receiptId }),
        ctx.nowIso,
        fc.handoff.handoff_id,
      );
    store
      .prepareStatement("UPDATE relay_v2_sessions SET status = ?, native_session_id = ?, lease_expires_at = ?, updated_at = ? WHERE session_id = ? AND status IN ('handing_off', 'reconciling')")
      .run(nextStatus, ctx.nativeSessionId, graceLeaseIso, ctx.nowIso, ctx.sessionId);
    if (fc.lateReceiptClose) {
      store
        .prepareStatement("UPDATE relay_v2_commands SET status = 'cancelled', error_code = 'late_activation_receipt_closed', updated_at = ? WHERE session_id = ? AND kind = 'reconcile' AND status IN ('queued', 'leased')")
        .run(ctx.nowIso, ctx.sessionId);
    }
    store
      .prepareStatement("UPDATE relay_v2_commands SET status = 'applied', native_receipt_json = ?, result_json = ?, updated_at = ? WHERE command_id = ?")
      .run(
        ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null,
        ctx.cleanResult ? JSON.stringify(ctx.cleanResult) : null,
        ctx.nowIso,
        ctx.commandId,
      );

    const seqRow = store.prepareStatement('SELECT last_seq FROM relay_v2_sessions WHERE session_id = ?').get(ctx.sessionId) as { last_seq: number };
    const nextSeq = seqRow.last_seq + 1;
    const evId = `ho_done_${fc.handoff.handoff_id}`;
    const evPayload = JSON.stringify({
      handoff_id: fc.handoff.handoff_id,
      to_target_id: fc.handoff.to_target_id,
      to_epoch: fc.handoff.to_epoch,
      native_session_id: ctx.nativeSessionId,
      activation_receipt_id: receiptId,
    });
    const evSha = sha256Hex(evPayload);
    store
      .prepareStatement(
        "INSERT OR IGNORE INTO relay_v2_session_events (session_id, seq, event_id, payload_sha256, lease_epoch, ts, kind, turn_id, item_id, redacted, payload_json, bytes) VALUES (?, ?, ?, ?, ?, ?, 'handoff.completed', NULL, NULL, 0, ?, ?)",
      )
      .run(ctx.sessionId, nextSeq, evId, evSha, fc.handoff.to_epoch, ctx.nowIso, evPayload, Buffer.byteLength(evPayload, 'utf8'));
    store
      .prepareStatement('INSERT OR IGNORE INTO relay_v2_event_dedupe (session_id, event_id, seq, payload_sha256, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(ctx.sessionId, evId, nextSeq, evSha, new Date(ctx.nowMs + 86_400_000).toISOString());
    store
      .prepareStatement('UPDATE relay_v2_sessions SET last_seq = ?, updated_at = ? WHERE session_id = ?')
      .run(nextSeq, ctx.nowIso, ctx.sessionId);
    enqueueWebhookDeliveriesForEventInTx(store, {
      sessionId: ctx.sessionId,
      eventSeq: nextSeq,
      eventId: evId,
      eventKind: 'handoff.completed',
      eventTs: ctx.nowIso,
      leaseEpoch: fc.handoff.to_epoch,
      redacted: false,
      payloadJson: evPayload,
      nowMs: ctx.nowMs,
    });

    wakeTargets.push(fc.handoff.to_target_id);
    return { ok: true, sessionStatus: nextStatus, handoffPhase: 'completed', wakeTargets };
  }

  // handoff_abort
  store
    .prepareStatement('UPDATE relay_v2_commands SET status = ?, native_receipt_json = ?, error_code = ?, updated_at = ? WHERE command_id = ?')
    .run(ctx.outcome, ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null, ctx.errorCode, ctx.nowIso, ctx.commandId);
  return { ok: true, sessionStatus: fc.session.status, handoffPhase: fc.handoff.phase, wakeTargets };
}

export function applyFenceDAckInTx(
  store: RelayV2Store,
  ctx: {
    grant: RelayV2GrantRecord;
    targetId: string;
    workerIncarnationId: string;
    sessionId: string;
    commandId: string;
    attemptToken: string;
    cmd: RelayV2CommandRecord;
    outcome: 'applied' | 'rejected' | 'outcome_unknown';
    cleanReceipt: Record<string, unknown> | null;
    cleanResult: Record<string, unknown> | null;
    errorCode: string | null;
    body: Record<string, unknown>;
    nowMs: number;
    nowIso: string;
  },
): FenceResult<{ sessionStatus: RelayV2SessionStatus; wakeTargets: string[] }> {
  const fd = verifyFenceDInTx(store, {
    grantId: ctx.grant.grant_id,
    targetId: ctx.targetId,
    workerIncarnationId: ctx.workerIncarnationId,
    sessionId: ctx.sessionId,
    commandId: ctx.commandId,
    attemptToken: ctx.attemptToken,
    kind: ctx.cmd.kind as 'stop' | 'reconcile',
    nowMs: ctx.nowMs,
  });
  if (!fd.ok) return fd;

  const wakeTargets: string[] = [];
  const renewedLeaseIso = new Date(ctx.nowMs + RELAY_V2_WORKER_LEASE_TTL_MS).toISOString();

  if (ctx.cmd.kind === 'stop') {
    const mode = ctx.cmd.payload.mode === 'interrupt_turn' ? 'interrupt_turn' : 'stop_session';
    if (ctx.outcome === 'applied') {
      if (mode === 'interrupt_turn') {
        store
          .prepareStatement("UPDATE relay_v2_commands SET status = 'applied', native_receipt_json = ?, result_json = ?, updated_at = ? WHERE command_id = ?")
          .run(
            ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null,
            ctx.cleanResult ? JSON.stringify(ctx.cleanResult) : null,
            ctx.nowIso,
            ctx.commandId,
          );
        if (fd.session.status === 'running') {
          store.updateSessionStatus(ctx.sessionId, 'idle', ctx.nowIso);
          wakeTargets.push(ctx.targetId);
        }
        return { ok: true, sessionStatus: store.getSession(ctx.sessionId)!.status, wakeTargets };
      }

      const stopConfirmed = ctx.body.stop_confirmed !== false;
      if (stopConfirmed) {
        const wasAlreadyCancelled = fd.session.status === 'cancelled';
        const updatedSess = confirmSessionCancelled(store, ctx.sessionId, {
          reason: typeof ctx.cmd.payload.reason === 'string' ? ctx.cmd.payload.reason : undefined,
          commandId: ctx.commandId,
          now: new Date(ctx.nowMs),
        });
        if (ctx.cleanReceipt) {
          store
            .prepareStatement('UPDATE relay_v2_commands SET native_receipt_json = ?, updated_at = ? WHERE command_id = ?')
            .run(JSON.stringify(ctx.cleanReceipt), ctx.nowIso, ctx.commandId);
        }
        const finalStatus = updatedSess?.status ?? fd.session.status;
        if (!wasAlreadyCancelled && finalStatus === 'cancelled') {
          const seqRow = store.prepareStatement('SELECT last_seq FROM relay_v2_sessions WHERE session_id = ?').get(ctx.sessionId) as { last_seq: number };
          const nextSeq = seqRow.last_seq + 1;
          const evId = `stop_confirmed_${ctx.commandId}`;
          const evPayload = JSON.stringify({ status: 'cancelled', reason: ctx.cmd.payload.reason ?? 'stopped' });
          const evSha = sha256Hex(evPayload);
          store
            .prepareStatement(
              "INSERT OR IGNORE INTO relay_v2_session_events (session_id, seq, event_id, payload_sha256, lease_epoch, ts, kind, turn_id, item_id, redacted, payload_json, bytes) VALUES (?, ?, ?, ?, ?, ?, 'session.state', NULL, NULL, 0, ?, ?)",
            )
            .run(ctx.sessionId, nextSeq, evId, evSha, fd.session.lease_epoch, ctx.nowIso, evPayload, Buffer.byteLength(evPayload, 'utf8'));
          store
            .prepareStatement('INSERT OR IGNORE INTO relay_v2_event_dedupe (session_id, event_id, seq, payload_sha256, expires_at) VALUES (?, ?, ?, ?, ?)')
            .run(ctx.sessionId, evId, nextSeq, evSha, new Date(ctx.nowMs + 86_400_000).toISOString());
          store
            .prepareStatement('UPDATE relay_v2_sessions SET last_seq = ?, updated_at = ? WHERE session_id = ?')
            .run(nextSeq, ctx.nowIso, ctx.sessionId);
          enqueueWebhookDeliveriesForEventInTx(store, {
            sessionId: ctx.sessionId,
            eventSeq: nextSeq,
            eventId: evId,
            eventKind: 'session.state',
            eventTs: ctx.nowIso,
            leaseEpoch: fd.session.lease_epoch,
            redacted: false,
            payloadJson: evPayload,
            nowMs: ctx.nowMs,
          });
        }
        return { ok: true, sessionStatus: finalStatus, wakeTargets };
      }
    }

    store
      .prepareStatement('UPDATE relay_v2_commands SET status = ?, native_receipt_json = ?, error_code = ?, updated_at = ? WHERE command_id = ?')
      .run(ctx.outcome, ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null, ctx.errorCode, ctx.nowIso, ctx.commandId);
    if (mode === 'stop_session' && fd.session.status === 'stopping') {
      store
        .prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE bound_session_id = ? AND revoked_at IS NULL')
        .run(ctx.nowIso, ctx.sessionId);
      store
        .prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling', updated_at = ? WHERE session_id = ? AND status = 'stopping'")
        .run(ctx.nowIso, ctx.sessionId);
      const hasRec = store
        .prepareStatement("SELECT command_id FROM relay_v2_commands WHERE session_id = ? AND kind = 'reconcile' AND status IN ('queued', 'leased') LIMIT 1")
        .get(ctx.sessionId) as { command_id: string } | null;
      if (!hasRec) {
        const recIdem = `reconcile:stop_unconfirmed:${ctx.commandId}`;
        store
          .prepareStatement(
            "INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'reconcile', ?, ?, ?, ?, 'queued', ?, ?, ?)",
          )
          .run(
            'cmd_' + randomUUID().replace(/-/g, ''),
            ctx.sessionId,
            fd.session.owner_principal_id,
            fd.session.grant_id,
            ctx.targetId,
            recIdem,
            sha256Hex(recIdem),
            fd.session.lease_epoch,
            JSON.stringify({ reason: ctx.errorCode ?? 'stop_unconfirmed' }),
            ctx.nowIso,
            ctx.nowIso,
            new Date(ctx.nowMs + 300_000).toISOString(),
          );
      }
      wakeTargets.push(ctx.targetId);
    }
    return { ok: true, sessionStatus: store.getSession(ctx.sessionId)!.status, wakeTargets };
  }

  return applyFenceDReconcileAckInTx(store, fd.session, ctx, renewedLeaseIso, wakeTargets);
}

function applyFenceDReconcileAckInTx(
  store: RelayV2Store,
  session: RelayV2SessionRecord,
  ctx: {
    targetId: string;
    workerIncarnationId: string;
    sessionId: string;
    commandId: string;
    outcome: 'applied' | 'rejected' | 'outcome_unknown';
    cleanReceipt: Record<string, unknown> | null;
    cleanResult: Record<string, unknown> | null;
    errorCode: string | null;
    body: Record<string, unknown>;
    nowMs: number;
    nowIso: string;
  },
  renewedLeaseIso: string,
  wakeTargets: string[],
): FenceResult<{ sessionStatus: RelayV2SessionStatus; wakeTargets: string[] }> {
  const rec = isPlainObject(ctx.body.reconcile_result) ? ctx.body.reconcile_result : null;
  const recOutcome = typeof rec?.outcome === 'string' ? rec.outcome : null;
  const recNativeId = typeof rec?.native_session_id === 'string' && rec.native_session_id.trim() ? rec.native_session_id.trim() : null;
  if (ctx.outcome !== 'applied' || !recOutcome) {
    store
      .prepareStatement('UPDATE relay_v2_commands SET status = ?, native_receipt_json = ?, error_code = ?, updated_at = ? WHERE command_id = ?')
      .run(ctx.outcome, ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : null, ctx.errorCode ?? 'reconcile_incomplete', ctx.nowIso, ctx.commandId);
    return { ok: true, sessionStatus: session.status, wakeTargets };
  }
  const validRecOutcomes = new Set(['native_running', 'native_idle_applied', 'native_idle_not_applied', 'native_not_found', 'native_unconfirmable']);
  if (!validRecOutcomes.has(recOutcome)) {
    return { ok: false, status: 400, code: 'invalid_reconcile_outcome', message: `Unknown reconcile outcome: ${recOutcome}` };
  }
  const uncHo = store.prepareStatement("SELECT handoff_id, to_target_id, to_epoch, remote_ref_name, source_quiesce_receipt_json FROM relay_v2_handoffs WHERE session_id = ? AND to_target_id = ? AND to_epoch = ? AND phase = 'failed_uncertain' LIMIT 1").get(ctx.sessionId, ctx.targetId, session.lease_epoch) as { handoff_id: string; to_target_id: string; to_epoch: number; remote_ref_name: string | null; source_quiesce_receipt_json: string | null } | null;
  let expectedActReceipt: string | null = null;
  if (uncHo) {
    const actRow = store
      .prepareStatement("SELECT json_extract(payload_json, '$.expected_activation_receipt_id') AS exp_id FROM relay_v2_commands WHERE session_id = ? AND target_id = ? AND kind = 'handoff_activate' AND expected_epoch = ? ORDER BY created_at DESC LIMIT 1")
      .get(ctx.sessionId, ctx.targetId, uncHo.to_epoch) as { exp_id: string | null } | null;
    if (typeof actRow?.exp_id === 'string' && actRow.exp_id.length > 0) expectedActReceipt = actRow.exp_id;
  }
  const suppliedActReceipt = typeof rec?.activation_receipt_id === 'string' && rec.activation_receipt_id.trim() ? rec.activation_receipt_id.trim() : null;
  const receiptVerified = !expectedActReceipt || suppliedActReceipt === expectedActReceipt;
  const canCloseUncertainHandoff =
    Boolean(recNativeId) &&
    receiptVerified &&
    (recOutcome === 'native_running' || recOutcome === 'native_idle_applied' || (recOutcome === 'native_idle_not_applied' && rec?.activation_confirmed === true));

  const confirmedCmdId = typeof rec?.confirmed_command_id === 'string' && rec.confirmed_command_id.trim() ? rec.confirmed_command_id.trim() : null;
  const aliveOutcome = recOutcome === 'native_running' || recOutcome === 'native_idle_applied' || recOutcome === 'native_idle_not_applied';
  const blockedByUncertainReceipt = Boolean(uncHo) && aliveOutcome && !canCloseUncertainHandoff;

  let nextStatus: RelayV2SessionStatus = 'reconciling';
  if (blockedByUncertainReceipt) {
    nextStatus = 'reconciling';
  } else if (recOutcome === 'native_running') {
    nextStatus = session.stop_requested_at ? 'stopping' : 'running';
    if (confirmedCmdId) store.prepareStatement("UPDATE relay_v2_commands SET status = 'applied', updated_at = ? WHERE session_id = ? AND command_id = ? AND status = 'outcome_unknown'").run(ctx.nowIso, ctx.sessionId, confirmedCmdId);
  } else if (recOutcome === 'native_idle_applied') {
    nextStatus = session.stop_requested_at ? 'stopping' : 'idle';
    if (confirmedCmdId) store.prepareStatement("UPDATE relay_v2_commands SET status = 'applied', updated_at = ? WHERE session_id = ? AND command_id = ? AND status = 'outcome_unknown'").run(ctx.nowIso, ctx.sessionId, confirmedCmdId);
    wakeTargets.push(ctx.targetId);
  } else if (recOutcome === 'native_idle_not_applied') {
    nextStatus = session.stop_requested_at ? 'stopping' : 'idle';
    if (confirmedCmdId) store.prepareStatement("UPDATE relay_v2_commands SET status = 'rejected', error_code = 'not_applied_after_reconcile', updated_at = ? WHERE session_id = ? AND command_id = ? AND status = 'outcome_unknown'").run(ctx.nowIso, ctx.sessionId, confirmedCmdId);
    wakeTargets.push(ctx.targetId);
  } else if (recOutcome === 'native_not_found') {
    nextStatus = session.stop_requested_at ? 'cancelled' : 'failed';
    store.prepareStatement('UPDATE relay_v2_grants SET revoked_at = ? WHERE bound_session_id = ? AND revoked_at IS NULL').run(ctx.nowIso, ctx.sessionId);
  }

  const shouldRenewLease = aliveOutcome && !blockedByUncertainReceipt;
  if (shouldRenewLease && nextStatus === 'stopping') {
    const nextStopDeadlineIso = new Date(ctx.nowMs + RELAY_V2_WORKER_LEASE_TTL_MS).toISOString();
    store.prepareStatement('UPDATE relay_v2_sessions SET status = ?, lease_expires_at = ?, stop_deadline_at = ?, native_session_id = COALESCE(?, native_session_id), updated_at = ? WHERE session_id = ?').run(nextStatus, renewedLeaseIso, nextStopDeadlineIso, recNativeId, ctx.nowIso, ctx.sessionId);
    const hasStop = store.prepareStatement("SELECT command_id FROM relay_v2_commands WHERE session_id = ? AND kind = 'stop' AND COALESCE(json_extract(payload_json, '$.mode'), 'stop_session') != 'interrupt_turn' AND status IN ('queued', 'leased') LIMIT 1").get(ctx.sessionId) as { command_id: string } | null;
    if (!hasStop) {
      const stopIdem = `stop:reconcile_alive:${ctx.commandId}`;
      store.prepareStatement("INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'stop', ?, ?, ?, ?, 'queued', ?, ?, ?)").run('cmd_' + randomUUID().replace(/-/g, ''), ctx.sessionId, session.owner_principal_id, session.grant_id, ctx.targetId, stopIdem, sha256Hex(stopIdem), session.lease_epoch, JSON.stringify({ mode: 'stop_session', reason: 'reconcile_confirmed_alive' }), ctx.nowIso, ctx.nowIso, new Date(ctx.nowMs + 300_000).toISOString());
    }
    wakeTargets.push(ctx.targetId);
  } else if (shouldRenewLease) {
    store.prepareStatement('UPDATE relay_v2_sessions SET status = ?, lease_expires_at = ?, native_session_id = COALESCE(?, native_session_id), updated_at = ? WHERE session_id = ?').run(nextStatus, renewedLeaseIso, recNativeId, ctx.nowIso, ctx.sessionId);
  } else {
    store.prepareStatement('UPDATE relay_v2_sessions SET status = ?, native_session_id = COALESCE(?, native_session_id), updated_at = ? WHERE session_id = ?').run(nextStatus, blockedByUncertainReceipt ? null : recNativeId, ctx.nowIso, ctx.sessionId);
  }

  if (canCloseUncertainHandoff && recNativeId && uncHo) {
    {
      store.prepareStatement("UPDATE relay_v2_handoffs SET phase = 'completed', activation_receipt_id = COALESCE(activation_receipt_id, ?), activation_receipt_json = COALESCE(activation_receipt_json, ?), updated_at = ? WHERE handoff_id = ?").run(suppliedActReceipt, JSON.stringify({ reconciled_native_session_id: recNativeId, activation_receipt_id: suppliedActReceipt, command_id: ctx.commandId }), ctx.nowIso, uncHo.handoff_id);
      const seqRow = store.prepareStatement('SELECT last_seq FROM relay_v2_sessions WHERE session_id = ?').get(ctx.sessionId) as { last_seq: number };
      const nextSeq = seqRow.last_seq + 1;
      const evId = `ho_done_${uncHo.handoff_id}`;
      const evPayload = JSON.stringify({ handoff_id: uncHo.handoff_id, to_target_id: uncHo.to_target_id, to_epoch: uncHo.to_epoch, native_session_id: recNativeId, reconciled_by_command_id: ctx.commandId });
      const evSha = sha256Hex(evPayload);
      store.prepareStatement("INSERT OR IGNORE INTO relay_v2_session_events (session_id, seq, event_id, payload_sha256, lease_epoch, ts, kind, turn_id, item_id, redacted, payload_json, bytes) VALUES (?, ?, ?, ?, ?, ?, 'handoff.completed', NULL, NULL, 0, ?, ?)").run(ctx.sessionId, nextSeq, evId, evSha, uncHo.to_epoch, ctx.nowIso, evPayload, Buffer.byteLength(evPayload, 'utf8'));
      store.prepareStatement('INSERT OR IGNORE INTO relay_v2_event_dedupe (session_id, event_id, seq, payload_sha256, expires_at) VALUES (?, ?, ?, ?, ?)').run(ctx.sessionId, evId, nextSeq, evSha, new Date(ctx.nowMs + 86_400_000).toISOString());
      store.prepareStatement('UPDATE relay_v2_sessions SET last_seq = ?, updated_at = ? WHERE session_id = ?').run(nextSeq, ctx.nowIso, ctx.sessionId);
      enqueueWebhookDeliveriesForEventInTx(store, { sessionId: ctx.sessionId, eventSeq: nextSeq, eventId: evId, eventKind: 'handoff.completed', eventTs: ctx.nowIso, leaseEpoch: uncHo.to_epoch, redacted: false, payloadJson: evPayload, nowMs: ctx.nowMs });
    }
  } else if (recOutcome === 'native_not_found' && uncHo) {
    let handoffCommitOid: string | null = null;
    if (uncHo.source_quiesce_receipt_json) {
      try {
        const parsedRec = JSON.parse(uncHo.source_quiesce_receipt_json) as { handoff_commit_oid?: unknown };
        if (typeof parsedRec.handoff_commit_oid === 'string') handoffCommitOid = parsedRec.handoff_commit_oid;
      } catch { /* silent-read-ok */ }
    }
    const abortIdem = `handoff_abort:reconcile_missing:${uncHo.handoff_id}`;
    store.prepareStatement("INSERT OR IGNORE INTO relay_v2_commands (command_id, session_id, principal_id, grant_id, target_id, kind, idempotency_key, request_hash, expected_epoch, payload_json, status, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'handoff_abort', ?, ?, ?, ?, 'queued', ?, ?, ?)").run('cmd_' + randomUUID().replace(/-/g, ''), ctx.sessionId, session.owner_principal_id, session.grant_id, uncHo.to_target_id, abortIdem, sha256Hex(abortIdem), uncHo.to_epoch, JSON.stringify({ handoff_id: uncHo.handoff_id, remote_ref_name: uncHo.remote_ref_name, handoff_commit_oid: handoffCommitOid, to_epoch: uncHo.to_epoch, reason: 'reconcile_native_not_found' }), ctx.nowIso, ctx.nowIso, new Date(ctx.nowMs + 300_000).toISOString());
    wakeTargets.push(uncHo.to_target_id);
  }

  const annotatedResult = { ...(ctx.cleanResult ?? rec), outcome: blockedByUncertainReceipt ? 'native_unconfirmable' : recOutcome, ...(blockedByUncertainReceipt ? { blocked_by_uncertain_receipt: true } : {}), worker_incarnation_id: ctx.workerIncarnationId };
  store.prepareStatement("UPDATE relay_v2_commands SET status = 'applied', native_receipt_json = ?, result_json = ?, updated_at = ? WHERE command_id = ?").run(ctx.cleanReceipt ? JSON.stringify(ctx.cleanReceipt) : JSON.stringify(rec), JSON.stringify(annotatedResult), ctx.nowIso, ctx.commandId);
  return { ok: true, sessionStatus: nextStatus, wakeTargets };
}

export function renewFenceCHeartbeatInTx(
  store: RelayV2Store,
  params: {
    grantId: string;
    targetId: string;
    workerIncarnationId: string;
    sessionId: string;
    leaseEpoch: number;
    kind: 'handoff_stage' | 'handoff_activate' | 'handoff_abort';
    commandId: string | undefined;
    attemptToken: string | undefined;
    nextLeaseIso: string;
    nextAttemptIso: string;
    nowIso: string;
    nowMs: number;
  },
): { accepted: boolean; lease_expires_at?: string; fenced_reason?: string; kill: boolean } {
  const { grantId, targetId, workerIncarnationId, sessionId, leaseEpoch, kind, commandId, attemptToken, nextLeaseIso, nextAttemptIso, nowIso, nowMs } = params;
  if (!commandId || !attemptToken) {
    return { accepted: false, fenced_reason: 'missing_command_lease', kill: false };
  }
  const fc = verifyFenceCInTx(store, {
    grantId, targetId, workerIncarnationId, sessionId, leaseEpoch,
    commandId, attemptToken, kind, allowLateReceiptClose: false, nowMs,
  });
  if (!fc.ok) {
    if (kind === 'handoff_activate') {
      const postCommit = verifyFenceBInTx(store, { grantId, targetId, workerIncarnationId, sessionId, leaseEpoch, nowMs });
      if (postCommit.ok) {
        store
          .prepareStatement('UPDATE relay_v2_sessions SET lease_expires_at = ?, updated_at = ? WHERE session_id = ? AND lease_epoch = ? AND lease_owner_target_id = ?')
          .run(nextLeaseIso, nowIso, sessionId, leaseEpoch, targetId);
        return { accepted: true, lease_expires_at: nextLeaseIso, kill: false };
      }
    }
    if (kind === 'handoff_stage' || kind === 'handoff_abort') {
      const cmdRow = store
        .prepareStatement('SELECT session_id, target_id, kind, status FROM relay_v2_commands WHERE command_id = ?')
        .get(commandId) as { session_id: string; target_id: string; kind: string; status: string } | null;
      const alreadyDone =
        cmdRow !== null && cmdRow.session_id === sessionId && cmdRow.target_id === targetId && cmdRow.kind === kind && cmdRow.status === 'applied';
      return { accepted: alreadyDone, ...(alreadyDone ? {} : { fenced_reason: fc.code }), kill: false };
    }
    return { accepted: false, fenced_reason: fc.code, kill: true };
  }
  store
    .prepareStatement("UPDATE relay_v2_commands SET attempt_expires_at = ?, updated_at = ? WHERE command_id = ? AND status = 'leased' AND attempt_token = ?")
    .run(nextAttemptIso, nowIso, commandId, attemptToken);
  return { accepted: true, lease_expires_at: nextAttemptIso, kill: false };
}
