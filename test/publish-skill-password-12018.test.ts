/**
 * The publish skill told the agent to write the page's password into its summary, so the password ended up in the chat
 * and in every archive of it (#12018). The skill's commands now send the generated password to a file only the user's
 * account can read, and the summary says only whether the file is encrypted. These tests run the commands the skill
 * prints, as an agent would, and read what lands in the agent's own output.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { decryptContent } from '../src/commands/publish.ts';

const ROOT = resolve(import.meta.dir, '..');
const COPIES = ['skills/publish/SKILL.md', 'plugin/skills/publish/SKILL.md'];
const SECRET_LINE = /^Password: (\S+)$/m;

const skill = readFileSync(join(ROOT, COPIES[0]!), 'utf8');
const bashLines = [...skill.matchAll(/```bash\n([\s\S]*?)```/g)].flatMap(m => m[1]!.split('\n'));
const quickReference = bashLines.filter(line => line.includes('acme-password.txt')).slice(0, 2).join(' &&\n');

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'publish-skill-'));
  mkdirSync(join(home, 'bin'));
  mkdirSync(join(home, 'Desktop'));
  mkdirSync(join(home, 'brain/companies'), { recursive: true });
  writeFileSync(join(home, 'brain/companies/acme.md'), '---\ntype: company\n---\n# Acme\n\nThe offsite moved to Friday.\n');
  writeFileSync(join(home, 'bin/gbrain'), `#!/bin/sh\nexec "${process.execPath}" "${join(ROOT, 'src/cli.ts')}" "$@"\n`);
  chmodSync(join(home, 'bin/gbrain'), 0o755);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function agentRuns(command: string) {
  const run = spawnSync('bash', ['-c', command], {
    cwd: home,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, GBRAIN_HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}` },
  });
  return { status: run.status, seen: run.stdout + run.stderr };
}

describe('publish skill keeps the password out of the chat', () => {
  test('both copies of the summary have no password field', () => {
    for (const copy of COPIES) {
      const summary = /## Output Format\n+```\n([\s\S]*?)```/.exec(readFileSync(join(ROOT, copy), 'utf8'))?.[1];
      expect({ copy, encrypted: summary?.includes('Encrypted: '), password: /password/i.test(summary ?? 'password') })
        .toEqual({ copy, encrypted: true, password: false });
    }
  });

  test('every command that sets a password sends it to a file made private first', () => {
    const publishes = bashLines.flatMap((line, i) => (/gbrain publish .*--password/.test(line) ? [{ line, before: bashLines[i - 1] }] : []));
    expect(publishes.length).toBeGreaterThan(0);
    for (const { line, before } of publishes) {
      const file = /--password --out \S+ 2> (~\/\S+-password\.txt)$/.exec(line)?.[1];
      expect({ line, before }).toEqual({ line, before: `install -m 600 /dev/null ${file}` });
    }
  });

  test('running them shows the agent no password, and the file holds the one that opens the page', () => {
    const passwordFile = join(home, 'acme-password.txt');
    writeFileSync(passwordFile, 'left from an earlier run\n', { mode: 0o644 });
    const { status, seen } = agentRuns(quickReference);
    const password = SECRET_LINE.exec(readFileSync(passwordFile, 'utf8'))?.[1] ?? '';
    const html = readFileSync(join(home, 'Desktop/acme.html'), 'utf8');
    const field = (name: string) => JSON.parse(new RegExp(`window\\.${name} = (.+);`).exec(html)![1]!);
    const opened = decryptContent({ version: field('__ENC_V'), iterations: field('__PBKDF2_ITER'), salt: field('__SALT'), iv: field('__IV'), ciphertext: field('__CT') }, password);
    expect({ status, length: password.length, shown: seen.includes(password), mode: statSync(passwordFile).mode & 0o777, opened: opened?.includes('The offsite moved to Friday.') })
      .toEqual({ status: 0, length: 16, shown: false, mode: 0o600, opened: true });
  }, 60_000);

  test('when publishing fails, the documented command shows the error and no password', () => {
    mkdirSync(join(home, 'Desktop/acme.html'));
    const failed = agentRuns(quickReference);
    const showError = /`(grep [^`]*acme-password\.txt)`/.exec(skill)![1]!;
    const shown = agentRuns(showError);
    const password = SECRET_LINE.exec(readFileSync(join(home, 'acme-password.txt'), 'utf8'))?.[1] ?? '';
    expect({ failed: failed.status !== 0, hadPassword: password.length, shown: (failed.seen + shown.seen).includes(password), error: shown.seen.trim().length > 0 })
      .toEqual({ failed: true, hadPassword: 16, shown: false, error: true });
  }, 60_000);
});
