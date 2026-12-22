/**
 * Row counts and marks for the sources a backup restore detached (backup/restored-sources.ts). Counts only: no slug,
 * title or text leaves the database.
 */
import type { BrainEngine } from '../engine.ts';

type Exec = Pick<BrainEngine, 'executeRaw'>;

export interface RestoredSourceRows { source_id: string; pages: number; facts: number }

/** The tables of the check and the repair that row-level security applies to for the running role: a read of one can come back short. */
export async function rowSecurityLimitedTables(exec: Exec): Promise<string[]> {
  return (await exec.executeRaw<{ t: string }>(`SELECT t FROM unnest(ARRAY['config', 'sources', 'pages', 'facts', 'takes', 'timeline_entries', 'links', 'derivation_inputs', 'owner_only_marks']) AS t
     WHERE to_regclass(t) IS NOT NULL AND pg_catalog.row_security_active(to_regclass(t)::oid) ORDER BY t`)).map(row => row.t);
}

/** Live pages and facts held in each of these sources. */
export async function restoredSourceRows(exec: Exec, sourceIds: readonly string[]): Promise<RestoredSourceRows[]> {
  return exec.executeRaw<RestoredSourceRows>(
    `SELECT s.id AS source_id,
        (SELECT count(*)::int FROM pages p WHERE p.source_id = s.id AND p.deleted_at IS NULL) AS pages,
        (SELECT count(*)::int FROM facts f WHERE f.source_id = s.id) AS facts
     FROM sources s WHERE s.id = ANY($1::text[]) ORDER BY s.id COLLATE "C"`, [[...sourceIds]]);
}

/**
 * Live pages and facts in other sources derived from a row of these sources: the walk gbrain_owner_only_lineage does
 * upward (recorded inputs at any depth, and the synthesized concepts and questions that name an input page), downward.
 */
export async function derivedFromRestoredSources(exec: Exec, sourceIds: readonly string[]): Promise<{ pages: number; facts: number }> {
  const [row] = await exec.executeRaw<{ pages: number; facts: number }>(
    `WITH RECURSIVE held AS MATERIALIZED (SELECT id FROM pages WHERE source_id = ANY($1::text[])),
      seed(t, id) AS (
        SELECT 'pages', h.id::text FROM held h
        UNION ALL SELECT 'facts', f.id::text FROM facts f WHERE f.source_id = ANY($1::text[])
        UNION ALL SELECT 'takes', tk.id::text FROM takes tk JOIN held h ON h.id = tk.page_id
        UNION ALL SELECT 'timeline_entries', te.id::text FROM timeline_entries te JOIN held h ON h.id = te.page_id),
      down(t, id) AS (
        SELECT d.derived_table, d.derived_id FROM derivation_inputs d JOIN seed s ON d.input_table = s.t AND d.input_id = s.id
        UNION SELECT d.derived_table, d.derived_id FROM derivation_inputs d JOIN down ON d.input_table = down.t AND d.input_id = down.id),
      reached(t, id) AS (
        SELECT t, id FROM down
        UNION SELECT 'pages', p.id::text FROM links l JOIN held h ON h.id = l.to_page_id JOIN pages p ON p.id = l.from_page_id
          WHERE p.type IN ('concept', 'question') AND l.link_source = 'concept-provenance' AND l.link_type = 'synthesized_from')
    SELECT
      (SELECT count(*)::int FROM pages p JOIN reached r ON r.t = 'pages' AND r.id = p.id::text WHERE p.deleted_at IS NULL AND NOT (p.source_id = ANY($1::text[]))) AS pages,
      (SELECT count(*)::int FROM facts f JOIN reached r ON r.t = 'facts' AND r.id = f.id::text WHERE NOT (f.source_id = ANY($1::text[]))) AS facts`,
    [[...sourceIds]]);
  return { pages: Number(row?.pages ?? 0), facts: Number(row?.facts ?? 0) };
}

/** Rows with a recorded input that no longer exists, and every row derived from one; rows already marked are left out. */
const UNTRACED_SQL = `WITH RECURSIVE untraced(t, id) AS (
    SELECT d.derived_table, d.derived_id FROM derivation_inputs d WHERE d.input_id ~ '^[0-9]{1,18}$' AND CASE d.input_table
      WHEN 'pages' THEN NOT EXISTS (SELECT 1 FROM pages x WHERE x.id = d.input_id::bigint)
      WHEN 'facts' THEN NOT EXISTS (SELECT 1 FROM facts x WHERE x.id = d.input_id::bigint)
      WHEN 'takes' THEN NOT EXISTS (SELECT 1 FROM takes x WHERE x.id = d.input_id::bigint)
      WHEN 'timeline_entries' THEN NOT EXISTS (SELECT 1 FROM timeline_entries x WHERE x.id = d.input_id::bigint)
      ELSE false END
    UNION SELECT d.derived_table, d.derived_id FROM derivation_inputs d JOIN untraced u ON d.input_table = u.t AND d.input_id = u.id),
  open_rows AS (SELECT u.t, u.id FROM untraced u WHERE NOT EXISTS (SELECT 1 FROM owner_only_marks m WHERE m.row_table = u.t AND m.row_id = u.id))`;

export async function countUntracedDerivedRows(exec: Exec): Promise<number> {
  const [row] = await exec.executeRaw<{ n: number }>(`${UNTRACED_SQL} SELECT count(*)::int AS n FROM open_rows`);
  return Number(row?.n ?? 0);
}

/** Marks those rows in owner_only_marks (migration v322), the record a delete trigger would have left. */
export async function markUntracedDerivedRows(exec: Exec): Promise<number> {
  if (!await countUntracedDerivedRows(exec)) return 0;
  await exec.executeRaw('SELECT gbrain_owner_only_hold()');
  const rows = await exec.executeRaw(`${UNTRACED_SQL} INSERT INTO owner_only_marks (row_table, row_id) SELECT t, id FROM open_rows ON CONFLICT DO NOTHING RETURNING row_id`);
  return rows.length;
}

/** Holds one source row for the rest of the transaction. */
export async function lockRestoredSource(exec: Exec, sourceId: string): Promise<void> {
  await exec.executeRaw('SELECT 1 FROM sources WHERE id = $1 FOR UPDATE', [sourceId]);
}
