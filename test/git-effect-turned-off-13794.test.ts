/**
 * #13794: a command now commits what earlier commands left queued, so a queued
 * Git effect must follow the settings of the moment it runs, and a stopped run
 * must leave other writers' work alone.
 *
 * Protects, on PGLite and Postgres: an effect queued before its source became
 * a read-only mirror, or before Git durability was turned off, commits and
 * pushes nothing, also when that happens between its commit and its push; the
 * pass before exit starts no waiting write, takes over an effect whose process
 * died, and does not wait for a worktree that is held for a recovery; and an
 * index entry another writer staged for the same file outlives a failed commit.
 * When two sources share a checkout, a page that is pushed is recorded as
 * pushed. The commands that turn commits off return only after a push that had
 * begun has ended, or say that it goes on. And a claim already on its way when
 * the command ends starts no write.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { bindSource, createGitCoalescingFixture, effectSql, git, gitStates, harden, pageContent, pageSlug, pass, pauseGitEffects, putPage, release, type CoalescingBrain, type Repo } from './helpers/git-coalescing-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { commitGitTargets, effectSeams } from '../src/core/persistence/effect-git.ts';
import { commitBeforeCliExit, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { runGitDurabilityAdministration } from '../src/core/persistence/git-durability-administration.ts';
import { writerAdminState } from '../src/core/persistence/admin-intent.ts';
import { runMirrorMode } from '../src/commands/sources-mirror.ts';

const fixture = createGitCoalescingFixture('turned-off');
afterAll(fixture.dispose);

const turnOff: Record<string, (b: CoalescingBrain) => Promise<unknown>> = {
  'a read-only mirror': b => b.engine.executeRaw(`UPDATE sources SET config=COALESCE(config,'{}'::jsonb)||'{"mirror_read_only":true}'::jsonb WHERE id='default'`),
  'durability off': b => effectSql(b.engine, "UPDATE persistence_host_bindings SET git_durability='disabled'"),
};
const outcomes = async (b: CoalescingBrain) => (await b.engine.executeRaw<{ outcome: Record<string, unknown> }>("SELECT outcome FROM persistence_effects WHERE kind='git' ORDER BY id")).map(r => r.outcome);

for (const backend of testBackends()) {
  if (backend === 'postgres') process.env.GBRAIN_TEST_COALESCE_PG ??= process.env.DATABASE_URL;
  describe(`queued Git effects and the pass before exit (${backend})`, () => {
    const withQueued = (run: (b: CoalescingBrain, repo: Repo) => Promise<void>) => fixture.withBrain(backend, async b => {
      const repo = fixture.makeRepo(b.home, 'brain');
      harden(repo);
      await bindSource(b.engine, 'default', repo);
      await effectSql(b.engine, "UPDATE persistence_host_bindings SET git_durability='enabled'");
      await pauseGitEffects(b.engine, () => putPage(b.ctx('default'), 1));
      await withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, () => run(b, repo));
    });

    for (const [what, turn] of Object.entries(turnOff)) {
      const reason = what === 'durability off' ? 'durability_not_enabled' : 'mirror_read_only';
      test(`${what}, set while the effect waits: nothing is committed or pushed`, () => withQueued(async (b, repo) => {
        const before = [repo.commits(), repo.pushes()];
        await turn(b);
        await release(b.engine);
        await pass(b.engine);
        expect([repo.commits(), repo.pushes()]).toEqual(before);
        expect(await outcomes(b)).toMatchObject([{ git: 'skipped', reason }]);
      }), 120_000);

      test(`${what}, set between the commit and the push: nothing is pushed`, () => withQueued(async (b, repo) => {
        const before = repo.pushes();
        await release(b.engine);
        effectSeams.beforeUpdateRef = async () => { await turn(b); };
        try { await pass(b.engine); } finally { effectSeams.beforeUpdateRef = undefined; }
        expect(repo.pushes()).toBe(before);
        expect(await outcomes(b)).toMatchObject([{ git: 'committed', push: 'skipped', reason }]);
      }), 120_000);
    }

    test('two sources in one checkout, one turned off between commit and push: both pages are pushed and recorded so', () => withQueued(async (b, repo) => {
      await bindSource(b.engine, 'second', repo);
      await effectSql(b.engine, "UPDATE persistence_host_bindings SET git_durability='enabled'");
      await pauseGitEffects(b.engine, () => putPage(b.ctx('second'), 2));
      await release(b.engine);
      effectSeams.beforeUpdateRef = async () => { await b.engine.executeRaw(`UPDATE sources SET config='{"mirror_read_only":true}'::jsonb WHERE id='second'`); };
      try { await pass(b.engine); } finally { effectSeams.beforeUpdateRef = undefined; }
      expect(git(repo.remote, 'ls-tree', '-r', '--name-only', 'main').split('\n')).toEqual(expect.arrayContaining([`${pageSlug(1)}.md`, `${pageSlug(2)}.md`]));
      expect(await outcomes(b)).toMatchObject([{ git: 'committed', push: 'committed' }, { git: 'committed', push: 'committed' }]);
    }), 120_000);

    const commands: Record<string, (b: CoalescingBrain) => Promise<unknown>> = {
      'sources mirror-readonly': b => runMirrorMode(b.engine, ['default'], true),
      'git-durability --disable': async b => runGitDurabilityAdministration(b.engine, { source_id: 'default', disable: true, admin_intent: 'writer_git_durability', expected_state: await writerAdminState(b.engine) }),
    };
    for (const [what, command] of Object.entries(commands)) {
      test(`${what} during a push returns only once that push has ended`, () => withQueued(async (b, repo) => {
        await release(b.engine);
        const hook = join(repo.remote, 'hooks', 'pre-receive'), started = join(b.home, 'started'), go = join(b.home, 'go');
        writeFileSync(hook, `#!/bin/sh\ntouch '${started}'\nwhile [ ! -f '${go}' ]; do sleep 0.05; done\n`);
        chmodSync(hook, 0o755);
        const pushing = pass(b.engine);
        try {
          while (!existsSync(started)) await Bun.sleep(20);
          let returned = false;
          const turning = command(b).then(() => { returned = true; });
          await Bun.sleep(1_500);
          expect(returned).toBe(false);
          writeFileSync(go, '');
          await turning;
          expect(git(repo.remote, 'ls-tree', '-r', '--name-only', 'main')).toContain(`${pageSlug(1)}.md`);
        } finally { writeFileSync(go, ''); await pushing; }
      }), 120_000);
    }

    const exitPass = async (b: CoalescingBrain) => {
      startPersistenceConsumer(b.engine, { engine: b.engine.kind, embedding_disabled: true } as never);
      const started = performance.now();
      await commitBeforeCliExit(b.engine);
      return performance.now() - started;
    };

    test('the pass before exit commits the effect and starts no waiting write', () => withQueued(async (b, repo) => {
      await effectSql(b.engine, "UPDATE persistence_requests SET state='queued',outcome=NULL");
      await release(b.engine);
      expect(await exitPass(b)).toBeLessThan(5_000);
      expect(await gitStates(b.engine)).toEqual({ committed: 1 });
      expect(repo.pushes()).toBe(1);
      expect(await b.engine.executeRaw('SELECT state FROM persistence_requests')).toEqual([{ state: 'queued' }]);
    }), 120_000);

    test('a claim on its way when the command ends starts no write', () => withQueued(async b => {
      let arrived = () => {}, go = () => {};
      const claiming = new Promise<void>(resolve => { arrived = resolve; }), held = new Promise<void>(resolve => { go = resolve; });
      installFaultHook(async point => { if (point === 'consumer:claiming') { arrived(); await held; } });
      try {
        await effectSql(b.engine, "UPDATE persistence_requests SET state='queued',outcome=NULL");
        await release(b.engine);
        startPersistenceConsumer(b.engine, { engine: b.engine.kind, embedding_disabled: true } as never);
        await claiming;
        const ending = commitBeforeCliExit(b.engine);
        await Bun.sleep(200);
        go();
        await ending;
        await Bun.sleep(500);
        expect(await b.engine.executeRaw('SELECT state FROM persistence_requests')).toEqual([{ state: 'queued' }]);
      } finally { go(); installFaultHook(undefined); }
    }), 120_000);

    test('the pass before exit names a page change it had to give up on', () => withQueued(async (b, repo) => {
      await release(b.engine);
      writeFileSync(join(repo.root, '.gitignore'), 'notes/\n');
      const written: string[] = [], write = process.stderr.write;
      process.stderr.write = ((text: string) => { written.push(String(text)); return true; }) as never;
      try { await exitPass(b); } finally { process.stderr.write = write; }
      expect(await gitStates(b.engine)).toEqual({ failed: 1 });
      expect(written.join('')).toContain('1 saved page change could not reach Git');
    }), 120_000);

    test('the pass before exit takes over an effect whose process died', () => withQueued(async (b, repo) => {
      await effectSql(b.engine, "UPDATE persistence_effects SET state='running',execution_token=gen_random_uuid(),claim_expires_at=now()-interval '1 minute',next_attempt_at=now() WHERE kind='git'");
      await exitPass(b);
      expect(await gitStates(b.engine)).toEqual({ committed: 1 });
      expect(repo.pushes()).toBe(1);
    }), 120_000);

    test('the pass before exit does not wait for a worktree held for a recovery', () => withQueued(async (b, repo) => {
      await release(b.engine);
      await effectSql(b.engine, "UPDATE persistence_effects SET recovery='{}'::jsonb WHERE kind='git'");
      expect(await exitPass(b)).toBeLessThan(5_000);
      expect(repo.pushes()).toBe(0);
    }), 120_000);
  });
}

test('another writer stages the same file while the effect commits, and the commit fails: that entry stays', () => fixture.withBrain('pglite', async b => {
  const repo = fixture.makeRepo(b.home, 'brain');
  const path = `${pageSlug(1)}.md`, lock = join(repo.root, '.git', 'refs', 'heads', 'main.lock');
  await Bun.write(join(repo.root, path), pageContent(1));
  effectSeams.beforeUpdateRef = () => {
    if (existsSync(lock)) return;
    writeFileSync(join(repo.root, path), 'An edit another writer staged.\n');
    git(repo.root, 'add', '--', path);
    writeFileSync(join(repo.root, path), pageContent(1));
    writeFileSync(lock, '');
  };
  try { expect((await commitGitTargets(repo.root, [path])).get(path)).toMatchObject({ code: 'git_unavailable' }); }
  finally { effectSeams.beforeUpdateRef = undefined; rmSync(lock, { force: true }); }
  expect(git(repo.root, 'show', `:${path}`)).toBe('An edit another writer staged.\n');
  expect(readFileSync(join(repo.root, path), 'utf8')).toBe(pageContent(1));
}), 60_000);

/** Runs `work` with a `git` in front of the real one that also runs `cases` (shell `case` arms over the arguments), with `theirs` staging another writer's edit of `path`. */
async function withGitWrapper(b: CoalescingBrain, repo: Repo, path: string, cases: string, work: () => Promise<void>) {
  const bin = join(b.home, 'bin'), real = Bun.which('git')!;
  mkdirSync(bin);
  writeFileSync(join(b.home, 'theirs.md'), 'An edit another writer staged.\n');
  writeFileSync(join(bin, 'git'), `#!/bin/sh
real='${real}' home='${b.home}'
theirs() { env -u GIT_INDEX_FILE "$real" -C '${repo.root}' update-index --add --cacheinfo "100644,$("$real" -C '${repo.root}' hash-object -w "$home/theirs.md"),${path}" 2>/dev/null; }
once() { [ ! -f "$home/$1" ] && touch "$home/$1"; }
case " $* " in
${cases}
esac
exec "$real" "$@"
`);
  chmodSync(join(bin, 'git'), 0o755);
  await withEnv({ PATH: `${bin}${delimiter}${process.env.PATH}` }, work);
}
/** The wrapper's other writer keeps trying to stage from the moment the cleanup looks at the index, and the cleanup goes on after a second at most. */
const STAGE_DURING_CLEANUP = `if once cleanup; then ( until theirs; do sleep 0.05; done; touch "$home/staged" ) >/dev/null 2>&1 & for i in 1 2 3 4 5 6 7 8 9 10; do [ -f "$home/staged" ] && break; sleep 0.1; done; fi ;;`;
const stagedBy = async (b: CoalescingBrain, repo: Repo, path: string) => {
  while (!existsSync(join(b.home, 'staged'))) await Bun.sleep(20);
  return git(repo.root, 'show', `:${path}`);
};

test('another writer stages the same file right after gbrain staged it, and the next step fails: that entry stays', () => fixture.withBrain('pglite', async b => {
  const repo = fixture.makeRepo(b.home, 'brain'), path = `${pageSlug(1)}.md`, file = join(repo.root, path);
  await Bun.write(file, pageContent(1));
  await withGitWrapper(b, repo, path, `  *" diff --cached "*) once added && theirs; exit 128 ;;`, async () => {
    await expect(commitGitTargets(repo.root, [path])).rejects.toMatchObject({ code: 'git_unavailable' });
  });
  expect(existsSync(join(b.home, 'added'))).toBe(true);
  expect(git(repo.root, 'show', `:${path}`)).toBe('An edit another writer staged.\n');
  expect(readFileSync(file, 'utf8')).toBe(pageContent(1));
}), 60_000);

test('another writer stages the same file while gbrain takes back its own entry: that entry stays', () => fixture.withBrain('pglite', async b => {
  const repo = fixture.makeRepo(b.home, 'brain'), path = `${pageSlug(1)}.md`;
  await Bun.write(join(repo.root, path), pageContent(1));
  await withGitWrapper(b, repo, path, `  *" diff --cached "*) touch "$home/failed"; exit 128 ;;\n  *" ls-tree "*) if [ -f "$home/failed" ]; then ${STAGE_DURING_CLEANUP.replace(' ;;', '')} fi ;;`, async () => {
    await expect(commitGitTargets(repo.root, [path])).rejects.toMatchObject({ code: 'git_unavailable' });
  });
  expect(await stagedBy(b, repo, path)).toBe('An edit another writer staged.\n');
}), 60_000);

test('another writer\'s edit is on disk only for the moment gbrain works out what it staged: that entry stays', () => fixture.withBrain('pglite', async b => {
  const repo = fixture.makeRepo(b.home, 'brain'), path = `${pageSlug(1)}.md`, file = join(repo.root, path);
  await Bun.write(file, pageContent(1));
  await withGitWrapper(b, repo, path, `  *" diff --cached "*) theirs; exit 128 ;;
  *" hash-object "*) if [ -d '${repo.root}' ] && once swapped; then cp '${file}' "$home/ours"; cp "$home/theirs.md" '${file}'; "$real" "$@"; code=$?; cp "$home/ours" '${file}'; exit $code; fi ;;`, async () => {
    await expect(commitGitTargets(repo.root, [path])).rejects.toMatchObject({ code: 'git_unavailable' });
  });
  expect(existsSync(join(b.home, 'swapped'))).toBe(true);
  expect(git(repo.root, 'show', `:${path}`)).toBe('An edit another writer staged.\n');
  expect(readFileSync(file, 'utf8')).toBe(pageContent(1));
}), 60_000);

test('another commit takes the path, and another writer stages it while gbrain takes back its own entry: that entry stays', () => fixture.withBrain('pglite', async b => {
  const repo = fixture.makeRepo(b.home, 'brain'), path = `${pageSlug(1)}.md`, file = join(repo.root, path);
  await Bun.write(file, pageContent(1));
  let landed = false;
  effectSeams.beforeUpdateRef = () => {
    if (landed) return;
    landed = true;
    writeFileSync(join(b.home, 'landed.md'), 'Another commit.\n');
    const index = { ...process.env, GIT_INDEX_FILE: join(b.home, 'landed-index') };
    const run = (...args: string[]) => { const r = Bun.spawnSync(['git', '-C', repo.root, ...args], { env: index }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim(); };
    run('read-tree', 'HEAD');
    run('update-index', '--add', '--cacheinfo', `100644,${run('hash-object', '-w', join(b.home, 'landed.md'))},${path}`);
    run('update-ref', 'HEAD', run('commit-tree', run('write-tree'), '-p', 'HEAD', '-m', 'Another commit'));
  };
  try {
    await withGitWrapper(b, repo, path, `  *" reset -q "*) ${STAGE_DURING_CLEANUP}\n  *" ls-tree "*) case "$GIT_INDEX_FILE" in *.gbrain-*) ${STAGE_DURING_CLEANUP} esac ;;`, async () => {
      await commitGitTargets(repo.root, [path]);
    });
  } finally { effectSeams.beforeUpdateRef = undefined; }
  expect(await stagedBy(b, repo, path)).toBe('An edit another writer staged.\n');
}), 60_000);

test('gbrain takes back its own entry of a file whose line endings Git converts or keeps', () => fixture.withBrain('pglite', async b => {
  const repo = fixture.makeRepo(b.home, 'brain'), lock = join(repo.root, '.git', 'refs', 'heads', 'main.lock');
  const kept = `${pageSlug(1)}.md`, converted = `${pageSlug(2)}.md`;
  await Bun.write(join(repo.root, kept), 'one\r\n');
  git(repo.root, 'add', '--', kept); git(repo.root, 'commit', '-q', '-m', 'CRLF');
  git(repo.root, 'config', 'core.autocrlf', 'true');
  writeFileSync(join(repo.root, kept), 'two\r\n');
  writeFileSync(join(repo.root, converted), 'new\r\n');
  effectSeams.beforeUpdateRef = () => writeFileSync(lock, '');
  try { await commitGitTargets(repo.root, [kept, converted]); } finally { effectSeams.beforeUpdateRef = undefined; rmSync(lock, { force: true }); }
  expect(git(repo.root, 'diff', '--cached', '--name-only')).toBe('');
  expect(existsSync(join(repo.root, '.git', 'index.lock'))).toBe(false);
}), 60_000);
