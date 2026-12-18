/**
 * #ISSUE_447: LLM query expansion has one short deadline (GBRAIN_AI_EXPANSION_TIMEOUT_MS, 10 s), not the 300 s chat
 * backstop, so a chat provider that does not answer degrades `query` to its original text instead of holding the
 * search until the CLI gives up (`gbrain query timed out`, exit 124, no results after 180 s). A structured attempt
 * that ran out the deadline is not taken for a rejected capability and gets no text fallback call.
 *
 * Serial: configureGateway / resetGateway and the transport seams are process-wide.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  __setGenerateObjectTransportForTests,
  __setGenerateTextTransportForTests,
  configureGateway,
  expand,
  resetGateway,
} from '../src/core/ai/gateway.ts';

const HAIKU = 'anthropic:claude-haiku-4-5';
const previous = process.env.GBRAIN_AI_EXPANSION_TIMEOUT_MS;
let calls = 0;
/** A provider that accepts the request and never answers: settles only when the caller aborts it. */
const hung = (async (args: { abortSignal?: AbortSignal }) => {
  calls++;
  return await new Promise((_, reject) => {
    if (args.abortSignal?.aborted) return reject(args.abortSignal.reason);
    args.abortSignal?.addEventListener('abort', () => reject(args.abortSignal!.reason), { once: true });
  });
}) as never;

beforeAll(() => { process.env.GBRAIN_AI_EXPANSION_TIMEOUT_MS = '300'; });
afterEach(() => { __setGenerateObjectTransportForTests(null); __setGenerateTextTransportForTests(null); resetGateway(); });
afterAll(() => {
  if (previous === undefined) delete process.env.GBRAIN_AI_EXPANSION_TIMEOUT_MS;
  else process.env.GBRAIN_AI_EXPANSION_TIMEOUT_MS = previous;
});

describe('query expansion against a provider that does not answer', () => {
  test('expand() gives up at the expansion deadline and returns the original query', async () => {
    configureGateway({ expansion_model: HAIKU, env: { ANTHROPIC_API_KEY: 'sk-test-fake' } });
    __setGenerateObjectTransportForTests(hung);
    calls = 0;
    const started = Date.now();
    expect(await expand('how is widget pricing set for the enterprise tier')).toEqual(['how is widget pricing set for the enterprise tier']);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(calls).toBe(1);
  }, 10_000);

  test('a healthy provider still expands', async () => {
    configureGateway({ expansion_model: HAIKU, env: { ANTHROPIC_API_KEY: 'sk-test-fake' } });
    __setGenerateObjectTransportForTests((async () => ({ object: { queries: ['widget cost', 'widget price list'] }, usage: { inputTokens: 120, outputTokens: 40 } })) as never);
    expect(await expand('widget pricing')).toEqual(['widget pricing', 'widget cost', 'widget price list']);
  });
});
