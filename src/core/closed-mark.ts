/**
 * The marks `links.origin_field` holds for a link that only closed text states (closed-text.ts says which text that is):
 * their order, the merge every writer uses, and the SQL that tells an open one. Imports nothing but the mention pass's
 * version, so the engines can use it.
 */
import { MARKING_MENTION_VERSION } from './mentions/versions.ts';

/** `private_fact`: a facts row marked private. `closed_text`: a forgotten row, a take not everybody holds, a table that can't be read. */
export type ClosedMark = 'private_fact' | 'closed_text';
/** The marks as an SQL list. */
export const CLOSED_MARKS_SQL = "'private_fact', 'closed_text'";

const RANK: Record<string, number> = { private_fact: 1, closed_text: 2 };
/** How closed the place is that a stored link names: 0 for any `origin_field` that is no mark. */
export const closedRank = (originField: string | null | undefined): number => RANK[originField ?? ''] ?? 0;
/** The mark among a link's `origin_field` values, or undefined. */
export const closedMark = (originField: string | null | undefined): ClosedMark | undefined => closedRank(originField) ? originField as ClosedMark : undefined;

/** Of links that share a key, the one from the most open place stays, at the first one's position. */
export function keepMostOpen<T>(rows: Iterable<T>, key: (row: T) => string, field: (row: T) => string | null | undefined): T[] {
  const kept = new Map<string, T>();
  for (const row of rows) {
    const k = key(row), prior = kept.get(k);
    if (prior === undefined || closedRank(field(row)) < closedRank(field(prior))) kept.set(k, row);
  }
  return [...kept.values()];
}

const WANTED_MARK = /^\[(private_fact|closed_text)\] /;
/** A wanted reference's stored context (wanted_links has no field for the mark, so it leads the text). */
export const wantedContext = (context: string, originField: string | null | undefined): string => {
  const mark = closedMark(originField);
  return `${mark ? `[${mark}] ` : ''}${context}`.slice(0, 240);
};
export const wantedMark = (row: { context: string }): string | undefined => WANTED_MARK.exec(row.context)?.[1];
/** The mark of a wanted_links row as an SQL expression, null for an open one. */
export const wantedMarkSql = (alias: string): string => `substring(${alias}.context FROM '^\\[(private_fact|closed_text)\\] ')`;

/** Config row the links_marked_since migration writes on a brain that had pages: a page whose links were read before it holds links without marks. */
export const LINKS_MARKED_SINCE_KEY = '_internal.links_marked_since';
/** The time it holds as SQL, null on a brain that began with marks. */
export const LINKS_MARKED_SINCE_SQL = `(SELECT value::timestamptz FROM config WHERE key = '${LINKS_MARKED_SINCE_KEY}')`;
/** The same for a read: every time counts as before it while the migration hasn't run, and none on a brain that began with marks. */
const MARKED_SINCE_SQL = `(SELECT CASE WHEN COALESCE(max(value) FILTER (WHERE key = 'version'), '0')::integer < 365 THEN 'infinity'::timestamptz
  ELSE max(value) FILTER (WHERE key = '${LINKS_MARKED_SINCE_KEY}')::timestamptz END FROM config WHERE key IN ('version', '${LINKS_MARKED_SINCE_KEY}'))`;

/**
 * SQL expressions of one stored reference: its mark, the text beside it and the page that states it. `named`: that text is
 * only a name, so any closed row of its page counts. `before`: closed whatever the page holds now.
 */
export interface StoredReference {
  mark: string; context: string; page: string; unread: (page: string) => string; named: string; before?: (privateSources: readonly string[]) => string;
}

/**
 * A reference stored before links were marked, whose page hasn't been read again, and whose text is that of a facts row
 * or take that not everybody reads (or only a name, on a page with such a row): it counts as closed until the page is read. `privateSources` are the sources whose
 * private facts the caller reads.
 */
function unreadClosedSql(r: StoredReference, privateSources: readonly string[]): string {
  const beside = besideSql(r.context);
  const tells = (row: string) => r.named === 'true' ? 'true' : `(${r.named} OR ${overlapsSql(rowTextSql(row), beside)})`;
  // On a brain that began with marks no page is looked up.
  return `(${r.before ? '' : `${MARKED_SINCE_SQL} IS NOT NULL AND `}EXISTS (SELECT 1 FROM pages cp WHERE cp.id = ${r.page} AND ${r.unread('cp')}
    AND (EXISTS (SELECT 1 FROM facts cf WHERE cf.source_id = cp.source_id AND cf.source_markdown_slug = cp.slug AND ${closedFactSql(privateSources)} AND ${tells('cf.fact')})
      OR EXISTS (SELECT 1 FROM takes ct WHERE ct.page_id = cp.id AND ${CLOSED_TAKE_SQL} AND ${tells('ct.claim')})))${r.before ? ` OR ${r.before(privateSources)}` : ''})`;
}
/** A link read from a file stores its name in one of two phrases (commands/extract.ts), one to a code page its path in another (commands/reconcile-links.ts). */
const besideSql = (context: string) => `regexp_replace(regexp_replace(lower(replace(${context}, '\\|', '|')), '^(markdown link|wikilink \\(basename match\\)): \\[(.*)\\]$', '\\2'), '^cited at ', '')`;
const rowTextSql = (text: string) => `btrim(lower(regexp_replace(${text}, '\\s+', ' ', 'g')))`;
/** The stored text is 120 characters to each side of a link, or only the name: it holds the row, lies in it, or holds one end of it. */
const overlapsSql = (text: string, beside: string) => `(strpos(${text}, ${beside}) > 0 OR strpos(${beside}, left(${text}, 24)) > 0 OR strpos(${beside}, right(${text}, 24)) > 0)`;
const closedFactSql = (privateSources: readonly string[]) => `cf.row_num IS NOT NULL AND (${privateSources.length
  ? `(cf.visibility <> 'world' AND cf.source_id NOT IN (${privateSources.map(id => `'${id}'`).join(', ')}))` : `cf.visibility <> 'world'`} OR cf.expired_at IS NOT NULL)`;
const CLOSED_TAKE_SQL = `(ct.holder <> 'world' OR NOT ct.active)`;

const markOpenSql = (r: StoredReference) => `COALESCE(${r.mark}, '') NOT IN (${CLOSED_MARKS_SQL})`;

/** Whether every reader of its page gets the text that states a reference. */
export const openReferenceSql = (r: StoredReference, privateSources: readonly string[] = []): string =>
  `(${markOpenSql(r)} AND NOT ${unreadClosedSql(r, privateSources)})`;

/**
 * openReferenceSql for a statement that goes over every link: the links with the closed rows of each page that hasn't
 * been read again, joined once, as `closed_rows`, `body_unread`, `mentions_unread` and `beside_text` beside the links' own columns.
 * A full join, which Postgres never runs as a nested loop (graph-rank.ts).
 */
export const linksBesideClosedRowsSql = (privateSources: readonly string[] = []): string => `(SELECT s.* FROM (
    SELECT l.*, due.closed_rows, due.body_unread, due.mentions_unread, CASE WHEN due.page_id IS NOT NULL THEN ${besideSql("COALESCE(l.context, '')")} END AS beside_text
      FROM links l
      FULL JOIN (
        SELECT cp.id AS page_id, bool_or(${bodyUnread('cp')}) AS body_unread, bool_or(${mentionsUnread('cp')}) AS mentions_unread, array_agg(c.row_text) AS closed_rows
          FROM pages cp
          JOIN (SELECT cr.id AS page_id, ${rowTextSql('cf.fact')} AS row_text FROM facts cf
                  JOIN pages cr ON cr.source_id = cf.source_id AND cr.slug = cf.source_markdown_slug WHERE ${closedFactSql(privateSources)}
                UNION ALL SELECT ct.page_id, ${rowTextSql('ct.claim')} FROM takes ct WHERE ${CLOSED_TAKE_SQL}) c ON c.page_id = cp.id
         WHERE ${MARKED_SINCE_SQL} IS NOT NULL AND (${bodyUnread('cp')} OR ${mentionsUnread('cp')})
         GROUP BY cp.id
      ) due ON due.page_id = COALESCE(l.origin_page_id, l.from_page_id)
      OFFSET 0
    ) s WHERE s.id IS NOT NULL)`;
/** That filter on a row `l` of linksBesideClosedRowsSql. */
export function openBesideClosedRowsSql(l: string, privateSources: readonly string[] = []): string {
  const r = storedLink(l);
  return `(${markOpenSql(r)} AND NOT (CASE WHEN ${isMention(l)} THEN ${l}.mentions_unread
        WHEN ${isBodyLink(l)} THEN ${l}.body_unread AND EXISTS (SELECT 1 FROM unnest(${l}.closed_rows) AS closed_row WHERE ${overlapsSql('closed_row', `${l}.beside_text`)})
        ELSE false END IS TRUE)
    AND NOT CASE WHEN ${isDatedLink(l)} THEN ${unreadClosedSql(r, privateSources)} ELSE false END)`;
}

/** The links read from a page's text; a relationship written by hand or in frontmatter is as open as its page. */
const bodyUnread = (page: string) => `(${page}.links_extracted_at < ${MARKED_SINCE_SQL} OR ${page}.links_extracted_at IS NULL AND ${MARKED_SINCE_SQL} IS NOT NULL)`;
const mentionsUnread = (page: string) => `(${MARKED_SINCE_SQL} IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM page_mention_state cs WHERE cs.page_id = ${page}.id AND cs.mention_version >= ${MARKING_MENTION_VERSION}))`;
export const isBodyLink = (l: string) => `(${l}.link_source IS NULL OR ${l}.link_source IN ('markdown', 'wikilink-resolved'))`;
/** The mention pass writes the plain ones again and marks the others (mentions/pass.ts). */
const isMention = (l: string) => `(${l}.link_source = 'mentions')`;
/** Links that no pass reads again: only their own date tells whether they could be marked. */
export const isDatedLink = (l: string) => `(${l}.link_source = 'mcp-remote-mention')`;
export const storedLink = (l: string): StoredReference => ({
  mark: `${l}.origin_field`, context: `COALESCE(${l}.context, '')`, page: `COALESCE(${l}.origin_page_id, ${l}.from_page_id)`,
  unread: page => `CASE WHEN ${isBodyLink(l)} THEN ${bodyUnread(page)} WHEN ${isMention(l)} THEN ${mentionsUnread(page)}
      WHEN ${isDatedLink(l)} THEN ${l}.created_at < ${MARKED_SINCE_SQL} ELSE false END`,
  named: isMention(l),
});
export const storedWanted = (w: string): StoredReference => ({
  mark: wantedMarkSql(w), context: `${w}.context`, page: `${w}.origin_page_id`, unread: page => `(${w}.producer = 'body' AND ${bodyUnread(page)})`, named: 'false',
});
/** Whether the ledger recorded a closed row on page `slug`: one a page no longer holds counts, for what was recorded or kept without a mark. */
const heldClosedRowSql = (source: string, slug: string, privateSources: readonly string[]) => `EXISTS (SELECT 1 FROM belief_events was WHERE was.source_id = ${source} AND was.slug = ${slug} AND (was.subject_kind = 'take' AND was.value->>'holder' <> 'world'
        OR was.subject_kind = 'fact' AND (was.event_type = 'fact.withdrawn' OR was.visibility <> 'world'${privateSources.length ? ` AND was.source_id NOT IN (${privateSources.map(id => `'${id}'`).join(', ')})` : ''})))`;
/**
 * The mark the ledger records with a link and its dates (belief/subjects.ts), null for an open link. One from before the
 * marks is `closed_text` on a page that holds or held a closed row, until that page is read again.
 */
export function recordedMarkSql(l: string): string {
  const r = storedLink(l);
  return `CASE WHEN NOT ${markOpenSql(r)} THEN ${r.mark} WHEN ${l}.created_at < ${MARKED_SINCE_SQL} AND (${unreadClosedSql({ ...r, named: 'true' }, [])}
    OR EXISTS (SELECT 1 FROM pages kp WHERE kp.id = ${r.page} AND ${r.unread('kp')} AND ${heldClosedRowSql('kp.source_id', 'kp.slug', [])})) THEN 'closed_text' END`;
}
/**
 * A link of the belief ledger: an event `e` of a link or of its dates, each recorded with its link's mark (null when open).
 * One without a mark, from an earlier version, is closed when the page of its stream holds or held a closed row, or has another name now.
 */
export const recordedLink = (e: string): StoredReference => {
  const page = `(SELECT ep.id FROM pages ep WHERE ep.source_id = ${e}.source_id AND ep.slug = ${e}.slug AND ep.deleted_at IS NULL)`;
  const unmarked = `((${e}.subject_kind = 'link_transition' OR COALESCE(${e}.subject_key::jsonb->>4, 'markdown') IN ('markdown', 'wikilink-resolved', 'mentions', 'mcp-remote-mention')) AND (${e}.cause->'label' ? 'mark') IS NOT TRUE)`;
  return {
    mark: `COALESCE(${e}.cause->'label'->>'mark', ${e}.value->>'origin_field')`, context: `COALESCE(${e}.value->>'context', '')`, page, unread: () => unmarked, named: 'true',
    before: privateSources => `(${unmarked} AND (${page} IS NULL OR ${heldClosedRowSql(`${e}.source_id`, `${e}.slug`, privateSources)}))`,
  };
};
/** Whether page `alias` still holds links or wanted references without marks from its own text. */
export const holdsUnmarkedSql = (alias: string): string => `(${bodyUnread(alias)} AND (EXISTS (SELECT 1 FROM links ul WHERE (ul.origin_page_id = ${alias}.id OR ul.origin_page_id IS NULL AND ul.from_page_id = ${alias}.id)
    AND ${isBodyLink('ul')} AND ${markOpenSql(storedLink('ul'))}) OR EXISTS (SELECT 1 FROM wanted_links uw WHERE uw.origin_page_id = ${alias}.id AND uw.producer = 'body' AND ${wantedMarkSql('uw')} IS NULL)))`;
const JOINING_PAGE_SQL = '(SELECT id FROM pages WHERE source_id = $1 AND slug = $2)';
/**
 * Marks the links and wanted references of page `$2` in source `$1` that a read holds back for want of a mark. A page that joins
 * another one needs it before its facts and takes go over: what was open stays open there and what was closed stays closed.
 */
export const SETTLE_LINKS_SQL = `WITH wanted AS (UPDATE wanted_links w SET context = left('[closed_text] ' || w.context, 240)
    WHERE w.origin_page_id = ${JOINING_PAGE_SQL} AND ${markOpenSql(storedWanted('w'))} AND ${unreadClosedSql(storedWanted('w'), [])})
  UPDATE links l SET origin_field = 'closed_text'
  WHERE (l.origin_page_id = ${JOINING_PAGE_SQL} OR l.origin_page_id IS NULL AND l.from_page_id = ${JOINING_PAGE_SQL}) AND ${markOpenSql(storedLink('l'))} AND ${unreadClosedSql(storedLink('l'), [])}`;
/** Whether page `alias` holds a facts row or take that not everybody reads. */
export const holdsClosedRowsSql = (alias: string): string => `(EXISTS (SELECT 1 FROM facts cf WHERE cf.source_id = ${alias}.source_id AND cf.source_markdown_slug = ${alias}.slug AND ${closedFactSql([])})
    OR EXISTS (SELECT 1 FROM takes ct WHERE ct.page_id = ${alias}.id AND ${CLOSED_TAKE_SQL}))`;
