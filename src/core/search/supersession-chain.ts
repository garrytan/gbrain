/**
 * Which page replaced a found page, over visible same-source `supersedes`
 * edges, and the keyword rows' `superseded` marks.
 *
 * `resolveSupersessionGraph` with `multiHop` off reads one hop (hybrid
 * search's supersession stage). With it on (keyword search):
 *   - it walks at most MAX_SUPERSESSION_HOPS hops and MAX_VISITED_NODES pages
 *     reached over an edge, from the first MAX_SUPERSESSION_ANCHORS results
 *     plus up to MAX_SUPERSESSION_KEYWORD_ANCHORS exact keyword hits; every
 *     later result still reads one hop;
 *   - the pages of a mutual cycle (A <-> B) replace nothing;
 *   - of two or more newest pages, the most recent one is named
 *     (COALESCE(effective_date, created_at) DESC, from_page_id DESC);
 *   - a graph past those limits is reported as `supersede_chain_truncated:
 *     bounds_exceeded`.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { stripLeadingLogEnvelope } from './dedup.ts';
import type {
  DegradedStageEntry,
  PageReadPolicy,
  SearchResult,
  SupersedingEdgeRow,
} from '../types.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { toEpochMicros } from './date-bounds.ts';
import { isTimeoutError, pushDegraded } from './hybrid/degraded.ts';
import { hasReadPolicy } from './read-policy-sql.ts';

export const MAX_SUPERSESSION_HOPS = 8;
export const MAX_VISITED_NODES = 64;
export const MAX_SUPERSESSION_ANCHORS = 15;
export const MAX_SUPERSESSION_KEYWORD_ANCHORS = 5;

const HISTORICAL_ARTIFACT_RE =
  /\b(?:old|older|original|initial|former|previous|prior|superseded|deprecated|obsolete|outdated|archived|historical|earlier)\s+(?:version|revision|edition|draft|policy|runbook|spec|specification|config|configuration|value|setting|rule|decision|pricing|rate|limit|tier|contract|plan|doc|document|note|record|state)\b/i;
const HISTORICAL_STATE_RE =
  /\b(?:used\s+to\s+(?:be|have|use)|(?:originally|formerly|previously)\s+(?:was|were|had|used|set\s+to)|historical\s+(?:record|state|values?))\b/i;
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

/** Explicit prior/original-version predicate (excludes `as of <date>`, which asks what governed then). */
export function isExplicitPriorVersionQuery(query: string | undefined): boolean {
  if (!query) return false;
  const q = query.trim();
  if (!q) return false;
  return HISTORICAL_ARTIFACT_RE.test(q) || HISTORICAL_STATE_RE.test(q);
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

export interface SupersessionGraphResolution {
  supersededBy: Map<number, string>;
  truncated: boolean;
  hops: number;
  visitedCount: number;
}

export interface ResolveSupersessionGraphInput {
  results: readonly SearchResult[];
  fetchEdges: (pageIds: number[]) => Promise<SupersedingEdgeRow[]>;
  maxHops?: number;
  maxVisited?: number;
  maxAnchors?: number;
  maxKeywordAnchors?: number;
  /** When false, only one hop is read. */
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

function selectSupersessionAnchors(
  orderedIds: readonly number[],
  rowByPageId: ReadonlyMap<number, SearchResult>,
  allAdj: ReadonlyMap<number, SupersedingEdgeRow[]>,
  maxAnchors: number,
  maxKeywordAnchors: number,
): Set<number> {
  const anchorIdSet = new Set<number>();
  // Distinct-template anchor budget: identical repeated-template echoes share
  // one template slot so 10+ stale echoes cannot starve a superseded anchor,
  // and an edge-bearing duplicate upgrades an unlinked echo slot holder while
  // preserving strict descending rank order when deriving anchorIds below.
  const seenTemplates = new Map<string, number>();
  let uniqueTemplates = 0;
  for (const id of orderedIds) {
    const row = rowByPageId.get(id);
    const norm = row?.chunk_text ? stripLeadingLogEnvelope(row.chunk_text).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim() : '';
    const holderId = norm.length >= 20 ? seenTemplates.get(norm) : undefined;
    if (holderId !== undefined) {
      if (allAdj.has(id) && !allAdj.has(holderId)) {
        anchorIdSet.delete(holderId);
        anchorIdSet.add(id);
        seenTemplates.set(norm, id);
      }
      continue;
    }
    if (uniqueTemplates >= maxAnchors) continue;
    if (norm.length >= 20) seenTemplates.set(norm, id);
    uniqueTemplates++;
    anchorIdSet.add(id);
  }
  let kwExtra = 0;
  for (const preferEdges of [true, false]) {
    for (const id of orderedIds) {
      if (anchorIdSet.has(id)) continue;
      if (kwExtra >= maxKeywordAnchors) break;
      const row = rowByPageId.get(id);
      if (row?.keyword_hit !== true || row.keyword_relaxed === true) continue;
      if (preferEdges && !allAdj.has(id)) continue;
      anchorIdSet.add(id);
      kwExtra++;
    }
  }
  return anchorIdSet;
}

/**
 * Pure, deterministic, node-deduplicated hop-by-hop BFS over visible same-source
 * `supersedes` edges. Counts ONLY edge-traversed nodes against `maxVisited`
 * and walks past one hop only from the top-`maxAnchors` results.
 */
export async function resolveSupersessionGraph(
  input: ResolveSupersessionGraphInput,
): Promise<SupersessionGraphResolution> {
  const maxHops = input.maxHops ?? MAX_SUPERSESSION_HOPS;
  const maxVisited = input.maxVisited ?? MAX_VISITED_NODES;
  const maxAnchors = input.maxAnchors ?? MAX_SUPERSESSION_ANCHORS;
  const maxKeywordAnchors = input.maxKeywordAnchors ?? MAX_SUPERSESSION_KEYWORD_ANCHORS;
  const multiHop = input.multiHop !== false;

  const supersededBy = new Map<number, string>();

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
    return { supersededBy, truncated: false, hops: 0, visitedCount: 0 };
  }

  const allAdj = new Map<number, SupersedingEdgeRow[]>();
  const seenAllEdges = new Set<string>();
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
    }
  };

  // Hop 1: ONE batched read covering both top-K anchors and Ranks #16+ tail.
  const hop1Edges = await input.fetchEdges(orderedIds);
  recordEdges(hop1Edges);

  const anchorIdSet = multiHop
    ? selectSupersessionAnchors(orderedIds, rowByPageId, allAdj, maxAnchors, maxKeywordAnchors)
    : new Set<number>();
  const anchorIds = multiHop ? orderedIds.filter((id) => anchorIdSet.has(id)) : [];
  const tailIds = multiHop ? orderedIds.filter((id) => !anchorIdSet.has(id)) : orderedIds;

  if (!multiHop) {
    for (const id of orderedIds) {
      const edges = allAdj.get(id);
      if (edges && edges.length > 0) {
        supersededBy.set(id, edges[0]!.by_slug);
      }
    }
    return { supersededBy, truncated: false, hops: hop1Edges.length > 0 ? 1 : 0, visitedCount: 0 };
  }

  // Counts ONLY edge-traversed nodes.
  const visited = new Set<number>();
  let frontier = new Set<number>();
  let truncated = false;
  let hops = 0;

  for (const anchorId of anchorIds) {
    for (const e of allAdj.get(anchorId) ?? []) {
      if (e.from_page_id > 0 && !visited.has(e.from_page_id)) {
        visited.add(e.from_page_id);
        frontier.add(e.from_page_id);
      }
    }
  }

  if (visited.size > 0) hops = 1;
  if (visited.size > maxVisited) {
    truncated = true;
    frontier.clear();
  }

  // Multi-hop BFS up to maxHops, plus terminal-leaf verification at hop === maxHops.
  let currentDepth = 1;
  while (frontier.size > 0) {
    const toFetch = [...frontier].filter((id) => !queried.has(id));
    if (toFetch.length > 0) {
      for (const id of toFetch) queried.add(id);
      recordEdges(await input.fetchEdges(toFetch));
    }

    const next = new Set<number>();
    let sawNextEdge = false;
    for (const id of frontier) {
      for (const e of allAdj.get(id) ?? []) {
        if (e.from_page_id <= 0) continue;
        sawNextEdge = true;
        if (!visited.has(e.from_page_id)) {
          visited.add(e.from_page_id);
          next.add(e.from_page_id);
        }
      }
    }

    if (!sawNextEdge) break;
    if (currentDepth >= maxHops) {
      if (next.size > 0) truncated = true;
      break;
    }
    currentDepth++;
    hops = currentDepth;
    if (visited.size > maxVisited) {
      truncated = true;
      next.clear();
    }
    frontier = next;
  }

  // Detect all cycle nodes in the discovered graph.
  const cycleNodes = new Set<number>();
  for (const node of allAdj.keys()) {
    if (isInCycle(node, allAdj)) cycleNodes.add(node);
  }

  for (const anchorId of anchorIds) {
    const anchorEdges = allAdj.get(anchorId);
    if (!anchorEdges || anchorEdges.length === 0) continue;
    if (cycleNodes.has(anchorId)) continue;

    const leaves = collectTerminalLeaves(anchorId, allAdj, cycleNodes);
    if (leaves.length > 0) {
      supersededBy.set(anchorId, leaves[0]!.by_slug);
    } else {
      // Path led into a cycle or synthetic slug; fall back to hop-1 non-cycle superseder if any.
      const fallback = anchorEdges.find((e) => !cycleNodes.has(e.from_page_id));
      if (fallback) supersededBy.set(anchorId, fallback.by_slug);
    }
  }

  // Ranks #16+: read one hop, outside the walk's limits.
  for (const tailId of tailIds) {
    if (supersededBy.has(tailId) || cycleNodes.has(tailId)) continue;
    const edges = allAdj.get(tailId);
    if (!edges || edges.length === 0) continue;
    const first = [...edges].sort(compareEdgesByRecencyDesc)[0];
    if (first && !cycleNodes.has(first.from_page_id)) {
      supersededBy.set(tailId, first.by_slug);
    }
  }

  return { supersededBy, truncated, hops, visitedCount: visited.size };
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
