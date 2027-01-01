/**
 * A source a restore left closed (belief/closed-sources.ts) reads as nobody, and so does what a job made from it in
 * another source: a saved `think` answer, a take, a timeline row or a fact whose recorded inputs (`derivation_inputs`,
 * followed transitively) reach a row there. Nothing is stored for it: the test reads the closing marks each time, so the
 * derived row reads again when the source's owner opens the source. An input row that is gone may have been one of the
 * closed source's, so it counts as one while a mark exists. Another note that states a fact too
 * (engine-sql/restated-facts.ts) is no input: the fact was not made from it. A page whose text holds such a fact, take or timeline row
 * counts as made from its inputs too, and closes as a whole. A concept's or question's input pages are tested apart
 * (originAllowedSql). A role that cannot read every derivation edge, or one of the
 * other tables the test follows, reads every row as closed.
 */
import { RESTATING_PAGES, RESTATING_WINDOWS } from '../engine-sql/restating-tables.ts';
import { tablesReadableUnderRlsSql } from '../facts/provenance-slug-sql.ts';

const MARKED = `SELECT source_id FROM access_pending_coverage WHERE prefix = '' AND detail -> 'purge_replay' IS NOT NULL`;
/** This database role sees every edge and rename, and the facts, takes and timeline rows its policies give it. */
const READABLE = `gbrain_owner_only_reads_complete('derivation_inputs', 'r') AND gbrain_owner_only_reads_complete('slug_rename_history', 'r') AND ${tablesReadableUnderRlsSql(['facts', 'takes', 'timeline_entries'], 'elig_cl', { allowRestrictive: true })}`;
const number = (text: string) => `(CASE WHEN ${text} ~ '^[0-9]{1,18}$' THEN ${text}::bigint END)`;
const INPUT = number('cl_d.input_id'), KIND = `split_part(cl_m.k, ':', 1)`, ID = `substr(cl_m.k, strpos(cl_m.k, ':') + 1)`;
/** The source of an edge's input by its table; NULL when that row is gone. A `~closed:` input names no row, and always comes with the one that does. A page may be named as `source:slug`, which says nothing once a page of that name was renamed. */
const INPUT_SOURCES: Readonly<Record<string, readonly [join: string, source: string]>> = {
  pages: [`LEFT JOIN pages cl_p ON cl_p.id::text = cl_d.input_id LEFT JOIN pages cl_s ON cl_s.source_id || ':' || cl_s.slug = cl_d.input_id
        LEFT JOIN slug_rename_history cl_h ON cl_h.source_id || ':' || cl_h.old_slug = cl_d.input_id`, 'COALESCE(cl_p.source_id, CASE WHEN cl_h.old_slug IS NULL THEN cl_s.source_id END)'],
  facts: [`LEFT JOIN facts cl_f ON cl_f.id = ${INPUT}`, 'cl_f.source_id'],
  takes: [`LEFT JOIN takes cl_t ON cl_t.id = ${INPUT} LEFT JOIN pages cl_p ON cl_p.id = cl_t.page_id`, 'cl_p.source_id'],
  timeline_entries: [`LEFT JOIN timeline_entries cl_e ON cl_e.id = ${INPUT} LEFT JOIN pages cl_p ON cl_p.id = cl_e.page_id`, 'cl_p.source_id'],
};

/**
 * Every row outside the closed sources that was made from one, as `table:id`: first the rows with an input there or one that is gone,
 * then what was made from those, and the page each made fact, take or timeline row stands on. It names no row of the query around it,
 * so that works it out once. The array keeps the planner's row estimate small: a large one starts PostgreSQL's compiler for every read.
 */
function madeRows(closed: string): string {
  const edge = `cl_d.derived_table || ':' || cl_d.derived_id`;
  const first = Object.entries(INPUT_SOURCES).map(([table, [join, source]]) =>
    `SELECT ${edge} FROM derivation_inputs cl_d ${join}
        WHERE cl_d.input_table = '${table}' AND NOT starts_with(cl_d.input_id, '~closed:') AND (${source} IS NULL OR ${source} IN (${closed}))`);
  return `WITH RECURSIVE cl_made(k) AS (SELECT cl_m.k FROM unnest(ARRAY(${first.join('\n        UNION ALL ')}
        UNION ALL SELECT ${edge} FROM derivation_inputs cl_d WHERE cl_d.input_table NOT IN ('${[...Object.keys(INPUT_SOURCES), RESTATING_PAGES, RESTATING_WINDOWS].join("', '")}'))) cl_m(k)
        WHERE COALESCE(CASE ${KIND} WHEN 'pages' THEN (SELECT cl_p.source_id FROM pages cl_p WHERE cl_p.id = ${number(ID)}) WHEN 'facts' THEN (SELECT cl_f.source_id FROM facts cl_f WHERE cl_f.id = ${number(ID)}) END, '') NOT IN (${closed})
      UNION SELECT cl_n.k FROM cl_made cl_m CROSS JOIN LATERAL (
        SELECT ${edge} FROM derivation_inputs cl_d WHERE cl_d.input_table = ${KIND} AND cl_d.input_id = ${ID}
        UNION ALL SELECT ${edge} FROM pages cl_p JOIN derivation_inputs cl_d ON cl_d.input_table = 'pages' AND cl_d.input_id = cl_p.source_id || ':' || cl_p.slug WHERE ${KIND} = 'pages' AND cl_p.id = ${number(ID)}
        UNION ALL SELECT 'pages:' || cl_p.id FROM facts cl_f JOIN pages cl_p ON cl_p.source_id = cl_f.source_id AND cl_p.slug = cl_f.source_markdown_slug WHERE ${KIND} = 'facts' AND cl_f.id = ${number(ID)}
        UNION ALL SELECT 'pages:' || cl_t.page_id FROM takes cl_t WHERE ${KIND} = 'takes' AND cl_t.id = ${number(ID)}
        UNION ALL SELECT 'pages:' || cl_e.page_id FROM timeline_entries cl_e WHERE ${KIND} = 'timeline_entries' AND cl_e.id = ${number(ID)}) cl_n(k))`;
}

/**
 * The `table` row `alias` was made from a row of a closed source. `alias` and `closedSources`, a SELECT of the closed
 * sources' ids, are code-provided literals. Export passes the list it already has, for a role that may not read the marks.
 */
export function madeFromClosedSourceSql(table: 'pages' | 'facts' | 'takes' | 'timeline_entries', alias: string, closedSources = MARKED): string {
  return `(EXISTS (${closedSources}) AND (NOT (${READABLE}) OR '${table}:' || ${alias}.id IN (${madeRows(closedSources)}
    SELECT k FROM cl_made)))`;
}

/**
 * ` AND NOT` that test, for a remote read of `alias`, the owner's own remote reads too. Empty unless the caller's record
 * holds a whole source that reads as nobody or tests coverage live, so the SQL of an ordinary brain is unchanged. A live
 * record that found no closed source just before its reads (`nothingClosed`) goes without it: PostgreSQL plans the whole
 * test for every read, also when no mark exists.
 */
export function notMadeFromClosedSourceSql(access: { folderCoverage: readonly { prefix: string }[]; liveFolderCoverage?: boolean; nothingClosed?: boolean } | null | undefined,
  table: Parameters<typeof madeFromClosedSourceSql>[0], alias: string): string {
  return access && ((access.liveFolderCoverage && !access.nothingClosed) || access.folderCoverage.some(c => c.prefix === '')) ? ` AND NOT ${madeFromClosedSourceSql(table, alias)}` : '';
}
