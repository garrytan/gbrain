/**
 * #12798: only a crontab line that runs the autopilot daemon is gbrain's. A
 * user's own line (pause, resume, status, a command that only names autopilot)
 * is never reported as an install, taken for one, or deleted. And a crontab
 * that could not be read is never replaced: writing one replaces the whole
 * table, so a failed `crontab -l` used to cost the user every other job.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crontabIndicatesAutopilotInstall, unclearCronLinesNotice } from '../src/commands/autopilot/jobs.ts';
import { autopilotArgsRole } from '../src/core/autopilot-args.ts';
import { crontabFromListing } from '../src/commands/crontab.ts';
import { classifyGbrainCommand } from '../src/core/upgrade-restart.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');

const USER_LINES = [
  '0 1 * * * gbrain autopilot pause --reason nightly-backup',
  '0 5 * * * gbrain autopilot resume',
  '0 5 * * * gbrain autopilot --brain host resume',
  '0 7 * * * gbrain autopilot --status --json >> /tmp/health.log 2>&1',
  '30 6 * * 1 gbrain autopilot --retry-global --phase embed',
  '0 4 * * * /usr/local/bin/backup.sh # keep clear of gbrain autopilot --repo /data/brain',
  'AUTOPILOT_SCRIPT=/home/alice-example/.gbrain/autopilot-run.sh',
  '0 7 * * * gbrain autopilot --repo --status',
  '0 7 * * * gbrain autopilot retry-global',
];

const UNCLEAR_LINES = [
  '0 6 * * * gbrain autopilot status || logger "gbrain autopilot needs attention"',
  '0 2 * * * GBRAIN_HOME=/srv/a /usr/local/bin/gbrain autopilot --pause && /usr/local/bin/backup.sh; gbrain autopilot --resume',
  "0 3 * * * bash -lc 'gbrain autopilot pause --reason backup'",
  '0 4 * * 0 cp /home/alice-example/.gbrain/autopilot-run.sh /backup/',
  '@daily echo gbrain autopilot is scheduled',
  "*/5 * * * * timeout 30 gbrain autopilot --status || nice logger 'gbrain autopilot'",
  "0 4 * * 0 nice -n 10 cp '/home/alice-example/.gbrain/autopilot-run.sh' /backup/",
  '0 4 * * 0 bash /usr/local/bin/backup.sh /home/alice-example/.gbrain/autopilot-run.sh',
  "0 7 * * * command -v '/home/alice-example/.gbrain/autopilot-run.sh' >/dev/null || logger missing",
  "0 7 * * * bash -n '/home/alice-example/.gbrain/autopilot-run.sh' || logger 'syntax error'",
  "0 2 * * * systemd-cat -tbackup cp '/home/alice-example/.gbrain/autopilot-run.sh' /backup/",
  '*/10 * * * * gbrain autopilot --repo $(pwd) --status --json',
  "0 1 * * * gbrain autopilot --repo $(echo ')' x) pause",
  '*/10 * * * * gbrain autopilot --repo `pwd` pause',
  '0 2 * * * /usr/local/bin/backup.sh && gbrain autopilot --repo /data/brain',
  "@reboot runuser -l alice-example -c 'gbrain autopilot --repo /data/brain'",
  '*/5 * * * * sudo -iu alice-example gbrain autopilot --repo /data/brain',
  '*/5 * * * * GBRAIN_HOME=/srv/a gbrain autopilot --repo /data/brain',
  '*/5 * * * * flock -n /tmp/ap.lock gbrain autopilot --repo /data/brain',
  "*/5 * * * * bash -lc 'source ~/.env && gbrain autopilot --repo /data/brain'",
  "0 4 * * * SCRIPT='/home/alice-example/.gbrain/autopilot-run.sh' /usr/local/bin/backup.sh",
  '0 4 * * * BIN=/usr/bin/gbrain autopilot --repo /data/brain',
  "0 4 * * * '/home/alice-example/.gbrain/autopilot-run.sh' --check",
  '0 4 * * * "/home/alice-example/.gbrain/autopilot-run.sh"',
  "@reboot '/usr/local/bin/gbrain' autopilot --repo /data/brain",
  "@reboot '/usr/local/bin/gbrain' autopilot --brain work --repo /srv/work/notes",
  '*/10 * * * * gbrain autopilot --status%nightly',
  '*/10 * * * * gbrain autopilot --json --status%',
  '0 1 * * * gbrain autopilot --pause%nightly',
  '0 5 * * * gbrain autopilot --status=true',
  '*/5 * * * * gbrain autopilot --repo',
  '*/5 * * * * gbrain autopilot --repo /data/*',
  '*/5 * * * * [ -x "$HOME/.gbrain/autopilot-run.sh" ] && "$HOME/.gbrain/autopilot-run.sh"',
];

const DAEMON_LINES = [
  "*/5 * * * * '/home/alice-example/.gbrain/autopilot-run.sh' >> '/home/alice-example/.gbrain/autopilot.log' 2>&1",
  "*/5 * * * * '/srv/o'\\''brien 100%/.gbrain/autopilot-run.sh' >> '/srv/a.log' 2>&1 # gbrain-autopilot:abc123",
  '*/5 * * * * gbrain autopilot --repo /data/brain >> /tmp/a.log 2>&1',
  '*/5 * * * * gbrain autopilot --repo "/data/my brain" --interval 600 &>> /tmp/a.log',
  '*/5 * * * * gbrain autopilot --repo status',
  '*/5 * * * * gbrain autopilot start',
  '*/5 * * * * /usr/local/bin/gbrain autopilot --no-worker --json',
  '@reboot /usr/local/bin/gbrain autopilot 2>/dev/null',
];

describe('which crontab lines run the autopilot daemon', () => {
  const role = (line: string) => ({ install: crontabIndicatesAutopilotInstall(line), pointedOut: unclearCronLinesNotice(line) !== null });
  for (const line of USER_LINES) test(`user's own: ${line}`, () => expect(role(line)).toEqual({ install: false, pointedOut: false }));
  for (const line of UNCLEAR_LINES) test(`left to the user: ${line}`, () => expect(role(line)).toEqual({ install: false, pointedOut: true }));
  for (const line of DAEMON_LINES) test(`daemon: ${line}`, () => expect(role(line)).toEqual({ install: true, pointedOut: false }));

  test('an environment line that moves the home leaves only the wrapper to gbrain', () => {
    const wrapper = DAEMON_LINES[0]!;
    for (const name of ['GBRAIN_HOME', 'HOME', '"GBRAIN_HOME"']) {
      const table = `${name} = /srv/work\n*/5 * * * * gbrain autopilot --repo /srv/work/notes\n`;
      expect(crontabIndicatesAutopilotInstall(table)).toBe(false);
      expect(unclearCronLinesNotice(table)).toContain('line 2.');
      expect(crontabIndicatesAutopilotInstall(table + wrapper)).toBe(true);
    }
  });

  test('the upgrade census reads the same modes', () => {
    expect(autopilotArgsRole(['--repo', '/data/brain', '--no-worker'])).toBe('daemon');
    expect(autopilotArgsRole(['retry-global'])).toBe('refused');
    for (const daemon of ['--repo status', '--repo /data/my brain', 'start']) {
      expect(classifyGbrainCommand(`/usr/local/bin/gbrain autopilot ${daemon}`)).toBe('autopilot');
    }
    for (const mode of ['status', '--pause', 'resume', '--retry-global', '-h', '--repo --status']) {
      expect(autopilotArgsRole(mode.split(' '))).toBe('mode');
      expect(classifyGbrainCommand(`/usr/local/bin/gbrain autopilot ${mode}`)).toBeNull();
    }
  });
});

test('only a crontab -l that says there is none counts as an empty crontab', () => {
  const listing = (status: number | null, stderr: string, stdout = '') => crontabFromListing({ status, stdout, stderr });
  expect(listing(0, '', '0 2 * * * backup\n')).toEqual({ table: '0 2 * * * backup\n' });
  expect(listing(1, 'no crontab for alice-example\n')).toEqual({ table: '' });
  expect(listing(1, "crontab: can't open 'alice-example': No such file or directory\n")).toEqual({ table: '' });
  expect(listing(1, 'crontab: no crontab for alice-example')).toEqual({ table: '' });
  for (const failed of [listing(1, 'crontab: /etc/cron.deny: No such file or directory'), listing(1, 'crontab: read error', '# no crontab until next month\n'),
    listing(1, 'crontab: no crontab for alice-example: Permission denied'), listing(1, 'no crontab for alice-example', '0 2 * * * backup\n'), listing(1, 'crontab: Permission denied'), listing(1, ''), listing(127, 'libselinux.so.1: No such file or directory'), listing(null, 'ETIMEDOUT')]) {
    expect(failed).toHaveProperty('error');
  }
  expect(JSON.stringify(listing(1, '', '0 2 * * * TOKEN=example-secret backup\n'))).not.toContain('example-secret');
});

describe.skipIf(process.platform !== 'linux')('autopilot --install and --uninstall on a user\'s crontab', () => {
  let root: string;
  let home: string;
  let table: string;
  const BACKUP = '0 2 * * * /usr/local/bin/backup.sh';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'autopilot-cron-12798-'));
    home = join(root, 'home');
    table = join(root, 'table');
    const bin = join(root, 'bin');
    for (const dir of [home, bin, join(root, 'notes')]) mkdirSync(dir);
    writeFileSync(join(bin, 'crontab'), `#!/bin/sh
if [ "$1" = -l ]; then
  [ -z "$CRONTAB_READ_FAILS" ] || { echo 'crontab: Permission denied' >&2; exit 1; }
  [ -f '${table}' ] || { echo 'no crontab for alice-example' >&2; exit 1; }
  exec cat '${table}'
fi
[ -z "$CRONTAB_WRITE_FAILS" ] || { echo 'crontab: disk full' >&2; exit 1; }
ls -l "$1" | cut -c1-10 > '${table}.mode'
cat "$1" > '${table}'
`, { mode: 0o755 });
    writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 91\n', { mode: 0o755 });
    writeFileSync(join(bin, 'gbrain'), `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`, { mode: 0o755 });
    writeFileSync(join(root, 'notes', 'note.md'), '# Note\n');
    spawnSync('git', ['init', '-q', join(root, 'notes')]);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [CLI, ...args], {
    env: { HOME: home, GBRAIN_HOME: home, PATH: `${join(root, 'bin')}:/usr/bin:/bin`, GBRAIN_SELF_UPGRADE_MODE: 'off', ...env }, encoding: 'utf-8', timeout: 120_000,
  });
  const install = (env?: Record<string, string>) => run(['autopilot', '--install', '--target', 'linux-cron', '--force', '--yes', '--repo', join(root, 'notes')], env);

  test('the user\'s lines are not an install, and survive install and uninstall unchanged', () => {
    const mine = `${[BACKUP, ...USER_LINES, "*/5 * * * * API_KEY=example-secret bash -lc 'gbrain autopilot --repo /data/brain'", ...UNCLEAR_LINES].join('\n')}\n`;
    const pointedOut = `line ${[...Array(UNCLEAR_LINES.length + 1).keys()].map(i => USER_LINES.length + 2 + i).join(', ')}.`;
    writeFileSync(table, mine);
    expect(run(['init', '--pglite', '--no-embedding']).status).toBe(0);
    expect(run(['autopilot', '--status']).stdout).not.toContain('installed (linux-cron)');

    const installed = install();
    expect(installed.stdout + installed.stderr).toContain('Installed crontab entry');
    expect(installed.stdout).toContain(pointedOut);
    expect(readFileSync(table, 'utf-8')).toBe(`${mine}*/5 * * * * '${home}/.gbrain/autopilot-run.sh' >> '${home}/.gbrain/autopilot.log' 2>&1\n`);

    expect(readFileSync(`${table}.mode`, 'utf-8')).toBe('-rw-------\n');
    const again = install();
    expect(again.stdout).toContain('Crontab entry already exists');
    expect(again.stdout).toContain(pointedOut);

    const uninstalled = run(['autopilot', '--uninstall']);
    expect(uninstalled.status).toBe(0);
    expect(uninstalled.stdout).toContain(pointedOut);
    expect(uninstalled.stdout + uninstalled.stderr).not.toContain('example-secret');
    expect(readFileSync(table, 'utf-8')).toBe(mine);
  }, 240_000);

  test('install and uninstall keep every other byte, and another brain\'s job', () => {
    const mine = 'GBRAIN_HOME=/srv/work\n\n0 2 * * * /usr/local/bin/backup.sh  \r\n*/5 * * * * gbrain autopilot --repo /srv/work/notes\n\n\n';
    writeFileSync(table, mine);
    writeFileSync(join(root, 'elsewhere'), 'keep');
    mkdirSync(join(home, '.gbrain'));
    symlinkSync(join(root, 'elsewhere'), join(home, '.gbrain', 'crontab.tmp'));
    expect(run(['init', '--pglite', '--no-embedding']).status).toBe(0);
    expect(install().status).toBe(0);
    expect(readFileSync(table, 'utf-8').startsWith(`${mine}*/5 * * * * '${home}/.gbrain/autopilot-run.sh' `)).toBe(true);
    expect(run(['autopilot', '--uninstall']).status).toBe(0);
    expect(readFileSync(table, 'utf-8')).toBe(mine);
    expect(readFileSync(join(root, 'elsewhere'), 'utf-8')).toBe('keep');
  }, 240_000);

  test('a host without a crontab command can still uninstall', () => {
    rmSync(join(root, 'bin', 'crontab'));
    const uninstall = run(['autopilot', '--uninstall'], { PATH: join(root, 'bin') });
    expect(uninstall.status).toBe(0);
    expect(uninstall.stderr).not.toContain('crontab');
  }, 240_000);

  test('a crontab that cannot be read is not replaced', () => {
    writeFileSync(table, `${BACKUP}\n`);
    expect(run(['init', '--pglite', '--no-embedding']).status).toBe(0);
    const failed = install({ CRONTAB_READ_FAILS: '1' });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('crontab was left unchanged');
    expect(readFileSync(table, 'utf-8')).toBe(`${BACKUP}\n`);

    const kept = ['autopilot-run.sh', 'autopilot-paused', 'autopilot-disabled'].map(name => join(home, '.gbrain', name));
    for (const path of kept) writeFileSync(path, '');
    const uninstall = run(['autopilot', '--uninstall'], { CRONTAB_READ_FAILS: '1' });
    expect(uninstall.status).toBe(1);
    expect(kept.filter(path => !existsSync(path))).toEqual([]);
    expect(uninstall.stdout).not.toContain('Nothing to uninstall');
    expect(uninstall.stderr).toContain('crontab was left unchanged');
    expect(readFileSync(table, 'utf-8')).toBe(`${BACKUP}\n`);
  }, 240_000);

  test('an uninstall whose crontab write fails says so and keeps autopilot paused', () => {
    const line = `*/5 * * * * '${home}/.gbrain/autopilot-run.sh' >> '${home}/.gbrain/autopilot.log' 2>&1`;
    writeFileSync(table, `${BACKUP}\n${line}\n`);
    mkdirSync(join(home, '.gbrain'));
    const marker = join(home, '.gbrain', 'autopilot-paused');
    writeFileSync(marker, '');

    const failed = run(['autopilot', '--uninstall'], { CRONTAB_WRITE_FAILS: '1' });
    expect(failed.status).toBe(1);
    expect(failed.stdout).not.toContain('Removed crontab entry');
    expect(failed.stderr).toContain('still in your crontab');
    expect(existsSync(marker)).toBe(true);

    expect(run(['autopilot', '--uninstall']).status).toBe(0);
    expect(readFileSync(table, 'utf-8')).toBe(`${BACKUP}\n`);
    expect(existsSync(marker)).toBe(false);
  }, 240_000);
});
