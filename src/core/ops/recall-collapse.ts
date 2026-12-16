/**
 * GST-4957: Keyless recall page arm with twin collapsing so duplicate copies
 * across an unsynced default source and an actively synced source collapse to
 * the fresher synced representative instead of returning duplicate rows.
 * GST-7051: Supersession downrank and canonical superseder promotion for recall.
 */
import type { DegradedStageEntry, Page, PageReadPolicy, SearchOpts, SearchResult } from '../types.ts';
import { OperationError, type OperationContext } from './contract.ts';
import { admitsTrust, storedTrustTier, type TrustTier } from '../trust/tier.ts';
import { loadPageTrust } from '../eligibility/stamp.ts';
import { SAFE_FENCE_CHUNKER_VERSION } from '../search/safe-chunks.ts';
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
import { trackSearchArm } from '../search/outcome-telemetry.ts';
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

function rawScoreBeforeSupersede(r: SearchResult): number {
  const penalty = r.supersede_penalty && r.supersede_penalty > 0 ? r.supersede_penalty : SUPERSEDE_PENALTY;
  return r.score / penalty;
}

function stripSuperseded(r: SearchResult): void {
  r.score = rawScoreBeforeSupersede(r);
  delete r.superseded;
  delete r.superseded_by;
  delete r.supersede_penalty;
}

function sortByScorePreferringActive(rows: SearchResult[]): SearchResult[] {
  return rows.sort((a, b) => {
    const diff = b.score - a.score;
    if (diff !== 0) return diff;
    return (a.superseded ? 1 : 0) - (b.superseded ? 1 : 0);
  });
}

function hasOrderSensitiveSignals(rows: readonly SearchResult[]): boolean {
  return rows.some(r =>
    r.rerank_score !== undefined
    || r.rank_score !== undefined
    || Boolean(r.relational_pinned)
    || Boolean(r.exact_lookup)
    || Boolean(r.alias_hit)
    || Boolean(r.qualified_alias_hit),
  );
}

function isUnsealedForRemote(page: Page): boolean {
  const cv = (page as Page & { chunker_version?: number | null }).chunker_version;
  if (cv !== undefined && (cv ?? 0) < SAFE_FENCE_CHUNKER_VERSION) return true;
  if (page.text_projection_revision != null && page.knowledge_revision != null
    && page.text_projection_revision !== page.knowledge_revision) return true;
  return false;
}

async function pagePassesTrustScope(
  ctx: OperationContext,
  page: Page,
  scope: { minTrust?: TrustTier; suppressFlagged?: boolean },
): Promise<boolean> {
  if (!scope.minTrust && !scope.suppressFlagged) return true;
  if (typeof ctx.engine.readPageTrustRows === 'function') {
    const loaded = await loadPageTrust(ctx.engine, [{ page_id: page.id, slug: page.slug, source_id: page.source_id }]);
    const fields = loaded.byId.get(page.id) ?? loaded.byKey.get(`${page.source_id ?? 'default'}\u0000${page.slug}`);
    if (!fields) return false;
    if (scope.minTrust && !admitsTrust(fields.trust_tier, scope.minTrust)) return false;
    if (scope.suppressFlagged && fields.unconfirmed) return false;
    return true;
  }
  const tier = (page as Page & { trust_tier?: string | null }).trust_tier;
  if (scope.minTrust && !admitsTrust(storedTrustTier(tier), scope.minTrust)) return false;
  return true;
}

async function recoverNonSelfSuperseder(
  ctx: OperationContext,
  slug: string,
  sourceId: string,
  excludePrivate: boolean,
): Promise<string | undefined> {
  if (typeof ctx.engine.getBacklinks !== 'function') return undefined;
  const backlinks = await ctx.engine.getBacklinks(slug, { sourceId, excludePrivate });
  const match = backlinks.find(l => l.link_type === 'supersedes' && l.from_slug && l.from_slug !== slug);
  return match?.from_slug;
}

export async function promoteRecallSuperseders(
  ctx: OperationContext,
  rows: SearchResult[],
  limit: number,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; suppressFlagged?: boolean },
  stages: DegradedStageEntry[],
  operators?: ParsedQueryOperators,
  takesHoldersAllowList?: string[],
): Promise<SearchResult[]> {
  if (rows.length === 0 || !rows.some(r => r.superseded && r.superseded_by)) return rows;

  const preserveOrder = hasOrderSensitiveSignals(rows);
  const readPolicy: PageReadPolicy = {
    ...searchScope,
    excludePrivate,
    requireSafeChunks: ctx.remote !== false,
    ...(takesHoldersAllowList !== undefined ? { takesHoldersAllowList } : {}),
  };

  const resolvedCanon = new Map<number, Page>();
  const anchorScores = new Map<number, number>();
  const existingById = new Map<number, SearchResult>();
  for (const r of rows) {
    if (!existingById.has(r.page_id)) existingById.set(r.page_id, r);
  }
  const pageOutcome = new Map<number, { kind: 'canon'; page: Page } | { kind: 'strip' } | { kind: 'keep' }>();
  let strippedAny = false;

  let lookups = 0;
  try {
    for (const r of rows) {
      if (!r.superseded || !r.superseded_by) continue;
      const prior = pageOutcome.get(r.page_id);
      if (prior) {
        if (prior.kind === 'strip') {
          stripSuperseded(r);
          strippedAny = true;
        } else if (prior.kind === 'canon') {
          r.superseded_by = prior.page.slug;
          const prevAnchor = anchorScores.get(prior.page.id) ?? 0;
          anchorScores.set(prior.page.id, Math.max(prevAnchor, rawScoreBeforeSupersede(r), r.score + 1e-6));
        }
        continue;
      }
      const rowSource = r.source_id ?? searchScope.sourceId ?? 'default';
      let initialTarget: string | undefined = r.superseded_by;
      if (initialTarget === r.slug) {
        const alt = sourceAllowed(rowSource, searchScope)
          ? await recoverNonSelfSuperseder(ctx, r.slug, rowSource, excludePrivate)
          : undefined;
        if (!alt) {
          stripSuperseded(r);
          strippedAny = true;
          pageOutcome.set(r.page_id, { kind: 'strip' });
          continue;
        }
        initialTarget = alt;
      }
      if (lookups >= MAX_PROMOTE_LOOKUPS) continue;
      if (!sourceAllowed(rowSource, searchScope)) {
        pageOutcome.set(r.page_id, { kind: 'keep' });
        continue;
      }
      lookups++;

      const visitedIds = new Set<number>([r.page_id]);
      const visitedSlugs = new Set<string>([r.slug]);
      let targetSlug: string | undefined = initialTarget;
      let canonical: Page | null = null;
      let hopZeroUnreadable = false;

      for (let hop = 0; hop < MAX_SUPERSEDE_HOPS && targetSlug; hop++) {
        if (visitedSlugs.has(targetSlug)) {
          canonical = null;
          break;
        }
        visitedSlugs.add(targetSlug);
        const snap = await ctx.engine.readPageSnapshot(targetSlug, {
          sourceId: rowSource,
          excludePrivate,
          requireSafeChunks: ctx.remote !== false,
          requireLiveSource: true,
        });
        const page = snap?.page ?? null;
        const unreadable = !page
          || Object.hasOwn(page.frontmatter ?? {}, QUARANTINE_KEY)
          || (ctx.remote !== false && isUnsealedForRemote(page))
          || !(await pagePassesTrustScope(ctx, page, searchScope));
        if (unreadable) {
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
        let nextSlug = nextMap.get(page.id);
        if (nextSlug === page.slug) nextSlug = await recoverNonSelfSuperseder(ctx, page.slug, rowSource, excludePrivate);
        if (!nextSlug || nextSlug === page.slug) break;
        if (visitedSlugs.has(nextSlug)) {
          canonical = null;
          break;
        }
        targetSlug = nextSlug;
      }

      if (hopZeroUnreadable) {
        stripSuperseded(r);
        strippedAny = true;
        pageOutcome.set(r.page_id, { kind: 'strip' });
        continue;
      }
      if (canonical) {
        r.superseded_by = canonical.slug;
        resolvedCanon.set(r.page_id, canonical);
        pageOutcome.set(r.page_id, { kind: 'canon', page: canonical });
        const prevAnchor = anchorScores.get(canonical.id) ?? 0;
        anchorScores.set(canonical.id, Math.max(prevAnchor, rawScoreBeforeSupersede(r), r.score + 1e-6));
      } else {
        pageOutcome.set(r.page_id, { kind: 'keep' });
      }
    }
  // capability-refusal-ok: optional superseder promotion degrades fail-closed to already-authorized rows when an engine refuses withdrawal_overlay or policy options on readPageSnapshot
  } catch (err) {
    pushStageOnce(stages, { stage: 'supersede_check_failed', reason: isTimeoutError(err) ? 'timeout' : 'provider_error' });
    return strippedAny && !preserveOrder ? sortByScorePreferringActive([...rows]) : rows;
  }

  if (resolvedCanon.size === 0) return strippedAny && !preserveOrder ? sortByScorePreferringActive([...rows]) : rows;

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
      const chunkByPageId = new Map<number, { id: number; chunk_index: number; chunk_text: string; chunk_source?: string }>();
      for (const cp of chunkPages) {
        const best = cp.chunks.find(c => c.chunk_source === 'compiled_truth') ?? cp.chunks[0];
        if (best) chunkByPageId.set(cp.page_id, best);
      }
      if (typeof ctx.engine.getChunkPage === 'function') {
        for (const page of missingPages) {
          if (chunkByPageId.has(page.id)) continue;
          const fallback = await ctx.engine.getChunkPage(page.slug, {
            sourceId: page.source_id,
            fromIndex: 0,
            limit: 3,
            excludePrivate,
            requireSafeChunks: ctx.remote !== false,
          });
          const best = fallback.chunks.find(c => c.chunk_source === 'compiled_truth') ?? fallback.chunks[0];
          if (best && best.id !== undefined) {
            chunkByPageId.set(page.id, {
              id: best.id,
              chunk_index: best.chunk_index,
              chunk_text: best.chunk_text,
              chunk_source: best.chunk_source,
            });
          }
        }
      }

      if (ctx.remote !== false) {
        const unchunkedRemoteCanonIds = new Set<number>();
        for (const page of missingPages) {
          if (!chunkByPageId.has(page.id)) unchunkedRemoteCanonIds.add(page.id);
        }
        if (unchunkedRemoteCanonIds.size > 0) {
          for (const r of rows) {
            const canon = resolvedCanon.get(r.page_id);
            if (canon && unchunkedRemoteCanonIds.has(canon.id)) {
              stripSuperseded(r);
              strippedAny = true;
              resolvedCanon.delete(r.page_id);
            }
          }
        }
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
    // capability-refusal-ok: optional superseder chunk fetch degrades fail-closed while still allowing already-present canonical rows in existingById to promote
    } catch (err) {
      pushStageOnce(stages, { stage: 'supersede_check_failed', reason: isTimeoutError(err) ? 'timeout' : 'provider_error' });
    }
  }

  if (preserveOrder) {
    const ordered: SearchResult[] = [];
    const placedRows = new Set<SearchResult>();
    const placedCanonIds = new Set<number>();
    for (const r of rows) {
      if (placedRows.has(r)) continue;
      const canonPage = resolvedCanon.get(r.page_id);
      if (canonPage && !placedCanonIds.has(canonPage.id)) {
        const canonRow = existingById.get(canonPage.id) ?? promotedById.get(canonPage.id);
        if (canonRow && canonRow.superseded !== true && !placedRows.has(canonRow)) {
          ordered.push(canonRow);
          placedRows.add(canonRow);
          placedCanonIds.add(canonPage.id);
        }
      }
      if (!placedRows.has(r)) {
        ordered.push(r);
        placedRows.add(r);
        if (r.superseded !== true) placedCanonIds.add(r.page_id);
      }
    }
    return ordered.length > limit ? ordered.slice(0, limit) : ordered;
  }

  const extraPromoted: SearchResult[] = [];
  const handledCanon = new Set<number>();
  for (const canonPage of resolvedCanon.values()) {
    if (handledCanon.has(canonPage.id)) continue;
    handledCanon.add(canonPage.id);
    const anchor = anchorScores.get(canonPage.id) ?? 0;
    const existingBest = existingById.get(canonPage.id);
    if (existingBest) {
      if (existingBest.superseded !== true) {
        existingBest.score = Math.max(existingBest.score, anchor);
      }
      continue;
    }
    const promoRow = promotedById.get(canonPage.id);
    if (promoRow) {
      promoRow.score = Math.max(promoRow.score, anchor);
      extraPromoted.push(promoRow);
    }
  }

  const combined = sortByScorePreferringActive([...rows, ...extraPromoted]);
  return combined.length > limit ? combined.slice(0, limit) : combined;
}

export async function recallKeylessKeywordRows(
  ctx: OperationContext,
  queryText: string,
  limit: number,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; suppressFlagged?: boolean },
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
      return { rows: await trackSearchArm('keyword', () => ctx.engine.searchKeyword(query, opts)), timedOut: false };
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
  if (rows.some(r => r.superseded)) sortByScorePreferringActive(rows);
  return promoteRecallSuperseders(ctx, rows, limit, excludePrivate, searchScope, stages, operators, takesHoldersAllowList);
}
