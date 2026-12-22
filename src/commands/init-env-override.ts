/**
 * Post-save environment override notice (#12594), init --path guard (#12625/#12589/#12597),
 * and config-set database_path guard seam (keeps init.ts and config.ts within size ratchets).
 */
import { configDir, effectiveEnvDatabaseUrl, gbrainPath } from '../core/config.ts';
import { findStaticDirectUrlMismatch } from './direct-env-check.ts';
import { assertSafePgliteDir, resolvePgliteDatabasePath } from '../core/pglite-path-guard.ts';
import { OperationError } from '../core/ops/contract.ts';
import type { RegistryCode } from '../core/error-registry.ts';
import { exitCodeForCode } from '../core/error-catalogue.ts';
import { initJsonError } from './init-json.ts';
import { exitCliError } from '../cli/cli-error.ts';

/**
 * Warn on stderr when GBRAIN_DATABASE_URL or an effective DATABASE_URL (#427-guarded)
 * will override the brain just written to config.json. Never prints the URL itself.
 */
export function warnEnvDatabaseOverride(
  saved: { engine?: 'postgres' | 'pglite' | 'rust'; database_path?: string; database_url?: string },
  opts: { source?: 'init' | 'config'; dir?: string } = {},
): void {
  const prefix = opts.source === 'config' ? '[config]' : '[init]';
  const envUrl = effectiveEnvDatabaseUrl(opts.dir);
  if (envUrl) {
    let target: string | null = null;
    const kind = saved.engine ?? 'pglite';
    switch (kind) {
      case 'postgres':
        if (!saved.database_url || saved.database_url !== envUrl) {
          target = 'the Postgres database saved in config.json';
        }
        break;
      case 'pglite':
        target = `the PGLite brain at ${saved.database_path ?? gbrainPath('brain.pglite')}`;
        break;
      case 'rust':
        target = 'the local brain saved in config.json';
        break;
      default: {
        const unreachable: never = kind;
        target = String(unreachable);
      }
    }
    if (target) {
      const envVar = process.env.GBRAIN_DATABASE_URL ? 'GBRAIN_DATABASE_URL' : 'DATABASE_URL';
      console.error(
        `${prefix} Note: ${envVar} is set in this environment and overrides config.json, so commands in this shell will not use ${target}. ` +
        `To use it, run \`unset ${envVar}\` (or remove ${envVar} from your shell profile or ~/.gbrain/.env).`,
      );
    }
  }

  // #13130: warn when a leftover GBRAIN_DIRECT_DATABASE_URL (in env, ~/.gbrain/env, or ~/.gbrain/.env)
  // still targets another host or database than the newly saved database_url.
  const savedKind = saved.engine ?? 'pglite';
  switch (savedKind) {
    case 'postgres': {
      if (!saved.database_url) break;
      let gbrainDir: string | undefined;
      try { gbrainDir = configDir(); } catch { /* invalid GBRAIN_HOME handled elsewhere */ }
      const mismatch = findStaticDirectUrlMismatch(saved.database_url, { gbrainDir });
      if (mismatch) {
        console.error(
          `${prefix} Warning: GBRAIN_DIRECT_DATABASE_URL in ${mismatch.source} points to ${mismatch.directTarget}, ` +
          `which differs from database_url (${mismatch.mainTarget}). ` +
          `Update or remove GBRAIN_DIRECT_DATABASE_URL (shell, ~/.gbrain/env, ~/.gbrain/.env) and restart gbrain serve / autopilot so DDL and persistence writes do not target the old database.`,
        );
      }
      break;
    }
    case 'pglite':
    case 'rust':
      break;
    default: {
      const unreachable: never = savedKind;
      void unreachable;
    }
  }
}

/**
 * Init entry guard: validates URL / unexpanded '~' / empty BEFORE path.resolve(),
 * normalizes relative paths against cwd, and refuses non-empty non-brain directories.
 */
export function prepareInitPglitePath(
  raw: string | null,
  jsonOutput: boolean,
  cwd: string = process.cwd(),
): string | null {
  if (raw === null) return null;
  try {
    const resolved = resolvePgliteDatabasePath(raw, cwd);
    assertSafePgliteDir(resolved, { command: 'init' });
    return resolved;
  } catch (err) {
    if (err instanceof OperationError) {
      if (jsonOutput) {
        process.exit(initJsonError(
          { status: 'error', reason: err.reason ?? 'invalid_path', message: err.message },
          err.code as RegistryCode,
          err.message,
          err.suggestion ?? '',
        ));
      }
      exitCliError(err, 'init', { json: false });
    }
    throw err;
  }
}

/** Validate & resolve `gbrain config set database_path <value>` before saving (never echoes URLs). */
export function resolveConfigSetDatabasePathOrExit(value: string): string {
  try {
    const resolved = resolvePgliteDatabasePath(value);
    assertSafePgliteDir(resolved, { command: 'config' });
    return resolved;
  } catch (err) {
    if (err instanceof OperationError) {
      console.error(`Error [${err.code}]: ${err.message}`);
      if (err.suggestion) console.error(`Fix: ${err.suggestion}`);
      process.exit(exitCodeForCode(err.code));
    }
    throw err;
  }
}
