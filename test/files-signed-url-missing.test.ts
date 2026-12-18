/**
 * `gbrain files signed-url <path>` signed whatever path it was given: for an object the backend does not hold it still
 * printed a URL and exited 0, a link that answers 404 to whoever opens it. `file_url` checks the object first (#4302).
 *
 * Runs `runFiles(['signed-url', ...])` in process against a real `local` backend configured through GBRAIN_HOME.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createStorage } from '../src/core/storage.ts';
import { runFiles } from '../src/commands/files.ts';
import { envForFile } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-files-signed-url-'));
const storeDir = join(root, 'store');
mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
writeFileSync(join(root, 'home', '.gbrain', 'config.json'),
  JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'brain-files', localPath: storeDir } }));
envForFile({ GBRAIN_HOME: join(root, 'home') });

let engine: PGLiteEngine;

async function signedUrl(path: string): Promise<{ out: string[]; exit: number | undefined }> {
  const out: string[] = [];
  let exit: number | undefined;
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
  const err = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
  const quit = spyOn(process, 'exit').mockImplementation(((c?: number) => { exit = c; throw new Error(`EXIT:${c}`); }) as never);
  try {
    await runFiles(engine, ['signed-url', path]);
  } catch (e) {
    if (exit === undefined) throw e;
  } finally {
    log.mockRestore(); err.mockRestore(); quit.mockRestore();
  }
  return { out, exit };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const storage = await createStorage({ backend: 'local', bucket: 'brain-files', localPath: storeDir } as never);
  await storage.upload('notes/plan/report.pdf', Buffer.from('report'));
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

describe('files signed-url signs only an object the backend holds', () => {
  test('a path with no stored object prints no URL and exits 1', async () => {
    const { out, exit } = await signedUrl('notes/plan/missing.pdf');
    expect(out.some(line => line.startsWith('file://'))).toBe(false);
    expect(out.join('\n')).toContain('files signed-url: the storage backend has no object at notes/plan/missing.pdf');
    expect(exit).toBe(1);
  });

  test('control: a stored object gets its URL', async () => {
    const { out, exit } = await signedUrl('notes/plan/report.pdf');
    expect(out).toEqual([`file://${join(storeDir, 'notes/plan/report.pdf')}`]);
    expect(exit).toBeUndefined();
  });
});
