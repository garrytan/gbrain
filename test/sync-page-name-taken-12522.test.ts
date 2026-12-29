/**
 * #12522: two files of one source whose paths give the same page name (`src/jobs-watch.ts` and `src/jobs/watch.ts`). The page
 * stays with the file it records while that file exists. A second file is skipped and named by every sync and by
 * `gbrain doctor` until it is imported. A file renamed onto the name is held: its page keeps its records under the old name,
 * also through `--full` and a purge, and moves once the name is free.
 *
 * Classic sources, code and notes, on PGLite, and on Postgres too when DATABASE_URL is set. No embeddings.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SyncOpts } from '../src/commands/sync.ts';
import { slugCollisionsCheck } from '../src/commands/doctor/checks/slug-collisions.ts';
import { printManagedSyncNotes } from '../src/commands/sync-diagnostics.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import type { FrontmatterPreviewDetails } from '../src/core/repair/frontmatter.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

type Kind = 'code' | 'notes';
const FILES = {
  code: { holder: 'src/jobs-watch.ts', dest: 'src/jobs/watch.ts', old: 'src/old.ts', free: 'src/poll.ts', strategy: 'code' },
  notes: { holder: 'notes/Project-Plan.md', dest: 'notes/Project Plan.md', old: 'notes/old.md', free: 'notes/roadmap.md', strategy: 'markdown' },
} as const;
const TABLES = { takes: 'page_id', tags: 'page_id', raw_data: 'page_id', timeline_entries: 'page_id', links: 'from_page_id' } as const;
const ALL = Object.keys(TABLES) as Array<keyof typeof TABLES>;
const home = mkdtempSync(join(tmpdir(), 'gbrain-name-taken-'));

for (const kind of ['pglite', ...(process.env.DATABASE_URL ? ['postgres'] : [])]) {
  describe(`${kind}: a page name that another file has`, () => {
    let engine: BrainEngine, close: () => Promise<void>;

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

    interface Repo {
      id: string; root: string;
      git: (...args: string[]) => string;
      write: (path: string, text: string) => void;
      move: (from: string, to: string) => void;
      commit: (message: string) => void;
      sync: (extra?: Partial<SyncOpts>) => ReturnType<typeof performSync>;
      pages: () => Promise<Array<{ id: number; slug: string; source_path: string }>>;
      pageOf: (path: string) => Promise<{ id: number; slug: string; source_path: string } | undefined>;
      body: (pageId: number) => Promise<string>;
      seed: (pageId: number, otherId: number) => Promise<void>;
      records: (pageId: number) => Promise<Record<string, number>>;
      holds: () => Promise<Array<[string, string, string | undefined]>>;
      purge: () => Promise<void>;
    }

    const withRepo = (what: Kind, body: (repo: Repo) => Promise<void>) => withEnv({ GBRAIN_HOME: home }, async () => {
      const id = `owner-${randomUUID().slice(0, 8)}`, root = join(home, id);
      mkdirSync(root, { recursive: true });
      execFileSync('git', ['-C', root, 'init', '-q']);
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{"federated": false}')`, [id, root]);
      const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=writer@example.invalid', ...args], { stdio: 'pipe' }).toString();
      const pages = () => engine.executeRaw<{ id: number; slug: string; source_path: string }>(
        'SELECT id::int AS id, slug, source_path FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [id]);
      await body({
        id, root, git, pages,
        write: (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); },
        move: (from, to) => { mkdirSync(dirname(join(root, to)), { recursive: true }); git('mv', from, to); },
        commit: message => { git('add', '-A'); git('commit', '-qm', message); },
        sync: (extra = {}) => performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, strategy: FILES[what].strategy, concurrency: 1, ...extra }),
        pageOf: async path => (await pages()).find(page => page.source_path === path),
        body: async pageId => (await engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM pages WHERE id = $1', [pageId]))[0]!.body,
        seed: (pageId, otherId) => maintenanceTransaction(engine, async tx => {
          await tx.executeRaw("INSERT INTO timeline_entries (page_id, date, summary) VALUES ($1, '2026-01-02', 'example entry')", [pageId]);
          await tx.executeRaw("INSERT INTO tags (page_id, tag, tag_source) VALUES ($1, 'example-tag', 'added')", [pageId]);
          await tx.executeRaw("INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'example', '{\"a\":1}')", [pageId]);
          await tx.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'related', 'manual')", [pageId, otherId]);
          await tx.addTakesBatch([{ page_id: pageId, row_num: 1, claim: 'Example claim', kind: 'take', holder: 'self', weight: 0.5, source: 'notes' }]);
        }),
        records: async pageId => {
          const out: Record<string, number> = {};
          for (const table of ALL) {
            const only = table === 'tags' ? " AND tag = 'example-tag'" : '';
            out[table] = (await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${TABLES[table]} = $1${only}`, [pageId]))[0]!.n;
          }
          return out;
        },
        holds: async () => ((await readGitSourceHolds(engine, { sourceIds: [id] }))[0]?.holds ?? []).map(hold => [hold.path, hold.code, hold.meta.reason]),
        purge: () => maintenanceTransaction(engine, async tx => { await tx.purgeDeletedPages(0); }),
      });
      // The next test's doctor check walks every source that has a checkout.
      await engine.executeRaw('UPDATE sources SET local_path = NULL WHERE id = $1', [id]);
      await engine.setConfig('sync.holds', 'hold');
    });

    const text = (what: Kind, name: string, extra = '') => what === 'code'
      ? `export const ${name} = 1;\nexport function ${name}Run() {\n  return ${name} + 1;\n}\n${extra}` : `# ${name}\n\nText about ${name}.\n\nA second paragraph about ${name}.\n${extra}`;

    const EVERY = { takes: 1, tags: 1, raw_data: 1, timeline_entries: 1, links: 1 };
    const NONE = { takes: 0, tags: 0, raw_data: 0, timeline_entries: 0, links: 0 };

    /** Two pages with different names, and records on the old one. */
    const twoPages = async (repo: Repo, what: Kind, head = '') => {
      const files = FILES[what];
      repo.write(files.holder, text(what, 'holder'));
      repo.write(files.old, head + text(what, 'old'));
      repo.commit('two pages');
      await repo.sync();
      const old = (await repo.pageOf(files.old))!, holder = (await repo.pageOf(files.holder))!;
      await repo.seed(old.id, holder.id);
      expect(await repo.records(old.id)).toEqual(EVERY);
      return { files, old, holder };
    };

    const held = (path: string) => [[path, 'rename_held', 'page_name_taken']];

    for (const what of ['code', 'notes'] as const) {
      test(`${what}: a skipped file is named by every sync and by doctor until it is imported`, () => withRepo(what, async repo => {
        const { holder, dest, free, strategy } = FILES[what];
        await engine.executeRaw("UPDATE sources SET config = config || jsonb_build_object('strategy', $2::text) WHERE id = $1", [repo.id, strategy]);
        const doctor = async () => (await slugCollisionsCheck(engine)).message;
        repo.write(holder, text(what, 'first'));
        repo.commit('the first file');
        await repo.sync();
        const [page] = await repo.pages();
        repo.write(dest, text(what, 'second'));
        repo.commit('a second file with the same page name');

        for (const extra of [{}, {}, { full: true }, {}] as const) {
          const result = await repo.sync(extra);
          expect(result.slugCollisions).toEqual([{ slug: page!.slug, kept: holder, skipped: [dest] }]);
          const lines: string[] = [];
          printManagedSyncNotes(result, line => lines.push(line));
          expect(lines.join('\n')).toContain(`Slug collision: ${dest} and ${holder} map to ${page!.slug}; kept ${holder}.`);
          expect(await repo.pages()).toEqual([page!]);
          expect(await repo.body(page!.id)).toContain('first');
          expect(await doctor()).toContain(`${repo.id}:${page!.slug} <- `);
        }

        repo.move(holder, free);
        repo.commit('free the page name');
        expect((await repo.sync()).slugCollisions).toBeUndefined();
        expect((await repo.pageOf(free))!.id).toBe(page!.id);
        expect(await repo.body((await repo.pageOf(dest))!.id)).toContain('second');
        expect(await doctor()).not.toContain(repo.id);
        expect((await repo.sync()).slugCollisions).toBeUndefined();
      }), 180_000);

      for (const mode of ['hold', 'fail'] as const) {
        /** A file with records on its page, and a second file skipped for the same page name. */
        const skippedBeside = async (repo: Repo) => {
          await engine.setConfig('sync.holds', mode);
          const files = FILES[what];
          repo.write(files.holder, text(what, 'holder'));
          repo.write(files.old, text(what, 'old'));
          repo.commit('two pages');
          await repo.sync();
          const holder = (await repo.pageOf(files.holder))!, old = (await repo.pageOf(files.old))!;
          await repo.seed(holder.id, old.id);
          repo.write(files.dest, text(what, 'second'));
          repo.commit('a second file with the holder\'s page name');
          await repo.sync();
          return { files, holder, old };
        };

        test(`${what}, sync.holds=${mode}: the skipped file does not get the records of the deleted file, which can still come back`, () => withRepo(what, async repo => {
          const { files, holder, old } = await skippedBeside(repo);
          const kept = repo.git('show', `HEAD:${files.holder}`);
          repo.git('rm', '-q', files.holder);
          repo.commit('delete the file that has the page');
          for (const extra of [{}, {}, { full: true }, {}] as const) {
            await repo.sync(extra);
            expect(await repo.pages()).toEqual([old]);
            expect(await repo.holds()).toEqual(held(files.dest) as never);
          }
          repo.write(files.dest, text(what, 'second', '// edited\n'));
          repo.commit('edit the waiting file');
          await repo.sync();
          expect(await repo.pages()).toEqual([old]);

          repo.write(files.holder, kept);
          repo.commit('bring the deleted file back');
          expect((await repo.sync()).slugCollisions).toEqual([{ slug: holder.slug, kept: files.holder, skipped: [files.dest] }]);
          expect(await repo.pageOf(files.holder)).toEqual(holder);
          expect(await repo.records(holder.id)).toEqual(EVERY);
          expect(await repo.body(holder.id)).toContain('holder');
          await repo.sync();
          expect(await repo.holds()).toEqual([]);

          repo.git('rm', '-q', files.holder);
          repo.commit('delete it again');
          await repo.sync();
          await repo.purge();
          await repo.sync();
          const second = (await repo.pageOf(files.dest))!;
          expect(second).toMatchObject({ slug: holder.slug });
          expect(second.id).not.toBe(holder.id);
          expect(await repo.records(second.id)).toEqual(NONE);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        test(`${what}, sync.holds=${mode}: the notice names every way out, and a purge lets the waiting file in`, () => withRepo(what, async repo => {
          const { files, holder } = await skippedBeside(repo);
          repo.git('rm', '-q', files.holder);
          repo.commit('delete the file that has the page');
          await repo.sync();
          const [hold] = (await readGitSourceHolds(engine, { sourceIds: [repo.id] }))[0]!.holds;
          expect(hold!.message).toContain(`put ${files.holder} back and commit`);
          expect(hold!.message).toContain('rename it and commit');
          expect(hold!.message).toContain('Purging the deleted page');
          await repo.purge();
          await repo.sync();
          const page = (await repo.pageOf(files.dest))!;
          expect(page.id).not.toBe(holder.id);
          expect(await repo.records(page.id)).toEqual(NONE);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        test(`${what}, sync.holds=${mode}: the skipped file edited in the commit that deletes the other file waits too`, () => withRepo(what, async repo => {
          const { files, holder, old } = await skippedBeside(repo);
          repo.git('rm', '-q', files.holder);
          repo.write(files.dest, text(what, 'second', '// edited\n'));
          repo.commit('delete one and edit the other');
          await repo.sync();
          expect(await repo.pages()).toEqual([old]);
          expect(await repo.holds()).toEqual(held(files.dest) as never);
          await repo.purge();
          await repo.sync();
          expect((await repo.pageOf(files.dest))!.id).not.toBe(holder.id);
        }), 240_000);

        for (const together of [false, true]) test(`${what}, sync.holds=${mode}: the skipped file renamed ${together ? 'in the commit that deletes the other file' : 'while it waits'} gets its own page`, () => withRepo(what, async repo => {
          const { files, holder } = await skippedBeside(repo);
          const kept = repo.git('show', `HEAD:${files.holder}`);
          repo.git('rm', '-q', files.holder);
          if (!together) { repo.commit('delete the file that has the page'); await repo.sync(); }
          repo.move(files.dest, files.free);
          repo.commit('rename the skipped file');
          await repo.sync();
          const moved = (await repo.pageOf(files.free))!;
          expect(moved.id).not.toBe(holder.id);
          expect(await repo.records(moved.id)).toEqual(NONE);
          repo.write(files.holder, kept);
          repo.commit('bring the deleted file back');
          await repo.sync();
          expect(await repo.pageOf(files.holder)).toEqual(holder);
          expect(await repo.records(holder.id)).toEqual(EVERY);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        test(`${what}, sync.holds=${mode}: the skipped file waits while the page of that name waits to move`, () => withRepo(what, async repo => {
          const { files, holder } = await skippedBeside(repo);
          const other = files.old.replace('old', 'my-other'), taken = files.old.replace('old', 'my other');
          repo.write(other, text(what, 'other'));
          repo.commit('a page for the name the holder moves to');
          await repo.sync();
          repo.move(files.holder, taken);
          repo.commit('rename the holder onto a taken name');
          for (const extra of [{}, {}, { full: true }, {}] as const) {
            await repo.sync(extra);
            await repo.purge();
            expect(await repo.pageOf(files.holder)).toEqual(holder);
            expect(await repo.body(holder.id)).toContain('holder');
            expect(await repo.records(holder.id)).toEqual(EVERY);
            expect((await repo.holds()).map(([path]) => path).sort()).toEqual([files.dest, taken].sort());
          }
          repo.move(taken, files.free);
          repo.commit('rename it to a free name');
          await repo.sync();
          await repo.sync();
          expect((await repo.pageOf(files.free))!.id).toBe(holder.id);
          expect(await repo.records(holder.id)).toEqual(EVERY);
          const second = (await repo.pageOf(files.dest))!;
          expect(await repo.records(second.id)).toEqual(NONE);
          expect(await repo.body(second.id)).toContain('second');
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        const hide = {
          sparse: (repo: Repo, path: string) => { repo.git('update-index', '--skip-worktree', path); rmSync(join(repo.root, path)); },
          'deleted on disk': (repo: Repo, path: string) => rmSync(join(repo.root, path)),
        };
        const show = (repo: Repo, path: string) => { repo.git('update-index', '--no-skip-worktree', path); repo.git('checkout', '--', path); };

        for (const how of ['sparse', 'deleted on disk'] as const) {
          for (const name of ['deleted', 'waits to move'] as const) test(`${what}, sync.holds=${mode}: the skipped file goes off disk (${how}) and comes back while the page of that name ${name === 'deleted' ? 'is deleted' : name}`, () => withRepo(what, async repo => {
            const { files, holder } = await skippedBeside(repo);
            const kept = repo.git('show', `HEAD:${files.holder}`);
            const taken = files.old.replace('old', 'my other');
            if (name === 'deleted') repo.git('rm', '-q', files.holder);
            else {
              repo.write(files.old.replace('old', 'my-other'), text(what, 'other'));
              repo.commit('a page for the name the holder moves to');
              await repo.sync();
              repo.move(files.holder, taken);
            }
            repo.commit('the holder leaves its name');
            const waits = async () => {
              expect(await repo.pageOf(files.dest)).toBeUndefined();
              expect(await repo.records(holder.id)).toEqual(EVERY);
              expect(await repo.body(holder.id)).toContain('holder');
              expect((await repo.holds()).find(([path]) => path === files.dest)).toEqual(held(files.dest)[0] as never);
            };
            await repo.sync();
            await waits();
            for (const extra of [{}, { full: true }] as const) {
              hide[how](repo, files.dest);
              await repo.sync(extra);
              await waits();
              await repo.sync();
              await waits();
              show(repo, files.dest);
              await repo.sync();
              await waits();
            }
            if (name === 'deleted') repo.write(files.holder, kept);
            else repo.move(taken, files.holder);
            repo.commit('the holder comes back');
            await repo.sync();
            await repo.sync();
            expect((await repo.pageOf(files.holder))!.id).toBe(holder.id);
            expect(await repo.records(holder.id)).toEqual(EVERY);
            expect(await repo.holds()).toEqual([]);
          }), 240_000);
        }

        test(`${what}, sync.holds=${mode}: the skipped file is off disk when the other file is deleted`, () => withRepo(what, async repo => {
          const { files, holder } = await skippedBeside(repo);
          hide.sparse(repo, files.dest);
          repo.git('rm', '-q', files.holder);
          repo.git('commit', '-qm', 'delete the file that has the page');
          await repo.sync();
          show(repo, files.dest);
          for (const extra of [{}, {}] as const) {
            await repo.sync(extra);
            expect(await repo.pageOf(files.dest)).toBeUndefined();
            expect(await repo.records(holder.id)).toEqual(EVERY);
            expect(await repo.body(holder.id)).toContain('holder');
          }
          await repo.purge();
          await repo.sync();
          const second = await repo.pageOf(files.dest);
          expect(second?.id).not.toBe(holder.id);
        }), 240_000);

        test(`${what}, sync.holds=${mode}: a page edited while its renamed file waits is not overwritten when the name is free`, () => withRepo(what, async repo => {
          await engine.setConfig('sync.holds', mode);
          const { files, old } = await twoPages(repo, what);
          repo.move(files.old, files.dest);
          repo.commit('rename onto a page name another file has');
          await repo.sync();
          await maintenanceTransaction(engine, async tx => { await tx.executeRaw("UPDATE pages SET compiled_truth = compiled_truth || ' edited in the brain', knowledge_revision = gen_random_uuid() WHERE id = $1", [old.id]); });
          repo.move(files.holder, files.free);
          repo.commit('free the name');
          for (const extra of [{}, {}, { full: true }, {}] as const) {
            await repo.sync(extra);
            expect(await repo.pageOf(files.old)).toEqual(old);
            expect(await repo.body(old.id)).toContain('edited in the brain');
            expect(await repo.records(old.id)).toEqual(EVERY);
            expect(await repo.holds()).toEqual([[files.dest, 'rename_held', 'rename_source_changed']]);
          }
        }), 240_000);

        for (const how of ['with the rename', 'later', 'later, first seen by --full'] as const) test(`${what}, sync.holds=${mode}: a new file (${how}) with the page name of a page that waits to move`, () => withRepo(what, async repo => {
          await engine.setConfig('sync.holds', mode);
          const { files, old } = await twoPages(repo, what);
          const twin = what === 'code' ? 'src-old.ts' : 'notes/Old.md';
          repo.move(files.old, files.dest);
          if (how !== 'with the rename') { repo.commit('rename onto a page name another file has'); await repo.sync(); }
          repo.write(twin, text(what, 'newcomer'));
          repo.commit('a new file with the old page name');
          for (const extra of [{ full: how.endsWith('--full') }, {}, { full: true }, {}] as const) {
            await repo.sync(extra);
            await repo.purge();
            expect(await repo.pageOf(files.old)).toEqual(old);
            expect(await repo.body(old.id)).not.toContain('newcomer');
            expect(await repo.records(old.id)).toEqual(EVERY);
            expect((await repo.holds()).map(([path]) => path).sort()).toEqual([files.dest, twin].sort());
          }
          repo.move(files.dest, files.free);
          repo.commit('rename the waiting file to a free name');
          await repo.sync();
          await repo.sync();
          expect((await repo.pageOf(files.free))!.id).toBe(old.id);
          expect(await repo.records(old.id)).toEqual(EVERY);
          const second = (await repo.pageOf(twin))!;
          expect(second.slug).toBe(old.slug);
          expect(await repo.records(second.id)).toEqual(NONE);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        for (const together of [false, true]) test(`${what}, sync.holds=${mode}: the skipped file renamed to another spelling of the same page name ${together ? 'in the commit that deletes the other file' : 'while it waits'} still waits`, () => withRepo(what, async repo => {
          const { files, holder } = await skippedBeside(repo);
          const spelled = what === 'code' ? 'src-jobs-watch.ts' : 'notes/project plan.md';
          repo.git('rm', '-q', files.holder);
          if (!together) { repo.commit('delete the file that has the page'); await repo.sync(); }
          repo.move(files.dest, spelled);
          repo.commit('respell the skipped file');
          for (const extra of [{}, {}, { full: true }, {}] as const) {
            await repo.sync(extra);
            expect(await repo.pageOf(spelled)).toBeUndefined();
            expect(await repo.records(holder.id)).toEqual(EVERY);
            expect(await repo.body(holder.id)).toContain('holder');
            expect(await repo.holds()).toEqual(held(spelled) as never);
          }
          await repo.purge();
          await repo.sync();
          expect((await repo.pageOf(spelled))!.id).not.toBe(holder.id);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        test(`${what}, sync.holds=${mode}: a renamed file that waits for a taken name goes off disk and comes back`, () => withRepo(what, async repo => {
          await engine.setConfig('sync.holds', mode);
          const { files, old, holder } = await twoPages(repo, what);
          repo.move(files.old, files.dest);
          repo.commit('rename onto a page name another file has');
          await repo.sync();
          for (const how of ['sparse', 'deleted on disk'] as const) {
            hide[how](repo, files.dest);
            for (const extra of [{}, { full: true }, { full: true }, {}] as const) {
              await repo.sync(extra);
              await repo.purge();
              expect((await repo.pages()).map(page => page.id).sort()).toEqual([holder.id, old.id].sort());
              expect(await repo.records(old.id)).toEqual(EVERY);
            }
            show(repo, files.dest);
            await repo.sync();
            expect(await repo.holds()).toEqual(held(files.dest) as never);
          }
          repo.move(files.dest, files.free);
          repo.commit('rename it to a free name');
          await repo.sync();
          expect((await repo.pageOf(files.free))!.id).toBe(old.id);
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        if (process.platform !== 'win32') for (const then of ['renamed', 'deleted'] as const) for (const together of [false, true]) test(`${what}, sync.holds=${mode}: the slash twin of a waiting backslash file is ${then} ${together ? 'in the same commit' : 'later'}`, () => withRepo(what, async repo => {
          await engine.setConfig('sync.holds', mode);
          const ext = what === 'code' ? 'ts' : 'md', dir = what === 'code' ? 'src' : 'notes';
          const [odd, twin, target] = [`A\\b.${ext}`, `A/b.${ext}`, FILES[what].dest];
          repo.write(odd, text(what, 'odd'));
          repo.write(FILES[what].holder, text(what, 'holder'));
          repo.commit('two pages');
          await repo.sync();
          const page = (await repo.pageOf(odd))!, holder = (await repo.pageOf(FILES[what].holder))!;
          await repo.seed(page.id, holder.id);
          repo.write(twin, text(what, 'twin'));
          repo.commit('the slash twin');
          await repo.sync();
          repo.move(odd, target);
          if (!together) { repo.commit('rename the backslash file onto a taken name'); await repo.sync(); }
          if (then === 'renamed') repo.move(twin, `${dir}/other.${ext}`);
          else repo.git('rm', '-q', twin);
          repo.commit(`the twin is ${then}`);
          for (const extra of [{}, {}, { full: true }, {}] as const) {
            await repo.sync(extra);
            await repo.purge();
            expect(await repo.pageOf(odd)).toEqual(page);
            expect(await repo.body(page.id)).toContain('odd');
            expect(await repo.records(page.id)).toEqual(EVERY);
            expect(await repo.holds()).toEqual(held(target) as never);
          }
          if (then === 'renamed') expect(await repo.body((await repo.pageOf(`${dir}/other.${ext}`))!.id)).toContain('twin');
        }), 240_000);

        /** A renamed file waits for a taken name: both pages as they were, through every kind of sync and a purge. */
        const waiting = async (repo: Repo, preview = false, head = '') => {
          await engine.setConfig('sync.holds', mode);
          const two = await twoPages(repo, what, head);
          repo.move(two.files.old, two.files.dest);
          repo.commit('rename onto a page name another file has');
          const before = await repo.pages();
          if (preview) expect((await repo.sync({ dryRun: true })).would_hold?.map(item => [item.path, item.code, item.reason])).toEqual(held(two.files.dest) as never);
          for (const extra of [{}, {}, { full: true }, {}] as const) {
            await repo.sync(extra);
            await repo.purge();
            expect(await repo.pages()).toEqual(before);
            expect(await repo.records(two.old.id)).toEqual(EVERY);
            expect(await repo.records(two.holder.id)).toEqual(NONE);
            expect(await repo.body(two.holder.id)).toContain('holder');
            expect(await repo.body(two.old.id)).toContain('old');
            expect(await repo.holds()).toEqual(held(two.files.dest) as never);
          }
          if (what === 'notes') {
            const quiet = { info() {}, warn() {}, error() {} };
            const preview = await (await repairRunner(engine, { apply: false, noEmbed: true, logger: quiet })).run('frontmatter', await resolveRepairScope(engine, repo.id), { explicit: true, sourceFlag: repo.id, includeAmbiguous: true });
            const details = preview.details as unknown as FrontmatterPreviewDetails;
            expect(details.counts).toMatchObject({ safe: 0, interpretive: 0, interpretive_pending: 0 });
            expect(details.needs_review.map(entry => [entry.path, entry.code, entry.reason])).toEqual(held(two.files.dest) as never);
          }
          return two;
        };

        test(`${what}, sync.holds=${mode}: a file renamed onto a taken name waits with its page, which moves once the name is free`, () => withRepo(what, async repo => {
          const { files, old, holder } = await waiting(repo, true);
          repo.move(files.holder, files.free);
          repo.commit('free the page name');
          await repo.sync();
          expect(await repo.pageOf(files.dest)).toEqual({ id: old.id, slug: holder.slug, source_path: files.dest });
          expect((await repo.pageOf(files.free))!.id).toBe(holder.id);
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.holds()).toEqual([]);
          await repo.sync({ full: true });
          await repo.purge();
          expect((await repo.pages()).map(page => page.id).sort()).toEqual([old.id, holder.id].sort());
          expect(await repo.records(old.id)).toEqual(EVERY);
        }), 240_000);

        test(`${what}, sync.holds=${mode}: the name is freed by deleting the other file, and the next sync is --full`, () => withRepo(what, async repo => {
          const { files, old, holder } = await waiting(repo);
          repo.git('rm', '-q', files.holder);
          repo.commit('delete the other file');
          await repo.sync({ full: true });
          await repo.sync();
          expect(await repo.pages()).toEqual([{ id: old.id, slug: holder.slug, source_path: files.dest }]);
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        test(`${what}, sync.holds=${mode}: a holder deleted on disk only, then renamed away in the commit that moves the file onto its name`, () => withRepo(what, async repo => {
          await engine.setConfig('sync.holds', mode);
          const { files, old, holder } = await twoPages(repo, what);
          repo.move(files.old, files.dest);
          repo.commit('rename onto a page name another file has');
          rmSync(join(repo.root, files.holder));
          await repo.sync();
          expect((await repo.pageOf(files.old))!.id).toBe(old.id);
          expect(await repo.body(holder.id)).toContain('holder');
          expect(await repo.records(holder.id)).toEqual(NONE);
          repo.git('checkout', '-q', '--', files.holder);

          repo.move(files.dest, files.old);
          repo.commit('take the rename back');
          await repo.sync();
          repo.move(files.holder, files.free);
          repo.move(files.old, files.dest);
          repo.commit('both renames in one commit');
          await repo.sync();
          await repo.sync();
          await repo.purge();
          expect((await repo.pageOf(files.dest))!.id).toBe(old.id);
          expect((await repo.pageOf(files.free))!.id).toBe(holder.id);
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.records(holder.id)).toEqual(NONE);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        test(`${what}, sync.holds=${mode}: the waiting file renamed again takes its page along`, () => withRepo(what, async repo => {
          const { files, old, holder } = await waiting(repo);
          repo.move(files.dest, files.free);
          repo.commit('rename the waiting file');
          await repo.sync();
          expect((await repo.pageOf(files.free))!.id).toBe(old.id);
          expect(await repo.pageOf(files.holder)).toEqual(holder);
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        test(`${what}, sync.holds=${mode}: a rename taken back leaves the page with its file`, () => withRepo(what, async repo => {
          const { files, old, holder } = await waiting(repo);
          repo.write(files.old, text(what, 'old'));
          repo.commit('the old file is back, beside the renamed one');
          const both = await repo.sync();
          expect(both.slugCollisions).toEqual([{ slug: holder.slug, kept: files.holder, skipped: [files.dest] }]);
          expect(await repo.pages()).toEqual([holder, old].sort((a, b) => a.slug < b.slug ? -1 : 1));
          repo.git('rm', '-q', files.dest);
          repo.commit('and the renamed one is gone');
          await repo.sync();
          await repo.sync({ full: true });
          await repo.purge();
          expect(await repo.pages()).toEqual([holder, old].sort((a, b) => a.slug < b.slug ? -1 : 1));
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        for (const next of ['renamed', 'deleted'] as const) test(`${what}, sync.holds=${mode}: a rename taken back is over, also when the old file is ${next} later`, () => withRepo(what, async repo => {
          const { files, old } = await waiting(repo);
          repo.write(files.old, text(what, 'old'));
          repo.write(files.dest, text(what, 'unrelated'));
          repo.git('rm', '-q', files.holder);
          repo.commit('the old file is back, another text at the new name, and that name is free');
          await repo.sync();
          if (next === 'renamed') repo.move(files.old, files.free);
          else repo.git('rm', '-q', files.old);
          repo.commit(`the old file is ${next}`);
          await repo.sync();
          await repo.sync();
          const [row] = await engine.executeRaw<{ source_path: string; gone: boolean }>('SELECT source_path, deleted_at IS NOT NULL AS gone FROM pages WHERE id = $1', [old.id]);
          expect(row).toEqual(next === 'renamed' ? { source_path: files.free, gone: false } : { source_path: files.old, gone: true });
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.body(old.id)).not.toContain('unrelated');
          await repo.purge();
          await repo.sync();
          const page = (await repo.pageOf(files.dest))!;
          expect(await repo.body(page.id)).toContain('unrelated');
          expect(await repo.records(page.id)).toEqual(NONE);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        test(`${what}, sync.holds=${mode}: a rename taken back is seen while the checkout hides the old file`, () => withRepo(what, async repo => {
          const { files, old } = await waiting(repo);
          repo.write(files.old, text(what, 'old'));
          repo.write(files.dest, text(what, 'unrelated'));
          repo.move(files.holder, files.free);
          repo.commit('the old file is back, another text at the new name, and that name is free');
          repo.git('update-index', '--skip-worktree', files.old);
          rmSync(join(repo.root, files.old));
          await repo.sync();
          await repo.sync();
          expect((await repo.pageOf(files.old))?.id).toBe(old.id);
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.body(old.id)).not.toContain('unrelated');
          expect(await repo.body((await repo.pageOf(files.dest))!.id)).toContain('unrelated');
        }), 240_000);

        if (what === 'notes') test(`notes, sync.holds=${mode}: a rename taken back is seen by the notes' ids while the checkout hides the old file`, () => withRepo(what, async repo => {
          const id = '---\nid: note-1\n---\n', { files, old } = await waiting(repo, false, id);
          repo.write(files.old, id + text(what, 'old'));
          repo.write(files.dest, id + text(what, 'unrelated'));
          repo.move(files.holder, files.free);
          repo.commit('the old file is back, another text with its id at the new name, and that name is free');
          repo.git('update-index', '--skip-worktree', files.old);
          rmSync(join(repo.root, files.old));
          await repo.sync();
          await repo.sync();
          expect((await repo.pageOf(files.old))?.id).toBe(old.id);
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.body(old.id)).not.toContain('unrelated');
        }), 240_000);

        if (what === 'notes') test(`notes, sync.holds=${mode}: a renamed page still moves when another large note took its old path and the checkout hides that note`, () => withRepo(what, async repo => {
          const { files, old } = await waiting(repo, false, '---\nid: note-1\n---\n');
          repo.write(files.old, `---\nid: note-2\n---\n${text(what, 'unrelated', 'One more line of text.\n'.repeat(60_000))}`);
          repo.commit('another note at the old path');
          repo.git('update-index', '--skip-worktree', files.old);
          rmSync(join(repo.root, files.old));
          await repo.sync();
          repo.git('update-index', '--no-skip-worktree', files.old);
          repo.move(files.holder, files.free);
          repo.git('rm', '-q', '--cached', files.old);
          repo.commit('that note is gone and the name is free');
          await repo.sync();
          await repo.sync();
          expect((await repo.pageOf(files.dest))?.id).toBe(old.id);
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);

        for (const when of ['', ' in a full sync', ' and the old one was off disk for a while']) test(`${what}, sync.holds=${mode}: a rename taken back is over, also when the checkout hides the new file${when}`, () => withRepo(what, async repo => {
          const { files, old } = await waiting(repo);
          repo.write(files.old, text(what, 'old'));
          repo.commit('the old file is back');
          repo.git('update-index', '--skip-worktree', files.dest);
          rmSync(join(repo.root, files.dest));
          if (when.startsWith(' and')) {
            rmSync(join(repo.root, files.old));
            await repo.sync();
            repo.git('checkout', '--', files.old);
          }
          await repo.sync({ full: when === ' in a full sync' });
          expect(await repo.holds()).toEqual(held(files.dest) as never);
          repo.git('update-index', '--no-skip-worktree', files.dest);
          repo.write(files.dest, text(what, 'unrelated'));
          repo.move(files.holder, files.free);
          repo.git('rm', '-q', files.old);
          repo.commit('the old file is deleted, another text at the new name, and that name is free');
          await repo.sync();
          await repo.sync();
          const [row] = await engine.executeRaw<{ source_path: string; gone: boolean }>('SELECT source_path, deleted_at IS NOT NULL AS gone FROM pages WHERE id = $1', [old.id]);
          expect(row).toEqual({ source_path: files.old, gone: true });
          expect(await repo.records(old.id)).toEqual(EVERY);
          expect(await repo.body(old.id)).not.toContain('unrelated');
          await repo.purge();
          await repo.sync();
          const page = (await repo.pageOf(files.dest))!;
          expect(await repo.body(page.id)).toContain('unrelated');
          expect(await repo.records(page.id)).toEqual(NONE);
          expect(await repo.holds()).toEqual([]);
        }), 240_000);
      }
    }
  });
}

afterAll(() => rmSync(home, { recursive: true, force: true }));
