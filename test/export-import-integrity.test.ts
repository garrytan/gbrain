/**
 * `gbrain export` -> `gbrain import` integrity (#12504, #12813).
 *
 * 1. Protects:
 *    - an export whose `.gbrain-export-status` is not complete is refused before a page is read (#12504);
 *    - a path the import walk cannot read is a failed path of the run: `partial`, counted, listed, and neither
 *      `sync.last_commit` nor a plain source's `last_sync_at` moves past it (#12813).
 * 2. Fails when: the import reports success over pages it never saw.
 * 3. PGLite always; Postgres through test/e2e/export-import-integrity-postgres.test.ts. Synthetic pages only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { collectSyncableFiles, ImportAbortError, runImport } from '../src/commands/import.ts';
import { removeMarkerCommand } from '../src/commands/import-source-refusal.ts';
import { _setImportVolumeProbesForTests } from '../src/commands/import-unreadable.ts';
import { runExport } from '../src/commands/export.ts';
import { performSync, runSync } from '../src/commands/sync.ts';
import { loadBackupStatus } from '../src/core/backup/status-file.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { permsEnforced } from './helpers/fs-perms.ts';
import { managedBrain } from './helpers/managed-brain.ts';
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

    const isolated = <T>(body: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, body);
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
        await engine.executeRaw("DELETE FROM config WHERE key LIKE 'sync.%'");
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
          expect(err.join('\n')).toContain(`rm -f -- ${join(dir, '.gbrain-export-status')}`);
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

      test('a source that synced before takes its new notes past a stopped restore, and is not reported synced until it is dealt with', async () => {
        const dir = join(tempDir('notes'), 'my notes');
        write(dir, 'ideas/first.md', note('First'));
        await target.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('notes','notes',$1,'{}')", [dir]);
        const sync = (dryRun = false) => isolated(() => performSync(target, { sourceId: 'notes', noEmbed: true, noPull: true, dryRun }));
        const stamp = async () => new Date((await target.getSource('notes'))!.last_sync_at!).getTime();
        expect((await sync()).status).toBe('synced');
        const synced = await stamp();
        writeFileSync(join(dir, '.gbrain-export-status'), 'GBRAIN EXPORT INCOMPLETE\n');
        write(dir, 'ideas/second.md', note('Second'));
        for (const dryRun of [true, false]) {
          err = [];
          expect(await sync(dryRun)).toMatchObject({ status: 'blocked_by_failures', failedFiles: 1 });
          expect(err.join('\n')).toContain(`rm -f -- '${join(dir, '.gbrain-export-status')}'`);
          expect(err.join('\n')).not.toContain('restore read access');
        }
        expect(await slugs(target)).toEqual(['ideas/first', 'ideas/second']);
        expect(await stamp()).toBe(synced);
        execFileSync('sh', ['-c', err.join('\n').split('\n').find(line => line.includes('rm -f --'))!]);
        expect((await sync()).status).toBe('synced');
        expect(await stamp()).not.toBe(synced);
      }, 60_000);

      test('the PowerShell removal command keeps every kind of single quote in a folder name inside the path', () => {
        for (const quote of ["'", '\u2018', '\u2019', '\u201a', '\u201b']) {
          expect(removeMarkerCommand(`C:\\alice${quote}s notes`, 'win32')).toBe(`Remove-Item -Force -LiteralPath 'C:\\alice${quote}${quote}s notes'`);
        }
      });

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

      permTest('a folder that cannot be looked into is refused, not taken for one without a status file', async () => {
        const dir = await exported();
        writeFileSync(join(dir, '.gbrain-export-status'), 'GBRAIN EXPORT INCOMPLETE\n');
        await withMode(dir, 0o000, async () => { await expect(importDir(dir)).rejects.toThrow('could not be read (EACCES)'); });
        expect(err.join('\n')).toContain('Restore read access');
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
          await expect(withMode(dir, 0o000, run)).rejects.toThrow('could not be read (EACCES)');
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

      permTest('a mounted disk with its own lost+found imports and syncs clean; anywhere else that folder still fails', async () => {
        const dir = tempDir('volume');
        write(dir, 'notes/a.md', note('A'));
        write(dir, 'archive/lost+found/c.md', note('C'));
        mkdirSync(join(dir, 'lost+found'));
        const sync = (dryRun: boolean) => isolated(() => performSync(target, { sourceId: 'disk', noEmbed: true, noPull: true, dryRun }));
        const nested = join(dir, 'archive/lost+found');
        await withMode(join(dir, 'lost+found'), 0o000, async () => {
          expect((await withMode(nested, 0o000, () => importDir(dir))).failures.map(failure => failure.path).sort()).toEqual(['archive/lost+found', 'lost+found']);
          _setImportVolumeProbesForTests({ volumeRoot: path => path === dir });
          expect((await withMode(nested, 0o000, () => importDir(dir))).failures.map(failure => failure.path).sort()).toEqual(['archive/lost+found', 'lost+found']);
          _setImportVolumeProbesForTests({ volumeRoot: path => path === dir, systemOwned: () => true });
          try {
            err = [];
            expect((await withMode(nested, 0o000, () => importDir(dir))).failures.map(failure => failure.path)).toEqual(['archive/lost+found']);
            expect(err.join('\n')).toContain('Note: passed over lost+found: ');
            expect((await withMode(join(dir, 'lost+found'), 0o111, () => importDir(join(dir, 'lost+found')))).failures.map(failure => failure.path)).toEqual(['.']);
            chmodSync(join(dir, 'lost+found'), 0o000);
            expect(await importDir(dir)).toMatchObject({ errors: 0, failures: [] });
            await target.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('disk','disk',$1,'{}')", [dir]);
            expect((await sync(true)).status).toBe('dry_run');
            expect(await sync(false)).toMatchObject({ status: 'synced', added: 2 });
          } finally { _setImportVolumeProbesForTests(null); }
        });
        expect((await target.getSource('disk'))?.last_sync_at ?? null).not.toBeNull();
      }, 60_000);

      permTest('a tracked metafile below a folder that is now a symlink is out of scope, readable or not', async () => {
        const dir = tempDir('relinked');
        write(dir, 'notes/a.md', note('A'));
        write(dir, 'companies/index.md', note('Companies'));
        commitAll(dir);
        const outside = tempDir('outside');
        write(outside, 'index.md', note('Outside'));
        rmSync(join(dir, 'companies'), { recursive: true });
        symlinkSync(outside, join(dir, 'companies'));
        chmodSync(join(outside, 'index.md'), 0o000);
        expect(await importDir(dir)).toMatchObject({ imported: 1, errors: 0, failures: [] });
      }, 60_000);

      permTest('--calls reports a folder it cannot read instead of success', async () => {
        const dir = tempDir('calls');
        write(dir, '2026-01-02 widget sync.txt', 'Alice: synthetic call\n');
        write(dir, 'private/2026-01-03 other.txt', 'Bob: synthetic call\n');
        const result = await withMode(join(dir, 'private'), 0o000, () => importDir(dir, '--calls', '--json'));
        expect(result).toMatchObject({ imported: 1, errors: 1, failures: [{ path: 'private', error: expect.stringContaining('EACCES') }] });
        expect(jsonReport()).toMatchObject({ status: 'partial', errors: 1 });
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
          await isolated(() => runSync(target, ['--source', 'vault', '--dry-run', '--no-pull', '--no-embed', '--json']));
          expect({ exit: currentExitCode(), backupStatus: await isolated(async () => loadBackupStatus()) }).toEqual({ exit: 1, backupStatus: null });
          _resetCliExitVerdictForTests();
          process.exitCode = 0;
          expect(await sync(false)).toMatchObject({ status: 'blocked_by_failures', failedFiles: 1 });
        });
        expect((await target.getSource('vault'))?.last_sync_at ?? null).toBeNull();
        expect(await sync(false)).toMatchObject({ status: 'synced', added: 1 });
        expect((await target.getSource('vault'))?.last_sync_at ?? null).not.toBeNull();
      }, 60_000);
    });
  });
}
