import { priceAtPromptSize, pricingForRoute, type PricingRoute } from '../model-pricing.ts';
import { priceFor, type PricingOverrides } from './reservation-cost.ts';

export const ANTHROPIC_CACHE_WRITE_1H_MULT = 2;
/** GPT-5.6 and later bill a 30-minute cache write at 1.25x input; earlier models bill none (developers.openai.com prompt-caching guide, checked 2026-12-22). */
const OPENAI_CACHE_WRITE_MULT = 1.25;
function openAIBillsCacheWrites(modelId: string): boolean {
  const version = /^(?:openai[:/])?gpt-(\d+)(?:\.(\d+))?(?![\w.])/i.exec(modelId);
  return version !== null && (Number(version[1]) > 5 || Number(version[1]) === 5 && Number(version[2] ?? 0) >= 6);
}
export type CacheWriteTtl = '5m' | '1h';

function firstCount(...values: unknown[]): number | undefined {
  return values.find((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
}

type CacheUsage = {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  cacheWriteTtl?: CacheWriteTtl;
};

function writes(input: CacheUsage) {
  const split = input.cacheWrite5mTokens !== undefined || input.cacheWrite1hTokens !== undefined;
  const aggregate = split ? 0 : input.cacheWriteTokens ?? 0;
  const cacheWrite5mTokens = input.cacheWrite5mTokens ?? (input.cacheWriteTtl === '1h' ? 0 : aggregate);
  const cacheWrite1hTokens = input.cacheWrite1hTokens ?? (input.cacheWriteTtl === '1h' ? aggregate : 0);
  return { cacheWrite5mTokens, cacheWrite1hTokens, cacheWriteTokens: cacheWrite5mTokens + cacheWrite1hTokens };
}

export function normalizeChatSdkUsage(usage: unknown, providerMetadata?: unknown, defaultCacheWriteTtl?: CacheWriteTtl) {
  const u = (usage ?? {}) as Record<string, any>;
  const a = (providerMetadata as Record<string, any> | undefined)?.anthropic ?? {};
  const d = u.inputTokenDetails;
  const split = a.cacheCreation ?? a.cache_creation ?? a.usage?.cache_creation ?? a.usage?.cacheCreation
    ?? u.cache_creation ?? u.raw?.cache_creation ?? u.raw?.cacheCreation ?? {};
  const cacheWrite5m = firstCount(split.ephemeral_5m_input_tokens, split.ephemeral5mInputTokens);
  const cacheWrite1h = firstCount(split.ephemeral_1h_input_tokens, split.ephemeral1hInputTokens);
  const hasExplicitCacheWriteSplit = cacheWrite5m !== undefined || cacheWrite1h !== undefined;
  const cacheReadTokens = firstCount(d?.cacheReadTokens, a.cacheReadInputTokens, a.cache_read_input_tokens,
    a.usage?.cache_read_input_tokens, u.cache_read_tokens, u.cache_read_input_tokens, u.raw?.cache_read_input_tokens,
    u.cachedInputTokens, u.prompt_tokens_details?.cached_tokens) ?? 0;
  const write = writes({
    cacheWriteTokens: firstCount(d?.cacheWriteTokens, a.cacheCreationInputTokens, a.cache_creation_input_tokens,
      a.usage?.cache_creation_input_tokens, u.cache_creation_tokens, u.cache_write_tokens, u.cache_creation_input_tokens,
      u.raw?.cache_creation_input_tokens),
    cacheWrite5mTokens: cacheWrite5m,
    cacheWrite1hTokens: cacheWrite1h,
    cacheWriteTtl: defaultCacheWriteTtl,
  });
  const cached = cacheReadTokens + write.cacheWriteTokens;
  const noCache = firstCount(d?.noCacheTokens);
  const inclusive = firstCount(u.inputTokens, u.promptTokens, u.prompt_tokens);
  const exclusive = firstCount(u.input_tokens);
  const output = firstCount(u.outputTokens, u.completionTokens, u.output_tokens, u.completion_tokens);
  const uncached = noCache ?? (inclusive !== undefined ? Math.max(0, inclusive - cached) : exclusive);
  const total = noCache === undefined && inclusive !== undefined ? inclusive : uncached === undefined ? 0 : uncached + cached;
  return {
    totalInputTokens: total, uncachedInputTokens: uncached ?? 0, outputTokens: output ?? 0,
    cacheReadTokens, ...write, cacheWriteTtl: defaultCacheWriteTtl,
    hasExplicitCacheWriteSplit,
    unknownUsage: uncached === undefined || output === undefined,
  };
}

export function chatRates(modelId: string, prompt: number, overrides?: PricingOverrides, route: PricingRoute = 'sync') {
  const row = priceFor(modelId, 'chat', overrides);
  if (!row) return null;
  const p = priceAtPromptSize(pricingForRoute(row.pricing, route), prompt);
  const write = p.cache_write ?? (row.source === 'table' && openAIBillsCacheWrites(modelId) ? p.input * OPENAI_CACHE_WRITE_MULT : p.input);
  const hourly = p.cache_write === undefined ? write
    : row.source === 'table' ? p.input * ANTHROPIC_CACHE_WRITE_1H_MULT : p.cache_write * 1.6;
  return { input: p.input, output: p.output, read: p.cache_read ?? p.input, write, hourly };
}

export function priceChatUsage(input: CacheUsage & {
  modelId: string; uncachedInputTokens: number; outputTokens: number;
  overrides?: PricingOverrides; route?: PricingRoute;
}): number | null {
  const read = input.cacheReadTokens ?? 0;
  const write = writes(input);
  const prompt = input.uncachedInputTokens + read + write.cacheWriteTokens;
  const p = chatRates(input.modelId, prompt, input.overrides, input.route);
  if (!p) return null;
  return (input.uncachedInputTokens * p.input + input.outputTokens * p.output + read * p.read
    + write.cacheWrite5mTokens * p.write + write.cacheWrite1hTokens * p.hourly) / 1_000_000;
}

export function uncachedTokens(total: number, input: CacheUsage): number {
  return Math.max(0, total - (input.cacheReadTokens ?? 0) - writes(input).cacheWriteTokens);
}
