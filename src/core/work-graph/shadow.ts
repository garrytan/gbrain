/**
 * Strictly read-only shadow reconciliation for GBrain Work.
 *
 * Compares Postgres ledger state (db_belief) against an observed external
 * snapshot (observed_ground_truth: thread_state, pr_head_sha, verification_verdict,
 * thread_id, PR/commit SHA, verification receipt, holds, state/closed) and reports
 * truth_drift_count / drift_fields / reconciled without mutating any DB row,
 * live thread, or external system.
 *
 * Anything not actually measured is null with status 'unknown'. A false or 0
 * always has samples behind it, so a skipped check can never read as a clean one.
 */
import {
  selectActiveWorkHolds,
  selectWorkEventsForObjective,
  selectWorkEvidence,
  selectWorkObjective,
  selectWorkWatchesForObjective,
  type RawWorkEventRow,
  type RawWorkEvidenceRow,
  type RawWorkHoldRow,
  type RawWorkObjectiveRow,
  type RawWorkWatchRow,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import { toIsoString } from './types.ts';
import { assertPrincipalCanAccessObjective } from './auth.ts';
import {
  parseJsonObject,
  WorkGraphError,
  type WorkPrincipal,
} from './types.ts';

export type WorkMetric<T> =
  | { value: T; status: 'measured'; reason: string; sample_count: number; sample_ids: string[] }
  | { value: null; status: 'unknown'; reason: 'not_measured' };

const UNMEASURED = Object.freeze({ value: null, status: 'unknown', reason: 'not_measured' } as const);

function measured<T>(value: T, reason: string, sampleIds: string[]): WorkMetric<T> {
  return { value, status: 'measured', reason, sample_count: sampleIds.length, sample_ids: sampleIds };
}

/** A single-objective diff measures none of these, so they stay unknown until something does. */
const UNMEASURED_COUNTERS = Object.freeze({
  live_coordination_token_delta_pct: UNMEASURED,
  live_time_to_verified_outcome_delta_pct: UNMEASURED,
  unobserved_time_saved_s: UNMEASURED,
  lost_objectives_count: UNMEASURED,
  duplicate_actions_count: UNMEASURED,
  false_close_count: UNMEASURED,
  status_chasing_count: UNMEASURED,
  routine_coordination_messages: UNMEASURED,
  ready_unclaimed_recovered_count: UNMEASURED,
  unauthorized_access_or_spend_count: UNMEASURED,
  live_production_measured: false,
});

export interface ObservedVerificationReceipt {
  verified?: boolean;
  verifier_principal?: string | null;
  evidence_sha256?: string | null;
}

export interface ObservedGroundTruth {
  thread_state?: string;
  pr_head_sha?: string | null;
  verification_verdict?: string | null;
  observed_at_utc?: string;
  state?: string;
  closed?: boolean;
  thread_id?: string | null;
  owner_principal?: string | null;
  worker_principal?: string | null;
  worker_operation_id?: string | null;
  pr_number?: number | string | null;
  pr_sha?: string | null;
  commit_sha?: string | null;
  evidence_sha256?: string | null;
  verification_receipt?: ObservedVerificationReceipt | string | null;
  active_hold_ids?: string[];
  finite_op_completed?: boolean;
  stranded_completion_detected?: boolean;
  open_external_subscriptions_count?: number;
}

export interface ShadowDriftItem {
  field: string;
  db_belief: unknown;
  observed_ground_truth: unknown;
}

export interface ObjectiveDbBelief {
  objective_id: string;
  project_id: string;
  revision: number;
  state: string;
  thread_state: string;
  state_rank: number;
  closed: boolean;
  thread_id: string | null;
  owner_principal: string | null;
  worker_principal: string | null;
  verifier_principal: string | null;
  worker_operation_id: string | null;
  pr_number: string | null;
  pr_head_sha: string | null;
  pr_sha: string | null;
  commit_sha: string | null;
  verification_verdict: 'verified_closed' | 'verification_failed' | 'pending';
  finite_op_completed: boolean | null;
  open_external_subscriptions: number;
  open_external_subscription_items: Array<{
    watch_id: string;
    watch_kind: string;
    status: string;
    active_schedule_version: number;
    updated_at: string;
  }>;
  stranded_completion_detected: boolean | null;
  active_hold_ids: string[];
  evidence_sha256s: string[];
  latest_evidence_sha256: string | null;
  verification_receipt: {
    verified: boolean;
    verifier_principal: string | null;
    evidence_sha256: string | null;
    failure_count: number;
  };
}

function normalizeStringOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

export function deriveVerificationVerdict(
  obj: RawWorkObjectiveRow,
  events: readonly RawWorkEventRow[],
): 'verified_closed' | 'verification_failed' | 'pending' {
  if (obj.state === 'verified_closed') return 'verified_closed';
  for (let i = events.length - 1; i >= 0; i--) {
    const kind = events[i]!.event_kind;
    if (kind === 'verification_failed') return 'verification_failed';
    if (kind === 'claim' || kind === 'claim_reclaimed' || kind === 'claim_recovered' || kind === 'instruction_superseded' || kind === 'verified_close') {
      break;
    }
  }
  return 'pending';
}

export function computeStrandedCompletionState(
  obj: RawWorkObjectiveRow,
  watches: readonly RawWorkWatchRow[],
  events: readonly RawWorkEventRow[],
): {
  finite_op_completed: boolean | null;
  /** Rows the ledger holds; telemetry says separately whether any subscription was ever observed. */
  open_external_subscriptions: number;
  open_external_subscription_items: Array<{
    watch_id: string;
    watch_kind: string;
    status: string;
    active_schedule_version: number;
    updated_at: string;
  }>;
  stranded_completion_detected: boolean | null;
  telemetry: {
    finite_op_completed: WorkMetric<boolean>;
    open_external_subscriptions: WorkMetric<number>;
    stranded_completion_detected: WorkMetric<boolean>;
  };
} {
  const external = watches.filter((w) => w.watch_kind === 'external_subscription');
  const openExternal = external
    .filter((w) => w.status === 'open')
    .map((w) => ({
      watch_id: w.watch_id,
      watch_kind: w.watch_kind,
      status: w.status,
      active_schedule_version: Number(w.active_schedule_version),
      updated_at: toIsoString(w.updated_at),
    }));

  const currentRev = Number(obj.revision);
  const currentOpId = obj.worker_operation_id;
  const completed: string[] = [];
  const notCompleted: string[] = [];
  for (const ev of events) {
    if (Number(ev.revision) !== currentRev || !(ev.event_kind.startsWith('report:') || ev.event_kind === 'finite_op_exit_observed')) continue;
    if (currentOpId && ev.worker_operation_id && ev.worker_operation_id !== currentOpId) continue;
    const p = parseJsonObject(ev.payload_json);
    const succeeded = p.exit_code === undefined || p.exit_code === 0;
    const reportsCompletion = ev.event_kind === 'report:verification_ready'
      || ev.event_kind === 'report:finite_op_completed'
      || ev.event_kind === 'finite_op_exit_observed'
      || p.finite_op_completed === true;
    (reportsCompletion && succeeded ? completed : notCompleted).push(ev.event_id);
  }
  const finiteOp: WorkMetric<boolean> = completed.length > 0
    ? measured(true, 'completion_reported', completed)
    : notCompleted.length > 0 ? measured(false, 'reported_without_completion', notCompleted) : UNMEASURED;
  const openCount: WorkMetric<number> = external.length > 0
    ? measured(openExternal.length, 'subscription_records', external.map((w) => w.watch_id))
    : UNMEASURED;
  const strandedIds = [finiteOp, openCount].flatMap((m) => (m.status === 'measured' ? m.sample_ids : []));
  const stranded: WorkMetric<boolean> = finiteOp.value === false || openCount.value === 0
    ? measured(false, 'not_stranded', strandedIds)
    : finiteOp.value === null || openCount.value === null
      ? UNMEASURED
      : measured(obj.state !== 'verified_closed', 'completed_with_open_subscription', strandedIds);

  return {
    finite_op_completed: finiteOp.value,
    open_external_subscriptions: openExternal.length,
    open_external_subscription_items: openExternal,
    stranded_completion_detected: stranded.value,
    telemetry: {
      finite_op_completed: finiteOp,
      open_external_subscriptions: openCount,
      stranded_completion_detected: stranded,
    },
  };
}

function buildDbBelief(
  obj: RawWorkObjectiveRow,
  holds: readonly RawWorkHoldRow[],
  evidence: readonly RawWorkEvidenceRow[],
  events: readonly RawWorkEventRow[],
  watches: readonly RawWorkWatchRow[],
): { belief: ObjectiveDbBelief; evidenceRefs: LedgerShaRefs; telemetry: ReturnType<typeof computeStrandedCompletionState>['telemetry'] } {
  const ctx = parseJsonObject(obj.decision_context);
  const activeHoldIds = holds.map((h) => h.hold_id).sort();
  const evidenceSha256s = evidence.map((e) => e.sha256);
  const latestEvidenceSha = evidence.length > 0 ? evidence[evidence.length - 1]!.sha256 : null;

  const closeEvents = events.filter((e) => e.event_kind === 'verified_close');
  const latestClose = closeEvents.length > 0 ? closeEvents[closeEvents.length - 1]! : null;
  const latestClosePayload = latestClose ? parseJsonObject(latestClose.payload_json) : {};
  const verifiedCloseSha = normalizeStringOrNull(latestClosePayload.verified_evidence_sha256);
  const failureCount = events.filter((e) => e.event_kind === 'verification_failed').length;

  const prEvents = events.filter((e) => e.event_kind === 'report:pr_opened');
  const latestPrPayload = prEvents.length > 0 ? parseJsonObject(prEvents[prEvents.length - 1]!.payload_json) : {};

  const prNumber = normalizeStringOrNull(ctx.pr_number ?? latestPrPayload.pr_number);
  const prSha = normalizeStringOrNull(ctx.pr_sha ?? latestPrPayload.pr_sha ?? latestClosePayload.pr_sha);
  const commitSha = normalizeStringOrNull(ctx.commit_sha ?? latestPrPayload.commit_sha ?? prSha);
  const prHeadSha = prSha ?? commitSha;
  const verdict = deriveVerificationVerdict(obj, events);
  const stranded = computeStrandedCompletionState(obj, watches, events);
  const latestAttempt = Math.max(0, ...evidence.map((e) => Number(e.revision)));
  const evidenceRefs = {
    artifact_refs: evidence.filter((e) => Number(e.revision) === latestAttempt).map((e) => e.artifact_ref),
    digests: evidenceSha256s,
  };

  const belief: ObjectiveDbBelief = {
    objective_id: obj.objective_id,
    project_id: obj.project_id,
    revision: Number(obj.revision),
    state: obj.state,
    thread_state: obj.state,
    state_rank: Number(obj.state_rank),
    closed: obj.state === 'verified_closed',
    thread_id: obj.thread_id ?? null,
    owner_principal: obj.owner_principal ?? null,
    worker_principal: obj.worker_principal ?? null,
    verifier_principal: obj.verifier_principal ?? null,
    worker_operation_id: obj.worker_operation_id ?? null,
    pr_number: prNumber,
    pr_head_sha: prHeadSha,
    pr_sha: prSha,
    commit_sha: commitSha,
    verification_verdict: verdict,
    finite_op_completed: stranded.finite_op_completed,
    open_external_subscriptions: stranded.open_external_subscriptions,
    open_external_subscription_items: stranded.open_external_subscription_items,
    stranded_completion_detected: stranded.stranded_completion_detected,
    active_hold_ids: activeHoldIds,
    evidence_sha256s: evidenceSha256s,
    latest_evidence_sha256: latestEvidenceSha,
    verification_receipt: {
      verified: obj.state === 'verified_closed',
      verifier_principal: obj.verifier_principal ?? null,
      evidence_sha256: verifiedCloseSha,
      failure_count: failureCount,
    },
  };
  return { belief, evidenceRefs, telemetry: stranded.telemetry };
}

export interface LedgerShaRefs {
  /** Artifact refs of the latest attempt; one that names a commit vouches for it. */
  artifact_refs: readonly string[];
  /** Evidence digests answer only when the ledger recorded no commit of its own. */
  digests: readonly string[];
}

function shaMatchesLedger(observedSha: string, directSha: string | null, refs: LedgerShaRefs): boolean {
  if (directSha === observedSha) return true;
  if (refs.artifact_refs.some((ref) => ref.split(/[^A-Za-z0-9]+/).includes(observedSha))) return true;
  return directSha === null && refs.digests.includes(observedSha);
}

export interface WorkShadowDiff {
  drifts: ShadowDriftItem[];
  drift_fields: string[];
  measured_fields: string[];
  unknown_fields: string[];
  truth_drift_count: number | null;
  in_sync: boolean | null;
  reconciled: boolean | null;
}

export function computeWorkShadowDiff(
  belief: ObjectiveDbBelief,
  observed: ObservedGroundTruth,
  evidenceRefs: LedgerShaRefs = { artifact_refs: [], digests: belief.evidence_sha256s },
): WorkShadowDiff {
  const drifts: ShadowDriftItem[] = [];
  const compared: string[] = [];
  const unmeasured: string[] = [];
  /** A field the observer omitted or left null was not measured: neither a match nor a drift. */
  const compare = <T>(field: string, obsVal: T | null | undefined, dbVal: unknown, matches: (obs: T) => boolean): void => {
    if (obsVal === undefined || obsVal === null) {
      unmeasured.push(field);
      return;
    }
    compared.push(field);
    if (!matches(obsVal)) drifts.push({ field, db_belief: dbVal, observed_ground_truth: obsVal });
  };
  const scalar = (field: string, dbVal: unknown, obsVal: unknown): void => compare(field, obsVal, dbVal, (o) => o === dbVal);
  const text = (field: string, dbVal: string | null, obsVal: unknown): void =>
    scalar(field, dbVal, obsVal === undefined ? undefined : normalizeStringOrNull(obsVal));
  const sha = (field: string, dbVal: string | null, obsVal: unknown): void =>
    compare(field, obsVal === undefined ? undefined : normalizeStringOrNull(obsVal), dbVal, (o) => shaMatchesLedger(o, dbVal, evidenceRefs));

  scalar('thread_state', belief.thread_state, observed.thread_state);
  scalar('state', belief.state, observed.state);
  scalar('closed', belief.closed, observed.closed);
  scalar('finite_op_completed', belief.finite_op_completed, observed.finite_op_completed);
  scalar('stranded_completion_detected', belief.stranded_completion_detected, observed.stranded_completion_detected);
  scalar('open_external_subscriptions_count', belief.open_external_subscriptions, observed.open_external_subscriptions_count);
  text('verification_verdict', belief.verification_verdict, observed.verification_verdict);
  text('thread_id', belief.thread_id, observed.thread_id);
  text('owner_principal', belief.owner_principal, observed.owner_principal);
  text('worker_principal', belief.worker_principal, observed.worker_principal);
  text('worker_operation_id', belief.worker_operation_id, observed.worker_operation_id);
  text('pr_number', belief.pr_number, observed.pr_number);
  sha('pr_head_sha', belief.pr_head_sha, observed.pr_head_sha);
  sha('pr_sha', belief.pr_sha, observed.pr_sha);
  sha('commit_sha', belief.commit_sha, observed.commit_sha);
  compare('evidence_sha256', observed.evidence_sha256, belief.evidence_sha256s, (o) => belief.evidence_sha256s.includes(o));
  compare('active_hold_ids', observed.active_hold_ids, belief.active_hold_ids,
    (o) => Array.isArray(o) && JSON.stringify(belief.active_hold_ids) === JSON.stringify(o.map(String).sort()));

  const receipt = observed.verification_receipt;
  if (receipt && typeof receipt === 'object') {
    scalar('verification_receipt.verified', belief.verification_receipt.verified, receipt.verified);
    text('verification_receipt.verifier_principal', belief.verification_receipt.verifier_principal, receipt.verifier_principal);
    text('verification_receipt.evidence_sha256', belief.verification_receipt.evidence_sha256, receipt.evidence_sha256);
  } else {
    compare('verification_receipt', receipt, belief.verification_receipt,
      (o) => belief.verification_receipt.verified && shaMatchesLedger(o.trim(), belief.verification_receipt.evidence_sha256, evidenceRefs));
  }

  const driftCount = compared.length > 0 ? drifts.length : null;
  const inSync = driftCount === null ? null : driftCount === 0;
  return {
    drifts,
    drift_fields: drifts.map((d) => d.field),
    measured_fields: compared,
    unknown_fields: unmeasured,
    truth_drift_count: driftCount,
    in_sync: inSync,
    reconciled: inSync,
  };
}

function driftMetric(diff: WorkShadowDiff): WorkMetric<number> {
  return diff.truth_drift_count === null ? UNMEASURED : measured(diff.truth_drift_count, 'fields_compared', diff.measured_fields);
}

function normalizeSnapshotInputs(args: Record<string, unknown>): {
  singleMode: boolean;
  entries: Array<{ objectiveId: string; observed: ObservedGroundTruth }>;
} {
  if (Array.isArray(args.snapshots)) {
    if (args.snapshots.length === 0) {
      throw new WorkGraphError('ERR_BLANKET_DATA_DENIED', 'snapshots must contain at least one explicit objective entry.');
    }
    const entries: Array<{ objectiveId: string; observed: ObservedGroundTruth }> = [];
    for (const raw of args.snapshots) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', 'Each snapshot entry must be an object.');
      }
      const item = raw as Record<string, unknown>;
      const objId = typeof item.objective_id === 'string' ? item.objective_id.trim() : '';
      if (!objId || objId.includes('*')) {
        throw new WorkGraphError('ERR_BLANKET_DATA_DENIED', 'Each snapshot requires an exact non-wildcard objective_id.');
      }
      const obs = item.observed_ground_truth && typeof item.observed_ground_truth === 'object' && !Array.isArray(item.observed_ground_truth)
        ? (item.observed_ground_truth as ObservedGroundTruth)
        : {};
      entries.push({ objectiveId: objId, observed: obs });
    }
    return { singleMode: false, entries };
  }

  const objId = typeof args.objective_id === 'string' ? args.objective_id.trim() : '';
  if (!objId || objId.includes('*')) {
    throw new WorkGraphError('ERR_BLANKET_DATA_DENIED', 'work_shadow_diff requires an exact objective_id or explicit snapshots[].');
  }
  const obs = args.observed_ground_truth && typeof args.observed_ground_truth === 'object' && !Array.isArray(args.observed_ground_truth)
    ? (args.observed_ground_truth as ObservedGroundTruth)
    : {};
  return { singleMode: true, entries: [{ objectiveId: objId, observed: obs }] };
}

export async function handleShadowDiff(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const projectId = typeof args.project_id === 'string' ? args.project_id.trim() : '';
  if (!projectId || projectId.includes('*')) {
    throw new WorkGraphError('ERR_BLANKET_DATA_DENIED', 'work_shadow_diff requires an exact non-wildcard project_id.');
  }
  const { singleMode, entries } = normalizeSnapshotInputs(args);
  const items: Array<Record<string, unknown> & WorkShadowDiff> = [];

  for (const entry of entries) {
    const rows = await selectWorkObjective(tx, entry.objectiveId);
    const obj = assertPrincipalCanAccessObjective(principal, projectId, rows[0]);
    const [holds, evidence, events, watches] = await Promise.all([
      selectActiveWorkHolds(tx, entry.objectiveId),
      selectWorkEvidence(tx, entry.objectiveId),
      selectWorkEventsForObjective(tx, entry.objectiveId),
      selectWorkWatchesForObjective(tx, entry.objectiveId),
    ]);
    const { belief, evidenceRefs, telemetry } = buildDbBelief(obj, holds, evidence, events, watches);
    const diff = computeWorkShadowDiff(belief, entry.observed, evidenceRefs);
    items.push({
      objective_id: entry.objectiveId,
      db_belief: belief,
      observed_ground_truth: entry.observed,
      telemetry: { ...telemetry, ...UNMEASURED_COUNTERS, truth_drift_count: driftMetric(diff) },
      ...diff,
    });
  }

  const comparedItems = items.filter((i) => i.truth_drift_count !== null);
  const totalDrift = comparedItems.length > 0 ? comparedItems.reduce((sum, i) => sum + i.truth_drift_count!, 0) : null;
  const inSync = totalDrift ? false : comparedItems.length === items.length ? true : null;
  const first = singleMode ? items[0] : undefined;
  return {
    ok: true,
    read_only: true,
    mutated: false,
    project_id: projectId,
    checked_objectives_count: items.length,
    compared_objectives_count: comparedItems.length,
    drifted_objectives_count: totalDrift === null ? null : comparedItems.filter((i) => i.truth_drift_count! > 0).length,
    truth_drift_count: totalDrift,
    reconciled: inSync,
    in_sync: inSync,
    live_production_measured: false,
    ...(first ? {
      objective_id: first.objective_id,
      db_belief: first.db_belief,
      observed_ground_truth: first.observed_ground_truth,
      drift_fields: first.drift_fields,
      drifts: first.drifts,
      measured_fields: first.measured_fields,
      unknown_fields: first.unknown_fields,
      telemetry: first.telemetry,
      finite_op_completed: (first.db_belief as ObjectiveDbBelief).finite_op_completed,
      open_external_subscriptions: (first.db_belief as ObjectiveDbBelief).open_external_subscriptions,
      stranded_completion_detected: (first.db_belief as ObjectiveDbBelief).stranded_completion_detected,
    } : {}),
    items,
  };
}
