/**
 * `facts-absorb` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import { withAIAttribution } from '../../ai/invocation-guard.ts';
import { isSpendHookStop, SPEND_HOOK_RETRY_MS } from '../../spend-hook/setting.ts';
import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';
import { loadConfig, loadConfigWithEngine } from '../../config.ts';
import type { FactsBackstopResult } from '../../facts/backstop.ts';
import { JobDeferredError, JobRefusedError, UnrecoverableError } from '../errors.ts';
import { attemptsStartedForJob } from '../job-context.ts';
import { jobRefusal } from '../refusal.ts';
import { ERROR_CATALOGUE } from '../../error-catalogue.ts';
import { connectorFactsSession } from '../../facts/retire.ts';
import { readManagedMode } from '../../persistence/managed-mode.ts';
import { withRemoteCaller } from '../../remote-caller.ts';
import { rethrowCapabilityRefusal } from '../../engine-capability-refusal.ts';
import type { MinionJobContext } from '../types.ts';
import { OperationError } from '../../ops/contract.ts';
import type { recordFactsCoverageOutcome } from '../../facts/durable-coverage.ts';

/** Shared predicate: an inline result reporting execution-time unavailability. */
export function factsAbsorbUnavailable(result: FactsBackstopResult): boolean {
  return (
    result.mode === 'inline' &&
    (result.skipped === 'extraction_unavailable' || result.skipped_reason === 'chat_unavailable')
  );
}

/**
 * The facts-absorb retry decision (@internal exported for tests). A job that
 * finds chat unavailable at EXECUTION in a KEYED worker is config drift — it
 * must throw (retry/backoff → visible, re-runnable failure), never return
 * success and silently consume the job. A KEYLESS worker defers the job
 * instead (JobDeferredError, no attempt counted), so a keyless backlog runs
 * once a key is configured rather than completing empty.
 */
export function factsAbsorbShouldRetry(
  result: FactsBackstopResult,
  classification: 'keyed' | 'keyless',
): boolean {
  return classification === 'keyed' && factsAbsorbUnavailable(result);
}

/**
 * Local patch 2026-06-11: durable facts:absorb. One-shot CLI processes
 * (capture/put/sync) can't finish the extraction chat before their exit
 * drain aborts it, so backstop.ts submits this job instead and the
 * long-lived worker does the LLM work here. Inline mode: errors throw, so
 * minion retry/backoff handles transient failures and real ones stay visible
 * in `gbrain jobs list --status failed`. In the gateway-refresh set (model
 * config re-stamped per job). #4310: wrapped in the provider-halt cooldown
 * (llm-halt-cooldown.ts) — a globally-broken provider defers the queue.
 */
/** How long a keyless job waits before the next look for a key (no attempt is counted). */
export const FACTS_ABSORB_KEYLESS_RETRY_MS = 30 * 60_000;
/** Bounded exponential backoff with jitter when canonical writer contention defers extraction before LLM calls. */
export const FACTS_ABSORB_WRITER_BUSY_BASE_MS = 5_000;
export const FACTS_ABSORB_WRITER_BUSY_MAX_MS = 60_000;
export function writerBusyDeferDelayMs(priorDeferrals: number, random: () => number = Math.random): number {
  const step = Math.max(0, Math.min(6, Math.floor(priorDeferrals)));
  const ceiling = Math.min(FACTS_ABSORB_WRITER_BUSY_MAX_MS, FACTS_ABSORB_WRITER_BUSY_BASE_MS * (2 ** step));
  const clamped = Math.max(0, Math.min(1, random()));
  return Math.round(ceiling * (0.75 + clamped * 0.25));
}
/** The lead of a segmented page that the backstop's eligibility reads. */
const FACTS_ABSORB_LEAD_CHARS = 8_000;

function findErrorInChain(err: unknown, pred: (e: unknown) => boolean): boolean {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur; i++) {
    if (pred(cur)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

function findDeferredError(err: unknown): JobDeferredError | null {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur; i++) {
    if (cur instanceof JobDeferredError) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

function isBenignDeferralError(err: unknown): boolean {
  if (findDeferredError(err)) return true;
  return findErrorInChain(err, (e) => {
    if (!(e instanceof Error)) return false;
    return (
      e.name === 'BudgetExhausted'
      || e.name === 'RateLeaseUnavailableError'
      || e.name === 'SpendGroupPressureError'
      || (e as { code?: unknown }).code === 'budget_exhausted'
    );
  });
}

/** Nothing was sent or admitted: the job waits without using an attempt. The log row thins out as the wait goes on. */
async function deferBeforeExtraction(engine: BrainEngine, job: MinionJobContext, slug: string, sourceId: string, err: OperationError): Promise<never> {
  const started = attemptsStartedForJob(job) ?? (job.attempts_made + 1);
  const priorDeferrals = Math.max(0, started - job.attempts_made - 1);
  if (priorDeferrals === 0 || (priorDeferrals & (priorDeferrals - 1)) === 0) {
    const { writeFactsAbsorbFailure } = await import('../../facts/absorb-log.ts');
    await writeFactsAbsorbFailure(engine, slug, err, sourceId);
  }
  throw new JobDeferredError(err.code === 'refresh_recovery_required' ? 'worktree_refreshing' : err.code, err.message, writerBusyDeferDelayMs(priorDeferrals), { cause: err });
}

/** GST-6991: waits while a refresh holds the checkout; its answer would be refused at admission, after it was paid for. */
async function deferWhileCheckoutRefreshes(engine: BrainEngine, job: MinionJobContext, slug: string, sourceId: string): Promise<void> {
  if (job.signal?.aborted) return;
  const { checkoutRefreshRefusal } = await import('../../persistence/refresh-hold.ts');
  const refusal = await checkoutRefreshRefusal(engine, sourceId, 'extraction');
  if (refusal) await deferBeforeExtraction(engine, job, slug, sourceId, refusal);
}

async function handleFactsAbsorbRefusal(
  engine: BrainEngine,
  job: MinionJobContext,
  slug: string,
  sourceId: string,
  err: unknown,
  llmDispatched: boolean,
): Promise<never> {
  if (isBenignDeferralError(err) || job.signal?.aborted) throw err;
  const { writeFactsAbsorbFailure, writeRefusalCode, DETERMINISTIC_WRITE_REFUSALS } = await import('../../facts/absorb-log.ts');
  const { factSaveAgainAt, isPreExtractionWriterBusy } = await import('../../persistence/facts-maintenance.ts');
  // GST-6991: a run that only re-admits facts an earlier one paid for meets the refresh at admission, with no call to lose.
  const refreshing = !llmDispatched && err instanceof OperationError && err.writeRequest === undefined
    && (err.code === 'worktree_refreshing' || err.code === 'refresh_recovery_required');
  if (refreshing || isPreExtractionWriterBusy(err)) return deferBeforeExtraction(engine, job, slug, sourceId, err);
  await writeFactsAbsorbFailure(engine, slug, err, sourceId);
  // #14013: no other job makes this save again, so this one waits for its time instead of using up its attempts before it.
  const again = factSaveAgainAt(err);
  if (again !== null) {
    throw new JobDeferredError('save_failed', `${(err as Error).message} The facts are kept; saving them is tried again after ${new Date(again).toISOString()}, with no model call.`,
      Math.max(0, again - Date.now()), { cause: err });
  }
  const attr = err instanceof Error ? (err as unknown as Record<symbol, unknown>)[Symbol.for('gbrain.factsRefusalAttribution')] as {
    target_slug?: string;
    target_request_id?: string;
    original_request_id?: string | null;
    reason?: string | null;
  } | undefined : undefined;
  const attrSuffix = attr?.target_slug
    ? ` (${[
        `target=${attr.target_slug}`,
        ...(attr.reason ? [`reason=${attr.reason}`] : []),
        ...(attr.target_request_id ? [`request_id=${attr.target_request_id}`] : []),
        ...(attr.original_request_id ? [`original_request_id=${attr.original_request_id}`] : []),
      ].join(', ')})`
    : '';
  const refusal = writeRefusalCode(err);
  if (refusal && DETERMINISTIC_WRITE_REFUSALS.includes(refusal)) {
    const baseMsg = (err as Error).message;
    const msg = `facts_absorb_write_refused (${refusal}): ${baseMsg} Not retried. ` +
      `Fix the cause (gbrain sources writer status ${sourceId}), then gbrain jobs retry ${job.id}. See ${ERROR_CATALOGUE.facts_absorb_write_refused.docs}` +
      (attrSuffix && !baseMsg.includes(`target=${attr!.target_slug}`) ? attrSuffix : '');
    const structured = attr?.target_slug ? jobRefusal(err) : null;
    if (structured) throw new JobRefusedError({ ...structured, message: msg });
    throw new UnrecoverableError(msg);
  }
  if (attrSuffix && err instanceof Error && !err.message.includes(`target=${attr!.target_slug}`)) {
    err.message = `${err.message}${attrSuffix}`;
  }
  throw err;
}

async function recordFactsAbsorbCatchCoverage(
  recordCoverageSafe: (params: Parameters<typeof recordFactsCoverageOutcome>[1]) => Promise<void>,
  opts: {
    err: unknown;
    pageId: number;
    attemptId: string | null;
    readRevision: string;
    policyHash: string;
    llmDispatched: boolean;
    extractionCompleted: boolean;
    aborted: boolean;
    postDispatchAbortCode: string;
    priorConsecutiveFailures: number;
  },
): Promise<void> {
  const { err, pageId, attemptId, readRevision, policyHash, llmDispatched, extractionCompleted, postDispatchAbortCode, priorConsecutiveFailures } = opts;
  const { hasAbortErrorCause } = await import('../../facts/durable-coverage.ts');
  const aborted = opts.aborted || hasAbortErrorCause(err);
  if (extractionCompleted && llmDispatched) {
    await recordCoverageSafe({
      pageId, attemptId, readRevision, policyHash, outcome: 'uncertain_reconciling',
      errorCode: 'coverage_commit_error', retryDelayMs: 15_000, budgetDelta: 0, preserveDispatchedAt: true,
    }).catch(() => undefined);
    return;
  }
  const deferred = findDeferredError(err);
  if (deferred) {
    if (deferred.reason === 'lease_lost') return;
    await recordCoverageSafe({
      pageId, attemptId, readRevision, policyHash, outcome: 'deferred',
      errorCode: deferred.reason || 'deferred', retryDelayMs: deferred.retryInMs,
      ...(llmDispatched ? { preserveDispatchedAt: true } : {}),
    }).catch(() => undefined);
  } else if (findErrorInChain(err, e => e instanceof Error && (e as { tag?: unknown }).tag === 'BUDGET_EXHAUSTED')) {
    // gbrain#13441: a spending limit, or the user's spending hook, says nothing about the page, so it uses up none of its attempts.
    await recordCoverageSafe({
      pageId, attemptId, readRevision, policyHash, outcome: 'deferred',
      errorCode: isSpendHookStop(err) ? 'spend_hook' : 'budget_exhausted_defer', retryDelayMs: llmDispatched ? SPEND_HOOK_RETRY_MS : 5_000,
    }).catch(() => undefined);
  } else if (findErrorInChain(err, e => e instanceof JobRefusedError || e instanceof UnrecoverableError)) {
    const isWriteRefused = findErrorInChain(
      err,
      e => e instanceof JobRefusedError || (e instanceof UnrecoverableError && e.message.startsWith('facts_absorb_write_refused')),
    );
    await recordCoverageSafe({
      pageId, attemptId, readRevision, policyHash, outcome: 'budget_exhausted',
      errorCode: isWriteRefused ? 'write_refused' : 'unrecoverable',
      budgetDelta: 1,
    }).catch(() => undefined);
  } else if (!llmDispatched && (isBenignDeferralError(err) || aborted)) {
    const deferCode = findErrorInChain(err, e => e instanceof Error && (e.name === 'BudgetExhausted' || (e as { code?: unknown }).code === 'budget_exhausted'))
      ? 'budget_exhausted_defer'
      : (aborted ? 'aborted' : 'deferred');
    await recordCoverageSafe({
      pageId, attemptId, readRevision, policyHash, outcome: 'deferred',
      errorCode: deferCode, retryDelayMs: 5_000,
    }).catch(() => undefined);
  } else {
    const isPostDispatchAbort = llmDispatched && aborted;
    const errCode = (err as { code?: string; reason?: string } | null)?.code
      ?? (err as { reason?: string } | null)?.reason
      ?? (err instanceof Error ? err.name : 'facts_absorb_error');
    const retryDelayMs = Math.min(3_600_000, 60_000 * Math.pow(2, Math.min(priorConsecutiveFailures, 6)));
    await recordCoverageSafe({
      pageId, attemptId, readRevision, policyHash, outcome: 'failed',
      errorCode: isPostDispatchAbort ? postDispatchAbortCode : String(errCode),
      retryDelayMs, budgetDelta: 1,
      preserveDispatchedAt: isPostDispatchAbort,
    }).catch(() => undefined);
  }
}

async function assertLegacySourceWriter(engine: BrainEngine, sourceId: string, refuse: (err: unknown) => Promise<never>): Promise<void> {
  if (await readManagedMode(engine)) return;
  const [source] = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', [sourceId]);
  if (!source?.local_path) return;
  const { assertLegacyFilesystemWriter } = await import('../../persistence/filesystem-guard.ts');
  await assertLegacyFilesystemWriter(engine, source.local_path).catch(refuse);
}

/** How long a stopping worker lets a model call finish before it is cancelled; the worker itself waits 30 s, an isolated child 25 s. */
export const FACTS_SHUTDOWN_GRACE_MS = 20_000;

/** Whether this worker is stopping, as opposed to this one job being cancelled or having lost its lock. */
function ownWorkerShutdown(job: MinionJobContext): boolean {
  return job.shutdownSignal?.aborted === true && job.workerStopping?.() !== false;
}

/**
 * #13122: a stopping worker aborts only `shutdownSignal`, so a longer call would still be running when the process exits and
 * its page would be held as an unexplained drop. This cancels it in time to record why, and hands the job back unattempted.
 */
async function withShutdownGrace<T>(job: MinionJobContext, graceMs: number, run: (job: MinionJobContext) => Promise<T>): Promise<T> {
  if (job.shutdownSignal?.aborted && !job.signal?.aborted) {
    if (ownWorkerShutdown(job)) throw new JobDeferredError('shutdown', 'the worker stopped before the extraction started', 0);
    throw new Error('the job was stopped before the extraction started');
  }
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onShutdown = (): void => { timer = setTimeout(() => stop.abort(new Error('shutdown')), graceMs); };
  job.shutdownSignal?.addEventListener('abort', onShutdown, { once: true });
  try {
    return await run(Object.create(job, { signal: { value: job.signal ? AbortSignal.any([job.signal, stop.signal]) : stop.signal, enumerable: true } }) as MinionJobContext);
  } catch (err) {
    if (stop.signal.aborted && !job.signal?.aborted && ownWorkerShutdown(job)) throw new JobDeferredError('shutdown', 'the worker stopped during the extraction', 0, { cause: err });
    throw err;
  } finally {
    clearTimeout(timer);
    job.shutdownSignal?.removeEventListener('abort', onShutdown);
  }
}

/** The visibility a job without a revision may save the page's current text with; null when it was queued for another text. */
async function currentTextVisibility(
  engine: BrainEngine, queuedFor: unknown, visibility: 'world' | 'private', pageId: number,
  body: { revision: string; extractableHash: string | null; bodyGeneration: number | null },
): Promise<'world' | 'private' | null> {
  const { offerCoversBody, offeredText, readDerivedCoverageRowSql } = await import('../../engine-sql/derived-coverage.ts');
  if (typeof queuedFor === 'string' && queuedFor !== offeredText(body)) return null;
  if (visibility === 'private') return visibility;
  const { isMissingDerivedCoverageSchemaError } = await import('../../facts/durable-coverage.ts');
  const { resolveDefaultVisibility } = await import('../../facts/visibility.ts');
  const row = await readDerivedCoverageRowSql(engine, pageId, 'facts_backstop')
    .catch(err => (isMissingDerivedCoverageSchemaError(err) ? null : Promise.reject(err)));
  const policy = row?.write_policy ?? null;
  // It stays world only if the page's last offer was, and for text nobody offered only while that is still the default.
  const offered = policy !== null && offerCoversBody(policy, body);
  return (row && policy?.visibility !== 'world') || (!offered && await resolveDefaultVisibility(engine) === 'private') ? 'private' : visibility;
}

export function makeFactsAbsorbHandler(engine: BrainEngine, opts: { shutdownGraceMs?: number } = {}): MinionHandler {
  const handle: MinionHandler = async (job) => {
    const slug = typeof job.data.slug === 'string' ? job.data.slug : '';
    if (!slug) throw new Error('facts-absorb job requires data.slug');
    const sourceId = typeof job.data.sourceId === 'string' ? job.data.sourceId : 'default';
    const { readFactsBackstopJobPage } = await import('../../persistence/effect-facts.ts');
    const input = await readFactsBackstopJobPage(engine, job.data);
    if ('skipped' in input) return { skipped: input.skipped, slug, sourceId };
    const page = input.page;
    const refuse = (err: unknown): Promise<never> => handleFactsAbsorbRefusal(engine, job, slug, sourceId, err, llmDispatched);

    const { runFactsBackstop, coerceNotabilityFilter } = await import('../../facts/backstop.ts');
    const notabilityFilter = coerceNotabilityFilter(job.data.notabilityFilter);
    let visibility: 'world' | 'private' = job.data.visibility === 'world' ? 'world' : 'private';
    const { isSegmentedPage } = await import('../../page-body/page-shape.ts');
    const segmented = isSegmentedPage(page);
    const { truthLead } = await import('../../page-body/segment-blocks.ts');

    const {
      claimAndReconcileFactsAttempt,
      classifyFactsExtractionOutcome,
      computeExtractableContentHash,
      computeExtractableWatermarkSha256,
      computeExtractableWatermarkSha256Variants,
      computeFactsPolicyHash,
      DEFAULT_IN_FLIGHT_LEASE_MS,
      isMissingDerivedCoverageSchemaError,
      markFactsDispatched,
      normalizeFactsOriginKind,
      postDispatchAbortCode,
      recordFactsCoverageOutcome,
      releaseFactsLease,
      renewFactsLease,
    } = await import('../../facts/durable-coverage.ts');

    const source = normalizeFactsOriginKind(typeof job.data.source === 'string' ? job.data.source : null);
    const pageId = Number(page.id);
    const readRevision = typeof (page as { knowledge_revision?: unknown }).knowledge_revision === 'string'
      ? String((page as { knowledge_revision?: unknown }).knowledge_revision)
      : (typeof job.data.revision === 'string' ? job.data.revision : '');
    const extractableHash = segmented ? null : computeExtractableContentHash(page.compiled_truth);
    const initialBodyGeneration = segmented ? (input.bodyGeneration ?? null) : null;
    const managedJob = typeof job.data.persistence_request_id === 'string';
    // #13122: a job without a revision (queued by hand, by an older gbrain, or while its page was deleted) asks for the page as it is now.
    const currentText = !managedJob && typeof job.data.revision !== 'string';
    if (currentText) {
      const allowed = await currentTextVisibility(engine, job.data.offered_text, visibility, pageId, { revision: readRevision, extractableHash, bodyGeneration: initialBodyGeneration });
      if (!allowed) return { skipped: 'superseded', slug, sourceId };
      visibility = allowed;
    }
    const policyHash = computeFactsPolicyHash({ notabilityFilter, visibility, originKind: source });

    let attemptId: string | null = null;
    let claimedRow: Parameters<typeof postDispatchAbortCode>[0] = null;
    let priorConsecutiveFailures = 0;
    let llmDispatched = false;
    let extractionCompleted = false;
    let leaseTimer: ReturnType<typeof setInterval> | null = null;

    if (readRevision) {
      const bodyGeneration = initialBodyGeneration;
      const claim = await claimAndReconcileFactsAttempt(engine, {
        pageId,
        sourceId,
        slug: page.slug,
        readRevision,
        extractableHash,
        bodyGeneration,
        policyHash,
        segmented,
        bodySha256: segmented ? null : computeExtractableWatermarkSha256(page.compiled_truth),
        bodySha256Candidates: segmented ? null : computeExtractableWatermarkSha256Variants(page.compiled_truth),
        owner: `job:${job.id}`,
        leaseMs: DEFAULT_IN_FLIGHT_LEASE_MS,
        ...(managedJob ? {} : { offer: {
          visibility, notabilityFilter, remoteWrite: job.data.remote_write === true, currentText, originKind: source,
          ...(typeof job.data.sessionId === 'string' ? { sessionKey: job.data.sessionId } : {}),
        } }),
      }).catch(err => (isMissingDerivedCoverageSchemaError(err) ? null : Promise.reject(err)));
      if (claim) {
        if (claim.action === 'skip_lease_active') {
          throw new JobDeferredError('lease_active', `facts-absorb lease active for ${slug}`, 15_000);
        }
        if (claim.action === 'skip_page_missing') {
          return { skipped: 'page_missing', slug, sourceId };
        }
        if (claim.action === 'skip_revision_changed') {
          return { skipped: 'superseded', slug, sourceId };
        }
        if (claim.action === 'settled_from_receipt') {
          return { skipped: 'settled_from_receipt', matched: claim.matchedCount, slug, sourceId };
        }
        if (claim.action === 'wait_remote_batch') {
          throw new JobDeferredError('remote_batch_in_progress', `remote batch still running for ${slug}`, 60_000);
        }
        if (claim.action === 'skip_already_covered') {
          return { skipped: 'already_covered', slug, sourceId };
        }
        if (claim.action === 'held_ambiguous' || claim.action === 'held_budget_exhausted') {
          const code = claim.action === 'held_ambiguous' ? 'facts_coverage_ambiguous_held' : 'facts_coverage_budget_exhausted';
          throw new UnrecoverableError(`${code}: durable facts coverage for ${slug} is held; inspect and run gbrain jobs retry ${job.id}`);
        }
        attemptId = claim.attemptId;
        claimedRow = claim.row;
        priorConsecutiveFailures = claim.row.consecutive_failures;
        const leaseScope = { readRevision, policyHash };
        leaseTimer = setInterval(() => {
          if (attemptId) void renewFactsLease(engine, pageId, attemptId, DEFAULT_IN_FLIGHT_LEASE_MS, leaseScope).catch(() => undefined);
        }, Math.floor(DEFAULT_IN_FLIGHT_LEASE_MS / 3));
        leaseTimer.unref?.();
      }
    }

    let coverageRecorded = false;
    const recordCoverageSafe = async (
      params: Parameters<typeof recordFactsCoverageOutcome>[1] & { selfFenced?: boolean },
    ): Promise<void> => {
      if (!readRevision) return;
      coverageRecorded = true;
      const { selfFenced, ...outcomeParams } = params;
      const canSelfFenceRetry =
        (Boolean(outcomeParams.extractableHash) || segmented)
        && (outcomeParams.outcome === 'covered_populated' || outcomeParams.outcome === 'covered_empty' || outcomeParams.outcome === 'partial_truncated');
      const res = await recordFactsCoverageOutcome(engine, {
        ...outcomeParams,
        keepLeaseOnRevisionChange: canSelfFenceRetry,
      }).catch(err => {
        coverageRecorded = false;
        if (!isMissingDerivedCoverageSchemaError(err)) throw err;
        return null;
      });
      if (!res || res.applied) return;
      if (res.reason === 'revision_changed' && canSelfFenceRetry) {
        let live = null;
        try {
          live = await engine.readPageSnapshot(slug, { sourceId });
        } catch (err) { // silent-read-ok: self-fence CAS recheck; failure leaves coverage pending for reconcile
          rethrowCapabilityRefusal(err);
          live = null;
        }
        let safeSelfFence = false;
        if (live && Number(live.page.id) === outcomeParams.pageId && live.revision !== outcomeParams.readRevision) {
          if (!segmented) {
            safeSelfFence = !isSegmentedPage(live.page)
              && computeExtractableContentHash(live.page.compiled_truth) === outcomeParams.extractableHash;
          } else if (isSegmentedPage(live.page)) {
            if (initialBodyGeneration !== null && live.bodyGeneration === initialBodyGeneration) {
              safeSelfFence = true;
            } else if (outcomeParams.attemptId) {
              const { readDerivedCoverageRowSql } = await import('../../engine-sql/derived-coverage.ts');
              const cov = await readDerivedCoverageRowSql(engine, outcomeParams.pageId, 'facts_backstop')
                .catch(err => (isMissingDerivedCoverageSchemaError(err) ? null : Promise.reject(err)));
              if (cov?.in_flight_attempt_id === outcomeParams.attemptId) {
                const wp = cov.write_policy;
                safeSelfFence = (wp?.authority_revision ?? wp?.pending_revision) === live.revision
                  && (wp?.authority_body_generation == null || wp.authority_body_generation === live.bodyGeneration);
              }
            }
          }
        }
        if (safeSelfFence && live) {
          await recordFactsCoverageOutcome(engine, {
            ...outcomeParams,
            readRevision: live.revision,
            keepLeaseOnRevisionChange: false,
          }).catch(err => {
            coverageRecorded = false;
            if (!isMissingDerivedCoverageSchemaError(err)) throw err;
          });
          return;
        }
        if (outcomeParams.attemptId) {
          await releaseFactsLease(engine, outcomeParams.pageId, outcomeParams.attemptId).catch(err => {
            if (!isMissingDerivedCoverageSchemaError(err)) throw err;
          });
        }
      }
    };

    try {
      await assertLegacySourceWriter(engine, sourceId, refuse);
      const result = await runFactsBackstop(
        {
          slug: page.slug,
          type: page.type,
          compiled_truth: segmented ? await truthLead(engine, pageId, FACTS_ABSORB_LEAD_CHARS) : page.compiled_truth,
          frontmatter: (page.frontmatter ?? {}) as Record<string, unknown>,
          ...(segmented ? { segmentedPageId: pageId } : {}),
        },
        {
          engine, config: await loadConfigWithEngine(engine, loadConfig() ?? { engine: engine.kind }) ?? { engine: engine.kind },
          sourceId,
          sessionId: typeof job.data.sessionId === 'string' ? job.data.sessionId : null,
          ...(job.data.sessionId === connectorFactsSession(sourceId, page.slug) && typeof job.data.persistence_request_id !== 'string' ? { sourceSlug: page.slug } : {}),
          persistenceRequestId: typeof job.data.persistence_request_id === 'string' ? job.data.persistence_request_id : undefined,
          source,
          mode: 'inline',
          ...(job.data.remote_write === true ? { remote: true } : {}),
          notabilityFilter,
          visibility,
          ...(typeof job.data.model === 'string' && job.data.model ? { model: job.data.model } : {}),
          abortSignal: job.signal,
          deadlineAtMs: job.deadlineAtMs,
          readRevision: readRevision || undefined,
          attemptId,
          policyHash,
          strictCoverage: attemptId !== null,
          onBeforeLlmDispatch: async (managed) => {
            if (managed) await deferWhileCheckoutRefreshes(engine, job, slug, sourceId);
            if (attemptId) {
              const ok = llmDispatched
                ? await renewFactsLease(engine, pageId, attemptId, DEFAULT_IN_FLIGHT_LEASE_MS, { readRevision, policyHash })
                : await markFactsDispatched(engine, pageId, attemptId, { readRevision, policyHash });
              if (!ok) {
                await releaseFactsLease(engine, pageId, attemptId).catch(() => undefined);
                throw new JobDeferredError('lease_lost', `lost facts-absorb lease before dispatch for ${slug}`, 15_000);
              }
            }
            llmDispatched = true;
          },
        },
      ).catch(refuse);

      if (job.signal?.aborted) {
        if (llmDispatched) {
          const retryDelayMs = Math.min(3_600_000, 60_000 * Math.pow(2, Math.min(priorConsecutiveFailures, 6)));
          await recordCoverageSafe({
            pageId, attemptId, readRevision, policyHash, outcome: 'failed',
            errorCode: postDispatchAbortCode(claimedRow, ownWorkerShutdown(job)), retryDelayMs, budgetDelta: 1, preserveDispatchedAt: true,
          });
        } else {
          await recordCoverageSafe({ pageId, attemptId, readRevision, policyHash, outcome: 'deferred', errorCode: 'aborted', retryDelayMs: 5_000 });
        }
        throw job.signal.reason instanceof Error ? job.signal.reason : new Error('facts-absorb aborted');
      }

      if (factsAbsorbUnavailable(result)) {
        const { classifyUnavailable } = await import('../../facts/backstop.ts');
        const jobModel = typeof job.data.model === 'string' && job.data.model ? job.data.model : undefined;
        if (factsAbsorbShouldRetry(result, await classifyUnavailable(jobModel))) {
          await recordCoverageSafe({
            pageId, attemptId, readRevision, policyHash, outcome: 'failed', errorCode: 'chat_unavailable',
            retryDelayMs: 60_000, budgetDelta: 1,
          });
          const { FactsExtractionError } = await import('../../facts/extract.ts');
          throw new FactsExtractionError('chat_unavailable', jobModel);
        }
        await recordCoverageSafe({
          pageId, attemptId, readRevision, policyHash, outcome: 'deferred', errorCode: 'no_key',
          retryDelayMs: FACTS_ABSORB_KEYLESS_RETRY_MS,
        });
        throw new JobDeferredError('no_key', `no chat provider key; ${slug} waits for one (set OPENAI_API_KEY or ANTHROPIC_API_KEY)`, FACTS_ABSORB_KEYLESS_RETRY_MS);
      }

      if (result.mode === 'inline') {
        extractionCompleted = true;
        const classified = classifyFactsExtractionOutcome(result);
        if (classified.action === 'already_settled') {
          coverageRecorded = true;
        } else if (classified.action === 'defer') {
          await recordCoverageSafe({
            pageId, attemptId, readRevision, policyHash,
            outcome: 'deferred', errorCode: classified.errorCode, retryDelayMs: classified.retryDelayMs,
          });
          throw new JobDeferredError(classified.errorCode, `facts-absorb deferred (${classified.errorCode}) for ${slug}`, classified.retryDelayMs);
        } else {
          await recordCoverageSafe({
            pageId, attemptId, readRevision, outcome: classified.outcome,
            extractableHash, policyHash,
            selfFenced: result.entity_slugs?.includes(slug) === true,
            ...(classified.errorCode ? { errorCode: classified.errorCode } : {}),
            ...(classified.budgetDelta !== undefined ? { budgetDelta: classified.budgetDelta } : {}),
            ...(classified.retryDelayMs !== undefined ? { retryDelayMs: classified.retryDelayMs } : {}),
          });
        }
      }
      return result;
    } catch (err) {
      rethrowCapabilityRefusal(err);
      if (!coverageRecorded) {
        await recordFactsAbsorbCatchCoverage(recordCoverageSafe, {
          err, pageId, attemptId, readRevision, policyHash, llmDispatched, extractionCompleted,
          aborted: job.signal?.aborted === true, postDispatchAbortCode: postDispatchAbortCode(claimedRow, job.signal?.aborted === true && ownWorkerShutdown(job)),
          priorConsecutiveFailures,
        });
      }
      throw err;
    } finally {
      if (leaseTimer) clearInterval(leaseTimer);
    }
  };
  return job => withAIAttribution({ effect: 'facts-absorb', job_id: job.id, job_name: job.name,
    ...(typeof job.data.persistence_request_id === 'string' ? { request_id: job.data.persistence_request_id } : {}) },
    // `remote_write` only ever narrows; a job without it runs as it always did.
    () => withShutdownGrace(job, opts.shutdownGraceMs ?? FACTS_SHUTDOWN_GRACE_MS,
      live => job.data.remote_write === true ? withRemoteCaller(true, () => handle(live)) : handle(live)));
}
