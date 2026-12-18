/**
 * `gbrain autopilot --install` picks its supervisor with detectInstallTarget.
 * On a Linux host booted with systemd it asks the user manager
 * (`systemctl --user is-system-running`). That command exits 1 and prints
 * `degraded` as soon as any user unit has failed, while the manager keeps
 * starting and supervising units; serve's service install and
 * `maintain --schedule` read `running` or `degraded` as a working manager.
 * The probe signals are injected; nothing here runs systemctl.
 */
import { describe, test, expect } from 'bun:test';
import { detectInstallTarget } from '../src/commands/autopilot.ts';

const bootedLinux = { platform: 'linux', executionEnv: 'local' as const, systemdBooted: true };
const bus = (status: number | null, stdout: string) => () => ({ status, stdout });

describe('detectInstallTarget on a Linux host booted with systemd', () => {
  test('a degraded user manager (a failed user unit, exit 1) is a working systemd user manager', () => {
    expect(detectInstallTarget({ ...bootedLinux, userBus: bus(1, 'degraded\n') })).toBe('linux-systemd');
  });

  test('a running user manager (exit 0) is systemd', () => {
    expect(detectInstallTarget({ ...bootedLinux, userBus: bus(0, 'running\n') })).toBe('linux-systemd');
  });

  test('no user bus, or a manager that is not up, falls back to cron', () => {
    expect(detectInstallTarget({ ...bootedLinux, userBus: bus(1, '') })).toBe('linux-cron');
    expect(detectInstallTarget({ ...bootedLinux, userBus: bus(1, 'offline\n') })).toBe('linux-cron');
    expect(detectInstallTarget({ ...bootedLinux, userBus: bus(null, '') })).toBe('linux-cron');
  });

  test('a host not booted with systemd is cron without probing the user bus', () => {
    let probed = false;
    expect(detectInstallTarget({ ...bootedLinux, systemdBooted: false, userBus: () => { probed = true; return { status: 0, stdout: 'running\n' }; } })).toBe('linux-cron');
    expect(probed).toBe(false);
  });

  test('a container and macOS keep their targets', () => {
    expect(detectInstallTarget({ ...bootedLinux, executionEnv: 'ephemeral-container', userBus: bus(0, 'running\n') })).toBe('ephemeral-container');
    expect(detectInstallTarget({ ...bootedLinux, platform: 'darwin' })).toBe('macos');
  });
});
