/**
 * Pure leaf validator for PGLite database_path inputs.
 *
 * Kept free of ops/contract.ts imports so core config modules (and minimal
 * compiled smoketests like scripts/check-wasm-embedded.sh) never pull in the
 * full operations/skills bundle graph.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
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

export function isCurrentUserTilde(value: string): boolean {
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

/** Validate a PGLite database_path from config without pulling ops/contract.ts into config.ts. */
export function assertValidPgliteDatabasePathForConfig(raw: string): string {
  const issue = inspectPgliteDatabasePath(raw);
  if (issue) throw new GBrainError(issue.message, `Invalid PGLite database_path (${issue.reason})`, issue.suggestion, undefined, issue.reason);
  return raw.trim();
}
