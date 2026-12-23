/**
 * GST-4681 — Dec 1, 2026 frontier model pricing & bare/colon/slash lookup.
 *
 * Proves google:gemini-4-neon and every Dec 1 frontier model resolve exact
 * canonical pricing (input, output, cache_read) across provider-prefixed
 * (colon and slash) and bare forms with zero BUDGET_METER_NO_PRICING warning,
 * while router/proxy prefixes, wrong explicit providers, malformed leading
 * separators, and unpriced ids still fail closed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { CANONICAL_PRICING, canonicalLookup } from '../src/core/model-pricing.ts';
import { BudgetMeter, _resetBudgetMeterWarningsForTest } from '../src/core/cycle/budget-meter.ts';
import { BudgetTracker, _resetBudgetTrackerWarningsForTest } from '../src/core/budget/budget-tracker.ts';
import { estimateChatCostUsd } from '../src/core/ai/chat-usage.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { pinQuestion } from '../src/core/questions/service.ts';
import { refreshPin } from '../src/core/questions/refresh.ts';
import { parseQuestionId } from '../src/core/questions/identity.ts';
import { ENTITY, QUESTION, localCtx, seedBrain, stubAnswer, stubChat } from './helpers/pinned-questions-fixture.ts';
import { google } from '../src/core/ai/recipes/google.ts';
import { anthropic } from '../src/core/ai/recipes/anthropic.ts';
import { claudeCli } from '../src/core/ai/recipes/claude-cli.ts';
import { thinkingOffControl } from '../src/core/ai/thinking-off.ts';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  THINKING_MODEL_MAX_OUTPUT_TOKENS,
  defaultMaxOutputTokens,
  isThinkingModel,
  thinkingOffOutputCap,
} from '../src/core/ai/gateway.ts';
import { getProviderCapabilities } from '../src/core/ai/capabilities.ts';
import { rankOpenAIChatModels } from '../src/core/ai/openai-latest.ts';
import { routerSettings } from '../src/core/skills/resolver/config.ts';
import { PICKER_MAX_OUTPUT_TOKENS, PICKER_REASONING_OUTPUT_TOKENS, pickSkills } from '../src/core/skills/resolver/router.ts';
import { ANTHROPIC_OUTPUT_CAPS } from '../src/core/brainstorm/judges.ts';

interface ExpectedFrontierRow {
  provider: string;
  model: string;
  input: number;
  output: number;
  cache_read: number;
}

const DEC_1_FRONTIER_MODELS: readonly ExpectedFrontierRow[] = [
  // Google
  { provider: 'google', model: 'gemini-4-neon', input: 3.00, output: 15.00, cache_read: 0.15 },
  { provider: 'google', model: 'gemini-4-carbon', input: 4.00, output: 20.00, cache_read: 0.20 },
  { provider: 'google', model: 'gemini-4-argon', input: 4.00, output: 20.00, cache_read: 0.20 },
  { provider: 'google', model: 'gemini-4-hydrogen', input: 1.50, output: 7.50, cache_read: 0.075 },
  { provider: 'google', model: 'gemini-3.8-flash', input: 1.5, output: 7.5, cache_read: 0.15 },
  // Anthropic
  { provider: 'anthropic', model: 'claude-fable-5-2', input: 8.00, output: 40.00, cache_read: 0.20 },
  { provider: 'anthropic', model: 'claude-opus-5-6', input: 4.00, output: 20.00, cache_read: 0.20 },
  { provider: 'anthropic', model: 'claude-opus-5-5', input: 4.00, output: 20.00, cache_read: 0.20 },
  { provider: 'anthropic', model: 'claude-sonnet-5-6', input: 2.00, output: 10.00, cache_read: 0.10 },
  { provider: 'anthropic', model: 'claude-sonnet-5-5', input: 2.00, output: 10.00, cache_read: 0.10 },
  { provider: 'anthropic', model: 'claude-haiku-5-5', input: 0.10, output: 0.50, cache_read: 0.01 },
  // OpenAI
  { provider: 'openai', model: 'gpt-6.2-astra', input: 8.00, output: 40.00, cache_read: 0.40 },
  { provider: 'openai', model: 'gpt-6.2-sol', input: 2.00, output: 10.00, cache_read: 0.10 },
  { provider: 'openai', model: 'gpt-6-luna', input: 0.10, output: 0.50, cache_read: 0.01 },
  { provider: 'openai', model: 'gpt-6.1-terra', input: 1.00, output: 5.00, cache_read: 0.05 },
  // DeepSeek / xAI / Meta
  { provider: 'deepseek', model: 'deepseek-v4-pro', input: 1.32, output: 3.96, cache_read: 0.044 },
  { provider: 'deepseek', model: 'deepseek-v4.1-flash-1017', input: 0.30, output: 1.20, cache_read: 0.006 },
  { provider: 'xai', model: 'grok-4.7', input: 2.00, output: 6.00, cache_read: 0.50 },
  { provider: 'meta', model: 'muse-spark-1.3', input: 1.25, output: 4.25, cache_read: 0.15 },
];

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-frontier-pricing-'));
  _resetBudgetMeterWarningsForTest();
  _resetBudgetTrackerWarningsForTest();
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('GST-4681 — Dec 1 frontier canonical pricing & normalization', () => {
  test('every Dec 1 frontier model has exact input, output, and cache_read rates in CANONICAL_PRICING', () => {
    for (const row of DEC_1_FRONTIER_MODELS) {
      const key = `${row.provider}:${row.model}`;
      const pricing = CANONICAL_PRICING[key];
      expect(pricing, `missing canonical row for ${key}`).toBeDefined();
      expect(pricing!.input, `${key} input`).toBeCloseTo(row.input, 10);
      expect(pricing!.output, `${key} output`).toBeCloseTo(row.output, 10);
      expect(pricing!.cache_read, `${key} cache_read`).toBeCloseTo(row.cache_read, 10);
    }
  });

  test('every Gemini 4 model prices written cache tokens at 1.25x its input rate', () => {
    const rows = Object.entries(CANONICAL_PRICING).filter(([key]) => key.startsWith('google:gemini-4-'));
    expect(rows.length).toBe(4);
    for (const [key, p] of rows) expect(p.cache_write, key).toBeCloseTo(p.input * 1.25, 10);
  });

  test('canonicalLookup resolves every Dec 1 frontier model across colon, slash, bare, and cased/trimmed forms', () => {
    for (const row of DEC_1_FRONTIER_MODELS) {
      const variants = [
        `${row.provider}:${row.model}`,
        `${row.provider}/${row.model}`,
        row.model,
        `  ${row.provider.toUpperCase()}:${row.model.toUpperCase()}  `,
        `${row.provider.toUpperCase()}/${row.model.toUpperCase()}`,
        row.model.toUpperCase(),
      ];
      for (const id of variants) {
        const hit = canonicalLookup(id);
        expect(hit, `canonicalLookup("${id}") missed`).toBeDefined();
        expect(hit!.input, `${id} input`).toBeCloseTo(row.input, 10);
        expect(hit!.output, `${id} output`).toBeCloseTo(row.output, 10);
        expect(hit!.cache_read, `${id} cache_read`).toBeCloseTo(row.cache_read, 10);
      }
    }
  });

  test('BudgetMeter prices every Dec 1 frontier model across colon, slash, and bare forms with zero BUDGET_METER_NO_PRICING warning', () => {
    let stderr = '';
    const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
      return true;
    }) as typeof process.stderr.write);

    try {
      const meter = new BudgetMeter({ budgetUsd: 100, phase: 'standing_questions', auditPath: join(tmpDir, 'meter.jsonl') });
      const inTokens = 100_000;
      const maxOutTokens = 20_000;
      for (const row of DEC_1_FRONTIER_MODELS) {
        const expectedUsd = (inTokens / 1_000_000) * row.input + (maxOutTokens / 1_000_000) * row.output;
        for (const id of [`${row.provider}:${row.model}`, `${row.provider}/${row.model}`, row.model]) {
          const check = meter.check({
            modelId: id,
            estimatedInputTokens: inTokens,
            maxOutputTokens: maxOutTokens,
            label: `test:${id}`,
          });
          expect(check.allowed, `${id} should be allowed`).toBe(true);
          expect(check.unpriced, `${id} must not be marked unpriced`).toBeFalsy();
          expect(check.estimatedCostUsd, `${id} cost`).toBeCloseTo(expectedUsd, 10);
        }
      }
      expect(meter.unpricedSubmits).toBe(0);
    } finally {
      spy.mockRestore();
    }

    expect(stderr).not.toContain('BUDGET_METER_NO_PRICING');
  });

  test('estimateChatCostUsd bills cache_read_tokens at the verified cache_read rate across colon, slash, and bare forms', () => {
    for (const id of ['google:gemini-4-neon', 'google/gemini-4-neon', 'gemini-4-neon']) {
      const cost = estimateChatCostUsd(id, {
        input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cache_read_tokens: 1_000_000,
      });
      expect(cost, `estimateChatCostUsd("${id}")`).toBeCloseTo(3.00 + 15.00 + 0.15, 10);
    }
    const astraCost = estimateChatCostUsd('openai:gpt-6.2-astra', {
      input_tokens: 500_000,
      output_tokens: 100_000,
      cache_read_tokens: 1_000_000,
    });
    expect(astraCost).toBeCloseTo(4.00 + 4.00 + 0.40, 10);
  });

  test('BudgetTracker admits capped reservations for google:gemini-4-neon and Dec 1 frontier models without no_pricing', () => {
    const tracker = new BudgetTracker({ label: 'gst4681', maxCostUsd: 10, auditPath: join(tmpDir, 'tracker.jsonl') });
    for (const id of [
      'google:gemini-4-neon',
      'google/gemini-4-neon',
      'gemini-4-neon',
      'google:gemini-4-carbon',
      'openai:gpt-6.1-terra',
      'deepseek:deepseek-v4.1-flash-1017',
      'xai:grok-4.7',
      'meta:muse-spark-1.3',
    ]) {
      expect(() => tracker.reserve({
        modelId: id,
        kind: 'chat',
        estimatedInputTokens: 10_000,
        maxOutputTokens: 2_000,
        label: id,
      })).not.toThrow();
    }
  });

  test('fail-closed boundaries hold: router/proxy ids, wrong explicit providers, malformed separators, router-only tails, and prototype keys miss', () => {
    for (const bad of [
      'openrouter:google/gemini-4-neon',
      'openrouter:openai/gpt-6.2-astra',
      'openrouter:anthropic/claude-opus-5-5',
      'proxy:gemini-4-neon',
      'litellm:gemini-4-neon',
      'anthropic:gemini-4-neon',
      'openai:gemini-4-neon',
      'google:gpt-6.2-sol',
      ':gemini-4-neon',
      '/gemini-4-neon',
      'deepseek-v4-flash-0731',
      'qwen3.7-flash',
      'glm-5.2',
      'constructor',
      'toString',
      '__proto__',
      'gemini-3-pro',
    ]) {
      expect(canonicalLookup(bad), `canonicalLookup("${bad}") must miss`).toBeUndefined();
    }
  });

  test('recipes list Dec 1 frontier models without changing defaults', () => {
    expect(google.touchpoints.chat!.models[0]).toBe('gemini-3.5-flash-lite');
    for (const id of ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash']) {
      expect(google.touchpoints.chat!.models).toContain(id);
    }
    expect(anthropic.touchpoints.chat!.models).toContain('claude-fable-5-2');
    expect(anthropic.touchpoints.chat!.model_context_tokens?.['claude-fable-5-2']).toBe(1_000_000);
    expect(claudeCli.touchpoints.chat!.models).toContain('claude-fable-5-2');
    expect(claudeCli.touchpoints.expansion!.models).toContain('claude-fable-5-2');
  });
});

describe('GST-4681 — pinned-questions mode:full refresh on Gemini 4 models', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine?.disconnect();
  }, 60_000);

  test('refreshPin(full:true) on google:gemini-4-neon and google:gemini-4-carbon meters exact canonical rates with zero BUDGET_METER_NO_PRICING', async () => {
    const seeded = await seedBrain(engine);
    const created = await pinQuestion(
      localCtx(engine, seeded.sourceId),
      { question: QUESTION, scope: { entity: ENTITY } },
      { chat: stubChat().fn },
    );
    const { slug } = parseQuestionId(created.receipt.id, seeded.sourceId)!;

    for (const { model, responseModel, inputRate, outputRate } of [
      { model: 'google:gemini-4-neon', responseModel: 'gemini-4-neon', inputRate: 3.00, outputRate: 15.00 },
      { model: 'google:gemini-4-carbon', responseModel: 'google:gemini-4-carbon', inputRate: 4.00, outputRate: 20.00 },
    ]) {
      await engine.setConfig('models.standing_questions', model);
      _resetBudgetMeterWarningsForTest();
      let stderr = '';
      const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
        stderr += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
        return true;
      }) as typeof process.stderr.write);

      const meter = new BudgetMeter({ budgetUsd: 5.0, phase: 'standing_questions', auditPath: join(tmpDir, `pq-${responseModel}.jsonl`) });
      let outcome;
      try {
        outcome = await refreshPin(engine, seeded.sourceId, slug, {
          trigger: 'manual',
          full: true,
          meter,
          leaseOwner: 'gst4681-test',
          chat: async (req) => ({
            text: stubAnswer(req.user),
            usage: { input_tokens: 10_000, output_tokens: 2_000 },
            model: responseModel,
          }),
        });
      } finally {
        spy.mockRestore();
      }

      expect(stderr).not.toContain('BUDGET_METER_NO_PRICING');
      expect(meter.unpricedSubmits).toBe(0);
      expect(outcome.status).toBe('published');
      if (outcome.status === 'published') {
        expect(outcome.mode).toBe('full');
        expect(outcome.cost_usd).toBeCloseTo((10_000 / 1_000_000) * inputRate + (2_000 / 1_000_000) * outputRate, 10);
      }
      // Verify meter.totalSpent used exact model pricing (8,000 est input + 8,192 default max output), not fallback.
      expect(meter.totalSpent).toBeCloseTo((8_000 / 1_000_000) * inputRate + (8_192 / 1_000_000) * outputRate, 10);
    }
  });
});

describe('GST-4681 — Gemini 4 thinking-off floor, skill-resolver Google thinkingLevel, gpt-6.1-terra metered-only, DeepSeek Flash lockstep', () => {
  test('Gemini 4 tiers receive thinkingLevel:low and 32k headroom in thinking-off', () => {
    for (const model of [
      'google:gemini-4-neon',
      'google:gemini-4-carbon',
      'google:gemini-4-argon',
      'google:gemini-4-hydrogen',
      'google:gemini-3.8-flash',
    ]) {
      expect(thinkingOffControl(model)).toEqual({
        set: { namespace: 'google', options: { thinkingConfig: { thinkingLevel: 'low' } } },
        disables: false,
      });
      expect(thinkingOffOutputCap(model, 2000)).toBe(THINKING_MODEL_MAX_OUTPUT_TOKENS);
    }
    expect(thinkingOffControl('google:gemini-4-neon-image')).toBeUndefined();
  });

  test('skill-resolver router-http uses thinkingLevel:low and pickerReasons:true for Gemini 4 and 3.7/3.8-flash/3*-pro while keeping minimal for 3.5-flash-lite', async () => {
    const captured: Array<{ path: string; body: any }> = [];
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        captured.push({ path: new URL(req.url).pathname, body: await req.json() });
        return Response.json({
          candidates: [{
            content: {
              parts: [
                { thought: true, text: 'considering {not json} internally' },
                { text: '{"needed":false,"skills":[]}' },
              ],
            },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 2 },
        });
      },
    });
    const home = mkdtempSync(join(tmpdir(), 'gbrain-frontier-picker-'));
    try {
      const env = {
        GOOGLE_GENERATIVE_AI_BASE_URL: `http://127.0.0.1:${srv.port}`,
        GOOGLE_GENERATIVE_AI_API_KEY: 'stub-key',
      } as unknown as NodeJS.ProcessEnv;
      const stubPricing = {
        canonicalLookup: () => ({ input: 1, output: 2 }),
        priceAtPromptSize: (p: { input: number; output: number }) => p,
      };
      const cases: Array<[string, 'low' | 'minimal', number]> = [
        ['google:gemini-4-neon', 'low', PICKER_REASONING_OUTPUT_TOKENS],
        ['google:gemini-4-carbon', 'low', PICKER_REASONING_OUTPUT_TOKENS],
        ['google:gemini-4-argon', 'low', PICKER_REASONING_OUTPUT_TOKENS],
        ['google:gemini-4-hydrogen', 'low', PICKER_REASONING_OUTPUT_TOKENS],
        ['google:gemini-3.8-flash', 'low', PICKER_REASONING_OUTPUT_TOKENS],
        ['google:gemini-3.7-flash', 'low', PICKER_REASONING_OUTPUT_TOKENS],
        ['google:gemini-3.1-pro', 'low', PICKER_REASONING_OUTPUT_TOKENS],
        ['google:gemini-3.5-flash-lite', 'minimal', PICKER_MAX_OUTPUT_TOKENS],
        ['google:gemini-3.7-flash-lite', 'minimal', PICKER_MAX_OUTPUT_TOKENS],
        ['google:gemini-3.8-flash-lite', 'minimal', PICKER_MAX_OUTPUT_TOKENS],
        ['google:gemini-4.1-neon', 'minimal', PICKER_MAX_OUTPUT_TOKENS],
      ];
      for (const [model, expectedLevel, expectedTokens] of cases) {
        const s = routerSettings({ router: true, router_model: model });
        const out = await pickSkills(home, 'hi', [{ id: 'deploy', description: 'Deploy service' }], s, 5000, env, Date.now, { pricing: stubPricing });
        expect(out.ok).toBe(true);
        if (out.ok) expect(out.needed).toBe(false);
        const last = captured[captured.length - 1]!;
        expect(last.body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: expectedLevel });
        expect(last.body.generationConfig.maxOutputTokens).toBe(expectedTokens);
      }
    } finally {
      srv.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('rankOpenAIChatModels treats gpt-6.1-terra as metered-only so pricing it does not flip OpenAI defaults', () => {
    const withSix = rankOpenAIChatModels([
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.1-terra',
      'gpt-6.1-sol',
      'gpt-6-luna',
    ]);
    expect(withSix.tiers).toEqual({
      utility: 'openai:gpt-6-luna',
      reasoning: 'openai:gpt-6.2-sol',
      deep: 'openai:gpt-6.2-sol',
      subagent: 'openai:gpt-6.2-sol',
    });
    expect(withSix.newestUnpriced).toBeUndefined();

    // Account with gpt-6.1-terra alongside gpt-5.6 must not let gpt-6.1-terra hijack all four tiers.
    const withFive = rankOpenAIChatModels([
      'gpt-6.1-terra',
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
    ]);
    expect(withFive.tiers).toEqual({
      utility: 'openai:gpt-5.6-luna',
      reasoning: 'openai:gpt-5.6-terra',
      deep: 'openai:gpt-5.6-sol',
      subagent: 'openai:gpt-5.6-terra',
    });
    expect(withFive.newestUnpriced).toBeUndefined();

    // Account exposing only gpt-6.1-terra returns null tiers rather than adopting it as default.
    expect(rankOpenAIChatModels(['gpt-6.1-terra'])).toEqual({ tiers: null });
  });

  test('DeepSeek Flash aliases stay in lockstep with deepseek-v4.1-flash-1017 including cache_read', () => {
    const expected = { input: 0.30, output: 1.20, cache_read: 0.006 };
    expect(CANONICAL_PRICING['deepseek:deepseek-flash']).toEqual(expected);
    expect(CANONICAL_PRICING['deepseek:deepseek-v4-flash']).toEqual(expected);
    expect(CANONICAL_PRICING['deepseek:deepseek-v4.1-flash-1017']).toEqual(expected);
  });

  test('google.touchpoints.chat declares thinking_by_default for mandatory-thinking Gemini models while keeping flash-lite defaults false', () => {
    for (const model of [
      'google:gemini-4-neon',
      'google:gemini-4-carbon',
      'google:gemini-4-argon',
      'google:gemini-4-hydrogen',
      'google:gemini-3.8-flash',
      'google:gemini-3.7-flash',
      'google:gemini-3.1-pro',
      'google:gemini-2.5-pro',
    ]) {
      expect(getProviderCapabilities(model).supportsThinking).toBe(true);
      expect(isThinkingModel(model)).toBe(true);
      expect(defaultMaxOutputTokens(model)).toBe(THINKING_MODEL_MAX_OUTPUT_TOKENS);
    }

    for (const nonThinking of [
      'google:gemini-3.5-flash-lite',
      'google:gemini-2.5-flash-lite',
      'google:gemini-3.8-flash-lite',
      'google:gemini-2.5-flash',
      'google:gemini-4-neon-image',
    ]) {
      expect(getProviderCapabilities(nonThinking).supportsThinking).toBe(false);
      expect(isThinkingModel(nonThinking)).toBe(false);
      expect(defaultMaxOutputTokens(nonThinking)).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
    }
  });

  test('brainstorm judges ANTHROPIC_OUTPUT_CAPS includes claude-fable-5-2 at 64,000', () => {
    expect(ANTHROPIC_OUTPUT_CAPS['claude-fable-5-2']).toBe(64_000);
  });
});
