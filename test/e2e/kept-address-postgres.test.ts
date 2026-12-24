/** Which connections decide where an address leads for the rest of the process, and which ones don't (#13736). */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { loadConfig } from '../../src/core/config.ts';
import * as db from '../../src/core/db.ts';
import { loadGbrainEnvFile } from '../../src/core/gbrain-env-file.ts';
import { probeTarget, resolveTargetRoutes } from '../../src/core/persistence/graduation-target.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { withRetry } from '../../src/core/retry.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { withEnv } from '../helpers/with-env.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const describeDb = DATABASE_URL ? describe : describe.skip;

describeDb('the first connection to an address decides where it leads', () => {
  const id = randomUUID().replaceAll('-', '').slice(0, 16);
  const [a, b] = [`gbrain_test_kept_a_${id}`, `gbrain_test_kept_b_${id}`];
  let admin: ReturnType<typeof postgres>;
  let next = 0;
  const refused = { reason: 'database_url_mismatch' };
  const changed = { ...refused, cause_description: expect.stringContaining("the brain's address first connected to") };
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

  for (const [name, poolSize] of [['named brains', 1], ['the main connection', undefined]] as const) for (const same of [false, true]) {
    test(`a program that changes PGDATABASE between two connects never writes to the first database unasked: ${name}, ${same ? 'one engine' : 'two engines'}`, async () => {
      const url = address();
      const save = (engine: PostgresEngine, slug: string) => engine.executeRaw('INSERT INTO saved (slug) VALUES ($1)', [slug]);
      const saved = async (database: string) => {
        const pool = postgres(named(database), { max: 1 });
        try { return (await pool`SELECT slug FROM saved`).map(row => row.slug); } finally { await pool.end(); }
      };
      for (const database of [a, b]) await admin.unsafe(`DROP DATABASE ${database} WITH (FORCE)`).then(() => admin.unsafe(`CREATE DATABASE ${database}`));
      for (const database of [a, b]) {
        const pool = postgres(named(database), { max: 1 });
        await pool`CREATE TABLE saved (slug text)`;
        await pool.end();
      }
      const first = await openAt(url, a, poolSize);
      await save(first, 'for-a');
      if (same || !poolSize) await first.disconnect();
      const second = same ? first : new PostgresEngine();
      const error = await inDatabase(b, () => second.connect({ database_url: url, poolSize })).then(() => save(second, 'for-b')).then(() => null, error => error as Error);
      expect({ [a]: await saved(a), [b]: await saved(b) }).toEqual({ [a]: ['for-a'], [b]: [] });
      expect(error).toMatchObject(changed);
      for (const database of [a, b]) expect(error!.message).toContain(`/${database} as `);
      expect(error!.message).toContain('Put the host, port, database and user in the address of each brain');
      await first.disconnect();
      const [own, other] = [await openAt(url, a, poolSize), new PostgresEngine()];
      await other.connect({ database_url: named(b), poolSize: 1 });
      expect([await databaseOf(own), await databaseOf(other)]).toEqual([a, b]);
      for (const engine of [own, other]) await engine.disconnect();
    }, 60_000);
  }

  for (const [name, poolSize] of [['a named brain', 1], ['the main connection', undefined]] as const) {
    test(`a database that gbrain's .env or the program names later is never mixed up with the first one: ${name}`, async () => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-kept-'));
      const role = a;
      await admin.unsafe(`CREATE ROLE ${role} LOGIN SUPERUSER PASSWORD 'example'`);
      const url = address({ user: role, password: 'example' });
      const file = (text: string) => { writeFileSync(join(home, '.env'), text); loadGbrainEnvFile(() => home); };
      const [first, second, own, fresh] = [0, 1, 2, 3].map(() => new PostgresEngine()) as [PostgresEngine, PostgresEngine, PostgresEngine, PostgresEngine];
      try {
        await inDatabase(undefined, async () => {
          await first.connect({ database_url: url, poolSize });
          expect(await databaseOf(first)).toBe(a);
          await first.disconnect();
          file(`PGDATABASE=${b}\n`);
          await expect(own.connect({ database_url: url, poolSize })).rejects.toMatchObject(changed);
          delete process.env.PGDATABASE;
          file('');
          process.env.PGDATABASE = b;
          await expect(second.connect({ database_url: url, poolSize })).rejects.toMatchObject(changed);
          delete process.env.PGDATABASE;
          for (const [engine, at] of [[own, url], [fresh, address({ user: role, password: 'example' })]] as const) {
            await engine.connect({ database_url: at, poolSize });
            expect(await databaseOf(engine)).toBe(a);
            await engine.disconnect();
          }
        });
      } finally {
        await admin.unsafe(`DROP ROLE ${role}`);
        rmSync(home, { recursive: true, force: true });
      }
    }, 60_000);
  }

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
      await expect(openAt(written(`${short}:pw%40team`), b, 1)).rejects.toMatchObject(changed);
      const again = await openAt(written(`${short}:pw%40team`), a, 1);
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
        expect(await owner).toBeInstanceOf(Error);
        expect(await joining).toBeInstanceOf(Error);
        return borrower;
      }, { GBRAIN_DIRECT_DATABASE_URL: wrong.toString() });
      await inDatabase(b, () => joined.reconnect(), { PGPASSWORD: right.password });
      await expect(joined.executeRaw('SELECT 1')).rejects.toThrow();
      await joined.disconnect();
      const retry = await openAt(right.toString(), b);
      expect(await databaseOf(retry)).toBe(b);
    } finally {
      await db.disconnect();
      await admin.unsafe(`DROP ROLE ${role}`);
    }
  }, 60_000);

  test('an engine that joins a main connection works only once that is open, and fails with it', async () => {
    const url = address();
    const holder = postgres(named(a), { max: 1 });
    await holder`CREATE TABLE config (key text PRIMARY KEY, value text)`;
    const lock = await holder.reserve();
    try {
      await lock`BEGIN`;
      await lock`LOCK TABLE config IN ACCESS EXCLUSIVE MODE`;
      const borrower = new PostgresEngine();
      let joined = false;
      const { opening, joining } = await inDatabase(a, async () => ({
        opening: new PostgresEngine().connect({ database_url: url }).then(() => null, error => error as Error),
        joining: borrower.connect({ database_url: url }).then(() => { joined = true; return null; }, error => error as Error),
      }));
      const elsewhere = await openAt(url, b, 1);
      expect(await databaseOf(elsewhere)).toBe(b);
      expect(joined).toBe(false);
      await lock`COMMIT`;
      for (const failed of [opening, joining]) expect((await failed)?.message).toContain('Database connection address mismatch');
      await inDatabase(b, () => borrower.reconnect());
      await expect(borrower.executeRaw('SELECT 1')).rejects.toThrow();
      expect(borrower.connectionManager).toBeNull();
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

  const onA = async (engine: PostgresEngine) => {
    expect(await databaseOf(engine)).toBe(a);
    const ddl = await engine.connectionManager!.openDedicatedDdlClient();
    expect((await ddl!.sql`SELECT current_database() AS name`)[0]?.name).toBe(a);
    await ddl!.close();
  };

  /** Runs `during` while opening the main connection to `a` waits for its `config` table. */
  const whileOpening = async (start: () => Promise<unknown>[], during: () => Promise<unknown>) => {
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

  for (const first of [1, undefined]) for (const second of [1, undefined]) {
    const kind = (poolSize?: number) => poolSize ? 'a named brain' : 'the main connection';
    test(`an engine keeps its database: ${kind(first)}, then ${kind(second)}`, async () => {
      const engine = new PostgresEngine();
      const other = new PostgresEngine();
      const [here, there] = [named(a), named(b)];
      await engine.connect({ database_url: here, poolSize: first });
      await expect(engine.connect({ database_url: there, poolSize: second })).rejects.toMatchObject(refused);
      await onA(engine);
      await engine.disconnect();
      await other.connect({ database_url: there });
      await expect(engine.connect({ database_url: there, poolSize: second })).rejects.toMatchObject(refused);
      await expect(engine.connect({})).rejects.toMatchObject(refused);
      await expect(engine.connect({ database_url: named(`${b}_gone`), poolSize: 1 })).rejects.toMatchObject(refused);
      await expect(engine.executeRaw('SELECT 1')).rejects.toThrow();
      await other.disconnect();
      await engine.reconnect();
      expect(await databaseOf(engine)).toBe(a);
      await engine.connect({ database_url: here, poolSize: second });
      await onA(engine);
      await engine.disconnect();
    }, 60_000);

    test(`an engine that is still connecting takes no other database: ${kind(first)}, then ${kind(second)}`, async () => {
      const [creator, engine] = [new PostgresEngine(), new PostgresEngine()];
      const url = named(a);
      const opened = await whileOpening(() => [creator.connect({ database_url: url }), engine.connect({ database_url: url, poolSize: first })], async () => {
        await expect(engine.connect({ database_url: named(b), poolSize: second })).rejects.toMatchObject(refused);
      });
      expect(opened).toEqual([null, null]);
      await onA(engine);
      await engine.disconnect();
      await creator.disconnect();
    }, 60_000);
  }

  test('the main connection closed while it opens decides nothing, and ends for the engines that joined it', async () => {
    const [creator, joining, left] = [new PostgresEngine(), new PostgresEngine(), new PostgresEngine()];
    const url = address();
    const connect = () => [creator, joining, left].map(engine => engine.connect({ database_url: url }));
    const errors = await inDatabase(a, () => whileOpening(connect, async () => { await left.disconnect(); await creator.disconnect(); }));
    for (const error of errors) expect(error?.code).toBe('CONNECTION_ENDED');
    expect(() => db.getConnection()).toThrow();
    const next = await openAt(url, b, 1);
    expect(await databaseOf(next)).toBe(b);
    await next.disconnect();
  }, 60_000);

  test('an engine disconnected while it waits for the main connection leaves that open', async () => {
    const [creator, joining] = [new PostgresEngine(), new PostgresEngine()];
    const url = named(a);
    const [first, second] = await whileOpening(() => [creator.connect({ database_url: url }), joining.connect({ database_url: url })], () => joining.disconnect());
    expect(first).toBeNull();
    expect(second?.code).toBe('CONNECTION_ENDED');
    expect(joining.connectionManager).toBeNull();
    await onA(creator);
    await creator.disconnect();
  }, 60_000);

  test('a reconnect never takes over a main connection that was replaced by another database meanwhile', async () => {
    const [here, there] = [named(a), named(b)];
    const live = () => { try { return db.getConnection(); } catch { return null; } };
    for (let start = 0; start < 20; start++) {
      const [owner, joined, other] = [new PostgresEngine(), new PostgresEngine(), new PostgresEngine()];
      await owner.connect({ database_url: here });
      await joined.connect({ database_url: here });
      const first = live();
      const closing = owner.disconnect();
      const replacing = (async () => {
        for (let tick = 0; tick < 300 && live(); tick++) await Promise.resolve();
        await other.connect({ database_url: there }).catch(() => {});
      })();
      let reconnecting: Promise<unknown> | undefined;
      for (let tick = 0; tick < 300 && live() === first; tick++) {
        if (tick === start) reconnecting = joined.reconnect().catch(() => {});
        await Promise.resolve();
      }
      await Promise.all([reconnecting, closing, replacing]);
      const pool = joined.connectionManager!.peekReadPool();
      if (pool !== first) expect((await pool!`SELECT current_database() AS name`)[0]?.name).toBe(a);
      for (const engine of [other, joined]) await engine.disconnect();
      await db.disconnect();
    }
  }, 60_000);

  test('an engine uses one value per setting, also from a class, a prototype or a hidden property', async () => {
    const [here, there] = [named(a), named(b)];
    let reads = 0;
    class Settings { get database_url() { return here; } get poolSize() { return 1; } }
    const written = {
      'a getter that changes': { get database_url() { return reads++ ? there : here; }, poolSize: 1 },
      'a class': new Settings(),
      'a class for the main connection': new (class { get database_url() { return here; } })(),
      'a prototype': Object.create({ database_url: here, poolSize: 1 }) as { database_url: string },
      'a hidden property': Object.defineProperty({ poolSize: 1 }, 'database_url', { value: here }) as { poolSize: number },
    };
    const other = new PostgresEngine();
    for (const [name, settings] of Object.entries(written)) {
      const engine = new PostgresEngine();
      if (name === 'a class for the main connection') {
        await other.connect({ database_url: there });
        await expect(engine.connect(settings)).rejects.toMatchObject(refused);
        await other.disconnect();
      }
      await engine.connect(settings);
      await onA(engine);
      await engine.reconnect();
      await onA(engine);
      await engine.disconnect();
    }
  }, 60_000);

  test('an engine that reconnects takes no other database meanwhile', async () => {
    const engine = new PostgresEngine();
    await engine.connect({ database_url: named(a), poolSize: 1 });
    const reconnecting = engine.reconnect();
    await expect(engine.connect({ database_url: named(b) })).rejects.toMatchObject(refused);
    await reconnecting;
    await onA(engine);
    await engine.disconnect();
  }, 60_000);

  test('an engine whose first connect failed can open another database', async () => {
    for (const poolSize of [1, undefined]) {
      const engine = new PostgresEngine();
      await expect(engine.connect({ database_url: named(`${b}_gone`), poolSize })).rejects.toThrow();
      await engine.connect({ database_url: named(b), poolSize });
      expect(await databaseOf(engine)).toBe(b);
      await engine.disconnect();
    }
  }, 60_000);

  test('an engine whose first connect failed never uses the main connection instead', async () => {
    const main = new PostgresEngine();
    const here = named(a);
    await main.connect({ database_url: here });
    await main.executeRaw('CREATE TABLE IF NOT EXISTS strays (slug text)');
    for (const poolSize of [1, undefined]) {
      const engine = new PostgresEngine();
      await expect(engine.connect({ database_url: named(`${b}_gone`), poolSize })).rejects.toThrow();
      await expect(engine.executeRaw("INSERT INTO strays VALUES ('stray')")).rejects.toThrow('No database connection');
    }
    expect(await main.executeRaw('SELECT slug FROM strays')).toEqual([]);
    await main.disconnect();
  }, 60_000);

  test('an engine whose address was refused, or that is still closing after a failed connect, never uses the main connection instead', async () => {
    const main = new PostgresEngine();
    await main.connect({ database_url: named(a) });
    const url = address();
    await (await openAt(url, b, 1)).disconnect();
    for (const poolSize of [1, undefined]) {
      const engine = new PostgresEngine();
      await expect(inDatabase(a, () => engine.connect({ database_url: url, poolSize }))).rejects.toMatchObject(changed);
      await expect(engine.executeRaw('SELECT 1')).rejects.toThrow('No database connection');
    }
    const engine = new PostgresEngine();
    let settled = false;
    const connecting = engine.connect({ database_url: named(`${b}_gone`), poolSize: 1 }).then(() => {}, () => {}).finally(() => { settled = true; });
    while (!settled) {
      const read = await engine.executeRaw<{ name: string }>('SELECT current_database() AS name').catch(() => null);
      expect(read).toBeNull();
      await new Promise(resolve => setImmediate(resolve));
    }
    await connecting;
    await main.disconnect();
  }, 60_000);

  test('an engine whose settings cannot be read never uses the main connection instead', async () => {
    const main = new PostgresEngine();
    await main.connect({ database_url: named(a) });
    for (const poolSize of [1, undefined]) {
      let reads = 0;
      const engine = new PostgresEngine();
      await expect(engine.connect({ get database_url(): string { if (reads++) throw new Error('settings failed'); return named(b); }, poolSize })).rejects.toThrow('settings failed');
      await expect(engine.executeRaw('SELECT 1')).rejects.toThrow('No database connection');
    }
    await main.disconnect();
  }, 60_000);

  test('a worker without connections of its own is refused', async () => {
    const main = new PostgresEngine();
    await main.connect({ database_url: named(a), poolSize: 1 });
    const worker = new PostgresEngine();
    await expect(inDatabase(b, () => worker.connect({ database_url: address(), workerOf: main }))).rejects.toMatchObject(refused);
    await expect(worker.executeRaw('SELECT 1')).rejects.toThrow('No database connection');
    await main.disconnect();
  }, 60_000);

  for (const again of [false, true]) test(`a worker does nothing before it has proved that it reached the database of its brain: ${again ? 'used again for another brain' : 'new'}`, async () => {
    const [main, other] = [new PostgresEngine(), new PostgresEngine()];
    await main.connect({ database_url: named(a), poolSize: 1 });
    await other.connect({ database_url: named(b), poolSize: 1 });
    const holder = postgres(named(b), { max: 1, onnotice: () => {} });
    const url = address();
    const worker = new PostgresEngine();
    const connect = (workerOf: PostgresEngine) => inDatabase(b, () => worker.connect({ database_url: url, poolSize: 3, workerOf }));
    try {
      if (again) {
        await connect(other);
        expect(await databaseOf(worker)).toBe(b);
        await worker.disconnect();
      }
      await holder.unsafe('CREATE TABLE IF NOT EXISTS config (key text PRIMARY KEY, value text)');
      await holder.unsafe('BEGIN; LOCK TABLE config IN ACCESS EXCLUSIVE MODE');
      const connecting = connect(main).then(() => null, (error: unknown) => error);
      for (let i = 0; i < 20; i++) {
        await expect(worker.executeRaw('SELECT 1')).rejects.toThrow('No database connection');
        await Bun.sleep(10);
      }
      await holder.unsafe('COMMIT');
      expect(await connecting).toMatchObject(refused);
      await expect(worker.executeRaw('SELECT 1')).rejects.toThrow('No database connection');
      await connect(other);
      expect(await databaseOf(worker)).toBe(b);
      await worker.disconnect();
    } finally {
      await holder.end({ timeout: 1 });
      for (const engine of [main, other]) await engine.disconnect();
    }
  }, 60_000);

  test('an engine that joined a main connection that failed never uses the next one', async () => {
    const [owner, joiner, next] = [new PostgresEngine(), new PostgresEngine(), new PostgresEngine()];
    const gone = named(`${b}_gone`);
    const failed = await Promise.all([owner, joiner].map(engine => engine.connect({ database_url: gone }).then(() => null, (error: unknown) => error)));
    for (const error of failed) expect(error).toBeInstanceOf(Error);
    await next.connect({ database_url: named(b) });
    for (const engine of [owner, joiner]) await expect(engine.executeRaw('SELECT 1')).rejects.toThrow('No database connection');
    await next.disconnect();
  }, 60_000);

  for (const poolSize of [1, undefined]) for (const how of ['fails', 'is closed'] as const) {
    test(`a save that waits for a connect that ${how} never lands in the next database: ${poolSize ? 'a named brain' : 'the main connection'}`, async () => {
      const other = new PostgresEngine();
      const there = named(b);
      await other.connect({ database_url: there, poolSize: 1 });
      await other.executeRaw('CREATE TABLE IF NOT EXISTS strays (slug text)');
      const engine = new PostgresEngine();
      const first = named(how === 'fails' ? `${b}_gone` : a);
      const connecting = engine.connect({ database_url: first, poolSize }).then(() => null, (error: unknown) => error);
      const saving = withRetry(() => engine.executeRaw("INSERT INTO strays VALUES ('stray')"), { delayMs: 100, maxRetries: 3 }).then(() => null, (error: unknown) => error);
      if (how === 'is closed') await engine.disconnect();
      expect(await connecting).toBeInstanceOf(Error);
      await expect(engine.connect({ database_url: there, poolSize })).rejects.toMatchObject(refused);
      expect(await saving).toBeInstanceOf(Error);
      expect(await other.executeRaw('SELECT slug FROM strays')).toEqual([]);
      const free = new PostgresEngine();
      await expect(free.connect({ database_url: named(`${b}_gone`), poolSize })).rejects.toThrow();
      await free.connect({ database_url: there, poolSize });
      expect(await databaseOf(free)).toBe(b);
      await free.disconnect();
      await other.disconnect();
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
      await inDatabase(b, async () => {
        const [row] = await (await main.connectionManager!.ddl())`SELECT current_database() AS name`;
        expect(row?.name).toBe(a);
      });
      await expect(openAt(direct, b, 1)).rejects.toMatchObject(changed);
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

  test('a checked migration target that leads elsewhere when it opens is refused', async () => {
    const url = address();
    const probe = await inDatabase(a, () => probeTarget(resolveTargetRoutes({ url })));
    expect(probe.reachable).toBe(true);
    await expect(openAt(url, b, 1)).rejects.toMatchObject(changed);
    const target = await openAt(url, a, 1);
    expect(await databaseOf(target)).toBe(a);
    await target.disconnect();
  }, 60_000);
});
