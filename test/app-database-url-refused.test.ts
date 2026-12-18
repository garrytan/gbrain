/**
 * A bare DATABASE_URL that reaches another application's database does not get gbrain's schema installed into it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: with a PGLite brain in config.json and DATABASE_URL exported for a database that holds an `orders`
 *    table and no gbrain schema, `gbrain stats` and `gbrain put` refuse (`config_error`, reason `foreign_database`)
 *    and the database keeps its one table. Controls: an empty database reached through DATABASE_URL (a deployment's
 *    first start) and the same application database reached through GBRAIN_DATABASE_URL still get the schema.
 *    Without a Postgres server, the startup check runs on PGLite databases: it refuses one that holds only `orders`
 *    when the URL comes from DATABASE_URL, and passes one that already holds gbrain's schema, or the URL from
 *    GBRAIN_DATABASE_URL.
 * 2. Fails when: the command's startup migration installs some two hundred gbrain tables next to `orders` and the
 *    command answers from (or writes into) that database, as on master.
 * 3. Existing coverage: owned-table-shapes tests cover a foreign table with a gbrain table's name, not this.
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME; fresh scratch databases from DATABASE_URL (this
 *    arm is listed in test/postgres-unit-arms.txt). The PGLite arm calls the startup check on empty in-memory databases
 *    (GBRAIN_PGLITE_SNAPSHOT off), with DATABASE_URL set to a closed loopback port that nothing dials.
 */
import { afterAll, beforeAll, describe, expect, test as testRaw } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { withEnv } from './helpers/with-env.ts';

// Each schema install in a subprocess takes 5-30 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 240_000);
}

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const databaseUrl = process.env.DATABASE_URL;

describe('the startup check on PGLite databases (no Postgres server)', () => {
  const APP_URL = 'postgresql://localhost:9/app';
  let app: PGLiteEngine; // another application's database: one `orders` table
  let brain: PGLiteEngine; // a brain's database: gbrain's `config` table next to `orders`

  beforeAll(async () => {
    app = new PGLiteEngine();
    brain = new PGLiteEngine();
    // Empty databases: the stress runner's GBRAIN_PGLITE_SNAPSHOT would restore gbrain's whole schema into them.
    await withEnv({ GBRAIN_PGLITE_SNAPSHOT: undefined }, async () => { await app.connect({}); await brain.connect({}); });
    await app.executeRaw('CREATE TABLE orders (id serial PRIMARY KEY, item text)');
    await brain.executeRaw('CREATE TABLE orders (id serial PRIMARY KEY, item text)');
    await brain.executeRaw('CREATE TABLE config (key text PRIMARY KEY, value text)');
  }, 120_000);
  afterAll(async () => { await app.disconnect(); await brain.disconnect(); });

  /** What the startup check does on `engine`: the error it throws, or null (imported here: the check is the fix). */
  async function outcome(engine: PGLiteEngine): Promise<unknown> {
    const { refuseImplicitSchemaInstall } = await import('../src/core/app-database-url.ts');
    return refuseImplicitSchemaInstall(engine).then(() => null, (e: unknown) => e);
  }

  test('DATABASE_URL on a database that holds only another application\'s table is refused', async () => {
    await withEnv({ DATABASE_URL: APP_URL, GBRAIN_DATABASE_URL: undefined }, async () => {
      const e = await outcome(app);
      expect(e).toMatchObject({ code: 'config_error', reason: 'foreign_database' });
      expect((e as Error).message).toContain('holds other tables (orders) and no gbrain schema');
    });
  });

  test('controls: gbrain\'s schema already there, or the URL from GBRAIN_DATABASE_URL, is not refused', async () => {
    await withEnv({ DATABASE_URL: APP_URL, GBRAIN_DATABASE_URL: undefined }, async () => {
      expect(await outcome(brain)).toBeNull();
    });
    await withEnv({ DATABASE_URL: APP_URL, GBRAIN_DATABASE_URL: 'postgresql://localhost:9/brain' }, async () => {
      expect(await outcome(app)).toBeNull();
    });
  });
});

describe.skipIf(!databaseUrl)('a bare DATABASE_URL that reaches another application\'s database', () => {
  const created: string[] = [];
  const homes: string[] = [];
  const admin = databaseUrl ? (assertSafeE2eDatabaseUrl(databaseUrl), postgres(databaseUrl, { max: 1, prepare: false, onnotice: () => {} })) : null;
  const urlFor = (database: string) => { const url = new URL(databaseUrl!); url.pathname = `/${database}`; return url.toString(); };

  /** A fresh database; with `appTable`, it holds that application's table and nothing else. */
  async function database(appTable?: string): Promise<string> {
    const name = `gbrain_test_app_db_url_${randomUUID().replace(/-/g, '')}`;
    await admin!.unsafe(`CREATE DATABASE ${name}`);
    created.push(name);
    if (appTable) {
      const db = postgres(urlFor(name), { max: 1, prepare: false, onnotice: () => {} });
      try { await db.unsafe(`CREATE TABLE ${appTable} (id serial PRIMARY KEY, item text)`); } finally { await db.end(); }
    }
    return urlFor(name);
  }

  async function tables(url: string): Promise<number> {
    const db = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
    try { return (await db.unsafe(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`))[0]!.n as number; } finally { await db.end(); }
  }

  /** A home whose config.json names a PGLite brain (first use creates it), as on a laptop. */
  function pgliteHome(): string {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-app-db-url-'));
    homes.push(dir);
    mkdirSync(join(dir, '.gbrain'), { recursive: true });
    writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(dir, '.gbrain', 'brain.pglite') }));
    return dir;
  }

  async function gbrain(home: string, args: string[], env: Record<string, string>, stdin?: string) {
    const childEnv: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, GBRAIN_NO_BANNER: '1', ...env };
    for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE']) if (!(name in env)) delete childEnv[name];
    const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd: home, env: childEnv,
      stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code };
  }

  afterAll(async () => {
    for (const name of created) await admin!.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
    await admin?.end();
    for (const dir of homes) rmSync(dir, { recursive: true, force: true });
  });

  test('stats and put refuse, and the application database keeps its one table', async () => {
    const app = await database('orders');
    const home = pgliteHome();
    const stats = await gbrain(home, ['stats'], { DATABASE_URL: app });
    expect(stats.code).not.toBe(0);
    expect(stats.stderr).toContain('DATABASE_URL points at a database that holds other tables (orders) and no gbrain schema');
    const put = await gbrain(home, ['put', 'notes/retro', '--content-origin', 'user_said'], { DATABASE_URL: app }, '---\ntitle: Retro\n---\nRetro.\n');
    expect(put.code).not.toBe(0);
    expect(await tables(app)).toBe(1);
  });

  test('control: an empty database reached through DATABASE_URL still gets the schema', async () => {
    const empty = await database();
    const r = await gbrain(pgliteHome(), ['stats'], { DATABASE_URL: empty });
    expect(r.code, r.stderr).toBe(0);
    expect(await tables(empty)).toBeGreaterThan(100);
  });

  test('control: GBRAIN_DATABASE_URL, gbrain\'s own variable, still installs next to other tables', async () => {
    const app = await database('orders');
    const r = await gbrain(pgliteHome(), ['stats'], { GBRAIN_DATABASE_URL: app });
    expect(r.code, r.stderr).toBe(0);
    expect(await tables(app)).toBeGreaterThan(100);
  });
});
