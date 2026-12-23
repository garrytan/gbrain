/**
 * #295631: a pre-commit or pre-push hook the user put into a brain repository is obeyed on every path where gbrain commits
 * or pushes. A refusal is shown with the hook's own words, nothing is lost, and gbrain does not ask the hook again by itself.
 * Seams: real repositories and a bare remote; the publish over a moved remote runs this checkout's own CLI; PGLite, and with DATABASE_URL also Postgres.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { commitAndPush } from '../src/core/git/commit-push.ts';
import { obeyUserHook, obeyUserHookSync } from '../src/core/git/user-hooks.ts';
import { operations } from '../src/core/operations.ts';
import { pushGitRoot } from '../src/core/persistence/effect-git.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { retryParkedPushes } from '../src/core/persistence/git-durability-administration.ts';
import { readGitPushHolds } from '../src/core/persistence/git-push-holds.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { workspacePush } from '../src/core/workspace-push.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A hook that notes each run (its arguments, input and staged files) in `log` and exits 0 only while `<log>.open` exists. */
function hook(path: string, log: string, says: string, extra = ''): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${extra}input=$(cat)\nprintf '%s | %s | %s\\n' "$*" "$input" "$(git diff --cached --name-only | tr '\\n' ' ')" >> '${log}'\n[ -e '${log}.open' ] && exit 0\necho '${says}' >&2\nexit 1\n`);
  chmodSync(path, 0o755);
}
const runs = (log: string) => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
const refusal = async (work: () => unknown): Promise<any> => { try { await work(); } catch (error) { return error; } throw new Error('expected a refusal'); };
const tip = (remote: string) => git(remote, 'rev-parse', 'main').trim();

/** A checkout one commit ahead of a bare remote, with a refusing pre-push hook in its hooks folder. */
function ahead() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-hooks-'))); dirs.push(home);
  const remote = join(home, 'remote.git'), root = join(home, 'brain'), other = join(home, 'other'), cli = join(home, 'gbrain-child'), log = join(home, 'hook.log');
  writeFileSync(cli, `#!/bin/sh\nexec '${process.execPath}' '${resolve(import.meta.dir, '../src/cli.ts')}' "$@"\n`); chmodSync(cli, 0o700);
  git(home, 'init', '-q', '--bare', '-b', 'main', remote);
  mkdirSync(root); git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Example Writer'); git(root, 'config', 'user.email', 'writer@example.invalid');
  const commit = (at: string, name: string) => { writeFileSync(join(at, name), `${name}\n`); git(at, 'add', name); git(at, 'commit', '-q', '-m', name); };
  commit(root, 'initial.md');
  git(root, 'remote', 'add', 'origin', remote); git(root, 'push', '-q', '-u', 'origin', 'main');
  git(home, 'clone', '-q', remote, other);
  git(other, 'config', 'user.name', 'Example Writer'); git(other, 'config', 'user.email', 'writer@example.invalid');
  commit(root, 'plan.md');
  hook(join(root, '.git/hooks/pre-push'), log, 'No pushes on Sundays.');
  const env = { GBRAIN_HOME: home, GBRAIN_JOB_CHILD_CLI: cli, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' };
  return { home, remote, root, other, log, env, commit };
}

describe('a refusing pre-push hook stops the push, says why, and keeps the commits', () => {
  test('of a page write', async () => {
    const c = ahead(), before = tip(c.remote), head = git(c.root, 'rev-parse', 'HEAD').trim();
    await withEnv(c.env, async () => {
      const error = await refusal(() => pushGitRoot(c.root));
      expect([error.code, error.message]).toEqual(['git_hook_refused', expect.stringContaining('No pushes on Sundays.')]);
      expect(runs(c.log)).toEqual([expect.stringContaining(`origin ${c.remote} | refs/heads/main ${head} refs/heads/main ${before}`)]);
      expect([tip(c.remote), git(c.root, 'rev-parse', 'HEAD').trim()]).toEqual([before, head]);
      writeFileSync(`${c.log}.open`, '');
      expect(await pushGitRoot(c.root)).toEqual({ push: 'committed' });
    });
    expect(tip(c.remote)).toBe(head);
  }, 60_000);

  test('of a page write over a remote that moved', async () => {
    const c = ahead();
    c.commit(c.other, 'theirs.md'); git(c.other, 'push', '-q', 'origin', 'main');
    const before = tip(c.remote);
    await withEnv(c.env, async () => {
      const error = await refusal(() => pushGitRoot(c.root));
      expect([error.code, error.message]).toEqual(['git_hook_refused', expect.stringContaining('No pushes on Sundays.')]);
    });
    expect([tip(c.remote), runs(c.log).length]).toEqual([before, 1]);
  }, 120_000);

  test('of gbrain git commit-push, with and without --keep-checkout', async () => {
    for (const keepCheckout of [false, true]) {
      const c = ahead(), before = tip(c.remote);
      await withEnv(c.env, async () => {
        const error = await refusal(() => commitAndPush({ repo: c.root, pushOnly: true, keepCheckout }));
        expect([error.code, error.message]).toEqual(['git_hook_refused', expect.stringContaining('No pushes on Sundays.')]);
        expect([tip(c.remote), runs(c.log).length]).toEqual([before, 1]);
        writeFileSync(`${c.log}.open`, '');
        expect(await commitAndPush({ repo: c.root, pushOnly: true, keepCheckout })).toMatchObject({ outcome: 'pushed' });
      });
    }
  }, 120_000);

  test('of a workspace push, from a hooks folder kept in the repository', async () => {
    const c = ahead(), before = tip(c.remote);
    rmSync(join(c.root, '.git/hooks/pre-push'));
    hook(join(c.root, '.githooks/pre-push'), c.log, 'No pushes on Sundays.');
    git(c.root, 'config', 'core.hooksPath', '.githooks'); git(c.root, 'add', '.githooks'); git(c.root, 'commit', '-q', '-m', 'hooks');
    const result = await withEnv(c.env, () => workspacePush({ dir: c.root, allowUnverifiedRemote: true }));
    expect(result).toMatchObject({ status: 'push_failed', reason: expect.stringContaining('No pushes on Sundays.') });
    expect([tip(c.remote), runs(c.log).length]).toEqual([before, 1]);
  }, 60_000);

  test('a hook gbrain may run but not read is asked all the same, and a lookup git fails stops the push', async () => {
    const c = ahead(), before = tip(c.remote), path = join(c.root, '.git/hooks/pre-push');
    writeFileSync(path, `#!${process.execPath}\n`); chmodSync(path, 0o111);
    await withEnv(c.env, async () => { expect((await refusal(() => pushGitRoot(c.root))).code).toBe('git_hook_refused'); });
    expect((await refusal(() => obeyUserHook(join(c.home, 'nowhere'), 'pre-push', () => ({})))).code).toBe('git_unavailable');
    expect((await refusal(() => obeyUserHookSync(join(c.home, 'nowhere'), 'pre-push'))).code).toBe('git_unavailable');
    expect(tip(c.remote)).toBe(before);
  }, 60_000);

  test('a hook that is not executable, or is one of gbrain\'s own, is not run', async () => {
    const c = ahead(), path = join(c.root, '.git/hooks/pre-push');
    chmodSync(path, 0o644);
    await withEnv(c.env, async () => { expect(await pushGitRoot(c.root)).toEqual({ push: 'committed' }); });
    c.commit(c.root, 'later.md');
    hook(path, c.log, 'gbrain', '# gbrain commit guard (test)\n');
    await withEnv(c.env, async () => { expect(await pushGitRoot(c.root)).toEqual({ push: 'committed' }); });
    expect(runs(c.log)).toEqual([]);
  }, 60_000);
});

const put = (ctx: any, slug: string, body: string) => operations.find(op => op.name === 'put_page')!.handler(ctx, { slug, content: `---\ntype: note\ntitle: ${slug}\n---\n\n${body}\n`, request_id: randomUUID(), wait_ms: 30_000 }) as Promise<any>;
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, 'README.md'), 'notes\n'); durableGitRepo(root, ['README.md']); };

for (const backend of testBackends()) describe(`[${backend}] a refusing pre-commit hook`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  test('refuses the save on a git-canonical source, and the same save works once the hook allows it', () => managedBrain(async ({ engine, ctx, root }) => {
    await engine.updateSourceConfig('default', { canonical: 'git' });
    const log = join(root, '..', 'hook.log'), head = git(root, 'rev-parse', 'HEAD');
    hook(join(root, '.git/hooks/pre-commit'), log, 'Say who told you.');
    const error = await refusal(() => put(ctx, 'notes/plan', 'The plan.'));
    expect([error.code, error.message]).toEqual(['git_hook_refused', expect.stringContaining('Say who told you.')]);
    const remote = await refusal(() => put({ ...ctx, remote: true, viaSubagent: false }, 'notes/plan', 'The plan.'));
    expect([remote.code, remote.message]).toEqual(['git_hook_refused', expect.stringContaining('Say who told you.')]);
    expect(runs(log)).toEqual([expect.stringMatching(/plan/), expect.stringMatching(/\| notes\/plan\.md$/)]);
    expect([git(root, 'rev-parse', 'HEAD'), git(root, 'status', '--porcelain'), existsSync(join(root, 'notes/plan.md'))]).toEqual([head, '', false]);
    writeFileSync(`${log}.open`, '');
    expect(await put(ctx, 'notes/plan', 'The plan.')).toMatchObject({ state: 'committed' });
    expect(git(root, 'show', 'HEAD:notes/plan.md')).toContain('The plan.');
  }, { databaseUrl, setup }), 120_000);

  test('leaves the page and its file as saved elsewhere, holds the commit once, and names itself', () => managedBrain(async ({ engine, ctx, root }) => {
    const log = join(root, '..', 'hook.log'), head = git(root, 'rev-parse', 'HEAD');
    hook(join(root, '.git/hooks/pre-commit'), log, 'Say who told you.');
    expect(await put(ctx, 'notes/plan', 'The plan.')).toMatchObject({ state: 'committed' });
    for (let i = 0; i < 100; i++) {
      await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
      if ((await readGitPushHolds(engine)).some(hold => hold.parked)) break;
      await Bun.sleep(50);
    }
    const [hold] = await readGitPushHolds(engine);
    expect(hold).toMatchObject({ parked: 1, retrying: 0, codes: ['git_hook_refused'], fix: { ask_user: true } });
    expect(await engine.executeRaw("SELECT data->'parked'->0->>'rule' AS said FROM persistence_effects WHERE kind='git'")).toEqual([{ said: expect.stringContaining('Say who told you.') }]);
    await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
    expect(runs(log).length).toBe(1);
    expect([git(root, 'rev-parse', 'HEAD'), readFileSync(join(root, 'notes/plan.md'), 'utf8')]).toEqual([head, expect.stringContaining('The plan.')]);
    writeFileSync(`${log}.open`, '');
    await retryParkedPushes(engine, (await getWorktreeBinding(engine, 'default'))!.worktree_id, false);
    await settleManagedGitEffects(engine);
    expect(git(root, 'show', 'HEAD:notes/plan.md')).toContain('The plan.');
  }, { databaseUrl, setup }), 120_000);
});
