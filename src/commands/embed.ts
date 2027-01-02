import { sqlEngineKind } from '../core/sql-engine-kind.ts';
import { type EmbedBackfillPlan } from '../core/embed-consent.ts';
import { jsonRequested } from '../core/cli-force-exit.ts';
import { projectionClassSql } from '../core/page-state/projection-class.ts';
import { prepareProseChunks } from '../core/markdown-chunks.ts';
import type { FenceChunkOverlay } from '../core/eligibility/fence-overlay.ts';
import { prepareEmbeddingProjections, countArchivedEmbeddingWork, reportBlockedProjections } from '../core/embedding-readiness.ts';
import { embedStaleFacts, refusedFactsLine, type EmbedFactsResult } from '../core/embed-facts.ts';
import { embedTakesForStaleDrain, type EmbedTakesResult } from '../core/embed-takes.ts';
import { parseFactEmbedArgs } from './embed-facts-delegate.ts';
import { embeddingWriteTarget, readProjectionSnapshot, installPageProjection, installPageEmbeddings, PageProjectionConflictError, resealSafeChunks, retryProjectionConflict } from '../core/page-state/projections.ts';
import { rebuildDue } from '../core/search/safe-chunks.ts';
import { projectionConflictLine } from '../core/agent-output.ts';
import { withChunkStatisticsRefresh } from '../core/search/projection-statistics.ts';
import { PageRevisionConflictError } from '../core/page-state/types.ts';
import type { BrainEngine } from '../core/engine.ts';
import { unwrapReadOnlyEngine } from '../core/read-only-state.ts';
import { currentEmbeddingSignature } from '../core/embedding.ts';
import type { ChunkInput, Page } from '../core/types.ts';
import { carryChunkMetadata, probeEmbedder, resolveProvenanceStamp, stampIfPageProvenanceComplete } from '../core/embed-stale.ts';
import type { StaleImageSweepResult } from '../core/embed-stale-images.ts';
import { resolveMaxChunkTokens } from '../core/embedding-input-limit.ts';
import { healOversizedPageChunks, healedChunksToStaleRows } from '../core/embed-oversize-heal.ts';
import { acquirePageEmbeddingLease, stillPendingChunks } from '../core/page-embedding-lease.ts';
import { healAndReportOverLength } from '../core/embed-overlength-heal.ts';
import {
  createEmbedStallWatchdog,
  resolveEmbedStallAbortSeconds,
  EMBED_STALL_CLEANUP_DEADLINE_MS, type EmbedStallInfo,
} from '../core/embed-stall.ts';
import { createProgress, type ProgressReporter } from '../core/progress.ts';
import { getCliOptions, cliOptsToProgressOptions } from '../core/cli-options.ts';
import { StaleChunkProgress } from '../core/embed-stale-progress.ts';
import { assertBrainRowEmbeddingEnabled } from '../core/embedding-dim-check.ts';
import { writeCliError } from '../cli/cli-error.ts';
import { countRestampOnlyChunks, hasSignatureDrift, invalidateStaleSignatureEmbeddingsGuarded } from '../core/embedding-invalidation.ts';
import { contentDriftSweepLine, runContentDriftSweep, type ContentDriftSweepStatus } from '../core/content-drift-sweep.ts';
import { loadConfig, type GBrainConfig } from '../core/config.ts';
import { slog, serr } from '../core/console-prefix.ts';
import { embedBudgetStopVerdict, embedCatchUpCommand, embedTimeBudgetMs, noteEmbedBudgetStop } from '../core/embed-budget-stop.ts';
import { RUN_TIME_ABORT_REASON, embedCostCap, embedCostStopVerdict, embedSpendShown, noteEmbedCostStop, showEmbedSpend } from '../core/embed-cost-cap.ts';
import type { Authorization } from '../core/consent.ts';
import { releaseForStaleRun } from '../core/embedding-release.ts';
import { loadPricingOverrides } from '../core/budget/budget-tracker.ts';
import { filterOutEmbedSkipped, isEmbedSkipped } from '../core/embed-skip.ts';
import { runSlidingPool } from '../core/worker-pool.ts';
import { isAborted, anySignal, AbortError } from '../core/abort-check.ts';
import { type DbPacer, createDbPacer, createNoopPacer, observed } from '../core/db-pacer.ts';
import {
  resolvePaceMode,
  loadPaceModeConfig,
  readPaceEnv,
  type PaceKeyOverrides,
} from '../core/pace-mode.ts';
import type { DbLockHandle } from '../core/db-lock.ts';
import { takeBackfillLocks } from '../core/embed-single-flight.ts';
import { EmbedAllRun, embedAllContinueArgs, embedAllLeftMessage, embedAllOutcomeLines, type EmbedAllAsk, type EmbedAllOutcome } from '../core/embed-all-run.ts';
import { stopAtWrongWidth } from '../core/ai/embedding-answer-faults.ts';
import { embedPageTexts } from '../core/embed-page-texts.ts';
import { isAIInvocationPolicyError } from '../core/ai/invocation-guard.ts';
import { resolveEmbedConcurrency } from '../core/embed-concurrency.ts';
export { resolveEmbedConcurrency, _resetEmbedConcurrencyClampWarningForTest } from '../core/embed-concurrency.ts';
import { isEmbeddingZeroNormError } from '../core/ai/embedding-guard.ts';
import { wrapChunkTextsForStoredMode } from '../core/embedding-context.ts';
import { meterPageBatch, spendGrant } from '../core/page-embedding-budget.ts';
import { heldApprovalUsd, heldEmbedArgv } from '../core/held-embedding.ts';
import { countSegmentedEmbedRows, embedSegmentedPage, readSealedSegmentedEmbedPage, readSegmentedEmbedPage, type SegmentedEmbedPage } from '../core/page-body/segmented-embedding.ts';
import {
  restampIfDemotedToTitleTier,
  embedBatchWithBackoff,
  isEmbedProviderDown, noteEmbedProviderDown,
} from '../core/embed-retry.ts';

// Peeled to src/core/embed-retry.ts (core→commands layering fix: core modules
// import-file.ts / embed-stale.ts consume these, and a commands module in
// their value closure risks a real ESM cycle). Façade rule: embed.ts keeps
// re-exporting its historical surface so import sites and tests never chase
// the peel.
export {
  restampIfDemotedToTitleTier,
  MAX_RATE_LIMIT_RETRIES,
  RATE_LIMIT_FALLBACK_MS, RATE_LIMIT_MAX_BACKOFF_MS,
  RATE_LIMIT_PAD_MS,
  RATE_LIMIT_JITTER,
  detect429FromCause,
  detectGatewayErrorFromCause,
  extractRetryAfterHeader, parseRetryAfterHeaderMs, parseRetryDelayMs,
  RATE_LIMIT_ATTEMPT_FLOOR_MS,
  _setRateLimitFloorsForTests,
  rateLimitDelayMs,
  abortableSleep,
  embedBatchWithBackoff,
  TRANSIENT_NET_BASE_MS,
  TRANSIENT_NET_MAX_MS,
  transientBackoffMs,
  isTransientNetworkEmbedError,
} from '../core/embed-retry.ts';
export type { EmbedBatchWithBackoffOpts, ParseRetryDelayOpts } from '../core/embed-retry.ts';

/** #3037: cap failure samples so a corpus-wide outage doesn't bloat --json. */
const FAILURE_SAMPLE_CAP = 10;
const DEFAULT_EMBED_LOCK_HEARTBEAT_TIMEOUT_MS = 30_000;
const EMBED_UNAVAILABLE_MESSAGE = 'Page or source is unavailable or changed; no embeddings were installed. An archived source requires deliberate gbrain sources restore <id>; inspect the page and source before retrying.';

/**
 * #3037: record embed failures on the run result. `chunkCount` is the number
 * of chunks left un-embedded by this failure (1 for page-level errors where
 * the chunk count isn't known at the catch site). Returns true when the failure ends the whole run (#12110: a wrong width).
 */
function recordFailure(result: EmbedResult, chunkCount: number, slug: string, e: unknown): boolean {
  result.failures += chunkCount;
  if (result.failure_samples.length < FAILURE_SAMPLE_CAP) {
    const fix = isEmbeddingZeroNormError(e) ? ` ${e.suggestionFor(slug)}` : '';
    result.failure_samples.push(`${slug}: ${projectionConflictLine(e, 'embed') ?? `${e instanceof Error ? e.message : String(e)}${fix}`}`);
  }
  return stopAtWrongWidth(result, e, serr);
}

/**
 * #3622: failure quarantine for the --stale path. A page whose embed makes
 * NO progress keeps all its NULL chunks, so every stale pass re-sends the
 * identical request — a page that fails deterministically (e.g. always
 * outlives a local server's timeout) is retried forever, and against a
 * serial embedding server (ollama `-np 1`) the abandoned work compounds
 * into congestion collapse. After GBRAIN_EMBED_QUARANTINE_AFTER consecutive
 * zero-progress attempts (default 3) a page is skipped for the rest of this
 * process; an attempt that embeds ANY chunk resets its counter (#3037
 * partial progress shrinks the stale set, so the next pass sends a smaller
 * request, not the identical doomed one). Process-lifetime by design: a
 * long-lived autopilot stops re-sending doomed pages every cycle, while a
 * restart (or frontmatter.embed_skip for a permanent block) lets the
 * operator retry deliberately. Keyed `${source_id}::${slug}` to match the
 * stale-batch grouping.
 */
const _embedFailureCounts = new Map<string, number>();

/** Test seam: clear quarantine state between test runs. */
export function _resetEmbedQuarantineForTest(): void {
  _embedFailureCounts.clear();
}

function embedQuarantineThreshold(): number {
  const raw = parseInt(process.env.GBRAIN_EMBED_QUARANTINE_AFTER || '3', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : 3;
}

/** #3622: count a zero-progress attempt; announce the page's quarantine once. */
function noteEmbedQuarantineFailure(key: string, slug: string): void {
  const failures = (_embedFailureCounts.get(key) ?? 0) + 1;
  _embedFailureCounts.set(key, failures);
  if (failures === embedQuarantineThreshold()) {
    serr(`\n  [embed] ${slug}: ${failures} consecutive failed attempt(s) — quarantined for the rest of this process`);
  }
}
export interface EmbedOpts {
  /** Embed ALL pages (every chunk). */
  all?: boolean;
  /** Embed only stale chunks (missing embedding). */
  stale?: boolean;
  /** Embed specific pages by slug. */
  slugs?: string[];
  /** Embed a single page. */
  slug?: string;
  /** The user's `--max-usd N` on a foreground `--slugs`/`--held` run: lifts a large page's hold and raises its per-page cap by N. */
  approvedPageCapUsd?: number;
  /**
   * v0.31.12: scope to a specific source. When set, only pages from this
   * source are embedded. When omitted, all sources are processed (but
   * source_id is still threaded correctly per-page via Page.source_id).
   */
  sourceId?: string;
  /**
   * Dry run: enumerate what WOULD be embedded (stale chunk counts)
   * without calling the embedding model or writing to the engine.
   * Safe to call with no API key. Used by runCycle's dryRun propagation.
   */
  dryRun?: boolean;
  /**
   * Optional progress callback. Called after each page. CLI wrappers
   * supply a reporter.tick()-backed implementation; Minion handlers
   * supply a job.updateProgress()-backed one so per-job progress lives
   * in the DB where `gbrain jobs get` can read it.
   */
  onProgress?: (done: number, total: number, embedded: number) => void;
  /**
   * v0.41.18.0 (A13): override the hardcoded PAGE_SIZE=2000 page-batch.
   * Smaller batches give finer progress granularity; larger batches
   * reduce per-batch coordination cost. Caps internally to 10K to
   * keep memory bounded.
   */
  batchSize?: number;
  /**
   * v0.41.18.0 (A13): when 'recent', walks the stale-chunk pool in
   * page.updated_at DESC order (recent-modified pages first) instead
   * of the legacy stable (page_id, chunk_index) order. Threads through
   * to listStaleChunks orderBy='updated_desc'. Backed by the
   * content_chunks_stale_idx partial + idx_pages_updated_at_desc indexes
   * (v100).
   */
  priority?: 'recent';
  /**
   * v0.41.18.0 (A13): catch-up mode removes the wall-clock cap and loops
   * until countStaleChunks() returns 0. Used by `gbrain embed --stale
   * --catch-up` and by the embed-catch-up Minion handler that the onboard
   * remediation submits on big stale backlogs.
   */
  catchUp?: boolean;
  /**
   * #1737: cooperative-abort signal from the Minions worker (wall-clock
   * timeout, lock loss, SIGTERM). When it fires, the embed loops break
   * cleanly with partial progress preserved so the autopilot cycle's
   * finally can release `gbrain_cycle_locks` instead of running for the
   * full 10-15 min embed phase after the job was already killed. Composed
   * with the internal wall-clock budget timer via `anySignal`.
   */
  signal?: AbortSignal;
  /**
   * DB-contention pacing (paced-backfill). Raw inputs resolved in
   * runEmbedCore via env > config > bundle (env beats config = incident
   * escape hatch). `perCallMode` is from `--pace[=mode]`; `perCall` from
   * `--pace-max-concurrency` etc. Absent ⇒ resolves from env/config (so a
   * queued job paced by config alone still throttles). Mode `off` ⇒ no-op.
   */
  pace?: {
    perCallMode?: string;
    perCall?: PaceKeyOverrides;
  };
  /**
   * When the pace overrides were SERIALIZED from a background-job payload (not
   * typed at an interactive CLI), resolve them at the config tier so
   * `GBRAIN_PACE_*` on the worker still overrides at execution (Codex P2). Set
   * by the `embed` job handler; unset for interactive CLI runs.
   */
  paceFromBackground?: boolean;
  /**
   * E-2 (paced-backfill): single-flight the stale run by taking the SAME
   * per-source lock the `embed-backfill` minion handler uses, so a hand-run CLI
   * backfill and a queued job can't grind the same source at once (closing the
   * NULL→non-NULL upsert race window that paced — longer — runs widen). Set
   * ONLY by the CLI (`runEmbed`); the minion path already locks. All-source
   * runs lock every source in sorted order. dryRun skips it. An `all` run
   * always takes the locks.
   */
  singleFlight?: boolean;
  /** #13396, `all`: what the user asked for and when, so a repeated or approved request is not paid for twice. */
  allAsk?: EmbedAllAsk;
  /**
   * #394: suppress human stdout summaries (the `[dry-run] Would embed ...` /
   * `Embedded N chunks ...` slog lines). Set by structured-output callers —
   * the cycle's embed phase (dream --json must keep stdout JSON-clean per
   * docs/progress-events.md) reports counts via its own PhaseResult instead.
   * Errors/warnings still go to stderr regardless.
   */
  quiet?: boolean;
  /**
   * #3391: widen signature-drift invalidation to pages with NO recorded
   * embedding_signature (pre-v108). By default those are grandfathered
   * (never invalidated) so a routine upgrade doesn't surprise-re-embed a
   * whole corpus — but after a provider/model swap the grandfather clause
   * silently leaves them in the OLD embedding space, mixing two vector
   * spaces in one index. `gbrain migrate embeddings` and
   * `gbrain embed --stale --include-null-signature` set this.
   */
  includeNullSignature?: boolean;
  /**
   * Migration-hardening: locks the CALLER already holds (the migration
   * orchestrator acquires the per-source embed-backfill locks up front, before
   * the schema transition, and holds them through the drain). When set with
   * `singleFlight`, the drain does NOT re-acquire the same keys — re-acquiring
   * would always fail against our own holder and misreport `lock_skipped`
   * ("Migration paused") on every run. Ownership stays with the caller: this
   * function refreshes them (heartbeat) but never releases them.
   */
  heldLocks?: DbLockHandle[];
  assertOwned?: (tx?: BrainEngine) => Promise<void>;
  /** `stale`: asked once all stale text is marked, before any is embedded; false stops with reason `ask_first`. */
  startOnlyIf?: () => Promise<boolean>;
  /** `stale`: when the run's time budget began, if an earlier part of the run already used some of it. */
  startedAt?: number;
  /** `stale`: what waits (embedding-release.ts) is opened and embedded in this run, unless the user agreed to a price for what is queued now: then it opens for the next run (`next_run`, once its last text part is done), or not at all (`leave`: a migration that must finish, and a queued job, whose retry would be that next run). */
  waiting?: 'next_run' | 'leave';
  /** `stale`: the caller rebuilds the incomplete image pages next, so they count neither as blocked nor as failed here. */
  imagesFollow?: boolean;
  /**
   * #5885: a `stale` drain also embeds stale takes (missing, claim-drifted or
   * other-model vectors). Unset follows `takes.auto_embed` / GBRAIN_EMBED_TAKES
   * (default on); the embedding-model migration drain passes true.
   */
  takes?: boolean;
}

/**
 * Structured result from a library-level embed run.
 *
 * In dryRun mode, `embedded = 0` and `would_embed` holds the count of
 * stale chunks that WOULD have been sent to the embedding model. In
 * non-dryRun mode, `embedded` holds the real count and `would_embed = 0`.
 * `skipped` counts chunks that already had embeddings (nothing to do).
 */
export interface EmbedResult {
  /** Chunks newly embedded in this run (0 in dryRun). */
  embedded: number;
  /** Chunks with pre-existing embeddings, skipped. */
  skipped: number;
  /** Chunks that would be embedded if not for dryRun (0 in non-dryRun). */
  would_embed: number;
  /** #5289 dryRun: signature-stale chunks whose current-space vectors are only restamped. */
  would_restamp?: number;
  /** Total chunks considered across all processed pages. */
  total_chunks: number;
  /** Number of pages processed (whether or not they had stale chunks). */
  pages_processed: number;
  /**
   * #3037: chunks that FAILED to embed this run (batch failures + per-chunk
   * isolation failures). Callers must not read total silence as success:
   * `src/cli.ts` turns `failures > 0` into a non-zero exit verdict (mirrors
   * the `import` errors>0 guard), and structured consumers (--json, minion
   * handlers) can surface it. 0 on a clean run. Additive field.
   */
  failures: number;
  /**
   * #3037: up to 10 `slug: error-message` samples of what failed, so the
   * operator gets a diagnosis without scrolling stderr. Capped so a
   * corpus-wide outage doesn't bloat structured output. Additive field.
   */
  failure_samples: string[];
  /**
   * SUP-3874 heals performed this run (oversized chunks split in place).
   * Also feeds the stall watchdog's progress key: a mass-heal prelude is
   * real forward progress, so it must not read as a stall. Additive field.
   */
  healed_splits?: number;
  /** Pages whose text projection this run rebuilt before the drain. Progress for the stall watchdog, as above. */
  projections_rebuilt?: number;
  /** True if this run was a dry-run. */
  dryRun: boolean;
  /**
   * Chunkless-page safety net (`--stale` only): pages with non-empty
   * content but zero `content_chunks` rows that this run chunked (or, in
   * dryRun, would chunk) so their new NULL-embedding chunks fold into the
   * SAME pass. 0 on a healthy brain. Additive field — see
   * `ChunklessPageRow` for the detection rationale.
   */
  chunkless_pages_healed: number;
  /**
   * Set when a single-flight run did NO work because another backfill holds
   * the per-source embed lock. A hard-killed (SIGKILL/crash) run leaves its
   * lock behind for up to EMBED_BACKFILL_LOCK_TTL_MIN — callers that promise
   * "re-run to resume" (migrate embeddings) use this to say so instead of
   * misreporting embed failures.
   */
  lock_skipped?: boolean;
  /** #13396: where an `all` run ended: pages done, still owed, and left out on purpose. */
  all_run?: EmbedAllOutcome;
  /** #6529: the image sweep a `--stale` run on a multimodal install made after its text (core/embed-stale-images.ts). */
  images?: StaleImageSweepResult;
  /**
   * Set when the single-flight lock heartbeat discovered the lock was stolen
   * (refresh matched 0 rows) or kept erroring: mutual exclusion is gone, so
   * the drain ABORTED with partial progress banked rather than racing the
   * new holder. Resumable — re-run the same command once the other holder
   * finishes (the fenced refresh means we can never steal it back silently).
   */
  lock_lost?: boolean;
  /**
   * E1 (paced-backfill): end-of-run pacing telemetry. Present ONLY when pacing
   * was active (enabled bundle). The number the operator could not get from an
   * external wrapper ("zero pauses" ≠ "queue safe").
   */
  pacing?: {
    maxConcurrency: number;
    /** In-band latency samples folded into the EWMA. */
    samples: number;
    /** Final EWMA of observed DB-op latency (ms), or null if no samples. */
    ewmaMs: number | null;
    /** Cumulative cooperative-sleep time (ms). */
    totalSleptMs: number;
    /** Number of cooperative sleeps. */
    sleeps: number;
    /** High-water mark of acquirers blocked on the permit (sync path). */
    maxWaiters: number;
  };
  /**
   * #4599: set when the progress-keyed stall watchdog aborted the drain (no
   * successful embed progress for GBRAIN_EMBED_STALL_ABORT_SECONDS). The
   * watchdog already released the single-flight locks and flushed the
   * summary; partial progress is banked and the run is resumable. Error
   * RESULT, not a throw (X6): the CLI wrapper maps it to a non-zero exit;
   * minion handlers throw via `assertEmbedNotStalled` to fail the job.
   * `failures`/`failure_samples` also carry a stall entry so existing
   * failures>0 consumers surface it unchanged.
   */
  /** `wrong_width` (#12110): the provider's vectors don't fit the brain's column, so the run stopped at the first one. */
  reason?: 'stall_timeout' | 'time_budget' | 'cost_cap' | 'wrong_width' | 'ask_first';
  /** With `reason: 'time_budget'` (src/core/embed-budget-stop.ts): stale chunks left and the command that finishes them. */
  remaining_stale?: number;
  /** With `reason: 'time_budget'`: image pages the run had no time left for. */
  remaining_images?: number;
  resume_command?: string;
  /** With `reason: 'cost_cap'` (src/core/embed-cost-cap.ts): the approved cap, what the run spent, and the refusal's reason. */
  cap_usd?: number;
  spent_usd?: number;
  budget_reason?: string;
  /** #5885: the takes pass of a `stale` drain, when it ran. Its failures are also counted in `failures`. */
  takes?: EmbedTakesResult;
  /** #7117: the content-drift sweep of a `stale` drain (core/content-drift-sweep.ts): counts, cursor, pass state, error. */
  content_drift?: ContentDriftSweepStatus;
}

/**
 * Library-level embed. Throws on validation errors; per-page embed failures
 * are logged to stderr but do not throw (matches the existing CLI semantics
 * for batch runs). Safe to call from Minions handlers — no process.exit.
 *
 * Returns EmbedResult with accurate counts so callers (runCycle, sync
 * auto-embed step) can report embeddings in their own structured output.
 */
/**
 * Tagged error class thrown when the schema column dim disagrees with
 * the gateway's resolved dim. Caught by `runEmbed` (the CLI wrapper) to
 * emit a paste-ready recipe instead of raw Postgres errors page by page.
 *
 * v0.37 fix wave (Lane D.2 + CDX2-9). Pre-fix the worker pool ran the
 * whole queue past the first dim mismatch because per-page errors were
 * silently logged + skipped. Now `runEmbedCore` pre-flights at entry +
 * the worker pool catches per-page mismatches and surfaces them.
 */
export class EmbeddingDimMismatchError extends Error {
  readonly kind = 'embedding_dim_mismatch' as const;
  constructor(public readonly recipeMessage: string) {
    super(recipeMessage);
    this.name = 'EmbeddingDimMismatchError';
  }
}

/**
 * Pre-flight check: read the actual schema column dim and compare to the
 * gateway's resolved dim. Throws `EmbeddingDimMismatchError` on mismatch
 * so the entry-point catch surfaces the recipe. Catches the headline
 * fresh-install bug class at the very first invocation instead of letting
 * the worker pool hammer N pages with raw 22000 errors.
 */
async function preflightDimMismatch(engine: BrainEngine, dryRun: boolean): Promise<void> {
  if (dryRun) return; // dry-run never embeds, no risk
  const { readContentChunksEmbeddingDim, embeddingMismatchMessage } = await import('../core/embedding-dim-check.ts');
  const { getEmbeddingDimensions, getEmbeddingModel } = await import('../core/ai/gateway.ts');
  let existing;
  try {
    existing = await readContentChunksEmbeddingDim(engine);
  } catch {
    return; // probe failure shouldn't block embed; the worker pool will surface real errors
  }
  if (!existing.exists || existing.dims === null) return;
  let resolvedDims: number;
  let resolvedModel: string;
  try {
    resolvedDims = getEmbeddingDimensions();
    resolvedModel = getEmbeddingModel();
  } catch {
    return; // gateway unconfigured — worker pool will error informatively
  }
  if (existing.dims === resolvedDims) return;
  const databasePath = (unwrapReadOnlyEngine(engine) as { _savedConfig?: { database_path?: string } })._savedConfig?.database_path;
  const recipe = embeddingMismatchMessage({
    currentDims: existing.dims,
    requestedDims: resolvedDims,
    requestedModel: resolvedModel,
    source: 'embed',
    engineKind: sqlEngineKind(engine.kind, 'gbrain embed'),
    databasePath,
  });
  throw new EmbeddingDimMismatchError(recipe);
}

export async function runEmbedCore(engine: BrainEngine, opts: EmbedOpts): Promise<EmbedResult> {
  // v0.37.10.0 T7 (D9): refuse cleanly when init persisted the deferred-setup
  // sentinel. Skipped in dryRun mode so plan-mode introspection still works.
  if (!opts.dryRun) {
    await assertBrainRowEmbeddingEnabled(engine, loadConfig());
  }

  // v0.41.6.0 D1: preflight embedding credentials. Skipped in dryRun mode
  // so plan-mode introspection still works (no provider calls needed).
  //
  // runEmbedCore is a LIBRARY function called from both the CLI (runEmbed)
  // and the cycle (runCycle's embed phase + autopilot-cycle handler). THROW
  // EmbeddingCredentialError so the cycle's per-phase try/catch can
  // gracefully fail-the-phase without killing the worker process. The CLI
  // wrapper at src/commands/embed.ts:runEmbed catches and exits.
  if (!opts.dryRun) {
    const { validateEmbeddingCreds } = await import('../core/embed-preflight.ts');
    validateEmbeddingCreds();
  }

  // v0.37.11.0 (Lane D.2): pre-flight dim-mismatch check. Catches the headline
  // fresh-install bug class before the worker pool spends 20 parallel calls
  // hitting raw Postgres dimension errors.
  await preflightDimMismatch(engine, !!opts.dryRun);

  const result: EmbedResult = {
    embedded: 0,
    skipped: 0,
    would_embed: 0,
    total_chunks: 0,
    pages_processed: 0,
    failures: 0,
    failure_samples: [],
    dryRun: !!opts.dryRun,
    chunkless_pages_healed: 0,
  };

  if (opts.slugs && opts.slugs.length > 0) {
    for (const s of opts.slugs) {
      if (isAborted(opts.signal) || result.reason === 'wrong_width') break; // #1737: stop the per-slug loop on abort
      try {
        await embedPage(engine, s, !!opts.dryRun, result, opts.sourceId, opts.signal, opts.quiet, opts.approvedPageCapUsd);
      } catch (e: unknown) {
        if (isAborted(opts.signal)) break; // shutdown, not a failure
        if (isAIInvocationPolicyError(e)) throw e;
        // #3037: a page-level error (not found, DB write) must not exit 0; chunk
        // failures are counted inside embedPage, this counts the page itself.
        recordFailure(result, 1, s, e);
        serr(`  Error embedding ${s}: ${e instanceof Error ? e.message : e}`);
      }
    }
    return result;
  }
  if (opts.all || opts.stale) {
    // E-2 (paced-backfill): CLI single-flight. Take the SAME per-source lock as
    // the embed-backfill minion handler so a hand-run backfill and a queued job
    // are mutually exclusive per source. Released in the finally below. An
    // `all` run always takes them (#13396). Skipped for dryRun and when the caller didn't opt in
    // (cycle / catch-up / sync-auto-embed callers never single-flight).
    //
    // Migration hardening: when the caller ALREADY holds the locks
    // (opts.heldLocks — the migrate-embeddings orchestrator acquires them
    // before the schema transition), use those instead of re-acquiring — a
    // re-acquire would always fail against our own holder and misreport
    // lock_skipped. Ownership stays with the caller (no release here).
    const sfLocks: DbLockHandle[] = [];
    const callerHeld = opts.heldLocks !== undefined && opts.heldLocks.length > 0;
    const everyPage = !!opts.all && !opts.stale;
    if (callerHeld === false && !opts.dryRun && (everyPage || (opts.singleFlight && opts.stale))) {
      const { locks, busy } = await takeBackfillLocks(engine, opts.sourceId, everyPage);
      if (busy !== undefined) {
        serr(`  [embed] another backfill is already running for source "${busy}"; skipping (single-flight).`);
        result.lock_skipped = true;
        if (everyPage) recordFailure(result, 1, '<embed --all>', new Error(`another embedding run is active for source "${busy}", so nothing was embedded; run the same command again when it has finished`));
        return result;
      }
      sfLocks.push(...locks);
    }

    // Lock heartbeat (round-2 C3/#5): the TTL is 60 minutes and million-chunk
    // drains run longer, so without refresh another process could steal the
    // lock mid-drain and mutual exclusion silently ends. Refresh every 5
    // minutes; a refresh that returns false (fenced predicate matched 0 rows
    // = stolen/released) or that keeps THROWING (3 consecutive transient
    // errors) aborts the drain — continuing without the lock is the one
    // thing this machinery exists to prevent. Covers both our own sfLocks
    // and caller-held locks (the migration's).
    const activeLocks: DbLockHandle[] = callerHeld ? [...(opts.heldLocks ?? [])] : sfLocks;
    const lockAbort = new AbortController();
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let heartbeatTickAbort: AbortController | undefined;
    let stoppingHeartbeat = false;
    const stopHeartbeat = (): void => {
      stoppingHeartbeat = true;
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      if (heartbeatTickAbort && !heartbeatTickAbort.signal.aborted) {
        heartbeatTickAbort.abort();
      }
    };
    // Test seam: default 5 min; tests shrink it to exercise the loss path.
    const heartbeatMs = Number(process.env.GBRAIN_EMBED_LOCK_HEARTBEAT_MS) > 0
      ? Number(process.env.GBRAIN_EMBED_LOCK_HEARTBEAT_MS)
      : 5 * 60 * 1000;
    const heartbeatTimeoutMs = Number(process.env.GBRAIN_EMBED_LOCK_HEARTBEAT_TIMEOUT_MS) > 0
      ? Number(process.env.GBRAIN_EMBED_LOCK_HEARTBEAT_TIMEOUT_MS)
      : DEFAULT_EMBED_LOCK_HEARTBEAT_TIMEOUT_MS;
    if (activeLocks.length > 0 && !opts.dryRun) {
      let consecutiveErrors = 0;
      let beating = false;
      heartbeat = setInterval(() => {
        if (beating) return; // a slow tick must not stack
        beating = true;
        void (async () => {
          const tickAbort = new AbortController();
          heartbeatTickAbort = tickAbort;
          let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(() => {
              tickAbort.abort();
              reject(new Error('refresh_timeout'));
            }, heartbeatTimeoutMs);
            (timeoutTimer as unknown as { unref?: () => void }).unref?.();
          });
          try {
            if (lockAbort.signal.aborted) return;
            for (const h of activeLocks) {
              const ok = await Promise.race([h.refresh({ signal: tickAbort.signal }), timeout]);
              if (!ok) {
                result.lock_lost = true;
                serr('  [embed] single-flight lock was stolen or released mid-run; aborting the drain (partial progress is banked — re-run to resume).');
                stopHeartbeat();
                lockAbort.abort();
                return;
              }
            }
            consecutiveErrors = 0;
          } catch {
            if (stoppingHeartbeat) return;
            consecutiveErrors += 1;
            if (consecutiveErrors >= 3) {
              result.lock_lost = true;
              serr('  [embed] lock heartbeat failed 3 consecutive times; aborting the drain rather than running without mutual exclusion.');
              stopHeartbeat();
              lockAbort.abort();
            }
          } finally {
            if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
            if (heartbeatTickAbort === tickAbort) heartbeatTickAbort = undefined;
            beating = false;
          }
        })();
      }, heartbeatMs);
      // Deliberately NOT unref'd: if the drain promise is lost (#4599 class),
      // the referenced interval keeps the process alive as a LOUD hang instead
      // of a silent exit-0 that leaks the single-flight locks. The per-tick
      // timeout timer above IS unref'd — the interval already anchors the
      // event loop, so the 30s tick timeout must not extend process lifetime
      // past stopHeartbeat().
    }
    const drainSignal = anySignal(lockAbort.signal, opts.signal);

    // Resolve DB-contention pacing (env > config > bundle; env is the
    // incident escape hatch). dryRun skips it — no writes to pace. A
    // disabled bundle yields a no-op pacer (zero overhead on the hot path).
    let pacer: DbPacer = createNoopPacer();
    let paceMaxConcurrency: number | undefined;
    if (!opts.dryRun) {
      try {
        const cfg = await loadPaceModeConfig(engine);
        const { envMode, envOverrides } = readPaceEnv();
        // Codex P2: an interactive CLI flag (--pace) is the most immediate
        // intent and sits at the per-call tier (beats env). But a flag
        // SERIALIZED into a background job payload must sit at the CONFIG tier
        // so GBRAIN_PACE_* on the worker can still override it at execution
        // (incident escape hatch). paceFromBackground distinguishes the two.
        const fromBg = !!opts.paceFromBackground;
        const knobs = resolvePaceMode({
          mode: fromBg ? (opts.pace?.perCallMode ?? cfg.mode) : cfg.mode,
          configOverrides: fromBg
            ? { ...cfg.configOverrides, ...(opts.pace?.perCall ?? {}) }
            : cfg.configOverrides,
          envMode,
          envOverrides,
          perCallMode: fromBg ? undefined : opts.pace?.perCallMode,
          perCall: fromBg ? undefined : opts.pace?.perCall,
        });
        if (knobs.enabled) {
          pacer = createDbPacer({ bundle: knobs });
          paceMaxConcurrency = knobs.maxConcurrency;
        }
      } catch {
        // Fail-open: pacing must never break a backfill.
        pacer = createNoopPacer();
      }
    }
    // Shared end-of-drain cleanup: heartbeat stop, pacing summary flush,
    // single-flight lock release (self-acquired only — caller-held locks stay
    // with the caller per the heldLocks contract). Idempotent so the normal
    // drain finally and the #4599 stall watchdog path can both call it: the
    // stall path must never rely on a dead drain's finally (X5), and a
    // late-resolving drain must not double-release after the watchdog cleaned
    // up. Never throws (all steps best-effort).
    let drainCleanupDone = false;
    const flushAndRelease = async (): Promise<void> => {
      if (drainCleanupDone) return;
      drainCleanupDone = true;
      stopHeartbeat();
      try {
        // E1: surface pacing telemetry (human + structured) when pacing was on.
        const snap = pacer.snapshot();
        if (snap.enabled) {
          result.pacing = {
            maxConcurrency: snap.maxConcurrency,
            samples: snap.sampleCount,
            ewmaMs: snap.ewmaMs,
            totalSleptMs: snap.totalSleptMs,
            sleeps: snap.sleepCount,
            maxWaiters: snap.maxWaiters,
          };
          serr(
            `  [embed] pacing: cap=${snap.maxConcurrency} samples=${snap.sampleCount} ` +
              `ewma=${snap.ewmaMs === null ? 'n/a' : Math.round(snap.ewmaMs) + 'ms'} ` +
              `slept=${snap.totalSleptMs}ms/${snap.sleepCount}`,
          );
        }
        pacer.dispose();
      } catch { /* telemetry must never block cleanup */ }
      // E-2: release single-flight locks (reverse order). Best-effort; the
      // lock TTL is the backstop if a release fails.
      for (const h of sfLocks.reverse()) {
        try { await h.release(); } catch { /* best-effort; TTL covers it */ }
      }
    };

    // #4599: progress-keyed stall watchdog (mirror of sync's #1950 — see
    // src/core/embed-stall.ts for the two-clock design and the operator
    // notes). Armed for real drains only; dryRun never embeds so "no
    // successful progress" is its normal state, and 0/negative disables.
    let takesEmbedded = 0;
    const stallSeconds = opts.dryRun ? 0 : resolveEmbedStallAbortSeconds();
    const watchdog = stallSeconds > 0
      ? createEmbedStallWatchdog({
          thresholdSeconds: stallSeconds,
          // Heals count as forward progress: a corpus-wide oversize-heal
          // prelude (thousands of getChunks+upsertChunks before the first
          // embed) is healthy work, not a stall — without this it would
          // abort deterministically at the same point on every resume.
          readProgress: () => result.embedded + (result.healed_splits ?? 0) + (result.projections_rebuilt ?? 0) + result.chunkless_pages_healed + takesEmbedded,
        })
      : undefined;

    // The drain runs as a captured promise so the watchdog can RACE it: a
    // wedged drain (#4599 class — lost promise, abort-ignoring HTTP call)
    // never returns, so awaiting it directly would also never return. Errors
    // are captured, not thrown, so a post-stall late rejection can never
    // become an unhandled rejection.
    let drainError: { err: unknown } | undefined;
    const drain = (async () => {
      try {
        await withChunkStatisticsRefresh(engine, () => opts.dryRun || isAborted(drainSignal) ? 0 : result.embedded, () => embedAll(engine, !!opts.stale, !!opts.dryRun, result, opts.onProgress, opts.sourceId, {
          batchSize: opts.batchSize,
          priority: opts.priority,
          catchUp: opts.catchUp,
          pacer,
          paceMaxConcurrency,
          quiet: opts.quiet,
          includeNullSignature: opts.includeNullSignature,
          assertOwned: opts.assertOwned, startOnlyIf: opts.startOnlyIf, startedAt: opts.startedAt, imagesFollow: opts.imagesFollow, waiting: opts.waiting,
          allAsk: opts.allAsk,
        }, drainSignal));
        if (opts.stale && !isAborted(drainSignal) && result.reason !== 'wrong_width' && result.reason !== 'ask_first') await embedTakesForStaleDrain(engine, {
          dryRun: !!opts.dryRun, signal: drainSignal, sourceId: opts.sourceId, assertOwned: opts.assertOwned, quiet: opts.quiet,
          takes: opts.takes, onProgress: (_done, _total, embedded) => { takesEmbedded = embedded; },
        }, result);
      } catch (e) {
        // A heartbeat-triggered abort is a clean, resumable stop (lock_lost is
        // already set + explained on stderr) — not an error to propagate.
        if (!(result.lock_lost && e instanceof AbortError)) drainError = { err: e };
      } finally {
        await flushAndRelease();
      }
    })();

    if (!watchdog) {
      await drain;
      if (drainError) throw drainError.err;
      return result;
    }
    let outcome: 'drained' | 'stalled';
    let stallInfo: EmbedStallInfo | undefined;
    try {
      outcome = await Promise.race([
        drain.then(() => 'drained' as const),
        watchdog.stalled.then((info) => {
          stallInfo = info;
          return 'stalled' as const;
        }),
      ]);
    } finally {
      watchdog.stop();
    }
    if (outcome === 'drained') {
      if (drainError) throw drainError.err;
      return result;
    }

    // Stall fired. The drain may be dead — perform the watchdog's OWN bounded
    // cleanup (X5/T5) instead of waiting on the drain's finally: abort
    // whatever is still listening, release the single-flight locks via the
    // direct engine-backed handles, flush the summary, and return an error
    // RESULT (X6 — no process.exit below the CLI layer). If cleanup itself
    // wedges (same dead pool), the ~10s deadline forces the return and the
    // lock TTL is the backstop. A late-resolving drain finds
    // drainCleanupDone=true and skips.
    const apiNote = stallInfo?.msSinceLastApiResponse == null
      ? 'no embedding-API responses observed this run (drain wedged before/inside a call)'
      : `last embedding-API response ${Math.round(stallInfo.msSinceLastApiResponse / 1000)}s ago ` +
        '(alive but not succeeding — retry storms trip this by design)';
    serr(
      `  [embed] no successful embed progress for ${stallSeconds}s — aborting (stall watchdog, refs #4599); ${apiNote}. ` +
        `Partial progress is banked (embedded=${result.embedded}); single-flight locks released; re-run to resume. ` +
        'Tune via GBRAIN_EMBED_STALL_ABORT_SECONDS (0 disables).',
    );
    lockAbort.abort();
    // Deadline timer is REFERENCED on purpose: after stop()/stopHeartbeat it
    // may be the only live handle — unref'ing it could let a wedged cleanup
    // become a silent exit-0 instead of reaching the force path.
    let cleanupDeadline: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      flushAndRelease(),
      new Promise<void>((r) => { cleanupDeadline = setTimeout(r, EMBED_STALL_CLEANUP_DEADLINE_MS); }),
    ]);
    if (cleanupDeadline !== undefined) clearTimeout(cleanupDeadline);
    if (!drainCleanupDone) {
      serr('  [embed] stall cleanup exceeded its deadline; lock TTL is the release backstop.');
    }
    recordFailure(
      result,
      1,
      '<stall-watchdog>',
      new Error(`stall_timeout: no successful embed progress for ${stallSeconds}s`),
    );
    result.reason = 'stall_timeout';
    return result;
  }
  if (opts.slug) {
    await embedPage(engine, opts.slug, !!opts.dryRun, result, opts.sourceId, opts.signal, opts.quiet, opts.approvedPageCapUsd);
    return result;
  }
  throw new Error('No embed target specified. Pass { slug }, { slugs }, { all }, or { stale }.');
}

/**
 * Parse the `--pace` family from a CLI arg list. Returns ONLY the explicit
 * overrides (CX5: never the full resolved bundle) so they can be serialized
 * into a background-job payload and re-resolved (env > config > bundle) at
 * execution. Returns undefined when no pace flag is present.
 *
 * Recognized: `--pace` (bare ⇒ balanced), `--pace=<mode>`,
 * `--pace-max-concurrency=<n>` / `--pace-max-concurrency <n>`.
 */
export function parsePaceArgs(
  args: string[],
): { perCallMode?: string; perCall?: PaceKeyOverrides } | undefined {
  let perCallMode: string | undefined;
  let perCall: PaceKeyOverrides | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--pace') {
      perCallMode = 'balanced';
    } else if (a.startsWith('--pace=')) {
      perCallMode = a.slice('--pace='.length) || 'balanced';
    } else if (a.startsWith('--pace-max-concurrency=')) {
      const n = parseInt(a.slice('--pace-max-concurrency='.length), 10);
      if (Number.isFinite(n) && n >= 1) (perCall ??= {}).maxConcurrency = n;
    } else if (a === '--pace-max-concurrency') {
      const n = parseInt(args[i + 1] ?? '', 10);
      if (Number.isFinite(n) && n >= 1) (perCall ??= {}).maxConcurrency = n;
      i++; // consume the value token so positional parsing can't read it as a slug (Codex P2)
    }
  }
  if (perCallMode === undefined && perCall === undefined) return undefined;
  return { ...(perCallMode !== undefined && { perCallMode }), ...(perCall && { perCall }) };
}

/**
 * Keyless brains: does this invocation qualify for the stale-mode CLEAN
 * refusal (zero-failure result → exit 0)? The documented always-current chain
 * for external agent schedulers is `gbrain sync ... && gbrain embed --stale`
 * (docs/guides/live-sync.md, INSTALL_FOR_AGENTS.md Step 7) — a hard exit 1
 * here broke that chain on every brain installed keyless (init's no-embedding
 * mode), which docs/operations/headless-install.md calls a first-class
 * supported end state whose embed paths "refuse cleanly". Same class as
 * sync's resolveNoEmbed sentinel (sync.ts), same remedy. Deliberately NARROW:
 * only the stale spelling (the chain's). An explicit slug, a slugs list, or
 * the all flag is an explicit request for something impossible on a keyless
 * brain and keeps exiting 1 via EmbeddingDisabledError. Note the slugs-list
 * exclusion mirrors the dispatch precedence below: a slugs flag wins over
 * stale, so a combined invocation is an explicit-slugs run, not a stale run.
 */
export function isKeylessStaleRefusal(args: string[], embeddingDisabled: boolean | undefined): boolean {
  return args.includes('--stale')
    && !args.includes('--all')
    && !args.includes('--slugs')
    && !args.includes('--dry-run')
    && embeddingDisabled === true;
}

/** The `--slugs` list: the arguments after it up to the next flag, so `--slugs a b --max-usd 1` never reads `1` as a slug. */
function slugsAfter(args: readonly string[], at: number): string[] {
  const end = args.findIndex((a, i) => i > at && a.startsWith('--'));
  return args.slice(at + 1, end < 0 ? undefined : end);
}

export async function runEmbed(engine: BrainEngine, args: string[], selectedConfig: GBrainConfig | null = null,
  /** The CLI's consent outcome (src/cli/commands/embed.ts); its cap meters the run (fix wave 13 P1.18). */
  consent: { authorization: Authorization | null; plan?: EmbedBackfillPlan; startOnlyIf?: EmbedOpts['startOnlyIf'] } | null = null): Promise<EmbedResult | EmbedFactsResult | StaleImageSweepResult | undefined> {
  if (args.includes('--facts')) {
    const result = await embedStaleFacts(engine, parseFactEmbedArgs(args), selectedConfig);
    if (!jsonRequested(args)) console.log(JSON.stringify(result, null, 2));
    if (result.refused_oversized) serr(refusedFactsLine(result)!);
    return result;
  }
  // Keyless clean refusal — see isKeylessStaleRefusal. Checked BEFORE the
  // background block so we never queue a job that can only fail. stderr only;
  // stdout stays empty like every other embed outcome (embed has no JSON
  // result surface — do not invent one here).
  const keylessConfig = loadConfig();
  if (isKeylessStaleRefusal(args, keylessConfig?.embedding_disabled)) {
    const enable = (await import('../core/readiness.ts')).embeddingEnablement(keylessConfig!).argv ?? ['gbrain', 'init', '--force', '--embedding-model', '<provider:model>'];
    process.stderr.write('[embed] Embeddings are disabled on this brain (keyless install), so there are no vectors to compute. Keyword search covers every chunked page; '
      + 'pages an older version skipped for size become keyword-searchable with gbrain reindex --oversized (free). '
      + `Turn on semantic search (pages and facts are kept): ${(await import('../core/agent-output.ts')).shellQuote(enable)}\n`);
    return {
      embedded: 0, skipped: 0, would_embed: 0, total_chunks: 0,
      pages_processed: 0, failures: 0, failure_samples: [], dryRun: false,
      chunkless_pages_healed: 0,
    };
  }

  if (args.includes('--held')) {
    const held = await heldEmbedArgv(engine, args, currentEmbeddingSignature(), args.includes('--json') ? serr : slog,
      consent?.authorization?.via === 'tty_prompt' || args.includes('--yes') ? consent?.authorization?.cap_usd ?? 'auto' : undefined);
    return 'argv' in held ? runEmbed(engine, held.argv, selectedConfig, consent) : held;
  }
  const authorization = consent?.authorization ?? null;
  // Read as the consent did (src/cli/commands/embed.ts): nothing after `--` is a flag.
  const flags = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
  const continueRun = consent?.plan?.continue_run ?? undefined;
  const startOver = flags.includes('--start-over');
  const costCap = args.includes('--dry-run') || authorization?.cap_usd == null ? null : embedCostCap(authorization.cap_usd, authorization.cap_source, consent?.plan?.pricingOverrides ?? await loadPricingOverrides(engine));
  if (authorization && !costCap && !args.includes('--dry-run') && !args.includes('--background') && !embedSpendShown()) return showEmbedSpend(consent?.plan?.pricingOverrides ?? await loadPricingOverrides(engine), () => runEmbed(engine, args, selectedConfig, consent));
  if (args.includes('--images')) return (await import('../core/embed-stale-images.ts')).runEmbedStaleImagesCli(engine, args, costCap, consent?.plan?.imagePlan); // lazy: keeps import-file out of embed's graph
  // v0.36+ T7: --background submits via Minion queue, returns job_id to
  // stdout, exits. Same semantics in TTY and cron (D9).
  const { embedSlugTarget } = await import('./embed-slug-args.ts');
  // The page of a single-page run; undefined when a flag names the pages. A run with neither is refused before it is queued.
  const pageTarget = (): string | undefined => {
    if (args.includes('--slugs') || flags.includes('--all') || args.includes('--stale')) return undefined;
    const slug = embedSlugTarget(args);
    if (!slug) {
      serr('Usage: gbrain embed [<slug>|--all [--start-over]|--stale|--slugs s1 s2 ...|--held] [--dry-run] [--batch-size N] [--priority recent] [--catch-up] [--include-null-signature] [--yes | --max-usd N] | --stale --images (gbrain embed --help: paid runs need the user\'s approval)');
      process.exit(1);
    }
    return slug;
  };
  if (args.includes('--background')) {
    const slug = pageTarget();
    const { maybeBackground } = await import('../core/cli-options.ts');
    const { jobSpendAuthorization } = await import('../core/minions/spend-authorization.ts');
    const backgrounded = await maybeBackground({
      engine,
      args,
      jobName: 'embed',
      paramBuilder: (cleanArgs) => {
        const slugsI = cleanArgs.indexOf('--slugs');
        const srcI = cleanArgs.indexOf('--source');
        const bsI = cleanArgs.indexOf('--batch-size');
        const bsRaw = bsI >= 0 ? parseInt(cleanArgs[bsI + 1] ?? '', 10) : NaN;
        const prI = cleanArgs.indexOf('--priority');
        return {
          all: flags.includes('--all') && !startOver && continueRun === undefined, // the handler reads the run instead
          stale: cleanArgs.includes('--stale'),
          ...(startOver && { startOver: true }),
          ...(continueRun !== undefined && { continueRun }),
          noImages: cleanArgs.includes('--no-images'),
          dryRun: cleanArgs.includes('--dry-run'),
          slugs: slugsI >= 0 ? slugsAfter(cleanArgs, slugsI) : undefined,
          ...(slug !== undefined && { slug }),
          sourceId: srcI >= 0 ? cleanArgs[srcI + 1] : undefined,
          // Background parity (D7): these four used to be silently DROPPED,
          // degrading the documented recovery command to a plain stale run.
          catchUp: cleanArgs.includes('--catch-up'),
          includeNullSignature: cleanArgs.includes('--include-null-signature'),
          ...(Number.isFinite(bsRaw) && bsRaw > 0 && { batchSize: Math.min(10_000, bsRaw) }),
          ...(prI >= 0 && cleanArgs[prI + 1] === 'recent' && { priority: 'recent' }),
          // CX1+CX5: carry explicit pace overrides into the `embed` job payload
          // (the job name CLI --background actually submits). The handler
          // re-resolves env > config > bundle at execution.
          ...(parsePaceArgs(cleanArgs) && { pace: parsePaceArgs(cleanArgs) }),
        };
      },
      source: 'cli',
      // #13396: the job answers the request as made at the price question; each --start-over is a request of its own.
      ...(flags.includes('--all') && { unkeyed: { allAskedAt: consent?.plan?.asked_at }, afterCompleted: startOver }),
      // Fix wave 13 P1.18: the approval travels on the row; the worker meters the job under its cap.
      ...(authorization ? { spendAuthorization: jobSpendAuthorization(authorization, { command: 'embed', of: 1, argv: ['gbrain', 'embed', ...(consent?.plan?.continue_argv ?? args).filter(a => a !== '--yes')] }) } : {}),
    });
    if (backgrounded) return;
    // PGLite runs inline: meter it like any foreground run.
    return runEmbed(engine, args.filter(a => a !== '--background'), selectedConfig, consent);
  }

  const slugsIdx = args.indexOf('--slugs');
  const all = flags.includes('--all');
  const stale = args.includes('--stale');
  const dryRun = args.includes('--dry-run');
  // v0.31.12: --source <id> scopes to a single source.
  const sourceIdx = args.indexOf('--source');
  const sourceId = sourceIdx >= 0 ? args[sourceIdx + 1] : undefined;
  // v0.41.18.0 (A13): --batch-size N, --priority recent, --catch-up flags.
  const batchSizeIdx = args.indexOf('--batch-size');
  const batchSizeRaw = batchSizeIdx >= 0 ? args[batchSizeIdx + 1] : undefined;
  const batchSize = batchSizeRaw ? Math.max(1, Math.min(10_000, parseInt(batchSizeRaw, 10) || 0)) : undefined;
  const priorityIdx = args.indexOf('--priority');
  const priorityRaw = priorityIdx >= 0 ? args[priorityIdx + 1] : undefined;
  const priority = priorityRaw === 'recent' ? 'recent' as const : undefined;
  const catchUp = args.includes('--catch-up');
  // #3391: re-embed pages that predate the embedding_signature stamp too.
  const includeNullSignature = args.includes('--include-null-signature');
  const pace = parsePaceArgs(args);

  let opts: EmbedOpts;
  let allRun: string | undefined;
  if (slugsIdx >= 0) {
    const approvedPageCapUsd = await heldApprovalUsd(engine, args);
    opts = { slugs: slugsAfter(args, slugsIdx), dryRun, sourceId, batchSize, priority, catchUp, ...(approvedPageCapUsd !== undefined && { approvedPageCapUsd }) };
  } else if (all || stale) {
    // E-2: CLI-only single-flight for stale runs (the minion path locks itself).
    opts = { all, stale, dryRun, sourceId, batchSize, priority, catchUp, ...(pace && { pace }), ...(stale && { singleFlight: true }), ...(all && { allAsk: { askedAt: consent?.plan?.asked_at, startOver, continueRun, onRun: startedAt => { allRun = startedAt; } } }), ...(includeNullSignature && { includeNullSignature: true }), startOnlyIf: consent?.startOnlyIf, ...(authorization && authorization.via !== 'tokenmax' && { waiting: 'next_run' as const }) };
  } else {
    opts = { slug: pageTarget(), dryRun, sourceId, batchSize, priority, catchUp };
  }

  // CLI path: wire a reporter so --progress-json / --quiet / TTY rendering
  // all work. Minion handlers call runEmbedCore directly with their own
  // onProgress (see jobs.ts).
  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
  let progressDone: number | null = null;
  opts.onProgress = (done, total) => {
    if (progressDone === null) progress.start('embed.pages', total); else progress.setTotal?.(total);
    progress.tick(done - (progressDone ?? 0)); progressDone = done;
  };

  if (costCap) opts.signal = costCap.signal;
  try {
    const runText = (part: Partial<EmbedOpts> = {}) => {
      const run = () => runEmbedCore(engine, { ...opts, ...part, ...(part.quiet && { onProgress: undefined }) });
      return costCap ? costCap.metered(run) : run();
    };
    // #6529: a multimodal install also rebuilds its image pages, inside the same cap and time budget (lazy: keeps import-file out of embed's graph).
    const withImages = stale && !all && slugsIdx < 0 && !args.includes('--no-images') && (!consent?.plan || consent.plan.imagePlan);
    const result = withImages ? await (await import('../core/embed-stale-images.ts')).runTextThenImages(engine, { sourceId, dryRun, costCap, frozenPlan: consent?.plan?.imagePlan,
      budgetMs: embedTimeBudgetMs(catchUp), resumeCommand: embedCatchUpCommand({ sourceId, includeNullSignature }) }, runText) : await runText();
    if (progressDone !== null) progress.finish();
    const capped = costCap?.hit();
    if (capped) {
      noteEmbedCostStop(result, capped, allRun ? embedAllContinueArgs(args, allRun) : args);
      (args.includes('--json') ? serr : slog)(embedCostStopVerdict(result, capped));
      return result;
    }
    // #3037: loud end-of-run summary so failures are visible even when the
    // per-page stderr lines scrolled away. cli.ts turns failures>0 into a
    // non-zero exit verdict.
    if (result.failures > 0) {
      serr(`[embed] ${result.failures} chunk(s) failed to embed. First error: ${result.failure_samples[0] ?? 'unknown'}`);
    }
    // #4599 (X6): the stall watchdog returns an error RESULT from core; ONLY
    // this CLI wrapper maps it to a hard non-zero process exit. Hard exit on
    // purpose: the wedged drain may hold handles that would keep an exited-
    // verdict process alive forever. The watchdog already released the
    // single-flight locks and flushed the summary.
    if (result.reason === 'stall_timeout') {
      serr('[embed] exiting non-zero: stall watchdog aborted the drain (reason: stall_timeout); partial progress banked — re-run to resume.');
      process.exit(1);
    }
    // A budget stop with work left is partial: verdict on stdout, and
    // src/cli/commands/embed.ts exits with BUDGET_STOP_EXIT_CODE.
    if (result.reason === 'time_budget') slog(embedBudgetStopVerdict(result));
    return result;
  } catch (e) {
    if (progressDone !== null) progress.finish();
    const capped = costCap?.hit();
    if (capped) {
      const stopped: EmbedResult = { embedded: 0, skipped: 0, would_embed: 0, total_chunks: 0, pages_processed: 0, failures: 0, failure_samples: [], dryRun: false, chunkless_pages_healed: 0 };
      noteEmbedCostStop(stopped, capped, allRun ? embedAllContinueArgs(args, allRun) : args);
      (args.includes('--json') ? serr : slog)(embedCostStopVerdict(stopped, capped));
      return stopped;
    }
    if (args.includes('--json')) process.exit(writeCliError(e, 'embed', { json: true })); // D2: one v1 envelope on stdout
    // v0.41.6.0 D1: preflight throws EmbeddingCredentialError; surface the
    // paste-ready userMessage instead of the bare exception text.
    const { EmbeddingCredentialError } = await import('../core/embed-preflight.ts');
    if (e instanceof EmbeddingCredentialError) {
      serr('');
      serr(e.userMessage);
      serr('');
    } else if (e instanceof EmbeddingDimMismatchError) {
      // D.2: surface dim-mismatch failures with the paste-ready recipe
      // instead of the raw Postgres error message.
      serr('\n' + e.recipeMessage + '\n');
    } else {
      serr(e instanceof Error ? e.message : String(e));
    }
    process.exit(1);
  }
}

/**
 * Wave B: embed a segmented page's vector-less live rows (all of them with `all`)
 * by keyset (`embedSegmentedPage`), never through its body or a whole-page
 * chunk read. A dry run only counts those rows.
 */
async function embedSegmented(engine: BrainEngine, page: SegmentedEmbedPage, result: EmbedResult,
  opts: { dryRun: boolean; signal?: AbortSignal; signature?: string; approvedCapUsd?: number; all?: boolean; isDone?: (column: string) => Promise<boolean> }): Promise<void> {
  if (opts.dryRun) {
    const counts = await countSegmentedEmbedRows(engine, page.id);
    result.total_chunks += counts.total;
    result.would_embed += opts.all ? counts.total : counts.stale;
    result.pages_processed++;
    return;
  }
  try {
    const done = await embedSegmentedPage(engine, page, { embedFn: (texts, o) => embedBatchWithBackoff(texts, o),
      signal: opts.signal, signature: opts.signature, approvedCapUsd: opts.approvedCapUsd, all: opts.all, isDone: opts.isDone });
    result.embedded += done.embedded;
    const stamp = done.complete ? await resolveProvenanceStamp(engine, opts.signature) : undefined;
    if (stamp) await stampIfPageProvenanceComplete(engine, page.slug, page.source_id, stamp);
    if (done.failure !== undefined) throw done.failure;
    if (done.stopped === 'page_moved') recordFailure(result, 1, page.slug, EMBED_UNAVAILABLE_MESSAGE);
  } catch (e: unknown) {
    if (isAborted(opts.signal) || isAIInvocationPolicyError(e)) throw e;
    recordFailure(result, 1, page.slug, e);
  }
  result.pages_processed++;
}

async function embedPage(
  engine: BrainEngine,
  slug: string,
  dryRun: boolean,
  result: EmbedResult,
  sourceId?: string,
  signal?: AbortSignal,
  quiet?: boolean,
  approvedPageCapUsd?: number,
) {
  const opts = sourceId ? { sourceId } : undefined;
  const initial = await engine.readPageSnapshot(slug, opts);
  if (!initial) {
    throw new Error(`Page not found: ${slug}`);
  }
  const segmented = await readSealedSegmentedEmbedPage(engine, initial.page, !dryRun);
  if (segmented) {
    if (isEmbedSkipped(initial.page.frontmatter)) { if (!quiet) serr(`  ${slug}: skipped (frontmatter.embed_skip set); its chunks stay keyword-searchable`); return; }
    await embedSegmented(engine, segmented, result, { dryRun, signal, signature: currentEmbeddingSignature() ?? undefined, approvedCapUsd: approvedPageCapUsd });
    return;
  }
  // #13556: a page whose rebuild is due is rebuilt from its unchanged body first; the vectors of unchanged chunks are kept.
  if (!dryRun && rebuildDue(initial.page)) await resealSafeChunks(engine, slug, initial.page.source_id).catch(error => { if (!(error instanceof PageRevisionConflictError)) throw error; });
  const origin = await readProjectionSnapshot(engine, slug, initial.page.source_id, { allowUnsealed: true, requireLiveSource: !dryRun });
  if (!origin || origin.snapshot.revision !== initial.revision || origin.snapshot.page.id !== initial.page.id
    || origin.snapshot.sourceIncarnation !== initial.sourceIncarnation) {
    if (!dryRun) recordFailure(result, 1, slug, EMBED_UNAVAILABLE_MESSAGE);
    return;
  }
  const snapshot = origin.snapshot;
  const page = snapshot.page;
  if (isEmbedSkipped(page.frontmatter)) { if (!quiet) serr(`  ${slug}: skipped (frontmatter.embed_skip set); its chunks stay keyword-searchable`); return; }

  // Get existing chunks or create new ones.
  // In dryRun, we still chunk the text locally to count what WOULD be
  // embedded — but we never write chunks or call the embedding model.
  let chunks = page.text_projection_revision === snapshot.revision || rebuildDue(page) ? origin.chunks : [];
  if (chunks.length === 0) {
    // #4530: the active embedding model's per-input token limit; #5575 ENG-1: the page's fence overlay.
    const inputs = await prepareProseChunks(page, origin.maxChunkTokens, origin.fenceOverlay);

    if (dryRun) {
      // Count what chunking WOULD produce, without writing.
      result.total_chunks += inputs.length;
      result.would_embed += inputs.length;
      result.pages_processed++;
      return;
    }

    if (inputs.length > 0) {
      let attempt = 0;
      try {
        // Another installer (the resident projection rebuild) may seal this revision first: re-read and use its chunks.
        await retryProjectionConflict(async () => {
          const prepared = attempt++ === 0 ? origin : await readProjectionSnapshot(engine, slug, page.source_id, { allowUnsealed: true, requireLiveSource: true });
          if (!prepared || prepared.snapshot.revision !== snapshot.revision || prepared.snapshot.page.id !== page.id
            || prepared.snapshot.sourceIncarnation !== snapshot.sourceIncarnation) throw new PageRevisionConflictError(snapshot.revision, prepared?.snapshot.revision ?? null);
          if (prepared.snapshot.page.text_projection_revision !== snapshot.revision || !prepared.chunks.length) await installPageProjection(engine, prepared, prepared === origin ? inputs : await prepareProseChunks(prepared.snapshot.page, prepared.maxChunkTokens, prepared.fenceOverlay), { seal: true });
        });
      } catch (error) {
        if (!(error instanceof PageRevisionConflictError)) throw error;
        recordFailure(result, 1, slug, error instanceof PageProjectionConflictError ? error : EMBED_UNAVAILABLE_MESSAGE);
        return;
      }
      chunks = await engine.getChunks(slug, { sourceId: page.source_id });
    }
  } else if (!dryRun) {
    // SUP-3874: legacy chunks may predate the model input-cap. Split them
    // before the embed call so one oversized row can't fail the page/sweep.
    const healed = await healOversizedPageChunks(engine, slug, {
      sourceId: page.source_id,
      onSplit: (n) => serr(`  ${slug}: split ${n} oversized chunk(s) to fit embedding input limit`),
    });
    if (healed.changed) chunks = healed.chunks;
  }

  // Embed chunks without embeddings. embedding_is_null is the stored-vector
  // truth: a schema rebuild NULLs vectors without touching embedded_at, so
  // keying on embedded_at alone silently no-ops ("all chunks already
  // embedded") on a rebuild-darkened page. Older callers that selected chunks
  // without the boolean fall back to embedded_at.
  let toEmbed = chunks.filter(c => !c.embedded_at || c.embedding_is_null === true);
  result.total_chunks += chunks.length;
  result.skipped += chunks.length - toEmbed.length;

  if (toEmbed.length === 0) {
    if (!quiet) slog(`${slug}: all ${chunks.length} chunks already embedded`);
    result.pages_processed++;
    return;
  }

  if (dryRun) {
    result.would_embed += toEmbed.length;
    result.pages_processed++;
    return;
  }

  // #3507: embed with the page's STORED wrapping convention (title-tier
  // contextual prefix when the page was embedded wrapped), not raw
  // chunk_text — otherwise a re-embed silently strips the contextual
  // prefixes the sync path applied. fenced_code chunks stay unwrapped.
  // #3037: per-chunk failure isolation — one bad chunk must not leave the
  // page's sibling chunks NULL. The wrapped texts (computed once) feed the
  // fan-out too, so an isolation retry never strips the prefixes. Total
  // embed failure is recorded here (where the chunk count is known) and
  // swallowed: the page stays NULL exactly as before, but the run now
  // reports it (result.failures → non-zero exit) instead of pretending
  // success. Abort (shutdown) still propagates.
  const prepared = await readProjectionSnapshot(engine, slug, page.source_id, { requireLiveSource: true });
  if (!prepared || prepared.snapshot.revision !== snapshot!.revision || prepared.chunks.some((chunk, i) => chunk.id !== chunks[i]?.id || chunk.chunk_text !== chunks[i]?.chunk_text)) {
    recordFailure(result, toEmbed.length, slug, EMBED_UNAVAILABLE_MESSAGE);
    return;
  }
  const metered = await meterPageBatch(engine, prepared.snapshot.page, toEmbed,
    { signature: currentEmbeddingSignature(), announceHeld: true, ...(approvedPageCapUsd !== undefined && { approvedCapUsd: approvedPageCapUsd }) });
  if (!metered) { result.pages_processed++; return; }
  toEmbed = metered.chunks;
  let embeddings: (Float32Array | null)[];
  let failed = 0;
  let firstError: unknown;
  let partial: { completed: number } | undefined;
  try {
    ({ embeddings, failed, firstError, partial } = await spendGrant(metered.grant, () => embedPageTexts(
      wrapChunkTextsForStoredMode(prepared.snapshot.page, toEmbed),
      signal ? { abortSignal: signal } : {},
    )));
  } catch (e: unknown) {
    if (isAborted(signal) || isAIInvocationPolicyError(e)) throw e;
    const stop = recordFailure(result, toEmbed.length, slug, e);
    result.pages_processed++;
    if (stop) return;
    serr(`  Error embedding ${slug}: ${e instanceof Error ? e.message : e}`);
    await healAndReportOverLength(engine, slug, page.source_id, e, toEmbed.map(c => c.chunk_text), serr);
    return;
  }
  const embeddingMap = new Map<number, Float32Array>();
  for (let j = 0; j < toEmbed.length; j++) {
    const emb = embeddings[j];
    if (emb) embeddingMap.set(toEmbed[j].chunk_index, emb);
  }
  const updated: ChunkInput[] = chunks.map(c => preserveCodeMetadata(c, {
    chunk_index: c.chunk_index,
    chunk_text: c.chunk_text,
    chunk_source: c.chunk_source,
    embedding: embeddingMap.get(c.chunk_index),
    token_count: c.token_count || Math.ceil(c.chunk_text.length / 4),
  }));

  const fullyEmbedded = failed === 0 && !partial && toEmbed.length === chunks.length;
  // Vectors and their completion stamps share the page guard. A later
  // contextual rebuild must not be relabeled by this attempt's restamp.
  const install = await engine.transaction(async tx => {
    const installed = await installPageEmbeddings(tx, prepared, updated,
      fullyEmbedded ? currentEmbeddingSignature() ?? undefined : undefined);
    if (fullyEmbedded && installed.complete) await restampIfDemotedToTitleTier(tx, prepared.snapshot.page, slug, page.source_id);
    return installed;
  });
  if (!install.complete && install.installed === 0) {
    recordFailure(result, toEmbed.length, slug, EMBED_UNAVAILABLE_MESSAGE);
    return;
  }
  result.embedded += install.installed;
  if (failed > 0) {
    recordFailure(result, failed, slug, firstError);
    serr(`  ${slug}: ${failed} chunk(s) failed to embed; embedded the other ${install.installed}`);
    await healAndReportOverLength(engine, slug, page.source_id, firstError, toEmbed.map(c => c.chunk_text), serr);
  }
  result.pages_processed++;
  if (!quiet) slog(`${slug}: embedded ${install.installed} chunks`);
}

/**
 * Carry per-chunk metadata — modality (the W0 fix: its omission flipped
 * image chunks to text) plus the code fields (language, symbol_name,
 * symbol_type, line range, parent scope, doc comment, qualified name) — from
 * a loaded Chunk back into a ChunkInput destined for upsertChunks. The
 * shared carryChunkMetadata list (core/embed-stale.ts) is authoritative.
 *
 * Issue #769: every re-embed used to strip these fields, and upsertChunks
 * overwrites (does not COALESCE) the metadata columns from EXCLUDED, so
 * each pass clobbered code-def's primary index to NULL. Pulling the
 * preservation into one helper keeps the three re-embed call sites
 * (embedPage, embedAll non-stale, embedAllStale) in lock-step.
 */
function preserveCodeMetadata(loaded: any, base: ChunkInput): ChunkInput {
  // W0 fix-wave (Tier-1 #3, CONFIRMED): delegate to the single shared carry
  // list. This local copy was missing `modality`, so every CLI re-embed path
  // (embedPage, embedAll, embedAllStale) flipped image chunks to
  // modality='text' — upsertChunks overwrites from EXCLUDED — silently
  // zeroing image retrieval until the next full import. The minion twin in
  // core/embed-stale.ts carried it correctly; one list now serves both.
  return carryChunkMetadata(loaded, base);
}

async function embedAll(
  engine: BrainEngine,
  staleOnly: boolean,
  dryRun: boolean,
  result: EmbedResult,
  onProgress?: (done: number, total: number, embedded: number) => void,
  sourceId?: string,
  staleOpts?: {
    batchSize?: number;
    priority?: 'recent';
    catchUp?: boolean;
    /** DB-contention pacer (paced-backfill); no-op when pacing is off. */
    pacer?: DbPacer;
    /** Resolved concurrency cap (E-1: the worker count, no separate permit). */
    paceMaxConcurrency?: number;
    /** #394: suppress human stdout summaries (structured-output callers). */
    quiet?: boolean;
    /** #3391: lift the NULL-signature grandfather clause (see EmbedOpts). */
    includeNullSignature?: boolean;
    assertOwned?: (tx?: BrainEngine) => Promise<void>;
    startOnlyIf?: EmbedOpts['startOnlyIf']; startedAt?: number; imagesFollow?: boolean; waiting?: EmbedOpts['waiting'];
    allAsk?: EmbedAllAsk;
  },
  signal?: AbortSignal,
) {
  // v0.41.31: current embedding provenance signature. Stamped onto pages
  // when their chunks are (re)embedded so a later model/dimension swap is
  // detectable as stale.
  // null when the gateway is unconfigured: skip stamping + signature-widened
  // invalidation entirely (a wrong stamp is worse than none — D9 honesty).
  const signature = currentEmbeddingSignature() ?? undefined;
  // ─────────────────────────────────────────────────────────────
  // Stale-only fast path: avoid the listPages + per-page getChunks
  // bomb that pulled every page row + every chunk's embedding column
  // (~76 MB on a 1.5K-page brain) only to client-side-filter for
  // chunks where embedding IS NULL. The new path issues one SQL
  // pre-check + at most one slug-grouped SELECT excluding the
  // (always-null on stale rows) embedding column. On a 100%-embedded
  // brain (the autopilot common case) we exit after ~50 bytes wire.
  //
  // For --all (staleOnly=false) we keep the original behavior — the
  // user is explicitly asking to re-embed everything, including
  // chunks that already have embeddings.
  // ─────────────────────────────────────────────────────────────
  if (staleOnly) {
    // D7: thread sourceId so `gbrain embed --stale --source X` actually scopes.
    // v0.41.18.0 (A13): thread batchSize/priority/catchUp into the stale path.
    // #1737: thread the external abort signal so the cycle embed phase bails.
    const startedAt = staleOpts?.startedAt ?? Date.now(), budgetMs = embedTimeBudgetMs(staleOpts?.catchUp), archived = { reported: 0 };
    let before = { done: 0, total: 0 };
    for (;;) {
      const base = before, failures = result.failures - archived.reported;
      await embedAllStale(engine, sourceId, dryRun, result, onProgress && ((done, total, embedded) => {
        before = { done: base.done + done, total: base.total + total };
        onProgress(before.done, before.total, embedded);
      }), { ...staleOpts, startedAt, archived }, signature, signal);
      if (dryRun || isAborted(signal) || result.reason || staleOpts?.waiting === 'leave' || (staleOpts?.waiting && staleOpts.imagesFollow)) return;
      const release = await releaseForStaleRun(engine, { sourceId, assertOwned: staleOpts?.assertOwned });
      const failed = result.failures - archived.reported > failures;
      if (!release.pages || staleOpts?.waiting || failed || isAborted(signal) || (budgetMs !== null && Date.now() >= startedAt + budgetMs)) return;
    }
  }

  // --all path: pacer (no-op when off). E-1: lower the worker count to the
  // resolved cap instead of adding a separate permit.
  const pacer = staleOpts?.pacer ?? createNoopPacer();

  const run = await EmbedAllRun.begin(engine, { sourceId, signature: signature ?? null, dryRun, ask: staleOpts?.allAsk });
  if (run.note) serr(`[embed] ${run.note}`);
  let listed = 0;
  let skippedByEmbedSkip = 0;
  let processed = 0;

  // Concurrency limit for parallel page embedding.
  // Each worker pulls pages from a shared queue and makes independent
  // embedBatch calls to OpenAI + upsertChunks to the engine.
  //
  // Default 20: keeps us well under OpenAI's embedding RPM limit
  // (3000+/min for tier 1 = 50+/sec, 20 parallel is safely below) and
  // avoids overwhelming postgres connection pools. Users can tune via
  // GBRAIN_EMBED_CONCURRENCY env var based on their tier/infra.
  // Paced runs lower this to the resolved cap (the real lever vs pooler-slot
  // starvation); unpaced keeps the env/default 20. Codex P2: only ever LOWER —
  // never raise above an operator's existing env cap.
  const CONCURRENCY = resolveEmbedConcurrency(engine.kind, staleOpts?.paceMaxConcurrency);

  async function embedOnePage(page: Page) {
    // #1737: bail before doing any work for this page if the run was aborted.
    if (isAborted(signal) || result.reason === 'wrong_width') return;
    // v0.31.12: thread source_id from the page row so getChunks/upsertChunks
    // target the correct (source_id, slug) row, not the 'default' source.
    const pageSourceId = page.source_id;
    const pageOpts = pageSourceId ? { sourceId: pageSourceId } : undefined;
    const segmented = await observed(pacer, () => readSealedSegmentedEmbedPage(engine, page, !dryRun));
    if (segmented) {
      if (!dryRun && run.columnMoved((await embeddingWriteTarget(engine)).column.name)) return;
      await embedSegmented(engine, segmented, result, { dryRun, signal, signature, all: true, isDone: column => run.sendsNoMore(segmented, column) });
      return;
    }
    const prepared = await observed(pacer, () => readProjectionSnapshot(engine, page.slug, pageSourceId, { requireLiveSource: !dryRun }));
    if (!prepared) {
      if (!dryRun) recordFailure(result, 1, page.slug, EMBED_UNAVAILABLE_MESSAGE);
      return;
    }
    page = prepared.snapshot.page;
    const chunks = prepared.chunks;
    let toEmbed = chunks; // staleOnly path handled above via embedAllStale

    result.total_chunks += chunks.length;
    result.skipped += chunks.length - toEmbed.length;

    if (toEmbed.length === 0) {
      processed++;
      result.pages_processed++;
      onProgress?.(processed, Math.max(run.total, listed), result.embedded);
      return;
    }

    if (dryRun) {
      result.would_embed += toEmbed.length;
      processed++;
      result.pages_processed++;
      onProgress?.(processed, Math.max(run.total, listed), result.embedded);
      return;
    }

    // Every path that embeds a page holds its lease, so one that finished it since the listing is not paid for again.
    await using lease = await acquirePageEmbeddingLease(engine, page.id, { signal });
    if (lease.busy || run.columnMoved(prepared.embeddingColumn.name) || await run.isDone(page.id)) return;
    const metered = await meterPageBatch(engine, page, toEmbed, { signature, announceHeld: true });
    if (!metered) {
      processed++;
      result.pages_processed++;
      onProgress?.(processed, Math.max(run.total, listed), result.embedded);
      return;
    }
    toEmbed = metered.chunks;

    try {
      // #3507: reproduce the page's stored wrapping convention (see embedPage).
      // #3037: per-chunk failure isolation — one bad chunk costs one chunk,
      // not the whole page's siblings. The wrapped texts feed the fan-out
      // too, so an isolation retry never strips the contextual prefixes.
      const { embeddings, failed, firstError, partial } = await spendGrant(metered.grant, () => embedPageTexts(
        wrapChunkTextsForStoredMode(page, toEmbed),
        signal ? { abortSignal: signal } : {},
      ));
      // Build a map of new embeddings by chunk_index
      const embeddingMap = new Map<number, Float32Array>();
      for (let j = 0; j < toEmbed.length; j++) {
        const emb = embeddings[j];
        if (emb) embeddingMap.set(toEmbed[j].chunk_index, emb);
      }
      // Preserve ALL chunks, only update embeddings for stale ones.
      // preserveCodeMetadata threads code-chunk metadata (#769) so re-embed
      // doesn't clobber language/symbol_name/symbol_type to NULL.
      const updated: ChunkInput[] = chunks.map(c => preserveCodeMetadata(c, {
        chunk_index: c.chunk_index,
        chunk_text: c.chunk_text,
        chunk_source: c.chunk_source,
        embedding: embeddingMap.get(c.chunk_index) ?? undefined,
        token_count: c.token_count || Math.ceil(c.chunk_text.length / 4),
      }));
      // Partial failures retain their old context; a full completion stamps
      // its vectors and title-tier convention in the same guarded transaction.
      const install = await observed(pacer, () => engine.transaction(async tx => {
        await lease.assertHeld(tx);
        const whole = failed === 0 && !partial && toEmbed.length === chunks.length;
        const installed = await installPageEmbeddings(tx, prepared, updated, whole ? signature : undefined);
        if (whole && installed.complete) await restampIfDemotedToTitleTier(tx, prepared.snapshot.page, page.slug, pageSourceId);
        return installed;
      }));
      if (!install.complete && install.installed === 0) {
        recordFailure(result, toEmbed.length, page.slug, EMBED_UNAVAILABLE_MESSAGE);
        return;
      }
      result.embedded += install.installed;
      if (failed > 0) {
        recordFailure(result, failed, page.slug, firstError);
        serr(`\n  ${page.slug}: ${failed} chunk(s) failed to embed; embedded the other ${install.installed}`);
        await healAndReportOverLength(engine, page.slug, pageSourceId, firstError, toEmbed.map(c => c.chunk_text), serr);
      }
    } catch (e: unknown) {
      if (isAIInvocationPolicyError(e)) throw e;
      // #3037: count the darkened page so the run can't exit 0 (abort is a
      // shutdown, not a failure).
      if (isAborted(signal) || !recordFailure(result, toEmbed.length, page.slug, e)) serr(`\n  Error embedding ${page.slug}: ${e instanceof Error ? e.message : e}`);
      if (!isAborted(signal)) await healAndReportOverLength(engine, page.slug, pageSourceId, e, toEmbed.map(c => c.chunk_text), serr);
    }

    processed++;
    result.pages_processed++;
    onProgress?.(processed, Math.max(run.total, listed), result.embedded);
    // Cooperative DB-contention pace between pages (no-op when unpaced).
    try {
      await pacer.pace(signal);
    } catch (e) {
      if (!(e instanceof AbortError)) throw e;
    }
  }

  // Sliding worker pool (src/core/worker-pool.ts). #3037: embedOnePage reads the snapshot before its own
  // try, so a failed read lands here as a page that never embedded; count it unless the run is aborting.
  const stopped = () => isAborted(signal) || result.reason === 'wrong_width';
  for await (const batch of run.batches()) {
    if (stopped()) break;
    // Honor `frontmatter.embed_skip` as the SQL side of `--stale` does.
    const pages = filterOutEmbedSkipped(batch);
    skippedByEmbedSkip += batch.length - pages.length;
    listed += pages.length;
    await runSlidingPool({
      items: pages,
      workers: CONCURRENCY,
      ...(signal && { signal }), // #1737: pool stops claiming pages once aborted
      onItem: (page) => embedOnePage(page),
      failureLabel: (page) => page.slug,
      onError: (e, page) => {
        if (isAIInvocationPolicyError(e)) throw e;
        if (isAborted(signal)) return 'continue';
        recordFailure(result, 1, page.slug, e);
        serr(`\n  Error embedding ${page.slug}: ${e instanceof Error ? e.message : e}`);
        return 'continue';
      },
    });
    if (stopped()) break;
  }
  if (skippedByEmbedSkip > 0) serr(`[embed] skipped ${skippedByEmbedSkip} page(s) with frontmatter.embed_skip set`);
  if (!dryRun && !isAborted(signal)) {
    result.all_run = await run.finish(stopped());
    for (const line of embedAllOutcomeLines(result.all_run)) serr(line);
    if (result.all_run.pages_left > 0 && result.failures === 0) recordFailure(result, result.all_run.pages_left, '<embed --all>', new Error(embedAllLeftMessage(result.all_run)));
  }

  // Stdout summary preserved for scripts/tests that grep for counts.
  if (!staleOpts?.quiet) {
    if (dryRun) {
      slog(`[dry-run] Would embed ${result.would_embed} chunks across ${listed} pages`);
    } else {
      slog(`Embedded ${result.embedded} chunks across ${listed} pages`);
    }
  }
}

/**
 * Chunkless-page safety net for `embed --stale`. `listStaleChunks` /
 * `countStaleChunks` only ever look at `content_chunks` rows where
 * `embedding IS NULL` — a page written directly via `putPage` that never
 * went through chunking (e.g. an enrichment-generated entity stub) has NO
 * chunk row at all, so it is invisible to that scan forever, even after
 * unlimited `embed --stale` runs.
 *
 * This sweep finds pages with non-empty content (`compiled_truth` and/or
 * `timeline` — both are chunked independently, mirroring `embedPage`'s
 * chunkless branch) and zero `content_chunks` rows
 * (`engine.listChunklessPagesWithContent`, which already excludes
 * quarantined + embed_skip pages — both intentionally chunkless). The new
 * chunk rows land with `embedding = NULL`, so they flow into the SAME
 * `embed --stale` pass via the existing cursor below — no separate embed
 * step needed here.
 *
 * dryRun chunks locally (a pure, in-memory operation) to report an
 * accurate count without writing anything, matching embedPage's dry-run
 * contract (including `pages_processed`, which embedPage's own dry-run
 * branch increments for exactly this "examined, didn't write" case).
 *
 * Capture the live canonical page, complete unsealed chunk set and indexing
 * context under one short page guard, then chunk outside the transaction.
 * Installation compares that originating snapshot under the same guard before
 * changing any row. A newer canonical edit, completed projection or changed
 * chunking context supersedes this attempt without counting it as healed.
 *
 * Per-page failure isolation (review catch): one malformed/oversized
 * chunkless page must not abort the sweep and, with it, the entire
 * `--stale` run before the normal NULL-embedding pass even starts — that
 * would make the safety net WORSE than the bug it fixes. Each page's
 * work is try/caught; a failure is recorded (`EmbedResult.failures` +
 * `failure_samples`, same convention as every other embed failure path)
 * and the sweep moves on.
 *
 * Bounded, keyset-paginated (like listStalePagesForExtraction) — a safety
 * net for a rare drift case, not the primary bulk-chunking path. `BATCH_SIZE`
 * is deliberately small (unlike the 2000-chunk-row default elsewhere in
 * this file): each row here carries a FULL page body (`compiled_truth` +
 * `timeline`), so a large batch of large pages is a real memory/latency
 * concern the metadata-only `listStaleChunks` rows never had (review
 * catch). It still respects the caller's pacer (no-op when pacing is off)
 * and a soft wall-clock cap (`GBRAIN_EMBED_TIME_BUDGET_MS`) so a
 * pathologically large damaged brain can't run this sweep unbounded — it
 * heals what it can and reports the rest for the next `embed --stale` run
 * (the SQL predicate is idempotent; nothing here requires finishing in one
 * pass). `startedAt` is shared with the caller's overall run clock (review
 * catch) — healing and the main stale loop draw from ONE combined budget
 * window, not two independent 30-minute ones. `catchUp` mirrors the main
 * loop's own `--catch-up` handling: removes the cap entirely (the keyset
 * cursor still terminates on its own; `signal` remains the abort path).
 */
async function healChunklessPages(
  engine: BrainEngine,
  sourceId: string | undefined,
  dryRun: boolean,
  result: EmbedResult,
  quiet: boolean | undefined,
  signal: AbortSignal | undefined,
  pacer: DbPacer | undefined,
  startedAt: number,
  catchUp: boolean,
  assertOwned?: (tx?: BrainEngine) => Promise<void>,
): Promise<void> {
  const BATCH_SIZE = 50;
  const BUDGET_MS = embedTimeBudgetMs(catchUp);
  const activePacer = pacer ?? createNoopPacer();
  let afterPageId: number | undefined;
  let pagesHealed = 0;
  let budgetExceeded = false;

  // #4530: the active embedding model's per-input token limit; #5575 ENG-1: the page's fence overlay.
  const buildInputs = (page: { compiled_truth: string; timeline: string }, maxTokens = resolveMaxChunkTokens(), overlay?: FenceChunkOverlay) =>
    prepareProseChunks(page, maxTokens, overlay);
  // BUDGET_MS === null means catch-up: no wall-clock cap on this sweep,
  // mirroring the main stale loop's own --catch-up handling below.
  const overBudget = (): boolean => BUDGET_MS != null && Date.now() - startedAt > BUDGET_MS;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (isAborted(signal)) break;
    if (overBudget()) { budgetExceeded = true; break; }
    const batch = await observed(activePacer, () => engine.listChunklessPagesWithContent({
      batchSize: BATCH_SIZE,
      ...(afterPageId != null && { afterPageId }),
      ...(sourceId && { sourceId }),
    }));
    if (batch.length === 0) break;
    afterPageId = batch[batch.length - 1].id;

    for (const page of batch) {
      if (isAborted(signal)) break;
      if (overBudget()) { budgetExceeded = true; break; }

      try {
        if (dryRun) {
          // dryRun never writes, so there's no live-refetch race to close —
          // chunk the listed snapshot directly (matches embedPage's own
          // dry-run, which chunks whatever getPage returned at call time).
          const inputs = await buildInputs(page);
          // Whitespace-only content (SQL prefilter is `<> ''`, not
          // trim-aware) chunks to nothing — matches embedPage's contract.
          if (inputs.length === 0) continue;
          result.total_chunks += inputs.length;
          result.would_embed += inputs.length;
          result.pages_processed++;
          pagesHealed++;
          continue;
        }

        const prepared = await observed(activePacer, () => readProjectionSnapshot(engine, page.slug, page.source_id, { allowUnsealed: true, requireLiveSource: true }));
        if (!prepared || prepared.chunks.length > 0) continue;
        const inputs = await buildInputs(prepared.snapshot.page, prepared.maxChunkTokens, prepared.fenceOverlay);
        if (inputs.length === 0) continue;

        await observed(activePacer, () => engine.transaction(async tx => {
          await assertOwned?.(tx);
          await installPageProjection(tx, prepared, inputs, { seal: true });
        }));
        result.chunkless_pages_healed = ++pagesHealed;
        try {
          await activePacer.pace(signal);
        } catch (e) {
          if (!(e instanceof AbortError)) throw e;
        }
      } catch (e) {
        if (e instanceof PageRevisionConflictError) continue;
        if (isAborted(signal)) break;
        recordFailure(result, 1, page.slug, e);
        serr(`\n  [embed] chunkless-page heal failed for ${page.slug}: ${e instanceof Error ? e.message : e}`);
      }
    }

    if (budgetExceeded || batch.length < BATCH_SIZE) break;
  }

  result.chunkless_pages_healed = pagesHealed;
  if (pagesHealed > 0 && !quiet) {
    if (dryRun) {
      serr(`[embed] [dry-run] would chunk ${pagesHealed} page(s) with non-empty content but zero content_chunks rows`);
    } else {
      serr(`[embed] chunked ${pagesHealed} page(s) that had non-empty content but zero content_chunks rows (embedding them in this pass)`);
    }
  }
  if (budgetExceeded && !quiet) {
    serr(`[embed] chunkless-page sweep hit its time budget (${BUDGET_MS}ms) with more pages left; re-run embed --stale to continue healing them`);
  }
}

/**
 * SQL-side stale path: replaces the listPages + per-page getChunks
 * walk with a count + slug-grouped SELECT. Preserves the existing
 * functional contract (every chunk where embedding IS NULL gets
 * embedded; nothing else is touched) without paying egress on
 * already-embedded chunks.
 *
 * Why a separate function: the staleOnly path doesn't need
 * listPages at all and groups by slug differently. Forking the
 * function makes the read-bytes path explicit and keeps the --all
 * path verbatim from prior behavior.
 *
 * Staleness predicate: `embedding IS NULL`. We deliberately do NOT
 * use `embedded_at IS NULL` here — the bulk-import path can leave
 * embedded_at populated while embedding is NULL (see upsertChunks
 * consistency notes), and `embedding IS NULL` is the truth source
 * for "this chunk needs an embedding".
 */
async function embedAllStale(
  engine: BrainEngine,
  sourceId: string | undefined,
  dryRun: boolean,
  result: EmbedResult,
  onProgress?: (done: number, total: number, embedded: number) => void,
  staleOpts?: {
    batchSize?: number;
    priority?: 'recent';
    catchUp?: boolean;
    /** DB-contention pacer (paced-backfill); no-op when pacing is off. */
    pacer?: DbPacer;
    /** Resolved concurrency cap (E-1: the worker count, no separate permit). */
    paceMaxConcurrency?: number;
    /** #394: suppress human stdout summaries (structured-output callers). */
    quiet?: boolean;
    /** #3391: lift the NULL-signature grandfather clause (see EmbedOpts). */
    includeNullSignature?: boolean;
    assertOwned?: (tx?: BrainEngine) => Promise<void>;
    startOnlyIf?: EmbedOpts['startOnlyIf']; startedAt?: number; imagesFollow?: boolean;
    /** Archived work already counted as failed by an earlier pass of the same run. */
    archived?: { reported: number };
  },
  signature?: string,
  externalSignal?: AbortSignal,
) {
  // Shared wall-clock anchor (review catch): the healing sweep below and the
  // main stale loop's own budget timer (further down) both measure against
  // this SAME start time, so a run's total wall-clock spend stays capped at
  // ONE `GBRAIN_EMBED_TIME_BUDGET_MS` window instead of summing two
  // independent 30-minute budgets.
  const overallStartedAt = staleOpts?.startedAt ?? Date.now();
  const BUDGET_MS = embedTimeBudgetMs(staleOpts?.catchUp);

  // D7: thread sourceId so source-scoped runs only count + visit
  // that source's NULL embeddings.
  const sourceOpt = sourceId ? { sourceId } : undefined;
  if (isAborted(externalSignal)) return;
  const includeNullSig = !!staleOpts?.includeNullSignature;
  const noteBudgetStop = () => noteEmbedBudgetStop(engine, result, { sourceId, signature, includeNullSignature: includeNullSig, skip: dryRun || BUDGET_MS === null || isAborted(externalSignal) });
  const archived = staleOpts?.archived ?? { reported: 0 };
  const reportArchived = async () => {
    if (dryRun) return;
    const blocked = await countArchivedEmbeddingWork(engine, { sourceId, signature, includeNullSignature: includeNullSig });
    if (blocked <= archived.reported) return;
    result.failures += blocked - archived.reported;
    archived.reported = blocked;
    result.failure_samples.push(`${blocked} archived page(s) have blocked embedding work; active pages can progress, but this run is incomplete. Use gbrain sources restore <id> deliberately before retrying archived work.`);
  };
  await reportArchived();
  const readinessOptions = { imagesFollow: staleOpts?.imagesFollow, sourceId, existingChunksOnly: true, activeSourcesOnly: true, stale: { signature, includeNullSignature: includeNullSig }, signal: externalSignal,
    deadline: BUDGET_MS === null ? undefined : overallStartedAt + BUDGET_MS };
  let readiness = await prepareEmbeddingProjections(engine, readinessOptions);
  if (isAborted(externalSignal) || Date.now() >= (readinessOptions.deadline ?? Infinity)) return await noteBudgetStop();
  if (readiness.blocked && !dryRun) {
    const probeOk = await probeEmbedder((texts, fnOpts) => embedBatchWithBackoff(texts, { abortSignal: fnOpts.abortSignal }), signature ?? undefined, externalSignal);
    if (isAborted(externalSignal) || Date.now() >= (readinessOptions.deadline ?? Infinity)) return await noteBudgetStop();
    if (!probeOk) {
      result.failures += readiness.blocked;
      result.failure_samples.push('Projection recovery requires a working embedding provider; existing projections were preserved.');
      return;
    }
    readiness = await prepareEmbeddingProjections(engine, { ...readinessOptions, repair: true, assertOwned: staleOpts?.assertOwned,
      onRebuilt: () => { result.projections_rebuilt = (result.projections_rebuilt ?? 0) + 1; } });
    if (isAborted(externalSignal) || Date.now() >= (readinessOptions.deadline ?? Infinity)) return await noteBudgetStop();
  }
  // #6223: pages still blocked after bounded recovery never stop the run; the guarded drain counts them.
  const blockedProjections = readiness.blocked && !dryRun ? await reportBlockedProjections(engine, readinessOptions, readiness.blocked, result.failure_samples) : new Set<string>();

  // Chunkless-page safety net: pre-flight count mirrors the countStaleChunks
  // short-circuit just below — a healthy brain pays one extra SELECT
  // count(*) and does no further work. Only when pages are actually found
  // do we pay for the keyset-paginated chunk sweep. Chunking here (before
  // countStaleChunks) means any newly-written NULL-embedding chunks flow
  // into the SAME pass via the existing cursor.
  const chunklessCount = await engine.countChunklessPagesWithContent(sourceOpt);
  if (chunklessCount > 0) {
    await healChunklessPages(
      engine, sourceId, dryRun, result, staleOpts?.quiet, externalSignal, staleOpts?.pacer,
      overallStartedAt, !!staleOpts?.catchUp, staleOpts?.assertOwned,
    );
  }
  // Review catch: an abort during healing must stop the run HERE, before
  // falling through into invalidateStaleSignatureEmbeddings below (which —
  // pre-existing, unchanged by this PR — does not itself check
  // externalSignal). Without this, a caller-cancelled run could still NULL
  // out signature-drifted embeddings and exit, leaving retrieval degraded.
  if (isAborted(externalSignal)) return;

  // v0.41.31: re-embed pages whose embedding_signature drifted (model/dims
  // swap). dry-run must NOT mutate, so it counts signature-stale via the
  // widened predicate; a live run NULLs them first so the existing
  // NULL-embedding cursor (listStaleChunks) picks them up unchanged.
  // Guarded (#4306): embed_skip pages keep their retained vectors — every
  // stale selector excludes them, so NULLing them here (the migrate
  // embeddings drain path included) would be permanent loss.
  //
  // #4283: NULLing is conditional on a WORKING embedder. The drift pre-check
  // keeps the probe's one embed call off the no-drift common path; a failed
  // probe (bad key, unreachable provider, wrong-dims model) skips the
  // invalidation so a misresolved config can't strip vectors it can never
  // replace. validateEmbeddingCreds at runEmbedCore entry is a static env
  // check only — the probe is the live proof.
  if (!dryRun && signature) {
    let drifted = false;
    try {
      // #7148: one page-first EXISTS, never a count over every chunk, so a timeout can no longer read as "no drift".
      drifted = await hasSignatureDrift(engine, { signature, ...(sourceId && { sourceId }), ...(includeNullSig && { includeNullSignature: true }) });
    } catch {
      // Pre-check is best-effort; fall through as "no drift" (no NULLing).
    }
    let invalidated = 0;
    if (drifted) {
      const probeOk = await probeEmbedder(
        (texts, fnOpts) => embedBatchWithBackoff(texts, { abortSignal: fnOpts.abortSignal }),
        signature,
        externalSignal,
      );
      if (probeOk) {
        invalidated = await engine.transaction(async tx => {
          await staleOpts?.assertOwned?.(tx);
          return invalidateStaleSignatureEmbeddingsGuarded(tx, {
            signature,
            ...(sourceId && { sourceId }),
            ...(includeNullSig && { includeNullSignature: true }),
          });
        });
      } else {
        serr(
          `  [embed] WARNING: embedded chunk(s) drifted from signature ${signature} but the ` +
          `embedder probe failed — SKIPPING invalidation (existing vectors preserved). ` +
          `Check embedding provider config/credentials.`,
        );
      }
    }
    if (invalidated > 0 && !staleOpts?.quiet) {
      slog(`[embed] invalidated ${invalidated} chunk(s) embedded under a prior model signature`);
    }
    // #3391: the grandfather clause keeps NULL-signature pages on their OLD
    // vectors — two embedding spaces mixed in one index. Loud stderr warning
    // with the fix, instead of silent retrieval degradation.
    //
    // Deliberately NOT gated on `invalidated > 0`: the original bug report's
    // shape is a brain where EVERY embedded page predates the signature stamp,
    // so nothing drifts, nothing is invalidated — and pre-fix that brain got
    // no warning AND no work, the exact silent case #3391 is about. The probe
    // below computes the left-behind count directly, which is 0 on a healthy
    // brain, so an unaffected run stays quiet.
    if (!includeNullSig) {
      try {
        // Only a page with no recorded signature and an embedded chunk can be left behind; without one, skip the counts and the restamp-only md5 scan.
        if (await hasSignatureDrift(engine, { signature, ...(sourceId && { sourceId }), nullSignatureOnly: true })) {
          const wide = await engine.countStaleChunks({ ...sourceOpt, signature, includeNullSignature: true });
          const narrow = await engine.countStaleChunks({ ...sourceOpt, signature });
          // #5527: a NULL-signature page whose vectors already match the current
          // model, width and text is only missing its stamp, not in another space.
          const currentSpace = await countRestampOnlyChunks(engine, { signature, sourceId, includeNullSignature: true })
            - await countRestampOnlyChunks(engine, { signature, sourceId });
          const leftBehind = wide - narrow - currentSpace;
          if (leftBehind > 0) {
            serr(
              `  [embed] WARNING: ${leftBehind} embedded chunk(s) sit on pages with no recorded ` +
              `embedding signature and were NOT invalidated — they remain in the previous model's ` +
              `embedding space. Re-run with --include-null-signature (or use ` +
              `\`gbrain migrate embeddings\`) to re-embed them.`,
            );
          }
        }
      } catch {
        // The warning probe is best-effort; never break the embed run.
      }
    }
  }

  // #4246: invalidate chunks whose embedding was computed from a PREVIOUS
  // chunk_text revision (embedded_text_hash <> md5(chunk_text)) so content
  // edits flow through the NULL cursor. Not probe-gated: those vectors point at stale text
  // either way. NULL hash (pre-v133 rows) is grandfathered.
  // #7117: bounded batches, a saved cursor and a per-run time budget (core/content-drift-sweep.ts);
  // a failed batch is reported, never thrown, so the NULL-only loop still runs.
  if (!dryRun) {
    result.content_drift = await runContentDriftSweep(engine, { ...(sourceId && { sourceId }), signal: externalSignal,
      assertOwned: staleOpts?.assertOwned, ...(BUDGET_MS !== null && { deadline: overallStartedAt + BUDGET_MS }) });
    const line = contentDriftSweepLine(result.content_drift, !!staleOpts?.quiet);
    if (line) serr(`  [embed] ${line}`);
    if (isAborted(externalSignal)) return;
    if (staleOpts?.startOnlyIf && !await staleOpts.startOnlyIf()) { result.reason = 'ask_first'; return; }
  }

  // Pre-flight: 0 stale chunks → nothing to do, no further DB reads.
  // dry-run includes signature-drift in the count without mutating.
  const staleCount = await engine.countStaleChunks(
    dryRun && signature
      ? { ...sourceOpt, signature, ...(includeNullSig && { includeNullSignature: true }) }
      : sourceOpt,
  );
  const staleProgress = new StaleChunkProgress(staleCount);
  if (staleCount === 0) {
    await reportArchived();
    if (!staleOpts?.quiet) {
      if (dryRun) {
        // dryRun never writes, so a healed-but-hypothetical chunkless page's
        // chunks never land in content_chunks and staleCount can't see them
        // — report result.would_embed (already includes them) instead of a
        // bare "0 chunks" that would contradict the returned EmbedResult.
        if (result.would_embed > 0) {
          slog(`[dry-run] Would embed ${result.would_embed} chunks (0 stale found; ${result.chunkless_pages_healed} chunkless page(s) would be chunked)`);
        } else {
          slog('[dry-run] Would embed 0 chunks (0 stale found)');
        }
      } else {
        slog('Embedded 0 chunks (0 stale found)');
      }
    }
    return;
  }

  if (dryRun) {
    // #5289: current-space vectors on a drifted page are restamped, not re-embedded.
    const restamp = signature ? await countRestampOnlyChunks(engine, { signature, sourceId, includeNullSignature: includeNullSig }) : 0;
    result.would_embed += staleCount - restamp;
    result.would_restamp = restamp;
    result.total_chunks += staleCount;
    // No progress event: a dry run processes zero pages, so it has no page total to
    // report (docs/progress-events.md allows omitting it, not asserting a wrong one).
    //
    // Log result.would_embed (staleCount + any chunkless-page-healing
    // contribution from above), not the bare staleCount — otherwise this
    // line understates the total whenever chunkless pages were also found.
    if (!staleOpts?.quiet) {
      const chunklessNote = result.chunkless_pages_healed > 0
        ? `, including ${result.chunkless_pages_healed} chunkless page(s)`
        : '';
      slog(`[dry-run] Would embed ${result.would_embed} stale chunks${chunklessNote}${restamp ? `; ${restamp} chunk(s) keep their vectors and are only restamped` : ''}`);
    }
    return;
  }

  // v0.33.3: cursor-paginated stale loading. Instead of pulling all 48K+
  // rows in one query (which times out on Supabase's 2-min pooler timeout),
  // we page through 2000 rows at a time via keyset pagination on
  // (page_id, chunk_index). Each query finishes in <1s.
  // v0.41.18.0 (A13): --batch-size N CLI flag overrides hardcoded 2000 default.
  const PAGE_SIZE = staleOpts?.batchSize ?? 2000;
  // Paced runs lower concurrency to the resolved cap (E-1: worker count IS the
  // lever on this single pool, no separate permit). Codex P2: pacing only ever
  // LOWERS concurrency — never raise above an operator's existing env cap.
  const CONCURRENCY = resolveEmbedConcurrency(engine.kind, staleOpts?.paceMaxConcurrency);
  const pacer = staleOpts?.pacer ?? createNoopPacer();

  // D3 + D3a + D8: wall-clock budget. 30 min default; env override.
  // #1946: --catch-up removes the wall-clock cap. The prior code set BUDGET_MS =
  // Number.MAX_SAFE_INTEGER and passed it to setTimeout — but setTimeout's delay
  // is a 32-bit signed int, so MAX_SAFE_INTEGER (9e15) overflows and the timer
  // fires almost immediately, aborting catch-up after a single batch. The fix is
  // to NOT arm the timer in catch-up at all: the keyset pass below terminates on
  // its own (the (page_id, chunk_index) cursor advances monotonically), and
  // SIGINT / worker-abort still propagate via externalSignal.
  const budgetController = new AbortController();
  // Shares overallStartedAt with the chunkless-page healing sweep above
  // (review catch) so the two phases draw from ONE combined budget window
  // instead of each getting a fresh 30 minutes.
  const budgetStart = overallStartedAt;
  let budgetTimer = BUDGET_MS != null
    ? setTimeout(() => budgetController.abort(RUN_TIME_ABORT_REASON), Math.max(0, budgetStart + BUDGET_MS - Date.now()))
    : undefined;
  // E-4 (paced-backfill): the budget measures WORK, not waiting. After each
  // batch, re-arm the timer to fire at start + BUDGET + total-paced-sleep, so a
  // contended DB that spends time in pace() sleeps converges instead of exiting
  // having embedded little. No-op when unpaced (totalSleptMs stays 0) or in
  // catch-up (no budget timer).
  const rearmBudgetForPacing = (): void => {
    if (BUDGET_MS == null) return;
    const slept = pacer.snapshot().totalSleptMs;
    if (budgetTimer) clearTimeout(budgetTimer);
    const fireInMs = budgetStart + BUDGET_MS + slept - Date.now();
    budgetTimer = setTimeout(() => budgetController.abort(RUN_TIME_ABORT_REASON), Math.max(0, fireInMs));
  };
  const budgetSignal = budgetController.signal;
  // #1737: the effective signal fires when EITHER the internal wall-clock
  // budget OR the caller's abort (worker timeout / lock loss / SIGTERM) fires.
  // Replaces bare budgetSignal at every loop/pool/embed check below so the
  // autopilot cycle's embed phase stops within one batch (~2s) of being
  // killed instead of running the full 10-15 min and wedging the cycle lock.
  const effectiveSignal = anySignal(budgetSignal, externalSignal);

  // v0.41.18.0 (A13): --priority recent threads orderBy='updated_desc' to
  // listStaleChunks. Composite cursor tracks (updated_at, page_id, chunk_index)
  // instead of just (page_id, chunk_index); first-page cursor is sentinel
  // (null, 0, -1).
  const orderBy: 'page_id' | 'updated_desc' = staleOpts?.priority === 'recent'
    ? 'updated_desc'
    : 'page_id';

  let providerDown = false; // ends the pass: the pages not sent stay queued, and none counts toward quarantine (#12513)
  const processedPageKeys = new Set<string>(); // #5226: a page spanning listing batches counts once
  const unavailablePages = new Map<string, string>(); // #5804: key -> slug, summarized once after the drain
  let afterPageId = 0;
  let afterChunkIndex = -1;
  let afterUpdatedAt: string | null = null;
  let totalChunksLoaded = 0;
  let budgetExitNotified = false;
  // #1946 (OV2a) + #3037: embed failures are tracked on result.failures so
  // the catch-up warning below AND the CLI exit verdict both see them.

  // E-3 (paced-backfill): bounded end-of-run re-entry. A longer paced run gives
  // a live writer (sync / put_page) more time to insert NEW stale rows BEHIND
  // the keyset cursor (TODOS:2301). When the cursor exhausts, re-scan from the
  // start — capped at MAX_REENTRIES AND requiring forward progress (a pass that
  // embeds 0 while count>0 stops) so a writer outrunning embed can't spin
  // forever.
  const MAX_REENTRIES = 3;
  let reentries = 0;
  let lastReentryEmbedded = 0;
  const maybeReenter = async (): Promise<boolean> => {
    // Scoped to PACED runs: pacing lengthens the run, which is what widens the
    // behind-cursor window. Unpaced runs keep prior (single-pass) behavior.
    if (!pacer.snapshot().enabled) return false;
    if (effectiveSignal.aborted) return false;
    if (reentries >= MAX_REENTRIES) return false;
    const remaining = await engine.countStaleChunks(sourceOpt);
    if (remaining === 0) return false;
    if (result.embedded === lastReentryEmbedded) return false; // no forward progress
    lastReentryEmbedded = result.embedded;
    reentries++; staleProgress.reentered(remaining);
    afterPageId = 0;
    afterChunkIndex = -1;
    afterUpdatedAt = null;
    serr(`\n  [embed] re-entry ${reentries}/${MAX_REENTRIES}: ${remaining} stale chunk(s) appeared during the run; rescanning from start.`);
    return true;
  };

  const stamp = await resolveProvenanceStamp(engine, signature); // column resolved once per drain, not per page
  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (effectiveSignal.aborted) {
        if (!budgetExitNotified) {
          const why = budgetSignal.aborted
            ? `wall-clock budget (${BUDGET_MS}ms) exceeded`
            : 'aborted by caller (job timeout / lock loss / shutdown)';
          serr(`\n  [embed] ${why}; exiting cleanly. Re-run picks up via partial index.`);
          budgetExitNotified = true;
        }
        break;
      }

      const batch = await observed(pacer, () =>
        engine.listStaleChunks({
          batchSize: PAGE_SIZE,
          afterPageId,
          afterChunkIndex,
          ...(orderBy === 'updated_desc' && {
            orderBy,
            afterUpdatedAt,
          }),
          ...(sourceId && { sourceId }),
        }),
      );
      if (batch.length === 0) {
        if (await maybeReenter()) continue;
        break;
      }
      totalChunksLoaded += batch.length; staleProgress.listed(batch.length);

      // Advance cursor to last row in this batch.
      const last = batch[batch.length - 1];
      afterPageId = last.page_id;
      afterChunkIndex = last.chunk_index;
      if (orderBy === 'updated_desc') {
        // engine returns `updated_at` as Date or ISO string; normalize to ISO.
        const lastRow = last as unknown as { updated_at?: string | Date | null };
        const u = lastRow.updated_at;
        afterUpdatedAt = u instanceof Date ? u.toISOString()
          : typeof u === 'string' ? u
          : null;
      }

      // Group by composite key (source_id::slug).
      const byKey = new Map<string, typeof batch>();
      for (const row of batch) {
        const key = `${row.source_id}::${row.slug}`;
        const list = byKey.get(key);
        if (list) list.push(row);
        else byKey.set(key, [row]);
      }

      // #3622: keep quarantined pages out of the pool. The keyset cursor
      // still advances past their rows, so a fully-quarantined batch can
      // never spin the loop.
      const QUARANTINE_AFTER = embedQuarantineThreshold();
      const allKeys = Array.from(byKey.keys());
      const keys = allKeys.filter(k => (_embedFailureCounts.get(k) ?? 0) < QUARANTINE_AFTER);
      if (keys.length < allKeys.length) {
        serr(`\n  [embed] skipping ${allKeys.length - keys.length} page(s) quarantined after ${QUARANTINE_AFTER} consecutive failed embed attempts (this process); set frontmatter.embed_skip to skip permanently, or restart to retry`);
        for (const k of allKeys) if (!keys.includes(k)) staleProgress.pageDone(byKey.get(k)!.length, 0);
      }
      result.total_chunks += batch.length;

      async function embedOneKey(key: string) {
        if (result.reason === 'wrong_width') return;
        if (providerDown) return;
        let stale = byKey.get(key)!;
        const census = stale.length;
        const keySourceId = stale[0]?.source_id ?? 'default';
        const slug = stale[0].slug;
        try {
          const segmented = await observed(pacer, () => readSegmentedEmbedPage(engine, { sourceId: keySourceId, slug }));
          if (segmented) { await embedSegmented(engine, segmented, result, { dryRun: false, signal: effectiveSignal, signature }); processedPageKeys.add(key); return; }
          await using lease = await acquirePageEmbeddingLease(engine, stale[0].page_id, { signal: effectiveSignal });
          if (lease.busy) return;
          // SUP-3874: split legacy oversized chunk_text BEFORE the embed call.
          // `--stale` reuses stored rows; without this, one pre-cap chunk
          // (e.g. a long pre-cap notes page on a 512-token model) fails
          // forever and exits the sweep non-zero.
          const healed = await observed(pacer, () => engine.transaction(async tx => {
            await staleOpts?.assertOwned?.(tx);
            return healOversizedPageChunks(tx, slug, {
              sourceId: keySourceId,
              onSplit: (n) => {
                result.healed_splits = (result.healed_splits ?? 0) + n;
                serr(`\n  ${slug}: split ${n} oversized chunk(s) to fit embedding input limit`);
              },
            });
          }));
          if (healed.changed) {
            stale = healedChunksToStaleRows(healed.chunks, slug, keySourceId);
            if (stale.length === 0) {
              processedPageKeys.add(key);
              result.pages_processed++;
              return;
            }
          }

          // #3507: fetch the page row for its title + stored CR mode so the
          // re-embed reproduces the page's wrapping convention instead of
          // silently stripping contextual prefixes — `embed --stale` is the
          // NORMAL post-model-migration path, so raw-text embedding here
          // quietly converted whole corpora to the unwrapped convention.
          const prepared = await observed(pacer, () => readProjectionSnapshot(engine, slug, keySourceId, { requireLiveSource: true }));
          if (!prepared) {
            // #5804: a page edited, deleted or unsealed mid-run is a counted failure, not a silent
            // skip. An archived source is left to reportArchived, which already counts its pages.
            const [source] = await observed(pacer, () => engine.executeRaw<{ archived: boolean; cls: string | null }>(
              `SELECT s.archived, (SELECT ${projectionClassSql('p', 's')} FROM pages p WHERE p.source_id = s.id AND p.slug = $2 AND p.deleted_at IS NULL) AS cls FROM sources s WHERE s.id = $1`, [keySourceId, slug]));
            if (!source?.archived && !(staleOpts?.imagesFollow && source?.cls === 'reimport')) { result.failures += stale.length; if (!blockedProjections.has(key)) unavailablePages.set(key, slug); }
            return;
          }
          const selected = new Map(stale.map(c => [c.chunk_index, c]));
          const existing = prepared.chunks;
          stale = stillPendingChunks(existing, selected);
          if (!stale.length) return;
          const pageRow = prepared.snapshot.page;
          const metered = await meterPageBatch(engine, pageRow, existing.filter(c => !c.embedded_at), { signature, announceHeld: true });
          if (!metered) return;
          if (metered.grant) stale = metered.chunks.map(c => ({ ...(selected.get(c.chunk_index) ?? { source_id: keySourceId, slug, page_id: pageRow.id }), ...c }));
          const { embeddings, failed, firstError, partial } = await spendGrant(metered.grant, () => embedPageTexts(
            wrapChunkTextsForStoredMode(pageRow, stale), { abortSignal: effectiveSignal }));
          const staleIdxToEmbedding = new Map<number, Float32Array>();
          for (let j = 0; j < stale.length; j++) {
            const emb = embeddings[j];
            if (emb) staleIdxToEmbedding.set(stale[j].chunk_index, emb);
          }
          // preserveCodeMetadata threads code-chunk metadata (#769) so the
          // autopilot --stale path doesn't clobber language/symbol_name/etc
          // to NULL on every cycle.
          const merged: ChunkInput[] = existing.map(c => preserveCodeMetadata(c, {
            chunk_index: c.chunk_index,
            chunk_text: c.chunk_text,
            chunk_source: c.chunk_source,
            embedding: staleIdxToEmbedding.get(c.chunk_index) ?? undefined,
            token_count: c.token_count || Math.ceil(c.chunk_text.length / 4),
          }));
          // The last batch stamps from complete DB provenance (#4825).
          // Keep both stamps with vector installation so later contextual
          // work cannot commit between installation and title-tier demotion.
          const install = await observed(pacer, () => engine.transaction(async tx => {
            await staleOpts?.assertOwned?.(tx);
            await lease.assertHeld(tx);
            const installed = await installPageEmbeddings(tx, prepared, merged);
            if (stamp && failed === 0 && !partial) await stampIfPageProvenanceComplete(tx, slug, keySourceId, stamp);
            if (failed === 0 && !partial && stale.length === existing.length && installed.complete) await restampIfDemotedToTitleTier(tx, prepared.snapshot.page, slug, keySourceId);
            return installed;
          }));
          if (!install.complete && install.installed === 0) return;
          result.embedded += install.installed;
          if (failed > 0) {
            recordFailure(result, failed, slug, firstError);
            serr(`\n  ${slug}: ${failed} chunk(s) failed to embed; embedded the other ${install.installed}`);
            await healAndReportOverLength(engine, slug, keySourceId, firstError, stale.map(c => c.chunk_text), serr);
          }
          // #3622: reaching here means at least one chunk persisted (a total
          // embed failure throws) — progress, so the quarantine counter resets.
          _embedFailureCounts.delete(key);
        } catch (e: unknown) {
          // Budget/abort-fired cancellations are expected on the way out; don't
          // spam per-page "Error embedding" lines when we're shutting down.
          if (effectiveSignal.aborted) return;
          if (isAIInvocationPolicyError(e)) throw e;
          if (recordFailure(result, stale.length, slug, e)) return;
          serr(`\n  Error embedding ${slug}: ${e instanceof Error ? e.message : e}`);
          if (!(providerDown ||= isEmbedProviderDown(e))) noteEmbedQuarantineFailure(key, slug);
          await healAndReportOverLength(engine, slug, keySourceId, e, stale.map(c => c.chunk_text), serr);
        } finally {
          const tally = staleProgress.pageDone(census, stale.length); onProgress?.(tally.done, tally.total, result.embedded);
        }
        processedPageKeys.add(key);
        result.pages_processed++;
        // Cooperative DB-contention pace between keys (no-op when unpaced).
        // E-4 (Codex P1): pace() is subject to the EXTERNAL abort only, NOT the
        // wall-clock budget — a contended DB's sleep must not be cut by the
        // budget timer before its time is credited. Re-arm the budget right
        // after each sleep so accrued sleep never eats into work time.
        try {
          await pacer.pace(externalSignal);
          rearmBudgetForPacing();
        } catch (e) {
          if (!(e instanceof AbortError)) throw e;
        }
      }

      // The pool checks `signal` before each claim and threads abort into
      // in-flight onItem (D13). embedOneKey handles its own per-key errors;
      // a spend refusal ends the run.
      await runSlidingPool({
        items: keys,
        workers: CONCURRENCY,
        signal: effectiveSignal,
        onItem: (key) => embedOneKey(key),
        failureLabel: (key) => key,
        onError: (e) => { if (isAIInvocationPolicyError(e)) throw e; return 'continue'; },
      });

      if (result.reason === 'wrong_width') break;
      if (providerDown) { noteEmbedProviderDown(); break; }
      // E-4: extend the work budget by any paced-sleep time accrued this batch.
      rearmBudgetForPacing();

      // If we got fewer rows than PAGE_SIZE, we've reached the end.
      if (batch.length < PAGE_SIZE) {
        if (await maybeReenter()) continue;
        break;
      }
    }
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
    await reportArchived();
    if (unavailablePages.size > 0) {
      const slugs = [...unavailablePages.values()];
      const more = slugs.length > 5 ? ` and ${slugs.length - 5} more` : '';
      result.failure_samples.push(`${slugs.length} page(s) not embedded: the page changed, was deleted or lost its projection during this run, so no embeddings were installed (${slugs.slice(0, 5).join(', ')}${more}). Their stale chunks are kept; rerun gbrain embed --stale, and inspect any page that keeps failing with gbrain get <slug>.`);
    }
  }

  if (budgetSignal.aborted) await noteBudgetStop();
  if (!staleOpts?.quiet) slog(`Embedded ${result.embedded} chunks across ${processedPageKeys.size} pages`);

  // #1946 (OV2a): a catch-up pass that completed without being aborted but left
  // chunks unembedded means those chunks are stuck (a non-transient embed
  // failure), not that we ran out of time. Surface it loudly so it doesn't read
  // as a clean run — re-running won't help until the underlying failure is fixed.
  if (staleOpts?.catchUp && !effectiveSignal.aborted && result.reason !== 'wrong_width' && result.failures > 0) {
    const remaining = await engine.countStaleChunks(
      signature
        ? { signature, ...(sourceId ? { sourceId } : {}), ...(includeNullSig && { includeNullSignature: true }) }
        : (sourceId ? { sourceId } : undefined),
    );
    if (remaining > 0) {
      serr(`\n  [embed] catch-up finished but ${remaining} chunk(s) remain stale after ${result.failures} embed failure(s). These are not embeddable as-is; re-running won't clear them until the underlying error is resolved.`);
    }
  }
}
