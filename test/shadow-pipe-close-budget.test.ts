import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { attachShadowParts } from '../src/shadow/attach.ts';
import { withEnv } from './helpers/with-env.ts';

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({} as never);
});
afterAll(async () => {
  await (engine as unknown as { _closingWork?: Promise<void> })._closingWork;
  await engine.disconnect();
});
test('a slow pipe drain includes earlier hooks and leaves a margin below the real 5000ms close deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shadow-pipe-budget-'));
  let allowance: number | undefined;
  let elapsedAtDrain = 0;
  try {
    engine.registerBeforeDisconnect(() => wait(600));
    const { supervisor } = attachShadowParts(engine, dir, { version: 1, enabled: true, primary_engine: 'pglite', queue_bound: 64, sample_rate: 1 } as never,
      { supervisor: { drainMs: 6000 } });
    const started = Date.now();
    supervisor.drain = async ms => { allowance = ms; elapsedAtDrain = Date.now() - started; await wait(ms ?? 6000); };
    await withEnv({ GBRAIN_PGLITE_CLOSE_TIMEOUT_MS: undefined }, () => engine.disconnect());
    expect(allowance).toBeGreaterThan(0);
    expect(allowance! + elapsedAtDrain).toBeLessThanOrEqual(4500);
    expect(Date.now() - started).toBeLessThan(5000);
  } finally {
    // The fail-first close retains ownership until its actual hook and database close settle.
    await (engine as unknown as { _closingWork?: Promise<void> })._closingWork;
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
