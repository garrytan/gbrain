/**
 * Shared supervisor PID-file read + liveness check (issue #1815, Q4).
 *
 * The `existsSync → readFileSync → parseInt → process.kill(pid,0)` block was
 * copy-pasted across `gbrain jobs supervisor status` and `gbrain doctor`; the
 * #1815 niceness work would have added a third copy in `gbrain jobs stats`.
 * Extracted here so all three share one regression point.
 */

import { existsSync, readFileSync, statSync } from 'fs';
import { hostname, uptime } from 'os';
import { processStartTime } from '../pglite-lock.ts';
import { VERSION } from '../../version.ts';
import { runtimeInstallRoot } from '../runtime-build.ts';

export interface SupervisorPidStatus {
  /** Parsed pid from the PID file, or null if missing/corrupt. */
  pid: number | null;
  /** True when `pid` is set AND the process is alive (signalable / EPERM). */
  running: boolean;
  /** The hostname the supervisor recorded when it took its lock (line 3); absent on a PID file an older supervisor wrote. */
  host?: string;
}

/**
 * Read a supervisor PID file and report liveness. Best-effort: unreadable or
 * corrupt files yield `{ pid: null, running: false }`. EPERM from the liveness
 * probe counts as running (the process exists, we just can't signal it).
 */
export function readSupervisorPid(pidFile: string): SupervisorPidStatus {
  if (!existsSync(pidFile)) return { pid: null, running: false };
  try {
    const lines = readFileSync(pidFile, 'utf8').trim().split('\n');
    const parsed = parseInt(lines[0], 10);
    if (Number.isNaN(parsed) || parsed <= 0) return { pid: null, running: false };
    const host = lines[2]?.trim();
    const recorded = host ? { host } : {};
    if (pidFileFromEarlierBoot(pidFile)) return { pid: parsed, running: false, ...recorded };
    try {
      process.kill(parsed, 0);
      return { pid: parsed, running: true, ...recorded };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      // EPERM: process exists but not signalable by us → still running.
      return { pid: parsed, running: code === 'EPERM', ...recorded };
    }
  } catch {
    return { pid: null, running: false };
  }
}

/**
 * A PID file last written before this boot names no live supervisor. A reboot kills the supervisor before its exit
 * listener removes the file (the worker drain alone takes up to 35 s), and after boot the pid is free for any
 * process. Where the start time is unknown (every platform but Linux) that stranger otherwise reads as a live
 * supervisor: each restart exits "already running" and `jobs supervisor stop` signals it. If a clock step
 * misdates the file, the DB singleton lock still refuses a second supervisor.
 */
export function pidFileFromEarlierBoot(pidFile: string, now: number = Date.now(), uptimeSeconds: number = uptime()): boolean {
  try {
    return statSync(pidFile).mtimeMs < now - uptimeSeconds * 1000;
  } catch {
    return false;
  }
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
export function pidFileContents(pid: number = process.pid, host: string = hostname()): string {
  return `${pid}\n${processStartTime(pid) ?? ''}\n${host}\n${VERSION}\n${runtimeInstallRoot() ?? ''}\n`;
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
