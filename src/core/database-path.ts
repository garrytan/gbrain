import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { isForeignAbsolutePath, isHostAbsolutePath, msysToNativePath } from './path-confine.ts';
import { opError, type OperationError } from './ops/contract.ts';
import { shellQuote } from './shell-quote.ts';

const MEMORY_SENTINELS = new Set(['memory://', ':memory:']);

function isNativeHostAbsolutePath(p: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return posix.isAbsolute(p);
  return /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(p);
}

export function canonicalizeDatabasePath(rawPath: string, opts: { cwd?: string; homeDir?: string; platform?: NodeJS.Platform } = {}): string {
  const platform = opts.platform ?? process.platform;
  const path = platform === 'win32' ? win32 : posix;
  if (!rawPath.trim()) throw opError('invalid_params', 'The database path cannot be empty.', 'Specify the directory of the intended database.');
  if (MEMORY_SENTINELS.has(rawPath.trim())) {
    throw opError('invalid_params', `"${rawPath.trim()}" is not a valid persistent database_path.`, 'Specify an on-disk directory path for database_path.');
  }
  let expanded = rawPath;
  if (/^~(?:[\\/]|$)/.test(expanded)) expanded = path.join(opts.homeDir ?? homedir(), expanded.slice(2));
  expanded = msysToNativePath(expanded, platform);
  if (platform === 'win32' && /^[A-Za-z]:(?![\\/])/.test(expanded)) {
    throw opError('invalid_params', `Drive-relative database_path "${rawPath}" is ambiguous on Windows.`, 'Specify a full drive-qualified absolute path such as C:\\path\\to\\brain.');
  }
  return isHostAbsolutePath(expanded, platform) ? path.normalize(expanded) : path.resolve(opts.cwd ?? process.cwd(), expanded);
}

export function isLegacyRelativeDatabasePath(storedPath: string | null | undefined, platform?: NodeJS.Platform): boolean {
  if (typeof storedPath !== 'string' || storedPath.length === 0) return false;
  if (storedPath.trim().length === 0) return true;
  if (MEMORY_SENTINELS.has(storedPath.trim())) return true;
  return !isNativeHostAbsolutePath(storedPath, platform);
}

export function usesLocalDatabasePath(cfg: { engine?: 'postgres' | 'pglite' | 'rust'; database_url?: string; database_path?: string } | null | undefined): boolean {
  if (!cfg) return false;
  const kind = cfg.engine;
  switch (kind) {
    case 'postgres': return false;
    case 'pglite':
    case 'rust': return true;
    case undefined: return Boolean(cfg.database_path || !cfg.database_url);
    default: { const unreachable: never = kind; return unreachable; }
  }
}

const verify = { argv: ['gbrain', 'doctor', '--only', 'database_path_relative', '--json'] };
const noEffects = 'No database was opened, created, or modified (side_effects: none).';

export function remoteDatabasePathRelativeError(): OperationError {
  const instruction = 'Ask the host operator to set an absolute database_path on the host for the intended database.';
  return opError('database_path_relative', `The selected database_path is not absolute on this host. ${noEffects}`, instruction, {
    why: 'Resolving a stored path against a working directory could open a different database.',
    fix: { ask_user: true, actor: 'host_admin', consent: [], requires_exclusive: false, why: instruction, user_message: instruction, verify },
  });
}

export function databasePathRelativeError(opts: {
  brainId: string; storedPath: string; configPath?: string; mountsPath?: string; mountPath?: string;
  remote?: boolean; platform?: NodeJS.Platform;
}): OperationError {
  if (opts.remote === true) return remoteDatabasePathRelativeError();
  const host = opts.brainId === 'host';
  const where = host ? opts.configPath ?? '~/.gbrain/config.json' : `mount "${opts.brainId}" in ${opts.mountsPath ?? '~/.gbrain/mounts.json'}`;
  const kind = isForeignAbsolutePath(opts.storedPath, opts.platform) ? 'a foreign-OS path, absolute on another operating system but not on this host' : 'relative';
  const message = `The database_path "${opts.storedPath}" for ${where} is ${kind}. ${noEffects}`;
  const why = 'Resolving this path against the current directory could select the wrong database. Confirm the location of the existing store before changing it.';
  const absolutePath = { name: 'ABSOLUTE_PATH', how: 'Confirm the absolute path of the intended database directory on this host.' };
  if (host) {
    return opError('database_path_relative', message, 'Run gbrain config set database_path <ABSOLUTE_PATH> without opening the database.', {
      why, fix: {
        argv: ['gbrain', 'config', 'set', 'database_path', '<ABSOLUTE_PATH>'], inputs: [absolutePath],
        actor: 'user', consent: [], requires_exclusive: false, why, verify,
      },
    });
  }
  const repair = `Set database_path in the "${opts.brainId}" entry of ${opts.mountsPath ?? '~/.gbrain/mounts.json'} to an absolute path, or run gbrain mounts remove ${opts.brainId} then gbrain mounts add ${opts.brainId} --path ${opts.mountPath ? shellQuote(opts.mountPath) : '<MOUNT_PATH>'} --db-path <ABSOLUTE_PATH>.`;
  return opError('database_path_relative', message, repair, {
    why, fix: {
      ask_user: true, actor: 'user', consent: [], requires_exclusive: false, why, user_message: repair, verify,
      inputs: opts.mountPath ? [absolutePath] : [absolutePath, { name: 'MOUNT_PATH', how: 'Use the existing mount directory from mounts.json.' }],
    },
  });
}

export function assertHostDatabasePath(
  storedPath: string | null | undefined,
  configPath: string,
  cfg?: { engine?: 'postgres' | 'pglite' | 'rust'; database_url?: string; database_path?: string },
): void {
  if (cfg && !usesLocalDatabasePath({ ...cfg, database_path: cfg.database_path ?? (storedPath ?? undefined) })) return;
  if (storedPath && isLegacyRelativeDatabasePath(storedPath)) throw databasePathRelativeError({ brainId: 'host', storedPath, configPath });
}
