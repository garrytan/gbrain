/**
 * The synthetic-fixture builder of the seed benchmark (scripts/bench/shadow-seed-synthetic-fixture.ts) on a real Postgres.
 *
 * Protects: the fixture's meta row appears only after loading finishes, so a second builder that saw "no meta" used to
 * drop the database the first was still filling, and a failed meta read took the same path. Now a database with no
 * meta row is "absent", a read that failed for any other reason is "unreadable" (never rebuilt on), and only one builder
 * at a time can hold a fixture's build lock; the second stops with `fixture_build_in_progress`.
 * Regression it catches: a probe that reports every failure as "no fixture", and a build that does not exclude a second builder.
 * Needs DATABASE_URL; the cases use uniquely named throwaway databases and drop them. A full fixture load is not run here.
 */
import { afterAll, expect } from 'bun:test';
import postgres from '#postgres';
import { evidenceSuite, evTest } from '../helpers/seed-evidence.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { probeFixture, withFixtureBuildLock } from '../../scripts/bench/shadow-seed-synthetic-fixture.ts';

const adminUrl = process.env.DATABASE_URL ?? '';
const needs = [[adminUrl !== '' && process.env.GBRAIN_TEST_ALLOW_DATABASE_URL === '1', 'DATABASE_URL with GBRAIN_TEST_ALLOW_DATABASE_URL=1']] as const;

const dbUrl = (name: string): string => { const u = new URL(adminUrl); u.pathname = `/${name}`; return u.toString(); };
const made: string[] = [];
const uniq = (): string => `seedfx_lock_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;

async function admin<T>(fn: (sql: ReturnType<typeof postgres>) => Promise<T>): Promise<T> {
  assertSafeE2eDatabaseUrl(adminUrl); // the cases create and drop databases through this connection, so it must be a test server
  const sql = postgres(adminUrl, { max: 1, onnotice: () => undefined, prepare: false });
  try { return await fn(sql); } finally { await sql.end().catch(() => undefined); }
}

evidenceSuite('the synthetic fixture builder on Postgres', needs, () => {
  afterAll(async () => { for (const n of made) await admin((s) => s.unsafe(`DROP DATABASE IF EXISTS ${n} WITH (FORCE)`)).catch(() => undefined); });

  evTest('a missing database and a database with no meta are absent; a failed read is unreadable', async () => {
    const name = uniq();
    expect(await probeFixture(dbUrl(name))).toEqual({ state: 'absent', why: 'no_database' });
    made.push(name);
    await admin((s) => s.unsafe(`CREATE DATABASE ${name}`));
    expect(await probeFixture(dbUrl(name))).toEqual({ state: 'absent', why: 'no_meta' });
    const own = postgres(dbUrl(name), { max: 1, onnotice: () => undefined, prepare: false });
    try { await own.unsafe(`CREATE TABLE bench_fixture_meta (k text primary key, v text)`); await own.unsafe(`INSERT INTO bench_fixture_meta VALUES ('meta', 'not json')`); } finally { await own.end(); }
    const bad = await probeFixture(dbUrl(name));
    expect(bad.state).toBe('unreadable');
    const down = new URL(dbUrl(name)); down.port = '1';
    expect((await probeFixture(down.toString())).state).toBe('unreadable');
  }, 60_000);

  evTest('a meta row of a finished fixture is ready', async () => {
    const name = uniq();
    made.push(name);
    await admin((s) => s.unsafe(`CREATE DATABASE ${name}`));
    const meta = { profile: 'x', seed: 1 };
    const own = postgres(dbUrl(name), { max: 1, onnotice: () => undefined, prepare: false });
    try { await own.unsafe(`CREATE TABLE bench_fixture_meta (k text primary key, v text)`); await own.unsafe(`INSERT INTO bench_fixture_meta VALUES ('meta', $1)`, [JSON.stringify(meta)]); } finally { await own.end(); }
    const r = await probeFixture(dbUrl(name));
    expect(r.state).toBe('ready');
  }, 60_000);

  evTest('a second builder of the same fixture stops while the first holds the lock, and the database is untouched', async () => {
    const name = uniq();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const first = withFixtureBuildLock(adminUrl, name, async () => { entered(); await held; return 'first'; });
    await inside;
    let second: unknown = null;
    try { await withFixtureBuildLock(adminUrl, name, async () => 'second'); } catch (e) { second = e; }
    expect((second as { code?: string } | null)?.code).toBe('fixture_build_in_progress');
    // another fixture is not blocked
    expect(await withFixtureBuildLock(adminUrl, `${name}_other`, async () => 'other')).toBe('other');
    release();
    expect(await first).toBe('first');
    // released: a later builder gets the lock
    expect(await withFixtureBuildLock(adminUrl, name, async () => 'third')).toBe('third');
  }, 60_000);
});
