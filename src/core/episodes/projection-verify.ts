import type { EpisodeStatus } from './types.ts';
import type {
  EpisodeApplicabilityStatus,
  EpisodeEvidenceEligibility,
  EpisodeExperimentGroup,
  EpisodeItem,
  EpisodeMeasurementSummary,
  EpisodeOutcomeSummary,
  EpisodeReasonEvidence,
  EpisodeSkillEvidence,
  EpisodeVerifierInfo,
} from './projection-types.ts';

const SUCCESS_STATUSES = new Set<EpisodeStatus>(['passed', 'ok', 'completed']);
const FAILURE_OR_ABORT_STATUSES = new Set<EpisodeStatus>([
  'failed', 'error', 'timeout', 'crashed', 'discarded', 'abandoned', 'cancelled',
]);

function isReversalReason(reason: string | undefined): boolean {
  return typeof reason === 'string' && /(?:^|[-_.])revert(?:ed|s|al)?(?:$|[-_.])/.test(reason);
}

function isReversalEvent(item: EpisodeItem): boolean {
  if (item.status === 'reverted') return true;
  if (
    ((item.kind === 'verification' && item.verdict === 'contradicts')
      || item.kind === 'correction'
      || item.kind === 'regression_link')
    && isReversalReason(item.reason)
  ) {
    return true;
  }
  return false;
}

function isFailedOrRevertedOutcome(item: EpisodeItem): boolean {
  return (
    item.reverted
    || item.status === 'reverted'
    || FAILURE_OR_ABORT_STATUSES.has(item.status)
    || item.tool_exit_ok === false
    || item.task_verified_ok === false
  );
}

function computeEvidenceEligibility(item: EpisodeItem): EpisodeEvidenceEligibility {
  if (item.reverted || item.status === 'reverted' || isReversalEvent(item)) return 'reverted';
  if (item.disputed || item.conflict || item.verification_state === 'contradicted') return 'disputed';
  if (FAILURE_OR_ABORT_STATUSES.has(item.status) || item.tool_exit_ok === false || item.task_verified_ok === false) {
    return 'failed';
  }
  if (item.applicability_status === 'expired') return 'expired';
  if (
    SUCCESS_STATUSES.has(item.status)
    && item.verification_state === 'verified_independent'
    && item.applicability_status === 'applicable'
    && !item.has_missing_evidence
  ) {
    return 'eligible';
  }
  return 'unverified';
}
import { MAX_TRAVERSAL_DEPTH, MAX_TRAVERSAL_VISITED } from './projection-types.ts';
import { addGap, compareCodeUnit, parseIsoMs, partitionKey, sortedUnique } from './projection-reconcile.ts';

export interface VerifyOutput {
  items: EpisodeItem[];
  partial: boolean;
  gaps: Record<string, number>;
}

type InvalidReason =
  | 'derived_missing_citation'
  | 'missing_citation'
  | 'expired_citation'
  | 'cyclic_citation'
  | 'traversal_budget_exceeded';

function computeApplicabilityStatus(
  item: EpisodeItem,
  nowMs: number | null,
  gaps: Record<string, number>,
): EpisodeApplicabilityStatus {
  if (item.valid_until !== undefined) {
    const validMs = parseIsoMs(item.valid_until);
    if (nowMs === null || validMs === null) {
      addGap(gaps, 'invalid_timestamp');
      return 'unknown';
    }
    return nowMs > validMs ? 'expired' : 'applicable';
  }
  if (typeof item.applicability === 'string' && item.applicability.length > 0) {
    return 'applicable';
  }
  return 'unknown';
}

function computeReasonEvidence(item: EpisodeItem): EpisodeReasonEvidence {
  if (typeof item.reason !== 'string' || item.reason.length === 0) return 'unknown';
  return item.provenance === 'derived' ? 'derived' : 'stated';
}

function computeSkillEvidence(item: EpisodeItem): EpisodeSkillEvidence {
  if (item.kind !== 'skill_event') return 'none';
  if (item.stage === 'suggested') return 'suggested';
  if (item.stage === 'read') return 'read_only';
  if (item.stage === 'applied') {
    if (
      item.provenance === 'observed' &&
      typeof item.step_id === 'string' &&
      item.step_id.length > 0 &&
      typeof item.revision === 'string' &&
      item.revision.length > 0
    ) {
      return 'applied';
    }
    return 'unverified';
  }
  return 'unknown';
}

function resolvePartitionId(
  aliases: Map<string, Map<string, string>>,
  pKey: string,
  rawId: string,
): string {
  return aliases.get(pKey)?.get(rawId) ?? rawId;
}

function validateDerivedPartition(
  partitionItems: EpisodeItem[],
  pKey: string,
  aliases: Map<string, Map<string, string>>,
  gaps: Record<string, number>,
): { active: EpisodeItem[]; partial: boolean } {
  const byId = new Map<string, EpisodeItem[]>();
  for (const item of partitionItems) {
    const bucket = byId.get(item.event_id);
    if (bucket) bucket.push(item);
    else byId.set(item.event_id, [item]);
  }

  const invalidCache = new Map<string, InvalidReason>();
  const depthCache = new Map<string, number>();

  function inspectNode(
    canonicalId: string,
    depth: number,
    stack: Set<string>,
    visited: Set<string>,
  ): { ok: true; subtreeDepth: number } | { ok: false; reason: InvalidReason } {
    if (depth > MAX_TRAVERSAL_DEPTH) {
      return { ok: false, reason: 'traversal_budget_exceeded' };
    }
    if (stack.has(canonicalId)) {
      return { ok: false, reason: 'cyclic_citation' };
    }
    const knownInvalid = invalidCache.get(canonicalId);
    if (knownInvalid !== undefined) {
      return { ok: false, reason: knownInvalid };
    }
    const knownDepth = depthCache.get(canonicalId);
    if (knownDepth !== undefined) {
      if (depth + knownDepth > MAX_TRAVERSAL_DEPTH) {
        return { ok: false, reason: 'traversal_budget_exceeded' };
      }
      return { ok: true, subtreeDepth: knownDepth };
    }

    visited.add(canonicalId);
    if (visited.size > MAX_TRAVERSAL_VISITED) {
      return { ok: false, reason: 'traversal_budget_exceeded' };
    }

    const variants = byId.get(canonicalId);
    if (!variants || variants.length === 0) {
      return { ok: false, reason: 'missing_citation' };
    }

    const derivedVariants = variants.filter((v) => v.provenance === 'derived');
    if (derivedVariants.length === 0) {
      depthCache.set(canonicalId, 0);
      return { ok: true, subtreeDepth: 0 };
    }

    stack.add(canonicalId);
    let maxChildDepth = 0;

    for (const v of derivedVariants) {
      if (v.cited_event_ids.length === 0) {
        stack.delete(canonicalId);
        if (depth === 0) invalidCache.set(canonicalId, 'derived_missing_citation');
        return { ok: false, reason: 'derived_missing_citation' };
      }
      for (const rawCite of v.cited_event_ids) {
        const targetId = resolvePartitionId(aliases, pKey, rawCite);
        if (!byId.has(targetId)) {
          stack.delete(canonicalId);
          if (depth === 0) invalidCache.set(canonicalId, 'missing_citation');
          return { ok: false, reason: 'missing_citation' };
        }
        const childRes = inspectNode(targetId, depth + 1, stack, visited);
        if (!childRes.ok) {
          stack.delete(canonicalId);
          if (depth === 0 && childRes.reason !== 'traversal_budget_exceeded') {
            invalidCache.set(canonicalId, childRes.reason);
          }
          return childRes;
        }
        const edgeDepth = 1 + childRes.subtreeDepth;
        if (edgeDepth > maxChildDepth) maxChildDepth = edgeDepth;
      }
    }

    stack.delete(canonicalId);
    depthCache.set(canonicalId, maxChildDepth);
    return { ok: true, subtreeDepth: maxChildDepth };
  }

  let partial = false;
  const suppressedIds = new Set<string>();

  for (const item of partitionItems) {
    if (item.provenance !== 'derived') continue;
    const res = inspectNode(item.event_id, 0, new Set<string>(), new Set<string>());
    if (!res.ok) {
      suppressedIds.add(item.event_id);
      addGap(gaps, res.reason);
      partial = true;
    }
  }

  const active = partitionItems.filter((item) => !(item.provenance === 'derived' && suppressedIds.has(item.event_id)));
  return { active, partial };
}

function sanitizeLinksPartition(
  activeItems: EpisodeItem[],
  pKey: string,
  aliases: Map<string, Map<string, string>>,
  gaps: Record<string, number>,
): boolean {
  const activeCanonicalIds = new Set<string>();
  const activeVisibleIds = new Set<string>();
  const activeTargets = new Set<string>();

  for (const item of activeItems) {
    activeCanonicalIds.add(item.event_id);
    activeVisibleIds.add(item.event_id);
    activeTargets.add(item.event_id);
    for (const rid of item.reconciled_event_ids) {
      activeVisibleIds.add(rid);
      activeTargets.add(rid);
    }
    if (item.run_id) activeTargets.add(item.run_id);
    if (item.experiment_id) activeTargets.add(item.experiment_id);
    if (item.artifact_ref) activeTargets.add(item.artifact_ref);
    if (item.test_id) activeTargets.add(item.test_id);
  }

  let partial = false;

  for (const item of activeItems) {
    let missingCount = 0;

    const keptCitations: string[] = [];
    for (const rawCite of item.cited_event_ids) {
      const resolved = resolvePartitionId(aliases, pKey, rawCite);
      if (activeCanonicalIds.has(resolved)) {
        keptCitations.push(activeVisibleIds.has(rawCite) ? rawCite : resolved);
      } else {
        missingCount += 1;
      }
    }
    item.cited_event_ids = sortedUnique(keptCitations);

    if (typeof item.parent_event_id === 'string' && item.parent_event_id.length > 0) {
      const resolvedParent = resolvePartitionId(aliases, pKey, item.parent_event_id);
      if (!activeCanonicalIds.has(resolvedParent)) {
        item.parent_event_id = null;
        missingCount += 1;
      }
    }

    if (typeof item.retry_of === 'string' && item.retry_of.length > 0) {
      const resolvedRetry = resolvePartitionId(aliases, pKey, item.retry_of);
      if (!activeCanonicalIds.has(resolvedRetry)) {
        item.retry_of = undefined;
        missingCount += 1;
      }
    }

    if (typeof item.target_id === 'string' && item.target_id.length > 0) {
      const resolvedTarget = resolvePartitionId(aliases, pKey, item.target_id);
      if (!activeTargets.has(item.target_id) && !activeCanonicalIds.has(resolvedTarget)) {
        item.target_id = undefined;
        missingCount += 1;
      }
    }

    if (missingCount > 0) {
      item.has_missing_evidence = true;
      partial = true;
      addGap(gaps, 'missing_reference', missingCount);
    }
  }

  return partial;
}

function isIndependentVerifier(verif: EpisodeItem, target: EpisodeItem): boolean {
  if (!verif.verifier) return false;
  if (verif.provenance !== 'observed') return false;
  if (!verif.principal || !target.principal || verif.principal === target.principal) return false;
  if (!verif.worker_id || !target.worker_id || verif.worker_id === target.worker_id) return false;

  if (target.artifact_hash !== undefined && verif.artifact_hash !== target.artifact_hash) return false;
  if (target.artifact_ref !== undefined && verif.artifact_ref !== target.artifact_ref) return false;
  if (target.test_id !== undefined && verif.test_id !== target.test_id) return false;
  if (target.after_commit !== undefined && verif.after_commit !== undefined && verif.after_commit !== target.after_commit) {
    return false;
  }
  const targetCodeRev = target.kind !== 'skill_event' && !target.skill_id ? target.revision : undefined;
  if (targetCodeRev !== undefined && verif.revision !== undefined && verif.revision !== targetCodeRev) {
    return false;
  }

  const hasArtifactHash = target.artifact_hash !== undefined && verif.artifact_hash === target.artifact_hash;
  const hasArtifactRef = target.artifact_ref !== undefined && verif.artifact_ref === target.artifact_ref;
  const hasCommit = target.after_commit !== undefined && verif.after_commit === target.after_commit;
  const hasRevision = targetCodeRev !== undefined && verif.revision === targetCodeRev;
  const hasTest = target.test_id !== undefined && verif.test_id === target.test_id;

  return hasArtifactHash || hasArtifactRef || hasCommit || hasRevision || hasTest;
}

function applyVerificationsAndDisputes(
  activeItems: EpisodeItem[],
  pKey: string,
  aliases: Map<string, Map<string, string>>,
  gaps: Record<string, number>,
  untilMs: number | null,
): boolean {
  const byId = new Map<string, EpisodeItem[]>();
  const byExpId = new Map<string, EpisodeItem[]>();

  for (const item of activeItems) {
    const idList = byId.get(item.event_id);
    if (idList) idList.push(item);
    else byId.set(item.event_id, [item]);

    if (item.kind === 'experiment_attempt' && item.experiment_id) {
      const expList = byExpId.get(item.experiment_id);
      if (expList) expList.push(item);
      else byExpId.set(item.experiment_id, [item]);
    }
  }

  let partial = false;
  const verificationsByTarget = new Map<EpisodeItem, EpisodeItem[]>();
  const reversalsByTarget = new Map<EpisodeItem, EpisodeItem[]>();
  const withinDatedCutoff = (item: EpisodeItem): boolean =>
    untilMs === null || (item.occurred_at !== null && (parseIsoMs(item.occurred_at) ?? Infinity) <= untilMs);
  const verifications = activeItems.filter((item) =>
    item.kind === 'verification'
    && (withinDatedCutoff(item) || (untilMs !== null && item.occurred_at === null && item.verdict === 'contradicts')),
  );

  for (const verif of verifications) {
    if (!verif.target_id) continue;
    const resolvedTarget = resolvePartitionId(aliases, pKey, verif.target_id);
    const directTargets = byId.get(resolvedTarget);
    const targets = directTargets && directTargets.length > 0 ? directTargets : byExpId.get(verif.target_id) ?? [];
    let attached = false;
    for (const target of targets) {
      if (target === verif) continue;
      const list = verificationsByTarget.get(target);
      if (list) list.push(verif);
      else verificationsByTarget.set(target, [verif]);
      attached = true;
    }
    if (attached && untilMs !== null && verif.occurred_at === null && verif.verdict === 'contradicts') {
      addGap(gaps, 'undated_dispute_uncertain_order');
      partial = true;
    }
  }

  for (const item of activeItems) {
    if (!isReversalEvent(item)) continue;
    const undatedUnderCutoff = untilMs !== null && item.occurred_at === null;
    if (!withinDatedCutoff(item) && !undatedUnderCutoff) continue;
    if (item.status === 'reverted') {
      item.reverted = true;
      if (item.reason) item.reversal_reasons = sortedUnique([...item.reversal_reasons, item.reason]);
    }
    if (!item.target_id) {
      if (undatedUnderCutoff) {
        addGap(gaps, 'undated_reversal_uncertain_order');
        partial = true;
      }
      continue;
    }
    const resolvedTarget = resolvePartitionId(aliases, pKey, item.target_id);
    const directTargets = byId.get(resolvedTarget);
    const targets = directTargets && directTargets.length > 0 ? directTargets : byExpId.get(item.target_id) ?? [];
    let attached = false;
    for (const target of targets) {
      if (target === item) continue;
      const list = reversalsByTarget.get(target);
      if (list) list.push(item);
      else reversalsByTarget.set(target, [item]);
      attached = true;
    }
    if (attached && undatedUnderCutoff) {
      addGap(gaps, 'undated_reversal_uncertain_order');
      partial = true;
    }
  }

  const hasDirectInvalidation = (x: EpisodeItem): boolean => {
    if (x.disputed || x.conflict || x.reverted) return true;
    if ((reversalsByTarget.get(x)?.length ?? 0) > 0) return true;
    const vs = verificationsByTarget.get(x);
    return vs !== undefined && vs.some((cv) => cv.verdict === 'contradicts');
  };

  const isActiveValidSupport = (v: EpisodeItem): boolean =>
    v.applicability_status !== 'expired'
    && SUCCESS_STATUSES.has(v.status)
    && !isFailedOrRevertedOutcome(v)
    && !hasDirectInvalidation(v);

  for (const item of activeItems) {
    const linked = verificationsByTarget.get(item) ?? [];
    const reversals = reversalsByTarget.get(item) ?? [];
    const verifierInfos: EpisodeVerifierInfo[] = [];
    const supports: string[] = [];
    const contradicts: string[] = [];
    const revertedBy: string[] = [...item.reverted_by_event_ids];
    const reversalReasons: string[] = [...item.reversal_reasons];
    let hasActiveIndependentSupport = false;
    let hasActiveReportedSupport = false;

    for (const rev of reversals) {
      item.reverted = true;
      revertedBy.push(rev.event_id);
      contradicts.push(rev.event_id);
      if (rev.reason) reversalReasons.push(rev.reason);
    }

    for (const v of linked) {
      const independent = isIndependentVerifier(v, item);
      const verdict = v.verdict ?? 'unknown';
      verifierInfos.push({
        event_id: v.event_id,
        principal: v.principal,
        worker_id: v.worker_id ?? null,
        verifier_id: v.verifier_id ?? null,
        verdict,
        independent,
        applicability: v.applicability ?? null,
        valid_until: v.valid_until ?? null,
        applicability_status: v.applicability_status,
      });

      if (verdict === 'supports') {
        supports.push(v.event_id);
        if (isActiveValidSupport(v)) {
          if (independent) hasActiveIndependentSupport = true;
          else hasActiveReportedSupport = true;
        }
      } else if (verdict === 'contradicts') {
        contradicts.push(v.event_id);
      }
    }

    verifierInfos.sort((a, b) => {
      const c1 = compareCodeUnit(a.event_id, b.event_id);
      if (c1 !== 0) return c1;
      const c2 = compareCodeUnit(a.principal, b.principal);
      if (c2 !== 0) return c2;
      return compareCodeUnit(a.worker_id ?? '', b.worker_id ?? '');
    });

    item.verified_by = verifierInfos;
    item.supporting_event_ids = sortedUnique(supports);
    item.contradicting_event_ids = sortedUnique(contradicts);
    item.reverted_by_event_ids = sortedUnique(revertedBy);
    item.reversal_reasons = sortedUnique(reversalReasons);

    const failedOrReverted = isFailedOrRevertedOutcome(item);

    if (contradicts.length || item.reverted) {
      item.verification_state = 'contradicted';
      if (contradicts.length) {
        item.disputed = true;
        item.dispute_citations = sortedUnique([
          ...item.dispute_citations,
          item.event_id,
          ...item.supporting_event_ids,
          ...item.contradicting_event_ids,
        ]);
      }
    } else if (hasActiveIndependentSupport && !failedOrReverted) {
      item.verification_state = 'verified_independent';
    } else if (item.kind === 'verification') {
      const targetId = item.target_id ? resolvePartitionId(aliases, pKey, item.target_id) : undefined;
      const targets = targetId ? byId.get(targetId) ?? byExpId.get(item.target_id!) ?? [] : [];
      if (targets.length === 0) {
        item.verification_state = 'unknown';
      } else if (item.verdict === 'contradicts') {
        item.verification_state = 'contradicted';
      } else if (item.verdict === 'supports') {
        const ind =
          !failedOrReverted
          && SUCCESS_STATUSES.has(item.status)
          && item.applicability_status !== 'expired'
          && !hasDirectInvalidation(item)
          && targets.some((t) =>
            !isFailedOrRevertedOutcome(t)
            && t.applicability_status !== 'expired'
            && !hasDirectInvalidation(t)
            && isIndependentVerifier(item, t),
          );
        item.verification_state = ind ? 'verified_independent' : 'reported';
      } else {
        item.verification_state = 'unknown';
      }
    } else if (hasActiveReportedSupport || item.provenance === 'agent_reported') {
      item.verification_state = 'reported';
    } else {
      item.verification_state = 'unknown';
    }
  }

  for (const item of activeItems) {
    if (item.kind !== 'verification' || item.verdict !== 'supports' || !item.target_id) continue;
    const resolvedTarget = resolvePartitionId(aliases, pKey, item.target_id);
    const targets = byId.get(resolvedTarget) ?? byExpId.get(item.target_id) ?? [];
    const revertedTargets = targets.filter((t) => t.reverted);
    if (revertedTargets.length > 0 && revertedTargets.length === targets.length) {
      item.reverted = true;
      item.reverted_by_event_ids = sortedUnique([
        ...item.reverted_by_event_ids,
        ...revertedTargets.flatMap((t) => t.reverted_by_event_ids),
      ]);
      item.reversal_reasons = sortedUnique([
        ...item.reversal_reasons,
        ...revertedTargets.flatMap((t) => t.reversal_reasons),
      ]);
      item.verification_state = 'contradicted';
    }
  }

  if (propagateDisputesAndReconcileSupport(activeItems, pKey, aliases, byId, byExpId, verificationsByTarget, isActiveValidSupport, gaps)) {
    partial = true;
  }

  for (const item of activeItems) {
    item.evidence_eligibility = computeEvidenceEligibility(item);
    if (item.has_missing_evidence) {
      item.evidence_status = 'partial';
    } else if (item.status === 'unknown' || item.unknown_fields.length > 0) {
      item.evidence_status = 'unknown';
    } else {
      item.evidence_status = 'complete';
    }
  }

  return partial;
}

function propagateDisputesAndReconcileSupport(
  activeItems: EpisodeItem[],
  pKey: string,
  aliases: Map<string, Map<string, string>>,
  byId: Map<string, EpisodeItem[]>,
  byExpId: Map<string, EpisodeItem[]>,
  verificationsByTarget: Map<EpisodeItem, EpisodeItem[]>,
  isActiveValidSupport: (v: EpisodeItem) => boolean,
  gaps: Record<string, number>,
): boolean {
  let partial = false;
  const dependents = new Map<string, EpisodeItem[]>();
  const addDependent = (dependedId: string, dependent: EpisodeItem) => {
    const list = dependents.get(dependedId);
    if (list) list.push(dependent);
    else dependents.set(dependedId, [dependent]);
  };

  for (const item of activeItems) {
    if (item.kind === 'regression_link' || item.kind === 'recurrence') continue;
    const isReversal = isReversalEvent(item);
    const refs = new Set<string>();
    for (const cite of item.cited_event_ids) {
      refs.add(resolvePartitionId(aliases, pKey, cite));
    }
    if (item.target_id && !isReversal && !(item.kind === 'verification' && item.verdict === 'contradicts')) {
      const resolvedTarget = resolvePartitionId(aliases, pKey, item.target_id);
      refs.add(resolvedTarget);
      if (!byId.has(resolvedTarget)) {
        for (const t of byExpId.get(item.target_id) ?? []) refs.add(t.event_id);
      }
    }
    for (const refId of refs) {
      if (refId === item.event_id) continue;
      if (isReversal || (item.kind === 'verification' && item.verdict === 'contradicts')) {
        const targetItems = byId.get(refId) ?? [];
        if (targetItems.some((t) => t.contradicting_event_ids.includes(item.event_id))) continue;
      }
      addDependent(refId, item);
    }
  }

  const directlyDisputed = activeItems.filter((item) => item.disputed);
  for (const origin of directlyDisputed) {
    const queue: { item: EpisodeItem; depth: number; viaId: string }[] = [];
    const visited = new Set<EpisodeItem>([origin]);
    for (const dep of dependents.get(origin.event_id) ?? []) {
      queue.push({ item: dep, depth: 1, viaId: origin.event_id });
    }
    let head = 0;
    while (head < queue.length) {
      const current = queue[head++]!;
      if (current.depth > MAX_TRAVERSAL_DEPTH || visited.size >= MAX_TRAVERSAL_VISITED) {
        partial = true;
        addGap(gaps, 'dispute_traversal_budget_exceeded');
        continue;
      }
      if (visited.has(current.item)) continue;
      visited.add(current.item);
      current.item.disputed = true;
      current.item.dispute_citations = sortedUnique([
        ...current.item.dispute_citations,
        ...origin.dispute_citations,
      ]);
      current.item.disputed_via_event_ids = sortedUnique([
        ...current.item.disputed_via_event_ids,
        current.viaId,
      ]);
      for (const next of dependents.get(current.item.event_id) ?? []) {
        if (!visited.has(next)) {
          queue.push({ item: next, depth: current.depth + 1, viaId: current.item.event_id });
        }
      }
    }
  }

  for (const item of activeItems) {
    if (item.verification_state !== 'verified_independent') continue;
    if (item.kind === 'verification' && item.verdict === 'supports') {
      const targetId = item.target_id ? resolvePartitionId(aliases, pKey, item.target_id) : undefined;
      const targets = targetId ? byId.get(targetId) ?? byExpId.get(item.target_id!) ?? [] : [];
      const stillValid =
        !isFailedOrRevertedOutcome(item)
        && SUCCESS_STATUSES.has(item.status)
        && item.applicability_status !== 'expired'
        && !item.disputed
        && !item.conflict
        && targets.some((t) =>
          !isFailedOrRevertedOutcome(t)
          && t.applicability_status !== 'expired'
          && !t.disputed
          && !t.conflict
          && t.verification_state !== 'contradicted'
          && isIndependentVerifier(item, t),
        );
      if (!stillValid) {
        item.verification_state = item.disputed || item.reverted || item.contradicting_event_ids.length > 0
          ? 'contradicted'
          : 'reported';
      }
      continue;
    }
    const linked = verificationsByTarget.get(item) ?? [];
    let stillInd = false;
    let stillRep = false;
    for (const v of linked) {
      if (v.verdict !== 'supports' || !isActiveValidSupport(v)) continue;
      if (isIndependentVerifier(v, item)) stillInd = true;
      else stillRep = true;
    }
    if (!stillInd) {
      item.verification_state = stillRep || item.provenance === 'agent_reported' ? 'reported' : 'unknown';
    }
  }
  return partial;
}

function buildExperimentGroupsPartition(
  activeItems: EpisodeItem[],
  pKey: string,
  aliases: Map<string, Map<string, string>>,
): void {
  const byExp = new Map<string, EpisodeItem[]>();
  const expIdByEvent = new Map<string, string>();

  for (const item of activeItems) {
    if (!item.experiment_id) continue;
    expIdByEvent.set(item.event_id, item.experiment_id);
    const list = byExp.get(item.experiment_id);
    if (list) list.push(item);
    else byExp.set(item.experiment_id, [item]);
  }

  for (const item of activeItems) {
    if (item.experiment_id) continue;
    let linkedExp: string | undefined;
    if (item.target_id) {
      const resolved = resolvePartitionId(aliases, pKey, item.target_id);
      linkedExp = byExp.has(item.target_id) ? item.target_id : expIdByEvent.get(resolved);
    }
    if (!linkedExp && item.parent_event_id) {
      const resolved = resolvePartitionId(aliases, pKey, item.parent_event_id);
      linkedExp = expIdByEvent.get(resolved);
    }
    if (linkedExp) {
      const list = byExp.get(linkedExp)!;
      list.push(item);
    }
  }

  for (const [expId, members] of byExp.entries()) {
    const attemptIds: string[] = [];
    const objectives: string[] = [];
    const hypotheses: string[] = [];
    const alternatives: string[] = [];
    const setups: string[] = [];
    const controls: string[] = [];
    const variables: string[] = [];
    const measurements: EpisodeMeasurementSummary[] = [];
    const outcomes: EpisodeOutcomeSummary[] = [];
    const corrections: string[] = [];
    const verifications: string[] = [];
    const counterevidence: string[] = [];
    const citations: string[] = [];

    for (const m of members) {
      citations.push(m.event_id);
      if (m.kind === 'experiment_attempt') {
        attemptIds.push(m.event_id);
        outcomes.push({
          event_id: m.event_id,
          status: m.status,
          attempt: m.attempt ?? null,
          reason: m.reason ?? null,
          reason_evidence: m.reason_evidence,
        });
      } else if (m.kind === 'correction') {
        corrections.push(m.event_id);
      } else if (m.kind === 'verification') {
        verifications.push(m.event_id);
        if (m.verdict === 'contradicts') counterevidence.push(m.event_id);
      }

      if (m.objective) objectives.push(m.objective);
      if (m.hypothesis) hypotheses.push(m.hypothesis);
      if (m.alternative) alternatives.push(m.alternative);
      if (m.setup) setups.push(m.setup);
      if (m.control) controls.push(m.control);
      if (m.variable) variables.push(m.variable);
      if (typeof m.measurement === 'number' && Number.isFinite(m.measurement)) {
        measurements.push({
          event_id: m.event_id,
          measurement: m.measurement,
          unit: m.unit ?? null,
          variable: m.variable ?? null,
        });
      }
      for (const cId of m.contradicting_event_ids) counterevidence.push(cId);
    }

    measurements.sort((a, b) => compareCodeUnit(a.event_id, b.event_id));
    outcomes.sort((a, b) => compareCodeUnit(a.event_id, b.event_id));

    const group: EpisodeExperimentGroup = {
      experiment_id: expId,
      attempt_event_ids: sortedUnique(attemptIds),
      objectives: sortedUnique(objectives),
      hypotheses: sortedUnique(hypotheses),
      alternatives: sortedUnique(alternatives),
      setups: sortedUnique(setups),
      controls: sortedUnique(controls),
      variables: sortedUnique(variables),
      measurements,
      outcomes,
      correction_event_ids: sortedUnique(corrections),
      verification_event_ids: sortedUnique(verifications),
      counterevidence_event_ids: sortedUnique(counterevidence),
      cited_event_ids: sortedUnique(citations),
    };

    for (const m of members) {
      m.experiment_group = group;
    }
  }
}

export function verifyAndEnrichItems(
  items: EpisodeItem[],
  aliases: Map<string, Map<string, string>>,
  now: string,
  gaps: Record<string, number>,
  untilMs: number | null = null,
): VerifyOutput {
  const nowMs = parseIsoMs(now);
  let partial = false;
  if (nowMs === null) {
    addGap(gaps, 'invalid_now_timestamp');
    partial = true;
  }

  for (const item of items) {
    item.applicability_status = computeApplicabilityStatus(item, nowMs, gaps);
    item.reason_evidence = computeReasonEvidence(item);
    item.skill_evidence = computeSkillEvidence(item);
  }

  const byPartition = new Map<string, EpisodeItem[]>();
  for (const item of items) {
    const pKey = partitionKey(item);
    const list = byPartition.get(pKey);
    if (list) list.push(item);
    else byPartition.set(pKey, [item]);
  }

  const surviving: EpisodeItem[] = [];
  for (const pKey of Array.from(byPartition.keys()).sort(compareCodeUnit)) {
    const partitionItems = byPartition.get(pKey)!;
    const derivedRes = validateDerivedPartition(partitionItems, pKey, aliases, gaps);
    if (derivedRes.partial) partial = true;

    const linkPartial = sanitizeLinksPartition(derivedRes.active, pKey, aliases, gaps);
    if (linkPartial) partial = true;

    const disputePartial = applyVerificationsAndDisputes(derivedRes.active, pKey, aliases, gaps, untilMs);
    if (disputePartial) partial = true;

    buildExperimentGroupsPartition(derivedRes.active, pKey, aliases);
    surviving.push(...derivedRes.active);
  }

  return { items: surviving, partial, gaps };
}
