/**
 * Opt-in raw per-sub-query MAX-RRF fusion (`search.subquery_fusion = 'max_rrf'`,
 * default `'legacy_sum'`).
 *
 * Why RAW per-sub-query RRF before MAX:
 *   1. Each sub-query `i` (original `q0` or expansion variant `q1..qm`) fuses its
 *      own BM25 (`searchKeyword(q_i)`, plus `title` on `q0`) and vector arms into
 *      unnormalized raw page scores `raw_rrf(i, page) = sum_a w_a / (k_a + rank)`.
 *      Normalizing per sub-query before MAX would tie every unboosted winner at 1.0
 *      regardless of whether a page matched both BM25+vector or only a single arm.
 *   2. Across sub-queries, each page takes `max_i(subWeight_i * raw_rrf(i, page))`
 *      under an explicit arm budget (`maxSubqueryArms`), preventing redundant
 *      expansion variants from inflating mediocre hits via sum. Global non-subquery
 *      arms (`image`, `relational`) add their raw RRF cleanly so single-query and
 *      cross-modal/relational recall preserve standard RRF semantics.
 *   3. Normalization to [0, 1] and compiled-truth boosting happen ONCE after the
 *      cross-sub-query MAX merge, preserving explain attribution (`RrfAttribution`),
 *      `keyword_hit` OR-propagation, non-relaxed preference, and downstream
 *      original-query cosine re-scoring.
 *
 * Pre-rerank pool coverage guarantee (`ensureSubqueryCoveragePool`):
 *   Guarantees that every sub-query with >= 1 surviving candidate places at least
 *   one candidate into the oversampled pre-rerank pool while preserving core top
 *   hits at the front. This is explicitly a PRE-RERANK visibility guarantee — it
 *   does NOT claim rank survival past downstream cross-encoder reranking,
 *   result-time collapse, offset slicing, or token-budget trimming.
 */

import type { BrainEngine } from '../engine.ts';
import type { RrfAttribution, SearchOpts, SearchResult } from '../types.ts';
import { decideKeywordArmWeight, type KeywordArmConfidenceDecision } from './arm-confidence.ts';
import { accumulateRrf, type RrfArmVote, type RrfEntry } from './rrf-page-fusion.ts';
import type { FusionKnobs, FusionKs, FusionListEntry, VectorArm, VectorArmRole } from './fusion-lists.ts';
import type { ModalityMode } from './query-intent.ts';
import { isDatetimeInputError, warnOncePerProcess } from '../utils.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isKeywordSkippedAfterTimeout } from '../postgres-engine/keyword-timeout-cache.ts';
import { isTimeoutError, pushDegraded } from './hybrid/degraded.ts';
import { trackSearchArm } from './outcome-telemetry.ts';
import { markKeywordHits } from './evidence.ts';
import { anyWordWeight, splitTitleFusionEntries } from './fusion-lists.ts';
import type { DegradedStageEntry } from '../types.ts';

export const SUBQUERY_FUSION_KEY = 'search.subquery_fusion';
export const SUBQUERY_FUSION_MODES = ['legacy_sum', 'max_rrf'] as const;
export type SubqueryFusionMode = (typeof SUBQUERY_FUSION_MODES)[number];
export const DEFAULT_SUBQUERY_FUSION: SubqueryFusionMode = 'legacy_sum';

/** Explicit arm budget: original query + up to 5 expansion variants = 6 sub-queries max. */
export const DEFAULT_MAX_SUBQUERY_ARMS = 6;
/** Bounded concurrency for per-sub-query lexical `searchKeyword(q_i)` fan-out. */
export const SUBQUERY_LEXICAL_CONCURRENCY = 3;

const DEFAULT_COMPILED_TRUTH_BOOST = 2.0;

/** Stable sub-query identifier carried across lexical and vector arms (`'q0'`, `'q1'`, ...). */
export function subqueryIdForIndex(index: number): string {
  return `q${index}`;
}

export function normalizeSubqueryFusion(v: unknown): SubqueryFusionMode | undefined {
  if (typeof v !== 'string') return undefined;
  const lit = v.trim().toLowerCase();
  if (lit === 'legacy_sum' || lit === 'max_rrf') return lit;
  return undefined;
}

export function subqueryFusionValueProblem(value: string): string | null {
  return normalizeSubqueryFusion(value) === undefined
    ? `${SUBQUERY_FUSION_KEY} must be one of ${SUBQUERY_FUSION_MODES.join(', ')} (got '${value}'). Nothing was written.`
    : null;
}

export interface SubqueryLexicalArm {
  subqueryId: string;
  query: string;
  role: 'original' | 'variant';
  list: SearchResult[];
}

export interface SubqueryFusionInput {
  arms: readonly VectorArm[];
  keywordFusionList: SearchResult[];
  titleFusionList: SearchResult[];
  relationalList: SearchResult[];
  /** Optional deterministic calendar-date rescue list (GST-6064). */
  temporalList?: SearchResult[];
  /** Per-sub-query lexical arms (after relaxed-keyword suppression). */
  subqueryKeywordArms?: readonly SubqueryLexicalArm[];
  includeRelational: boolean;
  relationalQuery?: boolean;
  onKeywordArmConfidence?: (decision: KeywordArmConfidenceDecision) => void;
  ks: FusionKs;
  knobs: FusionKnobs;
  applyBoost?: boolean | number;
  attribute?: boolean;
  /** Explicit cap on sub-query buckets fused (default DEFAULT_MAX_SUBQUERY_ARMS). */
  maxSubqueryArms?: number;
  /** Optional explicit original-subquery multiplier (default 1.0). */
  originalWeight?: number;
  /** Optional explicit variant-subquery multiplier (defaults to knobs.expansionVariantBudget ?? 1.0). */
  variantWeight?: number;
}

export interface SubqueryFusionOutput {
  results: SearchResult[];
  /** Ordered page keys `source_id:slug` per sub-query for pre-rerank coverage guarantees. */
  subqueryCandidates: Map<string, string[]>;
  /** Number of sub-query buckets fused under the explicit arm budget. */
  fusedArmCount: number;
}

function pageKeyOf(r: SearchResult): string {
  return `${r.source_id ?? 'default'}:${r.slug}`;
}

function chunkKeyOf(r: SearchResult): string {
  return `${r.source_id ?? 'default'}:${r.slug}:${r.chunk_id ?? r.chunk_text.slice(0, 50)}`;
}

function compiledTruthFactor(result: SearchResult, applyBoost: boolean | number): number {
  const enabled = typeof applyBoost === 'number' ? applyBoost > 0 : applyBoost;
  const factor = typeof applyBoost === 'number' ? applyBoost : DEFAULT_COMPILED_TRUTH_BOOST;
  const syntheticTitleRow = result.chunk_id === 0 && (result.chunk_text ?? '').trim().length === 0;
  return enabled &&
    result.chunk_source === 'compiled_truth' &&
    result.unverified !== true &&
    !syntheticTitleRow
    ? factor
    : 1.0;
}

function textArmsPresent(arms: readonly VectorArm[]): boolean {
  return arms.some((a) => a.role !== 'image' && a.list.length > 0);
}

interface SubqueryBucket {
  id: string;
  role: 'original' | 'variant' | 'clause';
  order: number;
  weight: number;
  lists: FusionListEntry[];
}

function scaleVote(vote: RrfArmVote, factor: number): RrfArmVote {
  if (factor === 1) return vote;
  return {
    ...vote,
    weight: vote.weight * factor,
    contribution: vote.contribution * factor,
  };
}

/**
 * Raw unnormalized per-sub-query MAX-RRF fusion.
 *
 * Computes `raw_rrf(i, page)` per sub-query via `accumulateRrf`, merges via
 * `max_i(subWeight_i * raw_rrf(i, page)) + global_raw_rrf(page)`, then
 * normalizes and applies compiled-truth boost ONCE at the end.
 */
function buildSubqueryBuckets(input: SubqueryFusionInput): {
  orderedBuckets: SubqueryBucket[];
  globalLists: FusionListEntry[];
} {
  const {
    arms,
    keywordFusionList,
    titleFusionList,
    relationalList,
    temporalList,
    subqueryKeywordArms,
    includeRelational,
    ks,
    knobs,
  } = input;

  const maxArms = Math.max(1, Math.floor(input.maxSubqueryArms ?? DEFAULT_MAX_SUBQUERY_ARMS));
  const originalWeight = input.originalWeight ?? 1.0;
  const variantWeight = input.variantWeight ?? (knobs.expansionVariantBudget ?? 1.0);

  const hasImageArm = arms.some((a) => a.role === 'image');
  const hasTextArm = arms.some((a) => a.role !== 'image');
  const bothMode = hasImageArm && hasTextArm;
  const textK = bothMode ? ks.textRrfK : ks.vectorK;
  const imageK = bothMode ? ks.imageRrfK : ks.vectorK;

  const lexical = decideKeywordArmWeight({
    keywordList: keywordFusionList,
    floor: knobs.keywordArmConfidenceFloor ?? null,
    vectorArmVoted: textArmsPresent(arms),
    relationalQuery: input.relationalQuery === true,
  });
  try {
    input.onKeywordArmConfidence?.(lexical.decision);
  } catch {
    // Meta stamping must never break fusion.
  }
  const lexicalWeight = lexical.weight === undefined ? {} : { weight: lexical.weight };

  const buckets = new Map<string, SubqueryBucket>();
  const globalLists: FusionListEntry[] = [];
  let nextOrder = 0;

  const getOrCreateBucket = (id: string, role: 'original' | 'variant' | 'clause'): SubqueryBucket | null => {
    const existing = buckets.get(id);
    if (existing) return existing;
    if (buckets.size >= maxArms) return null;
    const bucket: SubqueryBucket = {
      id,
      role,
      order: role === 'original' ? -1 : nextOrder++,
      weight: role === 'original' ? originalWeight : variantWeight,
      lists: [],
    };
    buckets.set(id, bucket);
    return bucket;
  };

  const hasOriginalVector = arms.some((a) => a.role === 'original');
  const hasOriginalLexical = keywordFusionList.length > 0 || titleFusionList.length > 0 ||
    (subqueryKeywordArms?.some((a) => a.role === 'original' && a.list.length > 0) ?? false);
  if (hasOriginalVector || hasOriginalLexical) {
    getOrCreateBucket(subqueryIdForIndex(0), 'original');
  }

  const seenByRole = new Map<VectorArmRole, number>();
  for (const arm of arms) {
    const n = (seenByRole.get(arm.role) ?? 0) + 1;
    seenByRole.set(arm.role, n);
    if (arm.role === 'image') {
      globalLists.push({ list: arm.list, k: imageK, arm: 'image' });
      continue;
    }
    const id = arm.subqueryId ?? (arm.role === 'original' ? subqueryIdForIndex(0) : `${arm.role}#${n}`);
    const bucket = getOrCreateBucket(id, arm.role);
    if (!bucket) continue;
    const label = arm.role === 'original' ? 'vector' : `subquery:${id}:vector_${arm.role}`;
    bucket.lists.push({ list: arm.list, k: textK, arm: label });
  }

  if (subqueryKeywordArms && subqueryKeywordArms.length > 0) {
    for (const lexArm of subqueryKeywordArms) {
      const bucket = getOrCreateBucket(lexArm.subqueryId, lexArm.role);
      if (!bucket) continue;
      const label = lexArm.role === 'original' ? 'keyword' : `subquery:${lexArm.subqueryId}:keyword`;
      bucket.lists.push({ list: lexArm.list, k: ks.keywordK, ...lexicalWeight, ...anyWordWeight(lexArm.list, textArmsPresent(arms)), arm: label });
    }
  } else if (keywordFusionList.length > 0) {
    const q0 = getOrCreateBucket(subqueryIdForIndex(0), 'original');
    q0?.lists.push({ list: keywordFusionList, k: ks.keywordK, ...lexicalWeight, ...anyWordWeight(keywordFusionList, textArmsPresent(arms)), arm: 'keyword' });
  }

  if (titleFusionList.length > 0) {
    const q0 = getOrCreateBucket(subqueryIdForIndex(0), 'original');
    const q0KeywordRows = subqueryKeywordArms?.find((a) => a.role === 'original')?.list ?? keywordFusionList;
    const splitRelaxed = !textArmsPresent(arms) && knobs.supersessionPromote === true;
    for (const entry of splitTitleFusionEntries(titleFusionList, q0KeywordRows, ks.keywordK, splitRelaxed, lexical.weight)) {
      q0?.lists.push(entry);
    }
  }

  if (includeRelational && relationalList.length > 0) {
    globalLists.push({ list: relationalList, k: ks.baseRrfK, arm: 'relational' });
  }
  if (temporalList && temporalList.length > 0) {
    globalLists.push({ list: temporalList, k: ks.baseRrfK, arm: 'temporal_date' });
  }

  const orderedBuckets = Array.from(buckets.values()).sort((a, b) => a.order - b.order);
  return { orderedBuckets, globalLists };
}

export function subqueryMaxRrfFusion(input: SubqueryFusionInput): SubqueryFusionOutput {
  const { applyBoost = true, attribute = false } = input;
  const { orderedBuckets, globalLists } = buildSubqueryBuckets(input);

  // Per-chunk merged state and per-page best sub-query state.
  interface MergedChunk {
    result: SearchResult;
    ownSubqueryMax: number;
    ownGlobal: number;
    keywordHit: boolean;
    ownArms: RrfArmVote[];
    winningSubqueryId: string | null;
  }

  interface PageWinner {
    rawSubqueryMax: number;
    winningSubqueryId: string;
    winningOrder: number;
    leadChunkKey: string;
    pageArms: RrfArmVote[];
  }

  const chunks = new Map<string, MergedChunk>();
  const pageWinners = new Map<string, PageWinner>();
  const globalPageScores = new Map<string, { score: number; leadChunkKey: string; arms: RrfArmVote[] }>();
  const subqueryCandidates = new Map<string, string[]>();
  const graphEvidenceByPage = new Map<string, Partial<SearchResult>>();

  const recordGraphEvidence = (r: SearchResult): void => {
    const pk = pageKeyOf(r);
    if (graphEvidenceByPage.has(pk)) return;
    if (r.relational !== undefined || r.relational_seed !== undefined) {
      const ev: Partial<SearchResult> = {};
      if (r.relational !== undefined) ev.relational = r.relational;
      if (r.relational_seed !== undefined) ev.relational_seed = r.relational_seed;
      if (r.relational_hop !== undefined) ev.relational_hop = r.relational_hop;
      if (r.relational_path !== undefined) ev.relational_path = r.relational_path;
      if (r.relational_via_link_types !== undefined) ev.relational_via_link_types = r.relational_via_link_types;
      graphEvidenceByPage.set(pk, ev);
    }
  };

  const upsertChunk = (e: RrfEntry, scaledOwn: number, scaledVotes: RrfArmVote[], sourceTag: string | null, isGlobal: boolean): string => {
    recordGraphEvidence(e.result);
    const ck = chunkKeyOf(e.result);
    const existing = chunks.get(ck);
    if (!existing) {
      chunks.set(ck, {
        result: e.result,
        ownSubqueryMax: isGlobal ? 0 : scaledOwn,
        ownGlobal: isGlobal ? scaledOwn : 0,
        keywordHit: e.keywordHit,
        ownArms: [...scaledVotes],
        winningSubqueryId: isGlobal ? null : sourceTag,
      });
      return ck;
    }
    // As in accumulateRrf: some of the words is no word match of the whole question.
    const relaxed = e.result.keyword_relaxed === true, wasRelaxed = existing.result.keyword_relaxed === true;
    if (e.keywordHit && (!relaxed || wasRelaxed)) existing.keywordHit = true;
    // Prefer strict over OR-relaxed
    if (wasRelaxed && !relaxed) {
      const { keyword_relaxed: _r, keyword_hit: _hit, ...strict } = existing.result;
      existing.result = strict;
      existing.keywordHit = e.keywordHit;
    }
    if (isGlobal) {
      existing.ownGlobal += scaledOwn;
      existing.ownArms = [...existing.ownArms, ...scaledVotes];
    } else if (scaledOwn > existing.ownSubqueryMax) {
      existing.ownSubqueryMax = scaledOwn;
      existing.winningSubqueryId = sourceTag;
      existing.ownArms = existing.ownGlobal > 0
        ? [...scaledVotes, ...existing.ownArms.filter(v => v.arm === 'image' || v.arm === 'relational')]
        : [...scaledVotes];
    }
    return ck;
  };

  // Step 1: Compute RAW unnormalized RRF within each sub-query bucket, then merge via MAX.
  for (const bucket of orderedBuckets) {
    const entries = accumulateRrf(bucket.lists);
    if (entries.length === 0) continue;

    // Identify this bucket's per-page lead chunk and ordered page keys for coverage guarantee.
    const bucketPageBest = new Map<string, { score: number; chunkKey: string; entry: RrfEntry }>();
    for (const e of entries) {
      const scaledOwn = e.own * bucket.weight;
      const scaledChunkVotes = e.arms.map((v) => scaleVote(v, bucket.weight));
      const ck = upsertChunk(e, scaledOwn, scaledChunkVotes, bucket.id, false);
      const pk = pageKeyOf(e.result);
      const scaledPageScore = e.score * bucket.weight;
      const cur = bucketPageBest.get(pk);
      if (!cur || scaledPageScore > cur.score || (scaledPageScore === cur.score && scaledOwn > cur.entry.own * bucket.weight)) {
        bucketPageBest.set(pk, { score: scaledPageScore, chunkKey: ck, entry: e });
      }
    }

    const orderedPages = Array.from(bucketPageBest.entries())
      .sort((a, b) => b[1].score - a[1].score)
      .map(([pk]) => pk);
    subqueryCandidates.set(bucket.id, orderedPages);

    for (const [pk, best] of bucketPageBest) {
      const scaledPageVotes = best.entry.arms.map((v) => scaleVote(v, bucket.weight));
      const prev = pageWinners.get(pk);
      // Strict > takes higher raw score; ties favor original q0 / earlier bucket order.
      if (!prev || best.score > prev.rawSubqueryMax || (best.score === prev.rawSubqueryMax && bucket.order < prev.winningOrder)) {
        pageWinners.set(pk, {
          rawSubqueryMax: best.score,
          winningSubqueryId: bucket.id,
          winningOrder: bucket.order,
          leadChunkKey: best.chunkKey,
          pageArms: scaledPageVotes,
        });
      }
    }
  }

  // Narrow each sub-query's coverage set to its #1 hit plus pages whose winning
  // sub-query is this bucket, so low-similarity tail rows from another sub-query
  // cannot falsely mark this sub-query as already covered in the head.
  for (const [sqId, orderedPages] of subqueryCandidates) {
    if (orderedPages.length <= 1) continue;
    subqueryCandidates.set(
      sqId,
      orderedPages.filter((pk, idx) => idx === 0 || pageWinners.get(pk)?.winningSubqueryId === sqId),
    );
  }

  // Step 2: Compute RAW unnormalized RRF for global arms (image, relational) and add to merged scores.
  if (globalLists.length > 0) {
    const globalEntries = accumulateRrf(globalLists);
    for (const e of globalEntries) {
      const ck = upsertChunk(e, e.own, e.arms, null, true);
      const pk = pageKeyOf(e.result);
      const cur = globalPageScores.get(pk);
      if (!cur || e.score > cur.score) {
        globalPageScores.set(pk, { score: e.score, leadChunkKey: ck, arms: [...e.arms] });
      }
    }
  }

  // Step 3: Assign final raw scores — each page's lead chunk carries max_i(raw_rrf(i, page)) + global_raw_rrf(page);
  // secondary chunks of the same page keep their own chunk vote (same invariant as accumulateRrf).
  const finalEntries: Array<{
    result: SearchResult;
    rawScore: number;
    score: number;
    own: number;
    keywordHit: boolean;
    arms: RrfArmVote[];
  }> = [];

  const pageLeadKey = new Map<string, string>();
  for (const [pk, winner] of pageWinners) pageLeadKey.set(pk, winner.leadChunkKey);
  for (const [pk, g] of globalPageScores) {
    if (!pageLeadKey.has(pk)) pageLeadKey.set(pk, g.leadChunkKey);
  }

  for (const [ck, c] of chunks) {
    const pk = pageKeyOf(c.result);
    const ev = graphEvidenceByPage.get(pk);
    if (ev && c.result.relational === undefined && c.result.relational_seed === undefined) {
      c.result = { ...c.result, ...ev };
    }
    const own = c.ownSubqueryMax + c.ownGlobal;
    const isLead = pageLeadKey.get(pk) === ck;
    let rawScore = own;
    let armsAttribution = c.ownArms;
    if (isLead) {
      const winner = pageWinners.get(pk);
      const global = globalPageScores.get(pk);
      rawScore = (winner?.rawSubqueryMax ?? 0) + (global?.score ?? 0);
      armsAttribution = [...(winner?.pageArms ?? []), ...(global?.arms ?? [])];
    }
    finalEntries.push({
      result: c.result,
      rawScore,
      score: rawScore,
      own,
      keywordHit: c.keywordHit,
      arms: armsAttribution,
    });
  }

  if (finalEntries.length === 0) {
    return { results: [], subqueryCandidates, fusedArmCount: orderedBuckets.length };
  }

  // Step 4: Normalize ONCE across all merged rows, and apply compiled-truth boost ONCE.
  const maxScore = Math.max(...finalEntries.map((e) => e.rawScore));
  const attribution = new Map<(typeof finalEntries)[number], RrfAttribution>();
  if (maxScore > 0) {
    for (const e of finalEntries) {
      const normalized = e.rawScore / maxScore;
      const boost = compiledTruthFactor(e.result, applyBoost);
      e.score = normalized * boost;
      if (attribute) {
        attribution.set(e, {
          raw: e.rawScore,
          normalized,
          compiled_truth_boost: boost,
          arms: e.arms,
        });
      }
    }
  }

  const results = finalEntries
    .sort((a, b) => b.score - a.score || b.own - a.own)
    .map((e) => {
      const rrf = attribute
        ? { rrf: attribution.get(e) ?? { raw: e.rawScore, normalized: e.score, compiled_truth_boost: 1, arms: e.arms } }
        : {};
      return e.keywordHit && e.result.keyword_hit !== true
        ? { ...e.result, score: e.score, keyword_hit: true, ...rrf }
        : { ...e.result, score: e.score, ...rrf };
    });

  return { results, subqueryCandidates, fusedArmCount: orderedBuckets.length };
}

/**
 * Core-first pre-rerank candidate-pool coverage guarantee.
 *
 * Ensures every sub-query with >= 1 surviving candidate in `candidates` has
 * at least one candidate inside the first `poolSize` rows entering the
 * cross-encoder reranker, without demoting top core hits or dropping tail rows.
 *
 * Scope note: this is strictly a pre-rerank pool visibility guarantee. It does
 * not claim rank survival after cross-encoder reranking, result-time collapse,
 * offset slicing, or token-budget trimming.
 */
export function ensureSubqueryCoveragePool(
  candidates: readonly SearchResult[],
  subqueryCandidates: ReadonlyMap<string, readonly string[]>,
  poolSize: number,
  coreSlots?: number,
): SearchResult[] {
  if (candidates.length <= poolSize || poolSize <= 0 || subqueryCandidates.size <= 1) {
    return [...candidates];
  }

  const head = candidates.slice(0, poolSize);
  const tail = candidates.slice(poolSize);
  const headPageKeys = new Set(head.map(pageKeyOf));

  // Find sub-queries that currently have zero representatives inside `head`,
  // and locate each missing sub-query's highest-ranked surviving row in `tail`.
  const promotions: Array<{ tailIdx: number; row: SearchResult; pageKey: string }> = [];
  const promotedTailIndices = new Set<number>();

  for (const [, pageKeys] of subqueryCandidates) {
    if (pageKeys.length === 0) continue;
    if (pageKeys.some((pk) => headPageKeys.has(pk))) continue;

    // Pick the first candidate in tail order that belongs to this sub-query (highest fused rank).
    const pageSet = new Set(pageKeys);
    const tailIdx = tail.findIndex((r, idx) => !promotedTailIndices.has(idx) && pageSet.has(pageKeyOf(r)));
    if (tailIdx >= 0) {
      const row = tail[tailIdx]!;
      promotedTailIndices.add(tailIdx);
      const pk = pageKeyOf(row);
      headPageKeys.add(pk);
      promotions.push({ tailIdx, row, pageKey: pk });
    }
  }

  if (promotions.length === 0) return [...candidates];

  // Protect core top hits at the front; replace only non-core tail slots of `head`.
  const protectedCore = Math.max(
    1,
    Math.min(poolSize, coreSlots ?? Math.max(1, poolSize - promotions.length)),
  );
  const maxPromotions = Math.max(0, poolSize - protectedCore);
  const activePromotions = promotions.slice(0, maxPromotions);
  if (activePromotions.length === 0) return [...candidates];

  // Dynamically track how many rows in the surviving head represent each covered sub-query,
  // so no eviction removes a sub-query's last representative whenever any redundant slot exists.
  const sqToPages = new Map<string, Set<string>>();
  const repCountBySq = new Map<string, number>();
  for (const [sqId, pageKeys] of subqueryCandidates) {
    const set = new Set(pageKeys);
    sqToPages.set(sqId, set);
    let count = 0;
    for (const r of head) {
      if (set.has(pageKeyOf(r))) count++;
    }
    if (count > 0) repCountBySq.set(sqId, count);
  }

  const isSoleRep = (pk: string): boolean => {
    for (const [sqId, count] of repCountBySq) {
      if (count <= 1 && sqToPages.get(sqId)!.has(pk)) return true;
    }
    return false;
  };
  const recordEviction = (pk: string): void => {
    for (const [sqId, count] of repCountBySq) {
      if (count > 0 && sqToPages.get(sqId)!.has(pk)) repCountBySq.set(sqId, count - 1);
    }
  };

  const evictIndices: number[] = [];
  const evictPicked = new Set<number>();
  const tryPick = (from: number, to: number, allowSole: boolean): void => {
    for (let i = from; i >= to && evictIndices.length < activePromotions.length; i--) {
      if (evictPicked.has(i)) continue;
      const pk = pageKeyOf(head[i]!);
      if (!allowSole && isSoleRep(pk)) continue;
      evictPicked.add(i);
      evictIndices.push(i);
      recordEviction(pk);
    }
  };
  // 1. Prefer redundant rows in non-core tail; 2. redundant rows in core (keep rank-0 anchor);
  // 3. only fall back to sole reps in tail when poolSize has no redundant slots left.
  tryPick(head.length - 1, protectedCore, false);
  tryPick(protectedCore - 1, 1, false);
  tryPick(head.length - 1, protectedCore, true);

  const evictSet = new Set(evictIndices);
  const keptHead = head.filter((_, i) => !evictSet.has(i));
  const evicted = head.filter((_, i) => evictSet.has(i));
  const activeTailSet = new Set(activePromotions.map((p) => p.tailIdx));
  const remainingTail = tail.filter((_, i) => !activeTailSet.has(i));

  return [
    ...keptHead,
    ...activePromotions.map((p) => p.row),
    ...evicted,
    ...remainingTail,
  ];
}

/**
 * Run bounded-concurrency `searchKeyword(q_i)` across expansion variant sub-queries
 * with per-sub-query fail-open salvage.
 */
export async function runSubqueryLexicalArms(
  engine: BrainEngine,
  variantQueries: ReadonlyArray<{ subqueryId: string; query: string }>,
  searchOpts: SearchOpts,
  opts: {
    earlyModality: ModalityMode;
    useCache?: boolean;
    degraded: DegradedStageEntry[];
    concurrency?: number;
    maxVariants?: number;
  },
): Promise<SubqueryLexicalArm[]> {
  if (opts.earlyModality === 'image' || variantQueries.length === 0) return [];
  const cap = Math.max(0, opts.maxVariants ?? DEFAULT_MAX_SUBQUERY_ARMS - 1);
  const bounded = variantQueries.slice(0, cap);
  if (bounded.length === 0) return [];

  const concurrency = Math.max(1, Math.min(opts.concurrency ?? SUBQUERY_LEXICAL_CONCURRENCY, bounded.length));
  const kwOpts = opts.useCache === false ? searchOpts : { ...searchOpts, keywordTimeoutCache: true };
  const results = new Array<SubqueryLexicalArm>(bounded.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= bounded.length) return;
      const spec = bounded[idx]!;
      let list: SearchResult[];
      try {
        list = await trackSearchArm('keyword', () => engine.searchKeyword(spec.query, kwOpts));
      } catch (err: unknown) {
        if (isDatetimeInputError(err)) throw err;
        rethrowCapabilityRefusal(err);
        if (isKeywordSkippedAfterTimeout(err)) {
          pushDegraded(opts.degraded, 'keyword_arm_failed', 'skipped_after_timeout');
          warnOncePerProcess('search-keyword-arm-skipped', '[gbrain] searchKeyword subquery arm skipped (fail-open): skipped_after_timeout');
          list = [];
        } else {
          const reason = isTimeoutError(err) ? 'timeout' : 'provider_error';
          pushDegraded(opts.degraded, 'keyword_arm_failed', reason);
          warnOncePerProcess('search-subquery-keyword-arm-failed', `[gbrain] searchKeyword subquery arm failed (fail-open, salvaging survivors): ${reason}`);
          list = [];
        }
      }
      markKeywordHits(list);
      results[idx] = { subqueryId: spec.subqueryId, query: spec.query, role: 'variant', list };
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}
