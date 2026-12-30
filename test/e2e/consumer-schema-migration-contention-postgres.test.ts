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

type TickSeam = { fullTickRequested: boolean; nextDelayMs: number | undefined; status(): { last_error?: { code: string } };
  waitingOnSchemaMigration(error: unknown): Promise<boolean> };
const LATE_TABLE = 'persistence_topology_changes';
const EARLY_TABLE = 'persistence_requests';

function consumer(errors: unknown[] | null, phaseMs: number, timing: { pollMs: number; idleMaxMs?: number } = { pollMs: 1_000_000 }) {
  return new PersistenceConsumer(engine, { engine: 'postgres' }, async () => { throw new Error('no preparation in this test'); },
    { hostId: randomUUID(), ...timing, phaseMs, ...(errors ? { onError: (error: unknown) => errors.push(error) } : {}) });
}

/** A session that holds `tables` exclusively, as a schema replay does mid-run; `migrating` takes the schema migration lock first. */
async function holder(migrating: boolean, tables: string[] = [LATE_TABLE]) {
  const session = await admin!.reserve();
  await session.unsafe('BEGIN');
  if (migrating) {
    await session.unsafe(`SET LOCAL application_name = '${SCHEMA_MIGRATION_LOCK_APPLICATION_NAME}'`);
    await session.unsafe(`SELECT pg_advisory_xact_lock(${INIT_SCHEMA_LOCK_KEY})`);
  }
  for (const table of tables) await session.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
  const [{ pid }] = await session.unsafe('SELECT pg_backend_pid() AS pid');
  return {
    pid: Number(pid),
    /**
     * Waits until the backend that holds `EARLY_TABLE` is parked on `LATE_TABLE`, then asks for the former. Another
     * statement of the consumer can wait on `LATE_TABLE` holding nothing; asking then would close no cycle.
     */
    async closeTheCycle(): Promise<string> {
      await waitFor(async () => (await admin!.unsafe(`SELECT 1 FROM pg_locks w JOIN pg_locks h ON h.pid = w.pid AND h.granted AND h.relation = $3::regclass
        WHERE NOT w.granted AND w.locktype = 'relation' AND w.relation = $1::regclass AND w.pid <> $2`, [LATE_TABLE, pid, EARLY_TABLE])).length > 0,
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

  test('a probe on a warm connection, after several ticks, as the deadlock victim of a schema migration: still no error', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const errors: unknown[] = [];
    const c = consumer(errors, 15_000);
    const seam = c as unknown as TickSeam;
    for (let i = 0; i < 3; i++) await c.tick();
    errors.length = 0;
    const migration = await holder(true);
    try {
      const tick = c.tick();
      expect(await migration.closeTheCycle()).toBe('locked');
      await tick;
    } finally { await migration.end(); }
    expect(errors).toEqual([]);
    expect(seam.fullTickRequested).toBe(false);
    await c.stop();
  }), 90_000);

  test('an idle probe that waits behind a schema migration backs off, doubling per tick', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const errors: unknown[] = [];
    const c = consumer(errors, 1_500, { pollMs: 100, idleMaxMs: 10_000 });
    const seam = c as unknown as TickSeam;
    await c.tick();
    errors.length = 0;
    const migration = await holder(true);
    const delays: Array<number | undefined> = [];
    try { for (let i = 0; i < 2; i++) { await c.tick(); delays.push(seam.nextDelayMs); } } finally { await migration.end(); }
    expect(errors).toEqual([]);
    expect(seam.fullTickRequested).toBe(false);
    expect(delays).toEqual([200, 400]);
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
    // The deadlock report's detail reaches the consumer through the engine: attribution reads the pids it names.
    expect(String((errors[0] as { detail?: unknown }).detail)).toMatch(new RegExp(`process ${other.pid}\\b`, 'i'));
    expect(seam.fullTickRequested).toBe(true);
    expect(seam.status().last_error?.code).toBe('40P01');
    await c.stop();
  }), 90_000);

  test('a deadlock during a migration counts as waiting on it only when it names a backend holding DDL locks', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const c = consumer([], 15_000);
    const seam = c as unknown as TickSeam;
    const deadlock = (detail: string) => Object.assign(new Error('deadlock detected'), { code: '40P01', detail });
    // The migration holds its lock and a DDL lock on a table the consumer never reads.
    const migration = await holder(true, ['oauth_clients']);
    try {
      expect(await seam.waitingOnSchemaMigration(deadlock(`Process 2147483000 waits for ShareLock on transaction 9; blocked by process 2147483001.`))).toBe(false);
      expect(await seam.waitingOnSchemaMigration(deadlock(`Process 2147483000 waits for AccessShareLock on relation 1 of database 1; blocked by process ${migration.pid}.`))).toBe(true);
    } finally { await migration.end(); }
    // Holding only the migration lock, with no DDL lock anywhere, a deadline is not attributed to it.
    const lockOnly = await holder(true, []);
    try {
      expect(await seam.waitingOnSchemaMigration(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(false);
    } finally { await lockOnly.end(); }
    await c.stop();
  }), 90_000);

  test('a full pass that fails behind a schema migration backs off, doubling per failed tick, and records no error', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const errors: unknown[] = [];
    const c = consumer(errors, 1_500, { pollMs: 100, idleMaxMs: 10_000 });
    const seam = c as unknown as TickSeam;
    await c.tick();
    errors.length = 0;
    const tables = (await admin!.unsafe("SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'persistence\\_%'")).map(row => String(row.tablename));
    const migration = await holder(true, tables);
    const delays: Array<number | undefined> = [];
    try {
      for (let i = 0; i < 2; i++) { seam.fullTickRequested = true; await c.tick(); delays.push(seam.nextDelayMs); }
    } finally { await migration.end(); }
    expect(errors).toEqual([]);
    expect(delays).toEqual([200, 400]);
    await c.tick();
    expect(errors).toEqual([]);
    await c.stop();
  }), 90_000);

  test('with stderr logging, the schema_migration line is written even when the throttle drops the first one', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const c = consumer(null, 1_500);
    await c.tick();
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write;
    const migration = await holder(true);
    try { await c.tick(); await c.tick(); }
    finally { process.stderr.write = write; await migration.end(); }
    expect(lines.filter(line => line.includes('reason=schema_migration'))).toHaveLength(1);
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
