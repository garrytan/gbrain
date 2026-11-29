/**
 * The shadow lifecycle lock: one per brain, at `<GBRAIN_HOME>/shadow/<brain>.lifecycle.lock`, outside the shadow
 * directory so `stop --delete` and a reseed never remove it. `seed` (with `--restart` and `--reseed`), `start --yes` and
 * both `stop` modes take it before the drill lock and the store lock, so two lifecycle commands never interleave.
 *
 * The file is created exclusively (0600) and holds `{pid, phase, started_at}`. A holder whose process is gone (a crash)
 * no longer holds it: the next taker renames the stale file aside, checks that it moved the stale file and not a new
 * holder's, and takes the lock. A busy lock is never waited on; the caller refuses with `seed_busy`.
 */
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export interface LifecycleHolder { pid: number; phase: string; started_at: string }
export type LifecycleLock = { ok: true; release(): void } | { ok: false; holder: LifecycleHolder | null };

/** A file another taker is still writing is not stale for this long. */
const UNREADABLE_GRACE_MS = 10_000;

export function lifecycleLockPath(dir: string): string {
  return `${dir}.lifecycle.lock`;
}

function readHolder(path: string): LifecycleHolder | null {
  try {
    const h = JSON.parse(readFileSync(path, 'utf8')) as LifecycleHolder;
    return Number.isInteger(h?.pid) && h.pid > 0 && typeof h.phase === 'string' && typeof h.started_at === 'string' ? h : null;
  } catch (e) { // silent-read-ok: a lock file gone or half-written names no holder; the caller judges it by the file's age
    if (e instanceof SyntaxError || (e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw e;
  }
}

/** Creates the lock file, or returns null when it already exists. Any other failure throws. */
function createLockFile(path: string): number | null {
  try {
    return openSync(path, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') return null;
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

function sameHolder(a: LifecycleHolder | null, b: LifecycleHolder | null): boolean {
  return a === null ? b === null : b !== null && a.pid === b.pid && a.started_at === b.started_at;
}

/** Takes the lock for `phase`, or returns the live holder. Never waits. */
export function takeLifecycleLock(dir: string, phase: string, now: Date = new Date()): LifecycleLock {
  const path = lifecycleLockPath(dir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const me: LifecycleHolder = { pid: process.pid, phase, started_at: now.toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    const fd = createLockFile(path);
    if (fd === null) {
      const holder = readHolder(path);
      let young = false;
      if (holder === null) {
        try { young = Date.now() - statSync(path).mtimeMs < UNREADABLE_GRACE_MS; } catch { continue; }
      }
      if (holder !== null ? alive(holder.pid) : young) return { ok: false, holder };
      if (attempt > 0) return { ok: false, holder };
      // Stale: move it aside, and make sure the file moved is the stale one, not a lock another taker just made.
      const aside = `${path}.stale-${process.pid}-${Date.now()}`;
      try { renameSync(path, aside); } catch { continue; }
      if (!sameHolder(holder, readHolder(aside))) {
        try { linkSync(aside, path); unlinkSync(aside); } catch { /* someone holds it now either way */ }
        return { ok: false, holder: readHolder(path) };
      }
      try { unlinkSync(aside); } catch { /* a leftover stale copy changes nothing */ }
      continue;
    }
    try {
      writeSync(fd, JSON.stringify(me));
    } finally {
      closeSync(fd);
    }
    return {
      ok: true,
      release: () => {
        if (sameHolder(me, readHolder(path))) { try { unlinkSync(path); } catch { /* already gone */ } }
      },
    };
  }
  return { ok: false, holder: readHolder(path) };
}

/** The refusal text of a busy lock: who holds it and what to run. */
export function lifecycleBusyMessage(holder: LifecycleHolder | null): string {
  const who = holder ? `a ${holder.phase} (process ${holder.pid}, since ${holder.started_at})` : 'another lifecycle command';
  return `${who} holds this brain's shadow lifecycle lock, so nothing was changed`;
}
export const LIFECYCLE_BUSY_FIX = 'Wait for it to finish (gbrain engine shadow status shows a running seed), then run the command again.';
