/**
 * #12581: installDurabilityCron quotes the wrapper path via shq() and escapes
 * crontab '%' characters so cron -> sh -c runs wrappers under paths with spaces,
 * apostrophes, '$', and '%'.
 */
import { describe, test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { withEnv } from './helpers/with-env.ts';
import { installDurabilityCron } from '../src/core/brain-repo-durability.ts';

/** Simulate Vixie cron(5): an unescaped % truncates the command into stdin, while \% becomes %. */
function parseVixieCronCommand(cronLine: string): { command: string; stdin: string } {
  const raw = cronLine.trim().split(/\s+/).slice(5).join(' ');
  let command = '';
  let stdin = '';
  let inStdin = false;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && raw[i + 1] === '%') {
      if (inStdin) stdin += '%';
      else command += '%';
      i++;
    } else if (raw[i] === '%') {
      if (!inStdin) inStdin = true;
      else stdin += '\n';
    } else if (inStdin) {
      stdin += raw[i];
    } else {
      command += raw[i];
    }
  }
  return { command, stdin };
}

describe('durability pull cron line quoting (#12581)', () => {
  for (const dirName of ['Work Notes', "O'Brien's 100% $Brain"]) {
    test(`runs wrapper cleanly when brain home contains "${dirName}"`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'pull-cron-quote-'));
      try {
        const shim = join(root, 'bin');
        const table = join(root, 'table');
        mkdirSync(shim);
        writeFileSync(join(shim, 'crontab'), `#!/bin/sh
case "$1" in
  -l) [ -f '${table}' ] || exit 1; cat '${table}' ;;
  -) cat > '${table}' ;;
esac
`, { mode: 0o755 });
        const home = join(root, 'Brains', dirName);
        mkdirSync(home, { recursive: true });
        const notARepo = mkdtempSync(join(root, 'checkout-'));
        await withEnv({ PATH: `${shim}:${process.env.PATH ?? ''}`, HOME: home, GBRAIN_HOME: home }, async () => {
          expect(installDurabilityCron('notes', notARepo, 'main', 1800, false, 'linux').status).toBe('fixed');
        });
        const line = readFileSync(table, 'utf-8').split('\n').find(l => l.trimEnd().endsWith('# com.gbrain.brain-pull.notes'))!;
        expect(line).toBeDefined();
        const { command, stdin } = parseVixieCronCommand(line);
        expect(stdin).toBe('');
        const ran = spawnSync('/bin/sh', ['-c', command], { env: { PATH: '/usr/bin:/bin', HOME: home }, encoding: 'utf-8' });
        expect(ran.status).toBe(0);
        expect(ran.stderr).not.toContain('not found');
        const log = join(home, '.gbrain', 'brain-push.log');
        expect(existsSync(log) ? readFileSync(log, 'utf-8') : '').toContain('not a git work tree, skipping');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
