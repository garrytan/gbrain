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
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { hostname, uptime } from 'os';
import { dirname } from 'path';
import { processStartTime } from '../pglite-lock.ts';
import { acquireNativeLockSync, type NativeLockSyncHandle } from '../persistence/native-lock.ts';
import { canonicalFilesystemPath } from '../persistence/root-registry.ts';
import { VERSION } from '../../version.ts';
import { runtimeInstallRoot } from '../runtime-build.ts';
import { processStartMs } from './worker-registry.ts';

export const KERNEL_LOCK_PREFIX = 'kernel-lock-v1:';
const KERNEL_LOCK_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;
export const BOOT_SKEW_MARGIN_MS = 5_000;
export const PROCESS_START_AFTER_PIDFILE_TOLERANCE_MS = 60_000;

export function canonicalSupervisorPidPath(pidFile: string): string {
  return canonicalFilesystemPath(pidFile);
}

export function supervisorPidLockPath(pidFile: string, lockToken?: string): string {
  const base = canonicalSupervisorPidPath(pidFile);
  if (lockToken !== undefined) {
    if (!KERNEL_LOCK_TOKEN_RE.test(lockToken)) throw new Error('Invalid supervisor lock token');
    return `${base}.${lockToken}.lock`;
  }
  return `${base}.lock`;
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
    lockToken: /^kernel-lock-v1:([A-Za-z0-9_-]{8,128})$/.exec(lines[5] ?? '')?.[1] ?? null,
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

function probeExistingLock(pidFile: string, lockToken: string, opts: ClassifySupervisorPidOpts): 'busy' | 'free' | null {
  try {
    const path = supervisorPidLockPath(pidFile, lockToken);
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
      const lock = probeExistingLock(pidFile, lockToken, opts);
      if (lock === 'free') return stale('kernel_lock_unlocked');
      if (lock === 'busy') {
        const latest = readSnapshot(pidFile);
        if (typeof latest !== 'string' && latest.pid === pid && latest.lockToken === lockToken) return live;
        if (attempt === 0) {
          snapshot = latest;
          continue;
        }
      }
      if (lock === null && attempt === 0) {
        const latest = readSnapshot(pidFile);
        if (typeof latest === 'string' || latest.pid !== pid || latest.lockToken !== lockToken) {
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
  ownerHandle?: NativeLockSyncHandle | null;
  ownerLockPath?: string | null;
  token: string | null;
  pid?: number;
}

export type SupervisorPidLockResult =
  | { status: 'acquired'; lease: SupervisorPidLockLease }
  | { status: 'held'; pid: number | null }
  | { status: 'unwritable'; phase: 'mkdir' | 'write'; error: unknown };

interface PidLockOps {
  acquireNativeLock: (lockPath: string) => NativeLockSyncHandle | null;
  link: (existingPath: string, newPath: string) => void;
  openExclusive: (path: string, mode?: number) => number;
  writeFd: (fd: number, body: string) => void;
  closeFd: (fd: number) => void;
  rename: (oldPath: string, newPath: string) => void;
  unlink: (path: string) => void;
  makeToken: () => string;
  now: () => number;
  pid: number;
  host: string;
}

export interface AcquireSupervisorPidLockOptions {
  _ops?: Partial<PidLockOps>;
}

const IN_FLIGHT_EMPTY_PID_GRACE_MS = 1_000;

function resolvePidLockOps(overrides?: Partial<PidLockOps>): PidLockOps {
  return {
    acquireNativeLock: overrides?.acquireNativeLock ?? ((lockPath) => acquireNativeLockSync(lockPath, { timeoutMs: 250, pollMs: 10 })),
    link: overrides?.link ?? linkSync,
    openExclusive: overrides?.openExclusive ?? ((path, mode) => (mode === undefined ? openSync(path, 'wx') : openSync(path, 'wx', mode))),
    writeFd: overrides?.writeFd ?? ((fd, body) => { writeFileSync(fd, body); }),
    closeFd: overrides?.closeFd ?? closeSync,
    rename: overrides?.rename ?? renameSync,
    unlink: overrides?.unlink ?? unlinkSync,
    makeToken: overrides?.makeToken ?? randomUUID,
    now: overrides?.now ?? Date.now,
    pid: overrides?.pid ?? process.pid,
    host: overrides?.host ?? hostname(),
  };
}

function openPidFileExclusive(pidFile: string, ops: PidLockOps): number | null {
  try {
    return ops.openExclusive(pidFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
}

function tryLinkExclusivePidFile(tmpFile: string, pidFile: string, ops: PidLockOps): 'linked' | 'exists' | 'unsupported' {
  try {
    ops.link(tmpFile, pidFile);
    return 'linked';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return 'exists';
    if (code === 'ENOTSUP' || code === 'EPERM' || code === 'EXDEV') return 'unsupported';
    throw error;
  }
}

function unlinkPidFileIfPresent(pidFile: string, unlink: (path: string) => void = unlinkSync): void {
  try {
    unlink(pidFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function unlinkOwnedPath(
  path: string,
  ident: { dev: number; ino: number } | null,
  unlink: (path: string) => void = unlinkSync,
): void {
  if (!ident) return;
  try {
    const current = lstatSync(path, { throwIfNoEntry: false });
    if (!current || !current.isFile() || current.dev !== ident.dev || current.ino !== ident.ino) return;
    unlink(path);
  } catch { /* silent-read-ok: best-effort cleanup only removes a verified owned file */ }
}

function createOwnedTempPidFile(tmp: string, body: string, ops: PidLockOps): { dev: number; ino: number } {
  const fd = ops.openExclusive(tmp, 0o644);
  let ident: { dev: number; ino: number } | null = null;
  let wrote = false;
  try {
    const stat = fstatSync(fd);
    ident = { dev: stat.dev, ino: stat.ino };
    ops.writeFd(fd, body);
    wrote = true;
    return ident;
  } finally {
    try { ops.closeFd(fd); } catch { /* best-effort fd close */ }
    if (!wrote) unlinkOwnedPath(tmp, ident, ops.unlink);
  }
}

function cleanStaleFallbackPidFile(pidFile: string, ops: PidLockOps): { status: 'cleared' } | { status: 'held'; pid: number | null } {
  const before = lstatSync(pidFile, { throwIfNoEntry: false });
  if (!before) return { status: 'cleared' };
  if (!before.isFile()) throw new Error('PID path is not a regular file');
  if (before.size === 0 && ops.now() - before.mtimeMs < IN_FLIGHT_EMPTY_PID_GRACE_MS) {
    return { status: 'held', pid: null };
  }
  const existing = classifySupervisorPid(pidFile, { skipKernelLockProbe: true, now: ops.now() });
  if (existing.running) return { status: 'held', pid: existing.pid };
  const current = lstatSync(pidFile, { throwIfNoEntry: false });
  if (current) {
    if (before.dev !== current.dev || before.ino !== current.ino) return { status: 'held', pid: null };
    unlinkPidFileIfPresent(pidFile, ops.unlink);
  }
  return { status: 'cleared' };
}

function tryOpenExclusivePidFile(pidFile: string, body: string, ops: PidLockOps): SupervisorPidLockResult {
  let fd = openPidFileExclusive(pidFile, ops);
  if (fd === null) {
    const cleared = cleanStaleFallbackPidFile(pidFile, ops);
    if (cleared.status === 'held') return cleared;
    fd = openPidFileExclusive(pidFile, ops);
    if (fd === null) return { status: 'held', pid: null };
  }
  let ident: { dev: number; ino: number } | null = null;
  let wrote = false;
  try {
    const stat = fstatSync(fd);
    ident = { dev: stat.dev, ino: stat.ino };
    ops.writeFd(fd, body);
    wrote = true;
  } finally {
    try { ops.closeFd(fd); } catch { /* best-effort fd close */ }
    if (!wrote) unlinkOwnedPath(pidFile, ident, ops.unlink);
  }
  return { status: 'acquired', lease: { pidFile, handle: null, token: null, pid: ops.pid } };
}

function tryAtomicCreatePidFile(pidFile: string, ops: PidLockOps): SupervisorPidLockResult {
  const body = pidFileContents(ops.pid, ops.host);
  const tmp = `${pidFile}.${ops.pid}.${ops.makeToken()}.tmp`;
  const tmpIdent = createOwnedTempPidFile(tmp, body, ops);
  try {
    const first = tryLinkExclusivePidFile(tmp, pidFile, ops);
    if (first === 'linked') return { status: 'acquired', lease: { pidFile, handle: null, token: null, pid: ops.pid } };
    if (first === 'unsupported') return tryOpenExclusivePidFile(pidFile, body, ops);
    const cleared = cleanStaleFallbackPidFile(pidFile, ops);
    if (cleared.status === 'held') return cleared;
    const second = tryLinkExclusivePidFile(tmp, pidFile, ops);
    if (second === 'linked') return { status: 'acquired', lease: { pidFile, handle: null, token: null, pid: ops.pid } };
    if (second === 'unsupported') return tryOpenExclusivePidFile(pidFile, body, ops);
    return { status: 'held', pid: null };
  } finally {
    unlinkOwnedPath(tmp, tmpIdent, ops.unlink);
  }
}

export function acquireSupervisorPidLock(pidFile: string, opts?: AcquireSupervisorPidLockOptions): SupervisorPidLockResult {
  const ops = resolvePidLockOps(opts?._ops);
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
      const existing = classifySupervisorPid(pidFile, { now: ops.now() });
      if (existing.running) return { status: 'held', pid: existing.pid };
    }
    let handle: NativeLockSyncHandle | null;
    try {
      handle = ops.acquireNativeLock(lockPath);
    } catch {
      return tryAtomicCreatePidFile(pidFile, ops);
    }
    if (!handle) return { status: 'held', pid: classifySupervisorPid(pidFile, { skipKernelLockProbe: true, now: ops.now() }).pid };

    let acquired = false;
    let ownerHandle: NativeLockSyncHandle | null = null;
    let ownerLockPath: string | null = null;
    try {
      const existingSnap = readSnapshot(pidFile);
      const existingToken = typeof existingSnap !== 'string' ? existingSnap.lockToken : null;
      let existingState: SupervisorPidClassification['state'] = typeof existingSnap === 'string' ? existingSnap : 'live';
      if (typeof existingSnap !== 'string' && existingToken !== null && lockExistedBefore) {
        if (probeExistingLock(pidFile, existingToken, {}) === 'busy') {
          return { status: 'held', pid: existingSnap.pid };
        }
        existingState = 'stale';
      } else {
        const existing = classifySupervisorPid(pidFile, { skipKernelLockProbe: existingToken === null, now: ops.now() });
        existingState = existing.state;
        if (existing.running) {
          return { status: 'held', pid: existing.pid };
        }
      }

      const token = ops.makeToken();
      ownerLockPath = supervisorPidLockPath(pidFile, token);
      ownerHandle = ops.acquireNativeLock(ownerLockPath);
      if (!ownerHandle) return { status: 'held', pid: null };

      const tmp = `${pidFile}.${ops.pid}.${token}.tmp`;
      const body = pidFileContents(ops.pid, ops.host, token);
      const tmpIdent = createOwnedTempPidFile(tmp, body, ops);
      try {
        if (existingState === 'missing') {
          const linked = tryLinkExclusivePidFile(tmp, pidFile, ops);
          if (linked === 'exists') return { status: 'held', pid: null };
          if (linked === 'unsupported') ops.rename(tmp, pidFile);
        } else {
          ops.rename(tmp, pidFile);
        }
      } finally {
        unlinkOwnedPath(tmp, tmpIdent, ops.unlink);
      }
      if (existingToken && existingToken !== token) {
        try { unlinkPidFileIfPresent(supervisorPidLockPath(pidFile, existingToken), ops.unlink); } catch { /* best-effort cleanup of replaced token lock */ }
      }
      acquired = true;
      return { status: 'acquired', lease: { pidFile, handle, ownerHandle, ownerLockPath, token, pid: ops.pid } };
    } finally {
      if (!acquired) {
        if (ownerHandle) {
          try { ownerHandle.release(); } catch { /* best-effort release */ }
          if (ownerLockPath) try { unlinkPidFileIfPresent(ownerLockPath, ops.unlink); } catch { /* best-effort owner lock cleanup */ }
        }
        handle.release();
      }
    }
  } catch (error) {
    return { status: 'unwritable', phase: 'write', error };
  }
}

export function releaseSupervisorPidLock(lease: SupervisorPidLockLease): void {
  const ownerPid = String(lease.pid ?? process.pid);
  try {
    const lines = readFileSync(lease.pidFile, 'utf8').split('\n');
    if (lines[0]?.trim() === ownerPid && (lease.token === null || lines[5]?.trim() === KERNEL_LOCK_PREFIX + lease.token)) {
      unlinkSync(lease.pidFile);
    }
  } catch { /* silent-read-ok: best-effort exit cleanup cannot assume an unreadable file is ours */ }
  try { lease.ownerHandle?.release(); } catch { /* process exit also releases the handle */ }
  if (lease.ownerLockPath) {
    try { unlinkPidFileIfPresent(lease.ownerLockPath); } catch { /* best-effort owner lock cleanup */ }
  }
  try { lease.handle?.release(); } catch { /* process exit also releases the handle */ }
}
