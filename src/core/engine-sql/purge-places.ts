/**
 * The database half of a fact purge's place search (facts/purge-places.ts). What to read comes from the live database:
 * every column of every table in its schema, apart from the exceptions written down here, so a new one is searched
 * without anyone listing it.
 */
import { outcomeMarkerSql } from '../facts/audit-sources.ts';
import { derivationSweepScopeSql } from '../page-body/schema.ts';
import { quoteIdentifier } from '../search/embedding-column.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import { joinFragments, renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

/** Column types the search does not read (arrays of them neither), each with the reason. Any other type is read. */
export const UNREAD_TYPES: Readonly<Record<string, string>> = {
  ...Object.fromEntries(['bool', 'int2', 'int4', 'int8', 'float4', 'float8', 'numeric', 'oid', 'uuid', 'date', 'time', 'timetz', 'timestamp', 'timestamptz', 'interval', 'datemultirange', 'daterange']
    .map(type => [type, 'a number, date or id: no words fit in it'])),
  vector: 'numbers a model computed from the text beside it', halfvec: 'numbers a model computed from the text beside it',
  tsvector: 'single word stems, not a sentence, built from the text columns of the same row; chunk_fts, which copies them, is compared with its source (`staleSearchIndex`)',
};
/** Tables the search does not read, each with the reason. */
export const UNREAD_TABLES: Readonly<Record<string, string>> = {
  page_segment_derivation_purges: 'a purge\'s own to-do list: it holds the words it looks for until the sweep ends, and an unfinished sweep keeps the purge open',
};
/** Text stored in pieces: `readPieces` and `readUploadPart` read it, to be joined, because a cut can fall inside a word. */
export const JOINED_COLUMNS: ReadonlySet<string> = new Set(['page_segment_texts.body', 'page_body_staging_parts.body']);

export interface PlaceTable { table: string; columns: Array<{ name: string; bytes: boolean }>; types: ReadonlyMap<string, string> }

/** Every table of this database's schema, with the columns to read. */
export async function listPurgePlaceTables(raw: EngineRawRead): Promise<PlaceTable[]> {
  const rows = await raw<{ t: string; c: string; type: string }>(`SELECT c.relname::text AS t, a.attname::text AS c, y.typname::text AS type FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped JOIN pg_type y ON y.oid = a.atttypid
    WHERE c.relkind IN ('r', 'm', 'f') AND n.nspname = ANY(current_schemas(false)) ORDER BY 1, a.attnum`);
  interface Reading extends PlaceTable { types: Map<string, string> }
  const tables = new Map<string, Reading>();
  for (const { t, c, type } of rows) {
    if (t in UNREAD_TABLES) continue;
    const at: Reading = tables.get(t) ?? { table: t, columns: [], types: new Map() };
    tables.set(t, at);
    at.types.set(c, type);
    if (!(type.replace(/^_/, '') in UNREAD_TYPES) && !JOINED_COLUMNS.has(`${t}.${c}`)) at.columns.push({ name: c, bytes: type === 'bytea' });
  }
  return [...tables.values()];
}

/** Everything that is not a letter, a digit or a backslash, written so that JavaScript and PostgreSQL read it the same way: spaces, punctuation and symbols. */
const OTHERS = '\\u0001-\\u002f\\u003a-\\u0040\\u005b\\u005d-\\u0060\\u007b-\\u00a9\\u00ab-\\u00b1\\u00b4\\u00b6-\\u00b8\\u00bb\\u00bf\\u00d7\\u00f7\\u1680\\u180e\\u2000-\\u206f\\u20a0-\\u20cf\\u2190-\\u245f\\u2500-\\u2775\\u2794-\\u2bff\\u3000-\\u3004\\u3008-\\u3020\\u3030\\ufe00-\\ufe6f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65\\ufeff';
/**
 * What may stand between two letters of a fact in a stored copy: any of that, a backslash, and the letter of an escape stored
 * JSON writes (`\\n`), however often it was escaped. Each character is read in one way only, so a long run costs no more than its length.
 */
const GAP = `(?:\\\\(?:(?=\\\\)|(?!\\\\)(?:[nrtbf]|u00[01][0-9a-f])?)|[${OTHERS}])*`;
const RUN = new RegExp(`[${OTHERS}\\\\]{2,}`, 'gu'), NOT_LETTERS = new RegExp(`[${OTHERS}\\\\]`, 'gu');
/** Runs between letters, shortened to their last character: enough to compare, and bounded however much stands between two words. */
export const squeeze = (text: string): string => text.replace(RUN, run => run.at(-1)!);
/** A longer fact is looked for by its first 200 letters and digits. */
export const COMPARED = 200;
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/** The two things looked for, as patterns PostgreSQL and JavaScript both read. `words` and `bytes` go through lower() with the text they are compared with. */
export interface PlaceNeedles {
  /** `fact_id=<id>` anywhere, however it is laid out or escaped; only a digit after it makes it another fact's. */
  linked: string[];
  /** The fact's letters and digits in order, whatever stands between them. */
  words: string[];
  /** The same for a bytes column, whose other letters read as octal escapes. */
  bytes: string[];
}
export function placeNeedles(factIds: readonly number[], claims: readonly string[]): PlaceNeedles {
  const linked: string[] = [];
  for (let start = 0; start < factIds.length; start += 500) linked.push(`fact\\\\*_id=(?:${factIds.slice(start, start + 500).join('|')})(?![0-9])`);
  const keys = [...new Set(claims.map(claim => [...claim.replace(NOT_LETTERS, '')].slice(0, COMPARED).join('')))];
  // A fact of symbols alone is compared as it is.
  const symbols = claims.filter(claim => !claim.replace(NOT_LETTERS, '')).map(claim => claim.trim());
  const patterns = (write: (letter: string) => string) => [...keys.filter(Boolean).map(key => [...key].map(write).join(GAP)), ...symbols.map(claim => [...claim].map(c => write(literal(c))).join(''))];
  return { linked, words: patterns(letter => letter), bytes: patterns(letter => letter.charCodeAt(0) < 128 ? letter : [...new TextEncoder().encode(letter)].map(b => `\\\\${b.toString(8)}`).join('')) };
}

export interface PlaceRow { source: string | null; slug: string | null; state: string | null; linked: boolean; quoted: boolean; rows: number; total: number }

/**
 * The rows of one table that hold a needle, grouped by the page they belong to: the first 20 groups, `total` counting all
 * of them (`limit` null: every group). The fact's words on one of `separatePages` are that page's own fact (`readSeparateFacts`). Rows a sweep of
 * stored derivation results still running for one of `sweeps` deletes are left out.
 */
export async function searchPurgePlaceTable(raw: EngineRawRead, place: PlaceTable, sourceId: string, needles: PlaceNeedles, separatePages: readonly string[], sweeps: readonly string[], limit: number | null = 20): Promise<PlaceRow[]> {
  if (!place.columns.length) return [];
  const column = (c: PlaceTable['columns'][number]) => c.bytes ? sqlFragment`encode(t.${trustedSql(quoteIdentifier(c.name))},'escape')` : sqlFragment`t.${trustedSql(quoteIdentifier(c.name))}::text`;
  const any = (parts: SqlFragment[]) => parts.length ? sqlFragment`COALESCE(${joinFragments(parts, ' OR ')},false)` : sqlFragment`false`;
  const linked = any(needles.linked.length ? place.columns.map(c => sqlFragment`(strpos(${column(c)},'_id=')>0 AND ${column(c)} ~ ANY(${needles.linked}::text[]))`) : []);
  const quoted = any(needles.words.length ? place.columns.map(c => sqlFragment`lower(${column(c)}) ~ ANY(SELECT lower(w) FROM unnest(${c.bytes ? needles.bytes : needles.words}::text[]) w)`) : []);
  const has = (name: string) => place.types.has(name), page = place.table === 'links' ? 'from_page_id' : 'page_id', joined = /^int[48]$/.test(place.types.get(page) ?? '');
  // A table without a page column (tokens, clients, logs) can hold what anyone typed, whichever source it names.
  const own = has('source_id') && ['slug', 'page_slug', 'entity_slug', page].some(has);
  const slug = place.table === 'facts' ? sqlFragment`COALESCE(t.entity_slug, t.source_markdown_slug)` : has('slug') ? sqlFragment`t.slug` : has('page_slug') ? sqlFragment`t.page_slug` : joined ? sqlFragment`p.slug` : has('id') ? sqlFragment`'row ' || t.id` : has('client_id') ? sqlFragment`'row ' || t.client_id` : sqlFragment`NULL`;
  const state = place.table === 'pages' ? sqlFragment`CASE WHEN t.deleted_at IS NULL THEN 'live' ELSE 'trashed' END`
    : place.table === 'persistence_requests' ? sqlFragment`CASE WHEN t.state IN ('committed','conflict','failed','cancelled') THEN 'receipt' ELSE 'queued' END` : sqlFragment`NULL`;
  const source = own && joined ? sqlFragment`COALESCE(t.source_id::text,p.source_id)` : own ? sqlFragment`t.source_id::text` : joined ? sqlFragment`p.source_id` : sqlFragment`NULL::text`;
  // An extraction outcome row is bookkeeping with a fixed text, never a copy of a user's claim (#7778).
  const skip = place.table === 'facts' ? sqlFragment` AND NOT ${trustedSql(outcomeMarkerSql('t'))}`
    : place.table === 'page_segment_derivations' && sweeps.length ? sqlFragment` AND NOT EXISTS (SELECT 1 FROM page_segment_derivation_purges x WHERE x.request_id=ANY(${[...sweeps]}::uuid[]) AND ${trustedSql(derivationSweepScopeSql('t', 'p', 'x.page_ids'))})` : sqlFragment``;
  // A row that names no source could be about this one.
  const { text, params } = renderFragment(sqlFragment`SELECT q.source, q.slug, q.state, bool_or(q.linked) AS linked, bool_or(q.quoted) AS quoted, count(*)::int AS rows, (count(*) OVER ())::int AS total FROM (
      SELECT ${source} AS source, ${slug}::text AS slug, ${state}::text AS state, ${linked} AS linked, ${quoted} AS quoted
      FROM ${trustedSql(quoteIdentifier(place.table))} t${joined ? sqlFragment` LEFT JOIN pages p ON p.id=t.${trustedSql(quoteIdentifier(page))}` : sqlFragment``}
      WHERE (${source}=${sourceId} OR ${source} IS NULL)${skip} AND (${linked} OR ${quoted})) q
    WHERE q.linked OR q.slug IS NULL OR q.slug <> ALL(${[...separatePages]}::text[])
    GROUP BY 1, 2, 3 ORDER BY q.slug COLLATE "C" NULLS LAST, 3 LIMIT ${limit}`);
  return raw<PlaceRow>(text, params);
}

/** Whether PostgreSQL's copy of the search index (`chunk_fts`) differs from the chunks it was built from, so it could still find words they no longer hold. */
export async function staleSearchIndex(raw: EngineRawRead, sourceId: string): Promise<boolean> {
  return (await raw(`SELECT 1 -- chunk-visibility-ok: compares each index row with its own chunk and returns no text
    FROM content_chunks c JOIN chunk_fts f ON f.chunk_id=c.id JOIN pages p ON p.id=c.page_id
    WHERE p.source_id=$1 AND f.search_vector IS DISTINCT FROM c.search_vector LIMIT 1`, [sourceId])).length > 0;
}

/** One stored piece of a body, by the hash of its text: which body it is part of (`body`, one per page and generation or upload), in order. */
export interface PieceBody { slug: string | null; kind: 'live' | 'trashed' | 'version' | 'retired' | 'staged'; pieces: string[] }

/** Every body of the source's pages `after` in 200-page steps, as the hashes of its pieces in order: the live one, those saved versions use, retired ones not collected yet, and unfinished writes. */
export async function listPieceBodies(raw: EngineRawRead, sourceId: string, after: number): Promise<{ last: number; bodies: PieceBody[] } | null> {
  const pages = await raw<{ id: number }>(`SELECT p.id FROM pages p WHERE p.source_id=$1 AND p.id>$2 AND EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.page_id=p.id) ORDER BY p.id LIMIT 200`, [sourceId, after]);
  if (!pages.length) return null;
  const rows = await raw<{ slug: string; kind: PieceBody['kind']; body: string; sha: string }>(`WITH here AS (SELECT p.id, p.slug, p.deleted_at, CASE WHEN p.body_storage='segmented' THEN p.body_generation END AS live FROM pages p WHERE p.id=ANY($1::int[])),
      generations AS (SELECT DISTINCT m.page_id, m.gen_from AS gen FROM page_body_manifest m WHERE m.page_id=ANY($1::int[]) AND m.staging_id IS NULL
        UNION SELECT m.page_id, m.gen_to FROM page_body_manifest m WHERE m.page_id=ANY($1::int[]) AND m.staging_id IS NULL AND m.gen_to IS NOT NULL
        UNION SELECT h.id, h.live FROM here h WHERE h.live IS NOT NULL UNION SELECT v.page_id, v.body_generation FROM page_versions v WHERE v.page_id=ANY($1::int[]) AND v.body_generation IS NOT NULL)
    SELECT h.slug, CASE WHEN g.gen=h.live AND h.deleted_at IS NULL THEN 'live' WHEN g.gen=h.live THEN 'trashed'
        WHEN EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id=h.id AND v.body_generation=g.gen) THEN 'version' ELSE 'retired' END AS kind,
      h.id || ':' || g.gen AS body, encode(m.sha256,'hex') AS sha, m.seq
      FROM generations g JOIN here h ON h.id=g.page_id JOIN page_body_manifest m ON m.page_id=g.page_id AND m.staging_id IS NULL AND m.gen_from<=g.gen AND (m.gen_to IS NULL OR m.gen_to>g.gen)
    UNION ALL SELECT h.slug, 'staged', h.id || ':' || m.staging_id, encode(m.sha256,'hex'), m.seq FROM page_body_manifest m JOIN here h ON h.id=m.page_id WHERE m.staging_id IS NOT NULL
    ORDER BY body, seq`, [pages.map(p => Number(p.id))]);
  const bodies = new Map<string, PieceBody>();
  for (const row of rows) {
    const at = bodies.get(row.body) ?? { slug: row.slug, kind: row.kind, pieces: [] };
    bodies.set(row.body, at);
    at.pieces.push(row.sha);
  }
  return { last: Number(pages.at(-1)!.id), bodies: [...bodies.values()] };
}

/** Texts of the source that are part of no stored body, 500 hashes after `after`. */
export async function listLoosePieces(raw: EngineRawRead, sourceId: string, after: string): Promise<string[]> {
  return (await raw<{ sha: string }>(`SELECT encode(t.sha256,'hex') AS sha FROM page_segment_texts t WHERE t.source_id=$1 AND t.sha256>decode($2,'hex')
    AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256) ORDER BY t.sha256 LIMIT 500`, [sourceId, after])).map(r => r.sha);
}

export async function readPieces(raw: EngineRawRead, sourceId: string, shas: readonly string[]): Promise<Map<string, Uint8Array>> {
  return new Map((await raw<{ sha: string; body: Uint8Array }>(`SELECT encode(sha256,'hex') AS sha, body FROM page_segment_texts WHERE source_id=$1 AND sha256=ANY(SELECT decode(h,'hex') FROM unnest($2::text[]) h)`, [sourceId, [...shas]]))
    .map(r => [r.sha, r.body]));
}

/** The parts of an unfinished upload, in order, one at a time (at most 4 MB each). */
export const listUploads = (raw: EngineRawRead, sourceId: string) => raw<{ id: string; slug: string }>(`SELECT s.id::text AS id, s.slug FROM page_body_stagings s
  WHERE s.source_id=$1 AND EXISTS (SELECT 1 FROM page_body_staging_parts p WHERE p.staging_id=s.id) ORDER BY s.id`, [sourceId]);
export async function readUploadPart(raw: EngineRawRead, id: string, after: number): Promise<{ part_no: number; body: Uint8Array } | null> {
  return (await raw<{ part_no: number; body: Uint8Array }>('SELECT part_no, body FROM page_body_staging_parts WHERE staging_id=$1::uuid AND part_no>$2 ORDER BY part_no LIMIT 1', [id, after]))[0] ?? null;
}

/** A live fact with the purged statement about another entity; `about` is null for one that is not world-visible: a receipt gives its id only, for the owner to look up. */
export interface SeparateFact { id: number; about: string | null }
/**
 * Where the same statement is a separate fact the purge did not ask for: about another entity, or at another visibility,
 * than the request's tombstones name. `about` is that entity, `pages` the slugs that state it on purpose, `files` their
 * Markdown paths. The purged fact's own page is never one of those. A request with no tombstone here has none.
 */
export async function readSeparateFacts(raw: EngineRawRead, sourceId: string, request: string): Promise<{ about: SeparateFact[]; pages: string[]; files: string[] }> {
  const rows = await raw<{ about: string | null; id: number; slug: string | null; path: string | null }>(`WITH purged AS MATERIALIZED (SELECT subject, visibility, fact_hash FROM fact_purges WHERE source_id=$1 AND request_id=$2::uuid),
      separate AS MATERIALIZED (SELECT f.id, f.visibility, f.entity_slug, f.source_markdown_slug FROM facts f
        WHERE f.source_id=$1 AND f.expired_at IS NULL AND gbrain_fact_fingerprint(f.fact) IN (SELECT fact_hash FROM purged)
          AND f.entity_slug IS NOT NULL AND NOT EXISTS (SELECT 1 FROM purged WHERE subject IN ('*', f.entity_slug) AND visibility=f.visibility))
    SELECT DISTINCT CASE WHEN s.visibility='world' THEN s.entity_slug END AS about, s.id, p.slug, p.path FROM separate s CROSS JOIN LATERAL (VALUES (s.entity_slug), (s.source_markdown_slug)) n(slug)
      LEFT JOIN LATERAL (SELECT n.slug, (SELECT source_path FROM pages WHERE source_id=$1 AND slug=n.slug) AS path WHERE NOT EXISTS (SELECT 1 FROM purged WHERE subject=n.slug)) p ON true
      WHERE n.slug IS NOT NULL ORDER BY 1, 2, 3`, [sourceId, request]);
  return { about: [...new Map(rows.map(r => [Number(r.id), { id: Number(r.id), about: r.about }])).values()], pages: [...new Set(rows.flatMap(r => r.slug ?? []))], files: [...new Set(rows.flatMap(r => r.slug === null ? [] : [`${r.slug}.md`, ...(r.path ? [r.path] : [])]))] };
}

/** Reads that follow in this transaction see one snapshot, and a row a policy hides from this role is an error instead of a silent gap. Must be its first statement. */
export async function readOneSnapshot(raw: EngineRawRead): Promise<void> {
  await raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await raw('SET LOCAL row_security = off');
}

/** gbrain_fact_fingerprint of a claim, to check that text a user types is the purged one. */
export async function readClaimFingerprint(raw: EngineRawRead, claim: string): Promise<string | null> {
  const [row] = await raw<{ fp: string | null }>('SELECT gbrain_fact_fingerprint($1::text) AS fp', [claim]);
  return row?.fp ?? null;
}

/** Moves the fact id sequence past the highest id under the config keys that start with `key` (lists as `,1,2,`), when it is behind. */
export async function advanceFactIds(raw: EngineRawRead, key: string): Promise<void> {
  const [row] = await raw<{ highest: string | null; last: string | null }>(`SELECT
    (SELECT max(id::bigint) FROM config, regexp_split_to_table(btrim(value,','),',') id WHERE starts_with(key,$1) AND id<>'')::text AS highest,
    pg_sequence_last_value(pg_get_serial_sequence('facts','id')::regclass)::text AS last`, [key]);
  if (row?.highest && Number(row.last ?? 0) < Number(row.highest)) await raw(`SELECT setval(pg_get_serial_sequence('facts','id'),$1::bigint)`, [row.highest]);
}
