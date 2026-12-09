import { isAbsolute, resolve } from 'node:path';

/** Environment variable exported by thin-client launchers before `cd <root>`. */
export const GBRAIN_CALLER_CWD_ENV = 'GBRAIN_CALLER_CWD';

function validCallerCwd(env: Record<string, string | undefined>): string | null {
  const raw = env[GBRAIN_CALLER_CWD_ENV]?.trim();
  if (!raw || raw.includes('\0') || !isAbsolute(raw)) return null;
  return raw;
}

/**
 * Pure helper: resolve a CLI file or directory argument against the caller's
 * original working directory when invoked through a thin-client launcher that
 * changes cwd to the managed root (`GBRAIN_CALLER_CWD`).
 *
 * Callers pass their own `env` (typically `process.env` from `src/cli/` or
 * `src/commands/`) so `src/core` stays free of ambient process reads.
 * Absolute paths, `'-'` (stdin), and calls without a valid `GBRAIN_CALLER_CWD`
 * are returned unchanged so direct CLI invocations preserve exact path wording.
 */
export function resolveCallerPath(
  filePath: string,
  env: Record<string, string | undefined>,
): string {
  if (!filePath || filePath === '-' || isAbsolute(filePath)) return filePath;
  const base = validCallerCwd(env);
  return base ? resolve(base, filePath) : filePath;
}

/**
 * Pure helper: return the caller's effective working directory for commands
 * with an implicit `'.'` directory default (such as `gbrain check-backlinks check`).
 */
export function callerCwd(
  env: Record<string, string | undefined>,
  fallbackCwd: string,
): string {
  return validCallerCwd(env) ?? fallbackCwd;
}
