/**
 * Authoritative transactional GBrain Postgres Work Graph store.
 *
 * All mutations commit inside single engine.transaction(tx => ...) blocks with
 * row-level locking (SELECT ... FOR UPDATE), optimistic revision CAS, unique
 * active-claim enforcement, scoped idempotency keys, monotonic state_rank,
 * immutable work_holds (ZERO MCP release path), and append-only work_events.
 *
 * Lease, grace, and token expiry are decided on the Postgres clock. Caller
 * timestamps are kept on events for audit only.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { hasPendingMigrations } from '../migrate-pending.ts';
import {
  countActiveWorkHolds,
  countWorkEvidence,
  deactivateActiveWorkClaims,
  insertWorkClaim,
  insertWorkEvent,
  insertWorkEvidence,
  insertWorkHold,
  insertWorkObjectiveIfAbsent,
  insertWorkOutbox,
  isActiveWorkPrincipalInProject,
  releaseWorkObjectiveForReclaim,
  revokeWorkPrincipalByTokenHash,
  selectActiveWorkClaim,
  selectActiveWorkHolds,
  selectWorkEventByIdempotencyKey,
  selectWorkEventsByKind,
  selectWorkEventsForObjective,
  selectWorkEvidence,
  selectWorkLateAcks,
  selectWorkObjective,
  selectWorkObjectiveForUpdate,
  selectWorkServerNow,
  selectWorkWatchesForObjective,
  updateWorkObjectiveClaim,
  updateWorkObjectiveGenerationClaim,
  updateWorkObjectiveState,
  updateWorkObjectiveVerifiedClose,
  updateWorkGrace,
  updateWorkProgress,
  upsertWorkPrincipal,
  type RawWorkEventRow,
  type RawWorkEvidenceRow,
  type RawWorkObjectiveRow,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import { selectInboxCursor } from '../engine-sql/work-graph-findings.ts';
import { handleListActionable } from './discovery.ts';
import { assertCloseable, isFinished, parseGateCounts, parseStorage } from './evidence.ts';
import { handleRecoverUnclaimed } from './recovery.ts';
import { handleCreateObjective, parseGraceSeconds } from './routing.ts';
import { computeStrandedCompletionState, deriveVerificationVerdict, handleShadowDiff } from './shadow.ts';
import { handleRecordWakeEvent } from './wake.ts';
import {
  assertPrincipalCanAccessObjective,
  assertPrincipalProjectForClaim,
  authenticateWorkPrincipal,
  hashWorkToken,
} from './auth.ts';
import {
  buildIdempotencyKey,
  classifyWorkEvidence,
  isProjectCoordinator,
  parseJsonArray,
  parseJsonObject,
  screenForbiddenToolAndArgs,
  SHA256_HEX_RE,
  toIsoOrNull,
  toIsoString,
  validatePinnedSkillRefs,
  WORK_STATE_RANK,
  WorkGraphError,
  zeroDisclosureError,
  type PinnedSkillRef,
  type WorkObjectiveState,
  type WorkPrincipal,
  type WorkPrincipalSeed,
} from './types.ts';

/** Test hook only: reachable from in-process callers, never from a tool argument, flag, or environment variable. */
export interface WorkStoreClock {
  now?: () => Date;
}

function asNonEmptyString(val: unknown, label: string, code: WorkGraphError['code'] = 'ERR_ADMIN_ACTION_DENIED'): string {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new WorkGraphError(code, `${label} must be a non-empty string.`);
  }
  return val.trim();
}

function asPositiveInt(val: unknown, label: string): number {
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1) {
    throw new WorkGraphError('ERR_STALE_REVISION', `${label} must be a positive integer.`);
  }
  return val;
}

function cachedResultIfMatching(
  existing: RawWorkEventRow | undefined,
  principal: WorkPrincipal,
  projectId: string,
  objectiveId: string,
): Record<string, unknown> | null {
  if (!existing) return null;
  if (
    existing.actor_principal !== principal.principal_id
    || existing.project_id !== projectId
    || existing.objective_id !== objectiveId
  ) {
    return null;
  }
  const prev = parseJsonObject(existing.result_json);
  return { ...prev, duplicate_suppressed: true };
}

/** Finishes any pending schema upgrade before serving: an interrupted one leaves the tables in place at the old version. */
export async function ensureWorkGraphBootstrapped(engine: BrainEngine): Promise<void> {
  if (await hasPendingMigrations(engine)) await engine.initSchema({ ifNeeded: true });
}

export async function seedWorkPrincipals(
  engine: BrainEngine,
  seeds: readonly WorkPrincipalSeed[],
): Promise<void> {
  await engine.transaction(async (tx) => {
    for (const s of seeds) {
      const hash = hashWorkToken(s.raw_token);
      const params: [
        string, string, string, string[], string[],
        string | null, string | null, string | null, string | null, string | null, boolean,
      ] = [
        hash,
        s.principal_id,
        s.role ?? 'worker',
        [...s.scopes],
        [...(s.isolation_domains ?? [])],
        s.project_id ?? null,
        s.task_id ?? null,
        s.objective_id ?? null,
        s.thread_id ?? null,
        s.expires_at ?? null,
        s.revoked === true,
      ];
      await upsertWorkPrincipal(tx, params);
    }
  });
}

export async function revokeWorkPrincipalToken(engine: BrainEngine, rawToken: string): Promise<void> {
  await revokeWorkPrincipalByTokenHash(engine, hashWorkToken(rawToken));
}

function resolveLeaseExpiryIso(activeClaim: { lease_expires_at: unknown } | undefined, obj: RawWorkObjectiveRow): string | null {
  if (activeClaim?.lease_expires_at != null) return toIsoString(activeClaim.lease_expires_at);
  return toIsoOrNull(obj.next_deadline_utc);
}

function isLeaseExpiredAt(
  leaseExpiresIso: string | null,
  obj: RawWorkObjectiveRow,
  evidence: readonly RawWorkEvidenceRow[],
  nowMs: number,
): boolean {
  if (!leaseExpiresIso || obj.state === 'verified_closed' || Number(obj.state_rank) < WORK_STATE_RANK.claimed) {
    return false;
  }
  // Finished work waits on a verifier, not on its worker, so its lease no longer matters.
  if (obj.state === 'verification_pending' && isFinished(obj, evidence)) return false;
  const expMs = Date.parse(leaseExpiresIso);
  return Number.isFinite(expMs) && nowMs >= expMs;
}

async function handleGetStatus(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowMs: number,
): Promise<Record<string, unknown>> {
  const projectId = asNonEmptyString(args.project_id, 'project_id');
  const objectiveId = asNonEmptyString(args.objective_id, 'objective_id');
  const rows = await selectWorkObjective(tx, objectiveId);
  const obj = assertPrincipalCanAccessObjective(principal, projectId, rows[0]);
  const [holds, evidence, lateAckEvents, activeClaims, allEvents, watches, inboxCursor] = await Promise.all([
    selectActiveWorkHolds(tx, objectiveId),
    selectWorkEvidence(tx, objectiveId),
    selectWorkLateAcks(tx, objectiveId),
    selectActiveWorkClaim(tx, objectiveId),
    selectWorkEventsForObjective(tx, objectiveId),
    selectWorkWatchesForObjective(tx, objectiveId),
    selectInboxCursor(tx, objectiveId),
  ]);
  const failedEvents = allEvents.filter((ev) => ev.event_kind === 'verification_failed');
  const recoveryEvents = allEvents.filter((ev) => ev.event_kind === 'unbound_pickup_recovery');
  const verificationVerdict = deriveVerificationVerdict(obj, allEvents);
  const stranded = computeStrandedCompletionState(obj, watches, allEvents);
  const leaseExpiresAt = resolveLeaseExpiryIso(activeClaims[0], obj);
  const leaseExpired = isLeaseExpiredAt(leaseExpiresAt, obj, evidence, nowMs);
  return {
    ok: true,
    objective_id: obj.objective_id,
    project_id: obj.project_id,
    isolation_domain: obj.isolation_domain,
    revision: Number(obj.revision),
    state: obj.state,
    state_rank: Number(obj.state_rank),
    owner_principal: obj.owner_principal,
    worker_principal: obj.worker_principal,
    verified_by: obj.verifier_principal,
    thread_id: obj.thread_id,
    worker_operation_id: obj.worker_operation_id,
    next_action_owner: obj.next_action_owner,
    next_deadline_utc: toIsoOrNull(obj.next_deadline_utc),
    lease_expires_at: leaseExpiresAt,
    lease_expired: leaseExpired,
    reclaimable: obj.state === 'unclaimed' || leaseExpired,
    server_now_utc: new Date(nowMs).toISOString(),
    dispatched_at: toIsoOrNull(obj.dispatched_at),
    last_progress_at: toIsoOrNull(obj.last_progress_at),
    progress_deadline_at: toIsoOrNull(obj.progress_deadline_at),
    progress_grace_seconds: obj.progress_grace_seconds === null ? null : Number(obj.progress_grace_seconds),
    depends_on: obj.depends_on,
    inbox_cursor: inboxCursor,
    closed_at: toIsoOrNull(obj.closed_at),
    verification_verdict: verificationVerdict,
    finite_op_completed: stranded.finite_op_completed,
    open_external_subscriptions: stranded.open_external_subscriptions,
    open_external_subscription_items: stranded.open_external_subscription_items,
    stranded_completion_detected: stranded.stranded_completion_detected,
    telemetry: stranded.telemetry,
    pickup_grace_seconds: Number(obj.pickup_grace_seconds),
    pinned_skill_refs: parseJsonArray<PinnedSkillRef>(obj.pinned_skill_refs),
    effect_count: Number(obj.effect_count),
    active_holds: holds.map((h) => ({
      hold_id: h.hold_id,
      reason: h.reason,
      hold_kind: h.hold_kind,
      waiting_on: h.waiting_on,
      placed_by_principal: h.placed_by_principal,
      created_at: toIsoString(h.created_at),
    })),
    evidence_count: evidence.length,
    evidence: evidence.map((e) => ({
      evidence_id: e.evidence_id,
      artifact_ref: e.artifact_ref,
      sha256: e.sha256,
      provenance: e.provenance,
      evidence_kind: e.evidence_kind,
      verification_result: e.verification_result,
      eligible_count: e.eligible_count,
      failure_count: e.failure_count,
      gate_status: e.gate_status,
      storage_kind: e.storage_kind,
      storage_expires_at: toIsoOrNull(e.storage_expires_at),
      revision: Number(e.revision),
      worker_operation_id: e.worker_operation_id,
      attached_by_principal: e.attached_by_principal,
      observed_at_utc: toIsoString(e.observed_at_utc),
      created_at: toIsoString(e.created_at),
    })),
    durable_copies: allEvents.filter((ev) => ev.event_kind === 'durable_copy_recorded').map((ev) => {
      const p = parseJsonObject(ev.payload_json);
      return {
        artifact_sha256: p.artifact_sha256,
        durable_ref: p.durable_ref,
        durable_sha256: p.durable_sha256,
        recorded_by: ev.actor_principal,
        recorded_at: toIsoString(ev.created_at),
      };
    }),
    late_acks: lateAckEvents.map((ev) => ({
      event_id: ev.event_id,
      observed_at_utc: toIsoOrNull(ev.observed_at_utc),
      payload_summary: parseJsonObject(ev.payload_json).payload_summary ?? null,
      recorded_at: toIsoString(ev.created_at),
    })),
    verification_failures: failedEvents.map((ev) => {
      const p = parseJsonObject(ev.payload_json);
      return {
        event_id: ev.event_id,
        revision: Number(ev.revision),
        rejected_by: ev.actor_principal,
        defect_reason: p.defect_reason ?? p.failure_reason ?? null,
        failure_reason: p.failure_reason ?? p.defect_reason ?? null,
        verification_summary: p.verification_summary ?? null,
        verified_evidence_sha256: p.verified_evidence_sha256 ?? null,
        failed_worker_principal: p.failed_worker_principal ?? null,
        recorded_at: toIsoString(ev.created_at),
      };
    }),
    unbound_pickup_recoveries: recoveryEvents.map((ev) => {
      const p = parseJsonObject(ev.payload_json);
      return {
        event_id: ev.event_id,
        revision: Number(ev.revision),
        existing_owner: p.existing_owner ?? null,
        timestamps: p.timestamps ?? null,
        recorded_at: toIsoString(ev.created_at),
      };
    }),
    closed: obj.state === 'verified_closed',
  };
}

async function handleGetDecisionContext(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const projectId = asNonEmptyString(args.project_id, 'project_id');
  const objectiveId = asNonEmptyString(args.objective_id, 'objective_id');
  const rows = await selectWorkObjective(tx, objectiveId);
  const obj = assertPrincipalCanAccessObjective(principal, projectId, rows[0]);
  return {
    ok: true,
    objective_id: obj.objective_id,
    project_id: obj.project_id,
    isolation_domain: obj.isolation_domain,
    authority_level: obj.authority_level || 'context_only',
    native_approval_granted: false,
    pinned_skill_refs: parseJsonArray<PinnedSkillRef>(obj.pinned_skill_refs),
    decision_context: parseJsonObject(obj.decision_context),
  };
}

const WORK_CLAIM_MODES = ['claim', 'reclaim_expired', 'supersede_instruction', 'recover_unbound_pickup', 'recover_stalled_progress'] as const;
type WorkClaimMode = (typeof WORK_CLAIM_MODES)[number];

/** Each sweep that frees work writes one of these at the revision it produced. */
const RECOVERY_KIND_BY_MODE: Readonly<Partial<Record<WorkClaimMode, string>>> = {
  recover_unbound_pickup: 'unbound_pickup_recovery',
  recover_stalled_progress: 'stalled_progress_recovery',
};

function parseClaimMode(args: Record<string, unknown>): WorkClaimMode {
  if (args.supersede_instruction === true) return 'supersede_instruction';
  if (typeof args.reclaim_reason === 'string' && args.reclaim_reason.trim().length > 0) {
    const reason = args.reclaim_reason.trim();
    if (reason === 'expired_lease') return 'reclaim_expired';
    if (reason === 'superseded_instruction') return 'supersede_instruction';
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `Invalid work_claim reclaim_reason '${reason}'.`);
  }
  if (typeof args.claim_mode === 'string' && args.claim_mode.trim().length > 0) {
    const mode = args.claim_mode.trim();
    const known = WORK_CLAIM_MODES.find((m) => m === mode);
    if (known) return known;
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `Invalid work_claim claim_mode '${mode}'.`);
  }
  return 'claim';
}

interface ResolvedClaimTransition {
  eventKind: 'claim' | 'claim_reclaimed' | 'instruction_superseded' | 'claim_recovered';
  deactivatePriorClaims: boolean;
  preserveSingleEffect: boolean;
  extraPayload: Record<string, unknown>;
  extraResult: Record<string, unknown>;
}

async function resolveClaimTransition(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  obj: RawWorkObjectiveRow,
  claimMode: WorkClaimMode,
  args: Record<string, unknown>,
  nowMs: number,
): Promise<ResolvedClaimTransition> {
  const currentRank = Number(obj.state_rank);
  const currentRev = Number(obj.revision);
  if (obj.state === 'verified_closed') {
    throw new WorkGraphError('ERR_STALE_REVISION', 'Objective is already verified_closed and cannot be reclaimed or superseded.');
  }

  if (currentRank < WORK_STATE_RANK.claimed) {
    if (claimMode === 'reclaim_expired') {
      throw new WorkGraphError('ERR_STALE_REVISION', 'Objective has no active claim lease to reclaim.');
    }
    const recoveries = [
      ...await selectWorkEventsByKind(tx, obj.objective_id, 'unbound_pickup_recovery'),
      ...await selectWorkEventsByKind(tx, obj.objective_id, 'stalled_progress_recovery'),
    ];
    const recoveryEv = recoveries.find((ev) => Number(ev.revision) === currentRev);
    const requiredKind = RECOVERY_KIND_BY_MODE[claimMode];
    if (requiredKind && recoveryEv?.event_kind !== requiredKind) {
      throw new WorkGraphError('ERR_UNBOUND_PICKUP_DENIED', `No ${requiredKind} exists at the current revision.`);
    }
    if (recoveryEv) {
      const prevTs = parseJsonObject(parseJsonObject(recoveryEv.payload_json).timestamps);
      const timestamps = { ...prevTs, recovered_claim_at: new Date(nowMs).toISOString() };
      return {
        eventKind: 'claim_recovered',
        deactivatePriorClaims: true,
        preserveSingleEffect: true,
        extraPayload: { recovery_key: recoveryEv.idempotency_key, timestamps },
        extraResult: {
          [recoveryEv.event_kind === 'stalled_progress_recovery' ? 'recovered_stalled_progress' : 'recovered_unbound_pickup']: true,
          timestamps,
        },
      };
    }
    return {
      eventKind: 'claim',
      deactivatePriorClaims: false,
      preserveSingleEffect: false,
      extraPayload: {},
      extraResult: {},
    };
  }

  if (claimMode === 'supersede_instruction') {
    if (!isProjectCoordinator(principal, obj.project_id)) {
      throw new WorkGraphError('ERR_TAKEOVER_FORBIDDEN', 'Only a captain or liaison pinned to this project may supersede a live claim.');
    }
    const supersedeReason = typeof args.supersede_reason === 'string' && args.supersede_reason.trim()
      ? args.supersede_reason.trim()
      : 'instruction_superseded';
    const instructionRef = typeof args.instruction_ref === 'string' && args.instruction_ref.trim()
      ? args.instruction_ref.trim()
      : null;
    const supersedesRevision = typeof args.supersedes_revision === 'number' ? args.supersedes_revision : currentRev;
    return {
      eventKind: 'instruction_superseded',
      deactivatePriorClaims: true,
      preserveSingleEffect: false,
      extraPayload: {
        previous_revision: currentRev,
        supersedes_revision: supersedesRevision,
        instruction_ref: instructionRef,
        superseded_worker_principal: obj.worker_principal,
        superseded_worker_operation_id: obj.worker_operation_id,
        supersede_reason: supersedeReason,
      },
      extraResult: {
        superseded_instruction: true,
        previous_revision: currentRev,
        supersedes_revision: supersedesRevision,
        instruction_ref: instructionRef,
        previous_worker_principal: obj.worker_principal,
        supersede_reason: supersedeReason,
      },
    };
  }

  const activeClaim = (await selectActiveWorkClaim(tx, obj.objective_id))[0];
  const leaseExpiresIso = resolveLeaseExpiryIso(activeClaim, obj);
  const evidence = await selectWorkEvidence(tx, obj.objective_id);
  if (claimMode === 'reclaim_expired' && isLeaseExpiredAt(leaseExpiresIso, obj, evidence, nowMs)) {
    return {
      eventKind: 'claim_reclaimed',
      deactivatePriorClaims: true,
      preserveSingleEffect: false,
      extraPayload: {
        previous_revision: currentRev,
        previous_worker_principal: obj.worker_principal,
        previous_worker_operation_id: obj.worker_operation_id,
        expired_lease_at: leaseExpiresIso,
      },
      extraResult: {
        reclaimed_expired_lease: true,
        previous_revision: currentRev,
        previous_worker_principal: obj.worker_principal,
        generation: currentRev + 1,
      },
    };
  }

  throw new WorkGraphError(
    'ERR_ALREADY_CLAIMED',
    claimMode === 'reclaim_expired'
      ? 'Active claim lease has not expired on the server clock, or finished work is awaiting verification.'
      : 'Objective is already claimed at current revision. If its lease has expired, retry with reclaim_reason=expired_lease.',
  );
}

async function handleClaim(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
  nowMs: number,
): Promise<Record<string, unknown>> {
  const projectId = asNonEmptyString(args.project_id, 'project_id');
  const objectiveId = asNonEmptyString(args.objective_id, 'objective_id');
  const expectedRevision = asPositiveInt(args.expected_revision, 'expected_revision');
  const eventId = asNonEmptyString(args.event_id, 'event_id');
  const isolationDomain = asNonEmptyString(args.isolation_domain, 'isolation_domain');
  const threadId = asNonEmptyString(args.thread_id, 'thread_id');
  const nextActionOwner = asNonEmptyString(args.next_action_owner, 'next_action_owner');
  const nextDeadlineUtc = asNonEmptyString(args.next_deadline_utc, 'next_deadline_utc');
  const leaseExpiresAt = typeof args.lease_expires_at === 'string' && args.lease_expires_at.trim()
    ? args.lease_expires_at.trim()
    : nextDeadlineUtc;
  const rawState = typeof args.state_update === 'string' ? args.state_update : 'claimed';
  if (!['queued', 'claimed', 'assigned', 'acked'].includes(rawState)) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `Invalid work_claim state_update '${rawState}'.`);
  }
  const targetState = rawState as WorkObjectiveState;
  const claimMode = parseClaimMode(args);
  const pinnedRefs = validatePinnedSkillRefs(args.pinned_skill_refs);
  assertPrincipalProjectForClaim(principal, projectId, threadId, isolationDomain);
  if (principal.role === 'observer') {
    throw new WorkGraphError('ERR_SCOPE_DENIED', 'An observer records what other workers did and cannot claim work.');
  }
  const pickupGrace = args.pickup_grace_seconds === undefined ? null : parseGraceSeconds(args, 'pickup_grace_seconds');
  const progressGrace = args.progress_grace_seconds === undefined ? null : parseGraceSeconds(args, 'progress_grace_seconds');
  const assignee = args.assign_to_principal === undefined
    ? principal.principal_id
    : asNonEmptyString(args.assign_to_principal, 'assign_to_principal');
  if (assignee !== principal.principal_id) {
    if (!isProjectCoordinator(principal, projectId)) {
      throw new WorkGraphError('ERR_SCOPE_DENIED', 'Only a captain or liaison pinned to this project may assign work to another principal.');
    }
    if (!(await isActiveWorkPrincipalInProject(tx, [assignee, projectId, nowIso]))) {
      throw new WorkGraphError('ERR_NOT_FOUND_OR_DENIED', 'assign_to_principal is not an active worker in this project.');
    }
  }

  const idemKey = buildIdempotencyKey(isolationDomain, objectiveId, expectedRevision, eventId);
  const existingEv = (await selectWorkEventByIdempotencyKey(tx, idemKey))[0];
  const replay = cachedResultIfMatching(existingEv, principal, projectId, objectiveId);
  if (replay) return replay;

  if (expectedRevision === 1) {
    await insertWorkObjectiveIfAbsent(tx, [
      objectiveId,
      isolationDomain,
      projectId,
      principal.task_id,
      JSON.stringify(pinnedRefs),
      '{}',
    ]);
  }
  const locked = (await selectWorkObjectiveForUpdate(tx, objectiveId))[0];
  const obj = assertPrincipalCanAccessObjective(principal, projectId, locked);
  if (obj.isolation_domain !== isolationDomain) throw zeroDisclosureError();

  const existingAfterLock = (await selectWorkEventByIdempotencyKey(tx, idemKey))[0];
  const replayAfterLock = cachedResultIfMatching(existingAfterLock, principal, projectId, objectiveId);
  if (replayAfterLock) return replayAfterLock;

  const activeHolds = await countActiveWorkHolds(tx, objectiveId);
  if (activeHolds > 0) {
    throw new WorkGraphError('ERR_HOLD_RELEASE_FORBIDDEN', 'Active work hold blocks claim mutation.');
  }

  const currentRank = Number(obj.state_rank);
  const currentRev = Number(obj.revision);
  if (targetState === 'acked' && currentRank >= 5 && claimMode === 'claim') {
    const res = {
      ok: true,
      objective_id: obj.objective_id,
      project_id: obj.project_id,
      isolation_domain: obj.isolation_domain,
      revision: currentRev,
      state: obj.state,
      state_rank: currentRank,
      regressed: false,
      late_ack_recorded: true,
      effect_count: Number(obj.effect_count),
      duplicate_suppressed: false,
    };
    await insertWorkEvent(tx, [
      eventId, idemKey, objectiveId, obj.isolation_domain, projectId, currentRev,
      'late_ack', principal.principal_id, obj.worker_operation_id,
      obj.state, obj.state, currentRank, currentRank, false,
      JSON.stringify({ payload_summary: 'Late ACK via work_claim' }), JSON.stringify(res),
      typeof args.observed_at_utc === 'string' ? args.observed_at_utc : nowIso,
    ]);
    return res;
  }

  if (currentRev !== expectedRevision) {
    throw new WorkGraphError('ERR_STALE_REVISION', `Expected revision ${expectedRevision}, current revision is ${currentRev}.`);
  }

  if (obj.depends_on.length > 0 && !(await selectWorkEventByIdempotencyKey(tx, `unblock:${objectiveId}`))[0]) {
    throw new WorkGraphError('ERR_DEPENDENCY_OPEN', 'This work waits for prerequisites that are not all verified_closed yet; it is listed in unclaimed_ready once they are.');
  }

  const observedIso = typeof args.observed_at_utc === 'string' && args.observed_at_utc.trim()
    ? args.observed_at_utc.trim()
    : nowIso;
  const transition = await resolveClaimTransition(tx, principal, obj, claimMode, args, nowMs);

  const nextRev = currentRev + 1;
  const targetRank = WORK_STATE_RANK[targetState];
  const workerOpId = typeof args.worker_operation_id === 'string' && args.worker_operation_id.trim()
    ? args.worker_operation_id.trim()
    : `op_${eventId}`;
  const finalPinned = args.pinned_skill_refs !== undefined
    ? pinnedRefs
    : parseJsonArray<PinnedSkillRef>(obj.pinned_skill_refs);
  const decisionContextJson = args.decision_context && typeof args.decision_context === 'object' && !Array.isArray(args.decision_context)
    ? JSON.stringify(args.decision_context)
    : null;

  if (transition.deactivatePriorClaims) {
    await deactivateActiveWorkClaims(tx, objectiveId);
  }

  const updated = transition.deactivatePriorClaims || decisionContextJson !== null
    ? (await updateWorkObjectiveGenerationClaim(tx, [
        objectiveId, expectedRevision, nextRev, targetState, targetRank,
        principal.principal_id, assignee, threadId, workerOpId,
        nextActionOwner, nextDeadlineUtc, JSON.stringify(finalPinned), nowIso, nowIso,
        decisionContextJson, transition.preserveSingleEffect,
      ]))[0]
    : (await updateWorkObjectiveClaim(tx, [
        objectiveId, expectedRevision, nextRev, targetState, targetRank,
        principal.principal_id, assignee, threadId, workerOpId,
        nextActionOwner, nextDeadlineUtc, JSON.stringify(finalPinned), nowIso, nowIso,
      ]))[0];
  if (!updated) {
    throw new WorkGraphError('ERR_ALREADY_CLAIMED', 'Concurrent claim race lost.');
  }

  const assignedGrace = targetState === 'assigned' ? pickupGrace : null;
  if (assignedGrace !== null || progressGrace !== null) await updateWorkGrace(tx, [objectiveId, assignedGrace, progressGrace]);
  await insertWorkClaim(tx, [
    `clm_${randomUUID()}`,
    objectiveId,
    isolationDomain,
    projectId,
    expectedRevision,
    nextRev,
    idemKey,
    principal.principal_id,
    threadId,
    workerOpId,
    leaseExpiresAt,
  ]);

  const res = {
    ok: true,
    objective_id: updated.objective_id,
    project_id: updated.project_id,
    isolation_domain: updated.isolation_domain,
    revision: Number(updated.revision),
    state: updated.state,
    state_rank: Number(updated.state_rank),
    owner_principal: updated.owner_principal,
    worker_principal: updated.worker_principal,
    thread_id: updated.thread_id,
    worker_operation_id: updated.worker_operation_id,
    lease_expires_at: leaseExpiresAt,
    dispatched_at: toIsoOrNull(updated.dispatched_at),
    pinned_skill_refs: parseJsonArray<PinnedSkillRef>(updated.pinned_skill_refs),
    effect_count: Number(updated.effect_count),
    duplicate_suppressed: false,
    ...transition.extraResult,
  };
  await insertWorkEvent(tx, [
    eventId, idemKey, objectiveId, isolationDomain, projectId, nextRev,
    transition.eventKind, principal.principal_id, workerOpId,
    obj.state, updated.state, currentRank, Number(updated.state_rank), false,
    JSON.stringify({
      expected_revision: expectedRevision,
      thread_id: threadId,
      lease_expires_at: leaseExpiresAt,
      ...(typeof args.instruction_ref === 'string' && args.instruction_ref.trim() ? { instruction_ref: args.instruction_ref.trim() } : {}),
      ...transition.extraPayload,
    }),
    JSON.stringify(res),
    observedIso,
  ]);
  return res;
}

function nextStateForReport(
  obj: RawWorkObjectiveRow,
  reportKind: string,
  activeHolds: number,
  opSucceeded: boolean,
): { state: WorkObjectiveState; rank: number } {
  const currentState = obj.state as WorkObjectiveState;
  const currentRank = Number(obj.state_rank);
  if (reportKind === 'resume_from_dependency_block') {
    if (activeHolds > 0) {
      throw new WorkGraphError('ERR_HOLD_RELEASE_FORBIDDEN', 'Cannot resume objective while an active work hold exists.');
    }
    if (currentState !== 'blocked_or_hold') {
      return { state: currentState, rank: currentRank };
    }
    return { state: 'worker_running', rank: WORK_STATE_RANK.worker_running };
  }
  if (activeHolds > 0) {
    throw new WorkGraphError('ERR_HOLD_RELEASE_FORBIDDEN', 'Cannot advance or resume objective while an active work hold exists.');
  }
  if (reportKind === 'worker_started' || reportKind === 'progress' || reportKind === 'pr_opened') {
    if (currentRank >= WORK_STATE_RANK.worker_running) {
      return { state: currentState, rank: currentRank };
    }
    return { state: 'worker_running', rank: WORK_STATE_RANK.worker_running };
  }
  if (reportKind === 'verification_ready' || reportKind === 'finite_op_completed') {
    if (currentRank >= WORK_STATE_RANK.verified_closed || !opSucceeded) {
      return { state: currentState, rank: currentRank };
    }
    return { state: 'verification_pending', rank: WORK_STATE_RANK.verification_pending };
  }
  throw new WorkGraphError('ERR_SELF_CLOSE_FORBIDDEN', `Report kind '${reportKind}' cannot close or mutate objective.`);
}

/** Only the caller's own clock can be wrong here, so the refusal says what the dispatch and server times are. */
function assertReportFollowsDispatch(obj: RawWorkObjectiveRow, observedIso: string, nowIso: string): void {
  const observedMs = Date.parse(observedIso);
  if (!Number.isFinite(observedMs)) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', 'observed_at_utc must be an ISO 8601 time.');
  }
  const dispatchedAt = toIsoOrNull(obj.dispatched_at);
  if (dispatchedAt === null || observedMs >= Date.parse(dispatchedAt)) return;
  throw new WorkGraphError(
    'ERR_UNBOUND_PICKUP_DENIED',
    'observed_at_utc is earlier than this work was dispatched, so the report cannot be about this attempt. If your clock is slow, resend with server_now_utc.',
    { why: 'report_predates_dispatch', observed_at_utc: observedIso, dispatched_at: dispatchedAt, server_now_utc: nowIso },
  );
}

async function handleReport(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
): Promise<Record<string, unknown>> {
  const projectId = asNonEmptyString(args.project_id, 'project_id');
  const objectiveId = asNonEmptyString(args.objective_id, 'objective_id');
  const revision = asPositiveInt(args.revision, 'revision');
  const eventId = asNonEmptyString(args.event_id, 'event_id');
  const reportKind = asNonEmptyString(args.report_kind, 'report_kind');
  const workerOpId = asNonEmptyString(args.worker_operation_id, 'worker_operation_id', 'ERR_UNBOUND_PICKUP_DENIED');
  const observedIso = asNonEmptyString(args.observed_at_utc, 'observed_at_utc');
  const summary = asNonEmptyString(args.summary, 'summary');

  if (['independent_verified_close', 'verified_closed', 'close'].includes(reportKind)) {
    throw new WorkGraphError('ERR_SELF_CLOSE_FORBIDDEN', 'work_report can never close an objective; use independent work_verify_close.');
  }
  if (!['worker_started', 'progress', 'pr_opened', 'verification_ready', 'finite_op_completed', 'resume_from_dependency_block'].includes(reportKind)) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `Unsupported report_kind '${reportKind}'.`);
  }

  const locked = (await selectWorkObjectiveForUpdate(tx, objectiveId))[0];
  const obj = assertPrincipalCanAccessObjective(principal, projectId, locked);
  const idemKey = buildIdempotencyKey(obj.isolation_domain, objectiveId, revision, eventId);
  const replay = cachedResultIfMatching((await selectWorkEventByIdempotencyKey(tx, idemKey))[0], principal, projectId, objectiveId);
  if (replay) return replay;

  if (revision < Number(obj.revision)) {
    throw new WorkGraphError('ERR_STALE_REVISION', `Stale revision ${revision} < current ${obj.revision}.`);
  }
  if (!obj.worker_operation_id || obj.worker_operation_id !== workerOpId) {
    throw new WorkGraphError('ERR_UNBOUND_PICKUP_DENIED', 'worker_operation_id does not match the claimed objective operation.');
  }
  if (obj.worker_principal && obj.worker_principal !== principal.principal_id) {
    throw new WorkGraphError('ERR_UNBOUND_PICKUP_DENIED', 'Caller principal does not own the claimed objective.');
  }
  assertReportFollowsDispatch(obj, observedIso, nowIso);

  const activeHolds = await countActiveWorkHolds(tx, objectiveId);
  const next = nextStateForReport(obj, reportKind, activeHolds, args.exit_code === undefined || args.exit_code === 0);
  const updated = (await updateWorkObjectiveState(tx, [objectiveId, next.state, next.rank, null, nowIso]))[0]!;
  if (updated.state !== 'verified_closed') await updateWorkProgress(tx, [objectiveId, nowIso]);
  if (next.state === 'verification_pending' && obj.state !== 'verification_pending') {
    await insertWorkOutbox(tx, [idemKey, objectiveId, projectId, Number(updated.revision), 'verification_ready', null]);
  }
  const res = {
    ok: true,
    objective_id: updated.objective_id,
    project_id: updated.project_id,
    revision: Number(updated.revision),
    state: updated.state,
    state_rank: Number(updated.state_rank),
    report_kind: reportKind,
    worker_operation_id: workerOpId,
    effect_count: Number(updated.effect_count),
    duplicate_suppressed: false,
  };
  const reportPayload: Record<string, unknown> = { report_kind: reportKind, summary };
  if (args.pr_number !== undefined) reportPayload.pr_number = args.pr_number;
  if (typeof args.pr_sha === 'string' && args.pr_sha.trim()) reportPayload.pr_sha = args.pr_sha.trim();
  if (typeof args.commit_sha === 'string' && args.commit_sha.trim()) reportPayload.commit_sha = args.commit_sha.trim();
  if (typeof args.finite_op_completed === 'boolean') reportPayload.finite_op_completed = args.finite_op_completed;
  if (typeof args.exit_code === 'number') reportPayload.exit_code = args.exit_code;
  if (typeof args.completed_at_utc === 'string' && args.completed_at_utc.trim()) {
    reportPayload.completed_at_utc = args.completed_at_utc.trim();
    if (args.exit_code === 0) reportPayload.finite_op_completed = true;
  }
  await insertWorkEvent(tx, [
    eventId, idemKey, objectiveId, obj.isolation_domain, projectId, Number(updated.revision),
    `report:${reportKind}`, principal.principal_id, workerOpId,
    obj.state, updated.state, Number(obj.state_rank), Number(updated.state_rank), false,
    JSON.stringify(reportPayload), JSON.stringify(res), observedIso,
  ]);
  return res;
}

async function handleAttachEvidence(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const projectId = asNonEmptyString(args.project_id, 'project_id');
  const objectiveId = asNonEmptyString(args.objective_id, 'objective_id');
  const revision = asPositiveInt(args.revision, 'revision');
  const eventId = asNonEmptyString(args.event_id, 'event_id');
  const workerOpId = asNonEmptyString(args.worker_operation_id, 'worker_operation_id', 'ERR_UNBOUND_PICKUP_DENIED');
  const artifactRef = asNonEmptyString(args.artifact_ref, 'artifact_ref', 'ERR_MISSING_OR_INVALID_EVIDENCE');
  const sha256 = typeof args.sha256 === 'string' ? args.sha256 : '';
  const provenance = asNonEmptyString(args.provenance, 'provenance', 'ERR_MISSING_OR_INVALID_EVIDENCE');
  const observedIso = asNonEmptyString(args.observed_at_utc, 'observed_at_utc');

  if (!SHA256_HEX_RE.test(sha256)) {
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'sha256 must be a 64-character lowercase hex digest.');
  }

  const locked = (await selectWorkObjectiveForUpdate(tx, objectiveId))[0];
  const obj = assertPrincipalCanAccessObjective(principal, projectId, locked);
  const idemKey = buildIdempotencyKey(obj.isolation_domain, objectiveId, revision, eventId);
  const replay = cachedResultIfMatching((await selectWorkEventByIdempotencyKey(tx, idemKey))[0], principal, projectId, objectiveId);
  if (replay) return replay;

  if (revision < Number(obj.revision)) {
    throw new WorkGraphError('ERR_STALE_REVISION', `Stale revision ${revision} < current ${obj.revision}.`);
  }
  if (!obj.worker_operation_id || obj.worker_operation_id !== workerOpId) {
    throw new WorkGraphError('ERR_UNBOUND_PICKUP_DENIED', 'Evidence worker_operation_id does not match the claimed objective.');
  }
  if (obj.worker_principal && obj.worker_principal !== principal.principal_id) {
    throw new WorkGraphError('ERR_UNBOUND_PICKUP_DENIED', 'Caller principal does not own the claimed objective.');
  }

  const evidenceId = `ev_${randomUUID()}`;
  const evidenceKind = classifyWorkEvidence(artifactRef, provenance, args.evidence_kind);
  const verificationResult = args.verification_result === 'passed' || args.verification_result === 'failed' ? args.verification_result : null;
  if (args.verification_result !== undefined && verificationResult === null) {
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'verification_result must be passed or failed.');
  }
  const gate = parseGateCounts(args, evidenceKind, verificationResult);
  const storage = parseStorage(args);
  await insertWorkEvidence(tx, [
    evidenceId, objectiveId, projectId, Number(obj.revision), idemKey,
    artifactRef, sha256, provenance, workerOpId, principal.principal_id, observedIso, evidenceKind, verificationResult,
    gate.eligible, gate.failures, gate.status, storage.kind, storage.expiresAt,
  ]);
  const evidenceCount = await countWorkEvidence(tx, objectiveId);
  const res = {
    ok: true,
    objective_id: objectiveId,
    project_id: projectId,
    revision: Number(obj.revision),
    evidence_id: evidenceId,
    artifact_ref: artifactRef,
    sha256,
    evidence_kind: evidenceKind,
    verification_result: verificationResult,
    ...(gate.status === null ? {} : { gate_status: gate.status, passed: gate.status === 'passed' }),
    worker_operation_id: workerOpId,
    evidence_count: evidenceCount,
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, [
    eventId, idemKey, objectiveId, obj.isolation_domain, projectId, Number(obj.revision),
    'evidence_attached', principal.principal_id, workerOpId,
    obj.state, obj.state, Number(obj.state_rank), Number(obj.state_rank), false,
    JSON.stringify({ evidence_id: evidenceId, sha256, artifact_ref: artifactRef, provenance, evidence_kind: evidenceKind, verification_result: verificationResult, gate_status: gate.status, storage_kind: storage.kind }),
    JSON.stringify(res), observedIso,
  ]);
  return res;
}

async function handleBlock(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
): Promise<Record<string, unknown>> {
  const projectId = asNonEmptyString(args.project_id, 'project_id');
  const objectiveId = asNonEmptyString(args.objective_id, 'objective_id');
  const revision = asPositiveInt(args.revision, 'revision');
  const eventId = asNonEmptyString(args.event_id, 'event_id');
  const blockKind = asNonEmptyString(args.block_kind, 'block_kind');
  const reason = asNonEmptyString(args.reason, 'reason');
  const nextActionOwner = asNonEmptyString(args.next_action_owner, 'next_action_owner');

  if (blockKind === 'release_hold_attempt') {
    throw new WorkGraphError('ERR_HOLD_RELEASE_FORBIDDEN', 'Releasing or clearing an active hold via MCP is forbidden.');
  }
  if (!['protected_wait_or_hold', 'dependency_block', 'missing_evidence_unknown'].includes(blockKind)) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `Invalid block_kind '${blockKind}'.`);
  }

  const locked = (await selectWorkObjectiveForUpdate(tx, objectiveId))[0];
  const obj = assertPrincipalCanAccessObjective(principal, projectId, locked);
  const idemKey = buildIdempotencyKey(obj.isolation_domain, objectiveId, revision, eventId);
  const replay = cachedResultIfMatching((await selectWorkEventByIdempotencyKey(tx, idemKey))[0], principal, projectId, objectiveId);
  if (replay) return replay;

  if (revision < Number(obj.revision) || Number(obj.state_rank) >= WORK_STATE_RANK.verified_closed) {
    throw new WorkGraphError('ERR_STALE_REVISION', 'Cannot block at stale revision or after verified_closed.');
  }

  let holdId: string | null = null;
  const waitingOn = args.waiting_on ?? null;
  if (waitingOn !== null && (waitingOn !== 'owner_decision' || blockKind !== 'protected_wait_or_hold')) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', 'waiting_on must be owner_decision and needs block_kind protected_wait_or_hold.');
  }
  if (blockKind === 'protected_wait_or_hold') {
    holdId = typeof args.hold_id === 'string' && args.hold_id.trim() ? args.hold_id.trim() : `hold_${eventId}`;
    const placed = await insertWorkHold(tx, [holdId, objectiveId, projectId, reason, blockKind, principal.principal_id, waitingOn]);
    if (placed.length === 0) {
      const existing = (await selectActiveWorkHolds(tx, objectiveId)).find((h) => h.hold_id === holdId);
      if (existing?.waiting_on !== waitingOn) {
        throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', 'This hold_id was already used on this objective and this call would not place a hold; use a new hold_id.');
      }
    }
  }
  const activeHoldCount = await countActiveWorkHolds(tx, objectiveId);
  const targetRank = Math.max(Number(obj.state_rank), WORK_STATE_RANK.blocked_or_hold);
  const targetState: WorkObjectiveState = Number(obj.state_rank) > WORK_STATE_RANK.blocked_or_hold
    ? (obj.state as WorkObjectiveState)
    : 'blocked_or_hold';
  const updated = (await updateWorkObjectiveState(tx, [objectiveId, targetState, targetRank, nextActionOwner, nowIso]))[0]!;
  const res = {
    ok: true,
    objective_id: updated.objective_id,
    project_id: updated.project_id,
    revision: Number(updated.revision),
    state: updated.state,
    state_rank: Number(updated.state_rank),
    block_kind: blockKind,
    hold_id: holdId,
    active_hold_count: activeHoldCount,
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, [
    eventId, idemKey, objectiveId, obj.isolation_domain, projectId, Number(updated.revision),
    `block:${blockKind}`, principal.principal_id, obj.worker_operation_id,
    obj.state, updated.state, Number(obj.state_rank), Number(updated.state_rank), false,
    JSON.stringify({ block_kind: blockKind, hold_id: holdId, reason, waiting_on: waitingOn, next_action_owner: nextActionOwner }),
    JSON.stringify(res), nowIso,
  ]);
  return res;
}

async function handleVerificationFailed(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  obj: RawWorkObjectiveRow,
  args: Record<string, unknown>,
  idemKey: string,
  eventId: string,
  summary: string,
  optionalSha: string | null,
  nowIso: string,
): Promise<Record<string, unknown>> {
  if (obj.state === 'verified_closed') {
    throw new WorkGraphError('ERR_STALE_REVISION', 'Objective is already verified_closed and cannot record verification_failed.');
  }
  const failureReason = typeof args.defect_reason === 'string' && args.defect_reason.trim()
    ? args.defect_reason.trim()
    : (typeof args.failure_reason === 'string' && args.failure_reason.trim()
        ? args.failure_reason.trim()
        : summary);
  const nextOwner = typeof args.next_action_owner === 'string' && args.next_action_owner.trim()
    ? args.next_action_owner.trim()
    : null;
  const currentRev = Number(obj.revision);
  const nextRev = currentRev + 1;

  await deactivateActiveWorkClaims(tx, obj.objective_id);
  const updated = (await releaseWorkObjectiveForReclaim(tx, [
    obj.objective_id,
    currentRev,
    nextRev,
    nextOwner,
    nowIso,
  ]))[0];
  if (!updated) {
    throw new WorkGraphError('ERR_STALE_REVISION', 'Concurrent mutation prevented recording verification_failed.');
  }

  const res = {
    ok: true,
    objective_id: updated.objective_id,
    project_id: updated.project_id,
    revision: Number(updated.revision),
    state: updated.state,
    state_rank: Number(updated.state_rank),
    closed: false,
    closed_at: null,
    reclaimable: true,
    verification_verdict: 'verification_failed',
    verification_outcome: 'failed',
    verification_failed: true,
    rejected_by: principal.principal_id,
    defect_reason: failureReason,
    failure_reason: failureReason,
    failed_worker_principal: obj.worker_principal,
    verified_evidence_sha256: optionalSha,
    effect_count: Number(updated.effect_count),
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, [
    eventId, idemKey, obj.objective_id, obj.isolation_domain, obj.project_id, nextRev,
    'verification_failed', principal.principal_id, obj.worker_operation_id,
    obj.state, updated.state, Number(obj.state_rank), Number(updated.state_rank), false,
    JSON.stringify({
      verification_verdict: 'verification_failed',
      verification_outcome: 'failed',
      defect_reason: failureReason,
      failure_reason: failureReason,
      verification_summary: summary,
      verified_evidence_sha256: optionalSha,
      failed_worker_principal: obj.worker_principal,
      failed_worker_operation_id: obj.worker_operation_id,
    }),
    JSON.stringify(res),
    nowIso,
  ]);
  return res;
}

async function handleVerifyClose(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
): Promise<Record<string, unknown>> {
  const projectId = asNonEmptyString(args.project_id, 'project_id');
  const objectiveId = asNonEmptyString(args.objective_id, 'objective_id');
  const revision = asPositiveInt(args.revision, 'revision');
  const eventId = asNonEmptyString(args.event_id, 'event_id');
  const summary = asNonEmptyString(args.verification_summary, 'verification_summary');
  const isFailedOutcome = args.verdict === 'failed' || args.verification_outcome === 'failed' || args.passed === false;
  if (
    args.verdict !== undefined
    && args.verdict !== 'verified'
    && args.verdict !== 'failed'
  ) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `Invalid verdict '${String(args.verdict)}'.`);
  }
  if (
    args.verification_outcome !== undefined
    && args.verification_outcome !== 'passed'
    && args.verification_outcome !== 'failed'
  ) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `Invalid verification_outcome '${String(args.verification_outcome)}'.`);
  }
  const verifiedSha = typeof args.verified_evidence_sha256 === 'string' ? args.verified_evidence_sha256.trim() : '';
  if (verifiedSha.length > 0 && !SHA256_HEX_RE.test(verifiedSha)) {
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'verified_evidence_sha256 must be a 64-character lowercase hex digest.');
  }

  const locked = (await selectWorkObjectiveForUpdate(tx, objectiveId))[0];
  const obj = assertPrincipalCanAccessObjective(principal, projectId, locked);

  // Who did the work decides, whatever scopes the token holds.
  if (
    (obj.worker_principal && obj.worker_principal === principal.principal_id)
    || (obj.owner_principal && obj.owner_principal === principal.principal_id)
  ) {
    throw new WorkGraphError('ERR_SELF_CLOSE_FORBIDDEN', 'Winning worker principal cannot verify/close its own objective.');
  }

  const idemKey = buildIdempotencyKey(obj.isolation_domain, objectiveId, revision, eventId);
  const replay = cachedResultIfMatching((await selectWorkEventByIdempotencyKey(tx, idemKey))[0], principal, projectId, objectiveId);
  if (replay) return replay;

  const activeHolds = await countActiveWorkHolds(tx, objectiveId);
  if (activeHolds > 0) {
    throw new WorkGraphError('ERR_HOLD_RELEASE_FORBIDDEN', 'Cannot close objective while an active work hold exists.');
  }
  if (revision < Number(obj.revision)) {
    throw new WorkGraphError('ERR_STALE_REVISION', `Stale revision ${revision} < current ${obj.revision}.`);
  }

  // An ACK, a progress report, or an opened PR is not a claim that the work is done, and
  // rejecting work its worker has not submitted would release a live claim.
  if (obj.state !== 'verification_pending' && obj.state !== 'verified_closed') {
    throw new WorkGraphError('ERR_PREMATURE_CLOSE_DENIED', `Objective is ${obj.state}; its worker has not reported verification_ready.`);
  }

  if (isFailedOutcome) {
    return handleVerificationFailed(tx, principal, obj, args, idemKey, eventId, summary, verifiedSha || null, nowIso);
  }

  await assertCloseable(tx, principal, obj, verifiedSha);

  if (obj.state === 'verified_closed') {
    if (obj.verifier_principal === principal.principal_id) {
      return {
        ok: true,
        objective_id: obj.objective_id,
        project_id: obj.project_id,
        revision: Number(obj.revision),
        state: 'verified_closed',
        state_rank: 7,
        verified_by: principal.principal_id,
        verified_evidence_sha256: verifiedSha,
        effect_count: Number(obj.effect_count),
        duplicate_suppressed: true,
      };
    }
    throw new WorkGraphError('ERR_STALE_REVISION', 'Objective is already verified_closed by another verifier.');
  }

  const updated = (await updateWorkObjectiveVerifiedClose(tx, [objectiveId, principal.principal_id, nowIso]))[0]!;
  const res = {
    ok: true,
    objective_id: updated.objective_id,
    project_id: updated.project_id,
    revision: Number(updated.revision),
    state: updated.state,
    state_rank: Number(updated.state_rank),
    verified_by: principal.principal_id,
    verified_evidence_sha256: verifiedSha,
    effect_count: Number(updated.effect_count),
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, [
    eventId, idemKey, objectiveId, obj.isolation_domain, projectId, Number(updated.revision),
    'verified_close', principal.principal_id, obj.worker_operation_id,
    obj.state, updated.state, Number(obj.state_rank), 7, false,
    JSON.stringify({ verified_evidence_sha256: verifiedSha, verification_summary: summary }),
    JSON.stringify(res), nowIso,
  ]);
  return res;
}

async function handleRequestJudgment(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
): Promise<Record<string, unknown>> {
  const projectId = asNonEmptyString(args.project_id, 'project_id');
  const objectiveId = asNonEmptyString(args.objective_id, 'objective_id');
  const eventId = asNonEmptyString(args.event_id, 'event_id');
  const justification = asNonEmptyString(args.novelty_justification, 'novelty_justification');
  const question = asNonEmptyString(args.question, 'question');

  if (args.requests_action_approval === true) {
    throw new WorkGraphError('ERR_ACTION_APPROVAL_DENIED', 'work_request_judgment cannot mint action approvals.');
  }
  if (args.novel !== true || args.prior_precedent_checked !== true) {
    throw new WorkGraphError('ERR_NOT_NOVEL_JUDGMENT', 'work_request_judgment requires novel=true and prior_precedent_checked=true.');
  }

  const locked = (await selectWorkObjectiveForUpdate(tx, objectiveId))[0];
  const obj = assertPrincipalCanAccessObjective(principal, projectId, locked);
  const idemKey = buildIdempotencyKey(obj.isolation_domain, objectiveId, Number(obj.revision), eventId);
  const replay = cachedResultIfMatching((await selectWorkEventByIdempotencyKey(tx, idemKey))[0], principal, projectId, objectiveId);
  if (replay) return replay;
  const holdId = args.hold_id === undefined ? null : asNonEmptyString(args.hold_id, 'hold_id');
  if (holdId !== null && !(await selectActiveWorkHolds(tx, objectiveId)).some((h) => h.hold_id === holdId)) {
    throw new WorkGraphError('ERR_NOT_FOUND_OR_DENIED', 'hold_id is not an active hold on this objective.');
  }

  const res = {
    ok: true,
    objective_id: objectiveId,
    project_id: projectId,
    event_id: eventId,
    hold_id: holdId,
    status: 'judgment_requested',
    novel: true,
    prior_precedent_checked: true,
    native_approval_granted: false,
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, [
    eventId, idemKey, objectiveId, obj.isolation_domain, projectId, Number(obj.revision),
    'judgment_requested', principal.principal_id, obj.worker_operation_id,
    obj.state, obj.state, Number(obj.state_rank), Number(obj.state_rank), false,
    JSON.stringify({ novelty_justification: justification, question, ...(holdId === null ? {} : { hold_id: holdId }) }),
    JSON.stringify(res), nowIso,
  ]);
  return res;
}

/** Creation and first assignment commit together, so a coordinator that dies in between leaves no half-dispatched work. */
async function handleCreateAndAssign(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
  nowMs: number,
): Promise<Record<string, unknown>> {
  const created = await handleCreateObjective(tx, principal, args, nowIso);
  if (args.assign_to_principal === undefined) return created;
  const assignee = asNonEmptyString(args.assign_to_principal, 'assign_to_principal');
  const assigned = await handleClaim(tx, principal, {
    project_id: created.project_id,
    objective_id: created.objective_id,
    isolation_domain: created.isolation_domain,
    expected_revision: 1,
    event_id: `${String(args.event_id)}:assign`,
    state_update: 'assigned',
    assign_to_principal: assignee,
    thread_id: args.thread_id ?? `thr-${assignee}`,
    worker_operation_id: args.worker_operation_id,
    next_action_owner: assignee,
    next_deadline_utc: args.next_deadline_utc,
  }, nowIso, nowMs);
  return { ...created, ...assigned };
}

export async function invokeWorkGraphTool(
  engine: BrainEngine,
  rawToken: string | null | undefined,
  toolName: string,
  rawArgs: Record<string, unknown> = {},
  clock: WorkStoreClock = {},
): Promise<Record<string, unknown>> {
  const now = clock.now?.() ?? await selectWorkServerNow(engine);
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

  // 1. Authenticate server-side principal (revocation & expiry fail closed first)
  //    Wait: screen forbidden tools & args right after token identity checks so
  //    revoked/expired tokens never bypass revocation while forbidden tools get canonical codes.
  const principal = await authenticateWorkPrincipal(engine, rawToken, toolName, () => now).catch((err) => {
    if (err instanceof WorkGraphError && (err.code === 'ERR_PRINCIPAL_REVOKED' || err.code === 'ERR_TOKEN_EXPIRED')) {
      throw err;
    }
    screenForbiddenToolAndArgs(toolName, args);
    throw err;
  });
  screenForbiddenToolAndArgs(toolName, args);

  const outcome = await engine.transaction(async (tx): Promise<Record<string, unknown> | WorkGraphError> => {
    switch (toolName) {
      case 'work_get_status':
        return handleGetStatus(tx, principal, args, nowMs);
      case 'work_get_decision_context':
        return handleGetDecisionContext(tx, principal, args);
      case 'work_list_actionable':
        return handleListActionable(tx, principal, args, nowIso);
      case 'work_create_objective':
        return handleCreateAndAssign(tx, principal, args, nowIso, nowMs);
      case 'work_shadow_diff':
        return handleShadowDiff(tx, principal, args);
      case 'work_claim':
        return handleClaim(tx, principal, args, nowIso, nowMs);
      case 'work_recover_unclaimed':
        return handleRecoverUnclaimed(tx, principal, args, nowIso);
      case 'work_report':
        return handleReport(tx, principal, args, nowIso);
      case 'work_attach_evidence':
        return handleAttachEvidence(tx, principal, args);
      case 'work_block':
        return handleBlock(tx, principal, args, nowIso);
      case 'work_verify_close':
        return handleVerifyClose(tx, principal, args, nowIso);
      case 'work_request_judgment':
        return handleRequestJudgment(tx, principal, args, nowIso);
      case 'work_record_wake_event':
        return handleRecordWakeEvent(tx, principal, args, nowIso);
      default:
        throw new WorkGraphError('ERR_SCOPE_DENIED', `Unknown or forbidden work tool '${toolName}'.`);
    }
  });
  // A returned refusal has a finding to keep, so it is thrown only after the commit.
  if (outcome instanceof WorkGraphError) throw outcome;
  return outcome;
}
