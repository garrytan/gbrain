/**
 * The conversation parser's in-process LLM result cache is bounded. It lives for the whole process, and a resident
 * `gbrain jobs work` parses every chat page the cycle's conversation backfill reaches, so an unbounded cache kept every
 * parsed chunk (every message text) for the life of the worker. The table cache (`conversation_parser_llm_cache`)
 * stays the durable layer; the in-process one keeps only the most recently used results.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { withEnv } from '../helpers/with-env.ts';
import { _resetLlmCacheForTests, getLlmCacheStats, parseLlmJson, runLlmCall } from '../../src/core/conversation-parser/llm-base.ts';
import { makeChatResult } from './helpers.ts';

const DISTINCT = 1_000;

beforeEach(() => {
  _resetLlmCacheForTests();
});

async function parse(content: string, onCall: () => void) {
  return runLlmCall<Array<{ speaker: string; text: string }>>({
    shape: 'fallback',
    modelStr: 'claude-haiku-4-5',
    content,
    system: 'test',
    parse: (text) => parseLlmJson(text) as Array<{ speaker: string; text: string }> | null,
    chatTransport: async () => {
      onCall();
      return makeChatResult(JSON.stringify([{ speaker: 'alice-example', text: `reply to ${content}` }]));
    },
  });
}

describe('conversation parser LLM cache', () => {
  test(`${DISTINCT} distinct chunks do not stay in memory`, async () => {
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      let calls = 0;
      for (let i = 0; i < DISTINCT; i++) await parse(`chunk ${i}`, () => { calls++; });
      expect(calls).toBe(DISTINCT);
      expect(getLlmCacheStats().size).toBeLessThan(DISTINCT / 2);
    });
  });

  test('recently used chunks still hit; the least recently used is the one dropped', async () => {
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      let calls = 0;
      const count = () => { calls++; };
      await parse('first chunk', count);
      for (let i = 0; i < DISTINCT; i++) {
        await parse(`chunk ${i}`, count);
        if (i % 50 === 0) await parse('first chunk', count); // kept warm
      }
      const before = calls;
      expect(await parse('first chunk', count)).toEqual([{ speaker: 'alice-example', text: 'reply to first chunk' }]);
      expect(await parse(`chunk ${DISTINCT - 1}`, count)).not.toBeNull();
      expect(calls).toBe(before); // both answered from the cache
      await parse('chunk 0', count);
      expect(calls).toBe(before + 1); // long evicted: asked again
    });
  });
});
