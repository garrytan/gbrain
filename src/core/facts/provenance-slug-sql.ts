/**
 * Pure SQL expressions locating the origin page(s) a fact was derived from,
 * independent of the page it is currently filed on (`source_markdown_slug`).
 *
 * Kept dependency-free so eligibility predicates, private-visibility filters,
 * private-fact-pages checks, and read-only diagnostics can all share one
 * canonical provenance expression without circular imports.
 */

/**
 * Fail-closed RLS catalog guard for a table: when row-level security is active
 * for the current role on `table` (a non-owner NOBYPASSRLS role, or an owner
 * under FORCE ROW LEVEL SECURITY) and no permissive SELECT/ALL policy covers
 * that role, Postgres would otherwise read 0 rows and fail open on `NOT EXISTS`.
 */
export function tableReadableUnderRlsSql(table: string, aliasPrefix: string): string {
  const pol = `${aliasPrefix}pol`;
  const r = `${aliasPrefix}r`;
  return `(NOT pg_catalog.row_security_active('${table}') OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy ${pol} WHERE ${pol}.polrelid = '${table}'::pg_catalog.regclass AND ${pol}.polpermissive AND ${pol}.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(${pol}.polroles) AS ${r}(id) WHERE ${r}.id = 0::oid OR pg_catalog.pg_has_role(${r}.id, 'USAGE'))))`;
}

/** Fail-closed RLS catalog guard for `derivation_inputs`. */
export const DERIVATION_INPUTS_READABLE_SQL = tableReadableUnderRlsSql('derivation_inputs', 'elig_di');

/**
 * The page slug a fact records as its extraction origin (distinct from the
 * page holding it): the page-write session (`put_page:<slug>`, `sync:<slug>`),
 * else the leading slug token a page-extraction lane writes into `context`,
 * with any trailing `.md` removed and empty results normalized to NULL.
 * Uses pure prefix/suffix string operations so scans avoid per-row regex cost.
 */
export function factProvenanceSlugSql(f: string): string {
  const raw = `COALESCE(CASE WHEN starts_with(${f}.source_session, 'put_page:') THEN NULLIF(substr(${f}.source_session, 10), '') WHEN starts_with(${f}.source_session, 'sync:') THEN NULLIF(substr(${f}.source_session, 6), '') END, CASE WHEN ${f}.source IN ('mcp:put_page','sync:import','file_upload','code_import','hook:writeback','mcp:extract_facts') THEN NULLIF(split_part(btrim(COALESCE(${f}.context,'')), ' ', 1), '') END)`;
  return `NULLIF(CASE WHEN right(${raw}, 3) = '.md' THEN left(${raw}, length(${raw}) - 3) ELSE ${raw} END, '')`;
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

/**
 * RLS-fail-closed guard over `derivation_inputs` page inputs for a fact: fails
 * closed if the current role cannot read `derivation_inputs` under RLS, fast-
 * paths when no fact has a page derivation input, and otherwise hides the fact
 * if any recorded input page satisfies `badPageCond`.
 */
export function factDerivationInputGuardSql(
  factAlias: string,
  anyAlias: string,
  diAlias: string,
  pageAlias: string,
  badPageCond: string,
): string {
  return `(${DERIVATION_INPUTS_READABLE_SQL} AND (NOT ${factDerivationInputPagesExistSql(anyAlias)} OR NOT EXISTS (SELECT 1 ${factDerivationInputPageJoinSql(factAlias, diAlias, pageAlias)} AND ${badPageCond})))`;
}

/**
 * Checks every origin page of a fact against `policy` (over page alias `pp`):
 * holding page (`source_markdown_slug`), extraction origin slug
 * (`factProvenanceSlugSql`), and recorded `derivation_inputs` page edges.
 * Uses separate equality-shaped `NOT EXISTS` probes so Postgres can hash-anti-join
 * each slug column.
 */
export function factProvenancePagesAllowedSql(factAlias: string, policy: string): string {
  const prov = factProvenanceSlugSql(factAlias);
  return `(NOT EXISTS (SELECT 1 FROM pages pp WHERE pp.source_id = ${factAlias}.source_id AND pp.slug = ${factAlias}.source_markdown_slug AND NOT (${policy}))`
    + ` AND NOT EXISTS (SELECT 1 FROM pages pp WHERE pp.source_id = ${factAlias}.source_id AND pp.slug = ${prov} AND NOT (${policy}))`
    + ` AND ${factDerivationInputGuardSql(factAlias, 'di_priv_any', 'di_priv', 'pp', `NOT (${policy})`)})`;
}

export interface ProvenanceOriginRuleOpts {
  satisfiedArraySql: string;
  ownMemberSlug?: string | null;
  audienceSlugs?: readonly string[];
  lineage?: boolean;
  ownerReadsRestricted?: boolean;
  /**
   * Caller-record pending coverage predicate over `(${factAlias}.source_id, prov)`,
   * matching `coverageSql` when inside a caller record; `null` / omitted reads
   * live `gbrain_access_pending_covers`.
   */
  recordCoverageSql?: string | null;
}

/**
 * Guards facts whose recorded extraction origin slug is covered by an applied
 * derived-covering folder/page rule or pending coverage even when the origin
 * page row is absent. Always fails closed when `gbrain_access_state_unreadable()`
 * is true (RLS hiding `access_rules` / `access_pending_coverage`).
 */
export function factProvenanceOriginRuledSql(factAlias: string, opts: ProvenanceOriginRuleOpts): string {
  const prov = factProvenanceSlugSql(factAlias);
  const rules = `gbrain_access_lineage_rules(${factAlias}.source_id, gbrain_access_folder_rules(${factAlias}.source_id, ${prov}))`;
  const unsatisfied = (arr: string) => `NOT COALESCE(${rules} <@ ${arr}, true)`;
  const ownCond = opts.ownMemberSlug ? `(${prov} = '${opts.ownMemberSlug}')` : null;
  const audCond = opts.audienceSlugs && opts.audienceSlugs.length
    ? `(${prov} IN (${opts.audienceSlugs.map(s => `'${s}'`).join(', ')}))`
    : null;
  const excludedFromOther = [ownCond, audCond].filter(Boolean).join(' OR ');
  const isOtherMember = excludedFromOther
    ? `(starts_with(${prov}, 'memory/members/') AND NOT (${excludedFromOther}))`
    : `starts_with(${prov}, 'memory/members/')`;

  let folderDeny: string;
  if (opts.ownerReadsRestricted) {
    // Under owner_reads_restricted, non-member and own/audience pages bypass
    // folder rules, while another member's purged memory/members/ origin stays closed.
    folderDeny = `(${isOtherMember} AND ${unsatisfied('ARRAY[]::text[]')})`;
  } else if (opts.lineage) {
    folderDeny = `(CASE WHEN ${isOtherMember} THEN ${unsatisfied('ARRAY[]::text[]')} ELSE ${unsatisfied(opts.satisfiedArraySql)} END)`;
  } else if (ownCond) {
    folderDeny = `(CASE WHEN ${ownCond} THEN ${unsatisfied(opts.satisfiedArraySql)} ELSE ${unsatisfied('ARRAY[]::text[]')} END)`;
  } else {
    folderDeny = unsatisfied('ARRAY[]::text[]');
  }

  const pendingParts: string[] = [];
  if (opts.recordCoverageSql === undefined || opts.recordCoverageSql === null) {
    pendingParts.push(`gbrain_access_pending_covers(${factAlias}.source_id, ${prov})`);
  } else if (opts.recordCoverageSql.length > 0) {
    pendingParts.push(`(${opts.recordCoverageSql})`);
  }
  pendingParts.push('(SELECT gbrain_access_state_unreadable())');

  return ` AND NOT (${prov} IS NOT NULL AND (${folderDeny} OR ${pendingParts.join(' OR ')}))`;
}
