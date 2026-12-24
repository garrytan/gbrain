/**
 * #14386: what `gbrain autopilot` remembers about ending itself. A cycle that froze in synchronous code can only be
 * ended with SIGKILL, from the thread in `src/commands/autopilot-watch.ts`, which first appends the step to the stops
 * file. A finished cycle clears the file. Three stops in a row at the same step mean that starting again does not help:
 * the next start notes in the same file why autopilot is off, so launchd or systemd cannot run into the freeze forever.
 * The file names the GBrain version; another version tries again, because that is how such a freeze gets fixed. It is
 * kept apart from the operator's pause, which no version clears and which job workers obey too.
 */
import { readFileSync, unlinkSync } from 'node:fs';
import { atomicWriteFileSync } from './atomic-write.ts';
import { autopilotStopsPath } from './autopilot-paths.ts';
import { VERSION } from '../version.ts';

export const STOPS_BEFORE_OFF = 3;

/** `steps`: where it had to be ended since the last finished cycle, oldest first. `off`: why it does not run any more. */
interface StopsRecord { version: string; steps: string[]; off?: string }

function readStops(): StopsRecord | null {
  try {
    const record = JSON.parse(readFileSync(autopilotStopsPath(), 'utf-8')) as Partial<StopsRecord> | null;
    if (!record || !Array.isArray(record.steps)) return null;
    return { version: String(record.version), steps: record.steps.map(String), ...(typeof record.off === 'string' ? { off: record.off } : {}) };
  } catch { /* silent-read-ok: no file, or a damaged one, means that no stops are known */ return null; }
}

export function clearAutopilotStops(): void {
  try { unlinkSync(autopilotStopsPath()); } catch { /* not there */ }
}

/** Why autopilot is off by its own decision, or null. */
export function autopilotSelfStop(): string | null {
  return readStops()?.off ?? null;
}

/** At the daemon's start: why it has to stay off, or null when it may run. */
export function settleAutopilotStops(log: (line: string) => void): string | null {
  const record = readStops();
  if (!record) return null;
  if (record.version !== VERSION) {
    if (record.off) log(`[autopilot] trying again with gbrain ${VERSION}. Before: ${record.off}`);
    clearAutopilotStops();
    return null;
  }
  if (record.off) return record.off;
  const last = record.steps.slice(-STOPS_BEFORE_OFF);
  if (last.length < STOPS_BEFORE_OFF || new Set(last).size > 1) return null;
  const off = `autopilot turned itself off at ${new Date().toISOString()} (gbrain ${VERSION}): it froze ${STOPS_BEFORE_OFF} times in a row at the step ${last[0]} and had to be ended each time.`;
  atomicWriteFileSync(autopilotStopsPath(), JSON.stringify({ ...record, off }), { mode: 0o600 });
  return off;
}
