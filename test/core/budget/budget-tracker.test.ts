/**
 * v0.37.x — BudgetTracker contracts (TX1, TX2, A3 amended, Q2).
 *
 * Every behavior the rest of the budget cathedral depends on is pinned here:
 *   - reserve() throws BudgetExhausted on each of {cost, runtime, no_pricing}.
 *   - record() throws BudgetExhausted (reason:'cost') when cumulative > cap
 *     after a single under-estimated call (TX1).
 *   - extractUsageFromError prefers err.usage, falls back to a pessimistic
 *     ceiling (NOT the conservative pre-call estimate) (A3 amended).
 *   - onExhausted fires once + synchronously, before the throw propagates.
 *   - Audit JSONL is schema-stable: every line carries schema_version=1.
 *   - Non-priced model + no cap: emits BUDGET_TRACKER_NO_PRICING once per
 *     process (legacy behavior preserved).
 *
 * Hermetic: no DB, no network, no real audit dir. We override `auditPath`
 * to a tmpdir-scoped JSONL so tests can read it back without touching
 * `~/.gbrain`. `withEnv` covers the GBRAIN_AUDIT_DIR escape hatch.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BudgetTracker,
  BudgetExhausted,
  extractUsageFromError,
  isModelPriceable,
  _resetBudgetTrackerWarningsForTest,
} from '../../../src/core/budget/budget-tracker.ts';

let tmp: string;
let auditPath: string;
let stderrCapture: string;
let origStderrWrite: typeof process.stderr.write;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'gbrain-budget-test-'));
  auditPath = join(tmp, 'budget.jsonl');
  _resetBudgetTrackerWarningsForTest();
  stderrCapture = '';
  origStderrWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = (chunk: string | Uint8Array): boolean => {
    stderrCapture += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
    return true;
  };
});

afterEach(() => {
  (process.stderr as { write: unknown }).write = origStderrWrite;
  rmSync(tmp, { recursive: true, force: true });
});

function readAudit(): Array<Record<string, unknown>> {
  if (!existsSync(auditPath)) return [];
  return readFileSync(auditPath, 'utf-8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('BudgetTracker.reserve', () => {
  test('passes when under cap with known pricing', () => {
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    expect(() =>
      t.reserve({
        modelId: 'claude-haiku-4-5-20251001',
        estimatedInputTokens: 1000,
        maxOutputTokens: 1000,
        kind: 'chat',
      }),
    ).not.toThrow();
    const audit = readAudit();
    expect(audit.length).toBe(1);
    expect(audit[0].event).toBe('reserve');
    expect(audit[0].schema_version).toBe(1);
  });

  test('throws BudgetExhausted (reason: cost) when projected > cap', () => {
    const t = new BudgetTracker({ maxCostUsd: 0.001, label: 'test', auditPath });
    let caught: unknown = null;
    try {
      // Opus 4.7 at $5/$25/M; 1K in + 1K out = $0.005 + $0.025 = $0.030 > $0.001
      t.reserve({
        modelId: 'claude-opus-4-7',
        estimatedInputTokens: 1000,
        maxOutputTokens: 1000,
        kind: 'chat',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetExhausted);
    expect((caught as BudgetExhausted).reason).toBe('cost');
    expect((caught as BudgetExhausted).cap).toBe(0.001);
    expect((caught as BudgetExhausted).modelId).toBe('claude-opus-4-7');
    const audit = readAudit();
    expect(audit.some((e) => e.event === 'reserve_denied')).toBe(true);
  });

  test('throws BudgetExhausted (reason: runtime) when wall-clock cap blown', () => {
    const t = new BudgetTracker({ maxRuntimeMs: 1, label: 'test', auditPath });
    // Spin briefly so elapsed > 1ms
    const start = Date.now();
    while (Date.now() - start < 5) {
      /* spin */
    }
    let caught: unknown = null;
    try {
      t.reserve({
        modelId: 'claude-haiku-4-5-20251001',
        estimatedInputTokens: 10,
        maxOutputTokens: 10,
        kind: 'chat',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetExhausted);
    expect((caught as BudgetExhausted).reason).toBe('runtime');
  });

  test('TX2: throws BudgetExhausted (reason: no_pricing) when cap set + model unknown', () => {
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    let caught: unknown = null;
    try {
      t.reserve({
        modelId: 'mystery:some-unreleased-model',
        estimatedInputTokens: 100,
        maxOutputTokens: 100,
        kind: 'chat',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetExhausted);
    expect((caught as BudgetExhausted).reason).toBe('no_pricing');
    expect((caught as BudgetExhausted).modelId).toBe('mystery:some-unreleased-model');
    expect((caught as Error).message).toMatch(/model-pricing\.ts/);
    const audit = readAudit();
    expect(audit).toContainEqual(expect.objectContaining({
      event: 'reserve_no_pricing',
      kind: 'chat',
      model: 'mystery:some-unreleased-model',
      reason: 'no_pricing',
      schema_version: 1,
    }));
  });

  test('v0.41.20.0: slash-prefix anthropic/claude-* under --max-cost does NOT no_pricing throw (THE FIX)', () => {
    // Pre-v0.41.20.0: lookupPricing only split modelId on ':'. CLI users
    // running `gbrain brainstorm --judge-model anthropic/claude-sonnet-4-6
    // --max-cost 5` hit TX2 no_pricing because the slash-form id silently
    // missed ANTHROPIC_PRICING (closes #1540).
    const t = new BudgetTracker({ maxCostUsd: 10.0, label: 'test', auditPath });
    expect(() =>
      t.reserve({
        modelId: 'anthropic/claude-sonnet-4-6',
        estimatedInputTokens: 100,
        maxOutputTokens: 100,
        kind: 'chat',
      }),
    ).not.toThrow();
    const audit = readAudit();
    expect(audit[0].event).toBe('reserve');
  });

  test('v0.41.20.0: colon-prefix anthropic:claude-* under --max-cost still works (regression guard)', () => {
    // Same path as slash, exercised separately so a future refactor that
    // accidentally drops colon support fires this test loudly.
    const t = new BudgetTracker({ maxCostUsd: 10.0, label: 'test', auditPath });
    expect(() =>
      t.reserve({
        modelId: 'anthropic:claude-sonnet-4-6',
        estimatedInputTokens: 100,
        maxOutputTokens: 100,
        kind: 'chat',
      }),
    ).not.toThrow();
  });

  test('#2504: canonical-priced non-Anthropic chat models reserve under a cap', () => {
    // These models live only in CANONICAL_PRICING, not in the bare-keyed
    // ANTHROPIC_PRICING view. A capped BudgetTracker must still price them
    // instead of TX2 hard-failing no_pricing.
    for (const modelId of [
      'deepseek:deepseek-chat',
      'openai:gpt-5.2',
      'google:gemini-2.0-flash',
    ]) {
      const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
      expect(() =>
        t.reserve({
          modelId,
          estimatedInputTokens: 1_000,
          maxOutputTokens: 1_000,
          kind: 'chat',
        }),
      ).not.toThrow();
    }
    const audit = readAudit();
    expect(audit.filter((e) => e.event === 'reserve').map((e) => e.model)).toEqual([
      'deepseek:deepseek-chat',
      'openai:gpt-5.2',
      'google:gemini-2.0-flash',
    ]);
  });

  test('no cap + unknown pricing: warns once per process, no throw', () => {
    const t = new BudgetTracker({ label: 'test', auditPath });
    expect(() =>
      t.reserve({
        modelId: 'mystery:some-other',
        estimatedInputTokens: 100,
        maxOutputTokens: 100,
        kind: 'chat',
      }),
    ).not.toThrow();
    expect(stderrCapture).toMatch(/BUDGET_TRACKER_NO_PRICING/);
    // Second call same model: no second warning.
    const before = stderrCapture.length;
    t.reserve({
      modelId: 'mystery:some-other',
      estimatedInputTokens: 100,
      maxOutputTokens: 100,
      kind: 'chat',
    });
    expect(stderrCapture.length).toBe(before);
    const audit = readAudit();
    expect(audit.filter((e) => e.event === 'reserve_unpriced').length).toBe(2);
  });

  test('claude-cli:<alias> chat model under a cap prices at the canonical model rate (no no_pricing throw)', () => {
    // `gbrain enrich --thin` with chat_model = claude-cli:haiku TX2 hard-failed
    // at reserve() with reason no_pricing at EVERY --max-usd tried: the
    // gateway reserves with the pre-alias-resolution model string, and
    // `haiku` is a recipe alias, not a pricing key. lookupPricing resolves
    // recipe aliases, so the alias prices exactly like the dated id it maps
    // to — at reserve(), record() and isModelPriceable() alike.
    expect(isModelPriceable('claude-cli:haiku', 'chat')).toBe(true);
    const t = new BudgetTracker({ maxCostUsd: 5.0, label: 'test', auditPath });
    expect(() =>
      t.reserve({
        modelId: 'claude-cli:haiku',
        estimatedInputTokens: 1_000_000,
        maxOutputTokens: 0,
        kind: 'chat',
      }),
    ).not.toThrow();
    t.reserve({
      modelId: 'claude-cli:claude-haiku-5-5',
      estimatedInputTokens: 1_000_000,
      maxOutputTokens: 0,
      kind: 'chat',
    });
    const audit = readAudit();
    expect(audit.map((e) => e.event)).toEqual(['reserve', 'reserve']);
    // 1M input tokens bill at claude-haiku-5-5's long-prompt rate, $0.50/1M;
    // the alias and the id it resolves to project the same cost.
    expect(audit[0].projected_cost_usd).toBeCloseTo(0.5, 6);
    expect(audit[1].projected_cost_usd).toBe(audit[0].projected_cost_usd);
  });

  test('claude-cli:<dated-id> resolves Anthropic pricing via the model tail (parity guard for the alias path)', () => {
    // The DATED id tail ("claude-haiku-4-5-20251001") is itself a bare
    // ANTHROPIC_PRICING key, so the modelTail fallback prices this call at
    // the nominal Anthropic per-token rate. The alias path above must land
    // on exactly this.
    const t = new BudgetTracker({ maxCostUsd: 5.0, label: 'test', auditPath });
    expect(() =>
      t.reserve({
        modelId: 'claude-cli:claude-haiku-4-5-20251001',
        estimatedInputTokens: 1_000_000,
        maxOutputTokens: 0,
        kind: 'chat',
      }),
    ).not.toThrow();
    const audit = readAudit();
    expect(audit[0].event).toBe('reserve');
    expect(audit[0].projected_cost_usd).toBeCloseTo(1.0, 6);
  });

  test('v0.40.6.1: rerank kind for llama-server-reranker prices at $0 (no TX2 throw under --max-cost)', () => {
    // The FREE_LOCAL_RERANK_PROVIDERS contract — local inference costs
    // electricity, not API tokens. Pre-v0.40.6.1 setting --max-cost while
    // configured for a local reranker would TX2 hard-fail because the
    // lookupPricing fall-through path returned null for any provider not
    // in ANTHROPIC_PRICING. Now the rerank kind recognizes the local
    // provider prefix and returns zero pricing.
    const t = new BudgetTracker({ maxCostUsd: 0.0001, label: 'test', auditPath });
    expect(() =>
      t.reserve({
        modelId: 'llama-server-reranker:qwen3-reranker-4b',
        estimatedInputTokens: 5000,
        maxOutputTokens: 0,
        kind: 'rerank',
      }),
    ).not.toThrow();
    expect(t.totalSpent).toBe(0);
  });

  test('v0.40.6.1: rerank kind for arbitrary model id under llama-server-reranker provider still zero-priced', () => {
    // Empty allowlist on the recipe means any model id is valid; budget
    // path must agree.
    const t = new BudgetTracker({ maxCostUsd: 0.0001, label: 'test', auditPath });
    expect(() =>
      t.reserve({
        modelId: 'llama-server-reranker:some-custom-gguf-id',
        estimatedInputTokens: 5000,
        maxOutputTokens: 0,
        kind: 'rerank',
      }),
    ).not.toThrow();
  });

  test('v0.40.6.1: chat kind for the same provider prefix is NOT zero-priced (rerank-only contract)', () => {
    // The free-local zero-price applies ONLY to the rerank kind. If someone
    // wires a chat call through this provider with --max-cost, the TX2 hard-
    // fail behavior is preserved so the user gets a clear "no pricing entry"
    // signal rather than silent zero accounting.
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    let caught: unknown = null;
    try {
      t.reserve({
        modelId: 'llama-server-reranker:not-actually-a-chat-model',
        estimatedInputTokens: 100,
        maxOutputTokens: 100,
        kind: 'chat',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetExhausted);
    expect((caught as BudgetExhausted).reason).toBe('no_pricing');
  });

  test('v0.48.2: rerank kind for the voyage:rerank-2.5 default prices from the embedding table (no TX2 throw under --max-cost)', () => {
    const t = new BudgetTracker({ maxCostUsd: 0.001, label: 'test', auditPath });
    expect(() =>
      t.reserve({ modelId: 'voyage:rerank-2.5', estimatedInputTokens: 3000, maxOutputTokens: 0, kind: 'rerank' }),
    ).not.toThrow();
    expect(() =>
      t.record({ modelId: 'voyage:rerank-2.5', inputTokens: 3000, outputTokens: 0, kind: 'rerank' }),
    ).not.toThrow();
    // $0.05/1M * 3000 = $0.00015, under the cap — the default reranker is priced.
    expect(t.totalSpent).toBeGreaterThan(0);
  });

  test('#3223: rerank kind for voyage:rerank-2.5-lite prices from the embedding table (no TX2 throw under --max-cost)', () => {
    // Pre-fix: `search_mode: tokenmax` defaults the rerank-2.5-lite reranker ON
    // (docs/ai-providers/README.md), but lookupPricing's rerank branch
    // never consulted the embedding pricing table (where Voyage's
    // provider:model-keyed prices live) — so any --max-cost run that
    // reranked TX2 hard-failed with "no pricing entry" even after adding
    // the entry to EMBEDDING_PRICING alone. Fixed by wiring the rerank
    // branch to fall back to lookupEmbeddingPrice.
    const t = new BudgetTracker({ maxCostUsd: 0.0001, label: 'test', auditPath });
    expect(() =>
      t.reserve({
        modelId: 'voyage:rerank-2.5-lite',
        estimatedInputTokens: 3000,
        maxOutputTokens: 0,
        kind: 'rerank',
      }),
    ).not.toThrow();
    expect(t.totalSpent).toBe(0); // reserve() only projects; record() below banks it.
    expect(() =>
      t.record({
        modelId: 'voyage:rerank-2.5-lite',
        inputTokens: 3000,
        outputTokens: 0,
        kind: 'rerank',
      }),
    ).not.toThrow();
    // $0.02/1M * 3000 tokens = $0.00006, under the $0.0001 cap — proves the
    // real Voyage price was used, not a $0 fallback.
    expect(t.totalSpent).toBeCloseTo(0.00006, 9);
  });

  test('v0.40.x: local embed providers price at $0 (no TX2 throw under --max-cost)', () => {
    // FREE_LOCAL_EMBED_PROVIDERS — ollama / llama-server run on local inference
    // (electricity, not tokens). Pre-fix a --max-cost embed/reindex job
    // configured for a local provider TX2 hard-failed because
    // lookupEmbeddingPrice has no entry for them.
    for (const modelId of ['ollama:nomic-embed-text', 'llama-server:my-gguf']) {
      const t = new BudgetTracker({ maxCostUsd: 0.0001, label: 'test', auditPath });
      expect(() =>
        t.reserve({ modelId, estimatedInputTokens: 5000, maxOutputTokens: 0, kind: 'embed' }),
      ).not.toThrow();
      expect(t.totalSpent).toBe(0);
    }
  });

  test('v0.40.x REGRESSION: unknown hosted embed provider still TX2 hard-fails under cap', () => {
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    let caught: unknown = null;
    try {
      t.reserve({ modelId: 'mystery:some-embed-model', estimatedInputTokens: 100, maxOutputTokens: 0, kind: 'embed' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetExhausted);
    expect((caught as BudgetExhausted).reason).toBe('no_pricing');
  });

  test('#3628: unknown hosted rerank provider points no-pricing guidance at embedding-pricing', () => {
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    let caught: unknown = null;
    try {
      t.reserve({
        modelId: 'acmecorp:unpriced-reranker-v9',
        estimatedInputTokens: 100,
        maxOutputTokens: 0,
        kind: 'rerank',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetExhausted);
    expect((caught as BudgetExhausted).reason).toBe('no_pricing');
    expect((caught as Error).message).toContain('embedding-pricing.ts');
    expect((caught as Error).message).not.toContain('anthropic-pricing.ts');
  });

  test('v0.40.x REGRESSION: known hosted embed (openai) still real-priced (trips a tiny cap)', () => {
    // 3-small is $0.02/1M tokens. 1M tokens projects $0.02 > $0.0001 cap, so a
    // real (nonzero) price trips the cost gate — proving it's NOT on the $0
    // local-provider path. The local providers above do NOT throw at the same cap.
    const t = new BudgetTracker({ maxCostUsd: 0.0001, label: 'test', auditPath });
    let caught: unknown = null;
    try {
      t.reserve({ modelId: 'openai:text-embedding-3-small', estimatedInputTokens: 1_000_000, maxOutputTokens: 0, kind: 'embed' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetExhausted);
    expect((caught as BudgetExhausted).reason).toBe('cost');
  });
});

describe('BudgetTracker.record', () => {
  test('TX1: cumulative > cap after under-estimated call throws BudgetExhausted', () => {
    const t = new BudgetTracker({ maxCostUsd: 0.01, label: 'test', auditPath });
    // Reserve a small call (within cap)
    t.reserve({
      modelId: 'claude-haiku-4-5-20251001',
      estimatedInputTokens: 100,
      maxOutputTokens: 100,
      kind: 'chat',
    });
    // Provider returns way more than expected — cumulative blows past cap.
    let caught: unknown = null;
    try {
      t.record({
        modelId: 'claude-haiku-4-5-20251001',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        kind: 'chat',
      } as any);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetExhausted);
    expect((caught as BudgetExhausted).reason).toBe('cost');
    expect((caught as BudgetExhausted).cap).toBe(0.01);
    expect((caught as BudgetExhausted).spent).toBeGreaterThan(0.01);
    expect(t.totalSpent).toBeGreaterThan(0.01);
  });

  test('records actual usage on success and updates cumulative', () => {
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    t.record({
      modelId: 'claude-haiku-4-5-20251001',
      inputTokens: 1000,
      outputTokens: 500,
      kind: 'chat',
    } as any);
    // Haiku: ($1 × 1K/1M) + ($5 × 500/1K-K) = 0.001 + 0.0025 = 0.0035
    expect(t.totalSpent).toBeCloseTo(0.0035, 6);
    expect(t.snapshot().callsRecorded).toBe(1);
    const audit = readAudit();
    expect(audit.length).toBe(1);
    expect(audit[0].event).toBe('record');
    expect(audit[0].schema_version).toBe(1);
    expect(audit[0].actual_cost_usd).toBeCloseTo(0.0035, 6);
  });

  test('unpriced record: no throw, audited as record_unpriced', () => {
    const t = new BudgetTracker({ label: 'test', auditPath });
    expect(() =>
      t.record({
        modelId: 'mystery:unknown',
        inputTokens: 100,
        outputTokens: 100,
        kind: 'chat',
      } as any),
    ).not.toThrow();
    const audit = readAudit();
    expect(audit.some((e) => e.event === 'record_unpriced')).toBe(true);
    expect(t.totalSpent).toBe(0);
  });

  test('embed record uses embedding-pricing map', () => {
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    t.record({
      modelId: 'openai:text-embedding-3-large',
      inputTokens: 1_000_000,
      embeddingDims: 3072,
      kind: 'embed',
    } as any);
    // 1M tokens × $0.13/M = $0.13
    expect(t.totalSpent).toBeCloseTo(0.13, 6);
    const audit = readAudit();
    expect(audit[0].embedding_dims).toBe(3072);
    expect(audit[0].kind).toBe('embed');
  });
});

describe('BudgetTracker outstanding reservations (#4365)', () => {
  // Haiku 4.5: $1/M input + $5/M output → 10K in + 10K out projects $0.06.
  const estimate = {
    modelId: 'claude-haiku-4-5-20251001',
    estimatedInputTokens: 10_000,
    maxOutputTokens: 10_000,
    kind: 'chat' as const,
  };

  test('concurrent reservations count against the cap', () => {
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    // Bank $0.90 of real spend (900K input tokens at $1/M).
    t.record({ modelId: 'claude-haiku-4-5-20251001', inputTokens: 900_000, outputTokens: 0, kind: 'chat' });
    // One $0.06 projection fits ($0.96 ≤ $1.00)…
    expect(() => t.reserve(estimate)).not.toThrow();
    // …but a second concurrent one must NOT: $0.90 + $0.06 outstanding
    // + $0.06 projected = $1.02 > $1.00. Pre-fix, admission ignored the
    // in-flight reservation and every parallel call passed at $0.96.
    let caught: unknown = null;
    try {
      t.reserve(estimate);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BudgetExhausted);
    expect((caught as BudgetExhausted).reason).toBe('cost');
    expect((caught as Error).message).toContain('outstanding');
    const denied = readAudit().find((e) => e.event === 'reserve_denied');
    expect(denied).toBeDefined();
    expect(denied!.outstanding_usd as number).toBeCloseTo(0.06, 9);
  });

  test('record() settles the reservation: reserve→record→reserve at the same margin succeeds', () => {
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    t.record({ modelId: 'claude-haiku-4-5-20251001', inputTokens: 900_000, outputTokens: 0, kind: 'chat' });
    const reservation = t.reserve(estimate);
    // Actual usage far under the projection: cumulative $0.901. The record
    // settles the reservation it names (eng I6: by id, not FIFO-by-model).
    t.record({ modelId: 'claude-haiku-4-5-20251001', inputTokens: 1000, outputTokens: 0, kind: 'chat', reservation });
    // Outstanding released — the same $0.06 projection fits again
    // ($0.901 + $0.06 = $0.961 ≤ $1.00).
    expect(() => t.reserve(estimate)).not.toThrow();
  });

  test('record() under the post-resolution model id still settles (by reservation id)', () => {
    // gateway.chat reserves with the pre-resolution string (alias/bare/slash
    // form) but records `${recipe.id}:${modelId}` — a missed settle would leak
    // phantom outstanding budget forever. The id makes the model string moot.
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    t.record({ modelId: 'claude-haiku-4-5-20251001', inputTokens: 900_000, outputTokens: 0, kind: 'chat' });
    const reservation = t.reserve({ ...estimate, modelId: 'anthropic/claude-haiku-4-5-20251001' });
    t.record({ modelId: 'anthropic:claude-haiku-4-5-20251001', inputTokens: 1000, outputTokens: 0, kind: 'chat', reservation });
    expect(() => t.reserve(estimate)).not.toThrow();
  });

  test('unreserved records (expand/OCR) never drive outstanding negative', () => {
    const t = new BudgetTracker({ maxCostUsd: 1.0, label: 'test', auditPath });
    // Two records with no prior reserve — the pop must be a no-op both times.
    t.record({ modelId: 'claude-haiku-4-5-20251001', inputTokens: 1000, outputTokens: 0, kind: 'chat' });
    t.record({ modelId: 'claude-haiku-4-5-20251001', inputTokens: 1000, outputTokens: 0, kind: 'chat' });
    // Admission math is unaffected: $0.002 spent + $0.06 projected fits.
    expect(() => t.reserve(estimate)).not.toThrow();
  });
});

describe('BudgetTracker.admitReservation (wait for settlements, split, then refuse)', () => {
  // Haiku 4.5 at $1/M input: 100K input tokens project $0.10.
  const call = (tokens: number) => ({ modelId: 'claude-haiku-4-5-20251001', estimatedInputTokens: tokens, maxOutputTokens: 0, kind: 'chat' as const });
  const settle = (t: BudgetTracker, reservation: ReturnType<BudgetTracker['reserve']>, tokens: number) =>
    t.record({ modelId: 'claude-haiku-4-5-20251001', inputTokens: tokens, outputTokens: 0, kind: 'chat', reservation });

  test('a call that does not fit beside an in-flight one waits for it to settle instead of ending the run', async () => {
    const t = new BudgetTracker({ maxCostUsd: 0.15, label: 'test', auditPath, capSource: 'derived' });
    let exhausted = 0; t.onExhausted(() => exhausted++);
    const first = t.reserve(call(100_000));
    let admitted = false;
    const second = t.admitReservation(call(100_000)).then(a => { admitted = true; return a; });
    await Promise.resolve();
    expect(admitted).toBe(false);
    settle(t, first, 25_000);
    expect(await second).toMatchObject({ kind: 'admitted', reservation: expect.any(String) });
    expect(exhausted).toBe(0);
    expect(readAudit().some(e => e.event === 'reserve_denied')).toBe(false);
  });

  test('a call too large for the cap even alone answers split without logging or firing; unsplittable, it is refused once nothing is in flight', async () => {
    const t = new BudgetTracker({ maxCostUsd: 0.15, label: 'test', auditPath, capSource: 'derived' });
    let exhausted = 0; t.onExhausted(() => exhausted++);
    const inFlight = t.reserve(call(100_000));
    expect(await t.admitReservation(call(200_000), { allowSplit: true })).toEqual({ kind: 'split' });
    expect(exhausted).toBe(0);
    const refused = t.admitReservation(call(200_000)).catch(err => err);
    await Promise.resolve();
    expect(exhausted).toBe(0); // the in-flight call settles first
    settle(t, inFlight, 100_000);
    const err = await refused;
    expect(err).toBeInstanceOf(BudgetExhausted);
    expect(err).toMatchObject({ reason: 'cost', capSource: 'derived', cap: 0.15, outstanding: 0 });
    expect(err.spent).toBeCloseTo(0.1, 9);
    expect(err.projected).toBeCloseTo(0.2, 9);
    expect(err.message).toContain('outstanding');
    expect(err.message).not.toContain('--max-cost');
    expect(exhausted).toBe(1);
    expect(readAudit().filter(e => e.event === 'reserve_denied')).toHaveLength(1);
  });

  test('a hold nothing settles is not waited on, and an aborted wait rejects with the signal reason', async () => {
    const held = new BudgetTracker({ maxCostUsd: 0.15, label: 'test', auditPath });
    held.holdUsd(0.1, 'claude-haiku-4-5-20251001', 'batch.hold');
    expect(await held.admitReservation(call(100_000), { allowSplit: true })).toEqual({ kind: 'split' });
    await expect(held.admitReservation(call(100_000))).rejects.toBeInstanceOf(BudgetExhausted);

    const t = new BudgetTracker({ maxCostUsd: 0.15, label: 'test', auditPath });
    const inFlight = t.reserve(call(100_000));
    const controller = new AbortController();
    const waiting = t.admitReservation(call(100_000), { signal: controller.signal }).catch(err => err);
    controller.abort(new Error('stopped'));
    expect(await waiting).toMatchObject({ message: 'stopped' });
    // The abandoned waiter left nothing behind: the next settlement admits a new call.
    settle(t, inFlight, 1_000);
    expect(await t.admitReservation(call(100_000))).toMatchObject({ kind: 'admitted' });
  });

  test('uncapped and unpriced calls are admitted exactly as reserve() admits them', async () => {
    expect(await new BudgetTracker({ label: 'test', auditPath }).admitReservation(call(100_000))).toEqual({ kind: 'admitted', reservation: undefined });
    const derived = new BudgetTracker({ maxCostUsd: 1, label: 'test', auditPath, capSource: 'derived' });
    expect(await derived.admitReservation({ ...call(1), modelId: 'unknown-example:model' })).toEqual({ kind: 'admitted', reservation: undefined });
    const user = new BudgetTracker({ maxCostUsd: 1, label: 'test', auditPath });
    await expect(user.admitReservation({ ...call(1), modelId: 'unknown-example:model' })).rejects.toMatchObject({ reason: 'no_pricing' });
  });
});

describe('BudgetTracker.onExhausted', () => {
  test('fires once, synchronously, before throw propagates', () => {
    const t = new BudgetTracker({ maxCostUsd: 0.001, label: 'test', auditPath });
    let fired = 0;
    let firedBeforeThrow = false;
    t.onExhausted(() => {
      fired++;
      firedBeforeThrow = true;
    });
    expect(() =>
      t.reserve({
        modelId: 'claude-opus-4-7',
        estimatedInputTokens: 1000,
        maxOutputTokens: 1000,
        kind: 'chat',
      }),
    ).toThrow(BudgetExhausted);
    expect(fired).toBe(1);
    expect(firedBeforeThrow).toBe(true);
    // Subsequent throws don't refire the callback (record() over cap should
    // not re-trigger).
    try {
      t.record({
        modelId: 'claude-opus-4-7',
        inputTokens: 10_000_000,
        outputTokens: 0,
        kind: 'chat',
      } as any);
    } catch {
      /* expected */
    }
    expect(fired).toBe(1);
  });
});

describe('extractUsageFromError (A3 amended)', () => {
  const fallback = { inputTokens: 5000, outputTokens: 5000 };

  test('reads top-level err.usage (Anthropic shape)', () => {
    const err = { usage: { input_tokens: 100, output_tokens: 50 } };
    expect(extractUsageFromError(err, fallback)).toEqual({ inputTokens: 100, outputTokens: 50 });
  });

  test('reads nested err.response.usage (OpenAI shape)', () => {
    const err = { response: { usage: { input_tokens: 200, output_tokens: 75 } } };
    expect(extractUsageFromError(err, fallback)).toEqual({ inputTokens: 200, outputTokens: 75 });
  });

  test('camelCase usage variant', () => {
    const err = { usage: { inputTokens: 300, outputTokens: 100 } };
    expect(extractUsageFromError(err, fallback)).toEqual({ inputTokens: 300, outputTokens: 100 });
  });

  test('returns pessimistic fallback when no usage present (A3 amended)', () => {
    const err = new Error('network blew up');
    // Critical: fallback must be the pessimistic ceiling (maxOutputTokens),
    // not the optimistic pre-call estimate. Caller passes
    // { inputTokens: estimatedInput, outputTokens: maxOutput }.
    expect(extractUsageFromError(err, fallback)).toEqual({
      inputTokens: 5000,
      outputTokens: 5000,
    });
  });

  test('partial usage uses fallback for the missing half', () => {
    const err = { usage: { input_tokens: 50 } };
    expect(extractUsageFromError(err, fallback)).toEqual({
      inputTokens: 50,
      outputTokens: 5000,
    });
  });

  test('handles primitives + null without throwing', () => {
    expect(extractUsageFromError(null, fallback)).toEqual(fallback);
    expect(extractUsageFromError(undefined, fallback)).toEqual(fallback);
    expect(extractUsageFromError('boom', fallback)).toEqual(fallback);
    expect(extractUsageFromError(42, fallback)).toEqual(fallback);
  });
});

describe('Audit JSONL schema (A2 amended — schema-stable)', () => {
  test('every line has schema_version=1 and the documented field set', () => {
    const t = new BudgetTracker({ maxCostUsd: 0.5, label: 'phase-x', auditPath });
    t.reserve({
      modelId: 'claude-haiku-4-5-20251001',
      estimatedInputTokens: 1000,
      maxOutputTokens: 1000,
      kind: 'chat',
      label: 'phase-x.cross',
    });
    t.record({
      modelId: 'claude-haiku-4-5-20251001',
      inputTokens: 800,
      outputTokens: 600,
      kind: 'chat',
      label: 'phase-x.cross',
    } as any);
    const audit = readAudit();
    expect(audit.length).toBe(2);
    for (const line of audit) {
      expect(line.schema_version).toBe(1);
      expect(typeof line.ts).toBe('string');
      expect(line.label).toBe('phase-x');
      expect(line.sub_label).toBe('phase-x.cross');
      expect(['reserve', 'record']).toContain(line.event as string);
    }
  });
});

describe('BudgetTracker.snapshot', () => {
  test('reports elapsed time + cumulative + caps', () => {
    const t = new BudgetTracker({ maxCostUsd: 1, maxRuntimeMs: 60_000, label: 'x', auditPath });
    const s = t.snapshot();
    expect(s.cumulativeCostUsd).toBe(0);
    expect(s.maxCostUsd).toBe(1);
    expect(s.maxRuntimeMs).toBe(60_000);
    expect(s.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(s.callsRecorded).toBe(0);
  });
});
