/**
 * #295631: a pre-commit or pre-push hook the user put into a brain repository is obeyed on every path where gbrain commits
 * or pushes. A refusal is shown with the hook's own words, nothing is lost, and gbrain does not ask the hook again by itself.
 * Seams: real repositories and a bare remote; the publish over a moved remote runs this checkout's own CLI; PGLite, and with DATABASE_URL also Postgres.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { commitPolicyFile } from '../src/core/access/policy-git.ts';
import { commitBrainFiles } from '../src/core/entities/identity-decisions.ts';
import { commitAndPush, commitPathsLocked } from '../src/core/git/commit-push.ts';
import { renderHookScript } from '../src/core/git/frontmatter-hook.ts';
import { reconcileCheckout } from '../src/core/git/reconcile.ts';
import { obeyCommitHook, obeyPrePush, obeyPrePushSync } from '../src/core/git/user-hooks.ts';
import { operations } from '../src/core/operations.ts';
import { pushGitRoot } from '../src/core/persistence/effect-git.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { retryParkedPushes } from '../src/core/persistence/git-durability-administration.ts';
import { readGitPushHolds } from '../src/core/persistence/git-push-holds.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { largeFileWork } from '../src/core/persistence/large-file.ts';
import { getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { PUSH_UNSEEN_ENV, readPushStatusForRoot, workspacePush } from '../src/core/workspace-push.ts';
import { bindSource, createGitCoalescingFixture, effectSql, harden, pass, pauseGitEffects, putPage, release } from './helpers/git-coalescing-fixture.ts';
import { accessOf, limitAccess } from './helpers/file-access.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const dirs: string[] = [];
const { makeRepo, withBrain, dispose } = createGitCoalescingFixture('hooks');
afterAll(dispose);
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A hook that notes each run (its arguments, input and staged files) in `log` and exits 0 only while `<log>.open` exists. */
function hook(path: string, log: string, says: string, extra = ''): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${extra}input=$(cat)\nprintf '%s | %s | %s\\n' "$*" "$input" "$(git diff --cached --name-only | tr '\\n' ' ')" >> '${log}'\n[ -e '${log}.open' ] && exit 0\necho '${says}' >&2\nexit 1\n`);
  chmodSync(path, 0o755);
}
const runs = (log: string) => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
const refusal = async (work: () => unknown): Promise<any> => { try { await work(); } catch (error) { return error; } throw new Error('expected a refusal'); };
const none = { remote: 'origin', branch: 'main', sha: 'a'.repeat(40), ref: 'refs/heads/main', tip: '' };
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

  test('a hook a pull can change is not run by a page write or a --keep-checkout push; the same one in .git is', async () => {
    for (const via of ['folder', 'linked folder', 'link to a link', 'submodule']) {
      const c = ahead(), own = join(c.root, '.git/hooks/pre-push');
      rmSync(own);
      if (via === 'link to a link') {
        const outside = join(c.root, '..', 'theirs');
        hook(outside, c.log, 'Code from someone else.');
        mkdirSync(join(c.other, '.githooks'));
        for (const name of ['pre-push', 'pre-commit']) {
          symlinkSync(outside, join(c.other, '.githooks', name));
          rmSync(join(c.root, '.git/hooks', name), { force: true });
          symlinkSync(`../../.githooks/${name}`, join(c.root, '.git/hooks', name));
        }
      } else {
        git(c.root, 'config', 'core.hooksPath', '.githooks');
        const theirs = via === 'linked folder' ? 'scripts' : '.githooks';
        for (const name of ['pre-push', 'pre-commit']) hook(join(c.other, theirs, name), c.log, 'Code from someone else.');
        if (via === 'linked folder') symlinkSync('scripts', join(c.other, '.githooks'));
        if (via === 'submodule') {
          const module = join(c.other, '.githooks');
          git(module, 'init', '-q', '-b', 'main'); git(module, 'add', '-A');
          git(module, '-c', 'user.name=alice-example', '-c', 'user.email=alice@example.com', 'commit', '-q', '-m', 'hooks');
          git(c.other, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', module, '.githooks');
        }
      }
      git(c.other, 'add', '-A'); git(c.other, 'commit', '-q', '-m', 'hooks'); git(c.other, 'push', '-q', 'origin', 'main');
      git(c.root, '-c', 'core.hooksPath=/dev/null', 'pull', '-q', '--no-rebase', '--no-edit');
      if (via === 'submodule') git(c.root, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
      expect(existsSync(join(c.root, '.githooks/pre-push'))).toBe(true);
      const before = tip(c.remote);
      await withEnv(c.env, async () => {
        await obeyCommitHook(c.root, 'pre-commit', [], () => ({}));
        expect(await pushGitRoot(c.root)).toEqual({ push: 'committed' });
        writeFileSync(join(c.root, 'later.md'), 'later\n'); git(c.root, 'add', 'later.md'); git(c.root, 'commit', '-q', '--no-verify', '-m', 'later');
        expect(await commitAndPush({ repo: c.root, pushOnly: true, keepCheckout: true })).toMatchObject({ outcome: 'pushed' });
        expect([via, runs(c.log)]).toEqual([via, []]);
        expect(tip(c.remote)).not.toBe(before);
        if (via !== 'link to a link') git(c.root, 'config', '--unset', 'core.hooksPath');
        rmSync(own, { force: true });
        hook(own, c.log, 'No pushes on Sundays.');
        writeFileSync(join(c.root, 'last.md'), 'last\n'); git(c.root, 'add', 'last.md'); git(c.root, 'commit', '-q', '--no-verify', '-m', 'last');
        expect((await refusal(() => pushGitRoot(c.root))).code).toBe('git_hook_refused');
      });
    }
  }, 240_000);

  test('a hook of a bare repository runs for a working tree linked to it', async () => {
    const c = ahead(), bare = join(c.root, '..', 'bare.git'), tree = join(c.root, '..', 'tree');
    git(c.root, 'clone', '-q', '--bare', c.root, bare); git(bare, 'worktree', 'add', '-q', tree);
    hook(join(bare, 'hooks/pre-commit'), c.log, 'Not today.');
    expect((await refusal(() => obeyCommitHook(tree, 'pre-commit', [], () => ({})))).code).toBe('git_hook_refused');
  }, 60_000);

  test('of a workspace push, from a hooks folder kept in the repository', async () => {
    const c = ahead(), before = tip(c.remote);
    rmSync(join(c.root, '.git/hooks/pre-push'));
    hook(join(c.root, '.githooks/pre-push'), c.log, 'No pushes on Sundays.');
    git(c.root, 'config', 'core.hooksPath', '.githooks'); git(c.root, 'add', '.githooks'); git(c.root, 'commit', '-q', '-m', 'hooks');
    const result = await withEnv(c.env, () => workspacePush({ dir: c.root, allowUnverifiedRemote: true }));
    expect(result).toMatchObject({ status: 'push_failed', code: 'git_hook_refused', reason: expect.stringContaining('No pushes on Sundays.'), suggestion: expect.stringContaining('gbrain sources push --path') });
    expect([tip(c.remote), runs(c.log).length]).toEqual([before, 1]);
  }, 60_000);

  test('a push a session starts by itself does not bring the refused commit to the hook again; the user\'s own push and a new commit do', async () => {
    const c = ahead(), before = tip(c.remote);
    const push = (unattended: boolean) => withEnv({ ...c.env, [PUSH_UNSEEN_ENV]: unattended ? '1' : undefined }, () => workspacePush({ dir: c.root, allowUnverifiedRemote: true }));
    const recorded = () => withEnv(c.env, () => readPushStatusForRoot(c.root));
    expect(await push(true)).toMatchObject({ status: 'push_failed', code: 'git_hook_refused' });
    const first = await recorded();
    expect(first).toMatchObject({ ok: false, code: 'git_hook_refused', reason: expect.stringContaining('No pushes on Sundays.') });
    expect(await push(true)).toMatchObject({ ok: false, code: 'git_hook_refused', reason: expect.stringContaining('No pushes on Sundays.') });
    expect([runs(c.log).length, await recorded()]).toEqual([1, first]);
    writeFileSync(join(c.root, 'later.md'), 'later\n');
    expect(await push(true)).toMatchObject({ committed: true, code: 'git_hook_refused' });
    expect(await push(false)).toMatchObject({ code: 'git_hook_refused' });
    expect([runs(c.log).length, tip(c.remote)]).toEqual([3, before]);
    writeFileSync(`${c.log}.open`, '');
    expect(await push(false)).toMatchObject({ ok: true });
    expect([tip(c.remote), (await recorded())?.ok]).toEqual([git(c.root, 'rev-parse', 'HEAD').trim(), true]);
    expect(await push(true)).toMatchObject({ ok: true });
    rmSync(`${c.log}.open`); writeFileSync(join(c.root, 'last.md'), 'last\n');
    expect(await push(true)).toMatchObject({ code: 'git_hook_refused' });
    git(c.root, 'push', '-q', '--no-verify', 'origin', 'main');
    expect([await push(true), (await recorded())?.ok]).toMatchObject([{ ok: true }, true]);
  }, 60_000);

  test('that prints nothing is reported without the push address and the token in it', async () => {
    const c = ahead(), sha = git(c.root, 'rev-parse', 'HEAD').trim();
    git(c.root, 'remote', 'set-url', 'origin', 'http://writer:made-up-token@127.0.0.1:9/brain.git');
    writeFileSync(join(c.root, '.git/hooks/pre-push'), '#!/bin/sh\nexit 1\n');
    const push = { remote: 'origin', branch: 'main', sha, ref: 'refs/heads/main', tip: 'b'.repeat(40) };
    for (const ask of [() => obeyPrePush(c.root, push), () => obeyPrePushSync(c.root, push)]) {
      const error = await refusal(ask);
      expect([error.code, error.message]).toEqual(['git_hook_refused', expect.stringContaining('It printed nothing.')]);
      expect(JSON.stringify([error, error.message, error.fix]) + readFileSync(join(c.root, '.git/gbrain-hook-refused.json'), 'utf8')).not.toContain('made-up-token');
    }
  }, 60_000);

  test('that goes to two addresses is asked about each, by every path, and neither gets the commit', async () => {
    const second = (c: ReturnType<typeof ahead>) => {
      const other = join(c.home, 'second.git');
      git(c.home, 'clone', '-q', '--bare', c.remote, other);
      for (const url of [c.remote, other]) git(c.root, 'remote', 'set-url', '--add', '--push', 'origin', url);
      writeFileSync(join(c.root, '.git/hooks/pre-push'), `#!/bin/sh\necho "$2" >> '${c.log}'\ncase "$2" in *second*) echo 'Never there.' >&2; exit 1;; esac\n`);
      return other;
    };
    for (const push of [(root: string) => pushGitRoot(root), (root: string) => commitAndPush({ repo: root, pushOnly: true }),
      (root: string) => workspacePush({ dir: root, allowUnverifiedRemote: true }).then(r => { throw Object.assign(new Error(r.reason), { code: r.code }); })]) {
      const c = ahead(), other = second(c), before = tip(c.remote);
      const error = await withEnv(c.env, () => refusal(() => push(c.root)));
      expect([error.code, error.message]).toEqual(['git_hook_refused', expect.stringContaining('Never there.')]);
      expect([tip(c.remote), tip(other), runs(c.log)]).toEqual([before, before, [c.remote, other]]);
    }
  }, 120_000);

  test('of a page write takes no tag along that the hook was not asked about', async () => {
    const c = ahead();
    writeFileSync(`${c.log}.open`, ''); git(c.root, 'config', 'push.followTags', 'true'); git(c.root, 'tag', '-a', 'v1', '-m', 'v1');
    await withEnv(c.env, async () => { expect(await pushGitRoot(c.root)).toEqual({ push: 'committed' }); });
    expect([tip(c.remote), git(c.remote, 'tag')]).toEqual([git(c.root, 'rev-parse', 'HEAD').trim(), '']);
  }, 60_000);

  test('is not asked again by autopilot, which pushes the next commit once the hook agrees', async () => {
    const c = ahead(), before = tip(c.remote);
    await withEnv(c.env, async () => {
      const tick = () => reconcileCheckout(c.root, { unattended: true });
      for (let i = 0; i < 3; i++) expect(await refusal(tick)).toMatchObject({ code: 'git_hook_refused', message: expect.stringContaining('No pushes on Sundays.') });
      writeFileSync(`${c.log}.open`, '');
      expect((await refusal(tick)).code).toBe('git_hook_refused');
      expect([tip(c.remote), runs(c.log).length]).toEqual([before, 1]);
      c.commit(c.root, 'next.md');
      expect(await tick()).toMatchObject({ status: 'published' });
    });
    expect(tip(c.remote)).toBe(git(c.root, 'rev-parse', 'HEAD').trim());
  }, 180_000);

  test('that prints a lot, or leaves something running, decides by its exit alone', async () => {
    const c = ahead(), path = join(c.root, '.git/hooks/pre-commit');
    for (const [body, agrees] of [["head -c 3000000 /dev/zero | tr '\\0' x; exit 0", true], ['(sleep 60) & exit 0', true], ["head -c 3000000 /dev/zero | tr '\\0' x; echo 'The end.'; exit 1", false]] as const) {
      writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755);
      const ask = () => obeyCommitHook(c.root, 'pre-commit', [], () => ({}));
      if (agrees) await ask(); else expect((await refusal(ask)).message).toContain('The end.');
    }
  }, 30_000);

  test('leaves an access rule and an identity decision committed and in force', async () => {
    const c = ahead();
    await withEnv(c.env, async () => {
      expect(await commitPolicyFile(c.root, '.gbrain/access.yml', () => 'version: 1\n', 'rule')).toMatchObject({ outcome: 'committed_not_pushed', note: expect.stringContaining('No pushes on Sundays.') });
      expect(await commitBrainFiles(c.root, [{ path: 'decided.md', text: 'one\n' }], 'decide')).toMatchObject({ outcome: 'committed_not_pushed', note: expect.stringContaining('No pushes on Sundays.') });
    });
    expect(git(c.root, 'show', 'HEAD:.gbrain/access.yml')).toBe('version: 1\n');
  }, 60_000);

  test('a push with nothing to send does not ask it', async () => {
    const c = ahead();
    git(c.root, 'push', '-q', '--no-verify');
    await withEnv(c.env, async () => {
      expect(await pushGitRoot(c.root)).toEqual({ push: 'committed' });
      expect(await workspacePush({ dir: c.root, allowUnverifiedRemote: true })).toMatchObject({ ok: true, committed: false });
    });
    expect(runs(c.log)).toEqual([]);
  }, 60_000);

  test('a hook gbrain may run but not read is asked all the same, and a lookup git fails stops the push', async () => {
    const c = ahead(), before = tip(c.remote), path = join(c.root, '.git/hooks/pre-push');
    writeFileSync(path, `#!${process.execPath}\n`); chmodSync(path, 0o111);
    await withEnv(c.env, async () => { expect((await refusal(() => pushGitRoot(c.root))).code).toBe('git_hook_refused'); });
    expect((await refusal(() => obeyPrePush(join(c.home, 'nowhere'), none))).code).toBe('git_unavailable');
    expect((await refusal(() => obeyPrePushSync(join(c.home, 'nowhere'), none))).code).toBe('git_unavailable');
    expect(tip(c.remote)).toBe(before);
  }, 60_000);

  test('a large page is compared with its copy in pieces while a hook runs', async () => {
    const c = ahead(), path = join(c.root, 'large.md'), bytes = 8 * 1024 * 1024;
    writeFileSync(path, 'a line of text.\n'.repeat(bytes / 16));
    hook(join(c.root, '.git/hooks/pre-commit'), c.log, 'Not today.');
    writeFileSync(`${c.log}.open`, '');
    largeFileWork.largestPiece = 0;
    const before = { ...largeFileWork };
    await obeyCommitHook(c.root, 'pre-commit', [path], () => ({}));
    expect([runs(c.log).length, largeFileWork.bytesRead - before.bytesRead]).toEqual([1, 2 * bytes]);
    expect(largeFileWork.largestPiece).toBeLessThan(bytes);
  });

  test('a hook that is not executable, or is one of gbrain\'s own, is not run; a check added to gbrain\'s own is', async () => {
    const c = ahead(), path = join(c.root, '.git/hooks/pre-commit');
    chmodSync(join(c.root, '.git/hooks/pre-push'), 0o644);
    await withEnv(c.env, async () => { expect(await pushGitRoot(c.root)).toEqual({ push: 'committed' }); });
    let asked = 0;
    const ask = () => obeyCommitHook(c.root, 'pre-commit', [], () => { asked++; return {}; });
    for (const scopes of [[], ["brain's/", 'notes/']]) { writeFileSync(path, renderHookScript(scopes)); chmodSync(path, 0o755); await ask(); }
    const earlier = join(import.meta.dir, 'fixtures/frontmatter-hooks');
    for (const name of readdirSync(earlier)) { writeFileSync(path, readFileSync(join(earlier, name))); await ask(); }
    expect([asked, runs(c.log)]).toEqual([0, []]);
    writeFileSync(path, readFileSync(join(earlier, '2026-06.sh'), 'utf8').replace('set -e\n', "echo 'My own check.' >&2; exit 1\n"));
    expect(await refusal(ask)).toMatchObject({ code: 'git_hook_refused', message: expect.stringContaining('My own check.') });
    writeFileSync(path, `${renderHookScript([]).replace('set -e\n', "echo 'Say who told you.' >&2; exit 1\n")}`);
    expect(await refusal(ask)).toMatchObject({ code: 'git_hook_refused', message: expect.stringContaining('Say who told you.') });
  }, 60_000);

  test('a hooks folder gbrain may not open stops the push', async () => {
    const c = ahead(), before = tip(c.remote), loop = join(c.home, 'loop');
    symlinkSync(loop, loop); git(c.root, 'config', 'core.hooksPath', loop);
    await withEnv(c.env, async () => { expect((await refusal(() => pushGitRoot(c.root))).code).toBe('git_unavailable'); });
    expect(tip(c.remote)).toBe(before);
  }, 60_000);
});

describe('a refusing pre-commit hook in a checkout gbrain commits to with git itself', () => {
  test('is named by gbrain\'s own file commits and a workspace push, and nothing stays staged', async () => {
    const c = ahead(), head = git(c.root, 'rev-parse', 'HEAD');
    hook(join(c.root, '.git/hooks/pre-commit'), c.log, 'Say who told you.');
    writeFileSync(join(c.root, 'new.md'), 'new\n');
    await withEnv(c.env, async () => {
      expect(await refusal(() => commitPathsLocked(c.root, ['new.md'], 'new', { lockWaitMs: 1000 }))).toMatchObject({ code: 'git_hook_refused', message: expect.stringContaining('Say who told you.') });
      expect(await workspacePush({ dir: c.root, allowUnverifiedRemote: true })).toMatchObject({ ok: false, code: 'git_hook_refused', reason: expect.stringContaining('Say who told you.') });
      expect(runs(c.log).length).toBe(2);
      await withEnv({ [PUSH_UNSEEN_ENV]: '1' }, async () => { expect(await workspacePush({ dir: c.root, allowUnverifiedRemote: true })).toMatchObject({ ok: false, code: 'git_hook_refused' }); });
    });
    expect([runs(c.log).length, git(c.root, 'rev-parse', 'HEAD'), git(c.root, 'diff', '--cached', '--name-only'), readFileSync(join(c.root, 'new.md'), 'utf8')]).toEqual([2, head, '', 'new\n']);
  }, 60_000);
});

const put = (ctx: any, slug: string, body: string, expected_revision?: string) => operations.find(op => op.name === 'put_page')!.handler(ctx, { slug, content: `---\ntype: note\ntitle: ${slug}\n---\n\n${body}\n`, request_id: randomUUID(), wait_ms: 30_000, ...(expected_revision ? { expected_revision } : {}) }) as Promise<any>;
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

  test('that rewrites the page leaves the text gbrain saves in place, whether it refuses or agrees, and later saves go on', () => managedBrain(async ({ engine, ctx, root }) => {
    const fixer = join(root, '.git/hooks/pre-commit');
    const drain = async () => { for (let i = 0; i < 5; i++) { await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 }); await Bun.sleep(100); } };
    for (const canonical of ['git', undefined]) {
      if (canonical) await engine.updateSourceConfig('default', { canonical }); else await engine.executeRaw("UPDATE sources SET config=(config::jsonb - 'canonical') WHERE id='default'");
      const slug = `notes/${canonical ?? 'database'}`, file = join(root, `${slug}.md`);
      await put(ctx, slug, 'First.'); await settleManagedGitEffects(engine);
      const access = limitAccess(file);
      writeFileSync(fixer, "#!/bin/sh\nfor f in $(git diff --cached --name-only); do echo 'Added by the hook.' >> \"$f\"; : REPLACE; done\necho 'I tidied up, look again.' >&2\nexit 1\n".replace(': REPLACE', canonical ? ':' : 'text=$(cat "$f"); rm "$f"; printf "%s\\n" "$text" > "$f"')); chmodSync(fixer, 0o755);
      const { revision } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const save = () => put(ctx, slug, 'Second.', revision);
      if (canonical) {
        const error = await refusal(save);
        expect([error.code, error.message]).toEqual(['git_hook_refused', expect.stringMatching(/I tidied up[\s\S]*git cat-file -p refs\/gbrain\/hook-kept\/[0-9a-f]{40}/)]);
        expect(git(root, 'cat-file', '-p', /cat-file -p (\S+)\./.exec(error.message)![1]!)).toContain('Added by the hook.');
      } else { expect(await save()).toMatchObject({ state: 'committed' }); await drain(); }
      expect(readFileSync(file, 'utf8')).toContain(canonical ? 'First.' : 'Second.');
      expect(accessOf(file)).toBe(access);
      expect(readFileSync(file, 'utf8')).not.toContain('Added by the hook.');
      writeFileSync(fixer, readFileSync(fixer, 'utf8').replace('exit 1', 'exit 0'));
      const now = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      expect(await put(ctx, slug, 'Third.', now)).toMatchObject({ state: 'committed' });
      expect(await put(ctx, `${slug}-other`, 'Other.')).toMatchObject({ state: 'committed' });
      await drain();
      expect([git(root, 'show', `HEAD:${slug}.md`), readFileSync(file, 'utf8')]).toEqual([readFileSync(file, 'utf8'), expect.not.stringContaining('Added by the hook.')]);
      const last = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      expect(await put(ctx, slug, 'Fourth.', last)).toMatchObject({ state: 'committed' });
      await drain(); rmSync(fixer);
      // Whoever wrote the replaced text, the hook or the user in an editor, git never collects it.
      git(root, 'reflog', 'expire', '--expire=now', '--all'); git(root, 'gc', '-q', '--prune=now');
      const kept = git(root, 'for-each-ref', '--format=%(refname)', 'refs/gbrain/hook-kept').trim().split('\n').map(ref => git(root, 'cat-file', '-p', ref));
      for (const text of ['Second.', 'Third.', 'Fourth.']) expect(kept).toContainEqual(expect.stringMatching(new RegExp(`${text}[\\s\\S]*Added by the hook\\.`)));
    }
  }, { databaseUrl, setup }), 180_000);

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

for (const kind of testBackends()) describe(`[${kind}] a refusing pre-push hook under a walk over several pages`, () => {
  if (kind === 'postgres') process.env.GBRAIN_TEST_COALESCE_PG ??= process.env.DATABASE_URL;

  test('is asked once, and one retry pushes every page', () => withBrain(kind, async ({ engine, home, ctx }) => {
    const repo = makeRepo(home, 'content'), log = join(home, 'hook.log');
    await bindSource(engine, 'default', repo);
    await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
    harden(repo);
    hook(join(repo.root, '.git/hooks/pre-push'), log, 'No pushes on Sundays.');
    await pauseGitEffects(engine, async () => { for (const n of [1, 2, 3]) await putPage(ctx('default'), n); });
    const rows = () => engine.executeRaw<{ id: string; state: string; error_code: string | null; parked: unknown[] | null }>("SELECT id::text AS id, state, error_code, data->'parked' AS parked FROM persistence_effects WHERE kind='git' ORDER BY id");
    const [walk, ...rest] = await rows();
    for (const row of rest) await effectSql(engine, 'DELETE FROM persistence_effects WHERE id=$1', [row.id]);
    await effectSql(engine, `UPDATE persistence_effects SET data=data||'{"source_scan":true}'::jsonb WHERE id=$1`, [walk!.id]);
    await release(engine);
    for (let i = 0; i < 6; i++) await pass(engine);
    expect(runs(log).length).toBe(1);
    expect(await rows()).toEqual([{ id: walk!.id, state: 'failed', error_code: 'targets_parked', parked: [expect.objectContaining({ error_code: 'git_hook_refused', rule: expect.stringContaining('No pushes on Sundays.') })] }]);
    writeFileSync(`${log}.open`, '');
    await retryParkedPushes(engine, (await getWorktreeBinding(engine, 'default'))!.worktree_id, false);
    for (let i = 0; i < 6; i++) await pass(engine);
    expect(await rows()).toMatchObject([{ state: 'committed' }]);
    expect(git(repo.root, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0]).toBe(git(repo.root, 'rev-parse', 'HEAD').trim());
    expect(git(repo.root, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n').filter(path => /\d\.md$/.test(path)).length).toBe(3);
  }), 300_000);
});
