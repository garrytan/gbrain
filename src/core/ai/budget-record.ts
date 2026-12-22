/**
 * Fail-open BudgetTracker recording for gateway spend sites. No tracker is a
 * no-op; a BudgetExhausted from `record()` (TX1) is swallowed — the breach
 * surfaces on the NEXT `reserve()`, and the call's own result or error wins.
 */

import { numericStatusOf, wrappedErrorLayers } from './errors.ts';
import {
  usageFromError,
  type BudgetActualUsage,
  type BudgetKind,
  type BudgetTracker,
} from '../budget/budget-tracker.ts';
import { normalizeChatSdkUsage, priceChatUsage, type CacheWriteTtl } from '../budget/chat-pricing.ts';
import { reservationCostUsd, type PricingOverrides } from '../budget/reservation-cost.ts';

export function partialChatCostUsd(modelId: string, usage: ReturnType<typeof normalizeChatSdkUsage>,
  estimatedInputTokens: number, maxOutputTokens: number, overrides?: PricingOverrides): number | undefined {
  const input = Math.max(estimatedInputTokens, usage.totalInputTokens);
  const output = Math.max(maxOutputTokens, usage.outputTokens);
  const ceiling = reservationCostUsd(modelId, 'chat', input, output, overrides, usage);
  if (ceiling === null) return undefined;
  const measured = priceChatUsage({ ...usage, modelId, overrides,
    uncachedInputTokens: usage.totalInputTokens ? usage.uncachedInputTokens : estimatedInputTokens,
    outputTokens: usage.outputTokens || maxOutputTokens });
  return Math.max(ceiling, measured ?? 0);
}

export function recordOnTracker(tracker: BudgetTracker | null, actual: BudgetActualUsage & { kind?: BudgetKind }): void {
  if (!tracker) return;
  try {
    tracker.record(actual);
  } catch {
    // BudgetExhausted (TX1) — surfaced via the next reserve().
  }
}

type Tokens = { inputTokens: number; outputTokens: number };

/** The usage any layer of a thrown error reports (its wrappers opened: `cause`, a retry wrapper's `lastError`), or null. */
function chainUsage(err: unknown): ReturnType<typeof usageFromError> {
  for (const layer of wrappedErrorLayers(err)) {
    const found = usageFromError(layer);
    if (found) return found;
  }
  return null;
}

/**
 * PR 4 (Wave B incremental derivation, transcripts): what one provider attempt may have billed. Its reported usage
 * (read through its wrappers), topped up with the fallback for a side it did not report; nothing only when the
 * provider definitively refused it before generating: a 4xx other than 408 Request Timeout or 499 (a proxy's client
 * closed request) on the attempt itself, with no usage. Everything else, a 5xx, a 529, a 504 from a proxy, a timeout,
 * an abort, a reset connection, may have been billed and books the fallback (the attempt's worst case).
 */
function attemptBilled(attempt: unknown, fallback: Tokens): Tokens {
  const found = chainUsage(attempt);
  if (found) return { inputTokens: found.inputTokens ?? fallback.inputTokens, outputTokens: found.outputTokens ?? fallback.outputTokens };
  const status = numericStatusOf(attempt);
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 499) return { inputTokens: 0, outputTokens: 0 };
  return fallback;
}

/**
 * Usage fields for a failed call: what the SDK error reports (any layer), else the
 * pessimistic fallback (A3 amended) flagged `estimated`. `billed`: what the
 * provider may have billed across the call's attempts, each classified on its
 * own (attemptBilled): every entry of a retry wrapper (the AI SDK's RetryError
 * keeps them on `errors`), else the error itself.
 */
export function failedCallUsage(
  err: unknown,
  fallback: Tokens,
): Tokens & { failed: true; estimated: boolean; billed: Tokens } {
  const found = chainUsage(err);
  let attempts: unknown[] = [err];
  for (const layer of wrappedErrorLayers(err)) {
    if (Array.isArray(layer.errors) && layer.errors.length) { attempts = layer.errors; break; }
  }
  const billed = attempts.map(attempt => attemptBilled(attempt, fallback))
    .reduce((sum, t) => ({ inputTokens: sum.inputTokens + t.inputTokens, outputTokens: sum.outputTokens + t.outputTokens }), { inputTokens: 0, outputTokens: 0 });
  return {
    inputTokens: found?.inputTokens ?? fallback.inputTokens,
    outputTokens: found?.outputTokens ?? fallback.outputTokens,
    failed: true,
    estimated: found?.inputTokens == null || found?.outputTokens == null,
    billed,
  };
}

/** The raw usage object a failed call reports, or null. */
export function failedCallRawUsage(err: unknown): { usage: unknown; providerMetadata?: unknown } | null {
  for (const layer of wrappedErrorLayers(err)) {
    const rec = layer as Record<string, unknown>;
    const data = rec.data as Record<string, unknown> | undefined;
    const resp = rec.response as Record<string, unknown> | undefined;
    const rawUsage = rec.usage ?? data?.usage ?? resp?.usage;
    if (rawUsage && typeof rawUsage === 'object') {
      return { usage: rawUsage, providerMetadata: rec.providerMetadata ?? data?.providerMetadata ?? resp?.providerMetadata };
    }
  }
  return null;
}

/** Cache-aware failed-call usage for BudgetTracker without writing a settled ledger row. */
export function failedChatBudgetRecord(
  err: unknown,
  opts: { modelId: string; estimatedInputTokens: number; maxOutputTokens: number; cacheWriteTtl?: CacheWriteTtl; tracker: BudgetTracker | null },
): Omit<BudgetActualUsage, 'modelId' | 'kind'> {
  const usage = failedCallUsage(err, { inputTokens: opts.estimatedInputTokens, outputTokens: opts.maxOutputTokens });
  const raw = failedCallRawUsage(err);
  if (raw) {
    const n = normalizeChatSdkUsage(raw.usage, raw.providerMetadata, opts.cacheWriteTtl);
    const hasCacheBreakdown = n.cacheReadTokens > 0 || n.cacheWriteTokens > 0 || n.hasExplicitCacheWriteSplit;
    if (!n.unknownUsage && (!opts.cacheWriteTtl || hasCacheBreakdown)) {
      return {
        ...usage, ...n, inputTokens: n.totalInputTokens,
        cacheWriteTtl: opts.cacheWriteTtl,
      };
    }
  }
  if (opts.cacheWriteTtl) {
    const worstInput = Math.max(opts.estimatedInputTokens, usage.inputTokens, usage.billed.inputTokens);
    const worstOutput = Math.max(opts.maxOutputTokens, usage.outputTokens, usage.billed.outputTokens);
    return {
      ...usage, cacheWriteTtl: opts.cacheWriteTtl, unknownUsage: true,
      fallbackCostUsd: reservationCostUsd(opts.modelId, 'chat', worstInput, worstOutput, opts.tracker?.pricingOverrides, { cacheWriteTtl: opts.cacheWriteTtl }) ?? undefined,
    };
  }
  return { ...usage, cacheWriteTtl: opts.cacheWriteTtl };
}
