/**
 * `collectFiles` (the walk behind `gbrain files mirror`, `redirect` and `sync`) returned every non-Markdown file, the
 * `.redirect.yaml` pointers that `files redirect` leaves behind included. Mirroring a folder again after a redirect
 * (to upload a file added since, or because a second `files redirect` said "not found in remote storage ... run
 * 'gbrain files mirror' first") uploaded each pointer as an object; the next redirect then replaced the pointer with a
 * pointer to that object, and `files restore` reported the file restored while it wrote the pointer back instead.
 *
 * Runs `runFiles` in process against a real `local` backend; the backend comes from config.json under GBRAIN_HOME.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { collectFiles, runFiles } from '../src/commands/files.ts';
import { envForFile } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-files-pointers-'));
mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
envForFile({ GBRAIN_HOME: join(root, 'home') });

let engine: PGLiteEngine;
let dir: string;
let store: string;
let n = 0;

async function files(args: string[]): Promise<{ out: string; code: number | undefined }> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const err = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const exit = spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`EXIT:${c}`); }) as never);
  let code: number | undefined;
  try {
    await runFiles(engine, args);
  } catch (e) {
    const m = /^EXIT:(\d+)$/.exec(e instanceof Error ? e.message : '');
    if (!m) throw e;
    code = Number(m[1]);
  } finally {
    log.mockRestore(); err.mockRestore(); exit.mockRestore();
  }
  return { out: lines.join('\n'), code };
}

/** Every object in the local store, as store-relative keys. */
function stored(): string[] {
  const keys: string[] = [];
  const walk = (d: string, rel: string) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name), `${rel}${e.name}/`);
      else keys.push(`${rel}${e.name}`);
    }
  };
  walk(store, '');
  return keys.sort();
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  // Each test mirrors its own folder into its own store.
  await engine.executeRaw('DELETE FROM files');
  n++;
  dir = join(root, `media-${n}`);
  store = join(root, `store-${n}`);
  mkdirSync(join(dir, 'trip'), { recursive: true });
  writeFileSync(join(dir, 'a.png'), `a bytes ${n}`);
  writeFileSync(join(dir, 'trip', 'c.jpg'), `c bytes ${n}`);
  writeFileSync(join(root, 'home', '.gbrain', 'config.json'),
    JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath: store } }));
});

describe('files mirror, redirect and sync leave redirect pointers alone', () => {
  test('a second mirror after a redirect uploads only the new file, not the pointers', async () => {
    await files(['mirror', dir]);
    await files(['redirect', dir]);
    writeFileSync(join(dir, 'b.png'), `b bytes ${n}`);

    const again = await files(['mirror', dir]);
    expect(again.out).toContain('Mirrored 1 files.');
    expect(stored()).toEqual(['a.png', 'b.png', 'trip/c.jpg']);
  });

  test('redirect after that second mirror keeps each pointer, and one restore brings every original back', async () => {
    await files(['mirror', dir]);
    await files(['redirect', dir]);
    writeFileSync(join(dir, 'b.png'), `b bytes ${n}`);
    await files(['mirror', dir]);

    const redirect = await files(['redirect', dir]);
    expect(redirect.out).toContain('Redirected 1 files.');
    expect(readdirSync(dir).filter(f => !f.startsWith('.')).sort()).toEqual(['a.png.redirect.yaml', 'b.png.redirect.yaml', 'trip']);
    expect(readFileSync(join(dir, 'a.png.redirect.yaml'), 'utf8')).toContain('storage_path: a.png\n');

    const restore = await files(['restore', dir]);
    expect(restore.out).toContain('Restored 3 files.');
    expect(readFileSync(join(dir, 'a.png'), 'utf8')).toBe(`a bytes ${n}`);
    expect(readFileSync(join(dir, 'b.png'), 'utf8')).toBe(`b bytes ${n}`);
    expect(readFileSync(join(dir, 'trip', 'c.jpg'), 'utf8')).toBe(`c bytes ${n}`);
    expect(readdirSync(dir).filter(f => f.includes('.redirect'))).toEqual([]);
  });

  test('a second redirect finds nothing to do instead of asking for another mirror', async () => {
    await files(['mirror', dir]);
    await files(['redirect', dir]);

    const again = await files(['redirect', dir]);
    expect(again.out).toContain('Redirected 0 files.');
    expect(again.out).not.toContain('not found in remote storage');
    expect(readFileSync(join(dir, 'a.png.redirect.yaml'), 'utf8')).toContain('storage_path: a.png\n');
  });

  test('files sync of a redirected folder records no pointer as an attachment', async () => {
    await files(['mirror', dir]);
    await files(['redirect', dir]);
    writeFileSync(join(dir, 'b.png'), `b bytes ${n}`);

    expect((await files(['sync', dir])).out).toContain('Found 1 files to sync');
    const rows = await engine.executeRaw<{ storage_path: string }>('SELECT storage_path FROM files ORDER BY storage_path');
    expect(rows.map(r => r.storage_path)).toEqual(['b.png']);
  });

  test('control: other files, names with "redirect" in them included, are still collected', () => {
    writeFileSync(join(dir, 'redirect-map.png'), 'x');
    writeFileSync(join(dir, 'routes.yaml'), 'x');
    writeFileSync(join(dir, 'a.redirect.png'), 'x');
    writeFileSync(join(dir, 'notes.md'), 'x');
    expect(collectFiles(dir).map(f => f.slice(dir.length + 1))).toEqual(['a.png', 'a.redirect.png', 'redirect-map.png', 'routes.yaml', 'trip/c.jpg']);
  });
});
