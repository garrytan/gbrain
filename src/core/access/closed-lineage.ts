/**
 * A source a restore left closed (belief/closed-sources.ts) reads as nobody, and so does what a job made from it in
 * another source: a saved `think` answer, a take, a timeline row or a fact whose recorded inputs (`derivation_inputs`,
 * followed transitively) reach a row there. Nothing is stored for it: the test reads the closing marks each time, so the
 * derived row reads again when the source's owner opens the source. An input row that is gone may have been one of the
 * closed source's, so it counts as one while a mark exists. A concept's or question's input pages are tested apart
 * (originAllowedSql). A role that cannot read every derivation edge reads every such row as closed.
 */
import { DERIVATION_INPUTS_READABLE_SQL } from '../facts/provenance-slug-sql.ts';

const MARKED = `SELECT source_id FROM access_pending_coverage WHERE prefix = '' AND detail -> 'purge_replay' IS NOT NULL`;
/** An edge's input, a page always by its id: one recorded as `source:slug` is looked up, so its own inputs are followed too. NULL when that page is gone. */
const INPUT_ID = `CASE WHEN cl_d.input_table = 'pages' AND cl_d.input_id !~ '^[0-9]{1,18}$'
      THEN (SELECT cl_s.id::text FROM pages cl_s WHERE cl_s.source_id = split_part(cl_d.input_id, ':', 1) AND cl_s.slug = substr(cl_d.input_id, strpos(cl_d.input_id, ':') + 1)) ELSE cl_d.input_id END`;
const ID = `(CASE WHEN cl_up.id ~ '^[0-9]{1,18}$' THEN cl_up.id::bigint END)`;
/** The source of the input `cl_up`; NULL when its row is gone. */
const INPUT_SOURCE = `CASE cl_up.t WHEN 'pages' THEN (SELECT cl_p.source_id FROM pages cl_p WHERE cl_p.id = ${ID})
      WHEN 'facts' THEN (SELECT cl_f.source_id FROM facts cl_f WHERE cl_f.id = ${ID})
      WHEN 'takes' THEN (SELECT cl_tp.source_id FROM takes cl_t JOIN pages cl_tp ON cl_tp.id = cl_t.page_id WHERE cl_t.id = ${ID})
      WHEN 'timeline_entries' THEN (SELECT cl_ep.source_id FROM timeline_entries cl_e JOIN pages cl_ep ON cl_ep.id = cl_e.page_id WHERE cl_e.id = ${ID}) END`;

/**
 * The `table` row `alias` was made from a row of a closed source. `alias` and `closedSources`, a SELECT of the closed
 * sources' ids, are code-provided literals. Export passes the list it already has, for a role that may not read the marks.
 */
export function madeFromClosedSourceSql(table: 'pages' | 'facts' | 'takes' | 'timeline_entries', alias: string, closedSources = MARKED): string {
  return `(EXISTS (${closedSources}) AND (NOT ${DERIVATION_INPUTS_READABLE_SQL} OR EXISTS (WITH RECURSIVE cl_walk(t, id) AS (
      SELECT cl_d.input_table, ${INPUT_ID} FROM derivation_inputs cl_d WHERE cl_d.derived_table = '${table}' AND cl_d.derived_id = ${alias}.id::text
      UNION SELECT cl_d.input_table, ${INPUT_ID} FROM derivation_inputs cl_d JOIN cl_walk ON cl_d.derived_table = cl_walk.t AND cl_d.derived_id = cl_walk.id)
    SELECT 1 FROM (SELECT ${INPUT_SOURCE} AS source_id FROM cl_walk cl_up) cl_in WHERE cl_in.source_id IS NULL OR cl_in.source_id IN (${closedSources}))))`;
}

/**
 * ` AND NOT` that test, for a remote read of `alias`, the owner's own remote reads too. Empty unless the caller's record
 * holds a whole source that reads as nobody or tests coverage live, so the SQL of an ordinary brain is unchanged.
 */
export function notMadeFromClosedSourceSql(access: { folderCoverage: readonly { prefix: string }[]; liveFolderCoverage?: boolean } | null | undefined,
  table: Parameters<typeof madeFromClosedSourceSql>[0], alias: string): string {
  return access && (access.liveFolderCoverage || access.folderCoverage.some(c => c.prefix === '')) ? ` AND NOT ${madeFromClosedSourceSql(table, alias)}` : '';
}
