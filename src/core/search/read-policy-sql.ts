import type { PageReadScope, PageReadPolicy } from '../types.ts';
import { privatePagesFilterForCaller } from './private-visibility.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { pageEligibleSql, rederiveHiddenSql } from '../eligibility/sql.ts';

/** Preserve unrestricted local reads while retaining source-only restrictions. */
export function hasReadPolicy(scope?: PageReadPolicy): boolean {
  return !!(scope?.sourceIds?.length || scope?.sourceId || scope?.excludePrivate || scope?.requireSafeChunks || scope?.takesHoldersAllowList !== undefined
    || scope?.minTrust || scope?.suppressFlagged || scope?.beforeDate);
}

/** Callers supply fixed SQL aliases; all policy values are bound parameters. */
export function pageReadFilter(
  alias: string,
  scope: (PageReadScope & { includeQuarantined?: boolean }) | undefined,
  params: unknown[],
  live = false,
): string {
  const clauses: string[] = [];
  if (scope?.sourceIds?.length) {
    params.push(scope.sourceIds);
    clauses.push(`${alias}.source_id = ANY($${params.length}::text[])`);
  } else if (scope?.sourceId) {
    params.push(scope.sourceId);
    clauses.push(`${alias}.source_id = $${params.length}`);
  }
  if (scope?.excludePrivate) clauses.push(privatePagesFilterForCaller(alias));
  if (scope?.minTrust || scope?.suppressFlagged) clauses.push(pageEligibleSql(alias, { floor: scope.minTrust, suppressFlagged: scope.suppressFlagged }));
  if (scope?.beforeDate) {
    params.push(scope.beforeDate);
    clauses.push(`COALESCE(${alias}.effective_date, ${alias}.updated_at, ${alias}.created_at) ${scope.beforeDateInclusive ? '<=' : '<'} $${params.length}::text::timestamptz`);
  }
  if (live) clauses.push(
    `${alias}.deleted_at IS NULL`,
    rederiveHiddenSql('pages', alias),
    ...(scope?.includeQuarantined ? [] : [quarantineFilterFragment(alias)]),
    `EXISTS (SELECT 1 FROM sources read_source WHERE read_source.id = ${alias}.source_id AND NOT read_source.archived)`,
  );
  return clauses.length ? clauses.join(' AND ') : 'TRUE';
}

/**
 * Crash-proof SQL expression for a take's effective timestamp: parses valid calendar YYYY-MM-DD, YYYY-MM, or
 * ISO-8601 timestamps stored in `since_date` (TEXT), falling back to `created_at` (or `fallback`, e.g. `NULL`) for
 * null or freeform strings.
 */
export function takeEffectiveTimestampSql(alias: string, fallback = `${alias}.created_at`): string {
  const c = `${alias}.since_date`;
  const yr = '([1-9][0-9]{3}|0[1-9][0-9]{2}|00[1-9][0-9]|000[1-9])';
  const validDay = `(${c} ~ '^${yr}-(0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])$' OR ${c} ~ '^${yr}-(0[469]|11)-(0[1-9]|[12][0-9]|30)$' OR ${c} ~ '^${yr}-02-(0[1-9]|1[0-9]|2[0-8])$' OR (${c} ~ '^${yr}-02-29$' AND substring(${c}, 1, 4)::int % 4 = 0 AND (substring(${c}, 1, 4)::int % 100 <> 0 OR substring(${c}, 1, 4)::int % 400 = 0)))`;
  const validPrefixDay = `(substring(${c}, 1, 10) ~ '^${yr}-(0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])$' OR substring(${c}, 1, 10) ~ '^${yr}-(0[469]|11)-(0[1-9]|[12][0-9]|30)$' OR substring(${c}, 1, 10) ~ '^${yr}-02-(0[1-9]|1[0-9]|2[0-8])$' OR (substring(${c}, 1, 10) ~ '^${yr}-02-29$' AND substring(${c}, 1, 4)::int % 4 = 0 AND (substring(${c}, 1, 4)::int % 100 <> 0 OR substring(${c}, 1, 4)::int % 400 = 0)))`;
  return `(CASE WHEN ${validDay} THEN (${c} || 'T00:00:00Z')::timestamptz WHEN ${c} ~ '^${yr}-(0[1-9]|1[0-2])$' THEN (${c} || '-01T00:00:00Z')::timestamptz WHEN ${validPrefixDay} AND ${c} ~ '^${yr}-[0-9]{2}-[0-9]{2}[Tt ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,9})?)?([Zz]|[+-](0[0-9]|1[0-5])(:?[0-5][0-9])?)?$' THEN ${c}::timestamptz ELSE ${fallback} END)`;
}

/** Point-in-time take activity predicate: preserves takes superseded after the cutoff while excluding explicitly deactivated rows. */
export function takeActiveAtCutoffSql(alias: string, cutoffExpr: string, inclusive = false): string {
  const afterOp = inclusive ? '>' : '>=';
  return `(${alias}.active = TRUE OR (${alias}.superseded_by IS NOT NULL AND EXISTS (SELECT 1 FROM takes sup WHERE sup.page_id = ${alias}.page_id AND sup.row_num = ${alias}.superseded_by AND ${takeEffectiveTimestampSql('sup')} ${afterOp} ${cutoffExpr})))`;
}

/**
 * Cutoff visibility for `links` rows with `origin_page_id IS NULL`.
 * Non-derived / manual edges (`add_link`, custom link_source, or NULL) are unconditionally gated on `created_at`.
 * Legacy originless derived edges (`markdown`, `wikilink-resolved`, `frontmatter`, `mentions`) additionally admit
 * backdated archive imports written within the endpoint import window.
 */
export function originlessLinkVisibleAtCutoffSql(
  linkAlias: string,
  fromAlias: string,
  toAlias: string,
  cutoffExpr: string,
  inclusive = false,
): string {
  const op = inclusive ? '<=' : '<';
  const gtOp = inclusive ? '>' : '>=';
  const derived = `${linkAlias}.link_source IN ('markdown', 'wikilink-resolved', 'frontmatter', 'mentions', 'mcp-remote-mention')`;
  const importWindow = `(GREATEST(${fromAlias}.created_at, ${toAlias}.created_at) ${gtOp} ${cutoffExpr} AND ${linkAlias}.created_at <= GREATEST(${fromAlias}.created_at, ${toAlias}.created_at) + INTERVAL '5 minutes')`;
  return `(${linkAlias}.origin_page_id IS NULL AND (${linkAlias}.created_at ${op} ${cutoffExpr} OR (${derived} AND ${importWindow})))`;
}

/**
 * Cutoff guard for `links` rows with `origin_page_id IS NOT NULL`.
 * Document-derived edges (`markdown`, `wikilink-resolved`, `frontmatter`, `mentions`, `mcp-remote-mention` outside `links_fence`)
 * follow their origin page's effective date; managed `links_fence` and manual/custom edges additionally require `created_at <= / < cutoff`.
 */
export function originBackedLinkCutoffSql(linkAlias: string, cutoffExpr: string, inclusive = false): string {
  const op = inclusive ? '<=' : '<';
  return `((${linkAlias}.origin_field IS DISTINCT FROM 'links_fence' AND ${linkAlias}.link_source IN ('markdown', 'wikilink-resolved', 'frontmatter', 'mentions', 'mcp-remote-mention')) OR ${linkAlias}.created_at ${op} ${cutoffExpr})`;
}

/** Cutoff-aware `timeline_entries` stale probe so post-cutoff timeline writes never flip `stale: true` under `--until`. */
export function timelineStaleAtCutoffSql(
  pageIdExpr: string,
  updatedAtExpr: string,
  cutoffExpr?: string,
  inclusive = false,
): string {
  const cutoffClause = cutoffExpr ? ` AND te.created_at ${inclusive ? '<=' : '<'} ${cutoffExpr}` : '';
  return `CASE WHEN ${updatedAtExpr} < (SELECT MAX(te.created_at) FROM timeline_entries te WHERE te.page_id = ${pageIdExpr}${cutoffClause}) THEN true ELSE false END`;
}

/** Recompute PGLite vector rows' `stale` flag at `beforeDate` without editing `vector-statement.ts`. */
export async function filterVectorStaleAtCutoff(
  query: <T>(sql: string, params?: unknown[]) => Promise<T[]>,
  rows: Record<string, unknown>[],
  opts?: { beforeDate?: string; beforeDateInclusive?: boolean },
): Promise<void> {
  if (!opts?.beforeDate) return;
  const staleRows = rows.filter(r => r.stale === true || r.stale === 't');
  if (staleRows.length === 0) return;
  const pageIds = [...new Set(staleRows.map(r => Number(r.page_id)).filter(id => Number.isFinite(id) && id > 0))];
  if (pageIds.length === 0) return;
  const op = opts.beforeDateInclusive ? '<=' : '<';
  const stillStale = await query<{ page_id: number }>(
    `SELECT p.id AS page_id FROM pages p WHERE p.id = ANY($1::bigint[]) AND p.updated_at < (SELECT MAX(te.created_at) FROM timeline_entries te WHERE te.page_id = p.id AND te.created_at ${op} $2::text::timestamptz)`,
    [pageIds, opts.beforeDate],
  );
  const stillStaleSet = new Set(stillStale.map(r => Number(r.page_id)));
  for (const r of staleRows) {
    if (!stillStaleSet.has(Number(r.page_id))) r.stale = false;
  }
}
