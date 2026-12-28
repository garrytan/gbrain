/**
 * GST-6499 (R160 / GST-6480): Resolve openai:gpt-6.3-astra for new OpenAI
 * frontier cross-modal judge selections and register verified $8/$40/$0.40
 * short-context (<=272K) and $16/$60/$0.80 long-context (>272K) canonical
 * pricing across colon, slash, and bare forms without changing non-OpenAI
 * seats, explicit pins, historical prices, or regular builder/tier defaults.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  DEFAULT_SLOTS,
  estimateCost,
  estimateSlotCallMicros,
  resolveCrossModalSlotCallOptions,
  runEval as realRunEval,
  type RunEvalResult,
  type SlotConfig,
} from '../src/core/cross-modal-eval/runner.ts';
import { runEvalCrossModal, substituteUnavailableDefaultSlots } from '../src/commands/eval-cross-modal.ts';
import { runModels } from '../src/commands/models.ts';
import {
  __setChatTransportForTests,
  configureGateway,
  isAvailable,
  reconfigureGatewayWithEngine,
  resetGateway,
  thinkingOffOutputCap,
} from '../src/core/ai/gateway.ts';
import { openai, openaiModelSupportsPromptCache } from '../src/core/ai/recipes/openai.ts';
import { resolveChatContextTokens, resolveRecipe } from '../src/core/ai/model-resolver.ts';
import { getProviderCapabilities } from '../src/core/ai/capabilities.ts';
import { thinkingOffControl } from '../src/core/ai/thinking-off.ts';
import { getGatewayModelSource } from '../src/core/ai/gateway-model-sources.ts';
import {
  _resetOpenAILatestForTests,
  latestOpenAIFrontierAstra,
  latestOpenAITiers,
  rankOpenAIChatModels,
  refreshLatestOpenAIModels,
} from '../src/core/ai/openai-latest.ts';
import { estimateChatCostUsd } from '../src/core/ai/chat-usage.ts';
import { BudgetMeter, _resetBudgetMeterWarningsForTest } from '../src/core/cycle/budget-meter.ts';
import { BudgetTracker, _resetBudgetTrackerWarningsForTest } from '../src/core/budget/budget-tracker.ts';
import {
  CANONICAL_PRICING,
  CANONICAL_PRICING_VERSION,
  canonicalLookup,
  priceAtPromptSize,
} from '../src/core/model-pricing.ts';
import { DEFAULT_ALIASES, openaiStaticTierFallback } from '../src/core/model-config.ts';
import { getPricing as takesQualityPricing } from '../src/core/takes-quality-eval/pricing.ts';
import { maxOutputTokensFor } from '../src/core/think/index.ts';
import { priceUsageEvent } from '../src/core/usage-ledger/pricing.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

const NO_EXPLICIT = { A: undefined, B: undefined, C: undefined };
const THREE_PROVIDER_ENV = {
  GOOGLE_GENERATIVE_AI_API_KEY: 'stub-key',
  ANTHROPIC_API_KEY: 'stub-key',
  OPENAI_API_KEY: 'stub-key',
};

function fetchModelsReturning(ids: string[]): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 })
  ) as unknown as typeof fetch;
}

describe('GST-6499 — OpenAI frontier judge selection (GPT-6.3 Astra)', () => {
  let tmpDir: string;
  let homeDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-gst6499-'));
    homeDir = emptyHome();
    _resetOpenAILatestForTests();
    _resetBudgetMeterWarningsForTest();
    _resetBudgetTrackerWarningsForTest();
  });

  afterEach(() => {
    __setChatTransportForTests(null);
    resetGateway();
    _resetOpenAILatestForTests();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('fresh three-provider config (Google, Anthropic, OpenAI) substitutes openai:gpt-6.3-astra instead of Sol', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, () => {
    for (const chatModel of [undefined, 'anthropic:claude-sonnet-5-5', 'google:gemini-3.5-flash-lite'] as const) {
      configureGateway({
        chat_model: chatModel,
        env: THREE_PROVIDER_ENV,
      });
      const lines: string[] = [];
      const out = substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT, line => lines.push(line));
      expect(out).toEqual([
        { id: 'A', model: 'google:gemini-4-neon' },
        { id: 'B', model: 'anthropic:claude-opus-5-5' },
        { id: 'C', model: 'openai:gpt-6.3-astra' },
      ]);
      expect(lines).toEqual([
        '[eval cross-modal] slot C default deepseek:deepseek-v4-pro has no usable provider here; ' +
          'using available provider model openai:gpt-6.3-astra instead (#4636).\n',
      ]);
    }
    });
  });

  test('multi-provider OpenAI+Anthropic, Google+OpenAI, and Google+OpenAI+DeepSeek substitute openai:gpt-6.3-astra', async () => {
    await withEnv({ GBRAIN_HOME: homeDir }, () => {
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-5-5',
      env: { OPENAI_API_KEY: 'stub-key', ANTHROPIC_API_KEY: 'stub-key' },
    });
    expect(substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT).map(s => s.model)).toEqual([
      'openai:gpt-6.3-astra',
      'anthropic:claude-opus-5-5',
      'anthropic:claude-sonnet-5-5',
    ]);

    configureGateway({
      chat_model: 'google:gemini-3.5-flash-lite',
      env: { GOOGLE_GENERATIVE_AI_API_KEY: 'stub-key', OPENAI_API_KEY: 'stub-key' },
    });
    expect(substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT).map(s => s.model)).toEqual([
      'google:gemini-4-neon',
      'openai:gpt-6.3-astra',
      'google:gemini-3.5-flash-lite',
    ]);

    configureGateway({
      chat_model: 'deepseek:deepseek-flash',
      env: {
        GOOGLE_GENERATIVE_AI_API_KEY: 'stub-key',
        OPENAI_API_KEY: 'stub-key',
        DEEPSEEK_API_KEY: 'stub-key',
      },
    });
    expect(substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT).map(s => s.model)).toEqual([
      'google:gemini-4-neon',
      'openai:gpt-6.3-astra',
      'deepseek:deepseek-v4-pro',
    ]);
    });
  });

  test('unpinned Google+OpenAI+DeepSeek after reconfigureGatewayWithEngine prefers Astra over implicit tier_default Sol', async () => {
    const stubEngine = {
      async getAllConfig(): Promise<Record<string, string>> { return {}; },
      async getConfig(): Promise<string | null> { return null; },
    };
    const env = {
      GOOGLE_GENERATIVE_AI_API_KEY: 'stub-key',
      OPENAI_API_KEY: 'stub-key',
      DEEPSEEK_API_KEY: 'stub-key',
    };
    await withEnv(
      {
        GBRAIN_HOME: homeDir,
        GBRAIN_MODEL: undefined,
        GBRAIN_CHAT_MODEL: undefined,
        ANTHROPIC_API_KEY: undefined,
        ...env,
      },
      async () => {
        configureGateway({ env });
        const reconfigured = await reconfigureGatewayWithEngine(stubEngine as never);
        // Regular chat tier_default stays on Sol, while cross-modal slot B picks Astra.
        expect(reconfigured.chat_model).toBe('openai:gpt-6.2-sol');
        const lines: string[] = [];
        const out = substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT, line => lines.push(line));
        expect(out).toEqual([
          { id: 'A', model: 'google:gemini-4-neon' },
          { id: 'B', model: 'openai:gpt-6.3-astra' },
          { id: 'C', model: 'deepseek:deepseek-v4-pro' },
        ]);
        expect(lines).toEqual([
          '[eval cross-modal] slot B default anthropic:claude-opus-5-5 has no usable provider here; ' +
            'using available provider model openai:gpt-6.3-astra instead (#4636).\n',
        ]);
      },
    );
  });

  test('account model discovery falls back to Sol when /v1/models omits gpt-6.3-astra, and picks Astra when present', async () => {
    await withEnv({ GBRAIN_HOME: homeDir, GBRAIN_MODEL_DISCOVERY: undefined }, async () => {
      // Sol-only endpoint: discovery succeeds without gpt-6.3-astra -> fall back to discovered deep tier.
      await refreshLatestOpenAIModels({
        env: { OPENAI_API_KEY: 'stub-key' },
        fetchImpl: fetchModelsReturning(['gpt-6.2-sol', 'gpt-6-luna']),
        force: true,
      });
      expect(latestOpenAIFrontierAstra()).toBeNull();

      configureGateway({ env: THREE_PROVIDER_ENV });
      const solOnly = substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT);
      expect(solOnly).toEqual([
        { id: 'A', model: 'google:gemini-4-neon' },
        { id: 'B', model: 'anthropic:claude-opus-5-5' },
        { id: 'C', model: 'openai:gpt-6.2-sol' },
      ]);

      // Account exposes gpt-6.3-astra -> discovery records Astra and cross-modal selects it.
      await refreshLatestOpenAIModels({
        env: { OPENAI_API_KEY: 'stub-key' },
        fetchImpl: fetchModelsReturning(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna']),
        force: true,
      });
      expect(latestOpenAIFrontierAstra()).toBe('openai:gpt-6.3-astra');

      const withAstra = substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT);
      expect(withAstra).toEqual([
        { id: 'A', model: 'google:gemini-4-neon' },
        { id: 'B', model: 'anthropic:claude-opus-5-5' },
        { id: 'C', model: 'openai:gpt-6.3-astra' },
      ]);
    });
  });

  test('offline CLI single-task and batch cross-modal runs route slot C to openai:gpt-6.3-astra with priced cost banner', async () => {
    const outputPath = join(tmpDir, 'candidate.md');
    writeFileSync(outputPath, 'Synthetic candidate response for widget-co.\n');
    const judgedSingle: SlotConfig[][] = [];
    let stderr = '';
    const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
      return true;
    }) as typeof process.stderr.write);

    try {
      const exitSingle = await withEnv(
        {
          GBRAIN_HOME: homeDir,
          GOOGLE_GENERATIVE_AI_API_KEY: THREE_PROVIDER_ENV.GOOGLE_GENERATIVE_AI_API_KEY,
          ANTHROPIC_API_KEY: THREE_PROVIDER_ENV.ANTHROPIC_API_KEY,
          OPENAI_API_KEY: THREE_PROVIDER_ENV.OPENAI_API_KEY,
          DEEPSEEK_API_KEY: undefined,
        },
        () =>
          runEvalCrossModal(
            ['--task', 'Check clarity', '--output', outputPath, '--cycles', '1', '--receipt-dir', tmpDir],
            {
              runEval: async (opts): Promise<RunEvalResult> => {
                judgedSingle.push(opts.slots ?? []);
                return {
                  finalAggregate: { verdict: 'pass', verdictMessage: 'stub: pass' } as RunEvalResult['finalAggregate'],
                  cycles: [],
                  finalReceiptPath: join(tmpDir, 'single-receipt.json'),
                };
              },
            },
          ),
      );
      expect(exitSingle).toBe(0);
    } finally {
      spy.mockRestore();
    }

    expect(judgedSingle).toEqual([[
      { id: 'A', model: 'google:gemini-4-neon' },
      { id: 'B', model: 'anthropic:claude-opus-5-5' },
      { id: 'C', model: 'openai:gpt-6.3-astra' },
    ]]);
    expect(stderr).toContain('using available provider model openai:gpt-6.3-astra instead (#4636).');
    expect(stderr).not.toContain('no pricing on file');
    expect(stderr).toContain('~$0.80/cycle');

    // Batch mode on caller-configured 3-provider gateway also resolves Astra and records it in summary.slots.
    const batchPath = join(tmpDir, 'batch.jsonl');
    const summaryPath = join(tmpDir, 'summary.json');
    writeFileSync(
      batchPath,
      JSON.stringify({ question_id: 'q1', question: 'Where?', hypothesis: 'widget-co', answer: 'widget-co' }) + '\n',
    );
    configureGateway({ env: THREE_PROVIDER_ENV });
    const judgedBatch: SlotConfig[][] = [];
    const exitBatch = await runEvalCrossModal(['--batch', batchPath, '--output', summaryPath, '--yes'], {
      useConfiguredGateway: true,
      runEval: async (opts): Promise<RunEvalResult> => {
        judgedBatch.push(opts.slots ?? []);
        return {
          finalAggregate: { verdict: 'pass', verdictMessage: 'stub: pass' } as RunEvalResult['finalAggregate'],
          cycles: [],
          finalReceiptPath: join(tmpDir, 'batch-receipt.json'),
        };
      },
    });
    expect(exitBatch).toBe(0);
    const expectedPanel = ['google:gemini-4-neon', 'anthropic:claude-opus-5-5', 'openai:gpt-6.3-astra'];
    expect(judgedBatch.map(slots => slots.map(s => s.model))).toEqual([expectedPanel]);
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    expect(summary.slots.map((s: SlotConfig) => s.model)).toEqual(expectedPanel);
  });

  test('gbrain models --json nightly probe reports openai:gpt-6.3-astra for slot C on a three-provider gateway', async () => {
    configureGateway({ env: THREE_PROVIDER_ENV });
    let stdout = '';
    const spy = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as typeof process.stdout.write);
    const stubEngine = {
      async getConfig(): Promise<string | null> { return null; },
      async getPage(): Promise<{ source_id: string }> { return { source_id: 'default' }; },
    };
    try {
      await withEnv({ GBRAIN_HOME: homeDir, GBRAIN_MODEL: undefined }, () => runModels(stubEngine as never, ['--json']));
    } finally {
      spy.mockRestore();
    }
    const report = JSON.parse(stdout);
    expect(report.nightly_probe.slots).toEqual([
      { id: 'A', model: 'google:gemini-4-neon', source: 'panel default' },
      { id: 'B', model: 'anthropic:claude-opus-5-5', source: 'panel default' },
      { id: 'C', model: 'openai:gpt-6.3-astra', source: 'substitute for deepseek:deepseek-v4-pro (no usable provider)' },
    ]);
  });

  test('OpenAI recipe, resolver, capabilities, and thinking-off support openai:gpt-6.3-astra, openai/gpt-6.3-astra, and native gpt-6.3-astra', () => {
    expect(openai.touchpoints.chat!.models).toContain('gpt-6.3-astra');
    expect(openai.touchpoints.chat!.models[0]).toBe('gpt-6.2-sol');
    expect(openai.touchpoints.chat!.cost_per_1m_input_usd).toBe(2.00);
    expect(openai.touchpoints.chat!.cost_per_1m_output_usd).toBe(10.0);
    expect(openaiModelSupportsPromptCache('gpt-6.3-astra')).toBe(true);

    configureGateway({ env: { OPENAI_API_KEY: 'stub-key' } });
    for (const id of ['openai:gpt-6.3-astra', 'openai/gpt-6.3-astra']) {
      expect(resolveRecipe(id).parsed).toEqual({ providerId: 'openai', modelId: 'gpt-6.3-astra' });
      expect(resolveRecipe(id).recipe.id).toBe('openai');
      expect(isAvailable('chat', id)).toBe(true);
      expect(resolveChatContextTokens(id)).toBe(1_050_000);
      expect(getProviderCapabilities(id)).toMatchObject({
        supportsToolCalling: true,
        supportsSubagentLoop: true,
        supportsPromptCaching: true,
        maxContext: 1_050_000,
      });
      expect(thinkingOffControl(id)).toEqual({
        set: { namespace: 'openai', options: { reasoningEffort: 'low' } },
        disables: false,
        keepRequestedCap: true,
      });
      expect(thinkingOffOutputCap(id, 4000)).toBe(4000);
      expect(resolveCrossModalSlotCallOptions(id, 4000)).toEqual({
        maxTokens: 4000,
        thinking: 'off',
        budgetedOutputTokens: 4000,
      });
      expect(maxOutputTokensFor(id)).toBe(16000);
    }

    configureGateway({ env: {} });
    expect(isAvailable('chat', 'openai:gpt-6.3-astra')).toBe(false);
    expect(isAvailable('chat', 'openai/gpt-6.3-astra')).toBe(false);
  });

  test('canonical pricing and all adjacent estimators price gpt-6.3-astra across <=272K short and >272K long-context tiers and fail closed on measured cache writes', () => {
    expect(CANONICAL_PRICING_VERSION).toBe('2026-12-23.v1');
    const expectedRow = {
      input: 8.00,
      output: 40.00,
      cache_read: 0.40,
      long_prompt: {
        threshold_tokens: 272_000,
        input: 16.00,
        output: 60.00,
        cache_read: 0.80,
      },
    };
    expect(CANONICAL_PRICING['openai:gpt-6.3-astra']).toEqual(expectedRow);

    for (const id of [
      'openai:gpt-6.3-astra',
      'openai/gpt-6.3-astra',
      'gpt-6.3-astra',
      '  OPENAI:GPT-6.3-ASTRA  ',
      'OPENAI/GPT-6.3-ASTRA',
      'GPT-6.3-ASTRA',
    ]) {
      expect(canonicalLookup(id), `canonicalLookup(${id})`).toEqual(expectedRow);
    }

    // Exact 272K boundary: <=272K stays short-context ($8/$40/$0.40); 272,001 switches to long-context ($16/$60/$0.80).
    expect(priceAtPromptSize(expectedRow, 272_000)).toEqual({ input: 8.00, output: 40.00, cache_read: 0.40 });
    expect(priceAtPromptSize(expectedRow, 272_001)).toEqual({ input: 16.00, output: 60.00, cache_read: 0.80 });

    for (const bad of [
      'openrouter:openai/gpt-6.3-astra',
      'proxy:gpt-6.3-astra',
      'litellm:gpt-6.3-astra',
      'google:gpt-6.3-astra',
      'anthropic:gpt-6.3-astra',
    ]) {
      expect(canonicalLookup(bad), `canonicalLookup(${bad}) must miss`).toBeUndefined();
    }

    for (const id of ['openai:gpt-6.3-astra', 'openai/gpt-6.3-astra']) {
      expect(estimateSlotCallMicros({ id: 'C', model: id }, 4000)).toBe(200_000);
      const single = estimateCost([{ id: 'C', model: id }], 1, 4000);
      expect(single.perCycleUSD).toBe(0.2);
      expect(single.notes).toEqual([]);
      const panel = estimateCost(
        [
          { id: 'A', model: 'google:gemini-4-neon' },
          { id: 'B', model: 'anthropic:claude-opus-5-5' },
          { id: 'C', model: id },
        ],
        1,
        4000,
      );
      expect(panel.perCycleUSD).toBe(0.8);
      expect(panel.notes.some(n => n.includes('no pricing on file'))).toBe(false);
    }

    let stderr = '';
    const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
      return true;
    }) as typeof process.stderr.write);
    try {
      const meter = new BudgetMeter({ budgetUsd: 50, phase: 'standing_questions', auditPath: join(tmpDir, 'meter.jsonl') });
      const tracker = new BudgetTracker({ label: 'gst6499', maxCostUsd: 50, auditPath: join(tmpDir, 'tracker.jsonl') });
      for (const id of ['openai:gpt-6.3-astra', 'openai/gpt-6.3-astra', 'gpt-6.3-astra']) {
        // Short-context (<=272K total prompt tokens): 100K uncached + 100K cached + 20K output = $0.80 + $0.04 + $0.80 = $1.64
        expect(
          estimateChatCostUsd(id, { input_tokens: 100_000, output_tokens: 20_000, cache_read_tokens: 100_000 }),
        ).toBeCloseTo(0.80 + 0.80 + 0.04, 10);
        // Long-context (>272K total prompt tokens): 500K uncached + 4K output = $8.00 + $0.24 = $8.24
        expect(
          estimateChatCostUsd(id, { input_tokens: 500_000, output_tokens: 4_000, cache_read_tokens: 0 }),
        ).toBeCloseTo(8.24, 10);

        const shortCheck = meter.check({
          modelId: id,
          estimatedInputTokens: 100_000,
          maxOutputTokens: 20_000,
          label: `short:${id}`,
        });
        expect(shortCheck.allowed).toBe(true);
        expect(shortCheck.unpriced).toBeFalsy();
        expect(shortCheck.estimatedCostUsd).toBeCloseTo(0.80 + 0.80, 10);

        expect(() =>
          tracker.reserve({
            modelId: id,
            kind: 'chat',
            estimatedInputTokens: 10_000,
            maxOutputTokens: 2_000,
            label: id,
          }),
        ).not.toThrow();

        expect(takesQualityPricing(id)).toEqual({ input_per_1m: 8.00, output_per_1m: 40.00 });
      }
      expect(meter.unpricedSubmits).toBe(0);

      // Long-context cap enforcement: 500K input + 4K output = $8.24 must be refused by a $5 cap (not priced at $4.16).
      const tightMeter = new BudgetMeter({ budgetUsd: 5, phase: 'standing_questions', auditPath: join(tmpDir, 'tight-meter.jsonl') });
      const longCheck = tightMeter.check({
        modelId: 'openai:gpt-6.3-astra',
        estimatedInputTokens: 500_000,
        maxOutputTokens: 4_000,
        label: 'long-cap',
      });
      expect(longCheck.allowed).toBe(false);
      expect(longCheck.estimatedCostUsd).toBeCloseTo(8.24, 10);

      const tightTracker = new BudgetTracker({ label: 'gst6499-long', maxCostUsd: 5, auditPath: join(tmpDir, 'tight-tracker.jsonl') });
      expect(() =>
        tightTracker.reserve({
          modelId: 'openai:gpt-6.3-astra',
          kind: 'chat',
          estimatedInputTokens: 500_000,
          maxOutputTokens: 4_000,
          label: 'long-cap',
        }),
      ).toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(stderr).not.toContain('BUDGET_METER_NO_PRICING');

    for (const ev of [
      { provider: 'openai', model: 'gpt-6.3-astra' },
      { provider: 'openai', model: 'openai/gpt-6.3-astra' },
      { provider: '', model: 'openai/gpt-6.3-astra' },
      { provider: '', model: 'gpt-6.3-astra' },
    ]) {
      // Short context (exactly 272,000 prompt tokens = 200K input + 72K cached) stays at $8/$40/$0.40.
      const shortPriced = priceUsageEvent({
        ...ev,
        input_tokens: 200_000,
        output_tokens: 10_000,
        cache_read_tokens: 72_000,
        cache_write_tokens: 0,
      });
      expect(shortPriced.pricing_version).toBe('2026-12-23.v1');
      expect(shortPriced.pricing_status).toBe('priced');
      expect(shortPriced.input_cost_usd).toBeCloseTo(1.6, 10);
      expect(shortPriced.output_cost_usd).toBeCloseTo(0.4, 10);
      expect(shortPriced.cache_read_cost_usd).toBeCloseTo(0.0288, 10);
      expect(shortPriced.cost_usd).toBeCloseTo(2.0288, 10);

      // Long context (500K input + 100K cached = 600K > 272K) switches to $16/$60/$0.80.
      const longPriced = priceUsageEvent({
        ...ev,
        input_tokens: 500_000,
        output_tokens: 4_000,
        cache_read_tokens: 100_000,
        cache_write_tokens: 0,
      });
      expect(longPriced.pricing_version).toBe('2026-12-23.v1');
      expect(longPriced.pricing_status).toBe('priced');
      expect(longPriced.input_cost_usd).toBeCloseTo(8.0, 10);
      expect(longPriced.output_cost_usd).toBeCloseTo(0.24, 10);
      expect(longPriced.cache_read_cost_usd).toBeCloseTo(0.08, 10);
      expect(longPriced.cost_usd).toBeCloseTo(8.32, 10);
    }

    // Fail closed when measured cache_write_tokens > 0 arrive without a canonical cache_write rate (30m $10 vs 12h $20 ambiguity).
    const writeAmbiguous = priceUsageEvent({
      provider: 'openai',
      model: 'gpt-6.3-astra',
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 10_000,
    });
    expect(writeAmbiguous.pricing_version).toBe('2026-12-23.v1');
    expect(writeAmbiguous.pricing_status).toBe('unknown');
    expect(writeAmbiguous.rates_per_mtok).toBeNull();
    expect(writeAmbiguous.cost_usd).toBeNull();
  });

  test('preserves historical pricing, non-OpenAI defaults, explicit pins, configured chat fallbacks, and regular OpenAI tier/builder defaults', () => {
    // Historical / sibling pricing preserved verbatim.
    expect(CANONICAL_PRICING['openai:gpt-6.2-astra']).toEqual({ input: 8.00, output: 40.00, cache_read: 0.40 });
    expect(CANONICAL_PRICING['openai:gpt-6-astra']).toEqual({ input: 10.00, output: 50.00 });
    expect(CANONICAL_PRICING['openai:gpt-6.2-sol']).toEqual({ input: 2.00, output: 10.00, cache_read: 0.10 });
    expect(CANONICAL_PRICING['openai:gpt-5.2']).toEqual({ input: 1.75, output: 14.00, cache_read: 0.175 });
    expect(CANONICAL_PRICING['google:gemini-4-carbon']).toEqual({ input: 4.00, output: 20.00, cache_read: 0.20, cache_write: 5.00 });

    // Non-OpenAI DEFAULT_SLOTS unchanged even when OpenAI is also keyed alongside DeepSeek.
    configureGateway({
      env: { ...THREE_PROVIDER_ENV, DEEPSEEK_API_KEY: 'stub-key' },
    });
    expect(substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT)).toEqual(DEFAULT_SLOTS);

    // Explicit pins (including older Sol or Carbon or slash-form Astra) always win.
    configureGateway({ env: THREE_PROVIDER_ENV });
    const pinnedSol = [
      { id: 'A', model: 'google:gemini-4-carbon' },
      { id: 'B', model: 'anthropic:claude-opus-5-5' },
      { id: 'C', model: 'openai:gpt-6.2-sol' },
    ];
    expect(
      substituteUnavailableDefaultSlots(pinnedSol, {
        A: 'google:gemini-4-carbon',
        B: undefined,
        C: 'openai:gpt-6.2-sol',
      }),
    ).toEqual(pinnedSol);

    // Explicit slash-form openai/gpt-6.3-astra pin deduplicates OpenAI family when another slot substitutes.
    configureGateway({
      chat_model: 'anthropic:claude-sonnet-5-5',
      env: { OPENAI_API_KEY: 'stub-key', ANTHROPIC_API_KEY: 'stub-key' },
    });
    const pinnedSlashAstra = [
      { id: 'A', model: 'google:gemini-4-neon' },
      { id: 'B', model: 'anthropic:claude-opus-5-5' },
      { id: 'C', model: 'openai/gpt-6.3-astra' },
    ];
    expect(
      substituteUnavailableDefaultSlots(pinnedSlashAstra, { A: undefined, B: undefined, C: 'openai/gpt-6.3-astra' }).map(s => s.model),
    ).toEqual(['anthropic:claude-sonnet-5-5', 'anthropic:claude-opus-5-5', 'openai/gpt-6.3-astra']);

    // Explicitly configured OpenAI chat_model stays respected and reports configured fallback honestly.
    configureGateway({
      chat_model: 'openai:gpt-6.2-sol',
      env: THREE_PROVIDER_ENV,
    });
    const configuredLines: string[] = [];
    expect(
      substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT, line => configuredLines.push(line)).map(s => s.model),
    ).toEqual(['google:gemini-4-neon', 'anthropic:claude-opus-5-5', 'openai:gpt-6.2-sol']);
    expect(configuredLines).toEqual([
      '[eval cross-modal] slot C default deepseek:deepseek-v4-pro has no usable provider here; ' +
        'using the configured chat model openai:gpt-6.2-sol instead (#4636).\n',
    ]);

    // Regular OpenAI tier/builder/chat/expansion/embedding defaults remain on Sol / Luna / text-embedding-3.
    const ranked = rankOpenAIChatModels(['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-luna']);
    expect(ranked.tiers).toEqual({
      utility: 'openai:gpt-6-luna',
      reasoning: 'openai:gpt-6.2-sol',
      deep: 'openai:gpt-6.2-sol',
      subagent: 'openai:gpt-6.2-sol',
    });
    expect(ranked.newestUnpriced).toBeUndefined();
    expect(openaiStaticTierFallback()).toEqual({
      utility: 'openai:gpt-6-luna',
      reasoning: 'openai:gpt-6.2-sol',
      deep: 'openai:gpt-6.2-sol',
      subagent: 'openai:gpt-6.2-sol',
    });
    expect(DEFAULT_ALIASES.gpt).toBe('openai:gpt-6.2-sol');
    expect(openai.touchpoints.expansion!.models[0]).toBe('gpt-6-luna');
    expect(openai.touchpoints.embedding!.models).toEqual(['text-embedding-3-large', 'text-embedding-3-small']);
  });

  test('Pass 2 fix (red-team#1 / outside-voice#1): cold-cache Sol-only endpoint discovers before pricing and dispatch in single-task and batch modes', async () => {
    const requests: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        requests.push(`${req.method} ${new URL(req.url).pathname}`);
        return Response.json({ data: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-terra' }, { id: 'gpt-6-luna' }] });
      },
    });
    const base = `http://127.0.0.1:${server.port}/v1`;
    const dispatchedModels: string[] = [];
    const validScoreJson = JSON.stringify({
      scores: {
        goal_achievement: { score: 8.5, feedback: 'ok' },
        depth: { score: 8.5, feedback: 'ok' },
        sourcing: { score: 8.5, feedback: 'ok' },
        specificity: { score: 8.5, feedback: 'ok' },
        usefulness: { score: 8.5, feedback: 'ok' },
      },
      overall: 8.5,
      improvements: [],
    });

    try {
      await withEnv(
        { GBRAIN_HOME: homeDir, GBRAIN_MODEL_DISCOVERY: undefined, OPENAI_BASE_URL: undefined },
        async () => {
          const env = { ...THREE_PROVIDER_ENV, OPENAI_BASE_URL: base };
          const batchPath = join(tmpDir, 'cold-sol-batch.jsonl');
          writeFileSync(
            batchPath,
            [
              JSON.stringify({ question_id: 'q1', question: 'Q1?', hypothesis: 'H1', answer: 'A1' }),
              JSON.stringify({ question_id: 'q2', question: 'Q2?', hypothesis: 'H2', answer: 'A2' }),
            ].join('\n') + '\n',
          );
          const batchOut = join(tmpDir, 'cold-sol-batch-out.json');
          const taskOut = join(tmpDir, 'cold-sol-single.md');
          writeFileSync(taskOut, '# Draft\n\nConcrete evaluation content.\n');
          const receiptDir = join(tmpDir, 'cold-sol-receipts');

          const runEvalWithTransport: typeof realRunEval = async evalOpts => {
            __setChatTransportForTests(async req => {
              const fullModel = req.model ?? '';
              dispatchedModels.push(fullModel);
              return {
                text: validScoreJson,
                blocks: [],
                stopReason: 'end',
                usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_creation_tokens: 0 },
                model: fullModel,
                providerId: fullModel.split(':')[0] ?? 'test',
              } as never;
            });
            try {
              return await realRunEval(evalOpts);
            } finally {
              __setChatTransportForTests(null);
            }
          };

          const batchStderr: string[] = [];
          const errSpy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
            batchStderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
            return true;
          }) as typeof process.stderr.write);
          let batchCode = -1;
          let singleCode = -1;
          try {
            configureGateway({ env });
            batchCode = await runEvalCrossModal(
              ['--batch', batchPath, '--cycles', '1', '--yes', '--out', batchOut],
              { useConfiguredGateway: true, runEval: runEvalWithTransport },
            );
            // Fresh cold-cache check for single-task mode too (reset cache + gateway).
            rmSync(join(homeDir, '.gbrain', 'model-cache.json'), { force: true });
            _resetOpenAILatestForTests();
            configureGateway({ env });
            singleCode = await runEvalCrossModal(
              ['--task', 'Score draft', '--output', taskOut, '--cycles', '1', '--receipt-dir', receiptDir],
              { useConfiguredGateway: true, runEval: runEvalWithTransport },
            );
          } finally {
            errSpy.mockRestore();
          }

          expect(batchCode).toBe(0);
          expect(singleCode).toBe(0);
          expect(requests).toEqual(['GET /v1/models', 'GET /v1/models']);
          expect(dispatchedModels).not.toContain('openai:gpt-6.3-astra');
          expect(dispatchedModels.filter(m => m.startsWith('openai:'))).toEqual([
            'openai:gpt-6.2-sol',
            'openai:gpt-6.2-sol',
            'openai:gpt-6.2-sol',
          ]);
          expect(batchStderr.join('')).toContain('openai:gpt-6.2-sol');
          expect(batchStderr.join('')).not.toContain('openai:gpt-6.3-astra');
        },
      );
    } finally {
      server.stop(true);
    }
  });

  test('Pass 2 fix (outside-voice#2): later explicit configureGateway clears stale tier_default provenance', async () => {
    const env = {
      GOOGLE_GENERATIVE_AI_API_KEY: 'stub-key',
      OPENAI_API_KEY: 'stub-key',
      DEEPSEEK_API_KEY: 'stub-key',
    };
    const stubEngine = {
      kind: 'pglite' as const,
      async getConfig() { return null; },
      async setConfig() {},
    };
    await withEnv(
      {
        GBRAIN_HOME: homeDir,
        GBRAIN_MODEL: undefined,
        GBRAIN_CHAT_MODEL: undefined,
        ANTHROPIC_API_KEY: undefined,
        ...env,
      },
      async () => {
        configureGateway({ env });
        await reconfigureGatewayWithEngine(stubEngine as never);
        expect(getGatewayModelSource('chat', 'openai:gpt-6.2-sol')?.source).toBe('tier_default');
        expect(substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT).map(s => s.model)).toEqual([
          'google:gemini-4-neon',
          'openai:gpt-6.3-astra',
          'deepseek:deepseek-v4-pro',
        ]);

        // Reconfiguring explicitly with chat_model: openai:gpt-6.2-sol must clear stale tier_default.
        configureGateway({ chat_model: 'openai:gpt-6.2-sol', env });
        expect(getGatewayModelSource('chat', 'openai:gpt-6.2-sol')).toBeUndefined();
        expect(substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT).map(s => s.model)).toEqual([
          'google:gemini-4-neon',
          'openai:gpt-6.2-sol',
          'deepseek:deepseek-v4-pro',
        ]);
      },
    );
  });

  test('Pass 2 fix (outside-voice#3): Astra-only /v1/models persists frontier_astra even when tier ranking returns null', async () => {
    await withEnv({ GBRAIN_HOME: homeDir, GBRAIN_MODEL_DISCOVERY: undefined }, async () => {
      // First refresh on this account: Sol-only (negative frontier_astra cache).
      await refreshLatestOpenAIModels({
        env: { OPENAI_API_KEY: 'stub-key' },
        fetchImpl: fetchModelsReturning(['gpt-6.2-sol', 'gpt-6-luna']),
        force: true,
      });
      expect(latestOpenAIFrontierAstra()).toBeNull();
      configureGateway({ env: THREE_PROVIDER_ENV });
      expect(substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT).map(s => s.model)).toEqual([
        'google:gemini-4-neon',
        'anthropic:claude-opus-5-5',
        'openai:gpt-6.2-sol',
      ]);

      // Second refresh on the SAME account: Astra-only (tiers is null, frontier_astra is present).
      // Prior same-account tiers stay intact while frontier_astra switches to Astra.
      const priorTiers = latestOpenAITiers();
      await refreshLatestOpenAIModels({
        env: { OPENAI_API_KEY: 'stub-key' },
        fetchImpl: fetchModelsReturning(['gpt-6.3-astra']),
        force: true,
      });
      expect(latestOpenAIFrontierAstra()).toBe('openai:gpt-6.3-astra');
      expect(latestOpenAITiers()).toEqual(priorTiers);
      expect(substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT).map(s => s.model)).toEqual([
        'google:gemini-4-neon',
        'anthropic:claude-opus-5-5',
        'openai:gpt-6.3-astra',
      ]);

      // Different account returning Astra-only must NOT inherit the previous account's tiers.
      await refreshLatestOpenAIModels({
        env: { OPENAI_API_KEY: 'stub-key-astra-only-account' },
        fetchImpl: fetchModelsReturning(['gpt-6.3-astra']),
        force: true,
      });
      expect(latestOpenAIFrontierAstra()).toBe('openai:gpt-6.3-astra');
      expect(latestOpenAITiers()).toBeNull();
    });
  });

  test('Pass 3 R51 fix (outside-voice#2): pre-upgrade v1 cache without frontier_astra refreshes once, preserves opt-out and failure backoff, and distinguishes recorded null', async () => {
    const { createHash } = await import('node:crypto');
    const { mkdirSync } = await import('node:fs');
    const apiKey = 'stub-upgrade-key';
    const fp = createHash('sha256').update(`https://api.openai.com/v1|${apiKey}`).digest('hex').slice(0, 16);
    const cacheFile = join(homeDir, '.gbrain', 'model-cache.json');
    const nowIso = new Date().toISOString();
    const writeLegacyCache = () => {
      mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
      writeFileSync(
        cacheFile,
        JSON.stringify({
          version: 1,
          openai: {
            tiers: {
              utility: 'openai:gpt-6-luna',
              reasoning: 'openai:gpt-6.2-sol',
              deep: 'openai:gpt-6.2-sol',
              subagent: 'openai:gpt-6.2-sol',
            },
            fetched_at: nowIso,
            fingerprint: fp,
          },
          last_attempt_at: nowIso,
          last_attempt_fingerprint: fp,
        }),
      );
      _resetOpenAILatestForTests();
    };

    // 1. Legacy v1 cache (fresh TTL, no frontier_astra) on a Sol-only account must refresh once (no force!) and record null.
    await withEnv({ GBRAIN_HOME: homeDir, GBRAIN_MODEL_DISCOVERY: undefined }, async () => {
      writeLegacyCache();
      expect(latestOpenAIFrontierAstra()).toBeUndefined();
      let calls = 0;
      const solOnlyFetch = (async () => {
        calls++;
        return new Response(JSON.stringify({ data: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6-luna' }] }), { status: 200 });
      }) as unknown as typeof fetch;

      await refreshLatestOpenAIModels({ env: { OPENAI_API_KEY: apiKey }, fetchImpl: solOnlyFetch });
      expect(calls).toBe(1);
      expect(latestOpenAIFrontierAstra()).toBeNull();

      // Recorded null now hits the normal 24h TTL shortcut (no second fetch).
      await refreshLatestOpenAIModels({ env: { OPENAI_API_KEY: apiKey }, fetchImpl: solOnlyFetch });
      expect(calls).toBe(1);

      // Panel resolves to Sol without labeling fallback as Astra.
      configureGateway({ env: { ...THREE_PROVIDER_ENV, OPENAI_API_KEY: apiKey } });
      const lines: string[] = [];
      expect(
        substituteUnavailableDefaultSlots([...DEFAULT_SLOTS], NO_EXPLICIT, line => lines.push(line)).map(s => s.model),
      ).toEqual(['google:gemini-4-neon', 'anthropic:claude-opus-5-5', 'openai:gpt-6.2-sol']);
      expect(lines.join('')).toContain('openai:gpt-6.2-sol');
      expect(lines.join('')).not.toContain('gpt-6.3-astra');
    });

    // 2. Failed upgrade refresh honors normal 10m failure backoff even across process restarts.
    await withEnv({ GBRAIN_HOME: homeDir, GBRAIN_MODEL_DISCOVERY: undefined }, async () => {
      writeLegacyCache();
      let failCalls = 0;
      const offlineFetch = (async () => {
        failCalls++;
        throw new Error('offline');
      }) as unknown as typeof fetch;

      await refreshLatestOpenAIModels({ env: { OPENAI_API_KEY: apiKey }, fetchImpl: offlineFetch });
      expect(failCalls).toBe(1);
      // Fresh process simulation (module state cleared; persisted backoff stamp must suppress retry).
      _resetOpenAILatestForTests();
      await refreshLatestOpenAIModels({ env: { OPENAI_API_KEY: apiKey }, fetchImpl: offlineFetch });
      expect(failCalls).toBe(1);
      // Prior same-account tiers survive the failed refresh.
      expect(latestOpenAITiers('deep')).toBe('openai:gpt-6.2-sol');
    });

    // 3. Discovery opt-out (GBRAIN_MODEL_DISCOVERY=off) is still honored on legacy caches.
    await withEnv({ GBRAIN_HOME: homeDir, GBRAIN_MODEL_DISCOVERY: 'off' }, async () => {
      writeLegacyCache();
      let optOutCalls = 0;
      const counting = (async () => {
        optOutCalls++;
        return new Response(JSON.stringify({ data: [{ id: 'gpt-6.2-sol' }] }), { status: 200 });
      }) as unknown as typeof fetch;
      await refreshLatestOpenAIModels({ env: { OPENAI_API_KEY: apiKey }, fetchImpl: counting });
      expect(optOutCalls).toBe(0);
    });
  });

  test('Pass 3 R51 fix (outside-voice#3): embedding-only or unpriced /v1/models keeps prior same-account tiers via stampAttempt instead of wiping them for 24h', async () => {
    await withEnv({ GBRAIN_HOME: homeDir, GBRAIN_MODEL_DISCOVERY: undefined }, async () => {
      const apiKey = 'stub-partial-key';
      // Prime a working same-account discovery cache (gpt-5.6 tiers, Sol-era account).
      await refreshLatestOpenAIModels({
        env: { OPENAI_API_KEY: apiKey },
        fetchImpl: fetchModelsReturning(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']),
        force: true,
      });
      expect(latestOpenAITiers('deep')).toBe('openai:gpt-5.6-sol');
      expect(latestOpenAIFrontierAstra()).toBeNull();

      // Partial / embedding-only refresh with neither rankable chat tiers nor gpt-6.3-astra:
      // must keep prior same-account tiers and record attempt backoff (not wipe openai.tiers).
      await refreshLatestOpenAIModels({
        env: { OPENAI_API_KEY: apiKey },
        fetchImpl: fetchModelsReturning(['text-embedding-3-small', 'text-embedding-3-large']),
        force: true,
      });
      expect(latestOpenAITiers('deep')).toBe('openai:gpt-5.6-sol');
      expect(latestOpenAIFrontierAstra()).toBeNull();

      // Different account returning only embeddings must NOT inherit the previous account's tiers.
      await refreshLatestOpenAIModels({
        env: { OPENAI_API_KEY: 'stub-different-embed-only-key' },
        fetchImpl: fetchModelsReturning(['text-embedding-3-small']),
        force: true,
      });
      expect(latestOpenAITiers()).toBeNull();
    });
  });
});
