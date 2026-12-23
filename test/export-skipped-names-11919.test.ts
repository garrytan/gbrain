/**
 * gbrain#11919: gbrain stores pages named like files that import and sync skip (`log`, `vendor/x`). Importing gbrain's own
 * export brings every one of them back, any other folder stays filtered with each skipped page file named, and sync names
 * a page whose skipped file was edited. PGLite always, Postgres when it is configured. Synthetic pages only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { runExport } from '../src/commands/export.ts';
import { ImportAbortError, runImport } from '../src/commands/import.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { EXPORT_SKIPPED_NAMES_FILE, serializeSkippedNames } from '../src/core/export-skipped-names.ts';
import { EXPORT_MARKER } from '../src/core/export-stage.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

/** Named in every printed command, so it acts on this source and brain also under another GBRAIN_SOURCE or GBRAIN_BRAIN_ID. */
const HERE = '--source default --brain host';
const note = (title: string, body = `Synthetic page ${title}.`) => `---\ntype: note\ntitle: ${title}\n---\n\n${body}\n`;
const SKIPPED = ['atoms/_merged/a', 'build/x', 'dist/x', 'index', 'log', 'node_modules/x', 'notes/deep/vendor/y', 'schema', 'vendor/x', 'venv/x'];
const PAGES = [...SKIPPED, 'notes/index', 'notes/plain'].sort();
const cleanups: Array<() => void> = [];
const tempDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-11919-')));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const write = (root: string, path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
const commit = (root: string) => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' });
  if (!existsSync(join(root, '.git'))) git('init', '-q');
  git('add', '-A'); git('commit', '-qm', 'pages');
};
const slugs = async (engine: BrainEngine) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug')).map(row => row.slug).sort();

for (const backend of testBackends()) {
  describe(`pages whose names import skips (${backend})`, () => {
    let source: BrainEngine, target: BrainEngine;
    const closers: Array<() => Promise<void>> = [];
    let home: string, err: string[], out: string[];
    let spies: Array<{ mockRestore(): void }>;
    const isolated = <T>(body: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, body);
    const importDir = (dir: string, ...flags: string[]) => isolated(() => runImport(target, [dir, '--no-embed', ...flags]));
    const exported = async (pages = PAGES) => {
      for (const slug of pages) await importFromContent(source, slug, note(slug), { noEmbed: true });
      const dir = join(tempDir(), 'out');
      await isolated(() => runExport(source, ['--dir', dir]));
      return dir;
    };

    beforeAll(async () => {
      for (const set of [(e: BrainEngine) => { source = e; }, (e: BrainEngine) => { target = e; }]) {
        if (backend === 'postgres') { const { engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!); set(engine); closers.push(close); continue; }
        const engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        set(engine);
        closers.push(() => engine.disconnect());
      }
    }, 120_000);
    afterAll(async () => { for (const close of closers) await close(); }, 60_000);
    beforeEach(async () => {
      home = tempDir();
      for (const engine of [source, target]) { await engine.executeRaw('DELETE FROM pages'); await engine.executeRaw("DELETE FROM config WHERE key LIKE 'sync.%'"); }
      err = []; out = [];
      spies = [spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); }), spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); }),
        spyOn(process.stdout, 'write').mockImplementation(((text: string | Uint8Array, ...rest: unknown[]) => { out.push(String(text)); (rest.find(a => typeof a === 'function') as (() => void) | undefined)?.(); return true; }) as never)];
    });
    afterEach(() => { for (const spy of spies) spy.mockRestore(); for (const cleanup of cleanups.splice(0)) cleanup(); });

    test('an export comes back whole, and importing it again changes nothing', async () => {
      const dir = await exported();
      expect(JSON.parse(readFileSync(join(dir, EXPORT_SKIPPED_NAMES_FILE), 'utf8')).pages.sort()).toEqual([...SKIPPED, 'notes/index'].map(slug => `${slug}.md`).sort());
      const first = await importDir(dir);
      expect(await slugs(target)).toEqual(PAGES);
      expect(first).toMatchObject({ imported: PAGES.length, errors: 0, failures: [] });
      expect((await target.getPage('vendor/x'))?.compiled_truth).toBe('Synthetic page vendor/x.');
      expect(err.join('\n')).not.toContain('Not imported because of their names');
      expect(await importDir(dir)).toMatchObject({ imported: 0, skipped: PAGES.length, errors: 0 });
    }, 60_000);

    test('an export without such pages holds no list', async () => {
      const dir = await exported(['notes/plain']);
      expect(existsSync(join(dir, EXPORT_SKIPPED_NAMES_FILE))).toBe(false);
      expect(await importDir(dir)).toMatchObject({ imported: 1, errors: 0 });
    });

    test('a folder of the user\'s own stays filtered, and each skipped page file is named with its command', async () => {
      const dir = tempDir();
      for (const path of ['README.md', 'notes/plain.md', 'vendor/x.md', '.hidden/x.md']) write(dir, path, path === 'README.md' ? '# Read me\n' : note(path));
      for (let i = 0; i < 6; i++) write(dir, `node_modules/pkg${i}/README.md`, '# Package\n');
      // A list alone, with no complete export around it, brings nothing in.
      write(dir, EXPORT_SKIPPED_NAMES_FILE, JSON.stringify({ pages: ['vendor/x.md'] }));
      expect(await importDir(dir)).toMatchObject({ imported: 1, errors: 0 });
      expect(await slugs(target)).toEqual(['notes/plain']);
      const text = err.join('\n');
      expect(text).toContain('Not imported because of their names: 8 page file(s)');
      expect(text).toContain(`gbrain put vendor/x --file ${dir}/vendor/x.md ${HERE}`);
      expect(text).toContain(`gbrain put readme --file ${dir}/README.md ${HERE}`);
      expect(text).toContain('(one of 6 in node_modules/)');
      expect(text).not.toContain('.hidden');
      await importDir(dir, '--json');
      expect(JSON.parse(out.at(-1)!).skipped_names).toMatchObject({ files: 8, paths: expect.arrayContaining(['README.md', 'vendor/x.md', 'node_modules/pkg0/README.md']) });
    }, 60_000);

    test('an export made before the list existed names what it leaves out', async () => {
      const dir = await exported(['log', 'notes/plain', 'vendor/x']);
      rmSync(join(dir, EXPORT_SKIPPED_NAMES_FILE));
      await importDir(dir);
      expect(await slugs(target)).toEqual(['notes/plain']);
      for (const slug of ['log', 'vendor/x']) expect(err.join('\n')).toContain(`gbrain put ${slug} --file ${dir}/${slug}.md ${HERE}`);
    });

    test('a listed page that is missing, linked elsewhere or behind a damaged list fails the run instead of vanishing', async () => {
      const dir = await exported(['dist/x', 'log', 'notes/plain', 'vendor/x']);
      rmSync(join(dir, 'log.md'));
      const outside = tempDir();
      renameSync(join(dir, 'vendor'), join(outside, 'vendor'));
      symlinkSync(join(outside, 'vendor'), join(dir, 'vendor'));
      const run = await importDir(dir, '--json');
      expect(run.failures.map(f => f.path).sort()).toEqual(['log.md', 'vendor/x.md']);
      expect(JSON.parse(out.at(-1)!)).toMatchObject({ status: 'partial', errors: 2 });
      expect(await slugs(target)).toEqual(['dist/x', 'notes/plain']);
      for (const list of ['{', '{"pages":["../x.md"]}', '{"pages":["/etc/x.md"]}', '{"pages":["notes/plain.md"]}', '{"pages":["vendor/.env"]}', 'null']) {
        write(dir, EXPORT_SKIPPED_NAMES_FILE, list);
        expect((await importDir(dir)).failures).toEqual([expect.objectContaining({ path: EXPORT_SKIPPED_NAMES_FILE })]);
      }
      writeFileSync(join(dir, EXPORT_MARKER), 'GBRAIN EXPORT INCOMPLETE\n');
      await expect(importDir(dir)).rejects.toThrow(ImportAbortError);
    }, 60_000);

    test('a classic sync names an edited page file it skips, and its command saves the edit', async () => {
      const root = tempDir();
      for (const slug of ['log', 'vendor/x', 'vendor/index', 'vendor/unchanged', 'notes/plain']) { write(root, `${slug}.md`, note(slug)); if (slug !== 'notes/plain') await importFromContent(target, slug, note(slug), { noEmbed: true }); }
      commit(root);
      const sync = (full = false) => isolated(() => performSync(target, { repoPath: root, noPull: true, noEmbed: true, noExtract: true, full }));
      expect((await sync()).skipped_page_edits).toBeUndefined();
      for (const slug of ['log', 'vendor/x', 'vendor/index', 'notes/plain', 'vendor/own-code']) write(root, `${slug}.md`, note(slug, 'Edited by hand.'));
      commit(root);
      const run = await sync();
      expect(run.skipped_page_edits).toEqual({ count: 3, files: ['log', 'vendor/index', 'vendor/x'].map(slug => ({ slug, path: `${slug}.md`, command: `gbrain put ${slug} --file ${root}/${slug}.md ${HERE}` })) });
      expect((await target.getPage('notes/plain'))?.compiled_truth).toBe('Edited by hand.');
      expect((await target.getPage('vendor/x'))?.compiled_truth).toBe('Synthetic page vendor/x.');
      expect(err.join('\n')).toContain(`gbrain put vendor/x --file ${root}/vendor/x.md ${HERE}`);
      expect((await sync(true)).skipped_page_edits?.count).toBe(3);
      await importFromContent(target, 'vendor/x', readFileSync(join(root, 'vendor/x.md'), 'utf8'), { noEmbed: true });
      expect((await sync(true)).skipped_page_edits?.files.map(file => file.slug)).toEqual(['log', 'vendor/index']);
    }, 60_000);
  });

  test(`a managed brain takes an export whole, stays quiet about its own files and names an edited one (${backend})`, () => managedBrain(async ({ engine, root, ctx }) => {
    const errors: string[] = [];
    const spy = spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.join(' ')); });
    try {
      const dir = tempDir();
      for (const slug of PAGES) write(dir, `${slug}.md`, note(slug));
      writeFileSync(join(dir, EXPORT_MARKER), 'GBRAIN EXPORT INCOMPLETE\nCOMPLETE\n');
      write(dir, EXPORT_SKIPPED_NAMES_FILE, serializeSkippedNames([...SKIPPED, 'notes/index'].map(slug => `${slug}.md`)));
      expect(await runImport(engine, [dir, '--no-embed'])).toMatchObject({ imported: PAGES.length, errors: 0, failures: [] });
      await settleManagedGitEffects(engine);
      expect(await slugs(engine)).toEqual(PAGES);
      const sync = (full = false) => performSync(engine, { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, full });
      expect((await sync()).skipped_page_edits).toBeUndefined();
      expect((await sync(true)).skipped_page_edits).toBeUndefined();
      expect(await slugs(engine)).toEqual(PAGES);
      write(root, 'vendor/x.md', note('vendor/x', 'Edited by hand.'));
      commit(root);
      const run = await sync();
      expect(run.skipped_page_edits?.files.map(file => file.slug)).toEqual(['vendor/x']);
      expect(run.skipped_page_edits?.files[0]?.command).toBe('gbrain repair file-drift --source default --slug vendor/x --prefer file --brain host');
      const repair = async (expectHash?: string) => withVerifiedLocalRegistration(engine, await registerLocalWriter(engine, 'cli'), async () =>
        (await repairRunner(engine, { apply: expectHash !== undefined, logger: ctx.logger })).run('file-drift', await resolveRepairScope(engine, 'default'),
          { explicit: true, sourceFlag: 'default', slugs: ['vendor/x'], prefer: 'file', ...(expectHash ? { expect: expectHash } : {}) } as never)) as Promise<{ preview_hash?: string }>;
      await repair((await repair()).preview_hash);
      await settleManagedGitEffects(engine);
      expect((await engine.getPage('vendor/x', { sourceId: 'default' }))!.compiled_truth).toBe('Edited by hand.');
      expect((await sync(true)).skipped_page_edits).toBeUndefined();

      // The source's folder is itself an export: its listed pages are named, and the named command brings each one in.
      write(root, EXPORT_MARKER, 'GBRAIN EXPORT INCOMPLETE\nCOMPLETE\n');
      write(root, EXPORT_SKIPPED_NAMES_FILE, serializeSkippedNames(['vendor/new.md', 'vendor/x.md']));
      write(root, 'vendor/new.md', note('vendor/new'));
      commit(root);
      const file = join(root, 'vendor/new.md');
      expect((await sync(true)).skipped_page_edits?.files).toEqual([{ slug: 'vendor/new', path: 'vendor/new.md', not_in_brain: true, command: `gbrain import ${file} ${HERE}` }]);
      expect(await runImport(engine, [file, '--no-embed'])).toMatchObject({ imported: 1, errors: 0 });
      expect(await slugs(engine)).toEqual([...PAGES, 'vendor/new'].sort());
      expect((await sync(true)).skipped_page_edits).toBeUndefined();
    } finally { spy.mockRestore(); for (const cleanup of cleanups.splice(0)) cleanup(); }
  }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup: ({ root }) => { write(root, '.gitignore', 'x-ignored\n'); commit(root); } }), 180_000);
}
