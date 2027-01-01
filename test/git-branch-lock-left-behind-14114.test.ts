/**
 * #14114: a `git commit` killed while it moves the branch leaves `HEAD.lock` and `refs/heads/<branch>.lock`, not only
 * `index.lock`, and `git status` shows nothing wrong.
 *
 * Protects, on PGLite and Postgres: page writes reach Git again once such a lock is proven abandoned, those parked on it by an
 * older version too; a young lock, one with a live holder and one of another branch stay; in a repository with linked worktrees
 * the lock is named and stays; and `gbrain sources refresh` looks for the locks before it writes the incoming files.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bindSource, createGitCoalescingFixture, effectSql, git, gitStates, harden, pageSlug, pass, pauseGitEffects, putPage, release, type CoalescingBrain, type Repo } from './helpers/git-coalescing-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { page, setupRefreshFixture } from './helpers/worktree-refresh-fixture.ts';
import { INDEX_LOCK_GRACE_FOR_TESTS } from '../src/core/persistence/effect-git.ts';
import { processTableBlind } from '../src/core/persistence/index-lock-reclaim.ts';
import { refreshWorktree } from '../src/core/persistence/worktree-refresh.ts';

const fixture = createGitCoalescingFixture('branch-lock');
afterAll(fixture.dispose);

const BRANCH_LOCKS = ['HEAD.lock', 'refs/heads/main.lock'];
const old = INDEX_LOCK_GRACE_FOR_TESTS + 60_000;
const age = (path: string, ms: number) => { const t = (Date.now() - ms) / 1000; utimesSync(path, t, t); };
const leave = (root: string, name: string, ms = old) => { const path = join(root, '.git', name); writeFileSync(path, ''); age(path, ms); return path; };
const until = async (done: () => boolean) => { for (const end = Date.now() + 20_000; !done() && Date.now() < end;) await Bun.sleep(10); expect(done()).toBe(true); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Where the process table can't be read in full (macOS, a container with hidepid) no lock is proven abandoned. */
const provable = processTableBlind() === null;
const errors = async (b: CoalescingBrain) => (await b.engine.executeRaw<{ error_code: string | null }>("SELECT error_code FROM persistence_effects WHERE kind='git' ORDER BY id")).map(r => r.error_code);

for (const backend of testBackends()) {
  if (backend === 'postgres') process.env.GBRAIN_TEST_COALESCE_PG ??= process.env.DATABASE_URL;
  describe(`locks of a killed commit (${backend})`, () => {
    const withQueued = (run: (b: CoalescingBrain, repo: Repo) => Promise<void>) => fixture.withBrain(backend, async b => {
      const repo = fixture.makeRepo(b.home, 'brain');
      harden(repo);
      await bindSource(b.engine, 'default', repo);
      await effectSql(b.engine, "UPDATE persistence_host_bindings SET git_durability='enabled'");
      await pauseGitEffects(b.engine, () => putPage(b.ctx('default'), 1));
      await withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, () => run(b, repo));
    });
    const attempt = async (b: CoalescingBrain) => { await release(b.engine); await pass(b.engine); };
    const pushed = (repo: Repo) => git(repo.remote, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter(name => name.startsWith('notes/'));

    test.skipIf(!provable)('a commit killed while it moves the branch: the next page write clears its locks and reaches the remote', () => withQueued(async (b, repo) => {
      const hook = join(repo.root, '.git', 'hooks', 'reference-transaction'), pids = join(b.home, 'hook-pids');
      writeFileSync(hook, `#!/bin/sh\n[ "$1" = prepared ] || exit 0\necho "$PPID $$" > '${pids}'\nexec sleep 120\n`, { mode: 0o755 });
      const child = spawn('git', ['-C', repo.root, 'commit', '-q', '--allow-empty', '-m', 'interrupted'], { stdio: 'ignore' });
      try {
        await until(() => existsSync(pids) && readFileSync(pids, 'utf8').trim().split(' ').length === 2);
        const killed = readFileSync(pids, 'utf8').trim().split(' ').map(Number);
        for (const pid of killed) process.kill(pid, 'SIGKILL');
        await until(() => !killed.some(alive));
      } finally { child.kill('SIGKILL'); rmSync(hook); }
      const left = BRANCH_LOCKS.map(name => join(repo.root, '.git', name));
      expect(left.map(existsSync)).toEqual([true, true]);
      for (const lock of ['index.lock', ...BRANCH_LOCKS].map(name => join(repo.root, '.git', name)).filter(existsSync)) age(lock, old);
      await attempt(b);
      expect(await gitStates(b.engine)).toEqual({ committed: 1 });
      expect(left.map(existsSync)).toEqual([false, false]);
      expect(pushed(repo)).toEqual([`${pageSlug(1)}.md`]);
    }), 120_000);

    for (const name of BRANCH_LOCKS) test.skipIf(!provable)(`${name}: a young one is waited for, an old one is cleared`, () => withQueued(async (b, repo) => {
      const lock = leave(repo.root, name, 0), head = git(repo.root, 'rev-parse', 'HEAD');
      await attempt(b);
      expect(await errors(b)).toEqual(['git_unavailable']);
      expect([existsSync(lock), git(repo.root, 'rev-parse', 'HEAD')]).toEqual([true, head]);
      age(lock, old);
      await attempt(b);
      expect(await gitStates(b.engine)).toEqual({ committed: 1 });
      expect(existsSync(lock)).toBe(false);
    }), 120_000);

    test.skipIf(!provable)('a page an older version parked on the lock goes with the next one', () => withQueued(async (b, repo) => {
      await effectSql(b.engine, `UPDATE persistence_effects SET state='failed',error_code='targets_parked',data=data||jsonb_build_object('parked',jsonb_build_array(jsonb_build_object('target',$1::text,'error_code','git_unavailable'))) WHERE kind='git'`, [pageSlug(1)]);
      leave(repo.root, 'HEAD.lock');
      await pauseGitEffects(b.engine, () => putPage(b.ctx('default'), 2));
      await attempt(b);
      await attempt(b);
      expect(pushed(repo)).toEqual([1, 2].map(i => `${pageSlug(i)}.md`));
    }), 120_000);

    test.skipIf(!provable)('of more than 100 pages parked on the lock, all go', () => withQueued(async (b, repo) => {
      await pauseGitEffects(b.engine, async () => { for (let i = 3; i <= 104; i++) await putPage(b.ctx('default'), i); });
      await effectSql(b.engine, `UPDATE persistence_effects SET state='failed',error_code='targets_parked',data=data||jsonb_build_object('parked',jsonb_build_array(jsonb_build_object('target',data->>'slug','error_code','git_unavailable'))) WHERE kind='git'`);
      leave(repo.root, 'HEAD.lock');
      await pauseGitEffects(b.engine, () => putPage(b.ctx('default'), 2));
      await attempt(b);
      expect((await errors(b)).filter(code => code === 'targets_parked')).toEqual([]);
      await attempt(b);
      expect(pushed(repo).length).toBe(104);
    }), 180_000);

    test.skipIf(!provable)('a lock that a live process holds, or one in a repository with linked worktrees, stays and is named', () => withQueued(async (b, repo) => {
      const lock = leave(repo.root, 'HEAD.lock'), holder = spawn('sh', ['-c', `exec 9<'${lock}'; exec sleep 120`], { stdio: 'ignore' });
      try {
        await until(() => { try { return readFileSync(`/proc/${holder.pid}/comm`, 'utf8').trim() === 'sleep'; } catch { return false; } });
        await attempt(b);
        expect([await errors(b), existsSync(lock)]).toEqual([['git_index_stale'], true]);
      } finally { holder.kill('SIGKILL'); }
      rmSync(lock);
      git(repo.root, 'worktree', 'add', '-q', '-b', 'side', join(b.home, 'side'));
      leave(repo.root, 'HEAD.lock');
      await attempt(b);
      expect([await errors(b), existsSync(lock)]).toEqual([['git_index_stale'], true]);
      rmSync(lock);
      await attempt(b);
      expect(await gitStates(b.engine)).toEqual({ committed: 1 });
    }), 120_000);

    test('control: the lock of another branch is left alone and stops nothing', () => withQueued(async (b, repo) => {
      const lock = leave(repo.root, 'refs/heads/other.lock');
      await attempt(b);
      expect([await gitStates(b.engine), existsSync(lock)]).toEqual([{ committed: 1 }, true]);
    }), 120_000);

    for (const name of BRANCH_LOCKS) test.skipIf(!provable)(`refresh with ${name}: a young one is refused before a file moves; an old one is cleared and the notes come in`, () => fixture.withBrain(backend, async b => {
      const f = await setupRefreshFixture(b.engine, b.home), before = f.head();
      const target = f.push('alpha/two.md', page('Alpha two', 'The second alpha observation.'));
      const lock = leave(f.root, name, 0);
      await expect(refreshWorktree(b.engine, f.alpha)).rejects.toMatchObject({ code: 'git_index_locked' });
      expect([f.head(), git(f.root, 'status', '--porcelain'), existsSync(join(f.root, 'alpha/two.md')), existsSync(lock)]).toEqual([before, '', false, true]);
      age(lock, old);
      await refreshWorktree(b.engine, f.alpha);
      expect([f.head(), git(f.root, 'status', '--porcelain'), existsSync(lock)]).toEqual([target, '', false]);
    }), 120_000);

    test.skipIf(!provable)('refresh after a killed `git commit -am` clears its index lock with the other two', () => fixture.withBrain(backend, async b => {
      const f = await setupRefreshFixture(b.engine, b.home);
      const target = f.push('alpha/two.md', page('Alpha two', 'The second alpha observation.'));
      const locks = ['index.lock', ...BRANCH_LOCKS].map(name => leave(f.root, name));
      await refreshWorktree(b.engine, f.alpha);
      expect([f.head(), git(f.root, 'status', '--porcelain'), locks.filter(lock => existsSync(lock))]).toEqual([target, '', []]);
    }), 120_000);

    test.skipIf(!provable)('refresh that clears the lock also wakes a page that was parked on it', () => fixture.withBrain(backend, async b => {
      const f = await setupRefreshFixture(b.engine, b.home);
      await effectSql(b.engine, "UPDATE persistence_host_bindings SET git_durability='enabled'");
      await pauseGitEffects(b.engine, () => f.put(f.alpha, 'alpha-saved', page('Alpha saved', 'Saved here.')));
      await effectSql(b.engine, `UPDATE persistence_effects SET state='failed',error_code='targets_parked',data=data||jsonb_build_object('parked',jsonb_build_array(jsonb_build_object('target','alpha-saved','error_code','git_unavailable'))) WHERE kind='git'`);
      const target = f.push('alpha/two.md', page('Alpha two', 'The second alpha observation.'));
      const lock = leave(f.root, 'HEAD.lock');
      await refreshWorktree(b.engine, f.alpha);
      expect([git(f.root, 'merge-base', '--is-ancestor', target, 'HEAD'), existsSync(lock)]).toEqual(['', false]);
      expect((await gitStates(b.engine)).failed ?? 0).toBe(0);
    }), 120_000);
  });
}
