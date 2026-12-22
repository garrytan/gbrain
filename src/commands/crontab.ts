/**
 * The user's crontab as gbrain reads and changes it. Writing a crontab replaces
 * the whole table, so a failed read must never pass for an empty one, and every
 * byte that is not gbrain's goes back as it was.
 */
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalDir } from '../core/autopilot-paths.ts';
import { HOST_BRAIN_ID } from '../core/brain-registry.ts';
import { resolveBrainId } from '../core/brain-resolver.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { sameDatabase } from '../core/cli-socket/identity.ts';
import { gbrainPath, loadConfig } from '../core/config.ts';
import { acquireNativeLockSync } from '../core/persistence/native-lock.ts';
import { spawnSync } from '../core/spawn.ts';

/** Text for a table's bytes. In a line that is not UTF-8, each byte above 0x7F becomes a lone surrogate, which `encodeCrontab` turns back into that byte. */
export function decodeCrontab(bytes: Buffer): string {
  return bytes.toString('latin1').split('\n').map((line) => {
    const raw = Buffer.from(line, 'latin1');
    const text = raw.toString('utf-8');
    return Buffer.from(text).equals(raw) ? text : line.replace(/[\x80-\xff]/g, c => String.fromCharCode(0xdc00 + c.charCodeAt(0)));
  }).join('\n');
}

export function encodeCrontab(table: string): Buffer {
  return Buffer.concat(table.split(/(?<=\n)/).map(line => /[\udc80-\udcff]/u.test(line)
    ? Buffer.from(line.replace(/[\udc80-\udcff]/gu, c => String.fromCharCode(c.charCodeAt(0) - 0xdc00)), 'latin1')
    : Buffer.from(line)));
}

/** What `crontab -l` prints, alone, for a user without a crontab: Vixie, cronie, macOS and BSD; then BusyBox. */
const NO_CRONTAB = /^(?:crontab: )?no crontab for [^\s:]+$|^crontab: can't open '[^'/\n]+': No such file or directory$/i;

/** The table a finished `crontab -l` reports, or why it could not be read. */
export function crontabFromListing(r: { status: number | null; stdout: string; stderr: string }): { table: string } | { error: string } {
  const said = r.stderr.trim();
  if (r.status === 0 && !said) return { table: r.stdout };
  if (r.status === 1 && r.stdout === '' && NO_CRONTAB.test(said)) return { table: '' };
  // Never quote stdout: it is the user's crontab, which can hold credentials.
  return { error: `crontab -l failed (${said || (r.status === null ? 'no exit status' : `exit ${r.status}`)}), so the crontab was left unchanged` };
}

function runCrontab(env: NodeJS.ProcessEnv, args: string[]) {
  const r = spawnSync('crontab', args, { timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, LC_ALL: 'C' } });
  const missing = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  return { status: r.error ? null : r.status, stdout: decodeCrontab(r.stdout ?? Buffer.alloc(0)), stderr: r.error ? r.error.message : String(r.stderr ?? ''), missing };
}

/** This user's crontab; '' when there is none or this host has no `crontab`. Throws when it could not be read. */
export function readUserCrontab(env: NodeJS.ProcessEnv = process.env): string {
  const r = runCrontab(env, ['-l']);
  if (r.missing) return '';
  const read = crontabFromListing(r);
  if ('error' in read) throw new Error(read.error);
  return read.table;
}

/** Keeps two gbrain processes of the brain at `home` from dropping each other's line. */
export function lockCrontab(home: string): { release: () => void } {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- `home` is the local operator's own brain home (configDir()) and the file name is fixed
  const lock = acquireNativeLockSync(join(home, 'crontab.lock'), { timeoutMs: 30_000 });
  if (!lock) throw new Error('another gbrain process is still changing the crontab, so it was left unchanged; run this again once it finishes');
  return lock;
}

/** Replace this user's crontab with `change(table)`. Nothing is written when the read fails, when `change` throws or when it changes nothing. */
export function updateCrontab(env: NodeJS.ProcessEnv, change: (table: string) => string): void {
  const lock = lockCrontab(gbrainPath());
  const staging = gbrainPath('crontab.tmp');
  try {
    const table = readUserCrontab(env);
    const next = change(table);
    if (next === table) return;
    mkdirSync(dirname(staging), { recursive: true });
    rmSync(staging, { force: true });
    writeFileSync(staging, encodeCrontab(next), { mode: 0o600, flag: 'wx' });
    const r = runCrontab(env, [staging]);
    if (r.status !== 0) throw new Error(`crontab could not be written (${r.stderr.trim() || `exit ${r.status}`})`);
  } finally {
    try { unlinkSync(staging); } catch { /* best-effort */ }
    lock.release();
  }
}

/** A crontab line that runs something, as its schedule and the rest byte for byte; null for a comment, a blank line or an environment line. */
export function splitCronLine(line: string): { schedule: string; command: string } | null {
  const m = /^\s*(@[^\s=]+|[^\s#=@]+(?:\s+[^\s=]+){4})\s+(\S.*)$/s.exec(line);
  return m && { schedule: m[1]!, command: m[2]! };
}

/** `table` without the lines that are `ours`, and nothing else changed. */
export const withoutCronLines = (table: string, ours: (line: string) => boolean): string =>
  table.split(/(?<=\n)/).filter(line => !ours(line.replace(/\n$/, ''))).join('');

/** `table` with `line` added at its end, and nothing else changed. */
export const withCronLine = (table: string, line: string): string => `${table}${table && !table.endsWith('\n') ? '\n' : ''}${line}\n`;

/** Tells the user which lines of `table` gbrain left alone though they mention `what`, by number: their text can hold credentials. Null when none do. */
export function linesLeftNotice(table: string, mentions: (line: string) => boolean, what: string): string | null {
  const numbers = table.split('\n').flatMap((line, i) => (!line.trimStart().startsWith('#') && mentions(line) ? [i + 1] : []));
  if (numbers.length === 0) return null;
  const [lines, they, mention, them] = numbers.length > 1 ? ['lines', 'they', 'mention', 'them'] : ['line', 'it', 'mentions', 'it'];
  return `gbrain left crontab ${lines} ${numbers.join(', ')} unchanged: ${they} ${mention} ${what}, but not as the line gbrain writes for this brain. If ${they} should not run, remove ${them} with \`crontab -e\`.`;
}

/** The brain a cron job is meant for. */
export interface CronJobBrain {
  /** Its gbrain home. */
  home: string;
  /** The job's script sets GBRAIN_HOME itself. */
  setsHome: boolean;
  /** Unset when the job names its brain itself. */
  brainId?: string;
  /** Null for a brain without a database URL (PGLite); undefined when one from the environment would not be used. */
  databaseUrl?: string | null;
}

/** The brain this command selected, whose home is `home`, for a job that names no brain itself. */
export function selectedCronBrain(home: string): CronJobBrain {
  const brainId = resolveBrainId(getCliOptions().brain);
  return { home, setsHome: !!process.env.GBRAIN_HOME, brainId, ...(brainId === HOST_BRAIN_ID ? { databaseUrl: loadConfig()?.database_url ?? null } : {}) };
}

const BRAIN_VARIABLE = /^\s*(["']?)(GBRAIN_HOME|HOME|GBRAIN_BRAIN_ID|GBRAIN_DATABASE_URL|DATABASE_URL)\1\s*=\s*(.*?)\s*$/s;

/** Why a job below the lines `above` would run on another brain than `brain`, naming the variable and its line but never its value; null when it would not. */
export function otherBrainAbove(above: string[], brain: CronJobBrain): string | null {
  const set = new Map<string, { value: string; line: number }>();
  above.forEach((text, i) => {
    const m = BRAIN_VARIABLE.exec(text);
    if (m) set.set(m[2]!, { value: m[3]!.replace(/^(["'])(.*)\1$/s, '$2'), line: i + 1 });
  });
  const first = (...names: string[]) => names.find(name => set.get(name)?.value.trim());
  const home = brain.setsHome ? undefined : first('GBRAIN_HOME', 'HOME');
  const id = first('GBRAIN_BRAIN_ID');
  const url = first('GBRAIN_DATABASE_URL', 'DATABASE_URL');
  let name: string | undefined;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- compares directories named in the user's own crontab; nothing is opened
  if (home && canonicalDir(join(set.get(home)!.value.trim(), '.gbrain')) !== canonicalDir(brain.home)) name = home;
  else if (id && brain.brainId !== undefined && set.get(id)!.value !== brain.brainId) name = id;
  else if (url && brain.databaseUrl !== undefined && !(brain.databaseUrl && sameDatabase(set.get(url)!.value, brain.databaseUrl))) name = url;
  return name === undefined ? null
    : `line ${set.get(name)!.line} of your crontab sets ${name}, which points gbrain at a different ${name === url ? 'database' : 'brain'}, so this job would not run on the brain you are setting up. The crontab was left unchanged. Point ${name} at this brain, or move it into the commands of the jobs that need it, then run this again`;
}

/**
 * The table an install of `line` leaves, and the number of the line in it that
 * already ran the job (0 when `line` was added). Each line that `runs` the job
 * stays unless it is `stale`. Throws, before anything is written, when one that
 * stays, or the added one, would run on another brain than `brain`.
 */
export function planCronInstall(table: string, line: string, is: { runs: (line: string) => boolean; stale: (line: string) => boolean }, brain: CronJobBrain): { table: string; running: number } {
  const lines = table.split('\n');
  const staying = lines.flatMap((l, i) => (is.runs(l) && !is.stale(l) ? [i] : []));
  for (const at of staying.length > 0 ? staying : [lines.length]) {
    const otherBrain = otherBrainAbove(lines.slice(0, at), brain);
    if (otherBrain) throw new Error(otherBrain);
  }
  const kept = withoutCronLines(table, is.stale);
  return staying.length > 0 ? { table: kept, running: kept.split('\n').findLastIndex(is.runs) + 1 } : { table: withCronLine(kept, line), running: 0 };
}
