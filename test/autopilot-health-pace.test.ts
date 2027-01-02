/**
 * Autopilot's brain-health read scans whole tables, so on a large brain it took the disk from searches on every tick.
 *
 * Protects: after a slow read the next ticks route on it without reading again, and the targeted repairs it found are
 * not submitted twice; a quick read is repeated on the next tick; the wait never passes an hour; a tick whose full
 * cycle is due leaves the read, and the repairs it finds, to the next tick; syncs never wait for the read.
 * PGLite always; Postgres through test/e2e/autopilot-health-pace-postgres.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { recordConnectorSyncAttempt } from '../src/core/persistence/connector-state.ts';
import { dispatchAutopilotTick } from '../src/commands/autopilot-dispatch.ts';
import { HEALTH_READ_MAX_WAIT_MS, HEALTH_READ_REST, pacedTickHealth, type TickHealthRead } from '../src/commands/autopilot-health.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

interface State { lastFullCycleAt: number; freshnessHeads: Map<string, string>; healthRead?: TickHealthRead; healthReadLeft?: boolean }
const newState = (lastFullCycleAt = Date.now()): State => ({ lastFullCycleAt, freshnessHeads: new Map() });

for (const kind of testBackends()) {
  describe(`autopilot reads brain health at a pace (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let home: string;
    let reads = 0;
    let readMs = 0;
    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-health-pace-'));
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
        close = () => engine.disconnect();
      }
      await engine.putPage('notes/alpha-example', { type: 'note', title: 'Alpha example', compiled_truth: 'Alpha example body.' });
      await engine.setConfig('schema_pack', 'gbrain-base-v2');
      const real = Object.getPrototypeOf(engine).getHealth as BrainEngine['getHealth'];
      Object.defineProperty(engine, 'getHealth', {
        configurable: true,
        value: async function (this: BrainEngine, ...args: Parameters<BrainEngine['getHealth']>) {
          reads++;
          await Bun.sleep(readMs);
          return { ...(await real.apply(this, args)), brain_score: 80 };
        },
      });
    }, 120_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); });
    beforeEach(async () => { reads = 0; readMs = 0; await engine.executeRaw('DELETE FROM minion_jobs'); });

    /** One tick at `at`, and the names of the jobs it submitted. */
    async function tick(state: State, at: number) {
      await engine.executeRaw('DELETE FROM minion_jobs');
      // Cache off: this suite tests pacing's own read schedule, not the routing memo.
      return withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_AUTOPILOT_HEALTH_CACHE_TTL_MS: '0' }, async () => {
        const result = await dispatchAutopilotTick(engine, state as never, { repoPath: '', baseInterval: 300, jsonMode: true, wallNow: () => at });
        expect(result.cycleOk).toBe(true);
        const jobs = await engine.executeRaw<{ name: string }>('SELECT name FROM minion_jobs ORDER BY id');
        return { health: result.health, jobs: jobs.map(j => j.name) };
      });
    }

    test('after a slow read the next ticks reuse it, submit its repairs once and still dispatch syncs', async () => {
      const state = newState();
      const start = Date.now();
      readMs = 200;
      const first = await tick(state, start);
      expect(reads).toBe(1);
      expect(first.jobs).toContain('extract');
      expect(state.healthRead!.nextAt - start).toBeGreaterThanOrEqual(200 * HEALTH_READ_REST);

      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('mail-example', 'mail-example', '{"kind":"google"}'::jsonb)`);
      await recordConnectorSyncAttempt(engine, 'mail-example');
      const between = await tick(state, start + 10_000);
      expect(reads).toBe(1);
      expect(between.health).toEqual(first.health!);
      expect(between.jobs).toContain('sync');
      expect(between.jobs).not.toContain('extract');

      const later = await tick(state, state.healthRead!.nextAt);
      expect(reads).toBe(2);
      expect(later.jobs).toContain('extract');
    }, 120_000);

    test('a quick read is repeated on the next tick', async () => {
      const state = newState();
      const start = Date.now();
      await tick(state, start);
      await tick(state, start + 300_000);
      expect(reads).toBe(2);
    }, 120_000);

    test('a tick whose full cycle is due leaves the read to the next one', async () => {
      const state = newState(0);
      const start = Date.now();
      const first = await tick(state, start);
      expect(reads).toBe(0);
      expect(first.health).toBeNull();
      expect(first.jobs.length).toBeGreaterThan(0);
      state.lastFullCycleAt = Date.now();
      const second = await tick(state, start + 300_000);
      expect(reads).toBe(1);
      expect(second.jobs).toContain('extract');
    }, 120_000);

    test('at an interval of an hour the full cycle is due on every tick, and every second one still reads', async () => {
      const state = newState(0);
      const start = Date.now();
      for (let round = 0; round < 4; round++) {
        state.lastFullCycleAt = 0;
        await tick(state, start + round * 3_600_000);
        expect(reads).toBe(Math.floor((round + 1) / 2));
      }
    }, 120_000);
  });
}

test('the wait after a read never passes an hour', async () => {
  const state: { healthRead?: TickHealthRead } = {};
  const clock = performance.now.bind(performance);
  let skew = 0;
  performance.now = () => clock() + skew;
  try {
    const slow = { kind: 'pglite', getHealth: async () => { skew += 90_000; return { brain_score: 50 }; } } as unknown as BrainEngine;
    await pacedTickHealth(slow, state, true, () => 1_000);
  } finally { performance.now = clock; }
  expect(state.healthRead!.nextAt).toBe(1_000 + HEALTH_READ_MAX_WAIT_MS);
});
