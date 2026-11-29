/**
 * Criterion 5's per-brain write bar (docs/designs/RUST_ENGINE.md D26 and "Swap readiness"): how many compared writes a
 * brain needs before the swap, scaled to how much that brain writes.
 *
 *   bar = min(WRITE_BAR_CAP, max(WRITE_BAR_FLOOR, window_days x W))
 *
 * `window_days` is criterion 1's shadow minimum in force (5 days while the opt-in override applies, 14 after), and W is
 * the brain's qualifying writes a day: every call of a qualifying write member the shadow wrapper saw, sampled out or
 * compared, over the last `window_days` UTC days, divided by the days the call history covers (a history shorter than
 * the window is scaled up, never padded with zeros). Zero unexplained differences stay required; below the floor the
 * check stays closed.
 *
 * The counts come from `<shadow dir>/write-usage/YYYY-MM-DD.jsonl`, written by each serving process (attach.ts) the way
 * read usage is (usage.ts), but in a directory of its own so read coverage (criterion 2) never sees a write operation.
 * Content-free: operation names and counts only.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { flushDirectory, flushFile } from '../core/fs-durable.ts';
import { readJsonlStrict } from './ledger.ts';
import type { UsageLine } from './usage.ts';

/** The gbrain-path writes the bar counts. The sync-import members join this list when their comparison lands. */
export const QUALIFYING_WRITE_OPS: ReadonlySet<string> = new Set(['putPage', 'deletePage', 'addLink', 'addLinksBatch', 'removeLink']);

export const WRITE_BAR_CAP = 1_000;
export const WRITE_BAR_FLOOR = 100;
/** The longest window the bar reads: the default shadow minimum. */
export const WRITE_HISTORY_DAYS = 14;

const DAY_MS = 86_400_000;

export const writeUsageDir = (shadowDir: string): string => join(shadowDir, 'write-usage');

/** Appends one write-usage line. Never creates the shadow directory itself (a late flush after `stop --delete`). */
export function appendWriteUsage(shadowDir: string, line: UsageLine): void {
  if (!existsSync(shadowDir)) return;
  mkdirSync(writeUsageDir(shadowDir), { recursive: true, mode: 0o700 });
  appendFileSync(join(writeUsageDir(shadowDir), `${line.ts.slice(0, 10)}.jsonl`), JSON.stringify(line) + '\n', { mode: 0o600 });
}

/**
 * Makes the call history survive power loss: flushes the day files of the last two UTC days (an append near midnight
 * lands in the earlier one), then the history directory and the shadow directory, whose entries a first append
 * created. Throws when a flush fails. A sample is sent only after this, so a compared write is never durable while the
 * calls that set its bar are not.
 */
export function syncWriteUsage(shadowDir: string, now: Date = new Date()): void {
  const dir = writeUsageDir(shadowDir);
  if (!existsSync(dir)) return;
  for (const at of [now.getTime() - DAY_MS, now.getTime()]) {
    const file = join(dir, `${new Date(at).toISOString().slice(0, 10)}.jsonl`);
    if (existsSync(file)) flushFile(file);
  }
  flushDirectory(dir);
  flushDirectory(shadowDir);
}

/** The brain's qualifying write calls by UTC day, over every epoch. */
export interface QualifyingWrites {
  /** `YYYY-MM-DD` -> calls of a qualifying write member that day (offered: sampled-out calls included). */
  by_day: Record<string, number>;
  /** The first line of the call history, or null when no process has noted a write yet. */
  first_seen: string | null;
}

/**
 * The last WRITE_HISTORY_DAYS days of qualifying write calls; null when the history directory or one of its files
 * cannot be read whole (the bar is then missing evidence, never zero).
 */
export function readQualifyingWrites(shadowDir: string, now: Date = new Date()): QualifyingWrites | null {
  const dir = writeUsageDir(shadowDir);
  const out: QualifyingWrites = { by_day: {}, first_seen: null };
  if (!existsSync(dir)) return out;
  const oldest = new Date(now.getTime() - (WRITE_HISTORY_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
  let names: string[];
  // silent-read-ok: null is this function's documented unreadable marker; callers report the bar as missing evidence, never zero.
  try { names = readdirSync(dir); } catch { return null; }
  for (const name of names.sort()) {
    if (!name.endsWith('.jsonl')) continue;
    const lines = readJsonlStrict<UsageLine>(join(dir, name));
    if (lines === null) return null;
    for (const l of lines) {
      if (!l || typeof l.ts !== 'string' || !l.ops || typeof l.ops !== 'object') continue;
      if (out.first_seen === null || l.ts < out.first_seen) out.first_seen = l.ts;
      const day = l.ts.slice(0, 10);
      if (day < oldest) continue;
      for (const [op, u] of Object.entries(l.ops)) {
        if (!QUALIFYING_WRITE_OPS.has(op)) continue;
        out.by_day[day] = (out.by_day[day] ?? 0) + (Number(u?.offered) || 0);
      }
    }
  }
  return out;
}

export interface WriteBar {
  window_days: number;
  /** Qualifying write calls in the window. */
  writes_in_window: number;
  /** Days of call history the window holds: the window, or fewer when the history began inside it (at least 1). */
  covered_days: number;
  /** W: writes a day, `writes_in_window / covered_days`. */
  per_day: number;
  bar: number;
}

/** The bar for a `windowDays` window ending at `now` (inclusive UTC days). */
export function writeBar(history: QualifyingWrites, windowDays: number, now: Date): WriteBar {
  const window = Math.max(1, Math.round(windowDays));
  let writes = 0;
  for (let i = 0; i < window; i++) writes += history.by_day[new Date(now.getTime() - i * DAY_MS).toISOString().slice(0, 10)] ?? 0;
  const first = history.first_seen ? Date.parse(history.first_seen) : NaN;
  const span = Number.isFinite(first) ? Math.ceil((now.getTime() - first) / DAY_MS) : window;
  const covered = Math.min(window, Math.max(1, span));
  const perDay = writes / covered;
  return { window_days: window, writes_in_window: writes, covered_days: covered, per_day: perDay,
    bar: Math.min(WRITE_BAR_CAP, Math.max(WRITE_BAR_FLOOR, Math.round(window * perDay))) };
}

/** How the report states the bar: the bar, the window and how W was computed. */
export function describeWriteBar(b: WriteBar): string {
  return `bar ${b.bar} = min(${WRITE_BAR_CAP}, max(${WRITE_BAR_FLOOR}, ${b.window_days}-day window x ${b.per_day.toFixed(1)} qualifying writes a day))`
    + `; W = ${b.writes_in_window} calls of ${[...QUALIFYING_WRITE_OPS].join(', ')} over ${b.covered_days} day(s) of the brain's own call counts, sampled-out calls included`;
}

/** The writes not compared, as the status counts them (epoch-scoped) and as the call history counts them. */
export interface NotCompared { uncomparable: number; capability_missing: number }

/**
 * Why `compared` is short of the bar, for the plan: the qualifying writes of the epoch (from the call history, in the
 * days it covers), the share of them that were compared, the counts of those that cannot be, and, at that share, after
 * how many days of shadow the bar is reached. `write_bar_unreachable` when no write was compared; the bar is never lowered.
 */
export function describeShortfall(history: QualifyingWrites, bar: WriteBar, compared: number, epochStartedAt: string | undefined,
  counts: NotCompared, now: Date): string {
  const start = epochStartedAt && Number.isFinite(Date.parse(epochStartedAt)) ? Date.parse(epochStartedAt) : now.getTime() - bar.window_days * DAY_MS;
  const days = Math.max(1, Math.ceil((now.getTime() - start) / DAY_MS));
  let writes = 0;
  for (let i = 0; i < Math.min(days, WRITE_HISTORY_DAYS); i++) {
    const d = new Date(now.getTime() - i * DAY_MS).toISOString().slice(0, 10);
    writes += history.by_day[d] ?? 0;
  }
  const notCompared = `not compared: uncomparable ${counts.uncomparable}, capability_missing ${counts.capability_missing}`;
  // More writes compared than the call history counts: the history is missing calls (no write-usage file, or one that
  // began late), so neither "none was compared" nor a share or a day estimate read from it would be true.
  if (compared > 0 && writes < compared) {
    return `write_bar_not_reached: ${compared} ${compared === 1 ? 'write was' : 'writes were'} compared, but the call history counts only ${writes} qualifying writes of the epoch, `
      + `so the call history is missing writes (${notCompared}); the days until the bar is reached cannot be estimated from it`;
  }
  const share = writes > 0 ? Math.min(1, compared / writes) : 0;
  const perDayCompared = share * bar.per_day;
  if (compared <= 0 || perDayCompared <= 0) {
    return `write_bar_unreachable: none of the ${writes} qualifying writes of the epoch was compared (${notCompared}); the bar is not reached at any length of shadow`;
  }
  const needed = bar.bar / perDayCompared;
  return `write_bar_not_reached: ${compared} of the ${writes} qualifying writes of the epoch were compared (${(share * 100).toFixed(0)}%; ${notCompared}); `
    + `at that share the bar is reached after about ${needed.toFixed(1)} days of shadow`;
}
