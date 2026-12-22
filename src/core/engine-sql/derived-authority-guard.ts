import type { SqlEngine } from '../persistence/model.ts';
import {
  isDerivedCoverageSchemaCachedMissing,
  isMissingDerivedCoverageSchemaError,
  markDerivedCoverageSchemaMissing,
  probeDerivedCoverageSchemaSql,
} from './derived-coverage.ts';

export const UNCOVERED_DERIVED_AUTHORITY_EXCLUSION_SQL = (r = 'r'): string =>
  `AND NOT EXISTS (SELECT 1 FROM page_extraction_state pes
      JOIN pages p ON p.id=pes.page_id AND p.deleted_at IS NULL
      WHERE pes.authority_request_id=${r}.id AND (pes.outcome IS NULL OR pes.outcome NOT IN ('covered_populated','covered_empty','partial_truncated','skipped_policy')))`;

/**
 * Rolling-upgrade-safe wrapper for non-transactional compaction SELECT queries:
 * runs with the v358 authority exclusion clause at zero extra query cost on
 * migrated DBs, and retries without the clause (caching false for 30s) when
 * talking to a pre-v358 schema.
 */
export async function queryWithDerivedAuthorityGuard<T>(
  engine: SqlEngine,
  run: (authorityExclusionSql: string) => Promise<T>,
  alias = 'r',
): Promise<T> {
  if (isDerivedCoverageSchemaCachedMissing(engine)) {
    return run('');
  }
  try {
    return await run(UNCOVERED_DERIVED_AUTHORITY_EXCLUSION_SQL(alias));
  } catch (err) {
    if (!isMissingDerivedCoverageSchemaError(err)) throw err;
    markDerivedCoverageSchemaMissing(engine);
    return run('');
  }
}

export async function hasUncoveredDerivedAuthoritySql(tx: SqlEngine, requestId: string): Promise<boolean> {
  if (!(await probeDerivedCoverageSchemaSql(tx))) return false;
  const rows = await tx.executeRaw<{ id: number }>(
    `SELECT 1 AS id FROM page_extraction_state pes
      JOIN pages p ON p.id = pes.page_id AND p.deleted_at IS NULL
      WHERE pes.authority_request_id = $1::uuid
        AND (pes.outcome IS NULL OR pes.outcome NOT IN ('covered_populated','covered_empty','partial_truncated','skipped_policy'))
      LIMIT 1`,
    [requestId],
  );
  return rows.length > 0;
}
