/**
 * GST-4957: Keyless recall page arm with twin collapsing so duplicate copies
 * across an unsynced default source and an actively synced source collapse to
 * the fresher synced representative instead of returning duplicate rows.
 */
import type { DegradedStageEntry, SearchOpts, SearchResult } from '../types.ts';
import type { OperationContext } from './contract.ts';
import type { TrustTier } from '../trust/tier.ts';
import { dedupResults } from '../search/dedup.ts';
import { collapseResults } from '../search/collapse.ts';
import { markKeywordHits } from '../search/evidence.ts';
import { stampEvidenceSafe } from './context.ts';
import { stampContentFlags } from '../search/hybrid.ts';
import { loadSearchModeConfig, resolveSearchMode } from '../search/mode.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { searchLimitCap } from '../search/eval-pool-depth.ts';
import { filterExcludedRows, type ParsedQueryOperators } from '../search/query-operators.ts';

function hasCrossSourceDuplicateSlug(rows: SearchResult[]): boolean {
  const seen = new Map<string, string>();
  for (const r of rows) {
    const src = r.source_id ?? 'default';
    const prev = seen.get(r.slug);
    if (prev !== undefined && prev !== src) return true;
    if (prev === undefined) seen.set(r.slug, src);
  }
  return false;
}

export async function recallKeylessKeywordRows(
  ctx: OperationContext,
  queryText: string,
  limit: number,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier },
  stages: DegradedStageEntry[],
  operators?: ParsedQueryOperators,
): Promise<SearchResult[]> {
  // GST-5929: when invoked from natural-language `question` (no parsed query operators), strip prose quotes and leading dashes so websearch_to_tsquery and OR-fallback never treat prose punctuation as search operators.
  const lexicalQuery = operators
    ? operators.compiledWebsearchQuery
    : queryText.replace(/["\u201C\u201D\uFF02]/g, ' ').replace(/(^|\s)[-\uFF0D]+(?=\S)/g, '$1');
  const fetchLimit = operators?.hasExclusions ? Math.min(limit * 2, searchLimitCap()) : limit;
  const kwOpts: SearchOpts = {
    limit: fetchLimit,
    excludePrivate,
    requireSafeChunks: ctx.remote !== false,
    // GST-5929: natural-language question fallback (no explicit query operators) relaxes to OR-of-terms when strict AND finds 0 rows.
    ...(operators ? {} : { orFallback: true }),
    ...searchScope,
    onKeywordIncomplete: reason => {
      stages.push({ stage: 'keyword_candidates_incomplete', reason });
    },
  };
  let rows = filterExcludedRows(dedupResults(await ctx.engine.searchKeyword(lexicalQuery, kwOpts)), operators ?? { hasExclusions: false, excludeTerms: [], excludePhrases: [] } as unknown as ParsedQueryOperators);
  if (rows.length === 0 && operators?.hasExclusions && operators.compiledOrFallbackQuery) {
    rows = filterExcludedRows(
      dedupResults(await ctx.engine.searchKeyword(operators.compiledOrFallbackQuery, { ...kwOpts, orFallback: false })),
      operators,
    ).map(r => ({ ...r, keyword_relaxed: true as const }));
  }
  if (rows.length > limit) rows = rows.slice(0, limit);
  if (rows.length > 1 && hasCrossSourceDuplicateSlug(rows)) {
    let collapseEnabled = true;
    try {
      const modeInput = await loadSearchModeConfig(ctx.engine);
      collapseEnabled = resolveSearchMode({ mode: modeInput.mode, overrides: modeInput.overrides }).collapse;
    } catch (err) { // silent-read-ok: missing search-mode config defaults to collapse=true
      rethrowCapabilityRefusal(err);
    }
    if (collapseEnabled) {
      rows = await collapseResults(ctx.engine, rows, {
        ...searchScope,
        excludePrivate,
        skipRedirectReads: true,
      });
    }
  }
  markKeywordHits(rows);
  stampEvidenceSafe(rows);
  await stampContentFlags(ctx.engine, rows, { ...searchScope, excludePrivate });
  return rows;
}
