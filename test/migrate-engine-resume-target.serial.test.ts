/**
 * A resumed `gbrain migrate` (#13314, #13345). The manifest of an interrupted
 * run used to be trusted by page name alone, so a target that was gone, or a
 * page edited or deleted since, still counted as copied and the brain switched
 * to an incomplete or outdated copy. A resume now continues only when nothing
 * it relies on has changed; otherwise it refuses and changes neither brain.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrateEngine } from '../src/commands/migrate-engine.ts';
import { loadConfigFileOnly, saveConfig } from '../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const note = (body: string) => ({ type: 'note', title: 'Note', compiled_truth: body, timeline: '', frontmatter: {} });
const originalGetRawData = PGLiteEngine.prototype.getRawData;

describe('gbrain migrate continues only when the target is still what the first run left', () => {
  let root: string, home: string, targetPath: string, manifestPath: string, source: PGLiteEngine;
  let output: string[], spies: Array<{ mockRestore(): void }>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-migrate-resume-'));
    home = join(root, 'home');
    targetPath = join(root, 'target', 'brain.pglite');
    manifestPath = join(home, '.gbrain', 'migrate-manifest.json');
    source = new PGLiteEngine();
    await source.connect({});
    await source.initSchema();
    for (const slug of ['notes/kept', 'notes/edited', 'notes/deleted']) await source.putPage(slug, note(`first ${slug}`));
    await source.addTag('notes/edited', 'old-tag');
    await source.putPage('notes/fails-once', note('fails once'));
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

  /** A first run in which one page fails: the others are copied, the manifest stays, the brain does not switch. */
  const interruptedRun = () => interruptedRunKeeping();
  async function interruptedRunKeeping(...more: string[]) {
    PGLiteEngine.prototype.getRawData = async function (this: PGLiteEngine, slug: string, ...rest: [string?, { sourceId?: string }?]) {
      if (slug === 'notes/fails-once') throw new Error('simulated interruption');
      return originalGetRawData.call(this, slug, ...rest);
    } as typeof originalGetRawData;
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    PGLiteEngine.prototype.getRawData = originalGetRawData;
    expect(JSON.parse(readFileSync(manifestPath, 'utf8')).completed_slugs.sort()).toEqual(['notes/deleted', 'notes/edited', 'notes/kept', ...more.map((slug) => (slug.includes('::') ? `default::${slug}` : slug))].sort());
    output.length = 0;
  }

  async function onTarget<T>(use: (target: PGLiteEngine) => Promise<T>): Promise<T> {
    const target = new PGLiteEngine();
    await target.connect({ database_path: targetPath });
    try { return await use(target); } finally { await target.disconnect(); }
  }
  const targetSlugs = () => onTarget(async (target) => (await target.listAllPageRefs()).map((page) => page.slug).sort());

  test('a target that is gone is copied again in full', async () => {
    await interruptedRun();
    rmSync(join(root, 'target'), { recursive: true, force: true });
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    expect(await targetSlugs()).toEqual(['notes/deleted', 'notes/edited', 'notes/fails-once', 'notes/kept']);
    expect(existsSync(manifestPath)).toBe(false);
  }, 180_000);

  test('nothing changed: the retry copies only the page that failed', async () => {
    await source.addTag('notes/fails-once', 'landed-before-the-failure');
    await interruptedRun();
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    expect(output.join('\n')).toContain('Migrating 1 pages (4 total, 3 already done)');
    expect(await onTarget((target) => target.getTags('notes/fails-once'))).toEqual(['landed-before-the-failure']);
  }, 180_000);

  /** The retry refuses, names the page and changes nothing on the target; --force then copies the source as it is now. */
  async function expectRefused(...named: string[]) {
    const before = await onTarget((target) => target.executeRaw('SELECT id, slug, compiled_truth, updated_at FROM pages ORDER BY id'));
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    for (const text of ['Cannot continue the interrupted migration', '--force', ...named]) expect(output.join('\n')).toContain(text);
    expect(await onTarget((target) => target.executeRaw('SELECT id, slug, compiled_truth, updated_at FROM pages ORDER BY id'))).toEqual(before);
    expect(await migrate('--force')).toEqual({ exit: 0, engine: 'pglite' });
  }

  test('a page edited on the source since', async () => {
    await interruptedRun();
    await source.putPage('notes/edited', note('second version'));
    await expectRefused('edited or deleted on the source', '"notes/edited"');
    expect(await onTarget(async (target) => (await target.getPage('notes/edited'))?.compiled_truth)).toBe('second version');
  }, 180_000);

  test('a page deleted on the source since', async () => {
    await interruptedRun();
    await source.softDeletePage('notes/deleted');
    await expectRefused('edited or deleted on the source', '"notes/deleted"');
    expect(await targetSlugs()).toEqual(['notes/edited', 'notes/fails-once', 'notes/kept']);
  }, 180_000);

  test('a page that failed halfway and was then deleted on the source', async () => {
    await interruptedRun();
    await source.softDeletePage('notes/fails-once');
    await expectRefused('not on it', '"notes/fails-once"');
  }, 180_000);

  test('a page that failed halfway and was then corrected on the source leaves none of its old tags behind', async () => {
    await source.addTag('notes/fails-once', 'old-private-tag');
    await interruptedRun();
    await source.removeTag('notes/fails-once', 'old-private-tag');
    await source.putPage('notes/fails-once', note('corrected'));
    await expectRefused('differ from the source', '"notes/fails-once"');
    await onTarget(async (target) => {
      expect((await target.getPage('notes/fails-once'))?.compiled_truth).toBe('corrected');
      expect(await target.getTags('notes/fails-once')).toEqual([]);
    });
  }, 180_000);

  test('a source restored from an older backup, or emptied, never takes the newer notes off the target', async () => {
    await interruptedRun();
    for (const lost of ["slug = 'notes/kept'", 'true']) {
      await source.executeRaw(`DELETE FROM pages WHERE ${lost}`);
      expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
      expect(output.join('\n')).toContain('"notes/kept"');
      expect(await targetSlugs()).toEqual(['notes/deleted', 'notes/edited', 'notes/fails-once', 'notes/kept']);
    }
  }, 180_000);

  test('a tag, a dated entry or a chunk comment added since, with the page itself unchanged', async () => {
    await source.upsertChunks('notes/deleted', [{ chunk_index: 0, chunk_text: 'chunk', chunk_source: 'compiled_truth', doc_comment: 'before' }]);
    await interruptedRun();
    await source.addTag('notes/kept', 'added-later');
    await source.addTimelineEntry('notes/edited', { date: '2026-01-02', source: 'test', summary: 'Added later', detail: '' });
    await source.executeRaw("UPDATE content_chunks SET doc_comment = 'after' WHERE doc_comment = 'before'");
    await expectRefused('3 copied page(s)', '"notes/kept"', '"notes/edited"', '"notes/deleted"');
    await onTarget(async (target) => {
      expect(await target.getTags('notes/kept')).toEqual(['added-later']);
      expect((await target.getTimeline('notes/edited')).map((entry) => entry.summary)).toEqual(['Added later']);
    });
  }, 180_000);

  test('a manifest from an older version, which recorded only names', async () => {
    await interruptedRun();
    const { copied_pages: _dropped, ...older } = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify(older));
    await expectRefused('older gbrain version');
  }, 180_000);

  test('another brain at the same path keeps its notes', async () => {
    await interruptedRun();
    rmSync(join(root, 'target'), { recursive: true, force: true });
    await onTarget(async (target) => { await target.initSchema(); await target.putPage('diary/other-brain', note('not from this migration')); });
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    expect(await targetSlugs()).toEqual(['diary/other-brain']);
  }, 180_000);

  test('a note written into the half-copied target', async () => {
    await interruptedRun();
    await onTarget((target) => target.putPage('notes/written-there', note('only here')));
    await expectRefused('not on it', '"notes/written-there"');
  }, 180_000);

  test('a copied page edited on the target, also when the source deleted it', async () => {
    await interruptedRun();
    await onTarget((target) => target.putPage('notes/edited', note('only on the target')));
    await source.softDeletePage('notes/edited');
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    expect(await onTarget(async (target) => (await target.getPage('notes/edited'))?.compiled_truth)).toBe('only on the target');
    await source.restorePage('notes/edited');
    output.length = 0;
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    expect(await onTarget(async (target) => (await target.getPage('notes/edited'))?.compiled_truth)).toBe('only on the target');
  }, 180_000);

  test('a page the first run did not reach, written on the target under the same name', async () => {
    await interruptedRun();
    await source.putPage('notes/new', note('from the source'));
    await onTarget((target) => target.putPage('notes/new', note('from the target')));
    await expectRefused('differ from the source', '"notes/new"');
  }, 180_000);

  test.each([
    ['an entry added to a page the first run did not reach', async (target: PGLiteEngine): Promise<void> => {
      await source.putPage('notes/new', note('same'));
      const [{ created_at, updated_at }] = await source.executeRaw<{ created_at: string; updated_at: string }>("SELECT created_at, updated_at FROM pages WHERE slug = 'notes/new'");
      await target.putPage('notes/new', note('same'));
      await target.executeRaw("UPDATE pages SET created_at = $1, updated_at = $2 WHERE slug = 'notes/new'", [created_at, updated_at]);
      await target.addTimelineEntry('notes/new', { date: '2026-01-02', source: 'test', summary: 'Only here', detail: '' });
    }, 'notes/new'],
    ['a copied page put back to an older version', async (target: PGLiteEngine) => {
      await target.executeRaw("UPDATE pages SET compiled_truth = 'older', updated_at = now() WHERE slug = 'notes/kept'");
    }, 'notes/kept'],
    ['a tag added to a copied page', (target: PGLiteEngine) => target.addTag('notes/kept', 'only-here'), 'notes/kept'],
    ['a fact', async (target: PGLiteEngine) => { await target.insertFact({ fact: 'synthetic fact only here', kind: 'fact', source: 'test', visibility: 'world' }, { source_id: 'default' }); }, 'facts table has 1 row(s)'],
    ['a muted sender', (target: PGLiteEngine) => target.executeRaw("INSERT INTO loop_suppressions (source_id, kind, value) VALUES ('default', 'sender', 'alice@example.com')"), 'loop_suppressions table has 1 row(s)'],
    ['a link made by hand', (target: PGLiteEngine) => target.addLink('notes/kept', 'notes/edited', 'why they belong together', 'mentions', 'manual'), 'links table has 1 row(s)'],
    ['a link a tool made under its own name', (target: PGLiteEngine) => target.addLink('notes/kept', 'notes/edited', '', 'mentions', 'citation-graph'), 'links table has 1 row(s)'],
    ['an entry that belongs to an event page', (target: PGLiteEngine) => target.executeRaw(`INSERT INTO timeline_entries (page_id, event_page_id, date, source, summary, detail)
      SELECT k.id, e.id, '2026-01-02', 'life-chronicle:event:notes/edited', 'Only here', '' FROM pages k, pages e WHERE k.slug = 'notes/kept' AND e.slug = 'notes/edited'`), 'timeline_entries table has 1 row(s)'],
    ['a copied fact confirmed by its owner', (target: PGLiteEngine) => target.executeRaw(`DO $$ BEGIN
      PERFORM set_config('gbrain.write_trust_promotion', 'user_confirmed', true);
      UPDATE facts SET trust_tier = 'user_confirmed';
    END $$`), 'facts table has 1 row(s)'],
    ['a copied fact made private', (target: PGLiteEngine) => target.executeRaw("UPDATE facts SET visibility = 'private'"), 'facts table has 1 row(s)'],
  ])('%s, only on the target', async (_what, write, named) => {
    if (named.startsWith('facts')) await source.insertFact({ fact: 'synthetic copied fact', kind: 'fact', source: 'test', visibility: 'world' }, { source_id: 'default' });
    await interruptedRun();
    await onTarget<unknown>(write);
    await expectRefused(named);
  }, 180_000);

  test('a brain with only facts that replaced the target keeps them, whatever the manifest says', async () => {
    await interruptedRun();
    writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf8')), completed_slugs: [], copied_pages: undefined }));
    rmSync(join(root, 'target'), { recursive: true, force: true });
    await onTarget(async (target) => { await target.initSchema(); await target.insertFact({ fact: 'synthetic fact only here', kind: 'fact', source: 'test' }, { source_id: 'default' }); });
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    expect(await onTarget((target) => target.executeRaw('SELECT fact FROM facts'))).toEqual([{ fact: 'synthetic fact only here' }]);
  }, 180_000);

  test('everything else the first run copied does not block the retry', async () => {
    const older = await source.insertFact({ fact: 'synthetic older fact', kind: 'fact', source: 'test', visibility: 'world', valid_from: new Date('2026-01-02T03:04:05.678Z') }, { source_id: 'default' });
    const newer = await source.insertFact({ fact: 'synthetic newer fact', kind: 'fact', source: 'test' }, { source_id: 'default' });
    await source.executeRaw('UPDATE facts SET superseded_by = $1, expired_at = now() WHERE id = $2', [newer.id, older.id]);
    await source.executeRaw(`DO $$ BEGIN
      PERFORM set_config('gbrain.write_trust_tier', 'operator_curated', true), set_config('gbrain.write_origin', '{"op": "remember"}', true),
        set_config('gbrain.write_principal_kind', 'local_cli', true), set_config('gbrain.write_principal_id', 'owner', true);
      INSERT INTO facts (source_id, fact, kind, source) VALUES ('default', 'synthetic attributed fact', 'fact', 'test');
      UPDATE facts SET superseded_by = (SELECT max(id) FROM facts), expired_at = now() WHERE fact = 'synthetic older fact';
    END $$`);
    await source.executeRaw("INSERT INTO loop_suppressions (source_id, kind, value) VALUES ('default', 'sender', 'alice@example.com')");
    await source.executeRaw(`INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, evidence, detector, confidence) VALUES ('default', 'k1', 'decision_pending', 'synthetic loop', '[{"b": 1.50, "a": "x"}]', 'manual', 0.7)`);
    await source.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
      SELECT source_id, slug, id, 'scan.pdf', 'notes/kept/scan.pdf', 'application/pdf', 10, 'sha256:synthetic', '{"b": 1, "a": [1, 2]}' FROM pages WHERE slug = 'notes/kept'`);
    await source.executeRaw('ALTER TABLE files ALTER COLUMN metadata DROP NOT NULL');
    await source.executeRaw("INSERT INTO files (source_id, filename, storage_path, content_hash, metadata) VALUES ('default', 'old.pdf', 'old.pdf', 'sha256:synthetic-old', NULL)");
    for (const linkSource of ['manual', 'citation-graph', 'markdown']) await source.addLink('notes/kept', 'notes/edited', 'why', 'mentions', linkSource);
    await source.addLink('notes/edited', 'notes/fails-once', 'to the page that fails', 'mentions', 'manual');
    await source.executeRaw(`INSERT INTO timeline_entries (page_id, event_page_id, date, source, summary, detail)
      SELECT k.id, e.id, '2026-01-02', 'life-chronicle:event:notes/edited', 'Event', '' FROM pages k, pages e WHERE k.slug = 'notes/kept' AND e.slug = 'notes/edited'`);
    await interruptedRun();
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    const counts = 'SELECT (SELECT count(*)::int FROM facts) AS facts, (SELECT count(*)::int FROM open_loops) AS loops, (SELECT count(*)::int FROM loop_suppressions) AS mutes, (SELECT count(*)::int FROM files) AS files, (SELECT count(*)::int FROM links) AS links, (SELECT count(*)::int FROM timeline_entries) AS entries';
    expect(await onTarget((target) => target.executeRaw(counts))).toEqual([{ facts: 3, loops: 1, mutes: 1, files: 2, links: 4, entries: 1 }]);
  }, 180_000);

  test('a run that stopped before it restored which fact replaced which does not block the retry', async () => {
    const older = await source.insertFact({ fact: 'synthetic older fact', kind: 'fact', source: 'test' }, { source_id: 'default' });
    const newer = await source.insertFact({ fact: 'synthetic newer fact', kind: 'fact', source: 'test' }, { source_id: 'default' });
    await source.executeRaw('UPDATE facts SET superseded_by = $1 WHERE id = $2', [newer.id, older.id]);
    const executeRaw = PGLiteEngine.prototype.executeRaw;
    let opened: PGLiteEngine | undefined;
    PGLiteEngine.prototype.executeRaw = function (this: PGLiteEngine, sql: string, ...rest: unknown[]) {
      if (sql.startsWith('UPDATE facts SET superseded_by')) { opened = this; throw new Error('simulated interruption'); }
      return executeRaw.call(this, sql, ...rest as []);
    } as typeof executeRaw;
    try { await expect(migrate()).rejects.toThrow('simulated interruption'); } finally { PGLiteEngine.prototype.executeRaw = executeRaw; }
    await opened?.disconnect();
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    expect(await onTarget((target) => target.executeRaw('SELECT superseded_by::int AS by FROM facts WHERE id = $1', [older.id]))).toEqual([{ by: Number(newer.id) }]);
  }, 180_000);

  test('chunks the source has cleared since the page failed do not stay on the target', async () => {
    await source.upsertChunks('notes/fails-once', [{ chunk_index: 0, chunk_text: 'old private chunk', chunk_source: 'compiled_truth' }]);
    await interruptedRun();
    await source.upsertChunks('notes/fails-once', []);
    await expectRefused('differ from the source', '"notes/fails-once"');
    expect(await onTarget((target) => target.executeRaw("SELECT chunk_text FROM content_chunks WHERE chunk_text = 'old private chunk'"))).toEqual([]);
  }, 180_000);

  test('a page without a stored content hash that failed halfway does not block the retry', async () => {
    await source.executeRaw("UPDATE pages SET content_hash = NULL WHERE slug = 'notes/fails-once'");
    await interruptedRun();
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
  }, 180_000);

  test('page names that JavaScript objects already use are recorded like any other', async () => {
    for (const slug of ['constructor', '__proto__']) await source.putPage(slug, note(slug));
    await interruptedRunKeeping('constructor', '__proto__');
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    expect(output.join('\n')).toContain('Migrating 1 pages (6 total, 5 already done)');
  }, 180_000);

  test.each([['search.remote_private_pages', 'visible'], ['access.requester_scope_enforce', 'false'], ['facts.default_visibility', 'world'], ['mcp.publish_skills', 'true']])('%s, removed on the source since, keeps the brain where it is', async (key, value) => {
    await source.executeRaw('INSERT INTO config (key, value) VALUES ($1, $2)', [key, value]);
    await interruptedRun();
    await source.executeRaw('DELETE FROM config WHERE key = $1', [key]);
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    expect(output.join('\n')).toContain(`the target has the setting ${key} and the source does not`);
  }, 180_000);

  test('two pages whose names look the same with their source in front are kept apart', async () => {
    await source.executeRaw("INSERT INTO sources (id, name) VALUES ('team', 'Team')");
    await source.putPage('team::plan', note('default source'));
    await interruptedRunKeeping('team::plan');
    await source.putPage('plan', note('team source'), { sourceId: 'team' });
    expect(await migrate()).toEqual({ exit: 0, engine: 'pglite' });
    await onTarget(async (target) => {
      expect((await target.getPage('team::plan', { sourceId: 'default' }))?.compiled_truth).toBe('default source');
      expect((await target.getPage('plan', { sourceId: 'team' }))?.compiled_truth).toBe('team source');
    });
  }, 180_000);

  test.each([['added', 'notes/late'], ['edited', 'notes/kept']])('a page %s on the source during the copy keeps the brain where it is', async (_how, slug) => {
    let done = false;
    PGLiteEngine.prototype.getRawData = async function (this: PGLiteEngine, ...call: Parameters<typeof originalGetRawData>) {
      const rows = await originalGetRawData.apply(this, call);
      if (!done && this === source && call[0] === 'notes/kept') { done = true; await source.putPage(slug, note('written during the copy')); }
      return rows;
    } as typeof originalGetRawData;
    expect(await migrate()).toEqual({ exit: 1, engine: 'postgres' });
    PGLiteEngine.prototype.getRawData = originalGetRawData;
    expect(output.join('\n')).toContain('NOT switched: the target does not match the source');
    expect(output.join('\n')).toContain(slug);
  }, 180_000);
});
