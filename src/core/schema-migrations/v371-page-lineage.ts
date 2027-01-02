import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// The pages a page was made from, as far back as they go. Functions only: no table, row or index changes.
//
// gbrain_declared_slugs is declaredSlugsSql (src/core/search/declared-origins.ts) as it was at this version: the slugs
// a `derived_from` names, links included; test/page-lineage.test.ts holds the two together. gbrain_page_origins is one step: those pages, an
// atom's `source_slug`, a Life Chronicle event's `event.depth` and a concept's or question's concept-provenance inputs,
// each also where a rename moved it; an input names its own origin in `source_slug` whatever its type, as in v305.
// gbrain_page_lineage follows those steps to the end; a page it has met isn't followed again, so a circle ends. Deleted pages count, as in every origin rule.
//
// gbrain_made_from_private is the privacy part over that list (madeFromPrivateSql in private-visibility.ts): an explicit
// visibility: private counts, as it did for one step.
// gbrain_access_origin_restricted and gbrain_access_origin_hidden_for (v305) keep their names, arguments and what closes
// an origin, and read the same list, so an older binary on this database closes the same pages. Each is a function with
// SET, never inlined: the planner prices one call per page, which keeps a list of pages under jit_above_cost.
// No schema.sql mirror: like v282-v311, these exist only through migrations.
const ORIGINS_ARGS = 'p_id INTEGER, p_source_id TEXT, p_slug TEXT, p_type TEXT, fm JSONB';
const READS_ONLY = 'STABLE PARALLEL SAFE SET search_path = pg_catalog, public, pg_temp';
/** With a list as its argument plpgsql would plan a statement again for every page, which costs more than running it. */
const PLANNED_ONCE = `${READS_ONLY} SET plan_cache_mode = force_generic_plan`;
/** A page that isn't closed by readers, a folder rule or a pending folder needs none of the slower tests. */
const PENDING = '(SELECT EXISTS (SELECT 1 FROM access_pending_coverage))';

export const v371: Migration = {
  version: 371,
  name: 'page_lineage',
  idempotent: true,
  sql: String.raw`
CREATE OR REPLACE FUNCTION gbrain_declared_slugs(p_source_id TEXT, p_slug TEXT, fm JSONB) RETURNS TEXT[]
  LANGUAGE sql ${READS_ONLY} AS $fn$
  SELECT ARRAY(SELECT regexp_replace(declared_entry.slug, '\.md$|T00:00:00\.000Z$', '') FROM jsonb_array_elements_text(CASE jsonb_typeof(fm->'derived_from') WHEN 'array' THEN fm->'derived_from'
          WHEN 'string' THEN jsonb_build_array(fm->'derived_from') WHEN 'number' THEN jsonb_build_array(fm->'derived_from') ELSE '[]'::jsonb END) AS declared_entry(slug))
      || CASE WHEN (fm->>'derived_from' ~ '\[\[|\]\(|, \["') THEN ARRAY(SELECT unnest(ARRAY[lower(linked_page.path), btrim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(lower(normalize(regexp_replace(normalize(linked_page.path, NFD), '[\u0300-\u036f\u0591-\u05c7\u200b-\u200f\u2060\ufe00-\ufe0f]', '', 'g'), NFC)), '[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+', '-', 'g'), '[!-,:-@\[-\^\x60{-~\u00a1-\u00a9\u00ab-\u00b1\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u2010-\u2027\u2030-\u205e\u20a0-\u20cf\u2190-\u245f\u2500-\u2775\u2794-\u2bff\u3001-\u3004\u3008-\u3020\u3030\uff01-\uff0f\uff1a-\uff20\U0001f000-\U0001faff\u05f3\u05f4\u060c\u060d\u061b\u061d-\u061f\u066a-\u066d\u06d4\u0964\u0965\u0970\u207a-\u207e\u208a-\u208e\u2100-\u2109\u210b-\u210d\u2110-\u2112\u2114-\u2125\u2127-\u2129\u212c-\u212e\u2130\u2131\u2133\u213a\u213b\u213e-\u2145\u214a-\u214d\u214f\u2e00-\u2e2e\u2e30-\u2e5d\u303d\u309b\u309c\u30a0\u30fb\u3200-\u321e\u322a-\u3247\u3250\u3260-\u327f\u328a-\u32b0\u32c0-\u33ff\ufe10-\ufe19\ufe30-\ufe52\ufe54-\ufe66\ufe68-\ufe6b\uff3b-\uff40\uff5b-\uff65\uffe0-\uffe6\uffe8-\uffee]', '', 'g'), '-+', '-', 'g'), '-?/+-?', '/', 'g'), '-/'), lower(linked_page.near), btrim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(lower(normalize(regexp_replace(normalize(linked_page.near, NFD), '[\u0300-\u036f\u0591-\u05c7\u200b-\u200f\u2060\ufe00-\ufe0f]', '', 'g'), NFC)), '[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+', '-', 'g'), '[!-,:-@\[-\^\x60{-~\u00a1-\u00a9\u00ab-\u00b1\u00b4\u00b6-\u00b8\u00bb\u00bf\u00d7\u00f7\u2010-\u2027\u2030-\u205e\u20a0-\u20cf\u2190-\u245f\u2500-\u2775\u2794-\u2bff\u3001-\u3004\u3008-\u3020\u3030\uff01-\uff0f\uff1a-\uff20\U0001f000-\U0001faff\u05f3\u05f4\u060c\u060d\u061b\u061d-\u061f\u066a-\u066d\u06d4\u0964\u0965\u0970\u207a-\u207e\u208a-\u208e\u2100-\u2109\u210b-\u210d\u2110-\u2112\u2114-\u2125\u2127-\u2129\u212c-\u212e\u2130\u2131\u2133\u213a\u213b\u213e-\u2145\u214a-\u214d\u214f\u2e00-\u2e2e\u2e30-\u2e5d\u303d\u309b\u309c\u30a0\u30fb\u3200-\u321e\u322a-\u3247\u3250\u3260-\u327f\u328a-\u32b0\u32c0-\u33ff\ufe10-\ufe19\ufe30-\ufe52\ufe54-\ufe66\ufe68-\ufe6b\uff3b-\uff40\uff5b-\uff65\uffe0-\uffe6\uffe8-\uffee]', '', 'g'), '-+', '-', 'g'), '-?/+-?', '/', 'g'), '-/')]) FROM (
        SELECT CASE WHEN up IS NULL THEN rest ELSE ltrim(array_to_string((string_to_array(p_slug, '/'))[1:cardinality(string_to_array(p_slug, '/')) - 1 - up], '/') || '/' || rest, '/') END AS path, CASE WHEN up IS NULL AND is_near THEN ltrim(array_to_string((string_to_array(p_slug, '/'))[1:cardinality(string_to_array(p_slug, '/')) - 1 - 0], '/') || '/' || rest, '/') ELSE '' END AS near FROM (
        SELECT md AND file !~ '^/' AS is_near, regexp_replace(file, '^(\.{0,2}/)+', '') AS rest, CASE WHEN file ~ '^\.\.?/' THEN (length(file) - length(regexp_replace(file, '\.\./', '', 'g'))) / 3
          WHEN md AND file !~ '/' THEN 0 END AS up FROM (
        SELECT md, regexp_replace(regexp_replace(btrim(CASE WHEN md THEN CASE WHEN target ~ '%' THEN (SELECT string_agg(coalesce(chr(CASE length(link_code.b) WHEN 1 THEN get_byte(link_code.b, 0) WHEN 2 THEN (get_byte(link_code.b, 0) & 31) * 64 + (get_byte(link_code.b, 1) & 63) * 1 WHEN 3 THEN (get_byte(link_code.b, 0) & 15) * 4096 + (get_byte(link_code.b, 1) & 63) * 64 + (get_byte(link_code.b, 2) & 63) * 1
          ELSE (get_byte(link_code.b, 0) & 7) * 262144 + (get_byte(link_code.b, 1) & 63) * 4096 + (get_byte(link_code.b, 2) & 63) * 64 + (get_byte(link_code.b, 3) & 63) * 1 END), piece.part[2]), '' ORDER BY piece.n)
          FROM regexp_matches(target, '((?:%(?:0[1-9a-f]|[1-7][0-9a-f])|%(?:c[2-9a-f]|d[0-9a-f])%[89ab][0-9a-f]|%e0%[ab][0-9a-f]%[89ab][0-9a-f]|%(?:e[1-9a-cef])%[89ab][0-9a-f]%[89ab][0-9a-f]|%ed%[89][0-9a-f]%[89ab][0-9a-f]|%f0%[9ab][0-9a-f]%[89ab][0-9a-f]%[89ab][0-9a-f]|%f[1-3]%[89ab][0-9a-f]%[89ab][0-9a-f]%[89ab][0-9a-f]|%f4%8[0-9a-f]%[89ab][0-9a-f]%[89ab][0-9a-f]))|([^%]+|%)', 'gi') WITH ORDINALITY AS piece(part, n) CROSS JOIN LATERAL (SELECT decode(replace(piece.part[1], '%', ''), 'hex') AS b OFFSET 0) link_code) ELSE target END ELSE target END), '^' || p_source_id || ':', ''), '\.mdx?$', '', 'i') AS file FROM (
        SELECT said ~ '\)$' AS md, CASE WHEN said ~ '^\[.*\]\(.+\)$'
            THEN regexp_replace(regexp_replace(said, '^.*\]\(\s*(?:<([^>]*)>.*|([^\s<]\S*?)(?:\s.*)?)\)$', '\1\2'), '[#?].*$', '')
          WHEN said ~ '^\[\[[^][]+\]\]$|^\[+(".+"|-?[0-9.]+)(, (".+"|-?[0-9.]+))*\]+$' THEN regexp_replace(regexp_replace(said, '^[\["]+|["\]]+$|"(?=, )|(?<=, )"|T00:00:00\.000Z(?="?(, |\]))', '', 'g'), '\\*[|#].*$', '') END AS target
        FROM (SELECT btrim(link_entry.said, E' \t\r\n') AS said FROM jsonb_array_elements_text(CASE jsonb_typeof(fm->'derived_from') WHEN 'array' THEN fm->'derived_from'
          WHEN 'string' THEN jsonb_build_array(fm->'derived_from') WHEN 'number' THEN jsonb_build_array(fm->'derived_from') ELSE '[]'::jsonb END) AS link_entry(said) WHERE link_entry.said ~ '[])][[:space:]]*$' OFFSET 0) link_text OFFSET 0) link_target OFFSET 0) link_file OFFSET 0) link_path
        WHERE rest <> '' AND rest !~ ':' OFFSET 0) linked_page) ELSE ARRAY[]::text[] END
$fn$;
CREATE OR REPLACE FUNCTION gbrain_page_origins(${ORIGINS_ARGS}) RETURNS SETOF INTEGER
  LANGUAGE plpgsql ${PLANNED_ONCE} AS $fn$
DECLARE
  named TEXT[] := CASE WHEN fm ? 'derived_from' THEN gbrain_declared_slugs(p_source_id, p_slug, fm) END;
BEGIN
  IF p_type = 'atom' THEN
    named := array_append(named, fm->>'source_slug');
  ELSIF p_type = 'event' AND fm->>'captured_via' LIKE 'life-chronicle:%' THEN
    named := array_append(named, fm->'event'->>'depth');
  ELSIF p_type = 'question' OR (p_type = 'concept' AND fm->>'synthesized_by' IS NOT NULL) THEN
    RETURN QUERY SELECT l.to_page_id FROM links l
      WHERE l.from_page_id = p_id AND l.link_source = 'concept-provenance' AND l.link_type = 'synthesized_from';
    RETURN QUERY SELECT o.id FROM links l JOIN pages i ON i.id = l.to_page_id JOIN pages o ON o.source_id = i.source_id AND o.slug = ANY(ARRAY[i.frontmatter->>'source_slug'] || ARRAY(
        SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = i.source_id AND a.alias_slug = i.frontmatter->>'source_slug'
        UNION ALL SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = i.source_id AND h.old_slug = i.frontmatter->>'source_slug'))
      WHERE l.from_page_id = p_id AND l.link_source = 'concept-provenance' AND l.link_type = 'synthesized_from' AND i.type <> 'atom' AND i.frontmatter ? 'source_slug';
  END IF;
  IF named IS NOT NULL THEN
    RETURN QUERY SELECT o.id FROM pages o WHERE o.source_id = p_source_id AND o.slug = ANY(named || ARRAY(
      SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = p_source_id AND a.alias_slug = ANY(named)
      UNION ALL SELECT h.new_slug FROM slug_rename_history h WHERE h.source_id = p_source_id AND h.old_slug = ANY(named)));
  END IF;
END
$fn$;
CREATE OR REPLACE FUNCTION gbrain_page_lineage(${ORIGINS_ARGS}) RETURNS INTEGER[]
  LANGUAGE plpgsql ${PLANNED_ONCE} AS $fn$
DECLARE
  step INTEGER[] := ARRAY(SELECT gbrain_page_origins(p_id, p_source_id, p_slug, p_type, fm));
  met INTEGER[] := step;
BEGIN
  WHILE cardinality(step) > 0 LOOP
    step := ARRAY(SELECT DISTINCT made.origin FROM pages o CROSS JOIN LATERAL gbrain_page_origins(o.id, o.source_id, o.slug, o.type, o.frontmatter) AS made(origin)
      WHERE o.id = ANY(step) AND (o.type IN ('atom', 'event', 'question', 'concept') OR o.frontmatter ? 'derived_from') AND made.origin <> ALL(met));
    met := met || step;
  END LOOP;
  RETURN met;
END
$fn$;
CREATE OR REPLACE FUNCTION gbrain_made_from_private(${ORIGINS_ARGS}) RETURNS boolean
  LANGUAGE plpgsql ${PLANNED_ONCE} AS $fn$
DECLARE
  lineage INTEGER[] := gbrain_page_lineage(p_id, p_source_id, p_slug, p_type, fm);
BEGIN
  RETURN cardinality(lineage) > 0 AND EXISTS (SELECT 1 FROM pages o WHERE o.id = ANY(lineage)
    AND o.frontmatter->>'visibility' = 'private');
END
$fn$;
CREATE OR REPLACE FUNCTION gbrain_access_origin_restricted(p_id INTEGER, p_source_id TEXT, p_type TEXT, fm JSONB) RETURNS boolean
  LANGUAGE plpgsql ${PLANNED_ONCE} AS $fn$
DECLARE
  lineage INTEGER[] := gbrain_page_lineage(p_id, p_source_id, (SELECT p.slug FROM pages p WHERE p.id = p_id), p_type, fm);
BEGIN
  RETURN cardinality(lineage) > 0 AND EXISTS (SELECT 1 FROM pages o WHERE o.id = ANY(lineage)
    AND (o.frontmatter ? 'readable_by' OR (o.folder_rule_ids IS NOT NULL AND gbrain_access_lineage_rules(o.source_id, o.folder_rule_ids) IS NOT NULL)
      OR (${PENDING} AND gbrain_access_pending_covers(o.source_id, o.slug))));
END
$fn$;
CREATE OR REPLACE FUNCTION gbrain_access_origin_hidden_for(p_id INTEGER, p_source_id TEXT, p_type TEXT, fm JSONB,
    p_identity TEXT[], p_satisfied TEXT[], p_open BOOLEAN, p_own_page TEXT, p_audience_pages TEXT[]) RETURNS boolean
  LANGUAGE plpgsql ${PLANNED_ONCE} AS $fn$
DECLARE
  lineage INTEGER[] := gbrain_page_lineage(p_id, p_source_id, (SELECT p.slug FROM pages p WHERE p.id = p_id), p_type, fm);
BEGIN
  RETURN cardinality(lineage) > 0 AND EXISTS (SELECT 1 FROM pages o WHERE o.id = ANY(lineage)
    AND (o.frontmatter ? 'readable_by' OR o.page_readers IS NOT NULL OR o.folder_rule_ids IS NOT NULL OR ${PENDING})
    AND gbrain_access_origin_closed_for(o.source_id, o.slug, o.frontmatter, o.page_readers, o.folder_rule_ids, p_identity, p_satisfied, p_open, p_own_page, p_audience_pages));
END
$fn$;
`,
};
