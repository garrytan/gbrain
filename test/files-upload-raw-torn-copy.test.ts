/**
 * `gbrain files upload-raw` banks a small file into the page's `.raw/` folder. Banking a new version under the same name
 * replaces the earlier one, so a copy that fails part way (a full disk) must leave the earlier bytes in place, never a
 * truncated file. Synthetic bytes only.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'gbrain-upload-raw-torn-')));
const repo = join(home, 'repo');
let engine: PGLiteEngine;
const V1 = Buffer.alloc(4096, 1), V2 = Buffer.alloc(8192, 2);
const banked = () => join(repo, 'notes', '.raw', 'lease', 'lease.pdf');

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  fs.mkdirSync(repo);
  await engine.setConfig('sync.repo_path', repo);
  await engine.putPage('notes/lease', { type: 'note', title: 'Lease', compiled_truth: 'Synthetic lease page.' });
}, 120_000);
afterAll(async () => {
  await engine.disconnect();
  fs.rmSync(home, { recursive: true, force: true });
});

async function bank(version: string, bytes: Buffer): Promise<void> {
  const dir = join(home, version);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, 'lease.pdf'), bytes);
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await withEnv({ GBRAIN_HOME: home }, () => runFiles(engine, ['upload-raw', join(dir, 'lease.pdf'), '--page', 'notes/lease']));
  } finally { log.mockRestore(); }
}

/** The disk takes the first 512 bytes of the copy and then is full. */
async function onFullDisk<T>(run: () => Promise<T>): Promise<T> {
  const real = fs.copyFileSync;
  const spy = spyOn(fs, 'copyFileSync').mockImplementation(((_from: fs.PathLike, to: fs.PathLike) => {
    fs.writeFileSync(to, V2.subarray(0, 512));
    throw Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC', syscall: 'copyfile' });
  }) as typeof real);
  try { return await run(); } finally { spy.mockRestore(); }
}
const recordedSize = async () => Number((await engine.executeRaw<{ size_bytes: string }>(
  `SELECT size_bytes::text FROM files WHERE filename = 'lease.pdf'`))[0]?.size_bytes);

describe('files upload-raw on a disk that fills', () => {
  test('a first copy that fails part way leaves nothing in the .raw folder and records no file', async () => {
    await expect(onFullDisk(() => bank('v2', V2))).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(fs.readdirSync(join(repo, 'notes', '.raw', 'lease'))).toEqual([]);
    expect(await engine.executeRaw(`SELECT 1 FROM files WHERE filename = 'lease.pdf'`)).toEqual([]);
  });

  test('a new version whose copy fails part way leaves the banked version and its record as they were', async () => {
    await bank('v1', V1);
    await expect(onFullDisk(() => bank('v2', V2))).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(fs.readFileSync(banked()).equals(V1)).toBe(true);
    expect(fs.readdirSync(join(repo, 'notes', '.raw', 'lease'))).toEqual(['lease.pdf']);
    expect(await recordedSize()).toBe(V1.length);
  });

  test('once there is space, the same command replaces the banked version', async () => {
    await bank('v2', V2);
    expect(fs.readFileSync(banked()).equals(V2)).toBe(true);
    expect(fs.readdirSync(join(repo, 'notes', '.raw', 'lease'))).toEqual(['lease.pdf']);
    expect(await recordedSize()).toBe(V2.length);
  });
});
