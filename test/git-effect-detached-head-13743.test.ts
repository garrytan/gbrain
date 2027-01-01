/**
 * #13743: with Git backup on, a page saved while no branch is checked out was committed to no branch. Leaving that state
 * dropped the commit and took the text out of the checkout, and the save said `committed`.
 *
 * Protects, on PGLite and Postgres: during a rebase stopped on a conflict, or with an old commit checked out, a page write is
 * saved and its Git backup waits without ever parking, whatever the way back to a branch (`git rebase --continue`, `--skip`,
 * `--abort`, `git switch`); then the file holds the page again and is pushed by itself: a new page, an edit, a second save, a
 * deletion and a forgotten fact. A file the branch or a person changed stays as it is, and a sync that would record a waiting
 * write as synced refuses before it reads a file.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bindSource, createGitCoalescingFixture, effectSql, git, gitStates, harden, pageContent, pageSlug, pass, pauseGitEffects, release, type CoalescingBrain, type Repo } from './helpers/git-coalescing-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { checkParkedEffects } from '../src/commands/doctor/checks/parked-effects.ts';
import { effectSeams } from '../src/core/persistence/effect-git.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';

const fixture = createGitCoalescingFixture('detached-head');
afterAll(fixture.dispose);

for (const backend of testBackends()) {
  if (backend === 'postgres') process.env.GBRAIN_TEST_COALESCE_PG ??= process.env.DATABASE_URL;
  describe(`Git backup without a branch (${backend})`, () => {
    const file = (repo: Repo, i: number) => join(repo.root, `${pageSlug(i)}.md`);
    const onRemote = (repo: Repo, i: number) => { try { return git(repo.remote, 'show', `main:${pageSlug(i)}.md`); } catch { return null; } };
    const revision = async (b: CoalescingBrain, i: number) => (await b.engine.executeRaw<{ revision: string }>("SELECT knowledge_revision::text AS revision FROM pages WHERE source_id='default' AND slug=$1", [pageSlug(i)]))[0];
    const save = async (b: CoalescingBrain, i: number, note: string) => {
      const now = await revision(b, i);
      await pauseGitEffects(b.engine, () => submitPageMutation(b.ctx('default'), { operation: 'put_page', params: { slug: pageSlug(i), request_id: randomUUID(),
        content: pageContent(i, note), ...(now ? { expected_revision: now.revision } : {}) } }));
    };
    const attempt = async (b: CoalescingBrain) => { await release(b.engine); await pass(b.engine); };
    const sync = (b: CoalescingBrain) => performManagedSync(b.engine, { sourceId: 'default', noPull: true, noEmbed: true });
    const inBrain = async (b: CoalescingBrain, i: number) => (await b.engine.executeRaw<{ compiled_truth: string }>("SELECT compiled_truth FROM pages WHERE source_id='default' AND slug=$1 AND deleted_at IS NULL", [pageSlug(i)]))[0]?.compiled_truth ?? '';
    const errors = async (b: CoalescingBrain) => (await b.engine.executeRaw<{ error_code: string | null }>("SELECT DISTINCT error_code FROM persistence_effects WHERE kind='git' AND state<>'committed'")).map(r => r.error_code);

    /** Page 1 is saved, pushed and synced. */
    /** `floor` 2: a brain with shared skills, where every statement on an effect names its protocol. */
    const withPage = (run: (b: CoalescingBrain, repo: Repo) => Promise<void>, floor = 1) => fixture.withBrain(backend, async b => {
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
        if (floor === 2) await b.engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw("INSERT INTO persistence_writer_protocols(worktree_id,host_id,owner_epoch,protocol_version) SELECT id,owner_host_id,owner_epoch,2 FROM persistence_worktrees WHERE state='active'");
          await tx.executeRaw("SELECT set_config('gbrain.writer_quiesced','true',true)");
          await tx.executeRaw('UPDATE persistence_brain SET skill_bundles_enabled=true,writer_protocol_floor=2 WHERE singleton=1');
        });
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

    const waiting = async (b: CoalescingBrain, repo: Repo, times = 1) => {
      for (let i = 0; i < times; i++) await attempt(b);
      expect(await errors(b)).toEqual(['git_detached_head']);
      expect(onRemote(repo, 2)).toBeNull();
    };
    const back: Record<string, (repo: Repo) => void> = {
      '--abort': repo => git(repo.root, 'rebase', '--abort'),
      '--skip': repo => git(repo.root, 'rebase', '--skip'),
      '--continue': repo => { git(repo.root, 'add', 'README.md'); git(repo.root, '-c', 'core.editor=true', 'rebase', '--continue'); },
    };

    for (const [way, leave] of Object.entries(back)) test(`git rebase ${way}: an edit saved twice, a new page, a deletion and a later hand edit`, () => withPage(async (b, repo) => {
      await save(b, 3, ' Third.');
      await attempt(b);
      await sync(b);
      stoppedRebase(repo);
      await save(b, 1, ' Edited.');
      await waiting(b, repo, 7);
      await save(b, 1, ' Edited twice.');
      await save(b, 2, ' Second.');
      const removed = await revision(b, 3);
      await pauseGitEffects(b.engine, () => submitPageMutation(b.ctx('default'), { operation: 'delete_page', params: { slug: pageSlug(3), request_id: randomUUID(), expected_revision: removed!.revision } }));
      await waiting(b, repo);
      await expect(sync(b)).rejects.toMatchObject({ code: 'git_detached_head' });
      const saved = [1, 2].map(i => readFileSync(file(repo, i), 'utf8'));
      leave(repo);
      await attempt(b);
      expect(await gitStates(b.engine)).toEqual({ committed: 6 });
      expect([readFileSync(file(repo, 1), 'utf8'), readFileSync(file(repo, 2), 'utf8'), existsSync(file(repo, 3))]).toEqual([...saved, false]);
      expect([onRemote(repo, 1)?.includes('Edited twice.'), onRemote(repo, 2)?.includes('Second.'), onRemote(repo, 3)]).toEqual([true, true, null]);
      expect(git(repo.root, 'status', '--porcelain')).toBe('');
      writeFileSync(file(repo, 1), `${readFileSync(file(repo, 1), 'utf8')}\nCall Anna.\n`);
      git(repo.root, 'commit', '-qam', 'by hand');
      await sync(b);
      expect(await inBrain(b, 1)).toMatch(/Edited twice\.[^]*Call Anna\./);
      expect([(await inBrain(b, 2)).includes('Second.'), await inBrain(b, 3)]).toEqual([true, '']);
    }, way === '--abort' ? 2 : 1), 120_000);

    test('git rebase --abort after the rebase replayed an earlier edit of the page', () => withPage(async (b, repo) => {
      git(repo.root, 'branch', 'theirs');
      await save(b, 1, ' Second.');
      await attempt(b);
      await sync(b);
      for (const [branch, text] of [['main', 'ours'], ['theirs', 'theirs']] as const) {
        git(repo.root, 'switch', '-q', branch);
        writeFileSync(join(repo.root, 'README.md'), text);
        git(repo.root, 'commit', '-qam', text);
      }
      git(repo.root, 'switch', '-q', 'main');
      expect(() => git(repo.root, 'rebase', '-q', 'theirs')).toThrow();
      await save(b, 1, ' Edited.');
      await waiting(b, repo);
      git(repo.root, 'rebase', '--abort');
      expect(readFileSync(file(repo, 1), 'utf8')).toContain('Second.');
      await attempt(b);
      expect([await errors(b), onRemote(repo, 1)?.includes('Edited.'), readFileSync(file(repo, 1), 'utf8').includes('Edited.')]).toEqual([[], true, true]);
    }), 120_000);

    test('a later write that is done already: a deleted page and an undone edit stay that way when the earlier backup runs last', () => withPage(async (b, repo) => {
      const lastOne = (i: number) => effectSql(b.engine, `UPDATE persistence_effects SET next_attempt_at=now()+(CASE WHEN id=(SELECT max(id) FROM persistence_effects WHERE data->>'slug'='${pageSlug(i)}' AND kind='git')
        THEN interval '0' ELSE interval '1 hour' END) WHERE kind='git' AND state='queued' AND data->>'slug'='${pageSlug(i)}'`);
      stoppedRebase(repo);
      const before = readFileSync(file(repo, 1), 'utf8');
      await save(b, 2, ' Second.');
      await save(b, 1, ' Edited.');
      await attempt(b);
      const removed = await revision(b, 2);
      await pauseGitEffects(b.engine, () => submitPageMutation(b.ctx('default'), { operation: 'delete_page', params: { slug: pageSlug(2), request_id: randomUUID(), expected_revision: removed!.revision } }));
      await save(b, 1, ' First.');
      await waiting(b, repo);
      expect(readFileSync(file(repo, 1), 'utf8')).toBe(before);
      git(repo.root, 'rebase', '--abort');
      await lastOne(1); await lastOne(2);
      await pass(b.engine);
      expect(await gitStates(b.engine)).toEqual({ committed: 3, queued: 2 });
      await attempt(b);
      await sync(b);
      expect(await gitStates(b.engine)).toEqual({ committed: 5 });
      expect([readFileSync(file(repo, 1), 'utf8'), existsSync(file(repo, 2)), onRemote(repo, 2), await inBrain(b, 2)]).toEqual([before, false, null, '']);
    }), 120_000);

    test('an old commit is checked out while the backup runs: the page waits, and reaches the remote after the switch back', () => withPage(async (b, repo) => {
      await save(b, 2, ' New.');
      effectSeams.beforeUpdateRef = () => { effectSeams.beforeUpdateRef = undefined; git(repo.root, 'checkout', '-q', '--detach', 'HEAD~1'); };
      try { await waiting(b, repo); } finally { effectSeams.beforeUpdateRef = undefined; }
      git(repo.root, 'switch', '-q', 'main');
      await attempt(b);
      await attempt(b);
      expect([await errors(b), onRemote(repo, 2)?.includes('New.'), readFileSync(file(repo, 2), 'utf8').includes('New.')]).toEqual([[], true, true]);
    }), 120_000);

    test('a later write that is done already and was undone by hand since stays undone', () => withPage(async (b, repo) => {
      const before = readFileSync(file(repo, 1), 'utf8');
      git(repo.root, 'checkout', '-q', '--detach');
      await save(b, 1, ' Edited.');
      await attempt(b);
      await save(b, 1, ' Edited twice.');
      await waiting(b, repo);
      git(repo.root, 'switch', '-q', 'main');
      await effectSql(b.engine, "UPDATE persistence_effects SET next_attempt_at=now()+(CASE WHEN id=(SELECT max(id) FROM persistence_effects WHERE kind='git') THEN interval '0' ELSE interval '1 hour' END) WHERE kind='git' AND state='queued'");
      await pass(b.engine);
      expect([await gitStates(b.engine), onRemote(repo, 1)?.includes('Edited twice.')]).toEqual([{ committed: 2, queued: 1 }, true]);
      writeFileSync(file(repo, 1), before);
      git(repo.root, 'commit', '-qam', 'by hand');
      await attempt(b);
      expect([await gitStates(b.engine), readFileSync(file(repo, 1), 'utf8')]).toEqual([{ committed: 3 }, before]);
    }), 120_000);

    test('an undo by hand after the backup was committed and while its push still fails stays', () => withPage(async (b, repo) => {
      const before = readFileSync(file(repo, 1), 'utf8');
      git(repo.root, 'checkout', '-q', '--detach');
      await save(b, 1, ' Edited.');
      await waiting(b, repo);
      git(repo.root, 'switch', '-q', 'main');
      git(repo.root, 'remote', 'set-url', 'origin', `${repo.remote}-away`);
      await attempt(b);
      expect([(await gitStates(b.engine)).committed, git(repo.root, 'show', `HEAD:${pageSlug(1)}.md`).includes('Edited.')]).toEqual([1, true]);
      git(repo.root, 'revert', '--no-edit', 'HEAD');
      git(repo.root, 'remote', 'set-url', 'origin', repo.remote);
      await attempt(b);
      expect([(await gitStates(b.engine)).queued, readFileSync(file(repo, 1), 'utf8'), onRemote(repo, 1)?.includes('Edited.')]).toEqual([undefined, before, false]);
    }, 2), 120_000);

    test('an old commit checked out: the page waits, and reaches the remote after the switch back', () => withPage(async (b, repo) => {
      git(repo.root, 'checkout', '-q', 'HEAD~1');
      await save(b, 2, ' Second.');
      await waiting(b, repo);
      git(repo.root, 'switch', '-q', 'main');
      await attempt(b);
      expect([existsSync(file(repo, 2)), onRemote(repo, 2)?.includes('Second.')]).toEqual([true, true]);
    }), 120_000);

    test('a fact forgotten during a stopped rebase stays out of the file and off the remote after an abort', () => withPage(async (b, repo) => {
      const call = async (name: string, params: Record<string, unknown>) => JSON.parse((await dispatchToolCall(b.engine, name, params, b.ctx('default') as never)).content[0]!.text);
      const fact = await pauseGitEffects(b.engine, () => call('remember', { fact: 'The gate code is 4711.', entity: pageSlug(1), provenance: 'fixture', visibility: 'world' }));
      await attempt(b);
      expect(onRemote(repo, 1)).toContain('4711');
      await sync(b);
      stoppedRebase(repo);
      const live = onRemote(repo, 1)!;
      await pauseGitEffects(b.engine, () => call('forget', { id: fact.fact_id ?? fact.id }));
      for (let i = 0; i < 4; i++) await attempt(b);
      expect(readFileSync(file(repo, 1), 'utf8')).not.toBe(live);
      const struck = readFileSync(file(repo, 1), 'utf8');
      expect(await errors(b)).toEqual(['git_detached_head']);
      git(repo.root, 'rebase', '--abort');
      expect(readFileSync(file(repo, 1), 'utf8')).toBe(live);
      for (let i = 0; i < 4; i++) await attempt(b);
      expect([readFileSync(file(repo, 1), 'utf8'), onRemote(repo, 1)]).toEqual([struck, struck]);
      expect(await errors(b)).toEqual([]);
    }), 120_000);

    test('a sync right after an abort, before the backup ran, keeps the edit on both sides', () => withPage(async (b, repo) => {
      stoppedRebase(repo);
      await save(b, 1, ' Edited.');
      await waiting(b, repo);
      git(repo.root, 'rebase', '--abort');
      await sync(b);
      await attempt(b);
      await sync(b);
      expect([(await inBrain(b, 1)).includes('Edited.'), readFileSync(file(repo, 1), 'utf8').includes('Edited.'), onRemote(repo, 1)?.includes('Edited.')]).toEqual([true, true, true]);
    }), 120_000);

    test('a sync during the rebase, before the backup was tried, stops too', () => withPage(async (b, repo) => {
      stoppedRebase(repo);
      await save(b, 1, ' Edited.');
      await expect(sync(b)).rejects.toMatchObject({ code: 'git_detached_head' });
      await waiting(b, repo);
      git(repo.root, 'rebase', '--abort');
      await attempt(b);
      await sync(b);
      expect([(await inBrain(b, 1)).includes('Edited.'), readFileSync(file(repo, 1), 'utf8').includes('Edited.'), onRemote(repo, 1)?.includes('Edited.')]).toEqual([true, true, true]);
    }), 120_000);

    test('doctor says that writes wait for a branch once they have waited for over 10 minutes', () => withPage(async (b, repo) => {
      git(repo.root, 'checkout', '-q', '--detach');
      await save(b, 2, ' Second.');
      await waiting(b, repo);
      expect((await checkParkedEffects(b.engine)).status).toBe('ok');
      await effectSql(b.engine, "UPDATE persistence_requests SET created_at=created_at - interval '3 days'");
      const said = await checkParkedEffects(b.engine, ['default']);
      expect([said.status, said.message]).toEqual(['warn', expect.stringContaining(`1 saved page write(s) of default are not backed up to Git until somebody finishes or aborts the rebase or bisect in ${repo.root}, or runs git switch <branch> there`)]);
      git(repo.root, 'switch', '-q', 'main');
      await attempt(b);
      expect((await checkParkedEffects(b.engine)).status).toBe('ok');
    }), 120_000);

    test('a file somebody changed by hand before the backup ran stays as it is', () => withPage(async (b, repo) => {
      stoppedRebase(repo);
      await save(b, 1, ' Edited.');
      await waiting(b, repo);
      git(repo.root, 'rebase', '--abort');
      const mine = `${readFileSync(file(repo, 1), 'utf8')}\nMine.\n`;
      writeFileSync(file(repo, 1), mine);
      await attempt(b);
      expect(readFileSync(file(repo, 1), 'utf8')).toBe(mine);
      git(repo.root, 'commit', '-qam', 'by hand');
      await attempt(b);
      expect(readFileSync(file(repo, 1), 'utf8')).toBe(mine);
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
