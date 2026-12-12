import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateChatCostUsd } from '../src/core/ai/chat-usage.ts';
import { rankOpenAIChatModels } from '../src/core/ai/openai-latest.ts';
import { openai } from '../src/core/ai/recipes/openai.ts';
import { BudgetExhausted, BudgetTracker, type PricingOverrides } from '../src/core/budget/budget-tracker.ts';
import { normalizeChatSdkUsage, priceChatUsage } from '../src/core/budget/chat-pricing.ts';
import { isModelPriceable, usageCostUsd } from '../src/core/budget/reservation-cost.ts';
import { BudgetMeter, buildBatchSubmitEstimate } from '../src/core/cycle/budget-meter.ts';
import { DEFAULT_ALIASES, openaiStaticTierFallback } from '../src/core/model-config.ts';
import {
  CANONICAL_PRICING, CANONICAL_PRICING_VERSION, canonicalLookup, priceAtPromptSize,
} from '../src/core/model-pricing.ts';
import { priceUsageEvent } from '../src/core/usage-ledger/pricing.ts';

const dir = mkdtempSync(join(tmpdir(), 'gbrain-gpt6-sol-gst6613-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const modelId = 'openai:gpt-6-sol';
const slash = 'openai/gpt-6-sol';
const bare = 'gpt-6-sol';
const short = { input: 2, output: 10, cache_read: 0.20 };
const long = { input: 4, output: 15, cache_read: 0.40 };
const row = { ...short, long_prompt: { threshold_tokens: 272_000, ...long } };
const unknown = { pricing_status: 'unknown', rates_per_mtok: null, cost_usd: null };
const boundaries = [
  { prompt: 272_000, rates: short, uncachedUsd: 0.554, cachedUsd: 0.4244 },
  { prompt: 272_001, rates: long, uncachedUsd: 1.103004, cachedUsd: 0.8438004 },
];

function tracker(maxCostUsd: number, pricingOverrides?: PricingOverrides) {
  return new BudgetTracker({
    label: 'gst6613', capSource: 'user', maxCostUsd, pricingOverrides, auditPath: join(dir, 'tracker.jsonl'),
  });
}

function meter(budgetUsd: number) {
  return new BudgetMeter({ phase: 'gst6613', budgetUsd, auditPath: join(dir, 'meter.jsonl') });
}

function exhausted(call: () => void, reason: 'cost' | 'no_pricing') {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(BudgetExhausted);
    expect(error).toMatchObject({ reason, capSource: 'user' });
    return error as BudgetExhausted;
  }
  throw new Error(`Expected BudgetExhausted: ${reason}`);
}

describe('GPT-6 Sol standard pricing', () => {
  test('pins the canonical price version', () => {
    expect(CANONICAL_PRICING_VERSION).toBe('2026-12-12.v1');
  });

  test('publishes both tiers without guessing a cache-write retention period', () => {
    const pricing = CANONICAL_PRICING[modelId];
    expect(pricing).toStrictEqual(row);
    expect(pricing.cache_write).toBeUndefined();
    expect(pricing.long_prompt?.cache_write).toBeUndefined();
  });

  test('normalizes only the direct OpenAI ID', () => {
    for (const id of [modelId, slash, bare, '  OPENAI:GPT-6-SOL  ', 'OPENAI/GPT-6-SOL', 'GPT-6-SOL']) {
      expect(canonicalLookup(id), id).toEqual(row);
      expect(isModelPriceable(id, 'chat'), id).toBe(true);
      expect(priceUsageEvent({ model: id, input_tokens: 1_000, output_tokens: 0 }).cost_usd, id).toBe(0.002);
    }
  });

  test('routers, other providers and invented snapshots cannot inherit OpenAI rates', () => {
    const tokens = { input_tokens: 1_000, output_tokens: 100 };
    for (const id of [
      'openrouter:openai/gpt-6-sol', 'litellm:gpt-6-sol', 'proxy:gpt-6-sol', 'azure:gpt-6-sol',
      'anthropic:gpt-6-sol', 'google:gpt-6-sol', 'openai:gpt-6-sol-2026-09-22',
    ]) {
      expect(canonicalLookup(id), id).toBeUndefined();
      expect(isModelPriceable(id, 'chat'), id).toBe(false);
      const [provider, model] = id.split(':');
      expect(priceUsageEvent({ model: id, ...tokens }), id).toMatchObject(unknown);
      expect(priceUsageEvent({ provider, model, ...tokens }), id).toMatchObject(unknown);
      expect(priceUsageEvent({ model: bare, resolved_ref: id, ...tokens }), id).toMatchObject(unknown);
    }
  });
});

for (const { prompt, rates, uncachedUsd, cachedUsd } of boundaries) {
  const estimate = { modelId, kind: 'chat' as const, estimatedInputTokens: prompt, maxOutputTokens: 1_000 };
  const reads = prompt - 200_000;
  describe(`${prompt} input tokens and 1,000 output tokens`, () => {
    test('selects one rate for the entire request, including output', () => {
      expect(usageCostUsd(modelId, prompt, 1_000, 'chat')).toBeCloseTo(uncachedUsd, 10);
      expect(priceAtPromptSize(CANONICAL_PRICING[modelId], prompt)).toStrictEqual(rates);
    });

    test('normalizes inclusive SDK input and counts cache reads once toward the boundary', () => {
      for (const cacheReadTokens of [0, reads]) {
        const cost = cacheReadTokens ? cachedUsd : uncachedUsd;
        const usage = normalizeChatSdkUsage({
          inputTokens: prompt, inputTokenDetails: { cacheReadTokens }, outputTokens: 1_000,
        });
        expect(usage).toMatchObject({
          totalInputTokens: prompt, uncachedInputTokens: prompt - cacheReadTokens,
          cacheReadTokens, outputTokens: 1_000, unknownUsage: false,
        });
        expect(priceChatUsage({ modelId, ...usage })).toBeCloseTo(cost, 10);
        expect(estimateChatCostUsd(modelId, {
          input_tokens: usage.uncachedInputTokens, cache_read_tokens: cacheReadTokens, output_tokens: 1_000,
        })).toBeCloseTo(cost, 10);
      }
    });

    test('ledger prices direct references but fails closed on measured cache writes', () => {
      for (const ref of [{ model: modelId }, { model: slash }, { model: bare }, { provider: 'openai', model: bare }]) {
        for (const cache_read_tokens of [0, reads]) {
          const event = priceUsageEvent({
            ...ref, input_tokens: prompt - cache_read_tokens, cache_read_tokens, output_tokens: 1_000,
          });
          expect(event).toMatchObject({
            pricing_status: 'priced', pricing_version: '2026-12-12.v1', rates_per_mtok: rates,
            cost_usd: cache_read_tokens ? cachedUsd : uncachedUsd,
          });
        }
        expect(priceUsageEvent({
          ...ref, input_tokens: prompt - 1, cache_write_tokens: 1, output_tokens: 1_000,
        })).toMatchObject(unknown);
      }
    });

    test('chat uses the input rate for cache writes and holds 1× with the 5m hint', () => {
      expect(priceChatUsage({
        modelId, uncachedInputTokens: 0, cacheWriteTokens: prompt, cacheWriteTtl: '5m', outputTokens: 1_000,
      })).toBeCloseTo(uncachedUsd, 10);
      const budget = tracker(uncachedUsd + 0.001);
      const reservation = budget.reserve({ ...estimate, cacheWriteTtl: '5m' });
      const denial = exhausted(() => budget.reserve(estimate), 'cost');
      expect(denial.outstanding).toBeCloseTo(uncachedUsd, 10);
      budget.release(reservation);
    });

    test('user caps admit both spellings, hold the full projection and settle cached and uncached calls', () => {
      for (const id of [modelId, slash]) {
        for (const cacheReadTokens of [0, reads]) {
          const budget = tracker(uncachedUsd + 0.001);
          const request = { ...estimate, modelId: id };
          const reservation = budget.reserve(request);
          expect(reservation).toBeDefined();
          const pending = exhausted(() => budget.reserve(request), 'cost');
          expect(pending.projected).toBeCloseTo(uncachedUsd, 10);
          expect(pending.outstanding).toBeCloseTo(uncachedUsd, 10);
          budget.record({ modelId: id, reservation, inputTokens: prompt, cacheReadTokens, outputTokens: 1_000 });
          expect(budget.totalSpent).toBeCloseTo(cacheReadTokens ? cachedUsd : uncachedUsd, 10);
          const next = exhausted(() => budget.reserve(request), 'cost');
          expect(next.outstanding).toBe(0);
          expect(next.spent).toBe(budget.totalSpent);
        }
      }
    });

    test('cycle meter enforces the priced cap without a fallback warning', () => {
      const stderr = spyOn(process.stderr, 'write');
      try {
        const budget = meter(uncachedUsd + 0.001);
        const admitted = budget.check(estimate);
        expect(stderr.mock.calls.flat().join('')).not.toContain('BUDGET_METER_NO_PRICING');
        expect(admitted.unpriced).not.toBe(true);
        expect(admitted.allowed).toBe(true);
        expect(admitted.estimatedCostUsd).toBeCloseTo(uncachedUsd, 10);
        const denied = budget.check(estimate);
        expect(denied.allowed).toBe(false);
        expect(denied.cumulativeCostUsd).toBeCloseTo(uncachedUsd, 10);
      } finally {
        stderr.mockRestore();
      }
    });
  });
}

test('operator rates override both the canonical long tier and the 5m hold', () => {
  const overrides = { [modelId]: { input: 1, output: 6, cache_write: 3 } };
  const budget = tracker(1, overrides);
  const usage = { modelId, uncachedInputTokens: 0, cacheWriteTokens: 300_000, outputTokens: 1_000 };
  expect(priceChatUsage({ ...usage, overrides })).toBeCloseTo(0.906, 10);
  const request = {
    modelId, kind: 'chat' as const, estimatedInputTokens: 300_000, maxOutputTokens: 1_000, cacheWriteTtl: '5m' as const,
  };
  const reservation = budget.reserve(request);
  expect(exhausted(() => budget.reserve(request), 'cost').outstanding).toBeCloseTo(0.906, 10);
  budget.record({ ...usage, inputTokens: 300_000, reservation });
  expect(budget.totalSpent).toBeCloseTo(0.906, 10);
});

test('a short reservation settling above the threshold trips the actual user cap', () => {
  const budget = tracker(0.70);
  const reservation = budget.reserve({ modelId, kind: 'chat', estimatedInputTokens: 272_000, maxOutputTokens: 1_000 });
  const failure = exhausted(() => budget.record({
    modelId, reservation, inputTokens: 272_001, cacheReadTokens: 72_001, outputTokens: 1_000,
  }), 'cost');
  expect(failure.spent).toBeCloseTo(0.8438004, 10);
});

test('a user cap still refuses routers and unpriced models', () => {
  for (const id of ['openrouter:openai/gpt-6-sol', 'litellm:gpt-6-sol', 'openai:gpt-6.9-sol']) {
    exhausted(() => tracker(10).reserve({
      modelId: id, kind: 'chat', estimatedInputTokens: 1_000, maxOutputTokens: 100,
    }), 'no_pricing');
  }
});

test('cycle meter evaluates the threshold per request, never on batch totals', () => {
  const shortRequest = { estimatedInputTokens: 200_000, maxOutputTokens: 1_000 };
  const pair = meter(1).check(buildBatchSubmitEstimate(modelId, [shortRequest, shortRequest]));
  expect(pair.allowed).toBe(true);
  expect(pair.estimatedCostUsd).toBeCloseTo(0.82, 10);
  const single = meter(1).check(buildBatchSubmitEstimate(modelId, [
    { estimatedInputTokens: 300_000, maxOutputTokens: 1_000 },
  ]));
  expect(single.allowed).toBe(false);
  expect(single.estimatedCostUsd).toBeCloseTo(1.215, 10);
});

function tiers(utility: string, reasoning = utility, deep = reasoning) {
  return {
    utility: `openai:${utility}`, reasoning: `openai:${reasoning}`, deep: `openai:${deep}`, subagent: `openai:${reasoning}`,
  };
}

describe('GPT-6 Sol is metered only', () => {
  const previous = ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];
  const luna = 'gpt-6-luna';
  const defaults = tiers(luna, 'gpt-6.2-sol');
  for (const { ids, expected } of [
    { ids: [bare], expected: null },
    { ids: [bare, luna], expected: tiers(luna) },
    { ids: [bare, luna, ...previous], expected: tiers(luna) },
    { ids: [bare, ...previous], expected: tiers('gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol') },
    { ids: [bare, 'gpt-5.6'], expected: tiers('gpt-5.6') },
    { ids: [bare, 'gpt-6.1-sol', luna], expected: tiers(luna, 'gpt-6.1-sol') },
    { ids: [bare, 'gpt-6.1-terra'], expected: null },
    { ids: [bare, 'gpt-6.3-astra'], expected: null },
    { ids: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', bare, luna, ...previous], expected: defaults },
  ]) {
    test(`preserves discovery for ${ids.join(', ')}`, () => {
      for (const result of [rankOpenAIChatModels(ids, () => true), rankOpenAIChatModels(ids)]) {
        expect(result.tiers).toEqual(expected);
        expect(result.newestUnpriced).toBeUndefined();
      }
    });
  }

  test('leaves static tiers, alias and recipe unchanged', () => {
    expect(openaiStaticTierFallback()).toEqual(defaults);
    expect(DEFAULT_ALIASES.gpt).toBe('openai:gpt-6.2-sol');
    expect(openai.touchpoints.chat?.models).toEqual([
      'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-sol', luna, 'gpt-5.6', 'gpt-5.6-terra', 'gpt-5.6-luna',
      'gpt-5.5', 'gpt-5.2', 'gpt-4o-mini',
    ]);
  });

  test('leaves sibling canonical rates unchanged', () => {
    for (const [id, pricing] of Object.entries({
      'gpt-6.1-sol': { input: 2, output: 10 },
      'gpt-6.2-sol': { input: 2, output: 10, cache_read: 0.10 },
      'gpt-6.3-astra': {
        input: 8, output: 40, cache_read: 0.40,
        long_prompt: { threshold_tokens: 272_000, input: 16, output: 60, cache_read: 0.80 },
      },
      'gpt-6.1-terra': { input: 1, output: 5, cache_read: 0.05 },
      'gpt-6-luna': { input: 0.10, output: 0.50, cache_read: 0.01 },
      'gpt-5.6': { input: 5, output: 30 },
      'gpt-5.6-sol': { input: 5, output: 30 },
      'gpt-5.6-terra': { input: 2.50, output: 15 },
      'gpt-5.6-luna': { input: 0.20, output: 1.20 },
    })) {
      expect(CANONICAL_PRICING[`openai:${id}`], id).toStrictEqual(pricing);
    }
  });
});
