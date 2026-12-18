/**
 * #12629: Fail-closed foreign-database refusal when a bare `DATABASE_URL`
 * exported for another application overrides `config.json`.
 *
 * Dual-engine:
 *   - PGLite unit tests (always run) verify `assertNotForeignDatabase` across
 *     foreign tables, foreign `config`-table bypass attempts, foreign CMS
 *     (`config` + `pages` without `content_chunks`), empty DBs, existing gbrain
 *     DBs, and non-`DATABASE_URL` sources (`GBRAIN_DATABASE_URL`, `config-file`).
 *   - Postgres integration tests (gated on `DATABASE_URL`, registered in
 *     `test/postgres-unit-arms.txt`) verify real CLI commands (`stats`, `put`,
 *     `db-repair --yes`, `apply-migrations --yes`), `pg_depend.deptype = 'e'`
 *     extension-owned table exclusion, credential non-leakage, and allowed
 *     controls (empty DB with extensions, existing gbrain DB, explicit
 *     `GBRAIN_DATABASE_URL`, `config.json` `database_url`, `gbrain init --url`).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  assertNotForeignDatabase,
  FOREIGN_DATABASE_REASON,
  isForeignDatabaseError,
  probeForeignDatabaseTables,
} from '../src/core/foreign-database-guard.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');

describe('#12629 foreign-database guard (PGLite unit)', () => {
  const work = mkdtempSync(join(tmpdir(), 'gbrain-12629-pglite-'));
  let emptyEngine: PGLiteEngine;
  let foreignEngine: PGLiteEngine;
  let foreignConfigEngine: PGLiteEngine;
  let gbrainEngine: PGLiteEngine;

  beforeAll(async () => {
    emptyEngine = new PGLiteEngine();
    await emptyEngine.connect({ database_path: join(work, 'empty.pglite') });

    foreignEngine = new PGLiteEngine();
    await foreignEngine.connect({ database_path: join(work, 'foreign.pglite') });
    await foreignEngine.executeRaw('CREATE TABLE orders (id serial PRIMARY KEY, total int)');
    await foreignEngine.executeRaw('CREATE TABLE customers (id serial PRIMARY KEY, name text)');

    foreignConfigEngine = new PGLiteEngine();
    await foreignConfigEngine.connect({ database_path: join(work, 'foreign-config.pglite') });
    await foreignConfigEngine.executeRaw('CREATE TABLE config (key text PRIMARY KEY, value text)');
    await foreignConfigEngine.executeRaw("INSERT INTO config (key, value) VALUES ('version', '1')");
    await foreignConfigEngine.executeRaw('CREATE TABLE pages (id serial PRIMARY KEY, slug text)');
    await foreignConfigEngine.executeRaw('CREATE TABLE invoices (id serial PRIMARY KEY)');

    gbrainEngine = new PGLiteEngine();
    await gbrainEngine.connect({ database_path: join(work, 'gbrain.pglite') });
    await gbrainEngine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([
      emptyEngine?.disconnect(),
      foreignEngine?.disconnect(),
      foreignConfigEngine?.disconnect(),
      gbrainEngine?.disconnect(),
    ]);
    rmSync(work, { recursive: true, force: true });
  });

  test('refuses foreign user tables under bare env:DATABASE_URL with config_error / foreign_database', async () => {
    const err = await assertNotForeignDatabase(foreignEngine, { source: 'env:DATABASE_URL' }).then(() => null, (e: unknown) => e);
    expect(isForeignDatabaseError(err)).toBe(true);
    expect((err as { code?: string; reason?: string; message?: string }).code).toBe('config_error');
    expect((err as { reason?: string }).reason).toBe(FOREIGN_DATABASE_REASON);
    expect((err as Error).message).toContain('customers');
    expect((err as Error).message).toContain('orders');
  });

  test('refuses a foreign app that has its own config + pages tables (no content_chunks / file_migration_ledger)', async () => {
    const probe = await probeForeignDatabaseTables(foreignConfigEngine);
    expect(probe.isForeign).toBe(true);
    expect(probe.tables).toEqual(['config', 'invoices', 'pages']);
    const err = await assertNotForeignDatabase(foreignConfigEngine, { source: 'env:DATABASE_URL' }).then(() => null, (e: unknown) => e);
    expect(isForeignDatabaseError(err)).toBe(true);
  });

  test('caps named foreign tables at 6 and summarizes the remainder', async () => {
    const extraTables = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'];
    for (const t of extraTables) {
      await foreignEngine.executeRaw(`CREATE TABLE IF NOT EXISTS ${t} (id int)`);
    }
    const err = await assertNotForeignDatabase(foreignEngine, { source: 'env:DATABASE_URL' }).then(() => null, (e: unknown) => e);
    expect(isForeignDatabaseError(err)).toBe(true);
    expect((err as Error).message).toContain('and 4 more');
  });

  test('allows empty schema under env:DATABASE_URL', async () => {
    await expect(assertNotForeignDatabase(emptyEngine, { source: 'env:DATABASE_URL' })).resolves.toBeUndefined();
  });

  test('allows existing gbrain schema under env:DATABASE_URL', async () => {
    await expect(assertNotForeignDatabase(gbrainEngine, { source: 'env:DATABASE_URL' })).resolves.toBeUndefined();
  });

  test('allows non-empty foreign DB under explicit GBRAIN_DATABASE_URL or config-file', async () => {
    await expect(assertNotForeignDatabase(foreignEngine, { source: 'env:GBRAIN_DATABASE_URL' })).resolves.toBeUndefined();
    await expect(assertNotForeignDatabase(foreignEngine, { source: 'config-file' })).resolves.toBeUndefined();
    await expect(assertNotForeignDatabase(foreignEngine, { source: 'config-file-path' })).resolves.toBeUndefined();
    await expect(assertNotForeignDatabase(foreignEngine, { source: null })).resolves.toBeUndefined();
  });
});

if (process.env.DATABASE_URL) {
  describe('#12629 foreign Postgres DB refusal end-to-end (Postgres)', () => {
    const work = mkdtempSync(join(tmpdir(), 'gbrain-12629-pg-'));
    const databases: string[] = [];
    let admin: ReturnType<typeof postgres>;

    const dbUrlFor = (name: string): string => {
      const u = new URL(process.env.DATABASE_URL!);
      u.pathname = `/${name}`;
      return u.toString();
    };

    const createScratchDb = async (withVector = true): Promise<{ name: string; url: string }> => {
      const name = `gbrain_test_12629_${randomUUID().replace(/-/g, '')}`;
      await admin.unsafe(`CREATE DATABASE ${name}`);
      databases.push(name);
      const url = dbUrlFor(name);
      if (withVector) {
        const sql = postgres(url, { max: 1, prepare: false });
        try {
          await sql.unsafe('CREATE EXTENSION IF NOT EXISTS vector');
        } finally {
          await sql.end();
        }
      }
      return { name, url };
    };

    const publicTableCount = async (url: string): Promise<number> => {
      const sql = postgres(url, { max: 1, prepare: false });
      try {
        const rows = await sql`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`;
        return Number(rows[0]?.n ?? 0);
      } finally {
        await sql.end();
      }
    };

    const runCli = (home: string, args: string[], extraEnv: Record<string, string | undefined> = {}, stdin?: string) => {
      const env: Record<string, string> = { ...(process.env as Record<string, string>), GBRAIN_HOME: home, GBRAIN_NO_UPDATE_CHECK: '1' };
      delete env.DATABASE_URL;
      delete env.GBRAIN_DATABASE_URL;
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      const r = Bun.spawnSync(['bun', CLI, ...args], {
        env,
        stdin: stdin !== undefined ? new TextEncoder().encode(stdin) : undefined,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    };

    beforeAll(() => {
      assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
      admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
    });

    afterAll(async () => {
      for (const name of databases.reverse()) {
        await admin?.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
      }
      await admin?.end();
      rmSync(work, { recursive: true, force: true });
    });

    test('bare DATABASE_URL pointing at foreign app DB (even with a foreign config table) refuses stats, put, db-repair --yes, and apply-migrations --yes without creating any tables or leaking credentials', async () => {
      const home = join(work, 'home-foreign');
      mkdirSync(home, { recursive: true });
      expect(runCli(home, ['init', '--pglite', '--no-embedding', '--non-interactive']).code).toBe(0);

      const { url: appUrl } = await createScratchDb(true);
      const appSql = postgres(appUrl, { max: 1, prepare: false });
      try {
        await appSql.unsafe('CREATE TABLE orders (id serial PRIMARY KEY, total int)');
        await appSql.unsafe('CREATE TABLE config (id serial PRIMARY KEY, setting_key text, setting_val text)');
      } finally {
        await appSql.end();
      }
      const parsedPassword = new URL(appUrl).password;

      // 1. gbrain stats --json
      const statsRes = runCli(home, ['stats', '--json'], { DATABASE_URL: appUrl });
      expect(statsRes.code).not.toBe(0);
      const statsEnv = JSON.parse(statsRes.stdout) as { code: string; reason: string; message: string };
      expect(statsEnv.code).toBe('config_error');
      expect(statsEnv.reason).toBe(FOREIGN_DATABASE_REASON);
      expect(statsEnv.message).toContain('orders');
      if (parsedPassword) {
        expect(statsRes.stdout + statsRes.stderr).not.toContain(parsedPassword);
      }
      expect(await publicTableCount(appUrl)).toBe(2);

      // 2. gbrain put
      const putRes = runCli(home, ['put', 'notes/must-not-write', '--content-origin', 'user_said'], { DATABASE_URL: appUrl }, '---\ntitle: No\n---\nNo.\n');
      expect(putRes.code).not.toBe(0);
      expect(await publicTableCount(appUrl)).toBe(2);

      // 3. gbrain db-repair --yes --json (covers db-repair.ts:854 schema_missing path)
      const repairRes = runCli(home, ['db-repair', '--yes', '--json'], { DATABASE_URL: appUrl });
      expect(repairRes.code).not.toBe(0);
      const repairJson = JSON.parse(repairRes.stdout) as { message: string; suggestion: string; applied: string[]; fixed: boolean; remaining?: { message?: string; remediation?: string } };
      expect(repairJson.fixed).toBe(false);
      expect(repairJson.applied).toEqual([]);
      expect(repairJson.message).toContain('non-gbrain tables');
      expect(repairJson.suggestion).not.toContain('apply-migrations');
      expect(repairJson.remaining?.remediation ?? '').not.toContain('apply-migrations');
      if (parsedPassword) {
        expect(repairRes.stdout + repairRes.stderr).not.toContain(parsedPassword);
      }
      expect(await publicTableCount(appUrl)).toBe(2);

      // 4. gbrain apply-migrations --yes --json
      const migRes = runCli(home, ['apply-migrations', '--yes', '--non-interactive', '--no-autopilot-install', '--json'], { DATABASE_URL: appUrl });
      expect(migRes.code).not.toBe(0);
      expect(await publicTableCount(appUrl)).toBe(2);
    }, 120_000);

    test('empty DB with extensions (including extension-owned tables with pg_depend.deptype = e) and existing gbrain DB continue working under bare DATABASE_URL', async () => {
      const home = join(work, 'home-empty-ext');
      mkdirSync(home, { recursive: true });
      const { url: emptyUrl } = await createScratchDb(true);
      const sql = postgres(emptyUrl, { max: 1, prepare: false });
      try {
        await sql.unsafe('CREATE EXTENSION IF NOT EXISTS pg_trgm');
        // Prove pg_depend.deptype = 'e' exclusion: attach a table to pg_trgm when running as superuser.
        const [{ is_super }] = await sql`SELECT rolsuper AS is_super FROM pg_roles WHERE rolname = current_user`;
        if (is_super) {
          await sql.unsafe('CREATE TABLE ext_owned_lookup (id int)');
          await sql.unsafe('ALTER EXTENSION pg_trgm ADD TABLE ext_owned_lookup');
        }
      } finally {
        await sql.end();
      }

      // First run installs gbrain schema cleanly into the empty+extensions DB.
      const firstStats = runCli(home, ['stats', '--json'], { DATABASE_URL: emptyUrl });
      expect(firstStats.code, firstStats.stderr).toBe(0);
      expect(JSON.parse(firstStats.stdout).page_count).toBe(0);

      // Second run against the now-existing gbrain DB under bare DATABASE_URL continues working cleanly.
      const secondStats = runCli(home, ['stats', '--json'], { DATABASE_URL: emptyUrl });
      expect(secondStats.code, secondStats.stderr).toBe(0);
    }, 120_000);

    test('explicit GBRAIN_DATABASE_URL, config.json database_url, and gbrain init --url continue working on a DB with existing tables', async () => {
      // 1. Explicit GBRAIN_DATABASE_URL
      const homeEnv = join(work, 'home-gbrain-env');
      mkdirSync(homeEnv, { recursive: true });
      const { url: urlEnv } = await createScratchDb(true);
      const sql1 = postgres(urlEnv, { max: 1, prepare: false });
      try { await sql1.unsafe('CREATE TABLE orders (id serial PRIMARY KEY)'); } finally { await sql1.end(); }
      const envRes = runCli(homeEnv, ['stats', '--json'], { GBRAIN_DATABASE_URL: urlEnv });
      expect(envRes.code, envRes.stderr).toBe(0);

      // 2. Explicit gbrain init --url
      const homeInit = join(work, 'home-init-url');
      mkdirSync(homeInit, { recursive: true });
      const { url: urlInit } = await createScratchDb(true);
      const sql2 = postgres(urlInit, { max: 1, prepare: false });
      try { await sql2.unsafe('CREATE TABLE orders (id serial PRIMARY KEY)'); } finally { await sql2.end(); }
      const initRes = runCli(homeInit, ['init', '--url', urlInit, '--no-embedding', '--non-interactive']);
      expect(initRes.code, initRes.stderr).toBe(0);

      // 3. Explicit config.json database_url (no DATABASE_URL exported)
      const homeCfg = join(work, 'home-config-json');
      mkdirSync(join(homeCfg, '.gbrain'), { recursive: true });
      const { url: urlCfg } = await createScratchDb(true);
      const sql3 = postgres(urlCfg, { max: 1, prepare: false });
      try { await sql3.unsafe('CREATE TABLE orders (id serial PRIMARY KEY)'); } finally { await sql3.end(); }
      writeFileSync(join(homeCfg, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: urlCfg }));
      const cfgRes = runCli(homeCfg, ['stats', '--json']);
      expect(cfgRes.code, cfgRes.stderr).toBe(0);
    }, 180_000);
  });
}
