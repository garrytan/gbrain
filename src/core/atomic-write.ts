/**
 * Atomic file write for brain-repo markdown writers.
 *
 * Write path: unique tmp sibling opened with the requested (or the target's
 * original) mode and fchmod-ed to it → write → fsync → close → (optional
 * verify of the on-disk bytes) → rename over the target.
 * The rename is atomic on POSIX filesystems, so readers never observe a torn
 * file; a crash mid-write leaves only a tmp sibling, never a corrupt target.
 *
 * The tmp name is a short hidden sibling, `.<sha256(target)>.tmp.<uuid>`, so
 * a valid target basename near NAME_MAX still gets a valid stage name (#5861),
 * the stage stays bound to its full target path, and concurrent writers (two fixers,
 * a fixer racing a render) can never collide on the tmp path itself. Note the
 * rename does NOT prevent lost updates between two read-modify-write writers —
 * callers that need that take the per-page lock (src/core/page-lock.ts).
 *
 * Every module used to roll its own copy of this pattern (write-through,
 * skillopt, schema-pack/mutate, self-upgrade, …). This is the shared home;
 * migrating the older copies is tracked in TODOS.md.
 */

import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from 'fs';
import { createHash, randomUUID } from 'crypto';
import { copyRules } from './custody/libc.ts';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { assertManagedFilesystemWrite } from './persistence/filesystem-guard.ts';
import { flushDirectory } from './fs-durable.ts';
import { assertNotLossyRewrite } from './lossy-rewrite.ts';
import { StorageAlreadyExistsError } from './storage.ts';

export interface AtomicWriteOpts {
  /** Preallocated by a durable recovery journal before any filesystem sink. */
  stagingPath?: string;
  /** Synchronous boundary after the staging file is flushed and closed. */
  afterStagingFlush?: () => void;
  /** Required by journaled publication: real directory durability errors propagate. */
  durable?: boolean;
  /**
   * Called with the bytes read back from the tmp file BEFORE the rename.
   * Throw to abort the write — the tmp file is removed and the target is
   * left untouched. Use this to validate that what actually landed on disk
   * still parses (backlinks uses parseMarkdown here).
   */
  verify?: (onDisk: string) => void;
  /**
   * Exact permission bits for the written file. The stage is opened with this
   * mode and then fchmod-ed on its descriptor past the umask before any byte is
   * written, so content never sits in a looser file; a rewrite reasserts it over
   * the existing target's mode. Omitted: preserve the existing target's mode,
   * else 0644 & ~umask.
   */
  mode?: number;
  /** Puts the finished staging file at the target instead of a plain rename (replace-file.ts keeps what stood there). */
  publish?: (stagingPath: string, filePath: string) => void;
}

function createPrivateDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw error;
  }
  if (process.platform === 'win32') return;
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fchmodSync(fd, 0o700); } finally { closeSync(fd); }
}

/**
 * Create `dir` for gbrain-private files. A missing `root` is created with
 * default-permission ancestors and only `root` itself made exactly 0700 (past
 * the umask); each missing directory between `root` and `dir` is gbrain's own
 * layout and is created 0700 too. A directory that already exists, which may
 * be one the user chose, is never chmod-ed.
 */
export function mkdirPrivate(dir: string, root: string = dir): void {
  if (existsSync(dir)) return;
  const below = relative(root, dir);
  if (below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below)) throw new Error(`mkdirPrivate: ${dir} is outside ${root}`);
  if (!existsSync(root)) {
    mkdirSync(dirname(root), { recursive: true });
    createPrivateDir(root);
  }
  let current = root;
  for (const part of below ? below.split(sep) : []) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- `below` is relative(root, dir), rejected above when it escapes root; parts walk only between root and dir.
    current = join(current, part);
    createPrivateDir(current);
  }
}

export function atomicStagingPath(filePath: string): string {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- internal name allocation only; coordinator checks owner-root containment before staging and publication.
  return `${stagingPrefix(resolve(filePath))}${randomUUID()}`;
}

function stagingPrefix(target: string): string {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the second segment is a fixed-shape name built from a sha256 hex digest (no separators or ..); dirname is the already-resolved target's own directory.
  return join(dirname(target), `.${createHash('sha256').update(target).digest('hex')}.tmp.`);
}

export function validateAtomicStagingPath(filePath: string, stagingPath: string): void {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalization for the exact sibling check below; callers authorize and confine the target before filesystem use.
  const target = resolve(filePath);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalized only to reject non-sibling stages below; recovery also checks symlink-aware root containment before file access.
  const staged = resolve(stagingPath);
  const prefix = [stagingPrefix(target), `${target}.tmp.`].find(candidate => staged.startsWith(candidate));
  if (dirname(target) !== dirname(staged) || !prefix
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(staged.slice(prefix.length))) {
    throw new Error('atomic-write: invalid journaled staging path');
  }
}

/** Gives a new file the group of the one it replaces. False when the system doesn't let this user do that: the group it has then may do no more than everybody. */
function sameGroup(fd: number, gid: number): boolean {
  if (fstatSync(fd).gid === gid) return true;
  try { fchownSync(fd, -1, gid); return true; } catch { return false; } // silent-read-ok: the caller then takes away what was the other group's
}

/** What a disk answers whose files have no modes of their own, as some network disks. Of a file it just made, this user may change the mode anywhere else. */
const NO_MODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL', 'ENOSYS']);

/** An open file that will take the place of `target` can be used by those who can use `target` and by nobody else. `mode` replaces the target's own; one that takes access away ends the finer rules too. */
export function usableAs(target: string, fd: number, mode?: number | null, old = statSync(target)): void {
  let wanted = mode ?? old.mode & 0o7777;
  if (!sameGroup(fd, old.gid)) wanted = wanted & ~0o070 | (wanted >> 3 & wanted & 7) << 3;
  const kept = copyRules(old.mode & 0o077 & ~wanted ? null : target, fd);
  try { fchmodSync(fd, kept ? wanted : wanted & 0o700); } catch (error) { if (!NO_MODES.has((error as NodeJS.ErrnoException).code!)) throw error; }
  if (!kept) process.stderr.write(`[gbrain] ${target}: who may open it could not be carried over, so only its owner can open it now. Give others their access back if they need it.\n`);
}

/**
 * Creates `staged`, which will take the place of `target`, and opens it to write; it is `usableAs` the target before it
 * holds anything. A file that is new there gets `mode`, else 0644 & ~umask. open(2) masks a mode by the umask, which can
 * silently drop group-write bits, so the descriptor is fchmod-ed to the exact one; a path chmod could follow a swapped stage.
 */
export function openInPlaceOf(target: string, staged: string, mode?: number | null): number {
  let old: Stats | undefined;
  try { old = statSync(target, { throwIfNoEntry: false }); } catch { /* silent-read-ok: no file there that could be asked */ }
  const fd = openSync(staged, 'wx', old ? 0o600 : mode ?? 0o644);
  try {
    if (old) usableAs(target, fd, mode, old); else if (mode != null) fchmodSync(fd, mode);
    return fd;
  } catch (error) { closeSync(fd); rmSync(staged, { force: true }); throw error; }
}

/** Writes `text` to `staged`, which will take the place of `target` (`openInPlaceOf`). What a stopped run left under that name goes. */
export function writeInPlaceOf(target: string, staged: string, text: string | Uint8Array): void {
  rmSync(staged, { force: true });
  const fd = openInPlaceOf(target, staged);
  try { writeFileSync(fd, text); } finally { closeSync(fd); }
}

export function atomicWriteFileSync(filePath: string, content: string | Uint8Array, opts?: AtomicWriteOpts): void {
  assertManagedFilesystemWrite(filePath);
  assertNotLossyRewrite(filePath, content);
  if (opts?.stagingPath) validateAtomicStagingPath(filePath, opts.stagingPath);
  const tmpPath = opts?.stagingPath ?? atomicStagingPath(filePath);
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content);
  let created: ReturnType<typeof fstatSync> | undefined;

  try {
    const fd = openInPlaceOf(filePath, tmpPath, opts?.mode);
    try {
      created = fstatSync(fd);
      // Loop until every byte lands: writeSync may legally return a short
      // count under disk pressure/quotas, and a silent short write that
      // truncates AFTER valid frontmatter would pass a frontmatter-only
      // verifier and atomically install truncated content.
      let off = 0;
      while (off < buf.length) {
        const n = writeSync(fd, buf, off, buf.length - off);
        if (n <= 0) throw new Error(`atomic-write: short write at offset ${off}/${buf.length}`);
        off += n;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    opts?.afterStagingFlush?.();
    if (opts?.verify) {
      opts.verify(readFileSync(tmpPath, 'utf-8'));
    }
    (opts?.publish ?? renameSync)(tmpPath, filePath);
    // Durability of the RENAME itself: fsync the parent directory so a power
    // loss can't silently drop the new directory entry (the target is never
    // corrupt either way — this closes the write-vanished window). Journaled
    // publication (`durable`) needs it; other writers keep it best-effort.
    flushDirectory(dirname(filePath), { bestEffort: !opts?.durable });
  } catch (err) {
    try {
      // A failed exclusive create owns nothing. A callback or another process
      // may also have replaced/changed our stage; never remove those bytes.
      const current = created ? lstatSync(tmpPath) : undefined;
      if (created && current?.isFile() && current.dev === created.dev && current.ino === created.ino
        && current.birthtimeMs === created.birthtimeMs && current.size <= buf.length) {
        const attempted = readFileSync(tmpPath);
        if (attempted.equals(buf.subarray(0, attempted.length))) unlinkSync(tmpPath);
      }
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}

/**
 * Replace the text of a file in place, without leaving it cut short (#13521). A whole copy of the new text is on the disk
 * beside it first, so a full disk shows there and the old text stays; when the file itself can't take the text after all,
 * the copy becomes the file, for its owner alone. In place, because the file's age dates a page without a date of its own,
 * and a new file would also lose its tags, its owner and its other names. Where the folder takes no copy, it is written
 * without one.
 */
export function rewriteFileSync(path: string, content: string | Uint8Array): void {
  if (!existsSync(path)) return writeFileSync(path, content);
  const file = realpathSync(path), bytes = typeof content === 'string' ? Buffer.from(content) : Buffer.from(content), fd = openSync(file, constants.O_WRONLY);
  try {
    assertNotLossyRewrite(file, content);
    const copy = atomicStagingPath(file);
    let copied = true;
    try {
      const draft = openInPlaceOf(file, copy, 0o600);
      try { writeFileSync(draft, bytes); fsyncSync(draft); } finally { closeSync(draft); }
    } catch (error) {
      if (!['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) { rmSync(copy, { force: true }); throw error; }
      copied = false;
    }
    try {
      // The new text goes over the old one, which is cut to the new length last; a kill in between leaves the copy.
      for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at, at);
      ftruncateSync(fd, bytes.length);
      fsyncSync(fd);
    } catch (error) {
      if (!copied) throw error;
      renameSync(copy, file);
      if (process.platform !== 'win32' && fstatSync(fd).mode & 0o077) process.stderr.write(`[gbrain] ${file} could not be written over (${(error as Error).message}), so a new file has its place. All its text is there, but only its owner can open it now: give others their access back if they need it.\n`);
      return;
    }
    if (copied) rmSync(copy, { force: true });
  } finally { closeSync(fd); }
}

export function isHardlinkUnsupportedCode(code: string | undefined): boolean {
  return code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS' || code === 'EOPNOTSUPP';
}

/**
 * Create-only fallback for filesystems without hardlink support (exFAT, FAT,
 * some network shares and FUSE mounts). Opens `destPath` atomically with
 * `O_CREAT | O_EXCL | O_NOFOLLOW` so an existing file or symlink is never
 * overwritten, copies verified bytes from `stagedPath`, fsyncs, and removes
 * `destPath` if a mid-copy write error occurs.
 */
export function copyStagedExclusiveFallback(
  stagedPath: string,
  destPath: string,
  opts: { mode: number | null; strictMode: boolean; alreadyExistsKey: string },
): void {
  let dstFd: number;
  try {
    dstFd = openSync(
      destPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (process.platform !== 'win32' ? constants.O_NOFOLLOW : 0),
      opts.mode ?? 0o644,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new StorageAlreadyExistsError(opts.alreadyExistsKey);
    if (code === 'ELOOP') throw new Error(`Path traversal blocked: symlink refused at ${opts.alreadyExistsKey}`);
    throw err;
  }

  let copied = false;
  let written = 0;
  try {
    if (opts.mode !== null && process.platform !== 'win32') {
      try {
        fchmodSync(dstFd, opts.mode);
      } catch (chmodErr) {
        const code = (chmodErr as NodeJS.ErrnoException).code;
        if (opts.strictMode || (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EOPNOTSUPP' && code !== 'EINVAL')) {
          throw chmodErr;
        }
      }
    }
    const srcFd = openSync(stagedPath, 'r');
    try {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      let bytesRead: number;
      while ((bytesRead = readSync(srcFd, chunk, 0, chunk.length, null)) > 0) {
        let off = 0;
        while (off < bytesRead) {
          if (fstatSync(dstFd).size !== written) throw new Error(`atomic-copy: another program just wrote ${destPath}`);
          const n = writeSync(dstFd, chunk, off, bytesRead - off);
          if (n <= 0) throw new Error(`atomic-copy: short write at offset ${off}/${bytesRead}`);
          off += n;
          written += n;
        }
      }
      fsyncSync(dstFd);
      copied = true;
    } finally {
      closeSync(srcFd);
    }
  } finally {
    try {
      if (!copied) removeOwnFile(destPath, dstFd, stagedPath, written);
    } finally {
      closeSync(dstFd);
    }
  }
}

/** Deletes the file that is open as `fd` while it holds just the first `written` bytes of `stagedPath`, but nothing another program wrote. */
function removeOwnFile(path: string, fd: number, stagedPath: string, written: number): void {
  const own = fstatSync(fd, { bigint: true });
  const isOwn = (at: string): boolean => {
    const now = lstatSync(at, { bigint: true });
    return now.dev === own.dev && now.ino === own.ino && now.size === BigInt(written) && startsWithFile(stagedPath, at, written);
  };
  const movedTo = atomicStagingPath(path);
  try {
    if (!isOwn(path)) return;
    renameSync(path, movedTo);
  } catch { // silent-read-ok: best-effort cleanup of a newly exclusively created file after mid-copy write failure
    return;
  }
  if (!isOwn(movedTo)) throw new Error(`atomic-copy: another program just wrote ${path}. That file is now ${movedTo}`);
  unlinkSync(movedTo);
}

function startsWithFile(wholePath: string, startPath: string, length: number): boolean {
  const whole = openSync(wholePath, 'r');
  try {
    const start = openSync(startPath, 'r');
    try {
      const a = Buffer.allocUnsafe(64 * 1024), b = Buffer.allocUnsafe(64 * 1024);
      for (let at = 0; at < length;) {
        const want = Math.min(a.length, length - at);
        const got = readSync(start, a, 0, want, at);
        if (got <= 0 || readSync(whole, b, 0, got, at) !== got || !a.subarray(0, got).equals(b.subarray(0, got))) return false;
        at += got;
      }
      return true;
    } finally {
      closeSync(start);
    }
  } finally {
    closeSync(whole);
  }
}

/**
 * Atomic file copy: streams `srcPath` into a unique sibling staging file opened
 * with `O_EXCL`, fsyncs it, publishes it at `destPath` (via `renameSync`, or
 * `linkSync` + staging unlink with `O_CREAT | O_EXCL` fallback on non-hardlink
 * filesystems when `opts.exclusive` is true so an existing file is never
 * overwritten), and flushes the parent directory. On `ENOSPC`/`EFBIG` or any
 * mid-copy error, the staging file is removed and any existing file at
 * `destPath` stays completely intact.
 */
export function atomicCopyFileSync(srcPath: string, destPath: string, opts?: { exclusive?: boolean }): void {
  assertManagedFilesystemWrite(destPath);
  const exclusive = opts?.exclusive === true;
  const tmpPath = atomicStagingPath(destPath);
  let created: ReturnType<typeof fstatSync> | undefined;

  let mode: number | null = null;
  try {
    if (!exclusive && existsSync(destPath)) mode = statSync(destPath).mode & 0o777;
    else mode = statSync(srcPath).mode & 0o777;
  } catch { // silent-read-ok: stat raced a delete — fall through with default mode
    mode = null;
  }

  try {
    const srcFd = openSync(srcPath, 'r');
    try {
      const dstFd = openSync(tmpPath, 'wx', mode ?? 0o644);
      try {
        created = fstatSync(dstFd);
        if (mode !== null && process.platform !== 'win32') {
          try {
            fchmodSync(dstFd, mode);
            created = fstatSync(dstFd);
          } catch (chmodErr) {
            const chmodCode = (chmodErr as NodeJS.ErrnoException).code;
            if (chmodCode !== 'EPERM' && chmodCode !== 'ENOTSUP' && chmodCode !== 'ENOSYS' && chmodCode !== 'EOPNOTSUPP' && chmodCode !== 'EINVAL') {
              throw chmodErr;
            }
          }
        }
        const chunk = Buffer.allocUnsafe(64 * 1024);
        let bytesRead: number;
        while ((bytesRead = readSync(srcFd, chunk, 0, chunk.length, null)) > 0) {
          let off = 0;
          while (off < bytesRead) {
            const n = writeSync(dstFd, chunk, off, bytesRead - off);
            if (n <= 0) throw new Error(`atomic-copy: short write at offset ${off}/${bytesRead}`);
            off += n;
          }
        }
        fsyncSync(dstFd);
      } finally {
        closeSync(dstFd);
      }
    } finally {
      closeSync(srcFd);
    }
    if (exclusive) {
      try {
        linkSync(tmpPath, destPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') throw new StorageAlreadyExistsError(destPath);
        if (isHardlinkUnsupportedCode(code)) {
          copyStagedExclusiveFallback(tmpPath, destPath, { mode, strictMode: false, alreadyExistsKey: destPath });
        } else {
          throw err;
        }
      }
      try {
        unlinkSync(tmpPath);
      } catch { // silent-read-ok: best-effort staging cleanup after exclusive publication succeeded
      }
    } else {
      renameSync(tmpPath, destPath);
    }
    flushDirectory(dirname(destPath), { bestEffort: true });
  } catch (err) {
    try {
      const current = created ? lstatSync(tmpPath) : undefined;
      if (created && current?.isFile() && current.dev === created.dev && current.ino === created.ino
        && current.birthtimeMs === created.birthtimeMs) {
        unlinkSync(tmpPath);
      }
    } catch { // silent-read-ok: best-effort staging cleanup; the primary copy error is rethrown below
    }
    throw err;
  }
}

/**
 * Puts `next` in the place of a file that holds exactly `was`. `atomicWriteFileSync` replaces whatever stands at the path
 * when it renames; here the file is moved aside before it is compared, and it or the new one goes to the path only while
 * nothing else is there. So a save that lands at any moment stays the file. What was moved aside is never deleted, because
 * an editor that had it open can still write to it: unless it went back, it moves to `keepAs` (or stays beside the file,
 * where it cannot) and is returned as `previous`. `edited`: it did not hold `was`. A filesystem without hard links cannot
 * place a file that way, so there the call throws and changes nothing.
 */
export function replaceUnchangedFileSync(filePath: string, was: Uint8Array, next: Uint8Array, keepAs: string): { replaced: boolean; edited: boolean; previous: string | null } {
  assertManagedFilesystemWrite(filePath);
  const staged = atomicStagingPath(filePath), aside = atomicStagingPath(filePath), probe = atomicStagingPath(filePath);
  try { linkSync(filePath, probe); } catch (err) {
    if (!isHardlinkUnsupportedCode((err as NodeJS.ErrnoException).code)) throw err;
    throw new Error('its disk has no hard links, which gbrain needs to replace a file without risking an edit saved at the same moment', { cause: err });
  }
  unlinkSync(probe);
  const place = (from: string): boolean => {
    try { linkSync(from, filePath); return true; }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false; throw err; }
  };
  const keep = (): string => {
    try {
      mkdirSync(dirname(keepAs), { recursive: true });
      renameSync(aside, keepAs);
      return keepAs;
    } catch { return aside; } // silent-read-ok: another filesystem or no permission; the file stays beside the new one and is named there
  };
  try {
    const fd = openInPlaceOf(filePath, staged);
    try { writeFileSync(fd, next); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(filePath, aside);
    try {
      const edited = lstatSync(aside).isSymbolicLink() || !readFileSync(aside).equals(was);
      if (!edited && place(staged)) return { replaced: true, edited, previous: keep() };
      if (edited && place(aside)) {
        unlinkSync(aside);
        return { replaced: false, edited, previous: null };
      }
      return { replaced: false, edited, previous: keep() };
    } catch (err) {
      let back = false;
      try { back = place(aside); } catch { /* silent-read-ok: the first error is reported, with where the file is */ }
      if (!back) throw new Error(`${(err as Error).message}; the file as it was is in ${keep()}`, { cause: err });
      unlinkSync(aside);
      throw err;
    }
  } finally {
    rmSync(staged, { force: true });
    flushDirectory(dirname(filePath), { bestEffort: true });
  }
}
