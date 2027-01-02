/**
 * v0.31.2 — runFactsBackstop: shared facts pipeline used by every brain
 * write surface that wants real-time hot memory extraction.
 *
 * Encapsulates the v0.31 smart pipeline:
 *
 *   extract (extractFactsFromTurn — sanitize + LLM + parser fixed in B1)
 *     ↓
 *   resolve (resolveEntitySlug — canonicalize free-form entity refs)
 *     ↓
 *   dedup   (findCandidateDuplicates + cosineSimilarity @ 0.95)
 *     ↓
 *   insert  (engine.insertFact with supersede support)
 *
 * Replaces five divergent implementations (put_page hook, extract_facts
 * MCP op, sync.ts post-import block, file_upload, code_import) with one
 * choke point. Eligibility runs through `isFactsBackstopEligible` from
 * src/core/facts/eligibility.ts; kill-switch via `isFactsExtractionEnabled`.
 *
 * Two execution modes (D8 from /plan-eng-review):
 *
 *   - 'queue' (default): fire-and-forget via `getFactsQueue().enqueue`.
 *     Caller's await is ~zero (just the enqueue + microtask schedule).
 *     Used by sync, put_page, file_upload, code_import. Sync stays fast
 *     even on a 50-page batch.
 *
 *   - 'inline': await the full pipeline; return real {inserted, duplicate,
 *     superseded, fact_ids} counts. Used by the explicit extract_facts
 *     MCP op so tool-call responses carry truthful numbers.
 *
 * Notability filter (D4): per-caller policy via FactsBackstopCtx.notabilityFilter.
 * Sync passes 'high-only' (HIGH lands now, MEDIUM waits for the dream
 * cycle, LOW dropped at LLM layer). Other surfaces default to 'all'.
 *
 * Failure modes route to ingest_log (D5) via writeFactsAbsorbLog (lands
 * in PR1 commit 13). For PR1 commit 6 the absorb writer is a placeholder;
 * commit 13 wires it.
 */

import { EXCLUDE_PATTERNS_UNREADABLE } from '../cycle/exclude-patterns.ts';
import { observationDateFrom, resolveObservationDate, type ObservationDate } from '../ai/date-grounding.ts';
import { sameStatementText } from '../facts-fence.ts';
import { factEventTime } from './event-time.ts';
import type { BrainEngine, FactAttribution, FactInsertStatus, NewFact } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { withSpeakerNote } from './speaker-context.ts';
import type { ResolutionSource } from '../entities/resolve.ts';
import { isFactsBackstopEligible } from './eligibility.ts';
import type { PageType } from '../types.ts';
import type { OperationContext } from '../ops/contract.ts';
import type { WriteReceipt } from '../persistence/types.ts';
import type { ManagedFactsRefusal, ManagedFactsSession } from '../persistence/facts-maintenance.ts';
import { refusedFence, type RefusedFence } from '../fence-repair/refusal.ts';
import type { ExtractedFact } from './extract.ts';
import type { GBrainConfig } from '../config.ts';
import { isAvailable } from '../ai/gateway.ts';
import { withAIInvocationGuard } from '../ai/invocation-guard.ts';
import { decideSingleFact } from './single-prepare.ts';
import { cosineVerdict, dedupCapturedFacts, isCaptureLane, readingFrom, withCaptureDrops, wouldDedupSamePage } from './capture-dedup.ts';
import { warnSamePageShadow } from './same-page-shadow.ts';
import { readDedupVetoMode, type DedupVetoMode } from './idf-veto.ts';
import { readSupersessionThreshold } from './supersession-threshold.ts';
import { confirmRepeatedFacts } from '../persistence/confirm-facts.ts';
import { assertAmbientCaptureAdmissible, type FactsBackstopSource } from './capture-sources.ts';
import { appendContextNote, type InferredVia } from './subject-infer.ts';
import { inferenceNote, inferMissingSubjects } from './subject-infer-write.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { recordRestatement } from './derivation-inputs.ts';
import type { FactNotabilityFilter } from './notability-filter.ts';
import { intentContentOrigin } from '../trust/channel.ts';
import { readTaintInputs, derivedWriteTrust, recordTaintEdges } from '../trust/taint.ts';
import { applyGateDecision, derivedGateConfig, derivedGateInput, emptyGateTally, mergeGateTally, type GateTally } from '../trust/derived-gate.ts';
import { decideFactWrite } from '../write-gate-store.ts';
import { commitExtractionPlan, planExtraction, readPageWatermark, type InputTruncated } from '../extraction-watermark.ts';
import { offRulePage } from '../rules/admission.ts';
import { normalizeSlug } from '../utils.ts';

// The notability-filter vocabulary lives in notability-filter.ts; re-exported for existing importers.
export { NOTABILITY_FILTERS, coerceNotabilityFilter, type FactNotabilityFilter } from './notability-filter.ts';

/**
 * Context cell for a fact whose entity came from the bare-name
 * `prefix_expansion` branch of `resolveEntitySlugWithSource`: the sole
 * `<dir>/<token>-*` page was chosen by cardinality, not identity. The fact is
 * still written (most such hits are right); the note keeps the uncertainty
 * visible instead of reading like a confirmed fact.
 */
function annotateUnverifiedResolution(
  context: string | null,
  resolutionSource: ResolutionSource | null,
  inferred?: InferredVia,
): string | null {
  // #5836: a write-time inferred subject says so, in the DB row and the fence cell alike.
  if (inferred) return appendContextNote(context, inferenceNote(inferred));
  if (resolutionSource !== 'prefix_expansion') return context;
  return appendContextNote(context, 'entity matched by bare name only (prefix expansion) — unverified, please confirm');
}

/** #8064: a claim from an agent session's user side is the agent's ('other'); the assistant's own stays. The speaker note rides the context (withSpeakerNote). */
export function asAgentSpoken<F extends { attributed_to?: FactAttribution | null }>(f: F): F {
  return f.attributed_to === 'assistant' ? f : { ...f, attributed_to: 'other' };
}

/** #10848: a page body has no captured-session speaker turns, so a model-guessed 'user' is not owner-spoken; keep 'assistant'/'other' and store null instead. */
function asDocumentSpoken<F extends { attributed_to?: FactAttribution | null }>(f: F): F {
  return f.attributed_to === 'user' ? { ...f, attributed_to: null } : f;
}

function normalizeBackstopAttribution<F extends { attributed_to?: FactAttribution | null }>(
  facts: F[],
  ctx: Pick<FactsBackstopCtx, 'speaker'>,
  pageSlug: string | undefined,
): F[] {
  if (ctx.speaker) return facts.map(f => asAgentSpoken(f));
  if (pageSlug) return facts.map(f => asDocumentSpoken(f));
  return facts;
}

export interface FactsBackstopCtx {
  engine: BrainEngine;
  config?: GBrainConfig;
  operationContext?: OperationContext;
  persistenceRequestId?: string;
  requestId?: string;
  requestIntent?: Record<string, unknown>;
  /** Brain source identifier; default 'default'. */
  sourceId: string;
  /** source_session for provenance; null if absent. */
  sessionId: string | null;
  /**
   * Provenance source string written into facts.source. Stable values:
   *   - 'sync:import'        — git sync post-import hook
   *   - 'mcp:put_page'       — MCP put_page backstop
   *   - 'mcp:extract_facts'  — explicit MCP op (inline mode)
   *   - 'file_upload'        — file_upload import path
   *   - 'code_import'        — code import path
   *   - 'hook:compact'       — compaction-boundary checkpoint harvest (cathedral 5)
   *   - 'hook:writeback'     — ambient-writeback Stop-hook backstop (WP4)
   *   - 'sweep:corpus'       — the sweep's session-corpus pass
   * The last three are capture lanes (capture-dedup.ts, #5888); the list is
   * FACTS_BACKSTOP_SOURCES (capture-sources.ts).
   */
  source: FactsBackstopSource;
  /** Execution mode — D8. Default 'queue' (fire-and-forget). */
  mode?: 'queue' | 'inline';
  /**
   * #13122: queue mode submits a durable facts-absorb job in every process, not only a one-shot CLI. For work its caller
   * has already acknowledged (a sync whose bookmark advanced, a connector whose cursor moved): nothing else owes it
   * again, and the in-process queue loses it when a long-lived process (serve, autopilot) stops mid-call.
   */
  durable?: boolean;
  /** Notability filter — D4. Default 'all'; sync uses 'high-only'; the
   * ambient-writeback lane uses 'medium-and-up' in salient mode; page-write
   * jobs carry `facts.page_write_notability_filter` (notability-filter.ts). */
  notabilityFilter?: FactNotabilityFilter;
  /** Abort signal for shutdown propagation. */
  abortSignal?: AbortSignal;
  /**
   * #6778: the durable job's deadline (MinionJobContext.deadlineAtMs). A managed
   * facts publish waits for its accepted write up to the job-bounded
   * MaintenanceWriteWait (persistence/maintenance-wait.ts); without a job the
   * wait is the 30 s base.
   */
  deadlineAtMs?: number | null;
  /** Mirrors OperationContext.remote for trust-aware logging paths. */
  remote?: boolean;
  /** Optional entity hints (extract_facts MCP op forwards these). */
  entityHints?: string[];
  /**
   * #8064: the captured session's user turns were written by this agent
   * (its speaker sidecar), not the owner. Its claims are saved as 'other'
   * with a speaker note, never as the user's.
   */
  speaker?: { principal: string };
  /** Optional visibility tier (default 'private'). extract_facts forwards `world` when caller asks. */
  visibility?: 'private' | 'world';
  /** Override the chat model (extract_facts forwards user's model param when set). */
  model?: string;
  /**
   * #4206: caller-supplied event time. Fallback ONLY — a valid_from the
   * extractor derives from the turn itself wins; absent both, now(). Lets
   * historical imports (old transcripts) avoid import-time stamping.
   */
  validFrom?: Date;
  /**
   * #4206: slug of the page/transcript the turn came from (e.g.
   * 'meetings/2026-04-03'). Written to facts.context so the recall /
   * context_pack / delta projections surface the provenance.
   */
  sourceSlug?: string;
  /**
   * #5888: when the source turn happened, for the capture-lane dedup window
   * (default: now). #6159: also the facts' event time after validFrom (see
   * factEventTime); unlike validFrom it is not part of the managed batch key.
   */
  turnAt?: Date;
  /**
   * #6048: with no request id (the batch is keyed by its input), re-admit the
   * retained facts of entity requests the canonical file check refused once
   * their pages pass it again (persistence/facts-maintenance.ts).
   */
  reAdmitFileRefusals?: boolean;
  /** Invoked immediately before calling the external LLM extractor (Cut C dispatch stamp). */
  onBeforeLlmDispatch?: (managed: boolean) => Promise<void>;
  /** Snapshot revision read by the caller (used for CAS-fenced empty-tail no-op advancement). */
  readRevision?: string;
  /** Durable coverage attempt lease id held by the caller, if any. */
  attemptId?: string | null;
  /** Policy hash bound to the active durable coverage attempt, if any. */
  policyHash?: string | null;
  /** When true, fail closed on extraction watermark/coverage DB write errors instead of swallowing. */
  strictCoverage?: boolean;
}

/** Discriminated return shape based on FactsBackstopCtx.mode. */
export type FactsBackstopResult =
  | {
      mode: 'queue';
      enqueued: boolean;
      queueDepth: number;
      skipped?: 'extraction_disabled' | 'extraction_unavailable' | 'queue_overflow' | 'queue_shutdown' | 'body_unchanged' | 'held' | 'superseded' | `eligibility_failed:${string}`;
    }
  | {
      mode: 'inline';
      inserted: number;
      duplicate: number;
      superseded: number;
      fact_ids: number[];
      entity_slugs?: string[];
      write_requests?: WriteReceipt[];
      skipped?: 'extraction_disabled' | 'extraction_unavailable' | `eligibility_failed:${string}`;
      /** Set when the LLM extraction step failed non-transport-fatally (see runPipelineWithBody). */
      skipped_reason?: import('./extract.ts').ExtractFailureReason;
      /** #5575 B3: rows the write gate flagged, held or rejected (unmanaged path). */
      write_gate?: GateTally;
      /** Entity groups held because the page's facts fence does not parse cleanly (nothing written). */
      fence_refused?: number;
      /** #6333 shadow (never a drop): facts the same-page rewording rule would have treated as duplicates. */
      would_dedup_same_page?: number;
      /** sb2-02 (GST-5459): near-duplicate cosine drops vetoed (under 'on') or observed (under 'shadow') by the dedup safety guard. */
      dedup_vetoed?: number;
      /** #6506: candidates skipped because the exact claim was forgotten in this source and visibility. */
      withdrawn_skipped?: number;
      /** GBRA-130 A-36 (managed): entity requests refused for their own page; the other entities' facts committed. */
      refused?: ManagedFactsRefusal[];
      /** Large pages A7: the extractor read only part of the page (also stored in page_extraction_state). */
      input_truncated?: InputTruncated;
      /** Segmented extraction stopped partway (e.g. cap_reached, purge_sweep_pending). */
      segmented_stop?: 'cap_reached' | 'purge_sweep_pending' | 'interrupted' | 'skipped';
      /** True when empty-tail watermark fast path already settled durable coverage. */
      noop_settled?: boolean;
    };

/** One pipeline run's input: the turn text plus its page provenance and observation date. */
interface PipelineInput {
  turnText: string;
  /** What the extractor reads when it is not `turnText`: the appended tail or a bounded window (extraction-watermark.ts). */
  extractText?: string;
  isDreamGenerated: boolean;
  ref?: string;
  pageSlug?: string;
  /** Frontmatter of `pageSlug` when known from the parsed page input. */
  pageFrontmatter?: Record<string, unknown>;
  /** When the text was written or said; null/undefined = unknown. */
  observationDate?: ObservationDate | null;
}

/** One page or turn pipeline run's counts (runPipelineWithBody). */
interface PipelineResult { inserted: number; duplicate: number; superseded: number; fact_ids: number[]; entity_slugs: string[]; skipped_reason?: import('./extract.ts').ExtractFailureReason; write_gate?: GateTally; fence_refused?: number; would_dedup_same_page?: number; dedup_vetoed?: number; withdrawn_skipped?: number; refused?: ManagedFactsRefusal[]; refused_fences?: RefusedFence[]; refused_gone?: string[]; segmented_stop?: 'cap_reached' | 'purge_sweep_pending' | 'interrupted' | 'skipped'; noop_settled?: boolean }

interface ParsedPageInput {
  slug: string;
  type: PageType;
  /** A segmented page's (`segmentedPageId`) lead: what eligibility reads; the extraction plan reads its segments. */
  compiled_truth: string;
  frontmatter: Record<string, unknown>;
  segmentedPageId?: number;
}

/** k for findCandidateDuplicates — ceiling on candidates considered. */
const DEDUP_CANDIDATE_LIMIT = 5;

/**
 * Once-per-process stderr warning memo. v0.32.2 uses this to surface
 * the thin-client / no-local_path fallback without spamming a warning
 * on every put_page in a long-running brain.
 */
const _warnedKeys = new Set<string>();

/**
 * #5575 I2: the extractor's context is the source page (or the page a turn
 * came from) plus the caller's turn text, so the facts' tier is the page's
 * stored tier capped at agent_written, lowered by the caller's content
 * origin. The facts-absorb job carries the page tier, never its runner's
 * identity. A `sourceSlug` that names no page adds no input.
 */
async function factsDerivation(ctx: FactsBackstopCtx, input: PipelineInput) {
  const inputs = (await readTaintInputs(ctx.engine, [...new Set([input.pageSlug, ctx.sourceSlug, normalizeOriginSourceSlug(ctx.sourceSlug)].filter((s): s is string => !!s))]
    .map(slug => ({ table: 'pages' as const, sourceId: ctx.sourceId, slug }))))
    .filter(i => typeof i.id === 'number' || i.id === `${ctx.sourceId}:${input.pageSlug}`);
  const lowered = intentContentOrigin(ctx.requestIntent);
  const trust = derivedWriteTrust({ channel: input.pageSlug ? 'derive:facts_backstop' : 'derive:extract_facts', inputs,
    lowerTo: lowered ? [lowered] : [], requestId: ctx.persistenceRequestId ?? null });
  return { trust, inputs };
}
function warnOnce(key: string, msg: string): void {
  if (_warnedKeys.has(key)) return;
  _warnedKeys.add(key);
  // eslint-disable-next-line no-console
  console.warn(msg);
}
/** #6333 [UC2] shadow only: name the pair the same-page rewording rule would have deduplicated; the fact is inserted as today. */
/** Test-only: reset the once-per-process warning memo. */
export function __resetBackstopWarningsForTests(): void {
  _warnedKeys.clear();
}

/**
 * ONE sentence for every keyless-extraction surface (backstop note, doctor's
 * facts_extraction_health) — a future provider addition edits it here only.
 */
export const KEYLESS_EXTRACTION_GUIDANCE =
  'memory comes from agent-authored `## Facts` fences and the `remember` verb. ' +
  'One optional key enables automatic extraction (OpenAI or Anthropic).';

const KEYLESS_NOTE =
  `[facts] keyless: automatic fact extraction off — ${KEYLESS_EXTRACTION_GUIDANCE}`;

/**
 * Classify a chat_unavailable extraction failure: an EXPECTED keyless state
 * (calm — one stderr note, no ingest_log row) vs a keyed-but-failing state
 * (visible — absorb-log row + fix hint). Keyless means: the resolved model's
 * provider has no usable key AND no chat-capable provider key exists at all
 * (merged file-plane + process env). Computed from the RESOLVED model, never
 * the engine-blind detectCapabilities() — a servable DB-plane override must
 * never classify as keyless (CX1).
 */
export async function classifyUnavailable(model: string | undefined): Promise<'keyless' | 'keyed'> {
  const { mergedProviderEnv } = await import('../ai/provider-env.ts');
  const { providerKeyReady, PROVIDER_TIER_DEFAULTS } = await import('../model-config.ts');
  let cfg = null;
  try {
    const { loadConfig } = await import('../config.ts');
    cfg = loadConfig();
  } catch {
    // Fail toward RETRY, not calm consumption (loadConfig swallows file
    // errors itself, so this only fires on pathological import failures).
    return 'keyed';
  }
  const merged = mergedProviderEnv(cfg, process.env);
  if (model && providerKeyReady(model, merged)) return 'keyed';
  const anyChatKey = PROVIDER_TIER_DEFAULTS.some((e) => !!merged[e.envKey]);
  if (!anyChatKey) {
    // Before declaring keyless, check for a config file that EXISTS but
    // yielded nothing (EACCES, disk error, corrupt JSON — loadConfig returns
    // null for all of them, indistinguishable from "no config"). That file
    // may hold the only key this worker has; classifying it keyless would
    // calmly consume a job that a retry after repair would have served.
    try {
      const { loadConfigFileOnly, configPath } = await import('../config.ts');
      const { existsSync } = await import('node:fs');
      if (loadConfigFileOnly() === null && existsSync(configPath())) return 'keyed';
    } catch {
      return 'keyed';
    }
  }
  return anyChatKey ? 'keyed' : 'keyless';
}

/**
 * Shared visibility for a non-transport extraction failure: keyless stays a
 * calm one-line note with NO log row (expected state); keyed-but-failing
 * writes one ingest_log row (doctor's facts_extraction_health reads it) plus
 * a once-per-process fix hint.
 */
async function surfaceExtractionFailure(
  engine: BrainEngine,
  ref: string,
  reason: import('./absorb-log.ts').FactsAbsorbReason,
  model: string | undefined,
  sourceId: string,
): Promise<void> {
  if (reason === 'chat_unavailable' && (await classifyUnavailable(model)) === 'keyless') {
    warnOnce('facts-keyless', KEYLESS_NOTE);
    return;
  }
  const { writeFactsAbsorbLog } = await import('./absorb-log.ts');
  await writeFactsAbsorbLog(
    engine,
    ref,
    reason,
    `extraction ${reason}${model ? ` (model=${model})` : ''}`,
    sourceId,
  );
  warnOnce(
    `facts-extract-fail-${reason}`,
    `[facts] extraction ${reason}${model ? ` (model=${model})` : ''}. ` +
    `Fix: set the provider's API key, or \`gbrain config set facts.extraction_model <provider:model>\`.`,
  );
}

/** #13603: why a page write stays away from the facts model; a segmented page is read whole, not only its lead. */
async function exclusionOfPageWrite(ctx: FactsBackstopCtx, parsedPage: ParsedPageInput): Promise<string | null> {
  const { textExclusionReason, pageExclusionReason } = await import('../cycle/exclude-patterns.ts');
  const stored = parsedPage.segmentedPageId === undefined ? null : await ctx.engine.getPage(parsedPage.slug, { sourceId: ctx.sourceId });
  return stored ? pageExclusionReason(ctx.engine, stored) : textExclusionReason(ctx.engine, parsedPage.compiled_truth);
}

/**
 * Run the facts pipeline for one page write. See module docstring for
 * the full lifecycle and mode semantics.
 *
 * Re-throws AbortError; absorbs gateway/parse/queue errors as
 * `skipped: '...'` envelope (operator visibility lands via PR1 commit 13's
 * ingest_log writer).
 */
export async function runFactsBackstop(
  parsedPage: ParsedPageInput,
  ctx: FactsBackstopCtx,
): Promise<FactsBackstopResult> {
  const mode = ctx.mode ?? 'queue';

  // --- Eligibility + kill-switch gates (run before any LLM cost) ---
  const { isFactsExtractionEnabled } = await import('./extract.ts');
  const enabled = await isFactsExtractionEnabled(ctx.engine);
  if (!enabled) {
    return mode === 'queue'
      ? { mode: 'queue', enqueued: false, queueDepth: 0, skipped: 'extraction_disabled' }
      : { mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped: 'extraction_disabled' };
  }

  const eligible = isFactsBackstopEligible(parsedPage.slug, parsedPage);
  if (!eligible.ok) {
    const skipped = `eligibility_failed:${eligible.reason}` as const;
    return mode === 'queue'
      ? { mode: 'queue', enqueued: false, queueDepth: 0, skipped }
      : { mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped };
  }
  const excluded = await exclusionOfPageWrite(ctx, parsedPage);
  // A list nobody can read: the page waits in a durable job until it is repaired (facts-absorb defers it).
  const waits = mode === 'queue' && excluded === EXCLUDE_PATTERNS_UNREADABLE;
  if (excluded !== null && !waits) {
    const skipped = `eligibility_failed:${excluded}` as const;
    return mode === 'queue'
      ? { mode: 'queue', enqueued: false, queueDepth: 0, skipped }
      : { mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped };
  }
  // Facts extracted from a private page stay private, whatever the caller or the brain default says.
  const { tightenToStoredPage } = await import('./visibility.ts');
  if (await tightenToStoredPage(ctx.engine, ctx.sourceId, 'world', parsedPage) === 'private') ctx = { ...ctx, visibility: 'private' };
  const { managedPersistenceEnabled } = await import('../persistence/ownership.ts');
  if (await managedPersistenceEnabled(ctx.engine)) {
    if (mode !== 'inline') {
      const { opError } = await import('../ops/contract.ts');
      throw opError('writer_coordinator_required', 'Managed page backstops must use the durable publication outbox.',
        `On a managed brain the publication outbox queues facts for ${parsedPage.slug ?? 'a page'}; a direct ${mode} backstop is a gbrain bug in its caller. The page write is unaffected. Report it with gbrain --version.`);
    }
    return { mode: 'inline', ...await runPipeline(parsedPage, ctx, ctx.abortSignal) };
  }

  // --- Extraction availability gate (engine-aware, EXECUTION-process only) ---
  // Resolves the ACTUAL extraction model (facts.extraction_model /
  // models.default / tier config / GBRAIN_MODEL / key-aware tier default) and
  // asks the gateway whether it's servable (the same resolution the corpus
  // harvest gates use: extraction-availability.ts). Deliberately NOT
  // detectCapabilities(): that probe is engine-blind and would permanently
  // drop work for installs whose DB-plane override IS servable.
  //
  // CRITICAL placement rule: this gate only fires in the process that will
  // EXECUTE the extraction — the in-process queue lane and the inline lane
  // (which includes the durable facts-absorb handler running in the jobs
  // worker). It must NOT fire before the short-lived-CLI durable submit: the
  // submitting process's env can differ from the worker's (launchers neuter
  // keys in hook subprocesses — the #1249 class — while the worker holds the
  // real key and even re-folds file-plane keys per job), so an enqueue-time
  // skip there would silently drop work a keyed worker could execute.
  // Returns the resolved model on pass (threaded into the pipeline so
  // extraction does NOT re-resolve it — the resolve is up to 3 sequential
  // engine.getConfig round-trips per page write), or null on gate failure.
  const availabilityGate = async (): Promise<string | null> => {
    const { resolveExtractionAvailability } = await import('./extraction-availability.ts');
    const { model: extractionModel, available } = await resolveExtractionAvailability(ctx.engine, ctx.model);
    if (available) return extractionModel;
    await surfaceExtractionFailure(
      ctx.engine, parsedPage.slug, 'chat_unavailable', extractionModel, ctx.sourceId,
    );
    return null;
  };

  // --- Mode dispatch ---
  if (mode === 'queue') {
    // Local patch 2026-06-11: in a one-shot CLI process the in-process queue
    // is doomed — cli.ts's exit drain aborts the in-flight chat after ~1-2s,
    // so every CLI capture logged `pipeline_error: [chat(...)] The operation
    // was aborted.` and extracted nothing. Submit a durable facts-absorb
    // minion job for the long-lived jobs worker instead. Falls through to
    // the in-process queue if durable submission fails (old schema, no
    // minions infra), preserving prior behavior + absorb-log visibility.
    const { isShortLivedCliProcess } = await import('./cli-process-mode.ts');
    const shortLived = isShortLivedCliProcess();
    const { factsJobWillRun, signalFactsJobQueued } = await import('./drain-signal.ts');
    if (shortLived || waits || (ctx.durable && factsJobWillRun(ctx.engine))) {
      try {
        const { MinionQueue } = await import('../minions/queue.ts');
        const { createHash } = await import('node:crypto');
        const minions = new MinionQueue(ctx.engine);
        // [ENG-8] Caller-unset visibility resolves the brain default HERE
        // (not in the long-lived worker) so the durable payload carries the
        // visibility that was in force at write time.
        const { resolveDefaultVisibility } = await import('./visibility.ts');
        const resolvedVis = ctx.visibility ?? (await resolveDefaultVisibility(ctx.engine));
        const pageRow = await ctx.engine.readPageSnapshot(parsedPage.slug, { sourceId: ctx.sourceId });
        let liveBodyForHash = parsedPage.compiled_truth;
        const { computeExtractableContentHash, computeFactsPolicyHash, isMissingDerivedCoverageSchemaError, markFactsPending } = await import('./durable-coverage.ts');
        const { offeredText } = await import('../engine-sql/derived-coverage-state.ts');
        // Without a snapshot (the page was deleted meanwhile) the job still names its text, so it never extracts what replaces it.
        let offered = offeredText({ extractableHash: computeExtractableContentHash(parsedPage.compiled_truth) });
        if (pageRow && !pageRow.page.deleted_at) {
          const { isSegmentedPage } = await import('../page-body/page-shape.ts');
          const seg = isSegmentedPage(pageRow.page);
          const liveCompiledTruth = seg ? null : pageRow.page.compiled_truth;
          // #13122: a sync read this text from the stored page. Whoever stored another since decides whether that one is read.
          if (ctx.durable && liveCompiledTruth !== null && computeExtractableContentHash(liveCompiledTruth) !== computeExtractableContentHash(parsedPage.compiled_truth)) return { mode: 'queue', enqueued: false, queueDepth: 0, skipped: 'superseded' };
          if (liveCompiledTruth !== null) liveBodyForHash = liveCompiledTruth;
          offered = offeredText(liveCompiledTruth === null ? { bodyGeneration: pageRow.bodyGeneration } : { extractableHash: computeExtractableContentHash(liveCompiledTruth) });
          const marked = await markFactsPending(ctx.engine, {
            pageId: Number(pageRow.page.id),
            revision: pageRow.revision,
            compiledTruth: liveCompiledTruth,
            segmented: seg,
            bodyGeneration: seg ? (pageRow.bodyGeneration ?? null) : null,
            policyHash: computeFactsPolicyHash({ notabilityFilter: ctx.notabilityFilter ?? 'all', visibility: resolvedVis, originKind: ctx.source }),
            authorityRequestId: null,
            writePolicy: {
              origin_kind: ctx.source,
              notability_filter: ctx.notabilityFilter ?? 'all',
              visibility: resolvedVis,
              remote_write: ctx.remote === true,
              session_key: ctx.sessionId ?? `put_page:${parsedPage.slug}`,
            },
          }).catch(err => {
            if (!isMissingDerivedCoverageSchemaError(err)) throw err;
            return { noopAdvanced: false, held: false };
          });
          if (marked.noopAdvanced || marked.held) {
            return { mode: 'queue', enqueued: false, queueDepth: 0, skipped: marked.noopAdvanced ? 'body_unchanged' : 'held' };
          }
        }
        const contentHash = createHash('sha256')
          .update(liveBodyForHash)
          .digest('hex')
          .slice(0, 16);
        await minions.add(
          'facts-absorb',
          {
            ...(pageRow ? { page_id: Number(pageRow.page.id), revision: pageRow.revision } : {}),
            slug: parsedPage.slug,
            sourceId: ctx.sourceId,
            source: ctx.source,
            sessionId: ctx.sessionId,
            notabilityFilter: ctx.notabilityFilter ?? 'all',
            visibility: resolvedVis,
            ...(offered ? { offered_text: offered } : {}),
            ...(ctx.model ? { model: ctx.model } : {}),
            ...(ctx.remote === true ? { remote_write: true } : {}),
          },
          {
            queue: 'default',
            // Content-hash key: re-submits after edits, dedups rapid
            // identical writes (idempotent ON CONFLICT returns existing row).
            // #13122: the policy is part of it, so an offer under a new policy is not answered with the old job.
            idempotency_key: ['facts-absorb', ctx.sourceId, parsedPage.slug, contentHash, resolvedVis, ctx.notabilityFilter ?? 'all', ...(ctx.remote === true ? ['remote'] : [])].join(':'),
            // 5 attempts at a 60s exponential base (not the 3×1s default):
            // execution-time chat_unavailable is config drift the operator
            // fixes on a human timescale — 3 attempts in ~seconds would
            // exhaust before any fix lands. On exhaustion the job parks as a
            // VISIBLE failure (`gbrain jobs list --status failed`,
            // re-runnable), never a silent consume.
            max_attempts: 5,
            backoff_delay: 60_000,
          },
        );
        if (!shortLived) signalFactsJobQueued(ctx.engine);
        return { mode: 'queue', enqueued: true, queueDepth: 0 };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnOnce(
          'facts-absorb-job-submit',
          `[facts] durable facts-absorb submit failed (${msg}); falling back to in-process queue`,
        );
      }
    }
    if (waits) return { mode: 'queue', enqueued: false, queueDepth: 0, skipped: `eligibility_failed:${EXCLUDE_PATTERNS_UNREADABLE}` };
    const { resolveDefaultVisibility } = await import('./visibility.ts');
    const { isSegmentedPage } = await import('../page-body/page-shape.ts');
    const {
      computeExtractableContentHash,
      computeExtractableWatermarkSha256,
      computeExtractableWatermarkSha256Variants,
      computeFactsPolicyHash,
      markUnmanagedInProcessFactsPending,
      runInProcessQueuedExtractionWithCoverage,
    } = await import('./durable-coverage.ts');
    const resolvedVisibility = ctx.visibility ?? await resolveDefaultVisibility(ctx.engine);
    const queuePolicyHash = computeFactsPolicyHash({
      notabilityFilter: ctx.notabilityFilter ?? 'all',
      visibility: resolvedVisibility,
      originKind: ctx.source ?? 'sync:import',
    });
    const queuedExtractableHash = parsedPage.segmentedPageId !== undefined
      ? null
      : computeExtractableContentHash(parsedPage.compiled_truth);
    const queuedBodySha256 = parsedPage.segmentedPageId !== undefined
      ? null
      : computeExtractableWatermarkSha256(parsedPage.compiled_truth);
    const queuedBodySha256Candidates = parsedPage.segmentedPageId !== undefined
      ? null
      : computeExtractableWatermarkSha256Variants(parsedPage.compiled_truth);
    const pendingRes = await markUnmanagedInProcessFactsPending(ctx.engine, {
      slug: parsedPage.slug,
      sourceId: ctx.sourceId ?? 'default',
      compiledTruth: parsedPage.compiled_truth,
      source: ctx.source ?? 'sync:import',
      notabilityFilter: ctx.notabilityFilter ?? 'all',
      visibility: resolvedVisibility,
      remote: ctx.remote === true,
      sessionId: ctx.sessionId ?? null,
      policyHash: queuePolicyHash,
      storedText: ctx.durable ? queuedExtractableHash : null,
    });
    if (pendingRes.skipReason) {
      return { mode: 'queue', enqueued: false, queueDepth: 0, skipped: pendingRes.skipReason };
    }
    // In-process queue lane: THIS process executes the extraction — gate here.
    const queueModel = await availabilityGate();
    if (!queueModel) {
      return { mode: 'queue', enqueued: false, queueDepth: 0, skipped: 'extraction_unavailable' };
    }
    ctx = { ...ctx, model: queueModel, visibility: resolvedVisibility, policyHash: queuePolicyHash };
    const { getFactsQueue } = await import('./queue.ts');
    const queue = getFactsQueue();
    const { outsideSourceFilesystem } = await import('../minions/source-filesystem.ts');
    // The extraction outlives the sync that queued it, so it must not inherit that sync's checkout lock.
    const enqueued = outsideSourceFilesystem(() => queue.enqueue(async (signal) => {
      try {
        // It can wait behind other work: the switch, the exclusion list, and who may read the page, are read again when it starts.
        if (!await isFactsExtractionEnabled(ctx.engine) || await exclusionOfPageWrite(ctx, parsedPage) !== null) return;
        await runInProcessQueuedExtractionWithCoverage(ctx.engine, {
          unmanaged: pendingRes.unmanaged,
          slug: parsedPage.slug,
          sourceId: ctx.sourceId ?? 'default',
          queuedExtractableHash,
          queuedBodySha256,
        queuedBodySha256Candidates,
          policyHash: queuePolicyHash,
          signal,
          matchesSnapshot: (snap) => queuedExtractableHash === null
            ? isSegmentedPage(snap.page)
            : (!isSegmentedPage(snap.page) && computeExtractableContentHash(snap.page.compiled_truth) === queuedExtractableHash),
          execute: async (hooks, live) => runPipeline(live ? { ...parsedPage, frontmatter: live.frontmatter ?? {} } : parsedPage, { ...ctx, ...hooks,
            ...(live && await tightenToStoredPage(ctx.engine, ctx.sourceId, 'world', live) === 'private' ? { visibility: 'private' as const } : {}) }, signal),
        });
      } catch (err) {
        const { writeFactsAbsorbFailure } = await import('./absorb-log.ts');
        await writeFactsAbsorbFailure(ctx.engine, parsedPage.slug, err, ctx.sourceId);
      }
    }, ctx.sessionId ?? parsedPage.slug));

    if (enqueued < 0) {
      // -1 means the queue is shutting down OR cap-overflow drop fired.
      // Caller can disambiguate via getCounters() if they care; for now
      // collapse to a single skipped reason and record the absorb event.
      const { writeFactsAbsorbLog } = await import('./absorb-log.ts');
      await writeFactsAbsorbLog(
        ctx.engine,
        parsedPage.slug,
        'queue_overflow',
        `queue capacity hit; enqueue dropped (sessionId=${ctx.sessionId ?? parsedPage.slug})`,
        ctx.sourceId,
      );
      return { mode: 'queue', enqueued: false, queueDepth: 0, skipped: 'queue_overflow' };
    }
    return { mode: 'queue', enqueued: true, queueDepth: enqueued };
  }

  // 'inline' mode: caller awaits the full pipeline. Errors bubble to the
  // caller — extract_facts MCP op surfaces them as op-error responses
  // (the explicit-call contract). Unlike queue mode, we don't absorb-log
  // here because the caller decides whether the failure is interesting
  // enough to record (vs. retry, vs. surface directly to the user).
  // Inline executes in THIS process — gate here (this is also the durable
  // facts-absorb handler's execution-time gate in the jobs worker; the
  // handler converts a keyed skip into a retryable failure).
  const inlineModel = await availabilityGate();
  if (!inlineModel) {
    return { mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped: 'extraction_unavailable' };
  }
  const r = await runPipeline(parsedPage, { ...ctx, model: inlineModel }, ctx.abortSignal);
  return { mode: 'inline', ...r };
}

/**
 * Public pipeline entry-point — extract → resolve → dedup → insert.
 *
 * Used by:
 *   - runFactsBackstop (above) — wraps with eligibility + kill-switch
 *     gates and queue-mode dispatch.
 *   - extract_facts MCP op — calls directly with raw turn_text. The op
 *     is an explicit user request, not a page-write hook, so eligibility
 *     doesn't apply (no slug, no PageType, no frontmatter). Operator-
 *     level visibility filter (private vs world) and kill-switch gating
 *     are the op's responsibility.
 *
 * Inputs come from extractFactsFromTurn — the LLM extractor — but this
 * function itself is shape-agnostic: it takes a `turnText` and the same
 * FactsBackstopCtx used elsewhere. AbortError re-thrown; gateway / parse
 * / DB errors bubble (caller decides whether to absorb).
 */
export async function runFactsPipeline(
  turnText: string,
  ctx: FactsBackstopCtx,
): Promise<{
  inserted: number;
  duplicate: number;
  superseded: number;
  fact_ids: number[];
  /**
   * Cathedral 5 (additive): DISTINCT resolved entity slugs of facts that were
   * INSERTED via the fence-write path this run — i.e. slugs whose entity page
   * is known to exist with the new fact fenced onto it. Duplicates (old
   * provenance), legacy DB-only inserts (no fenceable page), and
   * stub-guard-blocked facts are EXCLUDED — a checkpoint manifest link built
   * from this list is truthful by construction (link candidates only; the
   * harvest re-verifies each via source-scoped getPage before banking).
   */
  entity_slugs: string[];
  /** Set when the LLM extraction step failed non-transport-fatally (see runPipelineWithBody). */
  skipped_reason?: import('./extract.ts').ExtractFailureReason;
  write_requests?: WriteReceipt[];
  /** #5575 B3: rows the write gate flagged, held or rejected (unmanaged path). */
  write_gate?: GateTally;
  /** Entity groups held because the page's facts fence does not parse cleanly (nothing written). */
  fence_refused?: number;
  /** #6333 shadow (never a drop): facts the same-page rewording rule would have treated as duplicates. */
  would_dedup_same_page?: number;
  /** sb2-02 (GST-5459): near-duplicate cosine drops vetoed (under 'on') or observed (under 'shadow') by the dedup safety guard. */
  dedup_vetoed?: number;
  /** #6506: candidates skipped because the exact claim was forgotten in this source and visibility. */
  withdrawn_skipped?: number;
  /** GBRA-130 A-36 (managed): entity requests refused for their own page; the other entities' facts committed. */
  refused?: ManagedFactsRefusal[];
  /** #13277: the pages whose facts fence refused their facts, and the row or line at fault. */
  refused_fences?: RefusedFence[];
  /** #13277 (managed): the refused pages that were deleted since. */
  refused_gone?: string[];
}> {
  return runPipelineWithBody({
    turnText,
    isDreamGenerated: false,
    ref: ctx.sessionId ?? 'inline',
  }, ctx, ctx.abortSignal);
}

/**
 * Internal pipeline: extract → resolve → dedup → insert. Pure work
 * (no eligibility/kill-switch gates — those run upstream in the
 * exported entry point).
 *
 * Returns count envelope for inline-mode callers; queue-mode callers
 * discard the return value (the queue worker only cares that the
 * promise settled).
 */
async function runPipeline(
  parsedPage: ParsedPageInput,
  ctx: FactsBackstopCtx,
  abortSignal?: AbortSignal,
): Promise<PipelineResult & { input_truncated?: InputTruncated }> {
  if (parsedPage.segmentedPageId !== undefined) return runSegmentedPipeline(parsedPage, parsedPage.segmentedPageId, ctx, abortSignal);
  // Large pages A7: past the watermark the extractor reads only the appended
  // tail; without a usable one it reads the head and the receipt says so.
  const { MAX_TURN_TEXT_CHARS } = await import('./extract.ts');
  const { stripProtectedFencesForLlmExtraction } = await import('./durable-coverage.ts');
  const extractableBody = stripProtectedFencesForLlmExtraction(parsedPage.compiled_truth);
  const { pageId, stored, inputTruncated } = await readPageWatermark(ctx.engine, ctx.sourceId, parsedPage.slug, 'facts_backstop');
  const plan = planExtraction(extractableBody, stored, { cap: MAX_TURN_TEXT_CHARS, pipeline: 'facts_backstop', emptyTail: 'skip' });
  if (!plan.text) {
    let noopSettled = false;
    if (pageId !== null && ctx.readRevision) {
      const { advanceFactsRevisionNoop, computeExtractableContentHash, isMissingDerivedCoverageSchemaError } = await import('./durable-coverage.ts');
      noopSettled = await advanceFactsRevisionNoop(ctx.engine, {
        pageId,
        readRevision: ctx.readRevision,
        extractableHash: computeExtractableContentHash(parsedPage.compiled_truth),
        policyHash: ctx.policyHash ?? null,
        attemptId: ctx.attemptId ?? null,
        forceBodyUnchanged: stored !== null,
        wasTruncated: Boolean(inputTruncated),
      }).catch(err => {
        if (ctx.strictCoverage || !isMissingDerivedCoverageSchemaError(err)) throw err;
        return false;
      });
    }
    return { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], entity_slugs: [], ...(noopSettled ? { noop_settled: true } : {}) };
  }
  const result = await runPipelineWithBody(
    {
      turnText: parsedPage.compiled_truth,
      ...(plan.text !== parsedPage.compiled_truth ? { extractText: plan.text } : {}),
      isDreamGenerated: false,  // eligibility check already rejected dream pages
      ref: parsedPage.slug,
      // #4819: page provenance for DB-only rows. The turn-path entry
      // (runFactsPipeline) has no page, so it leaves this unset.
      pageSlug: parsedPage.slug,
      pageFrontmatter: parsedPage.frontmatter,
      observationDate: resolveObservationDate({ slug: parsedPage.slug, frontmatter: parsedPage.frontmatter }),
    },
    ctx,
    abortSignal,
  );
  if (pageId !== null && !result.skipped_reason && !abortSignal?.aborted && !(result.refused?.length) && !(result.fence_refused)) {
    await commitExtractionPlan(ctx.engine, pageId, plan, {
      strict: ctx.strictCoverage,
      attemptId: ctx.attemptId ?? null,
      readRevision: ctx.readRevision ?? null,
      allowSelfFenceRevisionDrift: result.entity_slugs.includes(parsedPage.slug),
    });
  }
  return plan.truncated ? { ...result, input_truncated: plan.truncated } : result;
}

/**
 * A segmented page (wave-b spec 8.2): the windows of its new occurrences only, newest first under the per-page spend
 * cap (backstop-segments.ts), each through the pipeline as its own turn; the window results summed.
 */
async function runSegmentedPipeline(parsedPage: ParsedPageInput, pageId: number, ctx: FactsBackstopCtx, abortSignal?: AbortSignal): Promise<PipelineResult> {
  const observationDate = resolveObservationDate({ slug: parsedPage.slug, frontmatter: parsedPage.frontmatter });
  const { getFactsExtractionModel } = await import('./extract.ts');
  const { runSegmentedBackstop } = await import('./backstop-segments.ts');
  const { results, stop } = await runSegmentedBackstop<PipelineResult>({ engine: ctx.engine, page: { id: pageId, body_storage: 'segmented' },
    model: ctx.model ?? await getFactsExtractionModel(ctx.engine), observation: observationDate ? JSON.stringify(observationDate) : null, signal: abortSignal,
    extract: text => runPipelineWithBody({ turnText: text, isDreamGenerated: false, ref: parsedPage.slug, pageSlug: parsedPage.slug, pageFrontmatter: parsedPage.frontmatter, observationDate }, ctx, abortSignal) });
  const sum = (a?: number, b?: number) => a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const reduced = results.reduce<PipelineResult>((a, b) => ({
    inserted: a.inserted + b.inserted, duplicate: a.duplicate + b.duplicate, superseded: a.superseded + b.superseded,
    fact_ids: [...a.fact_ids, ...b.fact_ids], entity_slugs: [...new Set([...a.entity_slugs, ...b.entity_slugs])],
    skipped_reason: a.skipped_reason ?? b.skipped_reason, write_gate: mergeGateTally(a.write_gate, b.write_gate),
    fence_refused: sum(a.fence_refused, b.fence_refused), would_dedup_same_page: sum(a.would_dedup_same_page, b.would_dedup_same_page), dedup_vetoed: sum(a.dedup_vetoed, b.dedup_vetoed),
    withdrawn_skipped: sum(a.withdrawn_skipped, b.withdrawn_skipped), refused: a.refused || b.refused ? [...a.refused ?? [], ...b.refused ?? []] : undefined,
    refused_fences: a.refused_fences || b.refused_fences ? [...a.refused_fences ?? [], ...b.refused_fences ?? []] : undefined,
    refused_gone: a.refused_gone || b.refused_gone ? [...a.refused_gone ?? [], ...b.refused_gone ?? []] : undefined,
  }), { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], entity_slugs: [] });
  return stop ? { ...reduced, segmented_stop: stop } : reduced;
}

/**
 * Inner pipeline body. Shared between runFactsBackstop (page-shape entry)
 * and runFactsPipeline (raw turn-text entry). Eligibility + kill-switch
 * are upstream of this; we just extract → resolve → dedup → write fence
 * → stamp DB.
 *
 * v0.32.2 (Codex R2-#2): markdown-first rewrite. Both this function's
 * callers route through here, so making the write path fence-first here
 * makes BOTH runFactsBackstop AND runFactsPipeline canonical without
 * changing either entry-point signature.
 *
 * Pipeline:
 *   1. extract (extractFactsFromTurn — sanitize + LLM + parser)
 *   2. resolve (resolveEntitySlugWithSource — canonicalize free-form entity
 *      refs, provenance-tagged for the #4108 stub guard)
 *   3. dedup   (findCandidateDuplicates + cosineSimilarity @ 0.95)
 *   4. write   (writeFactsToFence → markdown atomic write + engine.insertFacts)
 *
 * Step 4 falls through to legacy single-row engine.insertFact when the
 * brain has no sources.local_path configured (thin-client install). A
 * once-per-process stderr warning names the missing config so operators
 * see the degraded mode at boot.
 *
 * Facts with no resolved entity_slug structurally can't be fenced (no
 * entity page to fence them on), so they take the same legacy DB-only
 * fallback regardless of local_path.
 */
async function runPipelineWithBody(
  input: PipelineInput,
  ctx: FactsBackstopCtx,
  abortSignal?: AbortSignal,
): Promise<PipelineResult> {
  // #4210: outside a withBudgetTracker scope (extract_facts op, sweep,
  // put_page backstop, checkpoint harvest, file/code import) the gateway's
  // chat/embed calls were budget no-ops — real spend, zero audit rows.
  // Install a record-only fallback tracker labeled by the entry point so
  // every pipeline invocation is visible to accounting. Uncapped, so it can
  // never throw BudgetExhausted (cost/runtime gates need a cap); the
  // pipeline's failure surface is unchanged. An ambient tracker (cycle
  // phases, transcripts ingest) wins — no double scope, labels preserved.
  // Observation time (date-grounding.ts): a dated page's facts default to the
  // page's own date, never the sync/run time. Precedence stays extractor-stated
  // event date > caller validFrom > observation date > now (resolveValidFrom).
  if (!ctx.validFrom && input.observationDate) ctx = { ...ctx, validFrom: new Date(`${input.observationDate.date}T00:00:00.000Z`) };
  const { getCurrentBudgetTracker, withBudgetTracker } = await import('../ai/gateway.ts');
  if (!getCurrentBudgetTracker()) {
    const { createBudgetTracker } = await import('../budget/budget-tracker.ts');
    const fallback = await createBudgetTracker(ctx.engine, { label: `facts:${ctx.source}` });
    return withBudgetTracker(fallback, () => runPipelineBodyInner(input, ctx, abortSignal));
  }
  return runPipelineBodyInner(input, ctx, abortSignal);
}

/** The unmanaged pipeline's running counters; `withdrawn_skipped` rides along only once a forgotten claim was skipped. */
interface PipelineCounts { inserted: number; duplicate: number; superseded: number; fact_ids: number[]; withdrawn_skipped?: number }

/** #6506: the unmanaged pipeline counts a skipped forgotten claim the way the managed publisher does (B-10 kept it silent). */
function countWithdrawnSkip(counts: PipelineCounts): void {
  counts.withdrawn_skipped = (counts.withdrawn_skipped ?? 0) + 1;
}

/**
 * #5575 B3: the unmanaged pipeline's gated writers. Every row passes the write
 * gate at the extraction's declared tier (ENG-18); the extractor rewrites
 * strict injection hits to [redacted], so such a row is also gated on the
 * source text. `counts` accumulates the run's insert counters.
 */
async function derivedFactWriter(ctx: FactsBackstopCtx, input: PipelineInput, derivation: Awaited<ReturnType<typeof factsDerivation>>,
  counts: { inserted: number; duplicate: number; superseded: number; fact_ids: number[] },
  originalDedup: OriginalDedupContext) {
  const gateCfg = await derivedGateConfig(ctx.engine);
  const gateInput = derivedGateInput(derivation.trust, ctx.persistenceRequestId);
  const write_gate = emptyGateTally();
  const decideFact = (row: { fact: string; context?: string | null; source?: string | null }, slug: string | null, payload: Record<string, unknown>) =>
    decideFactWrite({ ...row, source_text: row.fact.includes('[redacted]') ? (input.extractText ?? input.turnText) : null },
      { sourceId: ctx.sourceId, slug, payload: { ...payload, embedding: null }, input: gateInput, cfg: gateCfg });
  /** A DB-only insert: one attributed transaction at the derived tier, gated, with input edges for a new row. */
  const insertDerivedFact = (newFact: NewFact, originalSubject?: string | null) => maintenanceTransaction(ctx.engine, tx =>
    applyGateDecision(tx, decideFact(newFact, newFact.entity_slug ?? null, { ...newFact }), { table: 'facts', sourceId: ctx.sourceId }, async () => {
      await tx.lockSourceShared(ctx.sourceId);
      const { isBoundFactWithdrawn } = await import('./withdrawal.ts');
      if (await isBoundFactWithdrawn(tx, ctx.sourceId, null, newFact.fact, newFact.entity_slug ?? null, originalSubject)) { countWithdrawnSkip(counts); return null; }
      const origDup = await findBackstopOriginalDuplicate(tx, ctx.sourceId, newFact, newFact.entity_slug ?? null, originalSubject ?? null, newFact.visibility ?? 'private', newFact.source ?? ctx.source, originalDedup);
      if (origDup !== null) { counts.duplicate += 1; counts.fact_ids.push(origDup); return null; }
      const result = await tx.insertFact(newFact, { source_id: ctx.sourceId }); // gbrain-allow-direct-insert: the facts backstop's DB-only fallbacks (unparented / thin-client facts, stub-guard or unresolvable targets, a declined fence lane)
      counts.fact_ids.push(result.id);
      if (result.status === 'inserted') counts.inserted += 1;
      else if ((result.status as FactInsertStatus) === 'duplicate') {
        counts.duplicate += 1;
        await recordRestatement(tx, result.id, derivation.inputs, ctx.sourceId, newFact);
        return null;
      }
      else counts.superseded += 1;
      await recordTaintEdges(tx, { table: 'facts', id: result.id, sourceId: ctx.sourceId }, derivation.inputs);
      return result.id;
    }, write_gate), derivation.trust);
  /** Gates one entity group before its fence write: held and rejected rows are recorded; the rest carry their decision. */
  const gateGroup = async <F extends { fact: string; context?: string | null; source?: string | null }>(facts: F[], slug: string) => {
    const decisions = facts.map(fact => decideFact(fact, slug, { ...fact }));
    if (decisions.some(d => d.action !== 'insert')) await maintenanceTransaction(ctx.engine, async tx => {
      for (const d of decisions) if (d.action !== 'insert') await applyGateDecision(tx, d, { table: 'facts', sourceId: ctx.sourceId }, async () => null, write_gate);
    });
    return { keep: decisions.map(d => d.action === 'insert'), keptFacts: facts.flatMap((fact, i) => decisions[i].action === 'insert' ? [{ ...fact, gate: decisions[i] }] : []) };
  };
  return { insertDerivedFact, gateGroup, write_gate };
}

/** GBRA-215: what the read-only check of one extracted claim against saved facts found. */
export type SavedFactCheck =
  | { verdict: 'withdrawn' }
  | { verdict: 'duplicate'; id: number }
  | { verdict: 'new'; samePageShadow?: { id: number; score: number } };

/**
 * The extract phase's per-claim check: a withdrawn claim is never re-written (B-10; the fence writer rechecks under its page lock); an
 * exact or, with an embedding, cosine duplicate of a saved fact is that fact (correct per Codex Q7: fence rows have no
 * embeddings; FS lock + sync invariant means DB == fence at write time). cosineVerdict: the model's calibrated threshold
 * for explicit lanes; capture lanes never drop by cosine (#5888). excludePrivate keeps a private row a restricted
 * caller cannot read from deciding the outcome.
 */
export async function checkFactAgainstSaved(engine: BrainEngine, sourceId: string,
  f: { fact: string; kind: string; visibility: string; entity_slug: string | null; attributed_to?: NewFact['attributed_to'];
    embedding?: Float32Array | null; embedding_model?: string | null; entity_inferred?: unknown },
  opts: { source?: FactsBackstopCtx['source']; sessionId?: string | null; excludePrivate?: boolean; originalSubject?: string | null } = {}): Promise<SavedFactCheck> {
  const { isBoundFactWithdrawn } = await import('./withdrawal.ts');
  if (await isBoundFactWithdrawn(engine, sourceId, f.visibility, f.fact, f.entity_slug, opts.originalSubject)) return { verdict: 'withdrawn' };
  const exact = await decideSingleFact(engine, sourceId, { entity_slug: f.entity_slug, fact: f.fact, kind: f.kind as never, visibility: f.visibility as never, attributed_to: f.attributed_to ?? null }, null,
    undefined, undefined, { dropOnly: true, ...(opts.excludePrivate ? { excludePrivate: true } : {}) });
  if (exact?.candidate?.id != null) return { verdict: 'duplicate', id: exact.candidate.id };
  if (opts.originalSubject && opts.originalSubject !== f.entity_slug) {
    const { findUnrestrictedOriginalDuplicate } = await import('./visibility.ts');
    const origDup = await findUnrestrictedOriginalDuplicate(
      engine,
      sourceId,
      { entity_slug: f.entity_slug, fact: f.fact, kind: f.kind as never, visibility: f.visibility as never, attributed_to: f.attributed_to ?? null },
      opts.originalSubject,
      { embedding: f.entity_inferred ? null : f.embedding ?? null, embeddingModel: f.embedding_model ?? null, lane: opts.source ?? null, remote: opts.excludePrivate === true, excludePrivate: opts.excludePrivate === true },
    );
    if (origDup !== null) return { verdict: 'duplicate', id: origDup };
  }
  if (!f.entity_slug || !f.embedding || f.entity_inferred) return { verdict: 'new' };
  const { cosineSimilarity } = await import('./classify.ts');
  const candidates = await engine.findCandidateDuplicates(
    sourceId,
    f.entity_slug,
    f.fact,
    { embedding: f.embedding, embeddingModel: f.embedding_model, k: DEDUP_CANDIDATE_LIMIT, attributedTo: f.attributed_to ?? null, excludeMemberPages: true },
  );
  const vetoMode = await readDedupVetoMode(engine);
  let top: { row: typeof candidates[number]; score: number } | null = null;
  for (const c of candidates) {
    if (!c.embedding) continue;
    const s = cosineSimilarity(f.embedding, c.embedding);
    if (!top || s > top.score) top = { row: c, score: s };
  }
  if (!top) return { verdict: 'new' };
  if (cosineVerdict(opts.source as never, top.score, f.fact, top.row.fact, (await readSupersessionThreshold(engine, f.embedding_model, f.embedding.length)).threshold, { mode: 'drop_only', veto: { mode: vetoMode } }) === 'duplicate') {
    return { verdict: 'duplicate', id: top.row.id };
  }
  return wouldDedupSamePage({ source: opts.source as never, sessionId: opts.sessionId ?? undefined, visibility: f.visibility as never }, top.row, top.score, f.fact)
    ? { verdict: 'new', samePageShadow: { id: top.row.id, score: top.score } } : { verdict: 'new' };
}

/** The actual pipeline body — always runs inside a BudgetTracker scope (#4210). */
function matchBackstopCosineCandidate<T extends { id: number; fact: string; source: string; source_session: string | null; visibility: import('../engine.ts').FactVisibility; embedding?: Float32Array | null; expired_at?: Date | string | null; valid_until?: Date | string | null }>(
  candidates: readonly T[],
  embedding: Float32Array,
  claim: string,
  threshold: number | null,
  ctx: { source: FactsBackstopSource; sessionId: string | null; visibility: import('../engine.ts').FactVisibility; dedupVetoMode: DedupVetoMode },
  cosineSimilarity: (a: Float32Array, b: Float32Array) => number,
): { matchedId: number | null; vetoed: boolean; samePage: { id: number; score: number } | null } {
  if (isCaptureLane(ctx.source)) return { matchedId: null, vetoed: false, samePage: null };
  const now = Date.now();
  const scored: Array<{ row: T; score: number }> = [];
  for (const c of candidates) {
    if (!c.embedding || c.expired_at || c.visibility !== ctx.visibility || (c.valid_until && new Date(c.valid_until).getTime() <= now)) continue;
    scored.push({ row: c, score: cosineSimilarity(embedding, c.embedding) });
  }
  scored.sort((a, b) => b.score - a.score);
  let sawVeto = false;
  for (const entry of scored) {
    if (threshold === null || entry.score < threshold) break;
    let observed = false;
    const verdict = cosineVerdict(ctx.source, entry.score, claim, entry.row.fact, threshold, {
      mode: 'drop_only',
      veto: { mode: ctx.dedupVetoMode, onVeto: () => { observed = true; } },
    });
    if (verdict === 'duplicate') return { matchedId: entry.row.id, vetoed: observed, samePage: null };
    if (observed) sawVeto = true;
  }
  for (const entry of scored) {
    if (wouldDedupSamePage({ source: ctx.source, sessionId: ctx.sessionId, visibility: ctx.visibility }, entry.row, entry.score, claim, { mode: ctx.dedupVetoMode })) {
      return { matchedId: null, vetoed: sawVeto, samePage: { id: entry.row.id, score: entry.score } };
    }
  }
  return { matchedId: null, vetoed: sawVeto, samePage: null };
}

interface OriginBinding {
  visibility: 'private' | 'world';
  fenceable: boolean;
  originalSubjects: ReadonlyMap<ExtractedFact, string>;
}

interface OriginalDedupContext {
  remote: boolean;
  excludePrivate: boolean;
  dedupVetoMode: DedupVetoMode;
}

async function resolveBackstopOriginalDedup(ctx: FactsBackstopCtx, dedupVetoMode: DedupVetoMode): Promise<OriginalDedupContext> {
  const remote = ctx.operationContext ? ctx.operationContext.remote !== false : ctx.remote === true;
  const { resolveExcludePrivatePages } = await import('../search/private-visibility.ts');
  return { remote, excludePrivate: remote ? await resolveExcludePrivatePages(ctx.engine, true) : false, dedupVetoMode };
}

async function findBackstopOriginalDuplicate(
  engine: BrainEngine,
  sourceId: string,
  f: { fact: string; kind?: NewFact['kind']; attributed_to?: FactAttribution | null; embedding?: Float32Array | null; embedding_model?: string | null; entity_inferred?: unknown },
  resolvedSlug: string | null,
  originalSubject: string | null,
  visibility: 'private' | 'world',
  lane: string,
  dedup: OriginalDedupContext,
  onVeto?: () => void,
): Promise<number | null> {
  if (!originalSubject || originalSubject === resolvedSlug) return null;
  const { findUnrestrictedOriginalDuplicate } = await import('./visibility.ts');
  return findUnrestrictedOriginalDuplicate(
    engine,
    sourceId,
    { entity_slug: resolvedSlug, fact: f.fact, kind: f.kind ?? 'fact', visibility, attributed_to: f.attributed_to ?? null },
    originalSubject,
    { embedding: f.entity_inferred ? null : f.embedding ?? null, embeddingModel: f.embedding_model ?? null, lane, ...dedup, onVeto },
  );
}

function normalizeOriginSourceSlug(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/[?#].*$/, '').replace(/^\.\/|^\/+/, '').replace(/\/+$/, '').replace(/\.md$/i, '');
  return cleaned ? normalizeSlug(cleaned) : undefined;
}

/**
 * GST-6589: resolve visibility and bind facts from member-access-restricted
 * origins (applied folder/page rules, pending coverage, unreadable access
 * state, or frontmatter readable_by) to their origin slug before dedup and
 * writing. Plain visibility: private pages without member-access restrictions
 * take the normal path unchanged.
 */
async function prepareOriginBinding(
  ctx: FactsBackstopCtx,
  input: PipelineInput,
  rawFacts: ExtractedFact[],
  managed: ManagedFactsSession | null,
  resolveEntitySlugWithSource: typeof import('../entities/resolve.ts').resolveEntitySlugWithSource,
): Promise<{
  binding: OriginBinding;
  facts: ExtractedFact[];
  dropped: number[];
  saidAgain: number[];
  resolveForRun: typeof resolveEntitySlugWithSource;
}> {
  const { resolveDefaultVisibility, originAccessRestricted } = await import('./visibility.ts');
  const rawOrigin = input.pageSlug ?? normalizeOriginSourceSlug(ctx.sourceSlug);
  const originSlug = rawOrigin && offRulePage({ slug: rawOrigin, source: 'exact_page' }) ? rawOrigin : undefined;
  const restricted = originSlug
    ? await originAccessRestricted(ctx.engine, ctx.sourceId, originSlug, input.pageSlug ? input.pageFrontmatter : undefined)
    : false;
  const visibility = restricted ? 'private' : (ctx.visibility ?? (await resolveDefaultVisibility(ctx.engine)));
  const normalized = normalizeBackstopAttribution(rawFacts, ctx, input.pageSlug);
  const originalSubjects = new Map<ExtractedFact, string>();
  if (!restricted) {
    const inferred = await inferMissingSubjects(ctx, normalized, visibility, input.pageSlug, managed);
    const { facts, dropped, saidAgain } = await dedupCapturedFacts(ctx, inferred, visibility, resolveEntitySlugWithSource);
    return { binding: { visibility, fenceable: true, originalSubjects }, facts, dropped, saidAgain, resolveForRun: resolveEntitySlugWithSource };
  }
  const snap = await ctx.engine.readPageSnapshot(originSlug!, { sourceId: ctx.sourceId, includeDeleted: true });
  const boundSlug = snap?.page.slug ?? originSlug!;
  const fenceable = snap !== null && snap.page.deleted_at == null;
  if (managed) {
    const managedTarget = fenceable ? offRulePage(await resolveEntitySlugWithSource(ctx.engine, ctx.sourceId, boundSlug)) : null;
    if (!managedTarget || managedTarget.source === 'fallback_slugify' || managedTarget.slug !== boundSlug) {
      const { opError } = await import('../ops/contract.ts');
      throw opError(
        'writer_coordinator_required',
        `Cannot bind managed facts from restricted origin "${boundSlug}" because it does not resolve to that live page.`,
        'Sync or restore the restricted origin page first so managed publication can bind facts onto it without escaping to another page.',
      );
    }
  }
  const bound: ExtractedFact[] = [];
  for (const f of normalized) {
    const copy = { ...f, entity_slug: boundSlug, entity_inferred: undefined };
    if (f.entity_slug && f.entity_slug !== boundSlug) {
      const original = offRulePage(await resolveEntitySlugWithSource(ctx.engine, ctx.sourceId, f.entity_slug));
      if (original && original.source !== 'fallback_slugify' && original.slug !== boundSlug) originalSubjects.set(copy, original.slug);
    }
    bound.push(copy);
  }
  const resolveForRun: typeof resolveEntitySlugWithSource = async () => ({ slug: boundSlug, source: 'exact_page' as const });
  const { facts, dropped, saidAgain } = await dedupCapturedFacts(ctx, bound, visibility, resolveForRun);
  return { binding: { visibility, fenceable, originalSubjects }, facts, dropped, saidAgain, resolveForRun };
}

function resolveNotabilityAdmission(filter: FactsBackstopCtx['notabilityFilter']) {
  const f = filter ?? 'all';
  if (f === 'high-only') return { allowed: ['high'] as const, invalid: 'drop' as const };
  if (f === 'medium-and-up') return { allowed: ['high', 'medium'] as const, invalid: 'drop' as const };
  return undefined;
}

/** The page exists and only its text was left alone, so a fact saved in the database only keeps naming it. */
const keepsPageName = ({ databaseOnlyReason }: { databaseOnlyReason?: string }) => databaseOnlyReason === 'file_database_drift' || databaseOnlyReason === 'connector_page';

async function runPipelineBodyInner(
  input: PipelineInput,
  ctx: FactsBackstopCtx,
  abortSignal?: AbortSignal,
): Promise<PipelineResult> {
  const { extractFactsFromTurnWithOutcome, FactsExtractionError } = await import('./extract.ts');
  const { resolveEntityForSave } = await import('../entities/name-key.ts');
  const { cosineSimilarity } = await import('./classify.ts');
  const { writeFactsToFence, lookupSourceLocalPath } = await import('./fence-write.ts');
  const { isSettledClaim } = await import('./settled-claims.ts');

  if (abortSignal?.aborted) {
    return { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], entity_slugs: [] };
  }
  const { prepareManagedFactsSession, resumeManagedFacts, publishManagedFacts, resolveManagedFactsEmbedding,
    assertManagedFactsEmbedding } = await import('../persistence/facts-maintenance.ts');
  const derivation = await factsDerivation(ctx, input);
  const managed = await prepareManagedFactsSession(ctx, input, derivation);
  if (managed) {
    managed.reportRefusals = true; managed.entityMoveRetry = !ctx.requestId;
    const replay = await resumeManagedFacts(ctx.engine, managed);
    if (replay) return replay;
    const embedding = await resolveManagedFactsEmbedding(ctx.engine, managed.config);
    managed.embedding = embedding && isAvailable('embedding', embedding.model) ? embedding : null;
  }

  const notabilityAdmission = resolveNotabilityAdmission(ctx.notabilityFilter);
  const rawLlmTurnText = input.extractText !== undefined ? input.extractText : input.turnText;
  const llmTurnText = input.pageSlug
    ? (await import('./durable-coverage.ts')).stripProtectedFencesForLlmExtraction(rawLlmTurnText)
    : rawLlmTurnText;
  const extract = () => extractFactsFromTurnWithOutcome({
    turnText: llmTurnText,
    sessionId: ctx.sessionId,
    entityHints: ctx.entityHints,
    source: ctx.source,
    isDreamGenerated: input.isDreamGenerated,
    engine: ctx.engine,
    abortSignal,
    model: ctx.model, ...(ctx.speaker ? { userSpeaker: ctx.speaker.principal } : {}),
    notabilityAdmission, observationDate: input.observationDate ?? observationDateFrom(ctx.validFrom ?? ctx.turnAt ?? null),
    ...(managed ? { embedding: managed.embedding ?? null } : {}),
    origin: { sourceId: ctx.sourceId, slugs: [input.pageSlug, normalizeOriginSourceSlug(ctx.sourceSlug)] },
  });
  let dispatchSignaled = false;
  const outcome = (managed || ctx.onBeforeLlmDispatch) ? await withAIInvocationGuard(async call => {
    if (call.kind === 'chat' && ctx.onBeforeLlmDispatch && !dispatchSignaled) {
      await ctx.onBeforeLlmDispatch(managed !== null);
      dispatchSignaled = true;
    }
    if (managed && call.kind === 'embedding') {
      abortSignal?.throwIfAborted();
      await assertManagedFactsEmbedding(ctx.engine, managed.config, managed.embedding);
      if (call.model !== managed.embedding!.model) throw new Error('Fact embedding provider does not match the selected brain.');
    }
    return { settle: async () => {} };
  }, extract, { inherit: true }) : await extract();

  if (!outcome.ok) {
    // Transport-class failures PROPAGATE as a typed error: the queue-mode
    // catch maps them to precise absorb-log codes, the durable facts-absorb
    // minion gets retry/backoff, and the inline extract_facts op surfaces a
    // real error instead of lying `inserted: 0`.
    if (outcome.reason === 'provider_error' || outcome.reason === 'truncated_output') {
      throw new FactsExtractionError(outcome.reason, outcome.model, outcome.error);
    }
    // Everything else (chat_unavailable / refusal / content_filter /
    // malformed_output / non_terminal_stop) returns zero counts with the
    // reason attached — keyless stays a calm expected state, keyed failures
    // land one ingest_log row + a once-per-process fix hint.
    await surfaceExtractionFailure(
      ctx.engine,
      input.ref ?? ctx.sessionId ?? 'turn',
      outcome.reason,
      outcome.model,
      ctx.sourceId,
    );
    return { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], entity_slugs: [], skipped_reason: outcome.reason };
  }

  // [ENG-8] + #5888 + GST-6589: resolve visibility, bind restricted-origin facts, and dedup capture lanes before either writer.
  const { binding, facts, dropped, saidAgain, resolveForRun } = await prepareOriginBinding(ctx, input, outcome.facts, managed, resolveEntityForSave);
  const visibility = binding.visibility;
  if (!managed) await assertAmbientCaptureAdmissible(ctx.engine, ctx.source);
  const userSpoke = !input.pageSlug && derivation.trust.tier !== 'external_untrusted'; // A page, or a turn read from outside text, confirms nothing.
  const confirm = (ids: number[]) => userSpoke ? confirmRepeatedFacts(ctx.engine, ctx.sourceId, ids, ctx.validFrom ?? ctx.turnAt) : undefined;
  if (managed) {
    const published = withCaptureDrops(dropped, facts.length || !dropped.length ? await publishManagedFacts(ctx.engine, managed, ctx, facts,
      visibility, input.pageSlug, { withdrawn: 'skip', originalSubjects: binding.originalSubjects }) : null);
    await confirm(saidAgain);
    return published;
  }
  await confirm(saidAgain);

  const counts: PipelineCounts = { inserted: 0, duplicate: dropped.length, superseded: 0, fact_ids: [...dropped] };
  let wouldDedupSamePageCount = 0, dedupVetoedCount = 0; const dedupVetoMode = await readDedupVetoMode(ctx.engine);
  const originalDedup = await resolveBackstopOriginalDedup(ctx, dedupVetoMode);
  const originPages = input.pageSlug ? derivation.inputs.flatMap(i => i.table === 'pages' ? [String(i.id)] : []) : [];
  const writer = await derivedFactWriter(ctx, input, derivation, counts, originalDedup);
  const { insertDerivedFact, write_gate } = writer;
  // Cathedral 5: slugs whose fence-write actually inserted a fact this run.
  const fencedSlugs = new Set<string>();
  let fenceRefused = 0;
  const refusedFences: RefusedFence[] = [];

  // Phase 1: per-fact filter + dedup. Surviving facts (no dedup hit)
  // get grouped by entity_slug for the fence-write phase below.
  type SurvivedFact = {
    f: typeof facts[number];
    resolvedSlug: string | null;
    // #4108: resolution provenance threaded to the fence writer's stub guard.
    resolutionSource: ResolutionSource | null;
    visibility: 'private' | 'world';
  };
  const survived: SurvivedFact[] = [];
  const visibilityOn = (await import('./visibility.ts')).visibilityByPage(ctx.engine, ctx.sourceId, visibility);
  for (const f of facts) {
    if (abortSignal?.aborted) break;

    // D4: notability filter applied post-extraction, pre-insert.
    if ((ctx.notabilityFilter ?? 'all') === 'high-only' && f.notability !== 'high') continue;

    const resolved = offRulePage(f.entity_slug
      ? await resolveForRun(ctx.engine, ctx.sourceId, f.entity_slug)
      : null);
    const resolvedSlug = resolved?.source === 'fallback_slugify' ? null : resolved?.slug ?? null;
    const resolutionSource = resolved?.source ?? null;
    const factVisibility = await visibilityOn(resolvedSlug);

    // B-10: a claim withdrawn for this entity (or its pre-binding target), at any visibility, is never re-written.
    const originalSubject = binding.originalSubjects.get(f) ?? null;
    // #13259: nor is one from this page that the user replaced.
    if (await isSettledClaim(ctx.engine, ctx.sourceId, { ...f, visibility, entity_slug: resolvedSlug, valid_from: factEventTime(f, ctx) }, originalSubject, originPages)) { countWithdrawnSkip(counts); continue; }

    // Dedup against DB candidates (correct per Codex Q7: fence rows
    // have no embeddings; FS lock + sync invariant means DB == fence
    // at write time). cosineVerdict: the model's calibrated threshold for explicit lanes; capture lanes never drop by cosine (#5888).
    const exact = await decideSingleFact(ctx.engine, ctx.sourceId, { entity_slug: resolvedSlug, fact: f.fact, kind: f.kind ?? 'fact', visibility: factVisibility, attributed_to: f.attributed_to ?? null, reading: readingFrom(ctx.source, { ...f, valid_from: factEventTime(f, ctx) }) }, null, undefined, undefined, { dropOnly: true, dedupVetoMode });
    let matchedExistingId: number | null = exact?.candidate?.id ?? null;
    if (matchedExistingId === null && resolvedSlug && f.embedding && !f.entity_inferred) {
      const candidates = await ctx.engine.findCandidateDuplicates(
        ctx.sourceId,
        resolvedSlug,
        f.fact,
        { embedding: f.embedding, embeddingModel: f.embedding_model, k: DEDUP_CANDIDATE_LIMIT, attributedTo: f.attributed_to ?? null, excludeMemberPages: true },
      );
      const threshold = (await readSupersessionThreshold(ctx.engine, f.embedding_model, f.embedding.length)).threshold;
      const match = matchBackstopCosineCandidate(f.claim_metric ? candidates.filter(c => !sameStatementText(c.fact, f.fact)) : candidates, f.embedding, f.fact, threshold, { source: ctx.source, sessionId: ctx.sessionId, visibility: factVisibility, dedupVetoMode }, cosineSimilarity);
      if (match.vetoed) dedupVetoedCount++;
      if (match.matchedId !== null) matchedExistingId = match.matchedId;
      else if (match.samePage) { wouldDedupSamePageCount++; warnSamePageShadow(ctx.sessionId, match.samePage.id, match.samePage.score); }
    }
    const restated = matchedExistingId;
    if (matchedExistingId === null) matchedExistingId = await findBackstopOriginalDuplicate(ctx.engine, ctx.sourceId, f, resolvedSlug, originalSubject, factVisibility, ctx.source, originalDedup, () => { dedupVetoedCount++; });

    if (matchedExistingId !== null) {
      counts.duplicate += 1;
      counts.fact_ids.push(matchedExistingId);
      if (restated !== null && originPages.length) await maintenanceTransaction(ctx.engine, tx => recordRestatement(tx, restated, derivation.inputs, ctx.sourceId, { fact: f.fact, visibility: factVisibility }), derivation.trust);
      if (f.attributed_to === 'user') await confirm([matchedExistingId]);
      continue;
    }

    survived.push({ f, resolvedSlug, resolutionSource, visibility: factVisibility });
  }

  const shadow = { ...(wouldDedupSamePageCount ? { would_dedup_same_page: wouldDedupSamePageCount } : {}), ...(dedupVetoedCount ? { dedup_vetoed: dedupVetoedCount } : {}) };
  if (survived.length === 0) {
    return { ...counts, entity_slugs: [], write_gate, ...shadow };
  }

  // Phase 2: group survived facts by resolved entity_slug. Facts with
  // no resolved slug go to a special legacy bucket.
  const byEntity = new Map<string, SurvivedFact[]>();
  const unparented: SurvivedFact[] = [];
  for (const s of survived) {
    if (s.resolvedSlug === null || !binding.fenceable) {
      unparented.push(s);
    } else {
      const list = byEntity.get(s.resolvedSlug) ?? [];
      list.push(s);
      byEntity.set(s.resolvedSlug, list);
    }
  }

  // Phase 3: look up source.local_path once for the fence path. Null
  // means thin-client / no FS — fall through to legacy DB-only for
  // every fact. The `sync.write_through` opt-out takes the same DB-only
  // route (no fence file, no stub page, no commit) without the
  // thin-client warning — the operator chose it.
  const { isWriteThroughDisabled } = await import('../write-through.ts');
  const writeThroughDisabled = await isWriteThroughDisabled(ctx.engine);
  const localPath = writeThroughDisabled
    ? null
    : await lookupSourceLocalPath(ctx.engine, ctx.sourceId);

  // Phase 4: legacy DB-only fallback for unparented + thin-client.
  // Single-row engine.insertFact preserves the v0.31 semantics for
  // these structurally-unfenceable cases.
  const legacyBucket: SurvivedFact[] = [];
  if (localPath === null) {
    if (!writeThroughDisabled) {
      // #4489: name the REAL remedy. The sources dispatcher has no
      // "update" verb — attaching a working tree to a path-less source goes
      // through `gbrain sources add <id> --path <dir>` (the #3903
      // non-destructive attach path in sources-ops.ts). Pinned by
      // test/facts-backstop-remedy-verb.test.ts.
      warnOnce(
        'facts:thin-client-fallback',
        '[facts] sources.local_path unset for source_id=' + ctx.sourceId +
        ' — falling through to DB-only inserts. Attach a working tree via `gbrain sources add ' + ctx.sourceId +
        ' --path <dir>` to enable system-of-record fence writes.',
      );
    }
    for (const s of survived) legacyBucket.push(s);
  } else {
    for (const s of unparented) legacyBucket.push(s);
  }

  for (const { f, resolvedSlug, resolutionSource, visibility } of legacyBucket) {
    const newFact: NewFact = {
      fact: f.fact,
      kind: f.kind,
      entity_slug: resolvedSlug,
      visibility,
      notability: f.notability,
      source: f.source,
      source_session: f.source_session ?? null,
      confidence: f.confidence,
      embedding: f.embedding ?? null,
      embedding_model: f.embedding_model ?? null, attributed_to: f.attributed_to ?? null,
      claim_metric: f.claim_metric, claim_value: f.claim_value, claim_unit: f.claim_unit, claim_period: f.claim_period,
      // #4206: caller event-time fallback + provenance context. #4819: a
      // DB-only row has no fence to name the page it came from, so the page
      // path's slug fills context when the caller passed no sourceSlug.
      valid_from: factEventTime(f, ctx),
      context: withSpeakerNote(ctx.speaker, annotateUnverifiedResolution(ctx.sourceSlug ?? input.pageSlug ?? null, resolutionSource, f.entity_inferred)),
    };
    await insertDerivedFact(newFact, binding.originalSubjects.get(f)); // legacy DB-only fallback for unparented / thin-client facts (no entity page to fence onto)
  }

  if (localPath === null) {
    // All went through legacy bucket; nothing left to fence — DB-only
    // inserts have no fence-written page, so entity_slugs stays empty.
    return { ...counts, entity_slugs: [], write_gate, ...shadow };
  }

  // Phase 5: fence-write per entity. writeFactsToFence handles the
  // page lock, stub-create, atomic .tmp+parse+rename, and the
  // engine.insertFacts batch.
  for (const [slug, group] of byEntity) {
    if (abortSignal?.aborted) break;

    const inputFacts = group.map(({ f, resolutionSource, visibility }) => ({
      fact: f.fact,
      originalSubject: binding.originalSubjects.get(f),
      kind: f.kind,
      notability: f.notability,
      source: f.source,
      // #4206: the caller's source_slug (which page/transcript the turn came
      // from) lands in the fence context cell — visible in recall projections.
      context: withSpeakerNote(ctx.speaker, annotateUnverifiedResolution(ctx.sourceSlug ?? null, resolutionSource, f.entity_inferred)),
      visibility,
      confidence: f.confidence,
      // #4206: extractor-derived date wins; then the caller's event time
      // (historical imports); otherwise unknown (#10288).
      validFrom: factEventTime(f, ctx) ?? null,
      embedding: f.embedding ?? null,
      embedding_model: f.embedding_model ?? null, attributedTo: f.attributed_to ?? undefined,
      sessionId: f.source_session ?? null,
    }));
    // #5575 B3: gate before the fence write; a held or rejected row reaches neither the fence nor a fallback below.
    const { keptFacts, keep } = await writer.gateGroup(inputFacts, slug);
    const kept = group.filter((_, i) => keep[i]);
    if (!keptFacts.length) continue;

    // #4108 fail-closed on mixed provenance: one fallback-minted ref in the
    // group means the slug's existence is unproven — block the whole group.
    // (byEntity members always resolved non-null, so null here is defensive.)
    const groupResolutionSource: ResolutionSource = group.some(
      (s) => s.resolutionSource === 'fallback_slugify' || s.resolutionSource == null,
    )
      ? 'fallback_slugify'
      : group[0].resolutionSource!;

    const result = await writeFactsToFence(
      ctx.engine,
      { sourceId: ctx.sourceId, localPath, slug, resolutionSource: groupResolutionSource, automatic: true, remote: originalDedup.remote, excludePrivate: originalDedup.excludePrivate },
      keptFacts,
      derivation,
    );

    if (result.fenceWriteFailed) {
      // Fence parse-validate rejected the .tmp; .tmp stays as
      // quarantine. The JSONL log is the operator surface. Treat
      // every fact in this entity group as not-inserted (no fact_id
      // returned). Do NOT fall through to legacy DB-only — that
      // would write rows to a DB index whose fence is broken.
      fenceRefused++;
      if (result.fenceRefusal) refusedFences.push(...refusedFence(slug, { error_code: result.fenceRefusal.canonicalCode, error_message: result.fenceRefusal.message }));
      continue;
    }
    if (result.stubGuardBlocked || result.targetUnresolvable) {
      // v0.34.5: writeFactsToFence refused to spawn a phantom
      // unprefixed entity page (e.g. `jared.md` at brain root) —
      // or, #4108, a page for a fallback-resolved slug no live page
      // backs. #4204: or the shared page-target resolver found the
      // source tree unusable (deleted dir / hostile source_path row).
      // Route these facts to the legacy DB-only path so they
      // aren't dropped — the slug stays attached but no markdown
      // file is created. This also keeps blocked slugs out of
      // fencedSlugs, so fallback-minted slugs never reach the
      // entity_slugs checkpoint/link manifests downstream.
      for (const { f, visibility } of kept) {
        const newFact: NewFact = {
          fact: f.fact,
          kind: f.kind,
          entity_slug: f.entity_inferred ? null : slug,
          visibility,
          notability: f.notability,
          source: f.source,
          source_session: f.source_session ?? null,
          confidence: f.confidence,
          embedding: f.embedding ?? null,
          embedding_model: f.embedding_model ?? null, attributed_to: f.attributed_to ?? null,
          // #4206: caller event-time fallback + provenance context.
          valid_from: factEventTime(f, ctx),
          context: withSpeakerNote(ctx.speaker, ctx.sourceSlug ?? input.pageSlug ?? null),
        };
        await insertDerivedFact(newFact, binding.originalSubjects.get(f)); // stub-guard / unresolvable-target fallback for unprefixed or fallback-resolved entity slugs (no fenceable page or usable tree)
      }
      continue;
    }
    if (result.legacyFallback) {
      // writeFactsToFence saw the brain as DB-only even though phase 3
      // didn't (null-localPath echo, or the write_through flag flipped
      // mid-pipeline across the config-cache TTL). Route the group to the
      // legacy DB-only path — never drop facts.
      if (!result.databaseOnlyReason) warnOnce(
        'facts:fence-write-unexpected-fallback',
        `[facts] writeFactsToFence returned legacyFallback for slug=${slug} despite localPath being set — routing to DB-only inserts.`,
      );
      for (const { f, visibility } of kept) {
        const newFact: NewFact = {
          fact: f.fact,
          kind: f.kind,
          entity_slug: f.entity_inferred && !keepsPageName(result) ? null : slug,
          visibility,
          notability: f.notability,
          source: f.source,
          source_session: f.source_session ?? null,
          confidence: f.confidence,
          embedding: f.embedding ?? null,
          embedding_model: f.embedding_model ?? null, attributed_to: f.attributed_to ?? null,
          // #4206: caller event-time fallback + provenance context.
          valid_from: factEventTime(f, ctx),
          context: withSpeakerNote(ctx.speaker, keepsPageName(result) ? annotateUnverifiedResolution(ctx.sourceSlug ?? input.pageSlug ?? null, groupResolutionSource, f.entity_inferred) : ctx.sourceSlug ?? input.pageSlug ?? null),
        };
        await insertDerivedFact(newFact, binding.originalSubjects.get(f)); // DB-only fallback when the fence lane declined the write (write_through opt-out race / localPath echo)
      }
      continue;
    }

    counts.inserted += result.inserted;
    if (result.withdrawnSkipped) counts.withdrawn_skipped = (counts.withdrawn_skipped ?? 0) + result.withdrawnSkipped;
    if (result.duplicateIds?.length) { counts.duplicate += result.duplicateIds.length; counts.fact_ids.push(...result.duplicateIds); }
    counts.fact_ids.push(...result.ids);
    if (result.inserted > 0) fencedSlugs.add(slug);
  }

  return { ...counts, entity_slugs: [...fencedSlugs], write_gate, ...(fenceRefused ? { fence_refused: fenceRefused, refused_fences: refusedFences } : {}), ...shadow };
}
