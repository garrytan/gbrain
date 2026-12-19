/**
 * `gbrain files verify` looked for every files row without a lane stamp in the storage backend. Sync records each image
 * it imports from the brain repo as such a row (storage_path relative to the source's tree, metadata `{}`), so a brain
 * with imported images failed verify: UNVERIFIABLE ("almost certainly phantoms ... delete the rows") with no backend,
 * MISSING with one, while the image was in the repo, where doctor's image_assets check (#4910) finds it.
 *
 * Runs `runFiles` in process. The image rows come from `importImageFile`, the writer sync uses; the backend comes from
 * config.json under GBRAIN_HOME.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importImageFile } from '../src/core/import-file.ts';
import { createStorage } from '../src/core/storage.ts';
import { runFiles } from '../src/commands/files.ts';
import { envForFile } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-files-verify-images-'));
const repo = join(root, 'brain');
mkdirSync(join(repo, 'assets'), { recursive: true });
mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
envForFile({ GBRAIN_HOME: join(root, 'home'), GBRAIN_SOURCE: undefined });

/** A valid 1x1 PNG; a trailing byte after IEND gives each image its own bytes. */
const png = (n: number) => Buffer.concat([
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
  Buffer.from([n % 256]),
]);

let engine: PGLiteEngine;
let n = 0;

/** No storage backend (`null`), or the `local` backend in a fresh folder. */
function useBackend(localPath: string | null): void {
  writeFileSync(join(root, 'home', '.gbrain', 'config.json'), JSON.stringify(localPath === null
    ? { engine: 'pglite' }
    : { engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath } }));
}

/** Import a new image of the repo the way sync does; returns its repo-relative path. */
async function importRepoImage(): Promise<string> {
  const rel = `assets/diagram-${++n}.png`;
  writeFileSync(join(repo, rel), png(n));
  const result = await importImageFile(engine, join(repo, rel), rel, { noEmbed: true });
  expect(result.status).toBe('imported');
  return rel;
}

async function verify(): Promise<{ out: string; exit: number | undefined }> {
  const lines: string[] = [];
  let exit: number | undefined;
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const err = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const quit = spyOn(process, 'exit').mockImplementation(((c?: number) => { exit = c; throw new Error(`EXIT:${c}`); }) as never);
  try {
    await runFiles(engine, ['verify']);
  } catch (e) {
    if (exit === undefined) throw e;
  } finally {
    log.mockRestore(); err.mockRestore(); quit.mockRestore();
  }
  return { out: lines.join('\n'), exit };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('sync.repo_path', repo);
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  // Each test verifies only the rows it creates.
  await engine.executeRaw('DELETE FROM files');
});

describe('files verify checks an image imported from the brain repo in the repo', () => {
  test('with no storage backend configured, the image verifies against the repo file', async () => {
    useBackend(null);
    const rel = await importRepoImage();
    const [row] = await engine.executeRaw<{ metadata: unknown }>('SELECT metadata FROM files WHERE storage_path = $1', [rel]);
    expect(row.metadata).toEqual({});

    const { out, exit } = await verify();
    expect(out).not.toContain('UNVERIFIABLE');
    expect(out).toContain('1 files verified, 0 mismatches, 0 missing, 0 unverifiable');
    expect(exit).toBeUndefined();
  });

  test('with a storage backend configured, the image is not looked for in the bucket', async () => {
    useBackend(join(root, `store-${n}`));
    await importRepoImage();

    const { out, exit } = await verify();
    expect(out).not.toContain('MISSING');
    expect(out).toContain('1 files verified, 0 mismatches, 0 missing, 0 unverifiable');
    expect(exit).toBeUndefined();
  });

  test('an image whose repo file changed since the import is a mismatch', async () => {
    useBackend(join(root, `store-${n}`));
    const rel = await importRepoImage();
    writeFileSync(join(repo, rel), png(n + 100));

    const { out, exit } = await verify();
    expect(out).toContain(`MISMATCH: ${rel} (repo file hash differs from DB record)`);
    expect(exit).toBe(1);
  });

  test('control: an image deleted from the repo still fails verify', async () => {
    useBackend(join(root, `store-${n}`));
    const rel = await importRepoImage();
    unlinkSync(join(repo, rel));

    const { out, exit } = await verify();
    expect(out).toContain(`MISSING: ${rel}`);
    expect(exit).toBe(1);
  });

  test('control: a row without a lane stamp whose path is a directory of the repo is checked in the backend', async () => {
    const store = join(root, `store-${++n}`);
    useBackend(store);
    mkdirSync(join(repo, 'notes', `dir-${n}.pdf`), { recursive: true });
    const bytes = Buffer.from(`scan ${n}`);
    await engine.executeRaw(
      `INSERT INTO files (source_id, page_slug, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', 'notes', $1, $2, 'application/pdf', $3, $4, '{}'::jsonb)`,
      [`dir-${n}.pdf`, `notes/dir-${n}.pdf`, bytes.length, new Bun.CryptoHasher('sha256').update(bytes).digest('hex')]);

    const { out, exit } = await verify();
    expect(out).toContain(`MISSING: notes/dir-${n}.pdf (not in storage backend)`);
    expect(exit).toBe(1);
  });

  test('control: a row without a lane stamp that is not a repo file is still checked in the backend', async () => {
    const store = join(root, `store-${++n}`);
    useBackend(store);
    const bytes = Buffer.from(`scan ${n}`);
    const hash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
    const path = `notes/plan-${n}/scan.pdf`;
    // An upload recorded before writers stamped their lane (#4910): metadata `{}`.
    await engine.executeRaw(
      `INSERT INTO files (source_id, page_slug, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
       VALUES ('default', $1, 'scan.pdf', $2, 'application/pdf', $3, $4, '{}'::jsonb)`,
      [`notes/plan-${n}`, path, bytes.length, hash]);
    const storage = await createStorage({ backend: 'local', bucket: 'brain-files', localPath: store } as never);
    await storage.upload(path, bytes);
    expect((await verify()).out).toContain('1 files verified, 0 mismatches, 0 missing, 0 unverifiable');

    await storage.delete(path);
    const { out, exit } = await verify();
    expect(out).toContain(`MISSING: ${path} (not in storage backend)`);
    expect(exit).toBe(1);
  });
});
