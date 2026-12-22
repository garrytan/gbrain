/**
 * Recovery of assigned work nobody picked up, once per missed revision.
 *
 * An ignored assignment is recovered after its grace window even while unrelated
 * timers and passive no_reply notices keep firing. Work its assignee really
 * picked up is never recovered.
 *
 *   - handleRecoverUnclaimed: the existing owner re-claims its own missed assignment.
 *   - sweepWorkGraph: no caller at all; releases missed pickups and silent
 *     workers so any eligible worker can discover and claim the work, then
 *     records what else is wrong. It never claims, closes, asks, or cancels.
 *
 * Grace runs from the ledger's dispatched_at on the server clock. Timestamps in
 * tool arguments never decide anything.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import {
  countActiveWorkHolds,
  deactivateActiveWorkClaims,
  insertWorkClaim,
  insertWorkEvent,
  insertWorkEventOnce,
  insertWorkOutbox,
  lockOverdueWorkPickups,
  lockStalledWork,
  releaseWorkObjectiveForReclaim,
  selectWorkEventsByKind,
  selectWorkEvidence,
  selectWorkObjectiveForUpdate,
  selectWorkServerNow,
  updateWorkObjectiveGenerationClaim,
  type RawWorkObjectiveRow,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import { selectWorkFindings } from '../engine-sql/work-graph-findings.ts';
import { findingFacts } from './discovery.ts';
import {
  assertPrincipalCanAccessObjective,
  assertPrincipalProjectForClaim,
} from './auth.ts';
import {
  parseJsonArray,
  parseJsonObject,
  toIsoString,
  validatePinnedSkillRefs,
  WORK_STATE_RANK,
  WorkGraphError,
  zeroDisclosureError,
  type PinnedSkillRef,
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

function buildRecoveryKey(objectiveId: string, missedRevision: number): string {
  return `recover:${objectiveId}:${missedRevision}`;
}

async function hasGenuineTaskPickup(tx: WorkGraphSqlExec, obj: RawWorkObjectiveRow): Promise<boolean> {
  if (Number(obj.state_rank) >= WORK_STATE_RANK.worker_running) return true;
  const evidence = await selectWorkEvidence(tx, obj.objective_id);
  return evidence.some((e) => e.worker_operation_id === obj.worker_operation_id && Number(e.revision) === Number(obj.revision));
}

export async function handleRecoverUnclaimed(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  nowIso: string,
): Promise<Record<string, unknown>> {
  const projectId = asNonEmpty(args.project_id, 'project_id');
  const objectiveId = asNonEmpty(args.objective_id, 'objective_id');
  const expectedRevision = asPositiveInt(args.expected_revision, 'expected_revision');
  const eventId = asNonEmpty(args.event_id, 'event_id');
  const isolationDomain = asNonEmpty(args.isolation_domain, 'isolation_domain');
  const requestedGrace = args.grace_seconds === undefined ? 1 : asPositiveInt(args.grace_seconds, 'grace_seconds');
  const workerOpId = asNonEmpty(args.worker_operation_id, 'worker_operation_id');
  const threadId = asNonEmpty(args.thread_id, 'thread_id');
  const nextActionOwner = asNonEmpty(args.next_action_owner, 'next_action_owner');
  const nextDeadlineUtc = asNonEmpty(args.next_deadline_utc, 'next_deadline_utc');
  const unrelatedTimerAt = typeof args.observed_unrelated_timer_at_utc === 'string' && args.observed_unrelated_timer_at_utc.trim()
    ? args.observed_unrelated_timer_at_utc.trim()
    : null;
  const pinnedRefs = validatePinnedSkillRefs(args.pinned_skill_refs);

  assertPrincipalProjectForClaim(principal, projectId, threadId, isolationDomain);
  if (principal.role === 'observer') {
    throw new WorkGraphError('ERR_SCOPE_DENIED', 'An observer records what other workers did and cannot claim work.');
  }
  const locked = (await selectWorkObjectiveForUpdate(tx, objectiveId))[0];
  const obj = assertPrincipalCanAccessObjective(principal, projectId, locked);
  if (obj.isolation_domain !== isolationDomain) throw zeroDisclosureError();

  const activeHolds = await countActiveWorkHolds(tx, objectiveId);
  if (activeHolds > 0) {
    throw new WorkGraphError('ERR_HOLD_RELEASE_FORBIDDEN', 'Active work hold blocks unbound-pickup recovery.');
  }

  // 1. The current revision is itself the product of a recovery: replays and later ticks add nothing.
  const existingRecoveries = await selectWorkEventsByKind(tx, objectiveId, 'unbound_pickup_recovery');
  const currentRecovery = existingRecoveries.find((ev) => Number(ev.revision) === Number(obj.revision));
  if (currentRecovery) {
    const recoveryPayload = parseJsonObject(currentRecovery.payload_json);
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
      worker_operation_id: obj.worker_operation_id,
      recovery_triggered: false,
      duplicate_suppressed: true,
      recovery_event_count: existingRecoveries.length,
      effect_count: Number(obj.effect_count),
      timestamps: recoveryPayload.timestamps ?? null,
    };
  }

  // 2. Mandatory negative control: genuine task-specific pickup MUST trigger 0 recovery events!
  if (await hasGenuineTaskPickup(tx, obj)) {
    return {
      ok: true,
      objective_id: obj.objective_id,
      project_id: obj.project_id,
      isolation_domain: obj.isolation_domain,
      revision: Number(obj.revision),
      state: obj.state,
      state_rank: Number(obj.state_rank),
      recovery_triggered: false,
      duplicate_suppressed: false,
      recovery_event_count: existingRecoveries.length,
      effect_count: Number(obj.effect_count),
      reason: 'already_picked_up',
    };
  }

  // 3. Grace window: a caller may ask for a longer grace, never a shorter one.
  const dispatchedMs = Date.parse(toIsoString(obj.dispatched_at));
  const graceSeconds = Math.max(requestedGrace, Number(obj.pickup_grace_seconds));
  const graceExpiredMs = dispatchedMs + graceSeconds * 1000;
  if (obj.dispatched_at === null || Date.parse(nowIso) < graceExpiredMs) {
    return {
      ok: true,
      objective_id: obj.objective_id,
      project_id: obj.project_id,
      isolation_domain: obj.isolation_domain,
      revision: Number(obj.revision),
      state: obj.state,
      state_rank: Number(obj.state_rank),
      recovery_triggered: false,
      duplicate_suppressed: false,
      recovery_event_count: existingRecoveries.length,
      effect_count: Number(obj.effect_count),
      reason: 'grace_window_active',
    };
  }

  const currentRev = Number(obj.revision);
  if (currentRev !== expectedRevision) {
    throw new WorkGraphError('ERR_STALE_REVISION', `Expected revision ${expectedRevision}, current revision is ${currentRev}.`);
  }
  if (obj.owner_principal && obj.owner_principal !== principal.principal_id) {
    throw new WorkGraphError('ERR_UNBOUND_PICKUP_DENIED', 'Only the existing owner may execute autonomous unbound-pickup recovery.');
  }

  const recoveryKey = buildRecoveryKey(objectiveId, currentRev);
  const nextRev = currentRev + 1;
  const finalPinned = args.pinned_skill_refs !== undefined
    ? pinnedRefs
    : parseJsonArray<PinnedSkillRef>(obj.pinned_skill_refs);
  const timestamps = {
    dispatched_at: new Date(dispatchedMs).toISOString(),
    unrelated_timer_at: unrelatedTimerAt,
    grace_expired_at: new Date(graceExpiredMs).toISOString(),
    recovery_triggered_at: nowIso,
    recovered_claim_at: nowIso,
  };

  await deactivateActiveWorkClaims(tx, objectiveId);
  const updated = (await updateWorkObjectiveGenerationClaim(tx, [
    objectiveId,
    expectedRevision,
    nextRev,
    'claimed',
    WORK_STATE_RANK.claimed,
    principal.principal_id,
    principal.principal_id,
    threadId,
    workerOpId,
    nextActionOwner,
    nextDeadlineUtc,
    JSON.stringify(finalPinned),
    nowIso,
    nowIso,
    null,
    true, // preserveSingleEffect: effect_count === 1
  ]))[0];
  if (!updated) {
    throw new WorkGraphError('ERR_STALE_REVISION', 'Concurrent mutation prevented unbound-pickup recovery.');
  }

  await insertWorkClaim(tx, [
    `clm_${randomUUID()}`,
    objectiveId,
    isolationDomain,
    projectId,
    expectedRevision,
    nextRev,
    recoveryKey,
    principal.principal_id,
    threadId,
    workerOpId,
    nextDeadlineUtc,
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
    pinned_skill_refs: parseJsonArray<PinnedSkillRef>(updated.pinned_skill_refs),
    recovery_triggered: true,
    duplicate_suppressed: false,
    recovery_event_count: existingRecoveries.length + 1,
    effect_count: Number(updated.effect_count),
    timestamps,
  };
  await insertWorkEvent(tx, [
    eventId, recoveryKey, objectiveId, isolationDomain, projectId, nextRev,
    'unbound_pickup_recovery', principal.principal_id, workerOpId,
    obj.state, updated.state, Number(obj.state_rank), Number(updated.state_rank), false,
    JSON.stringify({
      existing_owner: principal.principal_id,
      recovery_key: recoveryKey,
      grace_seconds: graceSeconds,
      timestamps,
    }),
    JSON.stringify(res),
    nowIso,
  ]);
  return res;
}

export const WORK_SWEEPER_PRINCIPAL = 'system:work-sweeper';

interface ReleasedWork {
  objective_id: string;
  project_id: string;
  missed_revision: number;
  revision: number;
}

export interface WorkSweepResult {
  server_now_utc: string;
  recovered: ReleasedWork[];
  stalled: ReleasedWork[];
  findings: Array<{ kind: string; key: string }>;
}

interface MissedWork {
  eventKind: 'unbound_pickup_recovery' | 'stalled_progress_recovery';
  key: string;
  payload: Record<string, unknown>;
}

/** Frees the work and records why in one transaction. The revision its key is built from advances, so it happens once. */
async function releaseMissedWork(
  tx: WorkGraphSqlExec,
  obj: RawWorkObjectiveRow,
  missed: MissedWork,
  nowIso: string,
): Promise<ReleasedWork | null> {
  // The lock query read holds from its own snapshot; one may have landed before the row lock was granted.
  if (await countActiveWorkHolds(tx, obj.objective_id) > 0) return null;
  const missedRevision = Number(obj.revision);
  await deactivateActiveWorkClaims(tx, obj.objective_id);
  const released = (await releaseWorkObjectiveForReclaim(tx, [
    obj.objective_id, missedRevision, missedRevision + 1, obj.owner_principal, nowIso,
  ]))[0];
  if (!released) return null;
  const result = {
    objective_id: obj.objective_id,
    project_id: obj.project_id,
    missed_revision: missedRevision,
    revision: Number(released.revision),
  };
  await insertWorkEvent(tx, [
    missed.key, missed.key, obj.objective_id, obj.isolation_domain, obj.project_id, result.revision,
    missed.eventKind, WORK_SWEEPER_PRINCIPAL, obj.worker_operation_id,
    obj.state, released.state, Number(obj.state_rank), Number(released.state_rank), false,
    JSON.stringify({
      existing_owner: obj.owner_principal,
      missed_worker_principal: obj.worker_principal,
      recovery_key: missed.key,
      ...missed.payload,
    }),
    JSON.stringify(result), nowIso,
  ]);
  return result;
}

/**
 * One sweep over every project. Safe to run from any number of processes: locked
 * rows are skipped, and every finding has one fixed key that is written once.
 */
export async function sweepWorkGraph(
  engine: BrainEngine,
  opts: { limit?: number; clock?: { now?: () => Date } } = {},
): Promise<WorkSweepResult> {
  const limit = opts.limit ?? 100;
  const swept = await engine.transaction(async (tx) => {
    const nowIso = (opts.clock?.now?.() ?? await selectWorkServerNow(tx)).toISOString();
    const recovered: ReleasedWork[] = [];
    const stalled: ReleasedWork[] = [];
    for (const obj of await lockOverdueWorkPickups(tx, [nowIso, limit])) {
      // The lock query read evidence from its own snapshot; some may have landed before the row lock was granted.
      if (await hasGenuineTaskPickup(tx, obj)) continue;
      const dispatchedAt = toIsoString(obj.dispatched_at);
      const key = buildRecoveryKey(obj.objective_id, Number(obj.revision));
      const released = await releaseMissedWork(tx, obj, {
        eventKind: 'unbound_pickup_recovery',
        key,
        payload: {
          grace_seconds: Number(obj.pickup_grace_seconds),
          timestamps: {
            dispatched_at: dispatchedAt,
            grace_expired_at: new Date(Date.parse(dispatchedAt) + Number(obj.pickup_grace_seconds) * 1000).toISOString(),
            recovery_triggered_at: nowIso,
          },
        },
      }, nowIso);
      if (!released) continue;
      await insertWorkOutbox(tx, [key, obj.objective_id, obj.project_id, released.revision, 'pickup_recovered', obj.owner_principal]);
      recovered.push(released);
    }
    for (const obj of await lockStalledWork(tx, [nowIso, limit])) {
      const released = await releaseMissedWork(tx, obj, {
        eventKind: 'stalled_progress_recovery',
        key: `stall:${obj.objective_id}:${Number(obj.revision)}`,
        payload: {
          grace_seconds: Number(obj.progress_grace_seconds),
          timestamps: {
            dispatched_at: toIsoString(obj.dispatched_at),
            last_progress_at: toIsoString(obj.last_progress_at),
            progress_deadline_at: toIsoString(obj.progress_deadline_at),
            recovery_triggered_at: nowIso,
          },
        },
      }, nowIso);
      if (released) stalled.push(released);
    }
    return { server_now_utc: nowIso, recovered, stalled };
  });

  const findings: WorkSweepResult['findings'] = [];
  const pending = await selectWorkFindings(engine, [
    null, null, null, [], swept.server_now_utc, null, true, limit, null, null, null, null,
  ]);
  for (const f of pending) {
    if (f.event_kind === null || f.event_key === null) continue;
    const stored = await insertWorkEventOnce(engine, [
      f.event_key, f.event_key, f.objective_id, f.isolation_domain!, f.project_id!, Number(f.revision),
      f.event_kind, WORK_SWEEPER_PRINCIPAL, f.worker_operation_id,
      f.state, f.state, Number(f.state_rank), Number(f.state_rank), false,
      JSON.stringify(findingFacts(f)), null, swept.server_now_utc,
    ]);
    if (stored.length > 0) findings.push({ kind: f.event_kind, key: f.event_key });
  }
  return { ...swept, findings };
}
