/**
 * `facts-absorb` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import { withAIAttribution } from '../../ai/invocation-guard.ts';
import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';
import { loadConfig, loadConfigWithEngine } from '../../config.ts';
import type { FactsBackstopResult } from '../../facts/backstop.ts';
import { JobDeferredError, JobRefusedError, UnrecoverableError } from '../errors.ts';
import { attemptsStartedForJob } from '../job-context.ts';
import { jobRefusal } from '../refusal.ts';
import { ERROR_CATALOGUE } from '../../error-catalogue.ts';
import { readManagedMode } from '../../persistence/managed-mode.ts';
import { withRemoteCaller } from '../../remote-caller.ts';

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

export function makeFactsAbsorbHandler(engine: BrainEngine): MinionHandler {
  const handle: MinionHandler = async (job) => {
    const slug = typeof job.data.slug === 'string' ? job.data.slug : '';
    if (!slug) throw new Error('facts-absorb job requires data.slug');
    const sourceId = typeof job.data.sourceId === 'string' ? job.data.sourceId : 'default';
    const { readFactsBackstopJobPage } = await import('../../persistence/effect-facts.ts');
    const input = await readFactsBackstopJobPage(engine, job.data);
    if ('skipped' in input) return { skipped: input.skipped, slug, sourceId };
    const page = input.page;
    const refuse = async (err: unknown): Promise<never> => {
      const { writeFactsAbsorbFailure, writeRefusalCode, DETERMINISTIC_WRITE_REFUSALS } = await import('../../facts/absorb-log.ts');
      const { isPreExtractionWriterBusy } = await import('../../persistence/facts-maintenance.ts');
      if (!job.signal?.aborted && isPreExtractionWriterBusy(err)) {
        const started = attemptsStartedForJob(job) ?? (job.attempts_made + 1);
        const priorDeferrals = Math.max(0, started - job.attempts_made - 1);
        // Log initial deferral and power-of-two milestones to avoid ingest_log write amplification
        // under sustained contention; stale >1h waits are observed directly on minion_jobs.
        if (priorDeferrals === 0 || (priorDeferrals & (priorDeferrals - 1)) === 0) {
          await writeFactsAbsorbFailure(engine, slug, err, sourceId);
        }
        throw new JobDeferredError('writer_lock_unavailable', err.message, writerBusyDeferDelayMs(priorDeferrals), { cause: err });
      }
      await writeFactsAbsorbFailure(engine, slug, err, sourceId);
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
      // #5362: a deterministic write refusal goes straight to dead; retrying re-runs inference before the same refusal.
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
    };
    // #5362: before activation the legacy fence writer refuses every file in a claimed
    // worktree, so check the source root before any inference is paid for.
    if (!await readManagedMode(engine)) {
      const [source] = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', [sourceId]);
      if (source?.local_path) {
        const { assertLegacyFilesystemWriter } = await import('../../persistence/filesystem-guard.ts');
        await assertLegacyFilesystemWriter(engine, source.local_path).catch(refuse);
      }
    }
    const { runFactsBackstop, coerceNotabilityFilter } = await import('../../facts/backstop.ts');
    const KNOWN_SOURCES = ['sync:import', 'mcp:put_page', 'mcp:extract_facts', 'file_upload', 'code_import', 'hook:writeback'] as const;
    const source = (KNOWN_SOURCES as readonly string[]).includes(job.data.source as string)
      ? (job.data.source as typeof KNOWN_SOURCES[number])
      : 'mcp:put_page';
    // A segmented page is never materialized: eligibility reads its lead, the extraction plan its segments.
    const { isSegmentedPage } = await import('../../page-body/page-shape.ts');
    const segmented = isSegmentedPage(page);
    const { truthLead } = await import('../../page-body/segment-blocks.ts');
    const result = await runFactsBackstop(
      {
        slug: page.slug,
        type: page.type,
        compiled_truth: segmented ? await truthLead(engine, Number(page.id), FACTS_ABSORB_LEAD_CHARS) : page.compiled_truth,
        frontmatter: (page.frontmatter ?? {}) as Record<string, unknown>,
        ...(segmented ? { segmentedPageId: Number(page.id) } : {}),
      },
      {
        engine, config: await loadConfigWithEngine(engine, loadConfig() ?? { engine: engine.kind }) ?? { engine: engine.kind },
        sourceId,
        sessionId: typeof job.data.sessionId === 'string' ? job.data.sessionId : null,
        persistenceRequestId: typeof job.data.persistence_request_id === 'string' ? job.data.persistence_request_id : undefined,
        source,
        mode: 'inline',
        notabilityFilter: coerceNotabilityFilter(job.data.notabilityFilter),
        // Omitted visibility resolves the brain default in the backstop (fail-closed to private); a malformed or null value fails closed to private.
        ...(job.data.visibility === undefined ? {} : { visibility: job.data.visibility === 'world' ? 'world' as const : 'private' as const }),
        ...(typeof job.data.model === 'string' && job.data.model ? { model: job.data.model } : {}),
        abortSignal: job.signal,
        deadlineAtMs: job.deadlineAtMs,
      },
    ).catch(refuse);
    // An aborted run returns empty counts; completing it would consume the page's extraction.
    if (job.signal.aborted) throw job.signal.reason instanceof Error ? job.signal.reason : new Error('facts-absorb aborted');
    // Execution-time chat_unavailable in a KEYED worker is config drift —
    // throw (typed) so minion retry/backoff parks it as a VISIBLE, re-runnable
    // failure instead of consuming the job and silently losing the facts. A
    // KEYLESS worker defers the job without counting an attempt, so the page
    // is extracted once a key exists. The conversion lives HERE, not in the
    // shared pipeline — the same pipeline serves the extract_facts op, which
    // must return its keyless envelope instead of throwing. The
    // classification runs in the WORKER process (the submitting hook
    // subprocess may have a deliberately neutered env).
    if (factsAbsorbUnavailable(result)) {
      const { classifyUnavailable } = await import('../../facts/backstop.ts');
      const jobModel = typeof job.data.model === 'string' && job.data.model ? job.data.model : undefined;
      if (factsAbsorbShouldRetry(result, await classifyUnavailable(jobModel))) {
        const { FactsExtractionError } = await import('../../facts/extract.ts');
        throw new FactsExtractionError('chat_unavailable', jobModel);
      }
      throw new JobDeferredError('no_key', `no chat provider key; ${slug} waits for one (set OPENAI_API_KEY or ANTHROPIC_API_KEY)`, FACTS_ABSORB_KEYLESS_RETRY_MS);
    }
    return result;
  };
  return job => withAIAttribution({ effect: 'facts-absorb', job_id: job.id, job_name: job.name,
    ...(typeof job.data.persistence_request_id === 'string' ? { request_id: job.data.persistence_request_id } : {}) },
    // A job a remote write queued (effect-facts.ts) runs as a remote caller, so a Rust engine client of another process
    // sends none of its writes to the owner. `remote_write` only ever narrows; a job without it runs as it always did.
    () => job.data.remote_write === true ? withRemoteCaller(true, () => handle(job)) : handle(job));
}
