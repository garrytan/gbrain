/**
 * #13352: a first `gbrain init` in a database another application already uses must stop, before it changes anything,
 * when that application has a table under one of gbrain's names. It used to overwrite `version` in a foreign
 * `config` and add its own settings there, add columns to foreign `pages`, `sources` and `facts`, or stop on a raw SQL
 * error. The names are read here from a freshly built schema, so a table a later migration adds is covered.
 * A schema with any sign of a brain (at head, damaged, or left by an interrupted setup) is never refused.
 * Both engines: PGLite always, Postgres with DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import postgres from '#postgres';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { getPostgresSchema, PostgresEngine } from '../src/core/postgres-engine.ts';
import { getPGLiteSchema } from '../src/core/pglite-schema.generated.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { listRelations } from '../src/core/persistence/graduation-inventory.ts';
import { assertTableNamesFree } from '../src/core/taken-table-names.ts';
import * as db from '../src/core/db.ts';
import { INIT_SCHEMA_LOCK_KEY } from '../src/core/postgres-engine/init-schema-lock.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { testBackends } from './helpers/test-backends.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');

/** The cases the report measured, and the statement that shows each table's rows. */
const REPORTED: ReadonlyArray<readonly [name: string, ...ddl: string[]]> = [
  ['config', 'CREATE TABLE config (key text PRIMARY KEY, value text)', "INSERT INTO config VALUES ('theme', 'dark'), ('version', '7')"],
  ['config', 'CREATE TABLE config (key text PRIMARY KEY, value text)', "INSERT INTO config VALUES ('version', '2024')"],
  ['config', 'CREATE TABLE config (id int PRIMARY KEY, data jsonb)', "INSERT INTO config VALUES (1, '{}')"],
  ['pages', 'CREATE TABLE pages (id serial PRIMARY KEY, slug text, title text, body text)', "INSERT INTO pages (slug) VALUES ('about')"],
  ['sources', 'CREATE TABLE sources (id serial PRIMARY KEY, name text)', "INSERT INTO sources (name) VALUES ('newsletter')"],
  ['facts', 'CREATE TABLE facts (id serial PRIMARY KEY, body text)', "INSERT INTO facts (body) VALUES ('example')"],
  ['takes', 'CREATE TABLE takes (id int)', 'INSERT INTO takes VALUES (1)'],
  ['page_links', 'CREATE TABLE page_links (id int)', 'INSERT INTO page_links VALUES (1)'],
  ['tags', 'CREATE TABLE tags (id int, name text)', "INSERT INTO tags VALUES (1, 'red')"],
  ['files', 'CREATE TABLE files (id int, path text)', "INSERT INTO files VALUES (1, 'a.txt')"],
  ['access_tokens', 'CREATE TABLE access_tokens (id int, token text)', "INSERT INTO access_tokens VALUES (1, 'example')"],
];

/** Each of these, with gbrain's own columns, is enough to show a brain. */
const EVIDENCE_TABLES = ['pages', 'content_chunks', 'page_versions', 'ingest_log', 'facts', 'takes', 'minion_jobs',
  'gbrain_cycle_locks', 'persistence_brain'];

const COLUMNS_SQL = `SELECT c.relname AS t, a.attname AS c, format_type(a.atttypid, a.atttypmod) AS type
  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v') ORDER BY 1, 2`;

for (const kind of testBackends()) {
  describe(`first setup beside another application's tables (${kind})`, () => {
    const work = mkdtempSync(join(tmpdir(), 'gbrain-taken-names-'));
    const engines: BrainEngine[] = [];
    const databases: string[] = [];
    let admin: ReturnType<typeof postgres> | undefined;
    let template = '';
    let names: string[] = [];

    beforeAll(async () => {
      if (kind === 'postgres') {
        assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
        admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
      }
      template = await create();
      const engine = await connect(template);
      await engine.initSchema();
      names = (await listRelations(engine)).map(r => r.relation);
      await close(engine);
    }, 300_000);

    afterAll(async () => {
      for (const engine of [...engines]) await engine.disconnect().catch(() => {});
      for (const name of databases.reverse()) await admin?.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
      await admin?.end();
      rmSync(work, { recursive: true, force: true });
    });

    const databaseUrl = (name: string) => { const url = new URL(process.env.DATABASE_URL!); url.pathname = `/${name}`; return url.toString(); };
    const create = async (from?: string): Promise<string> => {
      if (kind === 'pglite') {
        const path = join(work, randomUUID());
        if (from) cpSync(from, path, { recursive: true });
        return path;
      }
      const name = `gbrain_test_taken_names_${randomUUID().replace(/-/g, '')}`;
      await admin!.unsafe(`CREATE DATABASE ${name}${from ? ` TEMPLATE ${from}` : ''}`);
      databases.push(name);
      return name;
    };
    const connect = async (where: string): Promise<BrainEngine> => {
      const engine = kind === 'pglite' ? new PGLiteEngine() : new PostgresEngine();
      await engine.connect(kind === 'pglite' ? { database_path: where } : { database_url: databaseUrl(where), poolSize: 4 } as never);
      engines.push(engine);
      return engine;
    };
    const close = async (engine: BrainEngine) => { engines.splice(engines.indexOf(engine), 1); await engine.disconnect(); };
    const refusal = async (work: Promise<unknown>): Promise<OperationError> => {
      const error = await work.then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(OperationError);
      expect((error as OperationError).code).toBe('foreign_table');
      return error as OperationError;
    };
    const check = (engine: BrainEngine) => assertTableNamesFree(kind, q => engine.executeRaw(q));
    /** `initSchema` on a new Postgres connection whose database has this search path. */
    const initOver = async (where: string, path: string) => {
      await admin!.unsafe(`ALTER DATABASE ${where} SET search_path TO ${path}`);
      return (await connect(where)).initSchema();
    };
    const contents = async (engine: BrainEngine, table: string) => ({
      columns: await engine.executeRaw(COLUMNS_SQL), rows: await engine.executeRaw(`SELECT * FROM public.${table}`),
    });
    /** `gbrain init` against `where` as its own process, with an empty home. */
    const init = async (where: string, url = kind === 'pglite' ? '' : databaseUrl(where)) => {
      const home = mkdtempSync(join(work, 'home-'));
      const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, NO_COLOR: '1' };
      delete env.DATABASE_URL;
      delete env.GBRAIN_DATABASE_URL;
      const target = kind === 'pglite' ? ['--pglite', '--path', where] : ['--url', url];
      const proc = Bun.spawn(['bun', CLI, 'init', ...target, '--no-embedding', '--non-interactive', '--json'], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, stdout, stderr, savedConfig: existsSync(join(home, '.gbrain', 'config.json')) };
    };

    test('every table and view a fresh brain has is refused when another application already has it', async () => {
      const engine = await connect(await create());
      expect(names.length).toBeGreaterThan(200);
      const missed: string[] = [];
      for (const name of names) {
        await engine.executeRaw(`CREATE TABLE ${name} (other_app_column int)`);
        const error = await check(engine).then(() => null, (e: unknown) => e as OperationError);
        if (error?.code !== 'foreign_table' || !error.message.includes(`public.${name}`)) missed.push(name);
        await engine.executeRaw(`DROP TABLE ${name}`);
      }
      expect(missed).toEqual([]);
      await check(engine);
    }, 300_000);

    test('initSchema refuses each reported table and leaves the database as it was', async () => {
      for (const [table, ...ddl] of REPORTED) {
        const engine = await connect(await create());
        for (const sql of ddl) await engine.executeRaw(sql);
        const before = await contents(engine, table);
        const error = await refusal(engine.initSchema());
        expect(error.message).toContain(`public.${table} already exists`);
        expect(error.message).toContain(`ALTER TABLE public.${table} SET SCHEMA`);
        expect(error.message).toContain('run the same gbrain command again');
        expect(await contents(engine, table)).toEqual(before);
        await close(engine);
      }
    }, 300_000);

    test('a view or several tables under gbrain names are all named', async () => {
      const engine = await connect(await create());
      await engine.executeRaw('CREATE TABLE tasks (id int)');
      await engine.executeRaw('CREATE VIEW tags AS SELECT 1 AS id');
      const error = await refusal(engine.initSchema());
      expect(error.message).toContain('public.tags, public.tasks already exist ');
      expect(error.detail).toBe('public.tags, public.tasks');
    }, 300_000);

    test('a first setup never sends the user to a command that needs a brain', async () => {
      const engine = await connect(await create());
      await engine.executeRaw('CREATE TABLE oauth_codes (id int)');
      const error = await refusal(engine.initSchema());
      expect(error.message).toContain('oauth_codes.code_hash is missing');
      expect(error.message).toContain('then run the same gbrain command again');
      expect(error.fix?.argv).toBeUndefined();
      expect(error.fix?.verify).toBeUndefined();
    }, 300_000);

    test.if(kind === 'postgres')('gbrain init names a config table its role may not read', async () => {
      const where = await create();
      const engine = await connect(where);
      const role = `gbrain_test_taken_${randomUUID().replace(/-/g, '')}`;
      await engine.executeRaw('CREATE TABLE config (key text PRIMARY KEY, value text)');
      await engine.executeRaw(`CREATE ROLE ${role} LOGIN PASSWORD 'example'`);
      await engine.executeRaw(`GRANT CREATE, USAGE ON SCHEMA public TO ${role}`);
      const url = new URL(databaseUrl(where));
      url.username = role;
      url.password = 'example';
      try {
        const refused = await init(where, url.toString());
        expect(refused.code, refused.stderr).toBe(1);
        expect(JSON.parse(refused.stdout)).toMatchObject({ code: 'foreign_table', detail: 'public.config' });
      } finally {
        await engine.executeRaw(`DROP OWNED BY ${role}`);
        await engine.executeRaw(`DROP ROLE ${role}`);
      }
    }, 300_000);

    test('gbrain init stops with the message, saves no config, and works once the table has moved', async () => {
      const where = await create();
      let engine = await connect(where);
      await engine.executeRaw('CREATE TABLE config (key text PRIMARY KEY, value text)');
      await engine.executeRaw("INSERT INTO config VALUES ('theme', 'dark'), ('version', '2024')");
      await engine.executeRaw('CREATE TABLE projects (id int)');
      const before = await contents(engine, 'config');
      const extensions = await engine.executeRaw('SELECT extname FROM pg_extension ORDER BY 1');
      await close(engine);

      const refused = await init(where);
      expect(refused.code, refused.stderr).toBe(1);
      expect(JSON.parse(refused.stdout)).toMatchObject({ code: 'foreign_table', detail: 'public.config', fix: { next: 'ask_user' } });
      expect(refused.savedConfig).toBe(false);
      engine = await connect(where);
      expect(await contents(engine, 'config')).toEqual(before);
      expect(await engine.executeRaw('SELECT extname FROM pg_extension ORDER BY 1')).toEqual(extensions);

      await engine.executeRaw('CREATE SCHEMA other_app_example');
      await engine.executeRaw('ALTER TABLE public.config SET SCHEMA other_app_example');
      await close(engine);
      const done = await init(where);
      expect(done.code, done.stderr + done.stdout).toBe(0);
      engine = await connect(where);
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
      expect(await engine.executeRaw('SELECT key, value FROM other_app_example.config ORDER BY key')).toEqual(before.rows);
      expect(await engine.executeRaw(`SELECT attname FROM pg_attribute WHERE attrelid = 'projects'::regclass AND attnum > 0`)).toEqual([{ attname: 'id' }]);
      await close(engine);
      const again = await init(where);
      expect(again.code, again.stderr + again.stdout).toBe(0);
    }, 300_000);

    test('a brain missing any of its tables is not refused', async () => {
      const engine = await connect(await create(template));
      await engine.executeRaw('ALTER TABLE tags RENAME TO tags_moved');
      await engine.executeRaw('CREATE TABLE tags (other_app_column int)');
      await check(engine);
      await engine.executeRaw('DROP TABLE tags');
      await engine.executeRaw('ALTER TABLE tags_moved RENAME TO tags');
      for (const gone of EVIDENCE_TABLES.slice(1)) await engine.executeRaw(`DROP TABLE ${gone} CASCADE`);
      await check(engine);
    }, 300_000);

    test('another application\'s look-alike tables, or an index under a gbrain name, do not show a brain', async () => {
      const engine = await connect(await create());
      await engine.executeRaw('CREATE TABLE pages (id serial PRIMARY KEY, slug text, title text, body text)');
      await engine.executeRaw('CREATE TABLE links (from_page_id int, to_page_id int, link_type text)');
      await engine.executeRaw('CREATE TABLE raw_data (page_id int, source text, data jsonb, fetched_at timestamptz)');
      await engine.executeRaw('CREATE TABLE documents (slug text, compiled_truth text, page_id int)');
      await engine.executeRaw('CREATE INDEX page_versions ON documents (page_id, compiled_truth)');
      const before = await contents(engine, 'pages');
      expect((await refusal(engine.initSchema())).detail).toBe('public.links, public.pages, public.raw_data');
      expect(await contents(engine, 'pages')).toEqual(before);
    }, 300_000);

    test('generic columns gbrain also has, or many gbrain names, do not show a brain, and no column is dropped', async () => {
      const lookAlikes: ReadonlyArray<readonly [table: string, ...ddl: string[]]> = [
        ['files', 'CREATE TABLE files (id int PRIMARY KEY, source_id text, page_id int, page_slug text, storage_path text, content_hash text, storage_url text)',
          "INSERT INTO files VALUES (1, 'a', 1, 'about', 'a.txt', 'abc', 'https://files.example/a.txt')"],
        ['sources', 'CREATE TABLE sources (id text PRIMARY KEY, name text, local_path text, last_commit text, last_sync_at timestamptz, config jsonb)',
          "INSERT INTO sources VALUES ('a', 'a', '/a', 'abc', now(), '{}')"],
        ['facts', 'CREATE TABLE facts (id int)', 'INSERT INTO facts VALUES (1)',
          ...names.filter(name => name !== 'facts').slice(0, 40).map(name => `CREATE TABLE ${name} (id int)`)],
      ];
      for (const [table, ...ddl] of lookAlikes) {
        const engine = await connect(await create());
        for (const sql of ddl) await engine.executeRaw(sql);
        const before = await contents(engine, table);
        expect((await refusal(engine.initSchema())).detail).toContain(`public.${table}`);
        expect(await contents(engine, table)).toEqual(before);
        await close(engine);
      }
    }, 300_000);

    test.each([
      ['a table further along the search path', 'brain_example, public'],
      ['a table in public that the search path leaves out', 'brain_example'],
    ])('%s is refused too, because setup would alter it', async (_name, path) => {
      const where = await create();
      let engine = await connect(where);
      await engine.executeRaw('CREATE SCHEMA brain_example');
      await engine.executeRaw('CREATE TABLE public.facts (id int)');
      await engine.executeRaw('INSERT INTO public.facts VALUES (1)');
      const triggers = () => engine.executeRaw(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.facts'::regclass`);
      if (kind === 'postgres') {
        await engine.executeRaw(`ALTER DATABASE ${where} SET search_path TO ${path}`);
        await close(engine);
        engine = await connect(where);
      } else await engine.executeRaw(`SET search_path TO ${path}`);
      expect(await engine.executeRaw('SELECT current_schema() AS s')).toEqual([{ s: 'brain_example' }]);
      const before = await contents(engine, 'facts');
      const error = await refusal(engine.initSchema());
      expect(error.detail).toBe('public.facts');
      expect(error.message).toContain("not on gbrain's search_path");
      expect(await contents(engine, 'facts')).toEqual(before);
      expect(await triggers()).toEqual([]);
    }, 300_000);

    test('a brain in one schema does not vouch for another application\'s table in the schema setup would use', async () => {
      const where = await create();
      const engine = await connect(where);
      await engine.executeRaw('CREATE SCHEMA archive_example');
      await engine.executeRaw('CREATE TABLE archive_example.gbrain_cycle_locks (holder_pid int, ttl_expires_at timestamptz)');
      await engine.executeRaw('CREATE TABLE files (id int PRIMARY KEY, source_id text, page_id int, page_slug text, content_hash text, storage_url text)');
      await engine.executeRaw("INSERT INTO files VALUES (1, 'a', 1, 'about', 'abc', 'https://files.example/a.txt')");
      const before = await contents(engine, 'files');
      await engine.executeRaw('SET search_path TO public, archive_example');
      expect((await refusal(kind === 'postgres' ? initOver(where, 'public, archive_example') : engine.initSchema())).detail).toBe('public.files');
      expect(await contents(engine, 'files')).toEqual(before);
    }, 300_000);

    test('an intact brain in public does not vouch for a table in the schema ahead of it, nor is it refused over an empty one', async () => {
      const engine = await connect(await create(template));
      await engine.executeRaw('CREATE SCHEMA other_app_example');
      await engine.transaction(async tx => {
        await tx.executeRaw('SET LOCAL search_path TO other_app_example, public');
        expect(await assertTableNamesFree(kind, q => tx.executeRaw(q))).toEqual({ holdsBrain: false });
        await tx.executeRaw('CREATE TABLE other_app_example.facts (id int)');
        expect((await refusal(assertTableNamesFree(kind, q => tx.executeRaw(q)))).detail).toBe('other_app_example.facts');
        await tx.executeRaw('SET LOCAL search_path TO public, other_app_example');
        expect(await assertTableNamesFree(kind, q => tx.executeRaw(q))).toEqual({ holdsBrain: true });
      });
    }, 300_000);

    test('what is left of a brain without any core table is told to restore, not to move', async () => {
      const engine = await connect(await create(template));
      for (const gone of EVIDENCE_TABLES) await engine.executeRaw(`DROP TABLE ${gone} CASCADE`);
      const error = await refusal(engine.initSchema());
      expect(error.message).toContain('move nothing: check the database URL, or restore the tables it lost');
      expect(error.fix?.user_message).toContain('move nothing: check the database URL, or restore the tables it lost');
    }, 300_000);

    test.if(kind === 'postgres').each([
      ['', ''],
      [', also when a schema further along the search path has a brain table', 'archive_example'],
    ])('a table another application creates while setup waits for the schema lock is refused%s', async (_name, archive) => {
      const where = await create();
      let engine = await connect(where);
      if (archive) {
        await engine.executeRaw(`CREATE SCHEMA ${archive}`);
        await engine.executeRaw(`CREATE TABLE ${archive}.gbrain_cycle_locks (holder_pid int, ttl_expires_at timestamptz)`);
        await engine.executeRaw(`ALTER DATABASE ${where} SET search_path TO public, ${archive}`);
        await close(engine);
        engine = await connect(where);
      }
      const other = postgres(databaseUrl(where), { max: 1, prepare: false });
      try {
        await other.unsafe(`SELECT pg_advisory_lock(${INIT_SCHEMA_LOCK_KEY})`);
        let waiting: () => void;
        const waits = new Promise<void>(resolve => { waiting = resolve; });
        const write = process.stderr.write.bind(process.stderr);
        const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string, ...rest: never[]) => {
          if (String(chunk).includes('waiting for the schema advisory lock')) waiting();
          return write(chunk, ...rest);
        }) as typeof process.stderr.write);
        const setup = refusal(engine.initSchema());
        await waits;
        spy.mockRestore();
        await other.unsafe('CREATE TABLE config (key text PRIMARY KEY, value text)');
        await other.unsafe("INSERT INTO config VALUES ('version', '7')");
        const before = await contents(engine, 'config');
        await other.unsafe(`SELECT pg_advisory_unlock(${INIT_SCHEMA_LOCK_KEY})`);
        expect((await setup).detail).toBe('public.config');
        expect(await contents(engine, 'config')).toEqual(before);
      } finally {
        await other.end();
      }
    }, 300_000);

    test.if(kind === 'postgres')('a command pointed at another application\'s database stops instead of writing into its config', async () => {
      const cases: ReadonlyArray<readonly string[]> = [
        ['CREATE TABLE config (key text PRIMARY KEY, value text)', "INSERT INTO config VALUES ('version', '7'), ('search.mode', 'theirs')"],
        ['CREATE TABLE config (key text PRIMARY KEY, value text)', "INSERT INTO config VALUES ('version', '2024'), ('search.mode', 'theirs')"],
        ['CREATE TABLE config (key text PRIMARY KEY, value text)', "INSERT INTO config VALUES ('version', 'v7'), ('search.mode', 'theirs')"],
        ['CREATE TABLE config (key text PRIMARY KEY, value text)', `INSERT INTO config VALUES ('version', '${LATEST_VERSION}.1'), ('search.mode', 'theirs')`],
        ['CREATE TABLE config (key text PRIMARY KEY, value text)', "INSERT INTO config VALUES ('search.mode', 'theirs')"],
        ['CREATE TABLE config (id int PRIMARY KEY, data jsonb)', "INSERT INTO config VALUES (1, '{}')"],
      ];
      for (const ddl of cases) {
        const where = await create();
        const engine = await connect(where);
        for (const sql of ddl) await engine.executeRaw(sql);
        const before = await contents(engine, 'config');
        for (const args of [['config', 'set', 'search.mode', 'balanced'], ['init', '--migrate-only', '--json']]) {
          const home = mkdtempSync(join(work, 'home-'));
          const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, NO_COLOR: '1', GBRAIN_DATABASE_URL: databaseUrl(where) };
          delete env.DATABASE_URL;
          const proc = Bun.spawn(['bun', CLI, ...args], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
          const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
          expect(code, stderr + stdout).toBe(1);
          expect(stderr + stdout).toContain('foreign_table');
        }
        expect(await contents(engine, 'config')).toEqual(before);
        await close(engine);
      }
    }, 300_000);

    test.if(kind === 'postgres')('db.initSchema refuses as well', async () => {
      const where = await create();
      const engine = await connect(where);
      await engine.executeRaw('CREATE TABLE pages (id serial PRIMARY KEY, name text)');
      const before = await contents(engine, 'pages');
      await db.connect({ engine: 'postgres', database_url: databaseUrl(where) });
      try {
        await refusal(db.initSchema());
      } finally {
        await db.disconnect();
      }
      expect(await contents(engine, 'pages')).toEqual(before);
    }, 300_000);

    test('only names this engine creates are taken', async () => {
      const engine = await connect(await create());
      await engine.executeRaw(`CREATE TABLE ${kind === 'pglite' ? 'file_migration_ledger' : 'planner_stats_state'} (id int)`);
      await check(engine);
    }, 300_000);

    test('a brain that lost a table still sets up, and gets it back', async () => {
      const engine = await connect(await create(template));
      await engine.executeRaw('DROP TABLE page_versions CASCADE');
      await engine.initSchema();
      expect(await engine.executeRaw('SELECT count(*)::int AS n FROM page_versions')).toEqual([{ n: 0 }]);
    }, 300_000);

    test('one core gbrain table on its own is enough to show a brain', async () => {
      const engine = await connect(await create(template));
      await engine.executeRaw('ALTER SCHEMA public RENAME TO brain_example');
      await engine.executeRaw('CREATE SCHEMA public');
      expect(await check(engine)).toEqual({ holdsBrain: false });
      for (const table of EVIDENCE_TABLES) {
        await engine.executeRaw(`CREATE TABLE public.${table} (LIKE brain_example.${table})`);
        expect(await check(engine)).toEqual({ holdsBrain: true });
        await engine.executeRaw(`DROP TABLE public.${table}`);
      }
    }, 300_000);

    test('a setup that stopped after the schema replay and before its migrations continues', async () => {
      const engine = await connect(await create());
      if (kind === 'pglite') await (engine as PGLiteEngine).db.exec(getPGLiteSchema(1024, 'voyage:voyage-4'));
      else await (engine as PostgresEngine).sql.unsafe(getPostgresSchema(1024, 'voyage:voyage-4'));
      await engine.initSchema();
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
    }, 300_000);

    test('a setup that crashed part-way is not taken for another application and finishes on the next run', async () => {
      const leftovers: number[] = [];
      for (const statement of [1, 400, 1300]) {
        const engine = await connect(await create());
        await engine.executeRaw('CREATE SCHEMA crash_example');
        await engine.executeRaw('CREATE SEQUENCE crash_example.ddl_count');
        await engine.executeRaw(`CREATE FUNCTION crash_example.stop() RETURNS event_trigger LANGUAGE plpgsql AS
          $$ BEGIN IF nextval('crash_example.ddl_count') = ${statement} THEN RAISE EXCEPTION 'setup crashed here'; END IF; END $$`);
        await engine.executeRaw('CREATE EVENT TRIGGER crash_example_stop ON ddl_command_end EXECUTE FUNCTION crash_example.stop()');
        const error = await engine.initSchema().then(() => null, (e: unknown) => e as Error);
        expect(error?.message).toContain('setup crashed here');
        await engine.executeRaw('DROP EVENT TRIGGER crash_example_stop');
        leftovers.push((await listRelations(engine)).length);
        await check(engine);
        await engine.initSchema();
        expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
        await close(engine);
      }
      expect(leftovers[0]).toBe(0);
      // PGLite builds a fresh schema in one transaction; Postgres commits the replay and then each migration.
      if (kind === 'postgres') expect(leftovers.at(-1)).toBeGreaterThan(100);
    }, 300_000);
  });
}
