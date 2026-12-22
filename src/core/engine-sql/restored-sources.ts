/**
 * Row counts and marks for the sources a backup restore detached (backup/restored-sources.ts). Only listUntracedPages
 * returns slugs, for the repair's preview; no title or text leaves the database.
 */
import type { BrainEngine } from '../engine.ts';
import { ownerOnlySourceSql } from '../access/owner-only.ts';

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

/** Config row of the untraced rows a repair marked (`closed`) and the ones the owner opened again (`reopened`), as [table, id] pairs. */
const RECORD_KEY = 'restore.untraced_rows';
const RECORDED = (list: 'closed' | 'reopened'): string =>
  `SELECT e->>0 AS t, e->>1 AS id FROM config c CROSS JOIN LATERAL jsonb_array_elements(c.value::jsonb->'${list}') e WHERE c.key = '${RECORD_KEY}'`;
const NOT_REOPENED = (t: string, id: string): string => `NOT EXISTS (SELECT 1 FROM reopened o WHERE o.t = ${t} AND o.id = ${id})`;
const EXISTS_IN = (t: string, id: string): string => `CASE WHEN ${id} !~ '^[0-9]{1,18}$' THEN true
      WHEN ${t} = 'pages' THEN EXISTS (SELECT 1 FROM pages x WHERE x.id = ${id}::bigint)
      WHEN ${t} = 'facts' THEN EXISTS (SELECT 1 FROM facts x WHERE x.id = ${id}::bigint)
      WHEN ${t} = 'takes' THEN EXISTS (SELECT 1 FROM takes x WHERE x.id = ${id}::bigint)
      WHEN ${t} = 'timeline_entries' THEN EXISTS (SELECT 1 FROM timeline_entries x WHERE x.id = ${id}::bigint)
      ELSE true END`;
/** A synthesized page `p` outside the sources that are owner-only, or that lost it ($1). */
const OPEN_CONCEPT = `p.type IN ('concept', 'question') AND NOT (p.source_id = ANY($1::text[])) AND NOT ${ownerOnlySourceSql('p.source_id')}`;

/**
 * Rows whose input may have been an owner-only row that no longer exists: a recorded input is gone, or the row is a
 * concept or question with no recorded input at all (its synthesized_from link goes with the input page). Every row
 * derived from one follows. The walk stops at a row the owner opened again; `open_rows` are the existing rows not marked.
 */
const UNTRACED_SQL = `WITH RECURSIVE reopened AS MATERIALIZED (${RECORDED('reopened')}),
  untraced(t, id) AS (
    SELECT d.derived_table, d.derived_id FROM derivation_inputs d
      WHERE NOT ${EXISTS_IN('d.input_table', 'd.input_id')} AND ${NOT_REOPENED('d.derived_table', 'd.derived_id')}
    UNION ALL SELECT 'pages', p.id::text FROM pages p WHERE ${OPEN_CONCEPT} AND ${NOT_REOPENED("'pages'", 'p.id::text')}
      AND NOT EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = p.id AND l.link_source = 'concept-provenance' AND l.link_type = 'synthesized_from')
      AND NOT EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.derived_table = 'pages' AND d.derived_id = p.id::text)
    UNION SELECT d.derived_table, d.derived_id FROM derivation_inputs d JOIN untraced u ON d.input_table = u.t AND d.input_id = u.id
      WHERE ${NOT_REOPENED('d.derived_table', 'd.derived_id')}),
  open_rows AS (SELECT u.t, u.id FROM untraced u WHERE ${EXISTS_IN('u.t', 'u.id')}
    AND NOT EXISTS (SELECT 1 FROM owner_only_marks m WHERE m.row_table = u.t AND m.row_id = u.id))`;

/**
 * `rows`: untraced rows still open. `unsure`: concepts and questions still open that have a recorded input; one that also
 * had an owner-only input deleted since the restore looks the same. `lost` names the sources whose own repair is pending.
 */
export async function countUntracedRows(exec: Exec, lost: readonly string[]): Promise<{ rows: number; unsure: number }> {
  const [row] = await exec.executeRaw<{ rows: number; unsure: number }>(`${UNTRACED_SQL} SELECT (SELECT count(*)::int FROM open_rows) AS rows,
    (SELECT count(*)::int FROM pages p WHERE ${OPEN_CONCEPT} AND ${NOT_REOPENED("'pages'", 'p.id::text')} AND NOT gbrain_owner_only_lineage('pages', p.id)
      AND NOT EXISTS (SELECT 1 FROM untraced u WHERE u.t = 'pages' AND u.id = p.id::text)) AS unsure`, [[...lost]]);
  return { rows: Number(row?.rows ?? 0), unsure: Number(row?.unsure ?? 0) };
}

export interface UntracedPage { source_id: string; slug: string }

/** The pages among the untraced rows still open. */
export async function listUntracedPages(exec: Exec, lost: readonly string[]): Promise<UntracedPage[]> {
  return exec.executeRaw<UntracedPage>(`${UNTRACED_SQL} SELECT p.source_id, p.slug FROM pages p JOIN open_rows r ON r.t = 'pages' AND r.id = p.id::text
    ORDER BY p.source_id COLLATE "C", p.slug COLLATE "C"`, [[...lost]]);
}

/** Marks those rows in owner_only_marks (migration v322), the record a delete trigger would have left, and records which ones it marked. */
export async function markUntracedRows(exec: Exec): Promise<number> {
  if (!(await countUntracedRows(exec, [])).rows) return 0;
  await exec.executeRaw('SELECT gbrain_owner_only_hold()');
  await exec.executeRaw(`INSERT INTO config (key, value) VALUES ('${RECORD_KEY}', '{"closed":[],"reopened":[]}') ON CONFLICT (key) DO NOTHING`);
  await exec.executeRaw(`SELECT 1 FROM config WHERE key = '${RECORD_KEY}' FOR UPDATE`);
  const rows = await exec.executeRaw<{ t: string; id: string }>(`${UNTRACED_SQL} INSERT INTO owner_only_marks (row_table, row_id) SELECT t, id FROM open_rows ON CONFLICT DO NOTHING RETURNING row_table AS t, row_id AS id`, [[]]);
  await exec.executeRaw(`UPDATE config SET value = jsonb_set(value::jsonb, '{closed}', value::jsonb->'closed' || $1::text::jsonb)::text WHERE key = '${RECORD_KEY}'`, [JSON.stringify(rows.map(r => [r.t, r.id]))]);
  return rows.length;
}

/** The page's id when a repair marked it as untraced and nobody opened it again since. */
export async function closedUntracedPage(exec: Exec, page: UntracedPage): Promise<string | null> {
  const [row] = await exec.executeRaw<{ id: string }>(`SELECT p.id::text AS id FROM pages p JOIN (${RECORDED('closed')}) c ON c.t = 'pages' AND c.id = p.id::text
    JOIN owner_only_marks m ON m.row_table = 'pages' AND m.row_id = p.id::text WHERE p.source_id = $1 AND p.slug = $2`, [page.source_id, page.slug]);
  return row?.id ?? null;
}

/**
 * Takes the marks a repair made off these pages, and off the rows it marked only because they derive from them. A row
 * that is untraced on its own, or that a delete trigger marked, stays closed. Returns the rows opened.
 */
export async function reopenUntracedPages(exec: Exec, ids: readonly string[]): Promise<number> {
  await exec.executeRaw(`SELECT 1 FROM config WHERE key = '${RECORD_KEY}' FOR UPDATE`);
  await exec.executeRaw(`UPDATE config SET value = jsonb_set(value::jsonb, '{reopened}', value::jsonb->'reopened' || $1::text::jsonb)::text WHERE key = '${RECORD_KEY}'`, [JSON.stringify(ids.map(id => ['pages', id]))]);
  const opened = await exec.executeRaw<{ t: string; id: string }>(`${UNTRACED_SQL}, down(t, id) AS (
      SELECT 'pages', x FROM unnest($2::text[]) x
      UNION SELECT d.derived_table, d.derived_id FROM derivation_inputs d JOIN down ON d.input_table = down.t AND d.input_id = down.id)
    DELETE FROM owner_only_marks m USING down, (${RECORDED('closed')}) c WHERE m.row_table = down.t AND m.row_id = down.id AND c.t = down.t AND c.id = down.id
      AND NOT EXISTS (SELECT 1 FROM untraced u WHERE u.t = down.t AND u.id = down.id) RETURNING m.row_table AS t, m.row_id AS id`, [[], [...ids]]);
  await exec.executeRaw(`UPDATE config SET value = jsonb_set(value::jsonb, '{closed}', (SELECT coalesce(jsonb_agg(e), '[]') FROM jsonb_array_elements(value::jsonb->'closed') e WHERE NOT ($1::text::jsonb @> jsonb_build_array(e))))::text WHERE key = '${RECORD_KEY}'`, [JSON.stringify(opened.map(r => [r.t, r.id]))]);
  return opened.length;
}

/** Whether the page still reads as owner-only. */
export async function pageStillOwnerOnly(exec: Exec, id: string): Promise<boolean> {
  return (await exec.executeRaw<{ closed: boolean }>("SELECT gbrain_owner_only_lineage('pages', $1::bigint) AS closed", [id]))[0]?.closed !== false;
}

/** Holds one source row for the rest of the transaction. */
export async function lockRestoredSource(exec: Exec, sourceId: string): Promise<void> {
  await exec.executeRaw('SELECT 1 FROM sources WHERE id = $1 FOR UPDATE', [sourceId]);
}
