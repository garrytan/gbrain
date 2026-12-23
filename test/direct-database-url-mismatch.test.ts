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
import {
  classifyStaticDirectUrlMismatch,
  findStaticDirectUrlMismatch,
  readDirectUrlFromEnvFile,
} from '../src/commands/direct-env-check.ts';
import { MainPoolCrossCheckError, verifyPoolsReachSameDatabase } from '../src/core/postgres-engine/direct-route-crosscheck.ts';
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

  test('static mismatch classifies Supabase project ref, non-pooler port, IPv6 loopback, and env-file precedence accurately', () => {
    const refA6543 = syntheticPgUrl('postgres.projrefaaa', 'fixture-pw', 'aws-0-us-east-1.pooler.supabase.com', 6543, 'postgres');
    const refB5432 = syntheticPgUrl('postgres.projrefbbb', 'fixture-pw', 'aws-0-us-east-1.pooler.supabase.com', 5432, 'postgres');
    expect(classifyStaticDirectUrlMismatch(refA6543, refB5432)).toBe('supabase_ref');

    const local5432 = syntheticPgUrl('alice', 'fixture-pw', 'localhost', 5432, 'gbrain');
    const local5434 = syntheticPgUrl('alice', 'fixture-pw', 'localhost', 5434, 'gbrain');
    const ipv65432 = syntheticPgUrl('alice', 'fixture-pw', '[::1]', 5432, 'gbrain');
    expect(classifyStaticDirectUrlMismatch(local5432, local5434)).toBe('port');
    expect(classifyStaticDirectUrlMismatch(local5432, ipv65432)).toBeNull();

    const pgbouncer = syntheticPgUrl('alice', 'fixture-pw', 'pgbouncer.example.test', 6432, 'gbrain');
    const directHost = syntheticPgUrl('alice', 'fixture-pw', 'postgres.example.test', 5432, 'gbrain');
    expect(classifyStaticDirectUrlMismatch(pgbouncer, directHost)).toBe('host');

    // readDirectUrlFromEnvFile: last assignment wins, quoted trailing comments work, unset clears
    const envPath = join(home, '.gbrain', 'env');
    writeFileSync(
      envPath,
      [
        `export GBRAIN_DIRECT_DATABASE_URL="${syntheticPgUrl('alice', 'pw', 'first.example.test', 5432, 'firstdb')}" # stale`,
        `export GBRAIN_DIRECT_DATABASE_URL="${syntheticPgUrl('alice', 'pw', 'second.example.test', 5432, 'seconddb')}" # active`,
      ].join('\n') + '\n',
    );
    expect(readDirectUrlFromEnvFile(envPath)).toContain('seconddb');

    writeFileSync(
      envPath,
      [
        `export GBRAIN_DIRECT_DATABASE_URL="${syntheticPgUrl('alice', 'pw', 'first.example.test', 5432, 'firstdb')}"`,
        'unset GBRAIN_DIRECT_DATABASE_URL',
      ].join('\n') + '\n',
    );
    expect(readDirectUrlFromEnvFile(envPath)).toBeNull();

    // GBRAIN_DISABLE_DIRECT_POOL=1 disables static mismatch hints
    expect(
      findStaticDirectUrlMismatch(local5432, {
        env: { GBRAIN_DISABLE_DIRECT_POOL: '1', GBRAIN_DIRECT_DATABASE_URL: syntheticPgUrl('alice', 'pw', 'other.example.test', 5432, 'otherdb') },
      }),
    ).toBeNull();
  });

  test('verifyPoolsReachSameDatabase 42501 fallback detects db/sysid mismatch and wraps read-pool errors', async () => {
    const privilegeDenied = Object.assign(new Error('permission denied'), { code: '42501', severity: 'ERROR' });
    const makeStubPool = (opts: { db?: string; sysid?: string | null; failRead?: Error }) => {
      const fn = (async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (opts.failRead) throw opts.failRead;
        if (sql.includes('pg_control_system')) {
          if (opts.sysid === null) throw privilegeDenied;
          return [{ sysid: opts.sysid }];
        }
        if (sql.includes('current_database')) return [{ db: opts.db ?? 'gbrain' }];
        return [];
      }) as unknown as ReturnType<typeof postgres>;
      (fn as unknown as { begin: (...args: unknown[]) => Promise<unknown> }).begin = async () => {
        throw privilegeDenied;
      };
      return fn;
    };

    // Differing DB name under 42501 -> direct_database_mismatch
    await expect(
      verifyPoolsReachSameDatabase(makeStubPool({ db: 'newdb', sysid: '111' }), makeStubPool({ db: 'olddb', sysid: '111' }), {
        mainTarget: 'host/newdb',
        directTarget: 'host/olddb',
      }),
    ).rejects.toMatchObject({ code: 'direct_database_mismatch' });

    // Differing cluster system_identifier under 42501 -> direct_database_mismatch
    await expect(
      verifyPoolsReachSameDatabase(makeStubPool({ db: 'gbrain', sysid: '111' }), makeStubPool({ db: 'gbrain', sysid: '222' }), {
        mainTarget: 'a/gbrain',
        directTarget: 'b/gbrain',
      }),
    ).rejects.toMatchObject({ code: 'direct_database_mismatch' });

    // Same DB name when sysid is unreadable -> succeeds with stderr notice
    await expect(
      verifyPoolsReachSameDatabase(makeStubPool({ db: 'gbrain', sysid: null }), makeStubPool({ db: 'gbrain', sysid: null }), {
        mainTarget: 'a/gbrain',
        directTarget: 'b/gbrain',
      }),
    ).resolves.toBeUndefined();

    // Main read-pool network error inside lock probe -> wrapped as MainPoolCrossCheckError (never blames direct route)
    const connErr = Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const goodDirect = (async () => []) as unknown as ReturnType<typeof postgres>;
    (goodDirect as unknown as { begin: (_mode: string, cb: (tx: unknown) => Promise<unknown>) => Promise<unknown> }).begin =
      async (_mode, cb) =>
        cb(async (strings: TemplateStringsArray) => {
          const sql = strings.join(' ');
          if (sql.includes('pg_backend_pid')) return [{ pid: 42, db: 'gbrain' }];
          return [];
        });
    const badMain = (async () => {
      throw connErr;
    }) as unknown as ReturnType<typeof postgres>;
    await expect(
      verifyPoolsReachSameDatabase(badMain, goodDirect, { mainTarget: 'a/gbrain', directTarget: 'b/gbrain' }),
    ).rejects.toBeInstanceOf(MainPoolCrossCheckError);
  });

  test('requireServerProof refuses two databases that only share a name', async () => {
    const privilegeDenied = Object.assign(new Error('permission denied'), { code: '42501', severity: 'ERROR' });
    const pool = (sysid: string | null) => {
      const query = (async (strings: TemplateStringsArray) => {
        if (!strings.join(' ').includes('pg_control_system')) return [{ db: 'gbrain', started: '1.5' }];
        if (sysid === null) throw privilegeDenied;
        return [{ sysid }];
      }) as unknown as ReturnType<typeof postgres>;
      return Object.assign(query, { begin: async () => { throw privilegeDenied; } }) as unknown as ReturnType<typeof postgres>;
    };
    const labels = { mainTarget: 'a/gbrain', directTarget: 'b/gbrain', requireServerProof: true };
    for (const [main, worker] of [[null, null], ['111', null], [null, '111']] as const) {
      await expect(verifyPoolsReachSameDatabase(pool(main), pool(worker), labels)).rejects.toMatchObject({ code: 'direct_database_mismatch' });
    }
    await expect(verifyPoolsReachSameDatabase(pool('111'), pool('111'), labels)).resolves.toBeUndefined();
  });

  for (const denied of ['current_database(', 'pg_backend_pid(', 'pg_locks']) {
    test(`a copy of the brain on another server is refused for a role that may not use ${denied.replace('(', '()')}`, async () => {
      // A restored backup or promoted standby keeps the database name and the system_identifier; the lock and the start time tell them apart.
      const pool = (seen: boolean, started: string | null) => {
        const query = (async (strings: TemplateStringsArray) => {
          const sql = strings.join(' ');
          if (sql.includes(denied)) throw Object.assign(new Error('permission denied'), { code: '42501', severity: 'ERROR' });
          if (sql.includes('pg_control_system')) return [{ sysid: '111' }];
          if (sql.includes('pg_postmaster_start_time')) return [{ started }];
          return [{ pid: 42, db: 'gbrain', seen }];
        }) as unknown as ReturnType<typeof postgres>;
        return Object.assign(query, { begin: async (_mode: string, cb: (tx: unknown) => Promise<unknown>) => cb(query) }) as unknown as ReturnType<typeof postgres>;
      };
      const labels = { mainTarget: 'a/gbrain', directTarget: 'b/gbrain', requireServerProof: true };
      await expect(verifyPoolsReachSameDatabase(pool(true, '1.5'), pool(true, '1.5'), labels)).resolves.toBeUndefined();
      await expect(verifyPoolsReachSameDatabase(pool(false, '1.5'), pool(false, '2.5'), labels)).rejects.toMatchObject({ code: 'direct_database_mismatch' });
      if (denied === 'pg_locks') for (const [main, direct] of [[null, null], ['1.5', null], [null, '1.5']] as const) await expect(verifyPoolsReachSameDatabase(pool(false, main), pool(false, direct), labels)).rejects.toMatchObject({ code: 'direct_database_mismatch' });
    });
  }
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
        const oldName = new URL(oldUrl.replace(/^postgres(ql)?:\/\//, 'http://')).pathname.replace(/^\/+/, '');
        const newName = new URL(newUrl.replace(/^postgres(ql)?:\/\//, 'http://')).pathname.replace(/^\/+/, '');
        // Unauthenticated /health must never echo internal DB hostnames or database names
        expect(res.body.error_description).not.toContain(oldName);
        expect(res.body.error_description).not.toContain(newName);
        expect(res.body.error_description).not.toContain('127.0.0.1');
      }
      // Unauthenticated /health must never mutate _killSwitch
      expect(engine.connectionManager?.isKillSwitchActive()).toBe(false);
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

  test('gbrain serve stays up on non-mismatch direct-route auth error (28P01) while still refusing mismatch', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-serve-auth-'));
    homes.push(home);
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: newUrl }));

    const wrongPwUrl = new URL(newUrl.replace(/^postgres(ql)?:\/\//, 'http://'));
    wrongPwUrl.password = 'bad';
    const wrongDirect = wrongPwUrl.toString().replace(/^http:\/\//, `${'postgres'}ql://`);

    const initMsg = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    }) + '\n';

    const proc = Bun.spawn(['bun', 'run', CLI, 'serve'], {
      cwd: REPO,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        GBRAIN_HOME: home,
        DATABASE_URL: '',
        GBRAIN_DATABASE_URL: '',
        GBRAIN_DIRECT_DATABASE_URL: wrongDirect,
        GBRAIN_BRAIN_ID: '',
        GBRAIN_SKIP_STARTUP_HOOKS: '1',
      },
    });
    let stdout = '';
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      proc.stdin.write(initMsg);
      await proc.stdin.flush();
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !stdout.includes('"id":1')) {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), 5000)),
        ]);
        if (chunk.value) stdout += decoder.decode(chunk.value, { stream: true });
        if (chunk.done) break;
      }
    } finally {
      reader.releaseLock();
      proc.stdin.end();
      proc.kill('SIGTERM');
      await proc.exited;
    }
    const stderr = await new Response(proc.stderr).text();
    expect(stdout).toContain('"id":1');
    expect(stderr).toContain('direct-route startup check deferred');
  }, 30_000);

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

  test('doctor emits warn (not fail) for non-Supabase host-only diff in ~/.gbrain/env with same DB name', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-doc-hostwarn-'));
    homes.push(home);
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const parsedNew = new URL(newUrl.replace(/^postgres(ql)?:\/\//, 'http://'));
    const sameDbDifferentHost = `${'postgres'}ql://${'alice'}:${'pw'}@postgres.example.test:5432/${parsedNew.pathname.replace(/^\/+/, '')}`;
    writeFileSync(join(home, '.gbrain', 'env'), `export GBRAIN_DIRECT_DATABASE_URL="${sameDbDifferentHost}"\n`);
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
      expect(conn?.status).toBe('warn');
      expect(conn?.message).toContain('could not be verified');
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

  test('a direct login that may not run current_database() is accepted on the same database and refused on another one', async () => {
    const role = `gbrain_test_noname_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const pools: ReturnType<typeof postgres>[] = [];
    const open = (url: string) => { const p = postgres(url, { max: 1, prepare: false, onnotice: () => undefined }); pools.push(p); return p; };
    const as = (url: string) => { const u = new URL(url); u.username = role; u.password = 'gbtest'; return u.toString(); };
    await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'gbtest'`);
    try {
      const main = open(newUrl);
      for (const owner of [main, open(oldUrl)]) await owner.unsafe('REVOKE EXECUTE ON FUNCTION pg_catalog.current_database() FROM PUBLIC');
      const [same, other] = [open(as(newUrl)), open(as(oldUrl))];
      const labels = { mainTarget: 'a/new', directTarget: 'b/direct', requireServerProof: true };
      for (const p of [same, other]) await expect(p`SELECT current_database()`.then(() => 'allowed')).rejects.toMatchObject({ code: '42501' });
      await expect(verifyPoolsReachSameDatabase(main, same, labels)).resolves.toBeUndefined();
      await expect(verifyPoolsReachSameDatabase(main, other, labels)).rejects.toMatchObject({ code: 'direct_database_mismatch' });
    } finally {
      for (const url of [newUrl, oldUrl]) await open(url).unsafe('GRANT EXECUTE ON FUNCTION pg_catalog.current_database() TO PUBLIC').catch(() => undefined);
      await Promise.all(pools.map((p) => p.end({ timeout: 5 })));
      await admin.unsafe(`DROP ROLE IF EXISTS ${role}`);
    }
  }, 60_000);
});
