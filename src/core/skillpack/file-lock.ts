/**
 * skillpack/file-lock.ts — exclusive lock files for the skillpack writers.
 *
 * Two locks, always taken in this order when both are needed:
 *   1. the workspace writer lock, `.gbrain-skillpack.lock` in the directory
 *      that holds the skills root (the same file `installer.ts` takes), and
 *   2. the shared state lock, `skillpack-state.json.lock` beside
 *      `~/.gbrain/skillpack-state.json`.
 *
 * Mutual exclusion comes from an O_EXCL create. Line 1 is the pid (what the
 * installer's reader parses), line 2 a per-acquire token that release() checks,
 * so a process never removes a lock it does not hold. A lock file older than
 * `staleMs` is reclaimed: the holder died (the commands that take these locks
 * finish in seconds). Liveness is mtime only, never pid, for the reason
 * page-lock.ts gives.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

import { OperationError } from '../ops/contract.ts';

export const WORKSPACE_LOCK_FILENAME = '.gbrain-skillpack.lock';
const DEFAULT_STALE_MS = 10 * 60 * 1000;

export interface FileLock {
  path: string;
  release(): void;
}

export function workspaceLockPath(skillsRoot: string): string {
  return join(dirname(skillsRoot), WORKSPACE_LOCK_FILENAME);
}

function isStaleLock(path: string, staleMs: number): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs >= staleMs;
  } catch {
    return false;
  }
}

function createExclusiveLock(path: string, body: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    writeSync(fd, body);
  } catch (err) {
    try { closeSync(fd); } catch {}
    try { unlinkSync(path); } catch {}
    throw err;
  }
  closeSync(fd);
  return true;
}

function reclaimLockFileAtomic(path: string): boolean {
  const claimed = `${path}.reclaim.${process.pid}.${randomUUID()}`;
  try {
    renameSync(path, claimed);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EPERM' || code === 'EBUSY') return false;
    throw err;
  }
  try {
    unlinkSync(claimed);
  } catch { /* best-effort cleanup of renamed stale lock */ }
  return true;
}

function tryReclaimAndAcquire(path: string, body: string, staleMs: number): boolean {
  if (!isStaleLock(path, staleMs)) return false;
  const gatePath = `${path}.reclaim`;
  const gateToken = randomUUID();
  if (!createExclusiveLock(gatePath, `${process.pid}\n${gateToken}\n`)) {
    // Fail closed while another reclaim gate exists instead of age-reclaiming
    // the gate itself, which would allow two contenders to race on the main lock.
    return false;
  }
  try {
    if (!isStaleLock(path, staleMs)) return false;
    if (!reclaimLockFileAtomic(path)) return false;
    return createExclusiveLock(path, body);
  } finally {
    try {
      if (readFileSync(gatePath, 'utf-8').split('\n')[1] === gateToken) unlinkSync(gatePath);
    } catch { // silent-read-ok: best-effort release of reclaim gate when already unlinked
    }
  }
}

function tryAcquire(path: string, staleMs: number): FileLock | null {
  mkdirSync(dirname(path), { recursive: true });
  const token = randomUUID();
  const body = `${process.pid}\n${token}\n`;
  if (!createExclusiveLock(path, body) && !tryReclaimAndAcquire(path, body, staleMs)) {
    return null;
  }
  return {
    path,
    release: () => {
      try {
        if (readFileSync(path, 'utf-8').split('\n')[1] === token) unlinkSync(path);
      } catch { /* already gone */ }
    },
  };
}

/**
 * Take the lock at `path`, polling until `timeoutMs` elapses. Throws
 * `code` (an OperationError) naming the lock file when it stays held.
 */
function lockHeldError(
  path: string,
  code: 'skillpack_workspace_locked' | 'skillpack_state_locked',
  staleMs: number,
): OperationError {
  const gatePath = `${path}.reclaim`;
  const hint = existsSync(gatePath)
    ? `Wait for it to finish and run the command again. If no gbrain skillpack command is running, remove the abandoned reclaim gate ${gatePath} before retrying.`
    : `Wait for it to finish and run the command again. If no gbrain skillpack command is running, the lock is left from a crash and is reclaimed after ${Math.round(staleMs / 60000)} minutes.`;
  return new OperationError(code, `Another gbrain skillpack command holds ${path}.`, hint);
}

export async function acquireFileLock(
  path: string,
  opts: { code: 'skillpack_workspace_locked' | 'skillpack_state_locked'; timeoutMs?: number; staleMs?: number },
): Promise<FileLock> {
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  for (;;) {
    const lock = tryAcquire(path, staleMs);
    if (lock) return lock;
    if (Date.now() >= deadline) {
      throw lockHeldError(path, opts.code, staleMs);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

const syncSleepCell = new Int32Array(new SharedArrayBuffer(4));

/** Synchronous companion to acquireFileLock for sync state read-modify-write callers. */
export function acquireFileLockSync(
  path: string,
  opts: { code: 'skillpack_workspace_locked' | 'skillpack_state_locked'; timeoutMs?: number; staleMs?: number },
): FileLock {
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  for (;;) {
    const lock = tryAcquire(path, staleMs);
    if (lock) return lock;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw lockHeldError(path, opts.code, staleMs);
    }
    Atomics.wait(syncSleepCell, 0, 0, Math.min(50, remaining));
  }
}
