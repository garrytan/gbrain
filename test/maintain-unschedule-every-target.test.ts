/**
 * `gbrain maintain --unschedule` picks its target the way `--schedule` does:
 * a systemd user timer when `systemctl --user is-system-running` answers, a
 * crontab line otherwise. That answer depends on the session (`su -`, an SSH
 * login without a user bus, a later boot), so on one Linux host a schedule
 * installed on one target can be removed from a session that detects the
 * other. --unschedule must remove the schedule wherever it is, and say what it
 * removed. Seams: ScheduleEnv with a fake CommandRunner, as in
 * test/maintain-schedule-gbra438.test.ts.
 */
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMaintainSchedule, scheduleNames, type ScheduleEnv } from '../src/commands/maintain-schedule.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import type { CommandRunner } from '../src/core/tailscale.ts';

describe('gbrain maintain --unschedule on a Linux host whose user bus answers differently per session', () => {
  let root: string;
  let out: string[];
  let crontab: string;
  let userBus: boolean;
  let crontabInstalled: boolean;
  let calls: string[][];
  let logSpy: ReturnType<typeof spyOn>;
  let stdoutSpy: ReturnType<typeof spyOn>;
  let stderrSpy: ReturnType<typeof spyOn>;

  const run: CommandRunner = async (argv) => {
    calls.push(argv);
    if (argv[0] === 'systemctl' && argv[2] === 'is-system-running') {
      return userBus ? { status: 0, stdout: 'running\n', stderr: '' } : { status: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' };
    }
    if (argv[0] === 'crontab' && !crontabInstalled) return { status: 127, stdout: '', stderr: 'crontab: command not found' };
    if (argv[0] === 'crontab' && argv[1] === '-l') return { status: 0, stdout: crontab, stderr: '' };
    if (argv[0] === 'crontab') { crontab = readFileSync(argv[1]!, 'utf8'); return { status: 0, stdout: '', stderr: '' }; }
    return { status: 0, stdout: '', stderr: '' };
  };
  const env = (): ScheduleEnv => ({
    platform: 'linux', executionEnv: 'local', home: join(root, 'home'), dir: join(root, 'home', '.gbrain'), names: scheduleNames(null),
    gbrainCommand: ['/usr/local/bin/gbrain'], runtimeDir: '', run, systemdBooted: true, interactive: false,
  });
  const json = () => JSON.parse(out.join('\n'));
  const units = () => join(root, 'home', '.config', 'systemd', 'user');

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-unschedule-'));
    out = []; calls = []; crontab = 'MAILTO=""\n0 1 * * * /usr/bin/true\n'; userBus = true; crontabInstalled = true;
    _resetCliExitVerdictForTests();
    logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(' ')); });
    stdoutSpy = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as never);
    stderrSpy = spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  });
  afterEach(() => {
    logSpy.mockRestore(); stdoutSpy.mockRestore(); stderrSpy.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });
  afterAll(() => { _resetCliExitVerdictForTests(); process.exitCode = 0; });

  test('a crontab line installed without a user bus is removed from a session that has one', async () => {
    userBus = false;
    await runMaintainSchedule(['--schedule', '--yes', '--json'], env());
    expect(json()).toMatchObject({ status: 'installed', target: 'linux-cron' });
    expect(crontab).toContain('# gbrain-maintain');

    userBus = true; out.length = 0;
    await runMaintainSchedule(['--unschedule', '--json'], env());
    expect(currentExitCode()).toBe(0);
    expect(json()).toMatchObject({ status: 'removed' });
    expect(crontab).not.toContain('gbrain-maintain');
    expect(crontab).toContain('0 1 * * * /usr/bin/true');
    expect(existsSync(join(root, 'home', '.gbrain', 'maintain-run.sh'))).toBe(false);
  });

  test('a systemd timer installed with a user bus is removed from a session without one', async () => {
    await runMaintainSchedule(['--schedule', '--yes', '--json'], env());
    expect(json()).toMatchObject({ status: 'installed', target: 'linux-systemd' });
    expect(existsSync(join(units(), 'gbrain-maintain.timer'))).toBe(true);

    userBus = false; out.length = 0; calls = [];
    await runMaintainSchedule(['--unschedule', '--json'], env());
    expect(json()).toMatchObject({ status: 'removed' });
    expect(calls).toContainEqual(['systemctl', '--user', 'disable', '--now', 'gbrain-maintain.timer']);
    expect(existsSync(join(units(), 'gbrain-maintain.timer'))).toBe(false);
    expect(existsSync(join(units(), 'gbrain-maintain.service'))).toBe(false);
    expect(crontab).toContain('0 1 * * * /usr/bin/true');
  });

  test('a systemd host without a crontab binary unschedules its timer cleanly', async () => {
    crontabInstalled = false;
    await runMaintainSchedule(['--schedule', '--yes', '--json'], env());
    out.length = 0;
    await runMaintainSchedule(['--unschedule', '--json'], env());
    expect(currentExitCode()).toBe(0);
    expect(json()).toMatchObject({ status: 'removed', target: 'linux-systemd' });
    expect(existsSync(join(units(), 'gbrain-maintain.timer'))).toBe(false);
  });
});
