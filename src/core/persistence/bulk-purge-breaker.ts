/**
 * >50% store-deletion circuit breaker for automated and operator bulk purge /
 * prune commands (Wave B1 / K1).
 *
 * Refuses any bulk deletion that would remove strictly more than 50% of a
 * non-trivial store (`totalCount >= BULK_PURGE_MIN_STORE_SIZE`) unless the
 * caller explicitly passes `--allow-bulk-purge` (`allowBulkPurge: true`).
 */
import { opError } from '../ops/contract.ts';

export const BULK_PURGE_MAX_RATIO = 0.5;
export const BULK_PURGE_MIN_STORE_SIZE = 10;
export const BULK_PURGE_OVERRIDE_FLAG = '--allow-bulk-purge';

export interface BulkPurgeBreakerOpts {
  allowBulkPurge?: boolean;
  maxRatio?: number;
  minStoreSize?: number;
}

export interface BulkPurgeEvaluation {
  tripped: boolean;
  overridden: boolean;
  deleteCount: number;
  totalCount: number;
  ratio: number;
  maxRatio: number;
  minStoreSize: number;
}

export function evaluateBulkPurgeBreaker(
  deleteCount: number,
  totalCount: number,
  opts: BulkPurgeBreakerOpts = {},
): BulkPurgeEvaluation {
  const maxRatio = opts.maxRatio ?? BULK_PURGE_MAX_RATIO;
  const minStoreSize = opts.minStoreSize ?? BULK_PURGE_MIN_STORE_SIZE;
  const ratio = totalCount > 0 ? deleteCount / totalCount : 0;
  const exceeds = totalCount >= minStoreSize && deleteCount > 0 && ratio > maxRatio;
  const allow = opts.allowBulkPurge === true;
  return {
    tripped: exceeds && !allow,
    overridden: exceeds && allow,
    deleteCount,
    totalCount,
    ratio,
    maxRatio,
    minStoreSize,
  };
}

export interface AssertBulkPurgeSafeParams extends BulkPurgeBreakerOpts {
  storeName: string;
  deleteCount: number;
  totalCount: number;
  command: string;
}

export function assertBulkPurgeSafe(params: AssertBulkPurgeSafeParams): BulkPurgeEvaluation {
  const ev = evaluateBulkPurgeBreaker(params.deleteCount, params.totalCount, params);
  if (ev.tripped) {
    const pct = (ev.ratio * 100).toFixed(1);
    const limitPct = Math.round(ev.maxRatio * 100);
    throw opError(
      'bulk_purge_aborted',
      `Refused to delete ${params.deleteCount} of ${params.totalCount} ${params.storeName} (${pct}% exceeds the ${limitPct}% bulk-purge safety limit); nothing was deleted.`,
      `Preview the deletion set with --dry-run first; if deleting over ${limitPct}% of ${params.storeName} is intended, re-run ${params.command} with ${BULK_PURGE_OVERRIDE_FLAG}.`,
      {
        detail: `${params.storeName}: ${params.deleteCount}/${params.totalCount} (${pct}% > ${limitPct}%, override: ${BULK_PURGE_OVERRIDE_FLAG})`,
      },
    );
  }
  return ev;
}
