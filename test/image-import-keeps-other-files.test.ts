/**
 * gbrain#14947: an image whose path gives the page name of another live file (`shots/plan.png` beside `shots/plan.png.md`,
 * or `Shots/Plan.png` beside `shots/plan.png`) replaced that file's page and was reported as `imported`. Text and code
 * files are skipped there with `slug_collision`; an image is now too, before anything is paid for. The page's own image,
 * a changed one included, and an image whose page came from a file that is gone still import.
 * PGLite and Postgres, real files, no provider calls.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromFile, importImageFile } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const NOTE = '---\ntitle: Plan notes\ntype: note\n---\nWhat we decided about the plan.\n';

for (const backend of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const roots: string[] = [];
  const folder = (files: Record<string, string | Buffer>) => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-image-twin-'));
    roots.push(root);
    for (const [path, content] of Object.entries(files)) { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), content); }
    return root;
  };
  const page = async (sourceId: string, slug: string) => {
    const found = await engine.getPage(slug, { sourceId });
    return found && { type: found.type, body: found.compiled_truth.trim(), file: found.source_path };
  };
  const source = async (id: string) => { await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]); return { sourceId: id, noEmbed: true }; };

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close(); for (const root of roots) rmSync(root, { recursive: true, force: true }); });

  test(`[${backend}] a note named like the image keeps its page, and the skip names both files`, async () => {
    const opts = await source('twin-note');
    const root = folder({ 'shots/plan.png.md': NOTE, 'shots/plan.png': PNG });
    expect(await importFromFile(engine, join(root, 'shots/plan.png.md'), 'shots/plan.png.md', opts)).toMatchObject({ status: 'imported', slug: 'shots/plan.png' });
    const said: string[] = [];
    const stderr = spyOn(process.stderr, 'write').mockImplementation(((text: string) => { said.push(String(text)); return true; }) as never);
    try {
      expect(await importImageFile(engine, join(root, 'shots/plan.png'), 'shots/plan.png', opts)).toEqual({ slug: 'shots/plan.png', status: 'skipped', chunks: 0, skip_reason: 'slug_collision' });
    } finally { stderr.mockRestore(); }
    expect(said.join('')).toContain('shots/plan.png and shots/plan.png.md both map to shots/plan.png');
    expect(await page('twin-note', 'shots/plan.png')).toEqual({ type: 'note', body: 'What we decided about the plan.', file: 'shots/plan.png.md' });
  });

  test(`[${backend}] of two images whose names differ only in case, the first keeps its page`, async () => {
    const opts = await source('twin-case');
    const root = folder({ 'shots/plan.png': PNG });
    if (existsSync(join(root, 'Shots'))) return;
    mkdirSync(join(root, 'Shots'));
    writeFileSync(join(root, 'Shots/Plan.png'), Buffer.concat([PNG, Buffer.from('other picture')]));
    expect(await importImageFile(engine, join(root, 'shots/plan.png'), 'shots/plan.png', opts)).toMatchObject({ status: 'imported' });
    expect(await importImageFile(engine, join(root, 'Shots/Plan.png'), 'Shots/Plan.png', opts)).toMatchObject({ status: 'skipped', skip_reason: 'slug_collision' });
    expect(await page('twin-case', 'shots/plan.png')).toMatchObject({ type: 'image', file: 'shots/plan.png' });
  });

  test(`[${backend}] the page's own image still imports when it changed, and so does one whose page came from a file that is gone`, async () => {
    const opts = await source('own-image');
    const root = folder({ 'shots/plan.png': PNG, 'shots/old.png.md': NOTE, 'shots/old.png': PNG });
    const own = () => importImageFile(engine, join(root, 'shots/plan.png'), 'shots/plan.png', opts);
    expect(await own()).toMatchObject({ status: 'imported' });
    writeFileSync(join(root, 'shots/plan.png'), Buffer.concat([PNG, Buffer.from('edited')]));
    expect(await own()).toMatchObject({ status: 'imported' });
    expect(await importFromFile(engine, join(root, 'shots/old.png.md'), 'shots/old.png.md', opts)).toMatchObject({ status: 'imported' });
    rmSync(join(root, 'shots/old.png.md'));
    expect(await importImageFile(engine, join(root, 'shots/old.png'), 'shots/old.png', opts)).toMatchObject({ status: 'imported' });
    expect(await page('own-image', 'shots/old.png')).toMatchObject({ type: 'image', file: 'shots/old.png' });
  });
}
