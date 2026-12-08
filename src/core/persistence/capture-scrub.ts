/**
 * The page purge's half of the Postgres shadow write capture (src/shadow/capture-hooks.ts owns the rest). It lives outside src/shadow/ so a purge
 * loads no shadow module: with shadow mode off the process loads only src/shadow/state.ts (test/shadow-off-cost.test.ts). A purge with no
 * capture installed costs one catalog read.
 */
import type { BrainEngine } from '../engine.ts';
import { servesRawSql } from '../rust-engine/errors.ts';

export const CAPTURE_IMAGES = 'engine_shadow_row_images';
export const CAPTURE_GAPS = 'engine_shadow_capture_gaps';
/** The comment every capture object carries; a table that only shares a capture table's name lacks it and is never swept, adopted or dropped. */
export const CAPTURE_COMMENT = 'GBRAIN:RLS_EXEMPT reason=shadow write capture';

/** True when the brain's own schema has the capture (both tables carry CAPTURE_COMMENT, as install checks) and the role may read and delete its images and add a gap. */
async function sweepable(engine: Pick<BrainEngine, 'executeRaw'>): Promise<boolean> {
  // The capture lives only in a Postgres brain's own schema: an engine without raw SQL (the Rust engine) holds none, so there is nothing to sweep.
  if (!servesRawSql(engine)) return false;
  const own = (t: string): string => `starts_with(coalesce(obj_description(to_regclass(format('%I.%I', current_schema(), '${t}')), 'pg_class'), ''), $1)`;
  const [present] = await engine.executeRaw<{ ok: boolean }>(`SELECT CASE WHEN to_regclass(format('%I.%I', current_schema(), '${CAPTURE_IMAGES}')) IS NOT NULL AND to_regclass(format('%I.%I', current_schema(), '${CAPTURE_GAPS}')) IS NOT NULL
    AND ${own(CAPTURE_IMAGES)} AND ${own(CAPTURE_GAPS)} THEN has_table_privilege('${CAPTURE_IMAGES}', 'SELECT') AND has_table_privilege('${CAPTURE_IMAGES}', 'DELETE') AND has_table_privilege('${CAPTURE_GAPS}', 'INSERT') ELSE false END AS ok`, [CAPTURE_COMMENT]);
  return present?.ok === true;
}

/**
 * A purge's sweep of the capture (in the purge's own transaction, after the page rows are deleted): every image of the purged pages, their links and
 * projection jobs goes, the old page bodies with them, and one gap row ('purged') makes every sample whose window covers the purge uncomparable
 * (capture_gap), never compared against a before picture with rows missing. Nothing when there is no capture. A role that neither owns the image
 * table nor bypasses row-level security deletes nothing (the insert-only policy lets no role but the owner see a row); its copies go with the
 * 10-minute trim (src/shadow/pg-capture.ts) or at stop; a role refused SELECT or DELETE on the images or INSERT on the gaps skips the sweep. A stop that drops the tables while
 * the sweep waits on them fails that purge once (run it again). Returns the images removed.
 */
export async function scrubCapturedPages(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: readonly string[], pageIds: readonly number[] = []): Promise<number> {
  if (!slugs.length && !pageIds.length) return 0;
  // A role that cannot delete images or add a gap skips the sweep: a statement it is refused would abort the purge's own transaction.
  // Each privilege on its own: has_table_privilege with a list is true when ANY of them is held. CASE keeps the checks off a missing table.
  // Only the purging brain's own schema (current_schema()): under search_path "tenant, public" a tenant with no capture never reaches public's.
  if (!(await sweepable(engine))) return 0;
  // The pages' ids: those passed, and those their own images name (a caller that deleted the rows by slug).
  const [row] = await engine.executeRaw<{ n: number }>(`WITH ids AS MATERIALIZED (SELECT $2::text[] || coalesce((SELECT array_agg(DISTINCT p.key) FROM ${CAPTURE_IMAGES} p WHERE p.rel = 'pages' AND p.alt && $1::text[]), '{}') AS a),
    d AS (DELETE FROM ${CAPTURE_IMAGES} i WHERE i.op IN ('I', 'U', 'D') AND (
      (i.rel = 'pages' AND (i.key = ANY((SELECT a FROM ids)::text[]) OR i.alt && $1::text[]))
      OR (i.rel = 'links' AND i.alt && (SELECT a FROM ids))
      OR (i.rel = 'page_projection_jobs' AND i.alt && $3::text[])) RETURNING 1),
    g AS (INSERT INTO ${CAPTURE_GAPS} (code) SELECT 'purged' WHERE EXISTS (SELECT 1 FROM d) RETURNING 1)
    SELECT (SELECT count(*)::int FROM d) AS n, (SELECT count(*) FROM g) AS g`,
  [slugs.map((slug) => `${sourceId}\u001f${slug}`), pageIds.map(String), [...slugs]]);
  return Number(row?.n ?? 0);
}

/**
 * A source removal's sweep (its pages deleted by cascade or in batches): every image that names a page of the source, as scrubCapturedPages. Nothing
 * when there is no capture, nothing a role cannot see (the insert-only policy), and no sweep for a role refused SELECT or DELETE on the images or
 * INSERT on the gaps. Returns the images removed.
 */
export async function scrubCapturedSource(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string): Promise<number> {
  if (!(await sweepable(engine))) return 0; // the same check as scrubCapturedPages, before the read of the source's slugs
  const [row] = await engine.executeRaw<{ slugs: string[] | null }>(`SELECT array_agg(DISTINCT substr(a, length($1) + 2)) AS slugs FROM ${CAPTURE_IMAGES} i, unnest(i.alt) a
    WHERE i.rel = 'pages' AND starts_with(a, $1 || chr(31))`, [sourceId]);
  return row?.slugs?.length ? scrubCapturedPages(engine, sourceId, row.slugs) : 0;
}
