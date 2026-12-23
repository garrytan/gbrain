/**
 * #12483: a moved untracked note keeps its page and everything only the database holds.
 *
 * Fails when: a sync answers `up_to_date` while a page holds text that is in no file and no commit, a restored file's
 * page stays deleted, or a removed untracked file's page stays live. PGLite; Postgres too when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { discardedWorkingTree, at, commit, COMMITTED, draft, engine, expectCarried, expectKept, idea, move, page, pages, sync, write } from './helpers/discarded-working-tree.ts';
import { testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`discarded working-tree changes leave the brain (${backend})`, () => {
    discardedWorkingTree(backend);

    describe('an untracked file that is moved', () => {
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
    });
  });
}
