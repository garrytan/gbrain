/**
 * Engineering episodes scheduled unattended ingestion:
 * shared schedule helper (src/core/episodes/schedule.ts) wired into both
 * background scheduler paths:
 *   1. Free unattended upkeep / serve idle tick (src/core/maintenance/{idle,run}.ts)
 *   2. Autopilot dispatch tick (src/commands/autopilot-dispatch.ts)
 *
 * Offline only, synthetic PGLite brain, injected EpisodesService seams.
 * Proves: multi-slice automatic drain with archive off and usual round not due,
 * no foreground blocking, disabled parity, autopilot-owner handoff, no unrelated
 * work on episodes-only ticks, sanitized error handling, and no new heartbeat.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { CycleReport } from '../src/core/cycle.ts';
import { DEGRADED_STATE } from '../src/core/degraded-marker.ts';
import { _resetForegroundActivityForTests, beginForegroundRequest } from '../src/core/foreground-activity.ts';
import {
  EPISODES_SLICE_BUDGET_MS,
  EPISODES_STEP_NAME,
  computeEpisodesSliceDeadline,
  isEpisodesDue,
  runScheduledEpisodesTick,
  sanitizeEpisodesCode,
  type EpisodesService,
} from '../src/core/episodes/schedule.ts';
import {
  MAINTENANCE_AUTO_KEY,
  MAINTENANCE_LAST_RUN_KEY,
  UPKEEP_INTERVAL_MS,
  readUpkeepRecord,
  runUnattendedMaintenance,
  type SafePhaseProviders,
} from '../src/core/maintenance/run.ts';
import { IDLE_UPKEEP_BUDGET_MS, armIdleUpkeep, runIdleUpkeep } from '../src/core/maintenance/idle.ts';
import { dispatchAutopilotTick, dispatchEpisodesSync } from '../src/commands/autopilot-dispatch.ts';
import { autopilotPausedMarkerPath } from '../src/core/autopilot-paths.ts';
import { withEnv } from './helpers/with-env.ts';

const KEYLESS: SafePhaseProviders = {
  embedding: false,
  decideConflict: false,
  fenceRepairModel: false,
  contentRepairModel: false,
};
const HOUR = 60 * 60 * 1000;
const BASE_NOW = new Date('2026-06-15T12:00:00.000Z');
const BASE_WALL = 1_780_000_000_000;

function quietSignal(): AbortSignal {
  return new AbortController().signal;
}

function makeSliceService(totalSlices: number, opts: {
  code?: string;
  onSync?: (slice: number, now: Date, deadline: number) => Promise<void> | void;
} = {}): {
  service: EpisodesService;
  dueCalls: Date[];
  syncCalls: Array<{ slice: number; now: Date; deadline: number }>;
  remaining: () => number;
} {
  let left = totalSlices;
  const dueCalls: Date[] = [];
  const syncCalls: Array<{ slice: number; now: Date; deadline: number }> = [];
  const service: EpisodesService = {
    async episodesDue(_engine, now) {
      dueCalls.push(now);
      return left > 0;
    },
    async syncDueEpisodes(_engine, now, deadline) {
      const slice = totalSlices - left + 1;
      syncCalls.push({ slice, now, deadline });
      if (opts.onSync) await opts.onSync(slice, now, deadline);
      if (left > 0) left -= 1;
      return { more: left > 0, code: opts.code ?? 'ok' };
    },
  };
  return { service, dueCalls, syncCalls, remaining: () => left };
}

async function seedRecentUpkeep(engine: BrainEngine, now: Date): Promise<string> {
  const ranAt = new Date(now.getTime() - HOUR).toISOString();
  const nextDue = new Date(now.getTime() + 23 * HOUR).toISOString();
  const record = {
    at: ranAt,
    runner: 'serve',
    status: 'ok',
    steps: [{ name: 'lint', scope: 'global', status: 'ok' }],
    held: [],
    cursor: null,
    next_due_at: nextDue,
    consecutive_failures: [],
  };
  const serialized = JSON.stringify(record);
  await engine.setConfig(MAINTENANCE_LAST_RUN_KEY, serialized);
  return serialized;
}

async function capturedOutput<T>(run: () => Promise<T>): Promise<{ value: T; stdout: string[]; stderr: string[] }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  const origLog = console.log;
  (process.stderr as { write: unknown }).write = (chunk: unknown) => { stderr.push(String(chunk)); return true; };
  console.log = (...args: unknown[]) => { stdout.push(args.map(String).join(' ')); };
  try {
    return { value: await run(), stdout, stderr };
  } finally {
    (process.stderr as { write: unknown }).write = origWrite;
    console.log = origLog;
  }
}

describe('episodes schedule primitives', () => {
  test('computeEpisodesSliceDeadline clips to EPISODES_SLICE_BUDGET_MS, budgetMs and outerDeadlineMs', () => {
    expect(EPISODES_SLICE_BUDGET_MS).toBe(12_000);
    expect(computeEpisodesSliceDeadline(BASE_WALL)).toBe(BASE_WALL + 12_000);
    expect(computeEpisodesSliceDeadline(BASE_WALL, { budgetMs: 3_000 })).toBe(BASE_WALL + 3_000);
    expect(computeEpisodesSliceDeadline(BASE_WALL, { budgetMs: 60_000 })).toBe(BASE_WALL + 12_000);
    expect(computeEpisodesSliceDeadline(BASE_WALL + 1_200, { outerDeadlineMs: BASE_WALL + 3_000 })).toBe(BASE_WALL + 3_000);
    expect(computeEpisodesSliceDeadline(BASE_WALL + 3_000, { outerDeadlineMs: BASE_WALL + 3_000 })).toBeNull();
    expect(computeEpisodesSliceDeadline(BASE_WALL, { budgetMs: 0 })).toBeNull();
    expect(computeEpisodesSliceDeadline(BASE_WALL, { budgetMs: -50 })).toBeNull();
    expect(computeEpisodesSliceDeadline(BASE_WALL, { outerDeadlineMs: Infinity })).toBe(BASE_WALL + 12_000);
  });

  test('sanitizeEpisodesCode admits closed snake_case tokens only and drops raw text', () => {
    expect(sanitizeEpisodesCode('ok')).toBe('ok');
    expect(sanitizeEpisodesCode('audit_unavailable')).toBe('audit_unavailable');
    expect(sanitizeEpisodesCode('CANARY_SECRET_RAW_PAYLOAD')).toBe('episodes_sync_failed');
    expect(sanitizeEpisodesCode('error: /home/user/secret')).toBe('episodes_sync_failed');
    expect(sanitizeEpisodesCode(null, 'custom_fallback')).toBe('custom_fallback');
  });

  test('runScheduledEpisodesTick decouples logical now from wall-clock deadline and honors abort/degraded', async () => {
    const fakeEngine = {} as BrainEngine;
    const { service, dueCalls, syncCalls } = makeSliceService(1);
    const historicalNow = new Date('2025-01-01T00:00:00.000Z');

    const res = await runScheduledEpisodesTick(fakeEngine, {
      now: historicalNow,
      wallNow: () => BASE_WALL,
      budgetMs: 2_500,
      service,
    });
    expect(res).toEqual({ due: true, ran: true, more: false, code: 'ok', deadline: BASE_WALL + 2_500 });
    expect(dueCalls).toEqual([historicalNow]);
    expect(syncCalls).toEqual([{ slice: 1, now: historicalNow, deadline: BASE_WALL + 2_500 }]);

    const aborted = new AbortController();
    aborted.abort();
    const s2 = makeSliceService(2);
    const abortedRes = await runScheduledEpisodesTick(fakeEngine, {
      now: BASE_NOW,
      wallNow: () => BASE_WALL,
      budgetMs: 3_000,
      signal: aborted.signal,
      service: s2.service,
    });
    expect(abortedRes).toEqual({ due: false, ran: false, more: false, code: 'aborted' });
    expect(s2.dueCalls).toHaveLength(0);
    expect(s2.syncCalls).toHaveLength(0);

    const degraded = { [DEGRADED_STATE]: () => true } as unknown as BrainEngine;
    expect(await isEpisodesDue(degraded, BASE_NOW, s2.service)).toBe(false);
    const degradedRes = await runScheduledEpisodesTick(degraded, {
      now: BASE_NOW,
      wallNow: () => BASE_WALL,
      budgetMs: 3_000,
      service: s2.service,
    });
    expect(degradedRes).toEqual({ due: false, ran: false, more: false, code: 'engine_degraded' });
    expect(s2.dueCalls).toHaveLength(0);
    expect(s2.syncCalls).toHaveLength(0);
  });
});

describe('scheduled unattended ingestion on both background schedulers (PGLite)', () => {
  let engine: PGLiteEngine;
  let home: string;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-episodes-sched-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('schema_pack', 'gbrain-base-v2');
    await engine.putPage('notes/alpha-example', {
      type: 'concept',
      title: 'Alpha example',
      compiled_truth: 'Alpha example links to [[notes/beta-example]].',
    });
    await engine.putPage('notes/beta-example', {
      type: 'concept',
      title: 'Beta example',
      compiled_truth: 'Beta example links back to [[notes/alpha-example]].',
    });
  }, 120_000);

  afterAll(async () => {
    _resetForegroundActivityForTests();
    await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  beforeEach(async () => {
    _resetForegroundActivityForTests();
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'maintenance.%' OR key = 'autopilot.last_global_at' OR key LIKE 'transcripts.archive.%'");
    await engine.executeRaw('DELETE FROM minion_jobs');
    await engine.setConfig('transcripts.archive.enabled', 'false');
    await engine.setConfig('brain.audience', 'personal');
  });

  describe('Path 1: maintenance idle upkeep & unattended runner', () => {
    test('multi-slice automatic drain via armIdleUpkeep when archive is off and usual round is not due, with zero unrelated work and no new heartbeat', async () => {
      const beforeRecord = await seedRecentUpkeep(engine, BASE_NOW);
      const { service, dueCalls, syncCalls, remaining } = makeSliceService(3);

      let cycleCalls = 0;
      let archiveCalls = 0;
      let listSourcesCalls = 0;
      const origListSources = engine.listAllSources.bind(engine);
      engine.listAllSources = (async (...args: Parameters<typeof origListSources>) => {
        listSourcesCalls++;
        return origListSources(...args);
      }) as typeof origListSources;

      const intervals: Array<{ fn: () => void | Promise<unknown>; ms: number }> = [];
      let release!: () => void;
      const firstRead = new Promise<void>(resolve => { release = resolve; });
      let cleared = 0;
      let tickIdx = 0;
      const wall = () => BASE_WALL + tickIdx * 10_000;

      const timer = armIdleUpkeep(engine, {
        intervalMs: 600_000,
        setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
        clearInterval: () => { cleared++; },
        upkeep: (e, signal, retryParked) => firstRead.then(() => runIdleUpkeep(e, {
          runner: 'serve',
          signal,
          retryParked,
          now: () => BASE_NOW,
          wallNow: wall,
          providers: KEYLESS,
          episodes: service,
          cycle: async () => { cycleCalls++; return { status: 'ok', phases: [] } as unknown as CycleReport; },
          archive: async () => { archiveCalls++; return { status: 'skipped', code: 'archive_off', message: 'off' }; },
        })),
      });

      try {
        expect(intervals).toHaveLength(1);
        expect(intervals[0]!.ms).toBe(600_000);

        await intervals[0]!.fn();
        expect(dueCalls).toHaveLength(0);
        expect(syncCalls).toHaveLength(0);

        for (let expected = 1; expected <= 3; expected++) {
          tickIdx = expected;
          const tick = intervals[0]!.fn();
          if (expected === 1) {
            await Promise.resolve();
            expect(syncCalls).toHaveLength(0);
            expect(intervals[0]!.fn()).toBeUndefined();
            release();
          }
          await tick;
          expect(syncCalls).toHaveLength(expected);
          expect(syncCalls[expected - 1]!.deadline).toBe(wall() + IDLE_UPKEEP_BUDGET_MS);
        }
        expect(remaining()).toBe(0);

        tickIdx = 4;
        await intervals[0]!.fn();
        expect(syncCalls).toHaveLength(3);
        expect(dueCalls).toHaveLength(4);

        expect(intervals).toHaveLength(1);

        expect(cycleCalls).toBe(0);
        expect(archiveCalls).toBe(0);
        expect(listSourcesCalls).toBe(0);
        expect(await engine.getConfig(MAINTENANCE_LAST_RUN_KEY)).toBe(beforeRecord);
      } finally {
        timer.stop();
        engine.listAllSources = origListSources;
      }
      expect(cleared).toBe(1);
    });

    test('multi-slice drain via unbudgeted runUnattendedMaintenance: usual round finishes, subsequent ticks drain episodes-only with finite 12s deadline', async () => {
      const { service, syncCalls, remaining } = makeSliceService(3);
      let cycleCalls = 0;
      let archiveCalls = 0;
      const noopCycle = (async () => { cycleCalls++; return { status: 'ok', phases: [] } as unknown as CycleReport; }) as never;
      const spyArchive = async () => { archiveCalls++; return { status: 'skipped' as const, code: 'archive_off', message: 'off' }; };

      const first = await runUnattendedMaintenance(engine, {
        runner: 'cli',
        now: () => BASE_NOW,
        wallNow: () => BASE_WALL,
        providers: KEYLESS,
        cycle: noopCycle,
        archive: spyArchive,
        episodes: service,
      });
      expect(first.status).toBe('ran');
      expect(first.exit).toBe(0);
      expect(first.record?.cursor).toBeNull();
      expect(first.record?.steps.map((s) => s.name)).toContain(EPISODES_STEP_NAME);
      expect(first.record?.steps.at(-1)).toEqual({ name: 'checkpoint', scope: 'global', status: 'ok' });
      expect(first.episodes).toMatchObject({ due: true, ran: true, more: true, code: 'ok', deadline: BASE_WALL + EPISODES_SLICE_BUDGET_MS });
      expect(syncCalls).toHaveLength(1);
      expect(archiveCalls).toBe(0);
      const cyclesAfterFirst = cycleCalls;
      expect(cyclesAfterFirst).toBeGreaterThan(0);
      const savedRecord = await engine.getConfig(MAINTENANCE_LAST_RUN_KEY);

      const second = await runUnattendedMaintenance(engine, {
        runner: 'cli',
        now: () => new Date(BASE_NOW.getTime() + 10 * 60_000),
        wallNow: () => BASE_WALL + 600_000,
        providers: KEYLESS,
        cycle: noopCycle,
        archive: spyArchive,
        episodes: service,
      });
      expect(second).toMatchObject({ status: 'ran', exit: 0, episodes: { due: true, ran: true, more: true, code: 'ok', deadline: BASE_WALL + 600_000 + EPISODES_SLICE_BUDGET_MS } });
      expect(second.record).toBeUndefined();

      const third = await runUnattendedMaintenance(engine, {
        runner: 'cli',
        now: () => new Date(BASE_NOW.getTime() + 20 * 60_000),
        wallNow: () => BASE_WALL + 1_200_000,
        providers: KEYLESS,
        cycle: noopCycle,
        archive: spyArchive,
        episodes: service,
      });
      expect(third).toMatchObject({ status: 'ran', exit: 0, episodes: { due: true, ran: true, more: false, code: 'ok', deadline: BASE_WALL + 1_200_000 + EPISODES_SLICE_BUDGET_MS } });
      expect(remaining()).toBe(0);

      const fourth = await runUnattendedMaintenance(engine, {
        runner: 'cli',
        now: () => new Date(BASE_NOW.getTime() + 30 * 60_000),
        wallNow: () => BASE_WALL + 1_800_000,
        providers: KEYLESS,
        cycle: noopCycle,
        archive: spyArchive,
        episodes: service,
      });
      expect(fourth.status).toBe('not_due');
      expect(syncCalls).toHaveLength(3);
      expect(cycleCalls).toBe(cyclesAfterFirst);
      expect(archiveCalls).toBe(0);
      expect(await engine.getConfig(MAINTENANCE_LAST_RUN_KEY)).toBe(savedRecord);
    });

    test('no foreground blocking: active foreground window skips tick, mid-check foreground abort cancels sync, and remaining idle budget clips deadline', async () => {
      await seedRecentUpkeep(engine, BASE_NOW);
      const { service, dueCalls, syncCalls } = makeSliceService(2);
      const intervals: Array<() => void | Promise<unknown>> = [];

      let tick = BASE_WALL;
      const timer = armIdleUpkeep(engine, {
        wallNow: () => tick,
        intervalMs: 600_000,
        setInterval: (fn) => { intervals.push(fn); return 1; },
        clearInterval: () => {},
        upkeep: (e, signal, retryParked) => runIdleUpkeep(e, {
          runner: 'serve',
          signal,
          retryParked,
          now: () => BASE_NOW,
          wallNow: () => BASE_WALL,
          providers: KEYLESS,
          episodes: service,
        }),
      });

      try {
        await intervals[0]!();

        const finishReq = beginForegroundRequest(() => tick);
        await intervals[0]!();
        expect(dueCalls).toHaveLength(0);
        expect(syncCalls).toHaveLength(0);
        finishReq();
        tick += 600_000;

        await intervals[0]!();
        expect(dueCalls).toHaveLength(0);
        expect(syncCalls).toHaveLength(0);

        await intervals[0]!();
        expect(syncCalls).toHaveLength(1);
      } finally {
        timer.stop();
      }

      const ctrl = new AbortController();
      let syncLaunched = 0;
      const racingService: EpisodesService = {
        async episodesDue() {
          ctrl.abort();
          return true;
        },
        async syncDueEpisodes() {
          syncLaunched++;
          return { more: false, code: 'ok' };
        },
      };
      const abortedOutcome = await runIdleUpkeep(engine, {
        runner: 'serve',
        signal: ctrl.signal,
        now: () => BASE_NOW,
        wallNow: () => BASE_WALL,
        providers: KEYLESS,
        episodes: racingService,
      });
      expect(abortedOutcome).toBeNull();
      expect(syncLaunched).toBe(0);

      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'maintenance.%'");
      let fakeClock = BASE_WALL;
      const clipped = makeSliceService(1);
      const outcome = await runIdleUpkeep(engine, {
        runner: 'serve',
        signal: quietSignal(),
        budgetMs: 3_000,
        now: () => BASE_NOW,
        wallNow: () => fakeClock,
        providers: KEYLESS,
        episodes: clipped.service,
        cycle: async () => {
          fakeClock += 700;
          return { status: 'ok', phases: [] } as unknown as CycleReport;
        },
      });
      expect(outcome?.status).toBe('ran');
      expect(clipped.syncCalls).toHaveLength(1);
      expect(clipped.syncCalls[0]!.deadline).toBe(BASE_WALL + 3_000);
      expect(fakeClock).toBeGreaterThan(BASE_WALL);
    });

    test('disabled parity: episodesDue=false adds no step or writes; maintenance.auto=false skips before calling episodesDue', async () => {
      const beforeRecord = await seedRecentUpkeep(engine, BASE_NOW);
      const disabled = makeSliceService(0);

      const logs: string[] = [];
      expect(await runIdleUpkeep(engine, {
        runner: 'serve',
        signal: quietSignal(),
        now: () => BASE_NOW,
        providers: KEYLESS,
        episodes: disabled.service,
        log: (l) => logs.push(l),
      })).toBeNull();
      expect(logs).toEqual([]);
      expect(disabled.syncCalls).toHaveLength(0);
      expect(await engine.getConfig(MAINTENANCE_LAST_RUN_KEY)).toBe(beforeRecord);

      const notDue = await runUnattendedMaintenance(engine, {
        runner: 'cli',
        now: () => BASE_NOW,
        providers: KEYLESS,
        episodes: disabled.service,
      });
      expect(notDue.status).toBe('not_due');
      expect(disabled.syncCalls).toHaveLength(0);

      const dueRound = await runUnattendedMaintenance(engine, {
        runner: 'cli',
        now: () => new Date(BASE_NOW.getTime() + UPKEEP_INTERVAL_MS + HOUR),
        providers: KEYLESS,
        cycle: async () => ({ status: 'ok', phases: [] }) as unknown as CycleReport,
        episodes: disabled.service,
      });
      expect(dueRound.status).toBe('ran');
      expect(dueRound.record?.steps.map((s) => s.name)).not.toContain(EPISODES_STEP_NAME);
      expect(dueRound.episodes).toBeUndefined();
      expect(disabled.syncCalls).toHaveLength(0);

      await engine.setConfig(MAINTENANCE_AUTO_KEY, 'false');
      const active = makeSliceService(2);
      expect(await runIdleUpkeep(engine, {
        runner: 'serve',
        signal: quietSignal(),
        now: () => BASE_NOW,
        providers: KEYLESS,
        episodes: active.service,
      })).toBeNull();
      const skipped = await runUnattendedMaintenance(engine, {
        runner: 'cli',
        now: () => BASE_NOW,
        providers: KEYLESS,
        episodes: active.service,
      });
      expect(skipped).toMatchObject({ status: 'skipped', exit: 0, code: 'maintenance_disabled' });
      expect(active.dueCalls).toHaveLength(0);
      expect(active.syncCalls).toHaveLength(0);
    });

    test('autopilot-owner: fresh autopilot.last_global_at keeps idle upkeep and unattended maintenance out of episodes; stale stamp lets them resume', async () => {
      const beforeRecord = await seedRecentUpkeep(engine, BASE_NOW);
      await engine.setConfig('autopilot.last_global_at', new Date(BASE_NOW.getTime() - HOUR).toISOString());
      const active = makeSliceService(2);

      expect(await runIdleUpkeep(engine, {
        runner: 'serve',
        signal: quietSignal(),
        now: () => BASE_NOW,
        providers: KEYLESS,
        episodes: active.service,
      })).toBeNull();
      expect(active.dueCalls).toHaveLength(0);
      expect(active.syncCalls).toHaveLength(0);
      expect(await engine.getConfig(MAINTENANCE_LAST_RUN_KEY)).toBe(beforeRecord);

      const skipped = await runUnattendedMaintenance(engine, {
        runner: 'cli',
        now: () => BASE_NOW,
        providers: KEYLESS,
        episodes: active.service,
      });
      expect(skipped).toMatchObject({ status: 'skipped', exit: 0, code: 'maintenance_owned_by_autopilot' });
      expect(active.dueCalls).toHaveLength(0);
      expect(active.syncCalls).toHaveLength(0);

      await engine.setConfig('autopilot.last_global_at', new Date(BASE_NOW.getTime() - 72 * HOUR).toISOString());
      const resumed = await runIdleUpkeep(engine, {
        runner: 'serve',
        signal: quietSignal(),
        now: () => BASE_NOW,
        wallNow: () => BASE_WALL,
        providers: KEYLESS,
        episodes: active.service,
      });
      expect(resumed).toMatchObject({ status: 'ran', exit: 0, episodes: { due: true, ran: true, more: true, code: 'ok' } });
      expect(active.syncCalls).toHaveLength(1);
    });

    test('errors thrown by syncDueEpisodes are sanitized (no canary leak) and never fail maintenance', async () => {
      await seedRecentUpkeep(engine, BASE_NOW);
      const canary = 'CANARY_PRODUCER_SECRET_PAYLOAD_9911';
      const throwing: EpisodesService = {
        async episodesDue() { return true; },
        async syncDueEpisodes() { throw new Error(`raw gateway stderr: ${canary}`); },
      };
      const logs: string[] = [];
      const outcome = await runIdleUpkeep(engine, {
        runner: 'serve',
        signal: quietSignal(),
        now: () => BASE_NOW,
        wallNow: () => BASE_WALL,
        providers: KEYLESS,
        episodes: throwing,
        log: (l) => logs.push(l),
      });
      expect(outcome).toMatchObject({ status: 'ran', exit: 0, code: 'episodes_sync_failed', episodes: { due: true, ran: true, more: false, code: 'episodes_sync_failed' } });
      const combined = JSON.stringify({ outcome, logs });
      expect(combined).not.toContain(canary);
    });
  });

  describe('Path 2: autopilot dispatch tick', () => {
    function stubHealthyBrain(target: BrainEngine): { reads: () => number; restore: () => void } {
      let reads = 0;
      const orig = Object.getPrototypeOf(target).getHealth as BrainEngine['getHealth'];
      Object.defineProperty(target, 'getHealth', {
        configurable: true,
        value: async function () {
          reads++;
          return {
            brain_score: 100,
            page_count: 2,
            chunk_count: 2,
            embedded_chunk_count: 2,
            stale_pages: 0,
            orphan_pages: 0,
            link_count: 2,
            timeline_event_count: 0,
            broken_link_count: 0,
            unlinked_mentions: 0,
            embed_coverage: 1,
            link_density: 1,
          };
        },
      });
      return {
        reads: () => reads,
        restore: () => {
          delete (target as unknown as Record<string, unknown>).getHealth;
          void orig;
        },
      };
    }

    test('multi-slice automatic drain across sleeping healthy ticks with archive off, fresh autopilot ownership, and zero unrelated jobs', async () => {
      await engine.setConfig('autopilot.last_global_at', new Date(BASE_NOW.getTime() - HOUR).toISOString());
      const { service, dueCalls, syncCalls, remaining } = makeSliceService(3);
      const healthSpy = stubHealthyBrain(engine);
      const initialFullAt = Date.now();
      const state = { lastFullCycleAt: initialFullAt, freshnessHeads: new Map<string, string>() } as never;

      try {
        await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
          expect(await runIdleUpkeep(engine, {
            runner: 'serve',
            signal: quietSignal(),
            now: () => BASE_NOW,
            providers: KEYLESS,
            episodes: service,
          })).toMatchObject({ status: 'skipped', exit: 0, code: 'maintenance_owned_by_autopilot' });
          expect(dueCalls).toHaveLength(0);
          expect(syncCalls).toHaveLength(0);

          for (let i = 1; i <= 3; i++) {
            const wallAt = BASE_WALL + i * 60_000;
            const { value, stderr } = await capturedOutput(() => dispatchAutopilotTick(engine, state, {
              repoPath: '',
              baseInterval: 300,
              jsonMode: true,
              episodes: service,
              now: () => BASE_NOW,
              wallNow: () => wallAt,
            }));
            expect(value.cycleOk).toBe(true);
            const events = stderr.flatMap((chunk) => chunk.trim().split('\n')).filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
            expect(events.some((e) => e.event === 'skip_healthy')).toBe(true);
            expect(events.find((e) => e.event === 'episodes_sync')).toEqual({
              event: 'episodes_sync',
              code: 'ok',
              more: i < 3,
            });
            expect(events.some((e) => e.event === 'transcript_archive')).toBe(false);
            expect(syncCalls).toHaveLength(i);
            expect(syncCalls[i - 1]!.deadline).toBe(wallAt + EPISODES_SLICE_BUDGET_MS);
          }

          expect(remaining()).toBe(0);
          expect(healthSpy.reads()).toBe(3);

          const { value: tick4, stderr: stderr4 } = await capturedOutput(() => dispatchAutopilotTick(engine, state, {
            repoPath: '',
            baseInterval: 300,
            jsonMode: true,
            episodes: service,
            now: () => BASE_NOW,
            wallNow: () => BASE_WALL + 240_000,
          }));
          expect(tick4.cycleOk).toBe(true);
          expect(syncCalls).toHaveLength(3);
          expect(dueCalls).toHaveLength(4);
          expect(stderr4.join('')).not.toContain('episodes_sync');
          expect((state as { lastFullCycleAt: number }).lastFullCycleAt).toBe(initialFullAt);

          const [{ n }] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM minion_jobs');
          expect(n).toBe(0);
        });
      } finally {
        healthSpy.restore();
      }
    }, 60_000);

    test('disabled parity, short baseInterval clipping, pause marker, and sanitized error handling on autopilot dispatch', async () => {
      const healthSpy = stubHealthyBrain(engine);
      const state = { lastFullCycleAt: Date.now(), freshnessHeads: new Map<string, string>() } as never;

      try {
        await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
          const disabled = makeSliceService(0);
          const { value, stderr, stdout } = await capturedOutput(() => dispatchAutopilotTick(engine, state, {
            repoPath: '',
            baseInterval: 300,
            jsonMode: true,
            episodes: disabled.service,
            now: () => BASE_NOW,
            wallNow: () => BASE_WALL,
          }));
          expect(value.cycleOk).toBe(true);
          expect(disabled.dueCalls).toHaveLength(1);
          expect(disabled.syncCalls).toHaveLength(0);
          expect(stderr.join('') + stdout.join('')).not.toContain('episodes_sync');

          const shortSvc = makeSliceService(1);
          await capturedOutput(() => dispatchEpisodesSync(engine, {
            baseInterval: 5,
            jsonMode: true,
            episodes: shortSvc.service,
            now: () => BASE_NOW,
            wallNow: () => BASE_WALL,
          }));
          expect(shortSvc.syncCalls).toEqual([{ slice: 1, now: BASE_NOW, deadline: BASE_WALL + 5_000 }]);

          const canary = 'CANARY_AUTOPILOT_PAYLOAD_7733';
          const failing: EpisodesService = {
            async episodesDue() { return true; },
            async syncDueEpisodes() { throw new Error(`leaked: ${canary}`); },
          };
          const { value: errTick, stderr: errStderr, stdout: errStdout } = await capturedOutput(() => dispatchAutopilotTick(engine, state, {
            repoPath: '',
            baseInterval: 300,
            jsonMode: true,
            episodes: failing,
            now: () => BASE_NOW,
            wallNow: () => BASE_WALL,
          }));
          expect(errTick.cycleOk).toBe(true);
          expect(errStderr.join('') + errStdout.join('')).not.toContain(canary);
          expect(errStderr.join('')).toContain('"code":"episodes_sync_failed"');

          const pausePath = autopilotPausedMarkerPath();
          mkdirSync(dirname(pausePath), { recursive: true });
          writeFileSync(pausePath, 'manual pause');
          try {
            const pausedSvc = makeSliceService(2);
            await dispatchEpisodesSync(engine, {
              baseInterval: 300,
              jsonMode: true,
              episodes: pausedSvc.service,
              now: () => BASE_NOW,
              wallNow: () => BASE_WALL,
            });
            expect(pausedSvc.dueCalls).toHaveLength(0);
            expect(pausedSvc.syncCalls).toHaveLength(0);
          } finally {
            rmSync(pausePath, { force: true });
          }
        });
      } finally {
        healthSpy.restore();
      }
    }, 60_000);
  });
});
