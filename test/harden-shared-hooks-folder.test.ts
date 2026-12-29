/**
 * With one `core.hooksPath` for every repository, Git runs the post-commit hook of `gbrain sources harden` in all of them.
 * The hook pushes only a repository harden set up. Real CLI, real temp repositories with local bare remotes, a temp HOME.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupStillOn, hardenBrainRepo, isDurabilityHardened, isDurabilityHardenedAsync, teardownDeletedSourceDurability, unhardenBrainRepo } from '../src/core/brain-repo-durability.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-shared-hooks-')));
const home = join(dir, 'home'), shared = join(home, 'git-hooks');
const identity = { GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid' };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** The call the hook makes, from the repository Git runs it in. */
const hookPush = (root: string, ...scan: string[]) => runCli(['git', 'commit-push', '--push-only', '--require-clean', ...scan], { cwd: root, home, env: identity });
const onRemote = (name: string) => git(join(dir, `${name}.git`), 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean);

/** A repository with a pushed main and a commit on a branch nobody pushed. */
function repo(name: string): string {
  const remote = join(dir, `${name}.git`), root = join(dir, name);
  const commit = (file: string, text: string) => { writeFileSync(join(root, file), text); git(root, 'add', '-A'); git(root, 'commit', '-qm', file); };
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  commit('README.md', `${name}\n`);
  git(root, 'remote', 'add', 'origin', remote); git(root, 'push', '-q', '-u', 'origin', 'main');
  git(root, 'checkout', '-q', '-b', 'draft');
  commit('plan.md', 'Alice Example leaves in May.\n');
  return root;
}

let brain: string;
beforeAll(async () => {
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(home, '.gitconfig'), `[core]\n\thooksPath = ${shared}\n`);
  brain = repo('brain');
  await withEnv({ HOME: home, GBRAIN_HOME: home, XDG_CONFIG_HOME: undefined, GIT_CONFIG_GLOBAL: undefined },
    async () => hardenBrainRepo({ repoPath: brain, sourceId: 'notes', installCron: false, verify: false }));
  expect(readFileSync(join(shared, 'post-commit'), 'utf8')).toContain('git commit-push --push-only --require-clean --scan-secrets');
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test.each([['other', ['--scan-secrets']], ['other-older-hook', []]])('the hook pushes nothing in %s, which harden never set up, and logs why (%j)', async (name, scan) => {
  const other = repo(name);
  const result = await hookPush(other, ...scan);
  expect({ remote: onRemote(name), code: result.exitCode }).toEqual({ remote: ['main'], code: 1 });
  expect(result.stderr).toContain('checkout_not_a_source');
  expect(readFileSync(join(home, '.gbrain', 'brain-push.log'), 'utf8')).toContain(`nothing pushed, not set up with gbrain sources harden: ${other}\n`);
}, 60_000);

test('the repository harden set up is still pushed, also from a linked worktree', async () => {
  expect((await hookPush(brain, '--scan-secrets')).exitCode).toBe(0);
  expect(onRemote('brain')).toEqual(['draft', 'main']);
  const linked = join(dir, 'brain-linked');
  git(brain, 'worktree', 'add', '-q', '-b', 'linked', linked);
  writeFileSync(join(linked, 'linked.md'), 'linked\n'); git(linked, 'add', '-A'); git(linked, 'commit', '-qm', 'linked');
  expect((await hookPush(linked, '--scan-secrets')).exitCode).toBe(0);
  expect(onRemote('brain')).toEqual(['draft', 'linked', 'main']);
}, 60_000);

test('a clone of a hardened brain, which has the helper script and no mark, is still pushed', async () => {
  const clone = repo('clone');
  mkdirSync(join(clone, 'scripts')); writeFileSync(join(clone, 'scripts', 'brain-commit-push.sh'), '#!/bin/sh\n');
  git(clone, 'add', '-A'); git(clone, 'commit', '-qm', 'helper');
  expect((await hookPush(clone, '--scan-secrets')).exitCode).toBe(0);
  expect(onRemote('clone')).toEqual(['draft', 'main']);
}, 60_000);

test('the same push typed by hand works in any repository', async () => {
  const other = repo('by-hand');
  expect((await runCli(['git', 'commit-push', '--push-only'], { cwd: other, home, env: identity })).exitCode).toBe(0);
  expect(onRemote('by-hand')).toEqual(['draft', 'main']);
}, 60_000);

test.each(['unhardened', 'removed'])('a brain that was %s is not pushed by the shared hook, also when another brain sets it up again, and harden takes it up again', async (how) => {
  const mine = repo(how), sourceId = `was-${how}`;
  const run = <T>(fn: () => Promise<T>) => withEnv({ HOME: home, GBRAIN_HOME: home, XDG_CONFIG_HOME: undefined, GIT_CONFIG_GLOBAL: undefined }, fn);
  const harden = (repoPath: string, id: string) => run(async () => { await hardenBrainRepo({ repoPath, sourceId: id, installCron: false, verify: false }); });
  await harden(mine, sourceId);
  expect(git(mine, 'status', '--porcelain')).toContain('scripts/');
  git(mine, 'add', '-A'); git(mine, 'commit', '-qm', 'helper');
  await run(async () => { if (how === 'removed') await teardownDeletedSourceDurability(sourceId, mine); else await unhardenBrainRepo({ repoPath: mine, sourceId }); });
  // The shared hook stays for the other brain, and what gbrain says about this one is what the hook does.
  expect(readFileSync(join(shared, 'post-commit'), 'utf8')).toContain('--push-only --require-clean');
  expect(await run(async () => [backupStillOn(mine, sourceId), isDurabilityHardened(mine), isDurabilityHardened(brain)])).toEqual([null, false, true]);
  expect(await run(async () => [await isDurabilityHardenedAsync(mine), await isDurabilityHardenedAsync(brain)])).toEqual([false, true]);
  expect((await hookPush(mine, '--scan-secrets')).exitCode).toBe(1);
  await harden(brain, 'notes');
  expect(readFileSync(join(shared, 'post-commit'), 'utf8')).toContain('--push-only --require-clean');
  const result = await hookPush(mine, '--scan-secrets');
  expect({ remote: onRemote(how), code: result.exitCode }).toEqual({ remote: ['main'], code: 1 });
  expect(result.stderr).toContain('checkout_not_a_source');
  expect((await hookPush(brain, '--scan-secrets')).exitCode).toBe(0);
  expect((await runCli(['git', 'commit-push', '--push-only'], { cwd: mine, home, env: identity })).exitCode).toBe(0);
  expect(onRemote(how)).toEqual(['draft', 'main']);
  await harden(mine, sourceId);
  writeFileSync(join(mine, 'later.md'), 'later\n'); git(mine, 'add', '-A'); git(mine, 'commit', '-qm', 'later');
  expect((await hookPush(mine, '--scan-secrets')).exitCode).toBe(0);
  expect(git(join(dir, `${how}.git`), 'rev-parse', 'draft')).toBe(git(mine, 'rev-parse', 'HEAD'));
}, 60_000);
