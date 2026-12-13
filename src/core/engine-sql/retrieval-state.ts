import type { MentionRaw } from './mention-pass.ts';
export interface MentionStatusRow { source_id: string; state: string; pending: number; counted_at: unknown; last_pass_at: unknown; policy_fingerprint: string | null }
export interface MentionRecount { sourceId: string; pending: number; fingerprint: string; expectedFingerprint: string | null }
const COUNTED_AT_MICROS = `to_char(counted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
export async function readMentionIndexStatus(engine: MentionRaw, sourceIds: string[]): Promise<MentionStatusRow[]> {
  return await engine.executeRaw<{ source_id: string; state: string; pending: number; counted_at: unknown; last_pass_at: unknown; policy_fingerprint: string | null }>(
    `SELECT source_id, state, pending, ${COUNTED_AT_MICROS} AS counted_at, last_pass_at, policy_fingerprint FROM mention_index_status WHERE source_id = ANY($1::text[])`, [sourceIds]);
}
export async function recountMentionIndexStatus(engine: MentionRaw, q: MentionRecount): Promise<void> {
  await engine.executeRaw(
        `UPDATE mention_index_status SET pending = $2, counted_at = now(), policy_fingerprint = $3, updated_at = now(),
                state = CASE WHEN state = 'complete' AND $2::int > 0 THEN 'pending' ELSE state END
          WHERE source_id = $1 AND policy_fingerprint IS NOT DISTINCT FROM $4`,
        [q.sourceId, q.pending, q.fingerprint, q.expectedFingerprint]);
}
export async function countMentionDueSince(engine: MentionRaw, sourceId: string, since: string, version: number): Promise<number> {
    const [sinceRow] = await engine.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.source_id = $1 AND p.updated_at >= $2::text::timestamptz AND p.deleted_at IS NULL
          AND (s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM $3)`,
      [sourceId, since, version]);
  return Number(sinceRow?.n ?? 0);
}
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

export async function countIndexDuePagesTyped(engine: MentionRaw, sourceId: string, types: string[], mentionVersion: number, aliasVersion: number): Promise<number> {
  const DUE_PREDICATE = `(s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM $2)`;
  const rows = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
      WHERE p.deleted_at IS NULL AND p.source_id = $1 AND (${DUE_PREDICATE}
        OR (p.type = ANY($3::text[]) AND (s.alias_revision IS DISTINCT FROM p.knowledge_revision OR s.alias_version IS DISTINCT FROM $4)))`,
    [sourceId, mentionVersion, types, aliasVersion]);
  return Number(rows[0]?.n ?? 0);
}
