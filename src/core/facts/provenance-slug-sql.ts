/**
 * Pure SQL expressions locating the origin page(s) a fact was derived from,
 * independent of the page it is currently filed on (`source_markdown_slug`).
 *
 * Kept free of other imports than the key directories, so eligibility predicates, private-visibility filters,
 * private-fact-pages checks, and read-only diagnostics can all share one
 * canonical provenance expression without circular imports.
 */
import { isRenamedKeySql, oldKeySql } from '../entities/basename-dirs.ts';

/**
 * Fail-closed RLS catalog guard for a table: when row-level security is active
 * for the current role on `table` (a non-owner NOBYPASSRLS role, or an owner
 * under FORCE ROW LEVEL SECURITY) and no permissive SELECT/ALL policy covers
 * that role, Postgres would otherwise read 0 rows and fail open on `NOT EXISTS`.
 */
export function tableReadableUnderRlsSql(
  table: string,
  aliasPrefix: string,
  opts?: { allowRestrictive?: boolean },
): string {
  const pol = `${aliasPrefix}pol`;
  const r = `${aliasPrefix}r`;
  const agg = opts?.allowRestrictive ? `bool_or(${pol}.polpermissive)` : `bool_and(${pol}.polpermissive)`;
  return `(NOT pg_catalog.row_security_active('${table}') OR COALESCE((SELECT ${agg} FROM pg_catalog.pg_policy ${pol} WHERE ${pol}.polrelid = '${table}'::pg_catalog.regclass AND ${pol}.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(${pol}.polroles) AS ${r}(id) WHERE CASE WHEN ${r}.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(${r}.id, 'USAGE') END)), false))`;
}

/** Single-scan fail-closed RLS catalog guard covering multiple tables at once. */
export function tablesReadableUnderRlsSql(
  tables: readonly string[],
  aliasPrefix: string,
  opts?: { allowRestrictive?: boolean },
): string {
  const t = `${aliasPrefix}t`;
  const pol = `${aliasPrefix}p`;
  const r = `${aliasPrefix}r`;
  const agg = opts?.allowRestrictive ? `bool_or(${pol}.polpermissive)` : `bool_and(${pol}.polpermissive)`;
  const list = tables.map((n) => `'${n}'`).join(',');
  return `NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY[${list}]::text[]) AS ${t}(rel) WHERE pg_catalog.row_security_active(${t}.rel) AND NOT COALESCE((SELECT ${agg} FROM pg_catalog.pg_policy ${pol} WHERE ${pol}.polrelid = ${t}.rel::pg_catalog.regclass AND ${pol}.polcmd::text IN ('*', 'r') AND EXISTS (SELECT 1 FROM pg_catalog.unnest(${pol}.polroles) AS ${r}(id) WHERE CASE WHEN ${r}.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(${r}.id, 'USAGE') END)), false))`;
}

/** Fail-closed RLS catalog guard for `pages` (allows tenant-scoping RESTRICTIVE policies). */
export const PAGES_READABLE_SQL = tableReadableUnderRlsSql('pages', 'elig_pg', { allowRestrictive: true });
/** Fail-closed RLS catalog guard for `facts` (allows tenant-scoping RESTRICTIVE policies). */
export const FACTS_READABLE_SQL = tableReadableUnderRlsSql('facts', 'elig_ft', { allowRestrictive: true });
/** Fail-closed RLS catalog guard for `sources` (allows tenant-scoping RESTRICTIVE policies). */
export const SOURCES_READABLE_SQL = tableReadableUnderRlsSql('sources', 'elig_src', { allowRestrictive: true });
/** Fail-closed RLS catalog guard for `derivation_inputs`. */
export const DERIVATION_INPUTS_READABLE_SQL = tableReadableUnderRlsSql('derivation_inputs', 'elig_di');
/** Fail-closed RLS catalog guard for `slug_aliases`. */
export const SLUG_ALIASES_READABLE_SQL = tableReadableUnderRlsSql('slug_aliases', 'elig_sa');
/** Fail-closed RLS catalog guard for `slug_rename_history`. */
export const SLUG_RENAME_HISTORY_READABLE_SQL = tableReadableUnderRlsSql('slug_rename_history', 'elig_srh');
/** Fail-closed RLS catalog guard covering both slug-rename tables in one scan. */
export const RENAME_TABLES_READABLE_SQL = tablesReadableUnderRlsSql(['slug_aliases', 'slug_rename_history'], 'elig_rn');
/** Fail-closed RLS catalog guard covering derivation_inputs + slug-rename tables in one scan. */
export const ORIGIN_AUX_TABLES_READABLE_SQL = tablesReadableUnderRlsSql(['derivation_inputs', 'slug_aliases', 'slug_rename_history'], 'elig_ox');
/** Fail-closed RLS catalog guard covering all fact projection auxiliary tables in one scan. */
export const FACT_PROJECTION_TABLES_READABLE_SQL = tablesReadableUnderRlsSql(['fact_withdrawals', 'needs_rederive', 'derivation_inputs', 'slug_aliases', 'slug_rename_history'], 'elig_fp');
/** Fail-closed RLS catalog guard covering non-withdrawal fact projection auxiliary tables in one scan. */
export const FACT_REDERIVE_TABLES_READABLE_SQL = tablesReadableUnderRlsSql(['needs_rederive', 'derivation_inputs', 'slug_aliases', 'slug_rename_history'], 'elig_fr');
/** Fail-closed RLS catalog guard covering access policy tables in one scan (rejects RESTRICTIVE policies). */
export const ACCESS_TABLES_READABLE_SQL = tablesReadableUnderRlsSql(['access_rules', 'access_pending_coverage', 'access_policy_state'], 'elig_ac');

/** The `source` values whose facts name their page as the first word of `context`. */
export const CONTEXT_PROVENANCE_SOURCES_SQL = "'mcp:put_page','sync:import','file_upload','code_import','hook:writeback','mcp:extract_facts'";

/**
 * The page slug a fact records as its extraction origin (distinct from the
 * page holding it): the page-write session (`put_page:<slug>`, `sync:<slug>`),
 * else the leading slug token a page-extraction lane writes into `context`,
 * with any trailing `.md` removed and empty results normalized to NULL.
 * Uses pure prefix/suffix string operations so scans avoid per-row regex cost.
 */
export function factProvenanceSlugSql(f: string): string {
  const raw = `COALESCE(CASE WHEN starts_with(${f}.source_session, 'put_page:') THEN substr(${f}.source_session, 10) WHEN starts_with(${f}.source_session, 'sync:') THEN substr(${f}.source_session, 6) END, CASE WHEN ${f}.source IN (${CONTEXT_PROVENANCE_SOURCES_SQL}) THEN NULLIF(split_part(btrim(COALESCE(${f}.context,'')), ' ', 1), '') END)`;
  return `NULLIF(regexp_replace(${raw}, '\\.md$', ''), '')`;
}

/** The input a fact records for page id `id` (text), when that page went and the fact's own label doesn't keep it from those who could not read the page: a fact on a member's own page, or a `world` one that may not become `private`. No page has such a key. */
export const closedInputKeySql = (id: string): string => `('~closed:' || ${id})`;
/** Fact `f` came from a page that its member, or some reader, could not read and that is gone now (`closedInputKeySql`). */
export const cameFromClosedPageSql = (f: string): string => `EXISTS (SELECT 1 FROM derivation_inputs closed_di
    WHERE closed_di.derived_table = 'facts' AND closed_di.derived_id = ${f}.id::text AND closed_di.input_table = 'pages' AND starts_with(closed_di.input_id, '~closed:'))`;
/** `world` fact `f` stays with the owner: the page it came from was not open to everyone, and its label could not say so when that page went (gone-page-readers.ts). */
export const sharedFromClosedPageSql = (f: string): string => `(${f}.visibility = 'world' AND ${cameFromClosedPageSql(f)})`;

/** Fast-path guard: true when any fact has a recorded page derivation input. */
export function factDerivationInputPagesExistSql(alias = 'elig_di_any'): string {
  return `EXISTS (SELECT 1 FROM derivation_inputs ${alias} WHERE ${alias}.derived_table = 'facts' AND ${alias}.input_table = 'pages' LIMIT 1)`;
}

/**
 * Join fragment from `derivation_inputs` to `pages` for page inputs recorded
 * on fact alias `f`. Caller supplies the `SELECT 1` prefix and any extra
 * `AND ...` filter on `pageAlias`.
 */
/** Join predicate matching a `derivation_inputs(input_table='pages')` row to `pages` by numeric id or `source_id:slug`. */
export function factDerivationInputPageMatchSql(diAlias: string, pageAlias: string): string {
  return `(${pageAlias}.id = (CASE WHEN ${diAlias}.input_id ~ '^[0-9]{1,18}$' THEN ${diAlias}.input_id::bigint END) OR (NOT (${diAlias}.input_id ~ '^[0-9]{1,18}$') AND strpos(${diAlias}.input_id, ':') > 1 AND strpos(${diAlias}.input_id, ':') < length(${diAlias}.input_id) AND ${pageAlias}.source_id = split_part(${diAlias}.input_id, ':', 1) AND ${pageAlias}.slug = substr(${diAlias}.input_id, strpos(${diAlias}.input_id, ':') + 1)))`;
}

export function factDerivationInputPageJoinSql(
  factAlias: string,
  diAlias: string,
  pageAlias: string,
  opts?: { leftJoin?: boolean },
): string {
  const join = opts?.leftJoin ? 'LEFT JOIN' : 'JOIN';
  return `FROM derivation_inputs ${diAlias} ${join} pages ${pageAlias} ON ${factDerivationInputPageMatchSql(diAlias, pageAlias)} WHERE ${diAlias}.derived_table = 'facts' AND ${diAlias}.derived_id = ${factAlias}.id::text AND ${diAlias}.input_table = 'pages'`;
}

/**
 * RLS-fail-closed guard over `derivation_inputs` page inputs for a fact: fails
 * closed if the current role cannot read `derivation_inputs` under RLS, fast-
 * paths when no fact has a page derivation input, and otherwise hides the fact
 * if any recorded input page satisfies `badPageCond`. Uses INNER JOIN `pages`
 * (not LEFT JOIN) per the pinned Part 5 lineage contract where an unreferenced
 * synthetic page id in `derivation_inputs` does not hide an otherwise eligible
 * fact until a lineage mark is applied.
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
 * InitPlan-gated UNION ALL arms matching `pages` rows reached by following
 * `slug_aliases` (`alias_slug = prov`) or `slug_rename_history`
 * (`old_slug = prov`) for a fact's extraction provenance slug. Returns 0 loops
 * when the alias/rename tables are empty.
 */
export function factRenamedOriginPageArmsSql(
  factAlias: string,
  pageAlias: string,
  pageCond: string,
  prefix = 'elig_rn',
  extraGuardSql?: string,
  includeRlsGuard = true,
): string[] {
  const prov = factProvenanceSlugSql(factAlias);
  const guard = extraGuardSql ? `${extraGuardSql} AND ` : '';
  return [
    ...(includeRlsGuard ? [`SELECT 1 WHERE NOT ${RENAME_TABLES_READABLE_SQL}`] : []),
    `SELECT 1 FROM slug_aliases ${prefix}a JOIN pages ${pageAlias} ON ${pageAlias}.source_id = ${prefix}a.source_id AND ${pageAlias}.slug = ${prefix}a.canonical_slug WHERE ${guard}EXISTS (SELECT 1 FROM slug_aliases ${prefix}a_any LIMIT 1) AND ${prefix}a.source_id = ${factAlias}.source_id AND ${prefix}a.alias_slug = ${prov} AND ${pageCond}`,
    `SELECT 1 FROM slug_rename_history ${prefix}h JOIN pages ${pageAlias} ON ${pageAlias}.source_id = ${prefix}h.source_id AND ${pageAlias}.slug = ${prefix}h.new_slug WHERE ${guard}EXISTS (SELECT 1 FROM slug_rename_history ${prefix}h_any LIMIT 1) AND ${prefix}h.source_id = ${factAlias}.source_id AND ${prefix}h.old_slug = ${prov} AND ${pageCond}`,
  ];
}

/**
 * Checks every origin page of a fact against `policy` (over page alias `pp`):
 * holding page (`source_markdown_slug`), extraction origin slug
 * (`factProvenanceSlugSql`), renamed targets via `slug_aliases` /
 * `slug_rename_history`, and recorded `derivation_inputs` page edges.
 */
/** Non-body metadata columns of `pages` needed by read/origin policy predicates. */
export const pagePolicyColsSql = (p: string): string =>
  `${p}.id, ${p}.source_id, ${p}.slug, ${p}.type, ${p}.page_readers, ${p}.frontmatter, ${p}.folder_rule_ids, ${p}.deleted_at`;

export function factProvenancePagesAllowedSql(factAlias: string, policy: string): string {
  const prov = factProvenanceSlugSql(factAlias);
  const cols = pagePolicyColsSql('pp');
  const arms = [
    `SELECT ${cols} FROM pages pp WHERE pp.source_id = ${factAlias}.source_id AND pp.slug IN (${factAlias}.source_markdown_slug, ${prov})`,
    `SELECT ${cols} FROM slug_aliases priv_rna JOIN pages pp ON pp.source_id = priv_rna.source_id AND pp.slug = priv_rna.canonical_slug WHERE EXISTS (SELECT 1 FROM slug_aliases priv_rna_any LIMIT 1) AND priv_rna.source_id = ${factAlias}.source_id AND priv_rna.alias_slug = ${prov}`,
    `SELECT ${cols} FROM slug_rename_history priv_rnh JOIN pages pp ON pp.source_id = priv_rnh.source_id AND pp.slug = priv_rnh.new_slug WHERE EXISTS (SELECT 1 FROM slug_rename_history priv_rnh_any LIMIT 1) AND priv_rnh.source_id = ${factAlias}.source_id AND priv_rnh.old_slug = ${prov}`,
    `SELECT ${cols} FROM derivation_inputs di_priv JOIN pages pp ON ${factDerivationInputPageMatchSql('di_priv', 'pp')} WHERE ${factDerivationInputPagesExistSql('di_priv_any')} AND di_priv.derived_table = 'facts' AND di_priv.derived_id = ${factAlias}.id::text AND di_priv.input_table = 'pages'`,
  ];
  return `(${PAGES_READABLE_SQL} AND ${ORIGIN_AUX_TABLES_READABLE_SQL} AND NOT EXISTS (SELECT 1 FROM (${arms.join(' UNION ALL ')}) pp WHERE NOT (${policy})))`;
}

export interface ProvenanceOriginRuleOpts {
  satisfiedArraySql: string;
  ownMemberSlug?: string | null;
  audienceSlugs?: readonly string[];
  lineage?: boolean;
  ownerReadsRestricted?: boolean;
  /**
   * Caller-record pending coverage builder over a slug expression, matching
   * `coverageSql` when inside a caller record; `null` / omitted reads live
   * `gbrain_access_pending_covers`.
   */
  recordCoverageForSlug?: ((slugExpr: string) => string) | null;
  /** Legacy fixed-slug coverage predicate (used only when recordCoverageForSlug is omitted). */
  recordCoverageSql?: string | null;
}

/** Evaluates whether a single slug expression is denied by member-page, derived-covering folder, or pending rules. */
function slugOriginDeniedSql(factAlias: string, slugExpr: string, opts: ProvenanceOriginRuleOpts): string {
  const rules = `gbrain_access_lineage_rules(${factAlias}.source_id, gbrain_access_folder_rules(${factAlias}.source_id, ${slugExpr}))`;
  const unsatisfied = (arr: string) => `(EXISTS (SELECT 1 FROM access_rules LIMIT 1) AND NOT COALESCE(${rules} <@ ${arr}, true))`;
  const ownCond = opts.ownMemberSlug ? `(${slugExpr} = '${opts.ownMemberSlug}')` : null;
  const audCond = opts.audienceSlugs && opts.audienceSlugs.length
    ? `(${slugExpr} IN (${opts.audienceSlugs.map(s => `'${s}'`).join(', ')}))`
    : null;
  const excludedFromOther = [ownCond, audCond].filter(Boolean).join(' OR ');
  const isOtherMember = excludedFromOther
    ? `(starts_with(${slugExpr}, 'memory/members/') AND NOT (${excludedFromOther}))`
    : `starts_with(${slugExpr}, 'memory/members/')`;

  let missingPageFolderDeny: string | null;
  if (opts.ownerReadsRestricted) {
    missingPageFolderDeny = null;
  } else if (opts.lineage) {
    missingPageFolderDeny = unsatisfied(opts.satisfiedArraySql);
  } else if (ownCond) {
    missingPageFolderDeny = `(CASE WHEN ${ownCond} THEN ${unsatisfied(opts.satisfiedArraySql)} ELSE ${unsatisfied('ARRAY[]::text[]')} END)`;
  } else {
    missingPageFolderDeny = unsatisfied('ARRAY[]::text[]');
  }

  const missingPageParts: string[] = [];
  if (missingPageFolderDeny) missingPageParts.push(missingPageFolderDeny);
  if (opts.recordCoverageForSlug) {
    const cov = opts.recordCoverageForSlug(slugExpr);
    if (cov.length > 0) missingPageParts.push(`(${cov})`);
  } else if (opts.recordCoverageSql === undefined || opts.recordCoverageSql === null) {
    missingPageParts.push(`(EXISTS (SELECT 1 FROM access_pending_coverage LIMIT 1) AND gbrain_access_pending_covers(${factAlias}.source_id, ${slugExpr}))`);
  } else if (opts.recordCoverageSql.length > 0) {
    missingPageParts.push(`(${opts.recordCoverageSql})`);
  }

  const pageAbsent = `NOT EXISTS (SELECT 1 FROM pages pr_pg WHERE pr_pg.source_id = ${factAlias}.source_id AND pr_pg.slug = ${slugExpr})`;
  const deniedExpr = missingPageParts.length > 0
    ? `(${isOtherMember} OR (${pageAbsent} AND (${missingPageParts.join(' OR ')})))`
    : isOtherMember;
  return `(${slugExpr} IS NOT NULL AND (${deniedExpr}))`;
}

/**
 * Guards facts whose holding slug (`source_markdown_slug`), extraction origin
 * slug (`factProvenanceSlugSql`), or renamed target (`slug_aliases` /
 * `slug_rename_history`) is another member's page or is covered by an applied
 * derived-covering folder/page rule or pending coverage even when the origin
 * page row is absent. Always fails closed at the top level (even when both
 * holding and provenance slugs are NULL) when `gbrain_access_state_unreadable()`
 * is true (RLS hiding `access_rules` / `access_pending_coverage` / `access_policy_state`).
 */
export function factProvenanceOriginRuledSql(factAlias: string, opts: ProvenanceOriginRuleOpts): string {
  const prov = factProvenanceSlugSql(factAlias);
  const directProv = slugOriginDeniedSql(factAlias, prov, opts);
  const directHolding = slugOriginDeniedSql(factAlias, `${factAlias}.source_markdown_slug`, opts);
  const renamedAliasDenied = `SELECT 1 FROM slug_aliases pr_rna WHERE EXISTS (SELECT 1 FROM slug_aliases pr_rna_any LIMIT 1) AND pr_rna.source_id = ${factAlias}.source_id AND pr_rna.alias_slug = ${prov} AND ${slugOriginDeniedSql(factAlias, 'pr_rna.canonical_slug', opts)}`;
  const renamedHistDenied = `SELECT 1 FROM slug_rename_history pr_rnh WHERE EXISTS (SELECT 1 FROM slug_rename_history pr_rnh_any LIMIT 1) AND pr_rnh.source_id = ${factAlias}.source_id AND pr_rnh.old_slug = ${prov} AND ${slugOriginDeniedSql(factAlias, 'pr_rnh.new_slug', opts)}`;
  return ` AND NOT (NOT ${RENAME_TABLES_READABLE_SQL} OR NOT ${ACCESS_TABLES_READABLE_SQL} OR (SELECT gbrain_access_state_unreadable()) OR ${directProv} OR ${directHolding} OR EXISTS (${renamedAliasDenied} UNION ALL ${renamedHistDenied}))`;
}

/** Whether a folder rule outside `satisfiedArraySql` or a pending prefix covers `f.entity_slug`, or the key that name had before (GST-7207). */
export function factKeyRuledSql(f: string, satisfiedArraySql: string): string {
  const ruled = (key: string) => `NOT COALESCE(gbrain_access_folder_rules(${f}.source_id, ${key}) <@ ${satisfiedArraySql}, true) OR gbrain_access_pending_covers(${f}.source_id, ${key})`;
  const key = `${f}.entity_slug`;
  return `${ruled(key)} OR CASE WHEN ${isRenamedKeySql(key)} THEN ${ruled(oldKeySql(key))} ELSE FALSE END`;
}
