/**
 * #7236: one autopilot dispatch tick computed the unfiltered content_chunks
 * health aggregate twice: `computeAutopilotPlan` (autopilot-dispatch.ts) and
 * the daemon's `adaptiveInterval` (autopilot-daemon.ts) each called
 * `engine.getHealth()`, and on a large brain each call is a full scan.
 *
 * Protects: a Minions-dispatch tick (the dispatch, then the adaptive interval,
 * exactly as the daemon loop runs them) reads health once and the interval
 * routes on the plan's snapshot; the read is bounded on Postgres by a
 * transaction-local statement_timeout, and a read the server ends there is
 * reported as degraded: the tick is not a failed cycle, does not sleep as
 * healthy and does not double its interval.
 * Fails when: a tick issues a second health aggregate, the interval ignores
 * the tick's snapshot, a timed-out health read throws out of the tick or
 * grades the brain healthy, or the Postgres read waits past its bound.
 * PGLite always; Postgres through test/e2e/autopilot-tick-health-7236-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchAutopilotTick } from '../src/commands/autopilot-dispatch.ts';
import { clearHealthMemo, AUTOPILOT_HEALTH_CACHE_TTL_KEY } from '../src/core/health-memo.ts';
import { readTickHealth, AUTOPILOT_HEALTH_STALE_ON_ERROR_MS } from '../src/commands/autopilot-health.ts';
import { shouldRunAutopilotFullCycle, shouldSleepHealthyAutopilot } from '../src/commands/autopilot-remediation-policy.ts';
import * as daemon from '../src/commands/autopilot-daemon.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { surfaceFileSource } from './helpers/source-surface.ts';

type Interval = (engine: BrainEngine, baseInterval: number, cycleStart: number, jsonMode: boolean, health?: unknown) => Promise<number>;
const adaptiveInterval = (daemon as unknown as { adaptiveInterval: Interval }).adaptiveInterval;

/** Captures stderr and stdout lines while `run` executes. */
async function captured<T>(run: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  const log = console.log;
  (process.stderr as { write: unknown }).write = (chunk: unknown) => { lines.push(String(chunk)); return true; };
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { return { value: await run(), lines }; } finally { (process.stderr as { write: unknown }).write = write; console.log = log; }
}

/** Counts every getHealth call on `engine` and on transaction engines derived from it (they inherit the own property). */
function countHealthReads(engine: BrainEngine, fail?: () => Error): { reads: () => number; restore: () => void } {
  let reads = 0;
  const real = Object.getPrototypeOf(engine).getHealth as BrainEngine['getHealth'];
  Object.defineProperty(engine, 'getHealth', {
    configurable: true,
    value: function (this: BrainEngine, ...args: Parameters<BrainEngine['getHealth']>) {
      reads++;
      if (fail) return Promise.reject(fail());
      return real.apply(this, args);
    },
  });
  return { reads: () => reads, restore: () => { delete (engine as unknown as Record<string, unknown>).getHealth; } };
}

/** One Minions-dispatch tick as the daemon loop runs it: the dispatch, then the adaptive interval on its result. */
async function oneTick(engine: BrainEngine, baseInterval = 300) {
  const state = { lastFullCycleAt: Date.now(), freshnessHeads: new Map<string, string>() } as never;
  return captured(async () => {
    const tick = await dispatchAutopilotTick(engine, state, { repoPath: '', baseInterval, jsonMode: true }) as unknown as { cycleOk: boolean; health?: unknown };
    const interval = await adaptiveInterval(engine, baseInterval, Date.now(), true, tick.health);
    return { tick, interval };
  });
}

const statementTimeout = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });

describe('#7236 routing on an unknown score', () => {
  test('a degraded (null) score never sleeps as healthy and does not force the full cycle before the floor', () => {
    expect(shouldSleepHealthyAutopilot(null, 0, 10)).toBe(false);
    expect(shouldRunAutopilotFullCycle({ score: null, planLength: 0, estimatedSeconds: 0, minutesSinceLastFull: 10 })).toBe(false);
    expect(shouldRunAutopilotFullCycle({ score: null, planLength: 0, estimatedSeconds: 0, minutesSinceLastFull: 60 })).toBe(true);
  });
});

for (const kind of testBackends()) {
  describe(`#7236 autopilot tick health read (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let home: string;
    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-tick-health-'));
      await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
        if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
        else {
          engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
          close = () => engine.disconnect();
        }
        await engine.putPage('notes/alpha-example', { type: 'note', title: 'Alpha example', compiled_truth: 'Alpha example body.' });
      });
    }, 120_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); });

    test('one dispatch tick computes the health aggregate once and the interval routes on that snapshot', async () => {
      await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
        const spy = countHealthReads(engine);
        try {
          const { value, lines } = await oneTick(engine);
          expect(spy.reads()).toBe(1);
          expect(value.tick.cycleOk).toBe(true);
          const cycle = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).find(e => e?.event === 'cycle');
          expect(typeof cycle?.brain_score).toBe('number');
          expect(cycle.brain_score).toBe((value.tick.health as { brain_score: number }).brain_score);
        } finally { spy.restore(); }
      });
    }, 120_000);

    test('a timed-out health aggregate with no cached snapshot reports degraded: no failed cycle, no healthy sleep, no doubled interval, still one read', async () => {
      await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
        clearHealthMemo(engine);
        const spy = countHealthReads(engine, statementTimeout);
        try {
          const { value, lines } = await oneTick(engine, 300);
          expect(spy.reads()).toBe(1);
          const events = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
          expect(events.filter(e => e.event === 'health_degraded').map(e => e.sqlstate)).toEqual(['57014']);
          expect(value.tick.cycleOk).toBe(true);
          expect(value.tick.health).toBeNull();
          expect(value.interval).toBe(300);
          expect(events.some(e => e.event === 'skip_healthy')).toBe(false);
          expect(events.find(e => e.event === 'cycle')?.brain_score).toBeNull();
        } finally { spy.restore(); }
      });
    }, 120_000);

    test('a health read error other than a timeout still fails the cycle', async () => {
      await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
        const spy = countHealthReads(engine, () => Object.assign(new Error('relation does not exist'), { code: '42P01' }));
        try {
          const { value } = await oneTick(engine, 300);
          expect(value.tick.cycleOk).toBe(false);
        } finally { spy.restore(); }
      });
    }, 120_000);

    test('a repeat tick inside the routing TTL reuses the cached snapshot (no second aggregate); page/config changes invalidate it', async () => {
      await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
        clearHealthMemo(engine);
        const spy = countHealthReads(engine);
        try {
          const first = await oneTick(engine);
          expect(spy.reads()).toBe(1);
          expect(typeof first.value.tick.health).toBe('object');

          const second = await oneTick(engine);
          expect(spy.reads()).toBe(1);
          expect(second.value.tick.health).toEqual(first.value.tick.health);
          expect(second.value.tick.cycleOk).toBe(true);

          await engine.putPage('notes/cache-invalidation', { type: 'note', title: 'Cache invalidation', compiled_truth: 'New page.' });
          await oneTick(engine);
          expect(spy.reads()).toBe(2);

          await engine.setConfig('orphans.exclude_prefixes', 'notes/');
          await oneTick(engine);
          expect(spy.reads()).toBe(3);
          await engine.setConfig('orphans.exclude_prefixes', '');
        } finally { spy.restore(); }
      });
    }, 120_000);

    test('a timed-out aggregate falls back to the cached snapshot within the stale window, logs it, and returns null after a page write invalidated it', async () => {
      // TTL 1 ms so the next tick must recompute (and time out) while the entry is still inside the stale window.
      await withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_AUTOPILOT_HEALTH_CACHE_TTL_MS: '1' }, async () => {
        clearHealthMemo(engine);
        const warmSpy = countHealthReads(engine);
        let warm: Awaited<ReturnType<typeof oneTick>>;
        try {
          warm = await oneTick(engine);
          expect(warmSpy.reads()).toBe(1);
        } finally { warmSpy.restore(); }
        await new Promise(resolve => setTimeout(resolve, 10));
        const cachedScore = (warm.value.tick.health as { brain_score: number }).brain_score;

        const failSpy = countHealthReads(engine, statementTimeout);
        try {
          const { value, lines } = await oneTick(engine, 300);
          expect(failSpy.reads()).toBe(1);
          const events = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
          const degraded = events.find(e => e.event === 'health_degraded');
          expect(degraded?.sqlstate).toBe('57014');
          expect(degraded?.fallback).toBe('stale_cache');
          expect(degraded?.stale).toBe(true);
          expect(typeof degraded?.cache_age_ms).toBe('number');
          expect(degraded?.timeout_ms).toBe(120_000);
          expect(value.tick.health).not.toBeNull();
          expect((value.tick.health as { brain_score: number }).brain_score).toBe(cachedScore);
          expect(value.tick.cycleOk).toBe(true);
          // The interval still routes on the cached score rather than grading it unknown.
          expect(value.interval).toBe(cachedScore >= 90 ? 600 : cachedScore < 70 ? 150 : 300);
        } finally { failSpy.restore(); }

        // A page write advances the page clock, so the cached entry no longer matches.
        await engine.putPage('notes/cache-stale-after-write', { type: 'note', title: 'Stale after write', compiled_truth: 'Write.' });
        const failAfterWrite = countHealthReads(engine, statementTimeout);
        try {
          const { value, lines } = await oneTick(engine, 300);
          expect(failAfterWrite.reads()).toBe(1);
          expect(value.tick.health).toBeNull();
          const events = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
          expect(events.find(e => e.event === 'health_degraded')?.fallback).toBe('none');
          expect(value.interval).toBe(300);
        } finally { failAfterWrite.restore(); }
      });
    }, 120_000);

    test('the stale fallback window is bounded: past it a timeout returns null', async () => {
      await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
        clearHealthMemo(engine);
        const warmSpy = countHealthReads(engine);
        try { await oneTick(engine); } finally { warmSpy.restore(); }
        const realNow = Date.now;
        const shift = AUTOPILOT_HEALTH_STALE_ON_ERROR_MS + 1_000;
        setSystemTime(new Date(realNow() + shift));
        const failSpy = countHealthReads(engine, statementTimeout);
        try {
          const { value, lines } = await oneTick(engine, 300);
          expect(failSpy.reads()).toBe(1);
          expect(value.tick.health).toBeNull();
          const events = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
          expect(events.find(e => e.event === 'health_degraded')?.fallback).toBe('none');
        } finally { failSpy.restore(); setSystemTime(); }
      });
    }, 120_000);

    test('routing TTL env/config 0 disables the autopilot tick memo (every tick reads the aggregate)', async () => {
      await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
        clearHealthMemo(engine);
        const spy = countHealthReads(engine);
        try {
          await withEnv({ GBRAIN_AUTOPILOT_HEALTH_CACHE_TTL_MS: '0' }, async () => {
            await oneTick(engine);
            await oneTick(engine);
          });
          expect(spy.reads()).toBe(2);
          clearHealthMemo(engine);
          await engine.setConfig(AUTOPILOT_HEALTH_CACHE_TTL_KEY, '0');
          await oneTick(engine);
          await oneTick(engine);
          expect(spy.reads()).toBe(4);
          await engine.setConfig(AUTOPILOT_HEALTH_CACHE_TTL_KEY, '');
        } finally { spy.restore(); }
        expect(await readTickHealth(engine, true, 30_000)).not.toBeNull();
      });
    }, 120_000);

    if (kind === 'postgres') {
      test('the Postgres health read ends on the server at its bound and reports degraded', async () => {
        clearHealthMemo(engine);
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        let locked!: () => void;
        const isLocked = new Promise<void>(resolve => { locked = resolve; });
        const holder = engine.transaction(async (tx) => {
          await tx.executeRaw('LOCK TABLE content_chunks IN ACCESS EXCLUSIVE MODE');
          locked();
          await held;
        });
        try {
          await isLocked;
          const startedAt = Date.now();
          const { value, lines } = await captured(() => readTickHealth(engine, true, 300));
          const elapsed = Date.now() - startedAt;
          expect(value).toBeNull();
          expect(elapsed).toBeLessThan(10_000);
          const degraded = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).find(e => e?.event === 'health_degraded');
          expect(['57014', '55P03']).toContain(degraded?.sqlstate);
          expect(degraded?.timeout_ms).toBe(300);
        } finally { release(); await holder; }
        const fresh = await readTickHealth(engine, true, 30_000);
        expect(fresh?.page_count).toBe(1);
      }, 120_000);
    }

    test('the daemon loop hands the dispatch tick\'s health to the adaptive interval', () => {
      const src = surfaceFileSource('autopilot', 'src/commands/autopilot-daemon.ts');
      expect(src.includes('adaptiveInterval(engine, baseInterval, cycleStart, jsonMode, tick.health)')).toBe(true);
    });
  });
}
