import type { BrainEngine } from '../engine.ts';
import type { DerivationPendingReason, DerivationStallReason, DerivationSweepState } from '../page-body/segment-derive.ts';
type Raw = Pick<BrainEngine, 'executeRaw'>;
export interface DerivationPurgeState { state: DerivationSweepState; reason: DerivationStallReason | DerivationPendingReason | null }

export async function readDerivationPurgeState(tx: Raw, requestId: string): Promise<DerivationPurgeState | null> {
  const [row] = await tx.executeRaw<{ stalled: boolean; reason: DerivationStallReason | null; pending: DerivationPendingReason | null }>(
    'SELECT stalled_at IS NOT NULL AS stalled, stalled_reason AS reason, pending_reason AS pending FROM page_segment_derivation_purges WHERE request_id=$1::uuid', [requestId]);
  return row ? { state: row.stalled ? 'stalled' : 'pending', reason: row.stalled ? row.reason ?? 'statement_timeout' : row.pending ?? null } : null;
}

export interface DerivationPurgeRecord { requestId: string; sourceId: string; needles: readonly string[]; patterns: readonly string[]; pageIds: readonly number[] }

export async function recordDerivationPurgeRow(tx: Raw, row: DerivationPurgeRecord): Promise<void> {
  await tx.executeRaw(`INSERT INTO page_segment_derivation_purges (request_id, source_id, needles, patterns, page_ids)
    VALUES ($1::uuid, $2, $3::text[], $4::text[], $5::int[]) ON CONFLICT (request_id) DO NOTHING`, [row.requestId, row.sourceId, row.needles, row.patterns, [...row.pageIds]]);
}
