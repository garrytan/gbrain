/**
 * A job whose handler finished is not a failed job when the write that records it loses its connection. Before the
 * fix the worker sent that error down the handler-failure path: the job went back to `delayed` with an attempt spent
 * and the connection error as its error, its handler ran again, and on its last attempt it went `dead`. The write is
 * token-fenced, so recording it again after a reconnect is safe whether or not the lost write committed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  queue = new MinionQueue(engine);
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

const lost = () => Object.assign(new Error('write CONNECTION_CLOSED db.example.invalid:5432'), { code: 'CONNECTION_CLOSED' });

async function until(check: () => Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 2_000; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 10)); }
  throw new Error(`timed out waiting for ${label}`);
}

/** Runs one fixture job; the worker's first `method` call loses its reply, before (`committed: false`) or after the write committed. */
async function runWithLostReply(method: 'completeJob' | 'failJob', opts: { committed: boolean; maxAttempts: number; result?: Record<string, unknown>; losses?: number; lockMs?: number }) {
  const losses = opts.losses ?? 1;
  const job = await queue.add('fixture', {}, { max_attempts: opts.maxAttempts });
  const worker = new MinionWorker(engine, { pollInterval: 5, healthCheckInterval: 0, stalledInterval: 60_000, ...(opts.lockMs ? { lockDuration: opts.lockMs } : {}) });
  let runs = 0;
  worker.register('fixture', async () => { runs++; return opts.result ?? { ok: true }; });
  const q = (worker as unknown as { queue: MinionQueue }).queue;
  const real = (q[method] as (...a: unknown[]) => Promise<unknown>).bind(q);
  let calls = 0;
  (q as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
    calls++;
    if (calls > losses) return real(...args);
    if (opts.committed) await real(...args);
    throw lost();
  };
  const run = worker.start();
  const started = Date.now();
  try {
    if (losses > 100) await until(async () => calls > 1 && Date.now() - started > (opts.lockMs ?? 0) + 1_000, 'the recording to give up');
    else await until(async () => calls > losses && (await queue.getJob(job.id))?.status !== 'active', 'the job to leave active');
    await new Promise(r => setTimeout(r, 50));
  } finally {
    worker.stop();
    await run;
  }
  return { job: (await queue.getJob(job.id))!, runs };
}

describe('worker: a lost reply on the write that records a finished job', () => {
  test('before the write committed: recorded completed, no attempt spent, the handler ran once', async () => {
    const { job, runs } = await runWithLostReply('completeJob', { committed: false, maxAttempts: 3 });
    expect(job.status).toBe('completed');
    expect(job.attempts_made).toBe(0);
    expect(job.error_text ?? null).toBeNull();
    expect(runs).toBe(1);
  });

  test('on its last attempt: completed, not dead', async () => {
    const { job, runs } = await runWithLostReply('completeJob', { committed: false, maxAttempts: 1 });
    expect(job.status).toBe('completed');
    expect(runs).toBe(1);
  });

  test("a handler's failed outcome is recorded as its own, not as the connection error", async () => {
    const { job, runs } = await runWithLostReply('failJob', { committed: false, maxAttempts: 3, result: { status: 'failed', error: 'fixture outcome' } });
    expect(job.status).toBe('failed');
    expect(job.error_text ?? '').not.toContain('CONNECTION_CLOSED');
    expect(runs).toBe(1);
  });

  test('an outage that outlasts several writes: recorded once the database answers', async () => {
    const { job, runs } = await runWithLostReply('completeJob', { committed: false, maxAttempts: 3, losses: 2 });
    expect(job.status).toBe('completed');
    expect(job.attempts_made).toBe(0);
    expect(runs).toBe(1);
  });

  test('an outage past the lock duration: the row is left to the stall detector, no attempt charged', async () => {
    const { job, runs } = await runWithLostReply('completeJob', { committed: false, maxAttempts: 3, losses: 1_000, lockMs: 800 });
    expect(job.status).toBe('active');
    expect(job.attempts_made).toBe(0);
    expect(runs).toBe(1);
  }, 15_000);

  test('after the write committed: stays completed', async () => {
    const { job, runs } = await runWithLostReply('completeJob', { committed: true, maxAttempts: 3 });
    expect(job.status).toBe('completed');
    expect(job.attempts_made).toBe(0);
    expect(runs).toBe(1);
  });
});
