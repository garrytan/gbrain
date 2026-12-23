/**
 * #13105: Claude Opus 5.6 and Sonnet 5.6 always think. The API answers
 * `thinking: { type: 'disabled' }`, `between_tools` and `enabled` with a 400
 * and asks for adaptive thinking steered by effort. `thinking: 'off'` on these
 * two therefore sends adaptive thinking at effort low, with room for the
 * thinking tokens that bill against the output cap, and a configured setting
 * the API rejects is replaced on ordinary calls too.
 *
 * The real gateway runs against a local stub of the Messages API that rejects
 * the same settings, so each test covers the request that leaves gbrain.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chat, configureGateway, resetGateway, thinkingOffOutputCap, THINKING_MODEL_MAX_OUTPUT_TOKENS } from '../../src/core/ai/gateway.ts';
import { isNativeAnthropicAdaptiveOnly, thinkingOffControl } from '../../src/core/ai/thinking-off.ts';
import { anthropic } from '../../src/core/ai/recipes/anthropic.ts';
import { computeJudgeMaxTokens } from '../../src/core/brainstorm/judges.ts';
import { resolveCrossModalSlotCallOptions } from '../../src/core/cross-modal-eval/runner.ts';
import { DEFAULT_ALIASES, TIER_DEFAULTS } from '../../src/core/model-config.ts';
import { canonicalLookup } from '../../src/core/model-pricing.ts';
import { resolveTakesJudgeCallOptions } from '../../src/core/takes-quality-eval/runner.ts';

const MODELS = ['claude-opus-5-6', 'claude-sonnet-5-6'];
const ALWAYS_THINKS = /^claude-(?:opus|sonnet)-5-6/;

let server: ReturnType<typeof Bun.serve>;
let bodies: any[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const body = await req.json();
      bodies.push(body);
      if (ALWAYS_THINKS.test(body.model) && body.thinking && body.thinking.type !== 'adaptive') {
        return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: `"thinking.type.${body.thinking.type}" is not supported for this model.` } }, { status: 400 });
      }
      return Response.json({
        id: 'msg_stub', type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  });
});

afterAll(() => {
  server.stop(true);
  resetGateway();
});

beforeEach(() => {
  bodies = [];
  resetGateway();
});

function configure(model: string, options?: Record<string, unknown>, selector = 'anthropic'): void {
  configureGateway({
    chat_model: `anthropic:${model}`,
    env: { ANTHROPIC_API_KEY: 'stub-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}/v1` },
    ...(options ? { provider_chat_options: { [selector]: options } } : {}),
  });
}

const send = (model: string, extra: Record<string, unknown> = {}) =>
  chat({ model: `anthropic:${model}`, messages: [{ role: 'user', content: 'hi' }], maxTokens: 400, ...extra });

for (const model of MODELS) {
  describe(`anthropic:${model} (#13105)`, () => {
    test("thinking: 'off' sends adaptive thinking at effort low with room to think", async () => {
      configure(model, { thinking: { type: 'enabled', budgetTokens: 8000 }, effort: 'xhigh' });
      const result = await send(model, { thinking: 'off' });
      expect(result.text).toBe('ok');
      expect(bodies).toHaveLength(1);
      expect(bodies[0].thinking).toEqual({ type: 'adaptive' });
      expect(bodies[0].output_config).toEqual({ effort: 'low' });
      expect(bodies[0].max_tokens).toBe(4096);
      expect(thinkingOffOutputCap(`anthropic:${model}`, 400)).toBe(bodies[0].max_tokens);
      expect(thinkingOffOutputCap(`anthropic:${model}`, 9000)).toBe(9000);
    });

    test('the route is reported as one that keeps thinking', () => {
      expect(thinkingOffControl(`anthropic:${model}`)?.disables).toBe(false);
      expect(isNativeAnthropicAdaptiveOnly(`anthropic:${model}`)).toBe(true);
      expect(isNativeAnthropicAdaptiveOnly(`openrouter:anthropic/${model}`)).toBe(false);
    });

    test('both eval judge paths send adaptive thinking with room to think', () => {
      for (const options of [resolveCrossModalSlotCallOptions(`anthropic:${model}`, 2000), resolveTakesJudgeCallOptions(`anthropic:${model}`, 2000)]) {
        expect(options.thinking).toBeUndefined();
        expect(options.providerOptions).toEqual({ anthropic: { thinking: { type: 'adaptive' }, effort: 'low' } });
        expect([options.maxTokens, options.budgetedOutputTokens]).toEqual([4096, 4096]);
      }
    });

    for (const type of ['disabled', 'between_tools']) {
      test(`a configured thinking type ${type} becomes adaptive at effort low`, async () => {
        configure(model, { thinking: { type } });
        await send(model);
        expect(bodies.map(b => [b.thinking, b.output_config, b.max_tokens])).toEqual([[{ type: 'adaptive' }, { effort: 'low' }, 400]]);
      });
    }

    test('a configured budget becomes adaptive and the configured effort stays', async () => {
      configure(model, { thinking: { type: 'enabled', budgetTokens: 8000 }, effort: 'high' }, `anthropic:${model}`);
      await send(model);
      expect(bodies.map(b => [b.thinking, b.output_config, b.max_tokens])).toEqual([[{ type: 'adaptive' }, { effort: 'high' }, 400]]);
    });

    test('a configured adaptive setting and an unset one pass through unchanged', async () => {
      configure(model, { thinking: { type: 'adaptive' }, effort: 'medium' });
      await send(model);
      configure(model);
      await send(model);
      expect(bodies.map(b => [b.thinking, b.output_config])).toEqual([[{ type: 'adaptive' }, { effort: 'medium' }], [undefined, undefined]]);
    });

    test('the recipe lists the model with its 1M window and a price', () => {
      expect(anthropic.touchpoints.chat?.models).toContain(model);
      expect(anthropic.touchpoints.chat?.model_context_tokens?.[model]).toBe(1_000_000);
      const opus = model.includes('opus');
      expect(canonicalLookup(`anthropic:${model}`)).toEqual(opus
        ? { input: 4, output: 20, cache_read: 0.2, cache_write: 5 }
        : { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 });
      expect(computeJudgeMaxTokens(1000, `anthropic:${model}`)).toBe(opus ? 32_000 : 64_000);
    });
  });
}

test('nobody is moved to 5.6: defaults and aliases stay on 5.5, and the other routes keep their caps', () => {
  expect(JSON.stringify([TIER_DEFAULTS, DEFAULT_ALIASES])).not.toContain('5-6"');
  expect(anthropic.touchpoints.expansion?.models[0]).toBe('claude-haiku-5-5');
  expect(anthropic.touchpoints.expansion?.models).toContain('claude-sonnet-5-6');
  expect(thinkingOffOutputCap('anthropic:claude-opus-5-5', 400)).toBe(400);
  expect(thinkingOffOutputCap('anthropic:claude-sonnet-5-5', 400)).toBe(400);
  expect(thinkingOffOutputCap('google:gemini-4-neon', 400)).toBe(THINKING_MODEL_MAX_OUTPUT_TOKENS);
});
