/**
 * The publish skill told the agent to write the page's password into its summary, so the password ended up in the chat
 * and in every archive of it (#12018). The skill's commands now send the generated password to a file only the user's
 * account can read, and the summary says only whether the file is encrypted. These tests run the command the skill
 * prints, as an agent would, and read what lands in the agent's own output.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { decryptContent } from '../src/commands/publish.ts';

const ROOT = resolve(import.meta.dir, '..');
const COPIES = ['skills/publish/SKILL.md', 'plugin/skills/publish/SKILL.md'];
const SECRET_LINE = /^Password: (\S+)$/m;

const skill = readFileSync(join(ROOT, COPIES[0]!), 'utf8');
const bashBlocks = [...skill.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]!);
const withPassword = bashBlocks.filter(block => block.includes('--password'));
const PUBLISH = withPassword[0]!;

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

function agentRuns(command: string, input = '') {
  const run = spawnSync('bash', ['-c', command], {
    cwd: home,
    encoding: 'utf8',
    input,
    env: { ...process.env, HOME: home, GBRAIN_HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}` },
  });
  return { status: run.status, seen: run.stdout + run.stderr, files: readdirSync(home).filter(name => name.startsWith('acme-password.')).map(name => join(home, name)) };
}

function open(password: string): string | null {
  const html = readFileSync(join(home, 'Desktop/acme.html'), 'utf8');
  const field = (name: string) => JSON.parse(new RegExp(`window\\.${name} = (.+);`).exec(html)![1]!);
  return decryptContent({ version: field('__ENC_V'), iterations: field('__PBKDF2_ITER'), salt: field('__SALT'), iv: field('__IV'), ciphertext: field('__CT') }, password);
}

describe('publish skill keeps the password out of the chat', () => {
  test('both copies of the summary have no password field', () => {
    for (const copy of COPIES) {
      const summary = /## Output Format\n+```\n([\s\S]*?)```/.exec(readFileSync(join(ROOT, copy), 'utf8'))?.[1];
      expect({ copy, encrypted: summary?.includes('Encrypted: '), password: /password/i.test(summary ?? 'password') })
        .toEqual({ copy, encrypted: true, password: false });
    }
  });

  test('one command publishes with a password, and other skills send the agent to it', () => {
    expect(withPassword).toHaveLength(1);
    const linkSkills = ['skills', 'plugin/skills', 'plugin-variants/gbrain-coding/skills'].map(dir => `${dir}/brain-link-discipline/SKILL.md`);
    const text = (path: string) => readFileSync(join(ROOT, path), 'utf8');
    for (const path of linkSkills) expect({ path, safe: /`publish` skill says[\s\S]*`--password` prints it to\s+stderr[\s\S]*new private file/.test(text(path)) }).toEqual({ path, safe: true });
    const migration = text('skills/migrations/v0.9.0.md');
    expect({
      plain: /^gbrain publish <page> --password/m.test(migration),
      table: /^\| `node scripts\/brain-publish\.mjs.*skills\/publish\/SKILL\.md/m.test(migration),
      block: /^# New: .*skills\/publish\/SKILL\.md/m.test(migration),
    }).toEqual({ plain: false, table: true, block: true });
  });

  test('it shows the agent only the path of a private file, which holds the password that opens the page', () => {
    const { status, seen, files } = agentRuns(PUBLISH);
    expect(files).toHaveLength(1);
    const password = SECRET_LINE.exec(readFileSync(files[0]!, 'utf8'))?.[1] ?? '';
    expect({ status, length: password.length, shown: seen.includes(password), path: seen.includes(`Password file: ${files[0]}\n`), mode: statSync(files[0]!).mode & 0o777, opened: open(password)?.includes('The offsite moved to Friday.') })
      .toEqual({ status: 0, length: 16, shown: false, path: true, mode: 0o600, opened: true });
  }, 60_000);

  test('a second run keeps the first password file', () => {
    const first = agentRuns(PUBLISH).files;
    const kept = readFileSync(first[0]!, 'utf8');
    const { files } = agentRuns(PUBLISH);
    expect({ files: files.length, first: readFileSync(first[0]!, 'utf8') }).toEqual({ files: 2, first: kept });
  }, 60_000);

  test('a failed run says why, shows no password, keeps no password file and leaves an earlier page as it was', () => {
    agentRuns(PUBLISH);
    const before = readFileSync(join(home, 'Desktop/acme.html'), 'utf8');
    writeFileSync(join(home, 'brain/companies/acme.md'), '---\ntype: company\nnever closed\n');
    const { status, seen, files } = agentRuns(PUBLISH);
    expect({ failed: status !== 0, why: seen.includes('frontmatter'), path: seen.includes('Password file:'), files: files.length, html: readFileSync(join(home, 'Desktop/acme.html'), 'utf8') === before })
      .toEqual({ failed: true, why: true, path: false, files: 1, html: true });
    rmSync(join(home, 'Desktop/acme.html'));
    mkdirSync(join(home, 'Desktop/acme.html'));
    writeFileSync(join(home, 'brain/companies/acme.md'), '# Acme\n\nText.\n');
    const late = agentRuns(PUBLISH);
    expect({ failed: late.status !== 0, why: late.seen.trim().length > 0, password: SECRET_LINE.test(late.seen), files: late.files.length }).toEqual({ failed: true, why: true, password: false, files: 1 });
  }, 60_000);

  test("the user's own password never appears as text in the command", () => {
    const own = /`(IFS= read -rs pw [^`]*)`/.exec(skill)![1]!;
    const { status, seen } = agentRuns(own, ' typed by the user \n');
    expect({ status, shown: seen.includes('typed by the user'), opened: open(' typed by the user ')?.includes('The offsite moved to Friday.') }).toEqual({ status: 0, shown: false, opened: true });
  }, 60_000);
});
