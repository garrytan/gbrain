/**
 * GST-4957: Keyless recall page arm with twin collapsing so duplicate copies
 * across an unsynced default source and an actively synced source collapse to
 * the fresher synced representative instead of returning duplicate rows.
 * GST-7051: Supersession downrank and canonical superseder promotion for recall.
 */
import type { DegradedStageEntry, Page, PageReadPolicy, SearchOpts, SearchResult } from '../types.ts';
import { OperationError, type OperationContext } from './contract.ts';
import type { TrustTier } from '../trust/tier.ts';
import { dedupResults } from '../search/dedup.ts';
import { collapseResults } from '../search/collapse.ts';
import { markKeywordHits } from '../search/evidence.ts';
import { stampEvidenceSafe } from './context.ts';
import { applySupersedeDownrank, stampContentFlags, SUPERSEDE_PENALTY } from '../search/hybrid.ts';
import { isTimeoutError } from '../search/hybrid/degraded.ts';
import { isKeywordSkippedAfterTimeout } from '../postgres-engine/keyword-timeout-cache.ts';
import { loadSearchModeConfig, resolveSearchMode } from '../search/mode.ts';
import { hasCJK } from '../cjk.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isKeywordStatementTimeout, keywordOnlyBounds } from '../search/keyword-paging.ts';
import { searchLimitCap } from '../search/eval-pool-depth.ts';
import { filterExcludedRows, sanitizeLiteralWebsearchQuery, type ParsedQueryOperators } from '../search/query-operators.ts';
import { QUARANTINE_KEY } from '../quarantine.ts';
import { isDatetimeInputError } from '../utils.ts';

const MAX_SUPERSEDE_HOPS = 5;
const MAX_PROMOTE_LOOKUPS = 10;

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

function pushStageOnce(stages: DegradedStageEntry[], entry: DegradedStageEntry): void {
  if (!stages.some(s => s.stage === entry.stage)) stages.push(entry);
}

function sourceAllowed(
  sourceId: string,
  scope: { sourceId?: string; sourceIds?: string[] },
): boolean {
  if (scope.sourceIds && scope.sourceIds.length > 0) return scope.sourceIds.includes(sourceId);
  if (scope.sourceId) return scope.sourceId === sourceId;
  return true;
}

function stripSuperseded(r: SearchResult): void {
  const penalty = r.supersede_penalty && r.supersede_penalty > 0 ? r.supersede_penalty : SUPERSEDE_PENALTY;
  r.score = r.score / penalty;
  delete r.superseded;
  delete r.superseded_by;
  delete r.supersede_penalty;
}

export async function promoteRecallSuperseders(
  ctx: OperationContext,
  rows: SearchResult[],
  limit: number,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier },
  stages: DegradedStageEntry[],
  operators?: ParsedQueryOperators,
  takesHoldersAllowList?: string[],
): Promise<SearchResult[]> {
  if (rows.length === 0 || !rows.some(r => r.superseded && r.superseded_by)) return rows;

  const readPolicy: PageReadPolicy = {
    ...searchScope,
    excludePrivate,
    requireSafeChunks: ctx.remote !== false,
    ...(takesHoldersAllowList !== undefined ? { takesHoldersAllowList } : {}),
  };

  const resolvedCanon = new Map<number, Page>();
  const anchorScores = new Map<number, number>();
  const existingById = new Map<number, SearchResult>();
  for (const r of rows) existingById.set(r.page_id, r);

  let lookups = 0;
  try {
    for (const r of rows) {
      if (!r.superseded || !r.superseded_by) continue;
      if (r.superseded_by === r.slug) {
        stripSuperseded(r);
        continue;
      }
      if (lookups >= MAX_PROMOTE_LOOKUPS) break;
      const rowSource = r.source_id ?? searchScope.sourceId ?? 'default';
      if (!sourceAllowed(rowSource, searchScope)) continue;
      lookups++;

      const visitedIds = new Set<number>([r.page_id]);
      const visitedSlugs = new Set<string>([r.slug]);
      let targetSlug: string | undefined = r.superseded_by;
      let canonical: Page | null = null;
      let hopZeroUnreadable = false;

      for (let hop = 0; hop < MAX_SUPERSEDE_HOPS && targetSlug; hop++) {
        if (visitedSlugs.has(targetSlug)) {
          canonical = null;
          break;
        }
        visitedSlugs.add(targetSlug);
        const page = await ctx.engine.getPage(targetSlug, {
          sourceId: rowSource,
          excludePrivate,
          requireSafeChunks: ctx.remote !== false,
          requireLiveSource: true,
          minTrust: searchScope.minTrust,
        } as Parameters<typeof ctx.engine.getPage>[1]);
        if (!page || Object.hasOwn(page.frontmatter ?? {}, QUARANTINE_KEY)) {
          if (hop === 0) hopZeroUnreadable = true;
          break;
        }
        if (visitedIds.has(page.id)) {
          canonical = null;
          break;
        }
        visitedIds.add(page.id);
        canonical = page;

        const nextMap = await ctx.engine.supersedingPageSlugs([page.id], readPolicy);
        const nextSlug = nextMap.get(page.id);
        if (!nextSlug || nextSlug === page.slug) break;
        if (visitedSlugs.has(nextSlug)) {
          canonical = null;
          break;
        }
        targetSlug = nextSlug;
      }

      if (hopZeroUnreadable) {
        stripSuperseded(r);
        continue;
      }
      if (canonical) {
        r.superseded_by = canonical.slug;
        resolvedCanon.set(r.page_id, canonical);
        const rawScore = r.supersede_penalty && r.supersede_penalty > 0
          ? r.score / r.supersede_penalty
          : r.score / SUPERSEDE_PENALTY;
        const prevAnchor = anchorScores.get(canonical.id) ?? 0;
        anchorScores.set(canonical.id, Math.max(prevAnchor, rawScore, r.score + 1e-6));
      }
    }
  } catch (err) {
    rethrowCapabilityRefusal(err);
    pushStageOnce(stages, { stage: 'supersede_check_failed', reason: isTimeoutError(err) ? 'timeout' : 'provider_error' });
    return rows;
  }

  if (resolvedCanon.size === 0) return rows;

  const missingPages: Page[] = [];
  const seenMissing = new Set<number>();
  for (const page of resolvedCanon.values()) {
    if (!existingById.has(page.id) && !seenMissing.has(page.id)) {
      seenMissing.add(page.id);
      missingPages.push(page);
    }
  }

  const promotedById = new Map<number, SearchResult>();
  if (missingPages.length > 0) {
    try {
      const chunkPages = await ctx.engine.getChunkWindows(
        missingPages.map((p, i) => ({ page_id: p.id, from_index: 0, to_index: 2, priority: i })),
        {
          ...searchScope,
          excludePrivate,
          requireSafeChunks: ctx.remote !== false,
          chunkSources: ['compiled_truth', 'timeline'],
          maxRows: missingPages.length * 3,
        },
      );
      const chunkByPageId = new Map<number, (typeof chunkPages)[number]['chunks'][number]>();
      for (const cp of chunkPages) {
        const best = cp.chunks.find(c => c.chunk_source === 'compiled_truth') ?? cp.chunks[0];
        if (best) chunkByPageId.set(cp.page_id, best);
      }

      let promoted: SearchResult[] = [];
      for (const page of missingPages) {
        const ch = chunkByPageId.get(page.id);
        if (!ch) continue;
        promoted.push({
          slug: page.slug,
          page_id: page.id,
          title: page.title,
          type: page.type,
          chunk_text: ch.chunk_text,
          chunk_source: (ch.chunk_source as SearchResult['chunk_source']) ?? 'compiled_truth',
          chunk_id: ch.id,
          chunk_index: ch.chunk_index,
          score: anchorScores.get(page.id) ?? 1,
          stale: false,
          source_id: page.source_id,
          keyword_hit: true,
        });
      }

      if (operators?.hasExclusions) {
        promoted = filterExcludedRows(promoted, operators);
      }
      if (promoted.length > 0) {
        markKeywordHits(promoted);
        stampEvidenceSafe(promoted);
        await stampContentFlags(ctx.engine, promoted, { ...searchScope, excludePrivate });
        for (const p of promoted) promotedById.set(p.page_id, p);
      }
    } catch (err) {
      rethrowCapabilityRefusal(err);
      pushStageOnce(stages, { stage: 'supersede_check_failed', reason: isTimeoutError(err) ? 'timeout' : 'provider_error' });
      return rows;
    }
  }

  const ordered: SearchResult[] = [];
  const placed = new Set<number>();
  for (const r of rows) {
    if (placed.has(r.page_id)) continue;
    const canonPage = resolvedCanon.get(r.page_id);
    const canonRow = canonPage ? (existingById.get(canonPage.id) ?? promotedById.get(canonPage.id)) : undefined;
    if (canonRow && canonRow.superseded !== true && !placed.has(canonRow.page_id)) {
      canonRow.score = Math.max(canonRow.score, r.score + 1e-6);
      ordered.push(canonRow);
      placed.add(canonRow.page_id);
    }
    if (!placed.has(r.page_id)) {
      ordered.push(r);
      placed.add(r.page_id);
    }
  }

  return ordered.length > limit ? ordered.slice(0, limit) : ordered;
}

export async function recallKeylessKeywordRows(
  ctx: OperationContext,
  queryText: string,
  limit: number,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier },
  stages: DegradedStageEntry[],
  operators?: ParsedQueryOperators,
  takesHoldersAllowList?: string[],
): Promise<SearchResult[]> {
  // GST-5929: when invoked from natural-language `question` (no parsed query operators), compile literal lexical input consistently with hybrid LITERAL_QUERY_OPERATORS.
  const lexicalQuery = operators ? operators.compiledWebsearchQuery : sanitizeLiteralWebsearchQuery(queryText);
  const fetchLimit = operators?.hasExclusions ? Math.min(limit * 2, searchLimitCap()) : limit;
  const recordStage = (entry: DegradedStageEntry) => pushStageOnce(stages, entry);
  const bounds = await keywordOnlyBounds(ctx.engine, lexicalQuery, recordStage);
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
      return { rows: await ctx.engine.searchKeyword(query, opts), timedOut: false };
    } catch (err) {
      rethrowCapabilityRefusal(err);
      if (err instanceof OperationError || isDatetimeInputError(err)) throw err;
      if (isKeywordSkippedAfterTimeout(err)) {
        recordStage({ stage: 'keyword_arm_failed', reason: 'skipped_after_timeout' });
        return { rows: [], timedOut: true };
      }
      if (isKeywordStatementTimeout(err)) {
        recordStage({ stage: hasCJK(query) ? 'keyword_candidates_incomplete' : 'keyword_arm_failed', reason: 'timeout' });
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
  const readPolicy: PageReadPolicy = {
    ...searchScope,
    excludePrivate,
    requireSafeChunks: ctx.remote !== false,
    ...(takesHoldersAllowList !== undefined ? { takesHoldersAllowList } : {}),
  };
  try {
    await applySupersedeDownrank(rows, ctx.engine, readPolicy);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    recordStage({ stage: 'supersede_check_failed', reason: isTimeoutError(err) ? 'timeout' : 'provider_error' });
    return rows;
  }
  return promoteRecallSuperseders(ctx, rows, limit, excludePrivate, searchScope, stages, operators, takesHoldersAllowList);
}
