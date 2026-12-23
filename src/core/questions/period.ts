/**
 * The period of a pinned question. `since` and `until` are stored as written, so a relative bound such as 30d is
 * worked out here on every use: at each refresh, and at each read that checks whether cited evidence is still inside.
 */
import { pageDateSql, resolveSearchDateBounds, type DateBounds } from '../search/date-bounds.ts';
import type { PinRow } from './store.ts';

export function pinPeriod(pin: Partial<Pick<PinRow, 'since' | 'until'>>): { period: { since?: string; until?: string }; bounds: DateBounds } {
  const period = { ...(pin.since ? { since: pin.since } : {}), ...(pin.until ? { until: pin.until } : {}) };
  return { period, bounds: resolveSearchDateBounds(period) };
}

/** The date a fact counts under: its source page's, else the day it became true, else when it was saved. */
export const FACT_DATE_SQL = (a: string) => `COALESCE(
  (SELECT ${pageDateSql('dp')} FROM pages dp WHERE dp.source_id = ${a}.source_id AND dp.slug = ${a}.source_markdown_slug),
  CASE WHEN ${a}.valid_from <= now() THEN ${a}.valid_from END, ${a}.created_at)`;
