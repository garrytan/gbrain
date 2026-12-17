/**
 * A provider or proxy that answers with vectors of another width fails every request the same way, after billing it.
 * The bulk embed paths used to buy each page's chunks twice (the batch, then once per chunk) and then carry on through
 * every remaining page, with nothing stored. PGLite, the real gateway and SDK, a loopback server as the provider.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { runEmbedCore } from '../src/commands/embed.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { embedStaleForSource } from '../src/core/embed-stale.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { ChunkInput } from '../src/core/types.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
const PAGES = 6, CHUNKS = 4;
let width = DIMS;
let sent: number[] = [];
let server: ReturnType<typeof Bun.serve>;
let engine: PGLiteEngine;

const configure = () => configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS,
  env: { OPENAI_API_KEY: ['test', 'value'].join('-'), OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/v1` } });
const billed = () => sent.reduce((n, inputs) => n + inputs, 0);
const embedded = async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM content_chunks WHERE embedding IS NOT NULL'))[0]!.n);
const oneWorker = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_EMBED_CONCURRENCY: '1' }, run);
const quietly = async <T>(run: () => Promise<T>): Promise<{ value: T; said: string }> => {
  let said = '';
  const note = (...args: unknown[]) => { said += `${args.join(' ')}\n`; };
  const spies = [spyOn(console, 'log').mockImplementation(note), spyOn(console, 'error').mockImplementation(note),
    spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { said += String(chunk); return true; }) as never)];
  try { return { value: await run(), said }; } finally { for (const spy of spies) spy.mockRestore(); }
};

beforeAll(async () => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const { input } = await req.json() as { input: string[] };
    sent.push(input.length);
    const embedding = new Array<number>(width).fill(0);
    embedding[0] = 1;
    return Response.json({ object: 'list', model: 'synthetic', data: input.map((_, index) => ({ object: 'embedding', index, embedding })), usage: { prompt_tokens: input.length, total_tokens: input.length } });
  } });
  configure();
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => {
  server?.stop(true);
  await engine?.disconnect();
});
beforeEach(async () => {
  configure();
  await resetPgliteState(engine);
  for (let p = 0; p < PAGES; p++) {
    const slug = `notes/synthetic-${p}`;
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `# ${slug}\n\nseeded` });
    const chunks: ChunkInput[] = Array.from({ length: CHUNKS }, (_, i) => ({ chunk_index: i, chunk_text: `chunk ${i} of ${slug}`, chunk_source: 'compiled_truth', token_count: 4 }));
    await installFixtureChunks(engine, slug, chunks);
  }
  sent = [];
  width = 768;
});
afterEach(() => { resetGateway(); });

describe('a provider answering with 768-wide vectors against a 1536-wide brain', () => {
  test('embed --stale sends one page, once, and says why it stopped', async () => {
    const { value, said } = await quietly(() => oneWorker(() => runEmbedCore(engine, { stale: true })));
    expect(sent).toEqual([CHUNKS]);
    expect(value.failures).toBe(CHUNKS);
    expect(said).toContain('returned 768 but schema expects 1536');
    expect(said).toContain('no more pages are sent in this run');
    expect(await embedded()).toBe(0);
  }, 60_000);

  test('embed --all sends one page, once', async () => {
    const { said } = await quietly(() => oneWorker(() => runEmbedCore(engine, { all: true })));
    expect(sent).toEqual([CHUNKS]);
    expect(said).toContain('no more pages are sent in this run');
  }, 60_000);

  test('the backfill loop sends one page, once, and reports the run incomplete', async () => {
    const { value } = await quietly(() => embedStaleForSource(engine, 'default', { concurrency: 1 }));
    expect(sent).toEqual([CHUNKS]);
    expect(value).toMatchObject({ embedded: 0, failures: CHUNKS, complete: false });
  }, 60_000);

  test('with several workers, no worker starts a second page', async () => {
    await quietly(() => embedStaleForSource(engine, 'default', { concurrency: 3 }));
    expect(billed()).toBeLessThanOrEqual(3 * CHUNKS);
  }, 60_000);

  test('once the provider answers at the right width, the next run embeds everything', async () => {
    await quietly(() => oneWorker(() => runEmbedCore(engine, { stale: true })));
    width = DIMS;
    sent = [];
    configure();
    const { value } = await quietly(() => oneWorker(() => runEmbedCore(engine, { stale: true })));
    expect(value.failures).toBe(0);
    expect(await embedded()).toBe(PAGES * CHUNKS);
    expect(billed()).toBe(PAGES * CHUNKS);
  }, 60_000);
});
