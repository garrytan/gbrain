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
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { opError } from './ops/contract.ts';
import type { RegistryCode } from './error-registry.ts';
import { GBrainError } from './types.ts';
import { redactDisplayDatabasePath } from './url-redact.ts';

/** Matches RFC 3986 scheme:// authority URLs (does not match Windows drive paths or colon-in-name dirs). */
export const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

export type PglitePathIssueReason = 'path_empty' | 'path_is_url' | 'path_unexpanded_home';

export interface PglitePathIssue {
  reason: PglitePathIssueReason;
  code: Extract<RegistryCode, 'config_error' | 'invalid_params'>;
  message: string;
  suggestion: string;
}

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

function isCurrentUserTilde(value: string): boolean {
  return value === '~' || value.startsWith('~/') || value.startsWith('~\\');
}

/**
 * Pure validator for a PGLite database_path value. MUST run BEFORE path.resolve()
 * so URL schemes and leading '~' are never rewritten into cwd-relative paths.
 */
export function inspectPgliteDatabasePath(raw: string): PglitePathIssue | null {
  if (typeof raw !== 'string') {
    return {
      reason: 'path_empty',
      code: 'invalid_params',
      message: 'database_path must be a non-empty local directory path.',
      suggestion: 'Pass a local folder path for the PGLite brain (for example /path/to/brain.pglite).',
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      reason: 'path_empty',
      code: 'invalid_params',
      message: 'database_path must be a non-empty local directory path.',
      suggestion: 'Pass a local folder path for the PGLite brain (for example /path/to/brain.pglite).',
    };
  }
  if (URL_SCHEME_RE.test(trimmed)) {
    return {
      reason: 'path_is_url',
      code: 'config_error',
      message: 'database_path holds a URL, not the folder of a PGLite brain, so gbrain did not create a brain there.',
      suggestion: 'For a Postgres brain, set database_url to that URL instead (`gbrain config set database_url <url>`); for a PGLite brain, point database_path at a local folder.',
    };
  }
  if (trimmed.startsWith('~')) {
    const safeDisplay = redactDisplayDatabasePath(trimmed);
    const containsEmbeddedSecretOrUrl = safeDisplay !== trimmed || /[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
    const suggestion = containsEmbeddedSecretOrUrl
      ? 'Write the full absolute local folder path for the PGLite brain (never a connection URL or credential string).'
      : isCurrentUserTilde(trimmed)
        ? `Write the full path instead, for example ${trimmed.length > 2 ? join(homedir(), trimmed.slice(2)) : homedir()}.`
        : 'Write the full absolute path to the brain folder instead (gbrain does not expand ~user paths).';
    return {
      reason: 'path_unexpanded_home',
      code: 'config_error',
      message: `database_path ${safeDisplay} starts with ~, which gbrain does not expand: it would create a folder named ~ under the current directory, so gbrain did not create a brain there.`,
      suggestion,
    };
  }
  return null;
}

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

/**
 * Refuse targeting a non-empty non-brain directory as a PGLite datastore (#12589).
 * Accepts: nonexistent dirs, empty dirs, existing brains (PG_VERSION present),
 * or dirs containing only PGLite initdb entries, .gbrain-* markers, or OS litter.
 */
export function assertSafePgliteDir(dbPath: string, opts: { command?: 'init' | 'mounts' | 'config' | 'pglite' } = {}): void {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(dbPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return;
    throw opError(
      'invalid_params',
      `PGLite database path ${dbPath} could not be inspected (${err instanceof Error ? err.message : String(err)}).`,
      'Pass a writable, empty directory path (or an existing gbrain PGLite directory containing PG_VERSION).',
      { reason: 'invalid_path' },
    );
  }
  if (!st.isDirectory()) {
    throw opError(
      'invalid_params',
      `PGLite database path ${dbPath} exists and is not a directory.`,
      'Pass a directory path (new, empty, or an existing gbrain PGLite directory containing PG_VERSION).',
      { reason: 'invalid_path' },
    );
  }
  let entries: string[];
  try {
    entries = readdirSync(dbPath);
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
    .filter((name) => !PGLITE_DATA_DIR_ENTRIES.has(name) && !name.startsWith('.gbrain-') && !OS_LITTER_ENTRIES.has(name))
    .sort();
  if (unexpected.length === 0) return;

  const sample = unexpected.slice(0, 5).join(', ');
  const more = unexpected.length > 5 ? ` (and ${unexpected.length - 5} more)` : '';
  const flag = opts.command === 'mounts' ? '--db-path' : '--path';
  const message = `Refusing to use ${dbPath} as a PGLite database directory: it is not empty and does not hold a brain (found: ${sample}${more}).`;
  const suggestion = opts.command === 'mounts'
    ? `Pass ${flag} pointing to a new, empty, or existing .pglite database directory (separate from the checkout folder ${dbPath}).`
    : `${flag} names the PGLite database folder, not a folder of notes. Pass a new or empty folder for the database, and index your notes separately with \`gbrain sources add <id> --path ${dbPath}\`.`;
  throw opError('invalid_params', message, suggestion, { reason: 'path_not_empty' });
}
