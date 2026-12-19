/**
 * `gbrain files verify` opened the configured backend with `createStorage(config.storage).catch(() => null)`. A backend
 * that is configured but cannot be opened (a missing or misspelled credential, an unknown backend name) was then
 * reported exactly like no backend at all: every cloud row `UNVERIFIABLE (no storage backend configured)` and "almost
 * certainly phantoms left by a backend-less upload/sync. Configure storage, or delete the rows." — advice that deletes
 * the records of files that are stored. `files upload` with the same settings names the real error.
 *
 * Runs `runFiles(['verify'])` in process; the settings come from config.json under GBRAIN_HOME.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { executeRawJsonb } from '../src/core/sql-query.ts';
import { runFiles } from '../src/commands/files.ts';
import { envForFile } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-files-verify-unopenable-'));
const repo = join(root, 'brain');
mkdirSync(join(repo, 'notes', '.raw', 'plan'), { recursive: true });
mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
envForFile({ GBRAIN_HOME: join(root, 'home'), GBRAIN_SOURCE: undefined });

let engine: PGLiteEngine;

function settings(storage: Record<string, unknown> | null): void {
  writeFileSync(join(root, 'home', '.gbrain', 'config.json'),
    JSON.stringify(storage === null ? { engine: 'pglite' } : { engine: 'pglite', storage }));
}

async function row(storagePath: string, storage: string, hash = 'a'.repeat(64)): Promise<void> {
  await executeRawJsonb(engine,
    `INSERT INTO files (source_id, page_slug, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
     VALUES ('default', 'notes/plan', 'f', $1, 'application/pdf', 4, $2, $3::jsonb)`, [storagePath, hash], [{ storage }]);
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
  await engine.executeRaw('DELETE FROM files');
});

describe('files verify tells a backend that cannot be opened from no backend', () => {
  test('S3 settings with misspelled credential keys: the rows are not called phantoms, and the reason is named', async () => {
    settings({ backend: 's3', bucket: 'brain-files', region: 'us-east-1', access_key_id: 'test-key-id', secret_access_key: 'test-secret' });
    await row('notes/plan/scan.pdf', 's3');

    const { out, exit } = await verify();
    expect(out).not.toContain('no storage backend');
    expect(out).not.toContain('delete the rows');
    expect(out).toContain('UNVERIFIABLE: notes/plan/scan.pdf (the storage backend could not be opened)');
    expect(out).toContain('S3 storage requires accessKeyId and secretAccessKey in config');
    expect(exit).toBe(1);
  });

  test('an unknown backend name is named, not reported as no backend', async () => {
    settings({ backend: 'S3', bucket: 'brain-files' });
    await row('notes/plan/scan.pdf', 's3');

    const { out, exit } = await verify();
    expect(out).not.toContain('no storage backend');
    expect(out).toContain('Unknown storage backend: S3');
    expect(exit).toBe(1);
  });

  test('control: with a backend that cannot be opened, a git-lane file is still checked in the repo', async () => {
    settings({ backend: 's3', bucket: 'brain-files', region: 'us-east-1' });
    writeFileSync(join(repo, 'notes', '.raw', 'plan', 'notes.txt'), 'kept in git');
    await row('notes/.raw/plan/notes.txt', 'git', new Bun.CryptoHasher('sha256').update('kept in git').digest('hex'));

    const { out, exit } = await verify();
    expect(out).toContain('1 files verified, 0 mismatches, 0 missing, 0 unverifiable');
    expect(exit).toBeUndefined();
  });

  test('control: with no storage settings at all, the no-backend report is unchanged', async () => {
    settings(null);
    await row('notes/plan/scan.pdf', 's3');

    const { out, exit } = await verify();
    expect(out).toContain('UNVERIFIABLE: notes/plan/scan.pdf (no storage backend configured)');
    expect(out).toContain('but no storage backend is configured');
    expect(exit).toBe(1);
  });
});
