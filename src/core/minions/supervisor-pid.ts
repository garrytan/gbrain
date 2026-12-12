/**
 * Shared supervisor PID-file read + liveness check (issue #1815, Q4).
 *
 * The `existsSync → readFileSync → parseInt → process.kill(pid,0)` block was
 * copy-pasted across `gbrain jobs supervisor status` and `gbrain doctor`; the
 * #1815 niceness work would have added a third copy in `gbrain jobs stats`.
 * Extracted here so all three share one regression point.
 */

import { randomUUID } from 'crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { hostname, uptime } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { processStartTime } from '../pglite-lock.ts';
import { acquireNativeLockSync, type NativeLockSyncHandle } from '../persistence/native-lock.ts';
import { VERSION } from '../../version.ts';
import { runtimeInstallRoot } from '../runtime-build.ts';
import { processStartMs } from './worker-registry.ts';

export const KERNEL_LOCK_PREFIX = 'kernel-lock-v1:';
export const BOOT_SKEW_MARGIN_MS = 5_000;
export const PROCESS_START_AFTER_PIDFILE_TOLERANCE_MS = 60_000;

export function canonicalSupervisorPidPath(pidFile: string): string {
  const absolute = resolve(pidFile);
  try { return realpathSync(absolute); } catch (error) {
    const parent = dirname(absolute);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === absolute) throw error;
    return join(canonicalSupervisorPidPath(parent), basename(absolute));
  }
}

export function supervisorPidLockPath(pidFile: string): string {
  return `${canonicalSupervisorPidPath(pidFile)}.lock`;
}

export function isMtimeFromEarlierBoot(mtimeMs: number, now = Date.now(), uptimeSeconds = uptime()): boolean {
  if (!Number.isFinite(uptimeSeconds) || uptimeSeconds <= 0 || !Number.isFinite(now) || !Number.isFinite(mtimeMs)) return false;
  return mtimeMs < now - uptimeSeconds * 1000 - BOOT_SKEW_MARGIN_MS;
}

export function pidFileFromEarlierBoot(pidFile: string, now?: number, uptimeSeconds?: number): boolean {
  try {
    return isMtimeFromEarlierBoot(statSync(pidFile).mtimeMs, now, uptimeSeconds);
  } catch { // silent-read-ok: missing or unreadable pid file is not proven from an earlier boot
    return false;
  }
}

export function parseSupervisorPidText(raw: string) {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const pid = /^\d+$/.test(lines[0]) ? Number(lines[0]) : NaN;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const host = lines[2]?.trim();
  return {
    pid,
    recordedStart: /^\d+$/.test(lines[1] ?? '') ? lines[1] : null,
    ...(host ? { host } : {}),
    lockToken: /^kernel-lock-v1:([A-Za-z0-9._-]{8,128})$/.exec(lines[5] ?? '')?.[1] ?? null,
  };
}

export interface SupervisorPidStatus {
  /** Parsed pid from the PID file, or null if missing/corrupt. */
  pid: number | null;
  /** True only for a live process with no evidence of PID reuse. */
  running: boolean;
  /** The hostname the supervisor recorded when it took its lock (line 3); absent on a PID file an older supervisor wrote. */
  host?: string;
}

export interface SupervisorPidClassification extends SupervisorPidStatus {
  state: 'missing' | 'corrupt' | 'dead' | 'stale' | 'live';
  recordedStart: string | null;
  lockToken: string | null;
  mtimeMs: number | null;
  staleReason?: 'kernel_lock_unlocked' | 'start_time_mismatch' | 'earlier_boot' | 'process_started_after_pidfile';
}

export interface ClassifySupervisorPidOpts {
  now?: number;
  uptimeSeconds?: number;
  auditSupervisorStart?: string | null;
  skipKernelLockProbe?: boolean;
  kernelLockProbeTimeoutMs?: number;
  probeLiveness?: (pid: number) => void | string | boolean;
  readStartTime?: typeof processStartTime;
  readStartMs?: typeof processStartMs;
  probeKernelLock?: typeof acquireNativeLockSync;
}

function readSnapshot(pidFile: string) {
  try {
    const fd = openSync(pidFile, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return 'corrupt' as const;
      const parsed = parseSupervisorPidText(readFileSync(fd, 'utf8'));
      return parsed ? { ...parsed, mtimeMs: stat.mtimeMs } : 'corrupt' as const;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' as const : 'corrupt' as const;
  }
}

function probeExistingLock(pidFile: string, opts: ClassifySupervisorPidOpts): 'busy' | 'free' | null {
  try {
    const path = supervisorPidLockPath(pidFile);
    if (!lstatSync(path).isFile()) return null;
    const handle = (opts.probeKernelLock ?? acquireNativeLockSync)(path, {
      timeoutMs: opts.kernelLockProbeTimeoutMs ?? 30, pollMs: 5,
    });
    if (!handle) return 'busy';
    handle.release();
    return 'free';
  } catch { // silent-read-ok: a missing or inaccessible lock leaves only the process identity checks
    return null;
  }
}

export function classifySupervisorPid(pidFile: string, opts: ClassifySupervisorPidOpts = {}): SupervisorPidClassification {
  let snapshot = readSnapshot(pidFile);
  for (let attempt = 0; ; attempt++) {
    if (typeof snapshot === 'string') {
      return { state: snapshot, pid: null, running: false, recordedStart: null, lockToken: null, mtimeMs: null };
    }
    const { pid, recordedStart, lockToken, mtimeMs } = snapshot;
    const identity = snapshot;
    const stale = (staleReason: SupervisorPidClassification['staleReason']): SupervisorPidClassification =>
      ({ ...identity, state: 'stale', running: false, staleReason });
    const live = { ...identity, state: 'live' as const, running: true };
    let gone: boolean;
    try {
      const result = opts.probeLiveness ? opts.probeLiveness(pid) : process.kill(pid, 0);
      gone = result === 'ESRCH' || result === false;
    } catch (error) {
      gone = (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
    if (gone) return { ...identity, state: 'dead', running: false };

    const effectiveStart = recordedStart ?? opts.auditSupervisorStart ?? null;
    const currentStart = effectiveStart === null ? null : (opts.readStartTime ?? processStartTime)(pid);
    if (currentStart !== null && currentStart !== effectiveStart) return stale('start_time_mismatch');

    if (lockToken !== null && !opts.skipKernelLockProbe) {
      const lock = probeExistingLock(pidFile, opts);
      if (lock === 'free') return stale('kernel_lock_unlocked');
      if (lock === 'busy') {
        const latest = readSnapshot(pidFile);
        if (typeof latest !== 'string' && latest.pid === pid && latest.lockToken === lockToken) return live;
        if (attempt === 0) {
          snapshot = latest;
          continue;
        }
      }
    }
    if (isMtimeFromEarlierBoot(mtimeMs, opts.now, opts.uptimeSeconds)) return stale('earlier_boot');
    if (currentStart === null) {
      const startMs = (opts.readStartMs ?? processStartMs)(pid);
      if (startMs !== null && startMs - mtimeMs > PROCESS_START_AFTER_PIDFILE_TOLERANCE_MS) {
        return stale('process_started_after_pidfile');
      }
    }
    return live;
  }
}

export function readSupervisorPid(pidFile: string): SupervisorPidStatus {
  const { pid, running, host } = classifySupervisorPid(pidFile);
  return { pid, running, ...(host ? { host } : {}) };
}

/**
 * W9F item 7: process identity for `jobs supervisor stop`. The PID file body
 * is the supervisor pid, then (Linux) its kernel start time, so a stale PID
 * file whose pid was recycled is told apart from the supervisor, then (PR
 * #6463) the hostname the supervisor puts in its DB lock, so doctor can tell a
 * hostname label change from a second supervisor. Every reader takes the first
 * line; `jobs supervisor stop` reads line 2 (non-numeric = unknown); doctor
 * reads line 3 (missing = an older supervisor). An unknown start time leaves
 * line 2 empty so the hostname stays on line 3. #7245: line 4 is the gbrain
 * version the supervisor runs and line 5 the package root it loaded from
 * (empty in a compiled binary); `readSupervisorBuild` reads them.
 */
export function pidFileContents(pid: number = process.pid, host: string = hostname(), lockToken?: string): string {
  const body = `${pid}\n${processStartTime(pid) ?? ''}\n${host}\n${VERSION}\n${runtimeInstallRoot() ?? ''}\n`;
  return lockToken ? `${body}${KERNEL_LOCK_PREFIX}${lockToken}\n` : body;
}

/** #7245: the build a supervisor recorded in its PID file (lines 4 and 5); null for a file an older supervisor wrote, or none. */
export function readSupervisorBuild(pidFile: string): { version: string; install_root: string | null } | null {
  try {
    const lines = readFileSync(pidFile, 'utf8').split('\n');
    const version = lines[3]?.trim();
    if (!version || !/^\d+(?:\.\d+){2,3}$/.test(version)) return null;
    return { version, install_root: lines[4]?.trim() || null };
  } catch {
    return null;
  }
}

/** `{ [key]: <kernel start time of pid> }` for an audit row, or nothing when it is unknowable. */
export function processStartStamp(key: string, pid: number): Record<string, string> {
  const start = processStartTime(pid);
  return start ? { [key]: start } : {};
}

export interface SupervisorPidLockLease {
  pidFile: string;
  handle: NativeLockSyncHandle | null;
  token: string | null;
}

export type SupervisorPidLockResult =
  | { status: 'acquired'; lease: SupervisorPidLockLease }
  | { status: 'held'; pid: number | null }
  | { status: 'unwritable'; phase: 'mkdir' | 'write'; error: unknown };

const IN_FLIGHT_EMPTY_PID_GRACE_MS = 1_000;

function openPidFileExclusive(pidFile: string): number | null {
  try {
    return openSync(pidFile, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
}

function tryLinkExclusivePidFile(tmpFile: string, pidFile: string): 'linked' | 'exists' | 'unsupported' {
  try {
    linkSync(tmpFile, pidFile);
    return 'linked';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return 'exists';
    if (code === 'ENOTSUP' || code === 'EPERM' || code === 'EXDEV') return 'unsupported';
    throw error;
  }
}

function unlinkPidFileIfPresent(pidFile: string): void {
  try {
    unlinkSync(pidFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function cleanStaleFallbackPidFile(pidFile: string, guardFreshEmpty: boolean): { status: 'cleared' } | { status: 'held'; pid: number | null } {
  const before = lstatSync(pidFile, { throwIfNoEntry: false });
  if (!before) return { status: 'cleared' };
  if (!before.isFile()) throw new Error('PID path is not a regular file');
  if (guardFreshEmpty && before.size === 0 && Date.now() - before.mtimeMs < IN_FLIGHT_EMPTY_PID_GRACE_MS) {
    return { status: 'held', pid: null };
  }
  const existing = classifySupervisorPid(pidFile, { skipKernelLockProbe: true });
  if (existing.running) return { status: 'held', pid: existing.pid };
  const current = lstatSync(pidFile, { throwIfNoEntry: false });
  if (current) {
    if (before.dev !== current.dev || before.ino !== current.ino) return { status: 'held', pid: null };
    unlinkPidFileIfPresent(pidFile);
  }
  return { status: 'cleared' };
}

function tryOpenExclusivePidFile(pidFile: string, body: string): SupervisorPidLockResult {
  let fd = openPidFileExclusive(pidFile);
  if (fd === null) {
    const cleared = cleanStaleFallbackPidFile(pidFile, true);
    if (cleared.status === 'held') return cleared;
    fd = openPidFileExclusive(pidFile);
    if (fd === null) return { status: 'held', pid: null };
  }
  try {
    writeFileSync(fd, body);
  } finally {
    closeSync(fd);
  }
  return { status: 'acquired', lease: { pidFile, handle: null, token: null } };
}

function tryAtomicCreatePidFile(pidFile: string): SupervisorPidLockResult {
  const body = pidFileContents();
  const tmp = `${pidFile}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, body, { flag: 'wx', mode: 0o644 });
  try {
    const first = tryLinkExclusivePidFile(tmp, pidFile);
    if (first === 'linked') return { status: 'acquired', lease: { pidFile, handle: null, token: null } };
    if (first === 'unsupported') return tryOpenExclusivePidFile(pidFile, body);
    const cleared = cleanStaleFallbackPidFile(pidFile, false);
    if (cleared.status === 'held') return cleared;
    const second = tryLinkExclusivePidFile(tmp, pidFile);
    if (second === 'linked') return { status: 'acquired', lease: { pidFile, handle: null, token: null } };
    if (second === 'unsupported') return tryOpenExclusivePidFile(pidFile, body);
    return { status: 'held', pid: null };
  } finally {
    try { unlinkSync(tmp); } catch { /* temporary file already cleaned up */ }
  }
}

export function acquireSupervisorPidLock(pidFile: string): SupervisorPidLockResult {
  try {
    mkdirSync(dirname(pidFile), { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
      return { status: 'unwritable', phase: 'mkdir', error };
    }
  }

  try {
    const file = lstatSync(pidFile, { throwIfNoEntry: false });
    if (file && !file.isFile()) throw new Error('PID path is not a regular file');
    const lockPath = supervisorPidLockPath(pidFile);
    const lockExistedBefore = existsSync(lockPath);
    if (file && !lockExistedBefore) {
      const existing = classifySupervisorPid(pidFile, { skipKernelLockProbe: true });
      if (existing.running) return { status: 'held', pid: existing.pid };
    }
    let handle: NativeLockSyncHandle | null;
    try {
      handle = acquireNativeLockSync(lockPath, { timeoutMs: 250, pollMs: 10 });
    } catch {
      return tryAtomicCreatePidFile(pidFile);
    }
    if (!handle) return { status: 'held', pid: classifySupervisorPid(pidFile, { skipKernelLockProbe: true }).pid };

    let acquired = false;
    try {
      const existing = classifySupervisorPid(pidFile, { skipKernelLockProbe: true });
      if (existing.running && !(existing.lockToken && lockExistedBefore)) {
        return { status: 'held', pid: existing.pid };
      }

      const token = randomUUID();
      const tmp = `${pidFile}.${process.pid}.${token}.tmp`;
      try {
        writeFileSync(tmp, pidFileContents(process.pid, hostname(), token), { flag: 'wx', mode: 0o644 });
        if (existing.state === 'missing') {
          try {
            linkSync(tmp, pidFile);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === 'EEXIST') return { status: 'held', pid: null };
            if (code !== 'ENOTSUP' && code !== 'EPERM' && code !== 'EXDEV') throw error;
            renameSync(tmp, pidFile);
          }
        } else {
          renameSync(tmp, pidFile);
        }
      } finally {
        try { unlinkSync(tmp); } catch { /* rename already consumed the temporary file */ }
      }
      acquired = true;
      return { status: 'acquired', lease: { pidFile, handle, token } };
    } finally {
      if (!acquired) handle.release();
    }
  } catch (error) {
    return { status: 'unwritable', phase: 'write', error };
  }
}

export function releaseSupervisorPidLock(lease: SupervisorPidLockLease): void {
  try {
    const lines = readFileSync(lease.pidFile, 'utf8').split('\n');
    if (lines[0]?.trim() === String(process.pid) && (lease.token === null || lines[5]?.trim() === KERNEL_LOCK_PREFIX + lease.token)) {
      unlinkSync(lease.pidFile);
    }
  } catch { /* silent-read-ok: best-effort exit cleanup cannot assume an unreadable file is ours */ }
  try { lease.handle?.release(); } catch { /* process exit also releases the handle */ }
}
