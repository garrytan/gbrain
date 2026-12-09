import type { BrainEngine } from '../engine.ts';
import { chunkManifestJoin, chunkManifestReads, chunkVisibleFilter } from '../search/safe-chunks.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;
type ManifestEngine = Pick<BrainEngine, 'kind' | 'executeRaw'>;

/** A searched chunk and the page on which the search served it. */
export interface SegmentRegionHit { page_id?: number; chunk_id: number }

/** The stored offset of a live segmented chunk occurrence. */
export interface SegmentRegionRow { chunk_id: number; byte_start: number | string }

/**
 * Live occurrence offsets for served segmented chunks, using each chunk's stored page.
 */
export async function readSegmentRegions(engine: ManifestEngine, db: Raw, hits: readonly SegmentRegionHit[]): Promise<SegmentRegionRow[]> {
  if (hits.length === 0) return Promise.resolve([]);
  if (!await chunkManifestReads(engine, db)) return [];
  const { text, params } = renderFragment(sqlFragment`
    SELECT DISTINCT cc.id AS chunk_id, m.byte_start
      FROM content_chunks cc
      JOIN pages p ON p.id = cc.page_id AND p.body_storage = 'segmented'
      ${trustedSql(chunkManifestJoin('p', 'cc', 'm'))}
     WHERE cc.id = ANY(${hits.map(hit => hit.chunk_id)}::bigint[]) AND m.byte_start IS NOT NULL AND ${trustedSql(chunkVisibleFilter('p', 'cc'))}
     ORDER BY cc.id`);
  const rows = await db.executeRaw<SegmentRegionRow>(text, params);
  return rows.map(row => ({ chunk_id: Number(row.chunk_id), byte_start: Number(row.byte_start) }));
}
