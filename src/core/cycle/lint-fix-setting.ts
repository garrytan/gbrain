import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';

export const CYCLE_LINT_FIX_KEY = 'cycle.lint_fix';

export type CycleLintFixReason = 'unset' | 'on' | 'off' | 'unknown' | 'read_error';

export interface CycleLintFixSetting {
  enabled: boolean;
  reason: CycleLintFixReason;
  raw?: string;
  error?: string;
  message?: string;
}

const TRUTHY_RE = /^\s*(true|1|on|yes)\s*$/i;
const FALSY_RE = /^\s*(false|0|off|no)\s*$/i;

/**
 * `cycle.lint_fix` (default on when unset): controls whether automated lint
 * runs (the cycle's lint phase, `lint-fix` jobs, and `lint` jobs with
 * `fix: true`) write repairs or stay report-only. Unset and explicit truthy
 * values (`true`, `1`, `on`, `yes`) enable fixing; explicit falsy values
 * (`false`, `0`, `off`, `no`), unrecognized values, and config read errors
 * all fail closed to report-only. Manual `gbrain lint --fix` is unaffected.
 */
export async function resolveCycleLintFix(engine?: BrainEngine | null): Promise<CycleLintFixSetting> {
  if (!engine) return { enabled: true, reason: 'unset' };
  let raw: string | null | undefined;
  try {
    raw = await engine.getConfig(CYCLE_LINT_FIX_KEY);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return {
      enabled: false,
      reason: 'read_error',
      error,
      message: `report only, because ${CYCLE_LINT_FIX_KEY} is off (could not read setting: ${error})`,
    };
  }
  if (raw === null || raw === undefined) return { enabled: true, reason: 'unset' };
  if (TRUTHY_RE.test(raw)) return { enabled: true, reason: 'on', raw };
  if (FALSY_RE.test(raw)) {
    return {
      enabled: false,
      reason: 'off',
      raw,
      message: `report only, because ${CYCLE_LINT_FIX_KEY} is off`,
    };
  }
  return {
    enabled: false,
    reason: 'unknown',
    raw,
    message: `report only, because ${CYCLE_LINT_FIX_KEY} is off (unrecognized value ${JSON.stringify(raw)})`,
  };
}

export async function cycleLintFixEnabled(engine?: BrainEngine | null): Promise<boolean> {
  return (await resolveCycleLintFix(engine)).enabled;
}

export const CYCLE_LINT_ENABLED_KEY = 'cycle.lint.enabled';

/**
 * `cycle.lint.enabled` (default on): the off switch for the cycle's lint
 * phase. Only an explicit falsy value skips the phase; unset, a truthy value
 * and a config read failure keep it on.
 * `gbrain dream --phase lint --once` bypasses it for one run; `gbrain lint`
 * never reads it. Contributed by @dovstern (#6369).
 */
export async function cycleLintPhaseEnabled(engine?: BrainEngine | null): Promise<boolean> {
  return !FALSY_RE.test(await engine?.getConfig(CYCLE_LINT_ENABLED_KEY).catch(() => null) ?? '');
}

export const CYCLE_LINT_EXCLUDE_KEY = 'cycle.lint_exclude';

/**
 * #6134: `cycle.lint_exclude` is a comma-separated list of directory or file
 * basenames the cycle's lint phase and the minion lint handlers skip, matched
 * like `gbrain lint --exclude`. Whitespace is trimmed and blank entries are
 * dropped; unset excludes nothing. `config set` refuses a path, which a
 * basename match would never apply.
 */
export function parseCycleLintExclude(raw: string): string[] {
  const names = raw.split(',').map(s => s.trim()).filter(Boolean);
  if (!names.some(name => /[\\/]/.test(name))) return names;
  throw opError('invalid_params', `Invalid ${CYCLE_LINT_EXCLUDE_KEY}: expected comma-separated basenames, not paths.`,
    `Set ${CYCLE_LINT_EXCLUDE_KEY} to directory or file names without a slash, for example: gbrain config set ${CYCLE_LINT_EXCLUDE_KEY} attachments,drafts.md`, {
      why: 'Lint matches each entry against one directory or file name at a time, so an entry with a slash would never apply. Nothing was written.',
      fix: {
        argv: ['gbrain', 'config', 'set', CYCLE_LINT_EXCLUDE_KEY, '<NAMES>'],
        inputs: [{ name: 'NAMES', how: 'Comma-separated directory or file basenames to skip (the last part of each path); ask the user when unclear.' }],
        consent: [], actor: 'agent', requires_exclusive: false,
        why: 'The next lint phase skips the named directories and files.',
        verify: { argv: ['gbrain', 'config', 'get', CYCLE_LINT_EXCLUDE_KEY] },
      },
    });
}

/** The cycle's lint excludes; an unreadable setting or an entry with a slash (written with --force) contributes nothing. */
export async function cycleLintExcludes(engine?: BrainEngine | null): Promise<string[]> {
  const raw = await engine?.getConfig(CYCLE_LINT_EXCLUDE_KEY).catch(() => null) ?? '';
  return raw.split(',').map(s => s.trim()).filter(name => name && !/[\\/]/.test(name));
}

export function cycleLintFixReportSummary(issues: number, setting: CycleLintFixSetting): string {
  if (setting.reason === 'read_error') {
    return `${issues} issue(s) found (report-only: could not read ${CYCLE_LINT_FIX_KEY}: ${setting.error})`;
  }
  if (setting.reason === 'unknown') {
    return `${issues} issue(s) found (report-only: unknown ${CYCLE_LINT_FIX_KEY} value ${JSON.stringify(setting.raw)})`;
  }
  return `${issues} issue(s) found (report-only: ${CYCLE_LINT_FIX_KEY}=false)`;
}

export function cycleLintFixDetails(setting: CycleLintFixSetting): Record<string, unknown> {
  return {
    lint_fix: setting.enabled,
    lint_fix_reason: setting.reason,
    ...(setting.message ? { lint_fix_note: setting.message } : {}),
    ...(setting.error ? { lint_fix_error: setting.error } : {}),
  };
}
