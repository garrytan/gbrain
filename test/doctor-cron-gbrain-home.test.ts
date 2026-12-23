/**
 * doctor `cron_gbrain_home` (GBRA-108): cron commands, and scripts they run, that call gbrain without GBRAIN_HOME.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cronGbrainHomeCheck, cronGbrainHomeFindings } from '../src/commands/doctor/checks/cron-gbrain-home.ts';

const scripts: Record<string, string> = {
  '/opt/example/run-sync.sh': '#!/bin/bash\ncd /opt/example/gbrain\nbun run src/cli.ts sync --all\n',
  '/opt/example/wrapped.sh': '#!/bin/bash\nexport GBRAIN_HOME=/srv/brain-a\nbun run src/cli.ts sync --all\n',
};
const read = (path: string) => scripts[path] ?? null;

test('a direct src/cli.ts call without GBRAIN_HOME is flagged on the line and inside a script the line runs', () => {
  const crontab = [
    '# m h dom mon dow command',
    'SHELL=/bin/bash',
    '*/5 * * * * cd /opt/example/gbrain && bun run src/cli.ts sync --all >> /tmp/sync.log 2>&1',
    '*/5 * * * * GBRAIN_HOME=/srv/brain-a bun run /opt/example/gbrain/src/cli.ts dream',
    '0 * * * * /opt/example/run-sync.sh',
    '0 * * * * /opt/example/wrapped.sh',
    '@hourly cd ~/gbrain && git pull',
  ].join('\n');
  expect(cronGbrainHomeFindings(crontab, undefined, read)).toEqual([
    { where: 'crontab line 3', command: 'cd /opt/example/gbrain && bun run src/cli.ts sync --all >> /tmp/sync.log 2>&1', reason: 'direct_cli' },
    { where: '/opt/example/run-sync.sh:3 (run by crontab line 5)', command: 'bun run src/cli.ts sync --all', reason: 'direct_cli' },
  ]);
});

test('the gbrain binary without GBRAIN_HOME is flagged only while this brain runs under a GBRAIN_HOME; a crontab env line covers every line', () => {
  const crontab = '0 * * * * /usr/local/bin/gbrain sync --all\n15 * * * * gbrain doctor --json\n';
  expect(cronGbrainHomeFindings(crontab, undefined, read)).toEqual([]);
  expect(cronGbrainHomeFindings(crontab, '/srv/brain-a', read).map(f => [f.where, f.reason])).toEqual([['crontab line 1', 'default_home'], ['crontab line 2', 'default_home']]);
  expect(cronGbrainHomeFindings(`GBRAIN_HOME=/srv/brain-a\n${crontab}0 * * * * /opt/example/run-sync.sh\n`, '/srv/brain-a', read)).toEqual([]);
});

test('the check: no crontab, or one that never mentions gbrain, emits nothing; a clean one is ok; findings warn with a user fix naming the home', () => {
  expect(cronGbrainHomeCheck(null, undefined, read)).toBeNull();
  expect(cronGbrainHomeCheck('0 3 * * * /usr/bin/backup --nightly\n', '/srv/brain-a', read)).toBeNull();
  expect(cronGbrainHomeCheck('0 * * * * gbrain sync --all\n', undefined, read)).toMatchObject({ name: 'cron_gbrain_home', status: 'ok' });
  const check = cronGbrainHomeCheck('0 * * * * gbrain sync --all\n', '/srv/brain-a', read)!;
  expect(check).toMatchObject({ name: 'cron_gbrain_home', status: 'warn', details: { gbrain_home: '/srv/brain-a' },
    fix: { argv: ['crontab', '-e'], actor: 'user', verify: { argv: ['gbrain', 'doctor', '--only', 'cron_gbrain_home', '--json'] } } });
  expect(check.message).toContain('crontab line 1');
  expect((check.fix as { user_message: string }).user_message).toContain('GBRAIN_HOME=/srv/brain-a');
});

test('#11974: capped (>20) or unreadable cron scripts report unknown health instead of ok', () => {
  const twentyOne = Array.from({ length: 21 }, (_, i) => `0 1 * * * /opt/example/job-${i + 1}.sh`);
  const tab = (rows: string[]) => ['# gbrain cron', ...rows].join('\n');
  const cleanRead = (path: string) => (path.endsWith('job-21.sh') ? 'gbrain sync' : 'echo ok');

  const capped = cronGbrainHomeCheck(tab(twentyOne), '/srv/brain-a', cleanRead);
  expect(capped).toMatchObject({
    name: 'cron_gbrain_home',
    status: 'warn',
    details: { skipped: 1, unread: 0, health: 'unknown', reason: 'bound', bound: 'script_limit', exact: false },
  });

  // Neighboring control: exactly 20 readable clean scripts stay ok.
  const exactTwenty = cronGbrainHomeCheck(tab(twentyOne.slice(0, 20)), '/srv/brain-a', cleanRead);
  expect(exactTwenty).toMatchObject({ name: 'cron_gbrain_home', status: 'ok' });

  // Unreadable script reports unknown health with script_read bound.
  const unreadable = cronGbrainHomeCheck(tab([twentyOne[0]!]), '/srv/brain-a', () => null);
  expect(unreadable).toMatchObject({
    name: 'cron_gbrain_home',
    status: 'warn',
    details: { skipped: 0, unread: 1, health: 'unknown', reason: 'bound', bound: 'script_read', exact: false },
  });

  // A real finding still surfaces as a finding warning with crontab fix even when later scripts are skipped.
  const withFinding = cronGbrainHomeCheck(tab(['0 2 * * * gbrain sync', ...twentyOne]), '/srv/brain-a', cleanRead);
  expect(withFinding?.status).toBe('warn');
  expect(withFinding?.fix).toBeDefined();
  expect((withFinding?.details as { findings?: unknown[] })?.findings?.length).toBeGreaterThan(0);
});

test('#11974: unrelated >64 KiB binary executables in crontab do not trigger false-positive unread warn while >64 KiB text scripts do', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-cron-bin-'));
  try {
    const binPath = join(dir, 'fake-curl');
    const elfBuf = Buffer.alloc(70 * 1024, 0x90);
    elfBuf[0] = 0x7f; elfBuf[1] = 0x45; elfBuf[2] = 0x4c; elfBuf[3] = 0x46;
    writeFileSync(binPath, elfBuf);

    const bigScript = join(dir, 'huge-wrapper.sh');
    writeFileSync(bigScript, '#!/bin/sh\n' + '# a'.repeat(30_000) + '\n');

    const withBin = cronGbrainHomeCheck(
      `*/15 * * * * GBRAIN_HOME=/srv/brain-a gbrain sync\n0 3 * * * ${binPath} -fsS https://example.com/health\n`,
      '/srv/brain-a',
    );
    expect(withBin).toMatchObject({ name: 'cron_gbrain_home', status: 'ok' });

    const withBigText = cronGbrainHomeCheck(
      `*/15 * * * * GBRAIN_HOME=/srv/brain-a gbrain sync\n0 3 * * * ${bigScript}\n`,
      '/srv/brain-a',
    );
    expect(withBigText).toMatchObject({
      name: 'cron_gbrain_home',
      status: 'warn',
      details: { unread: 1, unread_scripts: [bigScript], health: 'unknown', bound: 'script_read' },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#12798: a line gbrain wrote before this brain moved is named by number, on its own or beside another finding', () => {
  const brain = { homeDir: '/srv/now/.gbrain', suffix: '0a1b2c3d' };
  const line = (home: string, id: string, job = 'autopilot') => `*/5 * * * * '${home}/${job}-run.sh' >> '${home}/${job}.log' 2>&1 # gbrain-${job}:${id}`;
  const crontab = ['MAILTO=""', line('/srv/now/.gbrain', '0a1b2c3d'), line('/srv/before/.gbrain', '0a1b2c3d'), line('/srv/other/.gbrain', 'ffffffff'), line("/srv/o'\\''brien/.gbrain", '0a1b2c3d', 'maintain'), `# ${line('/srv/before/.gbrain', '0a1b2c3d')}`].join('\n');
  const check = cronGbrainHomeCheck(crontab, undefined, read, brain)!;
  expect(check).toMatchObject({ name: 'cron_gbrain_home', status: 'warn', details: { moved_lines: [3, 5] }, fix: { argv: ['crontab', '-e'], actor: 'user' } });
  expect(check.message).toStartWith('Crontab lines 3, 5 carry');
  expect(check.message).toContain('crontab -e');
  const both = cronGbrainHomeCheck(`${crontab}\n0 * * * * gbrain sync --all\n`, '/srv/now', read, brain)!;
  expect(both.message).toContain('without GBRAIN_HOME');
  expect(both.message).toContain('Crontab lines 3, 5 carry');
  expect(cronGbrainHomeCheck(crontab, undefined, read, { ...brain, suffix: null })).toMatchObject({ status: 'ok' });
  expect(cronGbrainHomeCheck(line('/srv/now/.gbrain', '0a1b2c3d'), undefined, read, brain)).toMatchObject({ status: 'ok' });
});
