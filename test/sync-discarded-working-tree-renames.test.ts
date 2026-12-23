/**
 * #12483: a discarded staged rename keeps the page and its history, and an edit saved since is never undone.
 *
 * Fails when: a sync answers `up_to_date` while a page holds text that is in no file and no commit, a restored file's
 * page stays deleted, or a removed untracked file's page stays live. PGLite; Postgres too when DATABASE_URL is set.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { persistSavedIdea } from '../src/commands/brainstorm.ts';
import { restoredWorkingTreePaths } from '../src/commands/sync/working-tree-paths.ts';
import { discardedWorkingTree, before, COMMITTED, deletePage, discard, discardAll, editPage, engine, git, history, ids, pages, record, rename, repo, sync, twoVersions, write } from './helpers/discarded-working-tree.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const backend of testBackends()) {
  describe(`discarded working-tree changes leave the brain (${backend})`, () => {
    discardedWorkingTree(backend);

    for (const [name, then] of Object.entries({
      'discarded': async () => { git('reset', '-q', '--hard'); await sync(); await sync(); },
      'discarded before a sync --full': async () => { git('reset', '-q', '--hard'); await sync({ full: true }); await sync(); },
      'discarded with a new draft at the old name': async () => { git('reset', '-q', '--hard'); write('plan', 'A new draft.'); await sync({ workingTree: true }); git('checkout', '--', '.'); await sync(); },
      'followed by another one and discarded': async () => { rename('plan-b', 'plan-c'); await sync({ workingTree: true }); git('reset', '-q', '--hard'); await sync(); },
      'followed by another one and committed': async () => { rename('plan-b', 'plan-c'); git('commit', '-qm', 'move'); await sync(); await sync(); },
      'undone at the old name only': async () => { git('checkout', 'HEAD', '--', 'notes/plan.md'); await sync({ workingTree: true }); await sync(); },
    })) test(`a staged rename loses neither the page nor its history when it is ${name}`, async () => {
      const { id, versions } = await twoVersions();
      rename('plan', 'plan-b'); await sync({ workingTree: true });
      expect((await ids())['notes/plan-b']).toBe(id);
      await then();
      expect((await history()).get(id) ?? -1).toBeGreaterThanOrEqual(versions);
      expect(Object.values(await pages())).toContain('Second committed plan.');
    }, 120_000);

    test('a sync --working-tree after the old name of a staged rename came back makes no second page', async () => {
      const { id } = await twoVersions();
      rename('plan', 'plan-b'); await sync({ workingTree: true });
      git('checkout', 'HEAD', '--', 'notes/plan.md'); await sync({ workingTree: true });
      expect(await ids()).toEqual({ 'notes/contacts': (await ids())['notes/contacts']!, 'notes/plan-b': id });
    }, 120_000);

    for (const full of [false, true]) test(`a staged rename imported by sync --full and discarded gives the page its history back (then ${full ? '--full' : 'plain'})`, async () => {
      const { id, versions } = await twoVersions();
      rename('plan', 'plan-b'); await sync({ full: true });
      expect(Object.keys(await pages())).toEqual(['notes/contacts', 'notes/plan-b']);
      git('reset', '-q', '--hard'); await sync({ full });
      expect(await pages()).toEqual({ ...COMMITTED, 'notes/plan': 'Second committed plan.' });
      expect((await ids())['notes/plan']).toBe(id);
      expect((await history()).get(id)).toBeGreaterThanOrEqual(versions);
      expect(await record()).toEqual({});
    }, 120_000);

    test('chained staged renames, discarded, lose no page', async () => {
      await sync(); const before = Object.values(await ids());
      rename('contacts', 'people'); rename('plan', 'contacts'); await sync({ workingTree: true });
      git('reset', '-q', '--hard'); await sync(); await sync();
      expect([...(await history()).keys()]).toEqual(expect.arrayContaining(before));
    }, 120_000);

    test('a page deleted on purpose after its uncommitted import stays deleted', async () => {
      await sync(); write('plan', 'A draft.'); await sync({ workingTree: true });
      await deletePage('plan'); discardAll(); await sync();
      expect(await pages()).toEqual({ 'notes/contacts': 'Committed contacts.' });
    }, 120_000);

    test('a page saved and deleted again after an uncommitted removal stays deleted with its text', async () => {
      await sync(); unlinkSync(join(repo, 'notes/contacts.md')); await sync({ workingTree: true });
      await engine.putPage('notes/contacts', { type: 'note', title: 'contacts', compiled_truth: 'Saved later.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });
      await deletePage('contacts'); discardAll(); await sync();
      expect(await pages()).toEqual({ 'notes/plan': 'Committed plan.' });
      expect((await engine.getPage('notes/contacts', { sourceId: 'notes', includeDeleted: true }))?.compiled_truth).toBe('Saved later.');
    }, 120_000);

    test('a page removed by a sync and purged since comes back from its restored file', async () => {
      await sync(); unlinkSync(join(repo, 'notes/contacts.md')); await sync({ workingTree: true });
      await engine.executeRaw("DELETE FROM pages WHERE source_id='notes' AND slug='notes/contacts'");
      discardAll(); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    /** Runs `edit` once, right before the engine's next `method` call that `when` accepts. */

    test('an edit saved while the undo is running is neither deleted nor overwritten', async () => {
      await sync(); write('plan', 'A draft.'); write('scratch', 'Untracked.'); await sync({ workingTree: true }); discard();
      await before('resolveSlugsByPaths', () => true, () => editPage('scratch', 'Edited during the sync.'), () =>
        before('getPage', slug => slug === 'notes/plan', () => editPage('plan', 'Edited during the sync too.'), async () => expect(await sync()).toBe('synced')));
      expect(await pages()).toEqual({ ...COMMITTED, 'notes/plan': 'Edited during the sync too.', 'notes/scratch': 'Edited during the sync.' });
      expect(await sync()).toBe('up_to_date');
    }, 120_000);

    test('an edit saved right after the uncommitted import is not taken for it', async () => {
      await sync(); write('plan', 'A draft.'); write('scratch', 'Untracked.');
      await before('setConfig', key => key === 'sync.working_tree_paths.notes', async () => { await editPage('plan', 'Edited at once.'); await editPage('scratch', 'Edited at once too.'); },
        () => sync({ workingTree: true }));
      discard(); await sync(); await sync();
      expect(await pages()).toEqual({ ...COMMITTED, 'notes/plan': 'Edited at once.', 'notes/scratch': 'Edited at once too.' });
    }, 120_000);

    test('an uncommitted file that says what its page already says is not an import to undo', async () => {
      await sync();
      await engine.putPage('notes/plan', { type: 'note', title: 'plan', compiled_truth: 'Saved by an agent.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });
      writeFileSync(join(repo, 'notes/plan.md'), '---\ntype: note\ntitle: plan\n---\n\nSaved by an agent.\n');
      await sync({ workingTree: true }); await sync({ workingTree: true });
      git('checkout', '--', 'notes/plan.md'); await sync();
      expect((await pages())['notes/plan']).toBe('Saved by an agent.');
    }, 120_000);

    test('a page saved where a file never imported stays', async () => {
      await sync(); writeFileSync(join(repo, 'notes/idea.md'), '---\ntitle: [unclosed\n---\n\nBroken.\n');
      await sync({ workingTree: true }); unlinkSync(join(repo, 'notes/idea.md')); await sync();
      await persistSavedIdea(engine, { slug: 'notes/idea', content: '---\ntype: note\ntitle: Idea\n---\n\nA saved idea.\n', sourceId: 'notes', provenanceVia: 'brainstorm' });
      await sync({ workingTree: true }); rmSync(join(repo, 'notes/idea.md'), { force: true }); await sync();
      expect((await pages())['notes/idea']).toBe('A saved idea.');
    }, 120_000);

    test('a page saved after a file failed to import stays when its own file is lost', async () => {
      await sync(); writeFileSync(join(repo, 'notes/idea.md'), '---\ntitle: [unclosed\n---\n\nBroken.\n');
      await sync({ workingTree: true }); unlinkSync(join(repo, 'notes/idea.md'));
      await persistSavedIdea(engine, { slug: 'notes/idea', content: '---\ntype: note\ntitle: Idea\n---\n\nA saved idea.\n', sourceId: 'notes', provenanceVia: 'brainstorm' });
      rmSync(join(repo, 'notes/idea.md'), { force: true }); await sync();
      expect((await pages())['notes/idea']).toBe('A saved idea.');
    }, 120_000);

    for (const full of [false, true]) test(`a page saved at the old name of a staged rename is not overwritten when the rename is discarded (${full ? '--full' : 'plain'})`, async () => {
      await sync(); rename('plan', 'plan-b'); await sync({ workingTree: true });
      await engine.putPage('notes/plan', { type: 'note', title: 'plan', compiled_truth: 'Saved by an agent.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });
      git('reset', '-q', '--hard'); await sync({ full });
      const bodies = await engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE source_id='notes' AND deleted_at IS NULL UNION ALL SELECT compiled_truth FROM page_versions");
      expect(bodies.map(row => row.body)).toContain('Saved by an agent.');
      if (!full) expect((await pages())['notes/plan']).toBe('Saved by an agent.');
    }, 120_000);

    test('a sync that also extracts still undoes its import', async () => {
      await sync({ noExtract: false }); write('plan', 'A draft about [[notes/contacts]].'); write('scratch', 'Untracked, see [[notes/plan]].');
      await sync({ workingTree: true, noExtract: false }); discard(); await sync({ noExtract: false });
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a file whose content filter is switched off is tracked', async () => {
      writeFileSync(join(repo, '.gitattributes'), '*.md -filter\n'); git('add', '-A'); git('commit', '-qm', 'attributes');
      await sync(); write('plan', 'A draft.'); await sync({ workingTree: true });
      git('checkout', '--', '.'); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('the cost estimate counts the files a discard brings back', async () => {
      await sync(); write('plan', 'A draft.'); await sync({ workingTree: true });
      expect(await restoredWorkingTreePaths(engine, 'notes', repo)).toEqual([]);
      git('checkout', '--', 'notes');
      expect(await restoredWorkingTreePaths(engine, 'notes', repo)).toEqual(['notes/plan.md']);
      expect(await restoredWorkingTreePaths(engine, 'notes', join(repo, 'notes'))).toEqual(['plan.md']);
      await sync();
      expect(await restoredWorkingTreePaths(engine, 'notes', repo)).toEqual([]);
    }, 120_000);

    const manyNotes = async () => {
      for (let i = 0; i < 18; i++) write(`other-${i}`, `Committed ${i}.`);
      git('add', '-A'); git('commit', '-qm', 'many notes'); await sync();
      write('scratch', 'Untracked.'); await sync({ workingTree: true });
    };

    test('sync --full counts a removed untracked file together with the removed committed ones before it deletes', async () => {
      await manyNotes(); await editPage('contacts', 'Saved in the database only.');
      const all = Object.keys(await pages());
      expect(all).toHaveLength(21);
      for (const slug of all) if (slug !== 'notes/plan') unlinkSync(join(repo, `${slug}.md`));
      await sync({ full: true });
      expect(Object.keys(await pages())).toEqual(all);
      expect((await pages())['notes/contacts']).toBe('Saved in the database only.');
      await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1' }, () => sync({ full: true }));
      expect(await pages()).toEqual({ 'notes/plan': 'Committed plan.' });
      expect(existsSync(join(repo, 'notes/scratch.md'))).toBe(false);
    }, 120_000);

    test('sync --full keeps to sync.max_deletes across removed untracked and committed files', async () => {
      await sync(); write('scratch', 'Untracked.'); await sync({ workingTree: true });
      await engine.setConfig('sync.max_deletes.source.notes', '1');
      unlinkSync(join(repo, 'notes/scratch.md')); unlinkSync(join(repo, 'notes/contacts.md'));
      await sync({ full: true });
      expect(await pages()).toEqual({ ...COMMITTED, 'notes/scratch': 'Untracked.' });
      await engine.setConfig('sync.max_deletes.source.notes', '2');
      await sync({ full: true });
      expect(await pages()).toEqual({ 'notes/plan': 'Committed plan.' });
    }, 120_000);

    test('a page without a file that an uncommitted removal deleted is not given that file when it returns', async () => {
      await sync(); write('idea', 'A file this source never imported.'); git('add', '-A'); git('commit', '-qm', 'idea');
      await sync({ exclude: ['notes/idea.md'] });
      await engine.putPage('notes/idea', { type: 'note', title: 'idea', compiled_truth: 'Saved without a file.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });
      unlinkSync(join(repo, 'notes/idea.md')); await sync({ workingTree: true });
      git('checkout', '--', 'notes/idea.md'); await sync();
      expect((await engine.getPage('notes/idea', { sourceId: 'notes', includeDeleted: true }))?.compiled_truth).toBe('Saved without a file.');
      expect(await record()).toEqual({});
    }, 120_000);

    describe('code files', () => {
      const SLUG = 'src-app-ts', CODE = 'export const version = 1;';
      const writeCode = (text: string, name = 'app') => writeFileSync(join(repo, `src/${name}.ts`), `${text}\n`);
      const syncCode = (extra: Record<string, unknown> = {}) => sync({ strategy: 'code', ...extra });
      const code = async () => Object.fromEntries(Object.entries(await codeBodies()).map(([slug, body]) => [slug, body.trim()]));
      const codeBodies = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; body: string }>(
        "SELECT slug, compiled_truth AS body FROM pages WHERE source_id='notes' AND deleted_at IS NULL ORDER BY slug")).map(r => [r.slug, r.body]));
      beforeEach(async () => { mkdirSync(join(repo, 'src')); writeCode(CODE); git('add', '-A'); git('commit', '-qm', 'code'); await syncCode(); }, 120_000);

      test('a restored code file does not overwrite the page saved at its slug since', async () => {
        unlinkSync(join(repo, 'src/app.ts')); await syncCode({ workingTree: true });
        await engine.executeRaw("DELETE FROM pages WHERE source_id='notes' AND slug=$1", [SLUG]);
        await engine.putPage(SLUG, { type: 'code', page_kind: 'code', title: 'Kept', compiled_truth: 'Saved by an agent.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });
        git('checkout', '--', 'src/app.ts'); await syncCode();
        expect(await code()).toEqual({ [SLUG]: 'Saved by an agent.' });
      }, 120_000);

      test('an edit saved while the undo is running is not overwritten', async () => {
        unlinkSync(join(repo, 'src/app.ts')); await syncCode({ workingTree: true }); git('checkout', '--', 'src/app.ts');
        await before('getPage', slug => slug === SLUG, async () => { await engine.executeRaw("DELETE FROM pages WHERE source_id='notes' AND slug=$1", [SLUG]);
          await engine.putPage(SLUG, { type: 'code', page_kind: 'code', title: 'Kept', compiled_truth: 'Saved during the sync.', timeline: '', frontmatter: {} }, { sourceId: 'notes' }); }, () => syncCode());
        expect(await code()).toEqual({ [SLUG]: 'Saved during the sync.' });
      }, 120_000);

      test('an untracked code file that is moved keeps its page', async () => {
        writeFileSync(join(repo, 'notes/draft.ts'), 'export const draft = 1;\n'); await syncCode({ workingTree: true });
        const made = async () => engine.executeRaw<{ id: number | string; source_path: string }>("SELECT id, source_path FROM pages WHERE source_id='notes' AND source_path LIKE '%draft%' AND deleted_at IS NULL");
        const [before] = await made();
        mkdirSync(join(repo, 'lib')); renameSync(join(repo, 'notes/draft.ts'), join(repo, 'lib/draft.ts')); await syncCode({ workingTree: true });
        expect(await made()).toEqual([{ id: before!.id, source_path: 'lib/draft.ts' }]);
      }, 120_000);

      test('discarded edits, removals and new files are undone', async () => {
        writeCode('export const version = 999;'); writeCode('export const scratch = true;', 'scratch'); await syncCode({ workingTree: true });
        expect(await code()).toEqual({ [SLUG]: 'export const version = 999;', 'src-scratch-ts': 'export const scratch = true;' });
        discardAll(); await syncCode();
        expect(await code()).toEqual({ [SLUG]: CODE });
        unlinkSync(join(repo, 'src/app.ts')); await syncCode({ workingTree: true });
        expect(await code()).toEqual({});
        discardAll(); await syncCode();
        expect(await code()).toEqual({ [SLUG]: CODE });
        expect(await syncCode()).toBe('up_to_date');
      }, 120_000);
    });

    test('a restored file over the single-string ceiling does not overwrite the page saved at its slug since', async () => {
      await engine.setConfig('pages.segmented_storage', 'on');
      const line = '- journal line with enough text to fill a segment quickly\n';
      writeFileSync(join(repo, 'notes/big.md'), `---\ntype: concept\ntitle: Big\n---\n\n# Big\n\n${line.repeat(Math.ceil(25 * 1024 ** 2 / line.length))}`);
      git('add', '-A'); git('commit', '-qm', 'big'); await sync({ full: true });
      expect(await engine.executeRaw("SELECT body_storage FROM pages WHERE source_id='notes' AND slug='notes/big'")).toEqual([{ body_storage: 'segmented' }]);
      unlinkSync(join(repo, 'notes/big.md')); await sync({ workingTree: true });
      expect(await pages()).toEqual(COMMITTED);
      await engine.executeRaw("DELETE FROM pages WHERE source_id='notes' AND slug='notes/big'");
      await engine.putPage('notes/big', { type: 'note', title: 'big', compiled_truth: 'Saved by an agent.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });
      git('checkout', '--', 'notes/big.md'); await sync();
      expect((await pages())['notes/big']).toBe('Saved by an agent.');
    }, 240_000);
  });
}
