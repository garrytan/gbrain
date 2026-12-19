/**
 * `gbrain sources harden` schedules a source's pull with one crontab line that
 * runs `<gbrain home>/brain-pull-<id>.sh`. cron hands the command to `sh -c`,
 * so a brain home with a space must reach the line quoted, as the autopilot
 * line already is. A shim `crontab` keeps the table in a temp file; the test
 * then runs the installed command the way cron does. The wrapper, pointed at
 * a directory that is not a git work tree, logs a skip line and exits: that
 * line is the proof it ran.
 */
import { describe, test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { withEnv } from './helpers/with-env.ts';
import { installDurabilityCron } from '../src/core/brain-repo-durability.ts';

describe('durability pull cron line', () => {
  test('runs its wrapper when the brain home path has a space', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pull-cron-quote-'));
    const shim = join(root, 'bin');
    const table = join(root, 'table');
    mkdirSync(shim);
    writeFileSync(join(shim, 'crontab'), `#!/bin/sh
case "$1" in
  -l) [ -f '${table}' ] || exit 1; cat '${table}' ;;
  -) cat > '${table}' ;;
esac
`, { mode: 0o755 });
    const home = join(root, 'Brains', 'Work Notes');
    mkdirSync(home, { recursive: true });
    const notARepo = mkdtempSync(join(root, 'checkout-'));
    await withEnv({ PATH: `${shim}:${process.env.PATH ?? ''}`, HOME: home, GBRAIN_HOME: home }, async () => {
      expect(installDurabilityCron('notes', notARepo, 'main', 1800, false, 'linux').status).toBe('fixed');
    });
    const line = readFileSync(table, 'utf-8').split('\n').find(l => l.trimEnd().endsWith('# com.gbrain.brain-pull.notes'))!;
    const command = line.split(/\s+/).slice(5).join(' ');
    const ran = spawnSync('/bin/sh', ['-c', command], { env: { PATH: '/usr/bin:/bin', HOME: home }, encoding: 'utf-8' });
    expect(ran.stderr).not.toContain('not found');
    const log = join(home, '.gbrain', 'brain-push.log');
    expect(existsSync(log) ? readFileSync(log, 'utf-8') : '').toContain('not a git work tree, skipping');
  });
});
