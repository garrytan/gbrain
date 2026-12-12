/**
 * Unit tests for the shared supervisor PID-file reader (issue #1815, Q4).
 * One regression point now backs `jobs supervisor status`, `jobs stats`, and
 * `gbrain doctor`.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { tmpdir, uptime } from 'os';
import {
  canonicalSupervisorPidPath, classifySupervisorPid, isMtimeFromEarlierBoot, parseSupervisorPidText,
  pidFileContents, pidFileFromEarlierBoot, readSupervisorPid, supervisorPidLockPath,
} from '../src/core/minions/supervisor-pid.ts';
import { acquireNativeLockSync } from '../src/core/persistence/native-lock.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-suppid-')); });
afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

describe('supervisor PID identity', () => {
  test('an earlier boot requires reliable uptime and more than five seconds of skew', () => {
    expect(isMtimeFromEarlierBoot(84_999, 100_000, 10)).toBe(true);
    expect(isMtimeFromEarlierBoot(85_000, 100_000, 10)).toBe(false);
    expect(isMtimeFromEarlierBoot(91_000, 100_000, 10)).toBe(false);
    for (const invalid of [0, -1, NaN, Infinity]) expect(isMtimeFromEarlierBoot(1, 100_000, invalid)).toBe(false);
    expect(isMtimeFromEarlierBoot(1, Infinity, 10)).toBe(false);
    expect(isMtimeFromEarlierBoot(-Infinity, 100_000, 10)).toBe(false);
    const file = join(dir, 'sup.pid');
    expect(pidFileFromEarlierBoot(file, 100_000, 10)).toBe(false);
    writeFileSync(file, `${process.pid}`);
    const mtime = statSync(file).mtimeMs;
    expect(pidFileFromEarlierBoot(file, mtime + 16_000, 10)).toBe(true);
    expect(pidFileFromEarlierBoot(file, mtime + 11_000, 10)).toBe(false);
    expect(pidFileFromEarlierBoot(file, mtime + 16_000, 0)).toBe(false);
  });

  test('relative paths resolve the existing ancestor without creating missing directories', () => {
    const relativePath = relative(process.cwd(), join(dir, 'missing', 'sup.pid'));
    const absolute = join(realpathSync(dir), 'missing', 'sup.pid');
    expect(canonicalSupervisorPidPath(relativePath)).toBe(absolute);
    expect(supervisorPidLockPath(relativePath)).toBe(`${absolute}.lock`);
    expect(existsSync(join(dir, 'missing'))).toBe(false);
  });

  test('rejects malformed PIDs and preserves empty lines before a strict lock marker', () => {
    for (const invalid of ['123junk', ' 123', '-1', '0', '1.2', '9007199254740992', '\n123']) {
      expect(parseSupervisorPidText(invalid)).toBeNull();
    }
    expect(parseSupervisorPidText('12\r\n34\r\n host-a \r\n1.2.3\r\n\r\nkernel-lock-v1:token-001\r\n'))
      .toEqual({ pid: 12, recordedStart: '34', host: 'host-a', lockToken: 'token-001' });
    expect(parseSupervisorPidText('12\n\n\n\n\nkernel-lock-v1:short\n')?.lockToken).toBeNull();
    expect(pidFileContents(process.pid, 'host-a', 'token-001')).toBe(`${pidFileContents(process.pid, 'host-a')}kernel-lock-v1:token-001\n`);
    expect(classifySupervisorPid(dir).state).toBe('corrupt');
  });

  test('a live PID from a previous boot is stale even without Linux ticks', () => {
    const file = join(dir, 'sup.pid');
    writeFileSync(file, `${process.pid}\n\nhost-a\n`);
    const old = new Date(Date.now() - (uptime() + 60) * 1000);
    utimesSync(file, old, old);
    expect(classifySupervisorPid(file)).toMatchObject({ state: 'stale', staleReason: 'earlier_boot' });
    expect(readSupervisorPid(file)).toEqual({ running: false, pid: process.pid, host: 'host-a' });
  });

  test('kernel ticks take priority over lock and elapsed time, with audit fallback', () => {
    const file = join(dir, 'sup.pid');
    writeFileSync(file, `${process.pid}\n101\n`);
    expect(classifySupervisorPid(file, { readStartTime: () => '102' }).staleReason).toBe('start_time_mismatch');
    expect(classifySupervisorPid(file, { readStartTime: () => '101', readStartMs: () => Infinity }).running).toBe(true);
    writeFileSync(file, `${process.pid}\n`);
    expect(classifySupervisorPid(file, { auditSupervisorStart: '101', readStartTime: () => '102' }).staleReason).toBe('start_time_mismatch');
    const mtime = statSync(file).mtimeMs;
    expect(classifySupervisorPid(file, { readStartMs: () => mtime + 60_000 }).running).toBe(true);
    expect(classifySupervisorPid(file, { readStartMs: () => mtime + 60_001 }).staleReason).toBe('process_started_after_pidfile');
  });

  test('EPERM counts as live; ESRCH short-circuits all identity probes', () => {
    const file = join(dir, 'sup.pid');
    writeFileSync(file, pidFileContents(process.pid, 'host-a', 'token-001'));
    const denied = () => { throw Object.assign(new Error(), { code: 'EPERM' }); };
    expect(classifySupervisorPid(file, { probeLiveness: denied }).state).toBe('live');
    expect(existsSync(`${file}.lock`)).toBe(false);
    writeFileSync(`${file}.lock`, '');
    expect(classifySupervisorPid(file, { probeKernelLock: denied }).running).toBe(true);
    let calls = 0;
    const unexpected = () => { calls++; return null; };
    const dead = classifySupervisorPid(file, {
      probeLiveness: () => { throw Object.assign(new Error(), { code: 'ESRCH' }); },
      readStartTime: unexpected, readStartMs: unexpected, probeKernelLock: unexpected,
    });
    expect(dead.state).toBe('dead');
    expect(calls).toBe(0);
  });

  test('a held kernel lock overrides clock skew, an unlocked marker disproves ownership', () => {
    const file = join(dir, 'sup.pid');
    writeFileSync(file, `${process.pid}\n\nhost-a\n1.2.3\n\nkernel-lock-v1:token-001\n`);
    const old = new Date(Date.now() - (uptime() + 60) * 1000);
    utimesSync(file, old, old);
    const handle = acquireNativeLockSync(supervisorPidLockPath(file));
    expect(handle).not.toBeNull();
    try {
      expect(readSupervisorPid(file)).toEqual({ pid: process.pid, running: true, host: 'host-a' });
      expect(classifySupervisorPid(file, { skipKernelLockProbe: true }).staleReason).toBe('earlier_boot');
    } finally {
      handle?.release();
    }
    expect(classifySupervisorPid(file).staleReason).toBe('kernel_lock_unlocked');
    expect(readSupervisorPid(file).running).toBe(false);
  });

  test('a busy lock does not authenticate a PID file replaced during the probe', () => {
    const file = join(dir, 'sup.pid');
    writeFileSync(file, pidFileContents(process.pid, 'host-a', 'token-001'));
    writeFileSync(`${file}.lock`, '');
    let calls = 0;
    const owner = classifySupervisorPid(file, { probeKernelLock: () => {
      if (++calls === 1) writeFileSync(file, pidFileContents(process.pid, 'host-b', 'token-002'));
      return null;
    } });
    expect(calls).toBe(2);
    expect(owner).toMatchObject({ state: 'live', lockToken: 'token-002', host: 'host-b' });
  });
});

describe('readSupervisorPid', () => {
  test('present + alive → running', () => {
    const f = join(dir, 'sup.pid');
    writeFileSync(f, `${process.pid}\n`);
    const r = readSupervisorPid(f);
    expect(r.pid).toBe(process.pid);
    expect(r.running).toBe(true);
  });

  test('present + dead → pid set, not running', () => {
    const f = join(dir, 'sup.pid');
    writeFileSync(f, '2147483600\n');
    const r = readSupervisorPid(f);
    expect(r.pid).toBe(2147483600);
    expect(r.running).toBe(false);
  });

  test('missing file → null, not running', () => {
    const r = readSupervisorPid(join(dir, 'nope.pid'));
    expect(r.pid).toBeNull();
    expect(r.running).toBe(false);
  });

  test('corrupt content → null, not running', () => {
    const f = join(dir, 'sup.pid');
    writeFileSync(f, 'not-a-pid\n');
    const r = readSupervisorPid(f);
    expect(r.pid).toBeNull();
    expect(r.running).toBe(false);
  });
});
