/**
 * #12406: two classic sources synced from folders of one Git repository ('source-root' slugs, #4342). A file moved from
 * one folder into the other reaches the target source as a Git rename whose from-path lies outside its folder. That path
 * names no page of the target source, so the file becomes a new page there: a page whose source path spells the same text
 * keeps its slug, id and body.
 *
 * PGLite, and Postgres too when DATABASE_URL is set. No embeddings.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SyncOpts } from '../src/commands/sync.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

interface PageRow { id: number; slug: string; source_path: string; body: string }

const home = mkdtempSync(join(tmpdir(), 'gbrain-entering-source-'));

for (const kind of ['pglite', ...(process.env.DATABASE_URL ? ['postgres'] : [])]) {
  describe(`${kind}: a rename into a classic source from outside its folder`, () => {
    let engine: BrainEngine, close: () => Promise<void>, repo: string, projects: string, archive: string;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
        close = () => lite.disconnect();
      }
    }, 120_000);

    afterAll(async () => {
      await withEnv({ GBRAIN_HOME: home }, () => disposePersistenceConsumer(engine));
      await close();
    }, 60_000);

    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Example', '-c', 'user.email=writer@example.invalid', ...args], { stdio: 'pipe' });
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    };
    const commit = (message: string) => { git('add', '-A'); git('commit', '-qm', message); };
    const move = (from: string, to: string) => { mkdirSync(dirname(join(repo, to)), { recursive: true }); git('mv', from, to); };
    const sync = (sourceId: string, folder: string, extra: Partial<SyncOpts> = {}, on = engine) => withEnv({ GBRAIN_HOME: home }, () =>
      performSync(on, { repoPath: join(repo, folder), sourceId, noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...extra }));
    const pages = (sourceId: string) => engine.executeRaw<PageRow>(
      `SELECT id::int AS id, slug, source_path, compiled_truth AS body FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug`, [sourceId]);

    beforeEach(async () => {
      const suffix = randomUUID().slice(0, 8);
      [projects, archive] = [`projects-${suffix}`, `archive-${suffix}`];
      for (const id of [projects, archive]) await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
      repo = mkdtempSync(join(home, 'repo-'));
      git('init', '-q');
      write('projects/plan.md', '# Plan\n\nThe plan for this year.\n');
      write('archive/projects/plan.md', '# Old plan\n\nThe plan for last year.\n');
      write('archive/notes.md', '# Notes\n\nAnother archived page.\n');
      commit('two sources');
      expect((await sync(projects, 'projects')).status).toBe('first_sync');
      expect((await sync(archive, 'archive')).status).toBe('first_sync');
    }, 120_000);

    afterEach(() => rmSync(repo, { recursive: true, force: true }));

    test('keeps the unchanged page whose source path spells the old Git path', async () => {
      const before = await pages(archive);
      const unchanged = before.find(page => page.slug === 'projects/plan')!;
      expect(unchanged.source_path).toBe('projects/plan.md');

      move('projects/plan.md', 'archive/2024/plan.md');
      commit('archive the plan');
      const result = await sync(archive, 'archive');

      const after = await pages(archive);
      expect(after.filter(page => page.slug !== '2024/plan')).toEqual(before);
      expect(after.find(page => page.slug === '2024/plan')?.body).toContain('The plan for this year.');
      expect({ status: result.status, added: result.added, renamed: result.renamed, deleted: result.deleted })
        .toEqual({ status: 'synced', added: 0, renamed: 1, deleted: 0 });

      expect((await sync(projects, 'projects')).deleted).toBe(1);
      expect(await pages(projects)).toEqual([]);
      expect(await pages(archive)).toEqual(after);
      expect((await sync(archive, 'archive')).status).toBe('up_to_date');
    }, 120_000);

    test('an edited move confirmed by its frontmatter id gets its own page as well', async () => {
      const text = (line: string) => `---\nid: plan-example\ntitle: Example plan\n---\n${'A shared paragraph of the plan.\n'.repeat(20)}${line}\n`;
      write('projects/budget.md', text('First line.'));
      write('archive/projects/budget.md', '# Old budget\n\nThe budget for last year.\n');
      commit('budgets');
      await sync(projects, 'projects');
      await sync(archive, 'archive');
      const before = await pages(archive);

      move('projects/budget.md', 'archive/2024/budget.md');
      write('archive/2024/budget.md', text('An edited line.'));
      commit('archive and edit the budget');
      const result = await sync(archive, 'archive');

      const after = await pages(archive);
      expect(after.filter(page => page.slug !== '2024/budget')).toEqual(before);
      expect(after.find(page => page.slug === '2024/budget')?.body).toContain('An edited line.');
      expect({ added: result.added, renamed: result.renamed }).toEqual({ added: 0, renamed: 1 });
    }, 120_000);

    test('a move whose title the database refuses to compare gets its own page, not a hold on the unchanged page', async () => {
      const text = (line: string) => `---\ntitle: Example plan\n---\n${'A shared paragraph of the plan.\n'.repeat(20)}${line}\n`;
      write('projects/plan.md', text('First line.'));
      commit('a longer plan');
      await sync(projects, 'projects');
      await sync(archive, 'archive');
      const before = await pages(archive);

      move('projects/plan.md', 'archive/2024/plan.md');
      write('archive/2024/plan.md', text('An edited line.'));
      commit('archive and edit the plan');
      const refusing = new Proxy(engine, { get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop === 'executeRaw') return (sql: string, params: unknown[] = []) => /\btitle FROM pages\b/.test(sql) && JSON.stringify(params).includes('Example plan')
          ? Promise.reject(Object.assign(new Error('invalid byte sequence for encoding "UTF8"'), { code: '22021' })) : target.executeRaw(sql, params);
        return typeof value === 'function' ? value.bind(target) : value;
      } }) as BrainEngine;
      const result = await sync(archive, 'archive', {}, refusing);

      const after = await pages(archive);
      expect(after.filter(page => page.slug !== '2024/plan')).toEqual(before);
      expect(after.find(page => page.slug === '2024/plan')?.body).toContain('An edited line.');
      expect({ added: result.added, renamed: result.renamed }).toEqual({ added: 0, renamed: 1 });
      expect((await readGitSourceHolds(engine, { sourceIds: [archive] }))[0]?.holds ?? []).toEqual([]);
    }, 120_000);

    test('an uncommitted move under --working-tree gets its own page as well', async () => {
      const before = await pages(archive);
      move('projects/plan.md', 'archive/2024/plan.md');
      const result = await sync(archive, 'archive', { workingTree: true });

      const after = await pages(archive);
      expect(after.filter(page => page.slug !== '2024/plan')).toEqual(before);
      expect(after.map(page => page.slug)).toContain('2024/plan');
      expect({ added: result.added, renamed: result.renamed }).toEqual({ added: 0, renamed: 1 });
    }, 120_000);

    const addEvent = (pageId: number) => maintenanceTransaction(engine, tx =>
      tx.executeRaw("INSERT INTO timeline_entries (page_id, date, summary) VALUES ($1, '2026-01-02', 'example event')", [pageId]));
    const events = async (pageId: number) => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM timeline_entries WHERE page_id = $1', [pageId]))[0]!.n;

    test('a file arriving at the name of an undone, held move does not take the page that move named', async () => {
      write('archive/old.md', '---\nslug: old\n---\n# Old\n\nThe text of the old page.\n');
      write('projects/new.md', '# New\n\nAn unrelated note.\n');
      commit('an old page and an unrelated note');
      await sync(projects, 'projects');
      await sync(archive, 'archive');
      const old = (await pages(archive)).find(page => page.source_path === 'old.md')!;
      await addEvent(old.id);

      move('archive/old.md', 'archive/plan.md');
      expect((await sync(archive, 'archive', { workingTree: true })).held).toMatchObject([{ path: 'plan.md' }]);
      move('archive/plan.md', 'archive/old.md');
      move('projects/new.md', 'archive/plan.md');
      commit('move the unrelated note');
      await sync(archive, 'archive');

      const after = await pages(archive);
      expect(after.find(page => page.source_path === 'old.md')).toEqual(old);
      expect(await events(old.id)).toBe(1);
      expect(after.find(page => page.source_path === 'plan.md')).toMatchObject({ slug: 'plan', body: expect.stringContaining('An unrelated note.') });
    }, 120_000);

    test('an edited code file keeps its page when a file with the same page name passes through', async () => {
      const code = { strategy: 'code', concurrency: 1 } as const;
      write('archive/jobs/watch.ts', 'export const holder = 1;\n');
      write('projects/other.ts', 'export const other = 2;\nexport function otherRun() { return other; }\n');
      commit('code');
      await sync(projects, 'projects', code);
      await sync(archive, 'archive', code);
      const holder = (await pages(archive)).find(page => page.source_path === 'jobs/watch.ts')!;
      await addEvent(holder.id);

      write('archive/jobs/watch.ts', 'export const holder = 100;\n');
      move('projects/other.ts', 'archive/jobs-watch.ts');
      commit('edit the holder and move another file in');
      await sync(archive, 'archive', code);
      move('archive/jobs-watch.ts', 'projects/other.ts');
      commit('move it back');
      await sync(archive, 'archive', code);

      expect((await pages(archive)).find(page => page.id === holder.id)).toMatchObject({ source_path: 'jobs/watch.ts', body: expect.stringContaining('holder = 100') });
      expect(await events(holder.id)).toBe(1);
    }, 120_000);

    const paragraph = 'A shared paragraph of the note.\n'.repeat(20);
    const undoneHold = async (incoming: string) => {
      write('archive/old.md', '---\nslug: old\n---\n# Old\n\nThe text of the old page.\n');
      write('projects/new.md', incoming);
      commit('an old page and an unrelated note');
      await sync(projects, 'projects');
      await sync(archive, 'archive');
      const old = (await pages(archive)).find(page => page.source_path === 'old.md')!;
      await addEvent(old.id);
      move('archive/old.md', 'archive/plan.md');
      expect((await sync(archive, 'archive', { workingTree: true })).held).toMatchObject([{ path: 'plan.md' }]);
      move('archive/plan.md', 'archive/old.md');
      return old;
    };
    const expectOldKept = async (old: PageRow, text: string) => {
      const after = await pages(archive);
      expect(after.find(page => page.source_path === 'old.md')).toEqual(old);
      expect(await events(old.id)).toBe(1);
      expect(after.find(page => page.source_path === 'plan.md')).toMatchObject({ slug: 'plan', body: expect.stringContaining(text) });
    };

    for (const full of [false, true]) test(`a new file at the name of an undone, held rename gets its own page${full ? ' under --full' : ''}`, async () => {
      const old = await undoneHold('# New\n\nAn unrelated note.\n');
      write('archive/plan.md', '# Plan\n\nA new file.\n');
      commit('a new file');
      await sync(archive, 'archive', { full });
      await expectOldKept(old, 'A new file.');
    }, 120_000);

    for (const [first, full] of [['--- draft', false], ['--- draft', true], ['---toml', false]] as const) test(`a new file that starts with ${first} at the name of an undone, held rename is held alone${full ? ' under --full' : ''}`, async () => {
      const old = await undoneHold('# New\n\nAn unrelated note.\n');
      write('archive/plan.md', `${first}\n\n# Plan\n\nA new file.\n`);
      write('archive/notes.md', '# Notes\n\nA second version.\n');
      commit('a file with an unsupported first line, and an edit');
      // Before #13849 this threw "Unsupported frontmatter language" and imported nothing, on every later sync too.
      for (const again of [false, true]) {
        await sync(archive, 'archive', { full });
        const holds = (await readGitSourceHolds(engine, { sourceIds: [archive] }))[0]?.holds ?? [];
        expect({ again, holds: holds.map(hold => [hold.path, hold.code]) }).toEqual({ again, holds: [['plan.md', 'invalid_frontmatter']] });
        const after = await pages(archive);
        expect(after.find(page => page.source_path === 'old.md')).toEqual(old);
        expect(after.find(page => page.source_path === 'plan.md')).toBeUndefined();
        expect(after.find(page => page.source_path === 'notes.md')?.body).toContain('A second version.');
      }
      write('archive/plan.md', '# Plan\n\nA new file.\n');
      commit('fix its first line');
      await sync(archive, 'archive', { full });
      await expectOldKept(old, 'A new file.');
      expect((await readGitSourceHolds(engine, { sourceIds: [archive] }))[0]?.holds ?? []).toEqual([]);
    }, 120_000);

    test('an entering file that is held first and fixed later does not take the page an undone rename named', async () => {
      const old = await undoneHold('---\nslug: wrong-slug\n---\n# New\n\nAn unrelated note.\n');
      move('projects/new.md', 'archive/plan.md');
      commit('move the unrelated note');
      expect((await sync(archive, 'archive')).held).toMatchObject([{ path: 'plan.md' }]);
      write('archive/plan.md', '# New\n\nAn unrelated note.\n');
      commit('fix its slug');
      await sync(archive, 'archive');
      await expectOldKept(old, 'An unrelated note.');
    }, 120_000);

    test('an entering file edited too much to be confirmed does not take the page an undone rename named', async () => {
      const old = await undoneHold(`# First title\n\n${paragraph}First line.\n`);
      move('projects/new.md', 'archive/plan.md');
      write('archive/plan.md', `# Second title\n\n${paragraph}Second line.\n`);
      commit('move and edit the unrelated note');
      await sync(archive, 'archive');
      await expectOldKept(old, 'Second line.');
    }, 120_000);

    test('a new file at the name of an undone rename that could not be compared does not delete the old page', async () => {
      const old = '---\ntitle: Old note\n---\n' + paragraph;
      write('archive/old.md', `${old}First line.\n`);
      commit('an old page');
      await sync(archive, 'archive');
      const page = (await pages(archive)).find(row => row.source_path === 'old.md')!;
      await addEvent(page.id);
      move('archive/old.md', 'archive/plan.md');
      write('archive/plan.md', `${old}Second line.\n`);
      commit('rename and edit it');
      const refusing = new Proxy(engine, { get(target, prop) {
        const value = Reflect.get(target, prop);
        if (prop === 'executeRaw') return (sql: string, params: unknown[] = []) => /\btitle FROM pages\b/.test(sql) && JSON.stringify(params).includes('Old note')
          ? Promise.reject(Object.assign(new Error('invalid byte sequence for encoding "UTF8"'), { code: '22021' })) : target.executeRaw(sql, params);
        return typeof value === 'function' ? value.bind(target) : value;
      } }) as BrainEngine;
      expect((await sync(archive, 'archive', {}, refusing)).held).toMatchObject([{ path: 'plan.md' }]);
      write('archive/old.md', `${old}First line.\n`);
      write('archive/plan.md', '# Plan\n\nA new file.\n');
      commit('undo the rename and add a new file');
      await sync(archive, 'archive');
      await expectOldKept(page, 'A new file.');
    }, 120_000);

    for (const [what, at, full] of [['a new file', 'plan.md', false], ['under --full, a new file', 'plan.md', true], ['once the waiting file moved on, a new file', 'moved.md', false]] as const) {
      test(`${what} at the old path of a waiting rename does not take its page`, async () => {
        const text = (id: string, line: string, slug = '') => `---\n${slug}id: ${id}\n---\n# ${id}\n\n${line}\n`;
        write('archive/old.md', text('waiting-example', 'The text of the old page.', 'slug: old\n'));
        commit('an old page');
        await sync(archive, 'archive');
        const old = (await pages(archive)).find(page => page.source_path === 'old.md')!;
        await addEvent(old.id);
        move('archive/old.md', 'archive/plan.md');
        commit('rename it');
        expect((await sync(archive, 'archive')).held).toMatchObject([{ path: 'plan.md' }]);

        if (at !== 'plan.md') move('archive/plan.md', `archive/${at}`);
        write(`archive/${at}`, text('waiting-example', 'The text of the old page.'));
        write('archive/old.md', text('new-example', 'A new file.'));
        commit('fix the waiting file and add a new one at its old path');
        await sync(archive, 'archive', { full });

        const after = await pages(archive);
        expect(after.find(page => page.source_path === at)).toMatchObject({ id: old.id, body: expect.stringContaining('The text of the old page.') });
        expect(await events(old.id)).toBe(1);
        expect(after.find(page => page.source_path === 'old.md')?.body).toContain('A new file.');
      }, 120_000);
    }

    test('a page over 1 MiB keeps waiting for its renamed file when a new file with its title appears at the old path', async () => {
      const long = 'A line of a very long page.\n'.repeat(45_000);
      write('archive/old.md', `---\nslug: old\n---\n# Long page\n\n${long}`);
      commit('a long page');
      await sync(archive, 'archive');
      const [old] = await engine.executeRaw<{ id: number; body_storage: string }>(
        "SELECT id::int AS id, body_storage FROM pages WHERE source_id = $1 AND source_path = 'old.md'", [archive]);
      expect(old!.body_storage).toBe('segmented');
      await addEvent(old!.id);
      move('archive/old.md', 'archive/plan.md');
      commit('rename it');
      expect((await sync(archive, 'archive')).held).toMatchObject([{ path: 'plan.md' }]);

      write('archive/plan.md', `# Long page\n\n${long}`);
      write('archive/old.md', '# Long page\n\nA new file.\n');
      commit('fix the waiting file and add a new one at its old path');
      await sync(archive, 'archive');
      expect((await pages(archive)).find(page => page.source_path === 'plan.md')?.id).toBe(old!.id);
      expect(await events(old!.id)).toBe(1);
    }, 180_000);

    const original = '---\nslug: old\nid: waiting-example\n---\n# Old\n\nThe text of the old page.\n';
    const fixed = '---\nid: waiting-example\n---\n# Old\n\nThe text of the old page, fixed.\n';
    for (const [what, at, arrange] of [
      ['an uncommitted copy of the original', 'plan.md', () => { write('archive/plan.md', fixed); commit('fix it'); write('archive/old.md', original); }],
      ['a committed copy of the original', 'plan.md', () => { write('archive/plan.md', fixed); write('archive/old.md', original); commit('fix it and keep a copy'); }],
      ['the original text over another committed file', 'plan.md', () => {
        write('archive/plan.md', fixed);
        write('archive/old.md', '---\nid: new-example\n---\n# New\n\nA new file.\n');
        commit('fix it and add a new file');
        write('archive/old.md', original);
      }],
      ['a symlink to the renamed file', 'next.md', () => {
        move('archive/plan.md', 'archive/next.md');
        write('archive/next.md', original.replace('slug: old\n', ''));
        symlinkSync('next.md', join(repo, 'archive/old.md'));
        commit('rename it again and leave a symlink');
      }],
    ] as const) test(`${what} at the old path of a waiting rename does not take its page`, async () => {
      write('archive/old.md', original);
      commit('an old page');
      await sync(archive, 'archive');
      const old = (await pages(archive)).find(page => page.source_path === 'old.md')!;
      await addEvent(old.id);
      move('archive/old.md', 'archive/plan.md');
      commit('rename it');
      expect((await sync(archive, 'archive')).held).toMatchObject([{ path: 'plan.md' }]);
      arrange();
      await sync(archive, 'archive');
      expect((await pages(archive)).find(page => page.source_path === at)?.id).toBe(old.id);
      expect(await events(old.id)).toBe(1);
    }, 120_000);

    for (const [what, replace] of [
      ['a committed draft', () => { write('archive/plan.md', '---\nslug: wrong-slug\n---\n# Draft\n\nAn unrelated draft.\n'); commit('a draft'); }],
      ['an uncommitted symlink', () => { rmSync(join(repo, 'archive/plan.md')); symlinkSync('notes.md', join(repo, 'archive/plan.md')); }],
      ['an uncommitted draft', () => write('archive/plan.md', '---\nslug: wrong-slug\n---\n# Draft\n\nAn unrelated draft.\n')],
    ] as const) test(`${what} that stands in for the waiting file for one sync does not end its rename`, async () => {
      write('archive/old.md', original);
      commit('an old page');
      await sync(archive, 'archive');
      const old = (await pages(archive)).find(page => page.source_path === 'old.md')!;
      await addEvent(old.id);
      move('archive/old.md', 'archive/plan.md');
      commit('rename it');
      expect((await sync(archive, 'archive')).held).toMatchObject([{ path: 'plan.md' }]);
      write('archive/old.md', original);
      commit('keep a copy at the old path');
      replace();
      await sync(archive, 'archive');
      git('restore', 'archive/plan.md');
      write('archive/plan.md', fixed);
      commit('fix it');
      await sync(archive, 'archive');
      git('rm', '-q', 'archive/old.md');
      commit('remove the copy');
      await sync(archive, 'archive', { full: true });
      expect((await pages(archive)).find(page => page.source_path === 'plan.md')?.id).toBe(old.id);
      expect(await events(old.id)).toBe(1);
    }, 120_000);

    test('an identical copy of a file hidden by a sparse checkout keeps the page when the hidden file is removed', async () => {
      const text = '---\nid: note-example\n---\n# Note\n\nThe archived note.\n';
      write('archive/away/note.md', text);
      commit('a note');
      await sync(archive, 'archive');
      const page = (await pages(archive)).find(row => row.source_path === 'away/note.md')!;
      await addEvent(page.id);
      git('sparse-checkout', 'set', '--no-cone', '/*', '!/archive/away/');
      write('archive/copy.md', text);
      commit('copy it');
      await sync(archive, 'archive');
      git('rm', '-q', '--sparse', 'archive/away/note.md');
      commit('remove the hidden original');
      await sync(archive, 'archive');
      expect((await pages(archive)).find(row => row.source_path === 'copy.md')?.id).toBe(page.id);
      expect(await events(page.id)).toBe(1);
    }, 120_000);

    for (const from of ['projects/sub/note.md', null]) test(`${from ? 'an entering' : 'a new'} file with the id of a file hidden by a sparse checkout gets its own page`, async () => {
      const text = (line: string) => `---\nid: note-example\ntitle: Note\n---\n${line}\n`;
      write('archive/away/note.md', text('The archived note.'));
      if (from) write(from, text('Another note.'));
      commit('notes');
      await sync(projects, 'projects');
      await sync(archive, 'archive');
      const hidden = (await pages(archive)).find(page => page.source_path === 'away/note.md')!;
      git('sparse-checkout', 'set', '--no-cone', '/*', '!/archive/away/');
      if (from) move(from, 'archive/here/note.md');
      else write('archive/here/note.md', text('Another note.'));
      commit('another note');
      await sync(archive, 'archive');

      const after = await pages(archive);
      expect(after.find(page => page.source_path === 'away/note.md')).toEqual(hidden);
      expect(after.find(page => page.source_path === 'here/note.md')?.body).toContain('Another note.');
    }, 120_000);

    test('a move inside the source stays a rename that keeps its page', async () => {
      const notes = (await pages(archive)).find(page => page.slug === 'notes')!;
      move('archive/notes.md', 'archive/kept/notes.md');
      commit('move inside the source');
      const result = await sync(archive, 'archive');

      expect({ added: result.added, renamed: result.renamed }).toEqual({ added: 0, renamed: 1 });
      expect((await pages(archive)).find(page => page.slug === 'kept/notes')?.id).toBe(notes.id);
    }, 120_000);
  });
}

afterAll(() => rmSync(home, { recursive: true, force: true }));
