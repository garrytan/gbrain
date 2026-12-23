/**
 * Refusal counts of the warm CLI socket, for doctor `cli_socket_refusals`. A refused CLI call takes its cold path,
 * several times slower, so a caller whose environment drifted from the serve's pays that on every call. The serve
 * counts each refusal by the identity part that differed (never its value) and keeps the counts in
 * `<run dir>/cli-socket-refusals.json` (0600, written at most once per FLUSH_MS and when the serve closes); doctor
 * reads that file. A serve starts its own count as it opens the socket, so the file never holds an earlier serve's.
 * Best-effort: a write that fails is retried at the next refusal and never affects an answer.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPidAlive } from '../autopilot-lock.ts';
import { processStartTime } from '../pglite-lock.ts';

export const REFUSALS_FILE = 'cli-socket-refusals.json';
const FLUSH_MS = 5_000;

export interface RefusalPart { count: number; first_at: string; last_at: string }
/** `pid_start`: the kernel's start time of `pid` (null where the platform does not say), so another process that got the same pid is told apart. */
export interface RefusalRecord { v: 1; pid: number; pid_start?: string | null; started_at: string; parts: Record<string, RefusalPart> }

export interface RefusalCounter { record(part: string): void; flush(): void; /** Replaces an earlier serve's file with this serve's empty count. */ reset(): void }

export function refusalCounter(dir: string, now: () => Date = () => new Date()): RefusalCounter {
  const state: RefusalRecord = { v: 1, pid: process.pid, pid_start: processStartTime(process.pid), started_at: now().toISOString(), parts: {} };
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!dirty) return;
    const path = join(dir, REFUSALS_FILE);
    try {
      writeFileSync(`${path}.tmp`, JSON.stringify(state) + '\n', { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
      dirty = false;
    } catch { /* retried at the next refusal */ }
  };
  return {
    record(part) {
      const at = now().toISOString();
      const entry = state.parts[part];
      state.parts[part] = entry ? { ...entry, count: entry.count + 1, last_at: at } : { count: 1, first_at: at, last_at: at };
      dirty = true;
      if (!timer) { timer = setTimeout(flush, FLUSH_MS); timer.unref(); }
    },
    flush,
    reset() { dirty = true; flush(); },
  };
}

/** The running serve's counts, or null when the serve that wrote them has exited or none did (or the file is unreadable). */
export function readRefusals(dir: string): RefusalRecord | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, REFUSALS_FILE), 'utf8')) as RefusalRecord;
    if (value?.v !== 1 || typeof value.parts !== 'object' || value.parts === null || !isPidAlive(value.pid)) return null;
    if (value.pid_start && value.pid_start !== (processStartTime(value.pid) ?? value.pid_start)) return null;
    return value;
  } catch {
    return null;
  }
}
