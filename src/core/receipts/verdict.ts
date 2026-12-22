/**
 * Pure fail-closed validator and verdict evaluator for gbrain.revision_receipt.v1
 * (contract_revision '1.3'). Zero I/O or engine dependencies.
 */
import {
  REVISION_RECEIPT_CONTRACT_REVISION,
  REVISION_RECEIPT_SCHEMA_VERSION,
  type DerivedViewsCleared,
  type PathAppliedEvidence,
  type ReceiptVerdict,
  type RevisionEffectName,
  type RevisionReceipt,
  type RevisionReceiptPathEntry,
  type RevisionReceiptPathSet,
} from './types.ts';

const EFFECT_NAMES: readonly RevisionEffectName[] = [
  'git',
  'worktree',
  'index',
  'embed',
  'facts_backstop',
  'loops',
];

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function parseIsoMs(v: unknown): number | null {
  if (!nonEmptyString(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * True iff index evidence proves state='applied', non-null applied_version,
 * non-null expected_content_sha256, matching applied_content_sha256, and matched=true.
 */
export function isIndexEvidenceMatched(evidence: PathAppliedEvidence): boolean {
  return (
    evidence.index.matched === true &&
    evidence.index.state === 'applied' &&
    nonEmptyString(evidence.index.applied_version) &&
    nonEmptyString(evidence.expected_content_sha256) &&
    evidence.index.applied_content_sha256 === evidence.expected_content_sha256
  );
}

/**
 * True iff embed evidence proves state='applied', non-null applied_version,
 * non-null expected_content_sha256, matching applied_content_sha256, and matched=true.
 */
export function isEmbedEvidenceMatched(evidence: PathAppliedEvidence): boolean {
  return (
    evidence.embed.matched === true &&
    evidence.embed.state === 'applied' &&
    nonEmptyString(evidence.embed.applied_version) &&
    nonEmptyString(evidence.expected_content_sha256) &&
    evidence.embed.applied_content_sha256 === evidence.expected_content_sha256
  );
}

/** True iff ALL SIX mandatory derived views are positively verified cleared. */
export function areAllDerivedViewsCleared(cleared: DerivedViewsCleared): boolean {
  return (
    cleared.chunks === true &&
    cleared.timeline_entries === true &&
    cleared.links_csr === true &&
    cleared.vectors === true &&
    cleared.takes_and_facts === true &&
    cleared.raw_data === true
  );
}

function hasAppliedEvidenceIntegrityViolation(entry: RevisionReceiptPathEntry): string | null {
  const ev = entry.applied_evidence;
  if (!ev) return null;
  if (ev.index.matched && !isIndexEvidenceMatched(ev)) {
    return `path '${entry.path}' sets index.matched=true without valid applied state, non-null applied_version, and matching content sha256`;
  }
  if (ev.index.state === 'applied' && !nonEmptyString(ev.index.applied_version)) {
    return `path '${entry.path}' sets index.state='applied' with null/empty applied_version`;
  }
  if (ev.embed.matched && !isEmbedEvidenceMatched(ev)) {
    return `path '${entry.path}' sets embed.matched=true without valid applied state, non-null applied_version, and matching content sha256`;
  }
  if (ev.embed.state === 'applied' && !nonEmptyString(ev.embed.applied_version)) {
    return `path '${entry.path}' sets embed.state='applied' with null/empty applied_version`;
  }
  return null;
}

/**
 * Validate structural & security invariants on a RevisionReceipt.
 * Returns an empty array when valid; non-empty violation strings otherwise.
 */
export function validateRevisionReceiptShape(
  receipt: Omit<RevisionReceipt, 'verdict' | 'verified_complete'> | RevisionReceipt,
): string[] {
  const violations: string[] = [];
  if (receipt.schema_version !== REVISION_RECEIPT_SCHEMA_VERSION) {
    violations.push(`schema_version must be '${REVISION_RECEIPT_SCHEMA_VERSION}'`);
  }
  if (receipt.contract_revision !== REVISION_RECEIPT_CONTRACT_REVISION) {
    violations.push(`contract_revision must be '${REVISION_RECEIPT_CONTRACT_REVISION}'`);
  }
  if (!nonEmptyString(receipt.brain_id)) {
    violations.push('brain_id must be a non-empty string');
  }
  if (!nonEmptyString(receipt.source_id)) {
    violations.push('source_id must be a non-empty string');
  }
  if (!nonEmptyString(receipt.source_incarnation)) {
    violations.push('source_incarnation must be a non-empty string');
  }
  if (!nonEmptyString(receipt.requested_revision)) {
    violations.push('requested_revision must be a non-empty string');
  }
  if (receipt.path_set?.covers !== 'named_paths' && receipt.path_set?.covers !== 'whole_source') {
    violations.push("path_set.covers must be 'named_paths' or 'whole_source'");
  }
  if (!Array.isArray(receipt.scope?.caller_principals) || receipt.scope.caller_principals.length === 0) {
    violations.push('scope.caller_principals must be a non-empty array');
  }
  if (receipt.scope && 'allowed_sources' in (receipt.scope as unknown as Record<string, unknown>)) {
    violations.push('scope must not expose allowed_sources');
  }

  if (receipt.scope?.scope_filtered === true) {
    if (receipt.write_request_id !== null) {
      violations.push('unauthorized/scope_filtered response must set write_request_id=null');
    }
    if (receipt.holds_and_skips.length > 0) {
      violations.push('unauthorized/scope_filtered response must set holds_and_skips=[]');
    }
    for (const p of receipt.paths) {
      if (
        p.status !== 'absent' ||
        p.page_id !== null ||
        p.bound_revision !== null ||
        p.revision_matched !== false ||
        p.content_sha256 !== null ||
        p.replay_eligible !== false ||
        p.reason_code !== null ||
        p.hold_or_skip !== null ||
        p.applied_evidence !== null ||
        p.deletion_proof !== null
      ) {
        violations.push(`unauthorized/scope_filtered path '${p.path}' leaked non-absent state or evidence`);
      }
    }
  }

  const observedMs = parseIsoMs(receipt.observed_at_utc);
  if (observedMs === null) {
    violations.push('observed_at_utc must be a valid ISO-8601 timestamp');
  } else {
    const asOfMs = parseIsoMs(receipt.checkpoint_coverage?.as_of_utc);
    if (asOfMs === null) {
      violations.push('checkpoint_coverage.as_of_utc must be a valid ISO-8601 timestamp');
    } else if (observedMs < asOfMs) {
      violations.push('invalid chronology: observed_at_utc < checkpoint_coverage.as_of_utc');
    }
    const activatedMs = parseIsoMs(receipt.generation?.activated_at_utc);
    if (activatedMs === null) {
      violations.push('generation.activated_at_utc must be a valid ISO-8601 timestamp');
    } else if (observedMs < activatedMs) {
      violations.push('invalid chronology: observed_at_utc < generation.activated_at_utc');
    }
    for (const effectName of EFFECT_NAMES) {
      const updatedAt = receipt.effects?.[effectName]?.updated_at;
      if (updatedAt !== null && updatedAt !== undefined) {
        const effMs = parseIsoMs(updatedAt);
        if (effMs === null) {
          violations.push(`effects.${effectName}.updated_at must be a valid ISO-8601 timestamp`);
        } else if (observedMs < effMs) {
          violations.push(`invalid chronology: observed_at_utc < effects.${effectName}.updated_at`);
        }
      }
    }
    for (const entry of receipt.paths) {
      const deletedAt = entry.deletion_proof?.deleted_at_utc;
      if (deletedAt !== null && deletedAt !== undefined) {
        const delMs = parseIsoMs(deletedAt);
        if (delMs === null) {
          violations.push(`path '${entry.path}' deletion_proof.deleted_at_utc must be a valid ISO-8601 timestamp`);
        } else if (observedMs < delMs) {
          violations.push(`invalid chronology: observed_at_utc < deletion_proof.deleted_at_utc on '${entry.path}'`);
        }
      }
    }
  }

  for (const entry of receipt.paths) {
    const evErr = hasAppliedEvidenceIntegrityViolation(entry);
    if (evErr) violations.push(evErr);
  }

  return violations;
}

/**
 * Whether what a receipt says it covers cannot be what its entries list. A receipt for a whole source lists the pages it
 * found, so it never has an absent one: that is a name somebody asked for. One for named paths names at least one.
 */
function coversContradictsPaths(receipt: Pick<RevisionReceipt, 'path_set' | 'paths'>): boolean {
  return receipt.path_set?.covers === 'whole_source' ? receipt.paths.some((entry) => entry.status === 'absent') : receipt.paths.length === 0;
}

export interface VerdictEvaluation {
  verdict: ReceiptVerdict;
  verified_complete: boolean;
  reasons: string[];
}

/**
 * Deterministic fail-closed verdict evaluation matching the v1.3 canonical contract. A reader passes the coverage it asked
 * for, and a receipt that speaks for something else is refused.
 */
export function evaluateRevisionReceipt(
  receipt: Omit<RevisionReceipt, 'verdict' | 'verified_complete'> | RevisionReceipt,
  askedFor?: RevisionReceiptPathSet['covers'],
): VerdictEvaluation {
  const failClosedReasons: string[] = [];
  const incompleteReasons: string[] = [];

  for (const v of validateRevisionReceiptShape(receipt)) {
    failClosedReasons.push(`shape_violation: ${v}`);
  }

  if (askedFor !== undefined && receipt.path_set?.covers !== askedFor) {
    failClosedReasons.push('path_set_covers_mismatch');
  }
  if (coversContradictsPaths(receipt)) {
    failClosedReasons.push('path_set_covers_contradicts_paths');
  }
  if (receipt.expected_brain_id !== null && receipt.brain_id !== receipt.expected_brain_id) {
    failClosedReasons.push('brain_id_mismatch');
  }
  if (receipt.expected_write_request_id !== null && receipt.write_request_id !== receipt.expected_write_request_id) {
    failClosedReasons.push('write_request_id_mismatch');
  }
  if (!Number.isSafeInteger(receipt.generation.generation_seq)) {
    failClosedReasons.push('generation_seq_not_exact');
  }
  if (
    receipt.expected_source_incarnation !== null &&
    receipt.source_incarnation !== receipt.expected_source_incarnation
  ) {
    failClosedReasons.push('source_incarnation_mismatch');
  }
  if (
    receipt.generation.expected_min_generation_seq !== null &&
    receipt.generation.generation_seq < receipt.generation.expected_min_generation_seq
  ) {
    failClosedReasons.push('generation_seq_regression');
  }
  if (receipt.resolved_revision === null) {
    failClosedReasons.push('resolved_revision_null');
  }
  if (receipt.scope.scope_filtered) {
    failClosedReasons.push('scope_filtered');
  }
  if (receipt.degraded) {
    failClosedReasons.push('degraded');
  }
  if (
    receipt.path_set.completeness !== 'exhaustive' ||
    receipt.path_set.exhaustive !== true ||
    receipt.path_set.truncated === true ||
    receipt.path_set.omitted_count > 0 ||
    receipt.path_set.returned_count !== receipt.paths.length ||
    receipt.path_set.returned_count + receipt.path_set.omitted_count !== receipt.path_set.requested_count
  ) {
    failClosedReasons.push('path_set_not_exhaustive');
  }

  for (const effectName of EFFECT_NAMES) {
    const eff = receipt.effects[effectName];
    if (!eff || eff.state === 'unknown') {
      failClosedReasons.push(`effect_${effectName}_unknown`);
    } else if (eff.state !== 'complete' && eff.state !== 'not_applicable') {
      incompleteReasons.push(`effect_${effectName}_${eff.state}`);
    }
  }

  for (const entry of receipt.paths) {
    if (entry.status === 'unknown') {
      failClosedReasons.push(`path_unknown:${entry.path}`);
      continue;
    }
    if (entry.applied_evidence) {
      if (entry.applied_evidence.index.state === 'unknown' || entry.applied_evidence.embed.state === 'unknown') {
        failClosedReasons.push(`path_applied_evidence_unknown:${entry.path}`);
        continue;
      }
      if (hasAppliedEvidenceIntegrityViolation(entry)) {
        failClosedReasons.push(`path_applied_evidence_invalid:${entry.path}`);
        continue;
      }
    }

    if (entry.status === 'held' || entry.status === 'skipped' || entry.status === 'absent' || entry.status === 'embedding_pending') {
      incompleteReasons.push(`path_${entry.status}:${entry.path}`);
      continue;
    }

    if (entry.revision_matched && entry.bound_revision !== receipt.resolved_revision) {
      failClosedReasons.push(`path_bound_revision_contradicts_receipt:${entry.path}`);
      continue;
    }
    if (entry.applied_evidence && entry.applied_evidence.expected_content_sha256 !== entry.content_sha256) {
      failClosedReasons.push(`path_evidence_for_other_content:${entry.path}`);
      continue;
    }

    if (!entry.revision_matched) {
      incompleteReasons.push(`path_revision_unmatched:${entry.path}`);
      continue;
    }

    if (entry.status === 'indexed') {
      const ev = entry.applied_evidence;
      if (!ev || !isIndexEvidenceMatched(ev) || ev.embed.state !== 'not_applicable') {
        incompleteReasons.push(`path_indexed_missing_evidence_or_embed_required:${entry.path}`);
      }
    } else if (entry.status === 'embedding_complete') {
      const ev = entry.applied_evidence;
      if (!ev || !isIndexEvidenceMatched(ev) || !isEmbedEvidenceMatched(ev)) {
        incompleteReasons.push(`path_embedding_evidence_unmatched:${entry.path}`);
      }
    } else if (entry.status === 'deleted') {
      const proof = entry.deletion_proof;
      if (!proof || proof.verified_absent !== true || !areAllDerivedViewsCleared(proof.derived_views_cleared)) {
        incompleteReasons.push(`path_deletion_proof_incomplete:${entry.path}`);
      }
    }
  }

  if (failClosedReasons.length > 0) {
    return { verdict: 'fail_closed', verified_complete: false, reasons: failClosedReasons };
  }

  if (!receipt.checkpoint_coverage.complete) {
    incompleteReasons.push('checkpoint_coverage_incomplete');
  }
  if (
    receipt.resolved_revision !== null &&
    receipt.checkpoint_coverage.covered_through_revision !== receipt.resolved_revision
  ) {
    incompleteReasons.push('checkpoint_coverage_lagging');
  }
  if (receipt.holds_and_skips.length > 0) {
    incompleteReasons.push('holds_or_skips_present');
  }

  if (incompleteReasons.length > 0) {
    return { verdict: 'incomplete', verified_complete: false, reasons: incompleteReasons };
  }

  return { verdict: 'pass', verified_complete: true, reasons: [] };
}

/**
 * Whether a receipt proves its whole source. A pass alone does not: one for named paths is just as exhaustive, and speaks
 * for those paths only. A copy that lost `path_set.covers` on the way proves nothing.
 */
export function provesWholeSource(receipt: RevisionReceipt): boolean {
  return evaluateRevisionReceipt(receipt, 'whole_source').verified_complete;
}
