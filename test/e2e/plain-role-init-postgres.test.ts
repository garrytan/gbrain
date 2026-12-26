/**
 * `gbrain init` on a Postgres whose role isn't a superuser (#13986).
 *
 * A managed Postgres hands out a role that owns its database but may not
 * create an event trigger, and often lacks BYPASSRLS. Without a Data API role
 * on the server (anon, authenticated, authenticator, service_role) schema
 * setup finishes and leaves row-level security off; with one it still stops.
 * A function the administrator pre-created for v35 stays the administrator's.
 *
 * The Data API role is created inside a transaction that rolls back, because
 * roles belong to the whole server and other suites read them.
 * Run: DATABASE_URL=... bun test test/e2e/plain-role-init-postgres.test.ts
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { DATABASE_URL, dropDatabase, gbrain } from '../helpers/graduation-e2e.ts';
import { LATEST_VERSION, MIGRATIONS } from '../../src/core/migrate.ts';

const AUTO_RLS_SQL = `
  CREATE FUNCTION public.auto_enable_rls() RETURNS event_trigger LANGUAGE plpgsql AS $f$
  DECLARE obj record;
  BEGIN
    FOR obj IN SELECT * FROM pg_event_trigger_ddl_commands() WHERE object_type = 'table' AND schema_name = 'public' LOOP
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', obj.object_identity);
    END LOOP;
  END $f$;
  CREATE EVENT TRIGGER auto_rls_on_create_table ON ddl_command_end
    WHEN TAG IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO') EXECUTE FUNCTION public.auto_enable_rls();`;

const cleanups: Array<() => Promise<unknown> | void> = [];
const connect = (url: string) => postgres(url, { max: 1, prepare: false, onnotice: () => {} });

async function plainRoleDatabase(attributes: string, adminSql = ''): Promise<{ url: string; adminUrl: string; role: string }> {
  assertSafeE2eDatabaseUrl(DATABASE_URL!);
  const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
  const role = `gbrain_plain_${suffix}`;
  const database = `gbrain_test_plain_${suffix}`;
  const password = randomUUID();
  const adminUrl = new URL(DATABASE_URL!);
  const server = connect(adminUrl.toString());
  try {
    await server.unsafe(`CREATE ROLE ${role} LOGIN NOSUPERUSER ${attributes} PASSWORD '${password}'`);
    await server.unsafe(`CREATE DATABASE ${database} OWNER ${role}`);
  } finally { await server.end(); }
  cleanups.push(async () => {
    await dropDatabase(DATABASE_URL!, database);
    const sql = connect(DATABASE_URL!);
    try { await sql.unsafe(`DROP ROLE IF EXISTS ${role}`); } finally { await sql.end(); }
  });
  adminUrl.pathname = `/${database}`;
  const owned = connect(adminUrl.toString());
  try { await owned.unsafe(`CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm; ${adminSql}`); } finally { await owned.end(); }
  const url = new URL(adminUrl);
  url.username = role;
  url.password = password;
  return { url: url.toString(), adminUrl: adminUrl.toString(), role };
}

async function init(url: string) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-plain-role-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const run = await gbrain(['init', '--url', url, '--non-interactive', '--no-embedding', '--db-only'], { home, timeoutMs: 240_000 });
  return { home, code: run.code, error: run.code === 0 ? '' : run.stderr.slice(-2000) };
}

async function schemaState(url: string) {
  const sql = connect(url);
  try {
    const [row] = await sql.unsafe<{ version: string; tables: number; rls: number; owner: string | null; pinned: boolean | null }[]>(`
      SELECT (SELECT value FROM config WHERE key = 'version') AS version,
        (SELECT count(*)::int FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace) AS tables,
        (SELECT count(*)::int FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND relrowsecurity) AS rls,
        (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE proname = 'auto_enable_rls') AS owner,
        (SELECT proconfig IS NOT NULL FROM pg_proc WHERE proname = 'auto_enable_rls') AS pinned`);
    return { ...row!, version: Number(row!.version) };
  } finally { await sql.end(); }
}

async function functionOwner(adminUrl: string): Promise<string> {
  const sql = connect(adminUrl);
  try {
    const [row] = await sql.unsafe<{ owner: string }[]>(`SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname = 'auto_enable_rls'`);
    return row!.owner;
  } finally { await sql.end(); }
}

/** Run one migration's SQL as `role` while the server has an `anon` role, then roll everything back. */
async function runWithDataApiRole(adminUrl: string, role: string, version: number): Promise<string> {
  const migration = MIGRATIONS.find(m => m.version === version)!;
  const sql = connect(adminUrl);
  try {
    await sql.unsafe('BEGIN');
    await sql.unsafe('CREATE ROLE anon NOLOGIN');
    await sql.unsafe(`SET LOCAL ROLE ${role}`);
    return await sql.unsafe(migration.sqlFor?.postgres ?? migration.sql).then(() => 'finished', e => (e as Error).message);
  } finally {
    await sql.unsafe('ROLLBACK').catch(() => {});
    await sql.end();
  }
}

afterAll(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); }, 120_000);

describe.skipIf(!DATABASE_URL)('gbrain init as a role that is not a superuser', () => {
  test('without BYPASSRLS and without a Data API role, init finishes with RLS off and the brain reads and writes', async () => {
    const db = await plainRoleDatabase('NOBYPASSRLS');
    const first = await init(db.url);
    expect({ code: first.code, error: first.error }).toEqual({ code: 0, error: '' });
    const state = await schemaState(db.url);
    expect(state.version).toBe(LATEST_VERSION);
    expect(state.tables).toBeGreaterThan(100);
    expect(state.rls).toBe(0);

    const put = await gbrain(['put', 'concepts/plain-role'], { home: first.home, stdin: '---\ntype: concept\ntitle: Plain role\n---\nwritten without row-level security\n' });
    expect({ code: put.code, error: put.code === 0 ? '' : put.stderr.slice(-2000) }).toEqual({ code: 0, error: '' });
    const got = await gbrain(['get', 'concepts/plain-role'], { home: first.home });
    expect(got.stdout).toContain('written without row-level security');

    for (const version of [24, 29, 31, 35]) {
      expect(await runWithDataApiRole(db.adminUrl, db.role, version)).toMatch(version === 35 ? /may not CREATE EVENT TRIGGER/ : /does not have BYPASSRLS/);
    }
  }, 300_000);

  test('with BYPASSRLS but no right to create the event trigger, init finishes with RLS on every table', async () => {
    const db = await plainRoleDatabase('BYPASSRLS');
    const run = await init(db.url);
    expect({ code: run.code, error: run.error }).toEqual({ code: 0, error: '' });
    const state = await schemaState(db.url);
    expect(state.version).toBe(LATEST_VERSION);
    expect(state.rls).toBe(state.tables);
    expect(await runWithDataApiRole(db.adminUrl, db.role, 35)).toMatch(/may not CREATE EVENT TRIGGER/);
  }, 300_000);

  test('a function the administrator created for v35 stays theirs and init finishes', async () => {
    const db = await plainRoleDatabase('BYPASSRLS', AUTO_RLS_SQL);
    const before = await functionOwner(db.adminUrl);
    const run = await init(db.url);
    expect({ code: run.code, error: run.error }).toEqual({ code: 0, error: '' });
    const state = await schemaState(db.url);
    expect(state).toMatchObject({ version: LATEST_VERSION, owner: before, pinned: false });
    expect(state.rls).toBe(state.tables);
  }, 300_000);

  test('a function handed to the role is still pinned to its search path', async () => {
    const db = await plainRoleDatabase('BYPASSRLS', AUTO_RLS_SQL);
    const admin = connect(db.adminUrl);
    try { await admin.unsafe(`ALTER FUNCTION public.auto_enable_rls() OWNER TO ${db.role}`); } finally { await admin.end(); }
    const run = await init(db.url);
    expect({ code: run.code, error: run.error }).toEqual({ code: 0, error: '' });
    expect(await schemaState(db.url)).toMatchObject({ version: LATEST_VERSION, owner: db.role, pinned: true });
  }, 300_000);
});
