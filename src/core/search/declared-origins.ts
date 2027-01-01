/**
 * The pages a page's `derived_from` names, as SQL over its row (`source_id`, `slug`, `frontmatter`): one slug or a list,
 * `.md` optional, or a link as Obsidian and Markdown editors write one: `[[closed/origin|Title]]`, also without quotes
 * (YAML reads that as a list in a list), or `[Title](../closed/origin.md)`. A link names its page by a slug or a file's
 * path, as in a page's text: a wikilink from the top of the source, a Markdown link with `../`, `./` or no folder from
 * the page's own folder. A bare file name is no search for that name elsewhere. The twin is made_from.rs in the Rust engine.
 */

/** Signs that slugifySegment (sync.ts) drops, without the letters and digits of any script. */
const SIGNS = String.raw`[!-,:-@\[-\^\x60{-~\u00a1-\u00a9\u00ab-\u00b1\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u2010-\u2027\u2030-\u205e\u20a0-\u20cf\u2190-\u245f\u2500-\u2775\u2794-\u2bff\u3001-\u3004\u3008-\u3020\u3030\uff01-\uff0f\uff1a-\uff20\U0001f000-\U0001faff]`;
const MARKS = String.raw`[\u0300-\u036f\u0591-\u05c7\u200b-\u200f\u2060\ufe00-\ufe0f]`;

/** The slug sync gives the file at path `path`, as slugifyPath (sync.ts) makes it. */
function slugOfPathSql(path: string): string {
  const bare = `lower(normalize(regexp_replace(normalize(${path}, NFD), '${MARKS}', '', 'g'), NFC))`;
  const words = `regexp_replace(regexp_replace(${bare}, '\\s+', '-', 'g'), '${SIGNS}', '', 'g')`;
  return `btrim(regexp_replace(regexp_replace(${words}, '-+', '-', 'g'), '-?/+-?', '/', 'g'), '-/')`;
}

const declared = (p: string) => `${p}.frontmatter->'derived_from'`;
const LINKED = String.raw`frontmatter->>'derived_from' ~ '\[\[|\]\(|, \["'`;
export const namesLinkSql = (p: string) => `(${p}.${LINKED})`;
/** The pages that name a page with a link (migration v368). `namesLinkSql` is its condition, so the planner can use it. */
export const LINKED_ORIGIN_INDEX = { name: 'idx_pages_linked_origin', table: 'pages',
  sql: `CREATE INDEX IF NOT EXISTS idx_pages_linked_origin ON pages (source_id) WHERE ${LINKED}` } as const;

/**
 * One text[] of slugs: every entry as it is, and for each link the page it names; empty for any other value. Each OFFSET 0
 * keeps the step above it computed once; the aliases are long so that none hides the caller's (`f`, `t`). The entries are
 * one set of rows, which keeps the planner's cost under jit_above_cost.
 */
export function declaredSlugsSql(p: string): string {
  const entries = (name: string) => `jsonb_array_elements_text(CASE jsonb_typeof(${declared(p)}) WHEN 'array' THEN ${declared(p)}
          WHEN 'string' THEN jsonb_build_array(${declared(p)}) ELSE '[]'::jsonb END) AS ${name}`;
  return `ARRAY(SELECT regexp_replace(declared_entry.slug, '\\.md$', '') FROM ${entries('declared_entry(slug)')})
      || CASE WHEN ${namesLinkSql(p)} THEN ARRAY(SELECT unnest(ARRAY[lower(linked_page.path), ${slugOfPathSql('linked_page.path')}]) FROM (
        SELECT CASE WHEN up IS NULL THEN rest ELSE ltrim(array_to_string((string_to_array(${p}.slug, '/'))[1:cardinality(string_to_array(${p}.slug, '/')) - 1 - up], '/') || '/' || rest, '/') END AS path FROM (
        SELECT regexp_replace(file, '^(\\.{0,2}/)+', '') AS rest, CASE WHEN file ~ '^\\.\\.?/' THEN (length(file) - length(regexp_replace(file, '\\.\\./', '', 'g'))) / 3
          WHEN md AND strpos(file, '/') = 0 THEN 0 END AS up FROM (
        SELECT md, regexp_replace(regexp_replace(btrim(target), '^' || ${p}.source_id || ':', ''), '\\.mdx?$', '', 'i') AS file FROM (
        SELECT said ~ '\\)$' AS md, CASE WHEN said ~ '^\\[.*\\]\\(.+\\)$' AND said !~ '\\]\\(.*\\]\\('
            THEN replace(regexp_replace(regexp_replace(said, '^.*\\]\\(\\s*(?:<([^>]*)>.*|([^\\s<]\\S*?)(?:\\s.*)?)\\)$', '\\1\\2'), '[#?].*$', ''), '%20', ' ')
          WHEN said ~ '^\\[\\[[^][]+\\]\\]$|^\\[+".+"\\]+$' THEN regexp_replace(regexp_replace(said, '^[\\["]+|["\\]]+$|"(?=, )|(?<=, )"', '', 'g'), '\\\\*[|#].*$', '') END AS target
        FROM (SELECT btrim(link_entry.said, E' \\t\\r\\n') AS said FROM ${entries('link_entry(said)')} OFFSET 0) link_text OFFSET 0) link_target OFFSET 0) link_file OFFSET 0) link_path
        WHERE rest <> '' AND strpos(rest, ':') = 0 OFFSET 0) linked_page) ELSE ARRAY[]::text[] END`;
}

/** The row's frontmatter for the SQL functions that read `derived_from` as slugs (gbrain_access_origin_*): a link gives its page's slug too. */
export function slugLineageSql(p: string): string {
  return `(CASE WHEN ${namesLinkSql(p)} THEN jsonb_set(${p}.frontmatter, '{derived_from}', to_jsonb(${declaredSlugsSql(p)})) ELSE ${p}.frontmatter END)`;
}
