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
 * ISO-8601 timestamps stored in `since_date` (TEXT), falling back to `created_at` for null or freeform strings.
 */
export function takeEffectiveTimestampSql(alias: string): string {
  const c = `${alias}.since_date`;
  const yr = '([1-9][0-9]{3}|0[1-9][0-9]{2}|00[1-9][0-9]|000[1-9])';
  const validDay = `(${c} ~ '^${yr}-(0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])$' OR ${c} ~ '^${yr}-(0[469]|11)-(0[1-9]|[12][0-9]|30)$' OR ${c} ~ '^${yr}-02-(0[1-9]|1[0-9]|2[0-8])$' OR (${c} ~ '^${yr}-02-29$' AND substring(${c}, 1, 4)::int % 4 = 0 AND (substring(${c}, 1, 4)::int % 100 <> 0 OR substring(${c}, 1, 4)::int % 400 = 0)))`;
  const validPrefixDay = `(substring(${c}, 1, 10) ~ '^${yr}-(0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])$' OR substring(${c}, 1, 10) ~ '^${yr}-(0[469]|11)-(0[1-9]|[12][0-9]|30)$' OR substring(${c}, 1, 10) ~ '^${yr}-02-(0[1-9]|1[0-9]|2[0-8])$' OR (substring(${c}, 1, 10) ~ '^${yr}-02-29$' AND substring(${c}, 1, 4)::int % 4 = 0 AND (substring(${c}, 1, 4)::int % 100 <> 0 OR substring(${c}, 1, 4)::int % 400 = 0)))`;
  return `(CASE WHEN ${validDay} THEN (${c} || 'T00:00:00Z')::timestamptz WHEN ${c} ~ '^${yr}-(0[1-9]|1[0-2])$' THEN (${c} || '-01T00:00:00Z')::timestamptz WHEN ${validPrefixDay} AND ${c} ~ '^${yr}-[0-9]{2}-[0-9]{2}[Tt ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,9})?)?([Zz]|[+-](0[0-9]|1[0-5])(:?[0-5][0-9])?)?$' THEN ${c}::timestamptz ELSE ${alias}.created_at END)`;
}

/** Point-in-time take activity predicate: preserves takes superseded after the cutoff while excluding explicitly deactivated rows. */
export function takeActiveAtCutoffSql(alias: string, cutoffExpr: string, inclusive = false): string {
  const afterOp = inclusive ? '>' : '>=';
  return `(${alias}.active = TRUE OR (${alias}.superseded_by IS NOT NULL AND EXISTS (SELECT 1 FROM takes sup WHERE sup.page_id = ${alias}.page_id AND sup.row_num = ${alias}.superseded_by AND ${takeEffectiveTimestampSql('sup')} ${afterOp} ${cutoffExpr})))`;
}
