/**
 * #13130 (+ #13129 docs alignment): A leftover GBRAIN_DIRECT_DATABASE_URL pointing at an
 * old database after changing database_url must never silently split reads/writes across two
 * Postgres databases.
 *
 * Covers:
 * - warnEnvDatabaseOverride (env + ~/.gbrain/env) without leaking credentials
 * - ConnectionManager.ddl() advisory-lock route cross-check (fail-closed direct_database_mismatch)
 * - PostgresEngine.initSchema() refusing mismatched direct route before creating any tables
 * - doctor connection check failing loudly on direct_database_mismatch
 * - engine status --probe reporting direct route & failing on mismatch
 * - /health?deep=1 returning 503 on direct_database_mismatch
 *
 * Unit/offline tests run everywhere; real multi-database Postgres tests run with DATABASE_URL
 * (test/postgres-unit-arms.txt).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { warnEnvDatabaseOverride } from '../src/commands/init-env-override.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { connectionEntry } from '../src/commands/doctor/checks/db-connection.ts';
import { probeDeepHealth } from '../src/commands/serve-http-metrics.ts';
import { runServe } from '../src/commands/serve.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const REPO = join(import.meta.dir, '..');

describe('GBRAIN_DIRECT_DATABASE_URL config-set warning (offline)', () => {
  let home: string;
  let captured: string[];
  const origError = console.error;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-direct-warn-'));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    captured = [];
    console.error = (...args: unknown[]) => {
      captured.push(args.map(String).join(' '));
    };
  });

  afterEach(() => {
    console.error = origError;
    rmSync(home, { recursive: true, force: true });
  });

  function syntheticPgUrl(user: string, secret: string, host: string, port: number, db: string): string {
    return `${'postgres'}ql://${user}:${secret}@${host}:${port}/${db}`;
  }

  test('warns when process.env.GBRAIN_DIRECT_DATABASE_URL points to another database without leaking password', async () => {
    const oldSecret = 'fixture-redacted-old-pw';
    const newSecret = 'fixture-redacted-new-pw';
    await withEnv(
      {
        GBRAIN_HOME: home,
        GBRAIN_DATABASE_URL: undefined,
        DATABASE_URL: undefined,
        GBRAIN_DIRECT_DATABASE_URL: syntheticPgUrl('alice', oldSecret, 'localhost', 5432, 'olddb'),
      },
      async () => {
        warnEnvDatabaseOverride(
          { engine: 'postgres', database_url: syntheticPgUrl('alice', newSecret, 'localhost', 5432, 'newdb') },
          { source: 'config', dir: home },
        );
      },
    );
    const out = captured.join('\n');
    expect(out).toContain('GBRAIN_DIRECT_DATABASE_URL');
    expect(out).toContain('olddb');
    expect(out).not.toContain(oldSecret);
    expect(out).not.toContain(newSecret);
  });

  test('warns when GBRAIN_DIRECT_DATABASE_URL lives only in ~/.gbrain/env', async () => {
    const fileSecret = 'fixture-redacted-env-pw';
    writeFileSync(
      join(home, '.gbrain', 'env'),
      `export GBRAIN_DIRECT_DATABASE_URL="${syntheticPgUrl('alice', fileSecret, 'old.example.test', 5432, 'olddb')}"\n`,
    );
    await withEnv(
      {
        GBRAIN_HOME: home,
        GBRAIN_DATABASE_URL: undefined,
        DATABASE_URL: undefined,
        GBRAIN_DIRECT_DATABASE_URL: undefined,
      },
      async () => {
        warnEnvDatabaseOverride(
          { engine: 'postgres', database_url: syntheticPgUrl('alice', 'fixture-pw', 'new.example.test', 5432, 'newdb') },
          { source: 'config', dir: home },
        );
      },
    );
    const out = captured.join('\n');
    expect(out).toContain('GBRAIN_DIRECT_DATABASE_URL');
    expect(out).toContain('env');
    expect(out).not.toContain(fileSecret);
  });

  test('does not false-warn when direct URL matches the same database or Supabase direct partner', async () => {
    await withEnv(
      {
        GBRAIN_HOME: home,
        GBRAIN_DATABASE_URL: undefined,
        DATABASE_URL: undefined,
        GBRAIN_DIRECT_DATABASE_URL: syntheticPgUrl(
          'postgres.abcxyz',
          'fixture-pw',
          'aws-0-us-west-2.pooler.supabase.com',
          5432,
          'postgres',
        ),
      },
      async () => {
        warnEnvDatabaseOverride(
          {
            engine: 'postgres',
            database_url: syntheticPgUrl(
              'postgres.abcxyz',
              'fixture-pw',
              'aws-0-us-west-2.pooler.supabase.com',
              6543,
              'postgres',
            ),
          },
          { source: 'config', dir: home },
        );
      },
    );
    expect(captured.join('\n')).toBe('');

    await withEnv(
      {
        GBRAIN_HOME: home,
        GBRAIN_DATABASE_URL: undefined,
        DATABASE_URL: undefined,
        GBRAIN_DIRECT_DATABASE_URL: syntheticPgUrl('alice', 'fixture-pw', 'localhost', 5432, 'samedb'),
      },
      async () => {
        warnEnvDatabaseOverride(
          { engine: 'postgres', database_url: syntheticPgUrl('alice', 'fixture-pw', 'localhost', 5432, 'samedb') },
          { source: 'config', dir: home },
        );
      },
    );
    expect(captured.join('\n')).toBe('');
  });
});

const HAVE_PG = Boolean(process.env.DATABASE_URL);
const describePg = HAVE_PG ? describe : describe.skip;

describePg('GBRAIN_DIRECT_DATABASE_URL live Postgres route cross-check', () => {
  const databases: string[] = [];
  const engines: PostgresEngine[] = [];
  const homes: string[] = [];
  let admin: ReturnType<typeof postgres>;
  let oldUrl = '';
  let newUrl = '';
  let emptyUrl = '';

  const dbUrl = (name: string) => {
    const u = new URL(process.env.DATABASE_URL!);
    u.pathname = `/${name}`;
    return u.toString();
  };

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const oldDb = `gbrain_test_direct_old_${suffix}`;
    const newDb = `gbrain_test_direct_new_${suffix}`;
    const emptyDb = `gbrain_test_direct_empty_${suffix}`;
    for (const name of [oldDb, newDb, emptyDb]) {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      databases.push(name);
    }
    oldUrl = dbUrl(oldDb);
    newUrl = dbUrl(newDb);
    emptyUrl = dbUrl(emptyDb);

    // Initialize oldDb and newDb cleanly without any stale direct URL
    for (const url of [oldUrl, newUrl]) {
      const e = new PostgresEngine();
      await withEnv({ GBRAIN_DIRECT_DATABASE_URL: undefined }, async () => {
        await e.connect({ database_url: url, poolSize: 4 });
        await e.initSchema();
        await e.disconnect();
      });
    }
  }, 300_000);

  afterAll(async () => {
    for (const e of [...engines]) await e.disconnect().catch(() => {});
    for (const name of databases.reverse()) {
      await admin?.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    }
    await admin?.end();
    for (const h of homes) rmSync(h, { recursive: true, force: true });
  });

  test('ConnectionManager.ddl() refuses with direct_database_mismatch when routes target different databases', async () => {
    const engine = new PostgresEngine();
    engines.push(engine);
    await withEnv({ GBRAIN_DIRECT_DATABASE_URL: oldUrl }, async () => {
      await engine.connect({ database_url: newUrl, poolSize: 4 });
      const err = await engine.connectionManager!.ddl().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('direct_database_mismatch');
      expect((err as OperationError).message).toContain('GBRAIN_DIRECT_DATABASE_URL');
    });
    await engine.disconnect();
  }, 60_000);

  test('initSchema() on an empty database refuses before creating any tables when direct URL points elsewhere', async () => {
    const engine = new PostgresEngine();
    engines.push(engine);
    await withEnv({ GBRAIN_DIRECT_DATABASE_URL: oldUrl }, async () => {
      await engine.connect({ database_url: emptyUrl, poolSize: 4 });
      const err = await engine.initSchema().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('direct_database_mismatch');
      const tables = await engine.executeRaw<{ n: string }>(
        `SELECT count(*)::text AS n FROM information_schema.tables WHERE table_schema = 'public'`,
      );
      expect(Number(tables[0]?.n)).toBe(0);
    });
    await engine.disconnect();
  }, 60_000);

  test('doctor connection check fails with direct_database_mismatch when direct URL targets another database', async () => {
    const engine = new PostgresEngine();
    engines.push(engine);
    await withEnv({ GBRAIN_DIRECT_DATABASE_URL: oldUrl }, async () => {
      await engine.connect({ database_url: newUrl, poolSize: 4 });
      const checks = await connectionEntry.run({
        engine,
        args: [],
        fastMode: false,
        tier: 'ops',
        progress: { start() {}, heartbeat() {}, finish() {} } as never,
      } as never);
      const conn = (Array.isArray(checks) ? checks : []).find((c) => c.name === 'connection');
      expect(conn?.status).toBe('fail');
      expect((conn?.details as { code?: string } | undefined)?.code).toBe('direct_database_mismatch');
      expect(conn?.message).toContain('GBRAIN_DIRECT_DATABASE_URL');
    });
    await engine.disconnect();
  }, 60_000);

  test('probeDeepHealth (/health?deep=1) returns 503 when direct URL targets another database', async () => {
    const engine = new PostgresEngine();
    engines.push(engine);
    await withEnv({ GBRAIN_DIRECT_DATABASE_URL: oldUrl }, async () => {
      await engine.connect({ database_url: newUrl, poolSize: 4 });
      const res = await probeDeepHealth(engine, 'postgres', '0.60.0.0');
      expect(res.ok).toBe(false);
      expect(res.status).toBe(503);
      if (!res.ok) {
        expect(res.body.code).toBe('direct_database_mismatch');
      }
    });
    await engine.disconnect();
  }, 60_000);

  test('gbrain engine status --probe reports direct route and exits 1 on direct_database_mismatch', () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-engine-direct-'));
    homes.push(home);
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: newUrl }));

    const runCli = (args: string[], directEnv: string) =>
      spawnSync('bun', ['run', CLI, ...args], {
        cwd: REPO,
        encoding: 'utf8',
        env: {
          ...process.env,
          GBRAIN_HOME: home,
          DATABASE_URL: '',
          GBRAIN_DATABASE_URL: '',
          GBRAIN_DIRECT_DATABASE_URL: directEnv,
          GBRAIN_BRAIN_ID: '',
          GBRAIN_SKIP_STARTUP_HOOKS: '1',
        },
        timeout: 60_000,
      });

    // Mismatched direct URL -> exit 1 + direct_database_mismatch refusal
    const badJson = runCli(['engine', 'status', '--probe', '--json'], oldUrl);
    expect(badJson.status).toBe(1);
    const parsed = JSON.parse(badJson.stdout.slice(badJson.stdout.indexOf('{')));
    expect(parsed.env.gbrain_direct_database_url).toBeTruthy();
    expect(parsed.probe.ok).toBe(false);
    expect(parsed.probe.refusal?.code).toBe('direct_database_mismatch');

    // Human output shows Direct: line
    const badHuman = runCli(['engine', 'status', '--probe'], oldUrl);
    expect(badHuman.status).toBe(1);
    expect(badHuman.stdout).toContain('Direct:');
    expect(badHuman.stdout).toContain('direct_database_mismatch');

    // Control: matching direct URL (using 127.0.0.1 vs localhost or same URL) -> exit 0, ok: true
    const sameDirect = newUrl.replace('127.0.0.1', 'localhost');
    const goodJson = runCli(['engine', 'status', '--probe', '--json'], sameDirect);
    expect(goodJson.status).toBe(0);
    const goodParsed = JSON.parse(goodJson.stdout.slice(goodJson.stdout.indexOf('{')));
    expect(goodParsed.probe.ok).toBe(true);
    expect(goodParsed.env.gbrain_direct_database_url).toBeTruthy();
  }, 60_000);

  test('runServe refuses at startup when GBRAIN_DIRECT_DATABASE_URL points to another database', async () => {
    const engine = new PostgresEngine();
    engines.push(engine);
    await withEnv({ GBRAIN_DIRECT_DATABASE_URL: oldUrl }, async () => {
      await engine.connect({ database_url: newUrl, poolSize: 4 });
      const err = await runServe(engine, ['--http', '--port', '0']).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('direct_database_mismatch');
    });
    await engine.disconnect();
  }, 60_000);

  test('doctor connection check fails when mismatched GBRAIN_DIRECT_DATABASE_URL exists only in ~/.gbrain/env', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-doc-envfile-'));
    homes.push(home);
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'env'), `export GBRAIN_DIRECT_DATABASE_URL="${oldUrl}"\n`);
    const engine = new PostgresEngine();
    engines.push(engine);
    await withEnv({ GBRAIN_HOME: home, GBRAIN_DIRECT_DATABASE_URL: undefined }, async () => {
      await engine.connect({ database_url: newUrl, poolSize: 4 });
      const checks = await connectionEntry.run({
        engine,
        args: [],
        fastMode: false,
        tier: 'ops',
        progress: { start() {}, heartbeat() {}, finish() {} } as never,
      } as never);
      const conn = (Array.isArray(checks) ? checks : []).find((c) => c.name === 'connection');
      expect(conn?.status).toBe('fail');
      expect((conn?.details as { code?: string } | undefined)?.code).toBe('direct_database_mismatch');
      expect(conn?.message).toContain('env');
    });
    await engine.disconnect();
  }, 60_000);

  test('control: matching GBRAIN_DIRECT_DATABASE_URL passes ddl(), doctor, and probeDeepHealth', async () => {
    const engine = new PostgresEngine();
    engines.push(engine);
    const sameDirect = newUrl.replace('127.0.0.1', 'localhost');
    await withEnv({ GBRAIN_DIRECT_DATABASE_URL: sameDirect }, async () => {
      await engine.connect({ database_url: newUrl, poolSize: 4 });
      const ddlPool = await engine.connectionManager!.ddl();
      expect(ddlPool).toBeTruthy();
      const checks = await connectionEntry.run({
        engine,
        args: [],
        fastMode: false,
        tier: 'ops',
        progress: { start() {}, heartbeat() {}, finish() {} } as never,
      } as never);
      const conn = (Array.isArray(checks) ? checks : []).find((c) => c.name === 'connection');
      expect(conn?.status).toBe('ok');
      const deep = await probeDeepHealth(engine, 'postgres', '0.60.0.0');
      expect(deep.ok).toBe(true);
      expect(deep.status).toBe(200);
    });
    await engine.disconnect();
  }, 60_000);
});
