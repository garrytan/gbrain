/**
 * A PGLite open that fails because the disk takes no writes (full, read-only) looks like a torn WAL: the wasm runtime
 * aborts. Automatic repair must not run there. It would fail for the same reason, and a failed automatic repair is
 * recorded, after which the brain refuses every open, space or no space, until the user approves a destructive repair.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPgliteInitErrorMessage } from '../src/core/pglite-engine.ts';
import { attemptWalRepairAndRetry, listRepairBackups, readRepairFailedMarker, readRepairSidecar, recordFailedAutoRepair } from '../src/core/pglite-repair.ts';
import { crc32c, xlogFileName } from '../src/core/pglite-resetwal.ts';
import { withEnv } from './helpers/with-env.ts';

const SEG_SIZE = 1024 * 1024;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

/** A synthetic PG17 layout that automatic WAL repair accepts. */
function dataDir(): string {
  const root = fs.mkdtempSync(join(tmpdir(), 'gbrain-wal-unwritable-'));
  roots.push(root);
  const dir = join(root, 'brain.pglite');
  for (const sub of ['global', 'base', join('pg_wal', 'archive_status')]) fs.mkdirSync(join(dir, sub), { recursive: true });
  fs.writeFileSync(join(dir, 'PG_VERSION'), '17\n');
  const control = Buffer.alloc(8192);
  control.writeBigUInt64LE(0x1122334455667788n, 0);
  control.writeUInt32LE(1700, 8);
  control.writeUInt32LE(1, 48);
  control.writeUInt32LE(8192, 224);
  control.writeUInt32LE(SEG_SIZE, 228);
  control.writeBigUInt64LE(3n * BigInt(SEG_SIZE) + 40n, 40);
  control.writeUInt32LE(crc32c([control.subarray(0, 288)]), 288);
  fs.writeFileSync(join(dir, 'global', 'pg_control'), control);
  fs.writeFileSync(join(dir, 'pg_wal', xlogFileName(1, 3n, SEG_SIZE)), Buffer.alloc(2048, 0xaa));
  return dir;
}

function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[path] = Bun.hash(fs.readFileSync(path)).toString();
  }
  return files;
}

/** Files can be created inside the data dir, but writing their bytes fails with `code`, as on a full disk. */
async function refusingWrites<T>(dir: string, code: string, run: () => Promise<T>): Promise<T> {
  const probes = new Set<number>();
  const realOpen = fs.openSync, realWrite = fs.writeSync;
  const open = spyOn(fs, 'openSync').mockImplementation(((path: fs.PathLike, ...rest: never[]) => {
    const fd = (realOpen as (...args: unknown[]) => number)(path, ...rest);
    if (String(path).startsWith(join(dir, '.gbrain-write-probe-'))) probes.add(fd);
    return fd;
  }) as typeof fs.openSync);
  const write = spyOn(fs, 'writeSync').mockImplementation(((fd: number, ...rest: never[]) => {
    if (probes.has(fd)) throw Object.assign(new Error(`${code}: injected, write`), { code, syscall: 'write' });
    return (realWrite as (...args: unknown[]) => number)(fd, ...rest);
  }) as typeof fs.writeSync);
  try { return await run(); } finally { open.mockRestore(); write.mockRestore(); }
}

const open = (dir: string, retry: () => Promise<string>) =>
  withEnv({ GBRAIN_PGLITE_WAL_REPAIR: undefined }, () => attemptWalRepairAndRetry(dir, retry));
const aborts = () => Promise.reject(new Error('Aborted(). Build with -sASSERTIONS for more info.'));

describe('automatic WAL repair on a disk that takes no writes', () => {
  for (const code of ['ENOSPC', 'EDQUOT', 'EROFS', 'EIO']) {
    test(`${code}: does not touch the data dir, records nothing and names the cause`, async () => {
      const dir = dataDir();
      const before = snapshot(dir);
      let retries = 0;
      const attempt = await refusingWrites(dir, code, () => open(dir, () => { retries++; return aborts(); }));
      expect(attempt.status).toBe('skipped');
      expect(attempt).toMatchObject({ reason: 'disk-unwritable' });
      expect((attempt as { detail: string }).detail).toContain(code);
      expect(retries).toBe(0);
      expect(snapshot(dir)).toEqual(before);
      expect(listRepairBackups(dir)).toEqual([]);
      expect(readRepairSidecar(dir).attempts).toEqual([]);
      expect(recordFailedAutoRepair(dir, 'skipped-unwritable', undefined, 'Aborted()')).toBeNull();
      expect(readRepairFailedMarker(dir)).toBeNull();
    });
  }

  test('once the disk takes writes again, a brain that still fails to open gets the automatic repair', async () => {
    const dir = dataDir();
    await refusingWrites(dir, 'ENOSPC', () => open(dir, aborts));
    let retries = 0;
    const attempt = await open(dir, async () => { retries++; return 'opened'; });
    expect(attempt).toMatchObject({ status: 'repaired', db: 'opened' });
    expect(retries).toBe(1);
  });

  test('on a healthy disk a failed repair is still recorded', async () => {
    const dir = dataDir();
    const attempt = await open(dir, aborts);
    expect(attempt.status).toBe('failed');
    expect(recordFailedAutoRepair(dir, 'failed-restored', undefined, 'Aborted()')).not.toBeNull();
  });

  test('the probe leaves no file behind', async () => {
    const dir = dataDir();
    await refusingWrites(dir, 'ENOSPC', () => open(dir, aborts));
    expect(fs.readdirSync(dir).filter(name => name.startsWith('.gbrain-write-probe-'))).toEqual([]);
  });

  test('the message leads with the disk and does not send the user to a repair or a reinit', () => {
    const message = buildPgliteInitErrorMessage('wasm-abort', 'Aborted()', 'linux',
      { repair: 'skipped-unwritable', detail: 'The disk holding /brains/example is not taking writes (ENOSPC).' });
    expect(message).toContain('not taking writes (ENOSPC)');
    expect(message).not.toContain('pglite-repair');
    expect(message).not.toContain('reinit-pglite');
    expect(message).not.toContain('corrupt');
  });
});
