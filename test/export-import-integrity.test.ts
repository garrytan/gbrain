/**
 * `gbrain export` -> `gbrain import` integrity (#12504, #12813, #12572).
 *
 * 1. Protects:
 *    - an export whose `.gbrain-export-status` is not complete is refused before a page is read (#12504);
 *    - a path the import walk cannot read is a failed path of the run: `partial`, counted, listed, and neither
 *      `sync.last_commit` nor a plain source's `last_sync_at` moves past it (#12813);
 *    - a code page exported as Markdown imports back as that code page, on a brain without managed persistence and on
 *      a managed one, and later syncs keep it one (#12572).
 * 2. Fails when: the import reports success over pages it never saw, or a restored brain loses its code structure.
 * 3. PGLite always; Postgres through test/e2e/export-import-integrity-postgres.test.ts. Synthetic pages only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importCodeFile } from '../src/core/import-file.ts';
import { collectSyncableFiles, ImportAbortError, runImport } from '../src/commands/import.ts';
import { runExport } from '../src/commands/export.ts';
import { performSync } from '../src/commands/sync.ts';
import { findCodeDef } from '../src/commands/code-def.ts';
import { runReindexCode } from '../src/commands/reindex-code.ts';
import { parseMarkdown, serializeMarkdown } from '../src/core/markdown.ts';
import { screenSyncImport } from '../src/core/persistence/sync-prepare.ts';
import { contentHash } from '../src/core/utils.ts';
import { permsEnforced } from './helpers/fs-perms.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const PLANNER = `import math


def area_of_widget(radius):
    return math.pi * radius ** 2


class WidgetPlanner:
    def plan(self, count):
        return [area_of_widget(r) for r in range(count)]
`;
// Holds a dated "## Timeline" section, so export ends the page with the empty timeline sentinel.
const RELEASE = `NOTES = """Release notes for the widget-co example.

## Timeline
- **2024-01-01** | Ops - first widget release

## Owners
- alice-example
"""


def release_widget(version):
    return f"widget {version}"
`;
// Holds gbrain's own markers as text: a timeline separator and an unterminated facts fence.
const MARKERS = `export const SEPARATOR = \`

<!-- timeline -->

\`;
export const FACTS = '<!-- gbrain:facts:begin -->';

export function renderWidget(name: string): string {
  return SEPARATOR + name;
}
`;
const CODE = [
  { file: 'src/planner.py', slug: 'src-planner-py', lang: 'python', text: PLANNER, symbol: 'area_of_widget' },
  { file: 'tools/release.py', slug: 'tools-release-py', lang: 'python', text: RELEASE, symbol: 'release_widget' },
  { file: 'src/markers.ts', slug: 'src-markers-ts', lang: 'typescript', text: MARKERS, symbol: 'renderWidget' },
];

const permTest = permsEnforced() ? test : test.skip;
const cleanups: Array<() => void> = [];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-export-import-${prefix}-`)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root: string, rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

const note = (title: string) => `---\ntype: note\ntitle: ${title}\n---\n\nSynthetic page ${title}.\n`;

/** Runs `body` with `path` at `mode`, then restores it whatever happened. */
async function withMode<T>(path: string, mode: number, body: () => Promise<T>): Promise<T> {
  chmodSync(path, mode);
  try { return await body(); } finally { chmodSync(path, 0o755); }
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' }).trim();
}

function commitAll(root: string): string {
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'synthetic');
  return git(root, 'rev-parse', 'HEAD');
}

for (const backend of testBackends()) {
  describe(`export/import integrity (${backend})`, () => {
    let source: BrainEngine;
    let target: BrainEngine;
    let closeSource: () => Promise<void>;
    let closeTarget: () => Promise<void>;
    let home: string;
    let err: string[];
    let out: string[];
    let spies: Array<{ mockRestore(): void }>;

    const isolated = <T>(body: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, body);
    const importDir = (dir: string, ...flags: string[]) => isolated(() => runImport(target, [dir, '--no-embed', ...flags]));
    const slugs = async (engine: BrainEngine) =>
      (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug')).map(row => row.slug);
    const jsonReport = () => JSON.parse(out.at(-1)!);

    beforeAll(async () => {
      const open = async (): Promise<{ engine: BrainEngine; close: () => Promise<void> }> => {
        if (backend === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
        const engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        return { engine, close: () => engine.disconnect() };
      };
      ({ engine: source, close: closeSource } = await open());
      ({ engine: target, close: closeTarget } = await open());
    }, 120_000);

    beforeEach(async () => {
      home = tempDir('home');
      for (const engine of [source, target]) {
        await engine.executeRaw('DELETE FROM pages');
        await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
        await engine.executeRaw("DELETE FROM config WHERE key LIKE 'sync.%' OR key LIKE 'content_sanity.%'");
        await engine.executeRaw('DELETE FROM page_purges');
      }
      err = [];
      out = [];
      spies = [
        spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.join(' ')); }),
        spyOn(console, 'warn').mockImplementation(() => {}),
        spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); }),
      ];
    });

    afterEach(() => {
      for (const spy of spies) spy.mockRestore();
      for (const cleanup of cleanups.splice(0)) cleanup();
    });

    afterAll(async () => {
      await closeSource();
      await closeTarget();
    });

    describe('#12504 incomplete export', () => {
      async function exported(): Promise<string> {
        for (const slug of ['companies/widget-co', 'people/alice-example', 'people/bob-example']) {
          await source.putPage(slug, { type: 'note', title: slug, compiled_truth: `Synthetic page ${slug}.`, timeline: '' });
        }
        const dir = tempDir('snapshot');
        await isolated(() => runExport(source, ['--dir', dir]));
        return dir;
      }

      test('an export that died before its COMPLETE line is refused and imports nothing', async () => {
        const dir = await exported();
        // What a publication that failed after its first file leaves behind.
        rmSync(join(dir, 'people'), { recursive: true });
        for (const status of ['GBRAIN EXPORT INCOMPLETE\n', '', 'COMPLETE\n', 'GBRAIN EXPORT INCOMPLETE\nCOMPL', 'GBRAIN EXPORT INCOMPLETE\nCOMPLETE\ntrailing\n']) {
          writeFileSync(join(dir, '.gbrain-export-status'), status);
          err = [];
          const refusal = await importDir(dir).then(() => null, error => error);
          expect({ status, refused: refusal instanceof ImportAbortError, exitCode: refusal?.exitCode }).toEqual({ status, refused: true, exitCode: 1 });
          expect(err.join('\n')).toContain('incomplete gbrain export');
          expect(err.join('\n')).toContain('Fix:');
          expect(await slugs(target)).toEqual([]);
        }
      }, 60_000);

      test('a plain-directory source sync refuses it too, and is not stamped synced', async () => {
        const dir = await exported();
        writeFileSync(join(dir, '.gbrain-export-status'), 'GBRAIN EXPORT INCOMPLETE\n');
        await target.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('vault','vault',$1,'{}')", [dir]);
        for (const dryRun of [true, false]) {
          await expect(isolated(() => performSync(target, { sourceId: 'vault', noEmbed: true, noPull: true, dryRun }))).rejects.toThrow('incomplete gbrain export');
        }
        expect(await slugs(target)).toEqual([]);
        expect((await target.getSource('vault'))?.last_sync_at ?? null).toBeNull();
      }, 60_000);

      test('a complete export, a folder without the status file and one file of a partial export still import', async () => {
        const dir = await exported();
        expect(readFileSync(join(dir, '.gbrain-export-status'), 'utf8')).toBe('GBRAIN EXPORT INCOMPLETE\nCOMPLETE\n');
        expect((await importDir(dir)).imported).toBe(3);
        writeFileSync(join(dir, '.gbrain-export-status'), 'GBRAIN EXPORT INCOMPLETE\r\nCOMPLETE\r\n');
        expect((await importDir(dir)).errors).toBe(0);
        writeFileSync(join(dir, '.gbrain-export-status'), 'GBRAIN EXPORT INCOMPLETE\n');
        expect((await importDir(join(dir, 'companies', 'widget-co.md'))).errors).toBe(0);
        const plain = tempDir('plain');
        write(plain, 'notes/a.md', note('A'));
        expect((await importDir(plain)).imported).toBe(1);
      }, 60_000);

      permTest('a status file that cannot be read is refused, since the import cannot tell', async () => {
        const dir = await exported();
        chmodSync(join(dir, '.gbrain-export-status'), 0o000);
        await expect(importDir(dir)).rejects.toThrow('could not be read');
        expect(await slugs(target)).toEqual([]);
      }, 60_000);

      permTest('a status file the folder lists but does not let the import look up is refused', async () => {
        const dir = await exported();
        writeFileSync(join(dir, '.gbrain-export-status'), 'GBRAIN EXPORT INCOMPLETE\n');
        await withMode(dir, 0o444, async () => { await expect(importDir(dir)).rejects.toThrow('could not be read (EACCES)'); });
        expect(await slugs(target)).toEqual([]);
      }, 60_000);
    });

    describe('#12813 unreadable paths', () => {
      permTest('a code-only walk does not fail on Markdown it would never import', async () => {
        const dir = tempDir('code-only');
        write(dir, 'src/index.md', note('Docs'));
        write(dir, 'src/planner.py', PLANNER);
        const unreadable: string[] = [];
        const files = await withMode(join(dir, 'src/index.md'), 0o000, async () => collectSyncableFiles(dir, { strategy: 'code', onUnreadable: entry => unreadable.push(entry.path) }));
        expect({ files, unreadable }).toEqual({ files: [join(dir, 'src/planner.py')], unreadable: [] });
      });

      permTest('an unreadable folder or one that lists but cannot be searched is a failed path of the run', async () => {
        for (const [mode, path] of [[0o000, 'private'], [0o644, 'private/b.md']] as const) {
          await target.executeRaw('DELETE FROM pages');
          const dir = tempDir('vault');
          write(dir, 'notes/a.md', note('A'));
          write(dir, 'private/b.md', note('B'));
          out = [];
          err = [];
          const result = await withMode(join(dir, 'private'), mode, () => importDir(dir, '--json'));
          expect({ mode, errors: result.errors, failures: result.failures }).toEqual({ mode, errors: 1, failures: [{ path, error: expect.stringContaining('EACCES') }] });
          expect(jsonReport()).toMatchObject({ status: 'partial', errors: 1, failures: [{ path }], unchanged: 0 });
          expect(err.join('\n')).toContain(`Warning: skipped ${path}: `);
          expect(await slugs(target)).toEqual(['notes/a']);
        }
      }, 60_000);

      permTest('a managed brain counts an unreadable folder and an unreadable import root', async () => {
        const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;
        await managedBrain(async ({ engine }) => {
          const dir = tempDir('managed');
          write(dir, 'notes/a.md', note('A'));
          write(dir, 'private/b.md', note('B'));
          write(dir, 'skills/widget/notes.md', note('S'));
          const run = () => runImport(engine, [dir, '--no-embed']);
          expect(await withMode(join(dir, 'private'), 0o000, () => withMode(join(dir, 'skills'), 0o000, run)))
            .toMatchObject({ imported: 1, errors: 1, failures: [{ path: 'private' }] });
          expect(await withMode(dir, 0o000, run)).toMatchObject({ imported: 0, errors: 1, failures: [{ path: '.' }] });
          expect(await run()).toMatchObject({ imported: 1, errors: 0, failures: [] });
          expect(await slugs(engine)).toEqual(['notes/a', 'private/b']);
        }, databaseUrl ? { databaseUrl } : {});
      }, 60_000);

      permTest('an unreadable nested metafile page is a failed path', async () => {
        const dir = tempDir('metafile');
        write(dir, 'notes/a.md', note('A'));
        write(dir, 'companies/index.md', note('Companies'));
        const result = await withMode(join(dir, 'companies/index.md'), 0o000, () => importDir(dir));
        expect(result.failures).toEqual([{ path: 'companies/index.md', error: expect.stringContaining('EACCES') }]);
      }, 60_000);

      permTest('--convert-documents reports each unreadable folder once', async () => {
        const dir = tempDir('documents');
        write(dir, 'notes/a.md', note('A'));
        write(dir, 'private/b.csv', 'name,count\nwidget,1\n');
        const result = await withMode(join(dir, 'private'), 0o000, () => importDir(dir, '--convert-documents'));
        expect(result.failures.map(failure => failure.path)).toEqual(['private']);
      }, 60_000);

      permTest('a folder the walk prunes, or an excluded one, is not a failure', async () => {
        const dir = tempDir('pruned');
        write(dir, 'notes/a.md', note('A'));
        write(dir, 'node_modules/pkg/readme-page.md', note('P'));
        write(dir, '.hidden/h.md', note('H'));
        write(dir, 'drafts/d.md', note('D'));
        commitAll(dir);
        const result = await withMode(join(dir, 'node_modules'), 0o000, () => withMode(join(dir, '.hidden'), 0o000, () => withMode(join(dir, 'drafts'), 0o000,
          () => isolated(() => runImport(target, [dir, '--no-embed'], { exclude: ['drafts/**'] })))));
        expect(result).toMatchObject({ imported: 1, errors: 0, failures: [] });
      }, 60_000);

      permTest('a Git import keeps sync.last_commit behind files it never read, and the next sync imports them', async () => {
        const dir = tempDir('checkout');
        write(dir, 'eta.md', note('Eta'));
        write(dir, 'team/theta.md', note('Theta'));
        const head = commitAll(dir);
        await target.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
        const blocked = await withMode(join(dir, 'team'), 0o000, () => importDir(dir));
        expect(blocked.errors).toBeGreaterThan(0);
        expect(blocked.failures.every(failure => failure.path.startsWith('team'))).toBe(true);
        expect(await target.getConfig('sync.last_commit')).toBeNull();
        expect(await slugs(target)).toEqual(['eta']);
        const synced = await isolated(() => performSync(target, { repoPath: dir, noEmbed: true, noPull: true }));
        expect(synced.status).toBe('first_sync');
        expect(await slugs(target)).toEqual(['eta', 'team/theta']);
        expect(await target.getConfig('sync.last_commit')).toBe(head);
        const { loadSyncFailures } = await import('../src/core/sync.ts');
        expect(await isolated(async () => loadSyncFailures().filter(row => row.state === 'open'))).toEqual([]);
      }, 60_000);

      permTest('a plain-directory source is blocked, not stamped synced, and its dry run says so', async () => {
        const dir = tempDir('plain-source');
        write(dir, 'notes/a.md', note('A'));
        write(dir, 'private/b.md', note('B'));
        await target.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('vault','vault',$1,'{}')", [dir]);
        const sync = (dryRun: boolean) => isolated(() => performSync(target, { sourceId: 'vault', noEmbed: true, noPull: true, dryRun }));
        await withMode(join(dir, 'private'), 0o000, async () => {
          expect(await sync(true)).toMatchObject({ status: 'blocked_by_failures', failedFiles: 1 });
          expect(await sync(false)).toMatchObject({ status: 'blocked_by_failures', failedFiles: 1 });
        });
        expect((await target.getSource('vault'))?.last_sync_at ?? null).toBeNull();
        expect(await sync(false)).toMatchObject({ status: 'synced', added: 1 });
        expect((await target.getSource('vault'))?.last_sync_at ?? null).not.toBeNull();
      }, 60_000);
    });

    describe('#12572 exported code pages', () => {
      async function exportedCode(): Promise<string> {
        for (const page of CODE) expect((await importCodeFile(source, page.file, page.text, { noEmbed: true })).status).toBe('imported');
        const dir = tempDir('code');
        await isolated(() => runExport(source, ['--dir', dir]));
        return dir;
      }
      async function structure(engine: BrainEngine, slug: string) {
        const [page] = await engine.executeRaw<{ id: number; page_kind: string; compiled_truth: string; timeline: string; source_path: string }>(
          'SELECT id, page_kind, compiled_truth, timeline, source_path FROM pages WHERE slug=$1 AND deleted_at IS NULL', [slug]);
        const chunks = await engine.executeRaw<{ language: string | null; symbol_name: string | null; symbol_type: string | null; start_line: number | null }>(
          'SELECT language, symbol_name, symbol_type, start_line FROM content_chunks WHERE page_id=$1 ORDER BY chunk_index', [page!.id]);
        const edges = await engine.executeRaw<{ from: string; to: string }>(
          `SELECT e.from_symbol_qualified AS "from", e.to_symbol_qualified AS "to" FROM code_edges_symbol e
             JOIN content_chunks c ON c.id=e.from_chunk_id WHERE c.page_id=$1 ORDER BY 1,2`, [page!.id]);
        return { page_kind: page!.page_kind, text: page!.compiled_truth, timeline: page!.timeline, source_path: page!.source_path, chunks, edges };
      }
      async function expectRestored(engine: BrainEngine): Promise<void> {
        for (const page of CODE) {
          const restored = await structure(engine, page.slug);
          expect(restored).toEqual({ ...await structure(source, page.slug), text: page.text, page_kind: 'code', timeline: '', source_path: `${page.slug}.md` });
          expect(restored.chunks.some(chunk => chunk.symbol_name !== null)).toBe(true);
          expect((await findCodeDef(engine, page.symbol)).map(hit => [hit.slug, hit.file, hit.language])).toEqual([[page.slug, page.file, page.lang]]);
        }
      }

      test('round-trips code pages with their code, symbols, call edges and reindex-code tracking', async () => {
        const dir = await exportedCode();
        expect(await importDir(dir)).toMatchObject({ imported: CODE.length, errors: 0 });
        await expectRestored(target);
        expect((await structure(target, 'src-planner-py')).edges.length).toBeGreaterThan(0);
        expect(await isolated(() => runReindexCode(target, { force: true, noEmbed: true, yes: true }))).toMatchObject({ codePages: CODE.length, failed: 0 });
        expect(await importDir(dir, '--fresh')).toMatchObject({ imported: 0, errors: 0 });
      }, 60_000);

      test('importing again repairs a page an earlier import stored as Markdown', async () => {
        const dir = await exportedCode();
        const { importFromContent } = await import('../src/core/import-file.ts');
        const page = CODE[0]!;
        await importFromContent(target, page.slug, readFileSync(join(dir, `${page.slug}.md`), 'utf8'), { sourcePath: `${page.slug}.md`, noEmbed: true });
        expect((await structure(target, page.slug)).page_kind).toBe('markdown');
        expect((await importDir(dir)).errors).toBe(0);
        await expectRestored(target);
      }, 60_000);

      test('keeps the frontmatter and tags added to a code page', async () => {
        const page = CODE[0]!;
        await importCodeFile(source, page.file, page.text, { noEmbed: true });
        await source.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private","owner":"alice-example"}'::jsonb WHERE slug=$1`, [page.slug]);
        await source.addTag(page.slug, 'reviewed');
        const dir = tempDir('annotated');
        await isolated(() => runExport(source, ['--dir', dir]));
        expect((await importDir(dir)).errors).toBe(0);
        const [row] = await target.executeRaw<{ page_kind: string; compiled_truth: string; frontmatter: Record<string, unknown> }>('SELECT page_kind, compiled_truth, frontmatter FROM pages WHERE slug=$1', [page.slug]);
        expect(row).toMatchObject({ page_kind: 'code', compiled_truth: page.text, frontmatter: { visibility: 'private', owner: 'alice-example', file: page.file, language: page.lang } });
        expect((await target.getTags(page.slug)).sort()).toEqual(['code', 'python', 'reviewed']);
      }, 60_000);

      test('an exported code page whose privacy label is misspelled is held, not imported readable', async () => {
        const page = CODE[0]!;
        const dir = await exportedCode();
        const path = join(dir, `${page.slug}.md`);
        const content = readFileSync(path, 'utf8').replace('type: code\n', 'type: code\nVisibility: private\n');
        writeFileSync(path, content);
        const result = await importDir(dir);
        expect(result).toMatchObject({ imported: CODE.length - 1, errors: 1 });
        expect(await target.getPage(page.slug)).toBeNull();
        expect(screenSyncImport({ content, rawHash: null, lineEndingOnly: false, slug: page.slug, sourcePath: `${page.slug}.md`, path: `${page.slug}.md`, root: '/nonexistent',
          snapshot: null, base: null, renamed: false }).screen).toMatchObject({ status: 'refused', refusal: { code: 'visibility_noncanonical' } });
      }, 60_000);

      test('a Markdown page that only names a code file stays Markdown', async () => {
        const dir = tempDir('impostor');
        const page = CODE[0]!;
        const head = (type: string, file: string, language: string) => `---\ntype: ${type}\ntitle: 'Notes'\nfile: ${file}\nlanguage: ${language}\n---\n\nProse about the widget planner.\n`;
        write(dir, `notes/${page.slug}.md`, head('code', page.file, 'python'));
        write(dir, `${page.slug}.md`, head('note', page.file, 'python'));
        write(dir, `${CODE[1]!.slug}.md`, head('code', CODE[1]!.file, 'python').replace('language: python\n', ''));
        expect(await importDir(dir)).toMatchObject({ imported: 3, errors: 0 });
        expect((await target.executeRaw<{ page_kind: string }>('SELECT DISTINCT page_kind FROM pages')).map(row => row.page_kind)).toEqual(['markdown']);
      }, 60_000);

      test('keeps an edited page title, and a title edit alone is imported', async () => {
        const dir = await exportedCode();
        const path = join(dir, 'src-planner-py.md');
        const retitle = (title: string) => writeFileSync(path, readFileSync(path, 'utf8').replace(/^title:.*$/m, `title: ${title}`));
        retitle('Widget planner');
        await importDir(dir);
        expect(await target.getPage('src-planner-py')).toMatchObject({ title: 'Widget planner', compiled_truth: PLANNER });
        retitle('Widget planner v2');
        expect(await importDir(dir)).toMatchObject({ imported: 1, errors: 0 });
        expect((await target.getPage('src-planner-py'))?.title).toBe('Widget planner v2');
        expect(await importDir(dir)).toMatchObject({ imported: 0, errors: 0 });
      }, 60_000);

      test('a prose timeline on a code page is not folded into its code', async () => {
        const dir = tempDir('prose-timeline');
        write(dir, 'src-planner-py.md', serializeMarkdown({ file: 'src/planner.py', language: 'python' }, PLANNER.trimEnd(), 'The team shipped the planner on Friday.', { type: 'code', title: 'src/planner.py (python)', tags: [] }));
        expect((await importDir(dir)).errors).toBe(0);
        expect(await structure(target, 'src-planner-py')).toMatchObject({ page_kind: 'markdown', text: PLANNER.trimEnd(), timeline: 'The team shipped the planner on Friday.' });
      }, 60_000);

      test('a quote mark in the code never folds a prose timeline into it', async () => {
        const dir = tempDir('comment-backtick'), code = `# a lone \` in a comment\n${PLANNER}`.trimEnd();
        write(dir, 'src-planner-py.md', serializeMarkdown({ file: 'src/planner.py', language: 'python' }, code, 'The team shipped the planner on Friday.', { type: 'code', title: 'src/planner.py (python)', tags: [] }));
        expect((await importDir(dir)).errors).toBe(0);
        expect(await structure(target, 'src-planner-py')).toMatchObject({ page_kind: 'markdown', text: code, timeline: 'The team shipped the planner on Friday.' });
      }, 60_000);

      test('a content gate still acts on an exported code page', async () => {
        const dir = await exportedCode();
        const path = join(dir, 'src-planner-py.md');
        writeFileSync(path, readFileSync(path, 'utf8').replace('import math', '# Cloudflare Ray ID: 0000synthetic\nimport math'));
        expect((await importDir(dir)).errors).toBe(0);
        expect((await target.getPage('src-planner-py'))?.frontmatter).toHaveProperty('quarantine');
        expect((await structure(target, 'src-planner-py')).chunks).toEqual([]);
        await target.executeRaw('DELETE FROM pages');
        await target.setConfig('content_sanity.junk_disposition', 'reject');
        expect(await importDir(dir)).toMatchObject({ imported: CODE.length - 1, errors: 1 });
        expect(await target.getPage('src-planner-py')).toBeNull();
      }, 60_000);

      test('a code page over content_sanity.bytes_block stays code and is marked not to embed', async () => {
        const dir = await exportedCode();
        await target.setConfig('content_sanity.bytes_block', '100');
        expect(await importDir(dir)).toMatchObject({ imported: CODE.length, errors: 0 });
        expect((await target.getPage('src-planner-py'))?.frontmatter).toHaveProperty('embed_skip');
        expect(await structure(target, 'src-planner-py')).toMatchObject({ page_kind: 'code', text: PLANNER });
      }, 60_000);

      test('a trust_tier added to an exported code page is stored, not skipped as unchanged', async () => {
        const dir = await exportedCode();
        expect((await importDir(dir)).errors).toBe(0);
        const path = join(dir, 'src-planner-py.md');
        writeFileSync(path, readFileSync(path, 'utf8').replace('type: code\n', 'type: code\ntrust_tier: external_untrusted\n'));
        expect(await importDir(dir)).toMatchObject({ imported: 1, errors: 0 });
        expect((await target.getPage('src-planner-py'))?.frontmatter).toMatchObject({ trust_tier: 'external_untrusted' });
      }, 60_000);

      test('a second file that maps to the same page does not replace it', async () => {
        const dir = await exportedCode();
        expect((await importDir(dir)).errors).toBe(0);
        const exported = readFileSync(join(dir, 'src-planner-py.md'), 'utf8');
        writeFileSync(join(dir, 'Src Planner Py.md'), exported.replace('class WidgetPlanner', 'class OtherPlanner'));
        await importDir(dir);
        expect(await structure(target, 'src-planner-py')).toMatchObject({ text: PLANNER, source_path: 'src-planner-py.md' });
      }, 60_000);

      test('a household role added to an exported code page passes household admission', async () => {
        const dir = await exportedCode();
        const path = join(dir, 'src-planner-py.md');
        writeFileSync(path, readFileSync(path, 'utf8').replace('type: code\n', 'type: code\nhousehold_role: child\n'));
        await target.setConfig('access.serves', 'several');
        try {
          await target.putPage('household/supplies/widget-example', { type: 'household' as never, title: 'Widget supply', compiled_truth: 'Synthetic record.', timeline: '',
            frontmatter: { kind: 'supply', about: ['src-planner-py'], household_audience: 'shared' } });
          expect(await importDir(dir)).toMatchObject({ failures: [{ path: 'src-planner-py.md' }] });
          expect(await target.getPage('src-planner-py')).toBeNull();
        } finally {
          await target.unsetConfig('access.serves');
        }
      }, 60_000);

      test('a purged page stays purged, whether an earlier import stored it as Markdown or as code', async () => {
        const dir = await exportedCode();
        const content = readFileSync(join(dir, 'src-planner-py.md'), 'utf8');
        const stored = (await source.readPageSnapshot('src-planner-py', { sourceId: 'default' }))!;
        for (const hash of [contentHash(parseMarkdown(content, 'src-planner-py.md')), contentHash({ ...stored.page, tags: stored.tags })]) {
          await target.executeRaw('DELETE FROM page_purges');
          await target.executeRaw("INSERT INTO page_purges(source_id,content_hash,slug) VALUES ('default',$1,'src-planner-py')", [hash]);
          await target.executeRaw('DELETE FROM pages');
          expect(await importDir(dir)).toMatchObject({ failures: [{ path: 'src-planner-py.md' }] });
          expect(await slugs(target)).toEqual(CODE.map(page => page.slug).filter(slug => slug !== 'src-planner-py').sort());
        }
      }, 60_000);

      test('a commit behind the working tree cannot clear a newer private label', async () => {
        const dir = await exportedCode();
        const path = join(dir, 'src-planner-py.md');
        const content = readFileSync(path, 'utf8');
        const working = content.replace('type: code\n', 'type: code\nvisibility: private\n');
        const sha = (text: string) => createHash('sha256').update(text).digest('hex');
        writeFileSync(path, working);
        await importDir(dir);
        const snapshot = await target.readPageSnapshot('src-planner-py', { sourceId: 'default' });
        expect(snapshot!.page).toMatchObject({ frontmatter: { visibility: 'private' } });
        const input = { content, rawHash: sha(working), lineEndingOnly: false, slug: 'src-planner-py', sourcePath: 'src-planner-py.md', path: 'src-planner-py.md', root: dir, snapshot, base: snapshot, renamed: false };
        expect(screenSyncImport(input)).toMatchObject({ screen: { status: 'published' }, newerWorkingTree: true });
        const other = working.replace('radius ** 2', 'radius * radius');
        writeFileSync(path, other);
        expect(screenSyncImport({ ...input, rawHash: sha(other) })).toMatchObject({ screen: { status: 'importable' }, newerWorkingTree: true });
      }, 60_000);

      test('a full sync keeps a page whose code file and exported file replace each other', async () => {
        const dir = tempDir('swap');
        write(dir, 'src/planner.py', PLANNER);
        write(dir, 'notes/seed.md', note('Seed'));
        commitAll(dir);
        await target.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('swap','swap',$1,'{}')", [dir]);
        const exported = readFileSync(join(await exportedCode(), 'src-planner-py.md'), 'utf8');
        const swap = async (from: string, to: string, content: string) => {
          git(dir, 'rm', '-q', from);
          write(dir, to, content);
          git(dir, 'add', '-A');
          git(dir, 'commit', '-qm', `swap ${to}`);
        };
        const expectLive = async (path: string) => {
          for (let pass = 0; pass < 2; pass++) {
            await isolated(() => performSync(target, { sourceId: 'swap', repoPath: dir, strategy: 'auto', full: true, noEmbed: true, noPull: true }));
            expect(await target.executeRaw("SELECT page_kind, source_path FROM pages WHERE source_id='swap' AND slug='src-planner-py' AND deleted_at IS NULL"))
              .toEqual([{ page_kind: 'code', source_path: path }]);
          }
        };
        await expectLive('src/planner.py');
        await swap('src/planner.py', 'src-planner-py.md', exported);
        await expectLive('src-planner-py.md');
        await swap('src-planner-py.md', 'src/planner.py', PLANNER);
        await expectLive('src/planner.py');
      }, 60_000);

      test('a code page that gained a timeline keeps it, stored as Markdown as before', async () => {
        const page = CODE[0]!;
        await source.putPage(page.slug, { type: 'code', title: `${page.file} (python)`, compiled_truth: page.text.trimEnd(), timeline: '## Timeline\n\n- **2024-01-01** | Ops - shipped',
          frontmatter: { file: page.file, language: 'python' } });
        const dir = tempDir('timeline');
        await isolated(() => runExport(source, ['--dir', dir]));
        expect((await importDir(dir)).errors).toBe(0);
        expect(await structure(target, page.slug)).toMatchObject({ page_kind: 'markdown', text: page.text.trimEnd(), timeline: expect.stringContaining('**2024-01-01** | Ops - shipped') });
      }, 60_000);

      test('a file Git converted to CRLF imports the original code', async () => {
        const dir = await exportedCode();
        for (const page of CODE) writeFileSync(join(dir, `${page.slug}.md`), readFileSync(join(dir, `${page.slug}.md`), 'utf8').replaceAll('\n', '\r\n'));
        expect((await importDir(dir)).errors).toBe(0);
        await expectRestored(target);
      }, 60_000);

      test('a managed brain restores code pages, keeps their files as exported, and a later sync keeps them code', async () => {
        const dir = await exportedCode();
        const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;
        await managedBrain(async ({ engine, root }) => {
          expect(await runImport(engine, [dir, '--no-embed'])).toMatchObject({ imported: CODE.length, errors: 0 });
          await expectRestored(engine);
          for (const page of CODE) expect(readFileSync(join(root, `${page.slug}.md`), 'utf8')).toBe(readFileSync(join(dir, `${page.slug}.md`), 'utf8'));
          await settleManagedGitEffects(engine);
          git(root, 'add', '-A');
          git(root, 'commit', '-qm', 'exported code', '--allow-empty');
          for (const full of [false, true]) {
            const synced = await performSync(engine, { sourceId: 'default', noEmbed: true, noPull: true, full });
            expect(synced.status).not.toBe('blocked_by_failures');
            await expectRestored(engine);
          }
          expect(await runImport(engine, [dir, '--no-embed'])).toMatchObject({ imported: 0, errors: 0 });
        }, { ...(databaseUrl ? { databaseUrl } : {}), setup: ({ root }) => { write(root, 'notes/seed.md', note('Seed')); commitAll(root); } });
      }, 120_000);

      test('a managed Git sync of an exported folder stores code pages, follows an edit and then has nothing to do', async () => {
        const dir = await exportedCode();
        const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL : undefined;
        await managedBrain(async ({ engine, root }) => {
          const sync = (full = false) => performSync(engine, { sourceId: 'default', noEmbed: true, noPull: true, full });
          expect((await sync()).status).toBe('first_sync');
          await expectRestored(engine);
          const path = join(root, 'src-planner-py.md');
          const edited = readFileSync(path, 'utf8').replace('radius ** 2', 'radius * radius');
          writeFileSync(path, edited);
          git(root, 'commit', '-qam', 'edit');
          expect((await sync()).status).toBe('synced');
          expect(await structure(engine, 'src-planner-py')).toMatchObject({ page_kind: 'code', text: PLANNER.replace('radius ** 2', 'radius * radius') });
          expect(readFileSync(path, 'utf8')).toBe(edited);
          expect((await sync()).status).toBe('up_to_date');
          const again = await sync(true);
          expect({ status: again.status, added: again.added, modified: again.modified }).toEqual({ status: expect.not.stringContaining('blocked'), added: 0, modified: 0 });
          expect((await structure(engine, 'src-planner-py')).page_kind).toBe('code');
        }, { ...(databaseUrl ? { databaseUrl } : {}), setup: ({ root }) => {
          for (const page of CODE) write(root, `${page.slug}.md`, readFileSync(join(dir, `${page.slug}.md`), 'utf8'));
          commitAll(root);
        } });
      }, 120_000);

      test('the managed sync screen holds an exported code page whose content the owner purged', () => {
        const page = CODE[0]!;
        const parsed = { type: 'code' as const, title: `${page.file} (python)`, compiled_truth: page.text, timeline: '', frontmatter: { file: page.file, language: 'python' }, tags: ['code', 'python'] };
        const content = serializeMarkdown(parsed.frontmatter, parsed.compiled_truth, '', parsed);
        const input = { content, rawHash: null, lineEndingOnly: false, slug: page.slug, sourcePath: `${page.slug}.md`, path: `${page.slug}.md`, root: '/nonexistent', snapshot: null, base: null, renamed: false };
        expect(screenSyncImport(input).screen.status).toBe('importable');
        expect(screenSyncImport({ ...input, purgedPages: new Map([[contentHash(parsed), page.slug]]) }).screen).toMatchObject({ status: 'refused', refusal: { code: 'purged_content' } });
      });

      test('a Git sync of an exported folder stores code pages on a brain without managed persistence', async () => {
        const dir = await exportedCode();
        commitAll(dir);
        const sync = () => isolated(() => performSync(target, { repoPath: dir, noEmbed: true, noPull: true }));
        expect((await sync()).status).toBe('first_sync');
        await expectRestored(target);
        const edited = readFileSync(join(dir, 'src-planner-py.md'), 'utf8').replace('radius ** 2', 'radius * radius');
        writeFileSync(join(dir, 'src-planner-py.md'), edited);
        git(dir, 'commit', '-qam', 'edit');
        expect((await sync()).status).toBe('synced');
        expect(await structure(target, 'src-planner-py')).toMatchObject({ page_kind: 'code', text: PLANNER.replace('radius ** 2', 'radius * radius') });
      }, 60_000);
    });
  });
}
