/**
 * Unit tests for the shared supervisor PID-file reader (issue #1815, Q4).
 * One regression point now backs `jobs supervisor status`, `jobs stats`, and
 * `gbrain doctor`.
 */

import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pidFileFromEarlierBoot, readSupervisorPid } from '../src/core/minions/supervisor-pid.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-suppid-')); });
afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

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

  test('alive pid in a file from an earlier boot → pid set, not running (recycled pid)', () => {
    const f = join(dir, 'sup.pid');
    writeFileSync(f, `${process.pid}\n`);
    utimesSync(f, 1, 1);
    const r = readSupervisorPid(f);
    expect(r.pid).toBe(process.pid);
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

describe('pidFileFromEarlierBoot', () => {
  const t0 = 1_800_000_000_000;

  test('last written before boot → true', () => {
    const f = join(dir, 'sup.pid');
    writeFileSync(f, '1\n');
    utimesSync(f, t0 / 1000, t0 / 1000);
    expect(pidFileFromEarlierBoot(f, t0 + 10_000, 5)).toBe(true);
  });

  test('last written since boot → false', () => {
    const f = join(dir, 'sup.pid');
    writeFileSync(f, '1\n');
    utimesSync(f, t0 / 1000, t0 / 1000);
    expect(pidFileFromEarlierBoot(f, t0 + 10_000, 20)).toBe(false);
  });

  test('freshly written, real clock → false', () => {
    const f = join(dir, 'sup.pid');
    writeFileSync(f, '1\n');
    expect(pidFileFromEarlierBoot(f)).toBe(false);
  });

  test('missing file → false', () => {
    expect(pidFileFromEarlierBoot(join(dir, 'nope.pid'))).toBe(false);
  });
});
