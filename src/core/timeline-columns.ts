/**
 * The key order of a timeline row on a Rust brain: a fresh SQL brain's table order.
 *
 * `SELECT te.*` lists `timeline_entries` columns in table order, and that order depends on the brain's history: a
 * brain created before v121 got `event_page_id` by ALTER TABLE, so it follows `created_at` (and the later attribution
 * columns follow it). The SQL engines print the rows as the table lists them (as master does). The Rust codec puts its
 * row's keys in this order, so a Rust brain prints a fresh SQL brain's bytes; after a swap from an upgraded brain,
 * `timeline --json` can differ in key order (a named limit, rust/README.md). A key not listed here keeps its place
 * after them, so a column a later migration adds is never dropped.
 */
export const TIMELINE_COLUMN_ORDER: readonly string[] = [
  'id', 'page_id', 'date', 'source', 'summary', 'detail', 'event_page_id', 'created_at',
  'write_request_id', 'write_principal_kind', 'write_principal_id', 'last_write_request_id',
  'last_write_principal_kind', 'last_write_principal_id', 'last_written_at', 'trust_tier', 'write_origin',
];

/** The row with its keys in TIMELINE_COLUMN_ORDER, then any other key in its own order. Values are not touched. */
export function inTimelineColumnOrder<T extends object>(row: T): T {
  const src = row as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of TIMELINE_COLUMN_ORDER) if (key in src) out[key] = src[key];
  for (const key of Object.keys(src)) if (!(key in out)) out[key] = src[key];
  return out as T;
}
