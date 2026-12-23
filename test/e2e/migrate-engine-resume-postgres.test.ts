/**
 * A resumed `gbrain migrate` on real Postgres, in both directions (#13314,
 * #13345): the target is gone, or source pages changed since the interruption.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMigrateEngine } from '../../src/commands/migrate-engine.ts';
import { loadConfigFileOnly, saveConfig } from '../../src/core/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';
import { hasDatabase } from './helpers.ts';

const DB_URL = process.env.DATABASE_URL ?? '';
const note = (body: string) => ({ type: 'note', title: 'Note', compiled_truth: body, timeline: '', frontmatter: {} });
const originals = { pglite: PGLiteEngine.prototype.getRawData, postgres: PostgresEngine.prototype.getRawData };

(hasDatabase() ? describe : describe.skip)('gbrain migrate resumes on Postgres 16', () => {
  let brain: Awaited<ReturnType<typeof isolatedPersistencePostgres>>, local: PGLiteEngine, root: string, home: string;

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(DB_URL);
    brain = await isolatedPersistencePostgres(DB_URL);
  }, 180_000);
  beforeEach(async () => {
    local = new PGLiteEngine();
    await local.connect({});
    await local.initSchema();
  }, 60_000);
  afterEach(async () => {
    await local.disconnect();
    PGLiteEngine.prototype.getRawData = originals.pglite;
    PostgresEngine.prototype.getRawData = originals.postgres;
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
    rmSync(root, { recursive: true, force: true });
  });
  afterAll(async () => { await brain?.close(); });

  const newHome = () => { root = mkdtempSync(join(tmpdir(), 'gbrain-migrate-resume-pg-')); home = join(root, 'home'); };
  const run = (source: BrainEngine, from: Parameters<typeof saveConfig>[0], args: string[]) => withEnv({ GBRAIN_HOME: home, HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    if (!existsSync(join(home, '.gbrain', 'config.json'))) saveConfig(from);
    _resetCliExitVerdictForTests();
    await runMigrateEngine(source, args);
    return { exit: currentExitCode(), engine: loadConfigFileOnly()?.engine };
  });
  const seed = async (source: BrainEngine) => {
    for (const slug of ['notes/kept', 'notes/edited', 'notes/deleted', 'notes/fails-once']) await source.putPage(slug, note(`first ${slug}`));
  };
  /** One row of everything else the copier carries, with the column types that the two drivers read differently. */
  const seedOtherRows = async (source: BrainEngine) => {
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
    await source.addLink('notes/kept', 'notes/edited', 'why', 'mentions', 'manual');
    await source.executeRaw(`INSERT INTO timeline_entries (page_id, event_page_id, date, source, summary, detail)
      SELECT k.id, e.id, '2026-01-02', 'life-chronicle:event:notes/edited', 'Event', '' FROM pages k, pages e WHERE k.slug = 'notes/kept' AND e.slug = 'notes/edited'`);
    await source.addTimelineEntry('notes/kept', { date: '2026-01-03', source: 'test', summary: 'Plain', detail: 'x' });
    await source.addTag('notes/kept', 'tagged');
    await source.putRawData('notes/kept', 'test', { b: 1.5, a: ['x', null] }, { sourceId: 'default' });
    await source.upsertChunks('notes/kept', [{ chunk_index: 0, chunk_text: 'chunk', chunk_source: 'compiled_truth' }]);
  };
  const failOnce = (slug: string) => { if (slug === 'notes/fails-once') throw new Error('simulated interruption'); };
  const changeSource = async (source: BrainEngine) => {
    await source.putPage('notes/edited', note('second version'));
    await source.addTag('notes/kept', 'added-later');
    await source.softDeletePage('notes/deleted');
  };
  const expectCurrent = async (target: BrainEngine) => {
    expect((await target.listAllPageRefs()).map((page) => page.slug).sort()).toEqual(['notes/edited', 'notes/fails-once', 'notes/kept']);
    expect((await target.getPage('notes/edited'))?.compiled_truth).toBe('second version');
    expect(await target.getTags('notes/kept')).toEqual(['added-later']);
  };

  test('Postgres to PGLite: a target that is gone and pages changed since', async () => {
    newHome();
    const path = join(root, 'target', 'brain.pglite'), args = ['--to', 'pglite', '--path', path];
    const from = { engine: 'postgres' as const, database_url: brain.databaseUrl };
    await seed(brain.engine);
    PostgresEngine.prototype.getRawData = async function (this: PostgresEngine, ...call) { failOnce(call[0]); return originals.postgres.apply(this, call); };
    expect(await run(brain.engine, from, args)).toEqual({ exit: 1, engine: 'postgres' });
    PostgresEngine.prototype.getRawData = originals.postgres;
    rmSync(join(root, 'target'), { recursive: true, force: true });
    await changeSource(brain.engine);
    expect(await run(brain.engine, from, args)).toEqual({ exit: 0, engine: 'pglite' });
    const target = new PGLiteEngine();
    await target.connect({ database_path: path });
    try { await expectCurrent(target); } finally { await target.disconnect(); }
    await brain.engine.executeRaw('DELETE FROM pages');
  }, 240_000);

  test.each(['Postgres to PGLite', 'PGLite to Postgres'])('%s: nothing changed, so the retry copies only the page that failed', async (direction) => {
    newHome();
    const down = direction === 'Postgres to PGLite', path = join(root, 'target', 'brain.pglite'), source: BrainEngine = down ? brain.engine : local;
    const args = down ? ['--to', 'pglite', '--path', path] : ['--to', 'postgres', '--url', brain.databaseUrl];
    const from = down ? { engine: 'postgres' as const, database_url: brain.databaseUrl } : { engine: 'pglite' as const, database_path: join(root, 'unused') };
    await seed(source);
    await seedOtherRows(source);
    PGLiteEngine.prototype.getRawData = async function (this: PGLiteEngine, ...call) { failOnce(call[0]); return originals.pglite.apply(this, call); };
    PostgresEngine.prototype.getRawData = async function (this: PostgresEngine, ...call) { failOnce(call[0]); return originals.postgres.apply(this, call); };
    expect(await run(source, from, args)).toEqual({ exit: 1, engine: from.engine });
    PGLiteEngine.prototype.getRawData = originals.pglite;
    PostgresEngine.prototype.getRawData = originals.postgres;
    const target: BrainEngine = down ? new PGLiteEngine() : brain.engine, kept = "SELECT id FROM pages WHERE slug = 'notes/kept'";
    if (down) await target.connect({ database_path: path });
    const before = await target.executeRaw(kept);
    if (down) await target.disconnect();
    expect(await run(source, from, args)).toEqual({ exit: 0, engine: down ? 'pglite' : 'postgres' });
    if (down) await target.connect({ database_path: path });
    try {
      expect(before).toHaveLength(1);
      expect(await target.executeRaw(kept)).toEqual(before);
      expect(await target.executeRaw('SELECT (SELECT count(*)::int FROM pages) AS pages, (SELECT count(*)::int FROM facts) AS facts, (SELECT count(*)::int FROM open_loops) AS loops, (SELECT count(*)::int FROM loop_suppressions) AS mutes, (SELECT count(*)::int FROM files) AS files, (SELECT count(*)::int FROM links) AS links, (SELECT count(*)::int FROM timeline_entries) AS entries'))
        .toEqual([{ pages: 4, facts: 3, loops: 1, mutes: 1, files: 1, links: 1, entries: 2 }]);
    } finally { if (down) await target.disconnect(); }
    for (const table of ['pages', 'facts', 'open_loops', 'loop_suppressions', 'files']) await brain.engine.executeRaw(`DELETE FROM ${table}`);
  }, 240_000);

  test('PGLite to Postgres: a note written into the target and pages changed since are refused, and --force copies the source as it is now', async () => {
    newHome();
    const args = ['--to', 'postgres', '--url', brain.databaseUrl], from = { engine: 'pglite' as const, database_path: join(root, 'unused') };
    await seed(local);
    PGLiteEngine.prototype.getRawData = async function (this: PGLiteEngine, ...call) { failOnce(call[0]); return originals.pglite.apply(this, call); };
    expect(await run(local, from, args)).toEqual({ exit: 1, engine: 'pglite' });
    PGLiteEngine.prototype.getRawData = originals.pglite;
    await changeSource(local);
    await brain.engine.putPage('notes/written-there', note('only here'));
    expect(await run(local, from, args)).toEqual({ exit: 1, engine: 'pglite' });
    expect((await brain.engine.getPage('notes/written-there'))?.compiled_truth).toBe('only here');
    await brain.engine.executeRaw("DELETE FROM pages WHERE slug = 'notes/written-there'");
    expect(await run(local, from, args)).toEqual({ exit: 1, engine: 'pglite' });
    expect((await brain.engine.getPage('notes/edited'))?.compiled_truth).toBe('first notes/edited');
    expect(await run(local, from, [...args, '--force'])).toEqual({ exit: 0, engine: 'postgres' });
    await expectCurrent(brain.engine);
  }, 240_000);
});
