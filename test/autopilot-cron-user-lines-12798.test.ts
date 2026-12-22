/**
 * #12798: gbrain replaces and deletes only a crontab line that is, byte for
 * byte, one a release wrote for this brain. Every other line is the user's:
 * kept as it is and, when it mentions autopilot, named by number. And a crontab
 * that could not be read is never replaced: writing one replaces the whole
 * table, so a failed `crontab -l` used to cost the user every other job.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { crontabFromListing, splitCronLine } from '../src/commands/crontab.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');

/** Lines gbrain never wrote, around the home H and its wrapper W: a user's own, another brain's or an edited one. */
const userLines = (H: string, W: string) => [
  '0 1 * * * gbrain autopilot pause --reason nightly-backup',
  '0 5 * * * gbrain autopilot --brain host resume',
  '0 7 * * * gbrain autopilot --status --json >> /tmp/health.log 2>&1',
  '30 6 * * 1 gbrain autopilot --retry-global --phase embed',
  '0 4 * * * /usr/local/bin/backup.sh # keep clear of gbrain autopilot --repo /data/brain',
  '*/10 * * * * gbrain autopilot --repo $(pwd) --status --json',
  '*/10 * * * * gbrain autopilot --repo {/srv/notes,--status} --json',
  '*/10 * * * * gbrain autopilot --status%nightly',
  '0 5 * * * gbrain autopilot --status=true',
  '@reboot gbrain autopilot --repo /srv/work/notes # check with gbrain autopilot --status',
  '*/5 * * * * gbrain autopilot --repo /srv/work/notes',
  "@reboot '/usr/local/bin/gbrain' autopilot --brain work --repo /srv/work/notes",
  "@reboot runuser -l alice-example -c 'gbrain autopilot --repo /data/brain'",
  '*/5 * * * * sudo -iu alice-example gbrain autopilot --repo /data/brain',
  '*/5 * * * * flock -n /tmp/ap.lock gbrain autopilot --repo /data/brain',
  "*/5 * * * * API_KEY=example-secret bash -lc 'gbrain autopilot --repo /data/brain'",
  `*/5 * * * * gbrain autopilot --repo /data/default # old '${W}'`,
  `0 2 * * * systemd-cat -tbackup cp '${W}' /backup/`,
  `0 4 * * 0 cp '${W}' /backup/ >> '${H}/.gbrain/autopilot.log' 2>&1`,
  `*/5 * * * * .gbrain/autopilot-run.sh`,
  `*/5 * * * * '.gbrain/autopilot-run.sh' >> '${H}/.gbrain/autopilot.log' 2>&1`,
  `*/5 * * * * ${W} >> ${H}/.gbrain/autopilot.log 2>&1`,
  `*/5 * * * * '${W}'`,
  `*/5 * * * * '${W}' >> '/var/log/autopilot.log' 2>&1`,
  `*/5 * * * * '${W}' >> '${H}/.gbrain/autopilot.log' 2>&1 && /usr/local/bin/backup.sh`,
  `*/5 * * * * '${W}' >> '${H}/.gbrain/autopilot.log' 2>&1 # mine`,
  `*/5 * * * * '${W}' >> '${H}/.gbrain/autopilot.log' 2>&1 # gbrain-autopilot:0a1b2c3d`,
  `*/5 * * * * '${W}' >> '${H}/.gbrain/autopilot.log' 2>&1 `,
  `*/5 * * * * '${W}' >> '${H}/.gbrain/autopilot.log' 2>&1\r`,
  `*/5 * * * * '/srv/unplugged/.gbrain/autopilot-run.sh' >> '${H}/.gbrain/autopilot.log' 2>&1`,
];

test('a crontab line splits into its schedule and its command; comments and environment lines do not run', () => {
  expect(splitCronLine("*/5 * * * * '/a b/x' >> 'l' 2>&1 ")).toEqual({ schedule: '*/5 * * * *', command: "'/a b/x' >> 'l' 2>&1 " });
  expect(splitCronLine('  @reboot  x')).toEqual({ schedule: '@reboot', command: 'x' });
  for (const line of ["# * * * * '/w'", "#* * * * * '/w'", "A=b c d e f '/w'", "A = c d e f '/w'", '', '* * * * *']) expect(splitCronLine(line)).toBeNull();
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
    root = realpathSync(mkdtempSync(join(tmpdir(), 'autopilot-cron-12798-')));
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

  const run = (args: string[], env: Record<string, string> = {}, cwd = root) => spawnSync(process.execPath, [CLI, ...args], {
    env: { HOME: home, GBRAIN_HOME: home, PATH: `${join(root, 'bin')}:/usr/bin:/bin`, GBRAIN_SELF_UPGRADE_MODE: 'off', ...env }, encoding: 'utf-8', timeout: 120_000, cwd,
  });
  const install = (env?: Record<string, string>) => run(['autopilot', '--install', '--target', 'linux-cron', '--force', '--yes', '--repo', join(root, 'notes')], env);
  const uninstall = (env?: Record<string, string>, cwd?: string) => run(['autopilot', '--uninstall'], env, cwd);
  const q = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const cron = (brainHome: string, log: string, marker = '') => `*/5 * * * * ${q(`${brainHome}/autopilot-run.sh`)} >> ${q(log)} 2>&1${marker}`;
  /** A non-default brain under `parent` whose install id was recorded at `recorded`. */
  const seedId = (parent: string, recorded = join(parent, '.gbrain')) => {
    mkdirSync(join(parent, '.gbrain'), { recursive: true });
    writeFileSync(join(parent, '.gbrain', 'autopilot-install-id'), `${JSON.stringify({ id: '0a1b2c3d'.repeat(4), realpath: recorded, created_at: '2026-10-02T00:00:00.000Z' })}\n`);
  };

  describe('uninstall removes every line a release has written, and nothing else', () => {
    const ID = ' # gbrain-autopilot:0a1b2c3d';
    const forms: Array<[string, (work: string) => { line: string; env?: Record<string, string> }]> = [
      ['since b7e3005b: the default brain', () => ({ line: cron(`${home}/.gbrain`, `${home}/.gbrain/autopilot.log`) })],
      ['since b7e3005b: a HOME that ends in a slash', () => ({ line: cron(`${home}/.gbrain`, `${home}//.gbrain/autopilot.log`), env: { HOME: `${home}/` } })],
      ['since 99dd1a08: another GBRAIN_HOME, logging under HOME, before it has an id', work => ({ line: cron(`${work}/.gbrain`, `${home}/.gbrain/autopilot.log`), env: { GBRAIN_HOME: work } })],
      ['since 99dd1a08: the same line once the brain has an id', (work) => { seedId(work); return { line: cron(`${work}/.gbrain`, `${home}/.gbrain/autopilot.log`), env: { GBRAIN_HOME: work } }; }],
      ['since b7e3005b: a default brain that is now reached through GBRAIN_HOME', work => ({ line: cron(`${work}/.gbrain`, `${work}/.gbrain/autopilot.log`), env: { GBRAIN_HOME: work } })],
      ['since 0588aea6: another brain, with its id and its own log', (work) => { seedId(work); return { line: cron(`${work}/.gbrain`, `${work}/.gbrain/autopilot.log`, ID), env: { GBRAIN_HOME: work } }; }],
      ['since 0588aea6: that brain after its home moved', (work) => { seedId(work, '/srv/before the move/.gbrain'); return { line: cron('/srv/before the move/.gbrain', '/srv/before the move/.gbrain/autopilot.log', ID), env: { GBRAIN_HOME: work } }; }],
      ['since ed76db07: macOS with the cron target and the brain on another volume', (work) => { seedId(work); return { line: cron(`${work}/.gbrain`, `${home}/Library/Logs/gbrain/com.gbrain.autopilot.0a1b2c3d.log`, ID), env: { GBRAIN_HOME: work } }; }],
    ];
    for (const [name, form] of forms) {
      for (const dir of ['plain', "o'brien & co 100%"]) {
        test(`${name} (${dir})`, () => {
          home = join(root, dir, 'home');
          mkdirSync(join(home, '.gbrain'), { recursive: true });
          const { line, env } = form(join(root, dir, 'work'));
          const before = `MAILTO=""\n\n# * * * * ${line.slice(12)}\n${BACKUP}\n`;
          writeFileSync(table, `${before}${line}\n\n0 3 * * * /usr/local/bin/no-line-break`);
          const result = uninstall(env);
          expect(result.stderr).toBe('');
          expect(result.status).toBe(0);
          expect(result.stdout).toContain('Removed crontab entry');
          expect(readFileSync(table, 'utf-8')).toBe(`${before}\n0 3 * * * /usr/local/bin/no-line-break`);
        }, 120_000);
      }
    }
  });

  test('every other line survives install and uninstall unchanged, is not an install, and is named by number', () => {
    const W = `${home}/.gbrain/autopilot-run.sh`;
    const lines = ['SHELL=/bin/bash', 'GBRAIN_BRAIN_ID=work', 'GBRAIN_DATABASE_URL=postgresql:///work', 'GBRAIN_HOME=/srv/work', '', `#${cron(`${home}/.gbrain`, `${home}/.gbrain/autopilot.log`)}`, BACKUP, ...userLines(home, W)];
    const mine = `${lines.join('\n')}\n`;
    const named = `crontab lines ${[...Array(lines.length - 7).keys()].map(i => i + 8).join(', ')} unchanged`;
    writeFileSync(table, mine);
    expect(run(['init', '--pglite', '--no-embedding']).status).toBe(0);
    expect(run(['autopilot', '--status']).stdout).not.toContain('installed (linux-cron)');

    const before = uninstall({}, home);
    expect(before.stdout).toContain(named);
    expect(before.stdout).not.toContain('Nothing to uninstall');
    expect(readFileSync(table, 'utf-8')).toBe(mine);

    const installed = install();
    expect(installed.stdout + installed.stderr).toContain('Installed crontab entry');
    expect(installed.stdout).toContain(named);
    expect(readFileSync(table, 'utf-8')).toBe(`${mine}*/5 * * * * '${W}' >> '${home}/.gbrain/autopilot.log' 2>&1\n`);
    expect(readFileSync(`${table}.mode`, 'utf-8')).toBe('-rw-------\n');
    expect(run(['autopilot', '--status', '--json']).stdout).toContain('"install_target":"linux-cron"');
    const again = install();
    expect(again.stdout).toContain('Crontab entry already exists');
    expect(again.stdout).toContain(named);

    for (const [env, after] of [[{ GBRAIN_HOME: join(root, 'work') }, readFileSync(table, 'utf-8')], [{}, mine]] as const) {
      const result = uninstall(env, home);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('unchanged');
      expect(result.stdout + result.stderr).not.toContain('example-secret');
      expect(readFileSync(table, 'utf-8')).toBe(after);
    }
  }, 240_000);

  test('a line whose schedule the user changed stays theirs: install adds no second one, uninstall leaves it and says so', () => {
    const custom = `0 22 * * 1-5${cron(`${home}/.gbrain`, `${home}/.gbrain/autopilot.log`).slice(11)}`;
    writeFileSync(table, `${BACKUP}\n${custom}\n`);
    expect(run(['init', '--pglite', '--no-embedding']).status).toBe(0);
    const installed = install();
    expect(installed.status).toBe(0);
    expect(installed.stdout).toContain('already exists on line 2, with your own schedule');
    expect(existsSync(join(home, '.gbrain', 'autopilot-run.sh'))).toBe(true);
    expect(run(['autopilot', '--status', '--json']).stdout).toContain('"install_target":"linux-cron"');
    const result = uninstall();
    expect(result.stdout).toContain('crontab line 2 unchanged');
    expect(result.stdout).not.toContain('Removed crontab entry');
    expect(result.stdout).not.toContain('Nothing to uninstall');
    expect(readFileSync(table, 'utf-8')).toBe(`${BACKUP}\n${custom}\n`);
  }, 240_000);

  test('install writes nothing through a planted staging link', () => {
    writeFileSync(table, `${BACKUP}\n`);
    writeFileSync(join(root, 'elsewhere'), 'keep');
    mkdirSync(join(home, '.gbrain'));
    symlinkSync(join(root, 'elsewhere'), join(home, '.gbrain', 'crontab.tmp'));
    expect(run(['init', '--pglite', '--no-embedding']).status).toBe(0);
    expect(install().status).toBe(0);
    expect(readFileSync(table, 'utf-8').startsWith(`${BACKUP}\n*/5 * * * * '${home}/.gbrain/autopilot-run.sh' `)).toBe(true);
    expect(readFileSync(join(root, 'elsewhere'), 'utf-8')).toBe('keep');
  }, 240_000);

  test('a host without a crontab command can still uninstall', () => {
    rmSync(join(root, 'bin', 'crontab'));
    const result = run(['autopilot', '--uninstall'], { PATH: join(root, 'bin') });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('crontab');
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
    const unread = run(['autopilot', '--uninstall'], { CRONTAB_READ_FAILS: '1' });
    expect(unread.status).toBe(1);
    expect(kept.filter(path => !existsSync(path))).toEqual([]);
    expect(unread.stdout).not.toContain('Nothing to uninstall');
    expect(unread.stderr).toContain('crontab was left unchanged');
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
