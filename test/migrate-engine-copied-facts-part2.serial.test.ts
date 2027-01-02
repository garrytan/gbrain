/** Part 2 of migrate-engine-copied-facts.serial.test.ts: changes made while the move runs. What else must move or stop it is in part 3. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrateEngine } from '../src/commands/migrate-engine.ts';
import { loadConfigFileOnly, saveConfig } from '../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readAsEveryone } from './helpers/migrate-copied-facts.ts';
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

test.each([
  ['deleted', () => source.softDeletePage('notes/copied'), []],
  ['edited', () => source.putPage('notes/copied', note({ visibility: 'private' })), []],
  ['purged', () => source.executeRaw("DELETE FROM pages WHERE slug = 'notes/copied'"), ['--force']],
  ['added', () => source.putPage('notes/added', note()), []],
] as Array<[string, () => Promise<unknown>, string[]]>)('a page %s during the copy, after it was read, stops the switch, and the next run gets it right', async (_what, change, extra) => {
  for (const slug of ['notes/copied', 'notes/in-trash']) { await source.putPage(slug, note()); await about(slug); }
  await source.softDeletePage('notes/in-trash'); // copied after the live pages
  await source.executeRaw("UPDATE pages SET updated_at = '2026-01-01' WHERE slug = 'notes/copied'");
  let changed = false;
  PGLiteEngine.prototype.getRawData = async function (this: PGLiteEngine, ...call: Parameters<typeof originalGetRawData>) {
    if (call[0] === 'notes/in-trash' && !changed) { changed = true; await change(); }
    return originalGetRawData.apply(this, call);
  } as typeof originalGetRawData;
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  const before = await readAsEveryone(source), now = await pagesOf(source);
  expect(await migrate(...extra)).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(readAsEveryone)).toEqual(before);
  expect(await onTarget(pagesOf)).toEqual(now);
}, 240_000);

test('a page edited between the look at it and its copy is copied again by the next run', async () => {
  await source.putPage('notes/copied', note());
  const read = source.getPage;
  source.getPage = async function (this: PGLiteEngine, ...call: Parameters<typeof read>) {
    source.getPage = read;
    await source.putPage('notes/copied', { ...note(), compiled_truth: 'the new text' });
    return read.apply(this, call);
  } as typeof read;
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(async (target) => (await target.getPage('notes/copied'))?.compiled_truth)).toBe('the new text');
}, 180_000);

test.each([
  ['made private', "UPDATE facts SET visibility = 'private'", []],
  ['withdrawn', 'UPDATE facts SET expired_at = now()', []],
  ['ended', "UPDATE facts SET valid_until = '2026-01-01'", []],
  ['added', "INSERT INTO facts (source_id, fact, kind, entity_slug, visibility, source) VALUES ('default', 'a later fact', 'fact', 'notes/kept', 'world', 'test')", []],
  ['removed', 'DELETE FROM facts', ['--force']],
] as Array<[string, string, string[]]>)('a fact %s after the facts were copied stops the switch, and the next run gets it right', async (_what, change, extra) => {
  await source.putPage('notes/kept', note());
  await about('notes/kept');
  const run = source.executeRaw;
  source.executeRaw = async function (this: PGLiteEngine, ...call: Parameters<typeof run>) {
    if (/FROM loop_suppressions/.test(call[0])) { source.executeRaw = run; await source.executeRaw(change); }
    return run.apply(this, call);
  } as typeof run;
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(source.executeRaw).toBe(run);
  expect(output.join('\n')).toContain('facts changed on this brain while the move ran');
  const before = await readAsEveryone(source);
  expect(await migrate(...extra)).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(readAsEveryone)).toEqual(before);
}, 180_000);

test('a source made owner-only while the move runs stops the switch, and the next run keeps it owner-only', async () => {
  await source.putPage('notes/kept', note());
  const run = source.executeRaw;
  source.executeRaw = async function (this: PGLiteEngine, ...call: Parameters<typeof run>) {
    if (/FROM loop_suppressions/.test(call[0])) { source.executeRaw = run; await source.executeRaw("UPDATE sources SET config = config || '{\"owner_only\": true}' WHERE id = 'default'"); }
    return run.apply(this, call);
  } as typeof run;
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(output.join('\n')).toContain('source default became owner-only on this brain while the move ran');
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(async (target) => (await target.executeRaw<{ flag: string }>("SELECT config->>'owner_only' AS flag FROM sources WHERE id = 'default'"))[0]?.flag)).toBe('true');
}, 180_000);

test('a purged page is noticed when another page has its name in a different spelling', async () => {
  await source.putPage('notes/same', note());
  await source.executeRaw("UPDATE pages SET slug = 'notes/Same' WHERE slug = 'notes/same'");
  for (const slug of ['notes/same', 'notes/stops-here']) await source.putPage(slug, note());
  await interruptedAt('notes/stops-here');
  await source.executeRaw("DELETE FROM pages WHERE slug = 'notes/same'");
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(output.join('\n')).toContain('such as default/notes/same');
}, 180_000);
