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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  test('allows gbrain signature via config + file_migration_ledger under env:DATABASE_URL', async () => {
    await emptyEngine.executeRaw('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT)');
    await emptyEngine.executeRaw('CREATE TABLE file_migration_ledger (id INT PRIMARY KEY)');
    try {
      const probe = await probeForeignDatabaseTables(emptyEngine);
      expect(probe.isForeign).toBe(false);
      await expect(assertNotForeignDatabase(emptyEngine, { source: 'env:DATABASE_URL' })).resolves.toBeUndefined();
    } finally {
      await emptyEngine.executeRaw('DROP TABLE IF EXISTS file_migration_ledger');
      await emptyEngine.executeRaw('DROP TABLE IF EXISTS config');
    }
  });

  test('refuses foreign tables in intermediate search_path schemas, mixed gbrain+foreign schemas, and split signatures while formatting non-public schema.table', async () => {
    await emptyEngine.executeRaw('CREATE SCHEMA IF NOT EXISTS user_empty');
    await emptyEngine.executeRaw('CREATE SCHEMA IF NOT EXISTS app_schema');
    await emptyEngine.executeRaw('CREATE TABLE app_schema.orders (id INT PRIMARY KEY)');
    try {
      // 1. Intermediate schema behind empty leading schema (user_empty, app_schema, public)
      await emptyEngine.executeRaw('SET search_path TO user_empty, app_schema, public');
      const midProbe = await probeForeignDatabaseTables(emptyEngine);
      expect(midProbe.isForeign).toBe(true);
      expect(midProbe.tables).toContain('app_schema.orders');

      // 2. Mixed gbrain (in public) + foreign (in app_schema) -> refuses with non-public schema.table
      await emptyEngine.executeRaw('CREATE TABLE public.config (key TEXT PRIMARY KEY, value TEXT)');
      await emptyEngine.executeRaw('CREATE TABLE public.pages (id INT PRIMARY KEY)');
      await emptyEngine.executeRaw('CREATE TABLE public.content_chunks (id INT PRIMARY KEY)');
      const mixedProbe = await probeForeignDatabaseTables(emptyEngine);
      expect(mixedProbe.isForeign).toBe(true);
      expect(mixedProbe.tables).toEqual(['app_schema.orders']);

      // 3. Schema-isolated gbrain excluding public: search_path = gbrain_only ignores unrelated public tables
      await emptyEngine.executeRaw('CREATE SCHEMA IF NOT EXISTS gbrain_only');
      await emptyEngine.executeRaw('CREATE TABLE gbrain_only.config (key TEXT PRIMARY KEY, value TEXT)');
      await emptyEngine.executeRaw('CREATE TABLE gbrain_only.file_migration_ledger (id INT PRIMARY KEY)');
      await emptyEngine.executeRaw('SET search_path TO gbrain_only');
      const isoProbe = await probeForeignDatabaseTables(emptyEngine);
      expect(isoProbe.isForeign).toBe(false);

      // 4. Multi-schema gbrain in current_schema() with unrelated app_schema on search_path -> allowed
      await emptyEngine.executeRaw('SET search_path TO gbrain_only, app_schema, public');
      const multiSchemaProbe = await probeForeignDatabaseTables(emptyEngine);
      expect(multiSchemaProbe.isForeign).toBe(false);
    } finally {
      await emptyEngine.executeRaw('SET search_path TO public');
      await emptyEngine.executeRaw('DROP SCHEMA IF EXISTS gbrain_only CASCADE');
      await emptyEngine.executeRaw('DROP SCHEMA IF EXISTS app_schema CASCADE');
      await emptyEngine.executeRaw('DROP SCHEMA IF EXISTS user_empty CASCADE');
      await emptyEngine.executeRaw('DROP TABLE IF EXISTS public.content_chunks');
      await emptyEngine.executeRaw('DROP TABLE IF EXISTS public.pages');
      await emptyEngine.executeRaw('DROP TABLE IF EXISTS public.config');
    }
  });

  test('allows existing gbrain schema under env:DATABASE_URL', async () => {
    await expect(assertNotForeignDatabase(gbrainEngine, { source: 'env:DATABASE_URL' })).resolves.toBeUndefined();
  });

  test('autopilot and self-upgrade config writes use loadConfigFileOnly and never persist bare DATABASE_URL into config.json', () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-12629-self-upgrade-'));
    try {
      const configPath = join(tmpHome, 'config.json');
      const dbPath = join(tmpHome, 'brain.pglite');
      writeFileSync(
        configPath,
        JSON.stringify({
          engine: 'pglite',
          database_path: dbPath,
          self_upgrade: { mode: 'auto', attempting_version: '0.0.1', failed_versions: ['99.99.99'] },
        }),
      );
      const repoRoot = join(import.meta.dir, '..');
      const script = [
        "import { reconcileSelfUpgradeAtBoot } from './src/commands/autopilot.ts';",
        "import { settleAutopilotSwap } from './src/core/self-upgrade-swap.ts';",
        "reconcileSelfUpgradeAtBoot();",
        "settleAutopilotSwap('0.60.0', '99.99.99', null, '/nonexistent-receipt-path');",
      ].join('\n');
      const proc = Bun.spawnSync(['bun', '-e', script], {
        cwd: repoRoot,
        env: {
          ...process.env,
          GBRAIN_HOME: tmpHome,
          DATABASE_URL: 'postgres://127.0.0.1:5432/foreign_app',
          GBRAIN_DATABASE_URL: '',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(proc.exitCode).toBe(0);
      const saved = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      expect(saved.engine).toBe('pglite');
      expect(saved.database_path).toBe(dbPath);
      expect(saved.database_url).toBeUndefined();
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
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

      // 1b. probeOnly path (gbrain doctor --only connection) refuses uniformly
      const docProbe = runCli(home, ['doctor', '--only', 'connection', '--json'], { DATABASE_URL: appUrl });
      expect(docProbe.code).not.toBe(0);
      const docJson = JSON.parse(docProbe.stdout) as { checks: Array<{ name: string; status: string; message: string }> };
      expect(docJson.checks[0]?.name).toBe('connection');
      expect(docJson.checks[0]?.status).toBe('fail');
      expect(docJson.checks[0]?.message).toContain('non-gbrain tables');
      expect(await publicTableCount(appUrl)).toBe(2);

      const bridgeEnv: Record<string, string> = { ...(process.env as Record<string, string>), GBRAIN_HOME: home, DATABASE_URL: appUrl, GBRAIN_NO_UPDATE_CHECK: '1' };
      delete bridgeEnv.GBRAIN_DATABASE_URL;

      // 1c. runMigrateEngine --to postgres (bare DATABASE_URL, no --url) refuses without mutating target
      const migEngineProc = Bun.spawnSync(
        [
          'bun',
          '-e',
          "import { createEngine } from './src/core/engine-factory.ts'; import { runMigrateEngine } from './src/commands/migrate-engine.ts'; const src = await createEngine({ engine: 'pglite' }); await src.connect({ engine: 'pglite' }); await src.initSchema(); try { await runMigrateEngine(src, ['--to', 'postgres']); } catch (e) { console.error(String(e?.reason ?? e?.message ?? e)); process.exit(1); } finally { await src.disconnect(); }",
        ],
        { cwd: join(import.meta.dir, '..'), env: bridgeEnv, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(migEngineProc.exitCode).not.toBe(0);
      expect(await publicTableCount(appUrl)).toBe(2);

      // 1d. skill-brain-bridge direct-engine path refuses bare DATABASE_URL without running initSchema
      const bridgeProc = Bun.spawnSync(
        [
          'bun',
          '-e',
          "import { openSkillBrain } from './src/commands/skill-brain-bridge.ts'; const client = openSkillBrain(); try { const r = await client.call('whoami', {}); console.log(JSON.stringify(r)); } catch (e) { console.error(String(e?.reason ?? e?.message ?? e)); process.exit(1); } finally { await client.close(); }",
        ],
        { cwd: join(import.meta.dir, '..'), env: bridgeEnv, stdout: 'pipe', stderr: 'pipe' },
      );
      expect(bridgeProc.stdout.toString() + bridgeProc.stderr.toString()).toContain(FOREIGN_DATABASE_REASON);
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
      const migEnv = JSON.parse(migRes.stdout) as { code: string; reason: string };
      expect(migEnv.code).toBe('config_error');
      expect(migEnv.reason).toBe(FOREIGN_DATABASE_REASON);
      expect(await publicTableCount(appUrl)).toBe(2);
    }, 120_000);

    test('config-less foreign DB refuses apply-migrations --yes, init --migrate-only, init --non-interactive, search (read-only), and serve without mutating schema or config.json', async () => {
      const home = join(work, 'home-configless');
      mkdirSync(home, { recursive: true });
      expect(runCli(home, ['init', '--pglite', '--no-embedding', '--non-interactive']).code).toBe(0);
      const configPath = join(home, '.gbrain', 'config.json');
      const configBefore = await Bun.file(configPath).text();

      const { url: appUrl } = await createScratchDb(true);
      const appSql = postgres(appUrl, { max: 1, prepare: false });
      try {
        await appSql.unsafe('CREATE TABLE orders (id serial PRIMARY KEY, total int)');
        await appSql.unsafe('CREATE TABLE customers (id serial PRIMARY KEY, email text)');
      } finally {
        await appSql.end();
      }

      // 1. apply-migrations --yes --json (no config table in foreign DB)
      const migRes = runCli(home, ['apply-migrations', '--yes', '--non-interactive', '--no-autopilot-install', '--json'], { DATABASE_URL: appUrl });
      expect(migRes.code).not.toBe(0);
      const migEnv = JSON.parse(migRes.stdout) as { code: string; reason: string };
      expect(migEnv.code).toBe('config_error');
      expect(migEnv.reason).toBe(FOREIGN_DATABASE_REASON);
      expect(await publicTableCount(appUrl)).toBe(2);

      // 2. init --migrate-only --json
      const initMigRes = runCli(home, ['init', '--migrate-only', '--json'], { DATABASE_URL: appUrl });
      expect(initMigRes.code).not.toBe(0);
      const initMigEnv = JSON.parse(initMigRes.stdout) as { code: string; reason: string };
      expect(initMigEnv.code).toBe('config_error');
      expect(initMigEnv.reason).toBe(FOREIGN_DATABASE_REASON);
      expect(await publicTableCount(appUrl)).toBe(2);

      // 3. init --non-interactive --no-embedding --json (without --url)
      const initNiRes = runCli(home, ['init', '--non-interactive', '--no-embedding', '--json'], { DATABASE_URL: appUrl });
      expect(initNiRes.code).not.toBe(0);
      const initNiEnv = JSON.parse(initNiRes.stdout) as { code: string; reason: string };
      expect(initNiEnv.code).toBe('config_error');
      expect(initNiEnv.reason).toBe(FOREIGN_DATABASE_REASON);
      expect(await publicTableCount(appUrl)).toBe(2);
      expect(await Bun.file(configPath).text()).toBe(configBefore);

      // 4. read-only search --json refuses bare DATABASE_URL on foreign DB
      const searchRes = runCli(home, ['search', 'orders', '--json'], { DATABASE_URL: appUrl });
      expect(searchRes.code).not.toBe(0);
      const searchEnv = JSON.parse(searchRes.stdout) as { code: string; reason: string };
      expect(searchEnv.code).toBe('config_error');
      expect(searchEnv.reason).toBe(FOREIGN_DATABASE_REASON);
      expect(await publicTableCount(appUrl)).toBe(2);

      // 5. gbrain serve and serve --access read-only refuse foreign DB instead of entering degraded mode or connecting read-only
      const serveRes = runCli(home, ['serve', '--json'], { DATABASE_URL: appUrl });
      expect(serveRes.code).not.toBe(0);
      expect(serveRes.stdout + serveRes.stderr).toContain('non-gbrain tables');
      const serveRoRes = runCli(home, ['serve', '--access', 'read-only', '--json'], { DATABASE_URL: appUrl });
      expect(serveRoRes.code).not.toBe(0);
      expect(serveRoRes.stdout + serveRoRes.stderr).toContain('non-gbrain tables');

      // 6. gbrain put --dry-run (readOnly connect) refuses foreign DB
      const dryRunRes = runCli(home, ['put', 'notes/dry-run-no', '--dry-run', '--json'], { DATABASE_URL: appUrl }, '---\ntitle: No\n---\nNo.\n');
      expect(dryRunRes.code).not.toBe(0);
      const dryRunEnv = JSON.parse(dryRunRes.stdout) as { code: string; reason: string };
      expect(dryRunEnv.code).toBe('config_error');
      expect(dryRunEnv.reason).toBe(FOREIGN_DATABASE_REASON);

      // 7. gbrain post-upgrade --no-autopilot-install --json refuses foreign DB and NEVER persists bare DATABASE_URL into pre-v0.42 config.json
      const preV042Cfg = JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
      writeFileSync(configPath, preV042Cfg);
      const postUpgRes = runCli(home, ['post-upgrade', '--no-autopilot-install', '--json'], { DATABASE_URL: appUrl });
      expect(postUpgRes.code).not.toBe(0);
      expect(postUpgRes.stdout + postUpgRes.stderr).toContain('foreign_database');
      const cfgAfterPostUpg = JSON.parse(await Bun.file(configPath).text()) as Record<string, unknown>;
      expect(cfgAfterPostUpg.engine).toBe('pglite');
      expect(cfgAfterPostUpg.database_url).toBeUndefined();

      // 8. Non-JSON post-upgrade prints foreign-database message + suggestion to stderr and leaves config untouched
      const postUpgHuman = runCli(home, ['post-upgrade', '--no-autopilot-install'], { DATABASE_URL: appUrl });
      expect(postUpgHuman.code).not.toBe(0);
      expect(postUpgHuman.stderr).toContain('non-gbrain tables');
      expect(await publicTableCount(appUrl)).toBe(2);

      // 9. Brainless settings-only config.json ({ skills }) stays untouched on post-upgrade without DATABASE_URL
      const homeSkillsOnly = join(work, 'home-skills-only');
      mkdirSync(join(homeSkillsOnly, '.gbrain'), { recursive: true });
      const skillsOnlyCfgPath = join(homeSkillsOnly, '.gbrain', 'config.json');
      const skillsOnlyRaw = JSON.stringify({ skills: { resolver: { enabled: true } } });
      writeFileSync(skillsOnlyCfgPath, skillsOnlyRaw);
      const skillsPostUpg = runCli(homeSkillsOnly, ['post-upgrade', '--no-autopilot-install', '--json']);
      expect(skillsPostUpg.code, skillsPostUpg.stderr).toBe(0);
      expect(JSON.parse(await Bun.file(skillsOnlyCfgPath).text())).toEqual({ skills: { resolver: { enabled: true } } });
    }, 150_000);

    test('db-repair --yes refuses pgvector_missing on a vector-less foreign DB with a pages table under bare DATABASE_URL', async () => {
      const home = join(work, 'home-pages-novec');
      mkdirSync(home, { recursive: true });
      expect(runCli(home, ['init', '--pglite', '--no-embedding', '--non-interactive']).code).toBe(0);

      const { url: appUrl } = await createScratchDb(false);
      const appSql = postgres(appUrl, { max: 1, prepare: false });
      try {
        await appSql.unsafe('CREATE TABLE pages (id serial PRIMARY KEY, slug text)');
      } finally {
        await appSql.end();
      }

      const repairRes = runCli(home, ['db-repair', '--yes', '--json'], { DATABASE_URL: appUrl });
      expect(repairRes.code).not.toBe(0);
      const repairJson = JSON.parse(repairRes.stdout) as { fixed: boolean; applied: string[]; tier: string; message: string };
      expect(repairJson.fixed).toBe(false);
      expect(repairJson.applied).toEqual([]);
      expect(repairJson.tier).toBe('manual');
      expect(repairJson.message).toContain('non-gbrain tables');

      const verifySql = postgres(appUrl, { max: 1, prepare: false });
      try {
        const ext = await verifySql`SELECT extname FROM pg_extension WHERE extname = 'vector'`;
        expect(ext.length).toBe(0);
      } finally {
        await verifySql.end();
      }
      expect(await publicTableCount(appUrl)).toBe(1);
    }, 120_000);

    test('init --prefer-postgres refuses bare DATABASE_URL on pages-only foreign DB and non-public search_path foreign DB', async () => {
      // (a) Foreign CMS DB with public.pages only (no config/content_chunks)
      const homePages = join(work, 'home-prefer-pages');
      mkdirSync(homePages, { recursive: true });
      const { url: pagesUrl } = await createScratchDb(true);
      const pagesSql = postgres(pagesUrl, { max: 1, prepare: false });
      try {
        await pagesSql.unsafe('CREATE TABLE pages (id serial PRIMARY KEY, body text)');
      } finally {
        await pagesSql.end();
      }
      const prefPages = runCli(homePages, ['init', '--prefer-postgres', '--no-embedding', '--non-interactive', '--json'], { DATABASE_URL: pagesUrl });
      expect(await publicTableCount(pagesUrl)).toBe(1);
      expect(prefPages.stderr).toContain('refusing to adopt');

      // (b) Foreign DB with empty public schema and non-public search_path schema holding foreign tables
      const homeNonPub = join(work, 'home-prefer-nonpub');
      mkdirSync(homeNonPub, { recursive: true });
      const { name: nonPubDb, url: nonPubUrl } = await createScratchDb(true);
      const nonPubSql = postgres(nonPubUrl, { max: 1, prepare: false });
      try {
        await nonPubSql.unsafe('CREATE SCHEMA app_schema');
        await nonPubSql.unsafe('CREATE TABLE app_schema.invoices (id serial PRIMARY KEY)');
        await nonPubSql.unsafe(`ALTER DATABASE ${nonPubDb} SET search_path TO app_schema`);
      } finally {
        await nonPubSql.end();
      }
      const prefNonPub = runCli(homeNonPub, ['init', '--prefer-postgres', '--no-embedding', '--non-interactive', '--json'], { DATABASE_URL: nonPubUrl });
      const checkNonPub = postgres(nonPubUrl, { max: 1, prepare: false });
      try {
        const [{ n }] = await checkNonPub`SELECT count(*)::int AS n FROM pg_catalog.pg_tables WHERE schemaname = 'app_schema'`;
        expect(Number(n)).toBe(1);
      } finally {
        await checkNonPub.end();
      }
      expect(prefNonPub.stderr).toContain('refusing to adopt');

      // (c) Role with empty leading schema in search_path ("user_empty, public") while foreign tables live in public
      const homeLeadEmpty = join(work, 'home-lead-empty');
      mkdirSync(homeLeadEmpty, { recursive: true });
      expect(runCli(homeLeadEmpty, ['init', '--pglite', '--no-embedding', '--non-interactive']).code).toBe(0);
      const { name: leadDb, url: leadUrl } = await createScratchDb(true);
      const leadSql = postgres(leadUrl, { max: 1, prepare: false });
      try {
        await leadSql.unsafe('CREATE SCHEMA user_empty');
        await leadSql.unsafe('CREATE TABLE public.orders (id serial PRIMARY KEY)');
        await leadSql.unsafe(`ALTER DATABASE ${leadDb} SET search_path TO user_empty, public`);
      } finally {
        await leadSql.end();
      }
      const leadStats = runCli(homeLeadEmpty, ['stats', '--json'], { DATABASE_URL: leadUrl });
      expect(leadStats.code).not.toBe(0);
      const leadEnv = JSON.parse(leadStats.stdout) as { code: string; reason: string };
      expect(leadEnv.code).toBe('config_error');
      expect(leadEnv.reason).toBe(FOREIGN_DATABASE_REASON);
      expect(await publicTableCount(leadUrl)).toBe(1);
    }, 150_000);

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

      // 2. Explicit gbrain init --url (succeeds even when bare DATABASE_URL is ALSO exported!)
      const homeInit = join(work, 'home-init-url');
      mkdirSync(homeInit, { recursive: true });
      const { url: urlInit } = await createScratchDb(true);
      const sql2 = postgres(urlInit, { max: 1, prepare: false });
      try { await sql2.unsafe('CREATE TABLE orders (id serial PRIMARY KEY)'); } finally { await sql2.end(); }
      const initRes = runCli(homeInit, ['init', '--url', urlInit, '--no-embedding', '--non-interactive'], { DATABASE_URL: urlInit });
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
