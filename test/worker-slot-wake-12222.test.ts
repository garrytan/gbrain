/**
 * #12222: a concurrency-limited MinionWorker must wake immediately via a dedicated slotWaiter
 * when an in-flight job releases its slot rather than sleeping a fixed 100 ms per job.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  queue = new MinionQueue(engine);
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('worker capacity slot wake (#12222)', () => {
  test('drains 16 fast jobs on concurrency=1 without fixed 100 ms per-slot sleep', async () => {
    const total = 16;
    for (let i = 0; i < total; i++) await queue.add('slotwake', { i });
    const worker = new MinionWorker(engine, {
      queue: 'default',
      concurrency: 1,
      pollInterval: 25,
      healthCheckInterval: 0,
      maxRssMb: 0,
    });
    let done = 0;
    worker.register('slotwake', async () => { done++; });
    const run = worker.start();
    const t0 = performance.now();
    const deadline = t0 + 15_000;
    while (done < total && performance.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const elapsed = performance.now() - t0;
    worker.stop();
    await run;
    expect(done).toBe(total);
    // A fixed 100 ms capacity sleep per job takes >= 1500 ms for 16 sequential jobs.
    expect(elapsed).toBeLessThan(1200);
  });
});
