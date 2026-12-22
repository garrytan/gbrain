/**
 * What counts as proof.
 *
 * A gate reports counts, and counts never close work: they can only stand in the
 * way. An artifact on a machine that will be deleted has to exist somewhere else
 * before the work that produced it may close.
 */
import { selectUnsavedArtifacts } from '../engine-sql/work-graph-findings.ts';
import {
  insertWorkEvent,
  selectWorkEventsByKind,
  selectWorkEvidence,
  type RawWorkEvidenceRow,
  type RawWorkObjectiveRow,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import {
  optionalTime,
  parseJsonObject,
  requireText,
  SHA256_HEX_RE,
  WorkGraphError,
  type WorkEvidenceKind,
  type WorkPrincipal,
} from './types.ts';
import type { WakeContext } from './inbox.ts';

export type GateStatus = 'passed' | 'failed' | 'insufficient_evidence';

const MAX_COUNT = 2_147_483_647;
const DURABLE_REF_RE = /^(?:git-blob:|git-commit:|drive:)\S/;

function parseCount(args: Record<string, unknown>, key: string): number | null {
  const val = args[key];
  if (val === undefined || val === null) return null;
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0 || val > MAX_COUNT) {
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', `${key} must be a whole number of 0 or more, or null when unknown.`);
  }
  return val;
}

export function gateStatus(eligible: number | null, failures: number | null, label: 'passed' | 'failed' | null): GateStatus {
  if (eligible === null || eligible === 0 || failures === null) return 'insufficient_evidence';
  if (failures > 0 || label === 'failed') return 'failed';
  return label === null ? 'insufficient_evidence' : 'passed';
}

export function parseGateCounts(
  args: Record<string, unknown>,
  kind: WorkEvidenceKind,
  label: 'passed' | 'failed' | null,
): { eligible: number | null; failures: number | null; status: GateStatus | null } {
  const eligible = parseCount(args, 'eligible_count');
  const failures = parseCount(args, 'failure_count');
  if (kind === 'gate_result') return { eligible, failures, status: gateStatus(eligible, failures, label) };
  if (eligible !== null || failures !== null) {
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'eligible_count and failure_count need evidence_kind gate_result.');
  }
  return { eligible, failures, status: null };
}

export function parseStorage(args: Record<string, unknown>): { kind: 'ephemeral_vm' | null; expiresAt: string | null } {
  const expiresAt = optionalTime(args, 'storage_expires_at');
  if (args.storage_kind === 'ephemeral_vm') return { kind: 'ephemeral_vm', expiresAt };
  if (args.storage_kind !== undefined && args.storage_kind !== null) {
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'storage_kind must be ephemeral_vm; leave it out for anything stored elsewhere.');
  }
  if (expiresAt !== null) throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'storage_expires_at needs storage_kind ephemeral_vm.');
  return { kind: null, expiresAt: null };
}

/** Evidence attached by the current attempt; an earlier attempt's evidence never carries over. */
function boundEvidence(obj: RawWorkObjectiveRow, evidence: readonly RawWorkEvidenceRow[]): RawWorkEvidenceRow[] {
  return evidence.filter((e) => e.worker_operation_id === obj.worker_operation_id && Number(e.revision) === Number(obj.revision));
}

/** Passed proof. Attaching a gate's own digest again under another label does not turn the gate into proof. */
function isVerificationEvidence(e: RawWorkEvidenceRow, evidence: readonly RawWorkEvidenceRow[]): boolean {
  return e.evidence_kind === 'verification_result' && e.verification_result === 'passed'
    && !evidence.some((g) => g.evidence_kind === 'gate_result' && g.sha256 === e.sha256);
}

/** The newest gate decides, across attempts: an older pass never outlives a newer failure. */
export function blockingGate(evidence: readonly RawWorkEvidenceRow[]): RawWorkEvidenceRow | null {
  const newest = evidence.filter((e) => e.evidence_kind === 'gate_result').at(-1);
  return newest && newest.gate_status !== 'passed' ? newest : null;
}

export function isFinished(obj: RawWorkObjectiveRow, evidence: readonly RawWorkEvidenceRow[]): boolean {
  return boundEvidence(obj, evidence).some((e) => isVerificationEvidence(e, evidence)) && blockingGate(evidence) === null;
}

/** Everything the ledger must hold before an independent verifier may close on `sha`. */
export async function assertCloseable(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  obj: RawWorkObjectiveRow,
  sha: string,
): Promise<void> {
  const evidence = await selectWorkEvidence(tx, obj.objective_id);
  const gate = blockingGate(evidence);
  if (gate) {
    throw new WorkGraphError('ERR_INSUFFICIENT_EVIDENCE', `The newest gate is ${gate.gate_status} (eligible_count ${gate.eligible_count ?? 'unknown'}, failure_count ${gate.failure_count ?? 'unknown'}); rerun it before closing.`);
  }
  const bound = boundEvidence(obj, evidence);
  const matched = bound.filter((e) => e.sha256 === sha);
  const passing = matched.filter((e) => isVerificationEvidence(e, evidence));
  if (passing.length === 0) {
    if (matched.length > 0 && matched.some((e) => e.evidence_kind === 'gate_result')) {
      throw new WorkGraphError('ERR_INSUFFICIENT_EVIDENCE', 'A gate_result never closes work; attach separate verification_result evidence marked passed.');
    }
    if (matched.length > 0 || !bound.some((e) => isVerificationEvidence(e, evidence))) {
      throw new WorkGraphError('ERR_VERIFICATION_EVIDENCE_MISSING', 'No verification evidence recorded as passed is bound to the current attempt; a PR link, a failed check, or a check with no recorded result does not count.');
    }
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'No matching ledger evidence sha256 bound to worker_operation_id found.');
  }
  if (passing.every((e) => e.attached_by_principal === principal.principal_id)) {
    throw new WorkGraphError('ERR_SELF_CLOSE_FORBIDDEN', 'A verifier cannot close on evidence it attached itself.');
  }
  const unsaved = await selectUnsavedArtifacts(tx, [obj.objective_id, Number(obj.revision), obj.worker_operation_id]);
  if (unsaved.length > 0) {
    throw new WorkGraphError('ERR_DURABLE_COPY_REQUIRED', `Artifact ${unsaved[0]!.sha256} exists only on an ephemeral machine; record a verified durable copy first.`);
  }
}

export async function handleDurableCopy(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  obj: RawWorkObjectiveRow,
  args: Record<string, unknown>,
  ctx: WakeContext,
  idemKey: string,
): Promise<Record<string, unknown>> {
  const artifactSha = typeof args.artifact_sha256 === 'string' ? args.artifact_sha256 : '';
  const durableSha = typeof args.durable_sha256 === 'string' ? args.durable_sha256 : '';
  if (!SHA256_HEX_RE.test(artifactSha) || !SHA256_HEX_RE.test(durableSha)) {
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'artifact_sha256 and durable_sha256 must both be 64-character lowercase hex digests, the second computed from the copy itself.');
  }
  const durableRef = requireText(args, 'durable_ref');
  if (!DURABLE_REF_RE.test(durableRef)) {
    throw new WorkGraphError('ERR_DURABLE_COPY_REQUIRED', 'durable_ref must name a copy outside the machine: git-blob:, git-commit: or drive:.');
  }
  if (durableSha !== artifactSha) {
    throw new WorkGraphError('ERR_DURABLE_COPY_MISMATCH', 'durable_sha256 differs from artifact_sha256, so the copy is not the artifact.');
  }
  if (!(await selectWorkEvidence(tx, obj.objective_id)).some((e) => e.sha256 === artifactSha)) {
    throw new WorkGraphError('ERR_MISSING_OR_INVALID_EVIDENCE', 'artifact_sha256 is not evidence on this objective.');
  }
  const result = {
    ok: true,
    objective_id: obj.objective_id,
    project_id: obj.project_id,
    revision: Number(obj.revision),
    event_kind: ctx.eventKind,
    artifact_sha256: artifactSha,
    durable_ref: durableRef,
    durable_sha256: durableSha,
    duplicate_suppressed: false,
  };
  const known = (await selectWorkEventsByKind(tx, obj.objective_id, ctx.eventKind)).map((ev) => parseJsonObject(ev.payload_json));
  if (known.some((p) => p.artifact_sha256 === artifactSha && p.durable_ref === durableRef)) return { ...result, duplicate_suppressed: true };
  await insertWorkEvent(tx, [
    ctx.eventId, idemKey, obj.objective_id, obj.isolation_domain, obj.project_id, Number(obj.revision),
    ctx.eventKind, principal.principal_id, obj.worker_operation_id,
    obj.state, obj.state, Number(obj.state_rank), Number(obj.state_rank), false,
    JSON.stringify({ artifact_sha256: artifactSha, durable_ref: durableRef, durable_sha256: durableSha }),
    JSON.stringify(result), ctx.observedIso,
  ]);
  return result;
}
