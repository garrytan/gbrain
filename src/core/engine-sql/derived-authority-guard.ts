import type { SqlEngine } from '../persistence/model.ts';

export const UNCOVERED_DERIVED_AUTHORITY_EXCLUSION_SQL = (r = 'r'): string =>
  `AND NOT EXISTS (SELECT 1 FROM page_extraction_state pes
      JOIN pages p ON p.id=pes.page_id AND p.deleted_at IS NULL
      WHERE pes.authority_request_id=${r}.id AND (pes.outcome IS NULL OR pes.outcome NOT IN ('covered_populated','covered_empty','partial_truncated','skipped_policy')))`;

export async function hasUncoveredDerivedAuthoritySql(tx: SqlEngine, requestId: string): Promise<boolean> {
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
