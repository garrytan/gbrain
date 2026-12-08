/**
 * #4032 — the budget-exhausted CLI message must branch on the abort reason.
 * A no_pricing TX2 hard-fail is NOT a cost overrun: "raise --max-usd" sends the
 * operator after the wrong knob (the cap was never the problem). Pure (no
 * engine) — runs in the fast parallel loop.
 */
import { afterEach, describe, test, expect } from 'bun:test';
import { budgetExhaustedMessage, defaultSynthesize } from '../../src/commands/enrich.ts';
import { configureGateway, resetGateway, __setGenerateTextTransportForTests, THINKING_MODEL_MAX_OUTPUT_TOKENS } from '../../src/core/ai/gateway.ts';

describe('budgetExhaustedMessage (#4032)', () => {
  test('cost → raise-the-cap advice', () => {
    expect(budgetExhaustedMessage('cost')).toContain('--max-usd');
    expect(budgetExhaustedMessage('cost')).toContain('Budget cap reached');
  });

  test('undefined reason (legacy result) keeps the cost message', () => {
    expect(budgetExhaustedMessage(undefined)).toContain('Budget cap reached');
  });

  test('no_pricing → pricing-entry-or-uncapped advice, names the model', () => {
    const msg = budgetExhaustedMessage('no_pricing', 'azure-openai:text-embedding-3-large');
    expect(msg).toContain('azure-openai:text-embedding-3-large');
    expect(msg).toContain('cost cap cannot be enforced');
    expect(msg).toContain('--max-usd off');
    expect(msg).not.toContain('higher --max-usd');
  });

  test('no_pricing without a modelId still explains itself', () => {
    const msg = budgetExhaustedMessage('no_pricing');
    expect(msg).toContain('No pricing');
    expect(msg).toContain('cost cap cannot be enforced');
  });
});

describe('enrich write-up output cap (#7564, #8699)', () => {
  afterEach(() => {
    resetGateway();
    __setGenerateTextTransportForTests(null);
  });

  async function capturedCap(model: string): Promise<number> {
    configureGateway({ env: { ANTHROPIC_API_KEY: 'sk-fake', OPENAI_API_KEY: 'sk-fake' } });
    let captured: any;
    __setGenerateTextTransportForTests(async (args: any) => {
      captured = args;
      return { content: [{ type: 'text', text: 'write-up' }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 1 } } as any;
    });
    const text = await defaultSynthesize({ system: 's', user: 'u', model });
    expect(text).toBe('write-up');
    return captured.maxOutputTokens;
  }

  test('a Claude 5 model gets the thinking headroom', async () => {
    expect(await capturedCap('anthropic:claude-sonnet-5-5')).toBe(THINKING_MODEL_MAX_OUTPUT_TOKENS);
  });

  test('a non-thinking model keeps the 2048 write-up cap', async () => {
    expect(await capturedCap('openai:gpt-4o')).toBe(2048);
  });
});
