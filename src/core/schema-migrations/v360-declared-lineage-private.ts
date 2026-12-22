import type { Migration } from './types.ts';

// Applied by src/core/migrate.ts on the next initSchema(); see docs/ENGINES.md
// ("Canonical schema sources") for when schema.sql or a TS fragment also changes.
//
// GST-7149: gbrain_declared_lineage_private(source_id, derived_from, honor_aliases) is the lineage walk of the
// read-time privacy rule as a function. The body is lineageWalkSql (src/core/search/page-lineage.ts) with the page's
// values as parameters; the comment there states the rule. An atom passes its source_slug as the one name, a Life Chronicle
// event its event.depth. gbrain_concept_lineage_private(page_id, honor_aliases) is the synthesized concept's walk, from the
// concept's inputs in every source; the
// caller tests gbrain_concept_inputs_private (v311) first and by itself, because an SQL function called inside plpgsql is
// planned again on every call. The planner prices one call per page that
// declares an origin instead of a recursive query, whose estimate alone passes jit_above_cost on Postgres. The function
// turns jit off for its own statement for the same reason, and is plpgsql so a session plans that statement once
// (force_generic_plan: the plan never depends on the values). The edge whitespace is written in pieces because the fresh
// schema snapshot refuses a long hex run. Reads only.
// No schema.sql mirror: like v282-v311, it exists only through migrations.
/** The walk (lineageWalkSql) from `start`, rows of source_id and slug; both functions share it, so both stop at the same number of names. */
const walk = (start: string): string => `EXISTS (
    WITH RECURSIVE lineage(source_id, slug) AS (${start}
      UNION SELECT step.source_id, step.slug FROM lineage CROSS JOIN LATERAL (
        SELECT lineage.source_id, renamed.canonical_slug AS slug FROM slug_aliases renamed
          WHERE renamed.source_id = lineage.source_id AND renamed.alias_slug = lineage.slug AND renamed.notes = 'rename'
        UNION ALL SELECT lineage.source_id, moved.new_slug FROM slug_rename_history moved WHERE moved.source_id = lineage.source_id AND moved.old_slug = lineage.slug
        UNION ALL SELECT lineage.source_id, left(lineage.slug, -3) WHERE lineage.slug LIKE '%.md'
        UNION ALL SELECT origin.source_id, origin.slug FROM pages lineage_page CROSS JOIN LATERAL (SELECT lineage_page.source_id, declared.slug FROM unnest(ARRAY(SELECT jsonb_array_elements_text(
    CASE jsonb_typeof(lineage_page.frontmatter->'derived_from') WHEN 'array' THEN lineage_page.frontmatter->'derived_from'
      WHEN 'string' THEN jsonb_build_array(lineage_page.frontmatter->'derived_from') ELSE '[]'::jsonb END))) AS declared(slug) WHERE declared.slug IS NOT NULL
            UNION ALL SELECT lineage_page.source_id, lineage_page.frontmatter->>'source_slug' WHERE lineage_page.type = 'atom'
            UNION ALL SELECT lineage_page.source_id, lineage_page.frontmatter->'event'->>'depth' WHERE (lineage_page.type = 'event' AND lineage_page.frontmatter->>'captured_via' LIKE 'life-chronicle:%')
            UNION ALL SELECT inputs.source_id, inputs.slug FROM (SELECT input_page.source_id, input_page.slug FROM links input_link JOIN pages input_page ON input_page.id = input_link.to_page_id
    WHERE input_link.from_page_id = lineage_page.id AND input_link.link_source = 'concept-provenance' AND input_link.link_type = 'synthesized_from') inputs WHERE (lineage_page.type IN ('atom', 'question') OR (lineage_page.type = 'concept' AND lineage_page.frontmatter->>'synthesized_by' IS NOT NULL))) origin
          WHERE lineage_page.source_id = lineage.source_id AND lineage_page.slug = lineage.slug) step
        WHERE step.slug IS NOT NULL)
    SELECT 1 FROM (SELECT lineage.source_id, lineage.slug, row_number() OVER () AS n FROM lineage) named
      LEFT JOIN LATERAL (SELECT lineage_origin.id, lineage_origin.source_id, lineage_origin.type, lineage_origin.frontmatter FROM pages lineage_origin
        WHERE lineage_origin.source_id = named.source_id AND lineage_origin.slug = named.slug OFFSET 0) declared_origin ON true
    WHERE named.n > 10000 OR (declared_origin.id IS NOT NULL AND (NOT (COALESCE(declared_origin.frontmatter->>'visibility', CASE WHEN (declared_origin.type IN ('atom', 'question') OR (declared_origin.type = 'concept' AND declared_origin.frontmatter->>'synthesized_by' IS NOT NULL)) THEN 'private' ELSE 'world' END) <> 'private'
    AND NOT COALESCE(declared_origin.frontmatter ? 'pinned_question', false)
    AND NOT (p_honor_aliases AND declared_origin.frontmatter->>'visibility' IS NULL AND (COALESCE(translate(btrim(declared_origin.frontmatter->>'access', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e2' || '8082e28083e28084e28085e2' || '8086e28087e28088e28089e2' || '808ae280a8e280a9e280afe2' || '819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('private','restricted','confidential'), false) OR COALESCE(translate(btrim(declared_origin.frontmatter->>'confidentiality', (E'\\u0020\\u0009\\u000a\\u000b\\u000c\\u000d' || CASE WHEN current_setting('server_encoding') = 'UTF8' THEN convert_from(decode('c2a0e19a80e28080e28081e2' || '8082e28083e28084e28085e2' || '8086e28087e28088e28089e2' || '808ae280a8e280a9e280afe2' || '819fe38080efbbbf', 'hex'), 'UTF8') ELSE '' END)), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') IN ('confidential','secret','private','restricted'), false))))
      OR (declared_origin.type <> 'atom' AND (declared_origin.type IN ('atom', 'question') OR (declared_origin.type = 'concept' AND declared_origin.frontmatter->>'synthesized_by' IS NOT NULL)) AND gbrain_concept_inputs_private(declared_origin.id::integer))
      OR ((declared_origin.type = 'event' AND declared_origin.frontmatter->>'captured_via' LIKE 'life-chronicle:%') AND NOT EXISTS (SELECT 1 FROM pages event_origin WHERE event_origin.source_id = declared_origin.source_id AND event_origin.slug = declared_origin.frontmatter->'event'->>'depth')))))`;

export const v360: Migration = {
  version: 360,
  name: 'declared_lineage_private',
  idempotent: true,
  sql: `
CREATE OR REPLACE FUNCTION gbrain_declared_lineage_private(p_source_id TEXT, p_derived_from JSONB, p_honor_aliases BOOLEAN) RETURNS boolean
  LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path = pg_catalog, public, pg_temp SET jit = off SET plan_cache_mode = force_generic_plan AS $fn$
BEGIN
  RETURN ${walk(`SELECT p_source_id, declared.slug FROM unnest(ARRAY(SELECT jsonb_array_elements_text(
    CASE jsonb_typeof(p_derived_from) WHEN 'array' THEN p_derived_from
      WHEN 'string' THEN jsonb_build_array(p_derived_from) ELSE '[]'::jsonb END))) AS declared(slug) WHERE declared.slug IS NOT NULL`)};
END
$fn$;
CREATE OR REPLACE FUNCTION gbrain_concept_lineage_private(p_id INTEGER, p_honor_aliases BOOLEAN) RETURNS boolean
  LANGUAGE plpgsql STABLE PARALLEL SAFE SET search_path = pg_catalog, public, pg_temp SET jit = off SET plan_cache_mode = force_generic_plan AS $fn$
BEGIN
  RETURN ${walk(`SELECT input_page.source_id, input_page.slug FROM links input_link JOIN pages input_page ON input_page.id = input_link.to_page_id
    WHERE input_link.from_page_id = p_id AND input_link.link_source = 'concept-provenance' AND input_link.link_type = 'synthesized_from'`)};
END
$fn$;
`,
};
