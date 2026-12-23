/**
 * #13036: renaming `plan.md` to `plan.MD` soft-deleted the page, and the 72-hour purge then took its takes. Sync still
 * skips `.MD` files, but the page stays, and the skipped files are named. Classic and managed sync, PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync, type SyncOpts } from '../src/commands/sync.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (root: string) => { git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'content'); };
const write = (root: string, path: string, body: string) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), body); };
const note = (title: string, body: string) => `---\ntitle: ${title}\ntype: note\n---\n\n${body}\n`;

const temps: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-13036-')); temps.push(dir); return dir; };
const caseInsensitive = (() => { const dir = temp(); writeFileSync(join(dir, 'a.MD'), ''); return existsSync(join(dir, 'a.md')); })();
afterAll(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

for (const kind of testBackends()) describe(`renaming to .MD (${kind})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  const home = temp();
  const env: Record<string, string | undefined> = { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home };
  beforeAll(async () => {
    if (kind === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      ({ engine, close } = pg);
      env.DATABASE_URL = env.GBRAIN_DATABASE_URL = pg.databaseUrl; // sync's import workers open their own connections
    }
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1').catch(() => undefined);
    if (close) await close(); else await engine.disconnect();
  });

  type Mode = 'classic' | 'managed';
  async function source(mode: Mode, files: Record<string, string>) {
    const id = `${mode[0]}${randomUUID().replace(/-/g, '').slice(0, 14)}`, root = join(home, id);
    mkdirSync(root, { recursive: true }); git(root, 'init', '-q', '-b', 'main');
    for (const [path, body] of Object.entries(files)) write(root, path, body);
    commit(root);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, root]);
    if (mode === 'managed') {
      await claimWorktree(engine, id, root);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
    const sync = async (extra: Partial<SyncOpts> = {}) => {
      const said = spyOn(console, 'error').mockImplementation(() => {});
      try {
        await performSync(engine, { ...(mode === 'classic' ? { repoPath: root } : {}), sourceId: id, noPull: true, noEmbed: true, ...extra });
        return said.mock.calls.map(call => call.join(' ')).filter(line => line.includes('capital letter')).join('\n');
      } finally { said.mockRestore(); }
    };
    const page = async (slug: string) => (await engine.executeRaw<{ id: number; source_path: string; deleted: boolean; body: string; takes: number }>(
      `SELECT p.id, p.source_path, p.deleted_at IS NOT NULL AS deleted, p.compiled_truth AS body, (SELECT count(*)::int FROM takes t WHERE t.page_id=p.id AND t.active) AS takes
        FROM pages p WHERE source_id=$1 AND slug=$2`, [id, slug]))[0]!;
    const dbTake = async (slug: string) => {
      // A take that lives only in the database: a page that is deleted and re-created would lose it.
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`INSERT INTO takes(page_id,row_num,claim,kind,holder,weight) SELECT id,1,'only in the database','take','brain',0.5 FROM pages WHERE source_id=$1 AND slug=$2`, [id, slug]);
      if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    };
    const dbPage = async (slug: string) => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.putPage(slug, { type: 'note', title: 'Saved', compiled_truth: 'Saved without a file.' }, { sourceId: id });
      if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    };
    return { id, root, sync, page, dbTake, dbPage };
  }

  for (const mode of ['classic', 'managed'] as const) describe(mode, () => {
    const it = (name: string, run: () => Promise<void>) => test(name, () => withEnv(env, async () => {
      try { await run(); } finally { await disposePersistenceConsumer(engine); }
    }), 240_000);
    const text = 'A plan with enough text for Git to pair the two names as one rename.';

    it('renaming plan.md to plan.MD keeps the page and its takes through later edits and a full sync; renaming it back imports the edits', async () => {
      const s = await source(mode, { 'notes/plan.md': note('Plan', text), 'notes/other.md': note('Other', 'Other.') });
      expect(await s.sync()).toBe('');
      await s.dbTake('notes/plan');
      const before = await s.page('notes/plan');
      git(s.root, 'mv', 'notes/plan.md', 'notes/plan.MD'); commit(s.root);
      const said = await s.sync();
      expect(await s.page('notes/plan')).toEqual(before);
      expect(said).toContain('notes/plan.MD');
      write(s.root, 'notes/plan.MD', note('Plan', `${text} Edited.`)); commit(s.root);
      await s.sync();
      expect(await s.page('notes/plan')).toEqual(before);
      await s.sync({ full: true });
      expect(await s.page('notes/plan')).toEqual(before);
      git(s.root, 'mv', 'notes/plan.MD', 'notes/plan.md'); commit(s.root);
      expect(await s.sync()).toBe('');
      expect(await s.page('notes/plan')).toEqual({ ...before, body: expect.stringContaining('Edited.') });
    });

    it('the page also stays when the renamed file was rewritten, so Git reports a deletion and a new file', async () => {
      const s = await source(mode, { 'notes/plan.mdx': note('Plan', text), 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      await s.dbTake('notes/plan');
      const before = await s.page('notes/plan');
      git(s.root, 'mv', 'notes/plan.mdx', 'notes/plan.MDX'); write(s.root, 'notes/plan.MDX', '# Nothing alike\n\n1 2 3 4 5 6 7 8 9\n'); commit(s.root);
      expect(git(s.root, 'show', '--name-status', '-M', '--format=', 'HEAD')).toMatch(/^[AD]\t.*\n[AD]\t/);
      await s.sync();
      await s.sync({ full: true });
      expect(await s.page('notes/plan')).toEqual(before);
    });

    it('a page the old rename already deleted comes back with its takes when the file is named .md again', async () => {
      const s = await source(mode, { 'notes/plan.md': note('Plan', text), 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      await s.dbTake('notes/plan');
      const before = await s.page('notes/plan');
      // The old rename left this state: sync saw the note go, and the file is there as plan.MD.
      unlinkSync(join(s.root, 'notes/plan.md')); commit(s.root);
      await s.sync();
      expect(await s.page('notes/plan')).toEqual({ ...before, deleted: true });
      write(s.root, 'notes/plan.MD', note('Plan', text)); commit(s.root);
      await s.sync();
      git(s.root, 'mv', 'notes/plan.MD', 'notes/plan.md'); commit(s.root);
      await s.sync();
      expect(await s.page('notes/plan')).toEqual(before);
    });

    it('editing, renaming or deleting a skipped .MD file leaves a page saved without a file alone', async () => {
      const s = await source(mode, { 'notes/x.MD': note('X', text), 'notes/z.MD': note('Z', 'Short.'), 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      for (const slug of ['notes/x', 'notes/z']) { await s.dbPage(slug); await s.dbTake(slug); }
      const before = [await s.page('notes/x'), await s.page('notes/z')];
      const same = async () => expect([await s.page('notes/x'), await s.page('notes/z')]).toEqual(before);
      write(s.root, 'notes/x.MD', note('X', `${text} Edited.`)); commit(s.root);
      await s.sync(); await same();
      git(s.root, 'mv', 'notes/x.MD', 'notes/y.md'); unlinkSync(join(s.root, 'notes/z.MD')); commit(s.root);
      await s.sync(); await same();
      expect((await s.page('notes/y')).body).toContain('Edited.');
      await s.sync({ full: true }); await same();
    });

    it('a rename that is not committed yet keeps the page in a working-tree sync, staged or not', async () => {
      const s = await source(mode, { 'notes/staged.md': note('Staged', text), 'notes/moved.md': note('Moved', 'Moved on disk only.'), 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      for (const slug of ['notes/staged', 'notes/moved']) await s.dbTake(slug);
      const before = [await s.page('notes/staged'), await s.page('notes/moved')];
      const same = async () => expect([await s.page('notes/staged'), await s.page('notes/moved')]).toEqual(before);
      git(s.root, 'mv', 'notes/staged.md', 'notes/staged.MD'); renameSync(join(s.root, 'notes/moved.md'), join(s.root, 'notes/moved.MD'));
      await s.sync({ workingTree: true }); await same();
      await s.sync({ workingTree: true, full: true }); await same();
      commit(s.root);
      await s.sync(); await same();
    });

    it('a copy that Git pairs with the old name gets its own page; deleting the copy leaves the page of the note', async () => {
      const s = await source(mode, { 'notes/plan.md': note('Plan', text), 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      await s.dbTake('notes/plan');
      const before = await s.page('notes/plan');
      git(s.root, 'mv', 'notes/plan.md', 'notes/plan.MD'); write(s.root, 'notes/a-copy.md', note('Plan', text)); commit(s.root);
      expect(git(s.root, 'show', '--name-status', '-M', '--format=', 'HEAD')).toContain('notes/plan.md\tnotes/a-copy.md');
      await s.sync();
      expect(await s.page('notes/plan')).toEqual(before);
      expect(await s.page('notes/a-copy')).toMatchObject({ deleted: false, takes: 0 });
      unlinkSync(join(s.root, 'notes/a-copy.md')); commit(s.root);
      await s.sync();
      expect(await s.page('notes/plan')).toEqual(before);
    });

    for (const [what, body] of [['the same text', text], ['edited text', `${text} Edited in the copy.`]] as const) it(`a copy with the same frontmatter id and ${what} does not take the page of the note`, async () => {
      const withId = (words: string) => note('Plan', words).replace('type: note', 'type: note\nid: plan-0001');
      const s = await source(mode, { 'notes/plan.md': withId(text), 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      await s.dbTake('notes/plan');
      const before = await s.page('notes/plan');
      git(s.root, 'mv', 'notes/plan.md', 'notes/plan.MD'); write(s.root, 'notes/a-copy.md', withId(body)); commit(s.root);
      await s.sync();
      expect(await s.page('notes/plan')).toEqual(before);
      await s.sync({ full: true });
      expect(await s.page('notes/plan')).toEqual(before);
      unlinkSync(join(s.root, 'notes/a-copy.md')); commit(s.root);
      await s.sync();
      expect(await s.page('notes/plan')).toEqual(before);
    });

    for (const [what, hide, show] of [
      ['is left out of the checkout', (root: string) => { git(root, 'update-index', '--skip-worktree', 'notes/plan.MD'); unlinkSync(join(root, 'notes/plan.MD')); },
        (root: string) => { git(root, 'update-index', '--no-skip-worktree', 'notes/plan.MD'); git(root, 'checkout', '--', 'notes/plan.MD'); }],
      ['has an uncommitted staged removal', (root: string) => git(root, 'rm', '-q', 'notes/plan.MD'), (root: string) => git(root, 'restore', '--staged', '--worktree', 'notes/plan.MD')],
    ] as const) it(`a copy with the same frontmatter id does not take the page while the .MD file ${what}`, async () => {
      const withId = note('Plan', text).replace('type: note', 'type: note\nid: plan-0002');
      const s = await source(mode, { 'notes/plan.md': withId, 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      await s.dbTake('notes/plan');
      const before = await s.page('notes/plan');
      git(s.root, 'mv', 'notes/plan.md', 'notes/plan.MD'); write(s.root, 'notes/a-copy.md', withId); commit(s.root);
      hide(s.root);
      await s.sync();
      expect(await s.page('notes/plan')).toEqual(before);
      show(s.root); unlinkSync(join(s.root, 'notes/a-copy.md')); commit(s.root);
      await s.sync();
      expect(await s.page('notes/plan')).toEqual(before);
    });

    describe('to another name', () => {
      const id = (words: string) => note('Plan', words).replace('type: note', 'type: note\nid: plan-0003');
      async function planned(files: Record<string, string> = {}) {
        const s = await source(mode, { 'notes/plan.md': note('Plan', text), 'notes/unrelated.md': note('Unrelated', 'Short.'), ...files });
        await s.sync();
        await s.dbTake('notes/plan');
        const before = await s.page('notes/plan');
        return { ...s, before, same: async () => expect(await s.page('notes/plan')).toEqual(before) };
      }

      it('plan.md renamed to other.MD keeps the page through edits, another rename and a full sync, and moves it with its takes to other.md', async () => {
        const s = await planned();
        git(s.root, 'mv', 'notes/plan.md', 'notes/other.MD'); commit(s.root);
        expect(await s.sync()).toContain('notes/other.MD');
        await s.same();
        await s.sync({ full: true }); await s.same();
        write(s.root, 'notes/other.MD', note('Plan', `${text} Edited.`)); commit(s.root);
        mkdirSync(join(s.root, 'archive')); git(s.root, 'mv', 'notes/other.MD', 'archive/third.Mdx'); commit(s.root);
        await s.sync(); await s.same();
        await s.sync({ full: true }); await s.same();
        git(s.root, 'mv', 'archive/third.Mdx', 'archive/third.md'); commit(s.root);
        await s.sync();
        expect(await s.page('archive/third')).toMatchObject({ id: s.before.id, source_path: 'archive/third.md', deleted: false, takes: 1, body: expect.stringContaining('Edited.') });
      });

      it('an edit in the same commit does not stop the page moving from other.MD to other.md', async () => {
        const s = await planned({ 'notes/plan.md': id(text) });
        git(s.root, 'mv', 'notes/plan.md', 'notes/other.MD'); write(s.root, 'notes/other.MD', id(`${text} First edit.`)); commit(s.root);
        await s.sync(); await s.same();
        git(s.root, 'mv', 'notes/other.MD', 'notes/other.md'); write(s.root, 'notes/other.md', id(`${text} Second edit.`)); commit(s.root);
        await s.sync();
        expect(await s.page('notes/other')).toMatchObject({ id: s.before.id, deleted: false, takes: 1, body: expect.stringContaining('Second edit.') });
      });

      it('a page kept as plan.MD moves with its takes when the file becomes other.md', async () => {
        const s = await planned();
        git(s.root, 'mv', 'notes/plan.md', 'notes/plan.MD'); commit(s.root);
        await s.sync(); await s.same();
        git(s.root, 'mv', 'notes/plan.MD', 'notes/other.md'); commit(s.root);
        await s.sync();
        expect(await s.page('notes/other')).toMatchObject({ id: s.before.id, deleted: false, takes: 1 });
      });

      it('other.MD named other.md does not take the page of a new note at the old name', async () => {
        const s = await planned();
        git(s.root, 'mv', 'notes/plan.md', 'notes/other.MD'); commit(s.root);
        await s.sync();
        write(s.root, 'notes/plan.md', note('Plan', 'A new note.')); commit(s.root);
        await s.sync();
        git(s.root, 'mv', 'notes/other.MD', 'notes/other.md'); commit(s.root);
        await s.sync();
        expect(await s.page('notes/plan')).toMatchObject({ id: s.before.id, deleted: false, takes: 1, body: expect.stringContaining('A new note.') });
        expect(await s.page('notes/other')).toMatchObject({ deleted: false, takes: 0 });
      });

      it('deleting other.MD, or putting plan.md back and deleting it, deletes the page', async () => {
        const s = await planned({ 'notes/back.md': note('Back', 'Another note, put back at its old name and then removed.') });
        git(s.root, 'mv', 'notes/plan.md', 'notes/other.MD'); git(s.root, 'mv', 'notes/back.md', 'notes/kept.MD'); commit(s.root);
        await s.sync(); await s.same();
        expect((await s.page('notes/back')).deleted).toBe(false);
        write(s.root, 'notes/back.md', note('Back', 'Back again.')); commit(s.root);
        await s.sync();
        unlinkSync(join(s.root, 'notes/back.md')); unlinkSync(join(s.root, 'notes/other.MD')); commit(s.root);
        await s.sync();
        expect((await s.page('notes/back')).deleted).toBe(true);
        expect((await s.page('notes/plan')).deleted).toBe(true);
      });

      for (const rewritten of [false, true]) it(`a page kept as plan.MD goes when that file is deleted, and moves when it is renamed${rewritten ? ', also after a rewrite in the rename' : ''}`, async () => {
        const words = 'A second note with enough text of its own for Git to pair both names.';
        const s = await planned({ 'notes/gone.md': note('Gone', words) });
        for (const name of ['plan', 'gone']) git(s.root, 'mv', `notes/${name}.md`, `notes/${name}.MD`);
        if (rewritten) for (const name of ['plan', 'gone']) write(s.root, `notes/${name}.MD`, `# ${name}\n\n1 2 3 4 5 6 7 8 9 ${name}\n`);
        commit(s.root);
        await s.sync(); await s.same();
        expect((await s.page('notes/gone')).deleted).toBe(false);
        git(s.root, 'mv', 'notes/plan.MD', 'notes/zzz.MD'); commit(s.root);
        await s.sync(); await s.same();
        await s.sync({ full: true }); await s.same();
        git(s.root, 'rm', '-q', 'notes/gone.MD'); git(s.root, 'mv', 'notes/zzz.MD', 'notes/the-plan.md'); commit(s.root);
        await s.sync();
        expect((await s.page('notes/gone')).deleted).toBe(true);
        expect(await s.page('notes/the-plan')).toMatchObject({ id: s.before.id, deleted: false, takes: 1 });
        expect(await s.page('notes/plan')).toBeUndefined();
      });

      it('a page an earlier version deleted at the rename to other.MD does not stop the file coming back as other.md', async () => {
        const s = await planned();
        git(s.root, 'mv', 'notes/plan.md', 'notes/other.MD'); commit(s.root);
        await s.sync(); await s.same();
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.softDeletePage('notes/plan', { sourceId: s.id });
        if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        git(s.root, 'mv', 'notes/other.MD', 'notes/other.md'); commit(s.root);
        await s.sync();
        const other = await s.page('notes/other');
        expect(other).toMatchObject({ deleted: false, source_path: 'notes/other.md' });
      });

      it('deleting plan.MD leaves a page saved without a file after the page of the note was removed', async () => {
        const s = await planned();
        git(s.root, 'mv', 'notes/plan.md', 'notes/plan.MD'); commit(s.root);
        await s.sync(); await s.same();
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("DELETE FROM pages WHERE source_id=$1 AND slug='notes/plan'", [s.id]);
        await s.dbPage('notes/plan');
        const saved = await s.page('notes/plan');
        git(s.root, 'rm', '-q', 'notes/plan.MD'); commit(s.root);
        await s.sync(); expect(await s.page('notes/plan')).toEqual(saved);
      });

      it('a note deleted as plan.MD and written again under another name with the same id is handled as it is for plan.md', async () => {
        const outcome = async (from: string) => {
          const s = await planned({ 'notes/plan.md': id(text) });
          if (from !== 'notes/plan.md') { git(s.root, 'mv', 'notes/plan.md', from); commit(s.root); await s.sync(); }
          git(s.root, 'rm', '-q', from); write(s.root, 'notes/again.md', id('Entirely different words that share nothing, 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15.')); commit(s.root);
          await s.sync();
          const [old, again] = [await s.page('notes/plan'), await s.page('notes/again')];
          return { old: old && { deleted: old.deleted, takes: old.takes }, again: { deleted: again.deleted, takes: again.takes, samePage: again.id === s.before.id } };
        };
        expect(await outcome('notes/plan.MD')).toEqual(await outcome('notes/plan.md'));
      });

      it('a rename on a branch that master edited before the merge keeps the page', async () => {
        const s = await planned();
        git(s.root, 'checkout', '-q', '-b', 'side'); git(s.root, 'mv', 'notes/plan.md', 'notes/other.MD'); commit(s.root);
        git(s.root, 'checkout', '-q', 'main'); await Bun.sleep(1100);
        write(s.root, 'notes/plan.md', note('Plan', `${text} Edited on main.`)); commit(s.root);
        git(s.root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'merge', '-q', '--no-edit', 'side');
        await s.sync(); await s.same();
        await s.sync({ full: true }); await s.same();
      });

      it('two notes with the same text keep both pages when one becomes other.MD and the other is removed', async () => {
        const s = await planned({ 'notes/a-draft.md': note('Plan', text) });
        git(s.root, 'mv', 'notes/plan.md', 'notes/other.MD'); git(s.root, 'rm', '-q', 'notes/a-draft.md'); commit(s.root);
        expect(git(s.root, 'show', '--name-status', '-M', '--format=', 'HEAD')).toContain('notes/a-draft.md\tnotes/other.MD');
        await s.sync(); await s.same();
        await s.sync({ full: true }); await s.same();
      });

      it('a rename that is not committed yet keeps the page in a working-tree sync, staged or not, edited or not', async () => {
        const words = 'Moved on disk only, with enough words of its own for Git to pair both names even after an edit.';
        const s = await planned({ 'notes/moved.md': note('Moved', words) });
        await s.dbTake('notes/moved');
        const moved = await s.page('notes/moved'), same = async () => { await s.same(); expect(await s.page('notes/moved')).toEqual(moved); };
        git(s.root, 'mv', 'notes/plan.md', 'notes/other.MD');
        renameSync(join(s.root, 'notes/moved.md'), join(s.root, 'notes/elsewhere.MD')); write(s.root, 'notes/elsewhere.MD', note('Moved', `${words} Edited.`));
        const status = git(s.root, 'status', '--porcelain');
        await s.sync({ workingTree: true }); await same();
        await s.sync({ workingTree: true, full: true }); await same();
        expect(git(s.root, 'status', '--porcelain')).toBe(status);
        commit(s.root);
        await s.sync(); await same();
      });
    });

    // Where one.MD answers to the name one.md, managed sync never sees the note as gone, so there is one deletion and nothing to spare.
    (mode === 'managed' && caseInsensitive ? test.skip : it)('sparing pages does not let another deletion under the delete limit', async () => {
      const s = await source(mode, { 'notes/one.md': note('One', text), 'notes/two.md': note('Two', 'Second.'), 'notes/gone.md': note('Gone', 'Gone.'), 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      await engine.setConfig('sync.max_deletes', '2');
      try {
        for (const name of ['one', 'two']) git(s.root, 'mv', `notes/${name}.md`, `notes/${name}.MD`);
        git(s.root, 'rm', '-q', 'notes/gone.md');
        await s.sync({ workingTree: true });
        for (const slug of ['notes/one', 'notes/two', 'notes/gone']) expect([slug, (await s.page(slug)).deleted]).toEqual([slug, false]);
        commit(s.root);
        await s.sync({ full: true });
        for (const slug of ['notes/one', 'notes/two', 'notes/gone']) expect([slug, (await s.page(slug)).deleted]).toEqual([slug, false]);
      } finally { await engine.unsetConfig('sync.max_deletes'); }
    });

    if (mode === 'managed') it('sync.apply_held_deletions counts a held page whose note is now .MD, so another held deletion stays under the limit', async () => {
      const s = await source('classic', { 'notes/one.md': note('One', text), 'notes/two.md': note('Two', 'Second.'), 'notes/gone.md': note('Gone', 'Gone.'), 'notes/other.md': note('Other', 'Other.') });
      await s.sync();
      // Pages imported before the source was managed: their deletions are held, not applied.
      await claimWorktree(engine, s.id, s.root);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      const managed = () => performSync(engine, { sourceId: s.id, noPull: true, noEmbed: true });
      const deleted = async () => Promise.all(['one', 'two', 'gone'].map(async name => (await s.page(`notes/${name}`)).deleted));
      await Bun.sleep(1500); // Git dates commits by the second; the deletion must be later than the import.
      git(s.root, 'rm', '-q', 'notes/one.md', 'notes/two.md', 'notes/gone.md'); commit(s.root);
      await managed();
      expect(await deleted()).toEqual([false, false, false]);
      for (const name of ['one', 'two']) write(s.root, `notes/${name}.MD`, `# Rewritten ${name}\n`);
      commit(s.root);
      const key = `sync.max_deletes.source.${s.id}`;
      await engine.setConfig(`sync.apply_held_deletions.source.${s.id}`, 'true');
      await engine.setConfig(key, '2');
      await managed();
      expect(await deleted()).toEqual([false, false, false]);
      await engine.setConfig(key, '3');
      await engine.setConfig(`sync.max_delete_ratio.source.${s.id}`, '1');
      await withEnv({ GBRAIN_ALLOW_MASS_RECONCILE: '1' }, managed);
      expect(await deleted()).toEqual([false, false, true]);
    });

    it('names no file outside the folder being synced or excluded from it, and none at all on a dry run', async () => {
      const s = await source('classic', { 'notes/here.MD': note('Here', 'Here.'), 'notes/omit.MD': note('Omit', 'Omit.'), 'private/elsewhere.MD': note('Elsewhere', 'Elsewhere.'), 'notes/other.md': note('Other', 'Other.') });
      const said = await s.sync({ srcSubpath: 'notes', exclude: ['omit.MD'] });
      expect(said).toContain('Skipped 1 Markdown file(s)');
      expect(said).toContain('notes/here.MD');
      const dry = await s.sync({ dryRun: true });
      expect(dry).toContain('would skip 3 Markdown file(s)');
      expect(dry).not.toContain('.MD');
    });

    it('names the skipped files, not scaffolding or a file sync leaves out anyway, and still deletes the page of a deleted note', async () => {
      const s = await source(mode, { 'notes/a.MD': note('A', 'Alpha.'), 'docs/Guide.MDX': note('Guide', 'Guide.'), 'README.MD': '# Read me\n', 'node_modules/pkg/b.MD': 'B.\n',
        'notes/gone.md': note('Gone', 'Gone.'), 'notes/other.md': note('Other', 'Other.') });
      const said = await s.sync();
      expect(said).toContain('Skipped 2 Markdown file(s)');
      expect(said).toContain('docs/Guide.MDX, notes/a.MD');
      expect(await s.page('notes/a')).toBeUndefined();
      unlinkSync(join(s.root, 'notes/gone.md')); commit(s.root);
      await s.sync();
      expect((await s.page('notes/gone')).deleted).toBe(true);
    });
  });
});
