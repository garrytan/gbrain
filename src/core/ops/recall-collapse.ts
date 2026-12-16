/**
 * GST-4957: Keyless recall page arm with twin collapsing so duplicate copies
 * across an unsynced default source and an actively synced source collapse to
 * the fresher synced representative instead of returning duplicate rows.
 */
import type { DegradedStageEntry, SearchOpts, SearchResult } from '../types.ts';
import { OperationError, type OperationContext } from './contract.ts';
import type { TrustTier } from '../trust/tier.ts';
import { dedupResults } from '../search/dedup.ts';
import { collapseResults } from '../search/collapse.ts';
import { markKeywordHits } from '../search/evidence.ts';
import { stampEvidenceSafe } from './context.ts';
import { stampContentFlags } from '../search/hybrid.ts';
import { isKeywordSkippedAfterTimeout } from '../postgres-engine/keyword-timeout-cache.ts';
import { loadSearchModeConfig, resolveSearchMode } from '../search/mode.ts';
import { hasCJK } from '../cjk.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isKeywordStatementTimeout, keywordOnlyBounds } from '../search/keyword-paging.ts';
import { searchLimitCap } from '../search/eval-pool-depth.ts';
import { filterExcludedRows, sanitizeLiteralWebsearchQuery, type ParsedQueryOperators } from '../search/query-operators.ts';
import { trackSearchArm } from '../search/outcome-telemetry.ts';
import { isDatetimeInputError } from '../utils.ts';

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
  // GST-5929: when invoked from natural-language `question` (no parsed query operators), compile literal lexical input consistently with hybrid LITERAL_QUERY_OPERATORS.
  const lexicalQuery = operators ? operators.compiledWebsearchQuery : sanitizeLiteralWebsearchQuery(queryText);
  const fetchLimit = operators?.hasExclusions ? Math.min(limit * 2, searchLimitCap()) : limit;
  const pushStageOnce = (entry: DegradedStageEntry) => {
    if (!stages.some(s => s.stage === entry.stage)) stages.push(entry);
  };
  const bounds = await keywordOnlyBounds(ctx.engine, lexicalQuery, pushStageOnce);
  const kwOpts: SearchOpts = {
    limit: fetchLimit,
    excludePrivate,
    requireSafeChunks: ctx.remote !== false,
    keywordTimeoutCache: true,
    // GST-5929: natural-language question fallback (no explicit query operators) relaxes to OR-of-terms when strict AND finds 0 rows.
    ...(operators ? {} : { orFallback: true }),
    ...searchScope,
    ...bounds,
  };
  const runKeyword = async (query: string, opts: SearchOpts): Promise<{ rows: SearchResult[]; timedOut: boolean }> => {
    try {
      return { rows: await trackSearchArm('keyword', () => ctx.engine.searchKeyword(query, opts)), timedOut: false };
    } catch (err) {
      rethrowCapabilityRefusal(err);
      if (err instanceof OperationError || isDatetimeInputError(err)) throw err;
      if (isKeywordSkippedAfterTimeout(err)) {
        pushStageOnce({ stage: 'keyword_arm_failed', reason: 'skipped_after_timeout' });
        return { rows: [], timedOut: true };
      }
      if (isKeywordStatementTimeout(err)) {
        pushStageOnce({ stage: hasCJK(query) ? 'keyword_candidates_incomplete' : 'keyword_arm_failed', reason: 'timeout' });
        return { rows: [], timedOut: true };
      }
      throw err;
    }
  };
  const primary = await runKeyword(lexicalQuery, kwOpts);
  if (primary.timedOut) return [];
  let rows = filterExcludedRows(dedupResults(primary.rows), operators ?? { hasExclusions: false, excludeTerms: [], excludePhrases: [] } as unknown as ParsedQueryOperators);
  if (rows.length === 0 && operators?.hasExclusions && operators.compiledOrFallbackQuery) {
    const fallback = await runKeyword(operators.compiledOrFallbackQuery, { ...kwOpts, orFallback: false });
    if (fallback.timedOut) return [];
    rows = filterExcludedRows(dedupResults(fallback.rows), operators).map(r => ({ ...r, keyword_relaxed: true as const }));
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


