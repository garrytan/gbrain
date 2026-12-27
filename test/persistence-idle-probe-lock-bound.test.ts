/**
 * The persistence consumer's idle probe runs on its reserved lane through `readReservedJitOff`. A reserved query cannot
 * be cancelled from here, so without a server-side `statement_timeout` a lock another session holds (`LOCK TABLE pages`)
 * kept the probe statement and the lane's connection for the server's default (5 minutes): each phase deadline retired
 * the lane and took another connection, until the pool was starved and every other statement (a sync's own budget read
 * included) waited for a free connection. The phase's remaining time now goes to the server with the probe.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import type { BrainEngine } from '../src/core/engine.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import { PersistenceConsumer } from '../src/core/persistence/consumer.ts';
import { readReservedJitOff } from '../src/core/postgres-engine/jit-off-statement.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

describe.skipIf(!testBackends().includes('postgres'))('the consumer idle probe on its reserved lane ends at its phase deadline under another session\'s lock', () => {
  let brain: Awaited<ReturnType<typeof isolatedPersistencePostgres>>;
  beforeAll(async () => { brain = await isolatedPersistencePostgres(process.env.DATABASE_URL!); }, 120_000);
  afterAll(async () => { await brain?.close(); });

  test('a lane read bounded by the phase ends on the server (57014) instead of waiting on the lock, and pins no connection', async () => {
    const holder = postgres(brain.databaseUrl, { max: 1, prepare: false, onnotice: () => {} });
    const hold = await holder.reserve();
    try {
      await hold.unsafe('BEGIN');
      await hold.unsafe('LOCK TABLE pages IN ACCESS EXCLUSIVE MODE');
      const started = performance.now();
      const outcome = await brain.engine.withReservedConnection(async lane => {
        const ended = await readReservedJitOff<{ n: string }>(lane, 'SELECT count(*)::text AS n FROM pages', [], 1_000).then(() => null, (error: { code?: string }) => error);
        return { code: ended?.code, ms: performance.now() - started };
      });
      expect(outcome.code).toBe('57014');
      expect(outcome.ms).toBeLessThan(3_000);
      const [{ active }] = await brain.engine.executeRaw<{ active: number }>(`SELECT count(*)::int AS active FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'active' AND pid <> pg_backend_pid() AND query LIKE '%count(*)::text AS n FROM pages%'`);
      expect(active).toBe(0);
    } finally { hold.release(); await holder.end(); }
  }, 60_000);
});

test('the idle probe sends the phase\'s remaining time as the lane read\'s statement_timeout', async () => {
  const sent: string[] = [];
  const engine = {
    kind: 'postgres',
    async executeRaw() { return []; },
    getPoolDiagnostics: () => ({ poolMax: 8, tracked: {}, poisonedDiscards: 0, pool: null, prepare: null }),
    sql: { options: { max: 8 } },
    async withReservedConnection(fn: (conn: unknown) => Promise<unknown>) {
      return await fn({ executeRaw: async (sql: string) => { sent.push(sql); return []; },
        transaction: async <T>(run: (tx: BrainEngine) => Promise<T>) => run(engine as unknown as BrainEngine) });
    },
  } as unknown as BrainEngine;
  const consumer = new PersistenceConsumer(engine, {} as GBrainConfig, (async () => { throw new Error('unused'); }) as never, { hostId: 'probe-bound', phaseMs: 1_500 });
  await (consumer as unknown as { hasWork(): Promise<boolean> }).hasWork();
  const open = sent.find(sql => sql.startsWith('BEGIN READ ONLY; SET LOCAL jit = off'));
  expect(open).toContain('; SET LOCAL statement_timeout = ');
  const ms = Number(/SET LOCAL statement_timeout = (\d+)/.exec(open!)![1]);
  expect(ms).toBeGreaterThan(0);
  expect(ms).toBeLessThanOrEqual(1_500);
});
