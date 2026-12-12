import { numericStatusOf, wrappedErrorLayers } from '../ai/errors.ts';
import { canonicalLookup, priceAtPromptSize } from '../model-pricing.ts';
import { ANTHROPIC_CACHE_WRITE_1H_MULT, normalizeChatSdkUsage, type CacheWriteTtl } from './chat-pricing.ts';
import { overrideFor, type PricingOverrides } from './reservation-cost.ts';

export interface ChatCallUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  cache_write_5m_tokens?: number;
  cache_write_1h_tokens?: number;
  cache_write_ttl?: CacheWriteTtl;
  unknown_usage?: boolean;
}

function isFiniteNonNeg(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0;
}

function isOptionalFiniteNonNeg(n: unknown): boolean {
  return n === undefined || isFiniteNonNeg(n);
}

function validCacheBuckets(cache?: CacheBuckets): boolean {
  return !cache || (isOptionalFiniteNonNeg(cache.cacheReadTokens) && isOptionalFiniteNonNeg(cache.cacheWriteTokens)
    && isOptionalFiniteNonNeg(cache.cacheWrite5mTokens) && isOptionalFiniteNonNeg(cache.cacheWrite1hTokens));
}

export function knownChatUsage(usage?: ChatCallUsage | null): usage is ChatCallUsage {
  return !!usage && !usage.unknown_usage
    && isFiniteNonNeg(usage.input_tokens)
    && isFiniteNonNeg(usage.output_tokens)
    && isOptionalFiniteNonNeg(usage.cache_read_tokens)
    && isOptionalFiniteNonNeg(usage.cache_creation_tokens)
    && isOptionalFiniteNonNeg(usage.cache_write_5m_tokens)
    && isOptionalFiniteNonNeg(usage.cache_write_1h_tokens);
}

export function reportedInputTokens(usage?: ChatCallUsage | null): number {
  return isFiniteNonNeg(usage?.input_tokens) ? usage.input_tokens : 0;
}

export function reportedOutputTokens(usage?: ChatCallUsage | null): number {
  return isFiniteNonNeg(usage?.output_tokens) ? usage.output_tokens : 0;
}

export function cacheBuckets(usage: ChatCallUsage) {
  return {
    cacheReadTokens: usage.cache_read_tokens,
    cacheWriteTokens: usage.cache_creation_tokens,
    cacheWrite5mTokens: usage.cache_write_5m_tokens,
    cacheWrite1hTokens: usage.cache_write_1h_tokens,
    cacheWriteTtl: usage.cache_write_ttl,
  };
}

export type CacheBuckets = Partial<ReturnType<typeof cacheBuckets>>;

export function hasCacheBuckets(cache: CacheBuckets): boolean {
  return (cache.cacheReadTokens ?? 0) > 0 || (cache.cacheWriteTokens ?? 0) > 0
    || cache.cacheWrite5mTokens !== undefined || cache.cacheWrite1hTokens !== undefined;
}

function splitWrites(cache: CacheBuckets) {
  const split = cache.cacheWrite5mTokens !== undefined || cache.cacheWrite1hTokens !== undefined;
  const agg = split ? 0 : cache.cacheWriteTokens ?? 0;
  const w5 = cache.cacheWrite5mTokens ?? (cache.cacheWriteTtl === '1h' ? 0 : agg);
  const w1h = cache.cacheWrite1hTokens ?? (cache.cacheWriteTtl === '1h' ? agg : 0);
  return { w5, w1h, total: w5 + w1h };
}

function resolveEvalRow(modelId: string, overrides?: PricingOverrides) {
  const override = overrideFor(modelId, overrides);
  if (override) return { pricing: override, source: 'override' as const };
  const table = canonicalLookup(modelId);
  return table ? { pricing: table, source: 'table' as const } : null;
}

function evalChatRawMicros(
  modelId: string, inputTokens: number, outputTokens: number,
  overrides?: PricingOverrides, cache?: CacheBuckets & { unknownUsage?: boolean },
): number | null {
  if (cache?.unknownUsage || !isFiniteNonNeg(inputTokens) || !isFiniteNonNeg(outputTokens) || !validCacheBuckets(cache)) {
    return null;
  }
  const resolved = resolveEvalRow(modelId, overrides);
  if (!resolved) return null;
  if (cache && hasCacheBuckets(cache)) {
    const read = cache.cacheReadTokens ?? 0;
    const write = splitWrites(cache);
    const uncached = Math.max(0, inputTokens - read - write.total);
    const prompt = uncached + read + write.total;
    const p = priceAtPromptSize(resolved.pricing, prompt);
    const hourly = p.cache_write === undefined ? p.input
      : resolved.source === 'table' ? p.input * ANTHROPIC_CACHE_WRITE_1H_MULT : p.cache_write * 1.6;
    return uncached * p.input + outputTokens * p.output
      + read * (p.cache_read ?? p.input) + write.w5 * (p.cache_write ?? p.input) + write.w1h * hourly;
  }
  const p = priceAtPromptSize(resolved.pricing, inputTokens);
  return inputTokens * p.input + outputTokens * p.output;
}

export function evalChatCostUsd(
  modelId: string, inputTokens: number, outputTokens: number,
  overrides?: PricingOverrides, cache?: CacheBuckets & { unknownUsage?: boolean },
): number | null {
  const micros = evalChatRawMicros(modelId, inputTokens, outputTokens, overrides, cache);
  return micros === null ? null : micros / 1_000_000;
}

export function evalChatCostMicros(
  modelId: string, inputTokens: number, outputTokens: number,
  overrides?: PricingOverrides, cache?: CacheBuckets & { unknownUsage?: boolean },
): number | null {
  const micros = evalChatRawMicros(modelId, inputTokens, outputTokens, overrides, cache);
  return micros === null ? null : Math.max(0, Math.ceil(micros - 1e-9));
}

export function conservativeCapHoldMicros(
  modelId: string, usage: ChatCallUsage | null | undefined,
  reservedInputTokens: number, budgetedOutputTokens: number, overrides?: PricingOverrides,
): number | null {
  const floorInput = Math.max(reservedInputTokens, reportedInputTokens(usage));
  const floorOutput = Math.max(budgetedOutputTokens, reportedOutputTokens(usage));
  const ceiling = evalChatCostMicros(modelId, floorInput, floorOutput, overrides);
  if (ceiling === null) return null;
  if (usage) {
    const buckets = cacheBuckets(usage);
    if (validCacheBuckets(buckets) && hasCacheBuckets(buckets)) {
      const withCache = evalChatCostMicros(modelId, floorInput, floorOutput, overrides, buckets);
      if (withCache !== null) return Math.max(ceiling, withCache);
    }
  }
  return ceiling;
}

export function conservativeCapHoldUsd(
  modelId: string, usage: ChatCallUsage | null | undefined,
  reservedInputTokens: number, budgetedOutputTokens: number, overrides?: PricingOverrides,
): number | null {
  const floorInput = Math.max(reservedInputTokens, reportedInputTokens(usage));
  const floorOutput = Math.max(budgetedOutputTokens, reportedOutputTokens(usage));
  const ceiling = evalChatCostUsd(modelId, floorInput, floorOutput, overrides);
  if (ceiling === null) return null;
  if (usage) {
    const buckets = cacheBuckets(usage);
    if (validCacheBuckets(buckets) && hasCacheBuckets(buckets)) {
      const withCache = evalChatCostUsd(modelId, floorInput, floorOutput, overrides, buckets);
      if (withCache !== null) return Math.max(ceiling, withCache);
    }
  }
  return ceiling;
}

export function extractChatUsageFromError(err: unknown): ChatCallUsage | null {
  for (const layer of wrappedErrorLayers(err)) {
    const rec = layer as Record<string, unknown>;
    const data = rec.data as Record<string, unknown> | undefined;
    const resp = rec.response as Record<string, unknown> | undefined;
    const rawUsage = rec.usage ?? data?.usage ?? resp?.usage;
    if (!rawUsage || typeof rawUsage !== 'object') continue;
    const rawRec = rawUsage as Record<string, unknown>;
    if ('cache_read_tokens' in rawRec || 'cache_creation_tokens' in rawRec || 'unknown_usage' in rawRec) {
      return rawRec as unknown as ChatCallUsage;
    }
    const meta = rec.providerMetadata ?? data?.providerMetadata ?? resp?.providerMetadata;
    const n = normalizeChatSdkUsage(rawUsage, meta);
    const hasReportedCount = n.totalInputTokens > 0 || n.outputTokens > 0 || n.cacheReadTokens > 0 || n.cacheWriteTokens > 0;
    if (n.unknownUsage && !hasReportedCount && !('unknown_usage' in (rawUsage as Record<string, unknown>))) continue;
    const rawUnknown = (rawUsage as { unknown_usage?: unknown }).unknown_usage === true;
    const ttl = (rawUsage as { cache_write_ttl?: unknown }).cache_write_ttl;
    return {
      input_tokens: n.totalInputTokens,
      output_tokens: n.outputTokens,
      cache_read_tokens: n.cacheReadTokens,
      cache_creation_tokens: n.cacheWriteTokens,
      ...(n.hasExplicitCacheWriteSplit ? { cache_write_5m_tokens: n.cacheWrite5mTokens, cache_write_1h_tokens: n.cacheWrite1hTokens } : {}),
      ...(ttl === '5m' || ttl === '1h' ? { cache_write_ttl: ttl } : {}),
      ...(n.unknownUsage || rawUnknown ? { unknown_usage: true } : {}),
    };
  }
  return null;
}

export function isDefinitivelyUnbilledError(err: unknown): boolean {
  if (extractChatUsageFromError(err)) return false;
  for (const layer of wrappedErrorLayers(err)) {
    const status = numericStatusOf(layer);
    if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 499) return true;
  }
  return false;
}
