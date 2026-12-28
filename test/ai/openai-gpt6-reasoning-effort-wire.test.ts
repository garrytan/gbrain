/**
 * GPT-6-generation and adaptive-judge request shapes on the wire (Prompt 1 B7 / GST-4936).
 *
 * `@ai-sdk/openai@3.0.58` only recognized `o1`/`o3`/`o4-mini`/`gpt-5*` as
 * reasoning models, so on the current OpenAI default (`gpt-6.2-sol`) and every
 * other `gpt-6*` id it silently dropped `providerOptions.openai.reasoningEffort`
 * with an unsupported warning and sent `role: "system"` instead of `"developer"`.
 *
 * Drives the real gateway (`chat()`) against a local stub of the OpenAI
 * Responses API and Anthropic Messages API and asserts exact wire bodies,
 * zero SDK warnings, and synopsis/people budget invariants.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chat, configureGateway, resetGateway, THINKING_MODEL_MAX_OUTPUT_TOKENS, thinkingOffOutputCap } from '../../src/core/ai/gateway.ts';
import { estimateChatCallUsd } from '../../src/core/budget/daily-ledger.ts';
import { resolveTierDefault } from '../../src/core/model-config.ts';
import { estimateSynopsisCallUsd } from '../../src/core/page-summary.ts';
import { resolveCrossModalSlotCallOptions } from '../../src/core/cross-modal-eval/runner.ts';
import { resolveTakesJudgeCallOptions } from '../../src/core/takes-quality-eval/runner.ts';

let server: ReturnType<typeof Bun.serve>;
let bodies: any[] = [];
let warnings: Array<{ provider: string; model: string; type: string; feature?: string; details?: string }> = [];
const prevLogWarnings = globalThis.AI_SDK_LOG_WARNINGS;

beforeAll(() => {
  globalThis.AI_SDK_LOG_WARNINGS = ({ warnings: ws, provider, model }) => {
    for (const w of ws) warnings.push({ provider, model, ...(w as any) });
  };
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.json();
      bodies.push(body);
      if (url.pathname.includes('/messages')) {
        return Response.json({
          id: 'msg_stub',
          type: 'message',
          role: 'assistant',
          model: body.model,
          content: [{ type: 'text', text: '{"ok":true}' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      }
      return Response.json({
        id: 'resp_stub',
        object: 'response',
        created_at: 0,
        status: 'completed',
        model: body.model,
        output: [{
          type: 'message',
          id: 'msg_stub',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: '{"ok":true}', annotations: [] }],
        }],
        incomplete_details: null,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      });
    },
  });
});

afterAll(() => {
  globalThis.AI_SDK_LOG_WARNINGS = prevLogWarnings;
  server.stop(true);
  resetGateway();
});

beforeEach(() => {
  bodies = [];
  warnings = [];
  resetGateway();
});

function configure(model: string, providerChatOptions?: Record<string, Record<string, unknown>>): void {
  configureGateway({
    chat_model: model,
    env: {
      OPENAI_API_KEY: 'stub-key',
      OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
      ANTHROPIC_API_KEY: 'stub-key',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
    },
    ...(providerChatOptions ? { provider_chat_options: providerChatOptions } : {}),
  });
}

describe('GPT-6 reasoningEffort wire preservation on the native OpenAI lane', () => {
  test('current OpenAI deep/reasoning default preserves explicit reasoningEffort with zero warnings', async () => {
    const model = resolveTierDefault('deep', { OPENAI_API_KEY: 'stub-key' });
    configure(model, { openai: { reasoningEffort: 'low' } });

    await chat({ model, system: 'Return strict JSON.', messages: [{ role: 'user', content: 'hi' }], maxTokens: 200 });

    expect(bodies).toHaveLength(1);
    expect(bodies[0].reasoning).toEqual({ effort: 'low' });
    expect(bodies[0].input[0]?.role).toBe('developer');
    expect(warnings).toEqual([]);
  });

  test('current OpenAI utility default preserves explicit reasoningEffort none with zero warnings', async () => {
    const model = resolveTierDefault('utility', { OPENAI_API_KEY: 'stub-key' });
    configure(model, { openai: { reasoningEffort: 'none' } });

    await chat({ model, messages: [{ role: 'user', content: 'hi' }], maxTokens: 200 });

    expect(bodies).toHaveLength(1);
    expect(bodies[0].reasoning).toEqual({ effort: 'none' });
    expect(warnings).toEqual([]);
  });

  const thinkingOffCases: Array<[string, 'none' | 'low' | undefined, number]> = [
    ['gpt-6-luna', 'none', 2000],
    ['gpt-6-sol', 'none', 2000],
    ['gpt-6.1-terra', 'none', 2000],
    ['gpt-6-luna-2026-10-01', 'low', 2000],
    ['gpt-6.1-sol', 'low', 2000],
    ['gpt-6.2-sol', 'low', 2000],
    ['gpt-6-astra', 'low', 2000],
    ['gpt-6.2-astra', 'low', 2000],
    ['gpt-6.3-astra', 'low', 2000],
    ['gpt-6-chat', undefined, 2000],
  ];

  for (const [id, effort, cap] of thinkingOffCases) {
    test(`thinking: 'off' on openai:${id} sends reasoning.effort=${effort ?? '(none)'} at cap ${cap} with zero warnings`, async () => {
      const model = `openai:${id}`;
      configure(model, effort ? { openai: { reasoningEffort: 'high' } } : undefined);

      await chat({ model, system: 'Return strict JSON.', messages: [{ role: 'user', content: 'score' }], maxTokens: 2000, thinking: 'off' });

      expect(bodies).toHaveLength(1);
      expect(bodies[0].reasoning?.effort).toBe(effort);
      expect(bodies[0].max_output_tokens).toBe(cap);
      expect(typeof bodies[0].prompt_cache_key).toBe('string');
      expect(warnings).toEqual([]);
    });
  }

  test('budgeted short calls on openai:gpt-6.2-sol keep requested cap and synopsis estimator prices effective cap', () => {
    // People-labeling default daily cap is $0.25; a 200-token reservation on gpt-6.2-sol must stay well under it.
    const cap = thinkingOffOutputCap('openai:gpt-6.2-sol', 200);
    expect(cap).toBe(200);
    const quote = estimateChatCallUsd({ model: 'openai:gpt-6.2-sol', inputTokens: 400, maxOutputTokens: cap, capSource: 'user' });
    expect(quote.ok).toBe(true);
    if (quote.ok) expect(quote.quote.usd).toBeLessThan(0.05);

    // Synopsis estimator must price thinkingOffOutputCap (200 on gpt-6.2-sol, 32k on gpt-5).
    expect(thinkingOffOutputCap('openai:gpt-5', 200)).toBe(THINKING_MODEL_MAX_OUTPUT_TOKENS);
    const synGpt6 = estimateSynopsisCallUsd('openai:gpt-6.2-sol', 'doc', 'chunk', 200);
    const synGpt5 = estimateSynopsisCallUsd('openai:gpt-5', 'doc', 'chunk', 200);
    expect(synGpt6).toBeLessThan(0.02);
    expect(synGpt5).toBeGreaterThan(0.2);
  });

  test('Opus 5.5 eval judges send adaptive thinking at low effort with 4096 cap and zero warnings', async () => {
    const model = 'anthropic:claude-opus-5-5';
    configure(model, { anthropic: { effort: 'high' } });

    const tqOpts = resolveTakesJudgeCallOptions(model);
    expect(tqOpts.budgetedOutputTokens).toBe(4096);
    await chat({
      model,
      messages: [{ role: 'user', content: 'score' }],
      maxTokens: tqOpts.maxTokens,
      ...(tqOpts.thinking ? { thinking: tqOpts.thinking } : {}),
      ...(tqOpts.providerOptions ? { providerOptions: tqOpts.providerOptions } : {}),
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].max_tokens).toBe(4096);
    expect(bodies[0].thinking).toEqual({ type: 'adaptive' });
    expect(bodies[0].output_config?.effort).toBe('low');
    expect(warnings).toEqual([]);

    bodies = [];
    warnings = [];
    const cmOpts = resolveCrossModalSlotCallOptions(model, 4000);
    expect(cmOpts.budgetedOutputTokens).toBe(4096);
    await chat({
      model,
      messages: [{ role: 'user', content: 'score' }],
      maxTokens: cmOpts.maxTokens,
      ...(cmOpts.thinking ? { thinking: cmOpts.thinking } : {}),
      ...(cmOpts.providerOptions ? { providerOptions: cmOpts.providerOptions } : {}),
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].max_tokens).toBe(4096);
    expect(bodies[0].thinking).toEqual({ type: 'adaptive' });
    expect(bodies[0].output_config?.effort).toBe('low');
    expect(warnings).toEqual([]);
  });
});
