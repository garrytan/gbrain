/**
 * GST-4957: Keyless recall page arm with twin collapsing so duplicate copies
 * across an unsynced default source and an actively synced source collapse to
 * the fresher synced representative instead of returning duplicate rows.
 */
import type { DegradedStageEntry, SearchResult } from '../types.ts';
import type { OperationContext } from './contract.ts';
import type { TrustTier } from '../trust/tier.ts';
import { dedupResults } from '../search/dedup.ts';
import { collapseResults } from '../search/collapse.ts';
import { markKeywordHits } from '../search/evidence.ts';
import { stampEvidenceSafe } from './context.ts';
import { stampContentFlags } from '../search/hybrid.ts';
import { loadSearchModeConfig, resolveSearchMode } from '../search/mode.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

export async function recallKeylessKeywordRows(
  ctx: OperationContext,
  queryText: string,
  limit: number,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier },
  stages: DegradedStageEntry[],
): Promise<SearchResult[]> {
  let collapseEnabled = true;
  try {
    const modeInput = await loadSearchModeConfig(ctx.engine);
    collapseEnabled = resolveSearchMode({ mode: modeInput.mode, overrides: modeInput.overrides }).collapse;
  } catch (err) { // silent-read-ok: missing search-mode config defaults to collapse=true
    rethrowCapabilityRefusal(err);
  }
  const fetchLimit = collapseEnabled ? Math.min(Math.max(limit * 3, limit + 10), 100) : limit;
  let rows = dedupResults(
    await ctx.engine.searchKeyword(queryText, {
      limit: fetchLimit,
      excludePrivate,
      requireSafeChunks: ctx.remote !== false,
      ...searchScope,
      onKeywordIncomplete: reason => {
        stages.push({ stage: 'keyword_candidates_incomplete', reason });
      },
    }),
  );
  if (collapseEnabled && rows.length > 1) {
    rows = await collapseResults(ctx.engine, rows, {
      ...searchScope,
      excludePrivate,
      skipRedirectReads: true,
    });
  }
  if (rows.length > limit) rows = rows.slice(0, limit);
  markKeywordHits(rows);
  stampEvidenceSafe(rows);
  await stampContentFlags(ctx.engine, rows, { ...searchScope, excludePrivate });
  return rows;
}
