/**
 * #14386: what `gbrain autopilot` remembers about ending itself. A cycle that froze in synchronous code can only be
 * ended with SIGKILL, from the thread in `src/commands/autopilot-watch.ts`, which first appends the step to the stops
 * file. A finished cycle clears the file. Three stops in a row at the same step mean that starting again does not help:
 * the next start turns them into an operator pause, so launchd or systemd cannot run into the freeze forever. The pause
 * names the GBrain version; another version tries again, because that is how such a freeze gets fixed.
 */
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { autopilotOperatorPauseMarkerPath, autopilotStopsPath } from './autopilot-paths.ts';
import { VERSION } from '../version.ts';

export const STOPS_BEFORE_OFF = 3;
const SELF_STOPPED = 'autopilot turned itself off';

const read = (path: string): string | null => { try { return readFileSync(path, 'utf-8').trim(); } catch { /* silent-read-ok: no file means no stops and no pause */ return null; } };
const remove = (path: string): void => { try { unlinkSync(path); } catch { /* not there */ } };

/** The steps of the stops since the last finished cycle, oldest first; none when this version recorded none. */
function stoppedSteps(): string[] {
  try {
    const record = JSON.parse(read(autopilotStopsPath()) ?? 'null') as { version?: unknown; steps?: unknown } | null;
    if (record?.version !== VERSION || !Array.isArray(record.steps)) return [];
    return record.steps.map(String);
  } catch { return []; }
}

export function clearAutopilotStops(): void { remove(autopilotStopsPath()); }

/** Why autopilot is off by its own decision, or null. */
export function autopilotSelfStop(): string | null {
  const pause = read(autopilotOperatorPauseMarkerPath());
  return pause?.startsWith(SELF_STOPPED) ? pause : null;
}

/** At the daemon's start: why it has to stay off, or null when it may run. */
export function settleAutopilotStops(log: (line: string) => void): string | null {
  const off = autopilotSelfStop();
  if (off?.includes(`(gbrain ${VERSION})`)) return off;
  if (off) {
    log(`[autopilot] trying again with gbrain ${VERSION}. Before: ${off}`);
    remove(autopilotOperatorPauseMarkerPath());
  }
  const last = stoppedSteps().slice(-STOPS_BEFORE_OFF);
  if (last.length < STOPS_BEFORE_OFF || new Set(last).size > 1 || read(autopilotOperatorPauseMarkerPath()) !== null) return null;
  const reason = `${SELF_STOPPED} at ${new Date().toISOString()} (gbrain ${VERSION}): it froze ${STOPS_BEFORE_OFF} times in a row at the step ${last[0]} and had to be ended each time.`;
  writeFileSync(autopilotOperatorPauseMarkerPath(), `${reason}\n`, { mode: 0o600 });
  clearAutopilotStops();
  return reason;
}
