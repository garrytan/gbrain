import type { BrainEngine } from '../engine.ts';
type Raw = Pick<BrainEngine,'executeRaw'>;
export async function readLatestVersionId(tx: Raw, pageId: number): Promise<number | null> {
  const [r] = await tx.executeRaw<{ last: number | string | null }>('SELECT max(id) AS last FROM page_versions WHERE page_id = $1', [pageId]);
  return r?.last == null ? null : Number(r.last);
}

export async function stampVersionChangeReason(tx: Raw, spec: { pageId: number; afterVersionId: number; reason: string }): Promise<number> {
  const stamped = await tx.executeRaw<{ id: number }>(
    'UPDATE page_versions SET change_reason = $2 WHERE page_id = $1 AND id > $3 RETURNING id', [spec.pageId, spec.reason, spec.afterVersionId]);
  return stamped.length;
}
