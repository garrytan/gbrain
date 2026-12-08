import { chmodSync, closeSync, constants as fsConstants, createReadStream, createWriteStream, fchmodSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, readSync, statSync, writeFileSync, writeSync, unlinkSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, type Stats } from 'fs';
import { pipeline } from 'stream/promises';
import { join, dirname, resolve, basename, relative, sep } from 'path';
import { createHash, randomBytes } from 'crypto';
import {
  fileChangedDuringUpload,
  StorageAlreadyExistsError,
  StorageNotPrivateError,
  StorageObjectTooLargeError,
  validateMaxBytes,
  type StorageBackend,
  type StorageObjectMeta,
} from '../storage.ts';

export interface LocalStorageOptions {
  /**
   * Enforce strict local privacy: refuse world-writable base paths (/tmp or mode & 0o002),
   * enforce 0700 directory permissions, and perform atomic 0600 { flag: 'wx' } .partial + rename
   * writes in both upload() and uploadFile().
   */
  privateMode?: boolean;
}

const SHARED_WORLD_WRITABLE_ROOTS = new Set(['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']);
const BOUNDED_READ_CHUNK_BYTES = 64 * 1024;
const PARTIAL_FILE_RE = /^\..+\.[0-9a-f]{12}\.partial$/;

function isWorldWritable(mode: number): boolean {
  return process.platform !== 'win32' && (mode & 0o002) !== 0;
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

function initPrivateBasePath(basePath: string): string {
  const resolved = resolve(basePath);
  if (process.platform !== 'win32' && SHARED_WORLD_WRITABLE_ROOTS.has(resolved)) {
    throw new StorageNotPrivateError(basePath, 'refusing world-writable temporary root');
  }

  const existing = tryLstat(resolved);
  if (existing !== null) {
    if (existing.isSymbolicLink() && process.platform !== 'win32') {
      const parentSt = statSync(dirname(resolved));
      if (isWorldWritable(parentSt.mode)) {
        throw new StorageNotPrivateError(basePath, 'refusing symlink inside world-writable directory');
      }
    }
    const canonical = realpathSync(resolved);
    const st = statSync(canonical);
    if (!st.isDirectory()) {
      throw new StorageNotPrivateError(basePath, 'base path is not a directory');
    }
    if (process.platform !== 'win32') {
      if (SHARED_WORLD_WRITABLE_ROOTS.has(canonical)) {
        throw new StorageNotPrivateError(basePath, 'refusing world-writable temporary root');
      }
      if (isWorldWritable(st.mode)) {
        throw new StorageNotPrivateError(basePath, `base path is world-writable (mode 0${(st.mode & 0o7777).toString(8)})`);
      }
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw new StorageNotPrivateError(basePath, 'base path is not owned by the current user');
      }
      const parent = dirname(canonical);
      if (parent !== canonical) {
        const parentSt = statSync(parent);
        if (isWorldWritable(parentSt.mode)) {
          if ((parentSt.mode & 0o1000) === 0) {
            throw new StorageNotPrivateError(basePath, 'base path parent is world-writable without sticky bit');
          }
          if ((st.mode & 0o077) !== 0) {
            throw new StorageNotPrivateError(basePath, `base path inside world-writable directory has non-private mode 0${(st.mode & 0o7777).toString(8)}`);
          }
        }
      }
      chmodSync(canonical, 0o700);
    }
    return canonical;
  }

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
    if (ancestorParent !== cur && isWorldWritable(statSync(ancestorParent).mode)) {
      throw new StorageNotPrivateError(basePath, 'refusing symlink ancestor inside world-writable directory');
    }
  }
  const ancestorCanonical = realpathSync(cur);
  const ancestorSt = statSync(ancestorCanonical);
  if (!ancestorSt.isDirectory()) {
    throw new StorageNotPrivateError(basePath, 'ancestor path is not a directory');
  }
  if (process.platform !== 'win32') {
    if (SHARED_WORLD_WRITABLE_ROOTS.has(ancestorCanonical) || isWorldWritable(ancestorSt.mode)) {
      throw new StorageNotPrivateError(basePath, `refusing to create private storage inside world-writable directory ${ancestorCanonical}`);
    }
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
      this.canonicalBase = initPrivateBasePath(basePath);
    } else {
      mkdirSync(basePath, { recursive: true });
      this.canonicalBase = realpathSync(basePath);
    }
  }

  private contained(path: string): string {
    const full = resolve(this.canonicalBase, path);
    if (!full.startsWith(this.canonicalBase + '/') && full !== this.canonicalBase) {
      throw new Error('Path traversal blocked: ' + path + ' resolves outside storage root');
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
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- full is containedKey() under the storage root; the partial is its sibling named from its basename and random hex
    return join(dirname(full), `.${basename(full)}.${randomBytes(6).toString('hex')}.partial`);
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
  async uploadFile(path: string, filePath: string, _mime?: string, sha256?: string): Promise<void> {
    const full = this.privateMode ? this.containedKey(path) : this.contained(path);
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
      } else if (existsSync(full)) {
        chmodSync(partial, statSync(full).mode & 0o7777);
      }
      renameSync(partial, full);
      renamed = true;
    } finally {
      if (!renamed) rmSync(partial, { force: true });
    }
  }

  async uploadExclusive(path: string, data: Buffer | Uint8Array, _contentType?: string): Promise<void> {
    const full = this.containedKey(path);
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
          const mode = this.privateMode ? 0o600 : 0o666;
          let fd: number;
          try {
            fd = openSync(full, 'wx', mode);
          } catch (wxErr) {
            if ((wxErr as NodeJS.ErrnoException).code === 'EEXIST') throw new StorageAlreadyExistsError(path);
            throw wxErr;
          }
          let written = false;
          try {
            if (this.privateMode && process.platform !== 'win32') fchmodSync(fd, 0o600);
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
            let offset = 0;
            while (offset < buf.byteLength) {
              const n = writeSync(fd, buf, offset, buf.byteLength - offset);
              if (n <= 0) throw new Error(`Short write while storing ${path}`);
              offset += n;
            }
            written = true;
          } finally {
            closeSync(fd);
            if (!written) rmSync(full, { force: true });
          }
          return;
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
    let parentReal: string;
    try {
      parentReal = realpathSync(dirname(full));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`File not found in storage: ${path}`);
      }
      throw err;
    }
    if (parentReal !== this.canonicalBase && !parentReal.startsWith(this.canonicalBase + '/')) {
      throw new Error('Path traversal blocked: ' + path + ' resolves outside storage root');
    }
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
    if (!existsSync(full)) throw new Error(`File not found in storage: ${path}`);
    return readFileSync(full);
  }

  async delete(path: string): Promise<void> {
    const full = this.contained(path);
    if (existsSync(full)) unlinkSync(full);
  }

  async exists(path: string): Promise<boolean> {
    return existsSync(this.contained(path));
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

  async listWithMeta(prefix: string): Promise<StorageObjectMeta[]> {
    const dir = this.contained(prefix);
    const cleanPrefix = prefix.replace(/\/+$/, '');
    const dirStat = tryLstat(dir);
    if (!dirStat || !dirStat.isDirectory()) return [];
    const results: StorageObjectMeta[] = [];
    const walk = (d: string, rel: string) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        if (PARTIAL_FILE_RE.test(entry.name)) continue;
        const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- d is contained() under canonicalBase and entry.name comes from readdirSync
        const fullEntry = join(d, entry.name);
        if (entry.isDirectory()) {
          walk(fullEntry, entryRel);
        } else if (entry.isFile()) {
          const st = tryStat(fullEntry);
          if (!st) continue;
          results.push({
            key: cleanPrefix ? `${cleanPrefix}/${entryRel}` : entryRel,
            size: st.size,
            lastModifiedMs: st.mtimeMs,
          });
        }
      }
    };
    walk(dir, '');
    results.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return results;
  }

  async hashObject(path: string): Promise<{ size: number; sha256: string }> {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(this.contained(path))) { hash.update(chunk); size += chunk.length; }
    return { size, sha256: hash.digest('hex') };
  }

  async getUrl(path: string): Promise<string> {
    return `file://${this.contained(path)}`;
  }
}
