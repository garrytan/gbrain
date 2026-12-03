import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { rederiveOwnerSql, rederiveRowIdSql } from '../core/facts/purge-schema.ts';

/**
 * Copies the `needs_rederive` marks to the target after every page, timeline row and fact has landed, so a row a purge
 * or a trust lowering hid on the source stays hidden on the target. Page and timeline ids are reassigned by the copy,
 * so those marks are matched by the row's identity; fact ids travel unchanged. Each mark lands under the source of the
 * row it names (#10924: an older release filed a cross-source mark under the purged input's source), and a
 * `derived_id` that is not a row id never reaches a bigint cast. Returns the marks written.
 */
export async function copyMigrationNeedsRederive(source: BrainEngine, target: BrainEngine): Promise<number> {
  let rows: Array<{
    derived_table: string; derived_id: string; source_id: string | null;
    request_id: string | null; reason: string; marked_at: string;
    page_slug: string | null; page_source_id: string | null;
    tl_page_slug: string | null; tl_page_source_id: string | null;
    tl_date: string | null; tl_summary: string | null; tl_source: string | null; tl_detail: string | null;
  }>;
  try {
    rows = await source.executeRaw(
      `SELECT n.derived_table, n.derived_id, COALESCE(n.owner_source_id, n.source_id) AS source_id, n.request_id::text AS request_id, n.reason, n.marked_at::text AS marked_at,
              p.slug AS page_slug, p.source_id AS page_source_id,
              tep.slug AS tl_page_slug, tep.source_id AS tl_page_source_id,
              te.date::text AS tl_date, te.summary AS tl_summary, te.source AS tl_source, te.detail AS tl_detail
         FROM (SELECT nr.*, ${rederiveRowIdSql('nr')} AS row_id, ${rederiveOwnerSql('nr')} AS owner_source_id FROM needs_rederive nr) n
         LEFT JOIN pages p ON n.derived_table = 'pages' AND p.id = n.row_id
         LEFT JOIN timeline_entries te ON n.derived_table = 'timeline_entries' AND te.id = n.row_id
         LEFT JOIN pages tep ON tep.id = te.page_id`,
    );
  } catch (err) { // silent-read-ok: older pre-needs_rederive schema has no table to copy; real read errors still throw
    rethrowCapabilityRefusal(err);
    const code = (err as { code?: string })?.code;
    const msg = err instanceof Error ? err.message : String(err);
    if (code === '42P01' || /relation .*needs_rederive.* does not exist/i.test(msg)) return 0;
    throw err;
  }
  if (rows.length === 0) return 0;
  const inserted = await target.executeRaw<{ derived_id: string }>(
    `WITH resolved AS (
       SELECT r.derived_table,
              CASE
                WHEN r.derived_table = 'pages' AND r.page_slug IS NOT NULL THEN (
                  SELECT tp.id::text FROM pages tp WHERE tp.slug = r.page_slug AND tp.source_id = r.page_source_id
                )
                WHEN r.derived_table = 'timeline_entries' AND r.tl_page_slug IS NOT NULL THEN (
                  SELECT tte.id::text FROM timeline_entries tte JOIN pages ttp ON ttp.id = tte.page_id
                   WHERE ttp.slug = r.tl_page_slug AND ttp.source_id = r.tl_page_source_id
                     AND tte.date = r.tl_date::date AND tte.summary = r.tl_summary
                     AND tte.source IS NOT DISTINCT FROM r.tl_source
                     AND tte.detail IS NOT DISTINCT FROM r.tl_detail
                   ORDER BY tte.id DESC LIMIT 1
                )
                WHEN r.derived_table IN ('pages', 'timeline_entries', 'takes') THEN NULL
                ELSE r.derived_id
              END AS target_id,
              r.source_id, r.request_id::uuid AS request_id, r.reason, r.marked_at::timestamptz AS marked_at
         FROM jsonb_to_recordset($1::text::jsonb) AS r(
           derived_table text, derived_id text, source_id text, request_id text, reason text, marked_at text,
           page_slug text, page_source_id text, tl_page_slug text, tl_page_source_id text,
           tl_date text, tl_summary text, tl_source text, tl_detail text
         )
     )
     INSERT INTO needs_rederive (derived_table, derived_id, source_id, request_id, reason, marked_at)
     SELECT DISTINCT ON (derived_table, target_id) derived_table, target_id, source_id, request_id, reason, marked_at
       FROM resolved
      WHERE target_id IS NOT NULL
        AND (source_id IS NULL OR EXISTS (SELECT 1 FROM sources s WHERE s.id = resolved.source_id))
      ORDER BY derived_table, target_id, marked_at DESC
     ON CONFLICT (derived_table, derived_id) DO UPDATE
       SET source_id = EXCLUDED.source_id, request_id = EXCLUDED.request_id, reason = EXCLUDED.reason, marked_at = EXCLUDED.marked_at
     RETURNING derived_id`,
    [JSON.stringify(rows)],
  );
  return inserted.length;
}
