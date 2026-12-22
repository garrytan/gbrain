/**
 * What one chat call holds against a cap (#13350): src/core/ai/guarded-generation.ts.
 *
 * Protects: a call to a provider's own endpoint holds the most ITS request can bill; that is never less than one token
 * per byte sent, tools and framing included; any request that does not show all its billed input, or that can bill more
 * output than it declares, holds the model's whole context window.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { jsonSchema } from 'ai';
import { withAIInvocationGuard, type AIInvocation, type AIInvocationUsage } from '../src/core/ai/invocation-guard.ts';
import { chatInvocation, createGuardedGeneration, type ChatRequest } from '../src/core/ai/guarded-generation.ts';
import { __setChatTransportForTests, __setGenerateTextTransportForTests, chat, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { maximumInvocationCents, actualCents } from '../src/core/minions/delegated-spend.ts';

const MODEL = 'anthropic:claude-opus-5-5';
const WINDOW = 1_000_000;
const ceiling = (request: ChatRequest, model = MODEL) => chatInvocation('test', model, 32_000, request, {}).maxInputTokens!;
const user = (content: unknown) => ({ messages: [{ role: 'user', content }] });
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

describe('a request that shows all its input', () => {
  const tool = { description: 'Reads a page. '.repeat(20), inputSchema: jsonSchema({ type: 'object', properties: { slug: { type: 'string', description: 'x'.repeat(500) } } }) };
  const turns = [
    { role: 'user', content: 'Read the page.' },
    { role: 'assistant', content: [{ type: 'text', text: 'Reading.' }, { type: 'tool-call', toolCallId: 'a', toolName: 'read', input: { slug: 'notes/one' } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'a', toolName: 'read', output: { type: 'text', value: '語'.repeat(9_000) } }] },
  ];

  test.each([
    ['ascii', { system: 'S', ...user('a'.repeat(50_000)) }, 50_000],
    ['three-byte characters', user('語'.repeat(50_000)), 150_000],
    ['emoji', user('🧭'.repeat(10_000)), 40_000],
    ['tool rounds and their results', { messages: turns, tools: { read: tool } }, bytes(turns) + 2 * (280 + 500)],
  ])('holds at least one token per byte, far below the window: %s', (_name, request, sent) => {
    expect(ceiling(request)).toBeGreaterThanOrEqual(sent + 4_096);
    expect(ceiling(request)).toBeLessThan(sent + 12_000);
  });

  test('covers a character that normalization expands', () => {
    // U+FDFA is 3 bytes and becomes 18 characters, 33 bytes, under NFKC.
    expect(ceiling(user('\uFDFA'.repeat(1_000)))).toBeGreaterThanOrEqual(33_000);
  });

  test('never holds more than the window', () => {
    expect(ceiling(user('a'.repeat(1_100_000)))).toBe(WINDOW);
  });

  test('covers the dearest way to bill it: every byte a token, all of it written to the 1h cache, the full output', () => {
    const request = user('a'.repeat(100_000));
    const call: AIInvocation = { ...chatInvocation('test', MODEL, 32_000, request, {}), cacheWriteTtl: '1h' };
    const worst = actualCents(call, { inputTokens: 0, outputTokens: 32_000, cacheWriteTokens: bytes(request.messages), cacheWrite1hTokens: bytes(request.messages) })!;
    expect(maximumInvocationCents(call)!).toBeGreaterThanOrEqual(worst);
    expect(maximumInvocationCents(call)!).toBeLessThan(worst * 1.1);
  });

  test('adds the output cap for each turn that replays thinking, when the caller vouches for it', () => {
    const messages = [{ role: 'user', content: 'Go.' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'short', signature: 's' }, { type: 'text', text: 'ok' }] }, { role: 'user', content: 'More.' }];
    expect(ceiling({ messages })).toBe(WINDOW);
    expect(ceiling({ messages, turnOutputCap: 32_000 })).toBeGreaterThan(32_000 + 4_096);
    expect(ceiling({ messages, turnOutputCap: 32_000 })).toBeLessThan(40_000);
  });
});

describe('a request with input or output it does not show holds the window', () => {
  const text = user('Hello.');
  test.each<[string, ChatRequest]>([
    ['an image', user([{ type: 'image', image: 'data:image/png;base64,AAAA' }])],
    ['a file', user([{ type: 'file', data: 'AAAA', mediaType: 'application/pdf' }])],
    ['media in a tool result', user([{ type: 'tool-result', toolCallId: 'a', toolName: 'b', output: { type: 'content', value: [] } }])],
    ['an image in a raw tool result', user([{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'image' }] }])],
    ['replayed reasoning', user([{ type: 'reasoning', text: 'summary' }])],
    ['an item the provider stores', user([{ type: 'text', text: 'x', providerOptions: { openai: { itemId: 'msg_1' } } }])],
    ['a hosted tool', { ...text, tools: { web: { type: 'provider', id: 'anthropic.web_search', inputSchema: {} } } }],
    ['an output schema', { ...text, output: {} }],
    ['cached content', { ...text, providerOptions: { google: { cachedContent: 'cachedContents/x' } } }],
    ['a stored conversation', { ...text, providerOptions: { openai: { previousResponseId: 'resp_1' } } }],
    ['MCP servers', { ...text, providerOptions: { anthropic: { mcpServers: [] } } }],
    ['a dearer service tier', { ...text, providerOptions: { openai: { serviceTier: 'priority' } } }],
    ['a thinking budget the SDK adds to the output cap', { ...text, providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 16_000 } } } }],
    ['enabled thinking with the default budget', { ...text, providerOptions: { anthropic: { thinking: { type: 'enabled' } } } }],
  ])('%s', (_name, request) => { expect(ceiling(request)).toBe(WINDOW); });

  test('options that change neither keep the small hold', () => {
    expect(ceiling({ ...text, providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' }, thinking: { type: 'adaptive' }, effort: 'low' } } })).toBeLessThan(5_000);
  });

  test('a provider that wraps the prompt, a compatible endpoint and a research model', () => {
    for (const model of ['claude-cli:claude-opus-5-5', 'openrouter:anthropic/claude-opus-5-5', 'openai:o3-deep-research']) {
      expect([model, chatInvocation('test', model, 1, text, {}).maxInputTokens]).toEqual([model, chatInvocation('test', model, 1).maxInputTokens]);
    }
  });

  test('an SDK option nobody listed, and a model behind a proxy', async () => {
    const hold = async (env: Record<string, string> | undefined, extra: object) => {
      let seen = 0;
      await withAIInvocationGuard(async call => { seen = call.maxInputTokens!; return { settle: async () => {} }; },
        () => createGuardedGeneration(() => 100, 'test', () => env)(MODEL, async () => ({}), { prompt: 'Hello.', ...extra }));
      return seen;
    };
    expect(await hold({}, {})).toBeLessThan(5_000);
    expect(await hold({}, { schema: {} })).toBe(WINDOW);
    expect(await hold(undefined, {})).toBe(WINDOW);
    expect(await hold({ ANTHROPIC_BASE_URL: 'https://proxy.example' }, {})).toBe(WINDOW);
  });
});

describe('through the gateway', () => {
  const answer = { text: 'ok', blocks: [], stopReason: 'end' as const, model: MODEL, providerId: 'anthropic', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
  const held = async (env: Record<string, string>) => {
    configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'test-key', ...env } } as never);
    __setChatTransportForTests(async () => answer);
    let seen = 0;
    await withAIInvocationGuard(async call => { seen = call.maxInputTokens!; return { settle: async () => {} }; },
      () => chat({ model: MODEL, system: 'S', messages: [{ role: 'user', content: 'Hello.' }], maxTokens: 100 }));
    return seen;
  };
  test('a chat holds its own size on the provider endpoint and the window behind a proxy', async () => {
    expect(await held({})).toBeLessThan(5_000);
    expect(await held({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })).toBeLessThan(5_000);
    expect(await held({ ANTHROPIC_BASE_URL: 'https://proxy.example/v1' })).toBe(WINDOW);
    expect(await held({ ANTHROPIC_BASE_URL: 'not a url' })).toBe(WINDOW);
  });
});

describe('what a call is charged', () => {
  const sentWith = async (guarded: boolean, providerOptions: object) => {
    let seen: any;
    const send = () => createGuardedGeneration(() => 100, 'test', () => ({}))(MODEL, async (opts: any) => { seen = opts.providerOptions; return {}; }, { prompt: 'Hello.', providerOptions });
    await (guarded ? withAIInvocationGuard(async () => ({ settle: async () => {} }), send) : send());
    return seen;
  };
  const dearer = { anthropic: { speed: 'fast', fallbacks: [{ model: 'claude-opus-5-5', max_tokens: 32_000 }], effort: 'low' },
    openai: { serviceTier: 'priority', promptCacheOptions: { ttl: '12h', mode: 'implicit' }, promptCacheKey: 'k' } };

  test('under a cap it is sent at the standard rate and to the priced model only', async () => {
    expect(await sentWith(true, dearer)).toEqual({ anthropic: { effort: 'low' }, openai: { promptCacheOptions: { mode: 'implicit' }, promptCacheKey: 'k' } });
    expect(await sentWith(true, { openai: { serviceTier: 'flex' }, anthropic: { speed: 'standard' } })).toEqual({ openai: { serviceTier: 'flex' }, anthropic: { speed: 'standard' } });
    expect(await sentWith(false, dearer)).toEqual(dearer);
  });

  test('a cache write on OpenAI costs a quarter more than plain input, at both prompt sizes', () => {
    const call: AIInvocation = { operation: 'test', kind: 'chat', model: 'openai:gpt-6.3-astra', maxInputTokens: 400_000, maxOutputTokens: 0 };
    expect(actualCents(call, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 100_000 })).toBeCloseTo(100, 6);
    expect(actualCents(call, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 300_000 })).toBeCloseTo(600, 6);
    expect(actualCents({ ...call, model: 'openai/gpt-6.3-astra' }, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 100_000 })).toBeCloseTo(100, 6);
    expect(actualCents(call, { inputTokens: 100_000, outputTokens: 0 })).toBeCloseTo(80, 6);
    expect(actualCents({ ...call, model: 'openai:gpt-5.5' }, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 100_000 })).toBeCloseTo(40, 6);
  });

  test('US-only inference on Anthropic is held and charged at 1.1 times the standard rate', async () => {
    const seen: AIInvocation[] = [];
    for (const inferenceGeo of ['global', 'us']) {
      await withAIInvocationGuard(async call => { seen.push(call); return { settle: async () => {} }; }, () => createGuardedGeneration(() => 100, 'test', () => ({}))(
        MODEL, async () => ({}), { prompt: 'Hello.', providerOptions: { anthropic: { inferenceGeo } } }));
    }
    const [global, us] = seen as [AIInvocation, AIInvocation];
    expect(us.maxInputTokens).toBe(global.maxInputTokens);
    expect(actualCents(global, { inputTokens: 100_000, outputTokens: 10_000 })).toBeCloseTo(60, 6);
    expect(actualCents(us, { inputTokens: 100_000, outputTokens: 10_000 })).toBeCloseTo(66, 6);
    expect(maximumInvocationCents(us)! / maximumInvocationCents(global)!).toBeCloseTo(1.1, 2);
  });
});

describe('a chat call that waits for room under a cap', () => {
  const answer = { text: 'ok', content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } };
  const ask = async (waitMs: number, abort?: AbortController) => {
    const settled: Array<AIInvocationUsage | null> = [];
    let sent = 0;
    configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'test-key' } } as never);
    __setGenerateTextTransportForTests((async ({ abortSignal }: { abortSignal: AbortSignal }) => {
      abortSignal.throwIfAborted();
      sent++;
      return answer;
    }) as never);
    try {
      const result = await withAIInvocationGuard(async () => {
        await new Promise(resolve => setTimeout(resolve, waitMs));
        return { settle: async usage => { settled.push(usage); } };
      }, () => chat({ model: MODEL, messages: [{ role: 'user', content: 'Hello.' }], maxTokens: 10, timeoutMs: 100, abortSignal: abort?.signal })).catch(e => e as Error);
      return { result, settled, sent };
    } finally { __setGenerateTextTransportForTests(null); }
  };

  test('starts its own timeout when it is sent, not while it waits', async () => {
    const { result, sent } = await ask(250);
    expect(result).toMatchObject({ text: 'ok' });
    expect(sent).toBe(1);
  });

  test('is charged nothing when its job is cancelled before it is sent', async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(new Error('job cancelled')), 20);
    const { settled, sent } = await ask(60, abort);
    expect(sent).toBe(0);
    expect(settled).toEqual([{ inputTokens: 0, outputTokens: 0 }]);
  });
});
