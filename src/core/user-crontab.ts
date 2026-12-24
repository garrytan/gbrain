/**
 * Reads the user's crontab for a rewrite. `crontab <file>` replaces the whole table, so text that is missing or damaged here
 * would cost the user's own lines: only a `crontab -l` that says there is no table counts as empty, and every other failure throws.
 */
import { isUtf8 } from 'node:buffer';
import { spawnSync } from './spawn.ts';

/** What the known `crontab` programs say, as their whole message, for a user without a table (cronie, vixie and macOS; busybox; fcron). */
const NO_CRONTAB = /^(?:(?:crontab: )?no crontab for \S+|crontab: can't open '[^'/]+': No such file or directory|.*\bhas no fcrontab\.?)$/i;
const UNCHANGED = 'so the crontab was left unchanged';

/** The table a finished `crontab -l` printed, as text that writes back unchanged. */
export function crontabText(run: { status: number | null; stdout: Uint8Array | string; stderr: string }): string {
  const said = run.stderr.trim();
  // An error beside a listing means the listing may be cut short.
  if (run.status === 0 && !said) {
    const text = typeof run.stdout === 'string' ? run.stdout : Buffer.from(run.stdout).toString('utf8');
    if (typeof run.stdout === 'string' ? text.includes('\uFFFD') : !isUtf8(run.stdout)) {
      throw Object.assign(new Error(`your crontab is not UTF-8 text (often a comment saved as Latin-1), ${UNCHANGED}: rewriting it would lose the letters gbrain cannot read. Save it as UTF-8 with crontab -e, then run this again`), { code: 'crontab_not_utf8' });
    }
    return text;
  }
  if (run.stdout.length === 0 && (run.status === 0 || run.status === 1) && NO_CRONTAB.test(said)) return '';
  throw Object.assign(new Error(`crontab -l failed (${said || `exit ${run.status}`}), ${UNCHANGED}`), { code: 'crontab_unreadable' });
}

/** The user's crontab; '' when there is none or this machine has no `crontab` program. */
export function readUserCrontab(): string {
  // Bun resolves `crontab` against the PATH it started with unless `env` is passed.
  const run = spawnSync('crontab', ['-l'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
  if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return '';
  return crontabText({ status: run.error ? null : run.status, stdout: run.stdout ?? Buffer.alloc(0), stderr: run.error ? run.error.message : run.stderr.toString('utf8') });
}

/** Call it right before the table is replaced: throws when it is no longer the one `before` was read from. */
export function assertCrontabUnchanged(before: string): void {
  if (readUserCrontab() !== before) throw Object.assign(new Error(`your crontab changed while gbrain was editing it, ${UNCHANGED}. Run this again`), { code: 'crontab_changed' });
}

/** The table's lines without the final line end; an empty table has none. */
export const crontabLines = (text: string): string[] => (text ? text.replace(/\n$/, '').split('\n') : []);
