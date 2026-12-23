/**
 * The one in-process scheduler for the automatic facts drain (drain.ts), used
 * by stdio `gbrain serve` and `gbrain serve --http`. Its own unref'd timer
 * (never the 3-second idle maintenance sweep) ticks every 10 minutes; a tick
 * runs one bounded drain when the owner saw no foreground activity since the
 * previous tick, or when 30 minutes passed since the last run, so sustained
 * MCP traffic still gets a run at least every 30 minutes. At most one run is
 * in flight; `stop()` aborts it (the signal reaches the job handler) and
 * waits a bounded time for it to settle. A tick the owner vetoes (`canRun`,
 * e.g. while a delegated sync owns the event loop) is skipped, so the
 * 30-minute bound excludes an uninterrupted delegated sync. `GBRAIN_SWEEP=0`
 * turns the scheduler off (no timer registered and ticks no-op).
 *
 * #13122: when a sync or connector run in this process queues a job, one extra
 * run starts a few seconds later (`nudgeMs`), so its facts do not wait for a
 * quiet tick. While the owner vetoes it, or a run is in flight, it is re-armed.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrainEngine } from '../engine.ts';
import { OwnerShutdown } from '../abort-signals.ts';
import { onFactsJobQueued, setFactsDrainOff } from './drain-signal.ts';
import { runFactsDrain, type FactsDrainOwner, type FactsDrainRunResult } from './drain.ts';

export const FACTS_DRAIN_TICK_MS = 10 * 60_000;
export const FACTS_DRAIN_MAX_GAP_MS = 30 * 60_000;
/** Delay between a job queued in this process and the extra run: long enough for the rest of that sync's pages to queue. */
export const FACTS_DRAIN_NUDGE_MS = 5_000;
/** A nudge vetoed for longer than this is left to the regular tick. */
const NUDGE_MAX_REARMS = 60;
const STOP_SETTLE_MS = 5_000;

export interface FactsDrainSchedulerOpts {
  owner: FactsDrainOwner;
  /** Optional host env for the GBRAIN_SWEEP=0 kill switch (callers in src/commands pass process.env or skip starting). */
  env?: Record<string, string | undefined>;
  tickMs?: number;
  maxGapMs?: number;
  nudgeMs?: number;
  wallClockMs?: number;
  /** Epoch ms of the owner's last foreground activity; omitted = always quiet. */
  lastActivityAt?: () => number;
  /** Owner veto for this tick (delegated sync running, engine degraded, shutting down). */
  canRun?: () => boolean | Promise<boolean>;
  setInterval?: (fn: () => unknown, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  now?: () => number;
  log?: (line: string) => void;
  /** Test seam: replaces runFactsDrain. */
  run?: (engine: BrainEngine, opts: { owner: FactsDrainOwner; signal: AbortSignal; wallClockMs?: number; log?: (line: string) => void }) => Promise<FactsDrainRunResult>;
}

export interface FactsDrainScheduler {
  /** Run one tick's decision now (tests and owners that want an early check). */
  tick(): Promise<FactsDrainRunResult | null>;
  stop(): Promise<void>;
  readonly running: boolean;
}

export function startFactsDrainScheduler(engine: BrainEngine, opts: FactsDrainSchedulerOpts): FactsDrainScheduler {
  const tickMs = opts.tickMs ?? FACTS_DRAIN_TICK_MS;
  const maxGapMs = opts.maxGapMs ?? FACTS_DRAIN_MAX_GAP_MS;
  const now = opts.now ?? Date.now;
  const run = opts.run ?? runFactsDrain;
  const enabled = engine.kind === 'pglite' && opts.env?.GBRAIN_SWEEP !== '0';
  setFactsDrainOff(engine, !enabled);
  const abort = new AbortController();
  let lastRunAt = now();
  let lastTickAt = now();
  let inflight: Promise<FactsDrainRunResult | null> | null = null;
  let stopped = false;

  const start = async (at: number): Promise<{ run: Promise<FactsDrainRunResult | null> } | null> => {
    try {
      if (opts.canRun && !(await opts.canRun())) return null;
    } catch {
      return null;
    }
    if (stopped || inflight) return null;
    lastRunAt = at;
    inflight = run(engine, { owner: opts.owner, signal: abort.signal, wallClockMs: opts.wallClockMs, ...(opts.log ? { log: opts.log } : {}) })
      .catch(() => null)
      .finally(() => { inflight = null; });
    return { run: inflight };
  };

  const tick = async (): Promise<FactsDrainRunResult | null> => {
    if (stopped || inflight || !enabled) return null;
    const at = now();
    const previousTick = lastTickAt;
    lastTickAt = at;
    const quiet = (opts.lastActivityAt?.() ?? 0) < previousTick;
    if (!quiet && at - lastRunAt < maxGapMs) return null;
    return (await start(at))?.run ?? null;
  };

  // The signal fires inside the sync that queued the job; the run must not inherit that sync's worktree lock or caller context.
  const inOwnerContext = AsyncLocalStorage.snapshot();
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  const armNudge = (rearmsLeft: number): void => {
    if (stopped || nudgeTimer !== null) return;
    nudgeTimer = inOwnerContext(() => setTimeout(async () => {
      nudgeTimer = null;
      if (!(await start(now())) && rearmsLeft > 0) armNudge(rearmsLeft - 1);
    }, opts.nudgeMs ?? FACTS_DRAIN_NUDGE_MS));
    nudgeTimer.unref?.();
  };
  const stopListening = enabled ? onFactsJobQueued(engine, () => armNudge(NUDGE_MAX_REARMS)) : null;

  const set = opts.setInterval ?? ((fn: () => unknown, ms: number) => setInterval(fn, ms));
  const clear = opts.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const handle = enabled ? set(() => tick(), tickMs) : null;
  (handle as { unref?: () => void } | null)?.unref?.();

  return {
    tick,
    get running() { return inflight !== null; },
    async stop() {
      if (stopped) return;
      stopped = true;
      stopListening?.();
      if (nudgeTimer !== null) clearTimeout(nudgeTimer);
      if (handle !== null) clear(handle);
      abort.abort(new OwnerShutdown('shutdown'));
      const current = inflight;
      if (!current) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([current, new Promise(resolve => { timer = setTimeout(resolve, STOP_SETTLE_MS); timer.unref?.(); })]);
      clearTimeout(timer);
    },
  };
}
