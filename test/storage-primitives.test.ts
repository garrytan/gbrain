import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'fs';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { execFileSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import type { S3Client } from '@aws-sdk/client-s3';
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
  createStorage,
  isStorageAlreadyExistsError,
  isStorageNotPrivateError,
  isStorageObjectTooLargeError,
  prefixedStorage,
  readBoundedStream,
  StorageAlreadyExistsError,
  StorageNotPrivateError,
  StorageObjectTooLargeError,
  type StorageBackend,
} from '../src/core/storage.ts';
import { LocalStorage } from '../src/core/storage/local.ts';
import { S3Storage } from '../src/core/storage/s3.ts';
import { SupabaseStorage, type FetchImpl } from '../src/core/storage/supabase.ts';

const IS_POSIX = process.platform !== 'win32';
const S3_CONFIG = { backend: 's3' as const, bucket: 'traces-bucket' };
const SUPABASE_URL = 'https://acme-example.supabase.co';
const SUPABASE_BUCKET = 'traces';
const SUPABASE_CONFIG = {
  backend: 'supabase' as const,
  bucket: SUPABASE_BUCKET,
  projectUrl: SUPABASE_URL,
  serviceRoleKey: 'sr-test-key',
};

function stubS3Client(
  handler: (command: any, options?: { abortSignal?: AbortSignal }) => Promise<any>,
): { client: S3Client; sent: Array<{ command: any; options?: { abortSignal?: AbortSignal } }> } {
  const sent: Array<{ command: any; options?: { abortSignal?: AbortSignal } }> = [];
  const client = {
    send: async (command: any, options?: { abortSignal?: AbortSignal }) => {
      sent.push({ command, options });
      return handler(command, options);
    },
    config: {
      region: async () => 'us-east-1',
    },
  } as unknown as S3Client;
  return { client, sent };
}

function awsError(name: string, httpStatusCode?: number) {
  return Object.assign(new Error(`${name} error`), {
    name,
    ...(httpStatusCode !== undefined ? { $metadata: { httpStatusCode } } : {}),
  });
}

function listPartialFiles(dir: string): string[] {
  const found: string[] = [];
  if (!existsSync(dir)) return found;
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.partial')) found.push(full);
    }
  };
  walk(dir);
  return found;
}

describe('LocalStorage privateMode', () => {
  let suiteRoot: string;

  beforeAll(() => {
    suiteRoot = mkdtempSync(join(tmpdir(), 'gbrain-priv-suite-'));
  });

  afterAll(() => {
    rmSync(suiteRoot, { recursive: true, force: true });
  });

  test('enforces 0700 on created base and nested directories and 0600 atomic writes in upload and uploadFile', async () => {
    const base = join(suiteRoot, 'store-nested', 'traces');
    const storage = new LocalStorage(base, { privateMode: true });

    if (IS_POSIX) {
      expect(statSync(join(suiteRoot, 'store-nested')).mode & 0o777).toBe(0o700);
      expect(statSync(base).mode & 0o777).toBe(0o700);
    }

    await storage.upload('ns-1/2026-12-08/seg.bin', Buffer.from('secret-trace'));
    const uploadedPath = join(base, 'ns-1/2026-12-08/seg.bin');
    expect(readFileSync(uploadedPath, 'utf8')).toBe('secret-trace');
    expect(listPartialFiles(base)).toEqual([]);
    if (IS_POSIX) {
      expect(statSync(join(base, 'ns-1')).mode & 0o777).toBe(0o700);
      expect(statSync(join(base, 'ns-1/2026-12-08')).mode & 0o777).toBe(0o700);
      expect(statSync(uploadedPath).mode & 0o777).toBe(0o600);
    }

    // Overwriting a looser existing file still enforces 0600 in privateMode
    if (IS_POSIX) chmodSync(uploadedPath, 0o644);
    await storage.upload('ns-1/2026-12-08/seg.bin', Buffer.from('updated-secret'));
    expect(readFileSync(uploadedPath, 'utf8')).toBe('updated-secret');
    if (IS_POSIX) expect(statSync(uploadedPath).mode & 0o777).toBe(0o600);

    // uploadFile also enforces 0700 subdirs and 0600 atomic writes (not preserving looser mode)
    const srcFile = join(suiteRoot, 'src-payload.bin');
    writeFileSync(srcFile, 'from-disk-payload', { mode: 0o644 });
    if (IS_POSIX) chmodSync(srcFile, 0o644);
    const sha = createHash('sha256').update('from-disk-payload').digest('hex');

    await storage.uploadFile('ns-2/sub/from-file.bin', srcFile, 'application/octet-stream', sha);
    const destFile = join(base, 'ns-2/sub/from-file.bin');
    expect(readFileSync(destFile, 'utf8')).toBe('from-disk-payload');
    expect(listPartialFiles(base)).toEqual([]);
    if (IS_POSIX) {
      expect(statSync(join(base, 'ns-2')).mode & 0o777).toBe(0o700);
      expect(statSync(join(base, 'ns-2/sub')).mode & 0o777).toBe(0o700);
      expect(statSync(destFile).mode & 0o777).toBe(0o600);
    }

    // Overwriting a looser file via uploadFile tightens it to 0600 in privateMode
    if (IS_POSIX) chmodSync(destFile, 0o644);
    await storage.uploadFile('ns-2/sub/from-file.bin', srcFile, 'application/octet-stream', sha);
    if (IS_POSIX) expect(statSync(destFile).mode & 0o777).toBe(0o600);
  });

  test('cleans up .partial staging files on upload and uploadFile errors', async () => {
    const base = join(suiteRoot, 'cleanup-store');
    const storage = new LocalStorage(base, { privateMode: true });

    // Force renameSync failure in upload() by placing a directory at the target key
    mkdirSync(join(base, 'occupied-dir'), { recursive: true, mode: 0o700 });
    await expect(storage.upload('occupied-dir', Buffer.from('boom'))).rejects.toThrow();
    expect(listPartialFiles(base)).toEqual([]);

    // Force sha256 mismatch failure in uploadFile()
    const srcFile = join(suiteRoot, 'mismatch-src.bin');
    writeFileSync(srcFile, 'actual-bytes');
    await expect(storage.uploadFile('clean/key.bin', srcFile, 'application/octet-stream', '0'.repeat(64)))
      .rejects.toThrow(/changed during the upload/);
    expect(existsSync(join(base, 'clean/key.bin'))).toBe(false);
    expect(listPartialFiles(base)).toEqual([]);

    // Force missing source file failure in uploadFile()
    await expect(storage.uploadFile('clean/missing.bin', join(suiteRoot, 'does-not-exist.bin'))).rejects.toThrow();
    expect(listPartialFiles(base)).toEqual([]);
  });

  test('tightens an existing non-world-writable base directory (0755) to 0700 under a private parent', () => {
    if (!IS_POSIX) return;
    const base = join(suiteRoot, 'existing-755');
    mkdirSync(base, { mode: 0o755 });
    chmodSync(base, 0o755);
    expect(statSync(base).mode & 0o777).toBe(0o755);

    new LocalStorage(base, { privateMode: true });
    expect(statSync(base).mode & 0o777).toBe(0o700);
  });

  test('refuses world-writable base paths (/tmp, /var/tmp, mode & 0o002, uncreated path in /tmp, symlinks)', async () => {
    if (!IS_POSIX) return;

    // 1. /tmp directly
    let caught: unknown;
    try {
      new LocalStorage('/tmp', { privateMode: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(StorageNotPrivateError);
    expect(isStorageNotPrivateError(caught)).toBe(true);

    // 2. /var/tmp directly
    if (existsSync('/var/tmp')) {
      expect(() => new LocalStorage('/var/tmp', { privateMode: true })).toThrow(StorageNotPrivateError);
    }

    // 3. Uncreated path directly inside /tmp (nearest ancestor is world-writable)
    const uncreatedInTmp = join('/tmp', `gbrain-priv-uncreated-${randomBytes(8).toString('hex')}`);
    expect(() => new LocalStorage(uncreatedInTmp, { privateMode: true })).toThrow(StorageNotPrivateError);
    expect(existsSync(uncreatedInTmp)).toBe(false);

    // 4. Existing world-writable directory (mode 0o777 and 0o702)
    const openDir = join(suiteRoot, 'world-writable-777');
    mkdirSync(openDir);
    chmodSync(openDir, 0o777);
    expect(() => new LocalStorage(openDir, { privateMode: true })).toThrow(StorageNotPrivateError);

    const bit2Dir = join(suiteRoot, 'world-writable-702');
    mkdirSync(bit2Dir);
    chmodSync(bit2Dir, 0o702);
    expect(() => new LocalStorage(bit2Dir, { privateMode: true })).toThrow(StorageNotPrivateError);

    // 5. Uncreated child of a world-writable directory
    expect(() => new LocalStorage(join(openDir, 'child'), { privateMode: true })).toThrow(StorageNotPrivateError);

    // 6. Existing non-private (0o755) directory directly under /tmp
    const looseInTmp = join('/tmp', `gbrain-priv-loose-${randomBytes(8).toString('hex')}`);
    mkdirSync(looseInTmp, { mode: 0o755 });
    chmodSync(looseInTmp, 0o755);
    try {
      expect(() => new LocalStorage(looseInTmp, { privateMode: true })).toThrow(StorageNotPrivateError);
    } finally {
      rmSync(looseInTmp, { recursive: true, force: true });
    }

    // 7. Symlink pointing to /tmp
    const symToTmp = join(suiteRoot, 'link-to-tmp');
    symlinkSync('/tmp', symToTmp);
    expect(() => new LocalStorage(symToTmp, { privateMode: true })).toThrow(StorageNotPrivateError);

    // 8. Symlink living inside /tmp pointing to a safe 0700 dir
    const safeTarget = join(suiteRoot, 'safe-target');
    mkdirSync(safeTarget, { mode: 0o700 });
    const symInTmp = join('/tmp', `gbrain-priv-sym-${randomBytes(8).toString('hex')}`);
    symlinkSync(safeTarget, symInTmp);
    try {
      expect(() => new LocalStorage(symInTmp, { privateMode: true })).toThrow(StorageNotPrivateError);
    } finally {
      rmSync(symInTmp, { force: true });
    }

    // 9. Filesystem root '/' is refused before changing permissions
    expect(() => new LocalStorage('/', { privateMode: true })).toThrow(StorageNotPrivateError);

    // 10. Existing 0o700 dir inside a world-writable ancestor WITHOUT sticky bit (1 or 2 levels up) is refused
    const nonStickyParent = join(suiteRoot, 'non-sticky-parent');
    mkdirSync(nonStickyParent);
    chmodSync(nonStickyParent, 0o777);
    const childUnderNonSticky = join(nonStickyParent, 'priv-child');
    mkdirSync(childUnderNonSticky, { mode: 0o700 });
    chmodSync(childUnderNonSticky, 0o700);
    expect(() => new LocalStorage(childUnderNonSticky, { privateMode: true })).toThrow(StorageNotPrivateError);
    const nestedUnderNonSticky = join(childUnderNonSticky, 'deep-leaf');
    mkdirSync(nestedUnderNonSticky, { mode: 0o700 });
    chmodSync(nestedUnderNonSticky, 0o700);
    expect(() => new LocalStorage(nestedUnderNonSticky, { privateMode: true })).toThrow(StorageNotPrivateError);

    // 10a. Non-sticky group-writable ancestor (0o770) is refused for both existing and uncreated roots
    const groupWritableParent = join(suiteRoot, 'group-writable-770');
    mkdirSync(groupWritableParent);
    chmodSync(groupWritableParent, 0o770);
    const childUnderGroup = join(groupWritableParent, 'priv-child');
    mkdirSync(childUnderGroup, { mode: 0o700 });
    chmodSync(childUnderGroup, 0o700);
    expect(() => new LocalStorage(childUnderGroup, { privateMode: true })).toThrow(StorageNotPrivateError);
    expect(() => new LocalStorage(join(groupWritableParent, 'uncreated-child'), { privateMode: true })).toThrow(StorageNotPrivateError);
    const symInGroup = join(groupWritableParent, 'sym-to-safe');
    symlinkSync(safeTarget, symInGroup);
    expect(() => new LocalStorage(symInGroup, { privateMode: true })).toThrow(StorageNotPrivateError);

    // 10b. Existing 0o700 dir inside a world-writable parent WITH sticky bit (0o1777) is accepted
    const stickyParent = join(suiteRoot, 'sticky-parent');
    mkdirSync(stickyParent);
    chmodSync(stickyParent, 0o1777);
    const childUnderSticky = join(stickyParent, 'priv-child');
    mkdirSync(childUnderSticky, { mode: 0o700 });
    chmodSync(childUnderSticky, 0o700);
    expect(() => new LocalStorage(childUnderSticky, { privateMode: true })).not.toThrow();

    // 10c. Ancestor owned by another unprivileged user (0o755 or 0o1777) is refused,
    // while a root-owned (uid 0) 0o755 ancestor is accepted.
    const foreignParent = join(suiteRoot, 'foreign-parent-755');
    mkdirSync(foreignParent, { mode: 0o755 });
    chmodSync(foreignParent, 0o755);
    const leafUnderForeign = join(foreignParent, 'my-0700-store');
    mkdirSync(leafUnderForeign, { mode: 0o700 });
    chmodSync(leafUnderForeign, 0o700);
    const symInForeign = join(foreignParent, 'sym-to-safe');
    symlinkSync(safeTarget, symInForeign);
    const foreignParentReal = realpathSync(foreignParent);
    const realStatSync = fs.statSync;
    const myUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const foreignUid = myUid === 0 ? 65534 : myUid + 1;
    let fakeUid = foreignUid;
    const statSpy = spyOn(fs, 'statSync').mockImplementation(((p: Parameters<typeof fs.statSync>[0], opts?: any) => {
      const st = realStatSync(p, opts);
      if (st && (String(p) === foreignParent || String(p) === foreignParentReal)) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: fakeUid });
      }
      return st;
    }) as typeof fs.statSync);
    try {
      expect(() => new LocalStorage(leafUnderForeign, { privateMode: true })).toThrow(StorageNotPrivateError);
      expect(() => new LocalStorage(join(foreignParent, 'uncreated-child'), { privateMode: true })).toThrow(StorageNotPrivateError);
      expect(() => new LocalStorage(symInForeign, { privateMode: true })).toThrow(StorageNotPrivateError);

      // Positive control: root-owned (uid 0) 0o755 ancestor is trusted
      fakeUid = 0;
      expect(() => new LocalStorage(leafUnderForeign, { privateMode: true })).not.toThrow();
    } finally {
      statSpy.mockRestore();
    }

    // 11. createStorage with privateMode: true and omitted localPath refuses
    await expect(createStorage({ backend: 'local', bucket: 'traces', privateMode: true }))
      .rejects.toBeInstanceOf(StorageNotPrivateError);
  });

  test('non-private mode preserves existing behavior (accepts world-writable root and preserves existing file mode on uploadFile)', async () => {
    const openDir = join(suiteRoot, 'non-private-open');
    mkdirSync(openDir);
    if (IS_POSIX) chmodSync(openDir, 0o777);

    const storage = new LocalStorage(openDir);
    await storage.upload('a.txt', Buffer.from('first'));
    const target = join(openDir, 'a.txt');
    if (IS_POSIX) chmodSync(target, 0o640);

    const src = join(suiteRoot, 'non-private-src.txt');
    writeFileSync(src, 'second');
    await storage.uploadFile('a.txt', src);
    expect(readFileSync(target, 'utf8')).toBe('second');
    if (IS_POSIX) expect(statSync(target).mode & 0o777).toBe(0o640);
  });
});

describe('LocalStorage uploadExclusive, downloadBounded, listWithMeta', () => {
  let root: string;
  let storage: LocalStorage;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-local-prim-'));
    storage = new LocalStorage(root, { privateMode: true });
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('uploadExclusive creates once, accepts sliced Uint8Array, and throws StorageAlreadyExistsError on collision', async () => {
    const backing = new Uint8Array([0, 1, 65, 66, 67, 255]);
    const slice = backing.subarray(2, 5); // 'ABC'

    await storage.uploadExclusive('leases/owner.json', slice, 'application/json');
    expect((await storage.download('leases/owner.json')).toString('utf8')).toBe('ABC');
    expect(listPartialFiles(root)).toEqual([]);
    if (IS_POSIX) expect(statSync(join(root, 'leases/owner.json')).mode & 0o777).toBe(0o600);

    let err: unknown;
    try {
      await storage.uploadExclusive('leases/owner.json', Buffer.from('INTRUDER'));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StorageAlreadyExistsError);
    expect(isStorageAlreadyExistsError(err)).toBe(true);
    expect((err as StorageAlreadyExistsError).code).toBe('storage_already_exists');
    // Original content untouched and zero .partial leftovers
    expect((await storage.download('leases/owner.json')).toString('utf8')).toBe('ABC');
    expect(listPartialFiles(root)).toEqual([]);
  });

  test('uploadExclusive allows exactly one winner under concurrent claims', async () => {
    const writers = Array.from({ length: 8 }, (_, i) =>
      storage.uploadExclusive('leases/raced.json', Buffer.from(`writer-${i}`)),
    );
    const settled = await Promise.allSettled(writers);
    const winners = settled.filter(r => r.status === 'fulfilled');
    const losers = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(winners.length).toBe(1);
    expect(losers.length).toBe(7);
    for (const loser of losers) {
      expect(isStorageAlreadyExistsError(loser.reason)).toBe(true);
    }
    const stored = (await storage.download('leases/raced.json')).toString('utf8');
    expect(stored).toMatch(/^writer-[0-7]$/);
    expect(listPartialFiles(root)).toEqual([]);
  });

  test('uploadExclusive rejects cleanly without leaving partial files when hardlinks are unsupported (ENOTSUP)', async () => {
    const linkSpy = spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('Operation not supported'), { code: 'ENOTSUP' });
    });
    try {
      await expect(storage.uploadExclusive('leases/no-hardlink.json', Buffer.from('first-writer')))
        .rejects.toThrow('requires filesystem hardlink support');
      expect(linkSpy).toHaveBeenCalledTimes(1);
      expect(existsSync(join(root, 'leases/no-hardlink.json'))).toBe(false);
      expect(listPartialFiles(root)).toEqual([]);
    } finally {
      linkSpy.mockRestore();
    }
  });

  test('private upload and uploadExclusive handle 240-byte basenames without exceeding NAME_MAX', async () => {
    const longName = 'long/' + 'x'.repeat(236) + '.zst';
    await storage.uploadExclusive(longName, Buffer.from('exclusive-long'));
    expect((await storage.downloadBounded(longName, 64)).toString('utf8')).toBe('exclusive-long');
    await storage.upload(longName, Buffer.from('updated-long'));
    expect((await storage.downloadBounded(longName, 64)).toString('utf8')).toBe('updated-long');
    expect(listPartialFiles(root)).toEqual([]);
  });

  test('uploadExclusive blocks traversal and root keys', async () => {
    await expect(storage.uploadExclusive('../escape.txt', Buffer.from('x'))).rejects.toThrow('Path traversal blocked');
    await expect(storage.uploadExclusive('', Buffer.from('x'))).rejects.toThrow('Invalid storage key');
    await expect(storage.uploadExclusive('.', Buffer.from('x'))).rejects.toThrow('Invalid storage key');
  });

  test('downloadBounded enforces exact cap without reading full over-cap file into memory', async () => {
    const payload = Buffer.alloc(4096, 0x42);
    await storage.upload('bounded/four-kb.bin', payload);
    await storage.upload('bounded/empty.bin', Buffer.alloc(0));

    // Exact boundary and under-cap succeed
    expect(await storage.downloadBounded('bounded/four-kb.bin', 4096)).toEqual(payload);
    expect(await storage.downloadBounded('bounded/four-kb.bin', 8192)).toEqual(payload);
    expect(await storage.downloadBounded('bounded/empty.bin', 0)).toEqual(Buffer.alloc(0));

    // Over-cap fails cleanly before reading
    const readFileSpy = spyOn(fs, 'readFileSync');
    let err: unknown;
    try {
      await storage.downloadBounded('bounded/four-kb.bin', 1024);
    } catch (e) {
      err = e;
    } finally {
      readFileSpy.mockRestore();
    }
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(StorageObjectTooLargeError);
    expect(isStorageObjectTooLargeError(err)).toBe(true);
    expect((err as StorageObjectTooLargeError).code).toBe('storage_object_too_large');
    expect((err as StorageObjectTooLargeError).maxBytes).toBe(1024);
    expect((err as StorageObjectTooLargeError).actualBytes).toBe(4096);

    // 1 byte over 0 cap fails
    await storage.upload('bounded/one.bin', Buffer.from('a'));
    await expect(storage.downloadBounded('bounded/one.bin', 0)).rejects.toBeInstanceOf(StorageObjectTooLargeError);

    // Missing file, invalid maxBytes, traversal
    await expect(storage.downloadBounded('bounded/nope.bin', 100)).rejects.toThrow('not found');
    await expect(storage.downloadBounded('bounded/one.bin', -1)).rejects.toThrow(RangeError);
    await expect(storage.downloadBounded('bounded/one.bin', Number.NaN)).rejects.toThrow(RangeError);
    await expect(storage.downloadBounded('bounded/one.bin', 1.5)).rejects.toThrow(RangeError);
    await expect(storage.downloadBounded('../etc/passwd', 100)).rejects.toThrow('Path traversal blocked');
  });

  test('listWithMeta walks recursively with exact size and mtimeMs and enforces slash boundaries', async () => {
    await storage.upload('traces/ns-1/2026-12-07/a.zst', Buffer.from('aaa'));
    await storage.upload('traces/ns-1/2026-12-08/conv-1/b.zst', Buffer.from('bbbbb'));
    await storage.upload('traces/ns-10/2026-12-08/sibling.zst', Buffer.from('sibling'));

    const entries = await storage.listWithMeta('traces/ns-1');
    expect(entries.map(e => e.key)).toEqual([
      'traces/ns-1/2026-12-07/a.zst',
      'traces/ns-1/2026-12-08/conv-1/b.zst',
    ]);
    const stA = statSync(join(root, 'traces/ns-1/2026-12-07/a.zst'));
    const stB = statSync(join(root, 'traces/ns-1/2026-12-08/conv-1/b.zst'));
    expect(entries[0]).toEqual({ key: 'traces/ns-1/2026-12-07/a.zst', size: 3, lastModifiedMs: stA.mtimeMs });
    expect(entries[1]).toEqual({ key: 'traces/ns-1/2026-12-08/conv-1/b.zst', size: 5, lastModifiedMs: stB.mtimeMs });

    // Trailing slash produces identical keys (no double slash)
    const withSlash = await storage.listWithMeta('traces/ns-1/');
    expect(withSlash).toEqual(entries);

    // Empty prefix lists everything without leading slash
    const all = await storage.listWithMeta('');
    expect(all.some(e => e.key === 'traces/ns-1/2026-12-07/a.zst')).toBe(true);
    expect(all.some(e => e.key === 'traces/ns-10/2026-12-08/sibling.zst')).toBe(true);
    expect(all.every(e => !e.key.startsWith('/'))).toBe(true);

    // Missing prefix and file-as-prefix return []
    expect(await storage.listWithMeta('traces/missing')).toEqual([]);
    expect(await storage.listWithMeta('traces/ns-1/2026-12-07/a.zst')).toEqual([]);

    // Stray .gbrain-stage.<24hex>.partial files are skipped, while real dotfiles and staging-shaped directories remain listed
    writeFileSync(join(root, 'traces/ns-1/.gbrain-stage.0123456789abcdef01234567.partial'), 'in-flight');
    mkdirSync(join(root, 'traces/ns-1/.gbrain-stage.abcdef0123456789abcdef01.partial'), { mode: 0o700 });
    writeFileSync(join(root, 'traces/ns-1/.gbrain-stage.abcdef0123456789abcdef01.partial/real.zst'), 'ok');
    writeFileSync(join(root, 'traces/ns-1/.owner.json'), '{}');
    const afterPartial = await storage.listWithMeta('./traces/ns-1');
    expect(afterPartial.map(e => e.key)).toEqual([
      'traces/ns-1/.gbrain-stage.abcdef0123456789abcdef01.partial/real.zst',
      'traces/ns-1/.owner.json',
      'traces/ns-1/2026-12-07/a.zst',
      'traces/ns-1/2026-12-08/conv-1/b.zst',
    ]);

    // Traversal blocked
    await expect(storage.listWithMeta('../../etc')).rejects.toThrow('Path traversal blocked');
  });

  test('downloadBounded refuses symlinks, symlinked parent dirs, directories, and FIFOs without hanging', async () => {
    if (!IS_POSIX) return;
    const outsideDir = mkdtempSync(join(tmpdir(), 'gbrain-outside-sym-'));
    try {
      const secretFile = join(outsideDir, 'outside-secret.txt');
      writeFileSync(secretFile, 'do-not-read');

      // 1. Direct file symlink pointing outside root
      symlinkSync(secretFile, join(root, 'sym-outside.txt'));
      await expect(storage.downloadBounded('sym-outside.txt', 1024)).rejects.toThrow('Path traversal blocked');

      // 2. Direct file symlink pointing inside root is also refused via O_NOFOLLOW
      await storage.upload('sym-target-inside.txt', Buffer.from('inside'));
      symlinkSync(join(root, 'sym-target-inside.txt'), join(root, 'sym-inside.txt'));
      await expect(storage.downloadBounded('sym-inside.txt', 1024)).rejects.toThrow('Path traversal blocked');

      // 3. Symlinked parent directory pointing outside root or to sibling prefix inside root
      symlinkSync(outsideDir, join(root, 'sym-dir'));
      await expect(storage.downloadBounded('sym-dir/outside-secret.txt', 1024)).rejects.toThrow('Path traversal blocked');
      await expect(storage.listWithMeta('sym-dir')).rejects.toThrow('Path traversal blocked');
      await expect(storage.uploadExclusive('sym-dir/new.txt', Buffer.from('x'))).rejects.toThrow('Path traversal blocked');

      await storage.upload('tenant-b/secret.txt', Buffer.from('tenant-b-data'));
      mkdirSync(join(root, 'tenant-a'), { recursive: true, mode: 0o700 });
      symlinkSync(join(root, 'tenant-b'), join(root, 'tenant-a/pivot'));
      await expect(storage.downloadBounded('tenant-a/pivot/secret.txt', 1024)).rejects.toThrow('Path traversal blocked');
      await expect(storage.listWithMeta('tenant-a/pivot')).rejects.toThrow('Path traversal blocked');
      await expect(storage.uploadExclusive('tenant-a/pivot/pwn.txt', Buffer.from('x'))).rejects.toThrow('Path traversal blocked');
      await expect(storage.download('tenant-a/pivot/secret.txt')).rejects.toThrow('Path traversal blocked');
      await expect(storage.exists('tenant-a/pivot/secret.txt')).rejects.toThrow('Path traversal blocked');
      await expect(storage.delete('tenant-a/pivot/secret.txt')).rejects.toThrow('Path traversal blocked');
      await expect(storage.hashObject('tenant-a/pivot/secret.txt')).rejects.toThrow('Path traversal blocked');
      await expect(storage.uploadExclusive('traces/.gbrain-stage.0123456789abcdef01234567.partial', Buffer.from('x')))
        .rejects.toThrow('reserved staging filename');
      await expect(storage.download('traces/.gbrain-stage.0123456789abcdef01234567.partial'))
        .rejects.toThrow('reserved staging filename');
      await expect(storage.delete('traces/.gbrain-stage.0123456789abcdef01234567.partial'))
        .rejects.toThrow('reserved staging filename');

      // 4. Directory path rejected cleanly
      mkdirSync(join(root, 'sub-dir-only'), { recursive: true, mode: 0o700 });
      await expect(storage.downloadBounded('sub-dir-only', 1024)).rejects.toThrow('not a regular file');

      // 5. FIFO (named pipe) rejected immediately without blocking
      const fifoPath = join(root, 'trap.fifo');
      execFileSync('mkfifo', [fifoPath]);
      await expect(storage.downloadBounded('trap.fifo', 1024)).rejects.toThrow('not a regular file');
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('S3Storage uploadExclusive, downloadBounded, listWithMeta', () => {
  test('uploadExclusive pre-checks existing keys without sending PutObject (protects against IfNoneMatch-ignoring providers)', async () => {
    const { client, sent } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) return { ContentLength: 12, ETag: '"existing"' };
      throw new Error('Unexpected command: ' + cmd.constructor.name);
    });
    const storage = new S3Storage(S3_CONFIG, client);

    await expect(storage.uploadExclusive('traces/v1/ns-1/.owner.json', Buffer.from('{}')))
      .rejects.toBeInstanceOf(StorageAlreadyExistsError);
    expect(sent.length).toBe(1);
    expect(sent[0]!.command).toBeInstanceOf(HeadObjectCommand);
  });

  test('uploadExclusive sends IfNoneMatch: * + write-nonce Metadata and verifies read-back', async () => {
    let storedNonce: string | undefined;
    let headCount = 0;
    const { client, sent } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) {
        headCount++;
        if (headCount === 1) throw awsError('NotFound', 404);
        return { Metadata: { 'gbrain-write-nonce': storedNonce! }, ETag: '"etag-1"', ContentLength: 4 };
      }
      if (cmd instanceof PutObjectCommand) {
        expect(cmd.input.IfNoneMatch).toBe('*');
        expect(cmd.input.ContentType).toBe('application/json');
        storedNonce = cmd.input.Metadata?.['gbrain-write-nonce'];
        expect(storedNonce).toMatch(/^[0-9a-f]{32}$/);
        expect(Buffer.from(cmd.input.Body as Uint8Array).toString('utf8')).toBe('DATA');
        return { ETag: '"etag-1"' };
      }
      throw new Error('Unexpected command');
    });
    const storage = new S3Storage(S3_CONFIG, client);
    const backing = Buffer.from('XXDATAZZ');
    await storage.uploadExclusive('traces/v1/ns-1/.owner.json', backing.subarray(2, 6), 'application/json');
    expect(sent.map(s => s.command.constructor.name)).toEqual([
      'HeadObjectCommand',
      'PutObjectCommand',
      'HeadObjectCommand',
    ]);
  });

  test('uploadExclusive disambiguates 412 and 409 via HeadObject probe (incumbent, own SDK retry, or absent after delete)', async () => {
    // 1. 412 and 409 with another writer's incumbent -> StorageAlreadyExistsError
    for (const conflictErr of [awsError('PreconditionFailed', 412), awsError('ConditionalRequestConflict', 409)]) {
      let heads = 0;
      const { client } = stubS3Client(async cmd => {
        if (cmd instanceof HeadObjectCommand) {
          heads++;
          if (heads === 1) throw awsError('NotFound', 404);
          return { Metadata: { 'gbrain-write-nonce': 'incumbent-nonce' }, ContentLength: 1 };
        }
        if (cmd instanceof PutObjectCommand) throw conflictErr;
        throw new Error('Unexpected command');
      });
      await expect(new S3Storage(S3_CONFIG, client).uploadExclusive('k', Buffer.from('v')))
        .rejects.toBeInstanceOf(StorageAlreadyExistsError);
    }

    // 2. 412 and 409 after SDK retry of our OWN committed write -> succeeds when probe matches our nonce
    for (const conflictErr of [awsError('PreconditionFailed', 412), awsError('ConditionalRequestConflict', 409)]) {
      let heads = 0;
      let ourNonce: string | undefined;
      const { client } = stubS3Client(async cmd => {
        if (cmd instanceof HeadObjectCommand) {
          heads++;
          if (heads === 1) throw awsError('NotFound', 404);
          return { Metadata: { 'gbrain-write-nonce': ourNonce! }, ContentLength: 1 };
        }
        if (cmd instanceof PutObjectCommand) {
          ourNonce = cmd.input.Metadata?.['gbrain-write-nonce'];
          throw conflictErr;
        }
        throw new Error('Unexpected command');
      });
      await new S3Storage(S3_CONFIG, client).uploadExclusive('k', Buffer.from('v'));
    }

    // 3. 412 with 404 probe -> StorageAlreadyExistsError; 409 with 404 probe -> rethrows retryable 409
    const { client: c412 } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) throw awsError('NotFound', 404);
      if (cmd instanceof PutObjectCommand) throw awsError('PreconditionFailed', 412);
      throw new Error('Unexpected command');
    });
    await expect(new S3Storage(S3_CONFIG, c412).uploadExclusive('k', Buffer.from('v')))
      .rejects.toBeInstanceOf(StorageAlreadyExistsError);

    const { client: c409 } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) throw awsError('NotFound', 404);
      if (cmd instanceof PutObjectCommand) throw awsError('ConditionalRequestConflict', 409);
      throw new Error('Unexpected command');
    });
    let err409: unknown;
    try {
      await new S3Storage(S3_CONFIG, c409).uploadExclusive('k', Buffer.from('v'));
    } catch (e) {
      err409 = e;
    }
    expect(isStorageAlreadyExistsError(err409)).toBe(false);
    expect((err409 as Error).name).toBe('ConditionalRequestConflict');
  });

  test('uploadExclusive refuses when S3-compat provider ignores IfNoneMatch and read-back nonce mismatches', async () => {
    let headCalls = 0;
    const { client } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) {
        headCalls++;
        if (headCalls === 1) throw awsError('NotFound', 404);
        return { Metadata: { 'gbrain-write-nonce': 'other-writer-nonce' }, ContentLength: 5 };
      }
      if (cmd instanceof PutObjectCommand) return { ETag: '"e1"' };
      throw new Error('Unexpected command');
    });
    let err: unknown;
    try {
      await new S3Storage(S3_CONFIG, client).uploadExclusive('leases/claim', Buffer.from('claim'));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StorageAlreadyExistsError);
    expect((err as Error).message).toContain('write-nonce mismatch');
  });

  test('uploadExclusive falls back to bounded GetObject byte verify when provider strips Metadata', async () => {
    // Mismatch case: another writer overwrote with different payload and Metadata is stripped
    let headCalls = 0;
    const { client: mismatchClient } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) {
        headCalls++;
        if (headCalls === 1) throw awsError('NotFound', 404);
        return { ContentLength: 5 };
      }
      if (cmd instanceof PutObjectCommand) return {};
      if (cmd instanceof GetObjectCommand) {
        return { Body: Readable.from([Buffer.from('OTHER')]), ContentLength: 5 };
      }
      throw new Error('Unexpected command');
    });
    await expect(new S3Storage(S3_CONFIG, mismatchClient).uploadExclusive('leases/claim', Buffer.from('MINE!')))
      .rejects.toBeInstanceOf(StorageAlreadyExistsError);

    // Matching case: bytes match exactly when Metadata is stripped
    let headCalls2 = 0;
    const { client: matchClient } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) {
        headCalls2++;
        if (headCalls2 === 1) throw awsError('NotFound', 404);
        return { ContentLength: 5 };
      }
      if (cmd instanceof PutObjectCommand) return {};
      if (cmd instanceof GetObjectCommand) {
        return { Body: Readable.from([Buffer.from('MINE!')]), ContentLength: 5 };
      }
      throw new Error('Unexpected command');
    });
    await new S3Storage(S3_CONFIG, matchClient).uploadExclusive('leases/claim', Buffer.from('MINE!'));
  });

  test('uploadExclusive proceeds on pre-flight HeadObject 403 (AWS without s3:ListBucket) and maps 412+403 probe to StorageAlreadyExistsError', async () => {
    let storedNonce: string | undefined;
    let headCount = 0;
    const { client, sent } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) {
        headCount++;
        if (headCount === 1) throw awsError('Forbidden', 403);
        return { Metadata: { 'gbrain-write-nonce': storedNonce! }, ETag: '"ok"', ContentLength: 2 };
      }
      if (cmd instanceof PutObjectCommand) {
        expect(cmd.input.IfNoneMatch).toBe('*');
        storedNonce = cmd.input.Metadata?.['gbrain-write-nonce'];
        return { ETag: '"ok"' };
      }
      throw new Error('Unexpected command');
    });
    await new S3Storage(S3_CONFIG, client).uploadExclusive('traces/v1/ns-1/new.zst', Buffer.from('ok'));
    expect(sent.map(s => s.command.constructor.name)).toEqual([
      'HeadObjectCommand',
      'PutObjectCommand',
      'HeadObjectCommand',
    ]);

    // 412 PreconditionFailed followed by 403 probe still maps cleanly to StorageAlreadyExistsError
    const { client: c412Forbid } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) throw awsError('Forbidden', 403);
      if (cmd instanceof PutObjectCommand) throw awsError('PreconditionFailed', 412);
      throw new Error('Unexpected command');
    });
    await expect(new S3Storage(S3_CONFIG, c412Forbid).uploadExclusive('traces/v1/ns-1/dup.zst', Buffer.from('ok')))
      .rejects.toBeInstanceOf(StorageAlreadyExistsError);
  });

  test('uploadExclusive throws indeterminate error (not StorageAlreadyExistsError) when post-PUT read-back returns 404', async () => {
    // 1. Post-PUT HeadObject 404
    const { client: headMissing } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) throw awsError('NotFound', 404);
      if (cmd instanceof PutObjectCommand) return { ETag: '"e1"' };
      throw new Error('Unexpected command');
    });
    let err1: unknown;
    try {
      await new S3Storage(S3_CONFIG, headMissing).uploadExclusive('k', Buffer.from('v'));
    } catch (e) {
      err1 = e;
    }
    expect(isStorageAlreadyExistsError(err1)).toBe(false);
    expect((err1 as Error).message).toContain('indeterminate');

    // 2. Post-PUT GetObject fallback 404
    let heads = 0;
    const { client: getMissing } = stubS3Client(async cmd => {
      if (cmd instanceof HeadObjectCommand) {
        heads++;
        if (heads === 1) throw awsError('NotFound', 404);
        return { ContentLength: 1 };
      }
      if (cmd instanceof PutObjectCommand) return {};
      if (cmd instanceof GetObjectCommand) throw awsError('NoSuchKey', 404);
      throw new Error('Unexpected command');
    });
    let err2: unknown;
    try {
      await new S3Storage(S3_CONFIG, getMissing).uploadExclusive('k', Buffer.from('v'));
    } catch (e) {
      err2 = e;
    }
    expect(isStorageAlreadyExistsError(err2)).toBe(false);
    expect((err2 as Error).message).toContain('indeterminate');
  });

  test('uploadExclusive rethrows non-conflict errors (403, 500)', async () => {
    const { client } = stubS3Client(async () => {
      throw awsError('AccessDenied', 403);
    });
    let err: unknown;
    try {
      await new S3Storage(S3_CONFIG, client).uploadExclusive('k', Buffer.from('x'));
    } catch (e) {
      err = e;
    }
    expect(isStorageAlreadyExistsError(err)).toBe(false);
    expect((err as Error).message).toContain('AccessDenied');
  });

  test('downloadBounded aborts immediately on ContentLength > maxBytes without reading stream', async () => {
    let destroyed = false;
    let pulled = false;
    let signalRef: AbortSignal | undefined;
    const body = new Readable({
      read() {
        pulled = true;
        this.push(Buffer.alloc(1024));
      },
      destroy(err, cb) {
        destroyed = true;
        cb(err);
      },
    });
    const { client } = stubS3Client(async (_cmd, options) => {
      signalRef = options?.abortSignal;
      return { ContentLength: 5000, Body: body };
    });

    let err: unknown;
    try {
      await new S3Storage(S3_CONFIG, client).downloadBounded('big.zst', 1024);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StorageObjectTooLargeError);
    expect((err as StorageObjectTooLargeError).actualBytes).toBe(5000);
    expect(destroyed).toBe(true);
    expect(pulled).toBe(false);
    expect(signalRef?.aborted).toBe(true);
  });

  test('downloadBounded aborts chunked stream mid-flight when streamed bytes exceed maxBytes', async () => {
    let chunksYielded = 0;
    let generatorClosed = false;
    let signalRef: AbortSignal | undefined;
    async function* hugeStream() {
      try {
        for (let i = 0; i < 100; i++) {
          chunksYielded++;
          yield Buffer.alloc(512, i);
        }
      } finally {
        generatorClosed = true;
      }
    }
    const { client } = stubS3Client(async (_cmd, options) => {
      signalRef = options?.abortSignal;
      return { Body: hugeStream() }; // no ContentLength header
    });

    await expect(new S3Storage(S3_CONFIG, client).downloadBounded('chunked.zst', 1024))
      .rejects.toBeInstanceOf(StorageObjectTooLargeError);
    expect(chunksYielded).toBe(3); // 512 + 512 ok, 3rd (1536 > 1024) aborts immediately
    expect(generatorClosed).toBe(true);
    expect(signalRef?.aborted).toBe(true);
  });

  test('downloadBounded succeeds on exact boundary', async () => {
    const { client } = stubS3Client(async () => ({
      ContentLength: 6,
      Body: Readable.from([Buffer.from('abc'), Buffer.from('def')]),
    }));
    const buf = await new S3Storage(S3_CONFIG, client).downloadBounded('ok.zst', 6);
    expect(buf.toString('utf8')).toBe('abcdef');
  });

  test('listWithMeta paginates via ContinuationToken (>1000 items) and enforces slash-normalized prefix', async () => {
    const t0 = new Date('2026-12-08T10:00:00.000Z');
    const s3Entry = (objectPath: string, Size: number, LastModified: Date | string) => ({
      Key: objectPath,
      Size,
      LastModified,
    });
    const metaEntry = (objectPath: string, size: number, lastModifiedMs: number) => ({
      key: objectPath,
      size,
      lastModifiedMs,
    });
    const page1 = Array.from({ length: 600 }, (_, i) =>
      s3Entry(`traces/ns-1/p1-${String(i).padStart(4, '0')}.zst`, 100 + i, t0),
    );
    const page2 = Array.from({ length: 500 }, (_, i) =>
      s3Entry(`traces/ns-1/p2-${String(i).padStart(4, '0')}.zst`, 200 + i, '2026-12-08T11:00:00.000Z'),
    );
    const page3 = [
      s3Entry('traces/ns-1/folder/', 0, t0), // zero-byte folder marker skipped
      s3Entry('traces/ns-1/nonempty-slash/', 7, t0), // non-empty key ending in '/' retained
      s3Entry('traces/ns-10/leaked.zst', 9, t0), // sibling prefix filtered
      s3Entry('traces/ns-1/p3-last.zst', 42, t0),
    ];

    const { client, sent } = stubS3Client(async cmd => {
      expect(cmd).toBeInstanceOf(ListObjectsV2Command);
      const token = cmd.input.ContinuationToken;
      if (!token) return { Contents: page1, IsTruncated: true, NextContinuationToken: 'tok-2' };
      if (token === 'tok-2') return { Contents: page2, IsTruncated: true, NextContinuationToken: 'tok-3' };
      if (token === 'tok-3') return { Contents: page3, IsTruncated: false };
      throw new Error('Unexpected token: ' + token);
    });

    const storage = new S3Storage(S3_CONFIG, client);
    const items = await storage.listWithMeta('traces/ns-1');
    expect(items.length).toBe(1102);
    expect(items[0]).toEqual(metaEntry('traces/ns-1/p1-0000.zst', 100, t0.getTime()));
    expect(items[600]).toEqual(metaEntry('traces/ns-1/p2-0000.zst', 200, Date.parse('2026-12-08T11:00:00.000Z')));
    expect(items[1100]).toEqual(metaEntry('traces/ns-1/nonempty-slash/', 7, t0.getTime()));
    expect(items[1101]).toEqual(metaEntry('traces/ns-1/p3-last.zst', 42, t0.getTime()));

    // Verify slash-normalized Prefix on all 3 paginated calls
    expect(sent.map(s => s.command.input)).toEqual([
      { Bucket: 'traces-bucket', Prefix: 'traces/ns-1/' },
      { Bucket: 'traces-bucket', Prefix: 'traces/ns-1/', ContinuationToken: 'tok-2' },
      { Bucket: 'traces-bucket', Prefix: 'traces/ns-1/', ContinuationToken: 'tok-3' },
    ]);

    // Trailing slash does not double-slash; empty prefix omits Prefix
    const { client: c2, sent: s2 } = stubS3Client(async () => ({ Contents: [], IsTruncated: false }));
    await new S3Storage(S3_CONFIG, c2).listWithMeta('traces/ns-1/');
    await new S3Storage(S3_CONFIG, c2).listWithMeta('');
    expect(s2[0]!.command.input).toEqual({ Bucket: 'traces-bucket', Prefix: 'traces/ns-1/' });
    expect(s2[1]!.command.input).toEqual({ Bucket: 'traces-bucket' });
  });

  test('listWithMeta throws on truncated response without NextContinuationToken or repeated token', async () => {
    const { client: missingTok } = stubS3Client(async () => ({ Contents: [{ Key: 'p/a' }], IsTruncated: true }));
    await expect(new S3Storage(S3_CONFIG, missingTok).listWithMeta('p')).rejects.toThrow('truncated without NextContinuationToken');

    const { client: loopTok } = stubS3Client(async () => ({
      Contents: [{ Key: 'p/a' }],
      IsTruncated: true,
      NextContinuationToken: 'stuck-token',
    }));
    await expect(new S3Storage(S3_CONFIG, loopTok).listWithMeta('p')).rejects.toThrow('pagination loop');
  });
});

describe('SupabaseStorage uploadExclusive, downloadBounded, listWithMeta', () => {
  test('uploadExclusive sends x-upsert: false and maps 409 + 400 Duplicate to StorageAlreadyExistsError', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const responses = [
      () => new Response(JSON.stringify({ Key: 'traces/owner.json' }), { status: 200 }),
      () => new Response(JSON.stringify({ message: 'The resource already exists' }), { status: 409 }),
      () => new Response(JSON.stringify({ statusCode: '409', error: 'Duplicate', message: 'The resource already exists' }), { status: 400 }),
      () => new Response('Forbidden', { status: 403 }),
    ];
    const fetchImpl: FetchImpl = async (url, init) => {
      calls.push({ url, init });
      return responses.shift()!();
    };

    const storage = new SupabaseStorage(SUPABASE_CONFIG, fetchImpl);
    const slice = Buffer.from('__hello__').subarray(2, 7);
    await storage.uploadExclusive('traces/owner.json', slice, 'application/json');
    expect((calls[0]!.init.headers as Record<string, string>)['x-upsert']).toBe('false');
    expect((calls[0]!.init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(Buffer.from(calls[0]!.init.body as Uint8Array).toString('utf8')).toBe('hello');

    await expect(storage.uploadExclusive('traces/owner.json', Buffer.from('x')))
      .rejects.toBeInstanceOf(StorageAlreadyExistsError);
    await expect(storage.uploadExclusive('traces/owner.json', Buffer.from('x')))
      .rejects.toBeInstanceOf(StorageAlreadyExistsError);

    let err403: unknown;
    try {
      await storage.uploadExclusive('traces/owner.json', Buffer.from('x'));
    } catch (e) {
      err403 = e;
    }
    expect(isStorageAlreadyExistsError(err403)).toBe(false);
    expect((err403 as Error).message).toContain('403');

    // TUS-sized exclusive upload sends x-upsert: false on create and maps 409 to StorageAlreadyExistsError
    const tusCalls: Array<{ url: string; init: RequestInit }> = [];
    const tusStorage = new SupabaseStorage(SUPABASE_CONFIG, async (url, init) => {
      tusCalls.push({ url, init });
      return new Response(JSON.stringify({ message: 'already exists' }), { status: 409 });
    });
    await expect(tusStorage.uploadExclusive('traces/huge.bin', new Uint8Array(100 * 1024 * 1024)))
      .rejects.toBeInstanceOf(StorageAlreadyExistsError);
    expect(tusCalls.length).toBe(1);
    expect((tusCalls[0]!.init.headers as Record<string, string>)['x-upsert']).toBe('false');

    // TUS PATCH 409 conflict throws StorageAlreadyExistsError immediately without retrying
    const patchCalls: Array<{ url: string; init: RequestInit }> = [];
    const tusPatchStorage = new SupabaseStorage(SUPABASE_CONFIG, async (url, init) => {
      patchCalls.push({ url, init });
      if (init.method === 'POST') {
        return new Response(null, { status: 201, headers: { Location: `${SUPABASE_URL}/storage/v1/upload/resumable/s-conflict` } });
      }
      return new Response(JSON.stringify({ message: 'The resource already exists' }), { status: 409 });
    });
    await expect(tusPatchStorage.uploadExclusive('traces/huge-race.bin', new Uint8Array(100 * 1024 * 1024)))
      .rejects.toBeInstanceOf(StorageAlreadyExistsError);
    expect(patchCalls.map(c => c.init.method)).toEqual(['POST', 'PATCH']);

    // TUS PATCH 409 Upload-Offset mismatch is NOT misclassified as already-exists; it resyncs via HEAD and succeeds
    const offsetMethods: string[] = [];
    let sawOffsetMismatch = false;
    const tusOffsetStorage = new SupabaseStorage(SUPABASE_CONFIG, async (_url, init) => {
      const method = init.method ?? 'GET';
      offsetMethods.push(method);
      if (method === 'POST') {
        return new Response(null, { status: 201, headers: { Location: `${SUPABASE_URL}/storage/v1/upload/resumable/s-offset` } });
      }
      if (method === 'HEAD') {
        return new Response(null, { status: 200, headers: { 'Upload-Offset': '0' } });
      }
      if (!sawOffsetMismatch) {
        sawOffsetMismatch = true;
        return new Response('Upload-Offset mismatch', { status: 409 });
      }
      const reqOffset = Number((init.headers as Record<string, string>)['Upload-Offset']);
      const bodyLen = (init.body as Uint8Array).byteLength;
      return new Response(null, { status: 204, headers: { 'Upload-Offset': String(reqOffset + bodyLen) } });
    });
    await tusOffsetStorage.uploadExclusive('traces/huge-resync.bin', new Uint8Array(100 * 1024 * 1024));
    expect(offsetMethods.slice(0, 4)).toEqual(['POST', 'PATCH', 'HEAD', 'PATCH']);

    // TUS PATCH 409 with plain-text "duplicate" body (non-JSON) maps to StorageAlreadyExistsError
    const plainDupStorage = new SupabaseStorage(SUPABASE_CONFIG, async (_url, init) => {
      if (init.method === 'POST') {
        return new Response(null, { status: 201, headers: { Location: SUPABASE_URL + '/storage/v1/upload/resumable/s-plain-dup' } });
      }
      return new Response('duplicate object in bucket', { status: 409 });
    });
    await expect(plainDupStorage.uploadExclusive('traces/huge-plain-dup.bin', new Uint8Array(100 * 1024 * 1024)))
      .rejects.toBeInstanceOf(StorageAlreadyExistsError);

    // Dot segments, empty/root paths, and unescaped URL metacharacters are rejected before URL construction,
    // while legacy upload/download/exists/getUrl keep exact pre-change URL behavior for existing objects.
    let calledForBad = 0;
    const guardStorage = new SupabaseStorage(SUPABASE_CONFIG, async () => {
      calledForBad++;
      return new Response(new Uint8Array([1, 2]), { status: 200 });
    });
    for (const badPath of ['../other-bucket/secret', 'a/../b', 'a/./b', '.', '..', '/abs', 'a//b', 'a#frag', 'a?query=1', 'a%20b', 'a\\..\\..\\other-bucket\\secret', 'a/\t../x', 'a/\n../x']) {
      await expect(guardStorage.uploadExclusive(badPath, Buffer.from('x'))).rejects.toThrow(/Path traversal blocked|Invalid Supabase/);
      await expect(guardStorage.downloadBounded(badPath, 10)).rejects.toThrow(/Path traversal blocked|Invalid Supabase/);
    }
    expect(calledForBad).toBe(0);

    // TUS upload refuses off-origin Location headers before forwarding service-role credentials
    const offOriginCalls: string[] = [];
    const offOriginStorage = new SupabaseStorage(SUPABASE_CONFIG, async (url) => {
      offOriginCalls.push(url);
      return new Response(null, { status: 201, headers: { Location: 'https://evil.example.net/steal' } });
    });
    await expect(offOriginStorage.uploadExclusive('traces/huge-redirect.bin', new Uint8Array(100 * 1024 * 1024)))
      .rejects.toThrow('off-origin Location');
    expect(offOriginCalls.length).toBe(1);

    // Relative TUS Location resolves against the TUS POST URL and sets redirect: 'error' on POST/PATCH
    const relCalls: Array<{ url: string; method?: string; redirect?: RequestRedirect }> = [];
    const relTusStorage = new SupabaseStorage(SUPABASE_CONFIG, async (url, init) => {
      relCalls.push({ url, method: init.method, redirect: init.redirect });
      if (init.method === 'POST') {
        return new Response(null, { status: 201, headers: { Location: 'resumable/session-rel-1' } });
      }
      const reqOffset = Number((init.headers as Record<string, string>)['Upload-Offset']);
      const bodyLen = (init.body as Uint8Array).byteLength;
      return new Response(null, { status: 204, headers: { 'Upload-Offset': String(reqOffset + bodyLen) } });
    });
    await relTusStorage.uploadExclusive('traces/huge-rel.bin', new Uint8Array(100 * 1024 * 1024));
    expect(relCalls[0]!.redirect).toBe('error');
    expect(relCalls[1]!.url).toBe(SUPABASE_URL + '/storage/v1/upload/resumable/session-rel-1');
    expect(relCalls[1]!.redirect).toBe('error');
  });

  test('downloadBounded aborts on Content-Length > maxBytes and mid-stream without buffering full payload', async () => {
    // 1. Content-Length pre-check aborts before pulling chunks
    let pulled1 = false;
    let canceled1 = false;
    let signal1: AbortSignal | undefined;
    const stream1 = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled1 = true;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        canceled1 = true;
      },
    }, { highWaterMark: 0 });
    const storage1 = new SupabaseStorage(SUPABASE_CONFIG, async (_url, init) => {
      signal1 = init.signal ?? undefined;
      return new Response(stream1, { status: 200, headers: { 'content-length': '99999' } });
    });
    await expect(storage1.downloadBounded('big.zst', 1024)).rejects.toBeInstanceOf(StorageObjectTooLargeError);
    expect(pulled1).toBe(false);
    expect(canceled1).toBe(true);
    expect(signal1?.aborted).toBe(true);

    // 2. Chunked stream without Content-Length aborts as soon as bytes exceed maxBytes
    let chunksPulled = 0;
    let canceled2 = false;
    let signal2: AbortSignal | undefined;
    const stream2 = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        if (chunksPulled > 50) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(400).fill(chunksPulled));
      },
      cancel() {
        canceled2 = true;
      },
    }, { highWaterMark: 0 });
    const storage2 = new SupabaseStorage(SUPABASE_CONFIG, async (_url, init) => {
      signal2 = init.signal ?? undefined;
      return new Response(stream2, { status: 200 });
    });
    await expect(storage2.downloadBounded('chunked.zst', 1000)).rejects.toBeInstanceOf(StorageObjectTooLargeError);
    expect(chunksPulled).toBe(3); // 400 + 400 ok, 3rd (1200 > 1000) aborts
    expect(canceled2).toBe(true);
    expect(signal2?.aborted).toBe(true);

    // 3. Exact boundary succeeds
    const storage3 = new SupabaseStorage(SUPABASE_CONFIG, async () =>
      new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-length': '4' } }),
    );
    expect(await storage3.downloadBounded('ok.zst', 4)).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  test('listWithMeta recursively walks nested folders and paginates offsets >1000', async () => {
    const seenBodies: Array<{ prefix: string; limit: number; offset: number }> = [];
    const folder1005 = Array.from({ length: 1005 }, (_, i) => ({
      name: `seg-${String(i).padStart(4, '0')}.zst`,
      id: `id-${i}`,
      updated_at: '2026-12-08T12:00:00.000Z',
      metadata: { size: 10 + i },
    }));

    const fetchImpl: FetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body as string) as { prefix: string; limit: number; offset: number };
      seenBodies.push(body);
      if (body.prefix === 'traces/ns-1') {
        return new Response(JSON.stringify([
          { name: '.owner.json', id: 'owner-id', created_at: '2026-12-07T00:00:00.000Z', metadata: { size: 99 } },
          { name: '2026-12-08', id: null, metadata: null },
        ]), { status: 200 });
      }
      if (body.prefix === 'traces/ns-1/2026-12-08') {
        return new Response(JSON.stringify([
          { name: 'conv-a', id: null, metadata: null },
        ]), { status: 200 });
      }
      if (body.prefix === 'traces/ns-1/2026-12-08/conv-a') {
        const slice = folder1005.slice(body.offset, body.offset + body.limit);
        return new Response(JSON.stringify(slice), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };

    const metaRow = (objectPath: string, size: number, lastModifiedMs: number) => ({
      key: objectPath,
      size,
      lastModifiedMs,
    });
    const storage = new SupabaseStorage(SUPABASE_CONFIG, fetchImpl);
    const entries = await storage.listWithMeta('traces/ns-1/');
    expect(entries.length).toBe(1006);
    expect(entries[0]).toEqual(metaRow('traces/ns-1/.owner.json', 99, Date.parse('2026-12-07T00:00:00.000Z')));
    expect(entries[1]).toEqual(metaRow('traces/ns-1/2026-12-08/conv-a/seg-0000.zst', 10, Date.parse('2026-12-08T12:00:00.000Z')));
    expect(entries[1005]).toEqual(metaRow('traces/ns-1/2026-12-08/conv-a/seg-1004.zst', 1014, Date.parse('2026-12-08T12:00:00.000Z')));
    expect(seenBodies.filter(b => b.prefix === 'traces/ns-1/2026-12-08/conv-a').map(b => b.offset)).toEqual([0, 1000]);
  });

  test('listWithMeta throws on pagination stall (repeated full page) and non-array 2xx body', async () => {
    const repeatedPage = Array.from({ length: 1000 }, (_, i) => ({
      name: `f-${i}.zst`,
      id: `id-${i}`,
      metadata: { size: 1 },
    }));
    const storage = new SupabaseStorage(SUPABASE_CONFIG, async () =>
      new Response(JSON.stringify(repeatedPage), { status: 200 }),
    );
    await expect(storage.listWithMeta('stuck')).rejects.toThrow('pagination loop');

    const badJsonStorage = new SupabaseStorage(SUPABASE_CONFIG, async () =>
      new Response(JSON.stringify({ error: 'unexpected payload' }), { status: 200 }),
    );
    await expect(badJsonStorage.listWithMeta('bad')).rejects.toThrow('non-array response');
  });

  test('listWithMeta retains both a file and a folder that share the same basename', async () => {
    const fetchImpl: FetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body as string) as { prefix: string };
      if (body.prefix === 'traces') {
        return new Response(JSON.stringify([
          { name: 'ledger', id: 'file-ledger-id', updated_at: '2026-12-08T01:00:00.000Z', metadata: { size: 7 } },
          { name: 'ledger', id: null, metadata: null },
        ]), { status: 200 });
      }
      if (body.prefix === 'traces/ledger') {
        return new Response(JSON.stringify([
          { name: 'child.zst', id: 'child-id', updated_at: '2026-12-08T02:00:00.000Z', metadata: { size: 11 } },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };
    const items = await new SupabaseStorage(SUPABASE_CONFIG, fetchImpl).listWithMeta('traces');
    const row = (objectPath: string, size: number, lastModifiedMs: number) => ({ key: objectPath, size, lastModifiedMs });
    expect(items).toEqual([
      row('traces/ledger', 7, Date.parse('2026-12-08T01:00:00.000Z')),
      row('traces/ledger/child.zst', 11, Date.parse('2026-12-08T02:00:00.000Z')),
    ]);
  });
});

describe('readBoundedStream safety', () => {
  test('copies chunks so producer-reused buffers cannot corrupt earlier data', async () => {
    // 1. Web ReadableStream reusing one mutable Uint8Array
    const sharedWeb = new Uint8Array(3);
    let stepWeb = 0;
    const webStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        stepWeb++;
        if (stepWeb === 1) {
          sharedWeb.set([65, 66, 67]); // 'ABC'
          controller.enqueue(sharedWeb);
        } else if (stepWeb === 2) {
          sharedWeb.set([68, 69, 70]); // 'DEF' overwrites sharedWeb
          controller.enqueue(sharedWeb);
        } else {
          controller.close();
        }
      },
    });
    expect((await readBoundedStream(webStream, 'reused-web', 16)).toString('utf8')).toBe('ABCDEF');

    // 2. AsyncIterable reusing one mutable Uint8Array
    const sharedIter = new Uint8Array(3);
    async function* reusedIter() {
      sharedIter.set([49, 50, 51]); // '123'
      yield sharedIter;
      sharedIter.set([52, 53, 54]); // '456'
      yield sharedIter;
    }
    expect((await readBoundedStream(reusedIter(), 'reused-iter', 16)).toString('utf8')).toBe('123456');
  });

  test('streams via transformToWebStream, refuses non-streamable transformToByteArray, and calls onAbort on stream error', async () => {
    // 1. transformToWebStream supported with streaming cap enforcement
    let webChunks = 0;
    const sdkLike = {
      transformToWebStream: () => new ReadableStream<Uint8Array>({
        pull(controller) {
          webChunks++;
          controller.enqueue(new Uint8Array(6).fill(webChunks));
        },
      }, { highWaterMark: 0 }),
    };
    let abortedWeb = false;
    await expect(readBoundedStream(sdkLike, 'sdk-web', 10, () => { abortedWeb = true; }))
      .rejects.toBeInstanceOf(StorageObjectTooLargeError);
    expect(webChunks).toBe(2);
    expect(abortedWeb).toBe(true);

    // 2. Non-streamable transformToByteArray-only body is refused without calling it
    let byteArrayCalled = false;
    let abortedFallback = false;
    const unstreamable = {
      transformToByteArray: async () => {
        byteArrayCalled = true;
        return new Uint8Array(4);
      },
    };
    await expect(readBoundedStream(unstreamable, 'unstreamable', 10, () => { abortedFallback = true; }))
      .rejects.toThrow('Unsupported non-streamable body');
    expect(byteArrayCalled).toBe(false);
    expect(abortedFallback).toBe(true);

    // 3. Stream read error triggers onAbort on both Web stream and AsyncIterable
    let abortedWebErr = false;
    const failingWeb = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('network reset');
      },
    });
    await expect(readBoundedStream(failingWeb, 'fail-web', 100, () => { abortedWebErr = true; }))
      .rejects.toThrow('network reset');
    expect(abortedWebErr).toBe(true);

    let abortedIterErr = false;
    async function* failingIter() {
      yield new Uint8Array([1, 2]);
      throw new Error('socket closed');
    }
    await expect(readBoundedStream(failingIter(), 'fail-iter', 100, () => { abortedIterErr = true; }))
      .rejects.toThrow('socket closed');
    expect(abortedIterErr).toBe(true);

    // 4. Cap breach calls onAbort BEFORE cancel so a cancel waiting on AbortSignal never deadlocks
    const ac = new AbortController();
    let cancelSawAborted = false;
    const cancelWaitsForAbort = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(16));
      },
      cancel() {
        cancelSawAborted = ac.signal.aborted;
        return new Promise<void>(resolve => {
          if (ac.signal.aborted) resolve();
          else ac.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });
    await expect(readBoundedStream(cancelWaitsForAbort, 'abort-order', 4, () => ac.abort()))
      .rejects.toBeInstanceOf(StorageObjectTooLargeError);
    expect(ac.signal.aborted).toBe(true);
    expect(cancelSawAborted).toBe(true);

    // 5. AsyncIterable cap breach aborts and throws without hanging on a never-settling return()
    let abortedIterCap = false;
    const stallingIterable: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return { done: false, value: new Uint8Array(32) };
          },
          return() {
            return new Promise<IteratorResult<Uint8Array>>(() => {});
          },
        };
      },
    };
    await expect(readBoundedStream(stallingIterable, 'stall-iter', 8, () => { abortedIterCap = true; }))
      .rejects.toBeInstanceOf(StorageObjectTooLargeError);
    expect(abortedIterCap).toBe(true);
  });
});

describe('prefixedStorage forwarding & prefix stripping', () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-prefixed-prim-'));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('forwards uploadExclusive, downloadBounded, and listWithMeta and strips prefix from keys', async () => {
    const raw = new LocalStorage(root, { privateMode: true });
    const scoped = prefixedStorage(raw, 'brain-a');

    expect(scoped.uploadExclusive).toBeDefined();
    expect(scoped.downloadBounded).toBeDefined();
    expect(scoped.listWithMeta).toBeDefined();

    // Seed sibling prefix to ensure isolation
    await raw.upload('brain-b/traces/ns-1/other.zst', Buffer.from('other-brain'));

    await scoped.uploadExclusive!('traces/ns-1/seg-1.zst', Buffer.from('hello-brain-a'), 'application/zstd');
    expect(await raw.exists('brain-a/traces/ns-1/seg-1.zst')).toBe(true);

    // Collision through prefix forwards StorageAlreadyExistsError
    await expect(scoped.uploadExclusive!('traces/ns-1/seg-1.zst', Buffer.from('dup')))
      .rejects.toBeInstanceOf(StorageAlreadyExistsError);

    // downloadBounded through prefix enforces cap and returns exact bytes
    expect((await scoped.downloadBounded!('traces/ns-1/seg-1.zst', 100)).toString('utf8')).toBe('hello-brain-a');
    await expect(scoped.downloadBounded!('traces/ns-1/seg-1.zst', 4))
      .rejects.toBeInstanceOf(StorageObjectTooLargeError);

    // listWithMeta strips brain-a/ and preserves size + lastModifiedMs
    const listed = await scoped.listWithMeta!('traces/ns-1');
    expect(listed.length).toBe(1);
    expect(listed[0]!.key).toBe('traces/ns-1/seg-1.zst');
    expect(listed[0]!.size).toBe('hello-brain-a'.length);
    expect(typeof listed[0]!.lastModifiedMs).toBe('number');

    // Trailing slash and empty prefix both work and strip brain-a/
    expect(await scoped.listWithMeta!('traces/ns-1/')).toEqual(listed);
    expect(await scoped.listWithMeta!('')).toEqual(listed);

    // Traversal inputs (including Windows backslashes) blocked on all 3 forwarded methods
    for (const bad of ['../escape', '/abs', '/', '///', 'a//b', 'a/../b', 'a\\..\\..\\brain-b\\x']) {
      await expect(scoped.uploadExclusive!(bad, Buffer.from('x'))).rejects.toThrow('Path traversal blocked');
      await expect(scoped.downloadBounded!(bad, 10)).rejects.toThrow('Path traversal blocked');
      await expect(scoped.listWithMeta!(bad)).rejects.toThrow('Path traversal blocked');
    }
  });

  test('omits optional methods when underlying backend does not implement them', () => {
    const minimal: StorageBackend = {
      upload: async () => {},
      uploadFile: async () => {},
      download: async () => Buffer.alloc(0),
      delete: async () => {},
      exists: async () => false,
      list: async () => [],
      getUrl: async () => '',
    };
    const scoped = prefixedStorage(minimal, 'brain-a');
    expect(scoped.uploadExclusive).toBeUndefined();
    expect(scoped.downloadBounded).toBeUndefined();
    expect(scoped.listWithMeta).toBeUndefined();
    expect(scoped.hashObject).toBeUndefined();
  });

  test('throws if an underlying backend returns a listWithMeta key outside the configured prefix', async () => {
    const leaky: StorageBackend = {
      upload: async () => {},
      uploadFile: async () => {},
      download: async () => Buffer.alloc(0),
      delete: async () => {},
      exists: async () => false,
      list: async () => [],
      getUrl: async () => '',
      listWithMeta: async () => [{ key: 'other-brain/escaped.zst', size: 1, lastModifiedMs: 1 }],
    };
    const scoped = prefixedStorage(leaky, 'brain-a');
    await expect(scoped.listWithMeta!('traces')).rejects.toThrow('outside prefix brain-a');
  });
});
