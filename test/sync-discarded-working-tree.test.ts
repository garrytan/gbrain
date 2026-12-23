/**
 * #12483: a classic sync that imported uncommitted text takes it back once the user discards it.
 *
 * Fails when: a sync answers `up_to_date` while a page holds text that is in no file and no commit, a restored file's
 * page stays deleted, or a removed untracked file's page stays live. PGLite; Postgres too when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { persistSavedIdea } from '../src/commands/brainstorm.ts';
import { manageGitignore } from '../src/commands/sync/gitignore.ts';
import { runSources } from '../src/commands/sources.ts';
import { discardedWorkingTree, COMMITTED, discard, discardAll, editPage, engine, git, makeDirty, pages, record, repo, sync, syncFrom, write } from './helpers/discarded-working-tree.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const backend of testBackends()) {
  describe(`discarded working-tree changes leave the brain (${backend})`, () => {
    discardedWorkingTree(backend);

    test('after --working-tree, a plain sync restores the edit and the deletion and retires the untracked page', async () => {
      await sync(); makeDirty();
      expect(await sync({ workingTree: true })).toBe('synced');
      expect(await pages()).toEqual({ 'notes/plan': 'A draft.', 'notes/scratch': 'Untracked.' });
      discard();
      expect(git('status', '--porcelain')).toBe('');
      await sync();
      expect(await pages()).toEqual(COMMITTED);
      expect(existsSync(join(repo, 'notes/scratch.md'))).toBe(false);
      expect(await sync()).toBe('up_to_date');
    }, 120_000);

    test('after --working-tree, another --working-tree sync does too', async () => {
      await sync(); makeDirty(); await sync({ workingTree: true }); discard(); await sync({ workingTree: true });
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('after --working-tree, sync --full does too and writes no discarded file back', async () => {
      await sync(); makeDirty(); await sync({ workingTree: true }); discard(); await sync({ full: true });
      expect(await pages()).toEqual(COMMITTED);
      expect(existsSync(join(repo, 'notes/scratch.md'))).toBe(false);
    }, 120_000);

    test('a plain sync of a committed file with an uncommitted edit on top', async () => {
      await sync();
      write('plan', 'Second committed plan.'); git('commit', '-qam', 'second'); write('plan', 'A draft on top.');
      await sync();
      git('checkout', '--', 'notes/plan.md');
      await sync();
      expect(await pages()).toEqual({ ...COMMITTED, 'notes/plan': 'Second committed plan.' });
    }, 120_000);

    test('an edit that is still uncommitted keeps its page as it was imported', async () => {
      await sync(); write('plan', 'A draft.'); await sync({ workingTree: true });
      expect(await sync()).toBe('up_to_date');
      expect((await pages())['notes/plan']).toBe('A draft.');
      git('commit', '-qam', 'keep the draft'); await sync();
      expect((await pages())['notes/plan']).toBe('A draft.');
      expect(await engine.getConfig('sync.working_tree_paths.notes')).toBe('{}');
    }, 120_000);

    test('a preview changes neither the pages nor the record', async () => {
      await sync(); makeDirty(); await sync({ workingTree: true }); discard();
      const before = [await pages(), await engine.getConfig('sync.working_tree_paths.notes')];
      expect(await sync({ dryRun: true })).toBe('dry_run');
      expect([await pages(), await engine.getConfig('sync.working_tree_paths.notes')]).toEqual(before);
      await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a run that imported a draft and then failed still takes it back', async () => {
      await sync(); makeDirty();
      const softDelete = engine.softDeletePages;
      engine.softDeletePages = async () => { throw new Error('delete refused'); };
      try { expect(await sync({ workingTree: true })).toBe('blocked_by_failures'); } finally { engine.softDeletePages = softDelete; }
      expect((await pages())['notes/plan']).toBe('A draft.');
      discardAll(); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a run stopped before its bookmark still takes the draft back', async () => {
      await sync();
      write('plan', 'Second committed plan.'); git('commit', '-qam', 'second'); write('plan', 'A draft on top.');
      const setConfig = engine.setConfig.bind(engine);
      engine.setConfig = async (key, value) => { if (key === 'sync.last_run') throw new Error('stopped'); return setConfig(key, value); };
      const anchor = await engine.executeRaw<{ last_commit: string }>("SELECT last_commit FROM sources WHERE id='notes'");
      try { await expect(sync()).rejects.toThrow('stopped'); } finally { engine.setConfig = setConfig; }
      await engine.executeRaw("UPDATE sources SET last_commit=$1 WHERE id='notes'", [anchor[0]!.last_commit]);
      expect((await pages())['notes/plan']).toBe('A draft on top.');
      git('checkout', '--', 'notes/plan.md'); await sync();
      expect((await pages())['notes/plan']).toBe('Second committed plan.');
    }, 120_000);

    test('another checkout of the source undoes nothing the first one imported', async () => {
      await sync(); write('plan', 'A draft.'); write('scratch', 'Untracked.'); await sync({ workingTree: true });
      const other = mkdtempSync(join(tmpdir(), 'gbrain-discard-clone-'));
      try {
        execFileSync('git', ['clone', '-q', repo, other], { stdio: 'pipe' });
        await sync({ repoPath: other });
        expect(await pages()).toEqual({ ...COMMITTED, 'notes/plan': 'A draft.', 'notes/scratch': 'Untracked.' });
      } finally { rmSync(other, { recursive: true, force: true }); }
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='notes'", [repo]);
      discard(); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a page the database authored keeps its text when its uncommitted file is gone', async () => {
      await sync(); write('memo', 'Saved by an agent.'); await sync({ workingTree: true });
      await engine.executeRaw("UPDATE pages SET source_kind='put_page' WHERE source_id='notes' AND slug='notes/memo'");
      unlinkSync(join(repo, 'notes/memo.md')); await sync();
      expect(await pages()).toEqual({ ...COMMITTED, 'notes/memo': 'Saved by an agent.' });
      expect(await sync()).toBe('up_to_date');
    }, 120_000);

    test('a checkout that lost most of the source at once deletes nothing until told to', async () => {
      await sync(); for (let i = 0; i < 12; i++) write(`scratch-${i}`, 'Untracked.');
      await sync({ workingTree: true }); git('clean', '-fdq'); await sync();
      expect(Object.keys(await pages())).toHaveLength(14);
      await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1' }, () => sync());
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a first sync over an uncommitted edit', async () => {
      write('plan', 'A draft before the first sync.');
      await sync();
      git('checkout', '--', 'notes/plan.md');
      await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a recorded file that never imported deletes no page that has its slug', async () => {
      await sync(); write('memo', 'Saved without a file.');
      const softDelete = engine.softDeletePages;
      await sync({ workingTree: true });
      await engine.executeRaw("UPDATE pages SET source_path=NULL WHERE source_id='notes' AND slug='notes/memo'");
      unlinkSync(join(repo, 'notes/memo.md'));
      const deleted: string[] = [];
      engine.softDeletePages = function (this: BrainEngine, slugs, opts) { deleted.push(...slugs); return softDelete.call(this, slugs, opts); };
      try { await sync(); await sync({ full: true }); } finally { engine.softDeletePages = softDelete; }
      expect(deleted).toEqual([]);
      expect((await pages())['notes/memo']).toBe('Saved without a file.');
      expect(await record()).toEqual({});
    }, 120_000);

    for (const full of [false, true]) test(`a page whose file a full sync wrote again stays when that file is lost (then ${full ? '--full' : 'plain'})`, async () => {
      await sync(); write('memo', 'Only the database holds this.'); await sync({ workingTree: true });
      await engine.setConfig('sync.working_tree_paths.notes', '{}');
      unlinkSync(join(repo, 'notes/memo.md'));
      await sync({ full: true });
      expect(existsSync(join(repo, 'notes/memo.md'))).toBe(true);
      await sync({ workingTree: true }); await sync({ full: true });
      git('clean', '-fdq'); await sync({ full });
      expect((await pages())['notes/memo']).toBe('Only the database holds this.');
    }, 120_000);

    test('a saved idea stays when its uncommitted file is lost', async () => {
      await sync();
      const saved = await persistSavedIdea(engine, { slug: 'notes/idea', content: '---\ntype: note\ntitle: Idea\n---\n\nA saved idea.\n', sourceId: 'notes', provenanceVia: 'brainstorm' });
      expect([saved.dbSaved, existsSync(join(repo, 'notes/idea.md'))]).toEqual([true, true]);
      await sync({ workingTree: true }); await sync({ workingTree: true });
      git('clean', '-fdq'); await sync();
      expect((await pages())['notes/idea']).toBe('A saved idea.');
    }, 120_000);

    test('an untracked page that was deleted and written again is discarded like the first time', async () => {
      await sync();
      for (const text of ['Untracked.', 'Untracked again.']) {
        write('scratch', text); await sync({ workingTree: true });
        expect((await pages())['notes/scratch']).toBe(text);
        git('clean', '-fdq'); await sync();
        expect(await pages()).toEqual(COMMITTED);
      }
    }, 120_000);

    test('a checkout deletes no page another checkout imported later at the same path', async () => {
      await sync(); write('scratch', 'From the first checkout.'); await sync({ workingTree: true });
      const other = mkdtempSync(join(tmpdir(), 'gbrain-discard-clone-'));
      try {
        execFileSync('git', ['clone', '-q', repo, other], { stdio: 'pipe' });
        writeFileSync(join(other, 'notes/scratch.md'), '# scratch\n\nFrom the second checkout.\n');
        await sync({ repoPath: other, workingTree: true });
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='notes'", [repo]);
        discard(); await sync();
        expect((await pages())['notes/scratch']).toBe('From the second checkout.');
      } finally { rmSync(other, { recursive: true, force: true }); }
    }, 120_000);

    test('an imported untracked file that Git now ignores stays as it was imported', async () => {
      await sync(); write('scratch', 'Untracked.'); await sync({ workingTree: true });
      writeFileSync(join(repo, '.git/info/exclude'), 'notes/scratch.md\n');
      write('scratch', 'Private text written after the ignore rule.');
      await sync();
      expect((await pages())['notes/scratch']).toBe('Untracked.');
      unlinkSync(join(repo, 'notes/scratch.md')); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    /** Files of a storage.db_only folder are a local cache, never in Git: the database holds the only copy of their pages. */
    const databaseOnly = (dir: string, folder: string, yaml = `storage:\n  db_only:\n    - ${folder}/\n`) => {
      mkdirSync(join(dir, folder), { recursive: true });
      writeFileSync(join(dir, 'gbrain.yml'), yaml);
      git('add', '-A'); git('commit', '-qm', 'storage tiers');
      writeFileSync(join(dir, folder, 'launch.md'), '# launch\n\nA saved post.\n');
    };
    for (const full of [false, true]) test(`the page of a database-only folder stays when its local file is cleared${full ? ' (--full)' : ''}`, async () => {
      databaseOnly(repo, 'media/posts'); await sync();
      manageGitignore(repo);
      expect(git('status', '--porcelain', '--', 'media')).toBe('');
      unlinkSync(join(repo, 'media/posts/launch.md')); await sync({ full });
      expect(await pages()).toEqual({ ...COMMITTED, 'media/posts/launch': 'A saved post.' });
      write('scratch', 'Untracked.'); await sync({ workingTree: true });
      unlinkSync(join(repo, 'notes/scratch.md')); await sync({ full });
      expect(await pages()).toEqual({ ...COMMITTED, 'media/posts/launch': 'A saved post.' });
    }, 120_000);

    const areaPages = async (engine: BrainEngine) => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id='area' AND deleted_at IS NULL ORDER BY slug")).map(row => row.slug);
    test('so does one a subfolder source declares in its own gbrain.yml, and the same folder of another root does not count', async () => {
      const area = join(repo, 'Area');
      databaseOnly(repo, 'media'); databaseOnly(area, 'Local Posts');
      mkdirSync(join(area, 'media')); writeFileSync(join(area, 'media/draft.md'), '# draft\n\nUntracked.\n'); await runSources(engine, ['add', 'area', '--no-federated']);
      const syncArea = () => sync({ repoPath: area, sourceId: 'area', workingTree: true });
      await syncArea(); const before = await areaPages(engine);
      unlinkSync(join(area, 'Local Posts/launch.md')); unlinkSync(join(area, 'media/draft.md')); await syncArea();
      expect(before.filter(slug => /launch|draft/.test(slug))).toHaveLength(2);
      expect((await areaPages(engine)).filter(slug => /launch|draft/.test(slug))).toEqual(before.filter(slug => slug.includes('launch')));
    }, 120_000);

    test('and it stays when the folder is no longer declared later', async () => {
      databaseOnly(repo, 'media/posts'); write('declared', 'Imported before its folder was database-only.'); await sync({ workingTree: true });
      const undeclare = async () => { writeFileSync(join(repo, 'gbrain.yml'), ''); git('commit', '-qam', 'no database-only folder'); await sync(); };
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only:\n    - media/posts/\n    - notes/\n'); git('commit', '-qam', 'both'); await sync();
      unlinkSync(join(repo, 'notes/declared.md')); expect(await sync()).toBe('up_to_date');
      unlinkSync(join(repo, 'media/posts/launch.md')); await undeclare();
      expect(Object.keys(await pages())).toEqual(['media/posts/launch', 'notes/contacts', 'notes/declared', 'notes/plan']);
    }, 120_000);

    test('while gbrain.yml cannot be read, a page waits for the decision', async () => {
      databaseOnly(repo, 'media/posts'); write('scratch', 'Untracked.'); await sync({ workingTree: true });
      writeFileSync(join(repo, 'gbrain.yml'), 'storage:\n  db_only: [media/posts/,\n    other/]\n');
      unlinkSync(join(repo, 'media/posts/launch.md')); unlinkSync(join(repo, 'notes/scratch.md')); await sync();
      expect(await pages()).toEqual({ ...COMMITTED, 'media/posts/launch': 'A saved post.', 'notes/scratch': 'Untracked.' });
      git('checkout', '--', 'gbrain.yml'); await sync();
      expect(await pages()).toEqual({ ...COMMITTED, 'media/posts/launch': 'A saved post.' });
    }, 120_000);

    test('a page whose file is behind a symlink that no longer resolves stays', async () => {
      await sync(); mkdirSync(join(repo, 'notes/later'));
      writeFileSync(join(repo, 'notes/later/idea.md'), '# idea\n\nUntracked.\n'); await sync({ workingTree: true });
      rmSync(join(repo, 'notes/later'), { recursive: true });
      writeFileSync(join(repo, '.git/info/exclude'), 'notes/later\n');
      symlinkSync('/nonexistent/unmounted', join(repo, 'notes/later')); await sync();
      expect((await pages())['notes/later/idea']).toBe('Untracked.');
    }, 120_000);

    for (const full of [false, true]) test(`a page edited after its uncommitted import is neither deleted nor overwritten (${full ? '--full' : 'plain'})`, async () => {
      await sync(); write('plan', 'A draft.'); write('scratch', 'Untracked.'); await sync({ workingTree: true });
      await editPage('scratch', 'Edited in the database.');
      if (!full) await editPage('plan', 'Edited in the database too.');
      discard(); await sync({ full });
      expect(await pages()).toMatchObject({ 'notes/scratch': 'Edited in the database.', 'notes/plan': full ? 'Committed plan.' : 'Edited in the database too.' });
    }, 120_000);

    test('a page another checkout imported from an ignored file stays', async () => {
      await sync(); write('scratch', 'From the first checkout.'); await sync({ workingTree: true });
      const other = mkdtempSync(join(tmpdir(), 'gbrain-discard-clone-'));
      try {
        execFileSync('git', ['clone', '-q', repo, other], { stdio: 'pipe' });
        writeFileSync(join(other, '.git/info/exclude'), 'notes/scratch.md\n');
        writeFileSync(join(other, 'notes/scratch.md'), '# scratch\n\nFrom the second checkout.\n');
        await syncFrom(other, { includeGitignored: true });
        expect((await pages())['notes/scratch']).toBe('From the second checkout.');
        discard(); await sync();
        expect((await pages())['notes/scratch']).toBe('From the second checkout.');
      } finally { rmSync(other, { recursive: true, force: true }); }
    }, 120_000);
  });
}
