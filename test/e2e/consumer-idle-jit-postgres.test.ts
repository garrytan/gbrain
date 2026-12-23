/**
 * #13704: with tens of thousands of waiting effects the consumer's idle check costs more than `jit_optimize_above_cost`.
 * Postgres then compiled it for 5 to 6 s and ran it in 8 ms, so every check hit its 5 s limit and a managed import slowed
 * to a fifth of its speed. The check runs with JIT off on each connection it can take (the reserved lane, the pool, the
 * direct route), and so does the pick of the next effect. `jit_above_cost = 0` makes every other statement compile.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReservedConnection } from '../../src/core/engine.ts';
import { unscopedExecutor } from '../../src/core/engine-sql/brands.ts';
import { selectClaimableEffect } from '../../src/core/engine-sql/persistence-effect-scans.ts';
import { PersistenceConsumer } from '../../src/core/persistence/consumer.ts';
import { readReservedJitOff } from '../../src/core/postgres-engine/jit-off-statement.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';
import { hasDatabase } from './helpers.ts';

const EXPLAIN = 'EXPLAIN (ANALYZE, FORMAT JSON) ';
type Plan = { 'QUERY PLAN': unknown };
type Seam = {
  hasWork(): Promise<boolean>;
  acquireIdleLane(): Promise<ReservedConnection | undefined>;
  probeQuery<T>(lane: ReservedConnection | undefined, sql: string, params: unknown[], signal?: AbortSignal): Promise<T[]>;
};
const compiled = (rows: Plan[]) => JSON.stringify(rows[0]!['QUERY PLAN']).includes('"JIT"');

describe.skipIf(!hasDatabase())('the idle check and the effect pick run without JIT (#13704)', () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-idle-jit-'));
  const hostId = randomUUID();
  let engine: PostgresEngine;
  let close: (() => Promise<void>) | undefined;
  const consumer = () => new PersistenceConsumer(engine, { engine: 'postgres' }, async () => { throw new Error('no preparation in this test'); }, { hostId });

  beforeAll(async () => {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4);
    close = pg.close;
    const [{ name }] = await pg.engine.executeRaw<{ name: string }>('SELECT current_database() AS name') as [{ name: string }];
    await pg.engine.executeRaw(`ALTER DATABASE "${name}" SET jit = on`);
    await pg.engine.executeRaw(`ALTER DATABASE "${name}" SET jit_above_cost = 0`);
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    engine = new PostgresEngine();
    await engine.connect({ engine: 'postgres', database_url: url.href, poolSize: 4 });
  }, 120_000);
  afterAll(async () => { await engine?.disconnect(); await close?.(); rmSync(home, { recursive: true, force: true }); });

  test('the idle check, on the lane, the pool and the direct route', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const c = consumer();
    const seam = c as unknown as Seam;
    try {
      const probe = seam.probeQuery.bind(c);
      let sent: { sql: string; params: unknown[] } | undefined;
      seam.probeQuery = (lane, sql, params, signal) => { sent = { sql, params }; return probe(lane, sql, params, signal); };
      expect(await seam.hasWork()).toBe(false);
      const lane = await seam.acquireIdleLane();
      expect(lane).toBeDefined();
      const sql = EXPLAIN + sent!.sql;
      const signal = new AbortController().signal;
      expect(compiled(await engine.executeRaw<Plan>(sql, sent!.params)), 'control').toBe(true);
      expect(compiled(await probe<Plan>(lane, sql, sent!.params, signal)), 'lane').toBe(false);
      expect(compiled(await probe<Plan>(undefined, sql, sent!.params, signal)), 'pool').toBe(false);
      expect(compiled(await engine.executeRawDirect<Plan>(sql, sent!.params)), 'direct control').toBe(true);
      expect(compiled(await engine.executeRawDirect<Plan>(sql, sent!.params, { signal, jitOff: true })), 'direct').toBe(false);
      expect(await lane!.executeRaw(`SELECT current_setting('jit') AS jit`)).toEqual([{ jit: 'on' }]);
    } finally { await c.stop(); }
  }), 60_000);

  test('a read that fails on the lane leaves the lane usable, with JIT as it was', () => withEnv({ GBRAIN_HOME: home }, async () => {
    const c = consumer();
    try {
      const lane = (await (c as unknown as Seam).acquireIdleLane())!;
      await expect(readReservedJitOff(lane, 'SELECT 1/$1::int AS n', [0])).rejects.toThrow('division by zero');
      expect(await readReservedJitOff(lane, 'SELECT $1::int AS n', [7])).toEqual([{ n: 7 }]);
      expect(await lane.executeRaw(`SELECT current_setting('jit') AS jit, pg_current_xact_id_if_assigned() IS NULL AS idle`)).toEqual([{ jit: 'on', idle: true }]);
    } finally { await c.stop(); }
  }), 60_000);

  test('the pick of the next effect', async () => {
    await engine.transaction(async (tx) => {
      const pick = (jitOff: boolean) => selectClaimableEffect<Plan>(unscopedExecutor({
        executeRaw: (sql: string, params?: unknown[], opts?: object) => tx.executeRaw(EXPLAIN + sql, params, jitOff ? opts : undefined),
      } as never, 'test: the claim statement, explained'), hostId, []);
      expect(compiled([(await pick(false))!]), 'control').toBe(true);
      expect(compiled([(await pick(true))!])).toBe(false);
    });
  }, 60_000);
});
