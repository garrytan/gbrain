/**
 * #13743: with Git backup on, a page saved while no branch is checked out was committed to no branch. Leaving that state
 * dropped the commit and took the file out of the checkout, and the save said `committed`.
 *
 * Protects, on PGLite and Postgres: during a rebase stopped on a conflict, or with an old commit checked out, a page write is
 * saved and its Git backup waits without ever parking; once a branch is back it is committed and pushed by itself; a new page,
 * an edit and a second save all survive `git rebase --abort`; and a sync that would record a waiting write as synced refuses
 * before it reads a file.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bindSource, createGitCoalescingFixture, effectSql, git, gitStates, harden, pageContent, pageSlug, pass, pauseGitEffects, release, type CoalescingBrain, type Repo } from './helpers/git-coalescing-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';

const fixture = createGitCoalescingFixture('detached-head');
afterAll(fixture.dispose);

for (const backend of testBackends()) {
  if (backend === 'postgres') process.env.GBRAIN_TEST_COALESCE_PG ??= process.env.DATABASE_URL;
  describe(`Git backup without a branch (${backend})`, () => {
    const file = (repo: Repo, i: number) => join(repo.root, `${pageSlug(i)}.md`);
    const onRemote = (repo: Repo, i: number) => { try { return git(repo.remote, 'show', `main:${pageSlug(i)}.md`); } catch { return null; } };
    const save = async (b: CoalescingBrain, i: number, note: string) => {
      const [now] = await b.engine.executeRaw<{ revision: string }>("SELECT knowledge_revision::text AS revision FROM pages WHERE source_id='default' AND slug=$1", [pageSlug(i)]);
      await pauseGitEffects(b.engine, () => submitPageMutation(b.ctx('default'), { operation: 'put_page', params: { slug: pageSlug(i), request_id: randomUUID(),
        content: pageContent(i, note), ...(now ? { expected_revision: now.revision } : {}) } }));
    };
    const attempt = async (b: CoalescingBrain) => { await release(b.engine); await pass(b.engine); };
    const sync = (b: CoalescingBrain) => performManagedSync(b.engine, { sourceId: 'default', noPull: true, noEmbed: true });
    const inBrain = async (b: CoalescingBrain, i: number) => (await b.engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE source_id='default' AND slug=$1 AND deleted_at IS NULL", [pageSlug(i)]))[0]?.compiled_truth ?? '';
    const errors = async (b: CoalescingBrain) => (await b.engine.executeRaw<{ error_code: string | null }>("SELECT DISTINCT error_code FROM persistence_effects WHERE kind='git' AND state<>'committed'")).map(r => r.error_code);

    /** Page 1 is saved, pushed and synced. */
    const withPage = (run: (b: CoalescingBrain, repo: Repo) => Promise<void>) => fixture.withBrain(backend, async b => {
      const repo = fixture.makeRepo(b.home, 'brain');
      harden(repo);
      await bindSource(b.engine, 'default', repo);
      await effectSql(b.engine, "UPDATE persistence_host_bindings SET git_durability='enabled'");
      await registerLocalWriter(b.engine, 'cli');
      await b.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, async () => {
        await save(b, 1, ' First.');
        await attempt(b);
        expect(onRemote(repo, 1)).toContain('First.');
        await sync(b);
        await run(b, repo);
      });
    });
    /** `git pull --rebase` stopped on a conflict in a file that isn't a page. */
    const stoppedRebase = (repo: Repo) => {
      const commit = (text: string) => { writeFileSync(join(repo.root, 'README.md'), text); git(repo.root, 'commit', '-qam', text); };
      git(repo.root, 'switch', '-q', '-c', 'theirs'); commit('theirs');
      git(repo.root, 'switch', '-q', 'main'); commit('ours');
      expect(() => git(repo.root, 'rebase', '-q', 'theirs')).toThrow();
      expect(git(repo.root, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('HEAD');
    };

    test('a stopped rebase: a new page and a second save of it wait, and reach the remote once it is aborted', () => withPage(async (b, repo) => {
      stoppedRebase(repo);
      const head = git(repo.root, 'rev-parse', 'HEAD');
      await save(b, 2, ' Second.');
      for (let i = 0; i < 7; i++) await attempt(b);
      await save(b, 2, ' Third.');
      await attempt(b);
      expect([await errors(b), git(repo.root, 'rev-parse', 'HEAD')]).toEqual([['git_detached_head'], head]);
      git(repo.root, 'rebase', '--abort');
      expect(readFileSync(file(repo, 2), 'utf8')).toContain('Third.');
      await attempt(b);
      expect(await gitStates(b.engine)).toEqual({ committed: 3 });
      expect(onRemote(repo, 2)).toContain('Third.');
    }), 120_000);

    test('an old commit checked out: the page waits, and reaches the remote after the switch back', () => withPage(async (b, repo) => {
      git(repo.root, 'checkout', '-q', 'HEAD~1');
      await save(b, 2, ' Second.');
      await attempt(b);
      expect(await errors(b)).toEqual(['git_detached_head']);
      git(repo.root, 'switch', '-q', 'main');
      await attempt(b);
      expect([existsSync(file(repo, 2)), onRemote(repo, 2)?.includes('Second.')]).toEqual([true, true]);
    }), 120_000);

    test('an edit during a stopped rebase: the brain keeps it, also over an abort and a sync on either side', () => withPage(async (b, repo) => {
      stoppedRebase(repo);
      await save(b, 1, ' Edited.');
      await attempt(b);
      await expect(sync(b)).rejects.toMatchObject({ code: 'git_detached_head' });
      git(repo.root, 'rebase', '--abort');
      await attempt(b);
      await sync(b).catch(() => undefined);
      expect(await inBrain(b, 1)).toContain('Edited.');
    }), 120_000);

    test('controls: without a waiting write a detached HEAD syncs; a branch without an upstream is committed and not pushed', () => withPage(async (b, repo) => {
      git(repo.root, 'checkout', '-q', '--detach');
      await sync(b);
      git(repo.root, 'switch', '-q', '-c', 'local');
      await save(b, 2, ' Second.');
      await attempt(b);
      expect(await gitStates(b.engine)).toEqual({ committed: 2 });
      expect(git(repo.root, 'show', `local:${pageSlug(2)}.md`)).toContain('Second.');
      expect(onRemote(repo, 2)).toBeNull();
    }), 120_000);
  });
}
