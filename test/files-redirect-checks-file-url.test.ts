/**
 * The redirect checks read the local storage folder from `getUrl`, which is now an encoded file URL.
 *
 * 1. Protects: `clean` and `restore` still see a file in the storage folder as a stored file, and the copy check still
 *    finds the stored file, when the folder's path holds a space or a `#` (and on Windows, where the URL is `file:///C:/`).
 * 2. Fails when: the checks cut `file://` off the URL by hand, so they read `/C:/...` or `a%20b` and miss the folder.
 * 3. Existing coverage: the `clean` and `restore` tests use a storage folder with a plain path, where cutting `file://`
 *    still worked on Linux and macOS.
 * 4. Seam: none; a real LocalStorage and the exported checks.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isTheStoredFile, pointerCheck, restoreCheck } from '../src/commands/files-redirect-checks.ts';
import type { StorageConfig } from '../src/core/storage.ts';
import { LocalStorage } from '../src/core/storage/local.ts';

const PLAN = 'the plan\n';
const POINTER = `target: local://brain-files/plan.txt\nbucket: brain-files\nstorage_path: plan.txt\nsize: 9\nsize_human: 9 B\nhash: sha256:${createHash('sha256').update(PLAN).digest('hex')}\nmime: text/plain\nuploaded: 2026-04-11T00:00:00.000Z\n`;
const FIELDS = { target: 'local://brain-files/plan.txt', bucket: 'brain-files', storage_path: 'plan.txt', hash: `sha256:${createHash('sha256').update(PLAN).digest('hex')}` };
const STORED = 'it lies in your storage folder, or a link in there leads to it, so it is a stored file itself';

let root: string;
let store: string;
let open: { storage: LocalStorage; storageConfig: StorageConfig };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-file-url-'));
  store = join(root, 'my store #1');
  const storageConfig = { backend: 'local', bucket: 'brain-files', localPath: store } as StorageConfig;
  open = { storage: new LocalStorage(store), storageConfig };
  await open.storage.upload('plan.txt', Buffer.from(PLAN));
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

test('the copy check finds the stored file itself in a folder whose path is encoded in the URL', async () => {
  expect(await isTheStoredFile(open.storage, 'local', 'plan.txt', join(store, 'plan.txt'))).toBe(true);
});

test('the copy check still tells another file with the same bytes apart', async () => {
  writeFileSync(join(root, 'plan.txt'), PLAN);
  expect(await isTheStoredFile(open.storage, 'local', 'plan.txt', join(root, 'plan.txt'))).toBe(false);
});

test('clean keeps a pointer that lies in the storage folder', async () => {
  mkdirSync(join(store, 'notes'));
  const pointer = join(store, 'notes', 'plan.txt.redirect.yaml');
  writeFileSync(pointer, POINTER);
  expect(await pointerCheck(open)(pointer, FIELDS)).toBe(STORED);
});

test('clean lets a pointer outside the storage folder go when the stored file matches', async () => {
  mkdirSync(join(root, 'notes'));
  const pointer = join(root, 'notes', 'plan.txt.redirect.yaml');
  writeFileSync(pointer, POINTER);
  expect(await pointerCheck(open)(pointer, FIELDS)).toBeNull();
});

test('restore keeps a pointer that lies in the storage folder', async () => {
  const pointer = join(store, 'plan.txt.redirect.yaml');
  writeFileSync(pointer, POINTER);
  expect(await restoreCheck(open)(pointer, POINTER, 'plan.txt', true)).toEqual({ keep: STORED });
});

test('restore lets a pointer outside the storage folder go', async () => {
  const pointer = join(root, 'plan.txt.redirect.yaml');
  writeFileSync(pointer, POINTER);
  expect(await restoreCheck(open)(pointer, POINTER, 'plan.txt', true)).toEqual({ keep: null });
});
