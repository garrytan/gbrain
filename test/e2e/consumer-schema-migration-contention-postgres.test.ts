/**
 * GST-4230: a persistence consumer's statements against a running schema migration. The first process of a new
 * version replays the schema and runs its migrations under the schema migration lock (advisory key 42, held in a
 * transaction named `gbrain-schema-migration-lock`), taking strong table locks in schema order. The consumer's idle
 * probe reads those tables in its own order, so it waits on them (its phase deadline runs out) or Postgres picks it as
 * the deadlock victim (40P01). Before the fix both were reported as consumer errors and forced a full fan-out, whose
 * own statements (`expired_claims`) queued behind the same locks. Now a lock-wait failure while another session holds
 * the schema migration lock is no error: nothing is recorded, no fan-out is forced and the ticks back off. The same
 * deadlock against a session that is not migrating is still reported.
 *
 * Deterministic: the migrating session locks a table the probe reads late, waits until the probe is parked on it while
 * holding its earlier tables, then locks one of those; the probe has waited longest, so its deadlock check runs first.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { PersistenceConsumer } from '../../src/core/persistence/consumer.ts';
import { INIT_SCHEMA_LOCK_KEY, SCHEMA_MIGRATION_LOCK_APPLICATION_NAME } from '../../src/core/postgres-engine/init-schema-lock.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';
import { withEnv } from '../helpers/with-env.ts';
import { waitFor } from '../helpers/wait-for.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-schema-contention-'));
let engine: PostgresEngine;
let databaseUrl = '';
let close: (() => Promise<void>) | undefined;
let admin: ReturnType<typeof postgres> | undefined;

type TickSeam = { fullTickRequested: boolean; status(): { last_error?: { code: string } } };
const LATE_TABLE = 'persistence_topology_changes';
const EARLY_TABLE = 'persistence_requests';

function consumer(errors: unknown[], phaseMs: number) {
  return new PersistenceConsumer(engine, { engine: 'postgres' }, async () => { throw new Error('no preparation in this test'); },
    { hostId: randomUUID(), pollMs: 1_000_000, phaseMs, onError: error => errors.push(error) });
}

/** A session that holds `LATE_TABLE` exclusively, as a schema replay does mid-run; `migrating` takes the schema migration lock first. */
async function holder(migrating: boolean) {
  const session = await admin!.reserve();
  await session.unsafe('BEGIN');
  if (migrating) {
    await session.unsafe(`SET LOCAL application_name = '${SCHEMA_MIGRATION_LOCK_APPLICATION_NAME}'`);
    await session.unsafe(`SELECT pg_advisory_xact_lock(${INIT_SCHEMA_LOCK_KEY})`);
  }
  await session.unsafe(`LOCK TABLE ${LATE_TABLE} IN ACCESS EXCLUSIVE MODE`);
  const [{ pid }] = await session.unsafe('SELECT pg_backend_pid() AS pid');
  return {
    /** Waits until another backend is parked on a lock this session holds, then asks for `EARLY_TABLE`, which that backend holds. */
    async closeTheCycle(): Promise<string> {
      await waitFor(async () => (await admin!.unsafe('SELECT 1 FROM pg_locks WHERE NOT granted AND locktype = \'relation\' AND relation = $1::regclass AND pid <> $2', [LATE_TABLE, pid])).length > 0,
        { timeoutMs: 10_000, intervalMs: 20, label: 'the probe waits on the locked table' });
      try { await session.unsafe(`LOCK TABLE ${EARLY_TABLE} IN ACCESS EXCLUSIVE MODE`); return 'locked'; }
      catch (error) { return String((error as { code?: unknown }).code); }
    },
    async end() { await session.unsafe('ROLLBACK').catch(() => {}); session.release(); },
  };
}

describe.skipIf(!hasDatabase())('consumer statements against a running schema migration (GST-4230, Postgres)', () => {
  beforeAll(async () => {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4);
    engine = pg.engine; close = pg.close; databaseUrl = pg.databaseUrl;
    admin = postgres(databaseUrl, { max: 3, prepare: false, onnotice: () => {} });
  }, 180_000);
  afterAll(async () => { await admin?.end(); await close?.(); rmSync(home, { recursive: true, force: true }); });

  test('the idle probe as the deadlock victim of a schema migration: no error, no forced fan-out, and the next tick runs clean', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const errors: unknown[] = [];
    const c = consumer(errors, 15_000);
    const seam = c as unknown as TickSeam;
    await c.tick();
    expect(seam.fullTickRequested).toBe(false);
    errors.length = 0;
    const migration = await holder(true);
    try {
      const tick = c.tick();
      expect(await migration.closeTheCycle()).toBe('locked');
      await tick;
    } finally { await migration.end(); }
    expect(errors).toEqual([]);
    expect(seam.fullTickRequested).toBe(false);
    expect(seam.status().last_error).toBeUndefined();
    await c.tick();
    expect(errors).toEqual([]);
    await c.stop();
  }), 90_000);

  test('the idle probe past its deadline behind a schema migration: no error and no forced fan-out', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const errors: unknown[] = [];
    const c = consumer(errors, 1_500);
    const seam = c as unknown as TickSeam;
    await c.tick();
    errors.length = 0;
    const migration = await holder(true);
    try { await c.tick(); } finally { await migration.end(); }
    expect(errors).toEqual([]);
    expect(seam.fullTickRequested).toBe(false);
    expect(seam.status().last_error).toBeUndefined();
    await c.stop();
  }), 90_000);

  test('the same deadlock against a session that is not migrating is still reported and still forces the full fan-out', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const errors: unknown[] = [];
    const c = consumer(errors, 15_000);
    const seam = c as unknown as TickSeam;
    await c.tick();
    errors.length = 0;
    const other = await holder(false);
    try {
      const tick = c.tick();
      expect(await other.closeTheCycle()).toBe('locked');
      await tick;
    } finally { await other.end(); }
    expect(errors.map(error => (error as { code?: unknown }).code)).toEqual(['40P01']);
    expect(seam.fullTickRequested).toBe(true);
    expect(seam.status().last_error?.code).toBe('40P01');
    await c.stop();
  }), 90_000);

  test('an idle session that still holds a leaked schema lock is no migration: the deadlock is still reported', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const errors: unknown[] = [];
    const c = consumer(errors, 15_000);
    await c.tick();
    errors.length = 0;
    const leaked = await admin!.reserve();
    await leaked.unsafe(`SELECT pg_advisory_lock(${INIT_SCHEMA_LOCK_KEY})`);
    const other = await holder(false);
    try {
      const tick = c.tick();
      expect(await other.closeTheCycle()).toBe('locked');
      await tick;
    } finally {
      await other.end();
      await leaked.unsafe(`SELECT pg_advisory_unlock(${INIT_SCHEMA_LOCK_KEY})`); leaked.release();
    }
    expect(errors.map(error => (error as { code?: unknown }).code)).toEqual(['40P01']);
    await c.stop();
  }), 90_000);
});
