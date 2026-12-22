/**
 * #13148: Migration v357 (continuity_ledger) creates `tasks`, `task_corrections`, and
 * `action_intents` with CREATE TABLE IF NOT EXISTS. When another application shares the
 * database and already owns a table with one of those names, schema setup must refuse
 * BEFORE running any DDL or migration with `foreign_table` naming the table, column,
 * types, and remediation — and `doctor` must surface that refusal instead of looping on
 * `apply-migrations --yes`.
 *
 * Both engines: PGLite always, Postgres with DATABASE_URL (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { LATEST_VERSION, runMigrations } from '../src/core/migrate.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { schemaVersionEntry } from '../src/commands/doctor/checks/schema-health.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { testBackends } from './helpers/test-backends.ts';

const FOREIGN_TASKS_DDL = `CREATE TABLE tasks (
  id uuid PRIMARY KEY,
  title text NOT NULL,
  done boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
)`;
const FOREIGN_TASKS_INSERT =
  `INSERT INTO tasks (id, title) VALUES ('00000000-0000-4000-8000-000000000001', 'other-app-example')`;
const LEDGER_TABLES = ['action_intents', 'task_corrections', 'tasks'] as const;

for (const kind of testBackends()) {
  describe(`foreign continuity-ledger tables in brain schema (${kind})`, () => {
    const work = mkdtempSync(join(tmpdir(), 'gbrain-foreign-tasks-'));
    const engines: BrainEngine[] = [];
    const databases: string[] = [];
    let admin: ReturnType<typeof postgres> | undefined;
    let template = '';

    const databaseUrl = (name: string) => {
      const url = new URL(process.env.DATABASE_URL!);
      url.pathname = `/${name}`;
      return url.toString();
    };

    beforeAll(async () => {
      if (kind === 'pglite') {
        template = join(work, 'template.pglite');
        const engine = new PGLiteEngine();
        await engine.connect({ database_path: template });
        await engine.initSchema();
        await engine.disconnect();
        return;
      }
      assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
      admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
      template = `gbrain_test_foreign_tasks_tpl_${randomUUID().replace(/-/g, '')}`;
      await admin.unsafe(`CREATE DATABASE ${template}`);
      databases.push(template);
      const engine = new PostgresEngine();
      await engine.connect({ database_url: databaseUrl(template), poolSize: 4 });
      await engine.initSchema();
      await engine.disconnect();
    }, 300_000);

    afterAll(async () => {
      for (const engine of [...engines]) await engine.disconnect().catch(() => {});
      for (const name of databases.reverse()) {
        await admin?.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
      }
      await admin?.end();
      rmSync(work, { recursive: true, force: true });
    });

    const open = async (atHead: boolean): Promise<BrainEngine> => {
      if (kind === 'pglite') {
        const database_path = join(work, randomUUID());
        if (atHead) cpSync(template, database_path, { recursive: true });
        const engine = new PGLiteEngine();
        await engine.connect({ database_path });
        engines.push(engine);
        return engine;
      }
      const name = `gbrain_test_foreign_tasks_${randomUUID().replace(/-/g, '')}`;
      await admin!.unsafe(atHead ? `CREATE DATABASE ${name} TEMPLATE ${template}` : `CREATE DATABASE ${name}`);
      databases.push(name);
      const engine = new PostgresEngine();
      await engine.connect({ database_url: databaseUrl(name), poolSize: 4 });
      engines.push(engine);
      return engine;
    };

    const atV356 = async (): Promise<BrainEngine> => {
      const engine = await open(true);
      for (const table of LEDGER_TABLES) await engine.executeRaw(`DROP TABLE ${table} CASCADE`);
      await engine.setConfig('version', '356');
      return engine;
    };

    const exists = async (engine: BrainEngine, name: string) =>
      (await engine.executeRaw<{ t: string | null }>(`SELECT to_regclass($1)::text AS t`, [name]))[0]?.t != null;

    const assertForeignTableRefusal = (err: unknown, table: string, colFragment: string) => {
      expect(err).toBeInstanceOf(OperationError);
      const op = err as OperationError;
      expect(op.code).toBe('foreign_table');
      expect(op.message).toContain(colFragment);
      expect(op.message).toContain(`A table named ${table} that gbrain did not create`);
      expect(op.message).toContain('SET SCHEMA');
      expect(op.message).toContain('gbrain apply-migrations --force-schema --yes');
    };

    test('upgrade from v356 refuses foreign tasks table before DDL, preserving foreign rows', async () => {
      const engine = await atV356();
      await engine.executeRaw(FOREIGN_TASKS_DDL);
      await engine.executeRaw(FOREIGN_TASKS_INSERT);

      const err = await runMigrations(engine).then(() => null, (e: unknown) => e);
      assertForeignTableRefusal(err, 'tasks', 'tasks.owner_id is missing');
      expect(await engine.getConfig('version')).toBe('356');
      expect(await exists(engine, 'task_corrections')).toBe(false);
      expect(await exists(engine, 'action_intents')).toBe(false);
      expect(await engine.executeRaw('SELECT title, done FROM tasks')).toEqual([
        { title: 'other-app-example', done: false },
      ]);
    }, 300_000);

    test('a foreign tasks table with the columns the v357 index needs keeps its access, indexes and rows', async () => {
      const engine = await atV356();
      await engine.executeRaw(`CREATE TABLE tasks (
        owner_id text NOT NULL, task_id text NOT NULL, status text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (owner_id, task_id))`);
      await engine.executeRaw('ALTER TABLE tasks DISABLE ROW LEVEL SECURITY');
      await engine.executeRaw('GRANT SELECT ON tasks TO PUBLIC');
      await engine.executeRaw(`INSERT INTO tasks (owner_id, task_id, status) VALUES ('owner-example', 'task-example', 'open')`);
      const state = async () => (await engine.executeRaw(`SELECT c.relrowsecurity, c.relacl::text AS acl,
        (SELECT array_agg(i.indexrelid::regclass::text ORDER BY 1) FROM pg_index i WHERE i.indrelid = c.oid) AS indexes,
        (SELECT count(*)::int FROM tasks) AS rows FROM pg_class c WHERE c.oid = 'tasks'::regclass`))[0];
      const before = await state();
      expect(before).toMatchObject({ relrowsecurity: false, rows: 1 });

      for (const run of [() => runMigrations(engine), () => engine.initSchema()]) {
        const err = await run().then(() => null, (e: unknown) => e);
        assertForeignTableRefusal(err, 'tasks', 'tasks.source_id is missing');
        expect(await state()).toEqual(before);
      }
      expect(await engine.getConfig('version')).toBe('356');
    }, 300_000);

    test('fresh install refuses foreign tasks, task_corrections, and action_intents before creating any table', async () => {
      const cases = [
        [FOREIGN_TASKS_DDL, 'tasks', 'tasks.owner_id is missing'],
        [
          'CREATE TABLE task_corrections (id serial PRIMARY KEY, note text)',
          'task_corrections',
          'task_corrections.owner_id is missing',
        ],
        [
          'CREATE TABLE action_intents (owner_id integer PRIMARY KEY, intent_id text)',
          'action_intents',
          'action_intents.owner_id is integer',
        ],
      ] as const;

      for (const [ddl, table, fragment] of cases) {
        const engine = await open(false);
        await engine.executeRaw(ddl);
        const err = await engine.initSchema().then(() => null, (e: unknown) => e);
        assertForeignTableRefusal(err, table, fragment);
        expect(await exists(engine, 'pages')).toBe(false);
      }
    }, 300_000);

    test('doctor schema_version check names the blocking foreign tasks table when schema is behind', async () => {
      const engine = await atV356();
      await engine.executeRaw(FOREIGN_TASKS_DDL);
      await engine.executeRaw(FOREIGN_TASKS_INSERT);

      const checks = await schemaVersionEntry.run({
        engine,
        args: [],
        fastMode: false,
        tier: 'quick',
        progress: { start() {}, heartbeat() {}, finish() {} } as never,
      } as never);
      const schemaCheck = (Array.isArray(checks) ? checks : []).find((c) => c.name === 'schema_version');
      expect(schemaCheck?.status).toBe('fail');
      expect(schemaCheck?.message).toContain('tasks.owner_id is missing');
      expect(schemaCheck?.message).toContain('SET SCHEMA');
      expect((schemaCheck?.details as { code?: string } | undefined)?.code).toBe('foreign_table');
    }, 300_000);

    test('moving foreign tasks table to another schema unblocks upgrade and leaves its rows untouched', async () => {
      const engine = await atV356();
      await engine.executeRaw(FOREIGN_TASKS_DDL);
      await engine.executeRaw(FOREIGN_TASKS_INSERT);
      await engine.executeRaw('CREATE SCHEMA other_app_example');
      await engine.executeRaw('ALTER TABLE tasks SET SCHEMA other_app_example');

      await runMigrations(engine);
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
      expect(await exists(engine, 'tasks')).toBe(true);
      expect(await exists(engine, 'task_corrections')).toBe(true);
      expect(await exists(engine, 'action_intents')).toBe(true);
      expect(await engine.executeRaw('SELECT title FROM other_app_example.tasks')).toEqual([
        { title: 'other-app-example' },
      ]);
    }, 300_000);

    test('control: gbrain continuity ledger tables migrate cleanly when absent or already present', async () => {
      const absent = await atV356();
      await runMigrations(absent);
      expect(await absent.getConfig('version')).toBe(String(LATEST_VERSION));

      const present = await open(true);
      await present.executeRaw(
        `INSERT INTO tasks (owner_id, task_id, title) VALUES ('owner-example', 'task-example', 'Example task')`,
      );
      await present.setConfig('version', '356');
      await runMigrations(present);
      expect(await present.getConfig('version')).toBe(String(LATEST_VERSION));
      expect(await present.executeRaw('SELECT task_id FROM tasks')).toEqual([{ task_id: 'task-example' }]);
    }, 300_000);
  });
}
