/**
 * `gbrain sources harden` backs up a post-commit hook it finds (one gbrain did
 * not write) before installing its own, and `sources unharden` / `sources
 * remove` / `bootstrap uninstall` put that hook back. Git runs only executable
 * hooks, so the hook must come back with the mode it had, or it silently stops
 * running. Real git against a local bare remote; HOME and GBRAIN_HOME in a
 * temp dir; no cron, no push probe.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, existsSync, statSync, readFileSync, chmodSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { hardenBrainRepo, unhardenBrainRepo } from '../src/core/brain-repo-durability.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'protocol.file.allow=always', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8',
  }).trim();
}

let root: string;
let work: string;
let oldHome: string | undefined;
let oldGbrainHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hook-restore-'));
  oldHome = process.env.HOME; oldGbrainHome = process.env.GBRAIN_HOME;
  process.env.HOME = mkdtempSync(join(root, 'home-'));
  process.env.GBRAIN_HOME = process.env.HOME;
  process.env.GBRAIN_GIT_ALLOW_FILE_TRANSPORT = '1';
  const bare = mkdtempSync(join(root, 'origin-')) + '.git';
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
  work = mkdtempSync(join(root, 'work-'));
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'clone', '-q', bare, work], { stdio: 'ignore' });
  git(work, 'config', 'user.email', 'alice@example.invalid');
  git(work, 'config', 'user.name', 'alice-example');
  writeFileSync(join(work, 'README.md'), 'init\n');
  git(work, 'add', 'README.md'); git(work, 'commit', '-qm', 'init'); git(work, 'push', '-q', 'origin', 'main');
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  if (oldGbrainHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = oldGbrainHome;
  delete process.env.GBRAIN_GIT_ALLOW_FILE_TRANSPORT;
  rmSync(root, { recursive: true, force: true });
});

describe('unharden puts back the post-commit hook it replaced', () => {
  test('the user hook comes back executable and runs on the next commit', async () => {
    const hook = join(work, '.git', 'hooks', 'post-commit');
    const ran = join(root, 'user-hook-ran');
    writeFileSync(hook, `#!/bin/sh\necho ran >> '${ran}'\n`);
    chmodSync(hook, 0o755);

    await hardenBrainRepo({ repoPath: work, sourceId: 'notes', installCron: false, verify: false });
    expect(readFileSync(hook, 'utf-8')).not.toContain(ran); // gbrain's hook is in place
    const steps = await unhardenBrainRepo({ repoPath: work, sourceId: 'notes' });
    expect(steps.find(s => s.step === 'hook')?.status).toBe('fixed');

    expect(readFileSync(hook, 'utf-8')).toContain(ran);
    expect(statSync(hook).mode & 0o777).toBe(0o755);
    expect(existsSync(hook + '.bak')).toBe(false);
    git(work, 'commit', '-q', '--allow-empty', '-m', 'after unharden');
    expect(existsSync(ran)).toBe(true);
  });

  test('a hook the user kept non-executable stays non-executable', async () => {
    const hook = join(work, '.git', 'hooks', 'post-commit');
    writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    chmodSync(hook, 0o640);
    await hardenBrainRepo({ repoPath: work, sourceId: 'notes', installCron: false, verify: false });
    await unhardenBrainRepo({ repoPath: work, sourceId: 'notes' });
    expect(statSync(hook).mode & 0o777).toBe(0o640);
  });
});
