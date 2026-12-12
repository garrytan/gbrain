/**
 * gpt-6.3-astra carries its published OpenAI rates in the canonical table, so a
 * capped run on it is metered instead of refused with no_pricing, and a prompt
 * above 272K input tokens prices at the long-context tier.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { CANONICAL_PRICING, CANONICAL_PRICING_VERSION, canonicalLookup, priceAtPromptSize } from '../src/core/model-pricing.ts';
import { BudgetTracker, _resetBudgetTrackerWarningsForTest } from '../src/core/budget/budget-tracker.ts';

const ID = 'openai:gpt-6.3-astra';

let tmpDir: string;
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-gpt63-pricing-'));
  _resetBudgetTrackerWarningsForTest();
});
afterEach(() => rmSync(tmpDir, { recursive: true, force: true }));

describe('gpt-6.3-astra pricing', () => {
  test('the canonical row resolves in colon, slash and bare form', () => {
    const row = CANONICAL_PRICING[ID];
    expect(row).toBeDefined();
    for (const form of [ID, 'openai/gpt-6.3-astra', 'gpt-6.3-astra']) {
      expect(canonicalLookup(form), form).toEqual(row);
    }
    expect(CANONICAL_PRICING_VERSION).toBe('2026-12-12.v1');
  });

  test('short prompts pay the standard rates, prompts above 272K pay the long-context tier', () => {
    const row = CANONICAL_PRICING[ID]!;
    expect(priceAtPromptSize(row, 272_000)).toEqual({ input: 8, output: 40, cache_read: 0.4 });
    expect(priceAtPromptSize(row, 272_001)).toEqual({ input: 16, output: 60 });
  });

  test('a capped reservation is admitted, not refused for missing pricing', () => {
    const tracker = new BudgetTracker({ label: 'gpt63', maxCostUsd: 10, auditPath: join(tmpDir, 'tracker.jsonl') });
    expect(() => tracker.reserve({
      modelId: ID, kind: 'chat', estimatedInputTokens: 10_000, maxOutputTokens: 2_000, label: ID,
    })).not.toThrow();
  });
});
