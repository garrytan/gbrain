/**
 * #13159 part 2: a chat call under a spend cap that meets a passing 429 or 503.
 *
 * #11616 turned the AI SDK's hidden retries off under a cap, because every provider attempt needs a reservation of its
 * own, and left nobody making the next attempt. One refusal failed the call and three in a row ended the nightly atoms
 * phase. These cases run the real gateway and the real SDK against a fake HTTP provider.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import * as gateway from '../src/core/ai/gateway.ts';
import { chatInputTokenCeiling } from '../src/core/ai/chat-input-estimate.ts';
import { chatRetryWaitMs } from '../src/core/ai/chat-retry.ts';
import { repairToolPairing } from '../src/core/ai/gateway-tool-pairing.ts';
import { withAIInvocationGuard } from '../src/core/ai/invocation-guard.ts';
import { BudgetExhausted, BudgetTracker } from '../src/core/budget/budget-tracker.ts';
import { reservationCostUsd } from '../src/core/budget/reservation-cost.ts';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const PAID = 'anthropic:claude-haiku-5-5';
const LOCAL = 'ollama:llama3';
const UNPRICED = 'litellm:example-model-without-a-price';
const HOST = 'http://fake-offline.invalid';
const realFetch = globalThis.fetch;

type Reply = { status: number; headers?: Record<string, string>; message?: string };
let requests = 0;

function serve(model: string, text: string, reply: (nth: number, body: string) => Reply): void {
  requests = 0;
  gateway.resetGateway();
  gateway.configureGateway({ chat_model: model,
    env: { ANTHROPIC_API_KEY: 'example-not-a-key', ANTHROPIC_BASE_URL: `${HOST}/anthropic/v1` },
    base_urls: { ollama: `${HOST}/ollama/v1`, litellm: `${HOST}/litellm/v1` } } as Parameters<typeof gateway.configureGateway>[0]);
  const answer = model === PAID
    ? { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text }],
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 20, output_tokens: 5 } }
    : { id: 'cmpl_1', object: 'chat.completion', created: 1_767_225_600, model: 'llama3',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(HOST)) throw new Error('request left the fake provider');
    const { status, headers = { 'retry-after-ms': '1' }, message = 'synthetic refusal' } = reply(++requests, String(init?.body));
    return new Response(JSON.stringify(status === 200 ? answer : { type: 'error', error: { type: 'api_error', message } }),
      { status, headers: { 'content-type': 'application/json', ...headers } });
  }) as typeof fetch;
}

const refuse = (times: number, status: number) => (nth: number): Reply => ({ status: nth <= times ? status : 200 });
const ask = (tracker: BudgetTracker | null, extra: Partial<gateway.ChatOpts> = {}) => {
  const call = () => gateway.chat({ model: PAID, messages: [{ role: 'user', content: 'hello' }], maxTokens: 1000, allowFallback: false, ...extra });
  return tracker ? gateway.withBudgetTracker(tracker, call) : call();
};
/** One attempt's hold: the input estimate plus the output ceiling. */
const attemptUsd = () => reservationCostUsd(PAID, 'chat', 2, 1000)!;
const capped = (maxCostUsd: number) => new BudgetTracker({ label: 'example', maxCostUsd });

afterEach(() => { globalThis.fetch = realFetch; gateway.resetGateway(); });
afterAll(() => {
  gateway.configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { ...process.env } });
});

describe('a chat call under a spend cap', () => {
  for (const status of [429, 503]) test(`survives two ${status} answers, as the same call without a cap does`, async () => {
    serve(PAID, 'ready', refuse(2, status));
    expect((await ask(null)).text).toBe('ready');
    expect(requests).toBe(3);

    serve(PAID, 'ready', refuse(2, status));
    expect((await ask(capped(1))).text).toBe('ready');
    expect(requests).toBe(3);
  });

  test('admits, books and settles every attempt once', async () => {
    serve(PAID, 'ready', refuse(1, 503));
    const tracker = capped(1);
    await ask(tracker);
    const { callsRecorded, cumulativeCostUsd } = tracker.snapshot();
    expect(callsRecorded).toBe(2);
    // The 503 may have billed, so it stays booked at its own hold; the answer is booked at its reported usage.
    const answerUsd = reservationCostUsd(PAID, 'chat', 20, 5)!;
    expect(cumulativeCostUsd - answerUsd).toBeGreaterThan(attemptUsd() * 0.99);
    expect(cumulativeCostUsd - answerUsd).toBeLessThan(attemptUsd() * 1.1);
    // Nothing is left reserved: the whole remainder of the cap can be reserved again.
    expect(() => tracker.holdUsd(1 - cumulativeCostUsd, PAID, 'rest')).not.toThrow();
  });

  test('stops after three attempts and throws the provider error', async () => {
    serve(PAID, 'ready', refuse(9, 503));
    await expect(ask(capped(1))).rejects.toThrow(/synthetic refusal/);
    expect(requests).toBe(3);
  });

  test('never retries past the cap: the provider error surfaces and the tracker does not report exhaustion', async () => {
    serve(PAID, 'ready', refuse(9, 503));
    const tracker = capped(attemptUsd() * 2.5);
    let exhausted = 0;
    tracker.onExhausted(() => { exhausted++; });
    await expect(ask(tracker)).rejects.toThrow(/synthetic refusal/);
    expect(requests).toBe(2);
    expect(tracker.totalSpent).toBeLessThanOrEqual(tracker.cap!);
    expect(exhausted).toBe(0);
    // The next call is refused before it reaches the provider: the cap is real.
    await expect(ask(tracker)).rejects.toBeInstanceOf(BudgetExhausted);
    expect(requests).toBe(2);
    expect(exhausted).toBe(1);
  });

  test('a retry whose input may cost more than its estimate does not take the cap over', async () => {
    serve(PAID, 'ready', refuse(1, 503));
    const tracker = capped(0.000006); // two estimates fit; the 20 tokens the provider bills do not
    await expect(ask(tracker, { maxTokens: 5 })).rejects.toThrow(/synthetic refusal/);
    expect(requests).toBe(1);
    expect(tracker.totalSpent).toBeLessThanOrEqual(0.000006);
  });

  test('a dense prompt is not sent again when its worst case does not fit the cap', async () => {
    // Measured: a rare Han character costs up to 3 tokens on Claude and Gemini, one per UTF-8 byte.
    const dense = String.fromCodePoint(0x3400).repeat(1000);
    const ask503Then = async (maxCostUsd: number) => {
      serve(PAID, 'ready', refuse(1, 503));
      const tracker = capped(maxCostUsd);
      await ask(tracker, { messages: [{ role: 'user', content: dense }], maxTokens: 1 }).catch(() => {});
      return requests;
    };
    const first = reservationCostUsd(PAID, 'chat', 250, 1)!;
    expect(await ask503Then(first + reservationCostUsd(PAID, 'chat', 3000, 1)!)).toBe(1);
    expect(await ask503Then(first + reservationCostUsd(PAID, 'chat', 3200, 1)!)).toBe(2);
  });

  test('a prompt with parts the estimate cannot measure is sent once', async () => {
    const send = async (extra: Partial<gateway.ChatOpts>, maxCostUsd = 1) => {
      serve(PAID, 'ready', refuse(1, 503));
      await ask(capped(maxCostUsd), { maxTokens: 1, ...extra }).catch((err: Error) => expect(err.message).toMatch(/synthetic refusal/));
      return requests;
    };
    const options = (anthropic: Record<string, unknown>) => ({ providerOptions: { anthropic } });
    expect(await send(options({ thinking: { type: 'disabled' } }))).toBe(2);
    expect(await send(options({ container: { id: 'example-stored-context' } }))).toBe(1);
    expect(await send(options({ mcpServers: [] }))).toBe(1);
    for (const model of ['claude-cli:haiku', 'claude-cli/haiku', 'CLAUDE-CLI:haiku']) {
      expect(chatInputTokenCeiling({ messages: [{ role: 'user', content: 'hello' }] }, model)).toBe(Infinity);
    }

    // The SDK sends an OpenAI item id as a reference to stored content, in place of the text beside it.
    const replay = (metadata: Record<string, unknown>): gateway.ChatOpts['messages'] => [{ role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'short', providerMetadata: metadata }] }, { role: 'user', content: 'go on' }];
    expect(await send({ messages: replay({ openai: { itemId: 'rs_example' } }) })).toBe(1);
    expect(await send({ messages: replay({ anthropic: { signature: 'example' } }) })).toBe(2);

    const call = { type: 'tool-call' as const, toolCallId: 'a', toolName: 'count', input: {} };
    const turn = (output: unknown): gateway.ChatOpts['messages'] => [{ role: 'user', content: 'hello' }, { role: 'assistant', content: [call] },
      { role: 'user', content: [{ type: 'tool-result', toolCallId: 'a', toolName: 'count', output }] }];
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(await send({ messages: turn({ count: 42n }) })).toBe(1);
    expect(await send({ messages: turn(loop) })).toBe(1);
    expect(await send({ messages: turn({ count: 42 }) })).toBe(2);
  });

  test('a retry counts the results filled in for unanswered tool calls', () => {
    const calls = Array.from({ length: 20 }, (_, i) => ({ type: 'tool-call' as const, toolCallId: `c${i}`, toolName: 'count', input: {} }));
    const messages: gateway.ChatOpts['messages'] = [{ role: 'user', content: 'hello' }, { role: 'assistant', content: calls }];
    const unanswered = chatInputTokenCeiling({ messages }, PAID);
    expect(unanswered).toBe(chatInputTokenCeiling({ messages: repairToolPairing(messages) }, PAID));
    expect(unanswered - Buffer.byteLength(JSON.stringify(messages))).toBeGreaterThan(20 * 50);
  });

  test('a retry reserves the prompt as it is when the wait ends', async () => {
    const messages: gateway.ChatOpts['messages'] = [{ role: 'user', content: 'hello' }];
    serve(PAID, 'ready', () => {
      if (requests === 1) setTimeout(() => messages.push({ role: 'user', content: 'x'.repeat(5000) }), 5);
      return { status: 503, headers: { 'retry-after-ms': '50' } };
    });
    await expect(ask(capped(reservationCostUsd(PAID, 'chat', 3000, 1)!), { messages, maxTokens: 1 })).rejects.toThrow(/synthetic refusal/);
    expect(requests).toBe(1);
  });

  test('a failed retry stays booked at what it reserved', async () => {
    serve(PAID, 'ready', refuse(9, 503));
    const first = reservationCostUsd(PAID, 'chat', 250, 1)!, retry = reservationCostUsd(PAID, 'chat', 1000, 1)!;
    const tracker = capped(first + retry * 1.9);
    await expect(ask(tracker, { messages: [{ role: 'user', content: 'x'.repeat(1000) }], maxTokens: 1 })).rejects.toThrow(/synthetic refusal/);
    expect(requests).toBe(2);
    expect(tracker.totalSpent).toBeGreaterThanOrEqual(first + retry);
  });

  test('sends nothing more when the machine slept through the call\'s time limit', async () => {
    serve(PAID, 'ready', () => ({ status: 503, headers: { 'retry-after-ms': '20' } }));
    const call = ask(capped(1), { timeoutMs: 250 }).catch(() => {});
    while (!requests) await Bun.sleep(1);
    await Bun.sleep(5);
    const wake = Date.now() + 400;
    while (Date.now() < wake) { /* a stopped machine runs no timers */ }
    await call;
    expect(requests).toBe(1);
  });

  test('concurrent calls that all retry stay within the cap', async () => {
    serve(PAID, 'ready', refuse(99, 503));
    const tracker = capped(attemptUsd() * 8.5);
    await Promise.allSettled(Array.from({ length: 6 }, () => ask(tracker)));
    expect(requests).toBe(8);
    expect(tracker.totalSpent).toBeLessThanOrEqual(tracker.cap!);
  });

  test('sends once when a retry cannot help or the caller counts its own attempts', async () => {
    serve(PAID, 'ready', refuse(9, 400));
    await expect(ask(capped(1))).rejects.toThrow();
    expect(requests).toBe(1);

    serve(PAID, 'ready', () => ({ status: 429, message: 'Your credit balance is too low to access the API.' }));
    await expect(ask(capped(1))).rejects.toThrow();
    expect(requests).toBe(1);

    serve(PAID, 'ready', () => ({ status: 429, headers: { 'retry-after': '3600' } }));
    await expect(ask(capped(1))).rejects.toThrow();
    expect(requests).toBe(1);

    serve(PAID, 'ready', refuse(9, 503));
    await expect(ask(capped(1), { maxRetries: 0 })).rejects.toThrow();
    expect(requests).toBe(1);

    serve(PAID, 'ready', refuse(9, 503));
    await expect(ask(new BudgetTracker({ label: 'example', maxCostUsd: 1, providerRetries: 0 }))).rejects.toThrow();
    expect(requests).toBe(1);

    serve(UNPRICED, 'ready', refuse(9, 503));
    await expect(ask(new BudgetTracker({ label: 'example', maxCostUsd: 1, capSource: 'default' }), { model: UNPRICED })).rejects.toThrow(/synthetic refusal/);
    expect(requests).toBe(1);

    serve(PAID, 'ready', refuse(9, 503));
    await expect(withAIInvocationGuard(async () => ({ settle: async () => {} }), () => ask(capped(1)))).rejects.toThrow();
    expect(requests).toBe(1);
  });

  test('a cancel during the wait ends the call at once, and the wait never outlives the call\'s own timeout', async () => {
    serve(PAID, 'ready', () => ({ status: 429, headers: { 'retry-after': '30' } }));
    const cancel = new AbortController();
    const started = Date.now();
    const call = ask(capped(1), { abortSignal: cancel.signal });
    setTimeout(() => cancel.abort(new Error('cancelled by the caller')), 50);
    await expect(call).rejects.toThrow('cancelled by the caller');
    expect(requests).toBe(1);

    await expect(ask(capped(1), { timeoutMs: 5_000 })).rejects.toThrow(/synthetic refusal/);
    expect(requests).toBe(2);
    // gstack-timing-ok: ending before the provider's 30 s is the contract under test
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  test('waits as the SDK does: the provider\'s hint, else 2 s then 4 s', () => {
    const failure = (responseHeaders?: Record<string, string>) => ({ cause: { isRetryable: true, statusCode: 503, responseHeaders } });
    expect(chatRetryWaitMs(failure({ 'retry-after-ms': '250', 'retry-after': '9' }), 0)).toBe(250);
    expect(chatRetryWaitMs(failure({ 'retry-after': '1.5' }), 0)).toBe(1500);
    const dated = chatRetryWaitMs(failure({ 'retry-after': new Date(Date.now() + 20_000).toUTCString() }), 0)!;
    expect(dated).toBeGreaterThan(15_000);
    expect(dated).toBeLessThanOrEqual(20_000);
    expect(chatRetryWaitMs(failure({ 'retry-after': 'soon' }), 0)).toBe(2_000);
    expect(chatRetryWaitMs(failure(), 0)).toBe(2_000);
    expect(chatRetryWaitMs(failure(), 1)).toBe(4_000);
    expect(chatRetryWaitMs(failure({ 'retry-after': '61' }), 0)).toBeNull();
    expect(chatRetryWaitMs(new Error('no status'), 0)).toBeNull();
  });
});

describe('the nightly atoms phase under its default cap', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await engine?.disconnect(); });

  for (const model of [LOCAL, PAID]) test(`reads all 12 transcripts from a provider that refuses each one once (${model})`, async () => {
    const seen = new Set<string>();
    serve(model, '{"atoms":[]}', (_nth, body) => {
      const known = seen.has(body);
      seen.add(body);
      return { status: known ? 200 : 429 };
    });
    await engine.setConfig('models.dream.extract_atoms', model);
    const tag = model === LOCAL ? 'a' : 'b';
    const result = await runPhaseExtractAtoms(engine, { sourceId: 'default', _pages: [],
      _transcripts: Array.from({ length: 12 }, (_, i) => ({ filePath: `/synthetic/2026-01-${String(i + 1).padStart(2, '0')}-${tag}.txt`,
        content: `Synthetic transcript ${tag}${i}. A small reversible experiment can reveal a mistaken assumption before a costly rollout.`,
        contentHash: `${tag}${i.toString(16)}`.padStart(64, '0') })) });
    console.log(`[atoms ${model}] ${result.status} read=${result.details?.transcripts_processed}/12 requests=${requests}`, JSON.stringify(result.details?.estimated_spend_usd ?? result.details?.budget ?? null));
    expect(result.details?.transcripts_processed).toBe(12);
    expect(requests).toBe(24);
  }, 60_000);
});
