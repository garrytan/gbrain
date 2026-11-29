/**
 * The shadow lifecycle lock: one per brain, at `<GBRAIN_HOME>/shadow/<brain>.lifecycle.lock`, outside the shadow
 * directory so `stop --delete` and a reseed never remove it. `seed` (with `--restart` and `--reseed`), `start --yes` and
 * both `stop` modes take it before the drill lock and the store lock, so two lifecycle commands never interleave.
 *
 * The file is created exclusively (0600) and holds `{pid, phase, started_at}`. A holder whose process is gone (a crash)
 * no longer holds it: the next taker claims that one stale holder (an exclusive `<lock>.reclaim-<holder>` file, so only one
 * taker reclaims a given stale holder), checks under the claim that the file is still that holder's, and replaces it in
 * one rename. The lock path is never vacant while a live process could be about to hold it, so a replacement holder's
 * lock is never moved aside. A busy lock is never waited on; the caller refuses with `seed_busy`.
 */
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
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

/** The claim file for one stale holder: whoever creates it first is the only taker that may replace that holder. */
function claimPathFor(path: string, holder: LifecycleHolder | null): string | null {
  if (holder) return `${path}.reclaim-${holder.pid}-${createHash('sha256').update(holder.started_at).digest('hex').slice(0, 12)}`;
  try { return `${path}.reclaim-unreadable-${Math.floor(statSync(path).mtimeMs)}`; } catch { return null; }
}

/** The pid a claim file names, or null when it names none (a claimant killed before it wrote). */
function claimant(claim: string): number | null {
  try {
    const pid = Number(JSON.parse(readFileSync(claim, 'utf8'))?.pid);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { // silent-read-ok: a claim that is gone or half-written names no claimant; the caller treats it by its age
    return null;
  }
}

function writeNew(path: string, text: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try { writeSync(fd, text); } finally { closeSync(fd); }
}

/**
 * Replaces the stale `holder` of `path` with `me`. Returns the lock, `'retry'` when the file is no longer that stale
 * holder's (or the claim of a dead claimant was cleared), or `null` when another live taker is reclaiming it.
 */
function reclaimStale(path: string, holder: LifecycleHolder | null, me: LifecycleHolder): LifecycleLock | 'retry' | null {
  const claim = claimPathFor(path, holder);
  if (claim === null) return 'retry';
  const text = JSON.stringify({ pid: process.pid });
  try {
    writeNew(claim, text);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e;
    const who = claimant(claim);
    let young = false;
    if (who === null) { try { young = Date.now() - statSync(claim).mtimeMs < UNREADABLE_GRACE_MS; } catch { return 'retry'; } }
    if (who !== null ? alive(who) : young) return null;
    // Its claimant died. Only one taker clears a given dead claim: the one that creates the `.dead` file.
    try { writeNew(`${claim}.dead`, text); } catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return null; throw err; }
    try { unlinkSync(claim); } catch { /* already gone */ }
    try { unlinkSync(`${claim}.dead`); } catch { /* a leftover marker names a holder that is gone */ }
    return 'retry';
  }
  try {
    const now = readHolder(path);
    if (!sameHolder(holder, now)) return 'retry';
    if (holder === null) { // still the unreadable file, and still old: not one a taker has just created and is writing
      try { if (Date.now() - statSync(path).mtimeMs < UNREADABLE_GRACE_MS) return 'retry'; } catch { return 'retry'; }
    }
    const next = `${path}.new-${process.pid}`;
    try { unlinkSync(next); } catch { /* none left */ }
    writeNew(next, JSON.stringify(me));
    renameSync(next, path);
    return lockFor(path, me);
  } finally {
    try { unlinkSync(claim); } catch { /* already gone */ }
  }
}

function lockFor(path: string, me: LifecycleHolder): LifecycleLock {
  return {
    ok: true,
    release: () => {
      if (sameHolder(me, readHolder(path))) { try { unlinkSync(path); } catch { /* already gone */ } }
    },
  };
}

/** Takes the lock for `phase`, or returns the live holder. Never waits. */
export function takeLifecycleLock(dir: string, phase: string, now: Date = new Date()): LifecycleLock {
  const path = lifecycleLockPath(dir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const me: LifecycleHolder = { pid: process.pid, phase, started_at: now.toISOString() };
  for (let attempt = 0; attempt < 3; attempt++) {
    const fd = createLockFile(path);
    if (fd === null) {
      const holder = readHolder(path);
      let young = false;
      if (holder === null) {
        try { young = Date.now() - statSync(path).mtimeMs < UNREADABLE_GRACE_MS; } catch { continue; }
      }
      if (holder !== null ? alive(holder.pid) : young) return { ok: false, holder };
      if (attempt > 1) return { ok: false, holder };
      const taken = reclaimStale(path, holder, me);
      if (taken === null) return { ok: false, holder: readHolder(path) };
      if (taken !== 'retry') return taken;
      continue;
    }
    try {
      writeSync(fd, JSON.stringify(me));
    } finally {
      closeSync(fd);
    }
    return lockFor(path, me);
  }
  return { ok: false, holder: readHolder(path) };
}

/** The refusal text of a busy lock: who holds it and what to run. */
export function lifecycleBusyMessage(holder: LifecycleHolder | null): string {
  const who = holder ? `a ${holder.phase} (process ${holder.pid}, since ${holder.started_at})` : 'another lifecycle command';
  return `${who} holds this brain's shadow lifecycle lock, so nothing was changed`;
}
export const LIFECYCLE_BUSY_FIX = 'Wait for it to finish (gbrain engine shadow status shows a running seed), then run the command again.';
