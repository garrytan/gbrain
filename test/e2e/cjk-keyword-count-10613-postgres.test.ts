/**
 * #10613 on real Postgres: a CJK keyword count the response has given up on
 * is cancelled by Postgres when the response stops waiting, instead of
 * running on to the 8 s keyword statement timeout and holding a pooled
 * backend (and, from the CLI, scanning on after the client left). A session
 * holding ACCESS EXCLUSIVE on the searched tables makes the count statement
 * wait, so its end depends only on the bound it runs under, not on load.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { KEYWORD_COUNT_TIMEOUT_MS, startKeywordCount } from '../../src/core/search/keyword-paging.ts';

const RUN = hasDatabase();
let engine: PostgresEngine;
let side: ReturnType<typeof postgres>;

const COUNT_SQL = 'SELECT count(*)::int AS n FROM (SELECT DISTINCT cc.page_id%';

async function runningCounts(): Promise<number> {
  const [row] = await side.unsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND pid <> pg_backend_pid() AND query LIKE $1`, [COUNT_SQL]);
  return row!.n;
}

/** Holds ACCESS EXCLUSIVE on the searched tables until the returned release is called. */
async function holdLock(): Promise<() => Promise<void>> {
  const released = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<void>();
  const held = side.begin(async tx => {
    await tx.unsafe('LOCK TABLE content_chunks, pages IN ACCESS EXCLUSIVE MODE');
    locked.resolve();
    await released.promise;
  }).catch(() => {});
  await locked.promise;
  return async () => { released.resolve(); await held; };
}

describe.skipIf(!RUN)('CJK keyword count bounded by the response wait (#10613)', () => {
  beforeAll(async () => {
    engine = await setupDB();
    side = postgres(process.env.DATABASE_URL!, { max: 2, prepare: false });
  });
  afterAll(async () => {
    await side?.end({ timeout: 5 }).catch(() => {});
    await teardownDB();
  });

  test('the count statement ends when the response stops waiting, not at the 8 s statement timeout', async () => {
    const release = await holdLock();
    try {
      const started = performance.now();
      expect(await startKeywordCount(engine, '予算 見直し', undefined, {}, Promise.resolve())).toEqual({ unavailable: 'timeout' });
      const elapsed = performance.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(KEYWORD_COUNT_TIMEOUT_MS - 500);
      expect(elapsed).toBeLessThan(KEYWORD_COUNT_TIMEOUT_MS + 1500);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(await runningCounts()).toBe(0);
    } finally {
      await release();
    }
  }, 30_000);

  test('the engine counts normally afterwards', async () => {
    expect(await startKeywordCount(engine, '予算 見直し', undefined, {}, Promise.resolve())).toEqual({ total: 0, capped: false });
  });
});
