import type { BrainEngine } from '../engine.ts';
import { chunkManifestJoin, chunkManifestReads, chunkVisibleFilter } from '../search/safe-chunks.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;
type ManifestEngine = Pick<BrainEngine, 'kind' | 'executeRaw'>;

/** A searched chunk and the page on which the search served it. */
export interface SegmentRegionHit { page_id: number; chunk_id: number }

/** The stored offset of a live segmented chunk occurrence. */
export interface SegmentRegionRow { chunk_id: number; byte_start: number | string }

/**
 * Live occurrence offsets for served segmented chunks. The page id is bound
 * with every chunk id so a stale or foreign hit cannot borrow an offset.
 */
export async function readSegmentRegions(engine: ManifestEngine, db: Raw, hits: readonly SegmentRegionHit[]): Promise<SegmentRegionRow[]> {
  if (hits.length === 0) return Promise.resolve([]);
  if (!await chunkManifestReads(engine, db)) return [];
  const { text, params } = renderFragment(sqlFragment`WITH hits AS (
      SELECT * FROM unnest(${hits.map(hit => hit.page_id)}::bigint[], ${hits.map(hit => hit.chunk_id)}::bigint[]) AS h(page_id, chunk_id)
    )
    SELECT DISTINCT cc.id AS chunk_id, m.byte_start
      FROM hits h
      JOIN pages p ON p.id = h.page_id AND p.body_storage = 'segmented'
      JOIN content_chunks cc ON cc.id = h.chunk_id AND cc.page_id = h.page_id
      ${trustedSql(chunkManifestJoin('p', 'cc', 'm'))}
     WHERE m.byte_start IS NOT NULL AND ${trustedSql(chunkVisibleFilter('p', 'cc'))}
     ORDER BY cc.id`);
  const rows = await db.executeRaw<SegmentRegionRow>(text, params);
  return rows.map(row => ({ chunk_id: Number(row.chunk_id), byte_start: Number(row.byte_start) }));
}
