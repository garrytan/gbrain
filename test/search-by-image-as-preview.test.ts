/**
 * `search_by_image` filters a remote reader's hits through withoutHiddenCitationHits and stamps page trust, but it
 * decided on the caller's `remote` flag (`if (ctx.remote === false) return results`, image.ts:176). A local
 * `--as <member>` preview runs with that flag false, so it got each hit's chunk text as stored, a citation bullet of a
 * page the member cannot read included, and no trust labels (Carbon MUST 3). Under --as the hits now come back as the
 * remote member's key gets them. Controls: the remote reader already gets neither; the trusted local caller still reads
 * the stored text with no labels; the public caption reaches every reader.
 *
 * Keyless: the image embedding is a fake provider response through a stubbed fetch with placeholder keys (no network).
 * PGLite only, as search-by-image-hidden-citation.test.ts is (its fixture writes image vectors through the PGLite helper).
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { operationsByName } from '../src/core/operations.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { addMember } from '../src/core/access/members.ts';
import { openAsPreview } from '../src/cli/as-preview.ts';

const FIXTURE_OWNER = 'owner-example';
const MEMBER = 'bob-example';
const HIDDEN = 'meetings/image-as-private-huddle';
const SECRET = 'zqimageassecretbullet';
const DETAIL = 'zqimageasdetailline';
const PUBLIC_LINE = 'zqimageaspubliccaption';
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
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Private huddle', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private', readable_by: [FIXTURE_OWNER] } });
  await addMember(engine, FIXTURE_OWNER);
  await engine.setConfig('access.owner_member', FIXTURE_OWNER);
  await addMember(engine, MEMBER);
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
const params = { image_data: PNG_BYTES.toString('base64'), limit: 5 };
const byImage = async (ctx: Record<string, unknown>) => await operationsByName.search_by_image!.handler({ engine, ...ctx } as never, { ...params }) as Row[];
/** The operator's local `--as <member>` preview of search_by_image, composed as src/cli/main.ts composes it. */
async function asImage(): Promise<Row[]> {
  const preview = await openAsPreview(engine, MEMBER, 'search_by_image', true);
  return await preview.run(() => byImage(preview.context({ remote: false, sourceId: 'default' }) as Record<string, unknown>));
}
const view = (rows: Row[]) => {
  const mine = rows.filter(r => r.slug === 'photos/whiteboard');
  const text = JSON.stringify(mine.map(r => r.chunk_text));
  return { found: mine.length > 0, secret: text.includes(SECRET), caption: text.includes(PUBLIC_LINE), labelled: rows.length > 0 && rows.every(r => typeof r.trust_tier === 'string') };
};

test('search_by_image: a --as preview gets no hidden citation bullet and labelled hits, as a remote member does', async () => {
  const seen = { remote: view(await byImage({ remote: true, auth: { token: 't', clientId: 'image-as-reader', scopes: ['read'] } })), as: view(await asImage()),
    local: view(await byImage({ remote: false })) };
  const fenced = { found: true, secret: false, caption: true, labelled: true };
  expect(seen).toEqual({ remote: fenced, as: fenced, local: { found: true, secret: true, caption: true, labelled: false } });
});
