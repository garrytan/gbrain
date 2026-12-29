/**
 * GST-4957: Keyless recall page arm with twin collapsing so duplicate copies
 * across an unsynced default source and an actively synced source collapse to
 * the fresher synced representative instead of returning duplicate rows.
 * GST-7051: Supersession downrank and canonical superseder promotion for recall.
 */
import type { DegradedStageEntry, Page, PageReadPolicy, SearchOpts, SearchResult } from '../types.ts';
import { OperationError, type OperationContext } from './contract.ts';
import { admitsTrust, compareTrust, storedTrustTier, type TrustTier } from '../trust/tier.ts';
import { loadPageTrust, stampPageTrust } from '../eligibility/stamp.ts';
import { chunkFenceMarker, lowestFenceTrustMarker } from '../eligibility/fence-overlay.ts';
import { appliesRemoteReadPolicy, worldOnlyFacts } from '../search/private-visibility.ts';
import { isHardExcludedSlug, resolveHardExcludes } from '../search/source-boost.ts';
import { PINNED_QUESTION_MARKER } from '../questions/identity.ts';
import { ACTIVATION_SERVED_REVISION, SAFE_FENCE_CHUNKER_VERSION } from '../search/safe-chunks.ts';
import { dedupResults } from '../search/dedup.ts';
import { collapseResults } from '../search/collapse.ts';
import { markKeywordHits } from '../search/evidence.ts';
import { stampEvidenceSafe } from './context.ts';
import { applySupersedeDownrank, stampContentFlags, SUPERSEDE_PENALTY } from '../search/hybrid.ts';
import { isTimeoutError } from '../search/hybrid/degraded.ts';
import { isKeywordSkippedAfterTimeout } from '../postgres-engine/keyword-timeout-cache.ts';
import { loadSearchModeConfig, resolveSearchMode } from '../search/mode.ts';
import { hasCJK } from '../cjk.ts';
import { isEngineCapabilityRefusal, rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isKeywordStatementTimeout, keywordOnlyBounds } from '../search/keyword-paging.ts';
import { searchLimitCap } from '../search/eval-pool-depth.ts';
import { filterExcludedRows, sanitizeLiteralWebsearchQuery, type ParsedQueryOperators } from '../search/query-operators.ts';
import { QUARANTINE_KEY } from '../quarantine.ts';
import { trackSearchArm } from '../search/outcome-telemetry.ts';
import { isDatetimeInputError } from '../utils.ts';
import type { DateBounds } from '../search/date-bounds.ts';
import { withAliasFanOut, type ResolvedEntity } from '../search/alias-fanout.ts';
import { aliasDeclarations, emitFanoutNotices } from './search.ts';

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

type PromotableChunk = { id: number; chunk_index: number; chunk_text: string; chunk_source?: string };
type ChunkLoadResult =
  | { kind: 'chunk'; chunk: PromotableChunk }
  | { kind: 'empty' }
  | { kind: 'capability_refused' }
  | { kind: 'error' };

function isPromotableTextChunk(c: { id?: number; modality?: string; chunk_source?: string }): c is { id: number; modality?: string; chunk_source?: string } {
  if (c.id === undefined) return false;
  if (c.modality !== undefined && c.modality !== 'text') return false;
  if (c.chunk_source && c.chunk_source !== 'compiled_truth' && c.chunk_source !== 'timeline') return false;
  return true;
}

function isUnsealedForRemote(page: Page): boolean {
  const cv = (page as Page & { chunker_version?: number | null }).chunker_version;
  if (cv !== undefined && (cv ?? 0) < SAFE_FENCE_CHUNKER_VERSION) return true;
  if (
    page.knowledge_revision != null
    && page.text_projection_revision !== page.knowledge_revision
    && page.text_projection_revision !== ACTIVATION_SERVED_REVISION
  ) return true;
  return false;
}

async function resolvePageTrustScope(
  ctx: OperationContext,
  page: Page,
  scope: { minTrust?: TrustTier; suppressFlagged?: boolean },
): Promise<{ ok: boolean; tier: TrustTier }> {
  const fallbackTier = storedTrustTier((page as Page & { trust_tier?: string | null }).trust_tier);
  if (!scope.minTrust && !scope.suppressFlagged) return { ok: true, tier: fallbackTier };
  if (typeof ctx.engine.readPageTrustRows === 'function') {
    const loaded = await loadPageTrust(ctx.engine, [{ page_id: page.id, slug: page.slug, source_id: page.source_id }]);
    const fields = loaded.byId.get(page.id) ?? loaded.byKey.get(`${page.source_id ?? 'default'}\u0000${page.slug}`);
    if (!fields) return { ok: false, tier: 'unknown' };
    if (scope.minTrust && !admitsTrust(fields.trust_tier, scope.minTrust)) return { ok: false, tier: fields.trust_tier };
    if (scope.suppressFlagged && fields.unconfirmed) return { ok: false, tier: fields.trust_tier };
    return { ok: true, tier: fields.trust_tier };
  }
  if (scope.minTrust && !admitsTrust(fallbackTier, scope.minTrust)) return { ok: false, tier: fallbackTier };
  if (scope.suppressFlagged) return { ok: false, tier: fallbackTier };
  return { ok: true, tier: fallbackTier };
}

async function selectTrustEligibleChunk(
  ctx: OperationContext,
  page: Page,
  chunks: readonly PromotableChunk[],
  pageTier: TrustTier,
  scope: { minTrust?: TrustTier; suppressFlagged?: boolean },
): Promise<PromotableChunk | undefined> {
  if (chunks.length === 0) return undefined;
  const ordered = [
    ...chunks.filter(c => c.chunk_source === 'compiled_truth'),
    ...chunks.filter(c => c.chunk_source !== 'compiled_truth'),
  ];
  const needTrustCheck = Boolean(scope.minTrust || scope.suppressFlagged || worldOnlyFacts(ctx.remote));
  if (!needTrustCheck) return ordered[0];
  const preFiltered = ordered.filter(c => {
    if (scope.suppressFlagged && chunkFenceMarker(c.chunk_text)?.unconfirmed) return false;
    if (scope.minTrust) {
      const marked = lowestFenceTrustMarker(c.chunk_text);
      const effective = marked !== null && compareTrust(marked, pageTier) < 0 ? marked : pageTier;
      if (!admitsTrust(effective, scope.minTrust)) return false;
    }
    return true;
  });
  if (preFiltered.length === 0) return undefined;
  if (
    typeof ctx.engine.readPageTrustRows === 'function'
    && typeof ctx.engine.executeRaw === 'function'
    && typeof ctx.engine.listHeldFenceCells === 'function'
  ) {
    const refs: Array<{ page_id: number; slug: string; source_id: string; chunk_text: string; unconfirmed?: true; _orig: PromotableChunk }> = preFiltered.map(c => ({
      page_id: page.id,
      slug: page.slug,
      source_id: page.source_id,
      chunk_text: c.chunk_text,
      _orig: c,
    }));
    const stamped = await stampPageTrust(ctx.engine, refs, scope.minTrust, undefined, worldOnlyFacts(ctx.remote));
    const surviving = scope.suppressFlagged ? stamped.filter(r => !r.unconfirmed) : stamped;
    const winner = surviving[0];
    if (!winner) return undefined;
    // Return original chunk_text so downstream stampPageTrust in facts.ts wraps <external-data> once (no double-escaping).
    return winner._orig;
  }
  return preFiltered[0];
}

async function loadPromotableChunk(
  ctx: OperationContext,
  page: Page,
  pageTier: TrustTier,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; suppressFlagged?: boolean },
  stages: DegradedStageEntry[],
  cache: Map<number, ChunkLoadResult>,
): Promise<ChunkLoadResult> {
  const cached = cache.get(page.id);
  if (cached) return cached;
  try {
    const chunkPages = await ctx.engine.getChunkWindows(
      [{ page_id: page.id, from_index: 0, to_index: 2, priority: 0 }],
      {
        ...searchScope,
        excludePrivate,
        requireSafeChunks: appliesRemoteReadPolicy(ctx.remote),
        chunkSources: ['compiled_truth', 'timeline'],
        maxRows: 3,
      },
    );
    let candidates: PromotableChunk[] = chunkPages.find(cp => cp.page_id === page.id)?.chunks ?? [];
    if (candidates.length === 0 && typeof ctx.engine.getChunkPage === 'function') {
      const fallback = await ctx.engine.getChunkPage(page.slug, {
        sourceId: page.source_id,
        fromIndex: 0,
        limit: 3,
        excludePrivate,
        requireSafeChunks: appliesRemoteReadPolicy(ctx.remote),
      });
      candidates = fallback.chunks
        .filter(isPromotableTextChunk)
        .map(c => ({ id: c.id, chunk_index: c.chunk_index, chunk_text: c.chunk_text, chunk_source: c.chunk_source }));
    }
    const best = await selectTrustEligibleChunk(ctx, page, candidates, pageTier, searchScope);
    const result: ChunkLoadResult = best ? { kind: 'chunk', chunk: best } : { kind: 'empty' };
    cache.set(page.id, result);
    return result;
  } catch (err) {
    pushStageOnce(stages, { stage: 'supersede_check_failed', reason: isTimeoutError(err) ? 'timeout' : 'provider_error' });
    const result: ChunkLoadResult = isEngineCapabilityRefusal(err) ? { kind: 'capability_refused' } : { kind: 'error' };
    cache.set(page.id, result);
    return result;
  }
}

async function recoverNonSelfSuperseders(
  ctx: OperationContext,
  slug: string,
  sourceId: string,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; suppressFlagged?: boolean },
  hardExcludes: readonly string[],
): Promise<string[]> {
  if (typeof ctx.engine.getBacklinks !== 'function') return [];
  const backlinks = await ctx.engine.getBacklinks(slug, { sourceIds: [sourceId], excludePrivate });
  const out: string[] = [];
  const seen = new Set<string>();
  const originOkCache = new Map<string, boolean>();
  for (const l of backlinks) {
    if (l.link_type !== 'supersedes' || !l.from_slug || l.from_slug === slug) continue;
    if ((l.from_source_id ?? sourceId) !== sourceId) continue;
    if (l.origin_source_id && l.origin_source_id !== sourceId) continue;
    if (l.origin_slug && l.origin_slug !== l.from_slug) {
      let originOk = originOkCache.get(l.origin_slug);
      if (originOk === undefined) {
        try {
          const originSnap = await ctx.engine.readPageSnapshot(l.origin_slug, {
            sourceId,
            excludePrivate,
            requireSafeChunks: appliesRemoteReadPolicy(ctx.remote),
            requireLiveSource: true,
          });
          const originPage = originSnap?.page ?? null;
          originOk = Boolean(
            originPage
            && !Object.hasOwn(originPage.frontmatter ?? {}, QUARANTINE_KEY)
            && !Object.hasOwn(originPage.frontmatter ?? {}, PINNED_QUESTION_MARKER)
            && !isHardExcludedSlug(originPage.slug, hardExcludes)
            && (await resolvePageTrustScope(ctx, originPage, searchScope)).ok,
          );
        // silent-read-ok: unreadable or refused origin fails closed to originOk=false
        } catch {
          originOk = false;
        }
        originOkCache.set(l.origin_slug, originOk);
      }
      if (!originOk) continue;
    }
    if (!seen.has(l.from_slug)) {
      seen.add(l.from_slug);
      out.push(l.from_slug);
    }
  }
  return out;
}

function stripUnpromotedCanonicals(
  workRows: SearchResult[],
  resolvedCanon: Map<number, Page>,
  badCanonIds: ReadonlySet<number>,
): boolean {
  if (badCanonIds.size === 0) return false;
  let stripped = false;
  const stripPageIds = new Set<number>();
  for (const r of workRows) {
    const canon = resolvedCanon.get(r.page_id);
    if (canon && badCanonIds.has(canon.id)) {
      stripSuperseded(r);
      stripped = true;
      stripPageIds.add(r.page_id);
    }
  }
  for (const pageId of stripPageIds) resolvedCanon.delete(pageId);
  return stripped;
}

function recallRowKey(r: Pick<SearchResult, 'chunk_id' | 'page_id' | 'slug' | 'source_id'>): string {
  return r.chunk_id > 0 ? `c:${r.chunk_id}` : `p:${r.page_id || `${r.source_id ?? ''}\0${r.slug}`}`;
}

/** The pages dated in the period first, then the normal results: what held in the period can stand on a page dated outside it, such as a person's page. */
export function periodFirst(inPeriod: SearchResult[], normal: SearchResult[], limit: number): SearchResult[] {
  const seen = new Set(inPeriod.map(recallRowKey));
  return [...inPeriod, ...normal.filter(r => !seen.has(recallRowKey(r)))].slice(0, limit);
}

async function resolveCanonicalSuperseder(
  ctx: OperationContext,
  row: SearchResult,
  rowSource: string,
  initialTargets: readonly string[],
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; suppressFlagged?: boolean },
  readPolicy: PageReadPolicy,
  hardExcludes: readonly string[],
  verifyChunkPerHop: boolean,
  existingRowsByPageId: ReadonlyMap<number, SearchResult[]>,
  eligibleExistingById: Map<number, SearchResult>,
  ineligibleRowKeys: Set<string>,
  stages: DegradedStageEntry[],
  chunkCache: Map<number, ChunkLoadResult>,
): Promise<{ canonical: Page | null; hopZeroUnreadable: boolean; unreadableHopTargets: string[] }> {
  let canonical: Page | null = null;
  let sawUnreadable = false;
  let sawCycle = false;
  let sawCapRefusal = false;
  const unreadableHopTargets: string[] = [];

  for (const firstTarget of initialTargets) {
    const visitedIds = new Set<number>([row.page_id]);
    const visitedSlugs = new Set<string>([row.slug]);
    let targetSlug: string | undefined = firstTarget;
    let candidateCanon: Page | null = null;
    let firstHopFailed = false;
    let firstHopCapabilityRefused = false;

    for (let hop = 0; hop < MAX_SUPERSEDE_HOPS && targetSlug; hop++) {
      if (visitedSlugs.has(targetSlug)) {
        candidateCanon = null;
        break;
      }
      visitedSlugs.add(targetSlug);
      const snap = await ctx.engine.readPageSnapshot(targetSlug, {
        sourceId: rowSource,
        excludePrivate,
        requireSafeChunks: appliesRemoteReadPolicy(ctx.remote),
        requireLiveSource: true,
      });
      const page = snap?.page ?? null;
      const trust = page ? await resolvePageTrustScope(ctx, page, searchScope) : { ok: false, tier: 'unknown' as TrustTier };
      let unreadable = !page
        || Object.hasOwn(page.frontmatter ?? {}, QUARANTINE_KEY)
        || Object.hasOwn(page.frontmatter ?? {}, PINNED_QUESTION_MARKER)
        || isHardExcludedSlug(page.slug, hardExcludes)
        || (appliesRemoteReadPolicy(ctx.remote) && isUnsealedForRemote(page))
        || !trust.ok;
      if (!unreadable && page && verifyChunkPerHop) {
        let existingOk = eligibleExistingById.has(page.id);
        if (!existingOk) {
          const existingRows = existingRowsByPageId.get(page.id) ?? [];
          for (const ex of existingRows) {
            const exKey = recallRowKey(ex);
            if (ineligibleRowKeys.has(exKey)) continue;
            const checked = await selectTrustEligibleChunk(
              ctx,
              page,
              [{ id: ex.chunk_id, chunk_index: ex.chunk_index, chunk_text: ex.chunk_text, chunk_source: ex.chunk_source }],
              trust.tier,
              searchScope,
            );
            if (checked) {
              eligibleExistingById.set(page.id, ex);
              existingOk = true;
              break;
            }
            ineligibleRowKeys.add(exKey);
          }
        }
        if (!existingOk) {
          const loaded = await loadPromotableChunk(ctx, page, trust.tier, excludePrivate, searchScope, stages, chunkCache);
          if (loaded.kind === 'capability_refused' && !searchScope.minTrust && !searchScope.suppressFlagged) {
            if (hop === 0) firstHopCapabilityRefused = true;
            else candidateCanon = null;
            break;
          }
          if (loaded.kind !== 'chunk') unreadable = true;
        }
      }
      if (unreadable || !page) {
        if (hop === 0) firstHopFailed = true;
        else unreadableHopTargets.push(targetSlug);
        break;
      }
      if (visitedIds.has(page.id)) {
        candidateCanon = null;
        break;
      }
      visitedIds.add(page.id);
      candidateCanon = page;

      const nextMap = await ctx.engine.supersedingPageSlugs([page.id], readPolicy);
      let nextSlug = nextMap.get(page.id);
      if (nextSlug === page.slug) {
        const nextAlts = await recoverNonSelfSuperseders(ctx, page.slug, rowSource, excludePrivate, searchScope, hardExcludes);
        nextSlug = nextAlts.find(s => !visitedSlugs.has(s));
      }
      if (!nextSlug || nextSlug === page.slug) break;
      if (visitedSlugs.has(nextSlug) || hop + 1 >= MAX_SUPERSEDE_HOPS) {
        candidateCanon = null;
        break;
      }
      targetSlug = nextSlug;
    }

    if (candidateCanon) {
      canonical = candidateCanon;
      break;
    }
    if (firstHopCapabilityRefused) {
      sawCapRefusal = true;
      break;
    }
    if (firstHopFailed) {
      sawUnreadable = true;
    } else {
      sawCycle = true;
    }
  }

  return {
    canonical,
    hopZeroUnreadable: !canonical && !sawCapRefusal && sawUnreadable && !sawCycle,
    unreadableHopTargets,
  };
}

async function fetchPromotedSupersederRows(
  ctx: OperationContext,
  missingPages: readonly Page[],
  workRows: SearchResult[],
  resolvedCanon: Map<number, Page>,
  anchorScores: ReadonlyMap<number, number>,
  chunkCache: ReadonlyMap<number, ChunkLoadResult>,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; suppressFlagged?: boolean },
  stages: DegradedStageEntry[],
  operators?: ParsedQueryOperators,
): Promise<Map<number, SearchResult>> {
  const promotedById = new Map<number, SearchResult>();
  if (missingPages.length === 0) return promotedById;

  const chunkByPageId = new Map<number, PromotableChunk>();
  const uncachedMissing: Page[] = [];
  for (const page of missingPages) {
    const cached = chunkCache.get(page.id);
    if (cached) {
      if (cached.kind === 'chunk') chunkByPageId.set(page.id, cached.chunk);
    } else {
      uncachedMissing.push(page);
    }
  }

  try {
    if (uncachedMissing.length > 0) {
      const chunkPages = await ctx.engine.getChunkWindows(
        uncachedMissing.map((p, i) => ({ page_id: p.id, from_index: 0, to_index: 2, priority: i })),
        {
          ...searchScope,
          excludePrivate,
          requireSafeChunks: appliesRemoteReadPolicy(ctx.remote),
          chunkSources: ['compiled_truth', 'timeline'],
          maxRows: uncachedMissing.length * 3,
        },
      );
      for (const cp of chunkPages) {
        const best = cp.chunks.find(c => c.chunk_source === 'compiled_truth') ?? cp.chunks[0];
        if (best) chunkByPageId.set(cp.page_id, best);
      }
      if (typeof ctx.engine.getChunkPage === 'function') {
        for (const page of uncachedMissing) {
          if (chunkByPageId.has(page.id)) continue;
          const fallback = await ctx.engine.getChunkPage(page.slug, {
            sourceId: page.source_id,
            fromIndex: 0,
            limit: 3,
            excludePrivate,
            requireSafeChunks: appliesRemoteReadPolicy(ctx.remote),
          });
          const textChunks = fallback.chunks.filter(isPromotableTextChunk);
          const best = textChunks.find(c => c.chunk_source === 'compiled_truth') ?? textChunks[0];
          if (best) {
            chunkByPageId.set(page.id, {
              id: best.id,
              chunk_index: best.chunk_index,
              chunk_text: best.chunk_text,
              chunk_source: best.chunk_source,
            });
          }
        }
      }
    }

    if (appliesRemoteReadPolicy(ctx.remote)) {
      const unchunkedRemoteCanonIds = new Set<number>();
      for (const page of missingPages) {
        if (!chunkByPageId.has(page.id)) unchunkedRemoteCanonIds.add(page.id);
      }
      stripUnpromotedCanonicals(workRows, resolvedCanon, unchunkedRemoteCanonIds);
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
        keyword_hit: false,
      });
    }

    if (operators?.hasExclusions) {
      promoted = filterExcludedRows(promoted, operators);
    }
    if (promoted.length > 0) {
      stampEvidenceSafe(promoted);
      await stampContentFlags(ctx.engine, promoted, { ...searchScope, excludePrivate });
      for (const p of promoted) promotedById.set(p.page_id, p);
    }
  // capability-refusal-ok: optional superseder chunk fetch degrades fail-closed while still allowing already-present canonical rows in existingRowsByPageId to promote
  } catch (err) {
    pushStageOnce(stages, { stage: 'supersede_check_failed', reason: isTimeoutError(err) ? 'timeout' : 'provider_error' });
    if (appliesRemoteReadPolicy(ctx.remote) && !isEngineCapabilityRefusal(err)) {
      const unpromotedIds = missingPages.filter(p => !promotedById.has(p.id)).map(p => p.id);
      if (unpromotedIds.length > 0) stripUnpromotedCanonicals(workRows, resolvedCanon, new Set(unpromotedIds));
    }
  }
  return promotedById;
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

  const workRows = rows.map(r => ({ ...r }));
  const preserveOrder = hasOrderSensitiveSignals(workRows);
  const hardExcludes = resolveHardExcludes();
  const readPolicy: PageReadPolicy = {
    ...searchScope,
    excludePrivate,
    requireSafeChunks: appliesRemoteReadPolicy(ctx.remote),
    ...(takesHoldersAllowList !== undefined ? { takesHoldersAllowList } : {}),
  };

  const resolvedCanon = new Map<number, Page>();
  const anchorScores = new Map<number, number>();
  const existingRowsByPageId = new Map<number, SearchResult[]>();
  for (const r of workRows) {
    const bucket = existingRowsByPageId.get(r.page_id);
    if (bucket) bucket.push(r);
    else existingRowsByPageId.set(r.page_id, [r]);
  }
  const eligibleExistingById = new Map<number, SearchResult>();
  const ineligibleRowKeys = new Set<string>();
  const chunkCache = new Map<number, ChunkLoadResult>();
  const verifyChunkPerHop = appliesRemoteReadPolicy(ctx.remote) || Boolean(searchScope.minTrust || searchScope.suppressFlagged);
  type RowOutcome = { kind: 'canon'; page: Page } | { kind: 'strip' } | { kind: 'omit_by' } | { kind: 'keep' };
  const pageOutcome = new Map<number, RowOutcome>();
  const targetOutcome = new Map<string, RowOutcome>();
  let strippedAny = false;
  const applyOutcome = (r: SearchResult, outcome: RowOutcome): void => {
    if (outcome.kind === 'strip') {
      stripSuperseded(r);
      strippedAny = true;
    } else if (outcome.kind === 'omit_by') {
      delete r.superseded_by;
    } else if (outcome.kind === 'canon') {
      r.superseded_by = outcome.page.slug;
      resolvedCanon.set(r.page_id, outcome.page);
      const prevAnchor = anchorScores.get(outcome.page.id) ?? 0;
      anchorScores.set(outcome.page.id, Math.max(prevAnchor, rawScoreBeforeSupersede(r), r.score + 1e-6));
    }
  };

  let lookups = 0;
  for (const r of workRows) {
    if (!r.superseded || !r.superseded_by) continue;
    const prior = pageOutcome.get(r.page_id);
    if (prior) {
      applyOutcome(r, prior);
      continue;
    }
    const rowSource = r.source_id ?? searchScope.sourceId ?? 'default';
    const isSelfEdge = r.superseded_by === r.slug;
    const targetKey = isSelfEdge ? null : `${rowSource}\u0000${r.superseded_by}`;
    const cachedTarget = targetKey ? targetOutcome.get(targetKey) : undefined;
    if (cachedTarget && (cachedTarget.kind !== 'canon' || cachedTarget.page.slug !== r.slug)) {
      pageOutcome.set(r.page_id, cachedTarget);
      applyOutcome(r, cachedTarget);
      continue;
    }
    if (lookups >= MAX_PROMOTE_LOOKUPS) {
      if (isSelfEdge) {
        const outcome: RowOutcome = { kind: 'strip' };
        pageOutcome.set(r.page_id, outcome);
        applyOutcome(r, outcome);
      } else if (verifyChunkPerHop) {
        const outcome: RowOutcome = { kind: 'omit_by' };
        pageOutcome.set(r.page_id, outcome);
        applyOutcome(r, outcome);
      }
      continue;
    }
    if (!sourceAllowed(rowSource, searchScope)) {
      const outcome: RowOutcome = isSelfEdge ? { kind: 'strip' } : { kind: 'keep' };
      pageOutcome.set(r.page_id, outcome);
      applyOutcome(r, outcome);
      continue;
    }
    lookups++;

    try {
      let initialTargets: string[] = [r.superseded_by];
      if (isSelfEdge) {
        const alts = await recoverNonSelfSuperseders(ctx, r.slug, rowSource, excludePrivate, searchScope, hardExcludes);
        if (alts.length === 0) {
          const outcome: RowOutcome = { kind: 'strip' };
          pageOutcome.set(r.page_id, outcome);
          applyOutcome(r, outcome);
          continue;
        }
        initialTargets = alts.slice(0, 3);
      }

      const { canonical, hopZeroUnreadable, unreadableHopTargets } = await resolveCanonicalSuperseder(
        ctx, r, rowSource, initialTargets, excludePrivate, searchScope, readPolicy,
        hardExcludes, verifyChunkPerHop, existingRowsByPageId, eligibleExistingById,
        ineligibleRowKeys, stages, chunkCache,
      );
      for (const badTarget of unreadableHopTargets) {
        targetOutcome.set(`${rowSource}\u0000${badTarget}`, { kind: 'strip' });
      }
      const outcome: RowOutcome = (hopZeroUnreadable || (isSelfEdge && !canonical))
        ? { kind: 'strip' }
        : canonical
          ? { kind: 'canon', page: canonical }
          : { kind: 'keep' };
      pageOutcome.set(r.page_id, outcome);
      if (targetKey && (!canonical || canonical.slug !== r.slug)) targetOutcome.set(targetKey, outcome);
      applyOutcome(r, outcome);
    // capability-refusal-ok: per-row superseder promotion degrades fail-closed on readPageSnapshot/getBacklinks errors without aborting healthy rows
    } catch (err) {
      pushStageOnce(stages, { stage: 'supersede_check_failed', reason: isTimeoutError(err) ? 'timeout' : 'provider_error' });
      const capRefusal = !isSelfEdge && isEngineCapabilityRefusal(err) && !searchScope.minTrust && !searchScope.suppressFlagged;
      const outcome: RowOutcome = capRefusal
        ? (verifyChunkPerHop ? { kind: 'omit_by' } : { kind: 'keep' })
        : (verifyChunkPerHop || isSelfEdge ? { kind: 'strip' } : { kind: 'keep' });
      pageOutcome.set(r.page_id, outcome);
      applyOutcome(r, outcome);
    }
  }

  const cleanWorkRows = ineligibleRowKeys.size > 0
    ? workRows.filter(r => !ineligibleRowKeys.has(recallRowKey(r)))
    : workRows;

  if (resolvedCanon.size === 0) {
    return strippedAny && !preserveOrder ? sortByScorePreferringActive([...cleanWorkRows]) : cleanWorkRows;
  }

  const findExistingCanon = (pageId: number): SearchResult | undefined => {
    const verified = eligibleExistingById.get(pageId);
    if (verified) return verified;
    if (verifyChunkPerHop) return undefined;
    return existingRowsByPageId.get(pageId)?.find(r => !ineligibleRowKeys.has(recallRowKey(r)));
  };

  const missingPages: Page[] = [];
  const seenMissing = new Set<number>();
  for (const page of resolvedCanon.values()) {
    if (!findExistingCanon(page.id) && !seenMissing.has(page.id)) {
      seenMissing.add(page.id);
      missingPages.push(page);
    }
  }

  const promotedById = await fetchPromotedSupersederRows(
    ctx, missingPages, cleanWorkRows, resolvedCanon, anchorScores, chunkCache,
    excludePrivate, searchScope, stages, operators,
  );

  if (preserveOrder) {
    const ordered: SearchResult[] = [];
    const placedRows = new Set<SearchResult>();
    const placedCanonIds = new Set<number>();
    const placedRowKeys = new Set<string>();
    for (const r of cleanWorkRows) {
      if (placedRows.has(r)) continue;
      const canonPage = resolvedCanon.get(r.page_id);
      if (canonPage && !placedCanonIds.has(canonPage.id)) {
        const canonRow = findExistingCanon(canonPage.id) ?? promotedById.get(canonPage.id);
        const canonKey = canonRow ? recallRowKey(canonRow) : '';
        if (canonRow && canonRow.superseded !== true && !placedRows.has(canonRow) && !placedRowKeys.has(canonKey)) {
          ordered.push(canonRow);
          placedRows.add(canonRow);
          placedCanonIds.add(canonPage.id);
          placedRowKeys.add(canonKey);
        }
      }
      const rowKey = recallRowKey(r);
      if (!placedRows.has(r) && !placedRowKeys.has(rowKey)) {
        ordered.push(r);
        placedRows.add(r);
        placedRowKeys.add(rowKey);
        if (r.superseded !== true) placedCanonIds.add(r.page_id);
      }
    }
    return ordered.length > limit ? ordered.slice(0, limit) : ordered;
  }

  const extraPromoted: SearchResult[] = [];
  const existingRowKeys = new Set<string>(cleanWorkRows.map(recallRowKey));
  const handledCanon = new Set<number>();
  for (const canonPage of resolvedCanon.values()) {
    if (handledCanon.has(canonPage.id)) continue;
    handledCanon.add(canonPage.id);
    const anchor = anchorScores.get(canonPage.id) ?? 0;
    const existingBest = findExistingCanon(canonPage.id);
    if (existingBest) {
      if (existingBest.superseded !== true) {
        existingBest.score = Math.max(existingBest.score, anchor);
      }
      continue;
    }
    const promoRow = promotedById.get(canonPage.id);
    if (promoRow) {
      const promoKey = recallRowKey(promoRow);
      if (!existingRowKeys.has(promoKey)) {
        promoRow.score = Math.max(promoRow.score, anchor);
        extraPromoted.push(promoRow);
        existingRowKeys.add(promoKey);
      }
    }
  }

  const combined = sortByScorePreferringActive([...cleanWorkRows, ...extraPromoted]);
  return combined.length > limit ? combined.slice(0, limit) : combined;
}

export async function recallKeylessKeywordRows(
  ctx: OperationContext,
  queryText: string,
  limit: number,
  excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; suppressFlagged?: boolean } & DateBounds,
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
    requireSafeChunks: appliesRemoteReadPolicy(ctx.remote),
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
    requireSafeChunks: appliesRemoteReadPolicy(ctx.remote),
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

/**
 * The pages that use another name of the subject the question names (its code, a nickname), after the top two rows,
 * as in search and query (search/alias-fanout.ts), read under the caller's own scope and trust floor. They take at
 * most half of `limit`, and the rows stay within it. A superseded page is marked, and a copy from another source is
 * collapsed, as for recall's other rows.
 */
export async function recallRowsUnderOtherNames(
  ctx: OperationContext, rows: SearchResult[], queryText: string, limit: number, excludePrivate: boolean,
  searchScope: { sourceId?: string; sourceIds?: string[]; minTrust?: TrustTier; suppressFlagged?: boolean },
  resolving: Promise<ResolvedEntity | null>, operators?: ParsedQueryOperators,
): Promise<SearchResult[]> {
  const scope = { ...searchScope, excludePrivate };
  const requireSafeChunks = appliesRemoteReadPolicy(ctx.remote);
  const fanned = await withAliasFanOut(ctx.engine, rows, queryText, scope, { ...scope, requireSafeChunks }, top => aliasDeclarations(top.slice(0, 10), queryText), resolving);
  await emitFanoutNotices(ctx, fanned.fanout, searchScope);
  let room = Math.floor(limit / 2);
  let out = fanned.results.filter(r => !r.matched_alias || room-- > 0);
  if (operators) out = filterExcludedRows(out, operators);
  const added = out.filter(r => r.matched_alias);
  if (!added.length) return rows;
  await stampContentFlags(ctx.engine, added, scope);
  await applySupersedeDownrank(added, ctx.engine, { ...scope, requireSafeChunks }).catch(rethrowCapabilityRefusal);
  if (hasCrossSourceDuplicateSlug(out)) out = await collapseResults(ctx.engine, out, { ...scope, skipRedirectReads: true });
  return out.slice(0, limit);
}
