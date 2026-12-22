import { foldSql } from '../page-body/schema.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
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

export async function listDerivationClaimForms(tx: Raw, claims: readonly string[]): Promise<string[]> {
  const list = [...new Set(claims.filter(Boolean))];
  if (!list.length) return [];
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT f COLLATE "C" AS f FROM (SELECT ${trustedSql(foldSql('gbrain_fact_normalize(c)'))} AS f
    FROM unnest(${list}::text[]) c) x WHERE f <> '' ORDER BY f`);
  const rows = await tx.executeRaw<{ f: string }>(text, params);
  return rows.map(row => row.f);
}

export async function relationExists(tx: Raw, table: string): Promise<boolean> {
  const [row] = await tx.executeRaw<{ present: boolean }>('SELECT to_regclass($1) IS NOT NULL AS present', [table]);
  return row?.present === true;
}

/** `only`: the sweep of request `first` and no other. */
export interface DerivationSweepOptions { first?: string; only?: boolean; retry?: string; inline?: boolean }

export interface DerivationSweepLimits { batchRows: number; totalMs: number; statementMs: number; inlineMs: number; finalizeWaitMs: number }

export interface DerivationSweepHooks {
  afterBatch?: () => Promise<void>;
  beforeUnreadDelete?: (tx: BrainEngine) => Promise<void>;
  statement?: (entry: { phase: 'sweep' | 'verify' | 'probe'; scanned: number; normalized: number }) => void;
}

export interface DerivationSweepResult { deleted: number; work: Array<{ pageId: number; scanned: number; normalized: number; deleted: number }> }
