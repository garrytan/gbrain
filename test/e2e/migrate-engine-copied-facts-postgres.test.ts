/** test/migrate-engine-copied-facts.serial.test.ts on real Postgres, in both directions of the legacy copier. */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrateEngine } from '../../src/commands/migrate-engine.ts';
import { loadConfigFileOnly, saveConfig } from '../../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { afterNewConcept, confirmedText, goneFactId, LEFT_BEHIND, lowerFactsDuringMove, newFactId, readAsEveryone, seedConfirmedPagesWithAgentFacts, seedRelatedRows, seedTakesAndFiles, seedTrustedFacts, seedTrustedPages, seedWholeBrainMark, storedRows, takesAndFiles, trustOfFacts, trustOfPages } from '../helpers/migrate-copied-facts.ts';
import { seedTakes } from '../helpers/migrate-takes-fixture.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';
import { hasDatabase } from './helpers.ts';

const DB_URL = process.env.DATABASE_URL ?? '';

(hasDatabase() ? describe : describe.skip)('gbrain migrate copies facts on Postgres 16', () => {
  let brain: Awaited<ReturnType<typeof isolatedPersistencePostgres>> | undefined, local: PGLiteEngine | undefined, root: string;

  beforeAll(() => { assertSafeE2eDatabaseUrl(DB_URL); });
  afterEach(async () => {
    await local?.disconnect();
    await brain?.close();
    brain = undefined;
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    rmSync(root, { recursive: true, force: true });
  });
  afterAll(async () => { await brain?.close(); });

  const move = async (source: BrainEngine, down: boolean) => {
    const home = join(root, 'home');
    return withEnv({ GBRAIN_HOME: home, HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      saveConfig(down ? { engine: 'postgres', database_url: brain!.databaseUrl } : { engine: 'pglite', database_path: join(root, 'unused') });
      _resetCliExitVerdictForTests();
      await runMigrateEngine(source, down ? ['--to', 'pglite', '--path', join(root, 'target', 'brain.pglite')] : ['--to', 'postgres', '--url', brain!.databaseUrl]);
      return { exit: currentExitCode(), engine: loadConfigFileOnly()?.engine };
    });
  };
  const start = async (down: boolean): Promise<BrainEngine> => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-migrate-copied-facts-pg-'));
    brain = await isolatedPersistencePostgres(DB_URL);
    local = new PGLiteEngine();
    if (!down) { await local.connect({}); await local.initSchema(); }
    return down ? brain.engine : local;
  };

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: every reader gets the same rows after the move, and nothing stored is lost', async (_direction, down) => {
    const source = await start(down);
    await seedRelatedRows(source);
    const before = await readAsEveryone(source), stored = await storedRows(source);
    expect(await move(source, down)).toEqual({ exit: 0, engine: down ? 'pglite' : 'postgres' });
    if (down) await local!.connect({ database_path: join(root, 'target', 'brain.pglite') });
    const target: BrainEngine = down ? local! : brain!.engine;
    expect(await readAsEveryone(target)).toEqual(before);
    expect(await storedRows(target)).toEqual(stored);
  }, 300_000);

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: a brain with folder rules is refused', async (_direction, down) => {
    const source = await start(down);
    await source.executeRaw("INSERT INTO access_policy_state (source_id) VALUES ('default') ON CONFLICT DO NOTHING");
    await source.executeRaw("INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ('default', 'r1', 'partners/', ARRAY['member:bob-example'], 1)");
    await expect(move(source, down)).rejects.toThrow('This brain has folder rules');
  }, 300_000);

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: takes and attachments on deleted pages are counted and stay behind', async (_direction, down) => {
    const source = await start(down), log = spyOn(console, 'log');
    try {
      await seedTakesAndFiles(source);
      expect(await move(source, down)).toEqual({ exit: 0, engine: down ? 'pglite' : 'postgres' });
      expect(log.mock.calls.flat().join('\n')).toContain(LEFT_BEHIND);
    } finally { log.mockRestore(); }
    if (down) await local!.connect({ database_path: join(root, 'target', 'brain.pglite') });
    expect(await takesAndFiles(down ? local! : brain!.engine)).toEqual({ takes: 2, files: 1 });
  }, 300_000);

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: the mark that closes every derived row moves along', async (_direction, down) => {
    const source = await start(down);
    await seedWholeBrainMark(source);
    const before = await readAsEveryone(source), later = await source.transaction(async (tx) => { const seen = await afterNewConcept(tx); await tx.executeRaw("DELETE FROM pages WHERE slug = 'concepts/after'"); return seen; });
    expect(await move(source, down)).toEqual({ exit: 0, engine: down ? 'pglite' : 'postgres' });
    if (down) await local!.connect({ database_path: join(root, 'target', 'brain.pglite') });
    const target: BrainEngine = down ? local! : brain!.engine;
    expect(await readAsEveryone(target)).toEqual(before);
    expect(await afterNewConcept(target)).toEqual(later);
  }, 300_000);

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: a page deleted during the copy stops the switch, and one purged since stops the retry', async (_direction, down) => {
    const source = await start(down), engine = down ? 'postgres' : 'pglite', read = source.getRawData.bind(source), log = spyOn(console, 'error');
    for (const slug of ['notes/copied', 'notes/in-trash']) await source.putPage(slug, { type: 'note', title: 'Note', compiled_truth: 'body', timeline: '', frontmatter: {} });
    await source.softDeletePage('notes/in-trash');
    source.getRawData = async (...call: Parameters<typeof read>) => { if (call[0] === 'notes/in-trash') await source.softDeletePage('notes/copied'); return read(...call); };
    try {
      expect(await move(source, down)).toEqual({ exit: 1, engine });
      expect(log.mock.calls.flat().join('\n')).toContain('changed on this brain while the move ran, such as default/notes/copied');
      await source.executeRaw("DELETE FROM pages WHERE slug = 'notes/copied'");
      expect(await move(source, down)).toEqual({ exit: 1, engine });
      expect(log.mock.calls.flat().join('\n')).toContain('such as default/notes/copied. They were removed or renamed here');
    } finally { log.mockRestore(); }
  }, 300_000);

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: every fact keeps its level of trust and where it came from', async (_direction, down) => {
    const source = await start(down);
    await seedTrustedFacts(source);
    const before = await trustOfFacts(source);
    expect(await move(source, down)).toEqual({ exit: 0, engine: down ? 'pglite' : 'postgres' });
    if (down) await local!.connect({ database_path: join(root, 'target', 'brain.pglite') });
    expect(await trustOfFacts(down ? local! : brain!.engine)).toEqual(before);
  }, 300_000);

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: a retry stops for a link added only on the target, and removes settings and old names this brain no longer has', async (_direction, down) => {
    const source = await start(down), engine = down ? 'postgres' : 'pglite', read = source.getRawData.bind(source), log = spyOn(console, 'error');
    for (const slug of ['notes/copied', 'notes/fails']) await source.putPage(slug, { type: 'note', title: 'Note', compiled_truth: 'body', timeline: '', frontmatter: {} });
    await source.addLink('notes/copied', 'notes/fails', 'copied later', 'mentions', 'manual');
    await source.setConfig('facts.default_visibility', 'world');
    await source.executeRaw("INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'notes/old', 'notes/copied')");
    source.getRawData = async (...call: Parameters<typeof read>) => { if (call[0] === 'notes/fails') throw new Error('simulated interruption'); return read(...call); };
    const onTarget = async <T>(use: (target: BrainEngine) => Promise<T>): Promise<T> => {
      if (!down) return use(brain!.engine);
      await local!.connect({ database_path: join(root, 'target', 'brain.pglite') });
      try { return await use(local!); } finally { await local!.disconnect(); }
    };
    const own = "INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) SELECT id, id, 'mentions', 'only there', 'manual' FROM pages WHERE slug = 'notes/copied'";
    try {
      expect(await move(source, down)).toEqual({ exit: 1, engine });
      source.getRawData = read;
      await onTarget((target) => target.executeRaw(own));
      expect(await move(source, down)).toEqual({ exit: 1, engine });
      expect(log.mock.calls.flat().join('\n')).toContain('The new database has 1 link(s) or event entries');
      await onTarget((target) => target.executeRaw("DELETE FROM links WHERE context = 'only there'"));
      await source.unsetConfig('facts.default_visibility');
      await source.executeRaw('DELETE FROM slug_aliases');
      expect(await move(source, down)).toEqual({ exit: 0, engine: down ? 'pglite' : 'postgres' });
    } finally { log.mockRestore(); }
    expect(await onTarget((target) => target.executeRaw("SELECT (SELECT count(*)::int FROM config WHERE key = 'facts.default_visibility') AS settings, (SELECT count(*)::int FROM slug_aliases) AS names, (SELECT string_agg(context, ',') FROM links) AS links")))
      .toEqual([{ settings: 0, names: 0, links: 'copied later' }]);
  }, 300_000);

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: every page keeps its level of trust, and a new fact never gets the number of a deleted one', async (_direction, down) => {
    const source = await start(down);
    await seedTrustedPages(source);
    await seedConfirmedPagesWithAgentFacts(source);
    const before = await trustOfPages(source), text = await confirmedText(source), gone = await goneFactId(source);
    expect(await move(source, down)).toEqual({ exit: 0, engine: down ? 'pglite' : 'postgres' });
    if (down) await local!.connect({ database_path: join(root, 'target', 'brain.pglite') });
    const target: BrainEngine = down ? local! : brain!.engine;
    expect(await trustOfPages(target)).toEqual(before);
    expect(text).toMatchObject({ approval: ['notes/long', 'notes/short'], zebra: [] });
    expect(await confirmedText(target)).toEqual(text);
    expect(await newFactId(target)).toBeGreaterThan(gone);
  }, 300_000);

  test.each([
    ['a take', ["UPDATE takes SET trust_tier = 'external_untrusted' WHERE row_num = 1"], 'SELECT trust_tier AS now FROM takes WHERE row_num = 1', 'external_untrusted'],
    ['a proposed take', ["UPDATE take_proposals SET status = 'accepted'"], 'SELECT status AS now FROM take_proposals', 'accepted'],
    ['a take added and deleted again', ["INSERT INTO takes (page_id, row_num, claim, kind, holder) SELECT page_id, 77, 'never mind', 'take', 'self' FROM takes WHERE row_num = 1", 'DELETE FROM takes WHERE row_num = 77'],
      'SELECT count(*)::int AS now FROM takes', 3],
  ])('%s changed while takes are copied stops the switch, and the next run brings it along', async (_what, change, read, now) => {
    const source = await start(true), log = spyOn(console, 'error'), original = PGLiteEngine.prototype.executeRaw;
    let changed = false;
    const spy = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, ...call: Parameters<typeof original>) {
      const rows = await original.apply(this, call);
      if (!changed && call[0].startsWith('INSERT INTO take_purges')) { changed = true; for (const sql of change) await source.executeRaw(sql); }
      return rows;
    } as typeof original);
    try {
      await seedTakes(source);
      expect(await move(source, true)).toEqual({ exit: 1, engine: 'postgres' });
      expect(changed).toBe(true);
      expect(log.mock.calls.flat().join('\n')).toContain('takes changed on this brain while they were copied');
      expect(await move(source, true)).toEqual({ exit: 0, engine: 'pglite' });
    } finally { spy.mockRestore(); log.mockRestore(); }
    await local!.connect({ database_path: join(root, 'target', 'brain.pglite') });
    expect(await local!.executeRaw(read)).toEqual([{ now }]);
  }, 300_000);

  test.each([['PGLite to Postgres', false], ['Postgres to PGLite', true]])('%s: facts lowered while the move runs are not served as confirmed after the next run', async (_direction, down) => {
    const source = await start(down);
    await lowerFactsDuringMove(source, 'agent_written');
    expect(await move(source, down)).toEqual({ exit: 1, engine: down ? 'postgres' : 'pglite' });
    const before = await confirmedText(source);
    expect(before).toMatchObject({ approval: ['notes/long', 'notes/short'], zebra: [], waiting: 0 });
    expect(await move(source, down)).toEqual({ exit: 0, engine: down ? 'pglite' : 'postgres' });
    if (down) await local!.connect({ database_path: join(root, 'target', 'brain.pglite') });
    expect(await confirmedText(down ? local! : brain!.engine)).toEqual(before);
  }, 300_000);

  test('the move waits for a decision about a take that is being saved, and stops', async () => {
    const source = await start(true), log = spyOn(console, 'error'), original = PGLiteEngine.prototype.executeRaw;
    let saved: Promise<unknown> | undefined;
    const spy = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, ...call: Parameters<typeof original>) {
      const rows = await original.apply(this, call);
      if (!saved && call[0].startsWith('INSERT INTO take_purges')) await new Promise<void>((written, failed) => {
        saved = source.transaction(async (tx) => {
          await tx.executeRaw("UPDATE take_proposals SET status = 'accepted'");
          written();
          for (const until = Date.now() + 20_000; Date.now() < until; await Bun.sleep(50)) {
            if ((await tx.executeRaw("SELECT 1 FROM pg_locks WHERE relation = 'take_proposals'::regclass AND NOT granted")).length > 0 || loadConfigFileOnly()?.engine === 'pglite') break;
          }
        });
        saved.catch(failed);
      });
      return rows;
    } as typeof original);
    try {
      await seedTakes(source);
      expect(await move(source, true)).toEqual({ exit: 1, engine: 'postgres' });
      await saved;
      expect(log.mock.calls.flat().join('\n')).toContain('takes changed on this brain while they were copied');
      expect(await move(source, true)).toEqual({ exit: 0, engine: 'pglite' });
    } finally { await saved; spy.mockRestore(); log.mockRestore(); }
    await local!.connect({ database_path: join(root, 'target', 'brain.pglite') });
    expect(await local!.executeRaw('SELECT status FROM take_proposals')).toEqual([{ status: 'accepted' }]);
  }, 300_000);
});
