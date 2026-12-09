import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** A searched chunk and the page on which the search served it. */
export interface SegmentRegionHit { page_id: number; chunk_id: number }

/** The stored offset of a live segmented chunk occurrence. */
export interface SegmentRegionRow { chunk_id: number; byte_start: number | string }

/**
 * Live occurrence offsets for served segmented chunks. The page id is bound
 * with every chunk id so a stale or foreign hit cannot borrow an offset.
 */
export async function readSegmentRegions(tx: Raw, hits: readonly SegmentRegionHit[]): Promise<SegmentRegionRow[]> {
  if (hits.length === 0) return Promise.resolve([]);
  const rows = await tx.executeRaw<SegmentRegionRow>(`WITH hits AS (
      SELECT * FROM unnest($1::bigint[], $2::bigint[]) AS h(page_id, chunk_id)
    )
    SELECT DISTINCT cc.id AS chunk_id, m.byte_start
      FROM hits h
      JOIN pages p ON p.id = h.page_id AND p.body_storage = 'segmented'
      JOIN content_chunks cc ON cc.id = h.chunk_id AND cc.page_id = h.page_id
      JOIN page_body_manifest m ON m.page_id = cc.page_id AND m.occurrence_id = cc.occurrence_id
        AND m.staging_id IS NULL AND m.gen_from <= p.body_generation AND (m.gen_to IS NULL OR m.gen_to > p.body_generation)
     WHERE (p.text_projection_revision = p.knowledge_revision
       OR p.text_projection_revision = '00000000-0000-0000-0000-000000000153'::uuid) IS TRUE
       AND cc.body_generation <= p.body_generation
       AND m.byte_start IS NOT NULL
     ORDER BY cc.id`, [hits.map(hit => hit.page_id), hits.map(hit => hit.chunk_id)]);
  return rows.map(row => ({ chunk_id: Number(row.chunk_id), byte_start: Number(row.byte_start) }));
}
