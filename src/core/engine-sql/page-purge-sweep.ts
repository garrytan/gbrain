import type { BrainEngine } from '../engine.ts';
type Raw = Pick<BrainEngine,'executeRaw'>;
export async function deletePurgedPageTrustProposals(engine: Raw, sourceId: string, pageId: number, factIds: number[], takeIds: number[]): Promise<number> {
  return (await engine.executeRaw(`DELETE FROM trust_proposals WHERE source_id=$1 AND ((target_table='pages' AND target_id=$2) OR (related_table='pages' AND related_id=$2)
      OR (target_table='facts' AND target_id=ANY($3::bigint[])) OR (related_table='facts' AND related_id=ANY($3::bigint[]))
      OR (target_table='takes' AND target_id=ANY($4::bigint[])) OR (related_table='takes' AND related_id=ANY($4::bigint[]))) RETURNING 1`, [sourceId, pageId, factIds, takeIds])).length;
}
