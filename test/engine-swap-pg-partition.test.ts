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
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { renderCliError } from '../src/core/agent-output.ts';
import { eligibleRunGate } from '../src/commands/engine-swap-world/eligibility.ts';
import { runEngineSwap, type EngineSwapCliDeps } from '../src/commands/engine-swap.ts';
import { installFenceTriggers } from '../src/core/engine-sql/graduation-fence.ts';
import { noSeedGaps, readinessReadyFor } from './helpers/swap-ready-status.ts';
import { withEnv } from './helpers/with-env.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { fencePrimary, primaryFenced } from '../src/core/engine-swap/fence.ts';
import type { ManagedRunGate } from '../src/core/engine-swap/plan.ts';
import { compareRelationDigests, primaryRelationDigest, SwapVerifyError, type Rpc } from '../src/core/engine-swap/verify.ts';
import { graduationFenceStatus, withGraduationRun } from '../src/core/persistence/graduation-schema.ts';
import { openReadSource, type ReadSource } from '../src/shadow/read-pool.ts';
import type { SeedPlan } from '../src/core/rust-engine/store.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const URL_ = process.env.DATABASE_URL;
const d = URL_ ? describe : describe.skip;
const RUN = '00000000-0000-4000-8000-000000000a02';
const RUN_FOREIGN = '00000000-0000-4000-8000-000000000a03';
const RUN_RACE = '00000000-0000-4000-8000-000000000a04';
const CONFIG = { engine: 'postgres' } as unknown as GBrainConfig;
const READY_AT = new Date('2026-12-01T00:00:00Z');
const PLAN = { relations: [{ relation: 'part_parent', key: ['id'] }], carried: [], not_copied: [], gap_columns: [] } as unknown as SeedPlan;

/** Runs `gbrain engine swap` against `engine` with a ready shadow status; `error` is the rendered refusal, if any. */
function swapRunner(engine: () => BrainEngine, home: () => string) {
  return async (args: string[]) => {
    let stdout = '';
    let error = '';
    await withEnv({ GBRAIN_HOME: home(), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => runEngineSwap(args, {
      openEngine: async () => Object.assign(Object.create(engine()), { disconnect: async () => undefined }) as BrainEngine,
      env: { HOME: home() }, home: home(), dataDir: home(), resolveBrain: () => 'host', cliBrain: null, now: READY_AT,
      readShadowStatus: async () => readinessReadyFor(), readGapEvidence: noSeedGaps,
      out: t => { stdout += t; }, err: () => undefined,
      writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? r.stderr ?? ''; return r.exitCode; },
      run: { brainInUse: () => false, addonCheck: async () => null },
      rustServes: new Set(['access_control']) as never,
    } as Partial<EngineSwapCliDeps> as EngineSwapCliDeps));
    return { stdout, error };
  };
}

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

/**
 * Authoring gate (docs/TESTING.md) for the cross-schema leaf: (1) protects a Postgres brain whose partitioned gbrain table has
 * a leaf in another schema: the fence and its status cover the current schema only, yet the parent's reads (and the final
 * digest) include that leaf, so a direct write to it would land behind the fence. The plan lists `unsupported_partition_layout`,
 * a run refuses it before anything is fenced, the fence install fails closed and the fence status reports the leaf unfenced.
 * (2) Fails when the plan shows no such blocker, a run starts a fence, the install passes the leaf silently, or the status
 * counts only the current schema; also when a same-schema partitioned table is refused. (3) The tests above cover
 * same-schema leaves only. (4) Real Postgres (DATABASE_URL-gated); no stubs but the shadow status and the addon check.
 */
d('a swap of a Postgres brain whose partitioned table has a leaf in another schema', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(URL_!));
    home = mkdtempSync(join(tmpdir(), 'gbrain-swap-foreign-leaf-'));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'brain.pglite') }));
    await engine.executeRaw(`CREATE TABLE fl_parent (id int NOT NULL, body text) PARTITION BY RANGE (id)`);
    await engine.executeRaw(`CREATE TABLE fl_leaf_here PARTITION OF fl_parent FOR VALUES FROM (0) TO (10)`);
  }, 120_000);
  afterAll(async () => { rmSync(home, { recursive: true, force: true }); await close(); });

  const swap = swapRunner(() => engine, () => home);
  const plan = async () => JSON.parse((await swap(['--to', 'rust', '--plan', '--json'])).stdout);

  test('a partitioned table whose leaves are all in the current schema stays eligible', async () => {
    const p = await plan();
    expect(p.blockers).toEqual([]);
    expect((await graduationFenceStatus(engine)).unfenced).toEqual(expect.arrayContaining(['fl_parent', 'fl_leaf_here']));
    await installFenceTriggers(engine);
    expect(await graduationFenceStatus(engine)).toMatchObject({ unfenced: [] });
    await engine.executeRaw(`DO $drop$ DECLARE r record; BEGIN FOR r IN SELECT c.oid, c.relname FROM pg_class c JOIN pg_trigger t ON t.tgrelid = c.oid
      WHERE t.tgname = 'gbrain_graduation_fence' LOOP EXECUTE format('DROP TRIGGER gbrain_graduation_fence ON %I', r.relname); END LOOP; END $drop$`);
  }, 60_000);

  test('a leaf attached after the gate passes and before the fence installs gets the typed refusal, not a plain Error', async () => {
    // The race: the run's gate saw no blocker, then a leaf the fence cannot cover was attached before the install.
    const attachAfterGate: ManagedRunGate = async (_engine, phase) => {
      if (phase !== 'before_drain') return;
      await engine.executeRaw(`CREATE SCHEMA fl_race`);
      await engine.executeRaw(`CREATE TABLE fl_race.fl_leaf_race PARTITION OF fl_parent FOR VALUES FROM (20) TO (30)`);
    };
    try {
      const failure = await fencePrimary(engine, RUN_RACE, { hostId: '00000000-0000-4000-8000-0000000000b4', config: CONFIG, gate: attachAfterGate })
        .then(() => null, e => e as Error);
      expect(failure).toMatchObject({ code: 'engine_swap_refused', reason: 'unsupported_partition_layout' });
      expect((failure as Error).message).toContain('fl_race.fl_leaf_race');
      expect((await graduationFenceStatus(engine)).fenced).toBe(0);
      const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_graduation');
      expect(row!.n).toBe(0);
    } finally {
      await engine.executeRaw(`DROP SCHEMA IF EXISTS fl_race CASCADE`);
    }
  }, 60_000);

  describe('with fl_other.fl_leaf_away attached to fl_parent', () => {
    beforeAll(async () => {
      await engine.executeRaw(`CREATE SCHEMA fl_other`);
      await engine.executeRaw(`CREATE TABLE fl_other.fl_leaf_away PARTITION OF fl_parent FOR VALUES FROM (10) TO (20)`);
    }, 60_000);

    test('the plan lists the blocker, naming the leaf and no row data', async () => {
      const p = await plan();
      expect(p.blockers.map((b: { reason: string }) => b.reason)).toEqual(['unsupported_partition_layout']);
      expect(p.blockers[0].detail).toBe('1 partition leaf(s) that are foreign tables or in another schema (names only): fl_other.fl_leaf_away');
    }, 60_000);

    test('a run refuses before anything is fenced or recorded', async () => {
      const p = await plan();
      const run = await swap(['--to', 'rust', '--yes', '--expect', p.plan_hash, '--json']);
      expect(JSON.parse(run.error)).toMatchObject({ code: 'engine_swap_refused', reason: 'unsupported_partition_layout' });
      expect(existsSync(join(home, '.gbrain', 'engine-swap'))).toBe(false);
      const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_graduation');
      expect(row!.n).toBe(0);
      expect((await graduationFenceStatus(engine)).fenced).toBe(0);
    }, 60_000);

    test('the fence transaction refuses the same layout before it drains or installs anything', async () => {
      const gate = eligibleRunGate(async () => undefined, () => ({ remoteMcpConfigured: false, rustServes: new Set(['access_control']) as never }));
      await expect(fencePrimary(engine, RUN_FOREIGN, { hostId: '00000000-0000-4000-8000-0000000000b3', config: CONFIG, gate }))
        .rejects.toMatchObject({ reason: 'unsupported_partition_layout' });
      expect((await graduationFenceStatus(engine)).fenced).toBe(0);
    }, 60_000);

    test('the fence install fails closed instead of skipping the leaf', async () => {
      await expect(installFenceTriggers(engine)).rejects.toThrow(/fl_other\.fl_leaf_away/);
      expect((await graduationFenceStatus(engine)).fenced).toBe(0);
    }, 60_000);

    test('the fence status reports the leaf as unfenced', async () => {
      expect((await graduationFenceStatus(engine)).unfenced).toContain('fl_other.fl_leaf_away');
    }, 60_000);
  });

  test('moving the leaf into the current schema lifts the blocker', async () => {
    await engine.executeRaw(`ALTER TABLE fl_other.fl_leaf_away SET SCHEMA public`);
    expect((await plan()).blockers).toEqual([]);
    await installFenceTriggers(engine);
    expect((await graduationFenceStatus(engine)).unfenced).toEqual([]);
  }, 60_000);
});

/**
 * Authoring gate (docs/TESTING.md) for the foreign-table leaf: (1) protects a Postgres brain whose partitioned gbrain table has a
 * FOREIGN TABLE as a partition leaf, in the current schema or another, at any level of sub-partitioning. The fence puts triggers
 * on ordinary and partitioned tables only, yet the parent reads the foreign leaf, so a write to the remote table would bypass the
 * fence. The plan lists `unsupported_partition_layout`, a run refuses before anything is fenced, the fence install fails closed
 * and the fence status reports the leaf unfenced. (2) Fails when a foreign leaf is silently skipped, in any schema or under a
 * sub-partitioned table, or when a table in the current schema without a foreign leaf is refused. (3) The tests above cover
 * ordinary leaves only. (4) Real Postgres (DATABASE_URL-gated); the foreign data wrapper has no handler, so nothing leaves the
 * database; no stubs but the shadow status and the addon check.
 */
d('a swap of a Postgres brain whose partitioned table has a foreign table leaf', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  const swap = swapRunner(() => engine, () => home);
  const plan = async () => JSON.parse((await swap(['--to', 'rust', '--plan', '--json'])).stdout);
  beforeAll(async () => {
    ({ engine, close } = await isolatedPersistencePostgres(URL_!));
    home = mkdtempSync(join(tmpdir(), 'gbrain-swap-foreign-table-'));
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'brain.pglite') }));
    await engine.executeRaw(`CREATE SCHEMA fx_other`);
    await engine.executeRaw(`CREATE FOREIGN DATA WRAPPER fx_wrapper`);
    await engine.executeRaw(`CREATE SERVER fx_server FOREIGN DATA WRAPPER fx_wrapper`);
  }, 120_000);
  afterAll(async () => { rmSync(home, { recursive: true, force: true }); await close(); });

  const PARENT = `CREATE TABLE fx_parent (id int NOT NULL, body text) PARTITION BY RANGE (id)`;
  const cases: Array<{ name: string; ddl: string[]; leaves: string[] }> = [
    { name: 'a foreign leaf in the current schema', leaves: ['public.fx_leaf'], ddl: [PARENT,
      `CREATE FOREIGN TABLE fx_leaf PARTITION OF fx_parent FOR VALUES FROM (0) TO (10) SERVER fx_server`] },
    { name: 'a foreign leaf in another schema', leaves: ['fx_other.fx_leaf'], ddl: [PARENT,
      `CREATE FOREIGN TABLE fx_other.fx_leaf PARTITION OF fx_parent FOR VALUES FROM (0) TO (10) SERVER fx_server`] },
    { name: 'a foreign leaf under a sub-partitioned table of the current schema', leaves: ['public.fx_leaf'], ddl: [PARENT,
      `CREATE TABLE fx_mid PARTITION OF fx_parent FOR VALUES FROM (0) TO (100) PARTITION BY RANGE (id)`,
      `CREATE FOREIGN TABLE fx_leaf PARTITION OF fx_mid FOR VALUES FROM (0) TO (10) SERVER fx_server`] },
    { name: 'an ordinary leaf in another schema under a sub-partitioned table of the current schema', leaves: ['fx_other.fx_leaf'], ddl: [PARENT,
      `CREATE TABLE fx_mid PARTITION OF fx_parent FOR VALUES FROM (0) TO (100) PARTITION BY RANGE (id)`,
      `CREATE TABLE fx_other.fx_leaf PARTITION OF fx_mid FOR VALUES FROM (0) TO (10)`] },
    { name: 'a foreign leaf under a sub-partitioned table in another schema', leaves: ['fx_other.fx_mid', 'public.fx_leaf'], ddl: [PARENT,
      `CREATE TABLE fx_other.fx_mid PARTITION OF fx_parent FOR VALUES FROM (0) TO (100) PARTITION BY RANGE (id)`,
      `CREATE FOREIGN TABLE fx_leaf PARTITION OF fx_other.fx_mid FOR VALUES FROM (0) TO (10) SERVER fx_server`] },
  ];
  for (const c of cases) {
    test(`${c.name}: the plan lists the blocker, a run refuses, the fence install fails closed and the status reports it unfenced`, async () => {
      for (const sql of c.ddl) await engine.executeRaw(sql);
      try {
        const p = await plan();
        expect(p.blockers.map((b: { reason: string }) => b.reason)).toEqual(['unsupported_partition_layout']);
        expect(p.blockers[0].detail).toBe(`${c.leaves.length} partition leaf(s) that are foreign tables or in another schema (names only): ${c.leaves.join(', ')}`);
        const run = await swap(['--to', 'rust', '--yes', '--expect', p.plan_hash, '--json']);
        expect(JSON.parse(run.error)).toMatchObject({ code: 'engine_swap_refused', reason: 'unsupported_partition_layout' });
        expect(existsSync(join(home, '.gbrain', 'engine-swap'))).toBe(false);
        const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_graduation');
        expect(row!.n).toBe(0);
        const failure = await installFenceTriggers(engine).catch(e => e as Error);
        expect(failure).toBeInstanceOf(Error);
        for (const leaf of c.leaves) expect((failure as Error).message).toContain(leaf);
        const status = await graduationFenceStatus(engine);
        expect(status.fenced).toBe(0);
        expect(status.unfenced).toEqual(expect.arrayContaining(c.leaves));
      } finally { await engine.executeRaw(`DROP TABLE IF EXISTS fx_parent CASCADE`); }
    }, 60_000);
  }

  test('detaching the foreign leaf lifts the blocker and the fence installs', async () => {
    for (const sql of cases[0]!.ddl) await engine.executeRaw(sql);
    try {
      expect((await plan()).blockers).toHaveLength(1);
      await engine.executeRaw(`ALTER TABLE fx_parent DETACH PARTITION fx_leaf`);
      expect((await plan()).blockers).toEqual([]);
      await installFenceTriggers(engine);
      expect((await graduationFenceStatus(engine)).unfenced).toEqual([]);
    } finally { await engine.executeRaw(`DROP TABLE IF EXISTS fx_parent CASCADE`); await engine.executeRaw(`DROP FOREIGN TABLE IF EXISTS fx_leaf`); }
  }, 60_000);
});
