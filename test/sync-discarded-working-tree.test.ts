/**
 * #12483: a classic sync that imported uncommitted text takes it back once the user discards it.
 *
 * Fails when: a sync answers `up_to_date` while a page holds text that is in no file and no commit, a restored file's
 * page stays deleted, or a removed untracked file's page stays live. PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { persistSavedIdea } from '../src/commands/brainstorm.ts';
import { performSync } from '../src/commands/sync.ts';
import { manageGitignore } from '../src/commands/sync/gitignore.ts';
import { restoredWorkingTreePaths } from '../src/commands/sync/working-tree-paths.ts';
import { runSources } from '../src/commands/sources.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const backend of testBackends()) {
  describe(`discarded working-tree changes leave the brain (${backend})`, () => {
    let repo: string, engine: BrainEngine, close: () => Promise<void>;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    const write = (name: string, text: string) => writeFileSync(join(repo, 'notes', `${name}.md`), `# ${name}\n\n${text}\n`);
    const sync = async (extra: Record<string, unknown> = {}) =>
      (await performSync(engine, { repoPath: repo, sourceId: 'notes', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...extra })).status;
    const pages = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; body: string }>(
      "SELECT slug, compiled_truth AS body FROM pages WHERE source_id='notes' AND deleted_at IS NULL ORDER BY slug")).map(r => [r.slug, r.body.split('\n').pop()]));
    const COMMITTED = { 'notes/contacts': 'Committed contacts.', 'notes/plan': 'Committed plan.' };

    beforeEach(async () => {
      repo = mkdtempSync(join(tmpdir(), 'gbrain-discard-'));
      git('init', '-q', '-b', 'main'); git('config', 'user.email', 'writer@example.invalid'); git('config', 'user.name', 'Writer');
      mkdirSync(join(repo, 'notes'));
      write('plan', 'Committed plan.'); write('contacts', 'Committed contacts.');
      git('add', '-A'); git('commit', '-qm', 'notes');
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
      await runSources(engine, ['add', 'notes', '--no-federated']);
    }, 120_000);
    afterEach(async () => { await close(); rmSync(repo, { recursive: true, force: true }); });

    const makeDirty = () => { write('plan', 'A draft.'); unlinkSync(join(repo, 'notes/contacts.md')); write('scratch', 'Untracked.'); };
    const discardAll = () => { git('checkout', '--', '.'); git('clean', '-fdq'); };
    const discard = () => { git('checkout', '--', 'notes'); unlinkSync(join(repo, 'notes/scratch.md')); };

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

    const record = async () => JSON.parse(await engine.getConfig('sync.working_tree_paths.notes') ?? '{}') as Record<string, unknown>;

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

    const ids = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; id: number }>(
      "SELECT slug, id FROM pages WHERE source_id='notes' AND deleted_at IS NULL ORDER BY slug")).map(r => [r.slug, Number(r.id)]));
    /** An edit saved to the database alone. */
    const editPage = (name: string, text: string) => engine.executeRaw("UPDATE pages SET compiled_truth=$1 WHERE source_id='notes' AND slug=$2", [text, `notes/${name}`]);
    const syncFrom = async (other: string, extra: Record<string, unknown> = {}) => {
      await sync({ repoPath: other, ...extra });
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='notes'", [repo]);
    };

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

    /** Every live page's id with the number of versions kept for it. */
    const history = async () => new Map((await engine.executeRaw<{ id: number; versions: number }>(
      "SELECT id, (SELECT count(*)::int FROM page_versions v WHERE v.page_id=p.id) AS versions FROM pages p WHERE source_id='notes' AND deleted_at IS NULL")).map(r => [Number(r.id), Number(r.versions)]));
    const twoVersions = async () => {
      await sync(); write('plan', 'Second committed plan.'); git('commit', '-qam', 'second'); await sync();
      return { id: (await ids())['notes/plan']!, versions: (await history()).get((await ids())['notes/plan']!)! };
    };
    const rename = (from: string, to: string) => git('mv', `notes/${from}.md`, `notes/${to}.md`);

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

    const deletePage = (name: string) => engine.softDeletePages([`notes/${name}`], { sourceId: 'notes' });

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
    const before = async (method: 'resolveSlugsByPaths' | 'getPage' | 'setConfig', when: (first: unknown) => boolean, edit: () => Promise<unknown>, run: () => Promise<unknown>) => {
      const original = engine[method] as (...args: unknown[]) => Promise<unknown>;
      let edited = false;
      (engine as unknown as Record<string, unknown>)[method] = async function (this: BrainEngine, ...args: unknown[]) {
        if (!edited && when(args[0])) { edited = true; await edit(); }
        return original.apply(this, args);
      };
      try { await run(); } finally { (engine as unknown as Record<string, unknown>)[method] = original; }
      expect(edited).toBe(true);
    };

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

    describe('an untracked file that is moved', () => {
      const idea = (text: string, id = 'idea-1', title = 'Idea') => `---\n${id ? `id: ${id}\n` : ''}title: ${title}\n---\n\n${text}\n`;
      const at = (path: string) => join(repo, path);
      const page = async (slug: string) => (await engine.executeRaw<{ id: number | string }>(
        "SELECT id FROM pages WHERE source_id='notes' AND slug=$1 AND deleted_at IS NULL", [slug])).map(row => Number(row.id))[0];
      /** An imported untracked note with a second version, a timeline entry and an attachment that only the database holds. */
      const draft = async (id = 'idea-1') => {
        mkdirSync(at('projects'), { recursive: true });
        writeFileSync(at('notes/idea.md'), idea('First text.', id)); await sync({ workingTree: true });
        writeFileSync(at('notes/idea.md'), idea('Second text.', id)); await sync({ workingTree: true });
        await engine.addTimelineEntry('notes/idea', { date: '2026-12-01', summary: 'Shown to the team', source: 'agent' }, { sourceId: 'notes' });
        const made = (await page('notes/idea'))!;
        await engine.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash)
          VALUES ('notes', 'notes/idea', $1, 'sketch.png', 'notes/idea/sketch.png', 'synthetic-hash')`, [made]);
        return made;
      };
      const move = (to = 'projects/idea.md') => renameSync(at('notes/idea.md'), at(to));
      const commit = () => { git('add', '-A'); git('commit', '-qm', 'file the idea'); };
      /** The page at `slug` is the one `draft` made, with everything it had. */
      const expectKept = async (made: number, slug = 'notes/idea') => {
        expect(await page(slug)).toBe(made);
        expect((await engine.getVersions(slug, { sourceId: 'notes' })).some(version => version.compiled_truth?.includes('First text.'))).toBe(true);
        expect((await engine.getTimeline(slug, { sourceId: 'notes' })).map(entry => entry.summary)).toContain('Shown to the team');
        expect(await engine.executeRaw("SELECT p.slug FROM files f JOIN pages p ON p.id=f.page_id WHERE f.filename='sketch.png'")).toEqual([{ slug }]);
      };
      /** And no other page is left of it. */
      const expectCarried = async (made: number, slug = 'projects/idea', text = 'Second text.') => {
        expect(await pages()).toEqual({ ...COMMITTED, [slug]: text });
        await expectKept(made, slug);
      };

      for (const [how, extra, committed] of [['--working-tree', { workingTree: true }, false], ['--full', { full: true }, false], ['plain, once committed', {}, true]] as const) {
        test(`keeps its page and what only the database holds (${how})`, async () => {
          await sync(); const made = await draft();
          move(); if (committed) commit();
          await sync(extra);
          await expectCarried(made);
          await sync();
          await expectCarried(made);
        }, 120_000);

        test(`also when the move changed it (${how})`, async () => {
          await sync(); const made = await draft();
          move(); writeFileSync(at('projects/idea.md'), idea('Third text.')); if (committed) commit();
          await sync(extra);
          await expectCarried(made, 'projects/idea', 'Third text.');
        }, 120_000);

        test(`also without an id, when it was only moved (${how})`, async () => {
          await sync(); const made = await draft('');
          move('projects/renamed.md'); if (committed) commit();
          await sync(extra);
          await expectCarried(made, 'projects/renamed');
        }, 120_000);
      }

      for (const [how, extra, committed] of [['--working-tree', { workingTree: true }, false], ['--full', { full: true }, false], ['plain, once committed', {}, true]] as const) {
        for (const [left, to, title] of [['its file name', 'projects/idea.md', 'Another title'], ['its title', 'projects/renamed.md', 'Idea']] as const) test(`without an id, when the move also changed it, keeps its old page while ${left} fits the new file (${how})`, async () => {
          await sync(); const made = await draft('');
          move(to); writeFileSync(at(to), idea('Third text.', '', title)); if (committed) commit();
          for (const run of [extra, {}, { full: true }]) {
            await sync(run);
            expect(await pages()).toEqual({ ...COMMITTED, 'notes/idea': 'Second text.', [to.replace('.md', '')]: 'Third text.' });
            await expectKept(made);
          }
          expect(existsSync(at('notes/idea.md'))).toBe(false);
        }, 120_000);
      }

      test('waits for the sync that imports the new path', async () => {
        await sync(); const made = await draft();
        move(); writeFileSync(at('projects/idea.md'), idea('Third text.'));
        await sync(); await sync();
        expect(await page('notes/idea')).toBe(made);
        commit(); await sync();
        await expectCarried(made, 'projects/idea', 'Third text.');
      }, 120_000);

      for (const [why, line] of [['another slug', 'slug: somewhere/else'], ['broken YAML', 'aliases: [open']] as const) for (const full of [false, true]) test(`waits while the file at the new path cannot be imported (${why}${full ? ', --full' : ''})`, async () => {
        await sync(); const made = await draft();
        move(); writeFileSync(at('projects/idea.md'), `---\nid: idea-1\ntitle: Idea\n${line}\n---\n\nThird text.\n`);
        await sync(full ? { full: true } : { workingTree: true });
        expect((await engine.executeRaw<{ id: number | string }>("SELECT id FROM pages WHERE id=$1 AND deleted_at IS NULL", [made])).length).toBe(1);
        expect(existsSync(at('notes/idea.md'))).toBe(false);
        writeFileSync(at('projects/idea.md'), idea('Third text.'));
        await sync(full ? { full: true } : { workingTree: true });
        await expectCarried(made, 'projects/idea', 'Third text.');
      }, 120_000);

      for (const id of ['idea-1', '']) for (const full of [false, true]) test(`waits, and no sync fails, while the new file starts with a line gbrain does not read (${id ? 'with' : 'without'} an id${full ? ', --full' : ''})`, async () => {
        await sync(); const made = await draft(id), extra = full ? { full: true } : { workingTree: true };
        move(); writeFileSync(at('projects/idea.md'), `--- draft\n\n${idea('Third text.', id)}`); write('later', 'Another note.');
        await sync(extra); await sync(extra);
        expect(await pages()).toEqual({ ...COMMITTED, 'notes/idea': 'Second text.', 'notes/later': 'Another note.' });
        await expectKept(made);
        writeFileSync(at('projects/idea.md'), idea('Second text.', id)); await sync(extra);
        await expectKept(made, id ? 'projects/idea' : 'notes/idea');
      }, 120_000);

      for (const full of [false, true]) test(`is discarded like any other once the moved file is removed (moved with ${full ? '--full' : '--working-tree'})`, async () => {
        await sync(); await draft();
        move(); await sync(full ? { full: true } : { workingTree: true });
        unlinkSync(at('projects/idea.md')); await sync();
        expect(await pages()).toEqual(COMMITTED);
      }, 120_000);

      test('moved twice keeps its page', async () => {
        await sync(); const made = await draft();
        move(); await sync({ workingTree: true });
        renameSync(at('projects/idea.md'), at('notes/final.md')); commit(); await sync();
        await expectCarried(made, 'notes/final');
      }, 120_000);

      describe('the page goes to no other file', () => {
        const page2 = async (slug: string, summary: string) => {
          await engine.addTimelineEntry(slug, { date: '2026-12-01', summary, source: 'agent' }, { sourceId: 'notes' });
          return (await page(slug))!;
        };
        const timeline = async (slug: string) => (await engine.getTimeline(slug, { sourceId: 'notes' })).map(entry => entry.summary);
        const [same, forms] = [idea('The same text.', ''), ['--working-tree', '--full']];
        const extra = (how: string) => how === '--full' ? { full: true } : { workingTree: true };

        for (const [why, head] of [['', 'title: Template\n'], [', under an empty frontmatter block', '']] as const) for (const how of forms) test(`one that only quotes its id in the text (${how}${why})`, async () => {
          await sync(); const made = await draft();
          unlinkSync(at('notes/idea.md'));
          writeFileSync(at('projects/idea.md'), `---\n${head}---\n\nStart a note with:\n\nid: idea-1\n\n---\n\nThen write.\n`);
          await sync(extra(how));
          expect(await page('projects/idea')).not.toBe(made);
          expect(await timeline('projects/idea')).toEqual([]);
          expect(await page('notes/idea')).toBeUndefined();
        }, 120_000);

        for (const when of ['before it', 'after it']) for (const how of ['plain', ...forms]) test(`a committed one that came ${when} and lost its page (${how})`, async () => {
          const old = async () => {
            mkdirSync(at('projects')); writeFileSync(at('projects/old.md'), same); git('add', 'projects'); git('commit', '-qm', 'old'); await sync();
            await engine.executeRaw("DELETE FROM pages WHERE source_id='notes' AND slug='projects/old'");
          };
          await sync(); if (when === 'before it') await old();
          writeFileSync(at('notes/draft.md'), same); await sync({ workingTree: true });
          const made = await page2('notes/draft', 'From the draft'); if (when === 'after it') await old();
          unlinkSync(at('notes/draft.md')); await sync(how === 'plain' ? {} : extra(how));
          expect(await page('notes/draft')).toBeUndefined();
          expect(await page('projects/old')).not.toBe(made);
          expect(await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND deleted_at IS NOT NULL', [made])).toHaveLength(1);
        }, 120_000);

        for (const how of forms) for (const [kept, gone] of [['a', 'b'], ['b', 'a']] as const) test(`one of two with the same text that was moved gets its own page (${kept}, ${how})`, async () => {
          await sync(); mkdirSync(at('projects'));
          for (const name of ['a', 'b']) writeFileSync(at(`notes/${name}.md`), same);
          await sync({ workingTree: true });
          await page2(`notes/${gone}`, 'From the removed one'); const made = await page2(`notes/${kept}`, 'From the moved one');
          unlinkSync(at(`notes/${gone}.md`)); renameSync(at(`notes/${kept}.md`), at(`projects/${kept}.md`)); await sync(extra(how));
          expect(await page(`projects/${kept}`)).toBe(made);
          expect(await timeline(`projects/${kept}`)).toEqual(['From the moved one']);
          expect(await page(`notes/${gone}`)).toBeUndefined();
        }, 120_000);

        for (const how of forms) test(`when two fit it both pages stay, and so does their history (${how})`, async () => {
          writeFileSync(at('notes/a.md'), '# Old\n\nA note that was committed once.\n'); commit(); await sync();
          git('rm', '-q', 'notes/a.md'); git('commit', '-qm', 'drop it'); await sync();
          await engine.executeRaw("DELETE FROM pages WHERE source_id='notes' AND slug='notes/a'");
          mkdirSync(at('projects'));
          for (const name of ['a', 'b']) writeFileSync(at(`notes/${name}.md`), same);
          await sync({ workingTree: true });
          const made = [await page2('notes/a', 'From a'), await page2('notes/b', 'From b')];
          unlinkSync(at('notes/a.md')); renameSync(at('notes/b.md'), at('projects/new.md'));
          for (const run of [extra(how), {}, { full: true }, {}]) {
            await sync(run);
            expect([await page('notes/a'), await page('notes/b')]).toEqual(made);
            expect([existsSync(at('notes/a.md')), existsSync(at('notes/b.md'))]).toEqual([false, false]);
          }
          expect([await timeline('notes/a'), await timeline('notes/b'), await timeline('projects/new')]).toEqual([['From a'], ['From b'], []]);
        }, 120_000);

        for (const how of forms) test(`when it fits two new files its page stays, and so does its history (${how})`, async () => {
          await sync(); const made = await draft('');
          unlinkSync(at('notes/idea.md'));
          for (const name of ['first', 'second']) writeFileSync(at(`projects/${name}.md`), idea('Second text.', ''));
          await sync(); expect(await page('notes/idea')).toBe(made);
          for (const run of [extra(how), {}, { full: true }]) { await sync(run); expect(await page('notes/idea')).toBe(made); }
          expect([await timeline('notes/idea'), await timeline('projects/first'), await timeline('projects/second')]).toEqual([['Shown to the team'], [], []]);
          expect(existsSync(at('notes/idea.md'))).toBe(false);
        }, 120_000);

        for (const how of forms) test(`of two new files with its id one gets the page, with all of it (${how})`, async () => {
          await sync(); const made = await draft();
          unlinkSync(at('notes/idea.md'));
          for (const name of ['first', 'second']) writeFileSync(at(`projects/${name}.md`), idea(`The ${name} text.`));
          await sync(extra(how)); await sync();
          const [first, second] = [await page('projects/first'), await page('projects/second')];
          expect([first, second].filter(id => id === made)).toHaveLength(1);
          expect(await timeline(first === made ? 'projects/first' : 'projects/second')).toEqual(['Shown to the team']);
          expect(await timeline(first === made ? 'projects/second' : 'projects/first')).toEqual([]);
          expect(await page('notes/idea')).toBeUndefined();
        }, 120_000);

        for (const how of forms) test(`a page deleted at the new name stays deleted there, and the moved note's page stays (${how})`, async () => {
          mkdirSync(at('projects')); writeFileSync(at('projects/idea.md'), '# Old\n\nAn old idea.\n'); commit(); await sync();
          const old = (await page('projects/idea'))!;
          git('rm', '-q', 'projects/idea.md'); git('commit', '-qm', 'drop it'); await sync();
          const made = await draft();
          move();
          for (const run of [extra(how), {}, { full: true }]) { await sync(run); expect(await page('notes/idea')).toBe(made); }
          expect(existsSync(at('notes/idea.md'))).toBe(false);
          expect(await timeline('notes/idea')).toEqual(['Shown to the team']);
          expect(made).not.toBe(old);
        }, 120_000);
      });

      for (const how of ['--working-tree', 'plain, once committed']) test(`a number as its id counts too (${how})`, async () => {
        await sync(); const made = await draft('1001');
        move(); writeFileSync(at('projects/idea.md'), idea('Third text.', '1001')); if (how !== '--working-tree') commit();
        await sync(how === '--working-tree' ? { workingTree: true } : {});
        await expectCarried(made, 'projects/idea', 'Third text.');
      }, 120_000);

      test('into a storage.db_only folder keeps its page once the local copy is cleared and the folder no longer declared', async () => {
        await sync(); const made = await draft();
        writeFileSync(at('gbrain.yml'), 'storage:\n  db_only:\n    - projects/\n'); git('add', 'gbrain.yml'); git('commit', '-qm', 'declare it'); await sync();
        move(); await sync({ workingTree: true });
        expect(await page('projects/idea')).toBe(made);
        git('rm', '-q', 'gbrain.yml'); git('commit', '-qm', 'no longer'); unlinkSync(at('projects/idea.md')); await sync();
        expect(await page('projects/idea')).toBe(made);
      }, 120_000);

      test('to a file name that gives no page name, with a slug of its own, keeps its page', async () => {
        await sync(); const made = await draft();
        move('🚀.md'); writeFileSync(at('🚀.md'), idea('Third text.').replace('title:', 'slug: rocket\ntitle:'));
        await sync({ workingTree: true }); await sync();
        await expectCarried(made, 'rocket', 'Third text.');
      }, 120_000);

      for (const full of [false, true]) test(`waits through several syncs that cannot import the new path, also where a committed note was before${full ? ' (--full)' : ''}`, async () => {
        writeFileSync(at('notes/idea.md'), '# Old\n\nAn old idea.\n'); commit(); await sync();
        git('rm', '-q', 'notes/idea.md'); git('commit', '-qm', 'drop it'); await sync();
        await engine.executeRaw("DELETE FROM pages WHERE source_id='notes' AND slug='notes/idea'");
        const made = await draft();
        move(); writeFileSync(at('projects/idea.md'), idea('Third text.').replace('title:', 'slug: somewhere/else\ntitle:'));
        for (let i = 0; i < 3; i++) {
          await sync(full ? { full: true } : { workingTree: true });
          expect(await engine.executeRaw('SELECT 1 FROM pages WHERE id=$1 AND deleted_at IS NULL', [made])).toHaveLength(1);
        }
        expect(existsSync(at('notes/idea.md'))).toBe(false);
        writeFileSync(at('projects/idea.md'), idea('Third text.')); await sync(full ? { full: true } : { workingTree: true });
        await expectCarried(made, 'projects/idea', 'Third text.');
      }, 120_000);

      test('and then removed before it could be imported leaves the brain', async () => {
        await sync(); await draft();
        move(); writeFileSync(at('projects/idea.md'), '---\nid: idea-1\ntitle: Idea\naliases: [open\n---\n\nThird text.\n');
        await sync({ workingTree: true });
        unlinkSync(at('projects/idea.md')); await sync();
        expect(await pages()).toEqual(COMMITTED);
      }, 120_000);

      test('control: a page the database changed since its import is not taken for the import', async () => {
        await sync(); const made = await draft('');
        await engine.addTag('notes/idea', 'agent-tag', { sourceId: 'notes' });
        move(); await sync({ workingTree: true });
        expect(await page('notes/idea')).toBe(made);
      }, 120_000);

      test('control: a removed note without an id is discarded when neither its file name nor its title fits a new one', async () => {
        await sync(); await draft('');
        unlinkSync(at('notes/idea.md')); writeFileSync(at('projects/budget.md'), idea('Another note.', '', 'Budget'));
        await sync({ workingTree: true });
        expect(await pages()).toEqual({ ...COMMITTED, 'projects/budget': 'Another note.' });
      }, 120_000);

      test('control: a removed note gives its page to no other new note', async () => {
        await sync(); const made = await draft();
        unlinkSync(at('notes/idea.md'));
        writeFileSync(at('projects/budget.md'), idea('Another note.', 'idea-1', 'Budget'));
        writeFileSync(at('projects/idea.md'), idea('A third note.', 'idea-3', 'Idea'));
        await sync({ workingTree: true });
        expect(await pages()).toEqual({ ...COMMITTED, 'projects/budget': 'Another note.', 'projects/idea': 'A third note.' });
        expect([await page('projects/budget'), await page('projects/idea')]).not.toContain(made);
      }, 120_000);

      for (const same of [false, true]) test(`control: ${same ? 'the renamed file' : 'another file'} at the same slug takes over the page, and it goes with that file`, async () => {
        await sync();
        writeFileSync(at('notes/Big Idea.md'), '# First\n\nThe first text.\n'); await sync({ workingTree: true });
        if (same) renameSync(at('notes/Big Idea.md'), at('notes/big-idea.md'));
        else { unlinkSync(at('notes/Big Idea.md')); writeFileSync(at('notes/big-idea.md'), '# Second\n\nThe second text.\n'); }
        await sync({ workingTree: true });
        expect(await pages()).toEqual({ ...COMMITTED, 'notes/big-idea': same ? 'The first text.' : 'The second text.' });
        unlinkSync(at('notes/big-idea.md')); await sync();
        expect(await pages()).toEqual(COMMITTED);
      }, 120_000);
    });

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
