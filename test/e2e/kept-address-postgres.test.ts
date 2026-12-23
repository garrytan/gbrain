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
        await borrower.connect({ database_url: wrong.toString() }).catch(() => undefined);
        expect(await owner).toBeInstanceOf(Error);
        return borrower;
      }, { GBRAIN_DIRECT_DATABASE_URL: wrong.toString() });
      await joined.disconnect();
      const retry = await openAt(right.toString(), b);
      expect(await databaseOf(retry)).toBe(b);
    } finally {
      await db.disconnect();
      await admin.unsafe(`DROP ROLE ${role}`);
    }
  }, 60_000);

  test('an engine that worked through the main connection never moves to the database another one reached first', async () => {
    const url = address();
    const locked = new URL(DATABASE_URL!);
    locked.pathname = `/${a}`;
    const holder = postgres(locked.toString(), { max: 1 });
    await holder`CREATE TABLE config (key text PRIMARY KEY, value text)`;
    const lock = await holder.reserve();
    try {
      await lock`BEGIN`;
      await lock`LOCK TABLE config IN ACCESS EXCLUSIVE MODE`;
      const borrower = new PostgresEngine();
      const owner = inDatabase(a, async () => {
        const opening = new PostgresEngine().connect({ database_url: url }).then(() => null, error => error as Error);
        await borrower.connect({ database_url: url });
        return { opening };
      });
      const { opening } = await owner;
      expect(await databaseOf(borrower)).toBe(a);
      const elsewhere = await openAt(url, b, 1);
      expect(await databaseOf(elsewhere)).toBe(b);
      await lock`COMMIT`;
      expect((await opening)?.message).toContain('Database connection address mismatch');
      await db.disconnect();
      await inDatabase(b, async () => {
        await expect(borrower.reconnect()).rejects.toThrow('Database connection address mismatch');
        await expect(borrower.executeRaw('SELECT 1')).rejects.toThrow();
        const client = await borrower.connectionManager!.openDedicatedDdlClient().catch(() => null);
        if (client) {
          const [row] = await client.sql`SELECT current_database() AS name`;
          await client.close();
          expect(row?.name).toBe(a);
        }
      });
      await elsewhere.disconnect();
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

  test('a direct address that never connected decides nothing for a brain at that address', async () => {
    const direct = address();
    const main = new PostgresEngine();
    await inDatabase(b, () => main.connect({ database_url: named(a), poolSize: 1 }), { GBRAIN_DIRECT_DATABASE_URL: direct });
    const brain = await openAt(direct, a, 1);
    expect(await databaseOf(brain)).toBe(a);
    for (const engine of [main, brain]) await engine.disconnect();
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
