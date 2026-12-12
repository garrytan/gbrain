/**
 * GST-6499 (R160 / GST-6480): Resolve openai:gpt-6.3-astra for new OpenAI
 * frontier cross-modal judge selections and register verified $8/$40/$0.40
 * canonical pricing across colon, slash, and bare forms without changing
 * non-OpenAI seats, explicit pins, historical prices, or regular builder/tier
 * defaults.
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
  type RunEvalResult,
  type SlotConfig,
} from '../src/core/cross-modal-eval/runner.ts';
import { runEvalCrossModal, substituteUnavailableDefaultSlots } from '../src/commands/eval-cross-modal.ts';
import { runModels } from '../src/commands/models.ts';
import {
  __setChatTransportForTests,
  configureGateway,
  isAvailable,
  resetGateway,
  thinkingOffOutputCap,
} from '../src/core/ai/gateway.ts';
import { openai, openaiModelSupportsPromptCache } from '../src/core/ai/recipes/openai.ts';
import { resolveChatContextTokens, resolveRecipe } from '../src/core/ai/model-resolver.ts';
import { getProviderCapabilities } from '../src/core/ai/capabilities.ts';
import { thinkingOffControl } from '../src/core/ai/thinking-off.ts';
import { rankOpenAIChatModels } from '../src/core/ai/openai-latest.ts';
import { estimateChatCostUsd } from '../src/core/ai/chat-usage.ts';
import { BudgetMeter, _resetBudgetMeterWarningsForTest } from '../src/core/cycle/budget-meter.ts';
import { BudgetTracker, _resetBudgetTrackerWarningsForTest } from '../src/core/budget/budget-tracker.ts';
import { CANONICAL_PRICING, CANONICAL_PRICING_VERSION, canonicalLookup } from '../src/core/model-pricing.ts';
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

describe('GST-6499 — OpenAI frontier judge selection (GPT-6.3 Astra)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-gst6499-'));
    _resetBudgetMeterWarningsForTest();
    _resetBudgetTrackerWarningsForTest();
  });

  afterEach(() => {
    __setChatTransportForTests(null);
    resetGateway();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test('fresh three-provider config (Google, Anthropic, OpenAI) substitutes openai:gpt-6.3-astra instead of Sol', () => {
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

  test('multi-provider OpenAI+Anthropic, Google+OpenAI, and Google+OpenAI+DeepSeek substitute openai:gpt-6.3-astra', () => {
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

  test('offline CLI single-task and batch cross-modal runs route slot C to openai:gpt-6.3-astra with priced cost banner', async () => {
    const home = emptyHome();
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
          GBRAIN_HOME: home,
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
      rmSync(home, { recursive: true, force: true });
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
    const home = emptyHome();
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
      await withEnv({ GBRAIN_HOME: home, GBRAIN_MODEL: undefined }, () => runModels(stubEngine as never, ['--json']));
    } finally {
      spy.mockRestore();
      rmSync(home, { recursive: true, force: true });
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

  test('canonical pricing and all adjacent estimators price gpt-6.3-astra at $8/$40/$0.40 across colon, slash, and bare forms', () => {
    expect(CANONICAL_PRICING_VERSION).toBe('2026-12-11.v1');
    expect(CANONICAL_PRICING['openai:gpt-6.3-astra']).toEqual({ input: 8.00, output: 40.00, cache_read: 0.40 });

    for (const id of [
      'openai:gpt-6.3-astra',
      'openai/gpt-6.3-astra',
      'gpt-6.3-astra',
      '  OPENAI:GPT-6.3-ASTRA  ',
      'OPENAI/GPT-6.3-ASTRA',
      'GPT-6.3-ASTRA',
    ]) {
      expect(canonicalLookup(id), `canonicalLookup(${id})`).toEqual({ input: 8.00, output: 40.00, cache_read: 0.40 });
    }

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
        expect(
          estimateChatCostUsd(id, { input_tokens: 500_000, output_tokens: 100_000, cache_read_tokens: 1_000_000 }),
        ).toBeCloseTo(4.00 + 4.00 + 0.40, 10);

        const check = meter.check({
          modelId: id,
          estimatedInputTokens: 100_000,
          maxOutputTokens: 20_000,
          label: `check:${id}`,
        });
        expect(check.allowed).toBe(true);
        expect(check.unpriced).toBeFalsy();
        expect(check.estimatedCostUsd).toBeCloseTo(0.80 + 0.80, 10);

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
      const priced = priceUsageEvent({
        ...ev,
        input_tokens: 1_000_000,
        output_tokens: 500_000,
        cache_read_tokens: 2_000_000,
        cache_write_tokens: 0,
      });
      expect(priced.pricing_version).toBe('2026-12-11.v1');
      expect(priced.pricing_status).toBe('priced');
      expect(priced.input_cost_usd).toBeCloseTo(8.0, 10);
      expect(priced.output_cost_usd).toBeCloseTo(20.0, 10);
      expect(priced.cache_read_cost_usd).toBeCloseTo(0.8, 10);
      expect(priced.cost_usd).toBeCloseTo(28.8, 10);
    }
  });

  test('preserves historical pricing, non-OpenAI defaults, explicit pins, configured chat fallbacks, and regular OpenAI tier/builder defaults', () => {
    // Historical / sibling pricing preserved verbatim.
    expect(CANONICAL_PRICING['openai:gpt-6.2-astra']).toEqual({ input: 8.00, output: 40.00, cache_read: 0.40 });
    expect(CANONICAL_PRICING['openai:gpt-6-astra']).toEqual({ input: 10.00, output: 50.00 });
    expect(CANONICAL_PRICING['openai:gpt-6.2-sol']).toEqual({ input: 2.00, output: 10.00, cache_read: 0.10 });
    expect(CANONICAL_PRICING['openai:gpt-5.2']).toEqual({ input: 1.75, output: 14.00, cache_read: 0.175 });
    expect(CANONICAL_PRICING['google:gemini-4-carbon']).toEqual({ input: 4.00, output: 20.00, cache_read: 0.20 });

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
});
