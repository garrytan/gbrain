import { numericStatusOf, wrappedErrorLayers } from '../ai/errors.ts';
import { canonicalLookup, priceAtPromptSize } from '../model-pricing.ts';
import { ANTHROPIC_CACHE_WRITE_1H_MULT, normalizeChatSdkUsage, type CacheWriteTtl } from './chat-pricing.ts';
import { overrideFor, type priceFor, type PricingOverrides } from './reservation-cost.ts';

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

export function validCacheBuckets(cache?: CacheBuckets): boolean {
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

export function measuredInputTokens(usage?: ChatCallUsage | null): number {
  const raw = reportedInputTokens(usage);
  if (!usage) return raw;
  const read = isFiniteNonNeg(usage.cache_read_tokens) ? usage.cache_read_tokens : 0;
  const hasSplit = isFiniteNonNeg(usage.cache_write_5m_tokens) || isFiniteNonNeg(usage.cache_write_1h_tokens);
  const write = hasSplit
    ? (isFiniteNonNeg(usage.cache_write_5m_tokens) ? usage.cache_write_5m_tokens : 0)
      + (isFiniteNonNeg(usage.cache_write_1h_tokens) ? usage.cache_write_1h_tokens : 0)
    : (isFiniteNonNeg(usage.cache_creation_tokens) ? usage.cache_creation_tokens : 0);
  return Math.max(raw, read + write);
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

type EvalModel = string | NonNullable<ReturnType<typeof priceFor>>;

function resolveEvalRow(modelId: EvalModel, overrides?: PricingOverrides) {
  if (typeof modelId !== 'string') return modelId;
  const override = overrideFor(modelId, overrides);
  if (override) return { pricing: override, source: 'override' as const };
  const table = canonicalLookup(modelId);
  return table ? { pricing: table, source: 'table' as const } : null;
}

function evalChatRawMicros(
  modelId: EvalModel, inputTokens: number, outputTokens: number,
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
  modelId: EvalModel, inputTokens: number, outputTokens: number,
  overrides?: PricingOverrides, cache?: CacheBuckets & { unknownUsage?: boolean },
): number | null {
  const micros = evalChatRawMicros(modelId, inputTokens, outputTokens, overrides, cache);
  return micros === null ? null : micros / 1_000_000;
}

export function evalChatCostMicros(
  modelId: EvalModel, inputTokens: number, outputTokens: number,
  overrides?: PricingOverrides, cache?: CacheBuckets & { unknownUsage?: boolean },
): number | null {
  const micros = evalChatRawMicros(modelId, inputTokens, outputTokens, overrides, cache);
  return micros === null ? null : Math.max(0, Math.ceil(micros - 1e-9));
}

export function conservativeCapHoldMicros(
  modelId: EvalModel, usage: ChatCallUsage | null | undefined,
  reservedInputTokens: number, budgetedOutputTokens: number, overrides?: PricingOverrides,
): number | null {
  const floorInput = Math.max(reservedInputTokens, measuredInputTokens(usage));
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
  modelId: EvalModel, usage: ChatCallUsage | null | undefined,
  reservedInputTokens: number, budgetedOutputTokens: number, overrides?: PricingOverrides,
): number | null {
  const floorInput = Math.max(reservedInputTokens, measuredInputTokens(usage));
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

const AI_RETRY_ERROR_SYMBOL = Symbol.for('vercel.ai.error.AI_RetryError');
const MAX_ERROR_ATTEMPTS = 64;

function safeProp(obj: unknown, key: string | symbol): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  try { return (obj as Record<string | symbol, unknown>)[key]; } catch { return undefined; }
}

function safeWrappedLayers(err: unknown): unknown[] {
  const layers: unknown[] = [];
  try {
    for (const layer of wrappedErrorLayers(err)) layers.push(layer);
    return layers;
  } catch {
    return layers.length > 0 ? layers : err && typeof err === 'object' ? [err] : [];
  }
}

function extractLayerUsage(layer: unknown): ChatCallUsage | null {
  if (!layer || typeof layer !== 'object') return null;
  try {
    const data = safeProp(layer, 'data');
    const resp = safeProp(layer, 'response');
    const rawUsage = safeProp(layer, 'usage') ?? safeProp(data, 'usage') ?? safeProp(resp, 'usage');
    if (!rawUsage || typeof rawUsage !== 'object') return null;
    const rawRec = rawUsage as Record<string, unknown>;
  if ('cache_read_tokens' in rawRec || 'cache_creation_tokens' in rawRec || 'unknown_usage' in rawRec
    || 'cache_write_5m_tokens' in rawRec || 'cache_write_1h_tokens' in rawRec) {
    const usage: ChatCallUsage = {
      input_tokens: isFiniteNonNeg(rawRec.input_tokens) ? rawRec.input_tokens : 0,
      output_tokens: isFiniteNonNeg(rawRec.output_tokens) ? rawRec.output_tokens : 0,
    };
    if (typeof rawRec.unknown_usage === 'boolean') usage.unknown_usage = rawRec.unknown_usage;
    if (!isFiniteNonNeg(rawRec.input_tokens) || !isFiniteNonNeg(rawRec.output_tokens)) usage.unknown_usage = true;
    for (const k of ['cache_read_tokens', 'cache_creation_tokens', 'cache_write_5m_tokens', 'cache_write_1h_tokens'] as const) {
      if (isFiniteNonNeg(rawRec[k])) usage[k] = rawRec[k];
      else if (rawRec[k] !== undefined) usage.unknown_usage = true;
    }
    if (rawRec.cache_write_ttl === '5m' || rawRec.cache_write_ttl === '1h') usage.cache_write_ttl = rawRec.cache_write_ttl;
    return usage;
  }
    const meta = safeProp(layer, 'providerMetadata') ?? safeProp(data, 'providerMetadata') ?? safeProp(resp, 'providerMetadata');
    const n = normalizeChatSdkUsage(rawUsage, meta);
    const hasReportedCount = n.totalInputTokens > 0 || n.outputTokens > 0 || n.cacheReadTokens > 0 || n.cacheWriteTokens > 0;
    if (n.unknownUsage && !hasReportedCount) return null;
    const ttl = safeProp(rawUsage, 'cache_write_ttl');
    return {
      input_tokens: n.totalInputTokens,
      output_tokens: n.outputTokens,
      cache_read_tokens: n.cacheReadTokens,
      cache_creation_tokens: n.cacheWriteTokens,
      ...(n.hasExplicitCacheWriteSplit ? { cache_write_5m_tokens: n.cacheWrite5mTokens, cache_write_1h_tokens: n.cacheWrite1hTokens } : {}),
      ...(ttl === '5m' || ttl === '1h' ? { cache_write_ttl: ttl } : {}),
      ...(n.unknownUsage ? { unknown_usage: true } : {}),
    };
  } catch {
    return null;
  }
}

function retryErrorChildren(layer: unknown): unknown[] | null {
  const errs = safeProp(layer, 'errors');
  if (!Array.isArray(errs) || errs.length === 0) return null;
  if (Boolean(safeProp(layer, AI_RETRY_ERROR_SYMBOL))) return errs;
  const name = safeProp(layer, 'name');
  if (name === 'AI_RetryError' || name === 'RetryError') return errs;
  const last = safeProp(layer, 'lastError');
  return last !== undefined && errs.includes(last) ? errs : null;
}

function hasAuthoritativeUsage(u: ChatCallUsage | null): boolean {
  if (!u) return false;
  if (reportedInputTokens(u) > 0 || reportedOutputTokens(u) > 0) return true;
  if (isFiniteNonNeg(u.cache_read_tokens) && u.cache_read_tokens > 0) return true;
  if (isFiniteNonNeg(u.cache_creation_tokens) && u.cache_creation_tokens > 0) return true;
  if (isFiniteNonNeg(u.cache_write_5m_tokens) && u.cache_write_5m_tokens > 0) return true;
  if (isFiniteNonNeg(u.cache_write_1h_tokens) && u.cache_write_1h_tokens > 0) return true;
  return knownChatUsage(u);
}

function collectErrorAttempts(
  err: unknown,
  seen = new Set<unknown>(),
  budget: { remaining: number } = { remaining: MAX_ERROR_ATTEMPTS },
): unknown[] {
  if (budget.remaining <= 0) return [];
  if (!err || typeof err !== 'object') { budget.remaining--; return [err]; }
  if (seen.has(err)) return [];
  seen.add(err);
  try {
    for (const layer of safeWrappedLayers(err)) {
      const errs = retryErrorChildren(layer);
      if (errs) {
        const addedLayer = layer !== err && !seen.has(layer);
        if (addedLayer) seen.add(layer);
        let children: unknown[];
        try {
          children = [];
          for (const e of errs) {
            if (budget.remaining <= 0) break;
            children.push(...collectErrorAttempts(e, seen, budget));
          }
        } finally {
          if (addedLayer) seen.delete(layer);
        }
        if (children.length === 0) { budget.remaining--; return [err]; }
        if (!hasAuthoritativeUsage(extractLayerUsage(layer)) || children.some(c => hasAuthoritativeUsage(extractSingleErrorUsage(c)))) {
          return children;
        }
        budget.remaining--;
        return [err];
      }
      if (hasAuthoritativeUsage(extractLayerUsage(layer))) { budget.remaining--; return [err]; }
    }
    budget.remaining--;
    return [err];
  } finally {
    seen.delete(err);
  }
}

function extractSingleErrorUsage(err: unknown): ChatCallUsage | null {
  let placeholder: ChatCallUsage | null = null;
  for (const layer of safeWrappedLayers(err)) {
    const u = extractLayerUsage(layer);
    if (!u) continue;
    if (hasAuthoritativeUsage(u)) return u;
    placeholder ??= u;
  }
  return placeholder;
}

function isSingleErrorDefinitivelyUnbilled(err: unknown): boolean {
  if (extractSingleErrorUsage(err)) return false;
  let sawUnbilled = false;
  for (const layer of safeWrappedLayers(err)) {
    let status: number | undefined;
    try { status = numericStatusOf(layer); } catch { return false; }
    if (status === undefined) continue;
    if (status >= 400 && status < 500 && status !== 408 && status !== 499) sawUnbilled = true;
    else return false;
  }
  return sawUnbilled;
}

function addUsageTotals(total: ChatCallUsage | null, next: ChatCallUsage): ChatCallUsage {
  const merged: ChatCallUsage = {
    input_tokens: reportedInputTokens(total) + reportedInputTokens(next),
    output_tokens: reportedOutputTokens(total) + reportedOutputTokens(next),
  };
  for (const k of ['cache_read_tokens', 'cache_creation_tokens', 'cache_write_5m_tokens', 'cache_write_1h_tokens'] as const) {
    const a = isFiniteNonNeg(total?.[k]) ? total![k]! : undefined;
    const b = isFiniteNonNeg(next[k]) ? next[k]! : undefined;
    if (a !== undefined || b !== undefined) merged[k] = (a ?? 0) + (b ?? 0);
  }
  const ttl = next.cache_write_ttl ?? total?.cache_write_ttl;
  if (ttl) merged.cache_write_ttl = ttl;
  if (total?.unknown_usage || next.unknown_usage || !knownChatUsage(next) || (total !== null && !knownChatUsage(total))) {
    merged.unknown_usage = true;
  }
  return merged;
}

export interface FailedCallSummary {
  usage: ChatCallUsage | null;
  unbilled: boolean;
  hasUnknownAttempt: boolean;
  unknownAttemptCount: number;
  knownCostUsd: number | null;
  unknownHoldUsd: number;
  totalCapMicros: number | null;
  maxReportedInputTokens: number;
}

export function summarizeFailedCall(
  err: unknown, modelId: EvalModel, reservedInputTokens: number, budgetedOutputTokens: number, overrides?: PricingOverrides,
): FailedCallSummary {
  const attempts = collectErrorAttempts(err);
  const parsed = (attempts.length > 0 ? attempts : [err]).map(a => ({ err: a, usage: extractSingleErrorUsage(a) }));
  let usage: ChatCallUsage | null = null;
  let unbilled = parsed.length > 0;
  let unknownAttemptCount = 0;
  let knownCostUsd: number | null = 0;
  let unknownHoldUsd = 0;
  let totalCapMicros: number | null = 0;
  const maxReportedInputTokens = parsed.reduce((m, p) => Math.max(m, measuredInputTokens(p.usage)), 0);
  const inputFloor = Math.max(reservedInputTokens, maxReportedInputTokens);
  for (const { err: a, usage: u } of parsed) {
    if (u) usage = addUsageTotals(usage, u);
    if (knownChatUsage(u)) {
      unbilled = false;
      const usd = evalChatCostUsd(modelId, u.input_tokens, u.output_tokens, overrides, cacheBuckets(u));
      const micros = evalChatCostMicros(modelId, u.input_tokens, u.output_tokens, overrides, cacheBuckets(u));
      if (usd === null || micros === null) { knownCostUsd = null; totalCapMicros = null; unknownAttemptCount++; }
      else { if (knownCostUsd !== null) knownCostUsd += usd; if (totalCapMicros !== null) totalCapMicros += micros; }
      continue;
    }
    if (!u && isSingleErrorDefinitivelyUnbilled(a)) continue;
    unbilled = false;
    unknownAttemptCount++;
    const holdUsd = conservativeCapHoldUsd(modelId, u, inputFloor, budgetedOutputTokens, overrides);
    const holdMicros = conservativeCapHoldMicros(modelId, u, inputFloor, budgetedOutputTokens, overrides);
    if (holdUsd === null || holdMicros === null) { knownCostUsd = null; totalCapMicros = null; }
    else { unknownHoldUsd += holdUsd; if (totalCapMicros !== null) totalCapMicros += holdMicros; }
  }
  const hasUnknownAttempt = unknownAttemptCount > 0;
  if (usage && hasUnknownAttempt) usage = { ...usage, unknown_usage: true };
  return { usage, unbilled, hasUnknownAttempt, unknownAttemptCount, knownCostUsd, unknownHoldUsd, totalCapMicros, maxReportedInputTokens };
}

export function extractFailedChatAttempts(err: unknown): Array<ChatCallUsage | null> {
  return collectErrorAttempts(err).map(extractSingleErrorUsage);
}

export function extractChatUsageFromError(err: unknown): ChatCallUsage | null {
  let total: ChatCallUsage | null = null;
  let hasUnknownBilled = false;
  for (const a of collectErrorAttempts(err)) {
    const u = extractSingleErrorUsage(a);
    if (u) total = addUsageTotals(total, u);
    else if (!isSingleErrorDefinitivelyUnbilled(a)) hasUnknownBilled = true;
  }
  if (total && hasUnknownBilled) total = { ...total, unknown_usage: true };
  return total;
}

export function isDefinitivelyUnbilledError(err: unknown): boolean {
  const attempts = collectErrorAttempts(err);
  return attempts.length > 0 && attempts.every(isSingleErrorDefinitivelyUnbilled);
}
