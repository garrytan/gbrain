/**
 * The shadow lifecycle lock: one per brain, outside the shadow directory so `stop --delete` and a reseed never remove it.
 * `seed` (with `--restart` and `--reseed`), `start --yes` and both `stop` modes take it before the drill lock and the
 * store lock, so two lifecycle commands never interleave.
 *
 * Every attempt of a taker publishes one file of its own, `<brain>.lifecycle.lock.h-<pid>-<random token>` (0600, holding
 * `{pid, phase, started_at}`, written complete and renamed into place). Names are never reused, so a taker only ever
 * deletes its own file or the file of a holder whose process is gone, and that deletion cannot hit a replacement. To take
 * the lock a process creates its file, then lists the others: it holds the lock when no other file belongs to a live
 * process, and it deletes its own file and backs off when one does (two takers that arrive together both back off and
 * retry after a short random pause; a settled holder's file is old, so it is never retried against). Because each
 * taker creates before it lists, two takers cannot both see the other absent. A crash leaves one dead file at most; the
 * next taker removes it, so no crash point wedges the lock. A busy lock is never waited on; the caller refuses with
 * `seed_busy`. A holder is judged by its process id, so a lock file on a volume shared across pid namespaces needs the
 * holder on the same host.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export interface LifecycleHolder { pid: number; phase: string; started_at: string }
export type LifecycleLock = { ok: true; release(): void } | { ok: false; holder: LifecycleHolder | null };
/** Test seams: called with a holder file's path after this taker publishes it, reads another's age, or removes another's. */
export interface LifecycleLockFaults { published?(file: string): void; aged?(file: string): void; removing?(file: string): void }

/** A file another taker is still writing, or a torn one, is not stale for this long. */
const UNREADABLE_GRACE_MS = 10_000;
/** A file younger than this may belong to a taker that is only contending, and is retried against. */
const CONTENDER_MS = 250;
const RETRIES = 8;

export function lifecycleLockPath(dir: string): string {
  return `${dir}.lifecycle.lock`;
}

const HOLDER_PREFIX = '.h-';

/** The holder a lock file names; null when it is torn or malformed; 'gone' when it no longer exists. */
function readHolder(path: string): LifecycleHolder | null | 'gone' {
  try {
    const h = JSON.parse(readFileSync(path, 'utf8')) as LifecycleHolder;
    return Number.isInteger(h?.pid) && h.pid > 0 && typeof h.phase === 'string' && typeof h.started_at === 'string' ? h : null;
  } catch (e) { // silent-read-ok: a torn lock file names no holder; the caller judges it by the file's age
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return 'gone';
    if (e instanceof SyntaxError) return null;
    throw e;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ageOf(path: string): number | null {
  try { return Date.now() - statSync(path).mtimeMs; } catch { return null; }
}

/** What stands in the way (a holder of the one-file lock of an older build counts too): another live holder's file (with its age), or null when every other file is gone or dead. Dead files are removed. */
function blocker(path: string, mine: string, faults?: LifecycleLockFaults): { holder: LifecycleHolder | null; age: number } | null {
  const parent = dirname(path);
  const prefix = `${basename(path)}${HOLDER_PREFIX}`;
  let names: string[];
  try { names = readdirSync(parent).filter(n => (n.startsWith(prefix) && n !== mine) || n === basename(path)); } catch (e) { // silent-read-ok: a parent directory that is gone has no lock files; any other failure is the caller's to see
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw e;
  }
  let found: { holder: LifecycleHolder | null; age: number } | null = null;
  for (const n of names) {
    const file = join(parent, n);
    const age = ageOf(file);
    if (age === null) continue; // released while we looked
    faults?.aged?.(file);
    const holder = readHolder(file);
    // Withdrawn while we looked: the age read before is not this name's any more (never judge a later file by it).
    if (holder === 'gone') continue;
    const live = holder ? alive(holder.pid) : age < UNREADABLE_GRACE_MS;
    if (live) { found ??= { holder, age }; continue; }
    faults?.removing?.(file);
    try { unlinkSync(file); } catch { /* another taker removed this dead file first */ }
  }
  return found;
}

/** Takes the lock for `phase`, or returns the live holder. Never waits for a holder. */
export function takeLifecycleLock(dir: string, phase: string, now: Date = new Date(), faults?: LifecycleLockFaults, opts?: { createDir?: boolean }): LifecycleLock {
  const path = lifecycleLockPath(dir);
  if (opts?.createDir !== false) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const me: LifecycleHolder = { pid: process.pid, phase, started_at: now.toISOString() };
  let last: { holder: LifecycleHolder | null; age: number } | null = null;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    // A new name for every attempt, so a taker that judged an earlier attempt's file can never remove this one.
    const id = `${process.pid}-${randomBytes(8).toString('hex')}`;
    const mine = `${basename(path)}${HOLDER_PREFIX}${id}`;
    const file = join(dirname(path), mine);
    const tmp = join(dirname(path), `${basename(path)}.w-${id}`);
    const withdraw = (): void => { try { unlinkSync(file); } catch { /* already gone */ } };
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeSync(fd, JSON.stringify(me)); } finally { closeSync(fd); }
    renameSync(tmp, file);
    faults?.published?.(file);
    last = blocker(path, mine, faults);
    if (last === null) {
      return { ok: true, release: withdraw };
    }
    withdraw();
    if (last.age >= CONTENDER_MS) break;
    pause(5 + Math.floor(Math.random() * 40));
  }
  return { ok: false, holder: last?.holder ?? null };
}

/** The refusal text of a busy lock: who holds it and what to run. */
export function lifecycleBusyMessage(holder: LifecycleHolder | null): string {
  const who = holder ? `a ${holder.phase} (process ${holder.pid}, since ${holder.started_at})` : 'another lifecycle command';
  return `${who} holds this brain's shadow lifecycle lock, so nothing was changed`;
}
export const LIFECYCLE_BUSY_FIX = 'Wait for it to finish (gbrain engine shadow status shows a running seed), then run the command again.';
