/**
 * GPT-6-generation request shape on the native OpenAI lane (Prompt 1 B7 / GST-4936).
 *
 * `@ai-sdk/openai@3.0.58` only recognized `o1`/`o3`/`o4-mini`/`gpt-5*` as
 * reasoning models, so on the current OpenAI default (`gpt-6.2-sol`) and every
 * other `gpt-6*` id it silently dropped `providerOptions.openai.reasoningEffort`
 * with an unsupported warning and sent `role: "system"` instead of `"developer"`.
 *
 * Drives the real gateway (`chat()`) against a local stub of the OpenAI
 * Responses API and asserts the wire body and zero SDK warnings.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chat, configureGateway, resetGateway, THINKING_MODEL_MAX_OUTPUT_TOKENS } from '../../src/core/ai/gateway.ts';
import { resolveTierDefault } from '../../src/core/model-config.ts';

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
      const body = await req.json();
      bodies.push(body);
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
    env: { OPENAI_API_KEY: 'stub-key', OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` },
    ...(providerChatOptions ? { provider_chat_options: providerChatOptions } : {}),
  });
}

describe('GPT-6 reasoningEffort wire preservation on the native OpenAI lane', () => {
  test('current OpenAI deep/reasoning default preserves explicit reasoningEffort with zero warnings', async () => {
    const model = resolveTierDefault('deep', { OPENAI_API_KEY: 'stub-key' });
    configure(model, { openai: { reasoningEffort: 'low' } });

    await chat({ model, system: 'Return strict JSON.', messages: [{ role: 'user', content: 'hi' }], temperature: 0, maxTokens: 200 });

    expect(bodies).toHaveLength(1);
    expect(bodies[0].reasoning).toEqual({ effort: 'low' });
    expect(bodies[0].temperature).toBeUndefined();
    expect(bodies[0].input[0]?.role).toBe('developer');
    expect(warnings.filter(w => w.feature === 'reasoningEffort')).toEqual([]);
  });

  test('current OpenAI utility default preserves explicit reasoningEffort none with zero warnings', async () => {
    const model = resolveTierDefault('utility', { OPENAI_API_KEY: 'stub-key' });
    configure(model, { openai: { reasoningEffort: 'none' } });

    await chat({ model, messages: [{ role: 'user', content: 'hi' }], maxTokens: 200 });

    expect(bodies).toHaveLength(1);
    expect(bodies[0].reasoning).toEqual({ effort: 'none' });
    expect(warnings.filter(w => w.feature === 'reasoningEffort')).toEqual([]);
  });

  const thinkingOffCases: Array<[string, 'none' | 'low', number]> = [
    ['gpt-6-luna', 'none', 2000],
    ['gpt-6-sol', 'none', 2000],
    ['gpt-6.1-terra', 'none', 2000],
    ['gpt-6.1-sol', 'low', 2000],
    ['gpt-6.2-sol', 'low', THINKING_MODEL_MAX_OUTPUT_TOKENS],
    ['gpt-6-astra', 'low', THINKING_MODEL_MAX_OUTPUT_TOKENS],
    ['gpt-6.2-astra', 'low', THINKING_MODEL_MAX_OUTPUT_TOKENS],
  ];

  for (const [id, effort, cap] of thinkingOffCases) {
    test(`thinking: 'off' on openai:${id} sends reasoning.effort=${effort} at cap ${cap} with zero warnings`, async () => {
      const model = `openai:${id}`;
      configure(model, { openai: { reasoningEffort: 'high' } });

      await chat({ model, system: 'Return strict JSON.', messages: [{ role: 'user', content: 'score' }], maxTokens: 2000, thinking: 'off' });

      expect(bodies).toHaveLength(1);
      expect(bodies[0].reasoning).toEqual({ effort });
      expect(bodies[0].max_output_tokens).toBe(cap);
      expect(typeof bodies[0].prompt_cache_key).toBe('string');
      expect(warnings.filter(w => w.feature === 'reasoningEffort')).toEqual([]);
    });
  }
});
