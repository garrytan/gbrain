/**
 * #12483: a classic sync that imported uncommitted text takes it back once the user discards it.
 *
 * Fails when: a sync answers `up_to_date` while a page holds text that is in no file and no commit, a restored file's
 * page stays deleted, or a removed untracked file's page stays live. PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { persistSavedIdea } from '../src/commands/brainstorm.ts';
import { performSync } from '../src/commands/sync.ts';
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

    test('a discarded rename', async () => {
      await sync(); git('mv', 'notes/plan.md', 'notes/plan-b.md'); await sync({ workingTree: true });
      expect(Object.keys(await pages())).toEqual(['notes/contacts', 'notes/plan-b']);
      git('reset', '-q', '--hard'); await sync();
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

    for (const full of [false, true]) test(`a discarded rename keeps the page and its history (${full ? '--full' : 'plain'})`, async () => {
      await sync(); write('plan', 'Second committed plan.'); git('commit', '-qam', 'second'); await sync();
      const page = async () => (await engine.executeRaw<{ id: number; slug: string; versions: number }>(
        "SELECT p.id, p.slug, (SELECT count(*)::int FROM page_versions v WHERE v.page_id=p.id) AS versions FROM pages p WHERE source_id='notes' AND deleted_at IS NULL AND slug LIKE 'notes/plan%'"));
      const before = await page();
      git('mv', 'notes/plan.md', 'notes/plan-b.md'); await sync({ workingTree: true });
      expect((await page()).map(p => [p.id, p.slug])).toEqual([[before[0]!.id, 'notes/plan-b']]);
      git('reset', '-q', '--hard'); await sync({ full });
      const after = await page();
      expect(after.map(p => [p.id, p.slug])).toEqual([[before[0]!.id, 'notes/plan']]);
      expect(after[0]!.versions).toBeGreaterThanOrEqual(before[0]!.versions);
      expect((await pages())['notes/plan']).toBe('Second committed plan.');
      expect(await record()).toEqual({});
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

    test('a clean checkout leaves a rename the first one imported, and the first one can still discard it', async () => {
      await sync(); const { 'notes/plan': id } = await ids();
      git('mv', 'notes/plan.md', 'notes/plan-b.md'); await sync({ workingTree: true });
      const other = mkdtempSync(join(tmpdir(), 'gbrain-discard-clone-'));
      try {
        execFileSync('git', ['clone', '-q', repo, other], { stdio: 'pipe' });
        await syncFrom(other);
        expect(Object.keys(await pages())).toEqual(['notes/contacts', 'notes/plan-b']);
      } finally { rmSync(other, { recursive: true, force: true }); }
      git('reset', '-q', '--hard'); await sync();
      expect(await pages()).toEqual(COMMITTED);
      expect((await ids())['notes/plan']).toBe(id);
    }, 120_000);

    for (const workingTree of [false, true]) test(`a discarded rename whose old file was edited again (${workingTree ? '--working-tree' : 'plain'})`, async () => {
      await sync(); const { 'notes/plan': id } = await ids();
      git('mv', 'notes/plan.md', 'notes/plan-b.md'); await sync({ workingTree: true });
      git('reset', '-q', '--hard'); write('plan', 'A new draft.'); await sync({ workingTree });
      expect(Object.values(await ids())).toContain(id);
      if (workingTree) expect(await pages()).toEqual({ ...COMMITTED, 'notes/plan': 'A new draft.' });
      git('checkout', '--', '.'); await sync();
      expect(await pages()).toEqual(COMMITTED);
      expect((await ids())['notes/plan']).toBe(id);
    }, 120_000);

    test('a discarded rename whose old slug another page took deletes and overwrites neither page', async () => {
      await sync(); const { 'notes/plan': id } = await ids();
      git('mv', 'notes/plan.md', 'notes/plan-b.md'); await sync({ workingTree: true });
      await engine.putPage('notes/plan', { type: 'note', title: 'plan', compiled_truth: 'Saved at the old name.', timeline: '', frontmatter: {} }, { sourceId: 'notes' });
      git('reset', '-q', '--hard'); await sync(); await sync();
      expect(await pages()).toMatchObject({ 'notes/plan': 'Saved at the old name.', 'notes/plan-b': 'Committed plan.' });
      expect((await ids())['notes/plan-b']).toBe(id);
    }, 120_000);

    test('discarded chained renames give every page its own slug back', async () => {
      await sync(); const before = await ids();
      git('mv', 'notes/contacts.md', 'notes/people.md'); git('mv', 'notes/plan.md', 'notes/contacts.md'); await sync({ workingTree: true });
      git('reset', '-q', '--hard'); await sync();
      expect(await pages()).toEqual(COMMITTED);
      expect(Object.values(await ids()).sort()).toEqual(Object.values(before).sort());
      await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a file renamed twice before its commit keeps the first page', async () => {
      await sync(); const { 'notes/plan': id } = await ids();
      git('mv', 'notes/plan.md', 'notes/plan-b.md'); await sync({ workingTree: true });
      git('mv', 'notes/plan-b.md', 'notes/plan-c.md'); await sync({ workingTree: true });
      expect(Object.values(await ids())).toContain(id);
      git('reset', '-q', '--hard'); await sync();
      expect(await pages()).toEqual(COMMITTED);
      expect((await ids())['notes/plan']).toBe(id);
    }, 120_000);

    test('a page saved where a file never imported stays', async () => {
      await sync(); writeFileSync(join(repo, 'notes/idea.md'), '---\ntitle: [unclosed\n---\n\nBroken.\n');
      await sync({ workingTree: true }); unlinkSync(join(repo, 'notes/idea.md')); await sync();
      await persistSavedIdea(engine, { slug: 'notes/idea', content: '---\ntype: note\ntitle: Idea\n---\n\nA saved idea.\n', sourceId: 'notes', provenanceVia: 'brainstorm' });
      await sync({ workingTree: true }); rmSync(join(repo, 'notes/idea.md'), { force: true }); await sync();
      expect((await pages())['notes/idea']).toBe('A saved idea.');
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
  });
}
