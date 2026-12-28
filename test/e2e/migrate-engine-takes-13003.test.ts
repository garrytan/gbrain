/** #13003: `gbrain migrate` keeps takes to and from a real Postgres. The PGLite-only cases are in test/migrate-engine-takes{,-retry,-recopy}-13003.serial.test.ts. */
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

  test('a date stays the same day on a new Postgres set to a time zone west of UTC', async () => {
    process.env.GBRAIN_HOME = join(base, 'west-of-utc');
    saveConfig({ engine: 'pglite', database_path: join(base, 'unused.pglite'), ...LEGACY_EMBEDDING_CONFIG });
    const source = new PGLiteEngine();
    await source.connect({});
    const target = await isolatedPersistencePostgres(DB_URL);
    try {
      await target.engine.executeRaw(`ALTER DATABASE ${new URL(target.databaseUrl).pathname.slice(1)} SET timezone = 'America/Los_Angeles'`);
      await source.initSchema();
      await seedTakes(source);
      const before = await takeRows(source);
      await runMigrateEngine(source, ['--to', 'postgres', '--url', target.databaseUrl]);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(await target.engine.executeRaw('SELECT horizon_date::text AS day FROM take_horizons')).toEqual([{ day: '2026-06-30' }]);
      expect(await takeRows(target.engine)).toEqual(before);
    } finally {
      await source.disconnect();
      await target.close();
    }
  }, 150_000);

  test('a take the new Postgres refuses is named, and nothing about takes stays there', async () => {
    process.env.GBRAIN_HOME = join(base, 'refused');
    saveConfig({ engine: 'pglite', database_path: join(base, 'unused.pglite'), ...LEGACY_EMBEDDING_CONFIG });
    const source = new PGLiteEngine();
    await source.connect({});
    const target = await isolatedPersistencePostgres(DB_URL);
    const errors: string[] = [];
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
    try {
      await source.initSchema();
      const { held } = await seedTakes(source);
      const before = await takeRows(source);
      await target.engine.executeRaw("ALTER TABLE takes ADD CONSTRAINT takes_example_check CHECK (claim <> 'widget-co raises a round')");
      await runMigrateEngine(source, ['--to', 'postgres', '--url', target.databaseUrl]);
      expect(errors.join('\n')).toContain(`the target refused takes id ${held} (`);
      expect(errors.join('\n')).toContain('takes_example_check');
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      expect(await target.engine.executeRaw('SELECT id FROM takes')).toEqual([]);
      expect(await target.engine.executeRaw('SELECT claim_hash FROM take_purges')).toEqual([]);

      await target.engine.executeRaw('ALTER TABLE takes DROP CONSTRAINT takes_example_check');
      _resetCliExitVerdictForTests();
      await runMigrateEngine(source, ['--to', 'postgres', '--url', target.databaseUrl]);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect(await takeRows(target.engine)).toEqual(before);
    } finally {
      spy.mockRestore();
      _resetCliExitVerdictForTests();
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
      await target.connect({ database_path: targetPath });
      expect(await target.executeRaw('SELECT claim FROM takes')).toEqual([]);
      await target.disconnect();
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

  test('a purge cannot finish on the old brain between the last check and the switch', async () => {
    process.env.GBRAIN_HOME = join(base, 'purge-at-switch');
    const source = await isolatedPersistencePostgres(DB_URL);
    const original = PostgresEngine.prototype.executeRaw;
    let purge: Promise<string | undefined> | undefined;
    const spy = spyOn(PostgresEngine.prototype, 'executeRaw').mockImplementation(async function (this: PostgresEngine, ...args: Parameters<typeof original>) {
      const rows = await original.apply(this, args);
      if (!purge && args[0].endsWith('IN SHARE MODE')) {
        purge = source.engine.transaction(tx => bumpPurgeEpoch(tx, 'default')).then(() => loadConfigFileOnly()?.engine);
        await Promise.race([purge, new Promise(resolve => setTimeout(resolve, 1000))]);
      }
      return rows;
    } as typeof original);
    try {
      saveConfig({ engine: 'postgres', database_url: source.databaseUrl, ...LEGACY_EMBEDDING_CONFIG });
      await seedTakes(source.engine);
      await runMigrateEngine(source.engine, ['--to', 'pglite', '--path', join(base, 'purge-at-switch.pglite')]);
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      // The purge finished only once the old brain was no longer the one in use.
      expect(await purge).toBe('pglite');
    } finally {
      spy.mockRestore();
      _resetCliExitVerdictForTests();
      await source.close();
    }
  }, 150_000);

  test('a page cannot be made private on the old brain between the last check and the switch', async () => {
    process.env.GBRAIN_HOME = join(base, 'private-at-switch');
    const source = await isolatedPersistencePostgres(DB_URL);
    const original = PGLiteEngine.prototype.executeRaw;
    let edit: Promise<string | undefined> | undefined;
    const spy = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, ...args: Parameters<typeof original>) {
      // The last statement before the takes commit, after every check has run.
      if (!edit && args[0].includes('INSERT INTO needs_rederive') && String(args[1]?.[0]).includes('"derived_table":"takes"')) {
        edit = source.engine.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: { visibility: 'private' } })
          .then(() => loadConfigFileOnly()?.engine);
        await Promise.race([edit, new Promise(resolve => setTimeout(resolve, 1000))]);
      }
      return original.apply(this, args);
    } as typeof original);
    try {
      saveConfig({ engine: 'postgres', database_url: source.databaseUrl, ...LEGACY_EMBEDDING_CONFIG });
      await seedTakes(source.engine);
      await runMigrateEngine(source.engine, ['--to', 'pglite', '--path', join(base, 'private-at-switch.pglite')]);
      expect(loadConfigFileOnly()?.engine).toBe('pglite');
      // The edit finished only once the old brain was no longer the one in use.
      expect(await edit).toBe('pglite');
    } finally {
      spy.mockRestore();
      _resetCliExitVerdictForTests();
      await source.close();
    }
  }, 150_000);

  for (const change of ['purged', 'made private'] as const) {
    test(`a take ${change} while it is copied stays that way when the old database defaults to repeatable read`, async () => {
      process.env.GBRAIN_HOME = join(base, `repeatable-read-${change.replace(' ', '-')}`);
      const source = await isolatedPersistencePostgres(DB_URL);
      const strict = new PostgresEngine();
      const targetPath = join(base, `repeatable-read-${change.replace(' ', '-')}.pglite`);
      const target = new PGLiteEngine();
      const original = PGLiteEngine.prototype.executeRaw;
      let changed = false;
      const spy = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, ...args: Parameters<typeof original>) {
        const rows = await original.apply(this, args);
        if (!changed && /INSERT INTO "?takes"?/.test(args[0])) {
          changed = true;
          if (change === 'made private') {
            await source.engine.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: { visibility: 'private' } });
          } else {
            await source.engine.transaction(async tx => {
              await bumpPurgeEpoch(tx, 'default');
              await tx.executeRaw('DELETE FROM takes WHERE row_num = 1');
            });
          }
        }
        return rows;
      } as typeof original);
      try {
        await seedTakes(source.engine);
        await source.engine.executeRaw(`ALTER DATABASE ${new URL(source.databaseUrl).pathname.slice(1)} SET default_transaction_isolation = 'repeatable read'`);
        saveConfig({ engine: 'postgres', database_url: source.databaseUrl, ...LEGACY_EMBEDDING_CONFIG });
        await strict.connect({ database_url: source.databaseUrl, poolSize: 4 });
        expect(await strict.executeRaw("SELECT current_setting('default_transaction_isolation') AS level")).toEqual([{ level: 'repeatable read' }]);
        await runMigrateEngine(strict, ['--to', 'pglite', '--path', targetPath]);
        expect(changed).toBe(true);
        expect(currentExitCode()).toBe(1);
        expect(loadConfigFileOnly()?.engine).toBe('postgres');
        await target.connect({ database_path: targetPath });
        expect(await target.executeRaw('SELECT claim FROM takes')).toEqual([]);
      } finally {
        spy.mockRestore();
        _resetCliExitVerdictForTests();
        await target.disconnect();
        await strict.disconnect();
        await source.close();
      }
    }, 150_000);
  }

  test('an old privacy label is read by the setting in force at the switch, not by an earlier one', async () => {
    process.env.GBRAIN_HOME = join(base, 'alias-setting');
    const source = await isolatedPersistencePostgres(DB_URL);
    const targetPath = join(base, 'alias-setting.pglite');
    const target = new PGLiteEngine();
    const original = PGLiteEngine.prototype.executeRaw;
    const setConfig = PGLiteEngine.prototype.setConfig;
    let changed = false;
    const settings = spyOn(PGLiteEngine.prototype, 'setConfig').mockImplementation(async function (this: PGLiteEngine, ...args: Parameters<typeof setConfig>) {
      await setConfig.apply(this, args);
      if (args[0] === 'visibility.honor_aliases') await source.engine.setConfig('visibility.honor_aliases', 'false');
    } as typeof setConfig);
    const spy = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, ...args: Parameters<typeof original>) {
      const rows = await original.apply(this, args);
      if (!changed && /INSERT INTO "?takes"?/.test(args[0])) {
        changed = true;
        expect(await source.engine.getConfig('visibility.honor_aliases')).toBe('false');
        await source.engine.putPage(TAKE_PAGE, { type: 'person', title: 'Alice Example', compiled_truth: 'Alice note.', timeline: '', frontmatter: { access: 'private' } });
        await source.engine.setConfig('visibility.honor_aliases', 'true');
      }
      return rows;
    } as typeof original);
    try {
      saveConfig({ engine: 'postgres', database_url: source.databaseUrl, ...LEGACY_EMBEDDING_CONFIG });
      await seedTakes(source.engine);
      await source.engine.setConfig('visibility.honor_aliases', 'true');
      await runMigrateEngine(source.engine, ['--to', 'pglite', '--path', targetPath]);
      expect(changed).toBe(true);
      expect(currentExitCode()).toBe(1);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      await target.connect({ database_path: targetPath });
      expect(await target.executeRaw('SELECT claim FROM takes')).toEqual([]);
    } finally {
      settings.mockRestore();
      spy.mockRestore();
      _resetCliExitVerdictForTests();
      await target.disconnect();
      await source.close();
    }
  }, 150_000);

  test('a retry never deletes a row someone adds to the target while its tables are compared', async () => {
    process.env.GBRAIN_HOME = join(base, 'refill-race');
    saveConfig({ engine: 'pglite', database_path: join(base, 'unused.pglite'), ...LEGACY_EMBEDDING_CONFIG });
    const source = new PGLiteEngine();
    await source.connect({});
    const target = await isolatedPersistencePostgres(DB_URL);
    const original = PostgresEngine.prototype.executeRaw;
    const added: Promise<unknown>[] = [];
    let failing = true;
    const spy = spyOn(PostgresEngine.prototype, 'executeRaw').mockImplementation(async function (this: PostgresEngine, ...args: Parameters<typeof original>) {
      if (failing && args[0].includes('INSERT INTO takes')) throw Object.assign(new Error('refused'), { code: '23514' });
      const rows = await original.apply(this, args);
      // The retry has just looked at the last of the four tables; every one of them gets a new row before it goes on.
      if (!failing && added.length === 0 && args[0] === 'SELECT 1 AS one FROM files LIMIT 1') {
        for (const insert of [
          "INSERT INTO facts (source_id, fact, source) VALUES ('default', 'only copy of this fact', 'cli:remember')",
          "INSERT INTO open_loops (source_id, dedup_key, loop_type, summary, detector) VALUES ('default', 'k', 'decision_pending', 'only copy of this loop', 'manual')",
          "INSERT INTO loop_suppressions (source_id, kind, value) VALUES ('default', 'sender', 'noreply@example.com')",
          "INSERT INTO files (source_id, filename, storage_path, content_hash) VALUES ('default', 'a.txt', 'only/a.txt', 'h')",
        ]) added.push(target.engine.executeRaw(insert));
        await Promise.race([Promise.all(added), new Promise(resolve => setTimeout(resolve, 1000))]);
      }
      return rows;
    } as typeof original);
    const migrate = () => runMigrateEngine(source, ['--to', 'postgres', '--url', target.databaseUrl]);
    try {
      await source.initSchema();
      await seedTakes(source);
      await migrate();
      expect(currentExitCode()).toBe(1);
      _resetCliExitVerdictForTests();
      failing = false;
      await migrate();
      await Promise.all(added);
      expect(added.length).toBe(4);
      expect(loadConfigFileOnly()?.engine).toBe('postgres');
      expect((await target.engine.executeRaw<{ fact: string }>('SELECT fact FROM facts ORDER BY id')).map(r => r.fact)).toEqual(['acme-example shipped in May', 'only copy of this fact']);
      expect(await target.engine.executeRaw('SELECT summary, value, storage_path FROM open_loops, loop_suppressions, files')).toEqual([{ summary: 'only copy of this loop', value: 'noreply@example.com', storage_path: 'only/a.txt' }]);
    } finally {
      spy.mockRestore();
      _resetCliExitVerdictForTests();
      await source.disconnect();
      await target.close();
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
