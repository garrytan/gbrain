/**
 * The image branch of `query`: `query` with an image runs image-vector search and returned each hit's chunk text as stored,
 * so a citation bullet of a page the remote reader cannot see (a caption or OCR line that cites a private meeting)
 * reached that reader verbatim. The text branches filter hits through withoutHiddenCitationHits; the image branch now
 * does too. A trusted local caller still sees the stored text (positive control), and a page that cites only public
 * pages is unchanged for the remote reader.
 *
 * Serial: mock.module replaces the image embedding gateway, as test/query-image-flag.serial.test.ts does.
 */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

const HIDDEN = 'meetings/image-private-huddle';
const SECRET = 'zqimagehiddenbullet';
const PUBLIC_LINE = 'zqimagepubliccaption';
let engine: PGLiteEngine;

function vec(seed: number): Float32Array {
  const out = new Float32Array(1024);
  for (let i = 0; i < 1024; i++) out[i] = (i + seed) / 1024;
  return out;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage(HIDDEN, { type: 'meeting', title: 'Private huddle', compiled_truth: 'Private.', timeline: '',
    frontmatter: { visibility: 'private' } });
  await engine.putPage('photos/whiteboard', { type: 'image', page_kind: 'image', title: 'whiteboard', compiled_truth: '', timeline: '' });
  await installFixtureChunks(engine, 'photos/whiteboard', [{ chunk_index: 0, chunk_source: 'image_asset', modality: 'image', embedding_image: vec(500),
    chunk_text: `${PUBLIC_LINE} whiteboard photo\n- **2025-06-18** | ${HIDDEN} — ${SECRET}` }]);
  await engine.putPage('photos/public', { type: 'image', page_kind: 'image', title: 'public', compiled_truth: '', timeline: '' });
  await installFixtureChunks(engine, 'photos/public', [{ chunk_index: 0, chunk_source: 'image_asset', modality: 'image', embedding_image: vec(510),
    chunk_text: `${PUBLIC_LINE} second photo\n- **2025-06-19** | photos/whiteboard — public citation` }]);
  mock.module('../src/core/ai/gateway.ts', () => ({ embedMultimodal: async () => [vec(500)] }));
});

afterAll(async () => { await engine.disconnect(); });

async function imageQuery(remote: boolean): Promise<Array<{ slug: string; chunk_text: string }>> {
  const ctx = { engine, config: null, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote, sourceId: 'default',
    emitResponseMeta: () => {} } as unknown as OperationContext;
  return await operations.find(o => o.name === 'query')!.handler(ctx, { image: Buffer.from('fake image').toString('base64'), image_mime: 'image/png', limit: 5 }) as Array<{ slug: string; chunk_text: string }>;
}

test('an image query never returns a citation bullet of a page the remote reader cannot see', async () => {
  const local = await imageQuery(false);
  const remote = await imageQuery(true);
  const view = (rows: Array<{ slug: string; chunk_text: string }>, slug: string) => {
    const text = JSON.stringify(rows.filter(r => r.slug === slug).map(r => r.chunk_text));
    return { found: text !== '[]', secret: text.includes(SECRET), caption: text.includes(PUBLIC_LINE), citation: text.includes('public citation') };
  };
  expect({
    local: view(local, 'photos/whiteboard'),
    remote: view(remote, 'photos/whiteboard'),
    remotePublic: view(remote, 'photos/public'),
  }).toEqual({
    local: { found: true, secret: true, caption: true, citation: false },
    remote: { found: true, secret: false, caption: true, citation: false },
    remotePublic: { found: true, secret: false, caption: true, citation: true },
  });
});
