/**
 * #13692: `gbrain files upload-raw` writes its pointer next to the file as
 * `<file>.redirect.yaml`. A file already there that is not gbrain's pointer to
 * this very upload (your own note, a pointer to another stored file, a folder)
 * is refused before anything is uploaded, and is left as it was.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError } from '../src/core/operations.ts';
import { runFiles } from '../src/commands/files.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x13, 0x69]);

let engine: PGLiteEngine;
let workDir: string;
let homeDir: string;
let storageDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-13692-'));
  homeDir = join(workDir, 'home');
  storageDir = join(workDir, 'storage');
  mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
  mkdirSync(storageDir, { recursive: true });
  writeFileSync(join(homeDir, '.gbrain', 'config.json'), JSON.stringify({
    engine: 'pglite',
    storage: { backend: 'local', bucket: 'test-bucket', localPath: storageDir },
  }));
}, 120_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(() => { _resetCliExitVerdictForTests(); process.exitCode = 0; });
afterEach(() => { _resetCliExitVerdictForTests(); process.exitCode = 0; });

const env = () => ({ GBRAIN_HOME: homeDir, GBRAIN_INTERACTIVE: '0', CI: '1', GBRAIN_SOURCE: undefined });

async function uploadRaw(args: string[]): Promise<{ stdout: string; error: OperationError | null }> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(' ')); };
  console.error = () => {};
  try {
    await runFiles(engine, ['upload-raw', ...args]);
    return { stdout: logs.join('\n'), error: null };
  } catch (err) {
    if (err instanceof OperationError) return { stdout: logs.join('\n'), error: err };
    throw err;
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

async function setup(): Promise<{ slug: string; photo: string; pointer: string; stored: string }> {
  const tag = randomUUID().slice(0, 8);
  const slug = `people/alice-example-${tag}`;
  await engine.putPage(slug, { type: 'person', title: slug, compiled_truth: 'Synthetic body.', timeline: '' });
  const dir = join(workDir, `in-${tag}`);
  mkdirSync(dir, { recursive: true });
  const photo = join(dir, 'photo.png');
  writeFileSync(photo, PNG);
  return { slug, photo, pointer: `${photo}.redirect.yaml`, stored: join(storageDir, slug, 'photo.png') };
}

async function fileRows(slug: string): Promise<number> {
  return (await engine.executeRaw('SELECT 1 FROM files WHERE page_slug = $1', [slug])).length;
}

test('a note of your own named like the pointer is kept and nothing is uploaded', () => withEnv(env(), async () => {
  const { slug, photo, pointer, stored } = await setup();
  writeFileSync(pointer, 'my own note about this photo\n');

  const { error } = await uploadRaw([photo, '--page', slug]);

  expect(error?.code).toBe('invalid_params');
  expect(error?.message).toBe(`${pointer} already exists and is not gbrain's pointer to this upload, so nothing was uploaded.`);
  expect(readFileSync(pointer, 'utf-8')).toBe('my own note about this photo\n');
  expect(existsSync(stored)).toBe(false);
  expect(await fileRows(slug)).toBe(0);
}), 60_000);

test('a pointer to another stored file is kept and nothing is uploaded', () => withEnv(env(), async () => {
  const { slug, photo, pointer, stored } = await setup();
  const other = 'target: local://test-bucket/people/bob-example/photo.png\nbucket: test-bucket\nstorage_path: people/bob-example/photo.png\nhash: sha256:00\n';
  writeFileSync(pointer, other);

  const { error } = await uploadRaw([photo, '--page', slug]);

  expect(error?.code).toBe('invalid_params');
  expect(readFileSync(pointer, 'utf-8')).toBe(other);
  expect(existsSync(stored)).toBe(false);
  expect(await fileRows(slug)).toBe(0);
}), 60_000);

test('a folder named like the pointer is refused before anything is uploaded', () => withEnv(env(), async () => {
  const { slug, photo, pointer, stored } = await setup();
  mkdirSync(pointer);

  const { error } = await uploadRaw([photo, '--page', slug]);

  expect(error?.code).toBe('invalid_params');
  expect(lstatSync(pointer).isDirectory()).toBe(true);
  expect(existsSync(stored)).toBe(false);
  expect(await fileRows(slug)).toBe(0);
}), 60_000);

test('control: with no file there the pointer is written', () => withEnv(env(), async () => {
  const { slug, photo, pointer, stored } = await setup();

  const { stdout, error } = await uploadRaw([photo, '--page', slug]);

  expect(error).toBeNull();
  expect(JSON.parse(stdout).success).toBe(true);
  expect(readFileSync(pointer, 'utf-8')).toContain(`storage_path: ${slug}/photo.png`);
  expect(readFileSync(stored)).toEqual(PNG);
}), 60_000);

test('control: uploading the same file again keeps working', () => withEnv(env(), async () => {
  const { slug, photo, pointer } = await setup();
  expect((await uploadRaw([photo, '--page', slug])).error).toBeNull();

  const again = await uploadRaw([photo, '--page', slug]);

  expect(again.error).toBeNull();
  expect(JSON.parse(again.stdout).success).toBe(true);
  expect(readFileSync(pointer, 'utf-8')).toContain(`storage_path: ${slug}/photo.png`);
}), 60_000);

test('control: --no-pointer uploads and leaves a note of your own alone', () => withEnv(env(), async () => {
  const { slug, photo, pointer, stored } = await setup();
  writeFileSync(pointer, 'my own note about this photo\n');

  const { stdout, error } = await uploadRaw([photo, '--page', slug, '--no-pointer']);

  expect(error).toBeNull();
  expect(JSON.parse(stdout).pointerPath).toBeNull();
  expect(readFileSync(pointer, 'utf-8')).toBe('my own note about this photo\n');
  expect(readFileSync(stored)).toEqual(PNG);
}), 60_000);
