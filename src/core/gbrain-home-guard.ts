/**
 * Guard for GBRAIN_HOME split-brain misconfigurations and fail-closed config.json reads (#12590).
 */
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { canonicalizePathWithAncestors } from './path-confine.ts';
import { GBrainError } from './types.ts';

export interface InvalidGbrainHomeDiagnosis {
  reason: 'gbrain_home';
  message: string;
  suggestion: string;
}

const CONFIG_SENTINEL_KEYS = ['engine', 'database_path', 'database_url', 'remote_mcp'] as const;

function looksLikeGbrainConfigDir(homePath: string): boolean {
  const directConfig = join(homePath, 'config.json');
  if (existsSync(directConfig)) {
    if (basename(homePath) === '.gbrain') return true;
    try {
      const parsed = JSON.parse(readFileSync(directConfig, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        return CONFIG_SENTINEL_KEYS.some((k) => k in rec);
      }
    } catch { // silent-read-ok: unparseable config.json in a non-.gbrain dir is not assumed to belong to gbrain
      return false;
    }
    return false;
  }
  return basename(homePath) === '.gbrain' && (existsSync(join(homePath, 'brain.pglite')) || existsSync(join(homePath, 'mounts.json')));
}

/**
 * Inspect GBRAIN_HOME for relative/'..' paths or a folder that already holds
 * gbrain's config.json itself (e.g. GBRAIN_HOME=~/.gbrain -> ~/.gbrain/.gbrain).
 */
const resolveEnv = (env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv => env ?? process.env;

export function diagnoseInvalidGbrainHome(env?: NodeJS.ProcessEnv): InvalidGbrainHomeDiagnosis | null {
  const raw = resolveEnv(env).GBRAIN_HOME;
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();

  if (!isAbsolute(trimmed)) {
    const looksLikeDotGbrain = trimmed === '~/.gbrain' || trimmed === '~/.gbrain/' || trimmed === '~/.gbrain\\';
    return {
      reason: 'gbrain_home',
      message: looksLikeDotGbrain
        ? `GBRAIN_HOME (${trimmed}) is not an absolute path and points at the .gbrain folder itself. GBRAIN_HOME names the parent folder that contains .gbrain, not the .gbrain folder.`
        : `GBRAIN_HOME (${trimmed}) must be an absolute path.`,
      suggestion: looksLikeDotGbrain
        ? `Unset GBRAIN_HOME to use ~/.gbrain, or set GBRAIN_HOME=${homedir()}.`
        : 'Set GBRAIN_HOME to an absolute parent directory path (without ..), or unset it to use ~/.gbrain.',
    };
  }

  if (trimmed.split(/[\\/]/).includes('..')) {
    return {
      reason: 'gbrain_home',
      message: `GBRAIN_HOME (${trimmed}) must not contain '..' segments.`,
      suggestion: 'Set GBRAIN_HOME to an absolute parent directory path without .. segments, or unset it to use ~/.gbrain.',
    };
  }

  const homePath = resolve(trimmed);
  if (existsSync(join(homePath, '.gbrain', 'config.json'))) return null;

  if (looksLikeGbrainConfigDir(homePath)) {
    const parent = dirname(homePath);
    return {
      reason: 'gbrain_home',
      message: `GBRAIN_HOME (${trimmed}) holds config.json itself, so gbrain looks for its config in ${join(homePath, '.gbrain')} and finds none. GBRAIN_HOME names the folder that contains .gbrain, not the .gbrain folder.`,
      suggestion: `Set GBRAIN_HOME=${parent}, or unset GBRAIN_HOME if the brain lives in ~/.gbrain.`,
    };
  }

  return null;
}

/** Refuse writes (config.json, mounts.json) when GBRAIN_HOME would create a nested .gbrain/.gbrain split-brain. */
export function assertValidGbrainHomeForWrite(env?: NodeJS.ProcessEnv): void {
  const diag = diagnoseInvalidGbrainHome(env);
  if (diag) {
    throw new GBrainError(diag.message, 'Invalid GBRAIN_HOME configuration', diag.suggestion, undefined, diag.reason);
  }
}

/**
 * Fail-closed config.json reader for loadConfig(): returns null ONLY on genuine ENOENT
 * with a valid GBRAIN_HOME, and throws a GBrainError (mapped to config_error) on invalid
 * or split-brain GBRAIN_HOME, non-ENOENT read errors, a link whose target is missing, or
 * malformed/non-object JSON. `emptyIsAbsent` is for writers: an empty file holds no settings to lose.
 */
export function readConfigFileStrict(resolveConfigPath: () => string, opts: { emptyIsAbsent?: boolean } = {}): Record<string, unknown> | null {
  let cfgPath: string;
  try {
    cfgPath = resolveConfigPath();
  } catch (err) {
    const diag = diagnoseInvalidGbrainHome();
    if (diag) throw new GBrainError(diag.message, 'Invalid GBRAIN_HOME configuration', diag.suggestion, undefined, diag.reason);
    throw new GBrainError(
      err instanceof Error ? err.message : String(err),
      'Invalid GBRAIN_HOME configuration',
      'Set GBRAIN_HOME to an absolute parent directory path without .. segments, or unset it to use ~/.gbrain.',
      undefined,
      'gbrain_home',
    );
  }

  let raw: string;
  try {
    raw = readFileSync(cfgPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      const diag = diagnoseInvalidGbrainHome();
      if (diag) throw new GBrainError(diag.message, 'Invalid GBRAIN_HOME configuration', diag.suggestion, undefined, diag.reason);
      if (lstatSync(cfgPath, { throwIfNoEntry: false })) {
        throw new GBrainError(
          `Configuration file ${cfgPath} is a link to a file that is not there.`,
          'Unreadable gbrain config.json',
          `Reconnect the drive or restore the file ${cfgPath} points to before continuing.`,
          undefined,
          'config_unreadable',
        );
      }
      return null;
    }
    throw new GBrainError(
      `Configuration file ${cfgPath} could not be read (${err instanceof Error ? err.message : String(err)}).`,
      'Unreadable gbrain config.json',
      `Check permissions or repair ${cfgPath} before continuing.`,
      undefined,
      'config_unreadable',
    );
  }

  if (opts.emptyIsAbsent && !raw.trim()) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GBrainError(
      `Configuration file ${cfgPath} is malformed JSON.`,
      'Malformed gbrain config.json',
      `Repair or move ${cfgPath} aside before continuing.`,
      undefined,
      'config_unreadable',
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GBrainError(
      `Configuration file ${cfgPath} must be a JSON object.`,
      'Malformed gbrain config.json',
      `Repair or move ${cfgPath} aside before continuing.`,
      undefined,
      'config_unreadable',
    );
  }

  return parsed as Record<string, unknown>;
}

export function assertConfigDirWriteAllowed(targetPath: string, env?: NodeJS.ProcessEnv): void {
  const targetDir = dirname(resolve(targetPath));
  if (basename(targetDir) === '.gbrain') {
    const nested = diagnoseInvalidGbrainHome({ GBRAIN_HOME: dirname(targetDir) });
    if (nested) {
      throw new GBrainError(
        nested.message,
        'GBRAIN_HOME points to an existing .gbrain config directory',
        nested.suggestion,
        undefined,
        nested.reason,
      );
    }
  }
  const effectiveEnv = resolveEnv(env);
  const envHome = effectiveEnv.GBRAIN_HOME?.trim();
  if (envHome && canonicalizePathWithAncestors(targetDir) === canonicalizePathWithAncestors(join(envHome, '.gbrain'))) {
    assertValidGbrainHomeForWrite(effectiveEnv);
  }
}
