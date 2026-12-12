/**
 * The one key order of a timeline row, on every engine.
 *
 * `SELECT te.*` lists `timeline_entries` columns in table order, and that order depends on the brain's history: a
 * brain created before v121 got `event_page_id` by ALTER TABLE, so it follows `created_at` (and the later attribution
 * columns follow it). `gbrain timeline --json` prints the rows as they come, so the same rows printed other bytes on
 * an upgraded brain, a fresh one and a Rust one. Every timeline read puts its row's keys in a fresh brain's table
 * order; a key not listed here keeps its place after them, so a column a later migration adds is never dropped.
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
