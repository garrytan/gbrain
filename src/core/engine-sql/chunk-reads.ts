
import { SAFE_FENCE_CHUNKER_VERSION, chunkDocumentOrder, chunkGenerationFilter, chunkManifestJoin, requiresSafeChunks, safeChunksFilter, servedTextProjectionFilter } from '../search/safe-chunks.ts';
import { RETIRED_ATOMS_EXCLUDE_PREFIX } from '../search/source-boost.ts';
import type { PageReadScope } from '../types.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { readFilter, rows } from './search-reads.ts';

/** The search filters `hasUnsealedPages` reads beside the page read scope. */
export type UnsealedPageScope = PageReadScope & { types?: string[]; excludeSlugPrefixes?: string[] };

/**
 * Whether a live page in scope is below the safe-chunk fence (search's remote safe-index notice): the same page
 * filters the search applied (`pageReadFilter`, the type list, the hard-excluded slug prefixes). The predicate is the
 * plain range `chunker_version < N`, not the COALESCE form of the read legs, so it matches the partial
 * `pages_safe_chunk_pending_idx`. `sourceIds: []` names no source and matches nothing.
 */
export async function hasUnsealedPages(exec: LegacyUnscopedRead, scope: UnsealedPageScope): Promise<boolean> {
  if (scope.sourceIds?.length === 0 || !Number.isFinite(SAFE_FENCE_CHUNKER_VERSION)) return false;
  const { types, excludeSlugPrefixes = [], ...policy } = scope;
  const typed = types ? sqlFragment` AND p.type = ANY(${types}::text[])` : sqlFragment``;
  const kept = excludeSlugPrefixes.reduce<SqlFragment>((acc, prefix) => (
    prefix === RETIRED_ATOMS_EXCLUDE_PREFIX
      ? sqlFragment`${acc} AND NOT (starts_with(p.slug, 'atoms/') AND strpos(p.slug, '/_') > 0)`
      : sqlFragment`${acc} AND LEFT(p.slug, LENGTH(${prefix}::text)) <> ${prefix}`
  ), sqlFragment``);
  return (await rows<{ one: number }>(exec,
    sqlFragment`SELECT 1 AS one FROM pages p
       WHERE ${readFilter('p', policy, true)}${typed}${kept}
         AND p.chunker_version < ${trustedSql(`${SAFE_FENCE_CHUNKER_VERSION}`)} LIMIT 1`,
  )).length > 0;
}

/** One frozen hit: a page by source and slug, a chunk id (0 for its first chunk), and its input position. */
export interface FrozenHitKey { source_id: string; slug: string; chunk_id: number; ord: number }
export interface FrozenHitRow {
  ord: number; page_id: number; slug: string; source_id: string; title: string | null; type: string;
  effective_date: Date | string | null; effective_date_source: string | null;
  chunk_id: number | null; chunk_index: number | null; chunk_text: string | null; chunk_source: string | null;
}

/** The visible, served row for each frozen evidence hit; callers restore input order from `ord`. */
export async function resolveFrozenHits(exec: LegacyUnscopedRead, hits: FrozenHitKey[], scope: PageReadScope, manifest: boolean): Promise<FrozenHitRow[]> {
  if (hits.length === 0) return [];
  const safe = requiresSafeChunks(scope) ? sqlFragment`AND ${trustedSql(safeChunksFilter('p'))}` : sqlFragment``;
  return rows<FrozenHitRow>(exec,
    sqlFragment`SELECT h.ord, p.id AS page_id, p.slug, p.source_id, p.title, p.type,
            p.effective_date, p.effective_date_source,
            cc.id AS chunk_id, cc.chunk_index, cc.chunk_text, cc.chunk_source
       FROM unnest(${hits.map(h => h.source_id)}::text[], ${hits.map(h => h.slug)}::text[], ${hits.map(h => h.chunk_id)}::int[], ${hits.map(h => h.ord)}::int[]) AS h(source_id, slug, chunk_id, ord)
       JOIN pages p ON p.source_id = h.source_id AND p.slug = h.slug
       LEFT JOIN LATERAL (
            SELECT cc.id, cc.chunk_index, cc.chunk_text, cc.chunk_source
              FROM content_chunks cc
              ${trustedSql(chunkManifestJoin('p', 'cc', 'm', manifest))}
             WHERE cc.page_id = p.id AND ${trustedSql(chunkGenerationFilter('p', 'cc', manifest))}
               AND ((h.chunk_id > 0 AND cc.id = h.chunk_id) OR (h.chunk_id <= 0 AND cc.modality = 'text'))
             ORDER BY ${trustedSql(chunkDocumentOrder('cc', 'm'))}, cc.id
             LIMIT 1
       ) cc ON TRUE
      WHERE ${readFilter('p', scope, true)} AND ${trustedSql(servedTextProjectionFilter('p'))} ${safe}`,
  );
}
