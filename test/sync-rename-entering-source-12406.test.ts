/**
 * #12406: two classic sources synced from folders of one Git repository ('source-root' slugs, #4342). A file moved from
 * one folder into the other reaches the target source as a Git rename whose from-path lies outside its folder. That path
 * names no page of the target source, so the move is an add there: a page whose source path spells the same text keeps
 * its slug, id and body.
 *
 * PGLite, and Postgres too when DATABASE_URL is set. No embeddings.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SyncOpts } from '../src/commands/sync.ts';
import { performSync } from '../src/commands/sync/perform.ts';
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
        .toEqual({ status: 'synced', added: 1, renamed: 0, deleted: 0 });

      expect((await sync(projects, 'projects')).deleted).toBe(1);
      expect(await pages(projects)).toEqual([]);
      expect(await pages(archive)).toEqual(after);
      expect((await sync(archive, 'archive')).status).toBe('up_to_date');
    }, 120_000);

    test('an edited move confirmed by its frontmatter id is an add as well', async () => {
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
      expect({ added: result.added, renamed: result.renamed }).toEqual({ added: 1, renamed: 0 });
    }, 120_000);

    test('a move whose title the database refuses to compare is an add, not a hold on the unchanged page', async () => {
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
      expect({ added: result.added, renamed: result.renamed }).toEqual({ added: 1, renamed: 0 });
      expect((await readGitSourceHolds(engine, { sourceIds: [archive] }))[0]?.holds ?? []).toEqual([]);
    }, 120_000);

    test('an uncommitted move under --working-tree is an add as well', async () => {
      const before = await pages(archive);
      move('projects/plan.md', 'archive/2024/plan.md');
      const result = await sync(archive, 'archive', { workingTree: true });

      const after = await pages(archive);
      expect(after.filter(page => page.slug !== '2024/plan')).toEqual(before);
      expect(after.map(page => page.slug)).toContain('2024/plan');
      expect({ added: result.added, renamed: result.renamed }).toEqual({ added: 1, renamed: 0 });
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
