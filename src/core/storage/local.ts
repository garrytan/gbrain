import { chmodSync, closeSync, constants as fsConstants, createReadStream, createWriteStream, fstatSync, linkSync, lstatSync, openSync, readFileSync, readSync, statSync, writeFileSync, unlinkSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, type Stats } from 'fs';
import { pipeline } from 'stream/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { createHash, randomBytes } from 'crypto';
import { pathToFileURL } from 'url';
import { copyStagedExclusiveFallback, isHardlinkUnsupportedCode } from '../atomic-write.ts';
import {
  fileChangedDuringUpload,
  StorageAlreadyExistsError,
  StorageNotPrivateError,
  StorageObjectTooLargeError,
  StoragePreconditionFailedError,
  validateByteRange,
  validateMaxBytes,
  type StorageBackend,
  type StorageObjectHead,
  type StorageObjectMeta,
  type StorageRangeOptions,
  type StorageRangeResult,
  type StorageStreamOptions,
  type StorageStreamResult,
  type UploadFileOptions,
} from '../storage.ts';

export interface LocalStorageOptions {
  /**
   * Enforce strict local privacy: refuse world-writable base paths (/tmp or mode & 0o002),
   * enforce 0700 directory permissions, and perform atomic 0600 { flag: 'wx' } .partial + rename
   * writes in both upload() and uploadFile().
   */
  privateMode?: boolean;
  /** Only look: a missing folder is an error instead of being created, and permissions stay as they are. */
  readOnly?: boolean;
}

const SHARED_WORLD_WRITABLE_ROOTS = new Set(['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']);
const BOUNDED_READ_CHUNK_BYTES = 64 * 1024;
const PARTIAL_FILE_RE = /^\.gbrain-stage\.[0-9a-f]{24}\.partial$/;

function isWorldWritable(mode: number): boolean {
  return process.platform !== 'win32' && (mode & 0o002) !== 0;
}

function isWritableNonSticky(mode: number): boolean {
  return process.platform !== 'win32' && (mode & 0o022) !== 0 && (mode & 0o1000) === 0;
}

function tryLstat(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function tryStat(target: string): Stats | null {
  try {
    return statSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function assertPrivateDirStats(target: string, st: Stats): void {
  if (st.isSymbolicLink()) {
    throw new StorageNotPrivateError(target, 'refusing symlink directory inside private storage');
  }
  if (!st.isDirectory()) {
    throw new StorageNotPrivateError(target, 'path segment is not a directory');
  }
  if (isWorldWritable(st.mode)) {
    throw new StorageNotPrivateError(target, `directory is world-writable (mode 0${(st.mode & 0o7777).toString(8)})`);
  }
}

function createOrTightenPrivateDir(target: string): void {
  const existing = tryLstat(target);
  if (existing !== null) {
    assertPrivateDirStats(target, existing);
    if (process.platform !== 'win32' && (existing.mode & 0o777) !== 0o700) {
      chmodSync(target, 0o700);
    }
    return;
  }
  let raced = false;
  try {
    mkdirSync(target, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    raced = true;
  }
  if (raced) {
    assertPrivateDirStats(target, lstatSync(target));
  }
  if (process.platform !== 'win32') chmodSync(target, 0o700);
}

function isUntrustedOwner(ownerUid: number, currentUid: number | undefined): boolean {
  return currentUid !== undefined && ownerUid !== currentUid && ownerUid !== 0;
}

function assertPrivateAncestors(basePath: string, canonicalDir: string, leafSt: Stats): void {
  if (process.platform === 'win32') return;
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  let childPath = canonicalDir;
  let childSt = leafSt;
  while (true) {
    const parent = dirname(childPath);
    if (parent === childPath) break;
    const parentSt = statSync(parent);
    if (isUntrustedOwner(parentSt.uid, uid)) {
      throw new StorageNotPrivateError(basePath, `ancestor ${parent} is owned by another user (uid ${parentSt.uid})`);
    }
    const sticky = (parentSt.mode & 0o1000) !== 0;
    if (isWorldWritable(parentSt.mode)) {
      if (!sticky) {
        throw new StorageNotPrivateError(basePath, `ancestor ${parent} is world-writable without sticky bit`);
      }
      if ((childSt.mode & 0o077) !== 0) {
        throw new StorageNotPrivateError(basePath, `directory inside world-writable ancestor ${parent} has non-private mode 0${(childSt.mode & 0o7777).toString(8)}`);
      }
      if (uid !== undefined && childSt.uid !== uid) {
        throw new StorageNotPrivateError(basePath, `directory inside world-writable ancestor ${parent} is not owned by the current user`);
      }
    } else if ((parentSt.mode & 0o020) !== 0 && !sticky) {
      throw new StorageNotPrivateError(basePath, `ancestor ${parent} is group-writable without sticky bit`);
    }
    childPath = parent;
    childSt = parentSt;
  }
}

function initPrivateBasePath(basePath: string, readOnly: boolean): string {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- basePath is the configured LocalStorage root; initPrivateBasePath validates ownership, permissions, and ancestors before returning canonicalBase
  const resolved = resolve(basePath);
  const uid = process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (process.platform !== 'win32') {
    if (dirname(resolved) === resolved) {
      throw new StorageNotPrivateError(basePath, 'refusing filesystem root as private storage base');
    }
    if (SHARED_WORLD_WRITABLE_ROOTS.has(resolved)) {
      throw new StorageNotPrivateError(basePath, 'refusing world-writable temporary root');
    }
  }

  const existing = tryLstat(resolved);
  if (existing !== null) {
    if (existing.isSymbolicLink() && process.platform !== 'win32') {
      const parentSt = statSync(dirname(resolved));
      if (isWorldWritable(parentSt.mode) || isWritableNonSticky(parentSt.mode) || isUntrustedOwner(parentSt.uid, uid)) {
        throw new StorageNotPrivateError(basePath, 'refusing symlink inside untrusted, group-, or world-writable directory');
      }
    }
    const canonical = realpathSync(resolved);
    const st = statSync(canonical);
    if (!st.isDirectory()) {
      throw new StorageNotPrivateError(basePath, 'base path is not a directory');
    }
    if (process.platform !== 'win32') {
      if (dirname(canonical) === canonical) {
        throw new StorageNotPrivateError(basePath, 'refusing filesystem root as private storage base');
      }
      if (SHARED_WORLD_WRITABLE_ROOTS.has(canonical)) {
        throw new StorageNotPrivateError(basePath, 'refusing world-writable temporary root');
      }
      if (isWorldWritable(st.mode)) {
        throw new StorageNotPrivateError(basePath, `base path is world-writable (mode 0${(st.mode & 0o7777).toString(8)})`);
      }
      if (uid !== undefined && st.uid !== uid) {
        throw new StorageNotPrivateError(basePath, 'base path is not owned by the current user');
      }
      assertPrivateAncestors(basePath, canonical, st);
      if (!readOnly) chmodSync(canonical, 0o700);
    }
    return canonical;
  }
  if (readOnly) throw new StorageNotPrivateError(basePath, 'base path does not exist');

  const missing: string[] = [];
  let cur = resolved;
  while (tryLstat(cur) === null) {
    missing.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const ancestorLst = tryLstat(cur);
  if (ancestorLst?.isSymbolicLink() && process.platform !== 'win32') {
    const ancestorParent = dirname(cur);
    const parentSt = ancestorParent !== cur ? statSync(ancestorParent) : undefined;
    if (parentSt !== undefined && (isWorldWritable(parentSt.mode) || isWritableNonSticky(parentSt.mode) || isUntrustedOwner(parentSt.uid, uid))) {
      throw new StorageNotPrivateError(basePath, 'refusing symlink ancestor inside untrusted, group-, or world-writable directory');
    }
  }
  const ancestorCanonical = realpathSync(cur);
  const ancestorSt = statSync(ancestorCanonical);
  if (!ancestorSt.isDirectory()) {
    throw new StorageNotPrivateError(basePath, 'ancestor path is not a directory');
  }
  if (process.platform !== 'win32') {
    if (isUntrustedOwner(ancestorSt.uid, uid)) {
      throw new StorageNotPrivateError(basePath, `ancestor ${ancestorCanonical} is owned by another user (uid ${ancestorSt.uid})`);
    }
    if (SHARED_WORLD_WRITABLE_ROOTS.has(ancestorCanonical) || isWorldWritable(ancestorSt.mode)) {
      throw new StorageNotPrivateError(basePath, `refusing to create private storage inside world-writable directory ${ancestorCanonical}`);
    }
    if ((ancestorSt.mode & 0o020) !== 0 && (ancestorSt.mode & 0o1000) === 0) {
      throw new StorageNotPrivateError(basePath, `refusing to create private storage inside group-writable directory ${ancestorCanonical}`);
    }
    assertPrivateAncestors(basePath, ancestorCanonical, ancestorSt);
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    createOrTightenPrivateDir(missing[i]!);
  }
  return realpathSync(resolved);
}

/**
 * Local filesystem storage — for testing and development.
 * Stores files in a local directory, mimicking S3/Supabase behavior.
 */
export class LocalStorage implements StorageBackend {
  private readonly canonicalBase: string;
  private readonly privateMode: boolean;

  constructor(private basePath: string, options?: LocalStorageOptions) {
    this.privateMode = options?.privateMode === true;
    if (this.privateMode) {
      this.canonicalBase = initPrivateBasePath(basePath, options?.readOnly === true);
    } else {
      if (!options?.readOnly) mkdirSync(basePath, { recursive: true });
      this.canonicalBase = realpathSync(basePath);
    }
  }

  private contained(path: string): string {
    const full = resolve(this.canonicalBase, path);
    const rel = relative(this.canonicalBase, full);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new Error('Path traversal blocked: ' + path + ' resolves outside storage root');
    }
    if (full !== this.canonicalBase && PARTIAL_FILE_RE.test(basename(full))) {
      throw new Error('Invalid storage key: reserved staging filename ' + path);
    }
    return full;
  }

  private containedKey(path: string): string {
    const full = this.contained(path);
    if (full === this.canonicalBase) {
      throw new Error('Invalid storage key: ' + path + ' resolves to storage root');
    }
    return full;
  }

  private partialPath(full: string): string {
    // Fixed 38-byte staging name stays under NAME_MAX=255 regardless of destination basename length.
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- full is containedKey() under canonicalBase; random hex sibling stays in the same directory
    return join(dirname(full), `.gbrain-stage.${randomBytes(12).toString('hex')}.partial`);
  }

  private assertNoSymlinkSegments(fullPath: string, originalPath: string): void {
    const rel = relative(this.canonicalBase, fullPath);
    if (!rel || rel === '.') return;
    let cur = this.canonicalBase;
    for (const part of rel.split(sep)) {
      if (!part || part === '.') continue;
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- walking validated relative segments under canonicalBase
      cur = join(cur, part);
      const st = tryLstat(cur);
      if (!st) break;
      if (st.isSymbolicLink()) {
        throw new Error('Path traversal blocked: symlink refused at ' + originalPath);
      }
    }
  }

  private ensureDir(dir: string): void {
    if (!this.privateMode) {
      mkdirSync(dir, { recursive: true });
      return;
    }
    if (dir === this.canonicalBase) {
      if (process.platform !== 'win32') chmodSync(dir, 0o700);
      return;
    }
    const rel = relative(this.canonicalBase, dir);
    let cur = this.canonicalBase;
    for (const part of rel.split(sep)) {
      if (!part || part === '.') continue;
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- dir is verified under canonicalBase; walking relative segments inside root only
      cur = join(cur, part);
      createOrTightenPrivateDir(cur);
    }
  }

  async upload(path: string, data: Buffer, _mime?: string): Promise<void> {
    if (!this.privateMode) {
      const full = this.contained(path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, data);
      return;
    }
    const full = this.containedKey(path);
    this.ensureDir(dirname(full));
    const partial = this.partialPath(full);
    let renamed = false;
    try {
      writeFileSync(partial, data, { flag: 'wx', mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(partial, 0o600);
      renameSync(partial, full);
      renamed = true;
    } finally {
      if (!renamed) rmSync(partial, { force: true });
    }
  }

  /** Streams into a sibling temporary file and renames it over the key, so a source that is the stored object itself is never truncated and a refused upload leaves the stored object as it was; in privateMode enforces 0700 dirs and 0600 mode, otherwise an existing object keeps its mode as a plain write would. */
  async uploadFile(path: string, filePath: string, _mime?: string, sha256?: string, opts?: UploadFileOptions): Promise<void> {
    const exclusive = opts?.exclusive === true;
    const full = (this.privateMode || exclusive) ? this.containedKey(path) : this.contained(path);
    if (exclusive) this.assertNoSymlinkSegments(full, path);
    this.ensureDir(dirname(full));
    const partial = this.partialPath(full);
    const hash = createHash('sha256');
    let renamed = false;
    try {
      const writeOpts = this.privateMode ? { flags: 'wx', mode: 0o600 } : { flags: 'wx' };
      await pipeline(createReadStream(filePath).on('data', chunk => hash.update(chunk)), createWriteStream(partial, writeOpts));
      if (sha256 !== undefined && hash.digest('hex') !== sha256) throw fileChangedDuringUpload(filePath);
      if (this.privateMode) {
        if (process.platform !== 'win32') chmodSync(partial, 0o600);
      } else if (!exclusive && existsSync(full)) {
        chmodSync(partial, statSync(full).mode & 0o7777);
      }
      if (exclusive) {
        try {
          linkSync(partial, full);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'EEXIST') throw new StorageAlreadyExistsError(path);
          if (isHardlinkUnsupportedCode(code)) {
            copyStagedExclusiveFallback(partial, full, {
              mode: this.privateMode ? 0o600 : null,
              strictMode: this.privateMode,
              alreadyExistsKey: path,
            });
          } else {
            throw err;
          }
        }
      } else {
        renameSync(partial, full);
        renamed = true;
      }
    } finally {
      if (!renamed) rmSync(partial, { force: true });
    }
  }

  async uploadExclusive(path: string, data: Buffer | Uint8Array, _contentType?: string): Promise<void> {
    const full = this.containedKey(path);
    this.assertNoSymlinkSegments(full, path);
    this.ensureDir(dirname(full));
    const partial = this.partialPath(full);
    try {
      writeFileSync(partial, data, this.privateMode ? { flag: 'wx', mode: 0o600 } : { flag: 'wx' });
      if (this.privateMode && process.platform !== 'win32') chmodSync(partial, 0o600);
      try {
        linkSync(partial, full);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') throw new StorageAlreadyExistsError(path);
        if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
          throw new Error(`LocalStorage.uploadExclusive requires filesystem hardlink support (${code}): ${path}`);
        }
        throw err;
      }
    } finally {
      rmSync(partial, { force: true });
    }
  }

  async downloadBounded(path: string, maxBytes: number): Promise<Buffer> {
    validateMaxBytes(maxBytes);
    const full = this.containedKey(path);
    this.assertNoSymlinkSegments(full, path);
    const openFlags = process.platform !== 'win32'
      ? (fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
      : fsConstants.O_RDONLY;
    let fd: number;
    try {
      fd = openSync(full, openFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        throw new Error(`File not found in storage: ${path}`);
      }
      if (code === 'ELOOP') {
        throw new Error('Path traversal blocked: symlink refused at ' + path);
      }
      throw err;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error(`Storage path is not a regular file: ${path}`);
      if (st.size > maxBytes) throw new StorageObjectTooLargeError(path, maxBytes, st.size);
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const toRead = Math.min(BOUNDED_READ_CHUNK_BYTES, maxBytes - total + 1);
        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = readSync(fd, buf, 0, toRead, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) throw new StorageObjectTooLargeError(path, maxBytes, total);
        chunks.push(buf.subarray(0, bytesRead));
      }
      return Buffer.concat(chunks, total);
    } finally {
      closeSync(fd);
    }
  }

  async download(path: string): Promise<Buffer> {
    const full = this.contained(path);
    if (this.privateMode) this.assertNoSymlinkSegments(full, path);
    if (!existsSync(full)) throw new Error(`File not found in storage: ${path}`);
    return readFileSync(full);
  }

  async delete(path: string): Promise<void> {
    const full = this.contained(path);
    if (this.privateMode) this.assertNoSymlinkSegments(full, path);
    if (existsSync(full)) unlinkSync(full);
  }

  async exists(path: string): Promise<boolean> {
    const full = this.contained(path);
    if (this.privateMode) this.assertNoSymlinkSegments(full, path);
    return existsSync(full);
  }

  async list(prefix: string): Promise<string[]> {
    const dir = this.contained(prefix);
    if (!existsSync(dir)) return [];
    const results: string[] = [];
    function walk(d: string, rel: string) {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(join(d, entry.name), entryRel);
        } else {
          results.push(`${prefix}/${entryRel}`);
        }
      }
    }
    walk(dir, '');
    return results;
  }

  async listWithMeta(prefix: string, opts?: { fileIdentity?: boolean }): Promise<StorageObjectMeta[]> {
    const dir = this.contained(prefix);
    this.assertNoSymlinkSegments(dir, prefix);
    const dirStat = tryLstat(dir);
    if (!dirStat || !dirStat.isDirectory()) return [];
    const cleanPrefix = relative(this.canonicalBase, dir).split(sep).join('/');
    const results: StorageObjectMeta[] = [];
    const walk = (d: string, rel: string) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- d is contained() under canonicalBase and entry.name comes from readdirSync
        const fullEntry = join(d, entry.name);
        if (entry.isDirectory()) {
          walk(fullEntry, entryRel);
        } else if (entry.isFile()) {
          if (PARTIAL_FILE_RE.test(entry.name)) continue;
          const st = tryStat(fullEntry);
          if (!st) continue;
          const id = opts?.fileIdentity ? statSync(fullEntry, { bigint: true, throwIfNoEntry: false }) : undefined;
          results.push({
            key: cleanPrefix ? `${cleanPrefix}/${entryRel}` : entryRel,
            size: st.size,
            lastModifiedMs: st.mtimeMs,
            ...(id ? { mtimeNs: id.mtimeNs.toString(), ino: id.ino.toString() } : {}),
          });
        }
      }
    };
    walk(dir, '');
    results.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return results;
  }

  async headMeta(path: string): Promise<StorageObjectHead | null> {
    const full = this.containedKey(path);
    this.assertNoSymlinkSegments(full, path);
    const openFlags = process.platform !== 'win32'
      ? (fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
      : fsConstants.O_RDONLY;
    let fd: number;
    try {
      fd = openSync(full, openFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      if (code === 'ELOOP') throw new Error('Path traversal blocked: symlink refused at ' + path);
      throw err;
    }
    try {
      const bigSt = fstatSync(fd, { bigint: true });
      if (!bigSt.isFile()) return null;
      return {
        key: path,
        size: Number(bigSt.size),
        lastModifiedMs: Number(bigSt.mtimeMs),
        mtimeNs: bigSt.mtimeNs.toString(),
        ino: bigSt.ino.toString(),
      };
    } finally {
      closeSync(fd);
    }
  }

  async downloadRange(
    path: string,
    start: number,
    endInclusive: number,
    maxBytes: number,
    _opts?: StorageRangeOptions,
  ): Promise<StorageRangeResult> {
    const length = validateByteRange(path, start, endInclusive, maxBytes);
    const full = this.containedKey(path);
    this.assertNoSymlinkSegments(full, path);
    const openFlags = process.platform !== 'win32'
      ? (fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
      : fsConstants.O_RDONLY;
    let fd: number;
    try {
      fd = openSync(full, openFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new StoragePreconditionFailedError(path, 'file missing');
      if (code === 'ELOOP') throw new Error('Path traversal blocked: symlink refused at ' + path);
      throw err;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error(`Storage path is not a regular file: ${path}`);
      if (endInclusive >= st.size) {
        throw new StoragePreconditionFailedError(path, `range ${start}-${endInclusive} exceeds file size ${st.size}`);
      }
      const buf = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const bytesRead = readSync(fd, buf, filled, length - filled, start + filled);
        if (bytesRead === 0) {
          throw new StoragePreconditionFailedError(path, `file shrank during range read at offset ${start + filled}`);
        }
        filled += bytesRead;
      }
      return {
        data: buf,
        totalSize: st.size,
        contentRangeStart: start,
        contentRangeEnd: endInclusive,
      };
    } finally {
      closeSync(fd);
    }
  }

  async downloadStream(path: string, opts?: StorageStreamOptions): Promise<StorageStreamResult> {
    if (opts?.maxBytes !== undefined) validateMaxBytes(opts.maxBytes);
    const startByte = opts?.startByte ?? 0;
    if (!Number.isInteger(startByte) || startByte < 0) {
      throw new RangeError(`Invalid startByte ${startByte} for ${path}`);
    }
    const full = this.containedKey(path);
    this.assertNoSymlinkSegments(full, path);
    const openFlags = process.platform !== 'win32'
      ? (fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
      : fsConstants.O_RDONLY;
    let fd: number;
    try {
      fd = openSync(full, openFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new StoragePreconditionFailedError(path, 'file missing');
      if (code === 'ELOOP') throw new Error('Path traversal blocked: symlink refused at ' + path);
      throw err;
    }
    let st: ReturnType<typeof fstatSync>;
    try {
      st = fstatSync(fd);
      if (!st.isFile()) throw new Error(`Storage path is not a regular file: ${path}`);
      if (startByte > st.size) {
        throw new StoragePreconditionFailedError(path, `startByte ${startByte} exceeds file size ${st.size}`);
      }
    } catch (err) {
      closeSync(fd);
      throw err;
    }
    const maxBytes = opts?.maxBytes;
    const signal = opts?.signal;
    const CHUNK = 64 * 1024;
    let pos = startByte;
    let seen = 0;
    let closed = false;
    const closeOnce = () => {
      if (!closed) {
        closed = true;
        try { closeSync(fd); } catch {}
      }
    };
    const webStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (signal?.aborted) {
          closeOnce();
          controller.error(new Error('Aborted'));
          return;
        }
        try {
          const buf = Buffer.allocUnsafe(CHUNK);
          const n = readSync(fd, buf, 0, CHUNK, pos);
          if (n <= 0) {
            closeOnce();
            controller.close();
            return;
          }
          pos += n;
          seen += n;
          if (maxBytes !== undefined && seen > maxBytes) {
            closeOnce();
            controller.error(new StorageObjectTooLargeError(path, maxBytes, seen));
            return;
          }
          controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, n));
        } catch (err) {
          closeOnce();
          controller.error(err);
        }
      },
      cancel() {
        closeOnce();
      },
    });
    return {
      stream: webStream,
      size: Math.max(0, st.size - startByte),
    };
  }

  async hashObject(path: string): Promise<{ size: number; sha256: string }> {
    const full = this.contained(path);
    if (this.privateMode) this.assertNoSymlinkSegments(full, path);
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(full)) { hash.update(chunk); size += chunk.length; }
    return { size, sha256: hash.digest('hex') };
  }

  async getUrl(path: string): Promise<string> {
    return pathToFileURL(this.contained(path)).href; // encoded: a key with `#`, `?` or `%` names the stored file, not a truncated path
  }
}
