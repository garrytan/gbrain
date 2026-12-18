/**
 * A worker at its concurrency limit claims the next job when a running one finishes.
 *
 * Protects: the claim loop's wait for a free slot ends when a job settles, so a backlog of short jobs drains at the
 * speed of the jobs.
 * Fails when: the wait is a plain 100 ms timer. A job that finishes right after the loop starts waiting leaves the slot
 * empty for the rest of the timer: about 10 jobs a second per slot, whatever the jobs cost.
 * Seams: `setTimeout` is wrapped so that 100 ms timers never fire while the worker runs, and each handler finishes only
 * once the loop has started such a wait. Only a wake from the finished job can then start the next one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { testBackends } from './helpers/test-backends.ts';

const JOBS = 4;

for (const backend of testBackends()) describe(`worker slot wait (${backend})`, () => {
  let engine: BrainEngine;

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
  }, 240_000);

  afterAll(async () => {
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine.disconnect();
  });

  test('every waiting job runs without the slot timer ever firing', async () => {
    const queue = new MinionQueue(engine);
    for (let i = 0; i < JOBS; i++) await queue.add('slot-probe', {});
    const realSetTimeout = globalThis.setTimeout;
    const held: Array<() => void> = [];
    let slotWaits = 0;
    let stopped = false;
    let ran = 0;
    let completed = 0;
    const worker = new MinionWorker(engine, { concurrency: 1, pollInterval: 37, healthCheckInterval: 0, stalledInterval: 3_600_000 });
    worker.register('slot-probe', async () => {
      while (!stopped && slotWaits <= ran) await new Promise(resolve => realSetTimeout(resolve, 5));
      ran++;
      return { ok: true };
    });
    globalThis.setTimeout = Object.assign(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (ms !== 100) return realSetTimeout(callback, ms, ...args);
      held.push(() => callback(...args));
      slotWaits++;
      return realSetTimeout(() => {}, 0);
    }) as typeof setTimeout, realSetTimeout);
    const running = worker.start();
    try {
      const deadline = Date.now() + 30_000;
      while (ran < JOBS && Date.now() < deadline) await new Promise(resolve => realSetTimeout(resolve, 20));
    } finally {
      completed = ran;
      globalThis.setTimeout = realSetTimeout;
      worker.stop();
      stopped = true;
      for (const fire of held) fire();
      await running;
    }
    expect(slotWaits).toBeGreaterThan(0);
    expect(completed).toBe(JOBS);
  }, 120_000);
});
