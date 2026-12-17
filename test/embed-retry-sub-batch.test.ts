/**
 * embedBatch sends a page's chunks 100 at a time, and the rate-limit ladder used to wrap the whole call: one 503 on a
 * later request re-sent, and re-bought, every request the provider had already answered. Real gateway, real SDK, a
 * loopback server as the provider.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { _setRateLimitFloorsForTests, embedBatchWithBackoff, MAX_RATE_LIMIT_RETRIES } from '../src/core/embed-retry.ts';

const DIMS = 1536;
let sent: Array<{ inputs: number; status: number }> = [];
let statusFor: (request: number) => number = () => 200;
let server: ReturnType<typeof Bun.serve>;

const texts = Array.from({ length: 250 }, (_, i) => `synthetic chunk #${i + 1}`);
function vector(text: string): number[] {
  const out = new Array<number>(DIMS).fill(0);
  out[0] = Number(/#(\d+)/.exec(text)![1]);
  out[1] = 1;
  return out;
}
const billed = () => sent.filter(r => r.status === 200).reduce((n, r) => n + r.inputs, 0);

beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const { input } = await req.json() as { input: string[] };
    const status = statusFor(sent.length + 1);
    sent.push({ inputs: input.length, status });
    if (status !== 200) return Response.json({ error: { message: `synthetic ${status}` } }, { status, headers: { 'retry-after': '0' } });
    return Response.json({ object: 'list', model: 'synthetic', data: input.map((text, index) => ({ object: 'embedding', index, embedding: vector(text) })), usage: { prompt_tokens: input.length, total_tokens: input.length } });
  } });
});
afterAll(() => { server.stop(true); });
beforeEach(() => {
  sent = [];
  statusFor = () => 200;
  _setRateLimitFloorsForTests([1]);
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS,
    env: { OPENAI_API_KEY: ['test', 'value'].join('-'), OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` } });
});
afterEach(() => { _setRateLimitFloorsForTests(null); resetGateway(); });

describe('embedBatchWithBackoff over several provider requests', () => {
  test('no fault: one request per 100 texts', async () => {
    expect((await embedBatchWithBackoff(texts)).map(v => Math.round(v[0]!))).toEqual(texts.map((_, i) => i + 1));
    expect(sent.map(r => r.inputs)).toEqual([100, 100, 50]);
  });

  test('a 503 on the second request re-sends only the second', async () => {
    statusFor = request => request === 2 ? 503 : 200;
    expect((await embedBatchWithBackoff(texts)).map(v => Math.round(v[0]!))).toEqual(texts.map((_, i) => i + 1));
    expect(sent).toEqual([{ inputs: 100, status: 200 }, { inputs: 100, status: 503 }, { inputs: 100, status: 200 }, { inputs: 50, status: 200 }]);
    expect(billed()).toBe(250);
  }, 20_000);

  test('two 429s on the last request re-send only the last', async () => {
    statusFor = request => request === 3 || request === 4 ? 429 : 200;
    expect(await embedBatchWithBackoff(texts)).toHaveLength(250);
    expect(sent).toEqual([{ inputs: 100, status: 200 }, { inputs: 100, status: 200 }, { inputs: 50, status: 429 }, { inputs: 50, status: 429 }, { inputs: 50, status: 200 }]);
    expect(billed()).toBe(250);
  }, 20_000);

  test('a request that never recovers fails after its own attempts, with the earlier request sent once', async () => {
    statusFor = request => request === 1 ? 200 : 503;
    await expect(embedBatchWithBackoff(texts)).rejects.toThrow('synthetic 503');
    expect(sent.filter(r => r.status === 200)).toEqual([{ inputs: 100, status: 200 }]);
    expect(sent.filter(r => r.status === 503)).toHaveLength(MAX_RATE_LIMIT_RETRIES + 1);
  }, 30_000);

  test('a refusal that is not retriable is not retried', async () => {
    statusFor = request => request === 2 ? 400 : 200;
    await expect(embedBatchWithBackoff(texts)).rejects.toThrow('synthetic 400');
    expect(sent).toEqual([{ inputs: 100, status: 200 }, { inputs: 100, status: 400 }]);
  });

  test('an already aborted caller sends nothing', async () => {
    await expect(embedBatchWithBackoff(texts, { abortSignal: AbortSignal.abort() })).rejects.toThrow('embed budget aborted');
    expect(sent).toEqual([]);
  });
});
