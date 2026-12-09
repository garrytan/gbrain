/** The owner's doctor receipt read, with the same presence probe, source filter and six fields as master. */
import type { BrainEngine } from '../engine.ts';

export interface PendingPeoplePromotionReceiptRow {
  id: string;
  source_id: string;
  candidate_id: string;
  digest: string;
  step: string;
  updated_at: string;
}

/** null: absent relation; []: present but no visible pending match. Errors are never converted to absence. */
export async function listPendingPeoplePromotionReceipts(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceIds: readonly string[] | null,
): Promise<PendingPeoplePromotionReceiptRow[] | null> {
  const [present] = await engine.executeRaw<{ t: boolean }>("SELECT to_regclass('people_promotion_receipts') IS NOT NULL AS t");
  if (!present?.t) return null;
  return engine.executeRaw<PendingPeoplePromotionReceiptRow>(
    `SELECT id, source_id, candidate_id, digest, step, updated_at::text AS updated_at FROM people_promotion_receipts
        WHERE state = 'pending' AND ($1::text[] IS NULL OR source_id = ANY($1::text[])) ORDER BY updated_at LIMIT 50`, [sourceIds]);
}
