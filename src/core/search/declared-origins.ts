/**
 * The pages a page's `derived_from` names, as SQL over its row (`source_id`, `slug`, `frontmatter`): one slug or a list,
 * `.md` optional, or a link as Obsidian and Markdown editors write one: `[[closed/origin|Title]]`, also without quotes
 * (YAML reads that as a list in a list), or `[Title](../closed/origin.md)`. A link names its page by a slug or a file's
 * path, as in a page's text: a wikilink from the top of the source, a Markdown link with `../`, `./` or no folder from
 * the page's own folder. A Markdown link that starts with a folder's name counts from both. A bare file name is no search for
 * that name elsewhere. YAML makes a date or a number of a name without quotes, so those count as the name. The twin is
 * made_from.rs in the Rust engine.
 */

/** Signs that slugifySegment (sync.ts) drops and a file's name can have; those of rare scripts aren't here. */
const SIGNS = String.raw`[!-,:-@\[-\^\x60{-~\u00a1-\u00a9\u00ab-\u00b1\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u2010-\u2027\u2030-\u205e\u20a0-\u20cf\u2190-\u245f\u2500-\u2775\u2794-\u2bff\u3001-\u3004\u3008-\u3020\u3030\uff01-\uff0f\uff1a-\uff20\U0001f000-\U0001faff`
  + String.raw`\u05f3\u05f4\u060c\u060d\u061b\u061d-\u061f\u066a-\u066d\u06d4\u0964\u0965\u0970\u207a-\u207e\u208a-\u208e\u2100-\u2109\u210b-\u210d\u2110-\u2112\u2114-\u2125\u2127-\u2129\u212c-\u212e\u2130\u2131\u2133\u213a\u213b\u213e-\u2145\u214a-\u214d\u214f`
  + String.raw`\u2e00-\u2e2e\u2e30-\u2e5d\u303d\u309b\u309c\u30a0\u30fb\u3200-\u321e\u322a-\u3247\u3250\u3260-\u327f\u328a-\u32b0\u32c0-\u33ff\ufe10-\ufe19\ufe30-\ufe52\ufe54-\ufe66\ufe68-\ufe6b\uff3b-\uff40\uff5b-\uff65\uffe0-\uffe6\uffe8-\uffee]`;
const MARKS = String.raw`[\u0300-\u036f\u0591-\u05c7\u200b-\u200f\u2060\ufe00-\ufe0f]`;
/** What JavaScript takes for a space. */
const SPACES = String.raw`[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+`;

/** The slug sync gives the file at path `path`, as slugifyPath (sync.ts) makes it. */
function slugOfPathSql(path: string): string {
  const bare = `lower(normalize(regexp_replace(normalize(${path}, NFD), '${MARKS}', '', 'g'), NFC))`;
  const words = `regexp_replace(regexp_replace(${bare}, '${SPACES}', '-', 'g'), '${SIGNS}', '', 'g')`;
  return `btrim(regexp_replace(regexp_replace(${words}, '-+', '-', 'g'), '-?/+-?', '/', 'g'), '-/')`;
}

/** The percent codes of one character that are good UTF-8, and no zero, which Postgres has no text for. */
const CODED = '(?:%(?:0[1-9a-f]|[1-7][0-9a-f])|%(?:c[2-9a-f]|d[0-9a-f])T|%e0%[ab][0-9a-f]T|%(?:e[1-9a-cef])TT|%ed%[89][0-9a-f]T|%f0%[9ab][0-9a-f]TT|%f[1-3]TTT|%f4%8[0-9a-f]TT)'.replaceAll('T', '%[89ab][0-9a-f]');
/** The character of the UTF-8 in `b`. Not `convert_from`, with which the planner no longer looks the pages up by the index on their slugs. */
const charSql = (b: string) => {
  const byte = (n: number, bits: number, by: number) => `(get_byte(${b}, ${n}) & ${bits}) * ${by}`;
  return `chr(CASE length(${b}) WHEN 1 THEN get_byte(${b}, 0) WHEN 2 THEN ${byte(0, 31, 64)} + ${byte(1, 63, 1)} WHEN 3 THEN ${byte(0, 15, 4096)} + ${byte(1, 63, 64)} + ${byte(2, 63, 1)}
          ELSE ${byte(0, 7, 262144)} + ${byte(1, 63, 4096)} + ${byte(2, 63, 64)} + ${byte(3, 63, 1)} END)`;
};
/** `path` with its percent codes read, as decodeURI does; one that is no good UTF-8 stays as it is. */
const decodedSql = (path: string) => `CASE WHEN ${path} ~ '%' THEN (SELECT string_agg(coalesce(${charSql('link_code.b')}, piece.part[2]), '' ORDER BY piece.n)
          FROM regexp_matches(${path}, '(${CODED})|([^%]+|%)', 'gi') WITH ORDINALITY AS piece(part, n) CROSS JOIN LATERAL (SELECT decode(replace(piece.part[1], '%', ''), 'hex') AS b OFFSET 0) link_code) ELSE ${path} END`;

const declared = (p: string) => `${p}.frontmatter->'derived_from'`;
const LINKED = String.raw`frontmatter->>'derived_from' ~ '\[\[|\]\(|, \["'`;
export const namesLinkSql = (p: string) => `(${p}.${LINKED})`;
/** The pages that name a page with a link (migration v368). `namesLinkSql` is its condition, so the planner can use it. */
export const LINKED_ORIGIN_INDEX = { name: 'idx_pages_linked_origin', table: 'pages',
  sql: `CREATE INDEX IF NOT EXISTS idx_pages_linked_origin ON pages (source_id) WHERE ${LINKED}` } as const;

/**
 * One text[] of slugs: every entry as it is, and for each link the page it names; empty for any other value. Each OFFSET 0
 * keeps the step above it computed once; the aliases are long so that none hides the caller's (`f`, `t`). The entries are
 * one set of rows, and those that cannot be a link go first, which keeps the planner's cost under jit_above_cost.
 */
export function declaredSlugsSql(p: string): string {
  const entries = (name: string) => `jsonb_array_elements_text(CASE jsonb_typeof(${declared(p)}) WHEN 'array' THEN ${declared(p)}
          WHEN 'string' THEN jsonb_build_array(${declared(p)}) WHEN 'number' THEN jsonb_build_array(${declared(p)}) ELSE '[]'::jsonb END) AS ${name}`;
  /** `rest` in the folder of the page, or so many above it. */
  const below = (up: string) => `ltrim(array_to_string((string_to_array(${p}.slug, '/'))[1:cardinality(string_to_array(${p}.slug, '/')) - 1 - ${up}], '/') || '/' || rest, '/')`;
  return `ARRAY(SELECT regexp_replace(declared_entry.slug, '\\.md$|T00:00:00\\.000Z$', '') FROM ${entries('declared_entry(slug)')})
      || CASE WHEN ${namesLinkSql(p)} THEN ARRAY(SELECT unnest(ARRAY[lower(linked_page.path), ${slugOfPathSql('linked_page.path')}, lower(linked_page.near), ${slugOfPathSql('linked_page.near')}]) FROM (
        SELECT CASE WHEN up IS NULL THEN rest ELSE ${below('up')} END AS path, CASE WHEN up IS NULL AND is_near THEN ${below('0')} ELSE '' END AS near FROM (
        SELECT md AND file !~ '^/' AS is_near, regexp_replace(file, '^(\\.{0,2}/)+', '') AS rest, CASE WHEN file ~ '^\\.\\.?/' THEN (length(file) - length(regexp_replace(file, '\\.\\./', '', 'g'))) / 3
          WHEN md AND file !~ '/' THEN 0 END AS up FROM (
        SELECT md, regexp_replace(regexp_replace(btrim(CASE WHEN md THEN ${decodedSql('target')} ELSE target END), '^' || ${p}.source_id || ':', ''), '\\.mdx?$', '', 'i') AS file FROM (
        SELECT said ~ '\\)$' AS md, CASE WHEN said ~ '^\\[.*\\]\\(.+\\)$'
            THEN regexp_replace(regexp_replace(said, '^.*\\]\\(\\s*(?:<([^>]*)>.*|([^\\s<]\\S*?)(?:\\s.*)?)\\)$', '\\1\\2'), '[#?].*$', '')
          WHEN said ~ '^\\[\\[[^][]+\\]\\]$|^\\[+(".+"|-?[0-9.]+)(, (".+"|-?[0-9.]+))*\\]+$' THEN regexp_replace(regexp_replace(said, '^[\\["]+|["\\]]+$|"(?=, )|(?<=, )"|T00:00:00\\.000Z(?="?(, |\\]))', '', 'g'), '\\\\*[|#].*$', '') END AS target
        FROM (SELECT btrim(link_entry.said, E' \\t\\r\\n') AS said FROM ${entries('link_entry(said)')} WHERE link_entry.said ~ '[])][[:space:]]*$' OFFSET 0) link_text OFFSET 0) link_target OFFSET 0) link_file OFFSET 0) link_path
        WHERE rest <> '' AND rest !~ ':' OFFSET 0) linked_page) ELSE ARRAY[]::text[] END`;
}

/** The row's frontmatter for the SQL functions that read `derived_from` as slugs (gbrain_access_origin_*): a link gives its page's slug too. */
export function slugLineageSql(p: string): string {
  return `(CASE WHEN ${namesLinkSql(p)} THEN jsonb_set(${p}.frontmatter, '{derived_from}', to_jsonb(${declaredSlugsSql(p)})) ELSE ${p}.frontmatter END)`;
}
