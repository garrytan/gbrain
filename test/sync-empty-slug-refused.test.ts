/**
 * Managed sync skipped a committed Markdown file whose name gives no slug
 * (`🎉.md`, `!!!.md`) without a word: exit 0, nothing pending, page missing,
 * while a plain-directory source refuses the same file visibly. The pass now
 * names it as a per-file refusal (the #5032 channel), so `gbrain sync` prints
 * it and the user can rename it. Runs the real CLI against a scratch PGLite
 * brain and a local Git repo.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

describe('managed sync names a file whose name gives no slug', () => {
  test('🎉.md and !!!.md are refused by name, the rest imports, a rerun stays quiet', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-empty-slug-'));
    roots.push(root);
    const home = join(root, 'home');
    mkdirSync(home);
    const env = { HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
    const repo = join(root, 'repo');
    mkdirSync(join(repo, 'notes'), { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    for (const [k, v] of [['user.name', 'Example'], ['user.email', 'example@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(repo, 'config', k, v);
    writeFileSync(join(repo, '🎉.md'), '---\ntitle: Party\n---\nParty body\n');
    writeFileSync(join(repo, '!!!.md'), 'Bang body\n');
    writeFileSync(join(repo, 'normal-example.md'), 'Plain page\n');
    writeFileSync(join(repo, 'notes', 'idea-example.md'), 'An idea\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'pages');

    expect((await runCli(['init', '--pglite', '--no-embedding', '--json'], { env })).exitCode).toBe(0);
    expect((await runCli(['sources', 'add', 'notes-example', '--path', repo], { env })).exitCode).toBe(0);

    const first = await runCli(['sync', '--source', 'notes-example', '--no-embed', '--no-pull'], { env });
    expect(first.exitCode).toBe(0);
    const out = first.stdout + first.stderr;
    for (const name of ['🎉.md', '!!!.md']) {
      expect(out).toContain(`Refused invalid_params: ${name} has no letter or digit to build a page slug from; sync skipped it.`);
    }
    expect(out).toContain('Rename it to a name with a letter or digit and commit, then run gbrain sync --source notes-example');

    for (const slug of ['normal-example', 'notes/idea-example']) {
      expect((await runCli(['get', slug, '--source', 'notes-example'], { env })).exitCode).toBe(0);
    }

    const second = await runCli(['sync', '--source', 'notes-example', '--no-embed', '--no-pull', '--json'], { env });
    expect(second.exitCode).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({ added: 0, modified: 0, deleted: 0 });
  }, 300_000);
});
