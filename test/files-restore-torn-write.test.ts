/**
 * `gbrain files restore` recreates a file whose only good copy is the stored object. A write that fails part way (a full
 * disk) must leave nothing at the file's own path: a truncated file there is what the next `gbrain files mirror` uploads
 * over the stored object. Synthetic bytes only.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import { withEnv } from './helpers/with-env.ts';

const STORED = Buffer.alloc(4096, 7);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = fs.mkdtempSync(join(tmpdir(), 'gbrain-restore-torn-'));
  roots.push(root);
  const home = join(root, 'home'), dir = join(root, 'docs'), store = join(root, 'store');
  for (const path of [join(home, '.gbrain'), dir, store]) fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(root, 'unused'),
    storage: { backend: 'local', bucket: 'synthetic', localPath: store } }));
  fs.writeFileSync(join(store, 'scan.pdf'), STORED);
  const pointer = join(dir, 'scan.pdf.redirect.yaml');
  fs.writeFileSync(pointer, 'storage_path: scan.pdf\n');
  return { home, dir, store, pointer, file: join(dir, 'scan.pdf') };
}

async function restore(f: ReturnType<typeof fixture>): Promise<string[]> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
  const error = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
  try {
    await withEnv({ GBRAIN_HOME: f.home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => runFiles({} as never, ['restore', f.dir]));
  } finally { log.mockRestore(); error.mockRestore(); }
  return lines;
}

/** The disk takes the first 512 bytes of the restored file and then is full, whichever call writes them. */
async function onFullDisk<T>(run: () => Promise<T>): Promise<T> {
  const full = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' });
  const realFile = fs.writeFileSync, realWrite = fs.writeSync;
  const isStored = (data: unknown) => data instanceof Uint8Array && data.length === STORED.length && STORED.equals(data);
  const file = spyOn(fs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, data: never, options?: never) => {
    if (!isStored(data)) return realFile(target, data, options);
    realFile(target, STORED.subarray(0, 512));
    throw full();
  }) as typeof fs.writeFileSync);
  const write = spyOn(fs, 'writeSync').mockImplementation(((fd: number, data: never, ...rest: never[]) => {
    if (!isStored(data)) return (realWrite as (...args: unknown[]) => number)(fd, data, ...rest);
    (realWrite as (...args: unknown[]) => number)(fd, data, 0, 512);
    throw full();
  }) as typeof fs.writeSync);
  try { return await run(); } finally { file.mockRestore(); write.mockRestore(); }
}

describe('files restore on a disk that fills', () => {
  test('a write that fails part way leaves no file at the path, and keeps the pointer and the stored object', async () => {
    const f = fixture();
    const lines = await onFullDisk(() => restore(f));
    expect(fs.existsSync(f.file)).toBe(false);
    expect(fs.readdirSync(f.dir)).toEqual(['scan.pdf.redirect.yaml']);
    expect(fs.readFileSync(join(f.store, 'scan.pdf')).equals(STORED)).toBe(true);
    expect(lines.join('\n')).toContain('Restored 0 files. 1 failed.');
  });

  test('the failure names the file and the cause', async () => {
    const f = fixture();
    const lines = await onFullDisk(() => restore(f));
    const failure = lines.find(line => line.includes('Failed to restore'))!;
    expect(failure).toContain(f.file);
    expect(failure).toContain('ENOSPC');
  });

  test('a file already at the path keeps its bytes when the write fails', async () => {
    const f = fixture();
    const earlier = Buffer.alloc(900, 3);
    fs.writeFileSync(f.file, earlier);
    await onFullDisk(() => restore(f));
    expect(fs.readFileSync(f.file).equals(earlier)).toBe(true);
    expect(fs.existsSync(f.pointer)).toBe(true);
  });

  test('once there is space, the same command restores the exact bytes and removes the pointer', async () => {
    const f = fixture();
    await onFullDisk(() => restore(f));
    const lines = await restore(f);
    expect(fs.readFileSync(f.file).equals(STORED)).toBe(true);
    expect(fs.existsSync(f.pointer)).toBe(false);
    expect(lines.join('\n')).toContain('Restored 1 files.');
  });
});
