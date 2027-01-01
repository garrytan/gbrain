/** Part 3 of migrate-engine-copied-facts.serial.test.ts: deleted pages, odd names, and what else must move or stop the move. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrateEngine } from '../src/commands/migrate-engine.ts';
import { loadConfigFileOnly, saveConfig } from '../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { afterNewConcept, readAsEveryone, seedWholeBrainMark } from './helpers/migrate-copied-facts.ts';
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

test('a page that was in the trash and is purged between two runs leaves the target too', async () => {
  for (const slug of ['notes/gone', 'notes/kept', 'notes/later-gone']) await source.putPage(slug, note());
  for (const slug of ['notes/gone', 'notes/later-gone']) await source.softDeletePage(slug);
  await interruptedAt('notes/later-gone');
  await source.executeRaw("DELETE FROM pages WHERE slug = 'notes/gone'");
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget((target) => target.executeRaw('SELECT slug FROM pages ORDER BY slug'))).toEqual([{ slug: 'notes/kept' }, { slug: 'notes/later-gone' }]);
}, 180_000);

test('a page deleted on both brains is purged on the target with what was made from it', async () => {
  for (const slug of ['notes/summary', 'notes/gone']) await source.putPage(slug, note());
  const { id } = await about('notes/summary');
  await source.executeRaw("INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) SELECT 'facts', $1, 'pages', id::text, 'default' FROM pages WHERE slug = 'notes/gone'", [String(id)]);
  await source.softDeletePage('notes/gone');
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  const purge = async (engine: PGLiteEngine) => {
    await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE slug = 'notes/gone'");
    expect((await purgeDeletedPagesCoordinated(engine, 72)).slugs).toEqual(['notes/gone']);
    return readAsEveryone(engine);
  };
  const after = await purge(source);
  expect(after.anyone).toEqual(['page: notes/summary']);
  expect(await onTarget(purge)).toEqual(after);
}, 180_000);

test('the mark that closes every derived row moves along', async () => {
  await seedWholeBrainMark(source);
  const before = await readAsEveryone(source);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(readAsEveryone)).toEqual(before);
  expect(await onTarget(afterNewConcept)).toEqual(await afterNewConcept(source));
}, 180_000);

test('a deleted page purged while it is copied is on the target neither live nor deleted', async () => {
  for (const slug of ['notes/kept', 'notes/gone']) await source.putPage(slug, note());
  await source.softDeletePage('notes/gone');
  PGLiteEngine.prototype.getRawData = async function (this: PGLiteEngine, ...call: Parameters<typeof originalGetRawData>) {
    const rows = await originalGetRawData.apply(this, call);
    if (call[0] === 'notes/gone') await source.executeRaw("DELETE FROM pages WHERE slug = 'notes/gone'");
    return rows;
  } as typeof originalGetRawData;
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget((target) => target.executeRaw('SELECT slug FROM pages'))).toEqual([{ slug: 'notes/kept' }]);
}, 180_000);

test('a page deleted only on the target since an interrupted run is not brought back', async () => {
  for (const slug of ['notes/copied', 'notes/stops-here']) await source.putPage(slug, note());
  await interruptedAt('notes/stops-here');
  await onTarget((target) => target.softDeletePage('notes/copied'));
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(output.join('\n')).toContain('notes/copied: the copy in the new database changed too');
  expect(await onTarget(pagesOf)).toEqual(['notes/stops-here']);
}, 180_000);

test('a target that has only deleted pages is not empty', async () => {
  await source.putPage('notes/kept', note());
  mkdirSync(join(root, 'target'), { recursive: true });
  await onTarget(async (target) => { await target.initSchema(); await target.putPage('notes/other', note()); await target.softDeletePage('notes/other'); });
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(output.join('\n')).toContain('its pages table has rows, though no live pages');
}, 180_000);

test.each([['in one run', ''], ['after an interrupted run', 'notes/stops-here']])('two pages whose source and name read the same when joined both move, %s', async (_when, stop) => {
  await source.executeRaw("INSERT INTO sources (id, name) VALUES ('team', 'team')");
  for (const slug of ['notes/stops-here', 'team::plan']) await source.putPage(slug, note());
  await source.putPage('plan', { ...note({ visibility: 'private' }), title: 'Another' }, { sourceId: 'team' });
  const pages = (engine: PGLiteEngine) => engine.executeRaw('SELECT source_id, slug, title, frontmatter FROM pages ORDER BY source_id, slug');
  if (stop) await interruptedAt(stop);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(pages)).toEqual(await pages(source));
}, 180_000);

test.each([['in one run', ''], ['after an interrupted run', 'notes/stops-here']])('pages named like something every JavaScript object has move like any other, %s', async (_when, stop) => {
  for (const slug of ['__proto__', 'constructor', 'notes/stops-here']) await source.putPage(slug, note());
  if (stop) await interruptedAt(stop);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(output.join('\n')).toContain(stop ? 'Migrating 1 pages (3 total, 2 already done)' : 'Migrating 3 pages (3 total, 0 already done)');
  expect(await onTarget(pagesOf)).toEqual(await pagesOf(source));
}, 180_000);

test('a brain with folder rules is refused before anything is copied', async () => {
  await source.executeRaw("INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT DO NOTHING");
  await source.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('default', 'r1', 'partners/', ARRAY['member:bob-example'], 1)");
  await source.putPage('partners/plan', note());
  await expect(migrate()).rejects.toThrow('This brain has folder rules');
  expect(await engineNow()).toBe('postgres');
  expect(await onTarget((target) => target.executeRaw('SELECT slug FROM pages'))).toEqual([]);
}, 180_000);
