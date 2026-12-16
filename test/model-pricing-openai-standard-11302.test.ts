/**
 * #11302 (GST-5957): OpenAI Standard pricing rates for openai:gpt-5 and openai:gpt-5.2.
 *
 * Verifies canonicalLookup and usage-ledger priceUsageEvent return the published
 * OpenAI Standard rates ($1.25/$10 for gpt-5, $1.75/$14 for gpt-5.2) without
 * altering sibling OpenAI entries, and stamps the current CANONICAL_PRICING_VERSION.
 */
import { describe, expect, test } from 'bun:test';
import { CANONICAL_PRICING, CANONICAL_PRICING_VERSION, canonicalLookup } from '../src/core/model-pricing.ts';
import { priceUsageEvent } from '../src/core/usage-ledger/pricing.ts';

describe('#11302 — OpenAI gpt-5 and gpt-5.2 standard rates', () => {
  test('canonicalLookup returns $1.25/$10/$0.125 for openai:gpt-5 across colon, slash, and bare forms', () => {
    for (const id of ['openai:gpt-5', 'openai/gpt-5', 'gpt-5']) {
      expect(canonicalLookup(id)).toMatchObject({ input: 1.25, output: 10.0, cache_read: 0.125 });
    }
  });

  test('canonicalLookup returns $1.75/$14/$0.175 for openai:gpt-5.2 across colon, slash, and bare forms', () => {
    for (const id of ['openai:gpt-5.2', 'openai/gpt-5.2', 'gpt-5.2']) {
      expect(canonicalLookup(id)).toMatchObject({ input: 1.75, output: 14.0, cache_read: 0.175 });
    }
  });

  test('usage-ledger priceUsageEvent computes exact USD costs including cached input from updated gpt-5 and gpt-5.2 rates', () => {
    const gpt5 = priceUsageEvent({
      provider: 'openai',
      model: 'gpt-5',
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cache_read_tokens: 1_000_000,
      cache_write_tokens: 0,
    });
    expect(gpt5.pricing_status).toBe('priced');
    expect(gpt5.input_cost_usd).toBeCloseTo(1.25, 10);
    expect(gpt5.output_cost_usd).toBeCloseTo(10.0, 10);
    expect(gpt5.cache_read_cost_usd).toBeCloseTo(0.125, 10);
    expect(gpt5.cost_usd).toBeCloseTo(11.375, 10);

    const gpt52 = priceUsageEvent({
      provider: 'openai',
      model: 'gpt-5.2',
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cache_read_tokens: 1_000_000,
      cache_write_tokens: 0,
    });
    expect(gpt52.pricing_status).toBe('priced');
    expect(gpt52.input_cost_usd).toBeCloseTo(1.75, 10);
    expect(gpt52.output_cost_usd).toBeCloseTo(14.0, 10);
    expect(gpt52.cache_read_cost_usd).toBeCloseTo(0.175, 10);
    expect(gpt52.cost_usd).toBeCloseTo(15.925, 10);
    expect(CANONICAL_PRICING_VERSION).toBe('2026-12-11.v1');
    expect(gpt5.pricing_version).toBe('2026-12-11.v1');
    expect(gpt52.pricing_version).toBe('2026-12-11.v1');
  });

  test('sibling OpenAI entries remain unchanged', () => {
    expect(CANONICAL_PRICING['openai:gpt-4o']).toEqual({ input: 2.5, output: 10.0 });
    expect(CANONICAL_PRICING['openai:gpt-4o-mini']).toEqual({ input: 0.15, output: 0.6 });
    expect(CANONICAL_PRICING['openai:gpt-5.5']).toEqual({ input: 5.0, output: 30.0, cache_read: 0.5 });
  });
});
