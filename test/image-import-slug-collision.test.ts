/**
 * importImageFile must not silently overwrite a different file's page.
 *
 * importFromContent and importCodeFile both call slugCollisionSkip, so a second
 * file whose derived slug is already owned by a live file is skipped (with a
 * warning naming both), never overwritten. importImageFile did not: a markdown
 * page at `<slug>.md`, or a case-only image sibling on a case-sensitive
 * filesystem, resolves to the same slug as an image, and the image import
 * replaced that page's body, type and source_path while still reporting
 * "imported", a silent loss of the other file's content.
 *
 * Runs against PGLite in-memory with real files on disk (the collision guard
 * probes the filesystem); no DATABASE_URL required. noEmbed keeps it free.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromFile, importImageFile } from '../src/core/import-file.ts';

// A minimal valid 1x1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

let engine: BrainEngine;
const roots: string[] = [];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

describe('importImageFile refuses a slug a different live file already owns', () => {
  test('a markdown page at <slug>.md is kept and the colliding image is skipped', async () => {
    const root = mkdtempSync(join(tmpdir(), 'img-collision-'));
    roots.push(root);
    mkdirSync(join(root, 'foo'), { recursive: true });
    writeFileSync(join(root, 'foo', 'bar.png.md'), '---\ntitle: My Note\ntype: note\n---\nImportant note body.\n');
    writeFileSync(join(root, 'foo', 'bar.png'), PNG);

    const md = await importFromFile(engine, join(root, 'foo', 'bar.png.md'), 'foo/bar.png.md', { noEmbed: true });
    expect(md.status).toBe('imported');
    const slug = md.slug;
    // The image path lowercased must land on the same slug for a real collision.
    expect(slug).toBe('foo/bar.png');

    const before = await engine.getPage(slug, { sourceId: 'default' });
    expect(before?.type).toBe('note');
    expect(before?.title).toBe('My Note');

    const img = await importImageFile(engine, join(root, 'foo', 'bar.png'), 'foo/bar.png', { noEmbed: true });
    expect(img.status).toBe('skipped');
    expect(img.skip_reason).toBe('slug_collision');

    // The markdown page is untouched: still a note with its body, not an image.
    const after = await engine.getPage(slug, { sourceId: 'default' });
    expect(after?.type).toBe('note');
    expect(after?.title).toBe('My Note');
    expect(after?.compiled_truth).toContain('Important note body.');
  });
});
