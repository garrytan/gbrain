/**
 * Protects: a file only this machine has (ignored by .gitignore) at a path the incoming commits also hold is never
 * overwritten when gbrain moves a checkout. The move stops, names the file, and the next one goes through once the file is
 * moved; a push that was asked for still lands. A file that already holds the incoming content blocks nothing.
 * Fails when: any path runs a merge, pull, reset or checkout without --no-overwrite-ignore, or reports success for it.
 * Real seams: real git against local bare repositories, the real CLI, the real upgrade step and the real helper script.
 * Engines: PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { checkSyncFailures } from '../src/commands/doctor/checks/sync-failures.ts';
import { resetUpstream } from '../src/commands/sources-reset-upstream.ts';
import { reconcileCheckout } from '../src/core/git/reconcile.ts';
import { upgradeClone } from '../src/commands/upgrade-clone.ts';
import { renderCommitPushHelper } from '../src/core/brain-repo-durability.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { CHECKOUT_BLOCKED_EXIT_CODE } from '../src/core/exit-codes.ts';
import { divergenceSafePull, GitOperationError, pullRepo } from '../src/core/git-remote.ts';
import { refreshWorktree } from '../src/core/persistence/worktree-refresh.ts';
import { pathologicalArms } from './pathological/harness.ts';
import { gitIn, md, withProbeEngine, withProbeRepo } from './pathological/s-blockers-fixture.ts';
import { withEnv } from './helpers/with-env.ts';
import { withRefreshFixture } from './helpers/worktree-refresh-fixture.ts';

const REPO = resolve(import.meta.dir, '..');
const FILE = 'notes/plan.local.md', MINE = 'never saved anywhere else\n', THEIRS = 'incoming\n';
const base = mkdtempSync(join(tmpdir(), 'gbrain-keep-ignored-'));
const ENV = { GBRAIN_HOME: base, HOME: base, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(base, 'gitconfig'), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined };
beforeAll(() => writeFileSync(ENV.GIT_CONFIG_GLOBAL, '[user]\n\tname = Alice Example\n\temail = alice@example.com\n[protocol "file"]\n\tallow = always\n'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...ENV } as NodeJS.ProcessEnv }).trim();
const put = (root: string, path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };

/** `here` ignores *.local.md and drafts/, and holds MINE at FILE; its upstream is one commit ahead with THEIRS there. */
function checkout(opts: { mine?: string | null; incoming?: (there: string) => void } = {}) {
  const dir = mkdtempSync(join(base, 'c-')), here = join(dir, 'here'), there = join(dir, 'there');
  git(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(dir, 'clone', '-q', 'origin.git', 'there'); git(there, 'checkout', '-q', '-B', 'main');
  put(there, '.gitignore', '*.local.md\ndrafts/\nnode_modules\nbun.lock\n'); put(there, 'state.md', 'one\n'); put(there, 'package.json', '{"name":"example"}\n');
  git(there, 'add', '-A'); git(there, 'commit', '-qm', 'base'); git(there, 'push', '-qu', 'origin', 'main');
  git(dir, 'clone', '-q', 'origin.git', 'here');
  if (opts.incoming) opts.incoming(there); else { put(there, FILE, THEIRS); git(there, 'add', '-f', FILE); }
  git(there, 'commit', '-qm', 'incoming'); git(there, 'push', '-q');
  if (opts.mine !== null) put(here, FILE, opts.mine ?? MINE);
  const before = git(here, 'rev-parse', 'HEAD');
  return { dir, here, there, before, tip: git(there, 'rev-parse', 'HEAD'), head: () => git(here, 'rev-parse', 'HEAD'),
    mine: () => readFileSync(join(here, FILE), 'utf8'), status: () => git(here, 'status', '--porcelain') };
}
type Checkout = ReturnType<typeof checkout>;
const kept = (c: Checkout) => expect({ file: c.mine(), head: c.head(), status: c.status() }).toEqual({ file: MINE, head: c.before, status: '' });
const cli = (c: Checkout, ...args: string[]) => {
  const r = spawnSync(process.execPath, [join(REPO, 'src/cli.ts'), 'git', 'commit-push', '--path', c.here, ...args], { encoding: 'utf8', env: { ...process.env, ...ENV } as NodeJS.ProcessEnv });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const blocked = { local_only: [FILE], edited: [] };
const setAside = (c: Checkout) => renameSync(join(c.here, FILE), join(c.here, 'mine.local.md'));

describe('gbrain git commit-push', () => {
  test('the commit is pushed, the checkout stays and the exit code and JSON say so; --pull goes through once the file is moved', () => {
    const c = checkout();
    put(c.here, 'state.md', 'two\n');
    const r = cli(c, '-m', 'state', '--json', '--', 'state.md');
    const doc = JSON.parse(r.out);
    expect({ code: r.code, outcome: doc.outcome, checkout: doc.checkout, blocked: doc.blocked_files }).toEqual({ code: 27, outcome: 'pushed_checkout_lagging', checkout: 'lagging', blocked });
    expect(c.mine()).toBe(MINE);
    expect(c.head()).toBe(doc.committed);
    expect(git(c.here, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0]).toBe(doc.sha);
    expect(git(c.there, 'fetch', '-q') + git(c.there, 'show', 'origin/main:state.md')).toBe('two');

    const again = cli(c, '--pull');
    expect(again.code).toBe(CHECKOUT_BLOCKED_EXIT_CODE);
    expect(again.err).toContain(`Move or rename ${FILE}`);
    expect(again.err).toContain('nothing was overwritten');
    expect(JSON.parse(cli(c, '--pull', '--json').out)).toMatchObject({ status: 'lagging', blocked_files: blocked });
    expect(c.mine()).toBe(MINE);

    setAside(c);
    expect(cli(c, '--pull').code).toBe(0);
    expect({ file: c.mine(), aside: readFileSync(join(c.here, 'mine.local.md'), 'utf8'), head: c.head() }).toEqual({ file: THEIRS, aside: MINE, head: doc.sha });
  }, 120_000);

  test('a file that already holds the incoming content blocks nothing and is not rewritten', () => {
    const c = checkout({ mine: THEIRS });
    const ino = statSync(join(c.here, FILE)).ino;
    expect(cli(c, '--pull').code).toBe(0);
    expect({ head: c.head(), status: c.status(), file: c.mine(), ino: statSync(join(c.here, FILE)).ino }).toEqual({ head: c.tip, status: '', file: THEIRS, ino });
  }, 60_000);

  test('a tracked edit in the way keeps its own words and exit 0, and names only the files that differ', () => {
    const c = checkout({ incoming: there => { for (const [p, t] of [[FILE, THEIRS], ['same.local.md', 'same\n'], ['state.md', 'theirs\n']]) put(there, p!, t!); git(there, 'add', '-Af', '.'); } });
    put(c.here, 'same.local.md', 'same\n'); put(c.here, 'state.md', 'my edit\n');
    const both = cli(c, '--pull', '--json');
    expect({ code: both.code, files: JSON.parse(both.out).blocked_files }).toEqual({ code: 27, files: { local_only: [FILE], edited: ['state.md'] } });
    setAside(c);
    const edited = cli(c, '--pull', '--json');
    expect({ code: edited.code, files: JSON.parse(edited.out).blocked_files, reason: JSON.parse(edited.out).reason })
      .toEqual({ code: 0, files: { local_only: [], edited: ['state.md'] }, reason: 'local edits in state.md block the fast-forward' });
    const oldest = new Date(Number(git(c.there, 'log', '-1', '--format=%ct')) * 1000).toISOString();
    expect(JSON.parse(edited.out).behind).toEqual({ commits: 1, since: oldest });
    const stays = `This checkout is 1 commit behind (the oldest is from ${oldest}). It stays behind, and later pushes and pulls stop at the same file, until the local edits in state.md are committed or put back.`;
    expect(cli(c, '--pull').err).toContain(stays);
    put(c.here, 'mine.md', 'mine\n');
    const pushed = cli(c, '-m', 'mine', '--', 'mine.md');
    expect({ code: pushed.code, behind: /This checkout is 2 commits behind \(the oldest is from (\S+)\)/.exec(pushed.err)?.[1], ends: pushed.err.includes('until the local edits in state.md are committed or put back.'), promise: /catches it up/.test(pushed.err) })
      .toEqual({ code: 0, behind: oldest, ends: true, promise: false });
    git(c.here, 'checkout', '--', 'state.md');
    expect(cli(c, '--pull').code).toBe(0);
    expect(git(c.here, 'rev-list', '--count', 'HEAD..@{upstream}')).toBe('0');
    put(c.here, 'state.md', 'my edit\n');
    expect({ state: readFileSync(join(c.here, 'state.md'), 'utf8'), staged: git(c.here, 'diff', '--cached', '--name-only') }).toEqual({ state: 'my edit\n', staged: '' });
  }, 120_000);

  test('an ignored folder, a file where a folder comes in, a link and a name that is not ASCII are all kept', () => {
    const c = checkout({ mine: null, incoming: there => {
      put(there, 'drafts', 'a file\n'); put(there, 'x.local.md/inner.md', 'inside\n'); put(there, 'link.local.md', 'plain\n'); put(there, 'müller.local.md', 'theirs\n');
      git(there, 'add', '-Af', '.');
    } });
    put(c.here, 'drafts/one.md', MINE); put(c.here, 'x.local.md', MINE); put(c.here, 'müller.local.md', MINE); symlinkSync('state.md', join(c.here, 'link.local.md'));
    const r = JSON.parse(cli(c, '--pull', '--json').out);
    expect(r.blocked_files.local_only.sort()).toEqual(['drafts', 'link.local.md', 'müller.local.md', 'x.local.md']);
    expect(['drafts/one.md', 'x.local.md', 'müller.local.md'].map(p => readFileSync(join(c.here, p), 'utf8'))).toEqual([MINE, MINE, MINE]);
    expect({ link: lstatSync(join(c.here, 'link.local.md')).isSymbolicLink() && readlinkSync(join(c.here, 'link.local.md')), head: c.head() }).toEqual({ link: 'state.md', head: c.before });
  }, 60_000);
});

describe('a sparse checkout, where git itself overwrites even a file that is not ignored', () => {
  const PLAIN = 'notes/plain.md', INNER = 'notes/x.local.md';
  const sparse = (outside = false) => {
    const c = checkout({ mine: null, incoming: there => { put(there, FILE, THEIRS); put(there, PLAIN, THEIRS); put(there, `${INNER}/inner.md`, THEIRS); put(there, 'notes/same.local.md', THEIRS); git(there, 'add', '-Af', '.'); } });
    git(c.here, 'sparse-checkout', 'set', outside ? 'elsewhere' : 'notes');
    for (const p of [FILE, PLAIN, INNER]) put(c.here, p, MINE);
    put(c.here, 'notes/same.local.md', THEIRS);
    return c;
  };
  const files = [PLAIN, FILE, INNER];
  const untouched = (c: Checkout) => expect({ files: files.map(p => readFileSync(join(c.here, p), 'utf8')), head: c.head() }).toEqual({ files: [MINE, MINE, MINE], head: c.before });

  test('commit-push --pull and the pull behind gbrain sync name every such file, inside and outside the selection, and go through once they are moved', async () => {
    for (const outside of [false, true]) {
      const c = sparse(outside);
      const r = cli(c, '--pull', '--json');
      expect({ code: r.code, files: JSON.parse(r.out).blocked_files.local_only.sort() }).toEqual({ code: CHECKOUT_BLOCKED_EXIT_CODE, files: [...files].sort() });
      untouched(c);
      await withEnv(ENV, async () => {
        const error = await pullRepo(c.here).then(() => null, e => e as GitOperationError);
        expect([...error!.blocked!.local_only].sort()).toEqual([...files].sort());
        untouched(c);
        for (const p of files) renameSync(join(c.here, p), join(c.here, p.replace(/^notes\//, 'mine-')));
        await pullRepo(c.here);
        expect(c.head()).toBe(c.tip);
        if (!outside) expect(c.mine()).toBe(THEIRS);
      });
    }
  }, 120_000);

  test('the helper script without gbrain names them too', () => {
    const c = sparse(), script = join(c.dir, 'brain-commit-push.sh');
    writeFileSync(script, renderCommitPushHelper()); chmodSync(script, 0o755);
    const run = (cwd: string) => spawnSync('bash', [script, '--pull'], { cwd, encoding: 'utf8', env: { ...process.env, ...ENV, PATH: '/usr/bin:/bin' } as NodeJS.ProcessEnv });
    const r = run(join(c.here, 'notes'));
    expect({ code: r.status, named: files.filter(p => r.stderr.includes(`  ${p}\n`)), same: r.stderr.includes('same.local.md') }).toEqual({ code: 1, named: files, same: false });
    untouched(c);
    for (const p of files) renameSync(join(c.here, p), join(c.here, p.replace(/^notes\//, 'mine-')));
    expect(run(c.here).status).toBe(0);
    expect(c.head()).toBe(c.tip);
  }, 60_000);

  test('the helper script without gbrain, and gbrain itself, keep a file in or in place of a folder that becomes a file, and text that a Git filter leaves out', () => {
    for (const at of ['inside', 'instead', 'filtered']) {
      const filtered = at === 'filtered', c = checkout({ mine: null }), script = join(c.dir, 'brain-commit-push.sh'), mine = filtered ? 'note.md' : at === 'inside' ? 'talks/mine.md' : 'talks', words = 'for everyone\nSECRET: only here\n';
      git(c.here, 'pull', '-q'); git(c.there, 'pull', '-q');
      put(c.there, filtered ? '.gitattributes' : 'talks/a.md', filtered ? 'note.md filter=strip\n' : 'a\n'); git(c.there, 'add', '-A'); git(c.there, 'commit', '-qm', 'base'); git(c.there, 'push', '-q'); git(c.here, 'pull', '-q');
      if (filtered) put(c.there, 'note.md', 'for everyone\n'); else { git(c.there, 'rm', '-rq', 'talks'); put(c.there, 'talks', 'a file now\n'); }
      git(c.there, 'add', '-A'); git(c.there, 'commit', '-qm', 'incoming'); git(c.there, 'push', '-q');
      git(c.here, 'config', 'filter.strip.clean', "grep -v '^SECRET:'"); git(c.here, 'config', 'filter.strip.smudge', 'cat');
      git(c.here, 'sparse-checkout', 'set', '--no-cone', '/*', ...(at === 'instead' ? ['!/talks/'] : [])); put(c.here, mine, words);
      writeFileSync(script, renderCommitPushHelper()); chmodSync(script, 0o755);
      const before = c.head(), r = spawnSync('bash', [script, '--pull'], { cwd: c.here, encoding: 'utf8', env: { ...process.env, ...ENV, PATH: '/usr/bin:/bin' } as NodeJS.ProcessEnv });
      expect({ code: r.status, named: r.stderr.includes(filtered ? '  note.md\n' : '  talks\n'), head: c.head(), text: readFileSync(join(c.here, mine), 'utf8') }).toEqual({ code: 1, named: true, head: before, text: words });
      cli(c, '--pull');
      expect({ at, head: c.head(), text: readFileSync(join(c.here, mine), 'utf8') }).toEqual({ at, head: before, text: words });
    }
  }, 60_000);
});

test('the pull behind gbrain sync refuses and names the file; the same content goes through', async () => {
  await withEnv(ENV, async () => {
    const c = checkout();
    const error = await pullRepo(c.here).then(() => null, e => e as GitOperationError);
    expect(error).toBeInstanceOf(GitOperationError);
    expect(error!.blocked).toEqual(blocked);
    expect(error!.message).toContain(`Move or rename ${FILE}`);
    kept(c);
    const same = checkout({ mine: THEIRS });
    await pullRepo(same.here);
    expect({ head: same.head(), status: same.status() }).toEqual({ head: same.tip, status: '' });
  });
}, 60_000);

test('the unattended pull (sources pull, harden, workspace push) and git-reconcile say blocked instead of advanced', async () => {
  const child = join(base, 'gbrain-child');
  writeFileSync(child, `#!/bin/sh\nexec "${process.execPath}" "${join(REPO, 'src/cli.ts')}" "$@"\n`); chmodSync(child, 0o755);
  await withEnv({ ...ENV, GBRAIN_JOB_CHILD_CLI: child }, async () => {
    const c = checkout();
    const outcome = divergenceSafePull(c.here, 'main');
    expect(outcome).toMatchObject({ status: 'blocked', blocked });
    kept(c);
    expect(await reconcileCheckout(c.here, { childTimeoutMs: 60_000 })).toMatchObject({ status: 'lagging', blocked_files: blocked });
    kept(c);
  });
}, 60_000);

test('the committed helper script without gbrain on PATH refuses and says so', () => {
  const c = checkout(), script = join(c.dir, 'brain-commit-push.sh'), bin = join(c.dir, 'bin');
  writeFileSync(script, renderCommitPushHelper()); chmodSync(script, 0o755);
  mkdirSync(bin);
  const r = spawnSync('bash', [script, '--pull'], { cwd: c.here, encoding: 'utf8', env: { ...process.env, ...ENV, PATH: '/usr/bin:/bin' } as NodeJS.ProcessEnv });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain(FILE);
  expect(r.stderr).toContain('NOT UPDATED');
  kept(c);
  setAside(c);
  expect(spawnSync('bash', [script, '--pull'], { cwd: c.here, env: { ...process.env, ...ENV, PATH: '/usr/bin:/bin' } as NodeJS.ProcessEnv }).status).toBe(0);
  expect(c.head()).toBe(c.tip);
}, 60_000);

test('gbrain upgrade on a source clone keeps the file, installs nothing and exits non-zero, for a checked commit and for the upstream', async () => {
  await withEnv(ENV, async () => {
    for (const pinned of [true, false]) {
      const c = checkout(), said: string[] = [], error = console.error;
      if (pinned) git(c.here, 'fetch', '-q');
      _resetCliExitVerdictForTests();
      console.error = (...a: unknown[]) => { said.push(a.join(' ')); };
      let ok: boolean;
      try { ok = upgradeClone({ repoRoot: c.here, to: pinned ? c.tip : '@{upstream}', fromVersion: '0.0.1', env: process.env, byHand: 'by hand', record: () => {} }); } finally { console.error = error; }
      expect({ ok, code: currentExitCode(), installed: existsSync(join(c.here, 'bun.lock')) }).toEqual({ ok: false, code: 1, installed: false });
      _resetCliExitVerdictForTests(); process.exitCode = 0;
      expect(said.join('\n')).toContain(`Move or rename ${FILE}`);
      kept(c);
    }
  });
}, 60_000);

for (const arm of pathologicalArms()) {
  describe(`with an engine (${arm.backend})`, () => {
    test('gbrain sync keeps the file, imports nothing over it, and doctor names it until the file is moved', async () => {
      await withProbeEngine(arm.databaseUrl, async (engine: BrainEngine, home) => {
        await withEnv({ GIT_CONFIG_GLOBAL: ENV.GIT_CONFIG_GLOBAL }, async () => {
          const c = checkout({ incoming: there => { put(there, FILE, md('incoming plan')); put(there, 'other.md', md('other')); git(there, 'add', '-Af', '.'); } });
          await withProbeRepo(engine, 'classic', home, async r => {
            const page = async (slug: string) => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [r.sourceId, slug]))[0]!.n;
            const result = await r.sync({ pull: true }) as { upstream?: { code: string; blocked_files?: unknown; first_seen: string; fix: { ask_user?: boolean; user_message?: string } } };
            expect({ code: result.upstream?.code, files: result.upstream?.blocked_files, ask: result.upstream?.fix.ask_user }).toEqual({ code: 'upstream_blocked_local_files', files: blocked, ask: true });
            expect(result.upstream!.fix.user_message).toContain(`Move or rename ${FILE}`);
            kept(c);
            expect(await page('other')).toBe(0);
            const local = await checkSyncFailures(engine, { sourceIds: [r.sourceId], remote: false });
            expect(local).toMatchObject({ status: 'warn' });
            expect(local!.message).toContain(FILE);
            const remote = await checkSyncFailures(engine, { sourceIds: [r.sourceId], remote: true });
            expect({ status: remote?.status, names: JSON.stringify(remote).includes(FILE), code: remote!.message.includes('upstream_blocked_local_files') }).toEqual({ status: 'warn', names: false, code: true });

            put(c.there, 'later.md', md('later')); git(c.there, 'add', '-A'); git(c.there, 'commit', '-qm', 'later'); git(c.there, 'push', '-q');
            const still = await r.sync({ pull: true }) as typeof result;
            expect(still.upstream).toMatchObject({ code: 'upstream_blocked_local_files', first_seen: result.upstream!.first_seen });
            kept(c);

            setAside(c);
            expect((await r.sync({ pull: true }) as typeof result).upstream).toBeUndefined();
            expect(await checkSyncFailures(engine, { sourceIds: [r.sourceId], remote: false })).toBeNull();
            expect({ head: c.head(), other: await page('other'), later: await page('later') }).toEqual({ head: git(c.there, 'rev-parse', 'HEAD'), other: 1, later: 1 });
          }, { root: c.here, initRepo: false, seed: false });
        });
      });
    }, 180_000);

    for (const sparse of [false, true]) test(`gbrain sources reset-upstream keeps the file and HEAD, then resets once the file is moved${sparse ? ' (sparse checkout)' : ''}`, async () => {
      await withProbeEngine(arm.databaseUrl, async (engine: BrainEngine, home) => {
        await withEnv({ GIT_CONFIG_GLOBAL: ENV.GIT_CONFIG_GLOBAL }, async () => {
          const c = checkout();
          git(c.there, 'reset', '-q', '--soft', 'HEAD~1'); git(c.there, 'commit', '-q', '--amend', '-m', 'rewritten'); git(c.there, 'push', '-q', '--force');
          git(c.here, 'fetch', '-q');
          if (sparse) { rmSync(join(c.here, FILE)); git(c.here, 'sparse-checkout', 'set', 'notes'); put(c.here, FILE, MINE); }
          await withProbeRepo(engine, 'classic', home, async r => {
            const reset = () => resetUpstream(engine, { sourceId: r.sourceId, expectLocal: c.before, expectUpstream: gitIn(c.here, 'rev-parse', '@{upstream}') });
            const error = await reset().then(() => null, e => e as { code: string; reason?: string; message: string; suggestion?: string });
            expect({ code: error?.code, reason: error?.reason }).toEqual({ code: 'reset_upstream_refused', reason: 'local_files' });
            expect(error!.message).toContain(FILE);
            kept(c);
            setAside(c);
            expect((await reset()).status).toBe('reset');
            expect({ file: c.mine(), head: c.head(), branch: git(c.here, 'symbolic-ref', '--short', 'HEAD'), upstream: git(c.here, 'rev-parse', '--abbrev-ref', '@{upstream}'), status: c.status() })
              .toEqual({ file: THEIRS, head: git(c.there, 'rev-parse', 'HEAD'), branch: 'main', upstream: 'origin/main', status: '' });
          }, { root: c.here, initRepo: false, seed: false });
        });
      });
    }, 120_000);

    for (const sparse of [false, true]) test(`gbrain sources refresh of a managed checkout refuses refresh_dirty before anything moves, and takes the same content${sparse ? ' (sparse checkout)' : ''}`, async () => {
      await withProbeEngine(arm.databaseUrl, async (engine: BrainEngine) => {
        await withRefreshFixture(engine, async f => {
          writeFileSync(join(f.root, '.git', 'info', 'exclude'), '*.local.md\n');
          if (sparse) git(f.root, 'sparse-checkout', 'set', '--no-cone', '/*');
          const at = join(f.root, 'alpha/plan.local.md'), before = f.head();
          writeFileSync(at, MINE);
          const tip = f.push('alpha/plan.local.md', md('incoming plan'));
          const error = await refreshWorktree(f.engine, f.alpha).then(() => null, e => e as { code: string; message: string });
          expect(error?.code).toBe('refresh_dirty');
          expect(error!.message).toContain('alpha/plan.local.md');
          expect({ file: readFileSync(at, 'utf8'), head: f.head(), active: (await f.refreshRows()).filter(r => !['completed', 'aborted'].includes(r.state)).length }).toEqual({ file: MINE, head: before, active: 0 });

          // The file appears after the check, right before the merge: git itself refuses.
          rmSync(at);
          const late = await refreshWorktree(f.engine, f.alpha, { hooks: { boundary: async point => { if (point === 'fenced') { mkdirSync(join(f.root, 'alpha'), { recursive: true }); writeFileSync(at, MINE); } } } }).then(() => null, e => e as { code: string; message: string });
          expect({ code: late?.code, named: late?.message.includes('alpha/plan.local.md'), file: readFileSync(at, 'utf8'), head: f.head() }).toEqual({ code: 'refresh_dirty', named: true, file: MINE, head: before });

          writeFileSync(at, md('incoming plan'));
          expect((await refreshWorktree(f.engine, f.alpha)).status).toBe('completed');
          expect(f.head()).toBe(tip);

          // A file of this machine where the incoming commit has a folder.
          writeFileSync(join(f.root, 'alpha/talks'), MINE); f.push('alpha/talks/one.md', md('a talk'));
          const folder = await refreshWorktree(f.engine, f.alpha).then(() => null, e => e as { code: string; message: string });
          expect({ code: folder?.code, named: folder?.message.includes('alpha/talks'), file: readFileSync(join(f.root, 'alpha/talks'), 'utf8'), head: f.head() }).toEqual({ code: 'refresh_dirty', named: true, file: MINE, head: tip });
        });
      });
    }, 180_000);
  });
}
