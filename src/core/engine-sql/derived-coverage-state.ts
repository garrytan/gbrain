/**
 * Pure TypeScript state machine for durable derived-state coverage rows
 * (`page_extraction_state`, v358).
 *
 * Every mutation executes inside a single transactional lock order
 * (`pages FOR SHARE` -> `page_extraction_state FOR UPDATE`) in
 * `derived-coverage.ts`, delegates transition math here, and writes back one
 * validated row. Keeping all invariants in pure functions eliminates divergent
 * multi-branch `ON CONFLICT` SQL and guarantees monotonic pipeline versions,
 * strict revision/attempt fencing, and Cut C dispatch preservation.
 */

export type DerivedPipeline = 'facts_backstop' | 'extract_atoms' | 'conversation_facts';

export type DerivedCoverageOutcome =
  | 'pending'
  | 'covered_populated'
  | 'covered_empty'
  | 'partial_truncated'
  | 'skipped_policy'
  | 'deferred'
  | 'failed'
  | 'uncertain_reconciling'
  | 'budget_exhausted'
  | 'ambiguous_held';

export interface DerivedCoverageWritePolicy {
  origin_kind: string;
  pending_revision?: string;
  /** #13122: this content's one retry of a call our own shutdown interrupted was used. Outlives deferrals; dropped once the content or policy changes, is covered, or an operator retries. */
  shutdown_retry_used?: true;
  authority_revision?: string;
  authority_extractable_hash?: string;
  authority_body_generation?: number;
  notability_filter?: 'all' | 'medium-and-up' | 'high-only';
  visibility?: string;
  remote_write?: boolean;
  session_key?: string | null;
  principal_kind?: string | null;
  principal_id?: string | null;
}

export interface DerivedCoverageRow {
  page_id: number;
  pipeline: DerivedPipeline;
  pipeline_version: number;
  covered_revision: string | null;
  covered_extractable_hash: string | null;
  policy_hash: string | null;
  lineage_hash: string | null;
  outcome: DerivedCoverageOutcome | null;
  last_attempted_revision: string | null;
  last_attempted_at: string | null;
  first_pending_at: string | null;
  next_retry_at: string | null;
  consecutive_failures: number;
  failure_budget_spent: number;
  last_error_code: string | null;
  in_flight_owner: string | null;
  in_flight_lease_expires_at: string | null;
  in_flight_attempt_id: string | null;
  in_flight_idempotency_key: string | null;
  dispatched_at: string | null;
  provider_batch_ref: string | null;
  authority_request_id: string | null;
  write_policy: DerivedCoverageWritePolicy | null;
  updated_at: string;
}

export interface LockedPageSnapshot {
  id: number;
  knowledgeRevision: string | null;
  deletedAt: string | null;
}

export interface TransitionClock {
  nowIso: string;
  nowMs: number;
}

export interface TransitionDecision<R> {
  write: DerivedCoverageRow | null;
  result: R;
}

export const DERIVED_COVERAGE_PIPELINE_VERSION: Readonly<Record<DerivedPipeline, number>> = {
  facts_backstop: 1,
  extract_atoms: 1,
  conversation_facts: 1,
};

export const DEFAULT_MAX_FAILURE_BUDGET = 5;
export const DEFAULT_IN_FLIGHT_LEASE_MS = 120_000;

export const TERMINAL_COVERED_OUTCOMES: ReadonlySet<DerivedCoverageOutcome> = new Set([
  'covered_populated',
  'covered_empty',
  'partial_truncated',
  'skipped_policy',
]);

export const CONTENT_COVERED_OUTCOMES: ReadonlySet<DerivedCoverageOutcome> = new Set([
  'covered_populated',
  'covered_empty',
  'partial_truncated',
]);

export const HELD_OUTCOMES: ReadonlySet<DerivedCoverageOutcome> = new Set([
  'budget_exhausted',
  'ambiguous_held',
]);

export function isTerminalCoveredOutcome(o: DerivedCoverageOutcome | null): boolean {
  return o !== null && TERMINAL_COVERED_OUTCOMES.has(o);
}

export function isContentCoveredOutcome(o: DerivedCoverageOutcome | null): boolean {
  return o !== null && CONTENT_COVERED_OUTCOMES.has(o);
}

export function isHeldOutcome(o: DerivedCoverageOutcome | null): boolean {
  return o !== null && HELD_OUTCOMES.has(o);
}

function withoutShutdownRetryUsed(policy: DerivedCoverageWritePolicy | null): DerivedCoverageWritePolicy | null {
  if (!policy?.shutdown_retry_used) return policy;
  const { shutdown_retry_used: _used, ...rest } = policy;
  return rest;
}

export function policyScopeRevision(wp: DerivedCoverageWritePolicy | null | undefined): string | null {
  return wp?.authority_revision ?? wp?.pending_revision ?? null;
}

/** The policy an unmanaged extraction is about to publish under. */
export interface FactsOffer {
  visibility: string;
  notabilityFilter: NonNullable<DerivedCoverageWritePolicy['notability_filter']>;
  remoteWrite: boolean;
  /** Set for a job without a page revision (queued by hand or by an older gbrain): it asks for the page as it is now. */
  currentText?: boolean;
  /** Recorded with an offer the claim itself makes, so a later re-queue of the page keeps the same policy hash and session. */
  originKind?: string;
  sessionKey?: string;
}

/** Whether a page's newest offer was made for this body. Tag and timeline edits keep the hash, so they keep the offer. */
export function offerCoversBody(
  policy: DerivedCoverageWritePolicy,
  body: { revision: string; extractableHash?: string | null; bodyGeneration?: number | null },
): boolean {
  if (body.extractableHash != null && policy.authority_extractable_hash != null) return policy.authority_extractable_hash === body.extractableHash;
  if (body.bodyGeneration != null && policy.authority_body_generation != null) return policy.authority_body_generation === body.bodyGeneration;
  const offered = policyScopeRevision(policy);
  return offered === null || offered === body.revision;
}

/** Prefix of `last_error_code` on an interrupted page parked because its text may no longer be sent. */
export const SKIPPED_CUT_C = 'skipped_cut_c_';

/** Whether reconciliation or a skip took the page's offer back, as opposed to a row that never recorded one. */
export function offerWithdrawn(row: Pick<DerivedCoverageRow, 'write_policy' | 'outcome' | 'last_error_code'>): boolean {
  return row.write_policy === null
    && (isTerminalCoveredOutcome(row.outcome) || row.last_error_code?.startsWith(SKIPPED_CUT_C) === true);
}

/** Names the text a fact job was queued for: its extractable hash, or the generation of a segmented body. */
export function offeredText(body: { extractableHash?: string | null; bodyGeneration?: number | null }): string | undefined {
  return body.extractableHash ?? (body.bodyGeneration != null ? `generation:${body.bodyGeneration}` : undefined);
}

export function offerMatches(policy: DerivedCoverageWritePolicy, offer: FactsOffer): boolean {
  return (policy.visibility ?? offer.visibility) === offer.visibility
    && (policy.notability_filter ?? offer.notabilityFilter) === offer.notabilityFilter
    && (policy.remote_write === true) === offer.remoteWrite;
}

/**
 * Whether an offer asks for the extraction the row already tracks, by another route: same visibility and fact filter for the
 * same text. The policy hash also covers the origin, so a sync and a save of one text differ there, yet it is paid for once.
 */
function sameUnmanagedPolicy(row: DerivedCoverageRow, offer: { visibility?: string; notabilityFilter?: string }): boolean {
  const policy = row.write_policy;
  return policy !== null && row.authority_request_id === null && policy.authority_revision === undefined
    && policy.visibility !== undefined && policy.visibility === offer.visibility
    && policy.notability_filter !== undefined && policy.notability_filter === offer.notabilityFilter;
}

export function isLiveLease(row: Pick<DerivedCoverageRow, 'in_flight_attempt_id' | 'in_flight_lease_expires_at'>, nowMs: number): boolean {
  if (!row.in_flight_attempt_id || !row.in_flight_lease_expires_at) return false;
  const expMs = Date.parse(row.in_flight_lease_expires_at);
  return Number.isFinite(expMs) && expMs > nowMs;
}

function blankCoverageRow(pageId: number, pipeline: DerivedPipeline, pipelineVersion: number, nowIso: string): DerivedCoverageRow {
  return {
    page_id: pageId,
    pipeline,
    pipeline_version: pipelineVersion,
    covered_revision: null,
    covered_extractable_hash: null,
    policy_hash: null,
    lineage_hash: null,
    outcome: null,
    last_attempted_revision: null,
    last_attempted_at: null,
    first_pending_at: null,
    next_retry_at: null,
    consecutive_failures: 0,
    failure_budget_spent: 0,
    last_error_code: null,
    in_flight_owner: null,
    in_flight_lease_expires_at: null,
    in_flight_attempt_id: null,
    in_flight_idempotency_key: null,
    dispatched_at: null,
    provider_batch_ref: null,
    authority_request_id: null,
    write_policy: null,
    updated_at: nowIso,
  };
}

const CLEARED_ATTEMPT_STATE = {
  last_attempted_revision: null,
  next_retry_at: null,
  consecutive_failures: 0,
  failure_budget_spent: 0,
  last_error_code: null,
  in_flight_owner: null,
  in_flight_lease_expires_at: null,
  in_flight_attempt_id: null,
  in_flight_idempotency_key: null,
  dispatched_at: null,
  provider_batch_ref: null,
} as const;

export function enrichWritePolicy(
  writePolicy: DerivedCoverageWritePolicy | null | undefined,
  extractableHash: string | null | undefined,
  bodyGeneration: number | null | undefined,
  pendingRevision?: string | null,
): DerivedCoverageWritePolicy | null {
  if (!writePolicy) return null;
  return {
    ...writePolicy,
    ...(pendingRevision ? { pending_revision: pendingRevision } : {}),
    ...(extractableHash ? { authority_extractable_hash: extractableHash } : {}),
    ...(bodyGeneration != null ? { authority_body_generation: bodyGeneration } : {}),
  };
}

export interface MarkPendingInput {
  pageId: number;
  pipeline: DerivedPipeline;
  pipelineVersion?: number;
  revision: string;
  extractableHash?: string | null;
  bodyGeneration?: number | null;
  policyHash: string | null;
  authorityRequestId?: string | null;
  writePolicy?: DerivedCoverageWritePolicy | null;
}

export interface MarkPendingResult {
  noopAdvanced: boolean;
  held: boolean;
}

export function transitionMarkPending(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  input: MarkPendingInput,
  clock: TransitionClock,
): TransitionDecision<MarkPendingResult> {
  if (!page || page.deletedAt !== null || page.knowledgeRevision !== input.revision) {
    return { write: null, result: { noopAdvanced: false, held: false } };
  }
  const targetVer = input.pipelineVersion ?? DERIVED_COVERAGE_PIPELINE_VERSION[input.pipeline];
  const extractableHash = input.extractableHash ?? null;
  const effectivePolicy = enrichWritePolicy(input.writePolicy, extractableHash, input.bodyGeneration, input.revision);
  const authReqId = input.authorityRequestId ?? null;

  if (!existing) {
    return {
      write: {
        ...blankCoverageRow(input.pageId, input.pipeline, targetVer, clock.nowIso),
        policy_hash: input.policyHash,
        outcome: 'pending',
        first_pending_at: clock.nowIso,
        authority_request_id: authReqId,
        write_policy: effectivePolicy,
      },
      result: { noopAdvanced: false, held: false },
    };
  }

  // Rolling-deploy protection: an older worker never downgrades or wipes a newer pipeline version.
  if (targetVer < existing.pipeline_version) {
    return { write: null, result: { noopAdvanced: false, held: isHeldOutcome(existing.outcome) } };
  }

  // Pipeline version upgrade: cleanly reset the row to pending so held/reconciling/batch/lease fields never tear.
  if (targetVer > existing.pipeline_version) {
    return {
      write: {
        ...existing,
        ...CLEARED_ATTEMPT_STATE,
        pipeline_version: targetVer,
        policy_hash: input.policyHash,
        outcome: 'pending',
        first_pending_at: clock.nowIso,
        authority_request_id: authReqId,
        write_policy: effectivePolicy,
        updated_at: clock.nowIso,
      },
      result: { noopAdvanced: false, held: false },
    };
  }

  const sameExtractableContent =
    (extractableHash !== null
      && existing.write_policy?.authority_extractable_hash != null
      && existing.write_policy.authority_extractable_hash === extractableHash)
    || (input.bodyGeneration != null
      && existing.write_policy?.authority_body_generation != null
      && existing.write_policy.authority_body_generation === input.bodyGeneration);
  const samePolicyHash = (existing.policy_hash ?? null) === (input.policyHash ?? null);
  const samePolicy = samePolicyHash
    || (sameExtractableContent && authReqId === null && effectivePolicy !== null && effectivePolicy.authority_revision === undefined
      && sameUnmanagedPolicy(existing, { visibility: effectivePolicy.visibility, notabilityFilter: effectivePolicy.notability_filter }));
  const sameCoveredPolicy = samePolicy || existing.policy_hash === null;

  if (isContentCoveredOutcome(existing.outcome) && sameCoveredPolicy) {
    if (existing.covered_revision === input.revision) {
      return { write: null, result: { noopAdvanced: true, held: false } };
    }
    if (extractableHash !== null && existing.covered_extractable_hash === extractableHash) {
      return {
        write: {
          ...existing,
          covered_revision: input.revision,
          policy_hash: existing.policy_hash ?? input.policyHash,
          first_pending_at: null,
          next_retry_at: null,
          authority_request_id: authReqId ?? existing.authority_request_id,
          write_policy: effectivePolicy ?? existing.write_policy,
          updated_at: clock.nowIso,
        },
        result: { noopAdvanced: true, held: false },
      };
    }
  }

  const sameAttemptRevision = existing.last_attempted_revision === input.revision;
  const sameContentScope = sameAttemptRevision || sameExtractableContent;
  const liveLease = existing.in_flight_attempt_id !== null && isLiveLease(existing, clock.nowMs);
  const nextAttemptRevision = liveLease
    ? existing.last_attempted_revision
    : (existing.last_attempted_revision !== null ? input.revision : null);

  const keepUsedRetry = (policy: DerivedCoverageWritePolicy | null): DerivedCoverageWritePolicy | null =>
    policy && existing.write_policy?.shutdown_retry_used ? { ...policy, shutdown_retry_used: true } : policy ?? existing.write_policy;

  // Held or running work stays with the offer it was made for, so the job that did it can still be retried; only its revision moves.
  const trackedPolicy = samePolicyHash ? effectivePolicy : { ...existing.write_policy!, pending_revision: input.revision };

  if (isHeldOutcome(existing.outcome) && sameContentScope && samePolicy) {
    return {
      write: {
        ...existing,
        last_attempted_revision: nextAttemptRevision,
        authority_request_id: authReqId ?? existing.authority_request_id,
        write_policy: keepUsedRetry(trackedPolicy),
        updated_at: clock.nowIso,
      },
      result: { noopAdvanced: false, held: true },
    };
  }

  // Preserve live leases and Cut C dispatch / remote-batch / uncertain_reconciling rows on the exact same
  // content and policy scope (including metadata-only put_page edits and 'failed' rows with preserved Cut C state).
  const hasCutCState =
    existing.outcome === 'uncertain_reconciling'
    || existing.dispatched_at !== null
    || existing.provider_batch_ref !== null;
  if (sameContentScope && samePolicy && (hasCutCState || liveLease)) {
    return {
      write: {
        ...existing,
        last_attempted_revision: nextAttemptRevision,
        authority_request_id: authReqId ?? existing.authority_request_id,
        write_policy: keepUsedRetry(trackedPolicy),
        updated_at: clock.nowIso,
      },
      result: { noopAdvanced: false, held: false },
    };
  }

  // Same content & policy without Cut C state or live lease: keep failure counters and first_pending_at, clear retry delay.
  // Unattempted pending rows coalesce when stored pending/authority revision or content scope matches.
  const sameUnattemptedPending =
    existing.outcome === 'pending'
    && existing.last_attempted_revision === null
    && (
      (existing.write_policy?.authority_revision != null && existing.write_policy.authority_revision === input.revision)
      || (existing.write_policy?.pending_revision != null && existing.write_policy.pending_revision === input.revision)
    );
  if (samePolicy && (sameContentScope || sameUnattemptedPending)) {
    return {
      write: {
        ...existing,
        outcome: 'pending',
        last_attempted_revision: nextAttemptRevision,
        first_pending_at: existing.first_pending_at ?? clock.nowIso,
        next_retry_at: null,
        authority_request_id: authReqId ?? existing.authority_request_id,
        write_policy: keepUsedRetry(effectivePolicy),
        updated_at: clock.nowIso,
      },
      result: { noopAdvanced: false, held: false },
    };
  }

  // New revision or changed policy: fresh pending cycle with all stale lease/attempt/batch state cleared.
  return {
    write: {
      ...existing,
      ...CLEARED_ATTEMPT_STATE,
      policy_hash: input.policyHash,
      outcome: 'pending',
      first_pending_at: clock.nowIso,
      authority_request_id: authReqId,
      write_policy: effectivePolicy,
      updated_at: clock.nowIso,
    },
    result: { noopAdvanced: false, held: false },
  };
}

export interface AdvanceNonBodyWriteInput {
  readRevision: string;
  extractableHash: string | null;
  bodyGeneration?: number | null;
}

export function transitionAdvanceNonBodyWrite(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  input: AdvanceNonBodyWriteInput,
  clock: TransitionClock,
): TransitionDecision<boolean> {
  if (!page || page.deletedAt !== null || page.knowledgeRevision !== input.readRevision || !existing || existing.outcome === null) {
    return { write: null, result: false };
  }
  if (existing.outcome === 'skipped_policy') {
    return { write: null, result: false };
  }

  let bodyMatches = false;
  if (input.bodyGeneration != null) {
    bodyMatches = existing.write_policy?.authority_body_generation === input.bodyGeneration;
  } else if (input.extractableHash !== null) {
    if (isContentCoveredOutcome(existing.outcome)) {
      bodyMatches = existing.covered_extractable_hash !== null && existing.covered_extractable_hash === input.extractableHash;
    } else if (existing.write_policy !== null) {
      bodyMatches = existing.write_policy.authority_extractable_hash != null
        && existing.write_policy.authority_extractable_hash === input.extractableHash;
    } else {
      // Fail-closed: write_policy IS NULL requires a proven non-null covered_extractable_hash match.
      bodyMatches = existing.covered_extractable_hash !== null && existing.covered_extractable_hash === input.extractableHash;
    }
  }

  if (!bodyMatches) return { write: null, result: false };

  const updatedPolicy = existing.write_policy && (existing.write_policy.authority_revision || existing.write_policy.pending_revision)
    ? {
      ...existing.write_policy,
      ...(existing.write_policy.authority_revision ? { authority_revision: input.readRevision } : {}),
      ...(existing.write_policy.pending_revision ? { pending_revision: input.readRevision } : {}),
    }
    : existing.write_policy;

  if (isContentCoveredOutcome(existing.outcome)) {
    return {
      write: {
        ...existing,
        covered_revision: input.readRevision,
        write_policy: updatedPolicy,
        updated_at: clock.nowIso,
      },
      result: true,
    };
  }

  const holdLiveAttemptRev = existing.in_flight_attempt_id !== null && isLiveLease(existing, clock.nowMs);
  return {
    write: {
      ...existing,
      last_attempted_revision:
        holdLiveAttemptRev
          ? existing.last_attempted_revision
          : (existing.last_attempted_revision !== null ? input.readRevision : null),
      write_policy: updatedPolicy,
      updated_at: clock.nowIso,
    },
    result: true,
  };
}

export interface AdvanceFactsFenceRewriteInput {
  readRevision: string;
  bodyGeneration?: number | null;
  previousRevision: string | null;
  previousBodyGeneration?: number | null;
}

/**
 * Dedicated transition for trusted `## Facts` fence-only rewrites (fact withdrawal)
 * that never touch prose or timeline content. Requires an exact match against the prior
 * revision (and body_generation when segmented) before advancing coverage.
 */
export function transitionAdvanceFactsFenceRewrite(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  input: AdvanceFactsFenceRewriteInput,
  clock: TransitionClock,
): TransitionDecision<boolean> {
  if (
    !page
    || page.deletedAt !== null
    || page.knowledgeRevision !== input.readRevision
    || !existing
    || existing.outcome === null
    || existing.outcome === 'skipped_policy'
    || input.previousRevision == null
  ) {
    return { write: null, result: false };
  }

  let matchesPrior = false;
  if (isContentCoveredOutcome(existing.outcome)) {
    const genOk = existing.write_policy?.authority_body_generation == null
      || (input.previousBodyGeneration != null && existing.write_policy.authority_body_generation === input.previousBodyGeneration);
    matchesPrior = existing.covered_revision !== null && existing.covered_revision === input.previousRevision && genOk;
  } else {
    const scopeRev = policyScopeRevision(existing.write_policy);
    if (scopeRev !== null) {
      const genOk = existing.write_policy?.authority_body_generation == null
        || (input.previousBodyGeneration != null && existing.write_policy.authority_body_generation === input.previousBodyGeneration);
      matchesPrior = scopeRev === input.previousRevision && genOk;
    } else {
      matchesPrior = existing.last_attempted_revision !== null && existing.last_attempted_revision === input.previousRevision;
    }
  }
  if (!matchesPrior) return { write: null, result: false };

  const updatedPolicy = existing.write_policy && (existing.write_policy.authority_revision || existing.write_policy.pending_revision)
    ? {
      ...existing.write_policy,
      ...(existing.write_policy.authority_revision ? { authority_revision: input.readRevision } : {}),
      ...(existing.write_policy.pending_revision ? { pending_revision: input.readRevision } : {}),
      ...(input.bodyGeneration != null && existing.write_policy.authority_body_generation != null
        ? { authority_body_generation: input.bodyGeneration }
        : {}),
    }
    : existing.write_policy;

  if (isContentCoveredOutcome(existing.outcome)) {
    return {
      write: {
        ...existing,
        covered_revision: input.readRevision,
        write_policy: updatedPolicy,
        updated_at: clock.nowIso,
      },
      result: true,
    };
  }
  const holdLiveAttemptRev = existing.in_flight_attempt_id !== null && isLiveLease(existing, clock.nowMs);
  return {
    write: {
      ...existing,
      last_attempted_revision:
        holdLiveAttemptRev
          ? existing.last_attempted_revision
          : (existing.last_attempted_revision !== null ? input.readRevision : null),
      write_policy: updatedPolicy,
      updated_at: clock.nowIso,
    },
    result: true,
  };
}

export interface ClearAuthorityOnSkipInput {
  pageId: number;
  pipeline: DerivedPipeline;
  pipelineVersion?: number;
  revision: string;
  reason: string;
  preserveCovered?: boolean;
  extractableHash?: string | null;
  /** #13122: this body; the row is left alone when an offer for it arrived meanwhile. */
  unlessOffered?: { extractableHash: string | null; bodyGeneration: number | null };
}

export function transitionClearAuthorityOnSkip(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  input: ClearAuthorityOnSkipInput,
  clock: TransitionClock,
): TransitionDecision<boolean> {
  if (!page || page.deletedAt !== null || page.knowledgeRevision !== input.revision) {
    return { write: null, result: false };
  }
  if (input.unlessOffered && existing?.write_policy && offerCoversBody(existing.write_policy, { ...input.unlessOffered, revision: input.revision })) {
    return { write: null, result: false };
  }
  const requestedVer = input.pipelineVersion ?? DERIVED_COVERAGE_PIPELINE_VERSION[input.pipeline];
  if (existing && requestedVer < existing.pipeline_version) {
    return { write: null, result: false };
  }
  const targetVer = Math.max(existing?.pipeline_version ?? 1, requestedVer);
  const liveLease = existing !== null && existing.in_flight_attempt_id !== null && isLiveLease(existing, clock.nowMs);
  const hasCutC =
    existing !== null
    && (
      existing.outcome === 'uncertain_reconciling'
      || existing.dispatched_at !== null
      || existing.provider_batch_ref !== null
    );
  const held = existing !== null && isHeldOutcome(existing.outcome);

  if (input.preserveCovered) {
    if (liveLease || hasCutC || held) {
      return { write: null, result: false };
    }
    const canPreserve =
      (existing !== null && (existing.outcome === null || existing.outcome === 'pending' || isContentCoveredOutcome(existing.outcome)))
      || (existing === null && input.extractableHash != null);
    if (!canPreserve) {
      return { write: null, result: false };
    }
    const baseCovered = existing ?? blankCoverageRow(input.pageId, input.pipeline, targetVer, clock.nowIso);
    return {
      write: {
        ...baseCovered,
        pipeline_version: targetVer,
        outcome: existing && isContentCoveredOutcome(existing.outcome) ? existing.outcome : 'covered_populated',
        covered_revision: input.revision,
        covered_extractable_hash: input.extractableHash ?? baseCovered.covered_extractable_hash,
        first_pending_at: null,
        next_retry_at: null,
        in_flight_owner: null,
        in_flight_lease_expires_at: null,
        in_flight_attempt_id: null,
        in_flight_idempotency_key: null,
        dispatched_at: null,
        provider_batch_ref: null,
        authority_request_id: null,
        write_policy: null,
        updated_at: clock.nowIso,
      },
      result: true,
    };
  }

  const sameRevisionScope = existing !== null && (
    existing.last_attempted_revision === input.revision
    || existing.covered_revision === input.revision
    || existing.write_policy?.authority_revision === input.revision
    || existing.write_policy?.pending_revision === input.revision
  );
  if (sameRevisionScope && (liveLease || hasCutC || held)) {
    return { write: null, result: false };
  }
  if (existing !== null && isContentCoveredOutcome(existing.outcome) && existing.covered_revision === input.revision) {
    return { write: null, result: false };
  }

  const base = existing ?? blankCoverageRow(input.pageId, input.pipeline, targetVer, clock.nowIso);
  return {
    write: {
      ...base,
      pipeline_version: targetVer,
      covered_revision: input.revision,
      outcome: 'skipped_policy',
      last_attempted_revision: input.revision,
      last_attempted_at: clock.nowIso,
      first_pending_at: null,
      next_retry_at: null,
      consecutive_failures: 0,
      failure_budget_spent: 0,
      last_error_code: input.reason,
      in_flight_owner: null,
      in_flight_lease_expires_at: null,
      in_flight_attempt_id: null,
      in_flight_idempotency_key: null,
      dispatched_at: null,
      provider_batch_ref: null,
      authority_request_id: null,
      write_policy: null,
      updated_at: clock.nowIso,
    },
    result: true,
  };
}

export interface ExpiredDispatchInfo {
  previousAttemptId: string | null;
  previousIdempotencyKey: string | null;
  previousDispatchedAt: string;
  previousProviderBatchRef: string | null;
}

export type ClaimLeaseResult =
  | { claimed: true; row: DerivedCoverageRow; attemptId: string; expiredAfterDispatch: ExpiredDispatchInfo | null }
  | {
      claimed: false;
      reason: 'page_missing' | 'revision_changed' | 'lease_active' | 'already_covered' | 'held_budget_exhausted' | 'held_ambiguous';
      row: DerivedCoverageRow | null;
    };

export interface ClaimLeaseInput {
  pageId: number;
  pipeline: DerivedPipeline;
  pipelineVersion?: number;
  readRevision: string;
  extractableHash?: string | null;
  bodyGeneration?: number | null;
  policyHash?: string | null;
  owner: string;
  attemptId: string;
  leaseMs?: number;
  idempotencyKey: string;
  /** Set by an unmanaged extraction; a managed one is authorized by its write request. */
  offer?: FactsOffer;
  /** The page's stored watermark is for exactly this body: it was extracted already, also when the row records no hash. */
  bodyWatermarked?: boolean;
}

/**
 * Whether a job that names no revision may offer the page's current text itself. Text a skip set aside stays aside, and text
 * the row already covers is not paid for again; a page migration v358 marked as covered has no offer, but its next edit still
 * owes its facts. Only a page last offered as world stays world.
 */
function mayOfferCurrentText(row: DerivedCoverageRow, input: ClaimLeaseInput, offer: FactsOffer): boolean {
  if (offer.visibility === 'world' && row.write_policy?.visibility !== 'world') return false;
  return !offerWithdrawn(row) || (
    isContentCoveredOutcome(row.outcome)
    && row.covered_revision !== input.readRevision
    && (row.covered_extractable_hash === null ? !input.bodyWatermarked : row.covered_extractable_hash !== input.extractableHash)
  );
}

export function transitionClaimLease(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  input: ClaimLeaseInput,
  clock: TransitionClock,
): TransitionDecision<ClaimLeaseResult> {
  if (!page || page.deletedAt !== null) {
    return { write: null, result: { claimed: false, reason: 'page_missing', row: null } };
  }
  // Fence against stale readRevision before modifying any coverage state.
  if (page.knowledgeRevision !== input.readRevision) {
    return { write: null, result: { claimed: false, reason: 'revision_changed', row: null } };
  }
  // #13122: an unmanaged extraction publishes only the body and policy of the page's newest offer. Checked under the row
  // lock, so a waiting job cannot save a note that has since become private with its own earlier, wider visibility. Once
  // the offer was withdrawn, a job from before that has nothing to send.
  const recorded = existing?.write_policy ?? null;
  const covered = recorded !== null && (!input.offer || offerCoversBody(recorded, { ...input, revision: input.readRevision }));
  if (input.offer && existing && !(covered
    ? offerMatches(recorded!, input.offer)
    : input.offer.currentText ? mayOfferCurrentText(existing, input, input.offer) : recorded === null && !offerWithdrawn(existing))) {
    return { write: null, result: { claimed: false, reason: 'revision_changed', row: existing } };
  }

  const targetVer = input.pipelineVersion ?? DERIVED_COVERAGE_PIPELINE_VERSION[input.pipeline];
  const leaseMs = Math.max(1_000, input.leaseMs ?? DEFAULT_IN_FLIGHT_LEASE_MS);
  const leaseExpiresAt = new Date(clock.nowMs + leaseMs).toISOString();
  const extractableHash = input.extractableHash ?? null;
  // A page queued before offers were recorded, or by a job that names no text, gets its offer here, so later claims are held to it too.
  // The claiming job's origin is part of its policy hash, so it is recorded either way: a re-queue must recognize this attempt.
  const writePolicy = !input.offer ? recorded : covered ? { ...recorded!, origin_kind: input.offer.originKind ?? recorded!.origin_kind } : enrichWritePolicy(
    {
      origin_kind: input.offer.originKind ?? recorded?.origin_kind ?? 'unknown', visibility: input.offer.visibility, notability_filter: input.offer.notabilityFilter,
      remote_write: input.offer.remoteWrite, session_key: input.offer.sessionKey ?? recorded?.session_key ?? null,
    },
    extractableHash, input.bodyGeneration, input.readRevision,
  );

  if (existing) {
    if (targetVer < existing.pipeline_version) {
      return { write: null, result: { claimed: false, reason: 'revision_changed', row: existing } };
    }
    if (isLiveLease(existing, clock.nowMs)) {
      return { write: null, result: { claimed: false, reason: 'lease_active', row: existing } };
    }

    const sameVer = existing.pipeline_version === targetVer;
    const samePolicy = !input.policyHash || existing.policy_hash === null || existing.policy_hash === input.policyHash
      || (input.offer !== undefined && covered && sameUnmanagedPolicy(existing, input.offer));

    if (sameVer && samePolicy && isTerminalCoveredOutcome(existing.outcome)) {
      if (existing.covered_revision === input.readRevision) {
        return { write: null, result: { claimed: false, reason: 'already_covered', row: existing } };
      }
      if (isContentCoveredOutcome(existing.outcome) && extractableHash !== null && existing.covered_extractable_hash === extractableHash) {
        const advanced: DerivedCoverageRow = {
          ...existing,
          covered_revision: input.readRevision,
          first_pending_at: null,
          next_retry_at: null,
          in_flight_owner: null,
          in_flight_lease_expires_at: null,
          in_flight_attempt_id: null,
          updated_at: clock.nowIso,
        };
        return { write: advanced, result: { claimed: false, reason: 'already_covered', row: advanced } };
      }
    }

    // A tag edit moves the revision but not the text, so the offer above still covers it and its attempts still count.
    const sameContentAuthority =
      (input.offer !== undefined || policyScopeRevision(existing.write_policy) === input.readRevision)
      && (
        (extractableHash !== null && existing.write_policy?.authority_extractable_hash === extractableHash)
        || (input.bodyGeneration != null && existing.write_policy?.authority_body_generation === input.bodyGeneration)
      );
    const sameAttemptScope =
      existing.last_attempted_revision === input.readRevision
      || (sameContentAuthority && existing.last_attempted_revision !== null);

    if (sameVer && samePolicy && sameAttemptScope) {
      if (existing.outcome === 'budget_exhausted') {
        return { write: null, result: { claimed: false, reason: 'held_budget_exhausted', row: existing } };
      }
      if (existing.outcome === 'ambiguous_held') {
        return { write: null, result: { claimed: false, reason: 'held_ambiguous', row: existing } };
      }
    }

    const scopeChanged = !sameVer || !samePolicy || !sameAttemptScope;
    const needsCutCReconcile = !scopeChanged && (existing.dispatched_at !== null || existing.provider_batch_ref !== null);

    if (needsCutCReconcile) {
      const prevDispatchedAt = existing.dispatched_at ?? existing.last_attempted_at ?? existing.updated_at;
      const next: DerivedCoverageRow = {
        ...existing,
        pipeline_version: Math.max(existing.pipeline_version, targetVer),
        policy_hash: input.policyHash ?? existing.policy_hash,
        write_policy: writePolicy,
        outcome: 'uncertain_reconciling',
        last_attempted_revision: input.readRevision,
        last_attempted_at: clock.nowIso,
        first_pending_at: existing.first_pending_at ?? clock.nowIso,
        next_retry_at: null,
        in_flight_owner: input.owner,
        in_flight_lease_expires_at: leaseExpiresAt,
        in_flight_attempt_id: input.attemptId,
        in_flight_idempotency_key: existing.in_flight_idempotency_key ?? input.idempotencyKey,
        dispatched_at: existing.dispatched_at,
        provider_batch_ref: existing.provider_batch_ref,
        updated_at: clock.nowIso,
      };
      return {
        write: next,
        result: {
          claimed: true,
          row: next,
          attemptId: input.attemptId,
          expiredAfterDispatch: {
            previousAttemptId: existing.in_flight_attempt_id,
            previousIdempotencyKey: existing.in_flight_idempotency_key,
            previousDispatchedAt: prevDispatchedAt,
            previousProviderBatchRef: existing.provider_batch_ref,
          },
        },
      };
    }

    const next: DerivedCoverageRow = {
      ...existing,
      pipeline_version: Math.max(existing.pipeline_version, targetVer),
      policy_hash: input.policyHash ?? existing.policy_hash,
      write_policy: scopeChanged ? withoutShutdownRetryUsed(writePolicy) : writePolicy,
      outcome: 'pending',
      last_attempted_revision: input.readRevision,
      last_attempted_at: clock.nowIso,
      first_pending_at: scopeChanged ? clock.nowIso : (existing.first_pending_at ?? clock.nowIso),
      next_retry_at: null,
      consecutive_failures: scopeChanged ? 0 : existing.consecutive_failures,
      failure_budget_spent: scopeChanged ? 0 : existing.failure_budget_spent,
      last_error_code: scopeChanged ? null : existing.last_error_code,
      in_flight_owner: input.owner,
      in_flight_lease_expires_at: leaseExpiresAt,
      in_flight_attempt_id: input.attemptId,
      in_flight_idempotency_key: input.idempotencyKey,
      dispatched_at: null,
      provider_batch_ref: null,
      updated_at: clock.nowIso,
    };
    return { write: next, result: { claimed: true, row: next, attemptId: input.attemptId, expiredAfterDispatch: null } };
  }

  const fresh: DerivedCoverageRow = {
    ...blankCoverageRow(input.pageId, input.pipeline, targetVer, clock.nowIso),
    policy_hash: input.policyHash ?? null,
    write_policy: writePolicy,
    outcome: 'pending',
    last_attempted_revision: input.readRevision,
    last_attempted_at: clock.nowIso,
    first_pending_at: clock.nowIso,
    in_flight_owner: input.owner,
    in_flight_lease_expires_at: leaseExpiresAt,
    in_flight_attempt_id: input.attemptId,
    in_flight_idempotency_key: input.idempotencyKey,
  };
  return { write: fresh, result: { claimed: true, row: fresh, attemptId: input.attemptId, expiredAfterDispatch: null } };
}

export interface RecordOutcomeInput {
  pageId: number;
  pipeline: DerivedPipeline;
  pipelineVersion?: number;
  readRevision: string;
  outcome: DerivedCoverageOutcome;
  attemptId?: string | null;
  extractableHash?: string | null;
  policyHash?: string | null;
  lineageHash?: string | null;
  errorCode?: string | null;
  retryDelayMs?: number | null;
  budgetDelta?: number;
  maxFailureBudget?: number;
  preserveDispatchedAt?: boolean;
  providerBatchRef?: string | null;
  clearProviderBatchRef?: boolean;
  keepLeaseOnRevisionChange?: boolean;
  clearAuthority?: boolean;
  allowReconcileCutCParking?: boolean;
}

export interface RecordOutcomeResult {
  applied: boolean;
  outcome: DerivedCoverageOutcome;
  reason?: 'page_missing' | 'attempt_mismatch' | 'revision_changed' | 'policy_changed' | 'lease_active' | 'already_settled';
}

export function transitionRecordOutcome(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  input: RecordOutcomeInput,
  clock: TransitionClock,
): TransitionDecision<RecordOutcomeResult> {
  if (!page || page.deletedAt !== null) {
    return { write: null, result: { applied: false, outcome: input.outcome, reason: 'page_missing' } };
  }
  if (input.attemptId != null && (!existing || existing.in_flight_attempt_id !== input.attemptId)) {
    return { write: null, result: { applied: false, outcome: input.outcome, reason: 'attempt_mismatch' } };
  }
  if (page.knowledgeRevision !== input.readRevision) {
    if (input.attemptId != null && !input.keepLeaseOnRevisionChange && existing && existing.in_flight_attempt_id === input.attemptId) {
      return {
        write: {
          ...existing,
          in_flight_owner: null,
          in_flight_lease_expires_at: null,
          in_flight_attempt_id: null,
          updated_at: clock.nowIso,
        },
        result: { applied: false, outcome: input.outcome, reason: 'revision_changed' },
      };
    }
    return { write: null, result: { applied: false, outcome: input.outcome, reason: 'revision_changed' } };
  }

  if (
    input.attemptId != null
    && existing?.policy_hash != null
    && input.policyHash != null
    && existing.policy_hash !== input.policyHash
  ) {
    return {
      write: {
        ...existing,
        in_flight_owner: null,
        in_flight_lease_expires_at: null,
        in_flight_attempt_id: null,
        in_flight_idempotency_key: null,
        dispatched_at: null,
        provider_batch_ref: null,
        updated_at: clock.nowIso,
      },
      result: { applied: false, outcome: input.outcome, reason: 'policy_changed' },
    };
  }

  const requestedVer = input.pipelineVersion ?? DERIVED_COVERAGE_PIPELINE_VERSION[input.pipeline];
  if (existing && requestedVer < existing.pipeline_version) {
    return { write: null, result: { applied: false, outcome: input.outcome, reason: 'policy_changed' } };
  }
  if (input.attemptId == null && existing !== null) {
    if (existing.in_flight_attempt_id !== null && isLiveLease(existing, clock.nowMs)) {
      return { write: null, result: { applied: false, outcome: input.outcome, reason: 'lease_active' } };
    }
    if (existing.policy_hash != null && input.policyHash != null && existing.policy_hash !== input.policyHash) {
      return { write: null, result: { applied: false, outcome: input.outcome, reason: 'policy_changed' } };
    }
    if (!isTerminalCoveredOutcome(input.outcome)) {
      const alreadyCoveredSameRev = isTerminalCoveredOutcome(existing.outcome) && existing.covered_revision === input.readRevision;
      const alreadyHeldSameRev = isHeldOutcome(existing.outcome) && existing.last_attempted_revision === input.readRevision;
      const alreadyReconcilingSameRev =
        existing.outcome === 'uncertain_reconciling'
        && existing.last_attempted_revision === input.readRevision;
      const allowReconcilingParkOrBackoff =
        alreadyReconcilingSameRev
        && input.allowReconcileCutCParking === true
        && (input.outcome === 'ambiguous_held' || input.outcome === 'uncertain_reconciling');
      if (alreadyCoveredSameRev || alreadyHeldSameRev || (alreadyReconcilingSameRev && !allowReconcilingParkOrBackoff)) {
        return { write: null, result: { applied: false, outcome: input.outcome, reason: 'already_settled' } };
      }
    }
  }

  const targetVer = Math.max(existing?.pipeline_version ?? 1, requestedVer);
  const base = existing ?? blankCoverageRow(input.pageId, input.pipeline, targetVer, clock.nowIso);

  if (isTerminalCoveredOutcome(input.outcome)) {
    const sameCoveredRev = existing !== null && existing.covered_revision === input.readRevision;
    const nextExtractableHash = input.extractableHash !== undefined
      ? input.extractableHash
      : (sameCoveredRev ? existing.covered_extractable_hash : null);
    const nextLineageHash = input.lineageHash !== undefined
      ? input.lineageHash
      : (sameCoveredRev ? existing.lineage_hash : null);

    return {
      write: {
        ...base,
        pipeline_version: targetVer,
        covered_revision: input.readRevision,
        covered_extractable_hash: nextExtractableHash,
        policy_hash: input.policyHash !== undefined ? input.policyHash : base.policy_hash,
        lineage_hash: nextLineageHash,
        outcome: input.outcome,
        last_attempted_revision: input.readRevision,
        last_attempted_at: clock.nowIso,
        first_pending_at: null,
        next_retry_at: null,
        consecutive_failures: 0,
        failure_budget_spent: 0,
        last_error_code: input.outcome === 'skipped_policy' ? (input.errorCode ?? null) : null,
        in_flight_owner: null,
        in_flight_lease_expires_at: null,
        in_flight_attempt_id: null,
        in_flight_idempotency_key: null,
        dispatched_at: null,
        provider_batch_ref: null,
        authority_request_id: (input.outcome === 'skipped_policy' || input.clearAuthority) ? null : base.authority_request_id,
        write_policy: (input.outcome === 'skipped_policy' || input.clearAuthority) ? null : withoutShutdownRetryUsed(base.write_policy),
        updated_at: clock.nowIso,
      },
      result: { applied: true, outcome: input.outcome },
    };
  }

  const delta = Math.max(0, Math.floor(input.budgetDelta ?? 0));
  const sameRev = existing !== null && existing.last_attempted_revision === input.readRevision;
  const nextSpent = (sameRev ? existing.failure_budget_spent : 0) + delta;
  const nextConsec = (sameRev ? existing.consecutive_failures : 0) + (delta > 0 ? 1 : 0);
  const maxBudget = input.maxFailureBudget ?? DEFAULT_MAX_FAILURE_BUDGET;
  const finalOutcome: DerivedCoverageOutcome =
    input.outcome === 'failed' && nextSpent >= maxBudget ? 'budget_exhausted' : input.outcome;

  const nextBatchRef = input.clearProviderBatchRef
    ? null
    : (input.providerBatchRef !== undefined ? input.providerBatchRef : base.provider_batch_ref);
  const lockedSameRevHasDispatch =
    input.attemptId == null
    && existing !== null
    && existing.last_attempted_revision === input.readRevision
    && (existing.dispatched_at !== null || existing.provider_batch_ref !== null);
  const keepDispatch =
    input.preserveDispatchedAt === true
    || lockedSameRevHasDispatch
    || finalOutcome === 'uncertain_reconciling'
    || finalOutcome === 'ambiguous_held'
    || nextBatchRef !== null;

  const held = isHeldOutcome(finalOutcome);
  const nextRetryAt = held
    ? null
    : new Date(clock.nowMs + Math.max(0, input.retryDelayMs ?? 0)).toISOString();

  return {
    write: {
      ...base,
      pipeline_version: targetVer,
      policy_hash: input.policyHash !== undefined ? input.policyHash : base.policy_hash,
      outcome: finalOutcome,
      last_attempted_revision: input.readRevision,
      last_attempted_at: clock.nowIso,
      first_pending_at: held ? null : (base.first_pending_at ?? clock.nowIso),
      next_retry_at: nextRetryAt,
      consecutive_failures: nextConsec,
      failure_budget_spent: nextSpent,
      last_error_code: input.errorCode !== undefined ? input.errorCode : base.last_error_code,
      in_flight_owner: null,
      in_flight_lease_expires_at: null,
      in_flight_attempt_id: null,
      in_flight_idempotency_key: keepDispatch ? base.in_flight_idempotency_key : null,
      dispatched_at: keepDispatch ? base.dispatched_at : null,
      provider_batch_ref: nextBatchRef,
      authority_request_id: input.clearAuthority ? null : base.authority_request_id,
      write_policy: input.clearAuthority ? null : base.write_policy,
      updated_at: clock.nowIso,
    },
    result: { applied: true, outcome: finalOutcome },
  };
}

export interface AdvanceCoveredNoopInput {
  readRevision: string;
  extractableHash: string | null;
  policyHash?: string | null;
  pipelineVersion?: number;
  attemptId?: string | null;
  forceBodyUnchanged?: boolean;
  wasTruncated?: boolean;
}

export function transitionAdvanceCoveredRevisionNoop(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  input: AdvanceCoveredNoopInput,
  clock: TransitionClock,
): TransitionDecision<boolean> {
  if (!page || page.deletedAt !== null || page.knowledgeRevision !== input.readRevision || !existing) {
    return { write: null, result: false };
  }
  const leasedPriorCovered =
    existing.outcome === 'pending'
    && input.attemptId != null
    && existing.in_flight_attempt_id === input.attemptId
    && existing.covered_revision !== null;
  if (!isContentCoveredOutcome(existing.outcome) && !leasedPriorCovered) return { write: null, result: false };
  if (input.pipelineVersion !== undefined && input.pipelineVersion < existing.pipeline_version) {
    return { write: null, result: false };
  }
  if (input.policyHash !== undefined && existing.policy_hash !== null && existing.policy_hash !== input.policyHash) {
    return { write: null, result: false };
  }
  if (input.attemptId != null && existing.in_flight_attempt_id !== input.attemptId) {
    return { write: null, result: false };
  }
  if (input.forceBodyUnchanged !== true) {
    if (input.extractableHash === null || existing.covered_extractable_hash !== input.extractableHash) {
      return { write: null, result: false };
    }
  }
  const restoredOutcome: DerivedCoverageOutcome = existing.outcome !== null && isContentCoveredOutcome(existing.outcome)
    ? existing.outcome
    : (input.wasTruncated ? 'partial_truncated' : 'covered_populated');
  return {
    write: {
      ...existing,
      outcome: restoredOutcome,
      pipeline_version: Math.max(existing.pipeline_version, input.pipelineVersion ?? existing.pipeline_version),
      covered_revision: input.readRevision,
      covered_extractable_hash: input.extractableHash ?? existing.covered_extractable_hash,
      last_attempted_revision: input.readRevision,
      last_attempted_at: clock.nowIso,
      first_pending_at: null,
      next_retry_at: null,
      in_flight_owner: null,
      in_flight_lease_expires_at: null,
      in_flight_attempt_id: null,
      updated_at: clock.nowIso,
    },
    result: true,
  };
}

export interface LeaseScopeFence {
  readRevision?: string | null;
  policyHash?: string | null;
}

function matchesLeaseScope(
  page: LockedPageSnapshot,
  existing: DerivedCoverageRow,
  scope: LeaseScopeFence | undefined,
  requireCurrentPageRevision: boolean,
): boolean {
  if (!scope) return true;
  if (scope.policyHash != null && existing.policy_hash !== null && existing.policy_hash !== scope.policyHash) {
    return false;
  }
  if (scope.readRevision != null) {
    if (existing.last_attempted_revision !== null && existing.last_attempted_revision !== scope.readRevision) {
      return false;
    }
    if (requireCurrentPageRevision && page.knowledgeRevision !== scope.readRevision) {
      if (policyScopeRevision(existing.write_policy) !== page.knowledgeRevision) {
        return false;
      }
    }
  }
  return true;
}

/** A paid call our own shutdown interrupted (post-dispatch, no receipt possible yet): eligible for one retry. */
export const SHUTDOWN_POST_DISPATCH = 'shutdown_post_dispatch';
/** That retry is under way: another interruption of any kind is held, like any other unexplained drop. */
export const SHUTDOWN_RETRY = 'shutdown_retry';

/**
 * #13122: turns the claimed Cut C row of a call our own shutdown interrupted into a fresh attempt. The caller has found no
 * receipt. The failure budget the interruption spent stays spent, and the marker is used up here, before the call is sent.
 */
export function transitionGrantShutdownRetry(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  attemptId: string,
  clock: TransitionClock,
): TransitionDecision<DerivedCoverageRow | null> {
  if (
    !page
    || page.deletedAt !== null
    || !existing
    || existing.in_flight_attempt_id !== attemptId
    || !isLiveLease(existing, clock.nowMs)
    || existing.last_error_code !== SHUTDOWN_POST_DISPATCH
    || existing.write_policy?.shutdown_retry_used === true
    || existing.provider_batch_ref !== null
  ) {
    return { write: null, result: null };
  }
  const next: DerivedCoverageRow = {
    ...existing,
    outcome: 'pending',
    dispatched_at: null,
    last_error_code: SHUTDOWN_RETRY,
    write_policy: { ...(existing.write_policy ?? { origin_kind: 'unknown' }), shutdown_retry_used: true },
    updated_at: clock.nowIso,
  };
  return { write: next, result: next };
}

export function transitionMarkDispatched(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  attemptId: string,
  clock: TransitionClock,
  scope?: LeaseScopeFence,
): TransitionDecision<boolean> {
  if (
    !page
    || page.deletedAt !== null
    || !existing
    || existing.in_flight_attempt_id !== attemptId
    || !isLiveLease(existing, clock.nowMs)
    || !matchesLeaseScope(page, existing, scope, true)
  ) {
    return { write: null, result: false };
  }
  return {
    write: {
      ...existing,
      dispatched_at: existing.dispatched_at ?? clock.nowIso,
      updated_at: clock.nowIso,
    },
    result: true,
  };
}

export function transitionAttachProviderBatchRef(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  attemptId: string,
  providerBatchRef: string,
  clock: TransitionClock,
  scope?: LeaseScopeFence,
): TransitionDecision<boolean> {
  if (
    !page
    || page.deletedAt !== null
    || !existing
    || existing.in_flight_attempt_id !== attemptId
    || !isLiveLease(existing, clock.nowMs)
    || !matchesLeaseScope(page, existing, scope, true)
  ) {
    return { write: null, result: false };
  }
  return {
    write: {
      ...existing,
      provider_batch_ref: providerBatchRef,
      dispatched_at: existing.dispatched_at ?? clock.nowIso,
      updated_at: clock.nowIso,
    },
    result: true,
  };
}

export function transitionRenewLease(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  attemptId: string,
  leaseMs: number,
  clock: TransitionClock,
  scope?: LeaseScopeFence,
): TransitionDecision<boolean> {
  if (
    !page
    || page.deletedAt !== null
    || !existing
    || existing.in_flight_attempt_id !== attemptId
    || !isLiveLease(existing, clock.nowMs)
    || !matchesLeaseScope(page, existing, scope, false)
  ) {
    return { write: null, result: false };
  }
  return {
    write: {
      ...existing,
      in_flight_lease_expires_at: new Date(clock.nowMs + Math.max(1_000, leaseMs)).toISOString(),
      updated_at: clock.nowIso,
    },
    result: true,
  };
}

export function transitionReleaseLease(
  page: LockedPageSnapshot | null,
  existing: DerivedCoverageRow | null,
  attemptId: string,
  clock: TransitionClock,
): TransitionDecision<boolean> {
  if (!page || page.deletedAt !== null || !existing || existing.in_flight_attempt_id !== attemptId) {
    return { write: null, result: false };
  }
  return {
    write: {
      ...existing,
      in_flight_owner: null,
      in_flight_lease_expires_at: null,
      in_flight_attempt_id: null,
      updated_at: clock.nowIso,
    },
    result: true,
  };
}
