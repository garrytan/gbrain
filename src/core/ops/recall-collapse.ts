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
import { applyTopBucketDiversity } from '../search/rank-priors.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { searchLimitCap } from '../search/eval-pool-depth.ts';
import { filterExcludedRows, sanitizeLiteralWebsearchQuery, type ParsedQueryOperators } from '../search/query-operators.ts';

const KEYLESS_RECALL_DIVERSITY_PREFIX = 25;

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
  const diversityPrefix = Math.min(Math.max(limit, KEYLESS_RECALL_DIVERSITY_PREFIX), searchLimitCap());
  const fetchLimit = operators?.hasExclusions ? Math.min(diversityPrefix * 2, searchLimitCap()) : diversityPrefix;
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
  let rawRows: SearchResult[];
  if (!operators) {
    try {
      rawRows = await ctx.engine.searchKeyword(lexicalQuery, kwOpts);
    } catch (err) {
      rethrowCapabilityRefusal(err);
      if (err instanceof OperationError) throw err;
      if (isKeywordSkippedAfterTimeout(err)) {
        stages.push({ stage: 'keyword_arm_failed', reason: 'skipped_after_timeout' });
        return [];
      }
      if (isKeywordStatementTimeout(err)) {
        stages.push({ stage: 'keyword_arm_failed', reason: 'timeout' });
        return [];
      }
      throw err;
    }
  } else {
    rawRows = await ctx.engine.searchKeyword(lexicalQuery, kwOpts);
  }
  let rows = filterExcludedRows(dedupResults(rawRows), operators ?? { hasExclusions: false, excludeTerms: [], excludePhrases: [] } as unknown as ParsedQueryOperators);
  if (rows.length === 0 && operators?.hasExclusions && operators.compiledOrFallbackQuery) {
    rows = filterExcludedRows(
      dedupResults(await ctx.engine.searchKeyword(operators.compiledOrFallbackQuery, { ...kwOpts, orFallback: false })),
      operators,
    ).map(r => ({ ...r, keyword_relaxed: true as const }));
  }
  if (rows.length > 1) {
    let collapseEnabled = true;
    let rankPriorsEnabled = true;
    try {
      const modeInput = await loadSearchModeConfig(ctx.engine);
      const resolved = resolveSearchMode({ mode: modeInput.mode, overrides: modeInput.overrides });
      collapseEnabled = resolved.collapse;
      rankPriorsEnabled = resolved.rank_priors;
    } catch (err) { // silent-read-ok: missing search-mode config defaults to collapse=true, rank_priors=true
      rethrowCapabilityRefusal(err);
    }
    if (collapseEnabled && hasCrossSourceDuplicateSlug(rows)) {
      rows = await collapseResults(ctx.engine, rows, {
        ...searchScope,
        excludePrivate,
        skipRedirectReads: true,
      });
    }
    markKeywordHits(rows);
    if (rankPriorsEnabled) {
      const prefix = rows.slice(0, diversityPrefix);
      const diversified = applyTopBucketDiversity(prefix);
      rows = diversified === prefix ? rows : [...diversified, ...rows.slice(diversityPrefix)];
    }
  } else {
    markKeywordHits(rows);
  }
  if (rows.length > limit) rows = rows.slice(0, limit);
  stampEvidenceSafe(rows);
  await stampContentFlags(ctx.engine, rows, { ...searchScope, excludePrivate });
  return rows;
}

/**
 * Match genuine PostgreSQL keyword statement_timeout diagnostics only; never
 * swallow user-initiated query cancellations (`57014: canceling statement due
 * to user request`) or caller `AbortError`.
 */
function isKeywordStatementTimeout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const msg = err instanceof Error ? err.message : String((err as { message?: unknown }).message ?? '');
  return /statement_timeout|canceling statement due to statement timeout/i.test(msg);
}
