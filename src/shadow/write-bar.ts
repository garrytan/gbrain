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
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
/**
 * Gap markers: `<shadow dir>/write-usage-gap/<owner>.json`, one per serving process whose qualifying-write counts could
 * not be appended. A process writes its marker when an append fails and removes it once every count it kept has been
 * appended and flushed. A marker left by a process that ended first stands for counts that are lost. While any marker
 * falls inside the call-history window the history is missing evidence (readQualifyingWrites returns null), so
 * criterion 5 cannot pass on a bar the lost counts would have raised. Content-free: a timestamp only.
 */
export const writeUsageGapDir = (shadowDir: string): string => join(shadowDir, 'write-usage-gap');

/** Appends one write-usage line. Never creates the shadow directory itself (a late flush after `stop --delete`). */
export function appendWriteUsage(shadowDir: string, line: UsageLine): void {
  if (!existsSync(shadowDir)) return;
  mkdirSync(writeUsageDir(shadowDir), { recursive: true, mode: 0o700 });
  appendFileSync(join(writeUsageDir(shadowDir), `${line.ts.slice(0, 10)}.jsonl`), JSON.stringify(line) + '\n', { mode: 0o600 });
}

/**
 * Day records: `<shadow dir>/write-usage-days/YYYY-MM-DD`, one per UTC day of call history, holding the largest size in
 * bytes its day file was seen at after a flush, or `lost` once that file was seen smaller (deleted and written again,
 * or cut short). `lost` is never cleared. Inside the window, a day file smaller than its record, a record of `lost`, a
 * recorded day with no day file, or a day file before yesterday with no record makes the history missing evidence
 * (readQualifyingWrites returns null): calls on other days, older ones included, never stand in for a lost day. A
 * record is written only after its day file is flushed, so it never stands for calls not on disk. Content-free: a size.
 */
export const writeUsageDaysDir = (shadowDir: string): string => join(shadowDir, 'write-usage-days');

/**
 * Makes the call history survive power loss: flushes the day files of the last two UTC days (an append near midnight
 * lands in the earlier one) and the history directory, then brings the day record of every day file inside the window
 * up to date (writeUsageDaysDir), flushing an older day file first when its record is missing or behind, then flushes
 * the shadow directory, whose entries a first append created. Throws when a flush or a record write fails, or when the
 * shadow directory is gone (a `stop --delete` in between: nothing is created again). A sample is sent only after this,
 * so a compared write is never durable while the calls that set its bar are not.
 */
export function syncWriteUsage(shadowDir: string, now: Date = new Date()): void {
  const dir = writeUsageDir(shadowDir);
  if (!existsSync(dir)) return;
  const recent = new Set<string>();
  for (const at of [now.getTime() - DAY_MS, now.getTime()]) {
    const day = dayOf(at);
    const file = join(dir, `${day}.jsonl`);
    if (existsSync(file)) { flushFile(file); recent.add(day); }
  }
  flushDirectory(dir);
  const days = writeUsageDaysDir(shadowDir);
  if (!existsSync(days)) mkdirSync(days, { mode: 0o700 }); // never recursive: a deleted shadow directory stays deleted
  const oldest = dayOf(now.getTime() - (WRITE_HISTORY_DAYS - 1) * DAY_MS);
  const today = dayOf(now.getTime());
  for (const name of readdirSync(dir)) {
    const day = dayFile(name);
    if (day === null || day < oldest || day > today) continue;
    const file = join(dir, name);
    const size = statSync(file).size;
    const record = readDayRecord(days, day);
    if (record === 'lost') continue;
    if (record !== undefined && size < record) { writeDayRecord(days, day, 'lost'); continue; }
    // A record is renamed into place only after its own flush, so an equal record is durable apart from its directory
    // entry, which the flush below covers on every call (a retry after a failed directory flush flushes it again).
    if (record === size) continue;
    // Today and yesterday grow on every call: their records trail the file by under an eighth, so most calls write none.
    // A deleted or emptied day file still reads lost on the next call; a cut that leaves the recorded size goes unseen.
    if (recent.has(day) && record !== undefined && size - record < Math.max(record >> 3, 1)) continue;
    if (!recent.has(day)) flushFile(file);
    writeDayRecord(days, day, size);
  }
  flushDirectory(days);
  flushDirectory(shadowDir);
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The day of a `YYYY-MM-DD.jsonl` day file name, else null. */
const dayFile = (name: string): string | null => (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) ? name.slice(0, 10) : null);

/** A day record: a size, `lost`, or undefined when there is none. Throws when it cannot be read or does not parse. */
function readDayRecord(days: string, day: string): number | 'lost' | undefined {
  const file = join(days, day);
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, 'utf8').trim();
  if (text === 'lost') return 'lost';
  if (!/^\d+$/.test(text)) throw new Error(`write-usage day record ${day} does not parse`);
  return Number(text);
}

/** Writes a day record whole (a temporary file per process, flushed, then renamed over the record). */
function writeDayRecord(days: string, day: string, value: number | 'lost'): void {
  const tmp = join(days, `.${day}.${process.pid}.tmp`);
  writeFileSync(tmp, `${value}\n`, { mode: 0o600 });
  flushFile(tmp);
  renameSync(tmp, join(days, day));
}

/** The day records on or after `oldest` and on or before `today`; null when one cannot be read or does not parse. */
function recordedDays(shadowDir: string, oldest: string, today: string): Map<string, number | 'lost'> | null {
  const dir = writeUsageDaysDir(shadowDir);
  const out = new Map<string, number | 'lost'>();
  if (!existsSync(dir)) return out;
  try {
    for (const name of readdirSync(dir)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(name) || name < oldest || name > today) continue;
      const record = readDayRecord(dir, name);
      if (record !== undefined) out.set(name, record);
    }
  } catch { return null; } // silent-read-ok: null is the caller's missing-evidence marker, never "no recorded day".
  return out;
}

/**
 * Records, durably, that `owner` holds qualifying-write counts it could not append. Rewritten at each failure, so the
 * marker carries the latest one. Never creates the shadow directory itself. Throws when the marker cannot be written.
 */
export function markWriteUsageGap(shadowDir: string, owner: string, now: Date = new Date()): void {
  if (!existsSync(shadowDir)) return;
  const dir = writeUsageGapDir(shadowDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${owner}.json`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ at: now.toISOString() }) + '\n', { mode: 0o600 });
  flushFile(tmp);
  renameSync(tmp, file);
  flushDirectory(dir);
  flushDirectory(shadowDir);
}

/** Removes `owner`'s gap marker, after every count it kept is appended and flushed. Throws when the removal fails. */
export function clearWriteUsageGap(shadowDir: string, owner: string): void {
  const dir = writeUsageGapDir(shadowDir);
  const file = join(dir, `${owner}.json`);
  if (!existsSync(file)) return;
  rmSync(file);
  flushDirectory(dir);
}

/** True when a gap marker inside the window (on or after `oldest`, a `YYYY-MM-DD` day) exists or a marker cannot be read. */
function gapInWindow(shadowDir: string, oldest: string): boolean {
  const dir = writeUsageGapDir(shadowDir);
  if (!existsSync(dir)) return false;
  let names: string[];
  // silent-read-ok: an unreadable marker directory is a gap (true), never "no gap".
  try { names = readdirSync(dir); } catch { return true; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let at: unknown;
    // silent-read-ok: an unreadable or malformed marker is a gap (true), never "no gap".
    try { at = (JSON.parse(readFileSync(join(dir, name), 'utf8')) as { at?: unknown }).at; } catch { return true; }
    if (typeof at !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(at)) return true;
    if (at.slice(0, 10) >= oldest) return true;
  }
  return false;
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
 * cannot be read whole, a gap marker (markWriteUsageGap) falls inside those days, a day record inside those days
 * (writeUsageDaysDir) says `lost`, cannot be read, or has no day file with a line in it, a day file there is smaller
 * than its record or (before yesterday) has none, or the whole history (every day, the window or not) counts
 * fewer qualifying calls than `compared`, the writes the shadow has compared. Each compared write was counted and
 * flushed before its sample was sent (attach.ts), so a history that holds fewer was deleted or lost in part: the bar is
 * then missing evidence, never zero or too low. The day records catch a lost day that the total cannot, when other
 * days hold more calls than were compared.
 */
export function readQualifyingWrites(shadowDir: string, now: Date = new Date(), compared = 0): QualifyingWrites | null {
  const dir = writeUsageDir(shadowDir);
  const out: QualifyingWrites = { by_day: {}, first_seen: null };
  const oldest = dayOf(now.getTime() - (WRITE_HISTORY_DAYS - 1) * DAY_MS);
  const today = dayOf(now.getTime());
  const yesterday = dayOf(now.getTime() - DAY_MS);
  if (gapInWindow(shadowDir, oldest)) return null;
  const recorded = recordedDays(shadowDir, oldest, today); // read before the day files, so a record never runs ahead of them
  if (recorded === null) return null;
  if (!existsSync(dir)) return compared > 0 || recorded.size > 0 ? null : out;
  const held = new Set<string>(); // days whose file was read with at least one line
  let total = 0;
  let names: string[];
  // silent-read-ok: null is this function's documented unreadable marker; callers report the bar as missing evidence, never zero.
  try { names = readdirSync(dir); } catch { return null; }
  for (const name of names.sort()) {
    if (!name.endsWith('.jsonl')) continue;
    const day = dayFile(name);
    if (day !== null && day >= oldest && day <= today) {
      const record = recorded.get(day);
      // A day before yesterday is always recorded by then (syncWriteUsage); today and yesterday may hold an append not yet synced.
      if (record === 'lost' || (record === undefined && day < yesterday)) return null;
      let size: number;
      // silent-read-ok: null is this function's documented unreadable marker; callers report the bar as missing evidence.
      try { size = statSync(join(dir, name)).size; } catch { return null; }
      if (record !== undefined && size < record) return null;
    }
    const lines = readJsonlStrict<UsageLine>(join(dir, name));
    if (lines === null) return null;
    if (lines.length > 0) held.add(name.slice(0, -'.jsonl'.length));
    for (const l of lines) {
      if (!l || typeof l.ts !== 'string' || !l.ops || typeof l.ops !== 'object') continue;
      if (out.first_seen === null || l.ts < out.first_seen) out.first_seen = l.ts;
      const lineDay = l.ts.slice(0, 10);
      for (const [op, u] of Object.entries(l.ops)) {
        if (!QUALIFYING_WRITE_OPS.has(op)) continue;
        const n = Number(u?.offered) || 0;
        total += n;
        if (lineDay >= oldest) out.by_day[lineDay] = (out.by_day[lineDay] ?? 0) + n;
      }
    }
  }
  for (const day of recorded.keys()) if (!held.has(day)) return null;
  return total < compared ? null : out;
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
