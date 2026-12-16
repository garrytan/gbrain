/**
 * #11912 on a real Postgres: the deferred HNSW build sizes its own reserved session. 20,000 1,024-dim vectors need a
 * graph of about 100 MB, past the 64 MB a default server gives a session; GBRAIN_HNSW_BUILD_MEMORY raises only the
 * build session to that, and the session reads its default again afterwards.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { buildDeferredAnnIndexes } from '../../src/core/embedding-ann-build.ts';
import { sizePostgresHnswBuild } from '../../src/core/vector-index.ts';
import { hasDatabase } from './helpers.ts';
import { withEnv } from '../helpers/with-env.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const adminUrl = process.env.GBRAIN_PGBOUNCER_DIRECT_URL ?? process.env.DATABASE_URL ?? '';
const dbName = `gbrain_test_hnsw_memory_${randomUUID().replaceAll('-', '')}`;
const BUDGET_ENV = 'GBRAIN_HNSW_BUILD_MEMORY';
let admin: ReturnType<typeof postgres> | undefined;
let engine: PostgresEngine | undefined;

(hasDatabase() ? describe : describe.skip)('Postgres HNSW build memory on a real server (#11912)', () => {
  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(adminUrl);
    admin = postgres(adminUrl, { max: 1, prepare: false, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl);
    url.pathname = `/${dbName}`;
    engine = new PostgresEngine();
    await engine.connect({ database_url: url.toString(), poolSize: 2 } as never);
    await engine.initSchema();
    await engine.executeRaw('CREATE TABLE ann_probe (embedding vector(1024))');
    await engine.executeRaw(`INSERT INTO ann_probe SELECT (SELECT array_agg((random() - 0.5)::real) FROM generate_series(1, 1024) d WHERE g > 0)::vector(1024) FROM generate_series(1, 20000) g`);
  }, 300_000);

  afterAll(async () => {
    await engine?.disconnect();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  }, 180_000);

  test('a budget raises the build session to the graph and the session reads its default again after', async () => {
    const seen = await withEnv({ [BUDGET_ENV]: '1GB' }, () => engine!.withReservedConnection(async conn => {
      const read = async () => (await conn.executeRaw<{ v: string }>(`SELECT current_setting('maintenance_work_mem') AS v`))[0]!.v;
      const before = await read();
      const restore = await sizePostgresHnswBuild(conn, 'ann_probe', 'embedding', () => {});
      const during = await read();
      await restore();
      return { before, during, after: await read() };
    }));
    expect(seen.during).toBe('100MB');
    expect(seen.after).toBe(seen.before);
  }, 60_000);

  test('without a budget the session is left alone and the build is told what it needs', async () => {
    const logs: string[] = [];
    const seen = await withEnv({ [BUDGET_ENV]: undefined }, () => engine!.withReservedConnection(async conn => {
      const [before] = await conn.executeRaw<{ v: string; mb: number }>(
        `SELECT current_setting('maintenance_work_mem') AS v, (pg_size_bytes(current_setting('maintenance_work_mem')) / 1048576)::int AS mb`);
      const restore = await sizePostgresHnswBuild(conn, 'ann_probe', 'embedding', line => logs.push(line));
      const [during] = await conn.executeRaw<{ v: string }>(`SELECT current_setting('maintenance_work_mem') AS v`);
      await restore();
      return { before: before!.v, mb: Number(before!.mb), during: during!.v };
    }));
    expect(seen.during).toBe(seen.before);
    expect(logs.some(l => l.includes('needs about 100 MB'))).toBe(seen.mb < 100);
  }, 60_000);

  test('the deferred build completes a valid index with the budget', async () => {
    let pending = [{ name: 'ann_probe_idx', def: 'CREATE INDEX ann_probe_idx ON ann_probe USING hnsw (embedding vector_cosine_ops)' }];
    const result = await withEnv({ [BUDGET_ENV]: '1GB' }, () => buildDeferredAnnIndexes(engine!, {
      targetDims: 1024,
      readPending: async () => pending,
      writePending: async next => { pending = next; },
      log: () => {},
    }));
    expect(result.built).toEqual(['ann_probe_idx']);
    expect(pending).toEqual([]);
  }, 300_000);
});
