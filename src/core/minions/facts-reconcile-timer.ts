import { autopilotPaused } from '../autopilot-paths.ts';
import type { BrainEngine } from '../engine.ts';
import { isRetryableConnError } from '../retry-matcher.ts';
import { type LocalConfigurationError, isLocalConfigurationError } from './configuration-error.ts';

const DEFAULT_FACTS_RECONCILE_INTERVAL_MS = 60_000;
let intervalOverrideForTests: number | null = null;

/** Test-only override for the background durable facts reconcile cadence; pass null to restore default. */
export function __setFactsReconcileIntervalForTests(ms: number | null): void {
  intervalOverrideForTests = ms !== null && Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

export interface FactsReconcileTimerHandle {
  stop(): Promise<void>;
}

/**
 * Starts the recursive non-overlapping durable facts coverage reconcile timer.
 * Active ONLY on default-queue workers that registered a 'facts-absorb' handler,
 * and stays strictly quiescent during shutdown, configuration errors, or autopilot/migration pause.
 * Recovers only pages a write marked for extraction (#13320): `includeRevisionDrift` also finds pages the user left out
 * (`gbrain import`, `sync --no-extract`, a sync past the 50-page limit), and each one is a paid call.
 */
export function startFactsReconcileTimer(
  engine: BrainEngine,
  opts: {
    queue: string;
    hasFactsAbsorb: boolean;
    isRunning: () => boolean;
    onConfigError: (err: LocalConfigurationError) => void;
    onConnError: (err: unknown) => Promise<void>;
  },
): FactsReconcileTimerHandle | null {
  const intervalMs = intervalOverrideForTests ?? DEFAULT_FACTS_RECONCILE_INTERVAL_MS;
  if (intervalMs <= 0 || opts.queue !== 'default' || !opts.hasFactsAbsorb) return null;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  let stopped = false;

  const shouldStop = (): boolean => stopped || !opts.isRunning() || autopilotPaused();

  const schedule = () => {
    if (stopped || !opts.isRunning()) return;
    timer = setTimeout(() => {
      timer = null;
      if (shouldStop()) {
        if (!stopped && opts.isRunning()) schedule();
        return;
      }
      inFlight = (async () => {
        try {
          const { reconcileDueFactsPages } = await import('../facts/durable-coverage.ts');
          await reconcileDueFactsPages(engine, { limit: 50, shouldStop });
        } catch (e) {
          if (isLocalConfigurationError(e)) {
            opts.onConfigError(e);
          } else if (isRetryableConnError(e)) {
            await opts.onConnError(e);
          } else {
            console.error('Durable facts reconcile error:', e instanceof Error ? e.message : String(e));
          }
        } finally {
          inFlight = null;
          schedule();
        }
      })();
    }, intervalMs);
    timer.unref?.();
  };

  schedule();
  return {
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight) await inFlight.catch(() => undefined);
    },
  };
}
