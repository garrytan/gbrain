/**
 * Canonical per-event pricing bound directly to src/core/model-pricing.ts.
 *
 * Enforces Wave 1B --contract v1 pricing invariants:
 *   1. Free/local providers (ollama, llama-server, llama.cpp, lmstudio, local)
 *      -> pricing_status: "free", cost_usd: 0.
 *   2. Canonical lookup via src/core/model-pricing.ts (CANONICAL_PRICING +
 *      priceAtPromptSize; long_prompt applies strictly when prompt_tokens >
 *      long_prompt.threshold_tokens; routers never reprice onto native vendors).
 *   3. Unknown/unpriced models -> pricing_status: "unknown", cost_usd: null
 *      (NEVER $0.00).
 */
import {
  CANONICAL_PRICING_VERSION,
  canonicalLookup,
  priceAtPromptSize,
  type ModelPricing,
} from '../model-pricing.ts';
import type { UsageEventPricingInput, UsageEventPricingResult } from './types.ts';

export const FREE_LOCAL_PROVIDERS: ReadonlySet<string> = new Set([
  'ollama',
  'llama-server',
  'llama.cpp',
  'lmstudio',
  'local',
]);

export function roundUsd(value: number): number {
  return Math.round(value * 1e12) / 1e12;
}

function nonNegInt(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function extractProviderPrefix(id: string): string | null {
  const colon = id.indexOf(':');
  if (colon > 0) return id.slice(0, colon).trim().toLowerCase();
  const slash = id.indexOf('/');
  if (slash > 0) return id.slice(0, slash).trim().toLowerCase();
  return null;
}

function stripRedundantProvider(provider: string, model: string): string {
  const lowerModel = model.toLowerCase();
  const slashPrefix = `${provider}/`;
  if (lowerModel.startsWith(slashPrefix)) return model.slice(slashPrefix.length);
  const colonPrefix = `${provider}:`;
  if (lowerModel.startsWith(colonPrefix)) return model.slice(colonPrefix.length);
  return model;
}

function lookupCanonicalRow(
  providerRaw: string | null | undefined,
  modelRaw: string,
  resolvedRefRaw?: string | null,
): { free: boolean; row: ModelPricing | undefined } {
  const provider = String(providerRaw ?? '').trim().toLowerCase();
  const model = String(modelRaw ?? '').trim();
  const resolvedRef = String(resolvedRefRaw ?? '').trim();

  if (provider && FREE_LOCAL_PROVIDERS.has(provider)) {
    return { free: true, row: undefined };
  }
  if (!provider) {
    const inferred = extractProviderPrefix(model) ?? (resolvedRef ? extractProviderPrefix(resolvedRef) : null);
    if (inferred && FREE_LOCAL_PROVIDERS.has(inferred)) {
      return { free: true, row: undefined };
    }
  }

  if (provider && model) {
    const cleanModel = stripRedundantProvider(provider, model);
    const direct = canonicalLookup(`${provider}:${cleanModel}`);
    if (direct) return { free: false, row: direct };
    // Never fall back to bare model when an explicit non-matching provider was given
    // (protects router/proxy spread and custom providers from mispricing).
    return { free: false, row: undefined };
  }

  // When provider is omitted, resolve an explicit provider-qualified resolved_ref
  // BEFORE bare-model inference so router/proxy refs never fall back to native vendor rates.
  if (resolvedRef) {
    const refProvider = extractProviderPrefix(resolvedRef);
    if (refProvider) {
      if (FREE_LOCAL_PROVIDERS.has(refProvider)) {
        return { free: true, row: undefined };
      }
      const viaRef = canonicalLookup(resolvedRef);
      if (viaRef) return { free: false, row: viaRef };
      return { free: false, row: undefined };
    }
  }

  if (model) {
    const modelProvider = extractProviderPrefix(model);
    if (modelProvider && FREE_LOCAL_PROVIDERS.has(modelProvider)) {
      return { free: true, row: undefined };
    }
    const direct = canonicalLookup(model);
    if (direct) return { free: false, row: direct };
    if (modelProvider) return { free: false, row: undefined };
  }
  if (resolvedRef) {
    const viaRef = canonicalLookup(resolvedRef);
    if (viaRef) return { free: false, row: viaRef };
  }
  return { free: false, row: undefined };
}

export function priceUsageEvent(input: UsageEventPricingInput): UsageEventPricingResult {
  const { free, row } = lookupCanonicalRow(input.provider, input.model, input.resolved_ref);

  if (free) {
    return {
      pricing_version: CANONICAL_PRICING_VERSION,
      pricing_status: 'free',
      rates_per_mtok: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      input_cost_usd: 0,
      output_cost_usd: 0,
      cache_read_cost_usd: 0,
      cache_write_cost_usd: 0,
      cost_usd: 0,
    };
  }

  if (!row) {
    return {
      pricing_version: CANONICAL_PRICING_VERSION,
      pricing_status: 'unknown',
      rates_per_mtok: null,
      input_cost_usd: null,
      output_cost_usd: null,
      cache_read_cost_usd: null,
      cache_write_cost_usd: null,
      cost_usd: null,
    };
  }

  const inputTokens = nonNegInt(input.input_tokens);
  const outputTokens = nonNegInt(input.output_tokens);
  const cacheReadTokens = nonNegInt(input.cache_read_tokens);
  const cacheWriteTokens = nonNegInt(input.cache_write_tokens);
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;

  const effective = priceAtPromptSize(row, promptTokens);
  if (cacheWriteTokens > 0 && effective.cache_write === undefined) {
    return {
      pricing_version: CANONICAL_PRICING_VERSION,
      pricing_status: 'unknown',
      rates_per_mtok: null,
      input_cost_usd: null,
      output_cost_usd: null,
      cache_read_cost_usd: null,
      cache_write_cost_usd: null,
      cost_usd: null,
    };
  }
  const effectiveCacheRead = effective.cache_read ?? effective.input;
  const effectiveCacheWrite = effective.cache_write ?? effective.input;

  const inputCostUsd = roundUsd((inputTokens * effective.input) / 1_000_000);
  const outputCostUsd = roundUsd((outputTokens * effective.output) / 1_000_000);
  const cacheReadCostUsd = roundUsd((cacheReadTokens * effectiveCacheRead) / 1_000_000);
  const cacheWriteCostUsd = roundUsd((cacheWriteTokens * effectiveCacheWrite) / 1_000_000);
  const totalCostUsd = roundUsd(inputCostUsd + outputCostUsd + cacheReadCostUsd + cacheWriteCostUsd);

  return {
    pricing_version: CANONICAL_PRICING_VERSION,
    pricing_status: 'priced',
    rates_per_mtok: {
      input: roundUsd(effective.input),
      output: roundUsd(effective.output),
      cache_read: roundUsd(effectiveCacheRead),
      cache_write: roundUsd(effectiveCacheWrite),
    },
    input_cost_usd: inputCostUsd,
    output_cost_usd: outputCostUsd,
    cache_read_cost_usd: cacheReadCostUsd,
    cache_write_cost_usd: cacheWriteCostUsd,
    cost_usd: totalCostUsd,
  };
}
