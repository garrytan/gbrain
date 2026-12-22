/**
 * The database half of a fact purge's place search (facts/purge-places.ts): every table the deletion inventory says can
 * hold memory text, searched one way. A new text-bearing table is searched as soon as test/deletion-inventory.test.ts
 * has made its author classify it.
 */
import { DELETION_INVENTORY } from '../deletion-inventory.ts';
import { outcomeMarkerSql } from '../facts/audit-sources.ts';
import { quoteIdentifier } from '../search/embedding-column.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import { joinFragments, renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

/** One inventory table as this database has it: the columns to search and how a row is tied to the source and named. */
export interface PlaceTable { table: string; columns: Array<{ name: string; bytes: boolean }>; has: ReadonlySet<string> }

/** Vector and lexeme columns carry no readable text. */
const UNREADABLE = /embedding|search_vector/;
/** The sweep's own to-do list: it holds the needles until the sweep ends, and the sweep's state gates completion itself. */
const NOT_A_PLACE = new Set(['page_segment_derivation_purges']);

/** The inventory's tables that can hold memory text and exist here (a restored archive may predate some), with their readable columns. */
export async function listPurgePlaceTables(raw: EngineRawRead): Promise<PlaceTable[]> {
  const entries = DELETION_INVENTORY.filter(e => (e.class !== 'out_of_scope' || e.reason === 'probed_reported') && !NOT_A_PLACE.has(e.table));
  const rows = await raw<{ t: string; c: string; bytes: boolean }>(`SELECT table_name::text AS t, column_name::text AS c, udt_name = 'bytea' AS bytes
    FROM information_schema.columns WHERE table_schema = ANY(current_schemas(false)) AND table_name = ANY($1::text[]) ORDER BY 1, ordinal_position`, [entries.map(e => e.table)]);
  const columns = new Map<string, Array<{ name: string; bytes: boolean }>>();
  for (const row of rows) columns.set(row.t, [...columns.get(row.t) ?? [], { name: row.c, bytes: row.bytes }]);
  return entries.flatMap(entry => {
    const present = columns.get(entry.table);
    if (!present) return [];
    const wanted = new Set((entry.probe ?? entry.columns).filter(name => !UNREADABLE.test(name)));
    return [{ table: entry.table, columns: present.filter(c => wanted.has(c.name)), has: new Set(present.map(c => c.name)) }];
  });
}

/** What to look for: PostgreSQL patterns of a purged fact's `fact_id=<id>` entry, and the claim's own words with single spaces between them (`squashBlanks`; `quoted` for text and stored JSON, `claims` for bytes). */
export interface PlaceNeedles { linked: string[]; quoted: string[]; claims: string[] }
export interface PlaceRow { source: string | null; slug: string | null; state: string | null; linked: boolean; quoted: boolean; rows: number; total: number }

/** The blanks String.prototype.trim removes and PostgreSQL's \\s may not: the timeline parser trims them around a detail line. */
const BLANK = '\\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff', BLANKS = `(?:[${BLANK}]|\\\\[0-7]{3})*`;
/** Line wraps and doubled spaces do not hide a quoted claim: every run of blanks, also one written as `\\n` in stored JSON, is one space. */
const BLANK_RUN = `([${BLANK}]|\\\\[nrt])+`, BLANK_RUN_JS = new RegExp(BLANK_RUN, 'gu');
export const squashBlanks = (text: string): string => text.replace(BLANK_RUN_JS, ' ');
/** The longest word of each needle: a row without it is ruled out before its blanks are squashed. */
const anchors = (needles: readonly string[]) => needles.map(n => n.split(' ').reduce((a, b) => b.length > a.length ? b : a, ''));
/**
 * Patterns of a line that reads one of the `fact_id=<id>` markers, 500 markers each. Stored JSON writes the line break as
 * `\n` or ends the string there, and bytes read through encode(…, 'escape') write a non-ASCII blank in octal.
 */
export function linkedEntryPatterns(markers: readonly string[]): string[] {
  const patterns: string[] = [];
  for (let start = 0; start < markers.length; start += 500) patterns.push(`(?:^|\\n|"|\\\\[nrt])${BLANKS}(?:${markers.slice(start, start + 500).join('|')})${BLANKS}(?:\\n|"|\\\\[nrt]|$)`);
  return patterns;
}

/** The rows of one table that hold a needle, grouped by the page they belong to: the first 20 groups, `total` counting all of them. The claim's words on one of `separatePages` are that page's own fact (`readSeparateFacts`). */
export async function searchPurgePlaceTable(raw: EngineRawRead, place: PlaceTable, sourceId: string, needles: PlaceNeedles, separatePages: readonly string[] = []): Promise<PlaceRow[]> {
  const read = (c: PlaceTable['columns'][number]) => c.bytes ? sqlFragment`encode(t.${trustedSql(quoteIdentifier(c.name))},'escape')` : sqlFragment`t.${trustedSql(quoteIdentifier(c.name))}::text`;
  const linked = needles.linked.length ? place.columns.map(c => sqlFragment`COALESCE(strpos(${read(c)},'fact_id=')>0 AND ${read(c)} ~ ANY(${needles.linked}::text[]),false)`) : [];
  const quoted = needles.claims.length ? place.columns.map(c => c.bytes
    ? sqlFragment`EXISTS (SELECT 1 FROM unnest(${needles.claims}::text[], ${anchors(needles.claims)}::text[]) n(claim, word) WHERE strpos(lower(${read(c)}),lower(encode(convert_to(n.word,'UTF8'),'escape')))>0
        AND strpos(regexp_replace(lower(${read(c)}),${BLANK_RUN},' ','g'),lower(encode(convert_to(n.claim,'UTF8'),'escape')))>0)`
    : sqlFragment`EXISTS (SELECT 1 FROM unnest(${needles.quoted}::text[], ${anchors(needles.quoted)}::text[]) n(claim, word) WHERE strpos(lower(${read(c)}),lower(n.word))>0
        AND strpos(regexp_replace(lower(${read(c)}),${BLANK_RUN},' ','g'),lower(n.claim))>0)`) : [];
  if (!linked.length && !quoted.length) return [];
  const any = (parts: SqlFragment[]) => parts.length ? sqlFragment`(${joinFragments(parts, ' OR ')})` : sqlFragment`false`;
  const own = place.has.has('source_id'), page = place.table === 'links' ? 'from_page_id' : 'page_id', joined = !own && place.has.has(page);
  const slug = place.table === 'facts' ? sqlFragment`COALESCE(t.entity_slug, t.source_markdown_slug)` : place.table === 'pages' || own && place.has.has('slug') ? sqlFragment`t.slug`
    : own && place.has.has('page_slug') ? sqlFragment`t.page_slug` : joined ? sqlFragment`p.slug` : sqlFragment`NULL`;
  const state = place.table === 'pages' ? sqlFragment`CASE WHEN t.deleted_at IS NULL THEN 'live' ELSE 'trashed' END`
    : place.table === 'persistence_requests' ? sqlFragment`CASE WHEN t.state IN ('committed','conflict','failed','cancelled') THEN 'receipt' ELSE 'queued' END` : sqlFragment`NULL`;
  // A row that names no source could be about this one.
  const scope = own ? sqlFragment`(t.source_id=${sourceId} OR t.source_id IS NULL)` : joined ? sqlFragment`p.source_id=${sourceId}` : sqlFragment`true`;
  // A segment text a stored body still uses is reported with that body. An extraction outcome row is bookkeeping with a
  // fixed text, never a copy of a user's claim (#7778).
  const skip = place.table === 'page_segment_texts' && place.has.has('sha256')
    ? sqlFragment` AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256)`
    : place.table === 'facts' ? sqlFragment` AND NOT ${trustedSql(outcomeMarkerSql('t'))}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT q.source, q.slug, q.state, bool_or(q.linked) AS linked, bool_or(q.quoted) AS quoted, count(*)::int AS rows, (count(*) OVER ())::int AS total FROM (
      SELECT ${own ? sqlFragment`t.source_id` : joined ? sqlFragment`p.source_id` : sqlFragment`NULL`}::text AS source, ${slug}::text AS slug, ${state}::text AS state, ${any(linked)} AS linked, ${any(quoted)} AS quoted
      FROM ${trustedSql(quoteIdentifier(place.table))} t${joined ? sqlFragment` JOIN pages p ON p.id=t.${trustedSql(quoteIdentifier(page))}` : sqlFragment``}
      WHERE ${scope}${skip} AND ${any([...linked, ...quoted])}) q
    WHERE q.linked OR q.slug IS NULL OR q.slug <> ALL(${[...separatePages]}::text[])
    GROUP BY 1, 2, 3 ORDER BY q.slug COLLATE "C" NULLS LAST, 3 LIMIT 20`);
  return raw<PlaceRow>(text, params);
}

/** A segmented body to read whole: a page's live one (`generation` null; `trashed` when the page is soft-deleted) or a generation its saved versions use. */
export interface PlaceBody { page_id: number; slug: string; generation: number | null; trashed: boolean }

/** The next 500 segmented bodies of the source after page `after`: every page's own, trashed ones included. */
export async function listPurgePlaceBodies(raw: EngineRawRead, sourceId: string, after: number): Promise<PlaceBody[]> {
  return raw<PlaceBody>(`SELECT id AS page_id, slug, NULL::bigint AS generation, deleted_at IS NOT NULL AS trashed FROM pages
    WHERE source_id=$1 AND body_storage='segmented' AND id>$2 ORDER BY id LIMIT 500`, [sourceId, after]);
}

/** Every body generation the source's saved versions use, after (`page`, `generation`), 500 at a time. */
export async function listPurgePlaceVersionBodies(raw: EngineRawRead, sourceId: string, page: number, generation: number): Promise<PlaceBody[]> {
  return raw<PlaceBody>(`SELECT DISTINCT v.page_id, p.slug, v.body_generation AS generation, false AS trashed FROM page_versions v JOIN pages p ON p.id=v.page_id
    WHERE p.source_id=$1 AND v.body_storage='segmented' AND (v.page_id, v.body_generation) > ($2::int, $3::bigint) ORDER BY v.page_id, v.body_generation LIMIT 500`, [sourceId, page, generation]);
}

/**
 * Where the same statement is a separate fact the purge did not ask for: about another entity than the request's
 * tombstones name. `about` is that entity, `pages` the slugs that state it on purpose, `files` their Markdown paths. A
 * purge of every subject, or a request with no tombstone here, has none; another visibility of the same entity is not one.
 */
export async function readSeparateFacts(raw: EngineRawRead, sourceId: string, request: string, claims: readonly string[]): Promise<{ about: string[]; pages: string[]; files: string[] }> {
  const rows = await raw<{ about: string; slug: string; path: string | null }>(`WITH purged AS MATERIALIZED (SELECT subject FROM fact_purges WHERE source_id=$1 AND request_id=$2::uuid),
      separate AS MATERIALIZED (SELECT DISTINCT f.entity_slug, f.source_markdown_slug FROM facts f
        WHERE f.source_id=$1 AND f.expired_at IS NULL AND gbrain_fact_fingerprint(f.fact) IN (SELECT gbrain_fact_fingerprint(c) FROM unnest($3::text[]) c)
          AND f.entity_slug IS NOT NULL AND EXISTS (SELECT 1 FROM purged) AND NOT EXISTS (SELECT 1 FROM purged WHERE subject IN ('*', f.entity_slug)))
    SELECT DISTINCT s.entity_slug AS about, n.slug, p.source_path AS path FROM separate s CROSS JOIN LATERAL (VALUES (s.entity_slug), (s.source_markdown_slug)) n(slug)
      LEFT JOIN pages p ON p.source_id=$1 AND p.slug=n.slug
      WHERE n.slug IS NOT NULL AND NOT EXISTS (SELECT 1 FROM purged WHERE subject=n.slug) ORDER BY 1, 2`, [sourceId, request, claims]);
  return { about: [...new Set(rows.map(r => r.about))], pages: [...new Set(rows.map(r => r.slug))], files: [...new Set(rows.flatMap(r => [`${r.slug}.md`, ...(r.path ? [r.path] : [])]))] };
}

/** Reads that follow in this transaction see one snapshot. Must be its first statement. */
export const readOneSnapshot = (raw: EngineRawRead) => raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');

/** gbrain_fact_fingerprint of a claim, to check that text a user types is the purged one. */
export async function readClaimFingerprint(raw: EngineRawRead, claim: string): Promise<string | null> {
  const [row] = await raw<{ fp: string | null }>('SELECT gbrain_fact_fingerprint($1::text) AS fp', [claim]);
  return row?.fp ?? null;
}
