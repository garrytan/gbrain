import type { LegacyUnscopedRead } from './brands.ts';

/** The live link endpoints captured during preparation; foreign endpoints have no update-time fence. */
export interface LinkEndpointPage { slug: string; source_id: string; type: string; knowledge_revision: string; updated_at_iso: string | null }

/**
 * Link endpoints by slug: every live page in the origin source, plus other
 * sources' pages for the slugs the origin lacks or a link names elsewhere ($3).
 * The origin read and each source's residual read use (source_id, slug).
 */
export const LINK_ENDPOINTS_SQL = `WITH own AS (
    SELECT slug, source_id, type, knowledge_revision,
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_iso
    FROM pages WHERE source_id=$1 AND slug=ANY($2::text[]) AND deleted_at IS NULL),
  elsewhere AS (SELECT array_agg(k) AS refs FROM unnest($2::text[]) k WHERE k=ANY($3::text[]) OR NOT EXISTS (SELECT 1 FROM own WHERE own.slug=k))
  SELECT slug, source_id, type, knowledge_revision, updated_at_iso FROM own
  UNION ALL
  SELECT p.slug, p.source_id, p.type, p.knowledge_revision, NULL::text AS updated_at_iso FROM elsewhere e, sources s, LATERAL (SELECT slug, source_id, type, knowledge_revision
    FROM pages WHERE source_id=s.id AND slug=ANY(e.refs) AND deleted_at IS NULL OFFSET 0) p
  WHERE s.id<>$1`;


/** Preserve the exact preparation query and its parameter order, without filtering or sorting its rows. */
export function listLinkEndpointPages(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], crossSourceSlugs: readonly string[]): Promise<LinkEndpointPage[]> {
  return exec.executeRaw<LinkEndpointPage>(LINK_ENDPOINTS_SQL, [sourceId, [...slugs], [...crossSourceSlugs]]);
}
