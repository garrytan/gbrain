import type { MentionRaw } from './mention-pass.ts';
import type { ReadLogRow } from '../access/read-log.ts';
const INSERT_SQL = `INSERT INTO access_read_log (created_at, member, audience, operation, transport, result_code, page_ids)
  SELECT (r->>'created_at')::timestamptz, r->>'member',
    CASE WHEN jsonb_typeof(r->'audience') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(r->'audience')) END,
    r->>'operation', r->>'transport', r->>'result_code', ARRAY(SELECT jsonb_array_elements_text(r->'page_ids')::int)
  FROM jsonb_array_elements($1::text::jsonb) r`;

/** Retention: rows past the window by time, then rows beyond the cap by id (oldest first). */
export async function pruneAccessReadLogRows(engine: MentionRaw, days: number, maxRows: number): Promise<void> {
  await engine.executeRaw('DELETE FROM access_read_log WHERE created_at < now() - make_interval(days => $1::int)', [days]);
  await engine.executeRaw('DELETE FROM access_read_log WHERE id <= (SELECT max(id) FROM access_read_log) - $1::bigint', [maxRows]);
}
export async function insertAccessReadLogRows(engine: MentionRaw, rows: readonly ReadLogRow[]): Promise<void> { await engine.executeRaw(INSERT_SQL, [JSON.stringify(rows)]); }
