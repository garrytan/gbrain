import { isAbsolute, resolve } from 'node:path';

/** Environment variable exported by thin-client launchers before `cd <root>`. */
export const CALLER_CWD_ENV = 'GBRAIN_CALLER_CWD';

/**
 * Physical working directory (`pwd -P`) the thin-client launcher `cd`'d into.
 * When present alongside `currentCwd`, lets us ignore an inherited
 * `GBRAIN_CALLER_CWD` if a child process `cd`'d away from the launcher root.
 */
export const LAUNCHER_ROOT_ENV = 'GBRAIN_LAUNCHER_ROOT';

function stripTrailingSlashes(p: string): string {
  if (p === '/') return p;
  return p.replace(/[\\/]+$/, '') || '/';
}

function validCallerCwd(
  env: Record<string, string | undefined>,
  currentCwd?: string,
): string | null {
  const raw = env[CALLER_CWD_ENV];
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0') || !isAbsolute(raw)) return null;
  const launcherRoot = env[LAUNCHER_ROOT_ENV];
  if (currentCwd && isAbsolute(currentCwd)) {
    if (
      typeof launcherRoot !== 'string'
      || launcherRoot.length === 0
      || launcherRoot.includes('\0')
      || !isAbsolute(launcherRoot)
      || stripTrailingSlashes(currentCwd) !== stripTrailingSlashes(launcherRoot)
    ) {
      return null;
    }
  }
  return raw;
}

function hasParentTraversal(filePath: string): boolean {
  return /(^|[\\/])\.\.([\\/]|$)/.test(filePath);
}

/**
 * Pure helper: resolve a CLI file or directory argument against the caller's
 * original working directory when invoked through a thin-client launcher that
 * changes cwd to the managed root (`GBRAIN_CALLER_CWD`).
 *
 * Callers pass their own `env` (typically `process.env` from `src/cli/` or
 * `src/commands/`) and optional `currentCwd` (`process.cwd()`) so `src/core`
 * stays free of ambient process reads.
 *
 * Preserves trailing whitespace on valid directory names and preserves OS
 * symlink-before-`..` resolution by avoiding lexical `path.resolve` whenever
 * `filePath` contains a `..` segment.
 */
export function resolveCallerPath(
  filePath: string,
  env: Record<string, string | undefined>,
  currentCwd?: string,
): string {
  if (!filePath || filePath === '-' || isAbsolute(filePath)) return filePath;
  const base = validCallerCwd(env, currentCwd);
  if (!base) return filePath;
  if (hasParentTraversal(filePath)) {
    const prefix = base === '/' ? '' : base.replace(/\/+$/, '');
    return `${prefix}/${filePath}`;
  }
  return resolve(base, filePath);
}

/**
 * Pure helper: return the caller's effective working directory for commands
 * with an implicit `'.'` directory default (such as `gbrain check-backlinks check`).
 */
export function callerCwd(
  env: Record<string, string | undefined>,
  fallbackCwd: string,
  currentCwd?: string,
): string {
  return validCallerCwd(env, currentCwd ?? fallbackCwd) ?? fallbackCwd;
}
