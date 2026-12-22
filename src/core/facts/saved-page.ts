/**
 * One page of facts by save time, for readers that keep a position (`gbrain recall --since-last-run`, the recall
 * operation's `since_by: "saved"`). A page is the oldest `limit` rows past the position, so a caller that resumes after
 * its newest row has passed only rows it was given.
 */
import type { FactRow } from '../engine.ts';

/** The `(created_at, id)` of a fact, created_at at column (microsecond) precision. */
export interface SavedPoint {
  createdAt: string;
  id: number;
}

const savedPoint = (r: FactRow): SavedPoint => ({ createdAt: r.created_at_iso ?? r.created_at.toISOString(), id: r.id });

/** The oldest `limit` of `rows` (listFactsKeyset rows of any number of reads), newest first. */
export function oldestSavedPage(rows: FactRow[], limit: number): FactRow[] {
  const keyed = rows.map(r => ({ r, at: savedPoint(r) }));
  keyed.sort((a, b) => (a.at.createdAt < b.at.createdAt ? -1 : a.at.createdAt > b.at.createdAt ? 1 : a.at.id - b.at.id));
  return keyed.slice(0, limit).map(k => k.r).reverse();
}

/** Where the page after `page` (an oldestSavedPage of `limit`) starts, or null when that page was not full. */
export function resumeAfterPage(page: FactRow[], limit: number): SavedPoint | null {
  return page.length >= limit ? savedPoint(page[0]!) : null;
}
