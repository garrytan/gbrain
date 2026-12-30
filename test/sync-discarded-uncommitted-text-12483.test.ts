/**
 * #12483: a classic sync that imported uncommitted text follows the user when that text is discarded.
 *
 * Fails when: a sync answers `up_to_date` while a page holds text that is in no file and no commit, a restored file's
 * page stays deleted, a page changed since is overwritten, or the page of a file that was never committed is deleted.
 * PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { runSources } from '../src/commands/sources.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const COMMITTED = { 'notes/contacts': 'Committed contacts.', 'notes/plan': 'Committed plan.' };

for (const backend of testBackends()) {
  describe(`discarded uncommitted text (${backend})`, () => {
    let repo: string, engine: BrainEngine, close: () => Promise<void>;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    const file = (name: string) => join(repo, 'notes', `${name}.md`);
    const write = (name: string, text: string) => writeFileSync(file(name), `# ${name}\n\n${text}\n`);
    const sync = async (extra: Record<string, unknown> = {}) =>
      (await performSync(engine, { repoPath: repo, sourceId: 'notes', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...extra })).status;
    const pages = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; body: string }>(
      "SELECT slug, compiled_truth AS body FROM pages WHERE source_id='notes' AND deleted_at IS NULL ORDER BY slug")).map(row => [row.slug, row.body.split('\n').pop()]));
    const record = async () => JSON.parse(await engine.getConfig('sync.uncommitted_imports.notes') ?? '{}') as Record<string, Record<string, unknown>>;
    const makeDirty = () => { write('plan', 'A draft.'); unlinkSync(file('contacts')); };
    const discard = () => git('checkout', '--', '.');
    const notices = async (run: () => Promise<unknown>) => {
      const spy = spyOn(console, 'error').mockImplementation(() => {});
      try { await run(); return spy.mock.calls.map(call => call.join(' ')).join('\n'); } finally { spy.mockRestore(); }
    };

    beforeEach(async () => {
      repo = mkdtempSync(join(tmpdir(), 'gbrain-discard-'));
      git('init', '-q', '-b', 'main'); git('config', 'user.email', 'writer@example.invalid'); git('config', 'user.name', 'Writer');
      mkdirSync(join(repo, 'notes'));
      write('plan', 'Committed plan.'); write('contacts', 'Committed contacts.');
      git('add', '-A'); git('commit', '-qm', 'notes');
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
      await runSources(engine, ['add', 'notes', '--no-federated']);
      await sync();
    }, 120_000);
    afterEach(async () => { await close(); rmSync(repo, { recursive: true, force: true }); });

    for (const [name, next] of [['a plain sync', {}], ['another --working-tree sync', { workingTree: true }], ['sync --full', { full: true }]] as const) {
      test(`${name} brings an edit and a deletion back to the committed text`, async () => {
        makeDirty();
        expect(await sync({ workingTree: true })).toBe('synced');
        expect(await pages()).toEqual({ 'notes/plan': 'A draft.' });
        discard();
        await sync(next);
        expect(await pages()).toEqual(COMMITTED);
        expect(await record()).toEqual({});
        expect(await sync()).toBe('up_to_date');
      }, 120_000);
    }

    test('a draft on top of a new commit, imported by a plain sync', async () => {
      write('plan', 'Second committed plan.'); git('commit', '-qam', 'second'); write('plan', 'A draft on top.');
      await sync();
      expect((await pages())['notes/plan']).toBe('A draft on top.');
      discard(); await sync();
      expect((await pages())['notes/plan']).toBe('Second committed plan.');
    }, 120_000);

    test('a draft imported by a full sync', async () => {
      makeDirty(); await sync({ full: true });
      expect(await pages()).toEqual({ 'notes/plan': 'A draft.' });
      discard(); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a staged rename that is undone brings the old page back and keeps the new one', async () => {
      git('mv', 'notes/plan.md', 'notes/roadmap.md'); await sync({ workingTree: true });
      expect(Object.keys(await pages())).toEqual(['notes/contacts', 'notes/roadmap']);
      git('reset', '-q', '--hard'); await sync();
      expect(await pages()).toEqual({ ...COMMITTED, 'notes/roadmap': 'Committed plan.' });
    }, 120_000);

    test('an edit that is still uncommitted, and then committed, keeps its page', async () => {
      write('plan', 'A draft.'); await sync({ workingTree: true });
      expect(await sync()).toBe('up_to_date');
      expect((await pages())['notes/plan']).toBe('A draft.');
      git('commit', '-qam', 'keep the draft'); await sync();
      expect((await pages())['notes/plan']).toBe('A draft.');
      expect(await record()).toEqual({});
    }, 120_000);

    test('a page changed since the draft was imported is not overwritten', async () => {
      write('plan', 'A draft.'); await sync({ workingTree: true });
      await engine.executeRaw("UPDATE pages SET compiled_truth='Saved by an agent.' WHERE source_id='notes' AND slug='notes/plan'");
      discard();
      expect(await sync()).toBe('up_to_date');
      expect((await pages())['notes/plan']).toBe('Saved by an agent.');
      expect(await record()).toEqual({});
    }, 120_000);

    test('text the brain already held when its uncommitted file was read is not taken back', async () => {
      write('plan', 'Saved by an agent.'); await sync({ workingTree: true });
      await engine.setConfig('sync.uncommitted_imports.notes', '{}');
      await sync({ workingTree: true });
      expect(await record()).toEqual({});
      discard(); await sync();
      expect((await pages())['notes/plan']).toBe('Saved by an agent.');
    }, 120_000);

    test('a page marked private since the draft was imported keeps its mark', async () => {
      write('plan', 'A draft.'); await sync({ workingTree: true });
      await engine.executeRaw("UPDATE pages SET frontmatter = frontmatter || '{\"visibility\":\"private\"}'::jsonb WHERE source_id='notes' AND slug='notes/plan'");
      discard(); await sync();
      const [page] = await engine.executeRaw<{ visibility: string }>("SELECT frontmatter->>'visibility' AS visibility FROM pages WHERE source_id='notes' AND slug='notes/plan'");
      expect(page!.visibility).toBe('private');
    }, 120_000);

    test('text a page without a file path held before its uncommitted file was read is not taken back', async () => {
      write('plan', 'Saved by an agent.'); await sync({ workingTree: true });
      await engine.setConfig('sync.uncommitted_imports.notes', '{}');
      await engine.executeRaw("UPDATE pages SET source_path=NULL WHERE source_id='notes' AND slug='notes/plan'");
      await sync({ workingTree: true });
      discard(); await sync();
      expect((await pages())['notes/plan']).toBe('Saved by an agent.');
    }, 120_000);

    test('a page that a rename only moved is not overwritten when an edit of the new file is discarded', async () => {
      await engine.executeRaw("UPDATE pages SET compiled_truth='Saved by an agent.' WHERE source_id='notes' AND slug='notes/plan'");
      git('mv', 'notes/plan.md', 'notes/roadmap.md'); git('commit', '-qm', 'rename');
      const committed = readFileSync(file('roadmap'), 'utf8');
      await engine.setConfig('sync.holds', 'fail');
      writeFileSync(file('roadmap'), `---\ntitle: [broken\n---\n\n${committed}`);
      await sync({ skipFailed: true });
      expect((await pages())['notes/roadmap']).toBe('Saved by an agent.');
      discard(); await sync();
      expect((await pages())['notes/roadmap']).toBe('Saved by an agent.');
    }, 120_000);

    test('a page saved under the name of a file that was gone is not overwritten when the file comes back', async () => {
      git('mv', 'notes/contacts.md', 'notes/people.md'); await sync({ workingTree: true });
      await engine.putPage('notes/contacts', { type: 'note', title: 'contacts', compiled_truth: 'Saved by an agent.', timeline: '', frontmatter: { visibility: 'private' } }, { sourceId: 'notes' });
      git('reset', '-q', '--hard'); await sync();
      expect((await pages())['notes/contacts']).toBe('Saved by an agent.');
      expect(await sync()).toBe('up_to_date');
      expect(await record()).toEqual({});
    }, 120_000);

    test('a discarded file whose committed text cannot be imported is tried until the sync moves past it, then left', async () => {
      writeFileSync(file('plan'), '---\ntitle: [broken\n---\n\nCommitted and broken.\n'); git('commit', '-qam', 'broken');
      await engine.setConfig('sync.holds', 'fail');
      await sync({ skipFailed: true });
      write('plan', 'A draft.'); await sync({ workingTree: true });
      expect((await pages())['notes/plan']).toBe('A draft.');
      discard();
      expect(await sync()).toBe('blocked_by_failures');
      expect(await sync({ skipFailed: true })).toBe('synced');
      expect(await sync()).toBe('up_to_date');
      expect(await record()).toEqual({});
    }, 120_000);

    test('the page of a file that was never committed stays when the file is gone, and is named once', async () => {
      write('scratch', 'The only copy.'); await sync({ workingTree: true });
      unlinkSync(file('scratch'));
      const said = await notices(() => sync());
      expect(said).toContain('notes/scratch (notes/scratch.md)');
      expect(said).toContain('gbrain delete <slug> --source notes');
      expect(await pages()).toEqual({ ...COMMITTED, 'notes/scratch': 'The only copy.' });
      expect(await notices(() => sync())).not.toContain('notes/scratch');
      expect(existsSync(file('scratch'))).toBe(false);
    }, 120_000);

    test('a preview changes neither the pages nor the record', async () => {
      makeDirty(); await sync({ workingTree: true }); discard();
      const before = [await pages(), await record()];
      expect(await sync({ dryRun: true })).toBe('dry_run');
      expect([await pages(), await record()]).toEqual(before);
      await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a run that imported a draft and then failed is still followed', async () => {
      makeDirty();
      const softDelete = engine.softDeletePages;
      engine.softDeletePages = async () => { throw new Error('delete refused'); };
      try { expect(await sync({ workingTree: true })).toBe('blocked_by_failures'); } finally { engine.softDeletePages = softDelete; }
      expect((await pages())['notes/plan']).toBe('A draft.');
      discard(); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a run stopped after it banked the draft is followed when it resumes', async () => {
      write('plan', 'Second committed plan.'); git('commit', '-qam', 'second'); write('plan', 'A draft on top.');
      const setConfig = engine.setConfig.bind(engine);
      const [anchor] = await engine.executeRaw<{ last_commit: string }>("SELECT last_commit FROM sources WHERE id='notes'");
      engine.setConfig = async (key, value) => { if (key === 'sync.last_run') throw new Error('stopped'); return setConfig(key, value); };
      try { await expect(sync()).rejects.toThrow('stopped'); } finally { engine.setConfig = setConfig; }
      await engine.executeRaw("UPDATE sources SET last_commit=$1 WHERE id='notes'", [anchor!.last_commit]);
      expect((await pages())['notes/plan']).toBe('A draft on top.');
      discard(); await sync();
      expect((await pages())['notes/plan']).toBe('Second committed plan.');
    }, 120_000);

    test('another checkout of the source undoes nothing the first one imported', async () => {
      write('plan', 'A draft.'); await sync({ workingTree: true });
      const other = mkdtempSync(join(tmpdir(), 'gbrain-discard-clone-'));
      try {
        execFileSync('git', ['clone', '-q', repo, other], { stdio: 'pipe' });
        await sync({ repoPath: other });
        expect((await pages())['notes/plan']).toBe('A draft.');
      } finally { rmSync(other, { recursive: true, force: true }); }
      await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='notes'", [repo]);
      discard(); await sync();
      expect(await pages()).toEqual(COMMITTED);
    }, 120_000);

    test('a source that is a folder of the repository follows its own files only', async () => {
      mkdirSync(join(repo, 'team/notes'), { recursive: true });
      writeFileSync(join(repo, 'team/notes/a.md'), '# a\n\nCommitted a.\n'); git('add', '-A'); git('commit', '-qm', 'team');
      await runSources(engine, ['add', 'team', '--no-federated']);
      const team = (extra: Record<string, unknown> = {}) => sync({ sourceId: 'team', repoPath: join(repo, 'team'), ...extra });
      const body = async () => (await engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE source_id='team' AND deleted_at IS NULL")).map(row => row.body.split('\n').pop());
      await team();
      writeFileSync(join(repo, 'team/notes/a.md'), '# a\n\nA draft.\n'); write('plan', 'Not this source.');
      await team({ workingTree: true });
      expect(await body()).toEqual(['A draft.']);
      discard(); await team();
      expect(await body()).toEqual(['Committed a.']);
    }, 120_000);
  });
}
