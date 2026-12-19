/**
 * Shared leaf guard for PGLite database_path and mount/init path inputs.
 *
 * Enforces three safety invariants BEFORE any path.resolve() or filesystem touch:
 *   1. Reject URL schemes (postgresql://, http://, file://, ...) without ever
 *      echoing the raw URL or embedded credentials (#12625).
 *   2. Reject unexpanded leading '~' on database_path; suggest a homedir()
 *      expansion only for bare '~', '~/', or '~\\', never for '~otheruser/...' (#12625).
 *   3. Reject empty/whitespace paths, normalize relative paths against cwd (#12597),
 *      and refuse non-empty non-brain directories before initdb writes Postgres files (#12589).
 */
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { opError } from './ops/contract.ts';
import { GBrainError } from './types.ts';
import { redactDisplayDatabasePath } from './url-redact.ts';
import {
  URL_SCHEME_RE,
  isCurrentUserTilde,
  inspectPgliteDatabasePath,
  type PglitePathIssue,
  type PglitePathIssueReason,
} from './pglite-path-inspect.ts';
export { URL_SCHEME_RE, inspectPgliteDatabasePath, type PglitePathIssue, type PglitePathIssueReason };

/** Standard Postgres / PGLite data-directory entries (allows resuming an interrupted initdb). */
const PGLITE_DATA_DIR_ENTRIES = new Set([
  'PG_VERSION',
  'base',
  'global',
  'pg_commit_ts',
  'pg_dynshmem',
  'pg_hba.conf',
  'pg_ident.conf',
  'pg_logical',
  'pg_multixact',
  'pg_notify',
  'pg_replslot',
  'pg_serial',
  'pg_snapshots',
  'pg_stat',
  'pg_stat_tmp',
  'pg_subtrans',
  'pg_tblspc',
  'pg_twophase',
  'pg_wal',
  'pg_xact',
  'postgresql.auto.conf',
  'postgresql.conf',
  'postmaster.opts',
  'postmaster.pid',
  'current_logfiles',
  'pg_internal.init',
]);

const OS_LITTER_ENTRIES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);



/** Validate a PGLite database_path before resolve() or connect(), throwing a typed OperationError on violation. */
export function assertValidPgliteDatabasePath(raw: string): string {
  const issue = inspectPgliteDatabasePath(raw);
  if (issue) throw opError(issue.code, issue.message, issue.suggestion, { reason: issue.reason });
  return raw.trim();
}

/** Validate BEFORE path.resolve(), then resolve relative PGLite paths against cwd so configs persist absolute paths. */
export function resolvePgliteDatabasePath(raw: string, cwd: string = process.cwd()): string {
  const valid = assertValidPgliteDatabasePath(raw);
  return resolve(cwd, valid);
}

/**
 * Validate and expand leading '~' / '~/' / '~\\' via homedir() for mount checkout
 * paths (where home-relative paths are valid), rejecting empty values, URLs, and '~user' paths.
 */
export function expandHomePrefixForPath(raw: string, flagLabel = '--path'): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new GBrainError(
      `Missing value for ${flagLabel}`,
      `${flagLabel} must be a non-empty directory path`,
      `Pass ${flagLabel} pointing to the local checkout directory`,
    );
  }
  if (URL_SCHEME_RE.test(trimmed)) {
    throw new GBrainError(
      `${flagLabel} holds a URL, not a local directory path`,
      'A mount checkout path must be a local filesystem directory',
      `Pass ${flagLabel} pointing to the local clone directory`,
    );
  }
  if (trimmed.startsWith('~')) {
    if (isCurrentUserTilde(trimmed)) {
      const rest = trimmed.slice(2);
      return rest ? join(homedir(), rest) : homedir();
    }
    throw new GBrainError(
      `${flagLabel} starts with an unexpanded ~user prefix (${redactDisplayDatabasePath(trimmed)})`,
      'gbrain only expands ~/ for the current user home directory',
      'Pass the full absolute path to the directory instead',
    );
  }
  return trimmed;
}

/** Allow an ext4/XFS mount root's `lost+found` directory (matching Postgres initdb), never a file or symlink. */
function isAllowedMountLostAndFound(dirPath: string, entryName: string): boolean {
  if (entryName !== 'lost+found') return false;
  try {
    return lstatSync(join(dirPath, entryName)).isDirectory();
  } catch {
    return false;
  }
}

/** Resolve an existing PGLite target path once via lstat/realpath, rejecting dangling symlinks and non-directories. */
function resolveInspectablePgliteDir(dbPath: string): string | null {
  const targetPath = resolve(dbPath);
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw opError(
      'invalid_params',
      `PGLite database path ${dbPath} could not be inspected (${err instanceof Error ? err.message : String(err)}).`,
      'Pass a writable, empty directory path (or an existing gbrain PGLite directory containing PG_VERSION).',
      { reason: 'invalid_path' },
    );
  }
  let inspectPath = targetPath;
  let st = lst;
  if (lst.isSymbolicLink()) {
    try {
      inspectPath = realpathSync(targetPath);
      st = statSync(inspectPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        throw opError(
          'invalid_params',
          `PGLite database path ${dbPath} is a dangling symlink whose target does not exist.`,
          'Pass a real directory path (new, empty, or an existing gbrain PGLite directory containing PG_VERSION).',
          { reason: 'invalid_path' },
        );
      }
      throw opError(
        'invalid_params',
        `PGLite database path ${dbPath} could not be inspected (${err instanceof Error ? err.message : String(err)}).`,
        'Pass a writable, empty directory path (or an existing gbrain PGLite directory containing PG_VERSION).',
        { reason: 'invalid_path' },
      );
    }
  }
  if (!st.isDirectory()) {
    throw opError(
      'invalid_params',
      `PGLite database path ${dbPath} exists and is not a directory.`,
      'Pass a directory path (new, empty, or an existing gbrain PGLite directory containing PG_VERSION).',
      { reason: 'invalid_path' },
    );
  }
  return inspectPath;
}

/**
 * After acquireLock() holds the kernel lock on `lockedDir`, verify that `dbPath`
 * still resolves to `lockedDir` (preventing an ancestor- or leaf-symlink swap
 * during lock wait from opening an unlocked datastore) and return the path to
 * pass to `PGlite.create()`: `realLocked` for normal and ancestor-symlink paths
 * so a subsequent parent-symlink swap cannot redirect open/initdb, or `dbPath`
 * when the leaf itself is a symlink (preserving Emscripten NODEFS's explicit
 * errno 20 refusal on leaf symlinks).
 */
export function resolveLockedPgliteOpenDir(dbPath: string, lockDir?: string): { openDir: string; canonicalDir: string } {
  const lockedDir = lockDir ? dirname(lockDir) : dbPath;
  const targetPath = resolve(dbPath);
  let lst: ReturnType<typeof lstatSync>;
  let realTarget: string;
  let realLocked: string;
  try {
    lst = lstatSync(targetPath);
    realTarget = realpathSync(targetPath);
    realLocked = realpathSync(lockedDir);
  } catch (err) {
    throw opError(
      'invalid_params',
      `PGLite database path ${dbPath} changed while waiting for its lock (${err instanceof Error ? err.message : String(err)}).`,
      'Ensure no symlink along the database path is modified while opening PGLite, then retry.',
      { reason: 'invalid_path' },
    );
  }
  if (realTarget !== realLocked) {
    throw opError(
      'invalid_params',
      `PGLite database path ${dbPath} changed while waiting for its lock (resolved to ${realTarget} instead of locked directory ${realLocked}).`,
      'Ensure no symlink along the database path is modified while opening PGLite, then retry.',
      { reason: 'invalid_path' },
    );
  }
  return { openDir: lst.isSymbolicLink() ? dbPath : realLocked, canonicalDir: realLocked };
}

/**
 * Synchronous pre-create guard when opening a direct leaf symlink so an async
 * yield before PGlite.create() cannot swap the leaf symlink for a real directory
 * or another target outside the held kernel lock.
 */
export function assertLockedLeafSymlinkUnchanged(dbPath: string, canonicalDir: string): void {
  const targetPath = resolve(dbPath);
  let lst: ReturnType<typeof lstatSync>;
  let realTarget: string;
  try {
    lst = lstatSync(targetPath);
    realTarget = realpathSync(targetPath);
  } catch (err) {
    throw opError(
      'invalid_params',
      `PGLite database path ${dbPath} changed before open (${err instanceof Error ? err.message : String(err)}).`,
      'Pass a real directory path rather than a symlink, then retry.',
      { reason: 'invalid_path' },
    );
  }
  if (!lst.isSymbolicLink() || realTarget !== canonicalDir) {
    throw opError(
      'invalid_params',
      `PGLite database path ${dbPath} changed before open and no longer matches locked directory ${canonicalDir}.`,
      'Pass a real directory path rather than a symlink, then retry.',
      { reason: 'invalid_path' },
    );
  }
}

function canonicalizeDatastorePath(p: string): string {
  const abs = resolve(p);
  try { return realpathSync(abs); } catch { /* walk up to deepest existing ancestor */ }
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.push(basename(cur));
    cur = parent;
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch { /* continue walking up */ }
  }
}

/**
 * True when two PGLite database_path values name the same datastore, resolving
 * symlinked ancestors (e.g. macOS /tmp -> /private/tmp) even before creation.
 */
export function samePgliteDatastorePath(a?: string, b?: string): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return canonicalizeDatastorePath(a) === canonicalizeDatastorePath(b);
}

/**
 * Refuse targeting a non-empty non-brain directory as a PGLite datastore (#12589).
 * Accepts: nonexistent dirs, empty dirs, existing brains (PG_VERSION present),
 * or dirs containing only PGLite initdb entries, .gbrain-* markers, OS litter,
 * or a filesystem mount root's `lost+found` directory.
 */
export function assertSafePgliteDir(dbPath: string, opts: { command?: 'init' | 'mounts' | 'config' | 'pglite'; flag?: string } = {}): void {
  const inspectPath = resolveInspectablePgliteDir(dbPath);
  if (inspectPath === null) return;
  let entries: string[];
  try {
    entries = readdirSync(inspectPath);
  } catch (err) {
    throw opError(
      'invalid_params',
      `PGLite database directory ${dbPath} could not be read (${err instanceof Error ? err.message : String(err)}).`,
      'Check permissions on the directory or pass a dedicated empty directory path.',
      { reason: 'invalid_path' },
    );
  }
  if (entries.length === 0 || entries.includes('PG_VERSION')) return;

  const unexpected = entries
    .filter((name) => !PGLITE_DATA_DIR_ENTRIES.has(name) && !name.startsWith('.gbrain-') && !OS_LITTER_ENTRIES.has(name) && !isAllowedMountLostAndFound(inspectPath, name))
    .sort();
  if (unexpected.length === 0) return;

  const sample = unexpected.slice(0, 5).join(', ');
  const more = unexpected.length > 5 ? ` (and ${unexpected.length - 5} more)` : '';
  const flag = opts.flag ?? '--path';
  const message = `Refusing to use ${dbPath} as a PGLite database directory: it is not empty and does not hold a brain (found: ${sample}${more}).`;
  const suggestion = opts.command === 'mounts'
    ? `Pass ${flag} pointing to a new, empty, or existing .pglite database directory (separate from the checkout folder ${dbPath}).`
    : `${flag} names the PGLite database folder, not a folder of notes. Pass a new or empty folder for the database, and index your notes separately with \`gbrain sources add <id> --path ${dbPath}\`.`;
  throw opError('invalid_params', message, suggestion, { reason: 'path_not_empty' });
}
