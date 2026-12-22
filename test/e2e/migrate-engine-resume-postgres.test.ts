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

  test('PGLite to Postgres: nothing changed, so the retry copies only the page that failed', async () => {
    newHome();
    const args = ['--to', 'postgres', '--url', brain.databaseUrl], from = { engine: 'pglite' as const, database_path: join(root, 'unused') };
    await seed(local);
    PGLiteEngine.prototype.getRawData = async function (this: PGLiteEngine, ...call) { failOnce(call[0]); return originals.pglite.apply(this, call); };
    expect(await run(local, from, args)).toEqual({ exit: 1, engine: 'pglite' });
    PGLiteEngine.prototype.getRawData = originals.pglite;
    const [kept] = await brain.engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'notes/kept'");
    expect(await run(local, from, args)).toEqual({ exit: 0, engine: 'postgres' });
    expect((await brain.engine.listAllPageRefs()).length).toBe(4);
    expect(await brain.engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'notes/kept'")).toEqual([kept]);
    await brain.engine.executeRaw('DELETE FROM pages');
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
