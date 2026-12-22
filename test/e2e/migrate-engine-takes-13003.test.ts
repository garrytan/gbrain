/** #13003: `gbrain migrate` keeps takes to and from a real Postgres. The PGLite-only cases are in test/migrate-engine-takes-13003.serial.test.ts. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runMigrateEngine } from '../../src/commands/migrate-engine.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import { loadConfigFileOnly, saveConfig } from '../../src/core/config.ts';
import { bumpPurgeEpoch } from '../../src/core/belief/purge.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { LEGACY_EMBEDDING_CONFIG } from '../helpers/legacy-embedding-config.ts';
import { seedTakes, TAKE_PAGE, takeRows } from '../helpers/migrate-takes-fixture.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

const DB_URL = process.env.DATABASE_URL ?? '';
const ENV = ['GBRAIN_HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL'] as const;

(hasDatabase() ? describe : describe.skip)('gbrain migrate keeps takes on Postgres (#13003)', () => {
  const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
  let base: string;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'gbrain-migrate-takes-pg-'));
    for (const k of ENV) delete process.env[k];
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  });
  afterAll(() => {
    resetGateway();
    _resetCliExitVerdictForTests();
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(base, { recursive: true, force: true });
  });

  test('PGLite to Postgres', async () => {
    process.env.GBRAIN_HOME = join(base, 'to-postgres');
    saveConfig({ engine: 'pglite', database_path: join(base, 'unused.pglite'), ...LEGACY_EMBEDDING_CONFIG });
    const source = new PGLiteEngine();
    await source.connect({});
    const target = await isolatedPersistencePostgres(DB_URL);
    try {
      await source.initSchema();
      await seedTakes(source);
      const before = await takeRows(source);
      await runMigrateEngine(source, ['--to', 'postgres', '--url', target.databaseUrl]);
      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(await takeRows(target.engine)).toEqual(before);
    } finally {
      await source.disconnect();
      await target.close();
    }
  }, 150_000);

  test('nobody can add a member to the target while its takes land', async () => {
    process.env.GBRAIN_HOME = join(base, 'member-race');
    saveConfig({ engine: 'pglite', database_path: join(base, 'unused.pglite'), ...LEGACY_EMBEDDING_CONFIG });
    const source = new PGLiteEngine();
    await source.connect({});
    const target = await isolatedPersistencePostgres(DB_URL);
    const original = PostgresEngine.prototype.executeRaw;
    let added: Promise<unknown> | undefined;
    const spy = spyOn(PostgresEngine.prototype, 'executeRaw').mockImplementation(async function (this: PostgresEngine, ...args: Parameters<typeof original>) {
      // The last statement before the takes commit, after every check has run.
      if (!added && args[0].includes('INSERT INTO needs_rederive') && String(args[1]?.[0]).includes('"derived_table":"takes"')) {
        added = target.engine.transaction(async tx => {
          await tx.executeRaw("SET LOCAL lock_timeout = '1s'");
          await tx.executeRaw("INSERT INTO access_members (id, display_name) VALUES ('alice-example', 'Alice')");
        }).then(() => 'added', (e: unknown) => (e as { code?: string }).code);
        await added;
      }
      return original.apply(this, args);
    } as typeof original);
    try {
      await source.initSchema();
      await seedTakes(source);
      await runMigrateEngine(source, ['--to', 'postgres', '--url', target.databaseUrl]);
      expect(await added).toBe('55P03');
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
    } finally {
      spy.mockRestore();
      await source.disconnect();
      await target.close();
    }
  }, 150_000);

  test('nobody can create a page on the target while its copy lands', async () => {
    process.env.GBRAIN_HOME = join(base, 'page-race');
    saveConfig({ engine: 'pglite', database_path: join(base, 'unused.pglite'), ...LEGACY_EMBEDDING_CONFIG });
    const source = new PGLiteEngine();
    await source.connect({});
    const target = await isolatedPersistencePostgres(DB_URL);
    const original = PostgresEngine.prototype.executeRaw;
    let written: Promise<unknown> | undefined;
    const spy = spyOn(PostgresEngine.prototype, 'executeRaw').mockImplementation(async function (this: PostgresEngine, ...args: Parameters<typeof original>) {
      const result = await original.apply(this, args);
      // The copier has just seen that the page isn't there yet.
      if (!written && args[0].startsWith('SELECT 1 FROM pages WHERE source_id') && args[1]?.[1] === TAKE_PAGE) {
        written = target.engine.transaction(async tx => {
          await tx.executeRaw("SET LOCAL lock_timeout = '1s'");
          await tx.putPage(TAKE_PAGE, { type: 'person', title: 'Written by someone else', compiled_truth: 'x', timeline: '', frontmatter: {} });
        }).then(() => 'written', (e: unknown) => (e as { code?: string }).code);
        await written;
      }
      return result;
    } as typeof original);
    try {
      await source.initSchema();
      await seedTakes(source);
      await runMigrateEngine(source, ['--to', 'postgres', '--url', target.databaseUrl]);
      expect(await written).toBe('55P03');
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
    } finally {
      spy.mockRestore();
      await source.disconnect();
      await target.close();
    }
  }, 150_000);

  test('Postgres to PGLite', async () => {
    process.env.GBRAIN_HOME = join(base, 'to-pglite');
    const source = await isolatedPersistencePostgres(DB_URL);
    const targetPath = join(base, 'target.pglite');
    const target = new PGLiteEngine();
    try {
      saveConfig({ engine: 'postgres', database_url: source.databaseUrl, ...LEGACY_EMBEDDING_CONFIG });
      await seedTakes(source.engine);
      const before = await takeRows(source.engine);
      await runMigrateEngine(source.engine, ['--to', 'pglite', '--path', targetPath]);
      expect(currentExitCode()).toBe(0);
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      await target.connect({ database_path: targetPath });
      expect(await takeRows(target)).toEqual(before);
    } finally {
      await target.disconnect();
      await source.close();
    }
  }, 150_000);

  test('a take purged on the old brain while it is copied does not come back on the new one', async () => {
    process.env.GBRAIN_HOME = join(base, 'purge');
    const source = await isolatedPersistencePostgres(DB_URL);
    const targetPath = join(base, 'purge.pglite');
    const original = PGLiteEngine.prototype.executeRaw;
    let purged = false;
    const spy = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, ...args: Parameters<typeof original>) {
      const rows = await original.apply(this, args);
      if (!purged && /INSERT INTO "?takes"?/.test(args[0])) {
        purged = true;
        await source.engine.transaction(async tx => {
          await bumpPurgeEpoch(tx, 'default');
          await tx.executeRaw("INSERT INTO take_purges (source_id, subject, claim_hash, request_id) SELECT 'default', '*', gbrain_fact_fingerprint(claim), gen_random_uuid() FROM takes WHERE row_num = 1");
          await tx.executeRaw('DELETE FROM takes WHERE row_num = 1');
        });
      }
      return rows;
    } as typeof original);
    const migrate = (...extra: string[]) => runMigrateEngine(source.engine, ['--to', 'pglite', '--path', targetPath, ...extra]);
    const target = new PGLiteEngine();
    try {
      saveConfig({ engine: 'postgres', database_url: source.databaseUrl, ...LEGACY_EMBEDDING_CONFIG });
      await seedTakes(source.engine);
      await migrate();
      expect(purged).toBe(true);
      expect(currentExitCode()).toBe(1);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      _resetCliExitVerdictForTests();
      await migrate('--force');
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      await target.connect({ database_path: targetPath });
      const claims = 'SELECT row_num, claim FROM takes ORDER BY id';
      expect(await target.executeRaw('SELECT id FROM takes WHERE row_num = 1')).toEqual([]);
      expect(await target.executeRaw(claims)).toEqual(await source.engine.executeRaw(claims));
    } finally {
      spy.mockRestore();
      _resetCliExitVerdictForTests();
      await target.disconnect();
      await source.close();
    }
  }, 150_000);

  test('takes in a schema that is not first on the search path are copied, not skipped', async () => {
    process.env.GBRAIN_HOME = join(base, 'search-path');
    const source = await isolatedPersistencePostgres(DB_URL);
    const shadowed = new PostgresEngine();
    const target = new PGLiteEngine();
    try {
      await seedTakes(source.engine);
      const before = await takeRows(source.engine);
      await source.engine.executeRaw('CREATE SCHEMA aux_example');
      await source.engine.executeRaw(`ALTER DATABASE ${new URL(source.databaseUrl).pathname.slice(1)} SET search_path = aux_example, public`);
      saveConfig({ engine: 'postgres', database_url: source.databaseUrl, ...LEGACY_EMBEDDING_CONFIG });
      await shadowed.connect({ database_url: source.databaseUrl, poolSize: 4 });
      expect(await shadowed.executeRaw('SELECT current_schema() AS schema')).toEqual([{ schema: 'aux_example' }]);
      await runMigrateEngine(shadowed, ['--to', 'pglite', '--path', join(base, 'search-path.pglite')]);
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      await target.connect({ database_path: join(base, 'search-path.pglite') });
      expect(await takeRows(target)).toEqual(before);
    } finally {
      await target.disconnect();
      await shadowed.disconnect();
      await source.close();
    }
  }, 150_000);
});
