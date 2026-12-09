import type { EngineRawRead } from './cli-reads-ops.ts';
export type Row = Record<string, unknown>;

export async function isAccessStateUnreadable(raw: EngineRawRead): Promise<boolean> {
  const [row] = await raw<{ unreadable: boolean }>('SELECT gbrain_access_state_unreadable() AS unreadable');
  return Boolean(row?.unreadable);
}

const LIST_MEMBERS_SQL = `SELECT m.id, m.display_name, m.email, m.kind, m.labelled_only, m.disabled_at, m.tombstoned_at, m.created_at,
  COALESCE(array_agg(g.group_id ORDER BY g.group_id COLLATE "C") FILTER (WHERE g.group_id IS NOT NULL), '{}') AS groups
  FROM access_members m LEFT JOIN access_group_members g ON g.member_id = m.id GROUP BY m.id ORDER BY m.id COLLATE "C"`;

const LIST_LIVE_MEMBERS_SQL = `SELECT m.id, m.display_name, m.email, m.kind, m.labelled_only, m.disabled_at, m.tombstoned_at, m.created_at,
  COALESCE(array_agg(g.group_id ORDER BY g.group_id COLLATE "C") FILTER (WHERE g.group_id IS NOT NULL), '{}') AS groups
  FROM access_members m LEFT JOIN access_group_members g ON g.member_id = m.id WHERE m.tombstoned_at IS NULL GROUP BY m.id ORDER BY m.id COLLATE "C"`;

export function listAccessMemberRows(raw: EngineRawRead, includeRemoved: boolean): Promise<Row[]> {
  return raw<Row>(includeRemoved ? LIST_MEMBERS_SQL : LIST_LIVE_MEMBERS_SQL);
}

export interface FeedbackStatusRow {
  events: number; ratings_explicit: number; ratings_cited: number; weights_total: number; weights_off_neutral: number;
  last_rating_at: Date | null; top_client_share_7d: number | null;
  lowest: Array<{ source_id: string; slug: string; weight: number; low_ratings: number }>;
  highest: Array<{ source_id: string; slug: string; weight: number }>;
}

export async function readFeedbackStatus(raw: EngineRawRead): Promise<FeedbackStatusRow> {
  const [counts] = await raw<Record<string, number | string | Date | null>>(
    `SELECT
       (SELECT count(*)::int FROM retrieval_events) AS events,
       (SELECT count(*)::int FROM retrieval_feedback WHERE signal = 'explicit') AS ratings_explicit,
       (SELECT count(*)::int FROM retrieval_feedback WHERE signal = 'cited') AS ratings_cited,
       (SELECT count(*)::int FROM retrieval_weights) AS weights_total,
       (SELECT count(*)::int FROM retrieval_weights WHERE abs(weight - 0.5) > 0.01) AS weights_off_neutral,
       (SELECT max(applied_at) FROM retrieval_feedback) AS last_rating_at,
       (SELECT max(n)::float / NULLIF(sum(n), 0) FROM (
          SELECT count(*) AS n FROM retrieval_feedback
           WHERE signal = 'explicit' AND applied_at > now() - interval '7 days'
           GROUP BY client_id) c) AS top_client_share_7d`);
  const lowest = await raw<{ source_id: string; slug: string; weight: number | string; low_ratings: number | string }>(
    `SELECT w.source_id, w.element_key AS slug, w.weight,
            (SELECT count(*) FROM retrieval_feedback f
              WHERE f.element_kind = 'page' AND f.source_id = w.source_id
                AND f.element_key = w.element_key AND f.rating <= 2)::int AS low_ratings
       FROM retrieval_weights w
      WHERE w.element_kind = 'page' AND w.weight < 0.5
      ORDER BY w.weight ASC, w.source_id COLLATE "C", w.element_key COLLATE "C" LIMIT 10`);
  const highest = await raw<{ source_id: string; slug: string; weight: number | string }>(
    `SELECT source_id, element_key AS slug, weight FROM retrieval_weights
      WHERE element_kind = 'page' AND weight > 0.5
      ORDER BY weight DESC, source_id COLLATE "C", element_key COLLATE "C" LIMIT 10`);
  return {
    events: Number(counts?.events ?? 0),
    ratings_explicit: Number(counts?.ratings_explicit ?? 0),
    ratings_cited: Number(counts?.ratings_cited ?? 0),
    weights_total: Number(counts?.weights_total ?? 0),
    weights_off_neutral: Number(counts?.weights_off_neutral ?? 0),
    last_rating_at: counts?.last_rating_at ? new Date(counts.last_rating_at as string) : null,
    top_client_share_7d: counts?.top_client_share_7d == null ? null : Number(counts.top_client_share_7d),
    lowest: lowest.map(r => ({ ...r, weight: Number(r.weight), low_ratings: Number(r.low_ratings) })),
    highest: highest.map(r => ({ ...r, weight: Number(r.weight) })),
  };
}
