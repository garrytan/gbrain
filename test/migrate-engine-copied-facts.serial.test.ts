/**
 * `gbrain migrate`'s legacy copier: every reader gets the same rows after the
 * move as before it, and nothing stored is lost. The same on Postgres 16:
 * test/e2e/migrate-engine-copied-facts-postgres.test.ts. Changes made during the
 * move are in part 2, deleted pages and odd names in part 3; one file with all
 * of them runs into the per-file time limit.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrateEngine } from '../src/commands/migrate-engine.ts';
import { loadConfigFileOnly, saveConfig } from '../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
import { LEFT_BEHIND, readAsEveryone, seedRelatedRows, seedTakesAndFiles, storedRows, takesAndFiles } from './helpers/migrate-copied-facts.ts';
import { withEnv } from './helpers/with-env.ts';

const originalGetRawData = PGLiteEngine.prototype.getRawData;
let root: string, home: string, targetPath: string, source: PGLiteEngine, output: string[], spies: Array<{ mockRestore(): void }>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-migrate-copied-facts-'));
  home = join(root, 'home');
  targetPath = join(root, 'target', 'brain.pglite');
  source = new PGLiteEngine();
  await source.connect({});
  await source.initSchema();
  output = [];
  const keep = (...parts: unknown[]) => { output.push(parts.join(' ')); };
  spies = [spyOn(console, 'log').mockImplementation(keep), spyOn(console, 'error').mockImplementation(keep), spyOn(console, 'warn').mockImplementation(keep)];
}, 120_000);

afterEach(async () => {
  for (const spy of spies) spy.mockRestore();
  PGLiteEngine.prototype.getRawData = originalGetRawData;
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
  await source.disconnect();
  rmSync(root, { recursive: true, force: true });
});

const migrate = (...extra: string[]) => withEnv({ GBRAIN_HOME: home, HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
  if (!existsSync(join(home, '.gbrain', 'config.json'))) saveConfig({ engine: 'postgres', database_url: 'postgresql://unused/guard-only' });
  _resetCliExitVerdictForTests();
  await runMigrateEngine(source, ['--to', 'pglite', '--path', targetPath, ...extra]);
  return { exit: currentExitCode(), engine: loadConfigFileOnly()?.engine };
});
const engineNow = () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => loadConfigFileOnly()?.engine);

async function onTarget<T>(use: (target: PGLiteEngine) => Promise<T>): Promise<T> {
  const target = new PGLiteEngine();
  await target.connect({ database_path: targetPath });
  try { return await use(target); } finally { await target.disconnect(); }
}

/** A first run that stops at `slug`; `during` runs just before that page is read. */
async function interruptedAt(slug: string, during: () => Promise<unknown> = async () => {}): Promise<void> {
  PGLiteEngine.prototype.getRawData = async function (this: PGLiteEngine, ...call: Parameters<typeof originalGetRawData>) {
    if (call[0] === slug) { await during(); throw new Error('simulated interruption'); }
    return originalGetRawData.apply(this, call);
  } as typeof originalGetRawData;
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  PGLiteEngine.prototype.getRawData = originalGetRawData;
}
const note = (frontmatter: Record<string, unknown> = {}) => ({ type: 'note', title: 'Note', compiled_truth: 'body', timeline: '', frontmatter });
const pagesOf = async (engine: PGLiteEngine) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug')).map((row) => row.slug);
const about = (slug: string) => source.insertFact({ fact: `about ${slug}`, kind: 'fact', entity_slug: slug, visibility: 'world', source: 'test' }, { source_id: 'default' });

test('every reader gets the same rows after the move, and nothing stored is lost', async () => {
  await seedRelatedRows(source);
  const before = await readAsEveryone(source), stored = await storedRows(source);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(readAsEveryone)).toEqual(before);
  expect(await onTarget(storedRows)).toEqual(stored);
  expect(output.join('\n')).toMatch(/deleted pages +4 \(still deleted\)/);
}, 240_000);

test('the same after an interrupted run', async () => {
  await seedRelatedRows(source);
  const before = await readAsEveryone(source), stored = await storedRows(source);
  await interruptedAt('notes/private-gone');
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(readAsEveryone)).toEqual(before);
  expect(await onTarget(storedRows)).toEqual(stored);
}, 240_000);

test('a page deleted, and one restored, since an interrupted run are deleted and restored on the target', async () => {
  for (const slug of ['notes/deleted-later', 'notes/restored-later', 'notes/stops-here']) { await source.putPage(slug, note()); await about(slug); }
  await source.softDeletePage('notes/restored-later');
  await interruptedAt('notes/stops-here');
  await source.softDeletePage('notes/deleted-later');
  await source.restorePage('notes/restored-later');
  const before = await readAsEveryone(source);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(readAsEveryone)).toEqual(before);
  expect(before.anyone).toEqual(['fact: about notes/restored-later', 'fact: about notes/stops-here', 'page: notes/restored-later', 'page: notes/stops-here']);
}, 240_000);

test('a deleted page can be restored on the target with its text, tags and links', async () => {
  await source.putPage('notes/kept', note());
  await source.putPage('notes/gone', { ...note(), compiled_truth: 'the deleted text' });
  await source.addTag('notes/gone', 'kept-tag');
  await source.addLink('notes/gone', 'notes/kept', 'why', 'mentions', 'manual');
  await source.softDeletePage('notes/gone');
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  await onTarget(async (target) => {
    expect(await target.getPage('notes/gone')).toBeNull();
    await target.restorePage('notes/gone');
    expect((await target.getPage('notes/gone'))?.compiled_truth).toBe('the deleted text');
    expect(await target.getTags('notes/gone')).toEqual(['kept-tag']);
    expect((await target.getLinks('notes/gone')).map((link) => link.to_slug)).toEqual(['notes/kept']);
  });
}, 180_000);

test('takes and attachments on deleted pages are counted before the copy, and stay on the source', async () => {
  await seedTakesAndFiles(source);
  const before = await takesAndFiles(source);
  expect(before).toEqual({ takes: 4, files: 2 });
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  const said = output.findIndex((line) => line.includes(LEFT_BEHIND));
  expect(said).toBeGreaterThan(-1);
  expect(said).toBeLessThan(output.findIndex((line) => line.startsWith('Migrating ')));
  expect(await onTarget(takesAndFiles)).toEqual({ takes: 2, files: 1 });
  expect(await takesAndFiles(source)).toEqual(before);
}, 180_000);

test.each([['changed', "visibility = 'private'"], ['withdrawn', 'expired_at = now()']])('a fact %s only on the target stops the retry', async (_how, change) => {
  await source.putPage('notes/kept', note());
  await source.putPage('notes/stops-here', note());
  await about('notes/kept');
  await interruptedAt('notes/stops-here');
  await onTarget((target) => target.executeRaw(`UPDATE facts SET ${change}`));
  const held = await onTarget((target) => target.executeRaw('SELECT visibility, expired_at FROM facts'));
  await expect(migrate()).rejects.toThrow('facts table has 1 row');
  expect(await engineNow()).toBe('postgres');
  expect(await onTarget((target) => target.executeRaw('SELECT visibility, expired_at FROM facts'))).toEqual(held);
}, 180_000);

test.each([
  ['page purged', async () => { await source.softDeletePage('extra/copied', { sourceId: 'extra' }); await source.executeRaw("DELETE FROM pages WHERE slug = 'extra/copied'"); }],
  ['source removed', () => deleteSourceRow(source, 'extra')],
  ['page renamed', () => source.executeRaw("UPDATE pages SET slug = 'extra/new-name' WHERE slug = 'extra/copied'")],
])('a %s since an interrupted run stops the retry, and --force starts over', async (_what, change) => {
  await source.executeRaw("INSERT INTO sources (id, name) VALUES ('extra', 'extra')");
  await source.putPage('extra/copied', note(), { sourceId: 'extra' });
  await source.putPage('notes/stops-here', note());
  await interruptedAt('notes/stops-here');
  expect(await onTarget(pagesOf)).toContain('extra/copied');
  await change();
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(output.join('\n')).toContain('such as extra/extra/copied');
  const now = await pagesOf(source);
  expect(await migrate('--force')).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(pagesOf)).toEqual(now);
}, 240_000);
