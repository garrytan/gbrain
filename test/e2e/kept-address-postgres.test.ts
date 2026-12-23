/** Which connections decide where an address leads for the rest of the process, and which ones don't (#13736). */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { loadConfig } from '../../src/core/config.ts';
import * as db from '../../src/core/db.ts';
import { probeTarget, resolveTargetRoutes } from '../../src/core/persistence/graduation-target.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { withEnv } from '../helpers/with-env.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

describeDb('the first connection to an address decides where it leads', () => {
  const id = randomUUID().replaceAll('-', '').slice(0, 16);
  const [a, b] = [`gbrain_test_kept_a_${id}`, `gbrain_test_kept_b_${id}`];
  let admin: ReturnType<typeof postgres>;
  let next = 0;
  /** An address of its own that names no database. */
  const address = (login?: { user: string; password?: string }) => {
    const url = new URL(DATABASE_URL!);
    url.pathname = '/';
    url.search = `?application_name=kept_${id}_${next++}`;
    if (login) Object.assign(url, { username: login.user, password: login.password ?? '' });
    return url.toString();
  };
  const named = (database: string) => { const url = new URL(address()); url.pathname = `/${database}`; return url.toString(); };
  const databaseOf = async (engine: PostgresEngine) => (await engine.executeRaw<{ name: string }>('SELECT current_database() AS name'))[0]?.name;
  const openAt = async (url: string, database: string, poolSize?: number) => {
    const engine = new PostgresEngine();
    await inDatabase(database, () => engine.connect({ database_url: url, poolSize }));
    return engine;
  };
  const inDatabase = <T>(PGDATABASE: string | undefined, run: () => Promise<T>, more: Record<string, string | undefined> = {}) =>
    withEnv({ PGDATABASE, PGUSER: undefined, PGUSERNAME: undefined, GBRAIN_DIRECT_DATABASE_URL: undefined, ...more }, run);

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(DATABASE_URL!);
    admin = postgres(DATABASE_URL!, { max: 1 });
    for (const name of [a, b]) await admin.unsafe(`CREATE DATABASE ${name}`);
  });
  afterEach(async () => { await db.disconnect(); });
  afterAll(async () => {
    for (const name of [a, b]) await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  test('a password with @ in it is not part of the address, a user name with @ is', async () => {
    const [short, long] = [`gbrain_test_${id}`, `gbrain_test_${id}@team`];
    for (const role of [short, long]) await admin.unsafe(`CREATE ROLE "${role}" LOGIN PASSWORD 'pw@team'`);
    const base = new URL(address());
    const written = (login: string) => `postgresql://${login}@${base.host}/${base.search}`;
    try {
      const first = await openAt(written(`${short}:pw@team`), a, 1);
      const other = new PostgresEngine();
      await inDatabase(b, () => other.connect({ database_url: written(long), poolSize: 1 }), { PGPASSWORD: 'pw@team' });
      expect(await other.executeRaw('SELECT current_database() AS name, current_user AS login')).toMatchObject([{ name: b, login: long }]);
      const again = await openAt(written(`${short}:pw%40team`), b, 1);
      expect(await databaseOf(again)).toBe(a);
      for (const engine of [first, other, again]) await engine.disconnect();
    } finally {
      for (const role of [short, long]) await admin.unsafe(`DROP ROLE "${role}"`);
    }
  }, 60_000);

  test('a connection closed before it was open decides nothing', async () => {
    const url = address();
    const engine = new PostgresEngine();
    let settled!: () => void;
    const opened = new Promise<void>(resolve => { settled = resolve; });
    engine.registerBeforeDisconnect(() => opened);
    const connecting = inDatabase(a, () => engine.connect({ database_url: url, poolSize: 1 })).then(() => null, error => error as { code?: string }).finally(settled);
    const closing = engine.disconnect();
    expect((await connecting)?.code).toBe('CONNECTION_ENDED');
    await closing;
    const retry = await openAt(url, b, 1);
    expect(await databaseOf(retry)).toBe(b);
    await retry.disconnect();
  }, 60_000);

  test('an engine that joins a main connection that then fails decides nothing', async () => {
    const url = address({ user: 'postgres', password: 'wrong' });
    const right = new URL(url);
    right.password = new URL(DATABASE_URL!).password;
    const role = `gbrain_test_${id}_joins`;
    right.username = role;
    const wrong = new URL(url);
    wrong.username = role;
    await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${right.password}'`);
    try {
      const joined = await inDatabase(a, async () => {
        const owner = new PostgresEngine().connect({ database_url: wrong.toString() }).then(() => null, error => error as Error);
        const borrower = new PostgresEngine();
        const joining = borrower.connect({ database_url: wrong.toString() }).then(() => null, error => error as Error);
        expect(await joining).toBeNull();
        expect(await owner).toBeInstanceOf(Error);
        expect(borrower.connectionManager).toBeNull();
        return borrower;
      }, { GBRAIN_DIRECT_DATABASE_URL: wrong.toString() });
      await inDatabase(b, async () => { await expect(joined.reconnect()).rejects.toMatchObject({ reason: 'database_url_mismatch' }); }, { PGPASSWORD: right.password });
      await expect(joined.executeRaw('SELECT 1')).rejects.toThrow();
      await joined.disconnect();
      const retry = await openAt(right.toString(), b);
      expect(await databaseOf(retry)).toBe(b);
    } finally {
      await db.disconnect();
      await admin.unsafe(`DROP ROLE ${role}`);
    }
  }, 60_000);

  test('an engine that joins a main connection fails with it, and never moves to another database', async () => {
    const url = address();
    const holder = postgres(named(a), { max: 1 });
    await holder`CREATE TABLE config (key text PRIMARY KEY, value text)`;
    const lock = await holder.reserve();
    try {
      await lock`BEGIN`;
      await lock`LOCK TABLE config IN ACCESS EXCLUSIVE MODE`;
      const borrower = new PostgresEngine();
      const opening = await inDatabase(a, async () => {
        const work = new PostgresEngine().connect({ database_url: url }).then(() => null, error => error as Error);
        await borrower.connect({ database_url: url });
        return { work };
      });
      expect(await databaseOf(borrower)).toBe(a);
      const elsewhere = await openAt(url, b, 1);
      expect(await databaseOf(elsewhere)).toBe(b);
      await lock`COMMIT`;
      expect((await opening.work)?.message).toContain('Database connection address mismatch');
      expect(borrower.connectionManager).toBeNull();
      await inDatabase(b, async () => { await expect(borrower.reconnect()).rejects.toMatchObject({ reason: 'database_url_mismatch' }); });
      const main = await openAt(url, b);
      expect(await databaseOf(main)).toBe(b);
      await expect(borrower.executeRaw('SELECT 1')).rejects.toMatchObject({ reason: 'database_url_mismatch' });
      for (const engine of [borrower, main, elsewhere]) await engine.disconnect();
    } finally {
      lock.release();
      await holder.end();
    }
  }, 60_000);

  for (const [name, poolSize] of [['a named brain', 1], ['the main connection', undefined]] as const) {
    test(`${name}: the direct address leads where it did when the brain opened, also when gbrain reads its .env meanwhile`, async () => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-kept-'));
      mkdirSync(join(home, '.gbrain'));
      writeFileSync(join(home, '.gbrain', '.env'), `PGDATABASE=${b}\n`);
      const role = `${a}`;
      await admin.unsafe(`CREATE ROLE ${role} LOGIN SUPERUSER PASSWORD 'example'`);
      const [url, direct] = [address({ user: role, password: 'example' }), address({ user: role, password: 'example' })];
      const engine = new PostgresEngine();
      try {
        await inDatabase(undefined, async () => {
          const connecting = engine.connect({ database_url: url, poolSize });
          loadConfig();
          expect(process.env.PGDATABASE).toBe(b);
          await connecting;
          expect(await databaseOf(engine)).toBe(a);
          const [row] = await (await engine.connectionManager!.ddl())`SELECT current_database() AS name`;
          expect(row?.name).toBe(a);
        }, { GBRAIN_DIRECT_DATABASE_URL: direct, GBRAIN_HOME: home, HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined });
      } finally {
        await engine.disconnect();
        await db.disconnect();
        await admin.unsafe(`DROP ROLE ${role}`);
        rmSync(home, { recursive: true, force: true });
      }
    }, 60_000);
  }

  /** Runs `during` while opening the main connection to `a` waits for its `config` table. */
  const whileOpening = async (start: () => Promise<unknown>[], during: () => Promise<void>) => {
    const blocker = postgres(named(a), { max: 1, onnotice: () => {} });
    try {
      await blocker.unsafe('CREATE TABLE IF NOT EXISTS config (key text PRIMARY KEY, value text)');
      await blocker.unsafe('BEGIN; LOCK TABLE config IN ACCESS EXCLUSIVE MODE');
      const opened = start().map(work => work.then(() => null, error => error as { code?: string }));
      for (let i = 0; ; i++) {
        const [row] = await admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${a} AND wait_event_type = 'Lock'`;
        if (row?.n) break;
        if (i > 200) throw new Error('nothing waits for the lock');
        await Bun.sleep(25);
      }
      await during();
      await blocker.unsafe('COMMIT');
      return await Promise.all(opened);
    } finally {
      await blocker.end({ timeout: 1 });
    }
  };

  test('an engine that joined a main connection that failed can reconnect while its address leads to the same place', async () => {
    const borrower = new PostgresEngine();
    await inDatabase(a, async () => {
      const url = address();
      const wrong = new URL(url);
      const PGPASSWORD = decodeURIComponent(wrong.password);
      wrong.password = '';
      const opening = withEnv({ PGPASSWORD: 'wrong' }, async () => {
        const work = new PostgresEngine().connect({ database_url: wrong.toString() }).then(() => null, error => error as Error);
        await borrower.connect({ database_url: wrong.toString() });
        return work;
      });
      expect(await opening).toBeInstanceOf(Error);
      await expect(borrower.executeRaw('SELECT 1')).rejects.toThrow();
      await withEnv({ PGPASSWORD }, () => borrower.reconnect());
      expect(await databaseOf(borrower)).toBe(a);
      expect(borrower.connectionManager).not.toBeNull();
    });
    await borrower.disconnect();
    expect(() => db.getConnection()).toThrow();
  }, 60_000);

  test('an engine disconnected before the main connection it joined failed decides nothing', async () => {
    const url = address({ user: 'postgres', password: 'wrong' });
    const role = `gbrain_test_${id}_left`;
    const written = Object.assign(new URL(url), { username: role, password: '' }).toString();
    await admin.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD 'right'`);
    try {
      const borrower = new PostgresEngine();
      await inDatabase(a, async () => {
        const work = new PostgresEngine().connect({ database_url: written }).then(() => null, error => error as Error);
        await borrower.connect({ database_url: written });
        await borrower.disconnect();
        expect(await work).toBeInstanceOf(Error);
      }, { PGPASSWORD: 'wrong' });
      await inDatabase(b, async () => {
        await expect(borrower.reconnect()).rejects.toMatchObject({ reason: 'database_url_mismatch' });
        const next = new PostgresEngine();
        await next.connect({ database_url: written, poolSize: 1 });
        expect(await databaseOf(next)).toBe(b);
        await next.disconnect();
      }, { PGPASSWORD: 'right' });
    } finally {
      await db.disconnect();
      await admin.unsafe(`DROP ROLE ${role}`);
    }
  }, 60_000);

  test('an engine disconnected right after it joined the main connection keeps the brain it opened next', async () => {
    const [owner, joining] = [new PostgresEngine(), new PostgresEngine()];
    const url = named(a);
    const [first, second] = await whileOpening(
      () => [owner.connect({ database_url: url }), joining.connect({ database_url: url })],
      async () => { await joining.disconnect(); await joining.connect({ database_url: named(b), poolSize: 1 }); },
    );
    expect([first, second]).toEqual([null, null]);
    expect(await databaseOf(joining)).toBe(b);
    const ddl = await joining.connectionManager!.openDedicatedDdlClient();
    expect((await ddl!.sql`SELECT current_database() AS name`)[0]?.name).toBe(b);
    await ddl!.close();
    await joining.reconnect();
    expect(await databaseOf(joining)).toBe(b);
    await joining.disconnect();
    expect(await databaseOf(owner)).toBe(a);
    await owner.disconnect();
  }, 60_000);

  test('an engine disconnected while it opens the main connection closes it and keeps the brain it opened next', async () => {
    const opening = new PostgresEngine();
    const [error] = await whileOpening(
      () => [opening.connect({ database_url: named(a) })],
      async () => { await opening.disconnect(); await opening.connect({ database_url: named(b), poolSize: 1 }); },
    );
    expect(error?.code).toBe('CONNECTION_ENDED');
    expect(() => db.getConnection()).toThrow();
    const ddl = await opening.connectionManager!.openDedicatedDdlClient();
    expect((await ddl!.sql`SELECT current_database() AS name`)[0]?.name).toBe(b);
    await ddl!.close();
    await opening.disconnect();
  }, 60_000);

  const reconnects: Record<string, (engine: PostgresEngine) => { stale: () => Promise<unknown>; next: () => Promise<void> }> = {
    'a connect after the reconnect': engine => ({ stale: () => engine.reconnect(), next: () => engine.connect({ database_url: named(b), poolSize: 1 }) }),
    'a connect just before the reconnect': engine => {
      let opened: Promise<void>;
      return { stale: () => { opened = engine.connect({ database_url: named(b), poolSize: 1 }); return engine.reconnect(); }, next: () => opened };
    },
    'a connect after another connect': engine => {
      const url = named(a);
      return { stale: () => engine.connect({ database_url: url }), next: () => engine.connect({ database_url: named(b), poolSize: 1 }) };
    },
  };
  for (const [name, order] of Object.entries(reconnects)) {
    test(`${name}: only the last brain an engine opens counts`, async () => {
      const engine = new PostgresEngine();
      await engine.connect({ database_url: named(a) });
      await engine.disconnect();
      const { stale, next } = order(engine);
      const [error] = await whileOpening(() => [stale()], next);
      expect(error?.code).toBe('CONNECTION_ENDED');
      expect(() => db.getConnection()).toThrow();
      expect(await databaseOf(engine)).toBe(b);
      const ddl = await engine.connectionManager!.openDedicatedDdlClient();
      expect((await ddl!.sql`SELECT current_database() AS name`)[0]?.name).toBe(b);
      await ddl!.close();
      await engine.disconnect();
    }, 60_000);
  }

  test('a named brain that reconnects while another one is opened leaves that one alone', async () => {
    const engine = new PostgresEngine();
    await engine.connect({ database_url: named(a), poolSize: 1 });
    await engine.disconnect();
    const [error] = await whileOpening(() => [engine.reconnect()], () => engine.connect({ database_url: named(b), poolSize: 1 }));
    expect(error?.code).toBe('CONNECTION_ENDED');
    expect(await databaseOf(engine)).toBe(b);
    await engine.disconnect();
  }, 60_000);

  test('disconnect closes only the main connection it was given', async () => {
    await db.connect({ database_url: named(a) });
    const first = db.getConnection();
    await db.disconnect();
    await db.connect({ database_url: named(b) });
    await db.disconnect(first);
    expect((await db.getConnection()`SELECT current_database() AS name`)[0]?.name).toBe(b);
  }, 60_000);

  test('a direct address that never connected decides nothing for a brain at that address', async () => {
    const direct = address();
    const main = new PostgresEngine();
    await inDatabase(b, () => main.connect({ database_url: named(a), poolSize: 1 }), { GBRAIN_DIRECT_DATABASE_URL: direct });
    const brain = await openAt(direct, a, 1);
    expect(await databaseOf(brain)).toBe(a);
    for (const engine of [main, brain]) await engine.disconnect();
  }, 60_000);

  test('a direct connection closed before it was open decides nothing', async () => {
    const direct = address();
    const main = new PostgresEngine();
    await inDatabase(a, async () => {
      await main.connect({ database_url: named(a), poolSize: 1 });
      const opening = main.connectionManager!.ddl().then(() => null, error => error as { code?: string });
      await main.connectionManager!.disconnect();
      expect((await opening)?.code).toBe('CONNECTION_ENDED');
    }, { GBRAIN_DIRECT_DATABASE_URL: direct });
    await main.disconnect();
    const brain = await openAt(direct, b, 1);
    expect(await databaseOf(brain)).toBe(b);
    await brain.disconnect();
  }, 60_000);

  test('a direct address refused for leading elsewhere works after the variable is corrected, and stays there', async () => {
    const direct = address();
    const main = new PostgresEngine();
    await inDatabase(b, () => main.connect({ database_url: named(a), poolSize: 1 }), { GBRAIN_DIRECT_DATABASE_URL: direct });
    try {
      await inDatabase(b, async () => { await expect(main.connectionManager!.ddl()).rejects.toMatchObject({ code: 'direct_database_mismatch' }); });
      await inDatabase(a, async () => {
        const [row] = await (await main.connectionManager!.ddl())`SELECT current_database() AS name`;
        expect(row?.name).toBe(a);
      });
      const brain = await openAt(direct, b, 1);
      expect(await databaseOf(brain)).toBe(a);
      await brain.disconnect();
    } finally {
      await main.disconnect();
    }
  }, 60_000);

  test('a direct address that led to a closed port works for the next engine after the variable is corrected', async () => {
    const url = new URL(address());
    const PGPORT = url.port || '5432';
    url.port = '';
    const direct = url.toString();
    const open = async (env: Record<string, string>, database = a) => {
      const engine = new PostgresEngine();
      await inDatabase(a, () => engine.connect({ database_url: main, poolSize: 1 }), { GBRAIN_DIRECT_DATABASE_URL: direct, ...env });
      try {
        return await inDatabase(database, async () => {
          const pool = await engine.connectionManager!.ddl();
          const [row] = await pool`SELECT current_database() AS name`;
          return { name: row?.name, fallback: engine.connectionManager!.isKillSwitchActive() };
        }, { GBRAIN_DIRECT_DATABASE_URL: direct, ...env });
      } finally {
        await engine.disconnect();
      }
    };
    const main = named(a);
    expect(await open({ PGPORT: '1' })).toEqual({ name: a, fallback: true });
    expect(await open({ PGPORT }, b)).toEqual({ name: a, fallback: false });
  }, 60_000);

  test('PGHOST=::1 opens a second time', async () => {
    const url = new URL(address());
    const PGPORT = url.port || '5432';
    const bare = `postgresql:///${url.search}`;
    const env = { PGHOST: '::1', PGPORT, PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password) };
    for (let i = 0; i < 2; i++) {
      const engine = new PostgresEngine();
      await inDatabase(a, () => engine.connect({ database_url: bare, poolSize: 1 }), env);
      expect(await databaseOf(engine)).toBe(a);
      await engine.disconnect();
    }
  }, 60_000);

  test('a checked migration target stays the target', async () => {
    const url = address();
    const probe = await inDatabase(a, () => probeTarget(resolveTargetRoutes({ url })));
    expect(probe.reachable).toBe(true);
    const target = await openAt(url, b, 1);
    expect(await databaseOf(target)).toBe(a);
    await target.disconnect();
  }, 60_000);
});
