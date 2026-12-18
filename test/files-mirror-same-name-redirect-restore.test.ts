/**
 * `gbrain files mirror <dir>` stores each file under its path relative to <dir>, so two folders that hold a file with the
 * same relative name share one stored object: the second mirror replaces the first folder's bytes.
 *
 * 1. Protects: `files redirect` deletes an original only when the stored object holds that file's bytes, and
 *    `files restore` writes only the bytes its pointer recorded (its `hash: sha256:...`), so another folder's file is
 *    never deleted-for or restored-as this one.
 * 2. Fails when: redirect trusts `storage.exists()` alone (it deletes the original although the stored object is the
 *    other folder's file), or restore writes whatever the stored object holds.
 * 3. Runs in process on the local storage backend; no database. Synthetic bytes only.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import { withEnv } from './helpers/with-env.ts';

const FILE_2023 = Buffer.alloc(4096, 0x23);
const FILE_2024 = Buffer.alloc(5120, 0x24);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), 'gbrain-files-same-name-'));
  roots.push(root);
  const home = join(root, 'home'), store = join(root, 'store');
  const a = join(root, 'attachments', '2023'), b = join(root, 'attachments', '2024');
  for (const path of [join(home, '.gbrain'), store, a, b]) fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(root, 'unused'),
    storage: { backend: 'local', bucket: 'synthetic', localPath: store } }));
  fs.writeFileSync(join(a, 'scan.pdf'), FILE_2023);
  fs.writeFileSync(join(b, 'scan.pdf'), FILE_2024);
  return { home, store, a, b };
}

async function files(f: ReturnType<typeof fixture>, ...args: string[]): Promise<string> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...x: unknown[]) => { lines.push(x.join(' ')); });
  const error = spyOn(console, 'error').mockImplementation((...x: unknown[]) => { lines.push(x.join(' ')); });
  const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`EXIT:${code}`); }) as never);
  try {
    await withEnv({ GBRAIN_HOME: f.home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => runFiles({} as never, args));
  } finally { log.mockRestore(); error.mockRestore(); exit.mockRestore(); }
  return lines.join('\n');
}

describe('files mirror of two folders that hold the same file name', () => {
  test('redirect keeps the original when the stored object is the other folder\'s file', async () => {
    const f = fixture();
    await files(f, 'mirror', f.a);
    await files(f, 'mirror', f.b);
    const out = await files(f, 'redirect', f.a);
    expect(fs.readFileSync(join(f.a, 'scan.pdf')).equals(FILE_2023)).toBe(true);
    expect(fs.existsSync(join(f.a, 'scan.pdf.redirect.yaml'))).toBe(false);
    expect(out).toContain('Redirected 0 files');
    expect(out).toContain('Skipping scan.pdf: the stored object holds other bytes');
    expect(fs.readFileSync(join(f.store, 'scan.pdf')).equals(FILE_2024)).toBe(true);
  });

  test('restore does not write the other folder\'s bytes, and keeps the pointer', async () => {
    const f = fixture();
    await files(f, 'mirror', f.a);
    await files(f, 'redirect', f.a);
    expect(fs.existsSync(join(f.a, 'scan.pdf'))).toBe(false);
    await files(f, 'mirror', f.b);
    const out = await files(f, 'restore', f.a);
    const restored = join(f.a, 'scan.pdf');
    expect(fs.existsSync(restored) && fs.readFileSync(restored).equals(FILE_2024)).toBe(false);
    expect(fs.existsSync(join(f.a, 'scan.pdf.redirect.yaml'))).toBe(true);
    expect(out).toContain('Restored 0 files. 1 failed.');
    expect(out).toContain(sha256(FILE_2023).slice(0, 12));
  });

  test('one folder: mirror, redirect and restore still give back the same bytes', async () => {
    const f = fixture();
    await files(f, 'mirror', f.a);
    expect(await files(f, 'redirect', f.a)).toContain('Redirected 1 files');
    expect(await files(f, 'restore', f.a)).toContain('Restored 1 files.');
    expect(fs.readFileSync(join(f.a, 'scan.pdf')).equals(FILE_2023)).toBe(true);
    expect(fs.existsSync(join(f.a, 'scan.pdf.redirect.yaml'))).toBe(false);
  });

  test('a pointer without a recorded hash (older format) still restores', async () => {
    const f = fixture();
    fs.writeFileSync(join(f.store, 'legacy.pdf'), FILE_2024);
    fs.writeFileSync(join(f.a, 'legacy.pdf.redirect.yaml'), 'storage_path: legacy.pdf\n');
    expect(await files(f, 'restore', f.a)).toContain('Restored 1 files.');
    expect(fs.readFileSync(join(f.a, 'legacy.pdf')).equals(FILE_2024)).toBe(true);
  });
});
