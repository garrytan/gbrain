/**
 * Durable derived-state coverage orchestrator for fact extraction
 * (page_extraction_state, v358).
 *
 * Makes fact extraction survive queue wipes (persistence_effects / minion_jobs),
 * worker crashes (Cut C receipt reconciliation before any retry), and managed-mode
 * authority checks without ever re-extracting grandfathered pages.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import {
  advanceCoveredRevisionNoopSql,
  advanceCoveredRevisionOnNonBodyWriteSql,
  attachDerivedProviderBatchRefSql,
  claimDerivedCoverageLeaseSql,
  clearStaleFactsAuthorityOnSkipSql,
  clearTerminalReconcileIdempotencyKeySql,
  DEFAULT_IN_FLIGHT_LEASE_MS,
  DEFAULT_MAX_FAILURE_BUDGET,
  DERIVED_COVERAGE_PIPELINE_VERSION,
  discoverDueDerivedPagesSql,
  FACTS_DURABLE_SINCE_KEY,
  classifyDerivedCoverageForDeadRetrySql,
  grantShutdownRetrySql,
  hasBlockedDerivedCoverageForStrandedRetrySql,
  hasLiveFactsWorkForRevisionSql,
  isDerivedCoverageBlockedForDeadRetrySql,
  isDerivedCoverageRlsHiddenSql,
  isMissingDerivedCoverageSchemaError,
  markDerivedDispatchedSql,
  markDerivedPendingSql,
  offerCoversBody,
  probeCutCFactsReceiptsSql,
  readDerivedCoverageRowSql,
  readFactsCoverageHealthSql,
  readPersistenceRequestByIdSql,
  recordDerivedCoverageOutcomeSql,
  releaseDerivedCoverageLeaseSql,
  renewDerivedCoverageLeaseSql,
  resetHeldDerivedCoverageForRetrySql,
  SHUTDOWN_POST_DISPATCH,
  type DerivedCoverageOutcome,
  type DerivedCoverageRow,
  type DerivedCoverageWritePolicy,
  type DueDerivedPageRow,
  type FactsOffer,
  type LeaseScopeFence,
  type LockedPageSnapshot,
  type RecordOutcomeResult,
  type SourceFactsCoverageHealth,
} from '../engine-sql/derived-coverage.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
export {
  classifyDerivedCoverageForDeadRetrySql,
  hasBlockedDerivedCoverageForStrandedRetrySql,
  isDerivedCoverageBlockedForDeadRetrySql,
  isDerivedCoverageRlsHiddenSql,
  isMissingDerivedCoverageSchemaError,
};
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../takes-fence.ts';
import { LINKS_FENCE_BEGIN, LINKS_FENCE_END } from '../links-fence.ts';
import { indexOfOutsideCode, protectedRegions, scanMarkdownCode } from '../fence-scan.ts';
import { sanitizeText } from '../batch-rows.ts';
import { PROTECTED_PAIRS } from '../remote-body.ts';
import { isFactsBackstopEligible } from './eligibility.ts';
import { isFactsExtractionEnabled } from './extract.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { guestSourceSkip, isGuestWrite, skipsGuestNote } from '../guests/derived.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { isConnectorIntentKind } from '../persistence/connector-identity.ts';
import { normalizeReaders } from '../access/principals.ts';
import { isDerivationPrivate } from '../search/private-visibility.ts';
import { OperationError } from '../ops/contract.ts';
import type { WriteRequest } from '../persistence/model.ts';
import type { FactsBackstopResult } from './backstop.ts';

export { DEFAULT_IN_FLIGHT_LEASE_MS, DEFAULT_MAX_FAILURE_BUDGET, FACTS_DURABLE_SINCE_KEY };
export type { SourceFactsCoverageHealth };

const MANAGED_FENCE_PAIRS = [
  { begin: FACTS_FENCE_BEGIN, end: FACTS_FENCE_END },
  { begin: TAKES_FENCE_BEGIN, end: TAKES_FENCE_END },
  { begin: LINKS_FENCE_BEGIN, end: LINKS_FENCE_END },
] as const;

const MANAGED_FENCE_HEADING_RES = [
  /(?:^|(?:\r?\n)+)## Facts[ \t]*(?:\r?\n)+$/,
  /(?:^|(?:\r?\n)+)## Takes[ \t]*(?:\r?\n)+$/,
  /(?:^|(?:\r?\n)+)## Links[ \t]*(?:\r?\n)+$/,
] as const;

const EMPTY_AFTER_FENCE_RE = /^[ \t]*(?:\r?\n|$)(?:[ \t]*\r?\n)*(?:$|## |<!--\s*timeline|---\s+timeline\s+---|<!---?\s*gbrain:(?:facts|takes|links):begin)/i;

/**
 * Strip balanced, reader-visible GBrain managed fences (## Facts, ## Takes, ## Links)
 * and their empty section headings so both extractable-content hashing and LLM input
 * are invariant to managed fence writes and never mutate internal prose newlines.
 */
export function stripManagedFencesForExtraction(body: string): string {
  const hasAny =
    body.includes(FACTS_FENCE_BEGIN) || body.includes(FACTS_FENCE_END)
    || body.includes(TAKES_FENCE_BEGIN) || body.includes(TAKES_FENCE_END)
    || body.includes(LINKS_FENCE_BEGIN) || body.includes(LINKS_FENCE_END);
  if (!hasAny) return body;
  const code = scanMarkdownCode(body);
  const liveRegions: Array<{ pair: number; start: number; end: number }> = [];
  let scanCursor = 0;
  while (scanCursor < body.length) {
    let bestPair = -1;
    let bestStart = -1;
    for (let i = 0; i < MANAGED_FENCE_PAIRS.length; i++) {
      const at = indexOfOutsideCode(body, MANAGED_FENCE_PAIRS[i]!.begin, scanCursor, code);
      if (at !== -1 && (bestStart === -1 || at < bestStart)) {
        bestStart = at;
        bestPair = i;
      }
    }
    if (bestPair === -1) break;
    const pair = MANAGED_FENCE_PAIRS[bestPair]!;
    const endAt = indexOfOutsideCode(body, pair.end, bestStart + pair.begin.length, code);
    if (endAt === -1) {
      scanCursor = bestStart + pair.begin.length;
      continue;
    }
    const regionEnd = endAt + pair.end.length;
    liveRegions.push({ pair: bestPair, start: bestStart, end: regionEnd });
    scanCursor = regionEnd;
  }
  if (liveRegions.length === 0) return body;
  return removeRegionsWithEmptyHeadings(body, liveRegions);
}

function removeRegionsWithEmptyHeadings(
  body: string,
  regions: readonly { pair: number; start: number; end: number }[],
  truncatedAt = -1,
): string {
  const effectiveBody = truncatedAt === -1 ? body : body.slice(0, truncatedAt);
  let out = '';
  let cursor = 0;
  for (const region of regions) {
    let prefix = effectiveBody.slice(cursor, region.start);
    const after = effectiveBody.slice(region.end);
    const headingRe = MANAGED_FENCE_HEADING_RES[region.pair];
    const headingMatch = headingRe ? headingRe.exec(prefix) : null;
    if (headingMatch && EMPTY_AFTER_FENCE_RE.test(after)) {
      prefix = prefix.slice(0, headingMatch.index);
    }
    out += prefix;
    cursor = region.end;
    if (out.length === 0 || /(?:\r?\n){2}$/.test(out)) {
      while (cursor < effectiveBody.length && (effectiveBody[cursor] === '\n' || effectiveBody[cursor] === '\r')) cursor++;
    } else if (/^[ \t]*\r?\n$/.test(after)) {
      cursor = effectiveBody.length;
    }
  }
  let tail = effectiveBody.slice(cursor);
  if (truncatedAt !== -1) {
    for (let i = 0; i < PROTECTED_PAIRS.length; i++) {
      const headingRe = MANAGED_FENCE_HEADING_RES[i];
      const headingMatch = headingRe ? headingRe.exec(tail) : null;
      if (headingMatch) {
        tail = tail.slice(0, headingMatch.index);
        break;
      }
    }
  }
  out += tail;
  return out;
}

/**
 * Fail-closed privacy strip for LLM extraction input (parity with sanitizeRemoteBody):
 * sanitizes NUL bytes first, strips every protected ## Facts and ## Takes region via
 * protectedRegions (never skipping balanced code fences and truncating at unpaired begin
 * markers) along with empty headings, then removes remaining managed fences/headings.
 */
export function stripProtectedFencesForLlmExtraction(body: string): string {
  const clean = sanitizeText(body);
  const { regions, truncatedAt } = protectedRegions(clean, PROTECTED_PAIRS);
  const strippedProtected = regions.length > 0 || truncatedAt !== -1
    ? removeRegionsWithEmptyHeadings(clean, regions, truncatedAt)
    : clean;
  return stripManagedFencesForExtraction(strippedProtected);
}

export function computeExtractableContentHash(compiledTruth: string): string {
  const normalized = stripManagedFencesForExtraction(compiledTruth.replace(/\r\n?/g, '\n')).trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function computeExtractableWatermarkSha256(compiledTruth: string): string {
  return createHash('sha256').update(stripProtectedFencesForLlmExtraction(compiledTruth), 'utf8').digest('hex');
}

export function computeExtractableWatermarkSha256Variants(compiledTruth: string): string[] {
  const stripped = stripProtectedFencesForLlmExtraction(compiledTruth);
  const exact = createHash('sha256').update(stripped, 'utf8').digest('hex');
  const trimmed = stripped.replace(/(?:\r?\n)+$/, '');
  const withNl = `${trimmed}\n`;
  const set = new Set<string>([exact]);
  set.add(createHash('sha256').update(trimmed, 'utf8').digest('hex'));
  set.add(createHash('sha256').update(withNl, 'utf8').digest('hex'));
  return [...set];
}

export const CANONICAL_FACTS_ORIGINS = [
  'sync:import',
  'mcp:put_page',
  'mcp:extract_facts',
  'file_upload',
  'code_import',
  'hook:writeback',
] as const;

export type CanonicalFactsOrigin = typeof CANONICAL_FACTS_ORIGINS[number];

export function normalizeFactsOriginKind(raw?: string | null): CanonicalFactsOrigin {
  if (typeof raw === 'string') {
    if ((CANONICAL_FACTS_ORIGINS as readonly string[]).includes(raw)) {
      return raw as CanonicalFactsOrigin;
    }
    if (isConnectorIntentKind(raw) || raw.startsWith('connector')) return 'sync:import';
  }
  return 'mcp:put_page';
}

export interface FactsPolicyHashPageInput {
  type?: string | null;
  frontmatter?: unknown;
  folder_restricted?: boolean | null;
}

export function computeFactsPolicyHash(opts: {
  notabilityFilter: string;
  visibility: string;
  originKind?: string;
  page?: FactsPolicyHashPageInput | null;
}): string {
  const base: Record<string, unknown> = {
    notabilityFilter: opts.notabilityFilter || 'all',
    visibility: opts.visibility || 'private',
    originKind: normalizeFactsOriginKind(opts.originKind),
  };
  if (opts.page) {
    if (isDerivationPrivate(opts.page)) base.pagePrivate = true;
    const readers = normalizeReaders(opts.page.frontmatter);
    if (readers !== null) base.pageReaders = readers;
  }
  const canonical = JSON.stringify(base);
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 32);
}

export async function markFactsPending(
  engine: BrainEngine,
  params: {
    pageId: number;
    revision: string;
    compiledTruth: string | null;
    segmented?: boolean;
    bodyGeneration?: number | null;
    policyHash: string | null;
    authorityRequestId?: string | null;
    writePolicy?: DerivedCoverageWritePolicy | null;
    resurrected?: boolean;
    inTransaction?: boolean;
    lockedPage?: LockedPageSnapshot;
  },
): Promise<{ noopAdvanced: boolean; held: boolean }> {
  const extractableHash = !params.segmented && params.compiledTruth !== null
    ? computeExtractableContentHash(params.compiledTruth)
    : null;
  return markDerivedPendingSql(engine, {
    pageId: params.pageId,
    pipeline: 'facts_backstop',
    revision: params.revision,
    extractableHash,
    bodyGeneration: params.bodyGeneration ?? null,
    policyHash: params.policyHash,
    authorityRequestId: params.authorityRequestId ?? null,
    writePolicy: params.writePolicy ?? null,
    resurrected: params.resurrected,
    inTransaction: params.inTransaction,
    lockedPage: params.lockedPage,
  });
}

export interface UnmanagedPendingTarget {
  pageId: number;
  revision: string;
  segmented: boolean;
  offer?: FactsOffer;
}

export async function markUnmanagedInProcessFactsPending(
  engine: BrainEngine,
  params: {
    slug: string;
    sourceId: string;
    compiledTruth: string;
    source: string;
    notabilityFilter: 'all' | 'medium-and-up' | 'high-only';
    visibility: string;
    remote: boolean;
    sessionId: string | null;
    policyHash: string;
  },
): Promise<{ unmanaged: UnmanagedPendingTarget | null; skipReason: 'body_unchanged' | 'held' | null; policyHash: string }> {
  // silent-read-ok: unmanaged pending stamp is best-effort when page snapshot is not yet readable
  const snap = await engine.readPageSnapshot(params.slug, { sourceId: params.sourceId }).catch((err) => { rethrowCapabilityRefusal(err); return null; });
  if (!snap || snap.page.deleted_at) return { unmanaged: null, skipReason: null, policyHash: params.policyHash };
  const segmented = isSegmentedPage(snap.page);
  const pageId = Number(snap.page.id);
  const effectivePolicyHash = computeFactsPolicyHash({
    notabilityFilter: params.notabilityFilter,
    visibility: params.visibility,
    originKind: params.source,
    page: snap.page,
  });
  const marked = await markFactsPending(engine, {
    pageId,
    revision: snap.revision,
    compiledTruth: segmented ? null : snap.page.compiled_truth,
    segmented,
    bodyGeneration: segmented ? (snap.bodyGeneration ?? null) : null,
    policyHash: effectivePolicyHash,
    authorityRequestId: null,
    writePolicy: {
      origin_kind: params.source,
      notability_filter: params.notabilityFilter,
      visibility: params.visibility,
      remote_write: params.remote,
      session_key: params.sessionId ?? `put_page:${params.slug}`,
    },
  }).catch((err) => {
    if (!isMissingDerivedCoverageSchemaError(err)) throw err;
    return { noopAdvanced: false, held: false };
  });
  if (marked.noopAdvanced) return { unmanaged: null, skipReason: 'body_unchanged', policyHash: effectivePolicyHash };
  if (marked.held) return { unmanaged: null, skipReason: 'held', policyHash: effectivePolicyHash };
  const offer = { visibility: params.visibility, notabilityFilter: params.notabilityFilter, remoteWrite: params.remote };
  return { unmanaged: { pageId, revision: snap.revision, segmented, offer }, skipReason: null, policyHash: effectivePolicyHash };
}

/**
 * #13122: how a post-dispatch interruption is recorded. The first one this process's own shutdown caused is retried once
 * (claimAndReconcileFactsAttempt); a request timeout, a lost lock or a second interruption keeps the conservative hold.
 */
export function postDispatchAbortCode(claimed: DerivedCoverageRow | null, ownShutdown: boolean): string {
  return ownShutdown && claimed !== null && claimed.write_policy?.shutdown_retry_used !== true ? SHUTDOWN_POST_DISPATCH : 'aborted_post_dispatch';
}

/** An AbortError, or an error a provider client wrapped around one. */
export function hasAbortErrorCause(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur; i++) {
    if (cur instanceof Error && cur.name === 'AbortError') return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export type FactsClaimAction =
  | { action: 'proceed'; attemptId: string; row: DerivedCoverageRow }
  | { action: 'skip_page_missing' }
  | { action: 'skip_revision_changed' }
  | { action: 'skip_lease_active' }
  | { action: 'skip_already_covered' }
  | { action: 'held_budget_exhausted' }
  | { action: 'held_ambiguous' }
  | { action: 'wait_remote_batch'; retryDelayMs?: number }
  | { action: 'settled_from_receipt'; matchedCount: number };

export async function claimAndReconcileFactsAttempt(
  engine: BrainEngine,
  params: {
    pageId: number;
    sourceId: string;
    slug: string;
    readRevision: string;
    extractableHash: string | null;
    bodyGeneration?: number | null;
    policyHash: string | null;
    segmented: boolean;
    bodySha256: string | null;
    bodySha256Candidates?: readonly string[] | null;
    owner: string;
    leaseMs?: number;
    maxFailureBudget?: number;
    allowSameOwnerTakeover?: boolean;
    authorityRequestId?: string | null;
    offer?: FactsOffer;
  },
): Promise<FactsClaimAction> {
  const maxFailureBudget = params.maxFailureBudget ?? DEFAULT_MAX_FAILURE_BUDGET;
  const claim = await claimDerivedCoverageLeaseSql(engine, {
    pageId: params.pageId,
    pipeline: 'facts_backstop',
    readRevision: params.readRevision,
    extractableHash: params.extractableHash,
    bodyGeneration: params.bodyGeneration ?? null,
    policyHash: params.policyHash,
    owner: params.owner,
    leaseMs: params.leaseMs ?? DEFAULT_IN_FLIGHT_LEASE_MS,
    allowSameOwnerTakeover: params.allowSameOwnerTakeover,
    offer: params.offer,
  });

  if (!claim.claimed) {
    if (claim.reason === 'page_missing') return { action: 'skip_page_missing' };
    if (claim.reason === 'revision_changed') return { action: 'skip_revision_changed' };
    if (claim.reason === 'lease_active') return { action: 'skip_lease_active' };
    if (claim.reason === 'already_covered') return { action: 'skip_already_covered' };
    if (claim.reason === 'held_budget_exhausted') return { action: 'held_budget_exhausted' };
    return { action: 'held_ambiguous' };
  }

  let row = claim.row;
  if (claim.expiredAfterDispatch) {
    const { previousDispatchedAt, previousProviderBatchRef } = claim.expiredAfterDispatch;
    const probeFor = async (authorityRequestId: string | null) => {
      const probe = await probeCutCFactsReceiptsSql(engine, {
        pageId: params.pageId,
        sourceId: params.sourceId,
        slug: params.slug,
        readRevision: params.readRevision,
        dispatchedAt: previousDispatchedAt,
        bodySha256: params.segmented ? null : params.bodySha256,
        bodySha256Candidates: params.segmented ? null : (params.bodySha256Candidates ?? null),
        providerBatchRef: previousProviderBatchRef,
        authorityRequestId,
        segmented: params.segmented,
      });
      if (!probe.landed && probe.needsBatchChainVerification && authorityRequestId) {
        const { inspectManagedFactsBatchRefusals } = await import('../persistence/facts-maintenance.ts');
        const chain = await inspectManagedFactsBatchRefusals(engine, authorityRequestId).catch(() => null);
        if (chain?.resolved === true) return { ...probe, landed: true };
      }
      return probe;
    };
    // The interrupted attempt may have published under the row's request id or under this job's.
    const rowRequestId = row.authority_request_id;
    const jobRequestId = params.authorityRequestId ?? null;
    let probe = await probeFor(rowRequestId ?? jobRequestId);
    const firstIsPartial = probe.needsBatchChainVerification === true;
    if (!probe.landed && !probe.inProgress && rowRequestId && jobRequestId && rowRequestId !== jobRequestId) probe = await probeFor(jobRequestId);
    const probeLanded = probe.landed;

    if (probeLanded) {
      const settled = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: params.pageId,
        pipeline: 'facts_backstop',
        readRevision: params.readRevision,
        attemptId: claim.attemptId,
        outcome: 'covered_populated',
        extractableHash: params.extractableHash,
        policyHash: params.policyHash,
        clearProviderBatchRef: true,
      });
      if (!settled.applied) return { action: 'skip_revision_changed' };
      return { action: 'settled_from_receipt', matchedCount: probe.matchedCount };
    }

    if (probe.inProgress) {
      const deferred = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: params.pageId,
        pipeline: 'facts_backstop',
        readRevision: params.readRevision,
        attemptId: claim.attemptId,
        outcome: 'deferred',
        policyHash: params.policyHash,
        errorCode: probe.source === 'managed_facts_completion' ? 'managed_facts_in_progress' : 'remote_batch_in_progress',
        retryDelayMs: probe.source === 'managed_facts_completion' ? 5_000 : 60_000,
        budgetDelta: 0,
        preserveDispatchedAt: true,
      });
      if (!deferred.applied) return { action: 'skip_revision_changed' };
      return {
        action: 'wait_remote_batch',
        retryDelayMs: probe.source === 'managed_facts_completion' ? 5_000 : 60_000,
      };
    }

    const nothingLanded = probe.source === 'none' && !firstIsPartial;
    const granted = nothingLanded ? await grantShutdownRetrySql(engine, params.pageId, claim.attemptId) : null;
    if (granted) {
      row = granted;
    } else {
      const held = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: params.pageId,
        pipeline: 'facts_backstop',
        readRevision: params.readRevision,
        attemptId: claim.attemptId,
        outcome: 'ambiguous_held',
        policyHash: params.policyHash,
        errorCode: probe.terminalFailure ? 'remote_batch_item_not_applied' : 'post_dispatch_unknown',
        budgetDelta: 1,
        preserveDispatchedAt: true,
        clearProviderBatchRef: true,
      });
      if (!held.applied) return { action: 'skip_revision_changed' };
      return { action: 'held_ambiguous' };
    }
  }

  if (row.last_attempted_revision === params.readRevision && row.failure_budget_spent >= maxFailureBudget) {
    const exhausted = await recordDerivedCoverageOutcomeSql(engine, {
      pageId: params.pageId,
      pipeline: 'facts_backstop',
      readRevision: params.readRevision,
      attemptId: claim.attemptId,
      outcome: 'budget_exhausted',
      policyHash: params.policyHash,
      errorCode: row.last_error_code ?? 'failure_budget_exhausted',
      budgetDelta: 0,
    });
    if (!exhausted.applied) return { action: 'skip_revision_changed' };
    return { action: 'held_budget_exhausted' };
  }

  return { action: 'proceed', attemptId: claim.attemptId, row };
}

export async function markFactsDispatched(
  engine: BrainEngine,
  pageId: number,
  attemptId: string,
  scope?: LeaseScopeFence,
): Promise<boolean> {
  return markDerivedDispatchedSql(engine, pageId, attemptId, 'facts_backstop', scope);
}

export async function attachFactsProviderBatchRef(
  engine: BrainEngine,
  pageId: number,
  attemptId: string,
  providerBatchRef: string,
  scope?: LeaseScopeFence,
): Promise<boolean> {
  return attachDerivedProviderBatchRefSql(engine, pageId, attemptId, providerBatchRef, 'facts_backstop', scope);
}

export async function renewFactsLease(
  engine: BrainEngine,
  pageId: number,
  attemptId: string,
  leaseMs = DEFAULT_IN_FLIGHT_LEASE_MS,
  scope?: LeaseScopeFence,
): Promise<boolean> {
  return renewDerivedCoverageLeaseSql(engine, pageId, attemptId, leaseMs, 'facts_backstop', scope);
}

export async function releaseFactsLease(engine: BrainEngine, pageId: number, attemptId: string): Promise<boolean> {
  return releaseDerivedCoverageLeaseSql(engine, pageId, attemptId, 'facts_backstop');
}

export async function recordFactsCoverageOutcome(
  engine: BrainEngine,
  params: {
    pageId: number;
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
    clearDispatchedOnRevisionConflict?: boolean;
  },
): Promise<RecordOutcomeResult> {
  return recordDerivedCoverageOutcomeSql(engine, { ...params, pipeline: 'facts_backstop' });
}

export async function advanceFactsRevisionNoop(
  engine: BrainEngine,
  params: {
    pageId: number;
    readRevision: string;
    extractableHash: string | null;
    policyHash?: string | null;
    attemptId?: string | null;
    forceBodyUnchanged?: boolean;
    wasTruncated?: boolean;
  },
): Promise<boolean> {
  return advanceCoveredRevisionNoopSql(engine, { ...params, pipeline: 'facts_backstop' });
}

export type FactsOutcomeClassification =
  | { action: 'already_settled' }
  | { action: 'defer'; errorCode: string; retryDelayMs: number }
  | {
      action: 'record';
      outcome: DerivedCoverageOutcome;
      errorCode?: string;
      budgetDelta?: number;
      retryDelayMs?: number;
    };

const NON_RETRYABLE_SKIPPED_REASONS = new Set([
  'refusal',
  'content_filter',
  'malformed_output',
  'non_terminal_stop',
]);

export function classifyFactsExtractionOutcome(
  result: Extract<FactsBackstopResult, { mode: 'inline' }>,
): FactsOutcomeClassification {
  if (result.noop_settled) return { action: 'already_settled' };
  if (result.skipped) {
    return { action: 'record', outcome: 'skipped_policy', errorCode: result.skipped };
  }
  if (result.segmented_stop === 'purge_sweep_pending') {
    return { action: 'defer', errorCode: 'segmented_purge_sweep_pending', retryDelayMs: 30_000 };
  }
  if (result.refused?.length || (result.fence_refused ?? 0) > 0) {
    return { action: 'record', outcome: 'failed', errorCode: 'write_refused', budgetDelta: DEFAULT_MAX_FAILURE_BUDGET, retryDelayMs: 60_000 };
  }
  if (result.skipped_reason) {
    if (NON_RETRYABLE_SKIPPED_REASONS.has(result.skipped_reason)) {
      return { action: 'record', outcome: 'skipped_policy', errorCode: result.skipped_reason };
    }
    return { action: 'record', outcome: 'failed', errorCode: result.skipped_reason, budgetDelta: 1, retryDelayMs: 60_000 };
  }
  if (result.segmented_stop === 'interrupted' || result.segmented_stop === 'skipped') {
    return { action: 'record', outcome: 'failed', errorCode: `segmented_${result.segmented_stop}`, budgetDelta: 1, retryDelayMs: 60_000 };
  }
  if (result.input_truncated || result.segmented_stop === 'cap_reached') {
    return { action: 'record', outcome: 'partial_truncated' };
  }
  const totalFacts = (result.inserted ?? 0) + (result.duplicate ?? 0) + (result.superseded ?? 0);
  return { action: 'record', outcome: totalFacts > 0 ? 'covered_populated' : 'covered_empty' };
}

function hasLeaseLostCause(err: unknown): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur; i++) {
    if (cur instanceof Error && (cur.message === 'lease_lost' || (cur as { reason?: unknown }).reason === 'lease_lost')) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

export async function runInProcessQueuedExtractionWithCoverage(
  engine: BrainEngine,
  params: {
    unmanaged: UnmanagedPendingTarget | null;
    slug: string;
    sourceId: string;
    queuedExtractableHash: string | null;
    queuedBodySha256: string | null;
    queuedBodySha256Candidates?: readonly string[] | null;
    policyHash: string;
    signal?: AbortSignal;
    matchesSnapshot: (snap: PageSnapshot) => boolean;
    execute: (hooks: {
      readRevision?: string;
      attemptId?: string | null;
      strictCoverage?: boolean;
      onBeforeLlmDispatch?: () => Promise<void>;
    }) => Promise<Omit<Extract<FactsBackstopResult, { mode: 'inline' }>, 'mode'>>;
  },
): Promise<void> {
  if (!params.unmanaged) {
    await params.execute({});
    return;
  }
  // silent-read-ok: in-process queue skips when page snapshot vanished before execution
  const live = await engine.readPageSnapshot(params.slug, { sourceId: params.sourceId }).catch((err) => { rethrowCapabilityRefusal(err); return null; });
  if (!live || live.page.deleted_at || Number(live.page.id) !== params.unmanaged.pageId || !params.matchesSnapshot(live)) {
    return;
  }
  const readRevision = live.revision;
  const initialBodyGeneration = params.unmanaged.segmented ? (live.bodyGeneration ?? null) : null;
  const claim = await claimAndReconcileFactsAttempt(engine, {
    pageId: params.unmanaged.pageId,
    sourceId: params.sourceId,
    slug: params.slug,
    readRevision,
    extractableHash: params.queuedExtractableHash,
    bodyGeneration: params.unmanaged.segmented ? (live.bodyGeneration ?? null) : null,
    policyHash: params.policyHash,
    segmented: params.unmanaged.segmented,
    bodySha256: params.queuedBodySha256,
    bodySha256Candidates: params.queuedBodySha256Candidates ?? null,
    owner: `inproc:${process.pid}`,
    offer: params.unmanaged.offer,
  }).catch((err) => (isMissingDerivedCoverageSchemaError(err) ? null : Promise.reject(err)));

  if (claim && claim.action !== 'proceed') return;
  const attemptId = claim?.action === 'proceed' ? claim.attemptId : null;
  const claimedRow = claim?.action === 'proceed' ? claim.row : null;
  let leaseTimer: ReturnType<typeof setInterval> | null = null;
  const leaseScope: LeaseScopeFence = { readRevision, policyHash: params.policyHash };
  if (attemptId) {
    leaseTimer = setInterval(() => {
      void renewFactsLease(engine, params.unmanaged!.pageId, attemptId, DEFAULT_IN_FLIGHT_LEASE_MS, leaseScope).catch(() => undefined);
    }, Math.floor(DEFAULT_IN_FLIGHT_LEASE_MS / 3));
    leaseTimer.unref?.();
  }
  let llmDispatched = false;
  try {
    const res = await params.execute({
      readRevision,
      attemptId,
      strictCoverage: attemptId !== null,
      onBeforeLlmDispatch: async () => {
        if (attemptId) {
          const ok = llmDispatched
            ? await renewFactsLease(engine, params.unmanaged!.pageId, attemptId, DEFAULT_IN_FLIGHT_LEASE_MS, leaseScope)
            : await markFactsDispatched(engine, params.unmanaged!.pageId, attemptId, leaseScope);
          if (!ok) {
            await releaseFactsLease(engine, params.unmanaged!.pageId, attemptId).catch(() => undefined);
            throw new Error('lease_lost');
          }
        }
        llmDispatched = true;
      },
    });
    if (params.signal?.aborted) {
      await recordFactsCoverageOutcome(engine, {
        pageId: params.unmanaged.pageId,
        attemptId,
        readRevision,
        policyHash: params.policyHash,
        outcome: llmDispatched ? 'failed' : 'deferred',
        errorCode: llmDispatched ? postDispatchAbortCode(claimedRow, true) : 'aborted',
        retryDelayMs: llmDispatched ? 60_000 : 5_000,
        budgetDelta: llmDispatched ? 1 : 0,
        preserveDispatchedAt: llmDispatched,
      }).catch(() => undefined);
      return;
    }
    const classified = classifyFactsExtractionOutcome({ mode: 'inline', ...res });
    if (classified.action === 'already_settled') return;
    if (classified.action === 'defer') {
      await recordFactsCoverageOutcome(engine, {
        pageId: params.unmanaged.pageId, attemptId, readRevision, policyHash: params.policyHash,
        outcome: 'deferred', errorCode: classified.errorCode, retryDelayMs: classified.retryDelayMs,
      }).catch(() => undefined);
      return;
    }
    const canSelfFenceRetry =
      (Boolean(params.queuedExtractableHash) || params.unmanaged.segmented)
      && (classified.outcome === 'covered_populated' || classified.outcome === 'covered_empty' || classified.outcome === 'partial_truncated');
    const recRes = await recordFactsCoverageOutcome(engine, {
      pageId: params.unmanaged.pageId,
      attemptId,
      readRevision,
      outcome: classified.outcome,
      extractableHash: params.queuedExtractableHash,
      policyHash: params.policyHash,
      keepLeaseOnRevisionChange: canSelfFenceRetry,
      ...(classified.errorCode ? { errorCode: classified.errorCode } : {}),
      ...(classified.budgetDelta !== undefined ? { budgetDelta: classified.budgetDelta } : {}),
      ...(classified.retryDelayMs !== undefined ? { retryDelayMs: classified.retryDelayMs } : {}),
    }).catch(() => null);
    if (recRes && !recRes.applied && recRes.reason === 'revision_changed' && canSelfFenceRetry) {
      // silent-read-ok: self-fence CAS recheck; failure leaves coverage pending for reconcile
      const fresh = await engine.readPageSnapshot(params.slug, { sourceId: params.sourceId }).catch((e) => { rethrowCapabilityRefusal(e); return null; });
      let safeSelfFence = false;
      if (fresh && Number(fresh.page.id) === params.unmanaged.pageId && fresh.revision !== readRevision) {
        if (!params.unmanaged.segmented) {
          safeSelfFence = params.matchesSnapshot(fresh);
        } else if (isSegmentedPage(fresh.page)) {
          safeSelfFence = initialBodyGeneration !== null && fresh.bodyGeneration === initialBodyGeneration;
        }
      }
      if (safeSelfFence && fresh) {
        await recordFactsCoverageOutcome(engine, {
          pageId: params.unmanaged.pageId,
          attemptId,
          readRevision: fresh.revision,
          outcome: classified.outcome,
          extractableHash: params.queuedExtractableHash,
          policyHash: params.policyHash,
          keepLeaseOnRevisionChange: false,
        }).catch(() => undefined);
      } else if (attemptId) {
        await releaseFactsLease(engine, params.unmanaged.pageId, attemptId).catch(() => undefined);
      }
    }
  } catch (err) {
    if (hasLeaseLostCause(err)) {
      if (attemptId) {
        await releaseFactsLease(engine, params.unmanaged.pageId, attemptId).catch(() => undefined);
      }
      return;
    }
    const ownShutdown = params.signal?.aborted === true;
    const aborted = ownShutdown || hasAbortErrorCause(err);
    await recordFactsCoverageOutcome(engine, {
      pageId: params.unmanaged.pageId,
      attemptId,
      readRevision,
      policyHash: params.policyHash,
      outcome: aborted && !llmDispatched ? 'deferred' : 'failed',
      errorCode: aborted ? (llmDispatched ? postDispatchAbortCode(claimedRow, ownShutdown) : 'aborted') : (err instanceof Error ? err.name : 'inproc_error'),
      retryDelayMs: aborted && !llmDispatched ? 5_000 : 60_000,
      budgetDelta: llmDispatched ? 1 : 0,
      preserveDispatchedAt: aborted && llmDispatched,
    }).catch(() => undefined);
    throw err;
  } finally {
    if (leaseTimer) clearInterval(leaseTimer);
  }
}

export async function resetHeldDerivedCoverageForJobRetry(
  tx: BrainEngine,
  priorJob: Record<string, unknown>,
  mode: 'all' | 'transient_budget_only' = 'all',
): Promise<number> {
  const rawData = typeof priorJob.data === 'string' ? (() => { try { return JSON.parse(priorJob.data); } catch { return {}; } })() : (priorJob.data ?? {});
  const data = (rawData && typeof rawData === 'object' ? rawData : {}) as Record<string, unknown>;
  const pageId = typeof data.page_id === 'number' ? data.page_id : (typeof data.page_id === 'string' && /^\d+$/.test(data.page_id) ? Number(data.page_id) : null);
  const slug = typeof data.slug === 'string' ? data.slug : null;
  const sourceId = typeof data.sourceId === 'string' ? data.sourceId : 'default';
  const expectedRevision = typeof data.revision === 'string' && data.revision.length > 0 ? data.revision : null;
  const expectedAuthorityRequestId = typeof data.persistence_request_id === 'string' && data.persistence_request_id.length > 0
    ? data.persistence_request_id
    : null;
  const jobId = priorJob.id != null ? String(priorJob.id) : null;
  return resetHeldDerivedCoverageForRetrySql(tx, {
    pageId,
    sourceId,
    slug,
    expectedRevision,
    expectedAuthorityRequestId,
    computeExtractableHash: computeExtractableContentHash,
    mode,
    jobId,
  }).catch((err) => {
    if (!isMissingDerivedCoverageSchemaError(err)) throw err;
    return 0;
  });
}

export async function readFactsCoverageHealth(
  engine: BrainEngine,
  sourceIds?: readonly string[] | null,
  stalledMs = 3_600_000,
): Promise<SourceFactsCoverageHealth[]> {
  return readFactsCoverageHealthSql(engine, sourceIds, stalledMs);
}

export interface ReconcileFactsResult {
  scanned: number;
  enqueued: number;
  skippedPolicy: number;
  alreadyQueued: number;
  errors: number;
}

const TERMINAL_MANAGED_AUTHORITY_CODES = new Set([
  'permission_denied',
  'source_changed',
  'page_not_found',
  'actor_unlinked',
]);

async function validateManagedAuthorityForDuePage(
  engine: BrainEngine,
  row: DueDerivedPageRow,
): Promise<{ ok: true; requestId: string; remoteWrite: boolean } | { ok: false; reason: string }> {
  if (!row.authority_request_id) return { ok: false, reason: 'missing_write_authority' };
  if (!row.write_policy?.authority_revision || row.write_policy.authority_revision !== row.knowledge_revision) {
    return { ok: false, reason: 'stale_write_authority' };
  }
  const req = await readPersistenceRequestByIdSql<WriteRequest>(engine, row.authority_request_id);
  if (!req || req.state !== 'committed' || req.slug !== row.slug || req.source_id !== row.source_id) {
    return { ok: false, reason: 'stale_write_authority' };
  }
  if (skipsGuestNote('facts_backstop', await isGuestWrite(engine, req.source_id, req.intent))) {
    return { ok: false, reason: 'guest_source' };
  }
  const { authorizeFactsBackstop } = await import('../persistence/effect-facts.ts');
  try {
    await authorizeFactsBackstop(engine, req, false);
  } catch (err) {
    if (err instanceof OperationError && TERMINAL_MANAGED_AUTHORITY_CODES.has(err.code)) {
      return { ok: false, reason: err.code };
    }
    throw err;
  }
  return { ok: true, requestId: row.authority_request_id, remoteWrite: req.authority?.remote !== false };
}

async function handleTerminalSkipInReconcile(
  engine: BrainEngine,
  row: DueDerivedPageRow,
  reason: string,
): Promise<void> {
  const cleared = await clearStaleFactsAuthorityOnSkipSql(engine, {
    pageId: row.page_id,
    revision: row.knowledge_revision,
    reason,
  });
  if (cleared) return;

  const hasCutC = row.dispatched_at !== null
    || row.provider_batch_ref !== null
    || row.outcome === 'uncertain_reconciling';
  if (!hasCutC) return;

  const probe = await probeCutCFactsReceiptsSql(engine, {
    pageId: row.page_id,
    sourceId: row.source_id,
    slug: row.slug,
    readRevision: row.knowledge_revision,
    dispatchedAt: row.dispatched_at ?? new Date(0).toISOString(),
    providerBatchRef: row.provider_batch_ref,
    bodySha256: null,
    authorityRequestId: row.authority_request_id,
    segmented: row.write_policy?.authority_body_generation != null,
  });
  let landed = probe.landed;
  if (!landed && probe.needsBatchChainVerification && row.authority_request_id) {
    const { inspectManagedFactsBatchRefusals } = await import('../persistence/facts-maintenance.ts');
    const chain = await inspectManagedFactsBatchRefusals(engine, row.authority_request_id).catch(() => null);
    if (chain?.resolved === true) landed = true;
  }
  if (landed) {
    await recordDerivedCoverageOutcomeSql(engine, {
      pageId: row.page_id,
      pipeline: 'facts_backstop',
      readRevision: row.knowledge_revision,
      outcome: 'covered_populated',
      extractableHash: row.write_policy?.authority_extractable_hash ?? null,
      policyHash: row.policy_hash,
      clearAuthority: true,
    });
    return;
  }
  if (probe.inProgress) {
    await recordDerivedCoverageOutcomeSql(engine, {
      pageId: row.page_id,
      pipeline: 'facts_backstop',
      readRevision: row.knowledge_revision,
      outcome: 'uncertain_reconciling',
      policyHash: row.policy_hash,
      errorCode: `skipped_cut_c_in_progress_${reason}`,
      retryDelayMs: 60_000,
      budgetDelta: 0,
      preserveDispatchedAt: true,
      clearAuthority: probe.source !== 'managed_facts_completion',
      allowReconcileCutCParking: true,
    });
    return;
  }
  await recordDerivedCoverageOutcomeSql(engine, {
    pageId: row.page_id,
    pipeline: 'facts_backstop',
    readRevision: row.knowledge_revision,
    outcome: 'ambiguous_held',
    policyHash: row.policy_hash,
    errorCode: `skipped_cut_c_${reason}`,
    budgetDelta: 0,
    preserveDispatchedAt: true,
    clearAuthority: true,
    allowReconcileCutCParking: true,
  });
}

export async function reconcileDueFactsPages(
  engine: BrainEngine,
  opts: { limit?: number; dryRun?: boolean; includeRevisionDrift?: boolean; shouldStop?: () => boolean } = {},
): Promise<ReconcileFactsResult> {
  const res: ReconcileFactsResult = { scanned: 0, enqueued: 0, skippedPolicy: 0, alreadyQueued: 0, errors: 0 };
  if (opts.shouldStop?.()) return res;
  if (!(await isFactsExtractionEnabled(engine))) return res;

  let due: DueDerivedPageRow[];
  try {
    due = await discoverDueDerivedPagesSql(engine, {
      pipeline: 'facts_backstop',
      limit: opts.limit ?? 50,
      includeRevisionDrift: opts.includeRevisionDrift,
    });
  } catch (err) {
    if (isMissingDerivedCoverageSchemaError(err)) return res;
    throw err;
  }

  res.scanned = due.length;
  if (due.length === 0 || opts.dryRun) return res;

  const managed = await readManagedMode(engine);
  const { MinionQueue } = await import('../minions/queue.ts');
  const { resolveDefaultVisibility } = await import('./visibility.ts');
  const queue = new MinionQueue(engine);
  const defaultVisibility = await resolveDefaultVisibility(engine);

  for (const row of due) {
    if (opts.shouldStop?.()) break;
    try {
      if (await hasLiveFactsWorkForRevisionSql(engine, row.page_id, row.knowledge_revision)) {
        res.alreadyQueued++;
        continue;
      }
      const guestSkip = await guestSourceSkip(engine, 'facts_backstop', row.source_id);
      if (guestSkip !== null) {
        if (guestSkip.details.reason === 'guest_source') {
          await handleTerminalSkipInReconcile(engine, row, 'guest_source');
          res.skippedPolicy++;
        }
        continue;
      }
      // silent-read-ok: due page vanished or became unreadable concurrently; reconcile retries on next pass
      const snap = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, requireLiveSource: true }).catch((err) => { rethrowCapabilityRefusal(err); return null; });
      if (!snap || snap.page.deleted_at || Number(snap.page.id) !== row.page_id || snap.revision !== row.knowledge_revision) {
        continue;
      }
      if (
        (row.outcome === 'ambiguous_held' || row.outcome === 'budget_exhausted')
        && row.pipeline_version >= DERIVED_COVERAGE_PIPELINE_VERSION.facts_backstop
      ) {
        const seg = isSegmentedPage(snap.page);
        let unchanged = false;
        let liveHash: string | null = null;
        if (seg) {
          unchanged = row.write_policy?.authority_body_generation != null
            && snap.bodyGeneration != null
            && row.write_policy.authority_body_generation === snap.bodyGeneration;
        } else if (row.write_policy?.authority_extractable_hash != null) {
          const { truth } = await inlineRegions(engine, row.page_id);
          liveHash = computeExtractableContentHash(truth);
          unchanged = row.write_policy.authority_extractable_hash === liveHash;
        }
        const livePolicyHash = computeFactsPolicyHash({
          notabilityFilter: row.write_policy?.notability_filter ?? 'all',
          visibility: row.write_policy?.visibility === 'world' ? 'world' : (row.write_policy?.visibility ?? defaultVisibility),
          originKind: normalizeFactsOriginKind(row.write_policy?.origin_kind),
          page: snap.page,
        });
        const samePolicy = row.policy_hash === null || row.policy_hash === livePolicyHash;
        if (unchanged && samePolicy) {
          await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
            pageId: row.page_id,
            pipeline: 'facts_backstop',
            readRevision: row.knowledge_revision,
            extractableHash: liveHash,
            bodyGeneration: seg ? (snap.bodyGeneration ?? null) : null,
          }).catch((err) => {
            if (!isMissingDerivedCoverageSchemaError(err)) throw err;
          });
          continue;
        }
      }
      if (!isSegmentedPage(snap.page)) {
        const elig = isFactsBackstopEligible(row.slug, snap.page);
        if (!elig.ok) {
          await handleTerminalSkipInReconcile(engine, row, elig.reason);
          res.skippedPolicy++;
          continue;
        }
      }

      let persistenceRequestId: string | undefined;
      let remoteWrite = row.write_policy?.remote_write === true;
      if (managed) {
        const auth = await validateManagedAuthorityForDuePage(engine, row);
        if (!auth.ok) {
          await handleTerminalSkipInReconcile(engine, row, auth.reason);
          res.skippedPolicy++;
          continue;
        }
        persistenceRequestId = auth.requestId;
        remoteWrite = auth.remoteWrite;
      }

      const originKind = normalizeFactsOriginKind(row.write_policy?.origin_kind);
      const notabilityFilter = row.write_policy?.notability_filter ?? 'all';
      const sessionKey = row.write_policy?.session_key ?? `put_page:${row.slug}`;
      let visibility: string = row.write_policy?.visibility === 'world' ? 'world' : (row.write_policy?.visibility ?? defaultVisibility);
      if (!managed && row.write_policy) {
        const segmented = isSegmentedPage(snap.page);
        const extractableHash = segmented ? null : computeExtractableContentHash((await inlineRegions(engine, row.page_id)).truth);
        const bodyGeneration = segmented ? (snap.bodyGeneration ?? null) : null;
        if (!offerCoversBody(row.write_policy, { revision: snap.revision, extractableHash, bodyGeneration })) {
          // #13122: nobody offered this body (a sync with --no-extract stored it), so the earlier offer's `world` does not
          // cover it. Offer it now under the narrower of that policy and today's default.
          if (defaultVisibility !== 'world') visibility = 'private';
          await markDerivedPendingSql(engine, {
            pageId: row.page_id,
            revision: snap.revision,
            extractableHash,
            bodyGeneration,
            policyHash: computeFactsPolicyHash({ notabilityFilter, visibility, originKind, page: snap.page }),
            writePolicy: { origin_kind: originKind, notability_filter: notabilityFilter, visibility, remote_write: remoteWrite, session_key: sessionKey },
            onlyIfUnoffered: true,
          });
        }
      }

      const reconcileKey = `derived-facts-reconcile:${row.page_id}:${row.knowledge_revision}`;
      await clearTerminalReconcileIdempotencyKeySql(engine, reconcileKey);

      await queue.add(
        'facts-absorb',
        {
          slug: row.slug,
          sourceId: row.source_id,
          source: originKind,
          sessionId: sessionKey,
          notabilityFilter,
          visibility,
          page_id: row.page_id,
          revision: row.knowledge_revision,
          ...(persistenceRequestId ? { persistence_request_id: persistenceRequestId } : {}),
          ...(remoteWrite ? { remote_write: true } : {}),
        },
        {
          queue: 'default',
          idempotency_key: reconcileKey,
          max_attempts: 5,
          backoff_delay: 60_000,
        },
      );
      res.enqueued++;
    } catch (err) {
      rethrowCapabilityRefusal(err);
      res.errors++;
      const errCode = err instanceof OperationError
        ? err.code
        : (err instanceof Error ? err.name : 'reconcile_error');
      const hasCutC = row.dispatched_at !== null
        || row.provider_batch_ref !== null
        || row.outcome === 'uncertain_reconciling';
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: row.page_id,
        pipeline: 'facts_backstop',
        readRevision: row.knowledge_revision,
        outcome: hasCutC ? 'uncertain_reconciling' : 'deferred',
        policyHash: row.policy_hash,
        errorCode: row.last_error_code === SHUTDOWN_POST_DISPATCH ? SHUTDOWN_POST_DISPATCH : `reconcile_${errCode}`,
        retryDelayMs: 60_000,
        budgetDelta: 0,
        preserveDispatchedAt: true,
        ...(hasCutC ? { allowReconcileCutCParking: true } : {}),
      }).catch(() => undefined);
    }
  }

  return res;
}
