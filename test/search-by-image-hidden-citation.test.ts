/**
 * carbon 3: `search_by_image` is open to remote MCP callers (image_data / image_url) and returned each hit's chunk text as
 * stored, with no trust labels, so a citation bullet of a page the remote reader cannot see (a caption or OCR line that
 * cites a private meeting) reached that reader verbatim. `query { image }` already filters its hits through
 * withoutHiddenCitationHits and stamps page trust; this op now does the same. A trusted local caller still sees the stored
 * text (positive control), and a page that cites only public pages is unchanged for the remote reader.
 *
 * Keyless: the image embedding is a fake provider response through a stubbed fetch with placeholder keys (no network).
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { operationsByName } from '../src/core/operations.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';

const HIDDEN = 'meetings/image-private-huddle';
const SECRET = 'zqimageopsecretbullet';
const DETAIL = 'zqimageopdetailline';
const PUBLIC_LINE = 'zqimageoppubliccaption';
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0,
  31, 21, 196, 137, 0, 0, 0, 12, 73, 68, 65, 84, 8, 87, 99, 248, 207, 192, 0, 0, 0, 3, 0, 1,
  90, 12, 105, 240, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);
const origFetch = globalThis.fetch;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

beforeEach(async () => {
  await resetPgliteState(engine);
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ data: [{ embedding: Array.from({ length: 1024 }, () => 0.1), index: 0 }], model: 'voyage-multimodal-3' }), { status: 200 })) as unknown as typeof fetch;
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536,
    embedding_multimodal_model: 'voyage:voyage-multimodal-3', env: { OPENAI_API_KEY: 'test', VOYAGE_API_KEY: 'test' } });
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Private huddle', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' } });
  const vec = new Float32Array(1024).fill(0.1);
  await engine.putPage('photos/whiteboard', { type: 'image', page_kind: 'image', title: 'whiteboard', compiled_truth: '', timeline: '' });
  await installFixtureChunks(engine, 'photos/whiteboard', [{ chunk_index: 0, chunk_source: 'image_asset', modality: 'image', embedding_image: vec,
    chunk_text: `${PUBLIC_LINE} whiteboard photo\n- **2025-06-18** | ${HIDDEN} — ${SECRET}\n  ${DETAIL} continuation` }]);
  await engine.putPage('photos/public', { type: 'image', page_kind: 'image', title: 'public', compiled_truth: '', timeline: '' });
  await installFixtureChunks(engine, 'photos/public', [{ chunk_index: 0, chunk_source: 'image_asset', modality: 'image', embedding_image: vec,
    chunk_text: `${PUBLIC_LINE} second photo\n- **2025-06-19** | photos/whiteboard — public citation` }]);
});
afterEach(() => { globalThis.fetch = origFetch; resetGateway(); });

type Row = { slug: string; chunk_text: string; trust_tier?: string };
const byImage = async (ctx: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  await operationsByName.search_by_image!.handler({ engine, ...ctx } as never, { image_data: PNG_BYTES.toString('base64'), limit: 5, ...extra }) as Row[];

test('search_by_image never returns a citation bullet of a page the remote reader cannot see', async () => {
  const local = await byImage({ remote: false });
  const remote = await byImage({ remote: true, auth: { token: 't', clientId: 'image-reader', scopes: ['read'] } });
  const unset = await byImage({ auth: { token: 't', clientId: 'image-reader-2', scopes: ['read'] } });
  const view = (rows: Row[], slug: string) => {
    const text = JSON.stringify(rows.filter(r => r.slug === slug).map(r => r.chunk_text));
    return { found: text !== '[]', secret: text.includes(SECRET), detail: text.includes(DETAIL), caption: text.includes(PUBLIC_LINE), citation: text.includes('public citation') };
  };
  expect({
    local: view(local, 'photos/whiteboard'),
    remote: view(remote, 'photos/whiteboard'),
    unsetFlag: view(unset, 'photos/whiteboard'),
    remotePublic: view(remote, 'photos/public'),
  }).toEqual({
    local: { found: true, secret: true, detail: true, caption: true, citation: false },
    remote: { found: true, secret: false, detail: false, caption: true, citation: false },
    unsetFlag: { found: true, secret: false, detail: false, caption: true, citation: false },
    remotePublic: { found: true, secret: false, detail: false, caption: true, citation: true },
  });
});

test('search_by_image labels a remote reader\'s hits with their page trust and leaves the local caller\'s rows as they were', async () => {
  const remote = await byImage({ remote: true, auth: { token: 't', clientId: 'image-reader', scopes: ['read'] } });
  const local = await byImage({ remote: false });
  expect({ remote: remote.map(r => typeof r.trust_tier), local: local.map(r => typeof r.trust_tier) })
    .toEqual({ remote: remote.map(() => 'string'), local: local.map(() => 'undefined') });
  expect(remote.length).toBeGreaterThan(0);
});
