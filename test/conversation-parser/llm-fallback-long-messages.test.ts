/**
 * Chat pages in an unknown format with messages of a few sentences (#13902).
 *
 * 1. Protects: the model repeats every message, so a chunk ends where its answer still fits, the whole page is read, and
 *    an answer that is cut anyway is paid for once per text and model, across processes.
 * 2. Fails when: a page with long messages is never read, or its request is sent again on the next run.
 * 3. Real seams: runLlmFallback and the conversation_parser_llm_cache table on PGLite and Postgres; the transport answers
 *    as a model does, one object per message (a line without an author continues the one before), and stops with `length` at the answer limit. It counts tokens as Claude Haiku
 *    5.5 did in real calls: 1.6 times the estimate, with 3,200 more for its reasoning.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { ParseResult } from '../../src/core/conversation-parser/types.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { estimateTokens } from '../../src/core/chunkers/token-estimate.ts';
import { _resetLlmCacheForTests } from '../../src/core/conversation-parser/llm-base.ts';
import { runLlmFallback, type RunLlmFallbackOpts } from '../../src/core/conversation-parser/llm-fallback.ts';
import { unparsedCause } from '../../src/core/facts/conversation-run-status.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { makeChatResult } from './helpers.ts';

const SENTENCE = 'We walked the orchard again and agreed to prune the older trees once the frost is over. ';
const chat = (messages: number, sentences: number) => Array.from({ length: messages }, (_, i) =>
  `${i % 2 ? 'Bob' : 'Alice'} ~~ ${String(Math.floor(i / 60)).padStart(2, '0')}.${String(i % 60).padStart(2, '0')} ~~ note ${i}. ${SENTENCE.repeat(sentences)}`.trim());

/** Repeats every line it is sent; `cutAt` is a lower answer limit, as when a model reasons longer than it did in the measurement. */
function model(cutAt = Infinity) {
  const seen = { calls: 0, cut: 0, requests: [] as string[] };
  const chatTransport: NonNullable<RunLlmFallbackOpts['chatTransport']> = async (opts) => {
    const request = String(opts.messages[0]!.content);
    seen.calls++;
    seen.requests.push(request);
    const messages: Array<{ speaker: string; timestamp: string; text: string }> = [];
    let continued = JSON.parse(request.match(/<previous-message>(.*)<\/previous-message>/)?.[1] ?? 'null');
    for (const line of request.split('<chat-log>\n')[1]!.split('\n</chat-log>')[0]!.split('\n')) {
      const [speaker, time, message] = line.split(' ~~ ');
      if (message) messages.push({ speaker: speaker!, timestamp: `2026-03-04T${time!.replace('.', ':')}:00Z`, text: message });
      else if (messages.length) messages.at(-1)!.text += `\n${line}`;
      else if (continued) messages.push({ ...continued, text: line });
      continued = null;
    }
    const text = JSON.stringify(messages);
    if (estimateTokens(text) * 1.6 + 3200 <= Math.min(cutAt, opts.maxTokens!)) return makeChatResult(text);
    seen.cut++;
    return { ...makeChatResult(text.slice(0, 2000)), stopReason: 'length' };
  };
  return { seen, chatTransport };
}
const read = (lines: string[], chatTransport: RunLlmFallbackOpts['chatTransport'], extra: Partial<RunLlmFallbackOpts> = {}) =>
  withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, () => runLlmFallback({ modelStr: 'claude-haiku-5-5', body: lines.join('\n'), chatTransport, ...extra }));
/** The request for `lines`, byte for byte: a stored answer is found by its hash. */
const request = (lines: string[]) =>
  `<parser-protocol>fallback-v2-overlap</parser-protocol>\n<conversation-date>unknown</conversation-date>\n<chat-log>\n${lines.join('\n')}\n</chat-log>`;

beforeEach(() => { _resetLlmCacheForTests(); });

describe('chat fallback with long messages', () => {
  test('a page of long messages is read whole, and reading it again pays nothing', async () => {
    const { seen, chatTransport } = model();
    const lines = chat(100, 5);
    const first = await read(lines, chatTransport);
    expect(seen.cut).toBe(0);
    expect(first?.map((m) => m.text)).toEqual(lines.map((line) => line.split(' ~~ ')[2]!));
    const paid = seen.calls;
    await read(lines, chatTransport);
    expect(seen.calls).toBe(paid);
  });

  test('an answer that is cut anyway is asked for again in halves, and no message is lost', async () => {
    const { seen, chatTransport } = model(4000);
    const lines = chat(60, 3);
    expect((await read(lines, chatTransport))?.map((m) => m.text)).toEqual(lines.map((line) => line.split(' ~~ ')[2]!));
    expect(seen.cut).toBeGreaterThan(0);
    const paid = seen.calls;
    expect(await read(lines, chatTransport)).toHaveLength(60);
    expect(seen.calls).toBe(paid);
  });

  test('a message whose lines fall into several requests keeps every line, its author and its time', async () => {
    const { seen, chatTransport } = model();
    const part = (n: number) => `part ${n}. ${SENTENCE.repeat(100)}`.trim();
    const lines = [`Alice ~~ 09.05 ~~ ${part(1)}`, part(2), part(3), 'Bob ~~ 09.06 ~~ thanks'];
    const messages = await read(lines, chatTransport);
    expect(seen.calls).toBe(3);
    expect(messages?.filter((m) => m.speaker === 'Alice' && m.timestamp === '2026-03-04T09:05:00Z').map((m) => m.text).join('\n')).toBe([1, 2, 3].map(part).join('\n'));
    expect(messages?.at(-1)).toEqual({ speaker: 'Bob', timestamp: '2026-03-04T09:06:00Z', text: 'thanks' });
  });

  test('the same long message sent twice in one minute stays two messages', async () => {
    const { seen, chatTransport } = model();
    const line = `Alice ~~ 09.05 ~~ ${SENTENCE.repeat(100).trim()}`;
    expect(await read([line, line], chatTransport)).toHaveLength(2);
    expect(seen.calls).toBe(2);
  });

  test("a time the model dates 1970-01-01 gets the page's own date", async () => {
    const answer = [{ speaker: 'Alice', timestamp: '1970-01-01T09:05:00Z', text: 'hello' }];
    const systems: string[] = [];
    const page = (fallbackDate?: string) => read(['Alice ~~ 09.05 ~~ hello'], async (opts) => {
      systems.push(opts.system!);
      return makeChatResult(JSON.stringify(answer));
    }, { fallbackDate });
    expect((await page('2026-03-04'))?.[0]?.timestamp).toBe('2026-03-04T09:05:00Z');
    expect((await page())?.[0]?.timestamp).toBe('1970-01-01T09:05:00Z');
    expect(systems.map((s) => s.includes('1970-01-01'))).toEqual([false, true]);
  });

  test('a message no answer can hold sends nothing and says so', async () => {
    const { seen, chatTransport } = model();
    let tooLong = 0;
    expect(await read([...chat(3, 1), chat(1, 600)[0]!], chatTransport, { onTooLong: () => { tooLong++; } })).toBeNull();
    expect({ calls: seen.calls, tooLong }).toEqual({ calls: 0, tooLong: 1 });
    const parse = { phase: 'no_match', no_match: { score: 0 } } as unknown as ParseResult;
    expect(unparsedCause(parse, true, true)).toMatchObject({ reason: 'answer_too_long', cause: expect.stringContaining('too long for the model') });
    expect(unparsedCause(parse, true).reason).toBe('no_format_line');
  });

  test('short messages send the requests they always did, so stored answers stay valid', async () => {
    const { seen, chatTransport } = model();
    const lines = chat(180, 0);
    expect(await read(lines, chatTransport)).toHaveLength(180);
    expect(seen.requests).toEqual([request(lines.slice(0, 100)), request(lines.slice(80, 180))]);
    const small = model();
    await read(lines.slice(0, 26), small.chatTransport, { sampleLines: 10 });
    expect(small.seen.requests).toEqual([request(lines.slice(0, 10)), request(lines.slice(8, 18)), request(lines.slice(16, 26))]);
  });
});

for (const kind of testBackends()) {
  describe(`a cut answer (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
    }, 240_000);
    afterAll(async () => { await close?.(); }, 60_000);

    test('is paid for once per text and model, across processes', async () => {
      const { seen, chatTransport } = model(100);
      const lines = chat(20, 2);
      let tooLong = 0;
      const run = (body = lines, modelStr = 'claude-haiku-5-5') => {
        _resetLlmCacheForTests();
        return read(body, chatTransport, { engine, modelStr, onTooLong: () => { tooLong++; } });
      };
      expect(await run()).toBeNull();
      const paid = seen.calls;
      expect(seen.requests.map((r) => r.split('\n').length - 4)).toEqual([20, 10, 5, 3, 2, 1]);
      for (let i = 0; i < 2; i++) expect(await run()).toBeNull();
      expect({ calls: seen.calls, tooLong }).toEqual({ calls: paid, tooLong: 3 });
      await run(lines, 'claude-opus-5-6');
      expect(seen.calls).toBe(2 * paid);
    }, 60_000);
  });
}
