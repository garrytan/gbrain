/**
 * GST-4957: Keyless recall page arm with twin collapsing so duplicate copies
 * across an unsynced default source and an actively synced source collapse to
 * the fresher synced representative instead of returning duplicate rows.
 */
import { visibleKeywordFor } from '../search/visible-keyword.ts';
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
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { searchLimitCap } from '../search/eval-pool-depth.ts';
import { filterExcludedRows, sanitizeLiteralWebsearchQuery, type ParsedQueryOperators } from '../search/query-operators.ts';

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

/** The operator set an operator-less call filters with (a no-op). */
const NO_OPERATORS = { hasExclusions: false, excludeTerms: [], excludePhrases: [] } as unknown as ParsedQueryOperators;

export async function recallKeylessKeywordRows(
  ctx: OperationContext,
  queryText: string,
  limit: number,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier },
  stages: DegradedStageEntry[],
  operators?: ParsedQueryOperators,
  visible?: (rows: SearchResult[]) => Promise<SearchResult[]>,
): Promise<SearchResult[]> {
  // GST-5929: when invoked from natural-language `question` (no parsed query operators), compile literal lexical input consistent
  const lexicalQuery = operators ? operators.compiledWebsearchQuery : sanitizeLiteralWebsearchQuery(queryText);
  const cap = searchLimitCap();
  // One bounded candidate read at `bound`. `saturated`: the statement filled its bound, so rows may
  // exist past it (dedup and exclusion filtering can shrink the processed list below the bound).
  const readRaw = async (bound: number): Promise<{ rows: SearchResult[]; saturated: boolean }> => {
    const kwOpts: SearchOpts = {
      limit: bound,
      excludePrivate,
      requireSafeChunks: ctx.remote !== false, ...visibleKeywordFor(ctx),
      // GST-5929: natural-language question fallback (no explicit query operators) relaxes to OR-of-terms when strict AND finds 0 rows
      ...(operators ? {} : { orFallback: true }),
      ...searchScope,
      onKeywordIncomplete: reason => {
        if (!stages.some(s => s.stage === 'keyword_candidates_incomplete' && s.reason === reason)) {
          stages.push({ stage: 'keyword_candidates_incomplete', reason });
        }
      },
    };
    let engineRows: SearchResult[];
    if (!operators) {
      try {
        engineRows = await ctx.engine.searchKeyword(lexicalQuery, kwOpts);
      } catch (err) {
        rethrowCapabilityRefusal(err);
        if (err instanceof OperationError) throw err;
        if (isKeywordSkippedAfterTimeout(err)) {
          stages.push({ stage: 'keyword_arm_failed', reason: 'skipped_after_timeout' });
          return { rows: [], saturated: false };
        }
        if (isKeywordStatementTimeout(err)) {
          stages.push({ stage: 'keyword_arm_failed', reason: 'timeout' });
          return { rows: [], saturated: false };
        }
        throw err;
      }
    } else {
      engineRows = await ctx.engine.searchKeyword(lexicalQuery, kwOpts);
    }
    let rows = filterExcludedRows(dedupResults(engineRows), operators ?? NO_OPERATORS);
    if (rows.length === 0 && operators?.hasExclusions && operators.compiledOrFallbackQuery) {
      rows = filterExcludedRows(
        dedupResults(await ctx.engine.searchKeyword(operators.compiledOrFallbackQuery, { ...kwOpts, orFallback: false })),
        operators,
      ).map(r => ({ ...r, keyword_relaxed: true as const }));
    }
    return { rows, saturated: engineRows.length >= bound };
  };
  // Visibility runs BEFORE the rank cut: a top raw candidate that matches only through a hidden
  // citation must never consume a visible slot, so when the filter drops candidates and the bound
  // was filled, refill through the same candidate read at a wider (still bounded) limit until enough
  // visible rows exist or the candidates are truly exhausted. The fetch never unbounds: this is
  // search/keyword-paging.ts's bounded-read pattern, with the bound capped at searchLimitCap().
  let bound = operators?.hasExclusions ? Math.min(limit * 2, cap) : limit;
  let { rows, saturated } = await readRaw(bound);
  let shown = visible ? await visible(rows) : rows;
  while (visible && shown.length < limit && shown.length < rows.length && saturated && bound < cap) {
    bound = Math.min(bound * 2, cap);
    ({ rows, saturated } = await readRaw(bound));
    shown = await visible(rows);
  }
  if (visible && shown.length < limit && shown.length < rows.length && saturated) {
    // The rank bound still cuts candidates before the visible set is exhausted: say so instead of
    // implying the visible rows below are everything.
    stages.push({ stage: 'keyword_candidates_incomplete', reason: 'candidate_budget' });
  }
  rows = shown;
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
