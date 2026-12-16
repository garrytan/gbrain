/**
 * `gbrain reindex --vectors` on Postgres (#11911). A vector index rebuild runs for minutes to hours, and it ran on
 * the pool under its statement_timeout (5 min by default, GBRAIN_STATEMENT_TIMEOUT), which cancelled it and left the
 * invalid `_ccnew` copy that REINDEX CONCURRENTLY builds. The next run listed that copy among the HNSW indexes and
 * rebuilt it too, into a second live index on content_chunks.embedding that every later chunk write updates.
 *
 * A transaction holding ROW EXCLUSIVE on content_chunks makes REINDEX CONCURRENTLY wait (it waits for every
 * transaction that could still write the table) longer than the engine's 500 ms statement_timeout, which stands in
 * for a rebuild that outlasts the default.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { runReindexVectors } from '../../src/commands/reindex-vectors.ts';
import { hasDatabase } from './helpers.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const adminUrl = process.env.GBRAIN_PGBOUNCER_DIRECT_URL ?? process.env.DATABASE_URL ?? '';
const dbName = `gbrain_test_reindex_interrupt_${randomUUID().replaceAll('-', '')}`;
let admin: ReturnType<typeof postgres> | undefined;
let holder: ReturnType<typeof postgres> | undefined;
let engine: PostgresEngine | undefined;

/** Hold ROW EXCLUSIVE on content_chunks for `ms` in an open transaction, as a writer mid-transaction does. */
const holdChunks = (ms: number) => holder!.begin(async tx => {
  await tx.unsafe('LOCK TABLE content_chunks IN ROW EXCLUSIVE MODE');
  await new Promise(resolve => setTimeout(resolve, ms));
});

/** Every HNSW index on content_chunks.embedding, by name, with its validity. */
const embeddingIndexes = () => engine!.executeRaw<{ name: string; valid: boolean }>(
  `SELECT c.relname AS name, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE i.indrelid = 'content_chunks'::regclass AND pg_get_indexdef(i.indexrelid) ~ 'USING hnsw \\(embedding ' ORDER BY 1`);

(hasDatabase() ? describe : describe.skip)('reindex --vectors on Postgres outlives the statement timeout (#11911)', () => {
  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(adminUrl);
    admin = postgres(adminUrl, { max: 1, prepare: false, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    const url = new URL(adminUrl);
    url.pathname = `/${dbName}`;
    const setup = new PostgresEngine();
    await setup.connect({ database_url: url.toString(), poolSize: 2 } as never);
    await setup.initSchema();
    await setup.disconnect();
    const saved = process.env.GBRAIN_STATEMENT_TIMEOUT;
    process.env.GBRAIN_STATEMENT_TIMEOUT = '500ms';
    try {
      engine = new PostgresEngine();
      await engine.connect({ database_url: url.toString(), poolSize: 4 } as never);
    } finally {
      if (saved === undefined) delete process.env.GBRAIN_STATEMENT_TIMEOUT;
      else process.env.GBRAIN_STATEMENT_TIMEOUT = saved;
    }
    holder = postgres(url.toString(), { max: 1, prepare: false, onnotice: () => {} });
  }, 180_000);

  afterAll(async () => {
    await holder?.end();
    await engine?.disconnect();
    await admin?.unsafe(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  }, 180_000);

  test('a rebuild that outlasts the session statement_timeout completes', async () => {
    const [{ timeout }] = await engine!.executeRaw<{ timeout: string }>(`SELECT current_setting('statement_timeout') AS timeout`);
    expect(timeout).toBe('500ms');
    const held = holdChunks(2_000);
    await new Promise(resolve => setTimeout(resolve, 200));
    const result = await runReindexVectors(engine!, ['--json']);
    await held;
    expect(result.rebuilt).toBe(result.indexes.length);
    expect(await embeddingIndexes()).toEqual([{ name: 'idx_chunks_embedding', valid: true }]);
  }, 60_000);

  test('the copy an interrupted REINDEX CONCURRENTLY leaves is dropped, not rebuilt into a second live index', async () => {
    const held = holdChunks(2_000);
    await new Promise(resolve => setTimeout(resolve, 200));
    await expect(engine!.executeRaw('REINDEX INDEX CONCURRENTLY idx_chunks_embedding')).rejects.toThrow(/statement timeout/);
    await held;
    expect(await embeddingIndexes()).toEqual([
      { name: 'idx_chunks_embedding', valid: true },
      { name: 'idx_chunks_embedding_ccnew', valid: false },
    ]);
    const result = await runReindexVectors(engine!, ['--json']);
    expect(result.dropped).toEqual(['idx_chunks_embedding_ccnew']);
    expect(result.indexes.map(i => i.index)).not.toContain('idx_chunks_embedding_ccnew');
    expect(await embeddingIndexes()).toEqual([{ name: 'idx_chunks_embedding', valid: true }]);
  }, 60_000);
});
