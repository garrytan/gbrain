/**
 * A job's `timeout_at` is stamped by the database, and the worker arms its timeout timer and the handler's
 * `deadlineAtMs` against `Date.now()`. Compared directly, a worker whose clock ran ahead of the database by more than
 * the job's timeout dead-lettered every job it claimed about 100 ms after the handler started. PGLite always, Postgres
 * when DATABASE_URL names a test database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { recoverCommittedClaim } from '../src/core/minions/claim-readback.ts';
import { runChildJobEntry } from '../src/core/minions/run-child.ts';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { withAppClock } from './helpers/app-clock.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
const TIMEOUT_MS = 20 * SECOND;
const OFFSETS: Array<[string, number]> = [['2 h behind', -2 * HOUR], ['5 min behind', -5 * MINUTE], ['in step', 0],
  ['30 s ahead', 30 * SECOND], ['5 min ahead', 5 * MINUTE], ['2 h ahead', 2 * HOUR]];
const near = (ms: number | null) => {
  expect(ms).toBeGreaterThan(TIMEOUT_MS - 5 * SECOND);
  expect(ms).toBeLessThan(TIMEOUT_MS + 5 * SECOND);
};

for (const kind of testBackends()) {
  describe(`job deadline under application clock skew (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let queue: MinionQueue;

    beforeAll(async () => {
      if (kind === 'postgres') {
        const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = isolated.engine; close = isolated.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite; close = () => pglite.disconnect();
      }
      queue = new MinionQueue(engine);
    }, 120_000);
    afterAll(async () => { await close?.(); });
    beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

    for (const [label, offsetMs] of OFFSETS) {
      test(`a claimed job's deadline is its timeout away on a clock ${label}`, async () => {
        await queue.add('skew-probe', {}, { timeout_ms: TIMEOUT_MS });
        await withAppClock(engine, offsetMs, async () => {
          const job = await queue.claim('skew-token', 30_000, 'default', ['skew-probe']);
          near(job!.timeout_at!.getTime() - Date.now());
        });
      });

      test(`a claim recovered after a lost reply keeps that deadline on a clock ${label}`, async () => {
        await queue.add('skew-probe', {}, { timeout_ms: TIMEOUT_MS });
        await queue.claim('skew-token', 30_000, 'default', ['skew-probe']);
        await withAppClock(engine, offsetMs, async () => {
          const lost = Object.assign(new Error('connection closed'), { code: 'CONNECTION_CLOSED' });
          const db = { executeRawDirect: ((sql: string, params: unknown[]) => engine.executeRaw(sql, params)) as BrainEngine['executeRawDirect'] };
          const job = await recoverCommittedClaim(db, 'default', 'skew-token', 30_000, lost, async () => {});
          near(job!.timeout_at!.getTime() - Date.now());
        });
      });

      test(`an isolated job child hands its handler that deadline on a clock ${label}`, async () => {
        await queue.add('skew-probe', {}, { timeout_ms: TIMEOUT_MS });
        const claimed = await queue.claim('skew-token', 30_000, 'default', ['skew-probe']);
        let seen: number | null = null;
        await withAppClock(engine, offsetMs, () => runChildJobEntry(engine,
          { jobId: claimed!.id, lockToken: 'skew-token', resultPath: join(mkdtempSync(join(tmpdir(), 'gbrain-skew-child-')), 'result.json'), parentPid: 0 },
          { resolveHandler: () => async (job) => { seen = job.deadlineAtMs! - Date.now(); return {}; } }));
        near(seen);
      });
    }

    test('a worker 5 min ahead of the database runs a job with a 20 s timeout to completion', async () => {
      const job = await queue.add('skew-probe', {}, { timeout_ms: TIMEOUT_MS, max_attempts: 1 });
      let remaining: number | null = null;
      await withAppClock(engine, 5 * MINUTE, async () => {
        const worker = new MinionWorker(engine, { concurrency: 1, pollInterval: 50 } as never);
        worker.register('skew-probe', async (ctx) => {
          remaining = ctx.deadlineAtMs! - Date.now();
          await new Promise((resolve) => setTimeout(resolve, 1500));
          ctx.signal.throwIfAborted();
          return { ok: true };
        });
        const running = worker.start();
        for (let i = 0; i < 300; i++) {
          const row = await queue.getJob(job.id);
          if (row && ['completed', 'dead', 'failed', 'cancelled'].includes(row.status)) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        worker.stop();
        await running.catch(() => {});
      });
      expect((await queue.getJob(job.id))!.status).toBe('completed');
      near(remaining);
    }, 60_000);
  });
}
