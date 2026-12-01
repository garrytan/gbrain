/**
 * One exclusive lock file, shared by the shadow's two locks: the drill lock (`drills/drill.lock`, drill.ts) and the store
 * admission lock (`store-admission.lock`, store-admission.ts). The lock file appears whole (written to a private file, then
 * hard-linked), so a reader never sees it half written. A lock held by a live process, a lock that cannot be read and one
 * that is gone are never taken. A lock whose holder process is dead is taken over only through the takeover file, created
 * exclusively: the taker re-reads the lock under it and removes it only if it is still the very text it judged dead, so two
 * takers can never both enter, and a lock another process just created is never removed. A takeover file a crash left
 * behind keeps the lock refused until it is removed by hand. The release removes the lock only while it is still ours.
 */
import { randomBytes } from 'node:crypto';
import { linkSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

/** Writes `body` to a private file and hard-links it to `path`: `path` appears complete or not at all. False when it exists. */
export function publishExclusive(path: string, body: string): boolean {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  } finally {
    try { unlinkSync(tmp); } catch { /* the link, if made, is the file */ }
  }
}

const readText = (path: string): string | null => { try { return readFileSync(path, 'utf8'); } catch { return null; } }; // silent-read-ok: no readable lock is never taken over
const lockHolder = (text: string): number => { try { return Number((JSON.parse(text) as { pid?: unknown }).pid); } catch { return NaN; } }; // silent-read-ok: an unreadable lock has no holder, and is never stolen

/** Takes the lock at `lockFile` (see the file comment). Returns its release, or null when it is held, unreadable or being taken over. */
export function takeFileLock(lockFile: string, takeoverFile: string, now: number): (() => void) | null {
  const body = JSON.stringify({ pid: process.pid, at: now, token: randomBytes(8).toString('hex') });
  const release = (): void => { try { if (readText(lockFile) === body) unlinkSync(lockFile); } catch { /* already gone */ } }; // silent-read-ok: a lock that is already gone is released
  if (publishExclusive(lockFile, body)) return release;
  const seen = readText(lockFile);
  if (seen === null) return null;
  const pid = lockHolder(seen);
  if (!Number.isInteger(pid) || pidAlive(pid)) return null;
  if (!publishExclusive(takeoverFile, body)) return null;
  try {
    if (readText(lockFile) !== seen) return null;
    unlinkSync(lockFile);
    return publishExclusive(lockFile, body) ? release : null;
  } finally {
    try { unlinkSync(takeoverFile); } catch { /* ours; already gone */ }
  }
}
