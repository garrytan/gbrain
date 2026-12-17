/**
 * A page lock whose file is created but cannot be written (a full disk) must not stay behind: its fresh mtime reads as a
 * live holder, and the page would refuse every writer for the lock's five-minute TTL after the disk has space again.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquirePageLock } from '../src/core/page-lock.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function lockRoot(): string {
  const root = fs.mkdtempSync(join(tmpdir(), 'gbrain-page-lock-fault-'));
  roots.push(root);
  return root;
}

/** The lock file is created and then its bytes are refused with `code`, whether it is written by path or by descriptor. */
async function refusingWrites<T>(code: string, run: () => Promise<T>): Promise<T> {
  const real = fs.writeFileSync;
  const spy = spyOn(fs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, data: never, options?: never) => {
    if (typeof data !== 'string' || !(data as string).startsWith(`${process.pid}\n`)) return real(target, data, options);
    if (typeof target === 'string') fs.closeSync(fs.openSync(target, 'wx'));
    throw Object.assign(new Error(`${code}: injected, write`), { code, syscall: 'write' });
  }) as typeof fs.writeFileSync);
  try { return await run(); } finally { spy.mockRestore(); }
}

describe('page lock on a disk that cannot take the lock file', () => {
  for (const code of ['ENOSPC', 'EDQUOT', 'EIO']) {
    test(`${code}: the cause is reported, no lock file stays, and the page locks at once afterwards`, async () => {
      const root = lockRoot();
      await expect(refusingWrites(code, () => acquirePageLock('notes/lease', { lockRoot: root }))).rejects.toMatchObject({ code });
      expect(fs.readdirSync(root)).toEqual([]);
      const handle = await acquirePageLock('notes/lease', { lockRoot: root });
      expect(handle).not.toBeNull();
      await handle!.release();
    });
  }

  test('a lock another writer holds is neither taken nor removed', async () => {
    const root = lockRoot();
    const held = await acquirePageLock('notes/lease', { lockRoot: root });
    const before = fs.readdirSync(root);
    expect(await refusingWrites('ENOSPC', () => acquirePageLock('notes/lease', { lockRoot: root }))).toBeNull();
    expect(fs.readdirSync(root)).toEqual(before);
    await held!.release();
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
