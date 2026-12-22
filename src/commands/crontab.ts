/**
 * The user's crontab as gbrain reads and writes it. Writing a crontab replaces
 * the whole table, so a failed read must never pass for an empty one: only a
 * `crontab -l` that says there is no crontab yet counts as empty.
 */
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawnSync } from '../core/spawn.ts';

interface CommandResult { status: number | null; stdout: string; stderr: string }

const failure = (r: CommandResult) => (r.stderr || r.stdout).trim() || (r.status === null ? 'no exit status' : `exit ${r.status}`);

/** What `crontab -l` prints, alone, for a user without a crontab: Vixie, cronie, macOS and BSD; then BusyBox. */
const NO_CRONTAB = /^(?:crontab: )?no crontab for [^\s:]+$|^crontab: can't open '[^'/\n]+': No such file or directory$/i;

/** The table a finished `crontab -l` reports, or why it could not be read. */
export function crontabFromListing(r: CommandResult): { table: string } | { error: string } {
  if (r.status === 0) return { table: r.stdout };
  if (r.status === 1 && !r.stdout.trim() && NO_CRONTAB.test(r.stderr.trim())) return { table: '' };
  // Never quote stdout: it is the user's crontab, which can hold credentials.
  return { error: `crontab -l failed (${failure({ ...r, stdout: '' })}), so the crontab was left unchanged` };
}

function runCrontab(args: string[]): CommandResult & { missing: boolean } {
  const r = spawnSync('crontab', args, { encoding: 'utf-8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
  const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.error ? r.error.message : r.stderr ?? '', missing };
}

/** This user's crontab; '' when there is none or this host has no `crontab`. Throws when it could not be read. */
export function readUserCrontab(): string {
  const r = runCrontab(['-l']);
  if (r.missing) return '';
  const read = crontabFromListing(r);
  if ('error' in read) throw new Error(read.error);
  return read.table;
}

/** A crontab line that runs something, as its schedule and the rest byte for byte; null for a comment, a blank line or an environment line. */
export function splitCronLine(line: string): { schedule: string; command: string } | null {
  const m = /^\s*(@[^\s=]+|[^\s#=@]+(?:\s+[^\s=]+){4})\s+(\S.*)$/.exec(line);
  return m && { schedule: m[1]!, command: m[2]! };
}

/** `table` with `line` added at its end, and nothing else changed. */
export const withCronLine = (table: string, line: string): string => `${table}${table && !table.endsWith('\n') ? '\n' : ''}${line}\n`;

/** Tells the user which lines of `table` gbrain left alone though they mention `what`, by number: their text can hold credentials. Null when none do. */
export function linesLeftNotice(table: string, mentions: (line: string) => boolean, what: string): string | null {
  const numbers = table.split('\n').flatMap((line, i) => (!line.trimStart().startsWith('#') && mentions(line) ? [i + 1] : []));
  if (numbers.length === 0) return null;
  const [lines, they, mention, them] = numbers.length > 1 ? ['lines', 'they', 'mention', 'them'] : ['line', 'it', 'mentions', 'it'];
  return `gbrain left crontab ${lines} ${numbers.join(', ')} unchanged: ${they} ${mention} ${what}, but not as the line gbrain writes for this brain. If ${they} should not run, remove ${them} with \`crontab -e\`.`;
}

/** Replace this user's crontab with `table`, staged at `stagingPath`. Only for a table derived from `readUserCrontab`. */
export function writeUserCrontab(table: string, stagingPath: string): void {
  mkdirSync(dirname(stagingPath), { recursive: true });
  rmSync(stagingPath, { force: true });
  try {
    writeFileSync(stagingPath, table, { mode: 0o600, flag: 'wx' });
    const r = runCrontab([stagingPath]);
    if (r.status !== 0) throw new Error(`crontab could not be written (${failure(r)})`);
  } finally {
    try { unlinkSync(stagingPath); } catch { /* best-effort */ }
  }
}
