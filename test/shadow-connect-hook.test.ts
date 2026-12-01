/**
 * The shadow wrapper's connect hook (src/shadow/wrapper.ts `afterConnect`, src/shadow/attach.ts `captureOnConnect`).
 *
 * Protects: the hook that starts the Postgres capture reader runs after a public connect resolves, once however many times the brain connects, and
 * never for a connect that failed (the error reaches the caller unchanged); the startup wait is bounded and a stuck or failing reader never fails
 * the connect.
 * Regression it catches: a reader started before the primary has a database URL (so the first sampled writes find no mark and book
 * capture_unbounded), a hook that runs on a failed connect, a connect that hangs on a stuck reader, or a reader started again on every reconnect.
 * Existing coverage: test/e2e/shadow-oneshot-cli-compare.test.ts runs the hook against a real Postgres connect and reconnect.
 * No production seam: the fake engine below has only the members the wrapper reads on a connect.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { captureOnConnect } from '../src/shadow/attach.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';

const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

class FakeEngine {
  kind = 'postgres';
  connectedDatabaseUrl: string | undefined;
  constructor(private readonly fail: boolean, private readonly order: string[]) {}
  async connect(config: { database_url: string }): Promise<void> {
    await sleep(5);
    if (this.fail) throw new Error('connect refused');
    this.order.push('connect');
    this.connectedDatabaseUrl = config.database_url;
  }
  async disconnect(): Promise<void> {}
  registerBeforeDisconnect(): void {}
}

describe('the wrapper runs afterConnect after a public connect', () => {
  test('it runs once a connect resolves, after it, and only once for two connects', async () => {
    const order: string[] = [];
    const fake = new FakeEngine(false, order);
    const ready = captureOnConnect({ prepare: async (e) => { order.push(`prepare:${(e as unknown as FakeEngine).connectedDatabaseUrl}`); } }, fake as unknown as BrainEngine);
    const wrapped = wrapShadowEngine(fake as unknown as BrainEngine, sink, { sampleRate: 0, afterConnect: ready });
    await wrapped.connect({ engine: 'postgres', database_url: 'postgresql://x/a' } as never);
    await wrapped.connect({ engine: 'postgres', database_url: 'postgresql://x/a' } as never);
    expect(order).toEqual(['connect', 'prepare:postgresql://x/a', 'connect']);
  });

  test('a connect that fails rejects with its own error and runs no hook', async () => {
    const order: string[] = [];
    const fake = new FakeEngine(true, order);
    let hooked = 0;
    const wrapped = wrapShadowEngine(fake as unknown as BrainEngine, sink, { sampleRate: 0, afterConnect: async () => { hooked++; } });
    await expect(wrapped.connect({ engine: 'postgres', database_url: 'postgresql://x/a' } as never)).rejects.toThrow('connect refused');
    expect(hooked).toBe(0);
  });

  test('a reader that is stuck or fails never fails or holds the connect past its budget', async () => {
    for (const prepare of [() => sleep(5_000), () => Promise.reject(new Error('reader failed'))]) {
      const fake = new FakeEngine(false, []);
      const wrapped = wrapShadowEngine(fake as unknown as BrainEngine, sink, { sampleRate: 0, afterConnect: captureOnConnect({ prepare }, fake as unknown as BrainEngine, 100) });
      const t0 = performance.now();
      await wrapped.connect({ engine: 'postgres', database_url: 'postgresql://x/a' } as never);
      expect(performance.now() - t0).toBeLessThan(1_000);
    }
  });
});
