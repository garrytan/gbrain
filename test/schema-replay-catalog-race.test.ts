/**
 * A schema replay that loses a catalog race to another replay runs again, as one that loses a deadlock does (#6143).
 *
 * Postgres keeps running a replay whose client died (Ctrl-C or SIGTERM during `gbrain init`, or during the first command
 * after an upgrade) until the statements end, then commits it. The client's schema migration lock (GBRA-467) is held on
 * another backend, which the server ends at once, so an immediate rerun takes the lock and replays beside the orphan:
 * its `CREATE EXTENSION IF NOT EXISTS` waits for the orphan's uncommitted `pg_extension` row and fails with a unique
 * violation in pg_catalog when the orphan commits. Nothing of the rerun's replay was applied (one implicit
 * transaction), and running it again finds the extension.
 *
 * The Postgres block plays the orphan with a transaction that created `pg_trgm` and has not committed yet. Listed in
 * test/postgres-unit-arms.txt.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { retrySchemaReplayOnDeadlock } from '../src/core/postgres-engine/schema-lock-timeout.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const raceError = () => Object.assign(new Error('duplicate key value violates unique constraint "pg_extension_name_index"'),
  { code: '23505', schema_name: 'pg_catalog', table_name: 'pg_extension', constraint_name: 'pg_extension_name_index' });

describe('schema replay retry', () => {
  test('a unique violation in pg_catalog (another replay committed the same object) runs the replay again', async () => {
    let calls = 0;
    expect(await retrySchemaReplayOnDeadlock(async () => { if (calls++ === 0) throw raceError(); return 'replayed'; })).toBe('replayed');
    expect(calls).toBe(2);
  });

  test('`tuple concurrently updated` runs the replay again', async () => {
    let calls = 0;
    const concurrent = Object.assign(new Error('tuple concurrently updated'), { code: 'XX000' });
    expect(await retrySchemaReplayOnDeadlock(async () => { if (calls++ === 0) throw concurrent; return 'replayed'; })).toBe('replayed');
    expect(calls).toBe(2);
  });

  test('a unique violation outside pg_catalog, or any other error, is not run again', async () => {
    for (const error of [
      Object.assign(new Error('duplicate key value violates unique constraint "sources_pkey"'), { code: '23505', schema_name: 'public', table_name: 'sources' }),
      Object.assign(new Error('syntax error'), { code: '42601' }),
    ]) {
      let calls = 0;
      await expect(retrySchemaReplayOnDeadlock(async () => { calls++; throw error; })).rejects.toBe(error);
      expect(calls).toBe(1);
    }
  });
});

const target = process.env.DATABASE_URL;
const describePg = target ? describe : describe.skip;

describePg('initSchema beside a replay a dead client left running (Postgres)', () => {
  let admin: ReturnType<typeof postgres> | undefined;
  let other: ReturnType<typeof postgres> | undefined;
  let engine: PostgresEngine | undefined;
  let database = '';
  const urlFor = () => { const u = new URL(target!); u.pathname = `/${database}`; return u.toString(); };

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(target!);
    admin = postgres(target!, { max: 1, prepare: false, onnotice: () => undefined });
    database = `gbrain_test_replay_race_${randomUUID().replaceAll('-', '')}`;
    await admin.unsafe(`CREATE DATABASE ${database}`);
  });

  afterAll(async () => {
    await engine?.disconnect().catch(() => undefined);
    await other?.end().catch(() => undefined);
    if (admin) {
      try { await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`); } finally { await admin.end(); }
    }
  });

  test('the replay waits for the other transaction\'s extension and completes once it commits', async () => {
    other = postgres(urlFor(), { max: 1, prepare: false, onnotice: () => undefined });
    const orphan = await other.reserve();
    await orphan.unsafe('BEGIN');
    await orphan.unsafe('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    engine = new PostgresEngine();
    await engine.connect({ database_url: urlFor(), poolSize: 2 });
    const init = engine.initSchema().then(() => 'ok', (error: unknown) => error);
    const deadline = Date.now() + 90_000;
    for (;;) {
      const [row] = await admin!.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND wait_event = 'transactionid'", [database]);
      if (row.n > 0) break;
      if (Date.now() > deadline) throw new Error('the replay never waited on the other transaction');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await orphan.unsafe('COMMIT');
    orphan.release();
    expect(await init).toBe('ok');
    const extensions = await other.unsafe<{ extname: string }[]>(
      "SELECT extname FROM pg_extension WHERE extname IN ('vector', 'pg_trgm', 'pgcrypto') ORDER BY extname");
    expect(extensions.map(e => e.extname)).toEqual(['pg_trgm', 'pgcrypto', 'vector']);
  }, 180_000);
});
