/**
 * An image imported without its visual vector or OCR text is retried.
 *
 * The image hash-skip used to key on the byte hash alone, so an image first
 * imported under --no-embed, an OCR budget skip, or an OCR provider error kept
 * filename-only text and no visual vector until its bytes changed. The skip
 * now also requires the index to be complete for what this run would build,
 * and the page records its repo-relative source_path on every path.
 *
 * PGLite in-memory; the Voyage provider is a fetch stub ($0).
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importImageFile } from '../src/core/import-file.ts';
import { embedStaleImages } from '../src/core/embed-stale-images.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

let engine: PGLiteEngine;
let embedCalls = 0;
const origFetch = globalThis.fetch;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

beforeEach(() => {
  globalThis.fetch = (async () => {
    embedCalls++;
    return new Response(JSON.stringify({
      data: [{ embedding: Array.from({ length: 1024 }, () => 0.1), index: 0 }], model: 'voyage-multimodal-3',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = origFetch;
  resetGateway();
});

afterAll(async () => {
  if (engine) await engine.disconnect();
}, 60_000);

const configureVoyage = () => configureGateway({
  embedding_model: 'voyage:voyage-multimodal-3',
  embedding_multimodal_model: 'voyage:voyage-multimodal-3',
  embedding_dimensions: 1024,
  env: { VOYAGE_API_KEY: 'test-key' },
});

const imageRow = (slug: string) => engine.executeRaw<{ source_path: string | null; has_vec: boolean }>(
  `SELECT p.source_path, c.embedding_image IS NOT NULL AS has_vec
     FROM pages p JOIN content_chunks c ON c.page_id = p.id WHERE p.slug = $1`, [slug]);

describe('image index retry', () => {
  test('empty image bytes fail even without embedding or when a prepared import has a nonempty file on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-empty-'));
    try {
      const file = join(dir, 'empty.jpg');
      writeFileSync(file, Buffer.alloc(0));
      expect(await importImageFile(engine, file, 'empty.jpg', { noEmbed: true }))
        .toMatchObject({ status: 'error', chunks: 0, error: expect.stringContaining('empty image') });
      expect(await engine.getPage('empty.jpg')).toBeNull();
      writeFileSync(file, PNG);
      expect(await importImageFile(engine, file, 'frozen.png', {
        noEmbed: true, bytes: Buffer.alloc(0), prepare: async () => { throw new Error('must not prepare empty bytes'); },
      })).toMatchObject({ status: 'error', chunks: 0, error: expect.stringContaining('empty image') });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a stale sweep keeps empty and provider-rejected pages intact and embeds the next healthy image', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-sweep-'));
    const sourceId = 'image-retry';
    const rejected = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg==', 'base64');
    const sent: string[] = [];
    const success = globalThis.fetch;
    configureVoyage();
    globalThis.fetch = (async (url, init) => {
      const data = JSON.parse(String(init?.body)).inputs[0].content[0].image_base64;
      sent.push(data);
      if (data === `data:image/png;base64,${rejected.toString('base64')}`) return new Response('Invalid image', { status: 400 });
      return success(url, init);
    }) as typeof fetch;
    try {
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, dir]);
      for (const [slug, bytes] of [['empty.jpeg', Buffer.alloc(0)], ['rejected.png', rejected], ['healthy.png', PNG]] as const) {
        writeFileSync(join(dir, slug), bytes);
        await engine.putPage(slug, {
          type: 'image', page_kind: 'image', title: 'Saved title', compiled_truth: 'Saved caption', timeline: 'Saved event',
          frontmatter: { label: 'saved' }, source_path: slug, content_hash: createHash('sha256').update(bytes).digest('hex'),
        }, { sourceId });
      }
      const originals = () => Promise.all(['empty.jpeg', 'rejected.png'].map(slug => engine.getPage(slug, { sourceId })));
      const before = await originals();
      const sweep = await embedStaleImages(engine, { sourceId, dryRun: false });
      expect(sent).toEqual([rejected, PNG].map(bytes => `data:image/png;base64,${bytes.toString('base64')}`));
      expect(sweep).toMatchObject({ candidates: 3, failures: 2, rebuilt: 1 });
      expect(sweep.failure_samples[0]).toContain('empty image');
      expect(sweep.failure_samples[1]).toContain('400: Invalid image');
      expect(await originals()).toEqual(before);
      expect((await imageRow('healthy.png'))[0].has_vec).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);

  test('an image first imported without a visual vector gets one on the next import, then skips', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-retry-'));
    mkdirSync(join(dir, 'photos'));
    writeFileSync(join(dir, 'photos/whiteboard.png'), PNG);
    const file = join(dir, 'photos/whiteboard.png');

    const first = await importImageFile(engine, file, 'photos/whiteboard.png', { noEmbed: true });
    expect(first.status).toBe('imported');
    expect((await imageRow('photos/whiteboard.png'))[0]).toEqual({ source_path: 'photos/whiteboard.png', has_vec: false });

    configureVoyage();
    embedCalls = 0;
    const second = await importImageFile(engine, file, 'photos/whiteboard.png', {});
    expect(second.status).toBe('imported');
    expect(embedCalls).toBe(1);
    expect((await imageRow('photos/whiteboard.png'))[0].has_vec).toBe(true);

    const third = await importImageFile(engine, file, 'photos/whiteboard.png', {});
    expect(third.status).toBe('skipped');
    expect(embedCalls).toBe(1);
  });

  test('a --no-embed re-import of an unchanged image still skips', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-noembed-'));
    writeFileSync(join(dir, 'chart.png'), PNG);
    await importImageFile(engine, join(dir, 'chart.png'), 'chart.png', { noEmbed: true });
    const again = await importImageFile(engine, join(dir, 'chart.png'), 'chart.png', { noEmbed: true });
    expect(again.status).toBe('skipped');
  });
});
