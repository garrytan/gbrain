/**
 * Brain-Host local filesystem guard, private directory setup, redacted trace logger,
 * and heartbeated per-library writer lock (outside src/core/ to obey check:core-world-reads).
 */
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { opError } from '../core/ops/contract.ts';
import { formatRedactedErrorTrace } from '../core/creds/redact.ts';
import { relativeEscapesRoot, resolvedPrefixContained } from '../core/path-confine.ts';
import { LIBRARY_SLUG_RE } from '../core/libraries/citation-id.ts';

const HEARTBEAT_INTERVAL_MS = 60_000;

function safeRealpath(target: string): string {
  const abs = resolve(target);
  if (existsSync(abs)) return realpathSync(abs);
  // Walk up until an existing ancestor is found, then join the remaining tail
  const tail: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cur = parent;
  }
  return join(realpathSync(cur), ...tail);
}

/**
 * Bidirectional realpathSync containment guard for --backend local:
 * refuses any local library directory that sits inside OR encloses a forbidden root
 * (such as $GBRAIN_HOME, ctx.config.storage.localPath, or the brain DB directory).
 */
export function assertSafeLocalLibraryPath(
  localPath: string,
  forbiddenRoots: ReadonlyArray<{ path: string; label: string }>,
): string {
  if (!localPath || !localPath.trim()) {
    throw opError('invalid_params', 'Local library path cannot be empty.', 'Check command arguments and retry.');
  }
  const canonicalTarget = safeRealpath(localPath);
  for (const root of forbiddenRoots) {
    if (!root.path || !root.path.trim()) continue;
    const canonicalRoot = safeRealpath(root.path);
    if (
      canonicalTarget === canonicalRoot
      || resolvedPrefixContained(canonicalRoot, canonicalTarget, sep)
      || resolvedPrefixContained(canonicalTarget, canonicalRoot, sep)
    ) {
      throw opError('library_backup_bucket_forbidden', `Refusing local library path: overlaps protected ${root.label} directory.`, 'Point the library at a dedicated read-only reference archive outside GBrain backups and $GBRAIN_HOME.');
    }
  }
  return canonicalTarget;
}

export function getGbrainLibrariesHome(override?: string): string {
  if (override && override.trim()) return resolve(override.trim());
  const envHome = process.env.GBRAIN_HOME?.trim();
  if (envHome) return resolve(envHome);
  // Return parent dir matching configDir() semantics so resolveLibrariesRoot()/resolveAdaptersRoot()
  // append '.gbrain' exactly once (~/.gbrain/libraries, ~/.gbrain/library-adapters).
  return resolve(homedir());
}

export function validateLibrarySlug(slug: string): string {
  if (!LIBRARY_SLUG_RE.test(slug)) {
    throw opError(
      'invalid_params',
      `Invalid library slug "${slug}" (must be 2-64 lowercase letters, digits, or hyphens).`,
      'Pass a lowercase slug such as sf-newspapers-1906.',
    );
  }
  return slug;
}

export function resolveLibrariesRoot(gbrainHome: string): string {
  return join(resolve(gbrainHome), '.gbrain', 'libraries');
}

export function resolveLibraryDir(gbrainHome: string, librarySlug: string): string {
  if (!LIBRARY_SLUG_RE.test(librarySlug)) {
    throw opError('invalid_params', `Invalid library_slug: ${librarySlug}`, 'Check command arguments and retry.');
  }
  const root = resolveLibrariesRoot(gbrainHome);
  const full = resolve(root, librarySlug);
  const rel = relative(root, full);
  if (!rel || rel === '.' || relativeEscapesRoot(rel) || isAbsolute(rel) || rel.includes(sep)) {
    throw opError('invalid_params', `Library directory escapes libraries root: ${librarySlug}`, 'Check command arguments and retry.');
  }
  return full;
}

export function ensurePrivateDir(dirPath: string): void {
  if (existsSync(dirPath)) {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw opError('invalid_params', `Refusing non-directory or symlink path: ${dirPath}`, 'Check command arguments and retry.');
    }
  } else {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== 'win32') {
    chmodSync(dirPath, 0o700);
  }
}

export function ensurePrivateLibraryDir(gbrainHome: string, librarySlug: string): string {
  const root = resolveLibrariesRoot(gbrainHome);
  ensurePrivateDir(root);
  const libDir = resolveLibraryDir(gbrainHome, librarySlug);
  ensurePrivateDir(libDir);
  ensurePrivateDir(join(libDir, 'snapshots'));
  ensurePrivateDir(join(libDir, 'cache'));
  ensurePrivateDir(join(libDir, 'logs'));
  return libDir;
}

/** Write a 0600 redacted error trace to <libDir>/logs/last-error.log (or root logs pre-attach). */
export function writeRedactedLibraryErrorLog(
  baseDir: string,
  err: unknown,
  command: string,
  secrets: readonly string[],
): string {
  const logsDir = join(baseDir, 'logs');
  ensurePrivateDir(logsDir);
  const tracePath = join(logsDir, 'last-error.log');
  const body = formatRedactedErrorTrace(err, { command, at: new Date().toISOString() }, secrets);
  writeFileSync(tracePath, body + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    chmodSync(tracePath, 0o600);
  }
  return tracePath;
}

/**
 * Acquire per-library exclusive lockfile (<libDir>/.lock) and keep its mtime fresh
 * with a periodic heartbeat so long-running index jobs never hit acquireFileLock's
 * 10-minute stale-lock reclamation window.
 */
function tryAcquireExclusiveLock(lockPath: string, staleMs: number): (() => void) | null {
  const tryCreate = (): (() => void) | null => {
    const token = randomUUID();
    try {
      const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }) + '\n');
      } finally {
        closeSync(fd);
      }
      let myIno: number | null = null;
      let myDev: number | null = null;
      try {
        const st = statSync(lockPath);
        myIno = st.ino;
        myDev = st.dev;
      } catch {}
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          if (myIno !== null && myDev !== null) {
            const cur = statSync(lockPath);
            if (cur.ino !== myIno || cur.dev !== myDev) return;
          }
          const raw = readFileSync(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as { token?: string };
          if (parsed.token !== token) return;
          unlinkSync(lockPath);
        } catch { // silent-read-ok: lockfile may already be unlinked or owned by a newer holder
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw err;
    }
  };
  const first = tryCreate();
  if (first) return first;
  try {
    const st = statSync(lockPath);
    if (Date.now() - st.mtimeMs > staleMs) {
      unlinkSync(lockPath);
      return tryCreate();
    }
  } catch {
    return tryCreate();
  }
  return null;
}

export async function withLibraryFileLock<T>(
  libDir: string,
  fn: () => Promise<T>,
  opts?: { timeoutMs?: number; heartbeatMs?: number; staleMs?: number },
): Promise<T> {
  ensurePrivateDir(libDir);
  const lockPath = join(libDir, '.lock');
  const staleMs = opts?.staleMs ?? 10 * 60 * 1000;
  const deadline = Date.now() + (opts?.timeoutMs ?? 30_000);
  let release: (() => void) | null = null;
  while (!release) {
    release = tryAcquireExclusiveLock(lockPath, staleMs);
    if (release) break;
    if (Date.now() >= deadline) {
      throw opError('library_index_interrupted', `Timed out waiting for library writer lock at ${lockPath}.`, 'Wait for the active library writer to finish, then retry indexing.');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const hbMs = opts?.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
  const timer = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(lockPath, now, now);
    } catch {
      // Lock file may already be releasing
    }
  }, hbMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    release();
  }
}
