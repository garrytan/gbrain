/**
 * Local file storage without a `localPath` lives in the gbrain folder, not in /tmp (#13751). Files an older version
 * left in the shared folder come over before the first file command uses the storage, a deleted file stays deleted in
 * both, and someone else's folder in /tmp is never read.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createStorage } from '../src/core/storage.ts';
import { localStorageFolder, openDefaultStorage } from '../src/core/storage/default-folder.ts';
import { withEnv } from './helpers/with-env.ts';

let root: string, old: string, folder: string;
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const here = <T>(work: () => T | Promise<T>) => withEnv({ GBRAIN_HOME: root }, async () => work());

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-default-storage-'));
  old = join(root, 'tmp', 'gbrain-storage');
  folder = join(root, '.gbrain', 'storage');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('the default folder of local storage', () => {
  test('createStorage without a localPath stores inside the gbrain folder, which only its owner can open', async () => {
    await here(async () => (await createStorage({ backend: 'local', bucket: 'b' })).upload('people/a.txt', Buffer.from('a')));
    expect(readFileSync(join(folder, 'people', 'a.txt'), 'utf8')).toBe('a');
    if (process.platform !== 'win32') expect(statSync(folder).mode & 0o077).toBe(0);
    expect(localStorageFolder({ localPath: '/srv/files' })).toBe('/srv/files');
  });

  test('files of the old folder are there from the first open, and a newer copy wins', async () => {
    put(join(old, 'people', 'a.txt'), 'old a');
    put(join(old, 'b.txt'), 'old b');
    put(join(folder, 'b.txt'), 'new b');
    const storage = await here(() => openDefaultStorage(false, old));
    expect((await storage.download('people/a.txt')).toString()).toBe('old a');
    expect((await storage.download('b.txt')).toString()).toBe('new b');
    expect(readFileSync(join(old, 'people', 'a.txt'), 'utf8')).toBe('old a');

    put(join(old, 'late.txt'), 'written by an older gbrain that still runs');
    expect(await (await here(() => openDefaultStorage(false, old))).exists('late.txt')).toBe(true);
  });

  test('a deleted file is gone from both folders and does not come back', async () => {
    put(join(old, 'a.txt'), 'a');
    await (await here(() => openDefaultStorage(false, old))).delete('a.txt');
    expect(existsSync(join(old, 'a.txt'))).toBe(false);
    expect(await (await here(() => openDefaultStorage(false, old))).exists('a.txt')).toBe(false);
  });

  test('a read-only open writes nothing and reads the old folder until its files came over', async () => {
    put(join(old, 'a.txt'), 'a');
    await here(async () => {
      expect(localStorageFolder({}, old)).toBe(old);
      expect(await (await openDefaultStorage(true, old)).exists('a.txt')).toBe(true);
      expect(existsSync(folder)).toBe(false);
      await openDefaultStorage(false, old);
      expect(localStorageFolder({}, old)).toBe(folder);
      expect(await (await openDefaultStorage(true, old)).exists('a.txt')).toBe(true);
    });
  });

  test('a link in place of the old folder, or inside it, is not followed', async () => {
    if (process.platform === 'win32') return;
    put(join(root, 'elsewhere', 'secret.txt'), 's');
    mkdirSync(dirname(old), { recursive: true });
    symlinkSync(join(root, 'elsewhere'), old);
    expect(await (await here(() => openDefaultStorage(false, old))).list('')).toEqual([]);
    rmSync(old);
    mkdirSync(old);
    symlinkSync(join(root, 'elsewhere', 'secret.txt'), join(old, 'secret.txt'));
    expect(await (await here(() => openDefaultStorage(false, old))).list('')).toEqual([]);
  });

  test('a file that cannot be copied is named, and the others still come over', async () => {
    put(join(old, 'a.txt'), 'a');
    put(join(old, 'blocked', 'b.txt'), 'b');
    put(join(folder, 'blocked'), 'a file where the folder belongs');
    const said: string[] = [];
    const error = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { said.push(a.join(' ')); });
    try {
      const storage = await here(() => openDefaultStorage(false, old));
      expect(await storage.exists('a.txt')).toBe(true);
    } finally { error.mockRestore(); }
    expect(said.join('\n')).toContain('1 file(s) could not be copied');
    expect(said.join('\n')).toContain('blocked/b.txt');
  });
});
