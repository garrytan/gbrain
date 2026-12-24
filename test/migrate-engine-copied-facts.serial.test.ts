/**
 * `gbrain migrate`'s legacy copier: every reader gets the same rows after the
 * move as before it, and nothing stored is lost. The same on Postgres 16:
 * test/e2e/migrate-engine-copied-facts-postgres.test.ts.
 */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrateEngine } from '../src/commands/migrate-engine.ts';
import { loadConfigFileOnly, saveConfig } from '../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { drainProjections, queuePageProjection } from '../src/core/page-state/projections.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
import { afterNewConcept, confirmedText, goneFactId, LEFT_BEHIND, lowerFactsDuringMove, newFactId, readAsEveryone, seedConfirmedPagesWithAgentFacts, seedRelatedRows, seedTakesAndFiles, seedTrustedFacts, seedTrustedPages, seedWholeBrainMark, setPageTrust, storedRows, takesAndFiles, trustOfFacts, trustOfPages } from './helpers/migrate-copied-facts.ts';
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
  ['confirmed', "DO $$ BEGIN PERFORM set_config('gbrain.write_trust_promotion', 'user_confirmed', true); UPDATE facts SET trust_tier = 'user_confirmed'; END $$", []],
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
  expect(await onTarget(trustOfFacts)).toEqual(await trustOfFacts(source));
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

test('every fact keeps its level of trust and where it came from', async () => {
  await seedTrustedFacts(source);
  const before = await trustOfFacts(source);
  expect(before.map((fact) => fact.trust_tier)).toEqual(before.map((fact) => fact.fact));
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(trustOfFacts)).toEqual(before);
}, 180_000);

test('a level of trust the new database does not know becomes the lowest one', async () => {
  await about('notes/kept');
  await source.executeRaw(`DO $$ DECLARE name text; BEGIN
    FOR name IN SELECT conname FROM pg_constraint WHERE conrelid = 'facts'::regclass AND pg_get_constraintdef(oid) LIKE '%trust_tier%' LOOP EXECUTE format('ALTER TABLE facts DROP CONSTRAINT %I', name); END LOOP;
    ALTER TABLE facts DISABLE TRIGGER USER;
    UPDATE facts SET trust_tier = 'from_a_newer_version';
  END $$`);
  await interruptedAtSwitch();
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect((await onTarget(trustOfFacts)).map((fact) => fact.trust_tier)).toEqual(['external_untrusted']);
}, 180_000);

test('a brain with only facts goes on after an interrupted run', async () => {
  await about('notes/kept');
  await about('notes/other');
  await interruptedAtSwitch();
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect((await onTarget(storedRows)).facts).toEqual((await storedRows(source)).facts);
}, 180_000);

const settingsOf = (engine: PGLiteEngine) => engine.executeRaw("SELECT key, value FROM config WHERE key NOT IN ('engine', 'write_gate.scan_baseline', 'trust.backfill_completed_at', 'migrate.copy_run') ORDER BY key");
test.each([['the next run', []], ['--force', ['--force']]] as Array<[string, string[]]>)('settings and old page names removed since an interrupted run are gone from the target after %s', async (_how, extra) => {
  for (const slug of ['notes/kept', 'notes/stops-here']) await source.putPage(slug, note());
  await source.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'notes/old', 'notes/kept'), ('default', 'notes/older', 'notes/kept')");
  for (const [key, value] of [['search.remote_private_pages', 'visible'], ['facts.default_visibility', 'world'], ['mcp.publish_skills', 'true']] as const) await source.setConfig(key, value);
  await interruptedAt('notes/stops-here');
  await onTarget((target) => target.setConfig('test.only_there', 'kept'));
  for (const key of ['search.remote_private_pages', 'facts.default_visibility']) await source.unsetConfig(key);
  await source.executeRaw("DELETE FROM slug_aliases WHERE alias_slug = 'notes/old'");
  expect(await migrate(...extra)).toEqual({ exit: 0, engine: 'pglite' });
  await onTarget(async (target) => {
    const settings = await settingsOf(target);
    expect(settings).toContainEqual({ key: 'test.only_there', value: 'kept' });
    expect(settings.filter((row) => row.key !== 'test.only_there')).toEqual(await settingsOf(source));
    expect(await target.executeRaw('SELECT alias_slug FROM slug_aliases')).toEqual([{ alias_slug: 'notes/older' }]);
  });
}, 240_000);

const linksAndEntries = (engine: PGLiteEngine) => engine.executeRaw(`SELECT 'link ' || l.link_source || ' ' || l.context AS row FROM links l UNION ALL SELECT 'entry ' || summary FROM timeline_entries ORDER BY 1`);
const eventEntry = (summary: string, day = 2) => `INSERT INTO timeline_entries (page_id, event_page_id, date, source, summary, detail)
  SELECT k.id, e.id, '2026-01-0${day}', 'life-chronicle:event:notes/event', '${summary}', '' FROM pages k, pages e WHERE k.slug = 'notes/kept' AND e.slug = 'notes/event'`;
async function seedLinks(): Promise<void> {
  for (const slug of ['notes/event', 'notes/kept', 'notes/stops-here']) await source.putPage(slug, note());
  for (const origin of ['manual', 'citation-graph', 'markdown']) await source.addLink('notes/kept', 'notes/event', `copied ${origin}`, 'mentions', origin);
  await source.addLink('notes/kept', 'notes/stops-here', 'to the page that fails', 'mentions', 'manual');
  await source.executeRaw(eventEntry('copied entry'));
  await about('notes/kept');
}

test.each([
  ['a link', (target: PGLiteEngine) => target.addLink('notes/event', 'notes/kept', 'only there', 'mentions', 'manual'), 'such as on notes/event'],
  ['a link a tool made', (target: PGLiteEngine) => target.addLink('notes/kept', 'notes/event', 'only there', 'cites', 'citation-graph'), 'such as on notes/kept'],
  ['an entry that belongs to an event page', (target: PGLiteEngine) => target.executeRaw(eventEntry('only there', 3)), 'such as on notes/kept'],
] as Array<[string, (target: PGLiteEngine) => Promise<unknown>, string]>)('%s added only on the target stops the retry and stays there', async (_what, add, named) => {
  await seedLinks();
  await interruptedAt('notes/stops-here');
  await onTarget(add);
  const held = await onTarget(linksAndEntries);
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(output.join('\n')).toContain('The new database has 1 link(s) or event entries that this brain doesn\'t have, ' + named);
  expect(await onTarget(linksAndEntries)).toEqual(held);
  expect(await migrate('--force')).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(linksAndEntries)).toEqual(await linksAndEntries(source));
}, 240_000);

const setTrust = (engine: PGLiteEngine, tier: string) => engine.transaction(async (tx) => {
  await tx.executeRaw("SELECT set_config('gbrain.write_trust_promotion', 'user_confirmed', true)");
  await tx.executeRaw('UPDATE facts SET trust_tier = $1', [tier]);
});
const levels = async (engine: PGLiteEngine) => (await trustOfFacts(engine)).map((fact) => fact.trust_tier);
test.each([
  ['confirmed', 'agent_written', 'user_confirmed', async () => {}],
  ['trusted less', 'user_confirmed', 'agent_written', async () => {}],
  ['confirmed, on a brain from before trust levels,', 'unknown', 'user_confirmed', async () => { for (const change of ['DISABLE TRIGGER USER', 'DROP COLUMN trust_tier CASCADE']) await source.executeRaw(`ALTER TABLE facts ${change}`); }],
] as Array<[string, string, string, () => Promise<unknown>]>)('a fact %s only on the target stops the retry and stays that way', async (_what, before, after, age) => {
  await seedLinks();
  await setTrust(source, before);
  await age();
  await interruptedAt('notes/stops-here');
  expect(await onTarget(levels)).toEqual([before]);
  await onTarget((target) => setTrust(target, after));
  await expect(migrate()).rejects.toThrow('facts table has 1 row');
  expect(await onTarget(levels)).toEqual([after]);
}, 180_000);

test.each([['more', 'agent_written', 'user_confirmed'], ['less', 'user_confirmed', 'external_untrusted']])('a fact trusted %s on this brain since an interrupted run arrives as it is now', async (_how, before, after) => {
  await seedLinks();
  await setTrust(source, before);
  await interruptedAt('notes/stops-here');
  await setTrust(source, after);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(levels)).toEqual([after]);
}, 180_000);

test('a setting or old page name changed on the target stays when this brain removed its own', async () => {
  for (const slug of ['notes/kept', 'notes/stops-here']) await source.putPage(slug, note());
  await source.setConfig('mcp.publish_skills', 'true');
  await source.setConfig('facts.default_visibility', 'world');
  await source.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'notes/old', 'notes/kept')");
  await interruptedAt('notes/stops-here');
  await onTarget(async (target) => {
    await target.setConfig('mcp.publish_skills', 'false');
    await target.executeRaw("UPDATE slug_aliases SET canonical_slug = 'notes/stops-here'");
  });
  for (const key of ['mcp.publish_skills', 'facts.default_visibility']) await source.unsetConfig(key);
  await source.executeRaw('DELETE FROM slug_aliases');
  await interruptedAt('notes/stops-here');
  expect(await onTarget((target) => target.getConfig('facts.default_visibility'))).toBeNull();
  await onTarget((target) => target.setConfig('facts.default_visibility', 'world'));
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  await onTarget(async (target) => {
    expect(await target.getConfig('mcp.publish_skills')).toBe('false');
    expect(await target.getConfig('facts.default_visibility')).toBe('world');
    expect(await target.executeRaw('SELECT canonical_slug FROM slug_aliases')).toEqual([{ canonical_slug: 'notes/stops-here' }]);
  });
}, 240_000);

/** A first run that gets everything across and then stops, because a page changed on the source at the very end. */
async function interruptedAtSwitch(): Promise<void> {
  const run = source.executeRaw;
  source.executeRaw = async function (this: PGLiteEngine, ...call: Parameters<typeof run>) {
    if (/FROM loop_suppressions/.test(call[0])) { source.executeRaw = run; await source.putPage('notes/late', note()); }
    return run.apply(this, call);
  } as typeof run;
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(source.executeRaw).toBe(run);
}

test('links and entries added and removed on this brain since do not stop the retry', async () => {
  await seedLinks();
  await source.putPage('notes/late', { ...note(), compiled_truth: 'see [[notes/kept]] and [the event](notes/event)' });
  await interruptedAtSwitch();
  await source.executeRaw("DELETE FROM links WHERE context = 'copied manual'");
  await source.executeRaw("DELETE FROM timeline_entries WHERE summary = 'copied entry'");
  await source.addLink('notes/event', 'notes/kept', 'added later', 'mentions', 'manual');
  await source.executeRaw(eventEntry('added later'));
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(linksAndEntries)).toEqual(await linksAndEntries(source));
}, 240_000);

test('a run whose target is gone copies everything again', async () => {
  await seedLinks();
  await interruptedAt('notes/stops-here');
  rmSync(join(root, 'target'), { recursive: true, force: true });
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(storedRows)).toEqual(await storedRows(source));
}, 180_000);

test('a page edited since an interrupted run arrives as it is now', async () => {
  await seedLinks();
  await interruptedAt('notes/stops-here');
  await source.putPage('notes/kept', { ...note(), compiled_truth: 'the second version' });
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(async (target) => (await target.getPage('notes/kept'))?.compiled_truth)).toBe('the second version');
}, 180_000);

test('every page keeps its level of trust and where it came from, a deleted one too', async () => {
  await seedTrustedPages(source);
  const before = await trustOfPages(source);
  expect(before.confirmed).toEqual(['notes/user_confirmed']);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(trustOfPages)).toEqual(before);
}, 180_000);

test.each(['external_untrusted', 'operator_curated'])('a page whose trust becomes %s on this brain while the move runs stops the switch, and the next run brings it along', async (tier) => {
  await source.putPage('notes/kept', note());
  await setPageTrust(source, 'notes/kept', 'agent_written');
  await drainProjections(source);
  const run = source.executeRaw;
  source.executeRaw = async function (this: PGLiteEngine, ...call: Parameters<typeof run>) {
    if (/'slug', slug, 'hash'/.test(call[0])) { source.executeRaw = run; const rows = await run.apply(this, call); await setPageTrust(source, 'notes/kept', tier); return rows; }
    return run.apply(this, call);
  } as typeof run;
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(source.executeRaw).toBe(run);
  expect(output.join('\n')).toContain('the trust of a page changed on this brain while the move ran');
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(pageLevels)).toEqual({ 'notes/kept': tier });
  expect(await onTarget((target) => target.executeRaw('SELECT slug FROM page_projection_jobs'))).toEqual([]);
}, 180_000);

const pageLevels = async (engine: PGLiteEngine) => Object.fromEntries((await engine.executeRaw<{ slug: string; trust_tier: string }>('SELECT slug, trust_tier FROM pages ORDER BY slug')).map((row) => [row.slug, row.trust_tier]));

test('after an interrupted run, text or trust that only the target has keeps its own level, unless this brain trusts the page less', async () => {
  const levels = { 'notes/confirmed-there': 'unknown', 'notes/distrusted-there': 'user_confirmed', 'notes/edited-there': 'user_confirmed', 'notes/lowered-here': 'user_confirmed', 'notes/stops-here': 'agent_written' };
  for (const [slug, tier] of Object.entries(levels)) { await source.putPage(slug, note()); if (tier !== 'unknown') await setPageTrust(source, slug, tier); }
  await interruptedAt('notes/stops-here');
  await setPageTrust(source, 'notes/lowered-here', 'external_untrusted');
  await onTarget(async (target) => {
    await target.putPage('notes/edited-there', { ...note(), compiled_truth: 'text nobody confirmed' });
    await setPageTrust(target, 'notes/confirmed-there', 'user_confirmed');
    await setPageTrust(target, 'notes/distrusted-there', 'external_untrusted');
    await setPageTrust(target, 'notes/lowered-here', 'user_confirmed');
  });
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(pageLevels)).toEqual({ 'notes/confirmed-there': 'user_confirmed', 'notes/distrusted-there': 'external_untrusted', 'notes/edited-there': 'unknown', 'notes/lowered-here': 'external_untrusted', 'notes/stops-here': 'agent_written' });
}, 240_000);

test('facts an agent wrote on a confirmed page stay marked in search, and the page itself stays found', async () => {
  await seedConfirmedPagesWithAgentFacts(source);
  const before = await confirmedText(source);
  expect(before).toMatchObject({ approval: ['notes/long', 'notes/short'], zebra: [], waiting: 0 });
  expect(before.chunks.length).toBeGreaterThan(5);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(confirmedText)).toEqual(before);
}, 180_000);

test.each(['agent_written', 'external_untrusted'])('facts lowered to %s while the move runs are not served as confirmed after the next run', async (tier) => {
  await lowerFactsDuringMove(source, tier);
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  const before = await confirmedText(source);
  expect(before).toMatchObject({ approval: ['notes/long', 'notes/short'], zebra: [], waiting: 0 });
  expect((await onTarget(confirmedText)).zebra).toEqual(['notes/long', 'notes/short']);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(confirmedText)).toEqual(before);
}, 240_000);

test('trust that changed here since an interrupted run arrives as it is now, a higher level too', async () => {
  await seedConfirmedPagesWithAgentFacts(source);
  await setPageTrust(source, 'notes/short', 'agent_written');
  await queuePageProjection(source, 'default', 'notes/short', 'trust_tier_changed');
  for (const slug of ['notes/kept-there', 'notes/no-longer-known']) { await source.putPage(slug, note()); await setPageTrust(source, slug, 'agent_written'); }
  for (const slug of ['notes/forgotten-there', 'notes/missing-there', 'notes/rewritten', 'notes/tagged', 'notes/gone']) { await source.putPage(slug, note()); await setPageTrust(source, slug, 'user_confirmed'); }
  await source.softDeletePage('notes/gone');
  await setPageTrust(source, 'notes/gone', 'user_confirmed');
  await drainProjections(source);
  const run = source.executeRaw;
  source.executeRaw = async function (this: PGLiteEngine, ...call: Parameters<typeof run>) {
    if (/'slug', slug, 'hash'/.test(call[0])) { source.executeRaw = run; await about('notes/late'); }
    return run.apply(this, call);
  } as typeof run;
  expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
  expect(source.executeRaw).toBe(run);
  expect(await onTarget(pageLevels)).toMatchObject({ 'notes/short': 'agent_written', 'notes/long': 'user_confirmed' });
  await onTarget(async (target) => { await setPageTrust(target, 'notes/kept-there', 'external_untrusted'); await setPageTrust(target, 'notes/forgotten-there', 'unknown'); await target.executeRaw("DELETE FROM pages WHERE slug = 'notes/missing-there'"); });
  await source.putPage('notes/rewritten', { ...note(), compiled_truth: 'a second version' });
  await setPageTrust(source, 'notes/rewritten', 'user_confirmed');
  await source.addTag('notes/tagged', 'new-tag');
  await setPageTrust(source, 'notes/no-longer-known', 'unknown');
  await setPageTrust(source, 'notes/short', 'user_confirmed');
  await queuePageProjection(source, 'default', 'notes/short', 'trust_tier_changed');
  await drainProjections(source);
  const before = await confirmedText(source);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  expect(await onTarget(pageLevels)).toEqual({ 'notes/short': 'user_confirmed', 'notes/long': 'user_confirmed', 'notes/kept-there': 'external_untrusted', 'notes/no-longer-known': 'unknown', 'notes/forgotten-there': 'unknown', 'notes/missing-there': 'user_confirmed',
    'notes/rewritten': 'user_confirmed', 'notes/tagged': 'user_confirmed', 'notes/gone': 'user_confirmed' });
  expect(await onTarget(confirmedText)).toEqual(before);
}, 240_000);

test('a new fact never gets the number of one that was deleted for good, also after a second move', async () => {
  await about('notes/kept');
  const gone = await goneFactId(source);
  expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  const first = targetPath;
  targetPath = join(root, 'next', 'brain.pglite');
  const middle = new PGLiteEngine(), original = source;
  await middle.connect({ database_path: first });
  try {
    source = middle;
    await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => saveConfig({ engine: 'postgres', database_url: 'postgresql://unused/guard-only' }));
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  } finally { source = original; await middle.disconnect(); }
  expect(await onTarget(newFactId)).toBeGreaterThan(gone);
}, 240_000);
