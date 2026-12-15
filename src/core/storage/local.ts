import { chmodSync, closeSync, constants as fsConstants, createReadStream, createWriteStream, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readSync, statSync, writeFileSync, writeSync, unlinkSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, type Stats } from 'fs';
import { pipeline } from 'stream/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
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
import { flushDirectory, flushFile } from '../fs-durable.ts';
import { protectNewBackupPath } from '../backup/private-path.ts';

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
    throw new StorageNotPrivateError(target, 'refusing symlink directory inside private storage', 'symlink');
  }
  if (!st.isDirectory()) {
    throw new StorageNotPrivateError(target, 'path segment is not a directory', 'chmod_unsupported');
  }
  if (isWorldWritable(st.mode)) {
    throw new StorageNotPrivateError(target, `directory is world-writable (mode 0${(st.mode & 0o7777).toString(8)})`, 'world_writable');
  }
}

function createOrTightenPrivateDir(target: string): boolean {
  const existing = tryLstat(target);
  if (existing !== null) {
    assertPrivateDirStats(target, existing);
    if (process.platform !== 'win32' && (existing.mode & 0o777) !== 0o700) {
      chmodSync(target, 0o700);
    }
    return false;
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
  return !raced;
}

function writeAllSync(fd: number, data: Buffer | Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    offset += writeSync(fd, data, offset, data.byteLength - offset);
  }
}

async function writeDurableStagingFile(partial: string, data: Buffer | Uint8Array, privateMode: boolean): Promise<void> {
  if (privateMode && process.platform === 'win32') {
    const emptyFd = openSync(partial, 'wx', 0o600);
    closeSync(emptyFd);
    await protectNewBackupPath(partial, 'file');
    const fd = openSync(partial, 'r+');
    try {
      writeAllSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return;
  }
  const fd = openSync(partial, 'wx', privateMode ? 0o600 : 0o666);
  try {
    if (privateMode && process.platform !== 'win32') fchmodSync(fd, 0o600);
    writeAllSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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
      throw new StorageNotPrivateError(basePath, `ancestor ${parent} is owned by another user (uid ${parentSt.uid})`, 'not_owner');
    }
    const sticky = (parentSt.mode & 0o1000) !== 0;
    if (isWorldWritable(parentSt.mode)) {
      if (!sticky) {
        throw new StorageNotPrivateError(basePath, `ancestor ${parent} is world-writable without sticky bit`, 'world_writable');
      }
      if ((childSt.mode & 0o077) !== 0) {
        throw new StorageNotPrivateError(basePath, `directory inside world-writable ancestor ${parent} has non-private mode 0${(childSt.mode & 0o7777).toString(8)}`, 'world_writable');
      }
      if (uid !== undefined && childSt.uid !== uid) {
        throw new StorageNotPrivateError(basePath, `directory inside world-writable ancestor ${parent} is not owned by the current user`, 'not_owner');
      }
    } else if ((parentSt.mode & 0o020) !== 0 && !sticky) {
      throw new StorageNotPrivateError(basePath, `ancestor ${parent} is group-writable without sticky bit`, 'world_writable');
    }
    childPath = parent;
    childSt = parentSt;
  }
}

function initPrivateBasePath(basePath: string): string {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- basePath is the configured LocalStorage root; initPrivateBasePath validates ownership, permissions, and ancestors before returning canonicalBase
  const resolved = resolve(basePath);
  const uid = process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (process.platform !== 'win32') {
    if (dirname(resolved) === resolved) {
      throw new StorageNotPrivateError(basePath, 'refusing filesystem root as private storage base');
    }
    if (SHARED_WORLD_WRITABLE_ROOTS.has(resolved)) {
      throw new StorageNotPrivateError(basePath, 'refusing world-writable temporary root', 'tmp_root');
    }
  }

  const existing = tryLstat(resolved);
  if (existing !== null) {
    if (existing.isSymbolicLink() && process.platform !== 'win32') {
      const parentSt = statSync(dirname(resolved));
      if (isWorldWritable(parentSt.mode) || isWritableNonSticky(parentSt.mode) || isUntrustedOwner(parentSt.uid, uid)) {
        throw new StorageNotPrivateError(basePath, 'refusing symlink inside untrusted, group-, or world-writable directory', 'symlink');
      }
    }
    const canonical = realpathSync(resolved);
    const st = statSync(canonical);
    if (!st.isDirectory()) {
      throw new StorageNotPrivateError(basePath, 'base path is not a directory', 'chmod_unsupported');
    }
    if (process.platform !== 'win32') {
      if (dirname(canonical) === canonical) {
        throw new StorageNotPrivateError(basePath, 'refusing filesystem root as private storage base', 'world_writable');
      }
      if (SHARED_WORLD_WRITABLE_ROOTS.has(canonical)) {
        throw new StorageNotPrivateError(basePath, 'refusing world-writable temporary root', 'tmp_root');
      }
      if (isWorldWritable(st.mode)) {
        throw new StorageNotPrivateError(basePath, `base path is world-writable (mode 0${(st.mode & 0o7777).toString(8)})`, 'world_writable');
      }
      if (uid !== undefined && st.uid !== uid) {
        throw new StorageNotPrivateError(basePath, 'base path is not owned by the current user', 'not_owner');
      }
      assertPrivateAncestors(basePath, canonical, st);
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
      throw new StorageNotPrivateError(basePath, `ancestor ${ancestorCanonical} is owned by another user (uid ${ancestorSt.uid})`, 'not_owner');
    }
    if (SHARED_WORLD_WRITABLE_ROOTS.has(ancestorCanonical)) {
      throw new StorageNotPrivateError(basePath, `refusing to create private storage inside world-writable temporary directory ${ancestorCanonical}`, 'tmp_root');
    }
    if (isWorldWritable(ancestorSt.mode)) {
      throw new StorageNotPrivateError(basePath, `refusing to create private storage inside world-writable directory ${ancestorCanonical}`, 'world_writable');
    }
    if ((ancestorSt.mode & 0o020) !== 0 && (ancestorSt.mode & 0o1000) === 0) {
      throw new StorageNotPrivateError(basePath, `refusing to create private storage inside group-writable directory ${ancestorCanonical}`, 'world_writable');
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

  /** Async private-mode factory that applies owner-only Windows ACLs to newly created root segments before opening. */
  static async createPrivate(basePath: string): Promise<LocalStorage> {
    if (process.platform === 'win32') {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizing caller-provided private storage root before owner-only mkdir
      const resolved = resolve(basePath);
      const missing: string[] = [];
      let cur = resolved;
      while (tryLstat(cur) === null) {
        missing.push(cur);
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      for (let i = missing.length - 1; i >= 0; i--) {
        const target = missing[i]!;
        const parent = dirname(target);
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- staging sibling inside validated parent before atomic rename
        const staged = join(parent, '.gbrain-dir.' + randomBytes(8).toString('hex'));
        mkdirSync(staged, { mode: 0o700 });
        try {
          await protectNewBackupPath(staged, 'directory');
          renameSync(staged, target);
          flushDirectory(parent, { bestEffort: true });
        } catch (err) {
          rmSync(staged, { recursive: true, force: true });
          const raced = tryLstat(target);
          if (raced === null) throw err;
          assertPrivateDirStats(target, raced);
        }
      }
    }
    return new LocalStorage(basePath, { privateMode: true });
  }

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

  private async ensureDir(dir: string): Promise<void> {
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
      if (process.platform === 'win32') {
        const existing = tryLstat(cur);
        if (existing !== null) {
          assertPrivateDirStats(cur, existing);
          continue;
        }
        // Stage empty directory, apply owner-only Windows ACL while empty, then atomically rename so concurrent writers never race protectNewBackupPath.
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- cur is verified under canonicalBase; sibling temp dir uses randomBytes hex only
        const staged = join(dirname(cur), '.gbrain-dir.' + randomBytes(8).toString('hex'));
        mkdirSync(staged, { mode: 0o700 });
        try {
          await protectNewBackupPath(staged, 'directory');
          renameSync(staged, cur);
          flushDirectory(dirname(cur));
        } catch (err) {
          rmSync(staged, { recursive: true, force: true });
          const raced = tryLstat(cur);
          if (raced !== null) {
            assertPrivateDirStats(cur, raced);
          } else {
            throw err;
          }
        }
      } else {
        const created = createOrTightenPrivateDir(cur);
        if (created) flushDirectory(dirname(cur));
      }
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
    await this.ensureDir(dirname(full));
    const partial = this.partialPath(full);
    let renamed = false;
    try {
      await writeDurableStagingFile(partial, data, true);
      renameSync(partial, full);
      renamed = true;
      flushDirectory(dirname(full));
    } finally {
      if (!renamed) rmSync(partial, { force: true });
    }
  }

  /** Streams into a sibling temporary file and renames it over the key, so a source that is the stored object itself is never truncated and a refused upload leaves the stored object as it was; in privateMode enforces 0700 dirs and 0600 mode, otherwise an existing object keeps its mode as a plain write would. */
  async uploadFile(path: string, filePath: string, _mime?: string, sha256?: string): Promise<void> {
    const full = this.privateMode ? this.containedKey(path) : this.contained(path);
    await this.ensureDir(dirname(full));
    const partial = this.partialPath(full);
    const hash = createHash('sha256');
    let renamed = false;
    try {
      if (this.privateMode && process.platform === 'win32') {
        const emptyFd = openSync(partial, 'wx', 0o600);
        closeSync(emptyFd);
        await protectNewBackupPath(partial, 'file');
        await pipeline(createReadStream(filePath).on('data', chunk => hash.update(chunk)), createWriteStream(partial, { flags: 'r+' }));
      } else {
        const writeOpts = this.privateMode ? { flags: 'wx', mode: 0o600 } : { flags: 'wx' };
        await pipeline(createReadStream(filePath).on('data', chunk => hash.update(chunk)), createWriteStream(partial, writeOpts));
      }
      if (sha256 !== undefined && hash.digest('hex') !== sha256) throw fileChangedDuringUpload(filePath);
      if (this.privateMode) {
        if (process.platform !== 'win32') chmodSync(partial, 0o600);
        flushFile(partial);
      } else if (existsSync(full)) {
        chmodSync(partial, statSync(full).mode & 0o7777);
      }
      renameSync(partial, full);
      renamed = true;
      if (this.privateMode) flushDirectory(dirname(full));
    } finally {
      if (!renamed) rmSync(partial, { force: true });
    }
  }

  async uploadExclusive(path: string, data: Buffer | Uint8Array, _contentType?: string): Promise<void> {
    const full = this.containedKey(path);
    this.assertNoSymlinkSegments(full, path);
    await this.ensureDir(dirname(full));
    const partial = this.partialPath(full);
    try {
      await writeDurableStagingFile(partial, data, this.privateMode);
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
      flushDirectory(dirname(full));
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

  async listWithMeta(prefix: string): Promise<StorageObjectMeta[]> {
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
    const full = this.contained(path);
    if (this.privateMode) this.assertNoSymlinkSegments(full, path);
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(full)) { hash.update(chunk); size += chunk.length; }
    return { size, sha256: hash.digest('hex') };
  }

  async getUrl(path: string): Promise<string> {
    return `file://${this.contained(path)}`;
  }
}
