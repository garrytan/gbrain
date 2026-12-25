/**
 * isolatedPersistencePostgres copies a migrated template; the copy must be what a real initSchema leaves behind.
 *
 * Protects: every PostgreSQL test that uses the helper starts from a fresh brain, not from another test's brain.
 * Fails when: a copy differs from a freshly migrated database in any row other than its own ids and times, two copies
 * share an identity, or a copy keeps a time from when the template was built.
 * Seam: none.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { encodedPostgres, isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const databaseUrl = process.env.DATABASE_URL;

/** Every row of every table, in a stable order. */
async function rows(engine: PostgresEngine): Promise<Record<string, string[]>> {
  const tables = await engine.executeRaw<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
  const out: Record<string, string[]> = {};
  for (const { name } of tables) {
    out[name] = (await engine.executeRaw<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM "${name}" t ORDER BY 1`)).map(r => r.row);
  }
  return out;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const TIME = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}(:\d{2})?)/g;
const masked = (all: Record<string, string[]>) => Object.fromEntries(Object.entries(all).map(([table, list]) =>
  [table, list.map(row => row.replace(UUID, '<uuid>').replace(TIME, '<time>').replace(/"token_secret": "[0-9a-f]{64}"/, '"token_secret": "<secret>"')).sort()]));
const found = (all: Record<string, string[]>, pattern: RegExp) => Object.values(all).flat().flatMap(row => row.match(pattern) ?? []);

describe.skipIf(!databaseUrl)('a copied PostgreSQL test brain', () => {
  const close: Array<() => Promise<void>> = [];
  let started = 0;
  let fresh: Record<string, string[]>;
  let a: Record<string, string[]>;
  let b: Record<string, string[]>;

  beforeAll(async () => {
    const migrated = await encodedPostgres(databaseUrl!, 'UTF8');
    close.push(migrated.close);
    await migrated.engine.initSchema();
    fresh = await rows(migrated.engine);
    const warm = await isolatedPersistencePostgres(databaseUrl!);
    close.push(warm.close);
    started = Number((await warm.engine.executeRaw<{ t: string }>("SELECT extract(epoch FROM clock_timestamp()) * 1000 AS t"))[0]!.t);
    const [first, second] = await Promise.all([isolatedPersistencePostgres(databaseUrl!), isolatedPersistencePostgres(databaseUrl!)]);
    close.push(first.close, second.close);
    [a, b] = [await rows(first.engine), await rows(second.engine)];
  });
  afterAll(async () => { for (const end of close) await end(); });

  test('holds the same rows as a freshly migrated database', () => {
    expect(masked(a)).toEqual(masked(fresh));
  });

  test('has its own ids and secret, and shares none with another copy', () => {
    const ids = found(a, UUID);
    expect(ids.length).toBe(found(fresh, UUID).length);
    expect(ids.filter(id => found(b, UUID).includes(id))).toEqual([]);
    expect(a.shared_skill_state).not.toEqual(b.shared_skill_state);
  });

  test('carries no time from before it was made', () => {
    const times = found(a, TIME);
    expect(times.length).toBeGreaterThan(0);
    expect(times.filter(time => Date.parse(time) < started - 1)).toEqual([]);
  });
});
