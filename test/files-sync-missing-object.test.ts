/**
 * `gbrain files sync <dir>` skipped every file that already had a `files` row with the same hash and path, without
 * asking the storage backend whether the object is still there. An object that vanished (deleted from the bucket, a
 * new empty bucket, a wiped local store) was reported "skipped (unchanged)" on every run and never uploaded again,
 * while `gbrain files verify` reported it MISSING and told the user to run `gbrain files sync --retry-failed`, which
 * `files sync` reads as a directory name. `files upload` and the `file_upload` op already check the backend (#4302).
 *
 * Runs `runFiles` in process against a real `local` backend; the backend comes from config.json under GBRAIN_HOME.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runFiles } from '../src/commands/files.ts';
import { envForFile } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-files-sync-missing-'));
mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
envForFile({ GBRAIN_HOME: join(root, 'home') });

let engine: PGLiteEngine;
let dir: string;
let n = 0;

/** Point the configured storage backend at `localPath` (a fresh store on every call in these tests). */
function useStore(localPath: string): void {
  writeFileSync(join(root, 'home', '.gbrain', 'config.json'),
    JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath } }));
}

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
  // Each test syncs its own directory into its own store, from an empty files table.
  await engine.executeRaw('DELETE FROM files');
  dir = join(root, `attachments-${++n}`);
  mkdirSync(join(dir, 'people', 'alice-example'), { recursive: true });
  writeFileSync(join(dir, 'people', 'alice-example', 'cv.pdf'), `cv bytes ${n}`);
  writeFileSync(join(dir, 'scan.png'), `scan bytes ${n}`);
});

describe('files sync re-uploads a file whose stored object is gone', () => {
  test('an object deleted from the store is uploaded again', async () => {
    const store = join(root, `store-${n}`);
    useStore(store);
    expect((await files(['sync', dir])).out).toContain('2 uploaded, 0 skipped');
    unlinkSync(join(store, 'scan.png'));

    const again = await files(['sync', dir]);
    expect(again.out).toContain('1 uploaded, 1 skipped');
    expect(readFileSync(join(store, 'scan.png'), 'utf8')).toBe(`scan bytes ${n}`);
    expect((await files(['verify'])).out).toContain('2 files verified, 0 mismatches, 0 missing');
  });

  test('a new, empty store gets every file', async () => {
    useStore(join(root, `store-${n}-old`));
    expect((await files(['sync', dir])).out).toContain('2 uploaded, 0 skipped');
    const store = join(root, `store-${n}-new`);
    useStore(store);

    expect((await files(['sync', dir])).out).toContain('2 uploaded, 0 skipped');
    expect(readFileSync(join(store, 'people', 'alice-example', 'cv.pdf'), 'utf8')).toBe(`cv bytes ${n}`);
    expect(readFileSync(join(store, 'scan.png'), 'utf8')).toBe(`scan bytes ${n}`);
    const verify = await files(['verify']);
    expect(verify.code).toBeUndefined();
    expect(verify.out).toContain('2 files verified, 0 mismatches, 0 missing');
  });

  test('verify names a command that repairs what it reports missing', async () => {
    useStore(join(root, `store-${n}-old`));
    await files(['sync', dir]);
    useStore(join(root, `store-${n}-new`));

    const verify = await files(['verify']);
    expect(verify.code).toBe(1);
    expect(verify.out).toContain('2 missing');
    // `files sync` takes a directory; `--retry-failed` is a `gbrain sync` flag and would be read as one.
    expect(verify.out).not.toContain('--retry-failed');
    expect(verify.out).toContain('gbrain files sync <dir>');
    await files(['sync', dir]);
    expect((await files(['verify'])).out).toContain('2 files verified, 0 mismatches, 0 missing');
  });

  test('control: a file whose row and stored object are both current is still skipped', async () => {
    const store = join(root, `store-${n}`);
    useStore(store);
    expect((await files(['sync', dir])).out).toContain('2 uploaded, 0 skipped');
    expect((await files(['sync', dir])).out).toContain('0 uploaded, 2 skipped (unchanged)');
    expect(existsSync(join(store, 'scan.png'))).toBe(true);
  });
});
