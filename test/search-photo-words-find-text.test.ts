/**
 * "Photo from <person>, <date>" is a page's title as often as it asks for a
 * picture. On a brain with image embeddings the words, title and text searches
 * must run for it as for any other question, with the pictures beside them.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { hybridSearch, type HybridSearchOpts } from '../src/core/search/hybrid.ts';
import { forgetImageVectorPresence } from '../src/core/search/image-vector-presence.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { newSource } from './helpers/pinned-questions-fixture.ts';

let engine: PGLiteEngine;
let sourceId: string;
let textEmbedFails = false;
const origFetch = globalThis.fetch;
const WORDS = ['photo', 'image', 'picture', 'screenshot'];

/** Bag of words: texts that share words are near each other. */
function embed(text: string): Float32Array {
  const v = new Float32Array(1024);
  v[0] = 0.5;
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 7;
    for (const c of word.replace(/s$/, '')) h = (h * 131 + c.charCodeAt(0)) >>> 0;
    for (let k = 0; k < 8; k++) { h = (h * 1664525 + 1013904223) >>> 0; v[h % 1024]! += 1; }
  }
  const norm = Math.hypot(...v);
  return v.map(x => x / norm);
}

async function addPage(slug: string, type: string, title: string, body: string) {
  await engine.putPage(slug, { type, title, compiled_truth: body, timeline: '' }, { sourceId });
  await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth', embedding: embed(`${title} ${body}`), model: 'voyage:voyage-4' }], { sourceId });
}

/** An imported picture: its page has a file name, and only the image vector knows what it shows. */
async function addPicture(n: number, shows: string) {
  const slug = `media/img-${n}`;
  await addPage(slug, 'image', `IMG_${n}`, `IMG_${n}.jpg`);
  await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality, embedding_image)
    SELECT id, 1, $3, 'image_asset', 'image', $4::vector FROM pages WHERE source_id = $1 AND slug = $2`, [sourceId, slug, `IMG_${n}`, `[${Array.from(embed(shows)).join(',')}]`]);
}

beforeAll(async () => {
  configureGateway({ embedding_model: 'voyage:voyage-4', embedding_dimensions: 1024, embedding_multimodal_model: 'voyage:voyage-multimodal-3', env: { VOYAGE_API_KEY: 'voyage-test-key' } });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  sourceId = await newSource(engine);
  const shows = ['dog at the harbor', 'dog at the beach', 'sailboat at the beach', 'campfire in the desert', 'castle garden', 'snowy mountain', 'old bridge', 'market stall', 'stadium lights', 'museum hall', 'wedding table', 'whiteboard sketch'];
  for (let i = 0; i < shows.length; i++) await addPicture(i, shows[i]!);
  for (const word of WORDS) await addPage(`files/${word}-ann`, 'imessage-file', `${word} from Ann Example, 2025-06-10`, 'Received in the group chat.');
  await addPage('files/party', 'imessage-file', 'IMG 4411', 'A photo from the birthday in June: cake, candles and the whole family.');
  await addPage('notes/dog-budget', 'note', 'Dog budget', 'Food and vet costs for the dog.');
  await addPage('notes/sailing-club', 'note', 'Sailing club', 'The sailboat needs a new sail before the season.');
  forgetImageVectorPresence(engine);
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const multimodal = String(url instanceof Request ? url.url : url).includes('multimodalembeddings');
    if (textEmbedFails && !multimodal) return new Response('{}', { status: 400 });
    const body = JSON.parse(String(init?.body)) as { input?: string | string[]; inputs?: Array<{ content: Array<{ text?: string }> }> };
    const texts = body.inputs ? body.inputs.map(i => i.content.map(c => c.text ?? '').join(' ')) : [body.input ?? ''].flat();
    return new Response(JSON.stringify({ data: texts.map((t, index) => ({ embedding: Array.from(embed(t)), index })), usage: { total_tokens: 1 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}, 120_000);

afterAll(async () => {
  globalThis.fetch = origFetch;
  resetGateway();
  await engine?.disconnect();
}, 60_000);

const search = (q: string, opts: Partial<HybridSearchOpts> = {}) => hybridSearch(engine, q, { sourceId, limit: 10, ...opts });
const pictures = (rows: Array<{ slug: string }>) => rows.filter(r => r.slug.startsWith('media/')).map(r => r.slug);

describe('a question with a word for a picture, on a brain that holds pictures', () => {
  for (const op of ['search', 'query']) for (const word of WORDS) {
    test(`${op}: "${word} from <person>, <date>" finds the page with that title first, with and without types`, async () => {
      for (const types of [undefined, ['imessage-file']]) {
        const out = await operationsByName[op]!.handler(
          { engine, config: { engine: 'pglite' } as never, remote: false, sourceId, dryRun: false, logger: { info() {}, warn() {}, error() {} } },
          { query: `${word} from Ann Example, 2025-06-10`, limit: 10, ...(types ? { types } : {}) },
        ) as Array<{ slug: string }>;
        expect(out[0]?.slug).toBe(`files/${word}-ann`);
        if (!types) expect(pictures(out).length).toBeGreaterThan(0);
      }
    });
  }

  test('a page whose text fits is found when its title does not', async () => {
    const rows = await search('photo from the birthday in June');
    expect(rows[0]?.slug).toBe('files/party');
    expect(pictures(rows).length).toBeGreaterThan(0);
  });

  test('the right picture leads when no page holds the words, and pictures keep at least every other place', async () => {
    const rows = await search('photos of a dog at the beach', { limit: 6 });
    expect(rows[0]?.slug).toBe('media/img-1');
    expect(pictures(rows).length).toBeGreaterThanOrEqual(3);
  });

  test('a reranker that reads only text does not sink the pictures', async () => {
    const rows = await search('photos of a dog at the beach', { limit: 6, reranker: {
      enabled: true, topNIn: 30, topNOut: null,
      rerankerFn: async ({ documents }: { documents: string[] }) => documents.map((d, index) => ({ index, relevanceScore: d.includes('IMG_') ? 0.01 : 0.9 - index / 100 })),
    } as never });
    expect(rows[0]?.slug).toBe('media/img-1');
    expect(pictures(rows).length).toBeGreaterThanOrEqual(3);
  });

  test('a failed text embedding does not take the pictures away', async () => {
    textEmbedFails = true;
    try {
      expect(pictures(await search('photos of a dog at the beach'))[0]).toBe('media/img-1');
    } finally { textEmbedFails = false; }
  });

  test('crossModal: image still answers with pictures only', async () => {
    const rows = await search('photo from Ann Example, 2025-06-10', { crossModal: 'image' });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(r => r.modality === 'image')).toBe(true);
  });
});
