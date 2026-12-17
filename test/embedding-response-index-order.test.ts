/**
 * An OpenAI-shaped embedding response names the input of each vector with `data[].index`. The AI SDK reads `data` in
 * array order, so a provider or proxy that answered a batch out of order had every vector stored under another chunk's
 * text, with no error. Real gateway, real SDK, a loopback server as the provider.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { configureGateway, embed, embedMultimodal, resetGateway } from '../src/core/ai/gateway.ts';

const DIMS = 1536;
type Shape = (rows: Array<{ index?: number; embedding: number[] }>) => Array<{ index?: number; embedding: number[] }>;
let shape: Shape = rows => rows;
let server: ReturnType<typeof Bun.serve>;

/** The first coordinate carries the input's own number, so a vector identifies its text. */
function vectorFor(text: string, dims: number): number[] {
  const vector = new Array<number>(dims).fill(0);
  vector[0] = Number(/#(\d+)/.exec(text)![1]);
  vector[1] = 1;
  return vector;
}
const texts = Array.from({ length: 7 }, (_, i) => `synthetic chunk #${i + 1}`);
const owners = (vectors: Float32Array[]) => vectors.map(v => Math.round(v[0]!));
const inOrder = texts.map((_, i) => i + 1);

beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const body = await req.json() as { input?: string[]; inputs?: Array<{ content: Array<{ text: string }> }> };
    const inputs = body.input ?? body.inputs!.map(input => input.content[0]!.text);
    const dims = body.inputs ? 1024 : DIMS;
    const data = shape(inputs.map((text, index) => ({ index, embedding: vectorFor(text, dims) })));
    return Response.json({ object: 'list', model: 'synthetic', data: data.map(row => ({ object: 'embedding', ...row })), usage: { prompt_tokens: 7, total_tokens: 7 } });
  } });
});
afterAll(() => { server.stop(true); });
afterEach(() => { shape = rows => rows; resetGateway(); });

const url = () => `http://127.0.0.1:${server.port}/v1`;
const key = ['test', 'value'].join('-');
const providers: Array<[string, () => Promise<Float32Array[]>]> = [
  ['openai', () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: key, OPENAI_BASE_URL: url() } });
    return embed(texts);
  }],
  ['an openai-compatible endpoint', () => {
    configureGateway({ embedding_model: 'litellm:synthetic-embedding', embedding_dimensions: DIMS, base_urls: { litellm: url() }, env: { LITELLM_API_KEY: key } });
    return embed(texts);
  }],
  ['voyage multimodal', () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, embedding_multimodal_model: 'voyage:voyage-multimodal-3', base_urls: { voyage: url() }, env: { OPENAI_API_KEY: key, VOYAGE_API_KEY: key } });
    return embedMultimodal(texts.map(text => ({ kind: 'text' as const, text })));
  }],
];

const shapes: Array<[string, Shape]> = [
  ['in input order', rows => rows],
  ['reversed', rows => [...rows].reverse()],
  ['rotated by three', rows => [...rows.slice(3), ...rows.slice(0, 3)]],
  ['two rows swapped', rows => { const out = [...rows]; [out[2], out[5]] = [out[5]!, out[2]!]; return out; }],
  ['in order without index', rows => rows.map(({ embedding }) => ({ embedding }))],
  ['in order with index 0 on every row', rows => rows.map(row => ({ ...row, index: 0 }))],
];

for (const [provider, run] of providers) {
  describe(provider, () => {
    for (const [label, answer] of shapes) {
      test(`a batch answered ${label} gives each text its own vector`, async () => {
        shape = answer;
        expect(owners(await run())).toEqual(inOrder);
      });
    }
  });
}
