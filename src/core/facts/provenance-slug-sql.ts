/**
 * Pure SQL expressions locating the origin page(s) a fact was derived from,
 * independent of the page it is currently filed on (`source_markdown_slug`).
 *
 * Kept dependency-free so eligibility predicates, private-visibility filters,
 * private-fact-pages checks, and read-only diagnostics can all share one
 * canonical provenance expression without circular imports.
 */

/**
 * The page slug a fact records as its extraction origin (distinct from the
 * page holding it): the page-write session (`put_page:<slug>`, `sync:<slug>`),
 * else the leading slug token a page-extraction lane writes into `context`.
 */
export function factProvenanceSlugSql(f: string): string {
  return `regexp_replace(COALESCE(
    CASE WHEN ${f}.source_session ~ '^(put_page|sync):' THEN regexp_replace(${f}.source_session, '^(put_page|sync):', '') END,
    CASE WHEN ${f}.source IN ('mcp:put_page','sync:import','file_upload','code_import','hook:writeback','mcp:extract_facts')
      THEN NULLIF(split_part(btrim(COALESCE(${f}.context,'')), ' ', 1), '') END), '\\.md$', '')`;
}

/** Fast-path guard: true when any fact has a recorded page derivation input. */
export function factDerivationInputPagesExistSql(alias = 'elig_di_any'): string {
  return `EXISTS (SELECT 1 FROM derivation_inputs ${alias} WHERE ${alias}.derived_table = 'facts' AND ${alias}.input_table = 'pages' LIMIT 1)`;
}

/**
 * Join fragment from `derivation_inputs` to `pages` for page inputs recorded
 * on fact alias `f`. Caller supplies the `SELECT 1` prefix and any extra
 * `AND ...` filter on `pageAlias`.
 */
export function factDerivationInputPageJoinSql(factAlias: string, diAlias: string, pageAlias: string): string {
  return `FROM derivation_inputs ${diAlias} JOIN pages ${pageAlias} ON ${pageAlias}.id = (CASE WHEN ${diAlias}.input_id ~ '^[0-9]{1,18}$' THEN ${diAlias}.input_id::bigint END) WHERE ${diAlias}.derived_table = 'facts' AND ${diAlias}.derived_id = ${factAlias}.id::text AND ${diAlias}.input_table = 'pages'`;
}
