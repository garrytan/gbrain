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
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bindSource, createGitCoalescingFixture, effectSql, git, gitStates, harden, pageContent, pageSlug, pass, pauseGitEffects, putPage, release, type CoalescingBrain, type Repo } from './helpers/git-coalescing-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { commitGitTargets, effectSeams } from '../src/core/persistence/effect-git.ts';
import { commitBeforeCliExit, startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';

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
