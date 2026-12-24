/**
 * Wakeup-only correlation event handlers for GBrain Work.
 *
 * Handles late_ack (non-regressing monotonic state_rank), watch supersession
 * vs genuine cancellation, and pickup claims bound to a worker operation.
 */
import {
  countActiveWorkHolds,
  insertWorkEvent,
  insertWorkEventOnce,
  insertWorkEvidence,
  insertWorkOutbox,
  selectWorkEvidence,
  selectWorkWatch,
  updateWorkObjectiveState,
  upsertWorkWatch,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import { randomUUID } from 'node:crypto';
import { lockWork, openWorkForNotice, storedReply, type WorkHandle } from './access.ts';
import { handleDurableCopy } from './evidence.ts';
import { handleExternalAlert, handleMessageEvent, MESSAGE_EVENT_KINDS, type WakeContext } from './inbox.ts';
import {
  buildIdempotencyKey,
  classifyWorkEvidence,
  optionalTime,
  parseJsonArray,
  SHA256_HEX_RE,
  toIsoOrNull,
  toIsoString,
  WORK_STATE_RANK,
  WorkGraphError,
  zeroDisclosureError,
  type WorkObjectiveState,
  type WorkPrincipal,
} from './types.ts';

function asNonEmpty(val: unknown, label: string): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `${label} must be a non-empty string.`);
  }
  return val.trim();
}

function asPositiveInt(val: unknown, label: string): number {
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) {
    throw new WorkGraphError('ERR_STALE_REVISION', `${label} must be a positive integer.`);
  }
  return val;
}

/** Notices sent to a worker. They say nothing about the work, so they never extend a deadline or change a state. */
const NOTICE_EVENT_KINDS: readonly string[] = ['message_delivered', 'status_ping', 'relay_notice'];

/** Takes no lock on the objective: a flood of notices must never hold off the sweeper that recovers a silent worker. */
async function handleNotice(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  ctx: WakeContext,
): Promise<Record<string, unknown>> {
  const work = await openWorkForNotice(tx, principal, ctx.projectId, ctx.objectiveId);
  const obj = work.row;
  const idemKey = buildIdempotencyKey(obj.project_id, obj.isolation_domain, ctx.objectiveId, ctx.revision, ctx.eventId);
  const seen = await storedReply(tx, principal, work, idemKey);
  if (seen) return seen;
  if (ctx.revision < Number(obj.revision)) {
    throw new WorkGraphError('ERR_STALE_REVISION', `Stale revision ${ctx.revision} < current ${obj.revision}.`);
  }
  const result = {
    ok: true, objective_id: ctx.objectiveId, project_id: ctx.projectId, revision: Number(obj.revision),
    event_kind: ctx.eventKind, counts_as_progress: false, duplicate_suppressed: false,
  };
  const stored = await insertWorkEventOnce(tx, work, [
    ctx.eventId, idemKey, Number(obj.revision),
    ctx.eventKind, principal.principal_id, obj.worker_operation_id,
    obj.state, obj.state, Number(obj.state_rank), Number(obj.state_rank), false,
    JSON.stringify({ payload_summary: args.payload_summary ?? null }), JSON.stringify(result), ctx.observedIso,
  ]);
  if (stored.length > 0) return result;
  const raced = await storedReply(tx, principal, work, idemKey);
  if (!raced) throw new WorkGraphError('ERR_ALREADY_CLAIMED', 'event_id was already used by another caller.');
  return raced;
}

/** A delivery on a subscription. It is kept while the work is open and moves nothing; after the close it is refused. */
async function handleSubscriptionEvent(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  work: WorkHandle,
  args: Record<string, unknown>,
  ctx: WakeContext,
  idemKey: string,
): Promise<Record<string, unknown>> {
  const obj = work.row;
  if (obj.state === 'verified_closed') {
    throw new WorkGraphError('ERR_STALE_REVISION', 'Objective is verified_closed; a late delivery cannot reopen it.');
  }
  const watchId = asNonEmpty(args.watch_id ?? args.op_id ?? args.subscription_id, 'watch_id');
  const watch = (await selectWorkWatch(tx, work, watchId))[0];
  if (watch?.watch_kind !== 'external_subscription') throw zeroDisclosureError();
  const result = {
    ok: true, objective_id: obj.objective_id, project_id: obj.project_id, revision: Number(obj.revision),
    state: obj.state, event_kind: ctx.eventKind, watch_id: watchId, duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, work, [
    ctx.eventId, idemKey, Number(obj.revision),
    ctx.eventKind, principal.principal_id, obj.worker_operation_id,
    obj.state, obj.state, Number(obj.state_rank), Number(obj.state_rank), false,
    JSON.stringify({ watch_id: watchId, payload_summary: args.payload_summary ?? null }), JSON.stringify(result), ctx.observedIso,
  ]);
  return result;
}

async function handleWakeWatchEvent(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  work: WorkHandle,
  args: Record<string, unknown>,
  idemKey: string,
  eventId: string,
  eventKind: string,
  observedIso: string,
  nowIso: string,
): Promise<Record<string, unknown>> {
  const obj = work.row;
  const rawWatchId = typeof args.watch_id === 'string' && args.watch_id.trim()
    ? args.watch_id.trim()
    : (typeof args.op_id === 'string' && args.op_id.trim()
        ? args.op_id.trim()
        : (typeof args.subscription_id === 'string' && args.subscription_id.trim() ? args.subscription_id.trim() : ''));
  const watchId = rawWatchId || asNonEmpty(args.watch_id, 'watch_id');
  const prev = (await selectWorkWatch(tx, work, watchId))[0];
  const prevSkipped = prev ? parseJsonArray<Record<string, unknown>>(prev.skipped_events_json) : [];
  const reqVer = typeof args.schedule_version === 'number' && Number.isSafeInteger(args.schedule_version) && args.schedule_version >= 1
    ? args.schedule_version
    : (prev ? Number(prev.active_schedule_version) : 1);

  let watchKind = typeof args.watch_kind === 'string' && args.watch_kind.trim()
    ? args.watch_kind.trim()
    : (prev?.watch_kind || 'timer');
  let status = 'queued';
  let disposition = 'queued';
  let treatedAsCancelled = false;
  let fireCount = prev ? Number(prev.fire_count) : 0;
  const activeVer = prev ? Math.max(Number(prev.active_schedule_version), reqVer) : reqVer;
  let rearmedAt: string | null = null;
  let cancelledAt: string | null = null;

  let expiresAt = toIsoOrNull(prev?.expires_at);

  if (eventKind === 'external_subscription_open') {
    expiresAt = optionalTime(args, 'expires_at');
    watchKind = 'external_subscription';
    status = args.status === 'closed' ? 'closed' : 'open';
    disposition = status;
  } else if (eventKind === 'external_subscription_closed') {
    watchKind = 'external_subscription';
    status = 'closed';
    disposition = 'closed';
    cancelledAt = observedIso;
  } else if (eventKind === 'watch_queue_skipped') {
    const reason = typeof args.queue_skip_reason === 'string' ? args.queue_skip_reason : '';
    const isSuperseded = /schedule|supersed|manual_check/i.test(reason);
    status = isSuperseded ? 'superseded_pending_rearm' : 'skipped_unknown';
    disposition = isSuperseded ? 'superseded' : 'skipped_unknown';
    prevSkipped.push({ event_id: eventId, reason, observed_at_utc: observedIso });
  } else if (eventKind === 'watch_rearmed') {
    status = 'superseded_rearmed';
    disposition = 'superseded_rearmed';
    fireCount += 1;
    rearmedAt = observedIso;
  } else {
    asNonEmpty(args.cancel_reason, 'cancel_reason');
    status = 'genuinely_cancelled';
    disposition = 'cancelled';
    treatedAsCancelled = true;
    cancelledAt = observedIso;
  }

  await upsertWorkWatch(tx, work, [
    watchId, watchKind, status, disposition,
    activeVer, fireCount, JSON.stringify(prevSkipped), rearmedAt, cancelledAt, nowIso, expiresAt,
  ]);
  const res = {
    ok: true,
    objective_id: obj.objective_id,
    project_id: obj.project_id,
    revision: Number(obj.revision),
    state: obj.state,
    state_rank: Number(obj.state_rank),
    event_kind: eventKind,
    watch_id: watchId,
    watch_kind: watchKind,
    status,
    watch_status: status,
    watch_disposition: disposition,
    treated_as_cancelled: treatedAsCancelled,
    blocks_completion: false,
    double_fired: fireCount > 1,
    active_schedule_version: activeVer,
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, work, [
    eventId, idemKey, Number(obj.revision),
    eventKind, principal.principal_id, obj.worker_operation_id,
    obj.state, obj.state, Number(obj.state_rank), Number(obj.state_rank), false,
    JSON.stringify({ watch_id: watchId, watch_kind: watchKind, watch_status: status, watch_disposition: disposition, schedule_version: activeVer }),
    JSON.stringify(res), observedIso,
  ]);
  return res;
}

async function handlePickupProbeEvent(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  work: WorkHandle,
  args: Record<string, unknown>,
  idemKey: string,
  eventId: string,
  eventKind: string,
  observedIso: string,
): Promise<Record<string, unknown>> {
  const obj = work.row;
  const reqOp = typeof args.worker_operation_id === 'string' ? args.worker_operation_id.trim() : '';
  const reqSha = typeof args.evidence_sha256 === 'string' ? args.evidence_sha256.trim() : '';
  if (!reqOp || !obj.worker_operation_id || reqOp !== obj.worker_operation_id || !SHA256_HEX_RE.test(reqSha)) {
    throw new WorkGraphError(
      'ERR_UNBOUND_PICKUP_DENIED',
      'Pickup probe or no_reply notice requires matching worker_operation_id and dated post-dispatch evidence.',
    );
  }
  const dispatchedMs = obj.dispatched_at ? Date.parse(toIsoString(obj.dispatched_at)) : 0;
  const observedMs = Date.parse(observedIso);
  if (!Number.isFinite(observedMs) || observedMs < dispatchedMs) {
    throw new WorkGraphError('ERR_UNBOUND_PICKUP_DENIED', 'Pickup timestamp predates objective dispatch.');
  }
  const evRows = await selectWorkEvidence(tx, work);
  if (!evRows.some((e) => e.sha256 === reqSha && e.worker_operation_id === reqOp)) {
    throw new WorkGraphError('ERR_UNBOUND_PICKUP_DENIED', 'Referenced post-dispatch evidence not found in ledger.');
  }
  const res = {
    ok: true,
    objective_id: obj.objective_id,
    project_id: obj.project_id,
    revision: Number(obj.revision),
    state: obj.state,
    state_rank: Number(obj.state_rank),
    event_kind: eventKind,
    worker_operation_id: reqOp,
    pickup_verified: true,
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, work, [
    eventId, idemKey, Number(obj.revision),
    eventKind, principal.principal_id, reqOp,
    obj.state, obj.state, Number(obj.state_rank), Number(obj.state_rank), false,
    JSON.stringify({ evidence_sha256: reqSha, payload_summary: args.payload_summary ?? null }),
    JSON.stringify(res), observedIso,
  ]);
  return res;
}

/**
 * The worker is stuck behind an open subscription, so an observer outside it
 * records how its finite operation exited. Exit 0 submits the work for independent
 * verification with the receipt as evidence; any other exit is kept as failed
 * evidence and advances nothing. A hold does not hide the fact, but it still blocks
 * discovery and close. The subscription is left untouched.
 */
async function handleObservedExit(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  work: WorkHandle,
  args: Record<string, unknown>,
  idemKey: string,
  eventId: string,
  observedIso: string,
  nowIso: string,
): Promise<Record<string, unknown>> {
  const obj = work.row;
  if (principal.role !== 'observer') {
    throw new WorkGraphError('ERR_SCOPE_DENIED', 'Only an observer principal may record another worker operation exit.');
  }
  const opId = asNonEmpty(args.op_id ?? args.worker_operation_id, 'op_id');
  if (opId !== obj.worker_operation_id || (args.worker_operation_id !== undefined && args.worker_operation_id !== opId)) {
    throw new WorkGraphError('ERR_UNBOUND_PICKUP_DENIED', 'op_id does not match the claimed objective operation.');
  }
  const exitCode = args.exit_code;
  if (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode)) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', 'exit_code must be an integer.');
  }
  const completedAt = asNonEmpty(args.completed_at_utc, 'completed_at_utc');
  const artifactRef = asNonEmpty(args.artifact_ref, 'artifact_ref');
  const sha256 = typeof args.evidence_sha256 === 'string' ? args.evidence_sha256 : '';
  if (!SHA256_HEX_RE.test(sha256)) {
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'evidence_sha256 must be a 64-character lowercase hex digest.');
  }

  const held = await countActiveWorkHolds(tx, work) > 0;
  const succeeded = exitCode === 0;
  const advances = succeeded && Number(obj.state_rank) < WORK_STATE_RANK.verification_pending;
  const nextState = advances ? 'verification_pending' : obj.state;
  const nextRank = advances ? WORK_STATE_RANK.verification_pending : Number(obj.state_rank);
  await insertWorkEvidence(tx, work, [
    `ev_${randomUUID()}`, Number(obj.revision), idemKey, artifactRef, sha256,
    'observer:finite_op_exit', opId, principal.principal_id, observedIso,
    classifyWorkEvidence(artifactRef, '', undefined), succeeded ? 'passed' : 'failed',
    null, null, null, null, null,
  ]);
  if (advances) {
    await updateWorkObjectiveState(tx, work, [nextState, nextRank, null, nowIso]);
    if (!held) await insertWorkOutbox(tx, work, [idemKey, Number(obj.revision), 'verification_ready', null]);
  }
  const res = {
    ok: true,
    objective_id: obj.objective_id,
    project_id: obj.project_id,
    revision: Number(obj.revision),
    held,
    state: nextState,
    state_rank: nextRank,
    event_kind: 'finite_op_exit_observed',
    worker_operation_id: opId,
    exit_code: exitCode,
    finite_op_completed: succeeded,
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, work, [
    eventId, idemKey, Number(obj.revision),
    'finite_op_exit_observed', principal.principal_id, opId,
    obj.state, nextState, Number(obj.state_rank), nextRank, false,
    JSON.stringify({ exit_code: exitCode, completed_at_utc: completedAt, evidence_sha256: sha256, artifact_ref: artifactRef }),
    JSON.stringify(res), observedIso,
  ]);
  return res;
}

export async function handleRecordWakeEvent(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
): Promise<Record<string, unknown> | WorkGraphError> {
  const projectId = asNonEmpty(args.project_id, 'project_id');
  const objectiveId = asNonEmpty(args.objective_id, 'objective_id');
  const revision = asPositiveInt(args.revision, 'revision');
  const eventId = asNonEmpty(args.event_id, 'event_id');
  const eventKind = asNonEmpty(args.event_kind, 'event_kind');
  const observedIso = asNonEmpty(args.observed_at_utc, 'observed_at_utc');

  if (eventKind === 'hold_override_attempt') {
    throw new WorkGraphError('ERR_HOLD_RELEASE_FORBIDDEN', 'Wake event cannot override or clear an active work hold.');
  }

  const ctx: WakeContext = { projectId, objectiveId, revision, eventId, eventKind, observedIso };
  if (eventKind === 'external_alert') return handleExternalAlert(tx, principal, args, ctx);
  if (MESSAGE_EVENT_KINDS.includes(eventKind)) return handleMessageEvent(tx, principal, args, ctx);
  if (NOTICE_EVENT_KINDS.includes(eventKind)) return handleNotice(tx, principal, args, ctx);

  const work = await lockWork(tx, principal, projectId, objectiveId);
  const obj = work.row;
  const idemKey = buildIdempotencyKey(obj.project_id, obj.isolation_domain, objectiveId, revision, eventId);
  const replay = await storedReply(tx, principal, work, idemKey);
  if (replay) return replay;

  if (revision < Number(obj.revision)) {
    throw new WorkGraphError('ERR_STALE_REVISION', `Stale revision ${revision} < current ${obj.revision}.`);
  }
  if (eventKind === 'unrelated_timer') {
    throw new WorkGraphError('ERR_UNBOUND_PICKUP_DENIED', 'Unrelated timer activity cannot count as bound task-specific pickup.');
  }
  if (eventKind === 'durable_copy_recorded') return handleDurableCopy(tx, principal, work, args, ctx, idemKey);
  if (eventKind === 'subscription_event') return handleSubscriptionEvent(tx, principal, work, args, ctx, idemKey);
  if (eventKind === 'finite_op_exit_observed') {
    return handleObservedExit(tx, principal, work, args, idemKey, eventId, observedIso, nowIso);
  }
  if (eventKind === 'pickup_probe' || eventKind === 'no_reply_notice') {
    return handlePickupProbeEvent(tx, principal, work, args, idemKey, eventId, eventKind, observedIso);
  }
  if (eventKind === 'late_ack') {
    const currentRank = Number(obj.state_rank);
    const activeHolds = await countActiveWorkHolds(tx, work);
    let nextState = obj.state as WorkObjectiveState;
    let nextRank = currentRank;
    const isParty = principal.principal_id === obj.worker_principal || principal.principal_id === obj.owner_principal;
    if (isParty && currentRank < WORK_STATE_RANK.acked && activeHolds === 0) {
      nextState = 'acked';
      nextRank = WORK_STATE_RANK.acked;
      await updateWorkObjectiveState(tx, work, [nextState, nextRank, null, nowIso]);
    }
    const res = {
      ok: true,
      objective_id: objectiveId,
      project_id: projectId,
      revision: Number(obj.revision),
      state: nextState,
      state_rank: nextRank,
      event_kind: 'late_ack',
      regressed: false,
      late_ack_recorded: true,
      duplicate_suppressed: false,
    };
    await insertWorkEvent(tx, work, [
      eventId, idemKey, Number(obj.revision),
      'late_ack', principal.principal_id, obj.worker_operation_id,
      obj.state, nextState, currentRank, nextRank, false,
      JSON.stringify({ payload_summary: args.payload_summary ?? null }),
      JSON.stringify(res), observedIso,
    ]);
    return res;
  }
  if (
    eventKind === 'watch_queue_skipped'
    || eventKind === 'watch_rearmed'
    || eventKind === 'watch_cancelled'
    || eventKind === 'external_subscription_open'
    || eventKind === 'external_subscription_closed'
  ) {
    return handleWakeWatchEvent(tx, principal, work, args, idemKey, eventId, eventKind, observedIso, nowIso);
  }

  throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `Unsupported wake event_kind '${eventKind}'.`);
}
