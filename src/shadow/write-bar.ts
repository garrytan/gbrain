/**
 * Criterion 5's per-brain write bar (internal/docs/designs/RUST_ENGINE.md D26 and "Swap readiness"): how many compared writes a
 * brain needs before the swap, scaled to how much that brain writes.
 *
 *   bar = min(WRITE_BAR_CAP, max(WRITE_BAR_FLOOR, window_days x W))
 *
 * `window_days` is criterion 1's shadow minimum in force (2 days while the B1 opt-in override applies, 14 after), and W is
 * the brain's qualifying writes a day: every call of a qualifying write member the shadow wrapper saw, sampled out or
 * compared, over the last `window_days` UTC days, divided by the days the call history covers (a history shorter than
 * the window is scaled up, never padded with zeros). Zero unexplained differences stay required; below the floor the
 * check stays closed.
 *
 * The counts come from `<shadow dir>/write-usage/YYYY-MM-DD.jsonl`, written by each serving process (attach.ts) the way
 * read usage is (usage.ts), but in a directory of its own so read coverage (criterion 2) never sees a write operation.
 * Content-free: operation names and counts only.
 *
 * Each line this build writes carries `meter: WRITE_METER` (`appendWriteUsage`). An earlier counter did not count the
 * writes of the warm single-write transaction (wrapper.ts `laneConnection`), so its lines may read too low, and a low W
 * lowers the bar: the unsafe direction. So the bar reads only marked lines, and its history starts at the first marked
 * line. An unmarked line in the window at or after the first marked line (an older process still serving), or any
 * unmarked line in a window with no marked line yet, makes criterion 5 missing evidence until it leaves the window.
 * The calls the window's lines count, unmarked lines before the first marked one included, scaled over the whole call
 * history as the earlier counter scaled them, are a minimum: they can raise the bar, never lower it.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readJsonlStrict } from './ledger.ts';
import type { UsageLine } from './usage.ts';

/**
 * The gbrain-path writes the bar counts: every write criterion 5 compares (PILOT_WRITES in write-compare.ts), so the
 * compared count and W count the same writes. The sync-import members join this list when their comparison lands.
 */
export const QUALIFYING_WRITE_OPS: ReadonlySet<string> = new Set([
  'putPage', 'deletePage', 'addLink', 'addLinksBatch', 'removeLink',
  'refreshPageBody', 'setEmotionalWeightBatch', 'removeLinksByPagesAndSource',
  'markPagesExtractedBatch', 'markPagesAttendanceBlocked', 'setPageEmbeddingSignature',
]);

export const WRITE_BAR_CAP = 1_000;
export const WRITE_BAR_FLOOR = 100;
/** The longest window the bar reads: the default shadow minimum. */
export const WRITE_HISTORY_DAYS = 14;

const DAY_MS = 86_400_000;

/**
 * The marker on each write-usage line this counter appends. 2 marked the counter that also counts the warm
 * transaction's writes; 3 marks the one that also counts refreshPageBody, setEmotionalWeightBatch,
 * removeLinksByPagesAndSource, markPagesExtractedBatch, markPagesAttendanceBlocked and setPageEmbeddingSignature.
 * A line with a lower marker may read too low, so it reads as unmarked.
 */
export const WRITE_METER = 3;

export const writeUsageDir = (shadowDir: string): string => join(shadowDir, 'write-usage');

/** One write-usage line: a usage line with the counter's marker (absent on a line an earlier counter wrote). */
type WriteUsageLine = UsageLine & { meter?: number };

/** Appends one write-usage line, marked `meter: WRITE_METER`. Never creates the shadow directory itself (a late flush after `stop --delete`). */
export function appendWriteUsage(shadowDir: string, line: UsageLine): void {
  if (!existsSync(shadowDir)) return;
  mkdirSync(writeUsageDir(shadowDir), { recursive: true, mode: 0o700 });
  const marked: WriteUsageLine = { ...line, meter: WRITE_METER };
  appendFileSync(join(writeUsageDir(shadowDir), `${line.ts.slice(0, 10)}.jsonl`), JSON.stringify(marked) + '\n', { mode: 0o600 });
}

/** The brain's qualifying write calls by UTC day, over every epoch. */
export interface QualifyingWrites {
  /** `YYYY-MM-DD` -> calls of a qualifying write member that day (offered: sampled-out calls included). */
  by_day: Record<string, number>;
  /** The first marked line of the call history, or null when no process has noted a write with this counter yet. */
  first_seen: string | null;
  /** `YYYY-MM-DD` -> those calls made inside a transaction (counted in `by_day` too). A write in a transaction is never
   * compared, so these never become compared writes. Absent in a history written before it was kept. */
  in_transaction_by_day?: Record<string, number>;
  /** `YYYY-MM-DD` -> lines an earlier counter wrote (no `meter` marker) at or after the first marked line, or every one
   * when no line is marked yet. Not counted in `by_day`: they may undercount, so the bar is missing evidence while one is in its window. */
  unmarked_by_day?: Record<string, number>;
  /** `YYYY-MM-DD` -> qualifying calls the earlier counter's lines (no `meter` marker) counted before the first marked line.
   * Never in `by_day` or W: a minimum only, since that counter could undercount, so they can raise the bar, never lower it. */
  earlier_by_day?: Record<string, number>;
  /** The first line of the call history, marked or not: where the counter before the marker started its history. */
  earliest_seen?: string | null;
}

/**
 * The last WRITE_HISTORY_DAYS days of qualifying write calls, from marked lines only; null when a write-usage file
 * cannot be read whole (the bar is then missing evidence, never zero).
 */
export function readQualifyingWrites(shadowDir: string, now: Date = new Date()): QualifyingWrites | null {
  const dir = writeUsageDir(shadowDir);
  const out: QualifyingWrites = { by_day: {}, first_seen: null, in_transaction_by_day: {}, unmarked_by_day: {}, earlier_by_day: {}, earliest_seen: null };
  if (!existsSync(dir)) return out;
  const oldest = new Date(now.getTime() - (WRITE_HISTORY_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
  const valid = (l: WriteUsageLine | null | undefined): l is WriteUsageLine => !!l && typeof l.ts === 'string' && !!l.ops && typeof l.ops === 'object';
  // Two passes, one file in memory at a time: the first finds where the history starts (an unmarked line is judged
  // against the first marked line), the second adds up the window's lines by day.
  const seen = new Set<string>();
  const windowFiles = new Set<string>();
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.jsonl')) continue;
    seen.add(name);
    const lines = readJsonlStrict<WriteUsageLine>(join(dir, name));
    if (lines === null) return null;
    for (const l of lines) {
      if (!valid(l)) continue;
      if (l.meter === WRITE_METER && (out.first_seen === null || l.ts < out.first_seen)) out.first_seen = l.ts;
      if (out.earliest_seen === null || l.ts < out.earliest_seen!) out.earliest_seen = l.ts;
      if (l.ts.slice(0, 10) >= oldest) windowFiles.add(name);
    }
  }
  // A file new since the first pass is read too. A line appended in between can only make the result stricter: a first
  // marked line found now leaves the unmarked lines already read as unmarked (missing evidence), never as earlier history.
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.jsonl') || (seen.has(name) && !windowFiles.has(name))) continue;
    const lines = readJsonlStrict<WriteUsageLine>(join(dir, name));
    if (lines === null) return null;
    for (const l of lines) {
      if (!valid(l)) continue;
      if (l.meter === WRITE_METER && (out.first_seen === null || l.ts < out.first_seen)) out.first_seen = l.ts;
      if (out.earliest_seen === null || l.ts < out.earliest_seen!) out.earliest_seen = l.ts;
      const day = l.ts.slice(0, 10);
      if (day < oldest) continue;
      if (l.meter !== WRITE_METER) {
        // Before the first marked line an unmarked line is history this counter replaced (a minimum for the bar); at or after it, an older process is still counting.
        if (out.first_seen === null || l.ts >= out.first_seen) out.unmarked_by_day![day] = (out.unmarked_by_day![day] ?? 0) + 1;
        else out.earlier_by_day![day] = (out.earlier_by_day![day] ?? 0) + qualifyingOffered(l);
        continue;
      }
      for (const [op, u] of Object.entries(l.ops)) {
        if (!QUALIFYING_WRITE_OPS.has(op)) continue;
        out.by_day[day] = (out.by_day[day] ?? 0) + (Number(u?.offered) || 0);
        const inTx = Number(u?.skipped_in_transaction) || 0;
        if (inTx) out.in_transaction_by_day![day] = (out.in_transaction_by_day![day] ?? 0) + inTx;
      }
    }
  }
  return out;
}

/** The qualifying calls one line counts (offered: sampled-out calls included). */
function qualifyingOffered(l: WriteUsageLine): number {
  let n = 0;
  for (const [op, u] of Object.entries(l.ops)) if (QUALIFYING_WRITE_OPS.has(op)) n += Number(u?.offered) || 0;
  return n;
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
  /** Qualifying calls the window's lines count, the earlier counter's lines before the first marked line included: the bar is never below it (capped). */
  known_in_window: number;
  /** `known_in_window` scaled to the window over the days since the first line of any kind (the history the counter before the marker read): the bar is never below it (capped). */
  known_scaled: number;
  /** Lines an earlier counter wrote in the window (`QualifyingWrites.unmarked_by_day`): while above 0, W may read low and criterion 5 is missing evidence. */
  unmarked_in_window: number;
}

/** The bar for a `windowDays` window ending at `now` (inclusive UTC days). */
export function writeBar(history: QualifyingWrites, windowDays: number, now: Date): WriteBar {
  const window = Math.max(1, Math.round(windowDays));
  let writes = 0;
  let earlier = 0;
  let unmarked = 0;
  for (let i = 0; i < window; i++) {
    const day = new Date(now.getTime() - i * DAY_MS).toISOString().slice(0, 10);
    writes += history.by_day[day] ?? 0;
    earlier += history.earlier_by_day?.[day] ?? 0;
    unmarked += history.unmarked_by_day?.[day] ?? 0;
  }
  const first = history.first_seen ? Date.parse(history.first_seen) : NaN;
  const span = Number.isFinite(first) ? Math.ceil((now.getTime() - first) / DAY_MS) : window;
  const covered = Math.min(window, Math.max(1, span));
  const perDay = writes / covered;
  const known = writes + earlier;
  // The known calls scaled the way the counter before the marker scaled its history: from the first line of any kind.
  // Never below `known` (that span is at most the window), so it only raises the bar.
  const earliest = history.earliest_seen ? Date.parse(history.earliest_seen) : NaN;
  const knownCovered = Number.isFinite(earliest) ? Math.min(window, Math.max(1, Math.ceil((now.getTime() - earliest) / DAY_MS))) : window;
  const knownScaled = Math.max(known, Math.round((window * known) / knownCovered));
  return { window_days: window, writes_in_window: writes, covered_days: covered, per_day: perDay,
    bar: Math.min(WRITE_BAR_CAP, Math.max(WRITE_BAR_FLOOR, Math.round(window * perDay), knownScaled)), known_in_window: known, known_scaled: knownScaled, unmarked_in_window: unmarked };
}

/** How the report states the bar: the bar, the window and how W was computed. */
export function describeWriteBar(b: WriteBar): string {
  return `bar ${b.bar} = min(${WRITE_BAR_CAP}, max(${WRITE_BAR_FLOOR}, ${b.window_days}-day window x ${b.per_day.toFixed(1)} qualifying writes a day, ${b.known_scaled} from the ${b.known_in_window} calls known in the window, scaled over the whole call history))`
    + `; W = ${b.writes_in_window} calls of ${[...QUALIFYING_WRITE_OPS].join(', ')} over ${b.covered_days} day(s) of the brain's own call counts, sampled-out calls included`;
}

/** The writes not compared, as the status counts them (epoch-scoped) and as the call history counts them. */
export interface NotCompared { in_transaction: number; uncomparable: number; capability_missing: number }

/**
 * Why `compared` is short of the bar, for the plan: the qualifying writes of the epoch (from the call history, in the
 * days it covers), the share of them that were compared, the counts of those that cannot be, and, at that share, after
 * how many days of shadow the bar is reached. `write_bar_unreachable` when no write was compared; when the call history counts
 * fewer qualifying writes than were compared, it says the history is missing writes and gives no estimate. The bar is never lowered.
 */
export function describeShortfall(history: QualifyingWrites, bar: WriteBar, compared: number, epochStartedAt: string | undefined,
  counts: Omit<NotCompared, 'in_transaction'>, now: Date): string {
  const start = epochStartedAt && Number.isFinite(Date.parse(epochStartedAt)) ? Date.parse(epochStartedAt) : now.getTime() - bar.window_days * DAY_MS;
  const days = Math.max(1, Math.ceil((now.getTime() - start) / DAY_MS));
  let writes = 0; let inTx = 0;
  for (let i = 0; i < Math.min(days, WRITE_HISTORY_DAYS); i++) {
    const d = new Date(now.getTime() - i * DAY_MS).toISOString().slice(0, 10);
    writes += history.by_day[d] ?? 0;
    inTx += history.in_transaction_by_day?.[d] ?? 0;
  }
  const notCompared = `not compared: in a transaction ${inTx}, uncomparable ${counts.uncomparable}, capability_missing ${counts.capability_missing}`;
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
