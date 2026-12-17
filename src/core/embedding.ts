/**
 * Embedding Service — v0.14+ thin delegation to src/core/ai/gateway.ts.
 *
 * The gateway handles provider resolution, retry, error normalization, and
 * dimension-parameter passthrough (preserving existing 1536-dim brains).
 */

import { splitProviderModelId } from './model-id.ts';
import {
  embed as gatewayEmbed,
  embedOne as gatewayEmbedOne,
  embedQuery as gatewayEmbedQuery,
  getEmbeddingModel as gatewayGetModel,
  getEmbeddingDimensions as gatewayGetDims,
} from './ai/gateway.ts';
import { lookupEmbeddingPrice } from './embedding-pricing.ts';
import { isEmbeddingZeroNormError, mergeZeroNormErrors, type EmbeddingZeroNormError } from './ai/embedding-guard.ts';
import { BudgetExhausted } from './budget/budget-tracker.ts';
import { attachPartialEmbedProgress, readPartialEmbedProgress } from './ai/embed-batch-plan.ts';

// v0.27.1: re-export multimodal embedding so callers can pull both text and
// image embedding APIs from `src/core/embedding`. import-image-file consumes
// embedMultimodal directly.
//
// v0.36 cross-modal wave: query-side multimodal embedding (text and image
// variants) for hybridSearch routing image-intent queries to the multimodal
// column. embedMultimodalSafe is the partial-failure variant Phase 3 reindex
// uses to make forward progress on transient batch failures.
export {
  embedMultimodal,
  embedMultimodalSafe,
  embedQueryMultimodal,
  embedQueryMultimodalImage,
} from './ai/gateway.ts';
export type {
  MultimodalInput,
  EmbedMultimodalOpts,
  MultimodalBatchResult,
} from './ai/types.ts';

/** Embed one text (document-side for asymmetric providers). */
export async function embed(text: string): Promise<Float32Array> {
  return gatewayEmbedOne(text);
}

export async function embedQuery(
  text: string,
  opts?: { embeddingModel?: string; dimensions?: number; abortSignal?: AbortSignal; queryPrefix?: string },
): Promise<Float32Array> {
  return gatewayEmbedQuery(text, opts);
}

export interface EmbedBatchOptions {
  /**
   * Optional callback fired after each sub-batch completes. CLI wrappers
   * tick a reporter; Minion handlers can call job.updateProgress here.
   */
  onBatchComplete?: (done: number, total: number) => void;
  /**
   * v0.33.4 (D8): propagate the caller's `AbortSignal` into Vercel AI SDK's
   * `embedMany({abortSignal})` so a wall-clock budget can cancel mid-fetch.
   * Without this, a worker stuck mid-HTTP on a ~30s OpenAI timeout ignores
   * the budget until the fetch resolves.
   */
  abortSignal?: AbortSignal;
  /**
   * v0.33.4 (D4a): cap on AI SDK's per-call retries. Default in `embedMany`
   * is 2 (so up to 3 attempts). Pass `0` from higher-level wrappers that
   * own their own retry policy, otherwise wrapper × SDK retries stack
   * (e.g. 3 SDK attempts × 5 wrapper attempts = 15 cycles per embedBatch)
   * and amplify rate-limit pressure.
   */
  maxRetries?: number;
  /**
   * Wraps each sub-batch's gateway call. A caller's retry policy goes here, so a retry re-sends the sub-batch that
   * failed and not the ones the provider already answered and billed.
   */
  aroundSubBatch?: (run: () => Promise<Float32Array[]>) => Promise<Float32Array[]>;
}

/**
 * Embed a batch of texts via the gateway. Sub-batches of 100 so upstream
 * progress callbacks fire incrementally on large imports. The gateway owns
 * adaptive batch splitting and per-recipe token-budget logic; this paginator
 * is purely about progress-callback granularity.
 */
const BATCH_SIZE = 100;
export async function embedBatch(
  texts: string[],
  options: EmbedBatchOptions = {},
): Promise<Float32Array[]> {
  if (!texts || texts.length === 0) return [];
  // Build the gateway-call passthrough once; undefined fields stay undefined
  // so non-opt-in callers see unchanged pre-v0.33.4 behavior.
  const gwOpts = {
    ...(options.abortSignal !== undefined && { abortSignal: options.abortSignal }),
    ...(options.maxRetries !== undefined && { maxRetries: options.maxRetries }),
  };
  const around = options.aroundSubBatch ?? (run => run());
  const call = (slice: string[]) => around(() => gatewayEmbed(slice, gwOpts));
  // Fast path: small batch, no progress callback — single gateway call.
  if (texts.length <= BATCH_SIZE && !options.onBatchComplete) {
    return call(texts);
  }
  // #4616: a degenerate vector fails only its item; later slices still run and
  // the merged refusal carries every usable vector aligned with `texts`.
  const slices: { offset: number; vectors: Float32Array[] | null; error?: EmbeddingZeroNormError }[] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const slice = texts.slice(i, i + BATCH_SIZE);
    try {
      slices.push({ offset: i, vectors: await call(slice) });
    } catch (error) {
      if (error instanceof BudgetExhausted) {
        const partial = readPartialEmbedProgress(error);
        if (slices.length > 0 || (partial && (partial.completed > 0 || partial.refused))) {
          const vectors: (Float32Array | null)[] = new Array(texts.length).fill(null);
          let completed = 0;
          for (const done of slices) {
            const src = done.error?.vectors ?? done.vectors ?? [];
            src.forEach((v, j) => { if (v) { vectors[done.offset + j] = v; completed++; } });
          }
          if (partial) {
            partial.vectors.forEach((v, j) => { if (v) { vectors[i + j] = v; completed++; } });
          }
          const refusalSlices = [...slices, ...(partial?.refused ? [{ offset: i, vectors: null, error: partial.refused }] : [])];
          const refused = mergeZeroNormErrors(texts.length, refusalSlices, refusalSlices.find(s => s.error)?.error?.model ?? '') ?? undefined;
          if (completed > 0 || refused) attachPartialEmbedProgress(error, { vectors, completed, ...(refused ? { refused } : {}) });
        }
        throw error;
      }
      if (!isEmbeddingZeroNormError(error)) throw error;
      slices.push({ offset: i, vectors: null, error });
    }
    options.onBatchComplete?.(Math.min(i + BATCH_SIZE, texts.length), texts.length);
  }
  const refused = mergeZeroNormErrors(texts.length, slices, slices.find(s => s.error)?.error?.model ?? '');
  if (refused) throw refused;
  return slices.flatMap(s => s.vectors ?? []);
}

/** Currently-configured embedding model (short form without provider prefix). */
export function getEmbeddingModelName(): string {
  return splitProviderModelId(gatewayGetModel()).model || 'text-embedding-3-large';
}

/** Currently-configured embedding dimensions. */
export function getEmbeddingDimensions(): number {
  return gatewayGetDims();
}

/**
 * USD cost per 1k tokens for text-embedding-3-large. Retained for back-compat
 * with callers/tests that import it directly; new cost math resolves the
 * ACTUAL configured model's rate via embedding-pricing.ts instead of assuming
 * OpenAI. (Hardcoding this rate produced cost previews that named the wrong
 * provider and over-stated spend ~2.6x when the brain ran on a cheaper model.)
 */
export const EMBEDDING_COST_PER_1K_TOKENS = 0.00013;

/**
 * Resolve the price-per-1M-tokens for the currently-configured embedding
 * model. Falls back to the OpenAI text-embedding-3-large rate only when the
 * model is unknown to the pricing table.
 */
export function currentEmbeddingPricePerMTok(): number {
  let modelString: string;
  try {
    modelString = gatewayGetModel();
  } catch {
    // Gateway not configured (e.g. unit tests, cost preview before connect).
    // Fall back to the OpenAI text-embedding-3-large default rate.
    return 0.13;
  }
  const hit = lookupEmbeddingPrice(modelString);
  return hit.kind === 'known' ? hit.pricePerMTok : 0.13;
}

/**
 * Compute USD cost estimate for embedding `tokens` at the CURRENT configured
 * model's rate (not a hardcoded OpenAI rate).
 */
export function estimateEmbeddingCostUsd(tokens: number): number {
  return (tokens / 1_000_000) * currentEmbeddingPricePerMTok();
}

/**
 * Embedding provenance signature for the currently-configured model:
 * `<provider:model>:<dims>` (e.g. `openai:text-embedding-3-large:1536`).
 * Stamped onto `pages.embedding_signature` when a page's chunks are
 * embedded so a later model/dimension swap can be detected as stale.
 *
 * Deliberately does NOT include the chunker version — chunker drift is
 * already tracked per-page via `pages.chunker_version` (used by sync +
 * doctor). This signature is strictly about the EMBEDDING space.
 *
 * Returns null when the gateway is unconfigured. The old fallback silently
 * claimed the OpenAI default signature, which STAMPED A LIE onto pages
 * embedded in a gateway-less context — a wrong signature is worse than none
 * (NULL = "unknown provenance", which the includeNullSignature machinery
 * already handles honestly). Callers skip stamping/signature-widening on null.
 */
export function currentEmbeddingSignature(): string | null {
  try {
    return `${gatewayGetModel()}:${gatewayGetDims()}`;
  } catch {
    return null;
  }
}

/**
 * Whether a `gbrain sync --all` invocation will embed at sync time
 * ('inline') or defer embedding to per-source `embed-backfill` minion jobs
 * ('deferred'). Under federated_v2 the default path defers; the backfill
 * jobs carry their own 10-min cooldown + $25/source/24h spend cap, so the
 * sync-time cost gate only BLOCKS on the inline path. See sync.ts:2346
 * (`effectiveNoEmbed`) — this mirrors that resolution exactly.
 */
export type SyncEmbedMode = 'deferred' | 'inline';

/**
 * Resolve the embed mode from the original public v2/serial contract.
 * `./embedding` is a package export, so keep this call shape stable for
 * downstream TypeScript and JavaScript consumers.
 *
 *   effectiveNoEmbed = v2Enabled && !serialFlag && !noEmbed ? true : noEmbed
 *
 * Embed runs INLINE iff that resolves to false:
 *   - v2 off                          → inline (legacy synchronous embed)
 *   - v2 on + --serial + !--no-embed  → inline
 *   - v2 on (parallel)                → deferred (backfill jobs)
 *   - --no-embed (any path)           → the caller skips the gate entirely;
 *                                       we report 'deferred' for completeness.
 */
export function willEmbedSynchronously(opts: {
  v2Enabled: boolean;
  serialFlag: boolean;
  noEmbed: boolean;
}): SyncEmbedMode {
  const effectiveNoEmbed =
    opts.v2Enabled && !opts.serialFlag && !opts.noEmbed ? true : opts.noEmbed;
  return effectiveNoEmbed ? 'deferred' : 'inline';
}

/** Internal worker-capability-aware mode used by the sync command boundary. */
export function resolveWorkerBackedSyncEmbedMode(opts: {
  deferEligible: boolean;
  noEmbed: boolean;
}): SyncEmbedMode {
  const effectiveNoEmbed = opts.deferEligible || opts.noEmbed;
  return effectiveNoEmbed ? 'deferred' : 'inline';
}

/**
 * Pure cost-gate decision. The gate BLOCKS (prompt in TTY, auto-defer in
 * non-TTY) only when embed runs inline AND the estimated spend exceeds the
 * floor. Deferred mode NEVER blocks — the backfill cap is the real money gate,
 * and blocking the cheap markdown import for cost the import doesn't
 * synchronously incur is the bug this fix removes.
 *
 * v0.42.42.0 (#2139): `spend.posture=tokenmax` makes the gate INFORMATIONAL —
 * the operator has declared cost isn't the constraint, so it never blocks
 * (the caller prints the estimate and proceeds inline). An `off`/`unlimited`
 * floor (Infinity) is likewise never exceeded.
 */
export function shouldBlockSync(
  costUsd: number,
  floorUsd: number,
  mode: SyncEmbedMode,
  posture: 'gated' | 'tokenmax' = 'gated',
): boolean {
  if (posture === 'tokenmax') return false;
  return mode === 'inline' && costUsd > floorUsd;
}
