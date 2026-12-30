/**
 * #12522: `slugifyCodePath` flattens a path into one segment, so `src/jobs-watch.ts` and `src/jobs/watch.ts` are both
 * `src-jobs-watch-ts`. The file that holds the page keeps it, as for Markdown (#5668): importing, editing or deleting the
 * other file never changes or removes it, and the skip names both paths.
 *
 * Classic and managed sources on PGLite, and on Postgres too when DATABASE_URL is set. No embeddings.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SyncOpts } from '../src/commands/sync.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { withProbeRepo } from './pathological/s-blockers-fixture.ts';

const SLUG = 'src-jobs-watch-ts';
const FLAT = 'src/jobs-watch.ts';
const NESTED = 'src/jobs/watch.ts';
const home = mkdtempSync(join(tmpdir(), 'gbrain-code-collision-'));

for (const kind of ['pglite', ...(process.env.DATABASE_URL ? ['postgres'] : [])]) {
  describe(`${kind}: code files whose paths flatten to one slug`, () => {
    let engine: BrainEngine, close: () => Promise<void>, id: string, root: string;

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

    const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=writer@example.invalid', ...args], { stdio: 'pipe' });
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    const commit = (message: string) => { git('add', '-A'); git('commit', '-qm', message); };
    const importOne = (path: string) => withEnv({ GBRAIN_HOME: home }, () => importFromFile(engine, join(root, path), path, { noEmbed: true, sourceId: id }));
    const sync = (extra: Partial<SyncOpts> = {}) => withEnv({ GBRAIN_HOME: home }, () =>
      performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, strategy: 'code', concurrency: 1, ...extra }));
    const pages = () => engine.executeRaw<{ id: number; slug: string; source_path: string; body: string }>(
      `SELECT id::int AS id, slug, source_path, compiled_truth AS body FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug`, [id]);

    const purge = () => maintenanceTransaction(engine, async tx => { await tx.purgeDeletedPages(0); });

    beforeEach(async () => {
      id = `code-${randomUUID().slice(0, 8)}`;
      root = join(home, id);
      mkdirSync(root, { recursive: true });
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
      git('init', '-q');
    });

    test('the second file is skipped with a warning naming both paths; the first still updates its page', async () => {
      write(FLAT, 'export const flat = 1;\n');
      write(NESTED, 'export const nested = 2;\n');
      expect((await importOne(FLAT)).status).toBe('imported');
      const [owner] = await pages();

      const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
      let second: Awaited<ReturnType<typeof importOne>>, warned: string;
      try {
        second = await importOne(NESTED);
        warned = stderr.mock.calls.map(call => String(call[0])).join('');
      } finally { stderr.mockRestore(); }
      expect(second).toEqual({ slug: SLUG, status: 'skipped', chunks: 0, skip_reason: 'slug_collision' });
      expect(warned).toContain(`${NESTED} and ${FLAT} both map to ${SLUG}`);
      expect(await pages()).toEqual([owner!]);

      write(FLAT, 'export const flat = 10;\n');
      expect((await importOne(FLAT)).status).toBe('imported');
      expect(await pages()).toEqual([{ ...owner!, body: 'export const flat = 10;\n' }]);
    }, 120_000);

    test('a classic sync keeps the page through an edit to the other file and its deletion', async () => {
      write(FLAT, 'export const flat = 1;\n');
      write(NESTED, 'export const nested = 2;\n');
      commit('two files');
      await sync();
      const [owner] = await pages();
      const other = owner!.source_path === FLAT ? NESTED : FLAT;

      write(other, 'export const edited = 3;\n');
      commit('edit the other file');
      await sync();
      expect(await pages()).toEqual([owner!]);

      rmSync(join(root, other));
      commit('delete the other file');
      await sync();
      expect(await pages()).toEqual([owner!]);
      await sync({ full: true });
      expect(await pages()).toEqual([owner!]);
    }, 120_000);

    test('a file takes the slug once the file that held it is gone', async () => {
      write(FLAT, 'export const moved = 1;\n');
      commit('first path');
      await sync();
      const [before] = await pages();
      mkdirSync(join(root, 'src/jobs'), { recursive: true });
      git('mv', FLAT, NESTED);
      commit('move to a path with the same slug');
      await sync();
      expect(await pages()).toEqual([{ ...before!, source_path: NESTED }]);
    }, 120_000);

    test('a file that a sparse checkout keeps off disk still holds its page', async () => {
      write(FLAT, 'export const flat = 1;\n');
      commit('one page');
      await sync();
      const held = await pages();
      git('update-index', '--skip-worktree', FLAT);
      rmSync(join(root, FLAT));

      write(NESTED, 'export const nested = 2;\n');
      commit('a second file maps to the slug');
      await sync();
      expect(await pages()).toEqual(held);
    }, 120_000);

    test.skipIf(process.platform === 'win32')('a literal backslash in either file name does not hide the collision', async () => {
      const literal = 'src/jobs\\watch.ts';
      write(FLAT, 'export const flat = 1;\n');
      commit('one page');
      await sync();
      const held = await pages();
      write(literal, 'export const literal = 2;\n');
      commit('a backslash name maps to the slug');
      await sync();
      expect(await pages()).toEqual(held);

      rmSync(join(root, FLAT));
      write(literal, 'export const literal = 22;\n');
      commit('the backslash name waits for the deleted page, then takes the name');
      await sync();
      expect(await pages()).toEqual([]);
      await purge();
      await sync();
      const taken = await pages();
      expect(taken).toEqual([expect.objectContaining({ slug: SLUG, source_path: literal, body: 'export const literal = 22;\n' })]);
      write(FLAT, 'export const flat = 3;\n');
      commit('the first file comes back');
      await sync();
      expect(await pages()).toEqual(taken);
    }, 120_000);

    test.skipIf(process.platform === 'win32')('deleting or renaming a skipped file whose name is the holder spelled with a backslash leaves the holder alone', async () => {
      const literal = 'src/jobs\\watch.ts';
      write(NESTED, 'export const nested = 1;\n');
      commit('one page');
      await sync();
      const held = await pages();
      write(literal, 'export const literal = 2;\n');
      commit('a badly unzipped copy');
      await sync();
      expect(await pages()).toEqual(held);

      git('mv', literal, 'src/copy.ts');
      commit('rename the copy');
      await sync();
      expect(await pages()).toEqual([expect.objectContaining({ slug: 'src-copy-ts', source_path: 'src/copy.ts' }), ...held]);

      write(literal, 'export const literal = 3;\n');
      commit('the copy again');
      await sync();
      rmSync(join(root, literal));
      commit('delete the copy');
      await sync();
      expect((await pages()).filter(page => page.slug === SLUG)).toEqual(held);

      git('update-index', '--skip-worktree', NESTED);
      rmSync(join(root, NESTED));
      write(literal, 'export const literal = 3;\n');
      commit('the copy beside a holder that a sparse checkout keeps off disk');
      await sync();
      git('mv', literal, 'src/second-copy.ts');
      commit('rename the copy');
      await sync();
      write(literal, 'export const literal = 3;\n');
      commit('the copy again');
      await sync();
      rmSync(join(root, literal));
      commit('delete the copy');
      await sync();
      expect((await pages()).filter(page => page.slug === SLUG)).toEqual(held);
      git('update-index', '--no-skip-worktree', NESTED);

      write(NESTED, 'export const nested = 1;\n');
      write(literal, 'export const literal = 3;\n');
      commit('both files on disk');
      await sync();
      git('mv', NESTED, 'src/jobs/moved.ts');
      rmSync(join(root, literal));
      commit('rename the holder and delete the copy in one commit');
      await sync();
      expect((await pages()).find(page => page.id === held[0]!.id)).toMatchObject({ slug: 'src-jobs-moved-ts', source_path: 'src/jobs/moved.ts' });
      git('mv', 'src/jobs/moved.ts', NESTED);
      commit('rename it back');
      await sync();

      rmSync(join(root, NESTED));
      write(literal, 'export const literal = 4;\n');
      commit('the copy waits for the deleted page, then takes the name');
      await sync();
      await purge();
      await sync();
      const taken = (await pages()).filter(page => page.slug === SLUG);
      expect(taken).toEqual([expect.objectContaining({ source_path: literal, body: 'export const literal = 4;\n' })]);
      write(NESTED, 'export const nested = 5;\n');
      commit('the other file is now the skipped one');
      await sync();
      rmSync(join(root, NESTED));
      commit('delete the skipped file');
      await sync();
      expect((await pages()).filter(page => page.slug === SLUG)).toEqual(taken);
    }, 120_000);

    test('a rename onto a held slug merges nothing into the page that holds it and keeps the renamed page', async () => {
      write(FLAT, 'export const flat = 1;\n');
      write('src/old.ts', 'export const old = 5;\n');
      commit('two pages');
      await sync();
      const before = await pages();
      const old = before.find(page => page.source_path === 'src/old.ts')!;
      await engine.executeRaw("INSERT INTO timeline_entries (page_id, date, summary) VALUES ($1, '2026-01-02', 'example entry')", [old.id]);

      mkdirSync(join(root, 'src/jobs'), { recursive: true });
      git('mv', 'src/old.ts', NESTED);
      commit('move onto the held slug');
      await sync();
      expect(await pages()).toEqual(before);
      expect(await engine.executeRaw('SELECT page_id::int AS page_id FROM timeline_entries WHERE page_id = ANY($1::int[])', [before.map(page => page.id)]))
        .toEqual([{ page_id: old.id }]);
    }, 120_000);

    for (const [what, holder, other, moved, movedSlug, strategy] of [
      ['code', FLAT, NESTED, 'src/poll.ts', 'src-poll-ts', 'code'],
      ['notes', 'notes/Project-Plan.md', 'notes/Project Plan.md', 'notes/roadmap.md', 'notes/roadmap', 'markdown'],
    ] as const) {
      test(`${what}: the skipped file gets the page once the file that held it is deleted or renamed`, async () => {
        const text = (name: string) => what === 'code' ? `export const ${name} = 1;\n` : `# ${name}\n`;
        const run = (extra: Partial<SyncOpts> = {}) => sync({ strategy, ...extra });
        write(holder, text('first'));
        commit('the first path');
        await run();
        const [held] = await pages();
        write(other, text('second'));
        commit('a second path with the same slug');
        await run();
        expect(await pages()).toEqual([held!]);

        git('mv', holder, moved);
        commit('rename the holder');
        expect(await run({ dryRun: true })).toMatchObject({ status: 'dry_run', added: 1, renamed: 1 });
        expect(await run()).toMatchObject({ added: 1, renamed: 1 });
        const renamed = await pages();
        expect(renamed.map(page => [page.slug, page.source_path])).toEqual([[held!.slug, other], [movedSlug, moved]].sort());
        expect(renamed.find(page => page.slug === movedSlug)!.id).toBe(held!.id);

        git('mv', moved, holder);
        commit('rename it back, now onto a page name another file has: it waits');
        await run();
        const taken = (await pages()).filter(page => page.slug === held!.slug);
        expect(taken.map(page => page.source_path)).toEqual([other]);
        rmSync(join(root, other));
        commit('delete the file that holds the page');
        expect(await run({ dryRun: true })).toMatchObject({ status: 'dry_run', renamed: 1, deleted: 1 });
        expect(await run()).toMatchObject({ renamed: 1, deleted: 1 });
        expect(await pages()).toEqual([expect.objectContaining({ id: held!.id, slug: held!.slug, source_path: holder })]);
        expect((await run()).status).toBe('up_to_date');

        write(other, text('third'));
        commit('the other file again, skipped');
        await run();
        rmSync(join(root, other));
        commit('delete the skipped file');
        expect(await run()).toMatchObject({ added: 0, deleted: 1 });
        expect((await pages()).find(page => page.slug === held!.slug)).toMatchObject({ id: held!.id, source_path: holder });
      }, 180_000);
    }

    test('a managed source settles the pair the same way, and its dry run previews it instead of refusing', () => withEnv({ GBRAIN_HOME: home }, async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await withProbeRepo(engine, 'managed', home, async repo => {
        root = repo.root; id = repo.sourceId;
        // The configured strategy makes each pass advance last_commit, so the later ones read the Git delta.
        await engine.executeRaw(`UPDATE sources SET config = config || '{"strategy":"code"}'::jsonb WHERE id=$1`, [id]);
        const managed = (dryRun = false) => performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true, strategy: 'code', ...(dryRun ? { dryRun } : {}) });
        const collision = [{ slug: SLUG, kept: FLAT, skipped: [NESTED] }];
        try {
          write(FLAT, 'export const flat = 1;\n');
          write(NESTED, 'export const nested = 2;\n');
          commit('two files');
          expect(await managed(true)).toMatchObject({ status: 'dry_run', added: 1, slugCollisions: collision });
          expect(await managed()).toMatchObject({ added: 1, slugCollisions: collision });
          const held = await pages();
          expect(held.map(page => page.source_path)).toEqual([FLAT]);

          write(NESTED, 'export const nested = 22;\n');
          commit('edit the other file');
          expect(await managed(true)).toMatchObject({ status: 'dry_run', added: 0, modified: 0, slugCollisions: collision });
          expect(await managed()).toMatchObject({ added: 0, modified: 0, slugCollisions: collision });
          expect(await pages()).toEqual(held);

          git('mv', NESTED, 'src/jobs-poll.ts');
          commit('rename the skipped file, as the warning says');
          expect(await managed(true)).toMatchObject({ status: 'dry_run', added: 1, renamed: 0, deleted: 0 });
          expect(await managed()).toMatchObject({ added: 1, renamed: 0, deleted: 0 });
          expect(await pages()).toEqual([expect.objectContaining({ source_path: 'src/jobs-poll.ts' }), held[0]!]);
          write(NESTED, 'export const nested = 22;\n');
          commit('a second file maps to the slug again');
          await managed();

          rmSync(join(root, FLAT));
          commit('delete the file that holds the page');
          expect(await managed(true)).toMatchObject({ status: 'dry_run' });
          await managed();
          expect((await pages()).find(page => page.slug === SLUG)).toEqual({ ...held[0]!, source_path: NESTED, body: 'export const nested = 22;\n' });
        } finally {
          await disposePersistenceConsumer(engine);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        }
      }, { seed: false });
    }), 180_000);
  });
}

afterAll(() => rmSync(home, { recursive: true, force: true }));
