/**
 * JSON cannot carry NaN, so a provider vector with one arrives as `null` (or a bare `NaN`, or `1e999`). The SDK rejects
 * the whole response, which discarded every other paid vector of the request on every run: a page with one such chunk
 * was never indexed and was bought again each time. Real gateway, real SDK, a loopback server as the provider.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { isEmbeddingZeroNormError } from '../src/core/ai/embedding-guard.ts';
import { configureGateway, embed, resetGateway } from '../src/core/ai/gateway.ts';
import { embedBatchKeepingUsable } from '../src/core/embed-retry.ts';

const DIMS = 1536;
const texts = Array.from({ length: 5 }, (_, i) => `synthetic chunk #${i + 1}`);
let body: (inputs: string[]) => string;
let requests = 0;
let server: ReturnType<typeof Bun.serve>;

function vector(text: string): number[] {
  const out = new Array<number>(DIMS).fill(0);
  out[0] = Number(/#(\d+)/.exec(text)![1]);
  out[1] = 1;
  return out;
}
const answer = (inputs: string[], spoil: (rows: unknown[][]) => void = () => {}) => {
  const rows: unknown[][] = inputs.map(vector);
  spoil(rows);
  return JSON.stringify({ object: 'list', model: 'synthetic', data: rows.map((embedding, index) => ({ object: 'embedding', index, embedding })), usage: { prompt_tokens: 5, total_tokens: 5 } });
};
const withToken = (token: string) => (inputs: string[]) => answer(inputs, rows => { rows[2]![3] = '@@'; }).replace('"@@"', token);

beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    requests++;
    const { input } = await req.json() as { input: string[] };
    return new Response(body(input), { headers: { 'content-type': 'application/json' } });
  } });
});
afterAll(() => { server.stop(true); });
afterEach(() => { requests = 0; resetGateway(); });

const key = ['test', 'value'].join('-');
const url = () => `http://127.0.0.1:${server.port}/v1`;
const providers: Array<[string, () => void]> = [
  ['openai', () => configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: key, OPENAI_BASE_URL: url() } })],
  ['an openai-compatible endpoint', () => configureGateway({ embedding_model: 'litellm:synthetic-embedding', embedding_dimensions: DIMS, base_urls: { litellm: url() }, env: { LITELLM_API_KEY: key } })],
];
const failure = () => embed(texts).then(() => null, (error: unknown) => error);

for (const [provider, configure] of providers) {
  describe(provider, () => {
    for (const [label, token] of [['null', 'null'], ['a bare NaN', 'NaN'], ['a bare -Infinity', '-Infinity'], ['1e999', '1e999']] as const) {
      test(`one coordinate sent as ${label} refuses that input and keeps the other four vectors`, async () => {
        configure();
        body = withToken(token);
        const error = await failure();
        if (!isEmbeddingZeroNormError(error)) throw error;
        expect(error.failures).toEqual([{ index: 2, reason: 'non_finite' }]);
        expect(error.vectors.map(v => v && Math.round(v[0]!))).toEqual([1, 2, null, 4, 5]);
        expect(requests).toBe(1);
      });
    }

    test('the bulk path receives the four usable vectors from one request', async () => {
      configure();
      body = withToken('null');
      const { vectors, refused } = await embedBatchKeepingUsable(texts);
      expect(vectors.map(v => v && Math.round(v[0]!))).toEqual([1, 2, null, 4, 5]);
      expect(refused?.message).toContain('non_finite');
      expect(requests).toBe(1);
    });

    test('a healthy batch is unchanged', async () => {
      configure();
      body = inputs => answer(inputs);
      expect((await embed(texts)).map(v => Math.round(v[0]!))).toEqual([1, 2, 3, 4, 5]);
    });

    for (const [label, broken] of [
      ['a vector that is not an array', (inputs: string[]) => answer(inputs).replace(/"embedding":\[[^\]]*\]/, '"embedding":"oops"')],
      ['a coordinate that is text', withToken('"wide"')],
      ['a body cut in half', (inputs: string[]) => answer(inputs).slice(0, 400)],
      ['a short batch with a null coordinate', (inputs: string[]) => withToken('null')(inputs).replace(/,\{"object":"embedding","index":4,"embedding":\[[^\]]*\]\}/, '')],
    ] as const) {
      test(`${label} still fails the whole request`, async () => {
        configure();
        body = broken;
        const error = await failure();
        expect(error).toBeInstanceOf(Error);
        expect(isEmbeddingZeroNormError(error)).toBe(false);
        expect(requests).toBe(1);
      });
    }
  });
}
