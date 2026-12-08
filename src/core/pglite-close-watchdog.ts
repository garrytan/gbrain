/** Close-watchdog budget calculation shared with the PGLite lifecycle. */
import { MAX_TIMER_DELAY_MS, SINK_DRAIN_TIMEOUT_MS } from './background-work.ts';

export interface PgliteCloseWatchdogSettings {
  watchdogMs?: string;
  graceMs?: string;
  sinkCount: number;
  closeTimeoutMs: number;
}

export interface PgliteCloseWatchdogBudget {
  deadlineMs: number;
  graceMs: number;
  warnings: ReadonlyArray<readonly [key: string, message: string]>;
}

/** Maps explicit lifecycle settings to a watchdog budget without reading process state. */
export function pgliteCloseWatchdogMs(settings: PgliteCloseWatchdogSettings): PgliteCloseWatchdogBudget {
  const rawStr = settings.watchdogMs;
  if (rawStr === undefined || rawStr === '') return { deadlineMs: 0, graceMs: 0, warnings: [] }; // OFF (default)
  const raw = Number(rawStr);
  if (!Number.isFinite(raw)) {
    return { deadlineMs: 0, graceMs: 0, warnings: [[
      'pglite-close-watchdog-env-invalid',
      `[pglite] GBRAIN_PGLITE_CLOSE_WATCHDOG_MS=${rawStr} is not a number — the disconnect watchdog is OFF, not armed. Use milliseconds (e.g. 30000).`,
    ]] };
  }
  if (raw <= 0) return { deadlineMs: 0, graceMs: 0, warnings: [] }; // deliberate off
  const floor = Math.min(
    MAX_TIMER_DELAY_MS,
    Math.max(5000, settings.sinkCount * SINK_DRAIN_TIMEOUT_MS + settings.closeTimeoutMs + 2000),
  );
  const deadlineMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(floor, Math.floor(raw)));
  const warnings: Array<readonly [string, string]> = [];
  if (deadlineMs > raw) {
    // Keyed by the computed deadline: in a long-lived daemon the floor GROWS
    // as sinks register lazily, and the warn must re-fire when the effective
    // deadline changes — otherwise the attribution surface lies about when
    // the kill will land (#4284 red-team).
    warnings.push([
      `pglite-close-watchdog-floor:${deadlineMs}`,
      `[pglite] GBRAIN_PGLITE_CLOSE_WATCHDOG_MS=${raw} is below this process's safe floor (drain budget + close timeout) — clamped up to ${deadlineMs}ms so a healthy slow teardown is never killed.`,
    ]);
  }
  let graceMs = 30_000;
  const rawGraceStr = settings.graceMs;
  if (rawGraceStr !== undefined && rawGraceStr !== '') {
    const g = Number(rawGraceStr);
    if (Number.isFinite(g) && g >= 0) {
      graceMs = Math.min(MAX_TIMER_DELAY_MS, Math.floor(g)); // explicit 0 = SIGKILL at deadline
    } else {
      warnings.push([
        'pglite-close-watchdog-grace-env-invalid',
        `[pglite] Ignoring invalid GBRAIN_PGLITE_CLOSE_WATCHDOG_GRACE_MS=${rawGraceStr}; using default 30000ms.`,
      ]);
    }
  }
  return { deadlineMs, graceMs, warnings };
}
