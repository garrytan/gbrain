/**
 * A swap run on a Postgres primary that holds a partitioned table: the write fence covers the writable leaves and the final
 * digests cover the logical parent (docs/guides/engine-swap.md#run).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a Postgres brain whose schema carries a partitioned table (a table the
 * user partitioned, such as a planned relation): once the run fences the primary, no session can write to the parent
 * or to any leaf directly, and the final verification digests the parent's rows (its leaves' rows together) so a
 * destination that differs refuses `digest_mismatch`. (2) Fails when a direct write to a leaf lands behind the fence (a
 * statement trigger on the parent does not fire for it), when the fence status counts only the parent, when the
 * parent is skipped because it is not an ordinary table, or when a destination with a different row count or digest
 * passes. (3) test/engine-swap-pg-fence.test.ts covers ordinary tables only. (4) Real Postgres (DATABASE_URL-gated);
 * only the Rust store's digest RPC is a stub, answering with the digest a faithful or a damaged store would return.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { fencePrimary, primaryFenced } from '../src/core/engine-swap/fence.ts';
import { compareRelationDigests, primaryRelationDigest, SwapVerifyError, type Rpc } from '../src/core/engine-swap/verify.ts';
import { graduationFenceStatus, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { openReadSource, type ReadSource } from '../src/shadow/read-pool.ts';
import type { SeedPlan } from '../src/core/rust-engine/store.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const URL_ = process.env.DATABASE_URL;
const d = URL_ ? describe : describe.skip;
const RUN = '00000000-0000-4000-8000-000000000a02';
const CONFIG = { engine: 'postgres' } as unknown as GBrainConfig;
const PLAN = { relations: [{ relation: 'part_parent', key: ['id'] }], carried: [], not_copied: [], gap_columns: [] } as unknown as SeedPlan;

d('a swap run on a Postgres primary with a partitioned table', () => {
  let engine: BrainEngine;
  let url: string;
  let close: () => Promise<void>;
  let reads: ReadSource;
  beforeAll(async () => {
    ({ engine, databaseUrl: url, close } = await isolatedPersistencePostgres(URL_!));
    reads = openReadSource(engine);
    await engine.executeRaw(`CREATE TABLE part_parent (id int NOT NULL, body text) PARTITION BY RANGE (id)`);
    await engine.executeRaw(`CREATE TABLE part_leaf_a PARTITION OF part_parent FOR VALUES FROM (0) TO (10)`);
    await engine.executeRaw(`CREATE TABLE part_leaf_b PARTITION OF part_parent FOR VALUES FROM (10) TO (20)`);
    await engine.executeRaw(`INSERT INTO part_parent (id, body) VALUES (1, 'a1'), (2, 'a2'), (11, 'b1')`);
  }, 120_000);
  afterAll(async () => { await reads?.close(); await close(); });

  test('the fence covers the parent and every leaf: no session writes to a leaf behind it', async () => {
    const fenced = await fencePrimary(engine, RUN, { hostId: '00000000-0000-4000-8000-0000000000b2', config: CONFIG });
    const [all] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind IN ('r','p')`);
    expect(fenced.tables).toBe(all!.n);
    expect(await primaryFenced(engine, RUN)).toBe(true);
    const status = await graduationFenceStatus(engine);
    expect(status.unfenced).toEqual([]);
    const other = postgres(url, { max: 1 });
    try {
      await expect(other`INSERT INTO part_parent (id, body) VALUES (3, 'parent write')`).rejects.toThrow(/graduation_in_progress/);
      await expect(other`INSERT INTO part_leaf_a (id, body) VALUES (4, 'leaf write')`).rejects.toThrow(/graduation_in_progress/);
      await expect(other`UPDATE part_leaf_b SET body = 'changed' WHERE id = 11`).rejects.toThrow(/graduation_in_progress/);
      await expect(other`DELETE FROM part_leaf_a WHERE id = 1`).rejects.toThrow(/graduation_in_progress/);
      await expect(other`TRUNCATE part_leaf_b`).rejects.toThrow(/graduation_in_progress/);
    } finally { await other.end(); }
    const rows = await engine.executeRaw<{ id: number; body: string }>(`SELECT id, body FROM part_parent ORDER BY id`);
    expect(rows).toEqual([{ id: 1, body: 'a1' }, { id: 2, body: 'a2' }, { id: 11, body: 'b1' }]);
    // The run itself still writes through the fence, to a leaf as to the parent.
    await withGraduationRun(engine, RUN, async tx => { await tx.executeRaw(`INSERT INTO part_leaf_a (id, body) VALUES (5, 'run write')`); });
    const [n] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM part_parent`);
    expect(n!.n).toBe(4);
  }, 60_000);

  test('the final digest compares the partitioned parent and refuses a destination that differs', async () => {
    const ours = await primaryRelationDigest(reads, 'part_parent', ['id']);
    const [count] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM part_parent`);
    expect(ours.rows).toBe(count!.n);
    const faithful: Rpc = async <T>() => ({ rows: ours.rows, digest: ours.digest }) as T;
    const digests = await compareRelationDigests({ reads, rpc: faithful }, PLAN);
    expect(digests).toEqual([{ relation: 'part_parent', rows: ours.rows, primary: ours.digest, rust: ours.digest }]);
    // A destination missing one leaf row, and one holding the right count with a changed value.
    const missing: Rpc = async <T>() => ({ rows: ours.rows - 1, digest: ours.digest }) as T;
    await expect(compareRelationDigests({ reads, rpc: missing }, PLAN)).rejects.toMatchObject({ reason: 'digest_mismatch' });
    const changed: Rpc = async <T>() => ({ rows: ours.rows, digest: '0'.repeat(64) }) as T;
    const error = await compareRelationDigests({ reads, rpc: changed }, PLAN).catch(e => e);
    expect(error).toBeInstanceOf(SwapVerifyError);
    expect((error as SwapVerifyError).message).toBe(`part_parent: ${ours.rows} row(s) on the primary, ${ours.rows} in the Rust store, and the digests differ`);
  }, 60_000);

  test('a planned relation the primary lacks is still skipped', async () => {
    const rpc: Rpc = async () => { throw new Error('no digest should be asked for'); };
    const plan = { ...PLAN, relations: [{ relation: 'not_on_this_primary', key: ['id'] }] } as unknown as SeedPlan;
    expect(await compareRelationDigests({ reads, rpc }, plan)).toEqual([]);
  }, 60_000);
});
