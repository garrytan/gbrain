/**
 * Migration v360 creates `libraries`, `library_grants` and `library_session_taint` with CREATE TABLE IF NOT
 * EXISTS. When another application already owns a table with one of those names, schema setup must refuse with
 * `foreign_table` before it changes anything, on an upgrade and on a fresh install.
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
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { testBackends } from './helpers/test-backends.ts';

const FOREIGN = [
  { table: 'libraries', ddl: 'CREATE TABLE libraries (id integer PRIMARY KEY, name text NOT NULL)', found: 'libraries.library_id is missing' },
  { table: 'library_grants', ddl: 'CREATE TABLE library_grants (library_id integer PRIMARY KEY, name text)', found: 'library_grants.library_id is integer' },
  { table: 'library_session_taint', ddl: 'CREATE TABLE library_session_taint (session_id text PRIMARY KEY)', found: 'library_session_taint.library_slug is missing' },
] as const;

for (const kind of testBackends()) {
  describe(`foreign reference-library tables in the brain schema (${kind})`, () => {
    const work = mkdtempSync(join(tmpdir(), 'gbrain-foreign-libraries-'));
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
      let engine: BrainEngine;
      if (kind === 'pglite') {
        template = join(work, 'template.pglite');
        const pglite = new PGLiteEngine();
        await pglite.connect({ database_path: template });
        engine = pglite;
      } else {
        assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
        admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
        template = `gbrain_test_foreign_libraries_tpl_${randomUUID().replace(/-/g, '')}`;
        await admin.unsafe(`CREATE DATABASE ${template}`);
        databases.push(template);
        const pg = new PostgresEngine();
        await pg.connect({ database_url: databaseUrl(template), poolSize: 4 });
        engine = pg;
      }
      await engine.initSchema();
      await engine.disconnect();
    }, 300_000);

    const open = async (from: 'head' | 'empty'): Promise<BrainEngine> => {
      let engine: BrainEngine;
      if (kind === 'pglite') {
        const database_path = join(work, randomUUID());
        if (from === 'head') cpSync(template, database_path, { recursive: true });
        const pglite = new PGLiteEngine();
        await pglite.connect({ database_path });
        engine = pglite;
      } else {
        const name = `gbrain_test_foreign_libraries_${randomUUID().replace(/-/g, '')}`;
        await admin!.unsafe(from === 'head' ? `CREATE DATABASE ${name} TEMPLATE ${template}` : `CREATE DATABASE ${name}`);
        databases.push(name);
        const pg = new PostgresEngine();
        await pg.connect({ database_url: databaseUrl(name), poolSize: 4 });
        engine = pg;
      }
      engines.push(engine);
      return engine;
    };

    const atV359 = async (): Promise<BrainEngine> => {
      const engine = await open('head');
      for (const table of ['library_session_taint', 'library_grants', 'libraries']) await engine.executeRaw(`DROP TABLE ${table}`);
      await engine.setConfig('version', '359');
      return engine;
    };

    const exists = async (engine: BrainEngine, name: string) =>
      (await engine.executeRaw<{ t: string | null }>('SELECT to_regclass($1)::text AS t', [name]))[0]?.t != null;

    const refusal = (err: unknown, table: string, found: string) => {
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('foreign_table');
      expect((err as OperationError).message).toContain(found);
      expect((err as OperationError).message).toContain(`ALTER TABLE public.${table} SET SCHEMA`);
    };

    afterAll(async () => {
      for (const engine of engines) await engine.disconnect().catch(() => {});
      for (const name of databases.reverse()) await admin?.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
      await admin?.end();
      rmSync(work, { recursive: true, force: true });
    });

    for (const { table, ddl, found } of FOREIGN) test(`an upgrade stops at a foreign ${table} and leaves everything as it was`, async () => {
      const engine = await atV359();
      await engine.executeRaw(ddl);
      refusal(await runMigrations(engine).then(() => null, (e: unknown) => e), table, found);
      expect(await engine.getConfig('version')).toBe('359');
      for (const other of FOREIGN) expect(await exists(engine, other.table)).toBe(other.table === table);
    }, 300_000);

    for (const { table, ddl, found } of FOREIGN) test(`a fresh install stops at a foreign ${table} before it creates a table`, async () => {
      const engine = await open('empty');
      await engine.executeRaw(ddl);
      refusal(await engine.initSchema().then(() => null, (e: unknown) => e), table, found);
      expect(await exists(engine, 'pages')).toBe(false);
    }, 300_000);

    test('moving the foreign table to its own schema lets the upgrade finish and keeps its rows', async () => {
      const engine = await atV359();
      await engine.executeRaw(FOREIGN[0].ddl);
      await engine.executeRaw(`INSERT INTO libraries (id, name) VALUES (1, 'other-app-example')`);
      await runMigrations(engine).catch(() => {});
      await engine.executeRaw('CREATE SCHEMA other_app_example');
      await engine.executeRaw('ALTER TABLE libraries SET SCHEMA other_app_example');
      await runMigrations(engine);
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
      for (const { table } of FOREIGN) expect(await exists(engine, `public.${table}`)).toBe(true);
      expect(await engine.executeRaw('SELECT id, name FROM other_app_example.libraries')).toEqual([{ id: 1, name: 'other-app-example' }]);
    }, 300_000);

    test("gbrain's own library tables pass the check when the migration runs again", async () => {
      const engine = await open('head');
      await engine.executeRaw(`INSERT INTO libraries (library_id, library_slug, title, backend, adapter_id) VALUES ('lib-example', 'camp-news', 'Camp news', 'local', 'newspaper-ocr-v1')`);
      await engine.setConfig('version', '359');
      await runMigrations(engine);
      expect(await engine.getConfig('version')).toBe(String(LATEST_VERSION));
      expect(await engine.executeRaw('SELECT library_slug FROM libraries')).toEqual([{ library_slug: 'camp-news' }]);
    }, 300_000);
  });
}
