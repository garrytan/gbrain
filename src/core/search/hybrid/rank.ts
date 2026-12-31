/**
 * hybridSearch pipeline stages (refactor wave 1, W4 hybrid): fusion, structural expansion, rerank, identity tiers, return sizing and the main return.
 * Each stage reads the resolved request (HybridRequest, request.ts) and
 * writes its per-request accumulators only as `req.<field>`.
 */
import type { ModalityMode } from '../query-intent.ts';
import { type AdaptiveReturnDecision, adaptiveReturnFromConfig, applyAdaptiveReturn, resolveAdaptiveReturn } from '../return-policy.ts';
import { type AutocutDecision, applyAutocut } from '../autocut.ts';
import { type ExactLookupOpts, applyExactLookupHits } from '../exact-lookup.ts';
import { type FusionListEntry, type VectorArm, composeFusionLists, interleaveFusion } from '../fusion-lists.ts';
import { ensureSubqueryCoveragePool, subqueryMaxRrfFusion, type SubqueryLexicalArm } from '../subquery-rrf.ts';
import { type HybridRequest, applyIdentityBoosts, emitHybridMeta } from './request.ts';
import type { KeywordArmConfidenceDecision } from '../arm-confidence.ts';
import { type MetadataBoostGateDecision, decideMetadataBoosts, lexicalArmsVoted } from '../metadata-boost-gate.ts';
import { cosineSimilarity, startCosineReScore } from '../cosine-rescore.ts';
import { type HybridSearchOpts, type PostFusionOpts, RRF_K, applySupersedeDownrank, resolveWalkDedupCap, rrfFusionWeighted, runPostFusionStages, stampContentFlags, stampUnverifiedExtractions, textVectorArmNonEmpty } from '../hybrid.ts';
import { lacksRawSql } from '../../engine-capabilities.ts';
import { hasReadPolicy } from '../read-policy-sql.ts';
import { type RelationalEvidenceSlotDecision, ensureRelationalEvidenceSlot } from '../relational-recall.ts';
import { type RelationalRerankPinDecision, pinRelationalRows } from '../relational-rerank-pin.ts';
import { applyFeedbackStage } from '../feedback-boost.ts';
import { capPerSession } from '../diverse-pool.ts';
import { sessionPrefix } from '../graph-signals.ts';
import { collapseResults, prefetchPageFacts } from '../collapse.ts';
import { applyGeneratedDemotion, readGeneratedPages } from '../provenance-demotion.ts';
import { applyPostCollapseStubPriors, applyRankPriors, postCollapseStubPriorForRow } from '../rank-priors.ts';
import { type RerankFailedReason, type RerankPassThroughReason, type RerankSkipReason, type RerankerOpts, applyReranker } from '../rerank.ts';
import { resolveEffectiveRerankerOpts } from '../reranker-depth.ts';
export { resolveEffectiveRerankerOpts };
import { getRerankerModel, requireConfig, type RerankMeta } from '../../ai/gateway.ts';
import { rerankerReadiness } from '../../ai/reranker-readiness.ts';
import { applyEvidenceGate, recordRerankReceipts, startRerankShadow } from '../decide-stage.ts';
import { rerankEgressDenied } from '../decide-retrieval.ts';
import type { SearchResult } from '../../types.ts';
import type { ChunkWindowOpts, ChunkWindowPage, ChunkWindowRequest } from '../chunk-windows.ts';
import { dedupConversationChunks } from '../dedup.ts';
import { anyWordVote, RARE_LEX_MAX_CANDIDATES, RARE_LEX_STRICT_THRESHOLD, selectRareLexRerankCandidates } from '../keyword-or-rarity.ts';
import { type AliasHopLookup, aliasHopCanonicals, applyAliasHopLookup } from '../alias-hop.ts';
import { type IdentityLookups, type RerankGateMeta, prepareRerankGate, readIdentityLookups } from './rerank-gate.ts';
import { effectiveRrfK } from '../intent-weights.ts';
import { enforceTokenBudget } from '../token-budget.ts';
import { expandAnchors, hydrateChunks } from '../two-pass.ts';
import { filterExcludedRows } from '../query-operators.ts';
import { trackSearchArm } from '../outcome-telemetry.ts';
import { isRelationalQuery } from '../relational-plan.ts';
import { isTimeoutError, pushDegraded, stampBudgetStage } from './degraded.ts';
import { explicitCrossModal } from './arms.ts';
import { withUrgentSearchConnections } from '../connection-budget.ts';
import { requiresSafeChunks } from '../safe-chunks.ts';
import { stampEvidence } from '../evidence.ts';
import { applyTemporalDateBoost, resolveTemporalList } from '../temporal-date-boost.ts';
import { rethrowCapabilityRefusal } from '../../engine-capability-refusal.ts';
import { isKeywordSkippedAfterTimeout } from '../../postgres-engine/keyword-timeout-cache.ts';
import { hasCJK } from '../../cjk.ts';
import { isDatetimeInputError } from '../../utils.ts';
import { RERANK_POOL_TAIL_CAP_RATIO } from '../supersession-chain.ts';
import { paidModelBlocked } from '../../paid-calls-off.ts';

/** RRF over every role-tagged arm, cosine rescore, then the post-fusion boosts. */
export async function fuseArms(
  req: HybridRequest,
  { vectorArms, keywordResults, titleResults, subqueryKeywordArms, relationalList, temporalBase = [], effectiveModality, queryEmbedding, imageQueryEmbedding, unifiedDone, postFusionOpts }: {
    vectorArms: VectorArm[]; keywordResults: SearchResult[]; titleResults: SearchResult[];
    subqueryKeywordArms?: SubqueryLexicalArm[]; relationalList: SearchResult[]; temporalBase?: SearchResult[];
    effectiveModality: ModalityMode; queryEmbedding: Float32Array | null; imageQueryEmbedding: Float32Array | null;
    unifiedDone: boolean; postFusionOpts: PostFusionOpts;
  },
) {
  const { engine, query, opts, resolvedMode, resolvedCol, intentWeights, ctBoost, degraded } = req;
  const temporalList = await resolveTemporalList(req, temporalBase, effectiveModality, queryEmbedding, unifiedDone ? 'embedding_multimodal' : resolvedCol);
  // Merge all result lists via RRF (includes normalization + boost)
  // Skip boost for detail=high (temporal/event queries want natural ranking)
  //
  // v0.32.x search-lite: when intent weighting is on, run RRF with
  // per-list effective k values — entity/event intents nudge keyword
  // contributions up by lowering their k. The base rrfK still controls
  // the overall RRF shape; intent weights tilt within that shape.
  const baseRrfK = opts?.rrfK ?? RRF_K;
  const keywordK = effectiveRrfK(baseRrfK, intentWeights.keywordWeight);
  const vectorK = effectiveRrfK(baseRrfK, intentWeights.vectorWeight);

  // v0.36 cross-modal (D6): in 'both' mode, vectorArms carries text arms
  // plus an `image` arm. composeFusionLists applies per-modality RRF k
  // (textRrfK / imageRrfK) only when BOTH an image arm and a text arm are
  // present; in 'text' and 'image' modes — and in 'both' mode whose image
  // branch fell open — every arm fuses at the standard vectorK.
  // An inferred image query keeps the text side's usual k; placePicturesBeside
  // then sets the pictures beside the text rows.
  const askedForBoth = explicitCrossModal(opts) === 'both';
  const textRrfK = askedForBoth ? effectiveRrfK(baseRrfK, resolvedMode.cross_modal_both_text_weight) : vectorK;
  const imageRrfK = askedForBoth ? effectiveRrfK(baseRrfK, resolvedMode.cross_modal_both_image_weight) : vectorK;

  // OR-relaxed lexical rows vote in full only when EVERY vector list came
  // back empty: keyword-only mode, keyless installs, embedding outages (the
  // noEmbed and vector-failure paths above keep them unconditionally). Beside
  // a healthy vector arm at full weight, OR-of-common-terms matches outvote
  // correct semantic results (LongMemEval, #3617 follow-up: hybrid
  // recall_all@5 51.3% vs vector-only 93.8%). Dropping them all lost the page
  // that held every word of the question but one, so a keyword row votes there
  // with the share of the question it holds, once that is most of it
  // (anyWordVote). Relaxed title rows are dropped; strict rows are unaffected.
  //
  // The gate judges TEXT vector arms only (red-team, 2026-09): in 'both'
  // mode the `image` arm must not veto the lexical rescue — a
  // text-intent query whose text embeds returned zero rows (mid-backfill,
  // image-heavy corpus) would otherwise lose its only text-side recall arm
  // to image votes. ANY nonempty text list counts as healthy, including a
  // surviving expansion-variant list: variant hits are real semantic
  // evidence, which still beats noise-shaped OR matches (adjudicated vs the
  // stricter original-list-only reading).
  const vectorArmNonEmpty = textVectorArmNonEmpty(vectorArms);
  const strictKeywordRows = keywordResults.filter((r) => !r.keyword_relaxed);
  const strictKeywordCount = strictKeywordRows.length;
  const strictKeywordPageKeys = new Set(strictKeywordRows.map(pageKeyOf));
  const relaxedKeywordCandidates = vectorArmNonEmpty
    ? keywordResults.filter((r) => r.keyword_relaxed === true)
    : [];
  const votes = (r: SearchResult) => !vectorArmNonEmpty || anyWordVote(r) > 0;
  const keywordFusionList = keywordResults.filter(votes);
  const titleFusionList = vectorArmNonEmpty
    ? titleResults.filter((r) => !r.keyword_relaxed)
    : titleResults;
  // Observability for both demotion outcomes (adversarial review, 2026-09):
  // muted relaxed rows get a meta COUNT (common, normal operation — never a
  // degraded stage, which would collapse the cache TTL for every query with
  // zero strict lexical matches); carried relaxed rows on a vector-ENABLED
  // run get a degraded stage so the cache write takes the short TTL instead
  // of pinning transitional noise for the full TTL.
  const subqueryKeywordFusionArms = subqueryKeywordArms?.map((arm) => ({
    ...arm,
    list: arm.list.filter(votes),
  }));
  const variantRelaxedDropped = subqueryKeywordArms
    ? subqueryKeywordArms
        .filter((arm) => arm.role === 'variant')
        .reduce((sum, arm, idx) => {
          const filtered = subqueryKeywordFusionArms!.filter((a) => a.role === 'variant')[idx]!;
          return sum + (arm.list.length - filtered.list.length);
        }, 0)
    : 0;
  const relaxedDropped =
    (keywordResults.length - keywordFusionList.length) +
    (titleResults.length - titleFusionList.length) +
    variantRelaxedDropped;
  if (
    !vectorArmNonEmpty &&
    (keywordFusionList.some((r) => r.keyword_relaxed) ||
      titleFusionList.some((r) => r.keyword_relaxed) ||
      (subqueryKeywordFusionArms?.some((a) => a.list.some((r) => r.keyword_relaxed)) ?? false))
  ) {
    pushDegraded(degraded, 'keyword_relaxed_carried');
  }

  let keywordArmConfidence: KeywordArmConfidenceDecision | undefined;
  const trace = opts?.explainTarget;
  const useMaxRrf = resolvedMode.subquery_fusion === 'max_rrf';
  const ks = { vectorK, textRrfK, imageRrfK, keywordK, baseRrfK };
  const knobs = {
    expansionVariantBudget: resolvedMode.expansion_variant_budget,
    keywordArmConfidenceFloor: resolvedMode.keyword_arm_confidence_floor,
    supersessionPromote: resolvedMode.supersession_promote,
  };
  const relationalQuery = isRelationalQuery(query, resolvedMode.relational_planner);

  const allLists: FusionListEntry[] = useMaxRrf ? [] : composeFusionLists({
    arms: vectorArms,
    keywordFusionList,
    titleFusionList,
    relationalList,
    temporalList: effectiveModality !== 'image' ? temporalList : [],
    includeRelational: effectiveModality !== 'image',
    relationalQuery,
    onKeywordArmConfidence: (d) => { keywordArmConfidence = d; },
    ks,
    knobs,
  });

  if (trace) {
    trace.observe('arm:keyword_raw', keywordResults);
    trace.observe('arm:title_raw', titleResults);
    if (useMaxRrf) {
      for (const a of vectorArms) trace.observe(`arm:vector:${a.subqueryId ?? a.role}`, a.list);
      for (const a of subqueryKeywordFusionArms ?? []) trace.observe(`arm:keyword:${a.subqueryId}`, a.list);
      if (titleFusionList.length > 0) trace.observe('arm:title', titleFusionList);
      if (effectiveModality !== 'image' && relationalList.length > 0) trace.observe('arm:relational', relationalList);
      if (effectiveModality !== 'image' && temporalList.length > 0) trace.observe('arm:temporal_date', temporalList);
    } else {
      for (const entry of allLists) trace.observe(`arm:${entry.arm ?? 'list'}`, entry.list);
    }
  }

  const candidates = useMaxRrf
    ? [
        ...vectorArms.flatMap((a) => a.list),
        ...(subqueryKeywordFusionArms ? subqueryKeywordFusionArms.flatMap((a) => a.list) : keywordFusionList),
        ...titleFusionList,
        ...(effectiveModality !== 'image' ? relationalList : []),
        ...(effectiveModality !== 'image' ? temporalList : []),
      ]
    : allLists.flatMap((l) => l.list);

  const rescore = queryEmbedding ? startCosineReScore(
    engine, candidates, queryEmbedding, unifiedDone ? 'embedding_multimodal' : resolvedCol.name,
    imageQueryEmbedding && !unifiedDone ? { queryEmbedding: imageQueryEmbedding, column: 'embedding_image' } : undefined,
    () => { req.cosineRescore = 'js_fallback'; },
  ) : null;
  await stampUnverifiedExtractions(engine, candidates, req.searchOpts);

  const attribute = opts?.explain === true || trace !== undefined;
  let subqueryCandidates: Map<string, string[]> | undefined;
  let fused: SearchResult[];
  if (useMaxRrf) {
    const out = subqueryMaxRrfFusion({
      arms: vectorArms,
      keywordFusionList,
      titleFusionList,
      relationalList,
      temporalList: effectiveModality !== 'image' ? temporalList : [],
      subqueryKeywordArms: subqueryKeywordFusionArms,
      includeRelational: effectiveModality !== 'image',
      relationalQuery,
      onKeywordArmConfidence: (d) => { keywordArmConfidence = d; },
      ks,
      knobs,
      applyBoost: ctBoost,
      attribute,
    });
    fused = out.results;
    subqueryCandidates = out.subqueryCandidates;
  } else {
    fused = rrfFusionWeighted(allLists, ctBoost, attribute);
  }
  if (rescore) fused = await rescore(fused, attribute);

  // Any-word rows are found text, not the confirmation the metadata boosts wait for.
  const matchedWhole = (r: SearchResult) => !vectorArmNonEmpty || r.keyword_relaxed !== true;
  const anySubqueryLexicalVoted = useMaxRrf && (subqueryKeywordFusionArms?.some((a) => a.list.some(matchedWhole)) ?? false);
  const metadataBoostGate = decideMetadataBoosts({
    gate: resolvedMode.metadata_boost_gate, modality: effectiveModality,
    lexicalVoted: anySubqueryLexicalVoted || lexicalArmsVoted({
      keywordFusionList: keywordFusionList.filter(matchedWhole), titleFusionList, relationalList, includeRelational: effectiveModality !== 'image',
    }),
  });

  // v0.29.1: post-fusion stages (backlink + salience + recency) run via
  // runPostFusionStages so all three early-return paths share the same
  // boost surface. Salience and recency are independent axes — either,
  // both, or neither fires depending on resolved modes.
  if (fused.length > 0) await req.timer.stage('post_fusion', async () => {
    const generatedRead = readGeneratedPages(engine, fused);
    if (resolvedMode.collapse) req.collapsePrefetch = prefetchPageFacts(engine, fused.map(r => r.page_id));
    await runPostFusionStages(engine, fused, {
      ...postFusionOpts, skipMetadataBoosts: !metadataBoostGate.boosts_applied,
    }, degraded);
    // v0.32.x search-lite: intent exact-match boost (entity/event intents).
    // No-op when boost factor is 1.0 (general intent or weighting disabled).
    await applyIdentityBoosts(req, fused, generatedRead);
    fused.sort((a, b) => b.score - a.score);
  });
  trace?.observe('fused', fused);
  return {
    fused,
    relaxedDropped,
    strictKeywordCount,
    strictKeywordPageKeys,
    relaxedKeywordCandidates,
    keywordArmConfidence,
    metadataBoostGate,
    subqueryCandidates,
  };
}

/** A2 two-pass structural expansion (default off); grows `fused` in place and returns the dedup options. */
export async function expandStructuralNeighbors(req: HybridRequest, fused: SearchResult[]): Promise<HybridSearchOpts['dedupOpts']> {
  const { engine, opts, limit } = req;
  // v0.20.0 Cathedral II Layer 7 (A2): two-pass structural expansion.
  // Default OFF. When opts.walkDepth > 0 OR opts.nearSymbol is set, we
  // walk code_edges_chunk + code_edges_symbol up to walkDepth hops from
  // the anchor set (top of `fused`). Expanded neighbors get score decayed
  // by 1/(1+hop) from their anchor's score and merge back into the pool.
  //
  // Dedup per-page cap lifts to min(10, walkDepth * 5) when walking —
  // structural neighbors from the same file/class are the whole point
  // of two-pass; clipping them at 2/page defeats A2 (codex F5).
  const walkDepth = Math.min(opts?.walkDepth ?? 0, 2);
  // The optional code walk's raw graph hydration has no row-level read policy.
  // Keep it suspended for untrusted retrieval until that boundary is supported.
  const needsExpansion = !requiresSafeChunks(opts) && (walkDepth > 0 || Boolean(opts?.nearSymbol));
  let dedupOpts = opts?.dedupOpts;

  if (needsExpansion) {
    const anchorSet = fused.slice(0, Math.max(10, limit));
    const twoPassPolicy = {
      sourceId: req.searchOpts.sourceId,
      sourceIds: req.searchOpts.sourceIds,
      excludePrivate: req.searchOpts.excludePrivate,
      minTrust: req.searchOpts.minTrust,
      suppressFlagged: req.searchOpts.suppressFlagged,
      afterDate: req.searchOpts.afterDate,
      afterDateInclusive: req.searchOpts.afterDateInclusive,
      beforeDate: req.searchOpts.beforeDate,
      beforeDateInclusive: req.searchOpts.beforeDateInclusive,
    };
    if (!twoPassPolicy.beforeDate && !twoPassPolicy.afterDate && lacksRawSql(engine)) {
      return dedupOpts;
    }
    try {
      const expanded = await expandAnchors(engine, anchorSet, {
        walkDepth,
        nearSymbol: opts?.nearSymbol,
        ...twoPassPolicy,
      });
      // Resolve new chunk IDs (not already in fused) into full rows.
      const existingIds = new Set(fused.map(r => r.chunk_id));
      const newIds = expanded
        .filter(e => !existingIds.has(e.chunk_id))
        .map(e => e.chunk_id);
      if (newIds.length > 0) {
        const hydrated = filterExcludedRows(await hydrateChunks(engine, newIds, twoPassPolicy), req.operators);
        const scoreById = new Map(expanded.map(e => [e.chunk_id, e.score]));
        for (const r of hydrated) {
          r.score = scoreById.get(r.chunk_id) ?? 0.01;
          fused.push(r);
        }
        fused.sort((a, b) => b.score - a.score);
      }
      // Widen per-page dedup cap when walking — but an EXPLICIT per-call
      // maxPerPage is never LOOSENED (CEO review D8): tightest wins. A
      // caller asking for maxPerPage:1 (session diversity) keeps 1 even
      // under a walk; an explicit cap LOOSER than the walk cap is tightened
      // to it (min of the two); callers without an explicit cap get the
      // widened walk cap as before.
      const capFromWalk = Math.min(10, Math.max(walkDepth * 5, 5));
      dedupOpts = {
        ...(dedupOpts ?? {}),
        maxPerPage: resolveWalkDedupCap(dedupOpts?.maxPerPage, capFromWalk),
      };
    } catch (err) {
      if (twoPassPolicy.beforeDate || twoPassPolicy.afterDate) rethrowCapabilityRefusal(err);
      // Expansion is best-effort — missing edge tables or a transient
      // DB error must not break base hybrid retrieval.
    }
  }
  return dedupOpts;
}

/** Session-diverse pool (`search.diverse_pool_depth` > 0, diverse-pool.ts): one deduped row per session before the reranker. */
export function capSessionPool(req: HybridRequest, deduped: SearchResult[]): SearchResult[] {
  return req.resolvedMode.diverse_pool_depth > 0 ? capPerSession(deduped) : deduped;
}

/**
 * Result-time collapse (search.collapse, collapse.ts): twins, redirect stubs and document copies take one slot.
 * Runs before the reranker reads the pool, and again after the identity tiers, which inject pages by title,
 * slug or alias (a stub titled with the entity's name, or each twin). The second pass reuses the page facts.
 */
export async function collapsePool(req: HybridRequest, rows: SearchResult[]): Promise<SearchResult[]> {
  if (!req.resolvedMode.collapse) return rows;
  req.collapseFacts ??= new Map();
  return collapseResults(req.engine, rows, {
    ...req.aliasHopOpts,
    facts: req.collapseFacts,
    prefetched: req.collapsePrefetch,
    onDecision: (d) => {
      if (d.twins + d.redirects + d.families + d.redirect_reads === 0) return;
      const prev = req.collapse ?? { twins: 0, redirects: 0, families: 0, redirect_reads: 0 };
      req.collapse = { twins: prev.twins + d.twins, redirects: prev.redirects + d.redirects, families: prev.families + d.families, redirect_reads: prev.redirect_reads + d.redirect_reads };
    },
  });
}

/** Record canonicals matched by an exact full-query alias so both thin-contact prior passes preserve them. */
export function recordFullQueryAliasHits(req: HybridRequest, lookup: AliasHopLookup | null): void {
  if (!lookup) return;
  const refs = aliasHopCanonicals(lookup, req.aliasHopOpts);
  if (refs.length === 0) return;
  req.fullQueryAliasKeys ??= new Set();
  for (const ref of refs) req.fullQueryAliasKeys.add(`${ref.source_id}:${ref.slug}`);
}

/** Record hygiene callbacks (verified non-stubs and full-query exact alias hits) per search request. */
export function aliasHopOptsWithHygiene(req: HybridRequest) {
  return {
    ...req.aliasHopOpts,
    onVerifiedNonStub: (pageId: number) => {
      req.verifiedNonStubPageIds ??= new Set();
      req.verifiedNonStubPageIds.add(pageId);
    },
    onFullQueryAliasHit: (sourceId: string, slug: string) => {
      req.fullQueryAliasKeys ??= new Set();
      req.fullQueryAliasKeys.add(`${sourceId}:${slug}`);
    },
  };
}

function rankPriorsCtx(req: HybridRequest) {
  return {
    facts: req.collapseFacts,
    verifiedNonStubPageIds: req.verifiedNonStubPageIds,
    fullQueryAliasKeys: req.fullQueryAliasKeys,
    type: req.opts?.type,
    types: req.opts?.types,
    sourceBoosts: req.searchOpts?.detail?.trim().toLowerCase() === 'high' ? undefined : req.searchOpts?.source_boosts,
  };
}

/** Rank priors (search.rank_priors, rank-priors.ts) on the reranked (or fused) order. */
export function prioritize(req: HybridRequest, rows: SearchResult[]): SearchResult[] {
  return req.resolvedMode.rank_priors ? applyRankPriors(rows, req.query, rankPriorsCtx(req)) : rows;
}

/** Post-identity-tier stub hygiene (GST-5496): demotes stubs injected/re-promoted after pass-1 rank priors. */
export function prioritizePostCollapse(req: HybridRequest, rows: SearchResult[]): SearchResult[] {
  return req.resolvedMode.rank_priors ? applyPostCollapseStubPriors(rows, req.query, rankPriorsCtx(req)) : rows;
}

/** Post-collapse stub prior (<1 when the row qualifies for stub demotion; 1 otherwise). */
export function postCollapseStubPrior(req: HybridRequest, row: SearchResult): number {
  return req.resolvedMode.rank_priors ? postCollapseStubPriorForRow(row, req.query, rankPriorsCtx(req)) : 1;
}

const CONVERSATION_SIBLING_MAX_PAGES = 20;
const CONVERSATION_SIBLING_CHUNKS_PER_PAGE = 6;
const CONVERSATION_SIBLING_MAX_DISPLACE = 8;

function pageKeyOf(r: Pick<SearchResult, 'slug' | 'source_id'>): string {
  return `${r.source_id ?? 'default'}:${r.slug}`;
}

/**
 * Synchronous zero-I/O readiness check before pre-rerank DB expansion (B2/B3).
 * Avoids extra getChunkWindows / embedding / orFill keyword round-trips when
 * balanced mode enables reranking by default on a keyless install (where
 * applyReranker immediately skips with no_key).
 */
function canExecuteReranker(rerankerOpts: RerankerOpts, fallbackModel: string): boolean {
  if (!rerankerOpts.enabled || rerankerOpts.topNIn <= 0) return false;
  if (rerankerOpts.rerankerFn) return true;
  try {
    const gw = requireConfig();
    const model = rerankerOpts.model ?? getRerankerModel() ?? fallbackModel;
    if (paidModelBlocked(model, 'rerank')) return false;
    return rerankerReadiness(model, gw.env ?? {}, { baseUrlOverrides: gw.base_urls ?? null }).ready;
  } catch { // silent-read-ok: unconfigured or unscoped gateway skips rerank with no_key inside applyReranker
    return false;
  }
}

/**
 * Bounded sibling-chunk expansion for multi-chunk `type === 'conversation'`
 * pages in the top fused pool (GST-6233 B2). Uses one batched, visibility-safe
 * `getChunkWindows` read (<= 6 chunks/page) and scores siblings in JS against
 * `queryEmbedding` to surface up to 1 best sibling per conversation page.
 */
async function expandConversationSiblings(
  req: HybridRequest,
  deduped: readonly SearchResult[],
  topNIn: number,
  queryEmbedding: Float32Array | null,
  embeddingColumn: string,
): Promise<SearchResult[]> {
  if (
    !queryEmbedding ||
    topNIn < 2 ||
    req.resolvedMode.diverse_pool_depth > 0 ||
    req.opts?.language ||
    req.opts?.symbolKind ||
    req.searchOpts.minTrust !== undefined ||
    req.searchOpts.suppressFlagged
  ) return [];
  const head = deduped.slice(0, topNIn);
  const existingChunkIds = new Map<number, Set<number>>();
  for (const r of head) {
    if (!Number.isSafeInteger(r.page_id) || r.page_id <= 0) continue;
    let ids = existingChunkIds.get(r.page_id);
    if (!ids) { ids = new Set(); existingChunkIds.set(r.page_id, ids); }
    ids.add(r.chunk_id);
  }
  const primaryByPageId = new Map<number, { row: SearchResult; rank: number }>();
  const requests: ChunkWindowRequest[] = [];
  for (let rank = 0; rank < head.length && requests.length < CONVERSATION_SIBLING_MAX_PAGES; rank++) {
    const r = head[rank]!;
    if (r.type !== 'conversation' || !Number.isSafeInteger(r.page_id) || r.page_id <= 0) continue;
    if (primaryByPageId.has(r.page_id)) continue;
    if ((existingChunkIds.get(r.page_id)?.size ?? 0) >= 2) continue;
    primaryByPageId.set(r.page_id, { row: r, rank });
    const hitIdx = Number.isSafeInteger(r.chunk_index) && r.chunk_index >= 0 ? r.chunk_index : 0;
    const from_index = hitIdx < CONVERSATION_SIBLING_CHUNKS_PER_PAGE ? 0 : hitIdx - 3;
    requests.push({
      page_id: r.page_id,
      from_index,
      to_index: from_index + CONVERSATION_SIBLING_CHUNKS_PER_PAGE - 1,
      priority: rank,
    });
  }
  if (requests.length === 0) return [];

  const chunkWindowOpts: ChunkWindowOpts = {
    ...(req.searchOpts.sourceIds && req.searchOpts.sourceIds.length > 0
      ? { sourceIds: req.searchOpts.sourceIds }
      : req.searchOpts.sourceId
        ? { sourceId: req.searchOpts.sourceId }
        : {}),
    ...(req.searchOpts.excludePrivate ? { excludePrivate: true } : {}),
    ...(requiresSafeChunks(req.searchOpts) ? { requireSafeChunks: true } : {}),
    chunkSources: req.searchOpts.detail === 'low' ? ['compiled_truth'] : ['compiled_truth', 'timeline', 'fenced_code'],
    maxRows: requests.length * CONVERSATION_SIBLING_CHUNKS_PER_PAGE,
  };

  let pages: ChunkWindowPage[];
  try {
    pages = await req.engine.getChunkWindows(requests, chunkWindowOpts);
  } catch { // silent-read-ok: optional sibling expansion degrades fail-closed to 1 chunk/page
    return [];
  }

  const candidatesByPage = new Map<number, SearchResult[]>();
  const siblingChunkIds: number[] = [];
  for (const page of pages) {
    if (page.type !== 'conversation') continue;
    const entry = primaryByPageId.get(page.page_id);
    if (!entry) continue;
    const primary = entry.row;
    if ((primary.source_id ?? 'default') !== page.source_id || primary.slug !== page.slug) continue;
    const existing = existingChunkIds.get(page.page_id);
    const rawCandidates: SearchResult[] = [];
    for (const chunk of page.chunks) {
      if (chunk.id === primary.chunk_id || existing?.has(chunk.id) || !chunk.chunk_text) continue;
      rawCandidates.push({
        ...primary,
        chunk_id: chunk.id,
        chunk_index: chunk.chunk_index,
        chunk_text: chunk.chunk_text,
        chunk_source: chunk.chunk_source as SearchResult['chunk_source'],
        rerank_score: undefined,
        rerank_score_kind: undefined,
        reranker_delta: undefined,
        keyword_hit: undefined,
        keyword_relaxed: undefined,
        keyword_fill: undefined,
        matched_alias: undefined,
      });
    }
    const allowed = filterExcludedRows(rawCandidates, req.operators);
    if (allowed.length === 0) continue;
    candidatesByPage.set(page.page_id, allowed);
    for (const c of allowed) siblingChunkIds.push(c.chunk_id);
  }
  if (siblingChunkIds.length === 0) return [];

  let embeddings: Map<number, Float32Array>;
  try {
    embeddings = await req.engine.getEmbeddingsByChunkIds(siblingChunkIds, embeddingColumn);
  } catch (err) { // silent-read-ok: optional sibling cosine scoring degrades cleanly to 1 chunk/page on transient read error
    rethrowCapabilityRefusal(err);
    return [];
  }

  const scored: Array<{ row: SearchResult; cosine: number; primaryRank: number }> = [];
  for (const [pageId, candidates] of candidatesByPage) {
    const primaryRank = primaryByPageId.get(pageId)!.rank;
    let best: { row: SearchResult; cosine: number } | undefined;
    for (const c of candidates) {
      const emb = embeddings.get(c.chunk_id);
      if (!emb) continue;
      const cos = cosineSimilarity(queryEmbedding, emb);
      if (!best || cos > best.cosine || (cos === best.cosine && c.chunk_index < best.row.chunk_index)) {
        best = { row: { ...c, cosine: cos }, cosine: cos };
      }
    }
    if (best) scored.push({ row: best.row, cosine: best.cosine, primaryRank });
  }
  scored.sort((a, b) => b.cosine - a.cosine || a.primaryRank - b.primaryRank);
  return scored.map((s) => s.row);
}

/** What the any-word read for the reranker's tail came back with; its failure is handled where its rows are used. */
export type RareLexRead = Promise<{ rows: SearchResult[] } | { error: unknown }>;

function rareLexApplies(req: HybridRequest, strictKeywordCount: number): boolean {
  return req.searchOpts.orFallback !== false
    && !hasCJK(req.query)
    && req.query.trim().split(/\s+/).length >= 2
    && strictKeywordCount < RARE_LEX_STRICT_THRESHOLD;
}

async function readRareLex(req: HybridRequest): RareLexRead {
  const baseOpts = { ...req.searchOpts, ...(req.opts?.useCache === false ? {} : { keywordTimeoutCache: true }) };
  try {
    return { rows: await trackSearchArm('keyword', () => req.engine.searchKeyword(req.lexicalQuery ?? req.query, { ...baseOpts, orFill: true })) };
  } catch (error) { // silent-read-ok: fetchRareLexCandidates reports it
    return { error };
  }
}

/**
 * Starts the any-word read `fetchRareLexCandidates` needs after a few strict hits as soon as those are known, so it
 * runs beside the vector arm. On a large brain it takes seconds with nothing in memory.
 */
export function startRareLexRead(req: HybridRequest, keywordResults: readonly SearchResult[]): RareLexRead | undefined {
  const strict = keywordResults.filter(r => !r.keyword_relaxed).length;
  if (strict === 0 || strict < keywordResults.length || !rareLexApplies(req, strict) || req.operators?.hasExclusions) return undefined;
  const rerankerOpts = resolveEffectiveRerankerOpts(req);
  if (!canExecuteReranker(rerankerOpts, rerankerOpts.model ?? req.resolvedMode.reranker_model)) return undefined;
  return withUrgentSearchConnections(() => readRareLex(req));
}

/**
 * Bounded rare-term lexical candidate retrieval for the reranker tail pool
 * when strict keyword hits are scarce (< 5) (GST-6233 B3). Never votes in RRF:
 * when strict == 0 reuses already-fetched rarity-ranked relaxed rows; when
 * 1 <= strict < 5 runs one visibility-safe `orFill` keyword read, or takes the
 * one `startRareLexRead` started.
 */
async function fetchRareLexCandidates(
  req: HybridRequest,
  strictKeywordCount: number,
  strictKeywordPageKeys: ReadonlySet<string>,
  relaxedKeywordCandidates: readonly SearchResult[],
  started?: RareLexRead,
): Promise<readonly SearchResult[]> {
  if (!rareLexApplies(req, strictKeywordCount)) return [];
  const stripKeylessFill = (r: SearchResult): SearchResult => {
    if (!r.keyword_fill) return r;
    const { keyword_fill: _dropFill, ...rest } = r;
    return rest;
  };
  if (relaxedKeywordCandidates.length > 0) return relaxedKeywordCandidates.map(stripKeylessFill);
  if (strictKeywordCount === 0 && !(req.operators?.hasExclusions && req.offset > 0 && req.operators.compiledOrFallbackQuery)) return [];
  if (req.operators?.hasExclusions && !req.operators.compiledOrFallbackQuery) return [];
  try {
    const found = async () => {
      const read = await (started ?? readRareLex(req));
      if ('error' in read) throw read.error;
      return read.rows;
    };
    const baseOpts = { ...req.searchOpts, ...(req.opts?.useCache === false ? {} : { keywordTimeoutCache: true }) };
    const raw = req.operators?.hasExclusions
      ? filterExcludedRows(
          await trackSearchArm('keyword', () => req.engine.searchKeyword(req.operators!.compiledOrFallbackQuery!, { ...baseOpts, orFallback: false })),
          req.operators,
        ).map((r) => ({ ...stripKeylessFill(r), keyword_relaxed: true as const }))
      : filterExcludedRows(await found(), req.operators).map(stripKeylessFill);
    return strictKeywordPageKeys.size > 0
      ? raw.filter((r) => !strictKeywordPageKeys.has(pageKeyOf(r)))
      : raw;
  } catch (err: unknown) {
    if (isDatetimeInputError(err)) throw err;
    rethrowCapabilityRefusal(err);
    const reason = isTimeoutError(err) || isKeywordSkippedAfterTimeout(err) ? 'timeout' : 'provider_error';
    pushDegraded(req.degraded, 'keyword_candidates_incomplete', reason);
    return [];
  }
}

/**
 * Assemble the reranker input pool (head <= topNIn + preserved tail) by
 * slotting bounded rare-term lexical candidates (<= 6) and top-cosine
 * conversation sibling chunks (up to 2 chunks/page) into free or bounded
 * tail slots without duplicating pages across head and tail.
 */
function sessionKeyOf(r: Pick<SearchResult, 'slug' | 'source_id'>): string {
  return `${r.source_id ?? 'default'}:${sessionPrefix(r.slug) ?? r.slug}`;
}

function rowIdentityKey(r: Pick<SearchResult, 'slug' | 'source_id' | 'chunk_id'>): string {
  return r.chunk_id > 0 ? `c:${r.chunk_id}` : `p:${pageKeyOf(r)}`;
}

/**
 * Cap pre-existing `type === 'conversation'` rows in the first `topNIn` slots
 * to at most 2 chunks per page, backfilling freed reranker slots from the
 * remaining fused pool while preserving excess chunks in the unscored tail.
 */
export function capConversationHead(deduped: SearchResult[], topNIn: number): SearchResult[] {
  if (topNIn <= 0 || deduped.length === 0) return deduped;
  const counts = new Map<string, number>();
  const head: SearchResult[] = [];
  const overflow: SearchResult[] = [];
  let cursor = 0;
  for (; cursor < deduped.length && head.length < topNIn; cursor++) {
    const r = deduped[cursor]!;
    if (r.type === 'conversation') {
      const k = pageKeyOf(r);
      const seen = counts.get(k) ?? 0;
      if (seen >= 2) {
        overflow.push(r);
        continue;
      }
      counts.set(k, seen + 1);
    }
    head.push(r);
  }
  if (overflow.length === 0) return deduped;
  return [...head, ...deduped.slice(cursor), ...overflow];
}

export function assembleRerankPool(
  deduped: SearchResult[],
  topNIn: number,
  siblingRows: readonly SearchResult[],
  relaxedPool: readonly SearchResult[],
  allowEgress: (row: SearchResult) => boolean,
  capSessions: boolean,
): { pool: SearchResult[]; newlyAdmittedRare: SearchResult[]; rerankHeadCount: number } {
  const effectiveSiblings = capSessions ? [] : siblingRows;
  if (topNIn <= 0) {
    return { pool: deduped, newlyAdmittedRare: [], rerankHeadCount: 0 };
  }

  // Keep any egress-denied promoted canonical rows out of the reranker head.
  const deniedPromoted: SearchResult[] = [];
  const baseList: SearchResult[] = [];
  for (const r of deduped) {
    if (r.supersession_promoted_from && !allowEgress(r)) deniedPromoted.push(r);
    else baseList.push(r);
  }

  const headSlice = baseList.slice(0, topNIn);
  const headKeys = new Set(headSlice.map(pageKeyOf));
  const tailSlice = baseList.slice(topNIn);
  const tailByPageKey = new Map<string, SearchResult>();
  const tailByRowKey = new Map<string, SearchResult>();
  for (const r of tailSlice) {
    const pk = pageKeyOf(r);
    if (!tailByPageKey.has(pk)) tailByPageKey.set(pk, r);
    tailByRowKey.set(rowIdentityKey(r), r);
  }

  // Co-retain superseded anchor pages P displaced into the tail when their promoted canonical T sits in head.
  const maxSharedTailDisplace = Math.floor(topNIn * RERANK_POOL_TAIL_CAP_RATIO);
  const freeAfterPrimary = Math.max(0, topNIn - baseList.length);
  const promotedCountInHead = headSlice.filter((r) => Boolean(r.supersession_promoted_from)).length;
  const sharedDisplaceCap = promotedCountInHead > 0
    ? Math.max(0, maxSharedTailDisplace - promotedCountInHead)
    : maxSharedTailDisplace;
  const coRetainedAnchors: SearchResult[] = [];
  const coRetainedKeys = new Set<string>();
  const anchorBudget = freeAfterPrimary + sharedDisplaceCap;
  for (const r of headSlice) {
    if (coRetainedAnchors.length >= anchorBudget) break;
    if (!r.supersession_promoted_from) continue;
    const anchorKey = `${r.source_id ?? 'default'}:${r.supersession_promoted_from}`;
    if (headKeys.has(anchorKey) || coRetainedKeys.has(anchorKey)) continue;
    const anchorInTail = tailByPageKey.get(anchorKey);
    if (!anchorInTail || !allowEgress(anchorInTail)) continue;
    coRetainedKeys.add(anchorKey);
    coRetainedAnchors.push(anchorInTail);
  }

  if (effectiveSiblings.length === 0 && relaxedPool.length === 0 && coRetainedAnchors.length === 0 && deniedPromoted.length === 0) {
    return { pool: deduped, newlyAdmittedRare: [], rerankHeadCount: topNIn };
  }

  const seenSessions = capSessions ? new Set(headSlice.map(sessionKeyOf)) : null;
  const remainingSharedDisplace = Math.max(0, sharedDisplaceCap - coRetainedAnchors.length);
  const maxRareDisplace = promotedCountInHead > 0 || coRetainedAnchors.length > 0
    ? Math.min(RARE_LEX_MAX_CANDIDATES, Math.floor(topNIn / 4), remainingSharedDisplace)
    : Math.min(RARE_LEX_MAX_CANDIDATES, Math.floor(topNIn / 4));
  const freeAfterAnchors = Math.max(0, topNIn - baseList.length - coRetainedAnchors.length);
  const rareBudget = Math.min(RARE_LEX_MAX_CANDIDATES, freeAfterAnchors + maxRareDisplace);
  const sessionSafeRelaxed = seenSessions
    ? relaxedPool.filter((r) => {
        const sk = sessionKeyOf(r);
        if (seenSessions.has(sk)) return false;
        seenSessions.add(sk);
        return true;
      })
    : relaxedPool;
  const rawRare = selectRareLexRerankCandidates({
    relaxedCandidates: sessionSafeRelaxed,
    existingPageKeys: new Set([...headKeys, ...coRetainedKeys]),
    maxCandidates: rareBudget,
  });
  const rareRows: SearchResult[] = [];
  const newlyAdmittedRare: SearchResult[] = [];
  for (const r of rawRare) {
    const existing = tailByRowKey.get(rowIdentityKey(r));
    const candidate = existing ?? r;
    if (!allowEgress(candidate)) continue;
    rareRows.push(candidate);
    if (!existing) newlyAdmittedRare.push(candidate);
  }

  const freeAfterRare = Math.max(0, topNIn - baseList.length - coRetainedAnchors.length - rareRows.length);
  const remainingDisplaceAfterRare = Math.max(0, remainingSharedDisplace - Math.max(0, rareRows.length - freeAfterAnchors));
  const baseSiblingDisplace = Math.min(
    CONVERSATION_SIBLING_MAX_DISPLACE,
    Math.floor(Math.max(0, topNIn - coRetainedAnchors.length - rareRows.length) / 5),
  );
  const siblingDisplaceCap = promotedCountInHead > 0 || coRetainedAnchors.length > 0
    ? Math.min(baseSiblingDisplace, remainingDisplaceAfterRare)
    : baseSiblingDisplace;
  const siblingBudget = Math.max(freeAfterRare, siblingDisplaceCap);
  const targetSiblings = Math.min(effectiveSiblings.length, siblingBudget);

  if (coRetainedAnchors.length === 0 && rareRows.length === 0 && targetSiblings === 0 && deniedPromoted.length === 0) {
    return { pool: deduped, newlyAdmittedRare: [], rerankHeadCount: topNIn };
  }

  const selectPrimaries = (count: number): SearchResult[] => {
    if (count >= headSlice.length) return headSlice.slice();
    let toDrop = headSlice.length - count;
    const dropped = new Set<number>();
    for (let i = headSlice.length - 1; i >= 0 && toDrop > 0; i--) {
      if (!headSlice[i]!.supersession_promoted_from) {
        dropped.add(i);
        toDrop--;
      }
    }
    for (let i = headSlice.length - 1; i >= 0 && toDrop > 0; i--) {
      if (!dropped.has(i)) {
        dropped.add(i);
        toDrop--;
      }
    }
    return headSlice.filter((_, i) => !dropped.has(i));
  };

  const extrasCount = coRetainedAnchors.length + rareRows.length + targetSiblings;
  const keptPrimaryCount = Math.min(baseList.length, Math.max(0, topNIn - extrasCount));
  const keptPrimaries = selectPrimaries(keptPrimaryCount);
  const keptPrimaryKeys = new Set(keptPrimaries.map(pageKeyOf));
  const remainingForSiblings = Math.max(0, topNIn - keptPrimaries.length - coRetainedAnchors.length - rareRows.length);
  const admittedSiblings = effectiveSiblings
    .filter((s) => keptPrimaryKeys.has(pageKeyOf(s)))
    .slice(0, remainingForSiblings);
  const extraPrimaries = Math.min(
    baseList.length - keptPrimaryCount,
    Math.max(0, topNIn - keptPrimaries.length - coRetainedAnchors.length - admittedSiblings.length - rareRows.length),
  );
  const finalPrimaries = extraPrimaries > 0
    ? selectPrimaries(keptPrimaryCount + extraPrimaries)
    : keptPrimaries;
  const survivingPromotedAncestors = new Set<string>();
  for (const r of finalPrimaries) {
    if (r.supersession_promoted_from) {
      survivingPromotedAncestors.add(`${r.source_id ?? 'default'}:${r.supersession_promoted_from}`);
    }
  }
  const survivingAnchors = coRetainedAnchors.filter((a) => survivingPromotedAncestors.has(pageKeyOf(a)));

  const head = [...finalPrimaries, ...survivingAnchors, ...admittedSiblings, ...rareRows];
  const headRowKeys = new Set(head.map(rowIdentityKey));
  const extraPageKeys = new Set([...survivingAnchors, ...rareRows].map(pageKeyOf));
  const headSessionKeys = capSessions ? new Set(head.map(sessionKeyOf)) : null;
  const tail = [
    ...baseList.filter((r) =>
      !headRowKeys.has(rowIdentityKey(r)) &&
      !extraPageKeys.has(pageKeyOf(r)) &&
      (!headSessionKeys || !headSessionKeys.has(sessionKeyOf(r))),
    ),
    ...deniedPromoted,
  ];
  return {
    pool: [...head, ...tail],
    newlyAdmittedRare,
    rerankHeadCount: deniedPromoted.length > 0 ? head.length : topNIn,
  };
}

/**
 * An inferred image query: the pictures, in the image arm's order (a reranker
 * reads text, which a picture has little of), take turns with the text rows.
 * The best text row leads when it is the page itself or holds every word of
 * the query; otherwise the best picture does.
 */
function placePicturesBeside(pool: SearchResult[], imageArm: readonly SearchResult[]): SearchResult[] {
  const place = new Map([...imageArm].reverse().map((r, i) => [pageKeyOf(r), imageArm.length - i]));
  const shownAsPicture = new Set(pool.filter(r => r.modality === 'image').map(pageKeyOf));
  const pictures = pool
    .filter(r => place.has(pageKeyOf(r)) && (r.modality === 'image' || !shownAsPicture.has(pageKeyOf(r))))
    .sort((a, b) => place.get(pageKeyOf(a))! - place.get(pageKeyOf(b))!);
  const text = pool.filter(r => r.modality !== 'image' || !place.has(pageKeyOf(r)));
  const lead = text[0];
  const textLeads = lead !== undefined && (lead.exact_lookup !== undefined || lead.alias_hit === true || (lead.keyword_hit === true && !lead.keyword_relaxed));
  return interleaveFusion(textLeads ? [text, pictures] : [pictures, text], r => `${pageKeyOf(r)}:${r.chunk_id}`);
}

/** Cross-encoder rerank (fail-open), then the relational-row pin; the W3 rerank gate grades the same candidates. */
export async function rerankAndPin(
  req: HybridRequest,
  deduped: SearchResult[],
  relationalList: SearchResult[],
  effectiveModality: ModalityMode,
  {
    exactLookupOpts,
    multimodal,
    subqueryCandidates,
    strictKeywordCount = RARE_LEX_STRICT_THRESHOLD,
    strictKeywordPageKeys = new Set<string>(),
    relaxedKeywordCandidates = [],
    rareLexRead,
    queryEmbedding = null,
    embeddingColumn = req.resolvedCol.name,
  }: {
    exactLookupOpts: ExactLookupOpts;
    multimodal: boolean;
    subqueryCandidates?: Map<string, string[]>;
    strictKeywordCount?: number;
    strictKeywordPageKeys?: ReadonlySet<string>;
    relaxedKeywordCandidates?: readonly SearchResult[];
    rareLexRead?: RareLexRead;
    queryEmbedding?: Float32Array | null;
    embeddingColumn?: string;
  },
) {
  const { engine, query, resolvedMode, degraded } = req;
  // v0.35.0.0+: cross-encoder reranker. Slots between dedup and slice so the
  // reranker sees the full candidate pool (its own topNIn caps how many
  // get sent upstream). Fail-open: any error returns deduped unchanged.
  //
  // Resolution: per-call SearchOpts.reranker overrides; otherwise pull
  // from the resolved mode bundle (tokenmax → enabled, others → disabled).
  // The resolved mode's fields already participate in knobsHash, so cache
  // rows naturally segregate by reranker config.
  const rerankerOpts = resolveEffectiveRerankerOpts(req);
  if (resolvedMode.subquery_fusion === 'max_rrf' && subqueryCandidates && subqueryCandidates.size > 1) {
    deduped = ensureSubqueryCoveragePool(deduped, subqueryCandidates, rerankerOpts.enabled ? rerankerOpts.topNIn : req.limit);
  }

  const s1 = req.decide?.policies.rerank;
  req.decide?.budget.anchor();
  let s1Failure: string | undefined;
  let s1Meta: RerankMeta | undefined;
  const rerankModel = rerankerOpts.model ?? resolvedMode.reranker_model;
  // Owner decision: the Jev reranker never receives a candidate from a source in
  // decide.egress.deny_sources; such a query keeps fused order (egress_denied).
  let egressDenied = rerankerOpts.enabled && rerankEgressDenied(req.modeInput.decide, rerankModel, deduped.slice(0, rerankerOpts.topNIn));
  if (egressDenied) { s1Failure = 'egress_denied'; pushDegraded(degraded, 'reranker_skipped', 'egress_denied'); }
  // The identity tiers' reads run alongside pre-rerank reads and the reranker call; sizeReturnPool
  // applies them after it. W3 rerank gate (no-op under `off`): grades a
  // read-only view of `deduped` with the same reads. The reranker's input is unchanged.
  const identityPending = readIdentityLookups(req, exactLookupOpts).then(l => ({ ...l, exactHits: filterExcludedRows(l.exactHits, req.operators) }));
  const gatePending = prepareRerankGate(req, { deduped, rerankerOpts, egressDenied, lookups: identityPending, multimodal });
  // Both promises are awaited only after the reranker call. A capability refusal that lands while it runs would
  // otherwise be an unhandled rejection (the process exits); the no-op catches keep it for the awaits below.
  identityPending.catch(() => undefined); // silent-read-ok: marks the rejection handled only; the same promise is awaited below and rethrows there
  gatePending.catch(() => undefined); // silent-read-ok: marks the rejection handled only; the same promise is awaited below and rethrows there

  const rerankerReady = !egressDenied && canExecuteReranker(rerankerOpts, rerankModel);
  let rerankInput = deduped;
  let effectiveTopNIn = rerankerOpts.topNIn;
  if (rerankerReady && effectiveModality !== 'image' && deduped.length > 0) {
    const cappedBase = capConversationHead(deduped, rerankerOpts.topNIn);
    const [siblingRows, relaxedPool] = await Promise.all([
      expandConversationSiblings(req, cappedBase, rerankerOpts.topNIn, queryEmbedding, embeddingColumn),
      fetchRareLexCandidates(req, strictKeywordCount, strictKeywordPageKeys, relaxedKeywordCandidates, rareLexRead),
    ]);
    const assembled = assembleRerankPool(
      cappedBase,
      rerankerOpts.topNIn,
      siblingRows,
      relaxedPool,
      (row) => !rerankEgressDenied(req.modeInput.decide, rerankModel, [row]),
      resolvedMode.diverse_pool_depth > 0,
    );
    rerankInput = assembled.pool;
    effectiveTopNIn = Math.min(rerankerOpts.topNIn, assembled.rerankHeadCount);
    if (rerankInput !== deduped && resolvedMode.subquery_fusion === 'max_rrf' && subqueryCandidates && subqueryCandidates.size > 1) {
      rerankInput = ensureSubqueryCoveragePool(rerankInput, subqueryCandidates, effectiveTopNIn);
    }
    if (rerankInput !== deduped && rerankEgressDenied(req.modeInput.decide, rerankModel, rerankInput.slice(0, effectiveTopNIn))) {
      rerankInput = deduped;
      egressDenied = true;
      s1Failure = 'egress_denied';
      pushDegraded(degraded, 'reranker_skipped', 'egress_denied');
    } else if (assembled.newlyAdmittedRare.length > 0) {
      const readPolicy = hasReadPolicy(req.searchOpts) ? req.searchOpts : undefined;
      await Promise.all([
        stampUnverifiedExtractions(engine, assembled.newlyAdmittedRare, readPolicy),
        applyGeneratedDemotion(engine, assembled.newlyAdmittedRare, query, {
          sourceId: req.searchOpts.sourceId,
          sourceIds: req.searchOpts.sourceIds,
          excludePrivate: req.searchOpts.excludePrivate,
          ...(req.searchOpts.beforeDate ? { beforeDate: req.searchOpts.beforeDate, beforeDateInclusive: req.searchOpts.beforeDateInclusive } : {}),
        }),
      ]);
      try {
        await applySupersedeDownrank(assembled.newlyAdmittedRare, engine, readPolicy);
      } catch (err) { // silent-read-ok: matches runPostFusionStages fail-open contract; records supersede_check_failed on degraded
        rethrowCapabilityRefusal(err);
        const reason = isTimeoutError(err) ? 'timeout' : 'provider_error';
        pushDegraded(degraded, 'supersede_check_failed', reason);
      }
    }
  }

  const deferredTopNOut = rerankerOpts.enabled && !egressDenied && rerankerOpts.topNOut !== null && rerankerOpts.topNOut > 0
    ? rerankerOpts.topNOut
    : null;

  // System One S1 (search/decide-stage.ts): Jev shadow scoring starts in
  // parallel; `on` mode writes receipts. Both are no-ops when the slot is off.
  const s1Shadow = startRerankShadow(req.decide, query, rerankInput.slice(0, rerankerOpts.enabled ? effectiveTopNIn : resolvedMode.reranker_top_n_in), rerankerOpts.timeoutMs ?? resolvedMode.reranker_timeout_ms);
  const reranked = rerankerOpts.enabled && !egressDenied && effectiveTopNIn > 0
    ? await applyReranker(query, rerankInput, {
        ...(rerankerOpts as any),
        topNIn: effectiveTopNIn,
        ...(deferredTopNOut !== null ? { topNOut: null } : {}),
        ...(s1?.effective === 'on' ? { timeoutMs: Math.max(1, Math.min(rerankerOpts.timeoutMs ?? resolvedMode.reranker_timeout_ms, req.decide!.budget.remaining())) } : {}),
        onSkip: (reason: RerankSkipReason) => { s1Failure = reason; pushDegraded(degraded, 'reranker_skipped', reason); },
        onFailure: (reason: RerankFailedReason) => { s1Failure = reason; pushDegraded(degraded, 'rerank_failed', reason); },
        onPassThrough: (reason: RerankPassThroughReason) => {
          pushDegraded(degraded, 'rerank_passthrough', reason);
          // Chain a per-call callback if the caller supplied one.
          (rerankerOpts as { onPassThrough?: (r: RerankPassThroughReason) => void }).onPassThrough?.(reason);
        },
        onMeta: (m: RerankMeta) => { s1Meta = m; req.rerankMeta = { model_resolved: m.model_resolved }; },
      })
    : rerankInput;
  const didRerank = reranked !== rerankInput;
  const gate = await gatePending;
  const rerankGate: RerankGateMeta | undefined = gate.meta
    ? egressDenied && gate.meta.eligible
      ? { mode: gate.meta.mode, candidates: gate.meta.candidates, would_skip: false, provider_called: false, eligible: false, ineligible_reason: 'egress_denied' }
      : gate.meta.eligible
        ? { ...gate.meta, provider_called: s1Failure !== 'no_key' }
        : gate.meta
    : undefined;
  if (s1 && rerankerOpts.enabled) recordRerankReceipts(req.decide, query, reranked.slice(0, effectiveTopNIn).filter((r) => s1Failure !== undefined || r.rerank_score !== undefined), s1Meta, s1Failure);
  if (s1Shadow) await s1Shadow(reranked);
  // Fail-open keeps original `deduped` untouched; on rerank success, immediately
  // collapse multi-chunk conversation pages back to their single highest-reranked
  // chunk before feedback, relational pinning, temporal date boost, and budget.
  const dedupedPostRerank = didRerank ? dedupConversationChunks(reranked) : deduped;
  const postRerank = didRerank && deferredTopNOut !== null
    ? dedupedPostRerank.slice(0, deferredTopNOut)
    : dedupedPostRerank;
  const ordered = await applyFeedbackStage(engine, postRerank, { reranked: didRerank, ...(req.searchOpts.beforeDate ? { beforeDate: req.searchOpts.beforeDate } : {}) });

  // Ranker wave (R1 receipt) — relational-arm rows bypass reranker DEMOTION:
  // re-pinned above the reranked text rows in fused order, bounded by
  // `relational_rerank_pin` (0 = off). Only when the reranker actually
  // reordered (applyReranker returns its input on every fail-open path; fused
  // order already carries the arm) and never for image modality (the arm is
  // not fused there). Contract + tie policy: relational-rerank-pin.ts.
  let relationalRerankPin: RelationalRerankPinDecision | undefined;
  const rerankPinned = didRerank && effectiveModality !== 'image'
    ? pinRelationalRows(ordered, relationalList, { max: resolvedMode.relational_rerank_pin, fusedOrder: deduped, onPin: (d) => { relationalRerankPin = d; } })
    : ordered;
  const identityLookups = await identityPending;
  recordFullQueryAliasHits(req, identityLookups.alias);
  const prioritized = prioritize(req, rerankPinned);
  const temporalOrdered = didRerank && effectiveModality !== 'image'
    ? applyTemporalDateBoost(prioritized, query, { reranked: true })
    : prioritized;
  return { rerankPinned: temporalOrdered, relationalRerankPin, rerankGate, identityLookups };
}

/** Alias hop + exact-lookup tier, evidence stamp, adaptive return, autocut and the relational evidence slot. */
export async function sizeReturnPool(
  req: HybridRequest,
  { rerankPinned, deduped, relationalList, effectiveModality, imageArm, identityLookups }: {
    rerankPinned: SearchResult[]; deduped: SearchResult[];
    relationalList: SearchResult[]; effectiveModality: ModalityMode;
    /** The image arm's rows, when it ran. */
    imageArm?: readonly SearchResult[];
    /** Lookups rerankAndPin read alongside the reranker: applied here, never re-read. */
    identityLookups: IdentityLookups;
  },
) {
  const { engine, query, opts, resolvedMode, cfgForColumn, limit, offset, suggestions, aliasHopOpts } = req;
  // T3 — free-text alias hop. Applied AFTER rerank so a query that is a page's
  // declared chosen name reliably surfaces that page regardless of how the
  // reranker scored body chunks. Fail-open on pre-v110 brains.
  const preExact = filterExcludedRows(await applyAliasHopLookup(engine, rerankPinned, identityLookups.alias, aliasHopOptsWithHygiene(req)), req.operators);

  // #1663 — structural exact-lookup tier: a query that IS a page identity
  // (slug / exact normalized title) gets that page at rank-1 regardless of
  // how the scorers ranked body chunks. Supersession-filtered inside; reuses
  // the already-fetched title arm (no extra queries); pure no-op for
  // non-lookup-shaped queries. Runs after the alias hop so all three
  // identity surfaces (alias, slug, title) share the same injection shape.
  const aliasHopped = prioritizePostCollapse(req, await collapsePool(req, filterExcludedRows(applyExactLookupHits(preExact, identityLookups.exactHits), req.operators)));

  // T4 — stamp evidence + create_safety so the agent's don't-duplicate
  // decision keys off WHY a page matched, not a raw blended score. Stamp on
  // the full alias-hopped set before any adaptive trim so the kept results
  // carry evidence regardless of where the cap lands.
  stampEvidence(aliasHopped, { cosineFloor: resolvedMode.evidence_cosine_floor });
  // System One S3 evidence gate (no-op when the slot is off): prunes, never reorders.
  const evidenced = await applyEvidenceGate(req.decide, query, aliasHopped);
  const gated = imageArm && !explicitCrossModal(opts) ? placePicturesBeside(evidenced, imageArm) : evidenced;

  // v0.42 — intent-aware adaptive return-sizing (opt-in, default off). Trim
  // the ranked candidate set to an intent-driven cap BEFORE the limit slice,
  // and only on the first page (offset===0) — paginating a confidence-gated
  // set is incoherent, so paginated calls fall through to the fixed limit.
  // Runs on the alias-hopped set so an alias-injected page (top-of-organic)
  // survives the trim.
  const adaptiveCfg = resolveAdaptiveReturn(
    opts?.adaptiveReturn,
    adaptiveReturnFromConfig(cfgForColumn as Record<string, unknown> | null),
  );
  let returnPool = gated;
  let adaptiveDecision: AdaptiveReturnDecision | undefined;
  if (adaptiveCfg.enabled && offset === 0) {
    // 2026-08 fix wave (E5c): AdaptiveQueryIntent now equals the full
    // QueryIntent union, so the classifier's intent passes through unchanged
    // ('concept' → otherMax, the breadth cap). The cache key folds this SAME
    // intent class (ari= in knobsHash v=27) so cross-intent rows never serve.
    const r = applyAdaptiveReturn(gated, suggestions.intent, adaptiveCfg);
    returnPool = r.kept;
    adaptiveDecision = r.decision;
  }

  // v0.42.3.0 — autocut (score-discontinuity result-sizing). OFF in every mode bundle (rule
  // R2: it dropped relevant hits on multi-part questions); `autocut: true` or `search.autocut
  // true` turns it on (resolvedMode.autocut, resolved per-call > config > bundle). Cuts the ranked set at the largest
  // cross-encoder rerank-score cliff, BEFORE the limit slice, first page only.
  // Runs AFTER adaptive-return so an agent-forced intent cap composes (both are
  // trim-only with never-empty failsafes). The reranker scored the full
  // returned set (mode.ts D4: top_n_in = searchLimit), so there is no un-scored
  // tail to wrongly drop; applyAutocut additionally no-ops when <2 items carry
  // a finite rerank_score (covers the fail-open reranker path, where
  // applyReranker returns RRF order with no scores). jumpRatio + minKeep come
  // from the resolved mode (config `search.autocut_jump` /
  // `search.autocut_min_keep` > bundle); minKeep stays the never-empty
  // failsafe (default 1 — raising it floors the cut for operators whose
  // reranker score curves decay without a dramatic cliff).
  // Eval capture hook (plan D24): fires HERE, immediately before applyAutocut,
  // with the exact `returnPool` autocut is about to cut — post alias-hop /
  // exact-lookup / adaptive-return, including their unscored injected rows.
  // Firing right after the reranker (the original placement) captured a pool
  // that was NOT autocut's input, so the replay could not reproduce the live
  // decisions byte-for-byte.
  if (opts?.onRerankPool) {
    try { opts.onRerankPool(returnPool, deduped); } catch { /* eval hook must never break search */ }
  }

  let autocutDecision: AutocutDecision | undefined;
  if (resolvedMode.autocut && offset === 0) {
    const r = applyAutocut(
      returnPool,
      // Pinned relational rows are excluded from the cliff math (low scores by
      // construction) and preserved below — text-row autocut is unchanged.
      // System One rubric scores are level indices, not a calibrated cliff signal.
      (x) => (x.relational_pinned || x.rerank_score_kind === 'rubric' ? undefined : x.rerank_score),
      // v0.46.15 (#1863): minTopScore is the weak-top floor — below it the
      // cliff signal is untrustworthy and autocut no-ops. #3621: minKeep is
      // now the configured floor instead of the hardcoded 1.
      {
        enabled: true,
        jumpRatio: resolvedMode.autocut_jump,
        minKeep: resolvedMode.autocut_min_keep,
        minTopScore: resolvedMode.autocut_min_top,
      },
      // Preserve alias-hop matches (exact and qualified): applyAliasHop injects the canonical
      // page AFTER reranking, so it has no rerank_score. Without this it would
      // be dropped whenever autocut cuts on the scored set (Codex P1).
      // #1663: same guarantee for structural exact-lookup tier hits (slug /
      // exact-title identity matches also arrive post-rerank, unscored).
      (x) => x.alias_hit === true || x.qualified_alias_hit === true || x.exact_lookup !== undefined || x.relational_pinned === true,
    );
    returnPool = r.kept;
    autocutDecision = r.decision;
  }

  // #3995 — guaranteed page-1 relational evidence. A fired arm's answer is
  // often lexically unrecoverable (unverified entity stub, single-arm RRF
  // score), so its fused row can land beyond the limit slice on multi-arm
  // corpora, and autocut's preserve predicate only covers alias hits — the
  // relational row (no rerank_score) is exactly what a cut drops. Promote the
  // fused row into the page-1 window, or re-inject the arm's top candidate
  // when it was dropped entirely. First page only; pure no-op otherwise.
  let relationalSlotDecision: RelationalEvidenceSlotDecision | undefined;
  if (relationalList.length > 0 && effectiveModality !== 'image') {
    const r = ensureRelationalEvidenceSlot(returnPool, relationalList, limit, offset, {
      cosineFloor: resolvedMode.evidence_cosine_floor,
    }, resolvedMode.relational_chain_slots);
    returnPool = r.pool;
    relationalSlotDecision = r.decision;
  }
  return { returnPool, adaptiveDecision, autocutDecision, relationalSlotDecision };
}

/** Main return path: slice, token budget, content flags, meta. */
export async function finalizeHybridResults(
  req: HybridRequest,
  returnPool: SearchResult[],
  { relaxedDropped, adaptiveDecision, autocutDecision, relationalSlotDecision, relationalRerankPin, keywordArmConfidence, metadataBoostGate, rerankGate }: {
    relaxedDropped: number;
    adaptiveDecision: AdaptiveReturnDecision | undefined;
    autocutDecision: AutocutDecision | undefined;
    relationalSlotDecision: RelationalEvidenceSlotDecision | undefined;
    relationalRerankPin: RelationalRerankPinDecision | undefined;
    keywordArmConfidence: KeywordArmConfidenceDecision | undefined;
    metadataBoostGate: MetadataBoostGateDecision;
    rerankGate: RerankGateMeta | undefined;
  },
): Promise<SearchResult[]> {
  const { engine, opts, resolvedMode, resolvedCol, limit, offset, suggestions, detailResolved, degraded } = req;
  const sliced = returnPool.slice(offset, offset + limit);
  opts?.explainTarget?.observe('limit_slice', sliced);
  // v0.32.3 search-lite: budget enforcement at the main return path.
  // hybridSearchCached used to be the only place this fired; now bare
  // hybridSearch enforces it too so eval-replay + eval-longmemeval see
  // the same budget behavior as the production query op.
  const { results: budgeted, meta: budgetMeta } = enforceTokenBudget(sliced, resolvedMode.tokenBudget);
  opts?.explainTarget?.observe('token_budget', budgeted);
  await stampContentFlags(engine, budgeted, req.searchOpts);
  req.lastResultsCount = budgeted.length;
  req.lastRank1Score = budgeted[0] ? (budgeted[0].base_score ?? budgeted[0].score) : undefined;
  stampBudgetStage(degraded, budgetMeta);
  emitHybridMeta(req, {
    vector_enabled: true,
    detail_resolved: detailResolved,
    expansion_applied: req.expansionApplied,
    intent: suggestions.intent,
    mode: resolvedMode.resolved_mode,
    embedding_column: resolvedCol.name,
    degraded: [...degraded],
    retrieved_count: sliced.length,
    ...(resolvedMode.tokenBudget && resolvedMode.tokenBudget > 0
      ? { token_budget: budgetMeta }
      : {}),
    ...(req.vectorPoolUnderfill ? { vector_pool_underfilled: req.vectorPoolUnderfill } : {}),
    ...(relaxedDropped > 0 ? { relaxed_dropped: relaxedDropped } : {}),
    ...(adaptiveDecision ? { adaptive_return: adaptiveDecision } : {}),
    ...(autocutDecision ? { autocut: autocutDecision } : {}),
    ...(relationalSlotDecision ? { relational_evidence_slot: relationalSlotDecision } : {}),
    ...(relationalRerankPin ? { relational_rerank_pin: relationalRerankPin } : {}),
    ...(keywordArmConfidence ? { keyword_arm_confidence: keywordArmConfidence } : {}),
    metadata_boost_gate: metadataBoostGate,
    ...(rerankGate ? { rerank_gate: rerankGate } : {}),
    ...(req.cosineRescore ? { cosine_rescore: req.cosineRescore } : {}),
  });
  return budgeted;
}
