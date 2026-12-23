/**
 * #12483: the page of a moved untracked note goes to no other file.
 *
 * Fails when: a sync answers `up_to_date` while a page holds text that is in no file and no commit, a restored file's
 * page stays deleted, or a removed untracked file's page stays live. PGLite; Postgres too when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { discardedWorkingTree, at, commit, COMMITTED, draft, engine, expectCarried, git, idea, move, page, pages, sync } from './helpers/discarded-working-tree.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`discarded working-tree changes leave the brain (${backend})`, () => {
    discardedWorkingTree(backend);

    describe('an untracked file that is moved', () => {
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
  });
}
