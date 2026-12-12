import { canonicalLookup, priceAtPromptSize } from '../model-pricing.ts';
import { priceChatUsage, uncachedTokens, type CacheWriteTtl } from './chat-pricing.ts';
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

export function knownChatUsage(usage?: ChatCallUsage | null): usage is ChatCallUsage {
  return !!usage && !usage.unknown_usage
    && isFiniteNonNeg(usage.input_tokens)
    && isFiniteNonNeg(usage.output_tokens)
    && isOptionalFiniteNonNeg(usage.cache_read_tokens)
    && isOptionalFiniteNonNeg(usage.cache_creation_tokens)
    && isOptionalFiniteNonNeg(usage.cache_write_5m_tokens)
    && isOptionalFiniteNonNeg(usage.cache_write_1h_tokens);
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

export function evalChatCostUsd(
  modelId: string, inputTokens: number, outputTokens: number,
  overrides?: PricingOverrides, cache?: CacheBuckets & { unknownUsage?: boolean },
): number | null {
  if (cache?.unknownUsage || !isFiniteNonNeg(inputTokens) || !isFiniteNonNeg(outputTokens)) return null;
  if (cache && (!isOptionalFiniteNonNeg(cache.cacheReadTokens) || !isOptionalFiniteNonNeg(cache.cacheWriteTokens)
    || !isOptionalFiniteNonNeg(cache.cacheWrite5mTokens) || !isOptionalFiniteNonNeg(cache.cacheWrite1hTokens))) {
    return null;
  }
  const row = overrideFor(modelId, overrides) ?? canonicalLookup(modelId);
  if (!row) return null;
  if (cache && hasCacheBuckets(cache)) {
    return priceChatUsage({ ...cache, modelId, uncachedInputTokens: uncachedTokens(inputTokens, cache), outputTokens, overrides });
  }
  const p = priceAtPromptSize(row, inputTokens);
  return (inputTokens / 1_000_000) * p.input + (outputTokens / 1_000_000) * p.output;
}
