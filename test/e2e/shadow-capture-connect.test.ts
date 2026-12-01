/**
 * The capture reader starts after the primary connects (lane-owner ruling EMBER-swapgap-plan-doit:1828-PST, fix F2), on a real Postgres engine.
 * 1. Protects: the shadow wrapper's connect hook (wrapper.ts `afterConnect`, attach.ts `captureOnConnect`) runs once, only after the first public
 *    connect that succeeds, waits for the reader at most its budget, and a later reconnect on a write path waits for no tick.
 * 2. Regression it catches: the reader started before the primary connected (its first tick found no URL, and the next came a tick later, after a
 *    one-shot command had written), or a stuck reader holding the connect past its budget. Red on 927179577e (no `captureOnConnect`).
 * 3. Existing coverage: test/shadow-connect-hook.test.ts covers the hook on a stand-in engine; test/e2e/shadow-oneshot-cli-compare.test.ts covers
 *    the whole one-shot CLI path. This file adds the real PostgresEngine connect and reconnect.
 * 4. No production seam: the reader is replaced by a stand-in `prepare` that never becomes ready; the engine and the wrapper are real.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { captureOnConnect } from '../../src/shadow/attach.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

(hasDatabase() ? describe : describe.skip)('the capture reader starts after the primary connects', () => {
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  let clone: { engine: PostgresEngine; close: () => Promise<void> } | undefined;
  beforeAll(async () => { assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!); template = await persistencePostgresTemplate(process.env.DATABASE_URL!, 1); clone = await template.clone(); }, 180_000);
  afterAll(async () => { await clone?.close().catch(() => undefined); await template?.dispose().catch(() => undefined); }, 120_000);

  test('the capture reader starts once, after the first successful public connect: a failed connect does not start it and a reconnect does not wait for a tick', async () => {
    const e = clone!.engine;
    const fresh = new PostgresEngine();
    const calls: string[] = [];
    const ready = captureOnConnect({ prepare: async () => { calls.push('prepare'); await Bun.sleep(5_000); } }, fresh, 300); // a reader stuck past the budget
    const wrapped = wrapShadowEngine(fresh, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, afterConnect: ready }) as PostgresEngine;
    try {
      await expect(wrapped.connect({ engine: 'postgres', database_url: 'postgresql://postgres:postgres@127.0.0.1:1/none', poolSize: 1 } as never)).rejects.toBeDefined();
      expect(calls).toEqual([]); // a connect that failed starts nothing
      let t0 = performance.now();
      await wrapped.connect({ engine: 'postgres', database_url: (e as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl, poolSize: 1 } as never);
      const first = performance.now() - t0;
      t0 = performance.now();
      await (fresh as unknown as { reconnect(): Promise<void> }).reconnect();
      const again = performance.now() - t0;
      expect({ calls, budgeted: first >= 250 && first < 2_000, reconnectWaitsNoTick: again < 250 }).toEqual({ calls: ['prepare'], budgeted: true, reconnectWaitsNoTick: true });
    } finally { await fresh.disconnect().catch(() => undefined); }
  }, 60_000);
});
