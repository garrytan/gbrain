/**
 * A crontab line counts as this brain's autopilot install when it runs the
 * daemon: the generated wrapper, or `gbrain autopilot` from an older install.
 * A line that runs one of autopilot's modes (a status monitor, a scheduled
 * `pause` or `resume`, `--retry-global`) is the user's own schedule: --status
 * must not report it as an install, --install must not take it for an existing
 * entry, and --uninstall must leave it in place.
 */
import { describe, test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { crontabIndicatesAutopilotInstall, cronLineBelongsToBrain } from '../src/commands/autopilot/jobs.ts';
import type { AutopilotJob } from '../src/core/autopilot-paths.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');

const userLines = [
  '0 1 * * * gbrain autopilot pause --reason nightly-backup',
  '0 5 * * * gbrain autopilot resume',
  '30 6 * * 1 gbrain autopilot --retry-global --json >> /tmp/retry.log 2>&1',
  '0 7 * * * gbrain autopilot status || logger "autopilot needs attention"',
  '0 7 * * * gbrain autopilot --status >> /tmp/health.log 2>&1',
];

describe('crontab lines that run an autopilot mode', () => {
  test('are not autopilot installs', () => {
    for (const line of userLines) expect(crontabIndicatesAutopilotInstall(line)).toBe(false);
  });

  test('a line that runs the daemon still is, whatever its repo is called', () => {
    expect(crontabIndicatesAutopilotInstall('*/5 * * * * gbrain autopilot --repo /data/brain >> /tmp/a.log 2>&1')).toBe(true);
    expect(crontabIndicatesAutopilotInstall('*/5 * * * * gbrain autopilot --repo /data/status --interval 600')).toBe(true);
    expect(crontabIndicatesAutopilotInstall("*/5 * * * * '/home/alice-example/.gbrain/autopilot-run.sh' >> '/home/alice-example/.gbrain/autopilot.log' 2>&1")).toBe(true);
  });

  test('belong to no brain, the default one included', () => {
    const job = { kind: 'default', suffix: null, cronMarker: null, homeDir: '/home/alice-example/.gbrain' } as unknown as AutopilotJob;
    expect(userLines.filter(l => cronLineBelongsToBrain(l, job))).toEqual([]);
  });

  test('--uninstall of the default brain keeps them, and removes only the daemon line', () => {
    const root = mkdtempSync(join(tmpdir(), 'autopilot-cron-modes-'));
    const bin = join(root, 'bin');
    const table = join(root, 'table');
    mkdirSync(bin);
    writeFileSync(join(bin, 'crontab'), `#!/bin/sh
case "$1" in
  -l) [ -f '${table}' ] || exit 1; cat '${table}' ;;
  -) cat > '${table}' ;;
  *) cat "$1" > '${table}' ;;
esac
`, { mode: 0o755 });
    for (const service of ['systemctl', 'launchctl']) writeFileSync(join(bin, service), '#!/bin/sh\nexit 91\n', { mode: 0o755 });
    const home = join(root, 'home');
    mkdirSync(home);
    const daemon = `*/5 * * * * '${join(home, '.gbrain', 'autopilot-run.sh')}' >> '${join(home, '.gbrain', 'autopilot.log')}' 2>&1`;
    writeFileSync(table, [...userLines, daemon, ''].join('\n'));
    const r = spawnSync(process.execPath, [CLI, 'autopilot', '--uninstall'], {
      env: { HOME: home, GBRAIN_HOME: home, PATH: `${bin}:/usr/bin:/bin`, GBRAIN_SELF_UPGRADE_MODE: 'off' }, encoding: 'utf-8', timeout: 120_000,
    });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    const left = readFileSync(table, 'utf-8');
    for (const line of userLines) expect(left).toContain(line);
    expect(left).not.toContain('autopilot-run.sh');
  }, 120_000);
});
