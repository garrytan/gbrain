/**
 * #11919: gbrain stores pages named like files an import leaves out (`log`, `vendor/x`). Importing gbrain's own export
 * brings every one of them back; any other folder stays filtered. PGLite always, Postgres when it is configured.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runExport } from '../src/commands/export.ts';
import { runImport } from '../src/commands/import.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { EXPORT_MARKER } from '../src/core/export-stage.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const note = (title: string) => `---\ntype: note\ntitle: ${title}\n---\n\nSynthetic page ${title}.\n`;
const PAGES = ['atoms/_merged/a', 'build/x', 'dist/x', 'index', 'log', 'node_modules/x', 'notes/deep/vendor/y', 'notes/index', 'notes/plain', 'readme', 'schema', 'vendor/x', 'venv/x'];

for (const backend of testBackends()) describe(`an export comes back whole (${backend})`, () => {
  let source: BrainEngine, target: BrainEngine;
  const closers: Array<() => Promise<void>> = [];
  let home: string;
  const isolated = <T>(body: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, body);
  const importDir = (dir: string) => isolated(() => runImport(target, [dir, '--no-embed']));
  const write = (root: string, path: string, content: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
  const slugs = async () => (await target.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL')).map(row => row.slug).sort();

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
  beforeEach(async () => { home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-11919-'))); for (const engine of [source, target]) await engine.executeRaw('DELETE FROM pages'); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test('every page comes back, and importing the export again changes nothing', async () => {
    for (const slug of PAGES) await importFromContent(source, slug, note(slug), { noEmbed: true });
    const dir = join(home, 'out');
    await isolated(() => runExport(source, ['--dir', dir]));
    expect(await importDir(dir)).toMatchObject({ imported: PAGES.length, errors: 0, failures: [] });
    expect(await slugs()).toEqual(PAGES);
    expect((await target.getPage('vendor/x'))?.compiled_truth).toBe('Synthetic page vendor/x.');
    expect(await importDir(dir)).toMatchObject({ imported: 0, skipped: PAGES.length, errors: 0 });
  }, 60_000);

  test("a person's own folder stays filtered, also when it is an export that became a Git checkout; links and hidden folders stay out", async () => {
    const dir = join(home, 'own');
    for (const path of ['log.md', 'notes/plain.md', 'vendor/x.md', '.hidden/x.md']) write(dir, path, note(path));
    await importDir(dir);
    expect(await slugs()).toEqual(['notes/plain']);
    writeFileSync(join(dir, EXPORT_MARKER), 'GBRAIN EXPORT INCOMPLETE\nCOMPLETE\n');
    mkdirSync(join(dir, '.git'));
    await importDir(dir);
    expect(await slugs()).toEqual(['notes/plain']);
    rmSync(join(dir, '.git'), { recursive: true });
    const outside = join(home, 'outside');
    write(outside, 'secret.md', note('secret'));
    symlinkSync(outside, join(dir, 'linked'));
    await importDir(dir);
    expect(await slugs()).toEqual(['log', 'notes/plain', 'vendor/x']);
  }, 60_000);
});
