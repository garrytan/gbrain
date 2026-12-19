import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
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
});

afterAll(async () => {
  await engine.disconnect();
});

describe('worker with no free slot', () => {
  test('wakes when a job settles instead of sleeping a fixed 100 ms', async () => {
    const total = 8;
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
      await new Promise(r => setTimeout(r, 5));
    }
    const elapsed = performance.now() - t0;
    worker.stop();
    await run;
    expect(done).toBe(total);
    // A fixed 100 ms sleep per job would take at least 800 ms for 8 jobs.
    expect(elapsed).toBeLessThan(600);
  });
});
