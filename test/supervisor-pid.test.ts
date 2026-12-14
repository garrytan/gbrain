/**
 * Unit tests for the shared supervisor PID-file reader (issue #1815, Q4).
 * One regression point now backs `jobs supervisor status`, `jobs stats`, and
 * `gbrain doctor`.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { tmpdir, uptime } from 'os';
import {
  acquireSupervisorPidLock, canonicalSupervisorPidPath, classifySupervisorPid, isMtimeFromEarlierBoot,
  parseSupervisorPidText, pidFileContents, pidFileFromEarlierBoot, readSupervisorPid, releaseSupervisorPidLock,
  supervisorPidLockPath,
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
    expect(existsSync(supervisorPidLockPath(file, 'token-001'))).toBe(false);
    writeFileSync(supervisorPidLockPath(file, 'token-001'), '');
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
    const handle = acquireNativeLockSync(supervisorPidLockPath(file, 'token-001'));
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
    writeFileSync(supervisorPidLockPath(file, 'token-001'), '');
    writeFileSync(supervisorPidLockPath(file, 'token-002'), '');
    let calls = 0;
    const owner = classifySupervisorPid(file, { probeKernelLock: () => {
      if (++calls === 1) writeFileSync(file, pidFileContents(process.pid, 'host-b', 'token-002'));
      return null;
    } });
    expect(calls).toBe(2);
    expect(owner).toMatchObject({ state: 'live', lockToken: 'token-002', host: 'host-b' });
  });

  test('a restarting supervisor holding the sibling restart lock never authenticates the stale PID it is replacing', () => {
    const file = join(dir, 'sup.pid');
    const staleToken = 'stale-token-001';
    const nextToken = 'fresh-token-002';
    writeFileSync(file, `${process.pid}\n\nhost-old\n1.2.3\n\nkernel-lock-v1:${staleToken}\n`);
    writeFileSync(supervisorPidLockPath(file), '');
    writeFileSync(supervisorPidLockPath(file, staleToken), '');

    const observedDuringTakeover: Array<{ state: string; running: boolean; staleReason?: string }> = [];
    const acquired = acquireSupervisorPidLock(file, {
      _ops: {
        makeToken: () => nextToken,
        pid: process.pid,
        host: 'host-new',
        writeFd: (fd, body) => {
          // Pause AFTER acquiring both the sibling restart lock and the new per-token lock,
          // BEFORE renaming the replacement PID file into place.
          for (let i = 0; i < 2; i++) {
            const c = classifySupervisorPid(file);
            observedDuringTakeover.push({ state: c.state, running: c.running, staleReason: c.staleReason });
          }
          writeFileSync(fd, body);
        },
      },
    });

    expect(acquired.status).toBe('acquired');
    expect(observedDuringTakeover).toEqual([
      { state: 'stale', running: false, staleReason: 'kernel_lock_unlocked' },
      { state: 'stale', running: false, staleReason: 'kernel_lock_unlocked' },
    ]);
    // Replaced stale owner lock is cleaned up and the new published PID/token is authenticated live.
    expect(existsSync(supervisorPidLockPath(file, staleToken))).toBe(false);
    expect(existsSync(supervisorPidLockPath(file, nextToken))).toBe(true);
    expect(classifySupervisorPid(file)).toMatchObject({ state: 'live', running: true, lockToken: nextToken, host: 'host-new' });

    if (acquired.status === 'acquired') releaseSupervisorPidLock(acquired.lease);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(supervisorPidLockPath(file, nextToken))).toBe(false);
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

describe('acquireSupervisorPidLock fallback interleaving and owned temp cleanup', () => {
  const noFlock = () => { throw Object.assign(new Error('no flock'), { code: 'ENOTSUP' }); };

  for (const linkMode of ['eexist-before-enotsup', 'enotsup-always'] as const) {
    test(`no-flock/no-link empty destination race (${linkMode}) elects one owner and retains its PID after loser cleanup`, () => {
      const file = join(dir, 'sup.pid');
      const link = (_src: string, dst: string) => {
        if (linkMode === 'eexist-before-enotsup' && existsSync(dst)) {
          throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        }
        throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' });
      };

      const contenderResults: Array<ReturnType<typeof acquireSupervisorPidLock>> = [];
      let starter1WriteCalls = 0;
      const starter1Result = acquireSupervisorPidLock(file, {
        _ops: {
          acquireNativeLock: noFlock,
          link,
          pid: process.pid,
          host: 'starter-1',
          writeFd: (fd, body) => {
            starter1WriteCalls++;
            // Pause right after Starter 1 created the 0-byte destination PID file (2nd writeFd call; 1st was temp file).
            if (starter1WriteCalls === 2) {
              expect(statSync(file).size).toBe(0);
              contenderResults.push(acquireSupervisorPidLock(file, {
                _ops: {
                  acquireNativeLock: noFlock,
                  link,
                  pid: process.pid + 1,
                  host: 'starter-2',
                },
              }));
            }
            writeFileSync(fd, body);
          },
        },
      });

      expect(starter1Result.status).toBe('acquired');
      expect(contenderResults).toEqual([{ status: 'held', pid: null }]);
      // Even if a losing contender attempts exit cleanup with its own PID, Starter 1's PID file stays intact.
      releaseSupervisorPidLock({ pidFile: file, handle: null, token: null, pid: process.pid + 1 });
      expect(existsSync(file)).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe(pidFileContents(process.pid, 'starter-1'));
      expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

      if (starter1Result.status === 'acquired') releaseSupervisorPidLock(starter1Result.lease);
      expect(existsSync(file)).toBe(false);
    });
  }

  test('normal stale recovery clears an old 0-byte PID file and a pre-boot recycled PID in no-flock/no-link fallback', () => {
    const file = join(dir, 'sup.pid');
    const link = (_src: string, dst: string) => {
      if (existsSync(dst)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' });
    };

    // Abandoned 0-byte PID file older than the 1 s in-flight grace recovers cleanly.
    writeFileSync(file, '');
    const staleEmpty = new Date(Date.now() - 5_000);
    utimesSync(file, staleEmpty, staleEmpty);
    const r1 = acquireSupervisorPidLock(file, { _ops: { acquireNativeLock: noFlock, link } });
    expect(r1.status).toBe('acquired');
    expect(readFileSync(file, 'utf8')).toBe(pidFileContents());
    if (r1.status === 'acquired') releaseSupervisorPidLock(r1.lease);

    // Pre-boot PID file pointing to a live PID recovers cleanly in double-fallback mode.
    writeFileSync(file, `${process.pid}\n\nhost-old\n`);
    const beforeBoot = new Date(Date.now() - (uptime() + 60) * 1000);
    utimesSync(file, beforeBoot, beforeBoot);
    const r2 = acquireSupervisorPidLock(file, { _ops: { acquireNativeLock: noFlock, link } });
    expect(r2.status).toBe('acquired');
    expect(readFileSync(file, 'utf8')).toBe(pidFileContents());
    if (r2.status === 'acquired') releaseSupervisorPidLock(r2.lease);
  });

  test('failed exclusive temp-file creation never unlinks another owner file, while write failure cleans owned temp', () => {
    const file = join(dir, 'sup.pid');
    const fixedToken = 'fixed-token-001';
    const collidedTmp = `${file}.${process.pid}.${fixedToken}.tmp`;

    // 1. Pre-existing file at temp path on BOTH fallback and kernel-lock paths must survive EEXIST untouched.
    writeFileSync(collidedTmp, 'belongs-to-another-owner');
    const fallbackCollision = acquireSupervisorPidLock(file, {
      _ops: { acquireNativeLock: noFlock, makeToken: () => fixedToken },
    });
    expect(fallbackCollision.status).toBe('unwritable');
    expect(existsSync(collidedTmp)).toBe(true);
    expect(readFileSync(collidedTmp, 'utf8')).toBe('belongs-to-another-owner');

    const nativeCollision = acquireSupervisorPidLock(file, {
      _ops: { makeToken: () => fixedToken },
    });
    expect(nativeCollision.status).toBe('unwritable');
    expect(existsSync(collidedTmp)).toBe(true);
    expect(readFileSync(collidedTmp, 'utf8')).toBe('belongs-to-another-owner');
    rmSync(collidedTmp);

    // 2. Write failure AFTER exclusive creation (ENOSPC) unlinks our owned temp file and leaves no orphans.
    const writeFail = acquireSupervisorPidLock(file, {
      _ops: {
        acquireNativeLock: noFlock,
        makeToken: () => fixedToken,
        writeFd: () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); },
      },
    });
    expect(writeFail.status).toBe('unwritable');
    expect(existsSync(collidedTmp)).toBe(false);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

    // 3. Write failure AFTER exclusive openSync('wx') in open-fallback cleans our owned empty PID file.
    let writeCount = 0;
    const pidWriteFail = acquireSupervisorPidLock(file, {
      _ops: {
        acquireNativeLock: noFlock,
        link: () => { throw Object.assign(new Error('no hard links'), { code: 'ENOTSUP' }); },
        writeFd: (fd, body) => {
          if (++writeCount === 2) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
          writeFileSync(fd, body);
        },
      },
    });
    expect(pidWriteFail.status).toBe('unwritable');
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});
