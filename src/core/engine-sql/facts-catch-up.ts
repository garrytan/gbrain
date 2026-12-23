/** gbrain#13603: the pages `gbrain facts catch-up` can still make facts from (facts/catch-up.ts). */
import type { BrainEngine } from '../engine.ts';
import type { DerivedPipeline } from './derived-coverage-state.ts';
import type { DerivedCoverageWritePolicy } from './derived-coverage-state.ts';

export interface CatchUpRow {
  page_id: number;
  slug: string;
  /** Why the facts are missing, from the page's record; null for a page without a record, found by its change date. */
  reason: string | null;
  write_policy: DerivedCoverageWritePolicy | null;
  connector_page: boolean;
}

/**
 * Pages after `afterId` with a recorded skip for one of `reasons`, and with
 * `since` also pages changed since then that have no record and no fact of
 * their own extraction. Pages of a guest source never appear.
 */
export async function listCatchUpPagesSql(engine: BrainEngine, params: {
  sourceId: string; pipeline: DerivedPipeline; reasons: readonly string[]; since: Date | null; types: readonly string[] | null; afterId: number; limit: number;
}): Promise<CatchUpRow[]> {
  return engine.executeRaw<CatchUpRow>(
    `SELECT p.id AS page_id, p.slug, s.last_error_code AS reason, s.write_policy, COALESCE(starts_with(p.content_author, 'connector:'), false) AS connector_page
       FROM pages p
       JOIN sources src ON src.id = p.source_id
       LEFT JOIN page_extraction_state s ON s.page_id = p.id AND s.pipeline = $2::text
      WHERE p.source_id = $1::text AND p.deleted_at IS NULL AND p.id > $6::integer
        AND ($5::text[] IS NULL OR p.type = ANY($5::text[]))
        AND NOT COALESCE(src.archived, false)
        AND NOT EXISTS (SELECT 1 FROM guest_marks gm WHERE gm.page_id = p.id)
        AND ((s.outcome = 'skipped_policy' AND s.last_error_code = ANY($3::text[]))
          OR ($4::timestamptz IS NOT NULL AND s.page_id IS NULL AND p.updated_at >= $4::timestamptz
            AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id
              AND f.source_session = ANY(ARRAY['put_page:' || p.slug, 'sync:' || p.slug, 'connector:' || p.source_id || ':' || p.slug]))))
      ORDER BY p.id
      LIMIT $7::integer`,
    [params.sourceId, params.pipeline, [...params.reasons], params.since?.toISOString() ?? null, params.types ? [...params.types] : null, params.afterId, params.limit]);
}
