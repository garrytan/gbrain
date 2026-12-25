/**
 * hybridSearch pipeline stages (refactor wave 1, W4 hybrid): the two keyword-only return paths (no embedding provider; every vector arm empty).
 * Each stage reads the resolved request (HybridRequest, request.ts) and
 * writes its per-request accumulators only as `req.<field>`.
 */
import { rethrowCapabilityRefusal } from '../../engine-capability-refusal.ts';
import { type HybridRequest, applyIdentityBoosts, emitHybridMeta } from './request.ts';
import type { LexicalArms } from './arms.ts';
import { applyFeedbackStage } from '../feedback-boost.ts';
import { type PostFusionOpts, PRE_FUSION_POOL_FLOOR, RRF_K, rrfFusionWeighted, runPostFusionStages, stampContentFlags, stampUnverifiedExtractions } from '../hybrid.ts';
import { type RelationalEvidenceSlotDecision, ensureRelationalEvidenceSlot } from '../relational-recall.ts';
import type { SearchResult } from '../../types.ts';
import type { FusionListEntry } from '../fusion-lists.ts';
import { subqueryMaxRrfFusion } from '../subquery-rrf.ts';
import { applyAliasHopLookup } from '../alias-hop.ts';
import { applyExactLookupHits } from '../exact-lookup.ts';
import { type IdentityLookups, readIdentityLookups } from './rerank-gate.ts';
import { dedupResults, segmentRegions } from '../dedup.ts';
import { enforceTokenBudget } from '../token-budget.ts';
import { isTimeoutError, pushDegraded, stampBudgetStage } from './degraded.ts';
import { markKeywordHits, stampEvidence } from '../evidence.ts';
import { applyEvidenceGate, gateFillRows } from '../decide-stage.ts';
import { isKeywordSkippedAfterTimeout } from '../../postgres-engine/keyword-timeout-cache.ts';
import { aliasHopOptsWithHygiene, collapsePool, postCollapseStubPrior, prioritize, prioritizePostCollapse, recordFullQueryAliasHits } from './rank.ts';
import { readGeneratedPages } from '../provenance-demotion.ts';
import { warnOncePerProcess } from '../../utils.ts';
import { hasCJK } from '../../cjk.ts';
import { keywordTier, MATCHED_TERM_WEIGHT } from '../cjk-keyword-sql.ts';
import { clampSearchLimit } from '../../engine.ts';
import { searchLimitCap } from '../eval-pool-depth.ts';
import { filterExcludedRows } from '../query-operators.ts';
import { splitTitleFusionEntries } from '../fusion-lists.ts';
import { trackSearchArm } from '../outcome-telemetry.ts';
import { paidCallsAreOff } from '../../paid-calls-off.ts';

const pagesOf = (r: SearchResult) => [r.slug, ...(r.collapsed ?? []).map(c => c.slug), ...(r.redirect_to ? [r.redirect_to] : [])].map(slug => `${r.source_id ?? 'default'}:${slug}`);

/**
 * GST-4141: the CJK keyword arm's tiered rows score `MATCHED_TERM_WEIGHT * tier` plus a term-frequency part below one
 * tier, so a full match outranks a partial one. The boost stages multiply the whole score, which let a recent partial
 * match overtake an older full match, and as the pool grew with the offset a page moved across a page boundary and was
 * returned twice. The stages now see only the part within the tier (each row's base_score keeps the arm's score); the
 * tier is added back after them over that part squashed below one tier, so boosts reorder rows within a tier only.
 * Null when the rows are not one tiered statement's own rows (a fused list carries rank scores and no tier).
 */
function separateKeywordTiers(rows: SearchResult[]): Map<SearchResult, number> | null {
  const tiers = new Map<SearchResult, number>();
  for (const r of rows) {
    const tier = keywordTier(r);
    if (tier === undefined) return null;
    tiers.set(r, tier);
  }
  for (const r of rows) {
    r.base_score ??= r.score;
    r.score = Math.max(0, r.score - MATCHED_TERM_WEIGHT * tiers.get(r)!);
  }
  return tiers;
}

function rejoinKeywordTier(r: SearchResult, tier: number | undefined): number {
  if (tier === undefined) return r.score;
  const within = Math.max(0, r.score);
  return MATCHED_TERM_WEIGHT * tier + (MATCHED_TERM_WEIGHT - 1) * within / (within + MATCHED_TERM_WEIGHT - 1);
}

/**
 * The keyless path's row stages, from the arms' rows to the pool the evidence
 * gate reads. `held` is empty for the request's own rows. The any-word fill
 * (GST-2762) calls it again with the page so far as `held`, so its rows pass
 * the same stages and never repeat a held page.
 */
async function keylessRowStages(
  req: HybridRequest,
  { keywordResults, titleResults }: LexicalArms,
  identity: Promise<IdentityLookups>,
  relationalList: SearchResult[],
  postFusionOpts: PostFusionOpts,
  held: SearchResult[],
  temporalList: SearchResult[] = [],
): Promise<SearchResult[]> {
  const { engine, opts, resolvedMode, ctBoost } = req;
  // v0.43 — fuse the relational arm with keyword so typed-edge answers
  // survive on the no-embedding-provider path (the relational win is most
  // valuable exactly when vector is unavailable). The title arm fuses here
  // too — an exact-title lookup on a keyless install is precisely where
  // chunk-grain keyword FTS alone fails (D1).
  // issue #160: stamp unverified stubs BEFORE fusion so the compiled-truth
  // boost skips them (flag survives fusion's result spread).
  await stampUnverifiedExtractions(engine, [...keywordResults, ...titleResults, ...relationalList, ...temporalList], req.searchOpts);
  let noEmbedResults = keywordResults;
  const trace = held.length ? undefined : opts?.explainTarget;
  if (trace) {
    trace.observe('arm:keyword', keywordResults);
    trace.observe('arm:title', titleResults);
    trace.observe('arm:relational', relationalList);
    if (temporalList.length > 0) trace.observe('arm:temporal_date', temporalList);
  }
  if (relationalList.length > 0 || titleResults.length > 0 || temporalList.length > 0) {
    const fk = opts?.rrfK ?? RRF_K;
    const noEmbedLists: FusionListEntry[] = [{ list: keywordResults, k: fk, arm: 'keyword' }];
    noEmbedLists.push(...splitTitleFusionEntries(titleResults, keywordResults, fk, resolvedMode.supersession_promote));
    if (relationalList.length > 0) noEmbedLists.push({ list: relationalList, k: fk, arm: 'relational' });
    if (temporalList.length > 0) noEmbedLists.push({ list: temporalList, k: fk, arm: 'temporal_date' });
    noEmbedResults = rrfFusionWeighted(noEmbedLists, ctBoost, opts?.explain === true || trace !== undefined);
  }
  let pageBlock: Map<string, number> | undefined;
  if (noEmbedResults.length > 0) {
    const generatedRead = readGeneratedPages(engine, noEmbedResults);
    const tiers = separateKeywordTiers(noEmbedResults);
    // GST-4141: tiered rows are re-sorted one block of the arm's order (perArmPoolLimit's floor) at a time, so a deeper
    // page, whose pool holds more blocks, ranks the earlier blocks exactly as a shallower page did: no page repeats.
    const blockRows = Math.max(PRE_FUSION_POOL_FLOOR, resolvedMode.diverse_pool_depth);
    const block = new Map(tiers ? noEmbedResults.map((r, i) => [r, Math.floor(i / blockRows)]) : []);
    const blockOf = (r: SearchResult) => block.get(r) ?? 0;
    const anchorTierBySlug = new Map<string, { tier: number; block: number }>();
    if (tiers) {
      pageBlock = new Map();
      for (const [r, b] of block) {
        if (!pageBlock.has(pagesOf(r)[0]!)) pageBlock.set(pagesOf(r)[0]!, b);
        const slugKey = `${r.source_id ?? 'default'}:${r.slug}`;
        const t = tiers.get(r);
        if (t !== undefined && !anchorTierBySlug.has(slugKey)) anchorTierBySlug.set(slugKey, { tier: t, block: b });
      }
    }
    await runPostFusionStages(engine, noEmbedResults, held.length > 0 ? { ...postFusionOpts, supersessionHeldCount: held.length } : postFusionOpts, req.degraded);
    if (tiers) {
      for (const r of noEmbedResults) {
        if (!r.supersession_promoted_from) continue;
        const inherited = anchorTierBySlug.get(`${r.source_id ?? 'default'}:${r.supersession_promoted_from}`);
        if (!inherited) continue;
        const curTier = tiers.get(r);
        tiers.set(r, curTier === undefined ? inherited.tier : Math.max(curTier, inherited.tier));
        const curBlock = block.get(r);
        block.set(r, curBlock === undefined ? inherited.block : Math.min(curBlock, inherited.block));
        if (pageBlock) {
          const pk = pagesOf(r)[0]!;
          const curPageBlock = pageBlock.get(pk);
          pageBlock.set(pk, curPageBlock === undefined ? inherited.block : Math.min(curPageBlock, inherited.block));
        }
      }
    }
    await applyIdentityBoosts(req, noEmbedResults, generatedRead);
    noEmbedResults.sort((a, b) => blockOf(a) - blockOf(b) || b.score - a.score);
    noEmbedResults = await applyFeedbackStage(engine, noEmbedResults, { reranked: false, ...(req.searchOpts.beforeDate ? { beforeDate: req.searchOpts.beforeDate } : {}) });
    if (tiers) {
      for (const r of noEmbedResults) r.score = rejoinKeywordTier(r, tiers.get(r));
      // Stable: the feedback order holds within each tier of each block.
      noEmbedResults.sort((a, b) => blockOf(a) - blockOf(b) || (tiers.get(b) ?? 0) - (tiers.get(a) ?? 0));
    }
  }
  // T3/T4 — alias hop + evidence stamp even without an embedding provider
  // (the named-thing fix is most valuable exactly when vector is unavailable).
  trace?.observe('fused', noEmbedResults);
  // Dedup and collapse see the held rows, so a fill row that repeats, redirects to or copies a held page folds away; only rows that touch no held page go on.
  const heldPages = new Set(held.flatMap(pagesOf));
  const own = (rows: SearchResult[]) => held.length ? rows.filter(r => !pagesOf(r).some(k => heldPages.has(k))) : rows;
  const pooled = held.length ? [...held, ...noEmbedResults] : noEmbedResults;
  // Dedup, collapse and the priors re-sort by score; a stable sort puts each row back in its block. An identity row (the
  // exact-lookup tier or the alias hop, which find it at any depth) stays ahead of every block.
  const blockAt = (r: SearchResult) => r.exact_lookup || r.alias_hit || r.qualified_alias_hit ? -1 : pageBlock!.get(pagesOf(r)[0]!) ?? 0;
  const inBlocks = (rows: SearchResult[]) => pageBlock ? rows.sort((a, b) => blockAt(a) - blockAt(b)) : rows;
  const { alias: aliasLookup, exactHits } = await identity;
  recordFullQueryAliasHits(req, aliasLookup);
  const noEmbedDeduped = inBlocks(prioritize(req, own(await collapsePool(req, dedupResults(pooled, { regions: await segmentRegions(engine, pooled), collapseTemplateEchoes: resolvedMode.supersession_promote })))));
  trace?.observe('deduped', noEmbedDeduped);
  const noEmbedPreExact = filterExcludedRows(await applyAliasHopLookup(engine, noEmbedDeduped, aliasLookup, aliasHopOptsWithHygiene(req)), req.operators);
  // #1663 — structural exact-lookup tier (slug / exact-title identity).
  const noEmbedExact = filterExcludedRows(own(applyExactLookupHits(noEmbedPreExact, exactHits)), req.operators);
  const noEmbedCollapsed = own(await collapsePool(req, held.length ? [...held, ...noEmbedExact] : noEmbedExact));
  let noEmbedHopped: SearchResult[];
  if (pageBlock) {
    // GST-4141: keep block-stable pagination intact across shallow and deep offsets.
    // Non-stub identity rows lead in block -1; demoted identity stubs live in a dedicated
    // offset-invariant block (0.5: after block 0 organic rows, before block 1 organic rows,
    // ordered deterministically by source+slug) so a deeper offset fetching their organic
    // block never moves them across blocks or repeats/skips neighboring rows.
    const byBlock = new Map<number, SearchResult[]>();
    const demotedIdentity: SearchResult[] = [];
    for (const r of inBlocks(noEmbedCollapsed)) {
      const isIdentity = !!(r.exact_lookup || r.alias_hit || r.qualified_alias_hit);
      const stubPrior = isIdentity ? postCollapseStubPrior(req, r) : 1;
      if (isIdentity && stubPrior < 1) {
        const effectivePrior = r.rank_prior != null ? Math.min(r.rank_prior, stubPrior) : stubPrior;
        demotedIdentity.push({ ...r, rank_prior: effectivePrior, score: r.score * effectivePrior });
        continue;
      }
      const b = isIdentity ? -1 : (pageBlock.get(pagesOf(r)[0]!) ?? 0);
      const list = byBlock.get(b);
      if (list) list.push(r); else byBlock.set(b, [r]);
    }
    if (demotedIdentity.length > 0) {
      demotedIdentity.sort((a, b) =>
        (a.source_id ?? 'default').localeCompare(b.source_id ?? 'default') || a.slug.localeCompare(b.slug));
      byBlock.set(0.5, demotedIdentity);
    }
    noEmbedHopped = [...byBlock.keys()]
      .sort((a, b) => a - b)
      .flatMap(b => (b < 0 || b === 0.5 ? byBlock.get(b)! : prioritizePostCollapse(req, byBlock.get(b)!)));
  } else {
    noEmbedHopped = prioritizePostCollapse(req, noEmbedCollapsed);
  }
  stampEvidence(noEmbedHopped, { cosineFloor: resolvedMode.evidence_cosine_floor, vectorRan: false });
  return noEmbedHopped;
}

/**
 * GST-2762: on a brain with no embedding provider, a first page the all-words
 * rows leave short is filled with pages that hold only some of the words. The
 * fill rows come from the keyword arm's own statement (SearchOpts.orFill), go
 * through keylessRowStages behind the page so far and through the evidence
 * gate's request (gateFillRows), and are returned to be appended: scored at or
 * below the page's lowest row, marked keyword_fill, never more than the empty
 * slots. A failed fetch or a check that did not judge them adds nothing and
 * reports keyword_candidates_incomplete. Only callers that pass
 * HybridSearchOpts.anyWordFill (the search and query operations) get it.
 *
 * Invariant (pinned by the property tests in test/search/keyless-any-word-fill.test.ts):
 * with the fill on, the response begins with exactly the rows the fill-off
 * response returns, here and at the search and query operations (chooseFill in
 * ops/search.ts), and a fill row passes every stage a normal row passes,
 * visibility and source scope included.
 */
async function anyWordFill(req: HybridRequest, lexical: LexicalArms, identity: Promise<IdentityLookups>, postFusionOpts: PostFusionOpts, pool: SearchResult[]): Promise<SearchResult[]> {
  const { engine, query, opts, limit, offset, degraded, searchOpts } = req;
  const { earlyModality, keywordResults } = lexical;
  const room = limit - pool.length;
  // Only a caller that asked gets the fill, and a Chinese, Japanese or Korean question has no any-word form: its keyword arm already matches term by term.
  if (opts?.anyWordFill !== true || hasCJK(query)) return [];
  if (opts?.decide?.keywordOnly || offset > 0 || room <= 0 || earlyModality === 'image') return [];
  if (keywordResults.length === 0 || keywordResults.some(r => r.keyword_relaxed) || keywordResults.length >= (searchOpts.limit ?? Infinity)) return [];
  const heldPages = new Set(pool.flatMap(pagesOf));
  let candidates: SearchResult[];
  if (req.operators?.hasExclusions && !req.operators.compiledOrFallbackQuery) return [];
  try {
    const baseFillOpts = { ...searchOpts, ...(opts?.useCache === false ? {} : { keywordTimeoutCache: true }) };
    const anyWord = req.operators?.hasExclusions
      ? filterExcludedRows(
          await trackSearchArm('keyword', () => engine.searchKeyword(req.operators!.compiledOrFallbackQuery!, { ...baseFillOpts, orFallback: false })),
          req.operators,
        ).map(r => ({ ...r, keyword_relaxed: true as const, keyword_fill: true as const }))
      : await trackSearchArm('keyword', () => engine.searchKeyword(req.lexicalQuery ?? query, { ...baseFillOpts, orFill: true }));
    // Pages the keyword arm returned are left out, the rest fit the arm's limit, each scored below the arm's lowest row.
    const armPages = new Set(keywordResults.map(r => r.page_id));
    const floor = Math.min(...keywordResults.map(r => r.score));
    const top = Math.max(...anyWord.map(r => r.score));
    candidates = anyWord.filter(r => r.keyword_fill === true && !armPages.has(r.page_id)).slice(0, clampSearchLimit(searchOpts.limit, 20, searchLimitCap()) - keywordResults.length)
      .map(r => ({ ...r, score: floor * 0.5 * (top > 0 ? r.score / top : 1) })).filter(r => !heldPages.has(pagesOf(r)[0]!));
  } catch (err) {
    if (req.searchOpts?.beforeDate) rethrowCapabilityRefusal(err);
    pushDegraded(degraded, 'keyword_candidates_incomplete', isTimeoutError(err) || isKeywordSkippedAfterTimeout(err) ? 'timeout' : 'provider_error');
    return [];
  }
  if (candidates.length === 0) return [];
  // GST-2786: a fault in the fill's own stages or checks withholds the fill; the page keeps the rows it had without it.
  let judged: SearchResult[] | null;
  try {
    markKeywordHits(candidates);
    const staged = await keylessRowStages(req, { ...lexical, keywordResults: candidates, titleResults: [] }, identity, [], postFusionOpts, pool);
    let ceiling = Math.min(Infinity, ...pool.map(r => r.score).filter(Number.isFinite));
    const marked = staged.map(r => {
      const cap = ceiling > 0 ? ceiling * 0.99 : ceiling;
      ceiling = Number.isFinite(r.score) ? Math.min(r.score, cap) : Number.isFinite(cap) ? cap : 0;
      return { ...r, keyword_fill: true as const, score: ceiling };
    });
    judged = await gateFillRows(req.decide, query, marked, pool.length);
  } catch (err) {
    if (req.searchOpts?.beforeDate) rethrowCapabilityRefusal(err);
    judged = null;
  }
  if (judged === null) {
    pushDegraded(degraded, 'keyword_candidates_incomplete', 'provider_error');
    return [];
  }
  const fill = judged.slice(0, room);
  opts?.explainTarget?.observe('arm:keyword_fill', fill);
  return fill;
}

/** No embedding provider (and no multimodal route): keyword + title + relational only. */
export async function searchWithoutEmbeddings(
  req: HybridRequest,
  lexical: LexicalArms,
  relationalList: SearchResult[],
  postFusionOpts: PostFusionOpts,
  providerProbe: string | undefined,
  temporalList: SearchResult[] = [],
): Promise<SearchResult[]> {
  const { engine, query, opts, resolvedMode, resolvedCol, limit, offset, suggestions, detailResolved, degraded } = req;
  const { earlyModality, keywordResults } = lexical;
  const trace = opts?.explainTarget;
  // #12456: the identity lookups take the query alone, so they run beside the row stages and serve the any-word fill too.
  const identity = readIdentityLookups(req, lexical.exactLookupOpts);
  identity.catch(() => {}); // silent-read-ok: only covers an earlier stage throwing first; `await identity` still throws
  const noEmbedHopped = await keylessRowStages(req, lexical, identity, relationalList, postFusionOpts, [], temporalList);
  // System One S3 evidence gate (no-op when the slot is off), at the fused path's position.
  const noEmbedGated = await applyEvidenceGate(req.decide, query, noEmbedHopped);
  // #3995 — guaranteed page-1 relational evidence: a fired arm's answer is
  // often lexically unrecoverable, so its single-arm fused row can land
  // beyond the limit slice on keyword-heavy corpora. Promote/inject before
  // slicing (first page only; pure no-op when the arm didn't fire).
  let noEmbedPool = noEmbedGated;
  let noEmbedRelSlot: RelationalEvidenceSlotDecision | undefined;
  if (relationalList.length > 0) {
    const r = ensureRelationalEvidenceSlot(noEmbedGated, relationalList, limit, offset, {
      cosineFloor: resolvedMode.evidence_cosine_floor,
      vectorRan: false,
    }, resolvedMode.relational_chain_slots);
    noEmbedPool = r.pool;
    noEmbedRelSlot = r.decision;
  }
  const noEmbedFill = await anyWordFill(req, lexical, identity, postFusionOpts, noEmbedPool);
  if (noEmbedFill.length > 0) noEmbedPool = [...noEmbedPool, ...noEmbedFill];
  trace?.observe('return_pool', noEmbedPool);
  const noEmbedSliced = noEmbedPool.slice(offset, offset + limit);
  trace?.observe('limit_slice', noEmbedSliced);
  // v0.32.3 search-lite: budget enforcement on the no-embedding-provider path.
  const { results: noEmbedBudgeted, meta: noEmbedBudgetMeta } = enforceTokenBudget(noEmbedSliced, resolvedMode.tokenBudget);
  trace?.observe('token_budget', noEmbedBudgeted);
  await stampContentFlags(engine, noEmbedBudgeted, req.searchOpts);
  req.lastResultsCount = noEmbedBudgeted.length;
  req.lastRank1Score = noEmbedBudgeted[0] ? (noEmbedBudgeted[0].base_score ?? noEmbedBudgeted[0].score) : undefined;
  // WP2/T3 — no silent bypass: the keyword-only-config branch names why
  // vector didn't run, and whether the keyword arm itself came up empty
  // (skipped-by-modality is not a keyword miss, hence the image gate).
  // System One S6 fire retrieval asks for keyword-only on purpose: vector is not degraded.
  if (!opts?.decide?.keywordOnly && opts?._embeddingOptedOut) {
    // The brain opted out of embedding: keyword-only by choice, and the query text never left the brain.
    pushDegraded(degraded, 'embed_unavailable', 'embedding_disabled');
    warnOncePerProcess(
      'search-vector-leg-opted-out',
      '[gbrain] embeddings are off on this brain by choice (embedding_disabled), so search is keyword-only and no query text is sent to an embedding provider. If the user wants semantic search, `gbrain doctor --json` names the enable command; turning it on needs their consent.',
    );
  } else if (!opts?.decide?.keywordOnly) {
    pushDegraded(degraded, 'embed_unavailable', paidCallsAreOff() ? 'paid_calls_off' : 'no_provider');
    // #3808: meta names the degradation for programmatic callers, but a CLI
    // human never saw it — mirror the embed-failure warn (once per process,
    // stderr) with the diagnose reason so a silently keyword-only brain is
    // visible the first time it ships results.
    try {
      const { diagnoseEmbedding } = await import('../../ai/gateway.ts');
      const diag = diagnoseEmbedding(providerProbe);
      const reason = diag.ok ? 'provider_unreachable' : (diag.reason ?? 'provider_unreachable');
      if (!paidCallsAreOff()) warnOncePerProcess(
        'search-vector-leg-unavailable',
        `[gbrain] vector search unavailable (${reason}) — results are keyword-only. Run \`gbrain doctor\` to diagnose.`,
      );
    } catch {
      // Fail-open like every sibling stage: the warning is best-effort and a
      // gateway import/diagnose throw must never fail the already-computed
      // keyword-only degraded results it exists to explain.
    }
  }
  if (keywordResults.length === 0 && earlyModality !== 'image') {
    pushDegraded(degraded, 'keyword_zero');
  }
  stampBudgetStage(degraded, noEmbedBudgetMeta);
  emitHybridMeta(req, {
    vector_enabled: false,
    detail_resolved: detailResolved,
    expansion_applied: false,
    intent: suggestions.intent,
    mode: resolvedMode.resolved_mode,
    embedding_column: resolvedCol.name,
    degraded: [...degraded],
    retrieved_count: noEmbedSliced.length,
    ...(resolvedMode.tokenBudget && resolvedMode.tokenBudget > 0
      ? { token_budget: noEmbedBudgetMeta }
      : {}),
    ...(noEmbedRelSlot ? { relational_evidence_slot: noEmbedRelSlot } : {}),
  });
  return noEmbedBudgeted;
}

/** Every vector arm came back empty or failed: keyword fallback. */
export async function searchVectorFallback(
  req: HybridRequest,
  { earlyModality, keywordResults, titleResults, subqueryKeywordArms, exactLookupOpts }: LexicalArms,
  relationalList: SearchResult[],
  postFusionOpts: PostFusionOpts,
  temporalList: SearchResult[] = [],
): Promise<SearchResult[]> {
  const { engine, query, opts, resolvedMode, resolvedCol, limit, offset, suggestions, detailResolved, ctBoost, aliasHopOpts, degraded } = req;
  // Embed/vector failed silently; record that vector did not run.
  // v0.29.1 codex pass-2 #4: this is the third return path. Apply
  // post-fusion stages here too — without it, salience='on' silently
  // does nothing on embed failures.
  // v0.43: fuse the relational arm with keyword via RRF so typed-edge
  // answers survive even when vector is unavailable. The title arm fuses
  // here too (same rationale as the no-embedding-provider path — D1).
  // issue #160: stamp unverified stubs BEFORE fusion (see the
  // no-embedding-provider path for rationale).
  const subqueryLexRows = subqueryKeywordArms?.flatMap((a) => a.list) ?? [];
  await stampUnverifiedExtractions(engine, [...keywordResults, ...subqueryLexRows, ...titleResults, ...relationalList, ...temporalList], req.searchOpts);
  let fallbackResults = keywordResults;
  const trace = opts?.explainTarget;
  if (trace) {
    trace.observe('arm:keyword', keywordResults);
    trace.observe('arm:title', titleResults);
    trace.observe('arm:relational', relationalList);
    if (temporalList.length > 0) trace.observe('arm:temporal_date', temporalList);
  }
  if (resolvedMode.subquery_fusion === 'max_rrf' && subqueryKeywordArms && subqueryKeywordArms.length > 0) {
    const fk = opts?.rrfK ?? RRF_K;
    fallbackResults = subqueryMaxRrfFusion({
      arms: [],
      keywordFusionList: keywordResults,
      titleFusionList: titleResults,
      relationalList,
      temporalList,
      subqueryKeywordArms,
      includeRelational: relationalList.length > 0,
      ks: { vectorK: fk, textRrfK: fk, imageRrfK: fk, keywordK: fk, baseRrfK: fk },
      knobs: {
        expansionVariantBudget: resolvedMode.expansion_variant_budget,
        keywordArmConfidenceFloor: resolvedMode.keyword_arm_confidence_floor,
        supersessionPromote: resolvedMode.supersession_promote,
      },
      applyBoost: ctBoost,
      attribute: opts?.explain === true || trace !== undefined,
    }).results;
  } else if (relationalList.length > 0 || titleResults.length > 0 || temporalList.length > 0) {
    const fk = opts?.rrfK ?? RRF_K;
    const fallbackLists: FusionListEntry[] = [{ list: keywordResults, k: fk, arm: 'keyword' }];
    fallbackLists.push(...splitTitleFusionEntries(titleResults, keywordResults, fk, resolvedMode.supersession_promote));
    if (relationalList.length > 0) fallbackLists.push({ list: relationalList, k: fk, arm: 'relational' });
    if (temporalList.length > 0) fallbackLists.push({ list: temporalList, k: fk, arm: 'temporal_date' });
    fallbackResults = rrfFusionWeighted(fallbackLists, ctBoost, opts?.explain === true || trace !== undefined);
  }
  const identity = readIdentityLookups(req, exactLookupOpts); // #12456: beside the post-fusion stages, not after them
  identity.catch(() => {}); // silent-read-ok: only covers an earlier stage throwing first; `await identity` still throws
  if (fallbackResults.length > 0) {
    const generatedRead = readGeneratedPages(engine, fallbackResults);
    await runPostFusionStages(engine, fallbackResults, postFusionOpts, req.degraded);
    await applyIdentityBoosts(req, fallbackResults, generatedRead);
    fallbackResults.sort((a, b) => b.score - a.score);
    fallbackResults = await applyFeedbackStage(engine, fallbackResults, { reranked: false, ...(req.searchOpts.beforeDate ? { beforeDate: req.searchOpts.beforeDate } : {}) });
  }
  trace?.observe('fused', fallbackResults);
  const { alias: aliasLookup, exactHits } = await identity;
  recordFullQueryAliasHits(req, aliasLookup);
  const kwDeduped = prioritize(req, await collapsePool(req, dedupResults(fallbackResults, { regions: await segmentRegions(engine, fallbackResults), collapseTemplateEchoes: resolvedMode.supersession_promote })));
  trace?.observe('deduped', kwDeduped);
  const kwPreExact = filterExcludedRows(await applyAliasHopLookup(engine, kwDeduped, aliasLookup, aliasHopOptsWithHygiene(req)), req.operators);
  // #1663 — structural exact-lookup tier (slug / exact-title identity).
  const kwHopped = prioritizePostCollapse(req, await collapsePool(req, filterExcludedRows(applyExactLookupHits(kwPreExact, exactHits), req.operators)));
  stampEvidence(kwHopped, { cosineFloor: resolvedMode.evidence_cosine_floor, vectorRan: false });
  // System One S3 evidence gate (no-op when the slot is off), at the fused path's position.
  const kwGated = await applyEvidenceGate(req.decide, query, kwHopped);
  // #3995 — the same guaranteed page-1 relational evidence as the other two
  // return paths: a vector failure must not drop a fired arm's answer.
  let kwPool = kwGated;
  let kwRelSlot: RelationalEvidenceSlotDecision | undefined;
  if (relationalList.length > 0) {
    const r = ensureRelationalEvidenceSlot(kwGated, relationalList, limit, offset, { cosineFloor: resolvedMode.evidence_cosine_floor, vectorRan: false }, resolvedMode.relational_chain_slots);
    kwPool = r.pool;
    kwRelSlot = r.decision;
  }
  trace?.observe('return_pool', kwPool);
  const kwSliced = kwPool.slice(offset, offset + limit);
  trace?.observe('limit_slice', kwSliced);
  // v0.32.3 search-lite: budget enforcement on the keyword-fallback path too.
  const { results: kwBudgeted, meta: kwBudgetMeta } = enforceTokenBudget(kwSliced, resolvedMode.tokenBudget);
  trace?.observe('token_budget', kwBudgeted);
  await stampContentFlags(engine, kwBudgeted, req.searchOpts);
  req.lastResultsCount = kwBudgeted.length;
  req.lastRank1Score = kwBudgeted[0] ? (kwBudgeted[0].base_score ?? kwBudgeted[0].score) : undefined;
  // WP2/T3 — the embed/vector failure that emptied vectorArms already
  // pushed its stage above; add the keyword-arm outcome (skipped-by-
  // modality is not a keyword miss, hence the image gate).
  if (keywordResults.length === 0 && subqueryLexRows.length === 0 && earlyModality !== 'image') {
    pushDegraded(degraded, 'keyword_zero');
  }
  stampBudgetStage(degraded, kwBudgetMeta);
  emitHybridMeta(req, {
    vector_enabled: false,
    detail_resolved: detailResolved,
    expansion_applied: req.expansionApplied,
    intent: suggestions.intent,
    mode: resolvedMode.resolved_mode,
    embedding_column: resolvedCol.name,
    degraded: [...degraded],
    retrieved_count: kwSliced.length,
    ...(req.vectorPoolUnderfill ? { vector_pool_underfilled: req.vectorPoolUnderfill } : {}),
    ...(resolvedMode.tokenBudget && resolvedMode.tokenBudget > 0
      ? { token_budget: kwBudgetMeta }
      : {}),
    ...(kwRelSlot ? { relational_evidence_slot: kwRelSlot } : {}),
  });
  return kwBudgeted;
}
