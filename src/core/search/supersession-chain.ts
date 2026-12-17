/**
 * Bounded query-time multi-hop supersession traversal, canonical promotion,
 * A2 ancestor-lead rerank header, and keyless relaxed-title RRF split
 * (GST-6937 / GBFIX-280205 Track B).
 *
 * Pure graph traversal (`resolveSupersessionGraph`) is strictly node-deduplicated
 * and anchor-isolated:
 *   - MAX_SUPERSESSION_HOPS = 8 hops, MAX_VISITED_NODES = 64 counting ONLY
 *     edge-traversed nodes (never ~100 fused startPageIds).
 *   - Multi-hop promotion BFS runs strictly over top-MAX_SUPERSESSION_ANCHORS (15)
 *     fused score candidates plus up to MAX_SUPERSESSION_KEYWORD_ANCHORS (5)
 *     additional exact keyword_hit anchors, while remaining tail rows keep 1-hop demotion.
 *   - Separate `visitedDemotion` and `visitedPromotion` sets isolate poisoned
 *     or unpromotable edges from authored promotion chains.
 *   - Mutual cycles (A <-> B) neither demote nor promote.
 *   - True forks (>= 2 active terminal leaves) retain the 2 most recent leaves
 *     (COALESCE(effective_date, created_at) DESC, from_page_id DESC) with
 *     `supersession_fork: true`.
 *   - Truncated graphs (> 8 hops or > 64 traversed nodes) fail closed on
 *     promotion and record `supersede_chain_truncated: bounds_exceeded`.
 */
import type { BrainEngine } from '../engine.ts';
import type { FrozenHitKey } from '../engine-sql/chunk-reads.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { stripLeadingLogEnvelope } from './dedup.ts';
import { truncateUtf8 } from '../text-safe.ts';
import { TRUST_TIER_RANK, isTrustTier, type TrustTier } from '../trust/tier.ts';
import type {
  DegradedStageEntry,
  PageReadPolicy,
  SearchOpts,
  SearchResult,
  SupersedingEdgeRow,
} from '../types.ts';
import { isMissingSchemaObject, warnOncePerProcess } from '../utils.ts';
import { keywordTier } from './cjk-keyword-sql.ts';
import { pageSatisfiesDateBounds, toEpochMicros, type DateBounds } from './date-bounds.ts';
import { isQuotedPageType, neutralizeToolCalls, quotesTier } from './transcript-quote.ts';
import type { TargetTrace } from './explain-target.ts';
import { keepFrontmatterMatches, type FrontmatterValue, type FrontmatterWhere } from './frontmatter-where.ts';
export { RELAXED_TITLE_RRF_WEIGHT, splitTitleFusionEntries } from './fusion-lists.ts';
import { isTimeoutError, pushDegraded } from './hybrid/degraded.ts';
import { applyGeneratedDemotion } from './provenance-demotion.ts';
import { filterExcludedRows, type ParsedQueryOperators } from './query-operators.ts';
import { hasReadPolicy } from './read-policy-sql.ts';
import { resolveHardExcludes } from './source-boost.ts';

export const SUPERSESSION_PROMOTE_KEY = 'search.supersession_promote';
export const MAX_SUPERSESSION_HOPS = 8;
export const MAX_VISITED_NODES = 64;
export const MAX_SUPERSESSION_ANCHORS = 15;
export const MAX_SUPERSESSION_KEYWORD_ANCHORS = 5;
export const MAX_SUPERSESSION_PROMOTIONS = 6;
export const MAX_FORK_LEAVES = 2;

export const MAX_RERANK_HEADER_CHARS = 160;
export const RERANK_POOL_TAIL_CAP_RATIO = 0.35;

/** Authored link producers eligible for canonical promotion without the manual-edge guard. */
export const AUTHORED_SUPERSESSION_SOURCES: ReadonlySet<string> = new Set([
  'frontmatter',
  'markdown',
  'wikilink-resolved',
]);

const HISTORICAL_ARTIFACT_RE =
  /\b(?:old|older|original|initial|former|previous|prior|superseded|deprecated|obsolete|outdated|archived|historical|earlier)\s+(?:version|revision|edition|draft|policy|runbook|spec|specification|config|configuration|value|setting|rule|decision|pricing|rate|limit|tier|contract|plan|doc|document|note|record|state)\b/i;
const HISTORICAL_STATE_RE =
  /\b(?:used\s+to\s+(?:be|have|use)|(?:originally|formerly|previously)\s+(?:was|were|had|used|set\s+to)|historical\s+(?:record|state|values?))\b/i;
const HISTORICAL_AS_OF_RE =
  /\b(?:as\s+of|prior\s+to|before|back\s+in)\s+(?:(?:19|20)\d{2}\b|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+(?:19|20)\d{2}\b|q[1-4]\s+(?:19|20)\d{2}\b)/i;

const CHANGE_HISTORY_RE =
  /\b(?:(?:how|when|why)\s+(?:did|was|were)\b[^?]{0,80}\b(?:chang(?:e|ed)|updat(?:e|ed)|revers(?:e|ed)|replac(?:e|ed)|supersed(?:e|ed)|switch(?:ed)?|mov(?:e|ed)|modif(?:y|ied)|overrid(?:e|den))|what\s+changed\b|did\b[^?]{0,60}\b(?:change|reverse|update|switch)\b|(?:version|revision|full|change|update)\s+history\b|history\s+of\b|chronology\b|timeline\s+of\b|evolution\s+of\b|changed\s+from\b[^?]{0,60}\bto\b|before\s+and\s+after\b|compare\s+(?:the\s+)?(?:old|original|previous)\s+(?:and|vs\.?|with)\s+(?:the\s+)?(?:new|current|updated))/i;

/**
 * Chronology/change-history predicate (COO Ruling 259117000258445312):
 * returns true when the query asks about the change, reversal, timeline, or
 * history itself so BOTH the superseded predecessor and the active replacement
 * are retained with their chronology and supporting sources.
 */
export function isChangeHistoryQuery(query: string | undefined): boolean {
  if (!query) return false;
  const q = query.trim();
  if (!q) return false;
  return CHANGE_HISTORY_RE.test(q);
}

/**
 * Explicit prior/original-version predicate (excludes governing-state `as of`
 * cutoffs, which stay eligible for bounded promotion/demotion whenever
 * `beforeDate`/`--until` constrains the temporal horizon).
 */
export function isExplicitPriorVersionQuery(query: string | undefined): boolean {
  if (!query) return false;
  const q = query.trim();
  if (!q) return false;
  return HISTORICAL_ARTIFACT_RE.test(q) || HISTORICAL_STATE_RE.test(q);
}



function normalizedTier(raw: string | null | undefined): TrustTier {
  return raw && isTrustTier(raw) ? raw : 'unknown';
}

/**
 * Anti-poisoning provenance and trust-tier gate for canonical PROMOTION (never
 * blocks demotion):
 *   1. Authored allowlist: `frontmatter`, `markdown`, `wikilink-resolved`.
 *   2. `manual` edges allowed ONLY when `origin_page_id === from_page_id` OR
 *      explicit `TRUST_TIER_RANK[from_trust_tier] >= TRUST_TIER_RANK.operator_curated`.
 *   3. `origin_page_id` must be null or equal to `from_page_id` (a third-party
 *      page cannot inject a promotion edge between two unrelated pages).
 *   4. Trust monotonicity via explicit `TRUST_TIER_RANK`: legacy `unknown`
 *      targets can only be promoted over by `unknown` or `>= tool_observed`
 *      (so `agent_written` and `external_untrusted` cannot silently hijack
 *      legacy `unknown` pages).
 */
export function isPromotableEdge(edge: SupersedingEdgeRow): boolean {
  if (!Number.isSafeInteger(edge.from_page_id) || edge.from_page_id <= 0) return false;
  if (edge.origin_page_id !== null && edge.origin_page_id !== edge.from_page_id) return false;

  const fromTier = normalizedTier(edge.from_trust_tier);
  const toTier = normalizedTier(edge.to_trust_tier);
  const fromRank = TRUST_TIER_RANK[fromTier];
  const toRank = TRUST_TIER_RANK[toTier];

  const src = edge.link_source;
  const sourceAllowed =
    (src !== null && AUTHORED_SUPERSESSION_SOURCES.has(src)) ||
    (src === 'manual' && (edge.origin_page_id === edge.from_page_id || fromRank >= TRUST_TIER_RANK.operator_curated));
  if (!sourceAllowed) return false;

  if (toTier === 'unknown') {
    return fromTier === 'unknown' || fromRank >= TRUST_TIER_RANK.tool_observed;
  }
  return fromRank >= toRank;
}

function edgeRecencyMicros(edge: SupersedingEdgeRow): bigint {
  const raw = edge.effective_date ?? edge.created_at ?? edge.updated_at;
  if (!raw) return -1n;
  return toEpochMicros(raw) ?? -1n;
}

function compareEdgesByRecencyDesc(a: SupersedingEdgeRow, b: SupersedingEdgeRow): number {
  const da = edgeRecencyMicros(a);
  const db = edgeRecencyMicros(b);
  if (da !== db) return db > da ? 1 : -1;
  if (b.from_page_id !== a.from_page_id) return b.from_page_id - a.from_page_id;
  return a.by_slug.localeCompare(b.by_slug);
}

export interface PromotedCanonicalTarget {
  anchorRow: SearchResult;
  /** Stored trust tier of the superseded anchor page (from hop-1 edge `to_trust_tier`), used to fail-closed ancestor header content on multi-hop chains. */
  anchorTrustTier?: string | null;
  prePenaltyScore: number;
  edge: SupersedingEdgeRow;
  fork: boolean;
}

export interface SupersessionGraphResolution {
  supersededBy: Map<number, string>;
  supersededByTargetId?: Map<number, number>;
  promotions: PromotedCanonicalTarget[];
  truncated: boolean;
  hops: number;
  visitedDemotionCount: number;
  visitedPromotionCount: number;
}

export interface ResolveSupersessionGraphInput {
  results: readonly SearchResult[];
  promoteEnabled: boolean;
  fetchEdges: (pageIds: number[]) => Promise<SupersedingEdgeRow[]>;
  maxHops?: number;
  maxVisited?: number;
  maxAnchors?: number;
  maxKeywordAnchors?: number;
  maxPromotions?: number;
  maxForkLeaves?: number;
  /** When false, only 1-hop demotion runs (rollback / slug-adapter mode). */
  multiHop?: boolean;
}

/** True when `node` can reach itself in >= 1 step in `adj`. */
function isInCycle(start: number, adj: ReadonlyMap<number, SupersedingEdgeRow[]>): boolean {
  const first = adj.get(start);
  if (!first || first.length === 0) return false;
  const seen = new Set<number>();
  const stack: number[] = [];
  for (const e of first) {
    if (e.from_page_id === start) return true;
    if (e.from_page_id > 0 && !seen.has(e.from_page_id)) {
      seen.add(e.from_page_id);
      stack.push(e.from_page_id);
    }
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const nexts = adj.get(cur);
    if (!nexts) continue;
    for (const e of nexts) {
      if (e.from_page_id === start) return true;
      if (e.from_page_id > 0 && !seen.has(e.from_page_id)) {
        seen.add(e.from_page_id);
        stack.push(e.from_page_id);
      }
    }
  }
  return false;
}

/** Collect all terminal edges reachable from `start` in `adj`, avoiding cycle nodes. */
function collectTerminalLeaves(
  start: number,
  adj: ReadonlyMap<number, SupersedingEdgeRow[]>,
  cycleNodes: ReadonlySet<number>,
): SupersedingEdgeRow[] {
  const first = adj.get(start);
  if (!first || first.length === 0) return [];
  const seen = new Set<number>([start]);
  const leaves = new Map<number, SupersedingEdgeRow>();
  const queue: SupersedingEdgeRow[] = [...first];

  while (queue.length > 0) {
    const edge = queue.shift()!;
    const nextId = edge.from_page_id;
    if (nextId <= 0) {
      // Synthetic 1-hop slug-only edge (monkey-patched supersedingPageSlugs adapter)
      leaves.set(nextId - leaves.size, edge);
      continue;
    }
    if (cycleNodes.has(nextId)) continue;
    const outgoing = adj.get(nextId);
    const hasNonCycleOut = outgoing?.some((o) => o.from_page_id > 0 && !cycleNodes.has(o.from_page_id)) ?? false;
    if (!outgoing || outgoing.length === 0) {
      const prev = leaves.get(nextId);
      if (!prev || compareEdgesByRecencyDesc(edge, prev) < 0) leaves.set(nextId, edge);
      continue;
    }
    if (!hasNonCycleOut) {
      // All outgoing edges enter a cycle — do not promote into or past a cycle.
      continue;
    }
    if (seen.has(nextId)) continue;
    seen.add(nextId);
    for (const outEdge of outgoing) {
      if (!seen.has(outEdge.from_page_id)) queue.push(outEdge);
    }
  }
  return [...leaves.values()].sort(compareEdgesByRecencyDesc);
}

/**
 * Pure, deterministic, node-deduplicated hop-by-hop BFS over visible same-source
 * `supersedes` edges. Counts ONLY edge-traversed nodes against `maxVisited`
 * and isolates multi-hop promotion BFS strictly to the top-`maxAnchors` fused
 * candidates while keeping 1-hop demotion for Ranks #16+.
 */
export async function resolveSupersessionGraph(
  input: ResolveSupersessionGraphInput,
): Promise<SupersessionGraphResolution> {
  const maxHops = input.maxHops ?? MAX_SUPERSESSION_HOPS;
  const maxVisited = input.maxVisited ?? MAX_VISITED_NODES;
  const maxAnchors = input.maxAnchors ?? MAX_SUPERSESSION_ANCHORS;
  const maxKeywordAnchors = input.maxKeywordAnchors ?? MAX_SUPERSESSION_KEYWORD_ANCHORS;
  const maxPromotions = input.maxPromotions ?? MAX_SUPERSESSION_PROMOTIONS;
  const maxForkLeaves = input.maxForkLeaves ?? MAX_FORK_LEAVES;
  const multiHop = input.multiHop !== false;

  const supersededBy = new Map<number, string>();
  const supersededByTargetId = new Map<number, number>();
  const promotions: PromotedCanonicalTarget[] = [];

  // Deduplicate page IDs in result rank order, preserving the strongest row per page_id.
  const orderedIds: number[] = [];
  const rowByPageId = new Map<number, SearchResult>();
  for (const r of input.results) {
    if (typeof r.page_id !== 'number' || !Number.isFinite(r.page_id)) continue;
    if (!rowByPageId.has(r.page_id)) {
      rowByPageId.set(r.page_id, r);
      orderedIds.push(r.page_id);
    }
  }
  if (orderedIds.length === 0) {
    return {
      supersededBy,
      promotions,
      truncated: false,
      hops: 0,
      visitedDemotionCount: 0,
      visitedPromotionCount: 0,
    };
  }

  const allAdj = new Map<number, SupersedingEdgeRow[]>();
  const promAdj = new Map<number, SupersedingEdgeRow[]>();
  const seenAllEdges = new Set<string>();
  const seenPromEdges = new Set<string>();
  const queried = new Set<number>(orderedIds);

  const recordEdges = (edges: readonly SupersedingEdgeRow[]) => {
    for (const e of edges) {
      const allKey = `${e.to_page_id}:${e.from_page_id}:${e.by_slug}`;
      if (!seenAllEdges.has(allKey)) {
        seenAllEdges.add(allKey);
        let allList = allAdj.get(e.to_page_id);
        if (!allList) {
          allList = [];
          allAdj.set(e.to_page_id, allList);
        }
        allList.push(e);
      }
      if (isPromotableEdge(e)) {
        const promKey = `${e.to_page_id}:${e.from_page_id}`;
        if (!seenPromEdges.has(promKey)) {
          seenPromEdges.add(promKey);
          let pList = promAdj.get(e.to_page_id);
          if (!pList) {
            pList = [];
            promAdj.set(e.to_page_id, pList);
          }
          pList.push(e);
        }
      }
    }
  };

  // Hop 1: ONE batched read covering both top-K anchors and Ranks #16+ tail.
  const hop1Edges = await input.fetchEdges(orderedIds);
  recordEdges(hop1Edges);

  const anchorIds: number[] = [];
  const anchorIdSet = new Set<number>();
  if (multiHop) {
    // Distinct-template anchor budget: identical repeated-template echoes share
    // one template slot so 10+ stale echoes cannot starve a superseded anchor,
    // and an edge-bearing duplicate upgrades an unlinked echo slot holder.
    const edgeRank = (id: number) => (promAdj.has(id) ? 2 : allAdj.has(id) ? 1 : 0);
    const seenTemplates = new Map<string, number>();
    let uniqueTemplates = 0;
    for (const id of orderedIds) {
      const row = rowByPageId.get(id);
      const norm = row?.chunk_text ? stripLeadingLogEnvelope(row.chunk_text).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim() : '';
      const existingIdx = norm.length >= 20 ? seenTemplates.get(norm) : undefined;
      if (existingIdx !== undefined) {
        const holderId = anchorIds[existingIdx]!;
        if (edgeRank(id) > edgeRank(holderId)) {
          anchorIdSet.delete(holderId);
          anchorIds[existingIdx] = id;
          anchorIdSet.add(id);
        }
        continue;
      }
      if (uniqueTemplates >= maxAnchors) continue;
      if (norm.length >= 20) seenTemplates.set(norm, anchorIds.length);
      uniqueTemplates++;
      anchorIds.push(id);
      anchorIdSet.add(id);
    }
    let kwExtra = 0;
    for (const preferEdges of [true, false]) {
      for (const id of orderedIds) {
        if (anchorIdSet.has(id)) continue;
        if (kwExtra >= maxKeywordAnchors) break;
        const row = rowByPageId.get(id);
        if (row?.keyword_hit !== true || row.keyword_relaxed === true) continue;
        if (preferEdges && edgeRank(id) === 0) continue;
        anchorIds.push(id);
        anchorIdSet.add(id);
        kwExtra++;
      }
    }
  }
  const tailIds = multiHop ? orderedIds.filter((id) => !anchorIdSet.has(id)) : orderedIds;

  if (!multiHop) {
    for (const id of orderedIds) {
      const edges = allAdj.get(id);
      if (edges && edges.length > 0) {
        supersededBy.set(id, edges[0]!.by_slug);
        if (edges[0]!.from_page_id > 0) supersededByTargetId.set(id, edges[0]!.from_page_id);
      }
    }
    return {
      supersededBy,
      supersededByTargetId,
      promotions,
      truncated: false,
      hops: hop1Edges.length > 0 ? 1 : 0,
      visitedDemotionCount: 0,
      visitedPromotionCount: 0,
    };
  }

  // Separate visited sets for demotion and promotion (counting ONLY edge-traversed nodes).
  const visitedDemotion = new Set<number>();
  const visitedPromotion = new Set<number>();
  let demotionFrontier = new Set<number>();
  let promotionFrontier = new Set<number>();
  let demotionTruncated = false;
  let promotionTruncated = false;
  let hops = 0;

  // Seed hop-1 edge-traversed nodes strictly from top-MAX_SUPERSESSION_ANCHORS.
  for (const anchorId of anchorIds) {
    for (const e of allAdj.get(anchorId) ?? []) {
      if (e.from_page_id > 0 && !visitedDemotion.has(e.from_page_id)) {
        visitedDemotion.add(e.from_page_id);
        demotionFrontier.add(e.from_page_id);
      }
    }
    if (input.promoteEnabled) {
      for (const e of promAdj.get(anchorId) ?? []) {
        if (e.from_page_id > 0 && !visitedPromotion.has(e.from_page_id)) {
          visitedPromotion.add(e.from_page_id);
          promotionFrontier.add(e.from_page_id);
        }
      }
    }
  }

  if (visitedDemotion.size > 0 || visitedPromotion.size > 0) hops = 1;
  if (visitedDemotion.size > maxVisited) {
    demotionTruncated = true;
    demotionFrontier.clear();
  }
  if (visitedPromotion.size > maxVisited) {
    promotionTruncated = true;
    promotionFrontier.clear();
  }

  // Multi-hop BFS up to maxHops, plus terminal-leaf verification at hop === maxHops.
  let currentDepth = 1;
  while (demotionFrontier.size > 0 || promotionFrontier.size > 0) {
    const toFetch = new Set<number>();
    for (const id of demotionFrontier) if (!queried.has(id)) toFetch.add(id);
    for (const id of promotionFrontier) if (!queried.has(id)) toFetch.add(id);
    if (toFetch.size > 0) {
      const ids = [...toFetch];
      for (const id of ids) queried.add(id);
      const batch = await input.fetchEdges(ids);
      recordEdges(batch);
    }

    const nextDem = new Set<number>();
    const nextProm = new Set<number>();
    let sawNextEdge = false;

    for (const id of demotionFrontier) {
      for (const e of allAdj.get(id) ?? []) {
        if (e.from_page_id <= 0) continue;
        sawNextEdge = true;
        if (!visitedDemotion.has(e.from_page_id)) {
          visitedDemotion.add(e.from_page_id);
          nextDem.add(e.from_page_id);
        }
      }
    }
    if (input.promoteEnabled) {
      for (const id of promotionFrontier) {
        for (const e of promAdj.get(id) ?? []) {
          if (e.from_page_id <= 0) continue;
          sawNextEdge = true;
          if (!visitedPromotion.has(e.from_page_id)) {
            visitedPromotion.add(e.from_page_id);
            nextProm.add(e.from_page_id);
          }
        }
      }
    }

    if (!sawNextEdge) break;
    if (currentDepth >= maxHops) {
      if (nextDem.size > 0) demotionTruncated = true;
      if (nextProm.size > 0) promotionTruncated = true;
      break;
    }
    currentDepth++;
    hops = currentDepth;
    if (visitedDemotion.size > maxVisited) {
      demotionTruncated = true;
      nextDem.clear();
    }
    if (visitedPromotion.size > maxVisited) {
      promotionTruncated = true;
      nextProm.clear();
    }
    demotionFrontier = nextDem;
    promotionFrontier = nextProm;
  }
  const truncated = demotionTruncated || promotionTruncated;

  // Detect all cycle nodes in the discovered graph.
  const cycleNodes = new Set<number>();
  for (const node of allAdj.keys()) {
    if (isInCycle(node, allAdj)) cycleNodes.add(node);
  }

  // Resolve anchor demotion and canonical promotions.
  const promotedPageIds = new Set<number>();
  for (const anchorId of anchorIds) {
    const anchorEdges = allAdj.get(anchorId);
    if (!anchorEdges || anchorEdges.length === 0) continue;
    if (cycleNodes.has(anchorId)) continue;

    const demLeaves = collectTerminalLeaves(anchorId, allAdj, cycleNodes);
    if (demLeaves.length > 0) {
      supersededBy.set(anchorId, demLeaves[0]!.by_slug);
      if (demLeaves[0]!.from_page_id > 0) supersededByTargetId.set(anchorId, demLeaves[0]!.from_page_id);
    } else {
      // Path led into a cycle or synthetic slug; fall back to hop-1 non-cycle superseder if any.
      const fallback = anchorEdges.find((e) => !cycleNodes.has(e.from_page_id));
      if (fallback) {
        supersededBy.set(anchorId, fallback.by_slug);
        if (fallback.from_page_id > 0) supersededByTargetId.set(anchorId, fallback.from_page_id);
      }
    }

    if (input.promoteEnabled && !promotionTruncated && promotions.length < maxPromotions) {
      const promLeaves = collectTerminalLeaves(anchorId, promAdj, cycleNodes)
        .filter((e) => e.from_page_id > 0 && e.from_page_id !== anchorId);
      if (promLeaves.length > 0) {
        const isFork = promLeaves.length >= 2;
        const kept = promLeaves.slice(0, maxForkLeaves);
        const anchorRow = rowByPageId.get(anchorId)!;
        const anchorTrustTier = anchorEdges.find((e) => e.to_trust_tier !== null)?.to_trust_tier ?? null;
        const prePenaltyScore = Number.isFinite(anchorRow.score) ? anchorRow.score : 0;
        for (const leaf of kept) {
          if (promotions.length >= maxPromotions) break;
          if (promotedPageIds.has(leaf.from_page_id)) continue;
          promotedPageIds.add(leaf.from_page_id);
          promotions.push({
            anchorRow,
            anchorTrustTier,
            prePenaltyScore,
            edge: leaf,
            fork: isFork,
          });
        }
      }
    }
  }

  // Ranks #16+: preserve 1-hop demotion without consuming promotion BFS budget.
  for (const tailId of tailIds) {
    if (supersededBy.has(tailId) || cycleNodes.has(tailId)) continue;
    const edges = allAdj.get(tailId);
    if (!edges || edges.length === 0) continue;
    const first = [...edges].sort(compareEdgesByRecencyDesc)[0];
    if (first && !cycleNodes.has(first.from_page_id)) {
      supersededBy.set(tailId, first.by_slug);
      if (first.from_page_id > 0) supersededByTargetId.set(tailId, first.from_page_id);
    }
  }

  return {
    supersededBy,
    supersededByTargetId,
    promotions,
    truncated,
    hops,
    visitedDemotionCount: visitedDemotion.size,
    visitedPromotionCount: visitedPromotion.size,
  };
}

/**
 * True when `engine.supersedingPageSlugs` was monkey-patched on this instance
 * (e.g. unit tests spying on or fault-injecting `supersedingPageSlugs`) OR when
 * the engine does not implement `supersedingPageEdges`.
 */
export function usesLegacySupersedingSlugs(engine: BrainEngine): boolean {
  if (typeof engine.supersedingPageEdges !== 'function') return true;
  const proto = Object.getPrototypeOf(engine) as { supersedingPageSlugs?: unknown } | null;
  if (typeof proto?.supersedingPageSlugs !== 'function') return false;
  if (Object.prototype.hasOwnProperty.call(engine, 'supersedingPageEdges')) return false;
  const ownSlugs = Object.getOwnPropertyDescriptor(engine, 'supersedingPageSlugs');
  return ownSlugs !== undefined && ownSlugs.value !== proto.supersedingPageSlugs;
}

/**
 * Read single-hop visible `supersedes` edges from `engine`, delegating to
 * `supersedingPageSlugs` when monkey-patched in tests or absent on a mock.
 */
export async function fetchSupersedingEdgesFromEngine(
  engine: BrainEngine,
  pageIds: number[],
  policy?: PageReadPolicy,
): Promise<{ edges: SupersedingEdgeRow[]; legacyAdapter: boolean }> {
  if (pageIds.length === 0) return { edges: [], legacyAdapter: false };
  if (usesLegacySupersedingSlugs(engine)) {
    const slugs = await engine.supersedingPageSlugs(pageIds, policy);
    const edges: SupersedingEdgeRow[] = [];
    for (const [toId, bySlug] of slugs) {
      edges.push({
        to_page_id: toId,
        from_page_id: -1,
        by_slug: bySlug,
        source_id: policy?.sourceId ?? 'default',
        link_source: null,
        origin_page_id: null,
        effective_date: null,
        updated_at: null,
        created_at: null,
        from_trust_tier: null,
        to_trust_tier: null,
      });
    }
    return { edges, legacyAdapter: true };
  }
  const edges = await engine.supersedingPageEdges(pageIds, policy ?? {});
  return { edges, legacyAdapter: false };
}

function cleanSingleLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * Conditional active-supersession marker (Arm 3 / A2): emitted ONLY on pages
 * with a true resolved `supersedes` edge (`supersession_promoted_from` set),
 * capped <= 160 chars. Returns null on clean non-superseded control pages
 * (zero token overhead). Never emits a 4th `lineage_score` field.
 */
function isRestrictedAncestor(anchor: SearchResult, anchorTrustTier?: string | null, anchorFlagged = false): boolean {
  return (
    anchorFlagged ||
    isQuotedPageType(anchor.type) ||
    Boolean(anchor.quoted) ||
    Boolean(anchor.unverified) ||
    Boolean(anchor.content_flag) ||
    quotesTier(anchorTrustTier ?? anchor.trust_tier)
  );
}

function resolvedAnchorTrustTier(target: PromotedCanonicalTarget): string | null {
  if (target.anchorTrustTier !== undefined) return target.anchorTrustTier;
  return target.edge.to_page_id === target.anchorRow.page_id ? target.edge.to_trust_tier : null;
}

function capHeader(full: string): string {
  if (full.length <= MAX_RERANK_HEADER_CHARS) return full;
  const innerMax = MAX_RERANK_HEADER_CHARS - 2; // '[' + ']'
  const inner = truncateUtf8(full.slice(1, -1), innerMax).trimEnd();
  return `[${inner}]`;
}

function buildSupersessionHeader(anchor: SearchResult, anchorTrustTier?: string | null, anchorFlagged = false): string | null {
  const restricted = isRestrictedAncestor(anchor, anchorTrustTier, anchorFlagged);
  const rawTitle = restricted ? anchor.slug : (anchor.title || anchor.slug);
  const title = cleanSingleLine(neutralizeToolCalls(rawTitle, true));
  if (!title) return null;
  const lead = restricted ? '' : cleanSingleLine(neutralizeToolCalls(anchor.chunk_text || ''));
  return capHeader(lead ? `[ACTIVE, supersedes ${title} — ${lead}]` : `[ACTIVE, supersedes ${title}]`);
}

export function formatSupersessionHeader(row: SearchResult): string | null {
  if (!row.supersession_promoted_from) return null;
  if (typeof row.supersession_tag === 'string' && row.supersession_tag.length > 0) {
    return row.supersession_tag;
  }
  const title = cleanSingleLine(neutralizeToolCalls(row.supersession_ancestor_title || row.supersession_promoted_from, true));
  if (!title) return null;
  const lead = cleanSingleLine(neutralizeToolCalls(row.supersession_ancestor_lead || ''));
  return capHeader(lead ? `[ACTIVE, supersedes ${title} — ${lead}]` : `[ACTIVE, supersedes ${title}]`);
}



function frontmatterScalarMatches(actual: unknown, expected: FrontmatterValue): boolean {
  const forms: unknown[] = [expected];
  if (typeof expected === 'string') {
    if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(expected)) forms.push(Number(expected));
    if (expected === 'true' || expected === 'false') forms.push(expected === 'true');
  }
  if (Array.isArray(actual)) {
    return actual.some((item) => forms.includes(item));
  }
  return forms.includes(actual);
}

function frontmatterMatchesWhere(frontmatter: Record<string, unknown> | null | undefined, where: FrontmatterWhere): boolean {
  if (!frontmatter || typeof frontmatter !== 'object') return false;
  for (const [key, values] of Object.entries(where)) {
    const actual = frontmatter[key];
    if (!values.some((v) => frontmatterScalarMatches(actual, v))) return false;
  }
  return true;
}

async function filterHydratedByWhere(
  engine: BrainEngine,
  rows: SearchResult[],
  where: FrontmatterWhere | undefined,
  policy?: PageReadPolicy,
): Promise<SearchResult[]> {
  if (!where || Object.keys(where).length === 0 || rows.length === 0) return rows;
  if (!lacksRawSql(engine)) {
    return keepFrontmatterMatches(engine, rows, where);
  }
  const kept: SearchResult[] = [];
  for (const row of rows) {
    const page = await engine.getPage(row.slug, {
      sourceId: row.source_id ?? 'default',
      excludePrivate: policy?.excludePrivate,
    });
    if (page && frontmatterMatchesWhere(page.frontmatter, where)) kept.push(row);
  }
  return kept;
}

function slugExcludedByOpts(slug: string, searchOpts?: SearchOpts): boolean {
  if (!searchOpts) return false;
  if (searchOpts.exclude_slugs?.includes(slug)) return true;
  const hardExcludes = resolveHardExcludes(searchOpts.exclude_slug_prefixes, searchOpts.include_slug_prefixes);
  return hardExcludes.some((prefix) => slug.startsWith(prefix));
}

function typeAllowedByOpts(type: string, searchOpts?: SearchOpts): boolean {
  if (!searchOpts) return true;
  if (searchOpts.types && searchOpts.types.length > 0 && !searchOpts.types.includes(type as SearchResult['type'])) {
    return false;
  }
  if (searchOpts.type && type !== searchOpts.type) return false;
  return true;
}

export interface HydratePromotionsOpts {
  searchOpts?: SearchOpts;
  operators?: ParsedQueryOperators;
  query?: string;
  policy?: PageReadPolicy;
  degraded?: DegradedStageEntry[];
  stampUnverified?: (engine: BrainEngine, rows: SearchResult[], policy?: PageReadPolicy) => Promise<void>;
  /** Called when resolveFrozenHits rejects a target under caller ACL/visibility/safe-chunk policy. */
  onInaccessibleTarget?: (pageId: number) => void;
}

/**
 * Hydrate promoted canonical terminal pages via `engine.resolveFrozenHits`
 * (shared across Postgres, PGLite, RustEngine, and owner-ipc), enforcing all
 * caller `SearchOpts` filters, negative query operators, provenance demotion,
 * and unverified extraction stamping. Fail-open on read errors; rethrows
 * capability refusals.
 */
export async function hydrateAndInsertPromotions(
  engine: BrainEngine,
  results: SearchResult[],
  promotions: readonly PromotedCanonicalTarget[],
  opts: HydratePromotionsOpts,
): Promise<SearchResult[]> {
  if (promotions.length === 0) return [];
  const searchOpts = opts.searchOpts;
  const existingByPageId = new Map<number, SearchResult[]>();
  for (const r of results) {
    let list = existingByPageId.get(r.page_id);
    if (!list) {
      list = [];
      existingByPageId.set(r.page_id, list);
    }
    list.push(r);
  }

  const dateBounds: DateBounds | undefined =
    searchOpts?.afterDate || searchOpts?.beforeDate || opts.policy?.beforeDate
      ? {
          afterDate: searchOpts?.afterDate,
          afterDateInclusive: searchOpts?.afterDateInclusive,
          beforeDate: searchOpts?.beforeDate ?? opts.policy?.beforeDate,
          beforeDateInclusive: searchOpts?.beforeDate ? searchOpts.beforeDateInclusive : opts.policy?.beforeDateInclusive,
        }
      : undefined;

  const anchorFlaggedIds = new Set<number>();
  let contentFlagsFailed = false;
  if (typeof engine.getContentFlagsByPageIds === 'function') {
    const anchorIds = [...new Set(
      promotions
        .map((t) => t.anchorRow.page_id)
        .filter((id): id is number => typeof id === 'number' && Number.isFinite(id)),
    )];
    if (anchorIds.length > 0) {
      const flagScope = opts.policy
        ? {
            ...(opts.policy.sourceId ? { sourceId: opts.policy.sourceId } : {}),
            ...(opts.policy.sourceIds?.length ? { sourceIds: opts.policy.sourceIds } : {}),
            ...(opts.policy.excludePrivate ? { excludePrivate: opts.policy.excludePrivate } : {}),
          }
        : undefined;
      try {
        const flags = await engine.getContentFlagsByPageIds(
          anchorIds,
          flagScope && Object.keys(flagScope).length > 0 ? flagScope : undefined,
        );
        for (const id of flags.keys()) anchorFlaggedIds.add(id);
      } catch (err) {
        rethrowCapabilityRefusal(err);
        contentFlagsFailed = true;
      }
    }
  }

  const toHydrate: Array<{ ord: number; target: PromotedCanonicalTarget; key: FrozenHitKey }> = [];
  const promotedRows: SearchResult[] = [];

  for (const target of promotions) {
    const existing = existingByPageId.get(target.edge.from_page_id);
    if (existing && existing.length > 0) {
      const boostScore = target.prePenaltyScore + 1e-6;
      for (const row of existing) {
        if (!row.supersession_promoted_from) {
          row.supersession_promoted_from = target.anchorRow.slug;
          const anchorFlagged = contentFlagsFailed || anchorFlaggedIds.has(target.anchorRow.page_id);
          const tag = buildSupersessionHeader(target.anchorRow, resolvedAnchorTrustTier(target), anchorFlagged);
          if (tag) row.supersession_tag = tag;
        } else if (!row.supersession_tag) {
          const tag = formatSupersessionHeader(row);
          if (tag) row.supersession_tag = tag;
        }
        if (target.fork) row.supersession_fork = true;
        if (Number.isFinite(boostScore)) {
          const anchorTier = keywordTier(target.anchorRow);
          const rowTier = keywordTier(row);
          if (anchorTier !== undefined && rowTier !== undefined && rowTier !== anchorTier) {
            if (rowTier < anchorTier) row.score = boostScore;
          } else if (row.score < boostScore) {
            row.score = boostScore;
          }
        }
        promotedRows.push(row);
      }
      continue;
    }

    // Code-chunk filters (language/symbolKind) cannot be guaranteed on arbitrary promoted prose pages.
    if (searchOpts?.language || searchOpts?.symbolKind) continue;
    if (slugExcludedByOpts(target.edge.by_slug, searchOpts)) continue;
    if (
      dateBounds &&
      !pageSatisfiesDateBounds(
        {
          effective_date: target.edge.effective_date,
          updated_at: target.edge.updated_at,
          created_at: target.edge.created_at,
        },
        dateBounds,
      )
    ) {
      continue;
    }

    const ord = toHydrate.length;
    toHydrate.push({
      ord,
      target,
      key: {
        source_id: target.edge.source_id,
        slug: target.edge.by_slug,
        chunk_id: 0,
        ord,
      },
    });
  }

  if (toHydrate.length === 0 || typeof engine.resolveFrozenHits !== 'function') {
    return promotedRows;
  }

  const frozenScope: PageReadPolicy = {
    ...(opts.policy?.sourceId ? { sourceId: opts.policy.sourceId } : {}),
    ...(opts.policy?.sourceIds?.length ? { sourceIds: opts.policy.sourceIds } : {}),
    ...(opts.policy?.excludePrivate ? { excludePrivate: opts.policy.excludePrivate } : {}),
    ...(opts.policy?.requireSafeChunks !== undefined ? { requireSafeChunks: opts.policy.requireSafeChunks } : {}),
    ...(opts.policy?.takesHoldersAllowList !== undefined ? { takesHoldersAllowList: opts.policy.takesHoldersAllowList } : {}),
    ...(opts.policy?.minTrust ? { minTrust: opts.policy.minTrust } : {}),
    ...(opts.policy?.suppressFlagged ? { suppressFlagged: opts.policy.suppressFlagged } : {}),
    ...(dateBounds?.beforeDate ? { beforeDate: dateBounds.beforeDate, beforeDateInclusive: dateBounds.beforeDateInclusive } : {}),
  };

  let hydratedRaw;
  try {
    hydratedRaw = await engine.resolveFrozenHits(toHydrate.map((h) => h.key), frozenScope);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    const reason = isTimeoutError(err) ? 'timeout' : 'provider_error';
    if (opts.degraded) pushDegraded(opts.degraded, 'supersede_check_failed', reason);
    warnOncePerProcess(
      'search-supersede-hydrate-failed',
      `[gbrain] supersession canonical hydration failed (${reason}; fail-open)`,
    );
    return promotedRows;
  }

  const byOrd = new Map<number, (typeof hydratedRaw)[number]>();
  for (const row of hydratedRaw) {
    if (!byOrd.has(row.ord)) byOrd.set(row.ord, row);
  }

  const lowDetail = searchOpts?.detail?.trim().toLowerCase() === 'low';
  let built: SearchResult[] = [];
  for (const item of toHydrate) {
    const row = byOrd.get(item.ord);
    if (!row) {
      if (item.target.edge.from_page_id > 0) {
        opts.onInaccessibleTarget?.(item.target.edge.from_page_id);
      }
      continue;
    }
    if (!typeAllowedByOpts(row.type, searchOpts)) continue;
    let chunkId = row.chunk_id;
    let chunkIndex = row.chunk_index ?? 0;
    let chunkText = row.chunk_text;
    let chunkSource = row.chunk_source ?? 'compiled_truth';
    // Segmented pages retire chunk_index=0 when the opening segment is edited; fall back to
    // document-ordered live chunks on the already visibility/policy-vetted page.
    if ((chunkId == null || !chunkText || chunkText.trim().length === 0) && typeof engine.getChunks === 'function') {
      try {
        const chunks = await engine.getChunks(row.slug, {
          sourceId: row.source_id,
          excludePrivate: opts.policy?.excludePrivate,
          requireSafeChunks: opts.policy?.requireSafeChunks,
        });
        const picked = chunks.find((c) =>
          c.chunk_text && c.chunk_text.trim().length > 0 && (!lowDetail || c.chunk_source === 'compiled_truth'),
        );
        if (picked) {
          chunkId = picked.id;
          chunkIndex = picked.chunk_index;
          chunkText = picked.chunk_text;
          chunkSource = picked.chunk_source ?? 'compiled_truth';
        }
      } catch (err) {
        rethrowCapabilityRefusal(err);
      }
    }
    if (chunkId == null || !chunkText || chunkText.trim().length === 0) continue;
    if (lowDetail && chunkSource !== 'compiled_truth') continue;

    const score = item.target.prePenaltyScore + 1e-6;
    const builtRow: SearchResult = {
      slug: row.slug,
      page_id: row.page_id,
      title: row.title ?? row.slug,
      type: row.type as SearchResult['type'],
      chunk_text: chunkText,
      chunk_source: chunkSource as SearchResult['chunk_source'],
      chunk_id: chunkId,
      chunk_index: chunkIndex,
      score,
      base_score: score,
      stale: false,
      source_id: row.source_id,
      effective_date: row.effective_date == null
        ? null
        : row.effective_date instanceof Date
          ? row.effective_date.toISOString()
          : String(row.effective_date),
      effective_date_source: row.effective_date_source as SearchResult['effective_date_source'],
      ...(item.target.anchorRow.keyword_hit ? { keyword_hit: true } : {}),
      ...(item.target.anchorRow.keyword_relaxed ? { keyword_relaxed: true as const } : {}),
      supersession_promoted_from: item.target.anchorRow.slug,
      ...(item.target.fork ? { supersession_fork: true as const } : {}),
    };
    const anchorFlagged = contentFlagsFailed || anchorFlaggedIds.has(item.target.anchorRow.page_id);
    const tag = buildSupersessionHeader(item.target.anchorRow, resolvedAnchorTrustTier(item.target), anchorFlagged);
    if (tag) builtRow.supersession_tag = tag;
    built.push(builtRow);
  }

  if (built.length === 0) return promotedRows;

  // Enforce caller frontmatter `where` and negative query operators.
  try {
    built = await filterHydratedByWhere(engine, built, searchOpts?.where, opts.policy);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return promotedRows;
  }
  if (opts.operators) {
    built = filterExcludedRows(built, opts.operators);
  }
  if (built.length === 0) return promotedRows;

  // Stamp unverified extraction quarantine + generated-page demotion on newly hydrated rows.
  if (opts.stampUnverified) {
    await opts.stampUnverified(engine, built, hasReadPolicy(opts.policy) ? opts.policy : undefined);
  }
  if (opts.query) {
    await applyGeneratedDemotion(engine, built, opts.query, {
      sourceId: opts.policy?.sourceId,
      sourceIds: opts.policy?.sourceIds,
      excludePrivate: opts.policy?.excludePrivate,
      ...(dateBounds?.beforeDate ? { beforeDate: dateBounds.beforeDate, beforeDateInclusive: dateBounds.beforeDateInclusive } : {}),
    });
  }

  for (const r of built) {
    results.push(r);
    promotedRows.push(r);
  }
  return promotedRows;
}

/**
 * A3 (`stampKeywordRows`): stamp terminal `superseded` / `superseded_by` on
 * `search(match="keyword")` and `mcp_keyword_only` rows without modifying row
 * order, scores, `totalCount`, or keyset cursors. Matches `supersedingPageSlugs`
 * visibility (enforcing live-page, read-policy, and `beforeDate` filters; safe-chunk
 * fencing is enforced on chunk hydration).
 */
export async function stampKeywordSupersession(
  engine: BrainEngine,
  results: SearchResult[],
  policy?: PageReadPolicy,
  degraded?: DegradedStageEntry[],
  hasAnyEdges?: (engine: BrainEngine) => Promise<boolean>,
): Promise<void> {
  if (results.length === 0) return;
  try {
    if (hasAnyEdges && !(await hasAnyEdges(engine))) return;
    const effectivePolicy = hasReadPolicy(policy) ? policy : undefined;
    const useLegacy = usesLegacySupersedingSlugs(engine);
    const resolved = await resolveSupersessionGraph({
      results,
      promoteEnabled: false,
      multiHop: !useLegacy,
      fetchEdges: async (ids) => (await fetchSupersedingEdgesFromEngine(engine, ids, effectivePolicy)).edges,
    });
    if (resolved.truncated && degraded) {
      pushDegraded(degraded, 'supersede_chain_truncated', 'bounds_exceeded');
    }
    for (const r of results) {
      const by = resolved.supersededBy.get(r.page_id);
      if (by !== undefined) {
        r.superseded = true;
        r.superseded_by = by;
      }
    }
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', 'links')) return;
    if (degraded) {
      pushDegraded(degraded, 'supersede_check_failed', isTimeoutError(err) ? 'timeout' : 'provider_error');
    }
  }
}

export interface RunSupersessionStageOpts {
  policy?: PageReadPolicy;
  promoteEnabled?: boolean;
  offset?: number;
  heldCount?: number;
  query?: string;
  searchOpts?: SearchOpts;
  operators?: ParsedQueryOperators;
  trace?: TargetTrace;
  degraded?: DegradedStageEntry[];
  hasAnyEdges: (engine: BrainEngine) => Promise<boolean>;
  stampUnverified?: (engine: BrainEngine, rows: SearchResult[], policy?: PageReadPolicy) => Promise<void>;
  penalty: number;
}

export interface PreparedSupersessionRead {
  resolved: SupersessionGraphResolution | null;
  promoteEligible: boolean;
  /** True on chronology/history or historical-version queries under opt-in Arm 3: retain predecessor without score demotion. */
  preservePredecessor?: boolean;
  effectivePolicy: PageReadPolicy | undefined;
}

/**
 * Pure-read half of the post-fusion supersession stage. Keyed solely on the
 * entry result set (page_ids and rank order), so `runPostFusionStages` starts
 * it concurrently alongside backlink, salience, recency, graph and alias reads.
 */
export async function readSupersessionForPostFusion(
  engine: BrainEngine,
  results: readonly SearchResult[],
  opts: Pick<RunSupersessionStageOpts, 'policy' | 'promoteEnabled' | 'offset' | 'heldCount' | 'query' | 'searchOpts' | 'hasAnyEdges'>,
): Promise<PreparedSupersessionRead> {
  const effectivePolicy = hasReadPolicy(opts.policy) ? opts.policy : undefined;
  const useLegacy = usesLegacySupersedingSlugs(engine);
  const rollbackOff = opts.promoteEnabled !== true;
  const isChangeHistory = !rollbackOff && isChangeHistoryQuery(opts.query);
  const isExplicitPrior = !rollbackOff && !isChangeHistory && isExplicitPriorVersionQuery(opts.query);
  const hasTemporalCutoff = Boolean(effectivePolicy?.beforeDate);
  // Governing-state "as of <date>" queries with an active beforeDate/--until cutoff MUST keep
  // bounded promotion and predecessor demotion active so the revision active at the cutoff
  // outranks older superseded predecessors; only explicit prior-version, change-history, or
  // unbounded as-of queries suppress promotion/demotion.
  const isUnboundedAsOf = !rollbackOff && !isChangeHistory && !isExplicitPrior && !hasTemporalCutoff && HISTORICAL_AS_OF_RE.test(opts.query?.trim() ?? '');
  const isHistorical = isExplicitPrior || isUnboundedAsOf;
  // Promote identically regardless of offset so slice(offset, offset + limit) stays pagination-consistent
  // (no skipped or duplicated rows between page 1 and page 2+); skip only on keyless anyWordFill held-row passes
  // or explicit prior-version / unbounded as-of queries (change-history queries still hydrate the replacement so BOTH survive).
  const promoteEligible =
    !useLegacy &&
    !rollbackOff &&
    (opts.heldCount ?? 0) === 0 &&
    !isHistorical;
  const preservePredecessor = isChangeHistory || isHistorical;
  if (results.length === 0 || !(await opts.hasAnyEdges(engine))) {
    return { resolved: null, promoteEligible, preservePredecessor, effectivePolicy };
  }
  const upperCutoff: DateBounds | undefined = effectivePolicy?.beforeDate
    ? { beforeDate: effectivePolicy.beforeDate, beforeDateInclusive: effectivePolicy.beforeDateInclusive }
    : undefined;
  try {
    const resolved = await resolveSupersessionGraph({
      results,
      promoteEnabled: promoteEligible,
      multiHop: !useLegacy && !rollbackOff,
      fetchEdges: async (ids) => {
        const { edges } = await fetchSupersedingEdgesFromEngine(engine, ids, effectivePolicy);
        if (rollbackOff) return edges;
        // Enforce caller slug exclusions and upper temporal cutoff BEFORE graph traversal
        // so inaccessible/excluded corrections never promote, demote, or emit annotations.
        return edges.filter((e) => {
          if (slugExcludedByOpts(e.by_slug, opts.searchOpts)) return false;
          if (upperCutoff && (e.effective_date || e.updated_at || e.created_at)) {
            if (!pageSatisfiesDateBounds({ effective_date: e.effective_date, updated_at: e.updated_at, created_at: e.created_at }, upperCutoff)) {
              return false;
            }
          }
          return true;
        });
      },
    });
    return { resolved, promoteEligible, preservePredecessor, effectivePolicy };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', 'links')) {
      return { resolved: null, promoteEligible, preservePredecessor, effectivePolicy };
    }
    throw err;
  }
}

/**
 * Apply half of the post-fusion supersession stage: hydrates promoted canonical
 * leaves using each anchor's current post-boost pre-penalty score, then stamps
 * and penalizes superseded rows.
 */
export async function applyPreparedSupersession(
  engine: BrainEngine,
  results: SearchResult[],
  prepared: PreparedSupersessionRead,
  opts: Pick<RunSupersessionStageOpts, 'query' | 'searchOpts' | 'operators' | 'trace' | 'degraded' | 'stampUnverified' | 'penalty'>,
): Promise<void> {
  const { resolved, promoteEligible, preservePredecessor, effectivePolicy } = prepared;
  if (!resolved) return;

  if (resolved.truncated && opts.degraded) {
    pushDegraded(opts.degraded, 'supersede_chain_truncated', 'bounds_exceeded');
  }

  const inaccessibleTargets = new Set<number>();
  if (promoteEligible && resolved.promotions.length > 0) {
    // Refresh each promotion's pre-penalty score from the anchor's post-boost score.
    const refreshed = resolved.promotions.map((p) => ({
      ...p,
      prePenaltyScore: Number.isFinite(p.anchorRow.score) ? p.anchorRow.score : p.prePenaltyScore,
    }));
    await hydrateAndInsertPromotions(engine, results, refreshed, {
      searchOpts: opts.searchOpts,
      operators: opts.operators,
      query: opts.query,
      policy: effectivePolicy,
      degraded: opts.degraded,
      stampUnverified: opts.stampUnverified,
      onInaccessibleTarget: (pageId) => { inaccessibleTargets.add(pageId); },
    });
  }

  for (const r of results) {
    const by = resolved.supersededBy.get(r.page_id);
    if (by !== undefined) {
      const targetId = resolved.supersededByTargetId?.get(r.page_id);
      // Hard inaccessible-correction non-leak invariant (COO Ruling 259117000258445312):
      // if caller ACL/visibility blocked the target, do not demote or annotate the visible row.
      if (targetId !== undefined && inaccessibleTargets.has(targetId)) continue;
      if (!preservePredecessor) {
        r.score *= opts.penalty;
        r.supersede_penalty = opts.penalty;
      }
      r.superseded = true;
      r.superseded_by = by;
    }
  }

  if (opts.trace && promoteEligible) {
    opts.trace.observe('supersession_promote', results);
  }
}


