/**
 * The eval seat list (`src/core/eval/frontier-models.json`): every seat names a
 * model this checkout can call and price, and an eval's seat never becomes a
 * user's default.
 *
 * A pull request that updates the list fails here until the new model has its
 * recipe and price rows.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { frontierModel, type FrontierSeat } from '../src/core/eval/frontier-models.ts';
import frontier from '../src/core/eval/frontier-models.json' with { type: 'json' };
import { getRecipe } from '../src/core/ai/recipes/index.ts';
import { canonicalLookup } from '../src/core/model-pricing.ts';
// @ts-expect-error plain .mjs without types: the recipe runs without gbrain
import { askClaude, askOpenai, EVAL_MODELS, runFixture } from '../recipes/agent-voice/tests/evals/judge.mjs';
// @ts-expect-error plain .mjs without types: the recipe runs without gbrain
import { judgeResponse } from '../recipes/agent-voice/tests/e2e/lib/whisper-judge.mjs';
import { withEnv } from './helpers/with-env.ts';

const SEATS = Object.keys(frontier.models) as FrontierSeat[];

describe('eval frontier seats', () => {
  test('holds the seats evals read, with a check date', () => {
    expect([...SEATS].sort()).toEqual(['anthropic/fable', 'anthropic/haiku', 'anthropic/opus', 'anthropic/sonnet', 'google/frontier', 'google/judge', 'openai/frontier']);
    expect(frontier.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test.each(SEATS)('%s is a chat model its recipe lists and the price table knows', seat => {
    const id = frontierModel(seat);
    const [provider, model] = id.split(':') as [string, string];
    expect(getRecipe(provider)?.touchpoints.chat?.models).toContain(model);
    expect(canonicalLookup(id)?.output).toBeGreaterThan(0);
  });
});

describe('voice recipe judges (a copy that runs without gbrain)', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  /** Every provider answers `text` after a thinking part; returns the request bodies by host. */
  function stubProviders(text: string): Record<string, any[]> {
    const sent: Record<string, any[]> = {};
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const host = new URL(url).hostname;
      (sent[host] ??= []).push(JSON.parse(String(init.body)));
      return Response.json(host === 'api.anthropic.com' ? { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text }] }
        : host === 'api.openai.com' ? { output: [{ type: 'reasoning', summary: [] }, { type: 'message', content: [{ type: 'output_text', text }] }] }
        : { candidates: [{ content: { parts: [{ thought: true, text: 'x' }, { text }] } }] });
    }) as unknown as typeof fetch;
    return sent;
  }
  const KEYS = { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', GOOGLE_API_KEY: 'k' };

  test('its model ids are the ones in the seat list', () => {
    expect(EVAL_MODELS).toEqual({
      persona: frontier.models['anthropic/sonnet'], claude: frontier.models['anthropic/opus'],
      openai: frontier.models['openai/frontier'], gemini: frontier.models['google/frontier'],
    });
  });

  test('all three judges are read past their thinking, and none gets a temperature', () => withEnv(KEYS, async () => {
    const sent = stubProviders('{"scores":{"brevity":9},"reason":"ok"}');
    const receipt = await runFixture({ fixture: { id: 'f', user_utterance: 'hi', axes: ['brevity'] }, personaPrompt: 'P' } as any);
    expect(receipt.aggregate).toMatchObject({ verdict: 'pass', judges_succeeded: 3 });
    expect(sent['api.anthropic.com']!.map(b => b.model)).toEqual([EVAL_MODELS.persona, EVAL_MODELS.claude]);
    expect(sent['api.openai.com']!.map(b => b.model)).toEqual([EVAL_MODELS.openai]);
    expect(JSON.stringify(sent)).not.toContain('temperature');
  }));

  test('a spoken answer is judged by Claude, and a missing key is inconclusive', async () => {
    const sent = stubProviders('Verdict: {"verdict":"pass","reason":"ok"}');
    await withEnv(KEYS, async () => expect(await judgeResponse('2+2?', 'four')).toMatchObject({ verdict: 'pass', reason: 'ok' }));
    expect(Object.keys(sent)).toEqual(['api.anthropic.com']);
    await withEnv({ ...KEYS, ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined }, async () => {
      expect(await judgeResponse('2+2?', 'four')).toMatchObject({ verdict: 'inconclusive' });
      expect(await askClaude('x')).toMatchObject({ ok: false });
      expect(await askOpenai('x')).toMatchObject({ ok: false });
    });
  });
});
