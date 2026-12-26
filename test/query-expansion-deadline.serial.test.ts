/**
 * #12603: search waits for LLM query expansion, so expansion has one short deadline
 * (GBRAIN_AI_EXPANSION_TIMEOUT_MS) for all its provider calls. A provider that accepts the request and
 * never answers degrades the search to the original query instead of holding it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: expand() returns [query] at the deadline on the native, OpenAI-compatible structured and
 *    text paths; a structured attempt that timed out is not remembered as a rejected capability and gets
 *    no fallback call; a fast rejection still falls back to text; a healthy provider still expands.
 * 2. Fails when: a provider call goes back to the 300 s chat backstop, or each call gets its own deadline.
 * 3. Existing coverage: the gateway expansion tests answer at once; none has a provider that hangs.
 * 4. Seams: the generateObject/generateText transport overrides (process-wide, hence serial).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  __setGenerateObjectTransportForTests, __setGenerateTextTransportForTests, configureGateway, expand, resetGateway,
} from '../src/core/ai/gateway.ts';
import { withEnv } from './helpers/with-env.ts';

const QUERY = 'how is widget pricing set for the enterprise tier';
const NATIVE = { expansion_model: 'anthropic:claude-haiku-4-5', env: { ANTHROPIC_API_KEY: 'sk-test-fake' } };
const COMPATIBLE = { expansion_model: 'ollama:llama3.2', env: {} };
let calls: string[] = [];

const hang = (label: string) => (async (args: { abortSignal?: AbortSignal }) => {
  calls.push(label);
  return await new Promise((_, reject) => {
    if (args.abortSignal?.aborted) return reject(args.abortSignal.reason);
    args.abortSignal?.addEventListener('abort', () => reject(args.abortSignal!.reason), { once: true });
  });
}) as never;

const timed = async () => {
  const started = Date.now();
  const queries = await withEnv({ GBRAIN_AI_EXPANSION_TIMEOUT_MS: '300' }, () => expand(QUERY));
  return { queries, ms: Date.now() - started };
};

afterEach(() => {
  __setGenerateObjectTransportForTests(null);
  __setGenerateTextTransportForTests(null);
  resetGateway();
  calls = [];
});

describe('query expansion against a provider that does not answer', () => {
  test('a native provider: the original query comes back at the deadline', async () => {
    configureGateway(NATIVE);
    __setGenerateObjectTransportForTests(hang('object'));
    const { queries, ms } = await timed();
    expect(queries).toEqual([QUERY]);
    expect(ms).toBeLessThan(5_000);
    expect(calls).toEqual(['object']);
  }, 8_000);

  test('a provider client that ignores the abort is left behind at the deadline', async () => {
    configureGateway(NATIVE);
    __setGenerateObjectTransportForTests((() => new Promise(() => {})) as never);
    const { queries, ms } = await timed();
    expect(queries).toEqual([QUERY]);
    expect(ms).toBeLessThan(5_000);
  }, 8_000);

  test('an OpenAI-compatible provider: a timed-out structured attempt is not a rejected capability', async () => {
    configureGateway(COMPATIBLE);
    __setGenerateObjectTransportForTests(hang('object'));
    __setGenerateTextTransportForTests(hang('text'));
    expect((await timed()).queries).toEqual([QUERY]);
    expect(calls).toEqual(['object']);
    __setGenerateObjectTransportForTests((async () => ({ object: { queries: ['widget cost'] }, usage: {} })) as never);
    expect((await timed()).queries).toEqual([QUERY, 'widget cost']);
  }, 8_000);

  test('an OpenAI-compatible provider: the text fallback runs inside the same deadline', async () => {
    configureGateway(COMPATIBLE);
    __setGenerateObjectTransportForTests((async () => { calls.push('object'); throw new Error('response_format is not supported'); }) as never);
    __setGenerateTextTransportForTests(hang('text'));
    const { queries, ms } = await timed();
    expect(queries).toEqual([QUERY]);
    expect(ms).toBeLessThan(5_000);
    expect(calls).toEqual(['object', 'text']);
  }, 8_000);

  test('OpenAI model discovery that hangs counts against the same deadline, and no expansion call follows', async () => {
    const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: async () => { calls.push('models'); await Bun.sleep(2_500); return Response.json({ data: [] }); } });
    try {
      configureGateway({ expansion_model: 'openai:gpt-6-mini', env: { OPENAI_API_KEY: 'sk-test-fake', OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` } });
      __setGenerateObjectTransportForTests(hang('object'));
      const { queries, ms } = await withEnv({ GBRAIN_MODEL_DISCOVERY: undefined }, timed);
      expect(queries).toEqual([QUERY]);
      expect(ms).toBeLessThan(2_000);
      expect(calls).toEqual(['models']);
    } finally { await server.stop(true); }
  }, 8_000);

  test('a healthy provider still expands', async () => {
    configureGateway(NATIVE);
    __setGenerateObjectTransportForTests((async () => ({ object: { queries: ['widget cost'] }, usage: { inputTokens: 12, outputTokens: 4 } })) as never);
    expect((await timed()).queries).toEqual([QUERY, 'widget cost']);
  });
});
