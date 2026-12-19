/**
 * `gbrain files upload <file> --page <slug>` and the object-storage lane of `gbrain files upload-raw` recorded every
 * attachment under the `default` source and looked its page up there, whatever source the command was aimed at
 * (`--source`, GBRAIN_SOURCE, .gbrain-source). An attachment of a page in another source got a row with no page id in
 * `default`: a rename of the page left it under the old slug, and a purge of the page kept its row and its object.
 * The `file_upload` op and the git lane of `upload-raw` already record the caller's source.
 *
 * Runs `runFiles` in process against a real `local` backend; the backend comes from config.json under GBRAIN_HOME.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runFiles } from '../src/commands/files.ts';
import { deletePurgedPageFiles } from '../src/core/engine-sql/page-purge-sweep.ts';
import { envForFile, withEnv } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-files-upload-source-'));
mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
writeFileSync(join(root, 'home', '.gbrain', 'config.json'),
  JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath: join(root, 'store') } }));
envForFile({ GBRAIN_HOME: join(root, 'home'), GBRAIN_SOURCE: undefined });

let engine: PGLiteEngine;
let teamPageId: number;
let n = 0;

async function files(args: string[]): Promise<string> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const err = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const exit = spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`EXIT:${c}\n${lines.join('\n')}`); }) as never);
  try {
    await runFiles(engine, args);
  } finally {
    log.mockRestore(); err.mockRestore(); exit.mockRestore();
  }
  return lines.join('\n');
}

/** A fresh file under `root` with unique bytes, so every upload is a new object. */
function fixture(name: string): string {
  const path = join(root, `in-${++n}`, name);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `bytes of ${name} #${n}`);
  return path;
}

async function row(filename: string) {
  const rows = await engine.executeRaw<{ source_id: string; page_id: number | null; page_slug: string }>(
    'SELECT source_id, page_id, page_slug FROM files WHERE filename = $1', [filename]);
  expect(rows.length).toBe(1);
  return rows[0]!;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config, created_at)
    VALUES ('team', 'team', $1, '{}'::jsonb, NOW()) ON CONFLICT (id) DO NOTHING`, [join(root, 'team')]);
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM files');
  await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'notes/%'");
  await engine.putPage('notes/doc', { title: 'Doc', type: 'concept', frontmatter: {}, compiled_truth: 'body', timeline: '' }, { sourceId: 'team' });
  teamPageId = (await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'team' AND slug = 'notes/doc'"))[0]!.id;
});

describe('files upload records the attachment in the source the command targets', () => {
  test('--source: the row names that source and its page', async () => {
    await files(['upload', fixture('contract.pdf'), '--page', 'notes/doc', '--source', 'team']);
    expect(await row('contract.pdf')).toEqual({ source_id: 'team', page_id: teamPageId, page_slug: 'notes/doc' });
  });

  test('GBRAIN_SOURCE: the same, without the flag', async () => {
    await withEnv({ GBRAIN_SOURCE: 'team' }, () => files(['upload', fixture('contract.pdf'), '--page', 'notes/doc']));
    expect(await row('contract.pdf')).toEqual({ source_id: 'team', page_id: teamPageId, page_slug: 'notes/doc' });
  });

  test('upload-raw to object storage: the same', async () => {
    await files(['upload-raw', fixture('photo.png'), '--page', 'notes/doc', '--source', 'team', '--no-pointer']);
    expect(await row('photo.png')).toEqual({ source_id: 'team', page_id: teamPageId, page_slug: 'notes/doc' });
  });

  test('the attachment follows a rename of its page, and a purge of the page removes it', async () => {
    await files(['upload', fixture('contract.pdf'), '--page', 'notes/doc', '--source', 'team']);
    expect(await engine.updateSlug('notes/doc', 'notes/renamed', { sourceId: 'team' })).toBe(1);
    expect((await row('contract.pdf')).page_slug).toBe('notes/renamed');
    // The statement a page purge runs for the page's files rows.
    expect(await deletePurgedPageFiles(engine, 'team', 'notes/renamed', teamPageId)).toEqual(['notes/doc/contract.pdf']);
  });

  test('an upload never replaces the attachment of a page in another source under the same path', async () => {
    await engine.putPage('notes/doc', { title: 'Default doc', type: 'concept', frontmatter: {}, compiled_truth: 'body', timeline: '' });
    const defaultId = (await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = 'notes/doc'"))[0]!.id;
    // The default page's attachments; the team page has the same slug.
    for (const name of ['contract.pdf', 'photo.png']) await files(['upload', fixture(name), '--page', 'notes/doc']);
    const stored = (name: string) => readFileSync(join(root, 'store', 'notes', 'doc', name), 'utf8');
    const before = [stored('contract.pdf'), stored('photo.png')];
    await expect(files(['upload', fixture('contract.pdf'), '--page', 'notes/doc', '--source', 'team']))
      .rejects.toThrow(/EXIT:1[\s\S]*holds the attachment of a page in source 'default'/);
    await expect(files(['upload-raw', fixture('photo.png'), '--page', 'notes/doc', '--source', 'team', '--no-pointer']))
      .rejects.toThrow(/EXIT:1[\s\S]*holds the attachment of a page in source 'default'/);
    expect([stored('contract.pdf'), stored('photo.png')]).toEqual(before);
    expect(await row('contract.pdf')).toEqual({ source_id: 'default', page_id: defaultId, page_slug: 'notes/doc' });
    expect(await row('photo.png')).toEqual({ source_id: 'default', page_id: defaultId, page_slug: 'notes/doc' });
  });

  test('control: with no source given, a page of the default source is bound as before', async () => {
    await engine.putPage('notes/default-doc', { title: 'Default doc', type: 'concept', frontmatter: {}, compiled_truth: 'body', timeline: '' });
    await files(['upload', fixture('memo.pdf'), '--page', 'notes/default-doc']);
    const id = (await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = 'notes/default-doc'"))[0]!.id;
    expect(await row('memo.pdf')).toEqual({ source_id: 'default', page_id: id, page_slug: 'notes/default-doc' });
  });
});
