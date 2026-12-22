/**
 * Shared write-time and read-time safety guard for exact-fingerprint fact matches
 * (FACTFARM-291527 / FACTFIX-291558: FF-6 & FF-7, zero DB migration).
 *
 * `gbrain_fact_fingerprint` intentionally folds case and strips punctuation such
 * as `-`, `<`, `>`, `=`, and `/`. That causes exact-fingerprint collisions on
 * #11165 negative controls (`-5ms` vs `5ms`, `retries > 0` vs `retries < 0`,
 * `src/App/Config.ts` vs `src/app/config.ts`) and collapses distinct dated
 * `kind='event'` occurrences across time windows (`2025-03-15` vs `2026-03-15`).
 *
 * Every exact-fingerprint dedup / collapse path runs this post-match guard so
 * genuine duplicates still collapse while semantically distinct claims stay intact.
 */
import { evaluateDedupVeto, type DedupVetoMode, type DedupVetoResult } from './idf-veto.ts';

export interface ExactDedupFactLike {
  fact: string;
  kind?: string | null;
  valid_from?: Date | string | null;
}

export interface ExactDedupGuardResult {
  allowed: boolean;
  reason: 'distinct_event_date' | 'dedup_veto' | null;
  veto?: DedupVetoResult;
}

/** Extract the UTC calendar date (`YYYY-MM-DD`) from a Date or ISO timestamp, or null when absent/invalid. */
export function utcCalendarDay(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * FF-7: two `kind='event'` rows carrying explicit `valid_from` timestamps on
 * distinct UTC calendar days represent separate dated occurrences of a recurring
 * event (e.g., 2025 vs 2026 annual security audit) and must not be merged.
 */
export function areDistinctDatedEvents(
  a: Pick<ExactDedupFactLike, 'kind' | 'valid_from'>,
  b: Pick<ExactDedupFactLike, 'kind' | 'valid_from'>,
): boolean {
  if (a.kind !== 'event' || b.kind !== 'event') return false;
  const dayA = utcCalendarDay(a.valid_from);
  const dayB = utcCalendarDay(b.valid_from);
  return dayA !== null && dayB !== null && dayA !== dayB;
}

/**
 * Post-match safety guard for exact-fingerprint matches.
 * Returns `allowed: false` when the pair is either two distinct dated events (FF-7)
 * or vetoed by #11165's structural/symbol/proper-noun discriminator (FF-6).
 */
export function evaluateExactDedupGuard(
  candidate: ExactDedupFactLike,
  existing: ExactDedupFactLike,
  opts?: { vetoMode?: DedupVetoMode; onVeto?: (result: DedupVetoResult) => void },
): ExactDedupGuardResult {
  if (areDistinctDatedEvents(candidate, existing)) {
    return { allowed: false, reason: 'distinct_event_date' };
  }
  const mode = opts?.vetoMode ?? 'on';
  if (mode !== 'off') {
    const veto = evaluateDedupVeto(candidate.fact, existing.fact);
    if (veto.vetoed) {
      opts?.onVeto?.(veto);
      if (mode === 'on') {
        return { allowed: false, reason: 'dedup_veto', veto };
      }
    }
  }
  return { allowed: true, reason: null };
}

/** Boolean shorthand for `evaluateExactDedupGuard(...).allowed`. */
export function isSafeExactDuplicateMatch(
  candidate: ExactDedupFactLike,
  existing: ExactDedupFactLike,
  opts?: { vetoMode?: DedupVetoMode; onVeto?: (result: DedupVetoResult) => void },
): boolean {
  return evaluateExactDedupGuard(candidate, existing, opts).allowed;
}

/** Copies of one event at most this many days apart are mentions of one occurrence; a longer gap starts another. */
export const SAME_EVENT_WINDOW_DAYS = 60;

/**
 * Splits copies of one claim into occurrences. Dated events are ordered by UTC day and linked while each gap is at most
 * SAME_EVENT_WINDOW_DAYS, so the split is the same whatever order the rows were stored or read in. An undated or
 * non-event copy says nothing about which occurrence it means: it joins the earliest one and never links two.
 */
export function splitEventOccurrences<T extends Pick<ExactDedupFactLike, 'kind' | 'valid_from'>>(rows: readonly T[]): T[][] {
  const dayOf = (row: T) => (row.kind === 'event' ? utcCalendarDay(row.valid_from) : null);
  const dated = rows.flatMap(row => { const day = dayOf(row); return day === null ? [] : [{ row, at: Date.parse(day) }]; }).sort((a, b) => a.at - b.at);
  const occurrences: T[][] = [];
  dated.forEach(({ row, at }, i) => {
    if (i > 0 && at - dated[i - 1]!.at <= SAME_EVENT_WINDOW_DAYS * 86_400_000) occurrences[occurrences.length - 1]!.push(row);
    else occurrences.push([row]);
  });
  const rest = rows.filter(row => dayOf(row) === null);
  if (rest.length) occurrences.length ? occurrences[0]!.push(...rest) : occurrences.push(rest);
  return occurrences;
}

/** The copies that date an occurrence: its events on the earliest day, or every copy when none is a dated event. */
export function datingCopies<T extends Pick<ExactDedupFactLike, 'kind' | 'valid_from'>>(occurrence: readonly T[]): readonly T[] {
  const days = occurrence.map(row => (row.kind === 'event' ? utcCalendarDay(row.valid_from) : null));
  const first = days.reduce((a, b) => (a === null || (b !== null && b < a) ? b : a), null);
  return first === null ? occurrence : occurrence.filter((_, i) => days[i] === first);
}
