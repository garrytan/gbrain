/**
 * Issue #13137 + R12/R182 privacy hard lock:
 * Deterministic, zero-oracle cursor paging and bounded <= LINK_CONTEXT_PAGE_BOUND
 * (200) origin-batch verification for `traverse_graph` (both BFS walks and
 * `hops` chains), keeping every remote MCP response cleanly under 50,000 UTF-16
 * characters without ever silently blanking authorized contexts or leaking
 * inaccessible origins/hidden counts.
 */

import { createHash } from 'node:crypto';
import type { Action } from '../agent-output.ts';
import type { GraphPath, PageReadPolicy } from '../types.ts';
import {
  chainStoredEdge,
  presentEdgeContext,
  type ChainDiagnostics,
  type ChainEvidenceEdge,
  type ChainHop,
  type RelationalChainRow,
} from '../search/relational-chain.ts';
import { LINK_READ_REMOTE_MAX_CHARS, TRAVERSE_PATH_ROW_CAP } from '../engine-constants.ts';
import {
  LINK_CONTEXT_PAGE_BOUND,
  linkContextVerificationIncompleteNotice,
  storedEdge,
  worldLinkContextsDetailed,
} from '../eligibility/fence-overlay.ts';
import { safeSplitIndex } from '../text-safe.ts';
import { isEnforcedMemberContext } from './read-paging.ts';
import { opError, type OperationContext } from './contract.ts';
import { invalidParam } from './op-fix.ts';

const CURSOR_PREFIX = 'tg1.';
const ROOM_OVERHEAD_PER_ROW = 80;
const CURSOR_SUFFIX_OVERHEAD = 72;
/** Candidate batch size per verification step on remote graph walks (at most 200 edges/step -> <= 200 distinct origins/batch). */
const VERIFY_STEP_EDGES = LINK_CONTEXT_PAGE_BOUND;

export interface TraverseListing {
  limit?: number;
  offset: number;
  binding: string;
}

function bindingOf(
  slug: string,
  depth: number,
  linkType: string | undefined,
  direction: 'in' | 'out' | 'both' | undefined,
  policy: PageReadPolicy,
  temporalKey: string,
): string {
  // Binds ONLY to caller-supplied query parameters and authorized read scope (zero hidden counts or private state).
  const scope = [policy.sourceId ?? null, policy.sourceIds ?? null, policy.excludePrivate === true];
  return createHash('sha256')
    .update(JSON.stringify(['traverse_graph', slug, depth, linkType ?? null, direction ?? null, temporalKey, ...scope]))
    .digest('hex')
    .slice(0, 16);
}

function encodeCursor(offset: number, binding: string): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify({ o: offset, b: binding })).toString('base64url');
}

function decodeCursor(raw: unknown, binding: string): number | null {
  if (typeof raw !== 'string' || !raw.startsWith(CURSOR_PREFIX)) return null;
  try {
    const payload = raw.slice(CURSOR_PREFIX.length);
    const bytes = Buffer.from(payload, 'base64url');
    if (bytes.length === 0 || bytes.toString('base64url') !== payload) return null;
    const c = JSON.parse(bytes.toString('utf8')) as { o?: unknown; b?: unknown };
    return c.b === binding && typeof c.o === 'number' && Number.isSafeInteger(c.o) && c.o >= 0 ? c.o : null;
  } catch {
    return null;
  }
}

function restartArgs(p: Record<string, unknown>, depth: number, direction: 'in' | 'out' | 'both' | undefined): Record<string, unknown> {
  return {
    slug: p.slug,
    depth,
    ...(p.link_type !== undefined ? { link_type: p.link_type } : {}),
    ...(direction !== undefined ? { direction } : {}),
    ...(p.source_id !== undefined ? { source_id: p.source_id } : {}),
    ...(p.all_sources === true ? { all_sources: true } : {}),
    ...(p.status !== undefined ? { status: p.status } : {}),
    ...(p.as_of !== undefined ? { as_of: p.as_of } : {}),
    ...(p.during !== undefined ? { during: p.during } : {}),
    ...(p.limit !== undefined ? { limit: p.limit } : {}),
  };
}

function restartFix(p: Record<string, unknown>, depth: number, direction: 'in' | 'out' | 'both' | undefined): Action {
  const args = restartArgs(p, depth, direction);
  return {
    mcp: { tool: 'traverse_graph', arguments: args },
    consent: [],
    actor: 'agent',
    requires_exclusive: false,
    why: 'Restarts the graph traversal from its first page with the same parameters and no cursor; pass each next_cursor unchanged.',
  };
}

/** Validate optional `limit` and `cursor` parameters for `traverse_graph`. */
export function parseTraverseListing(
  ctx: OperationContext,
  p: Record<string, unknown>,
  opts: {
    slug: string;
    depth: number;
    linkType?: string;
    direction?: 'in' | 'out' | 'both';
    policy: PageReadPolicy;
    temporalKey: string;
  },
): TraverseListing {
  let limit: number | undefined;
  if (p.limit !== undefined && p.limit !== null) {
    const n = typeof p.limit === 'string' ? Number(p.limit) : p.limit;
    if (!(typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= TRAVERSE_PATH_ROW_CAP)) {
      throw invalidParam(
        ctx,
        'traverse_graph',
        'limit',
        `traverse_graph: limit must be an integer from 1 to ${TRAVERSE_PATH_ROW_CAP}.`,
        { example: 100 },
      );
    }
    limit = n;
  }
  const binding = bindingOf(opts.slug, opts.depth, opts.linkType, opts.direction, opts.policy, opts.temporalKey);
  if (p.cursor === undefined || p.cursor === null) {
    return { limit, offset: 0, binding };
  }
  const offset = decodeCursor(p.cursor, binding);
  if (offset === null) {
    throw opError(
      'link_cursor_invalid',
      'traverse_graph: cursor is not one this traversal returned (different slug, depth, direction, filters, or source scope).',
      'Restart traverse_graph with the same parameters and no cursor, then pass each next_cursor unchanged.',
      { legacy_error: 'invalid_params', fix: restartFix(p, opts.depth, opts.direction) },
    );
  }
  return { limit, offset, binding };
}

function allowedSourcesOf(policy: PageReadPolicy): readonly string[] | undefined {
  if (policy.sourceIds?.length) return policy.sourceIds;
  if (policy.sourceId) return [policy.sourceId];
  return undefined;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic, context-independent total order over deduplicated GraphPath
 * edges so offset cursors never skip or repeat differently typed edges between
 * the same endpoints across repeated queries.
 */
function sortGraphPathsDeterministically(paths: readonly GraphPath[]): GraphPath[] {
  return [...paths].sort((a, b) =>
    a.depth - b.depth
    || compareCodeUnits(a.from_slug, b.from_slug)
    || compareCodeUnits(a.to_slug, b.to_slug)
    || compareCodeUnits(a.from_source_id ?? '', b.from_source_id ?? '')
    || compareCodeUnits(a.to_source_id ?? '', b.to_source_id ?? '')
    || compareCodeUnits(a.link_type, b.link_type),
  );
}

/**
 * Page, verify (in bounded <= LINK_CONTEXT_PAGE_BOUND origin batches), and
 * size-cap authorized GraphPath[] rows for `traverse_graph`.
 */
export async function pageAndVerifyTraversePaths(
  ctx: OperationContext,
  p: Record<string, unknown>,
  rawPaths: GraphPath[],
  opts: {
    depth: number;
    direction?: 'in' | 'out' | 'both';
    policy: PageReadPolicy;
    listing: TraverseListing;
  },
): Promise<Array<GraphPath & { truncated?: boolean; next_cursor?: string }>> {
  const paths = sortGraphPathsDeterministically(rawPaths);
  const { listing, policy, depth, direction } = opts;
  const allowedSources = allowedSourcesOf(policy);
  const enforceSizeCap = ctx.remote !== false && ctx.thinClient !== true && !isEnforcedMemberContext(ctx);
  const maxRows = listing.limit ?? Number.POSITIVE_INFINITY;

  // Local CLI / thin client without size cap: apply explicit offset/limit and verify all selected rows.
  if (!enforceSizeCap) {
    const end = listing.limit !== undefined ? listing.offset + listing.limit : paths.length;
    const slice = paths.slice(listing.offset, end);
    const verified = await worldLinkContextsDetailed(ctx.engine, ctx.remote, slice, storedEdge, { allowedSources });
    if (verified.incomplete) ctx.emitNotice?.(linkContextVerificationIncompleteNotice());
    const hasMore = listing.offset + verified.rows.length < paths.length;
    return finalizeTraversePage(ctx, p, verified.rows, {
      depth,
      direction,
      listing,
      nextOffset: hasMore ? listing.offset + verified.rows.length : undefined,
    });
  }

  // Remote MCP: verify in bounded <= 200-edge/origin chunks while packing up to LINK_READ_REMOTE_MAX_CHARS.
  const kept: GraphPath[] = [];
  let cursorIdx = listing.offset;
  let usedChars = 2 + CURSOR_SUFFIX_OVERHEAD;
  let anyIncomplete = false;

  while (cursorIdx < paths.length && kept.length < maxRows) {
    const remainingLimit = Number.isFinite(maxRows) ? maxRows - kept.length : VERIFY_STEP_EDGES;
    const stepSize = Math.min(VERIFY_STEP_EDGES, remainingLimit, paths.length - cursorIdx);
    const rawChunk = paths.slice(cursorIdx, cursorIdx + stepSize);
    const verified = await worldLinkContextsDetailed(ctx.engine, ctx.remote, rawChunk, storedEdge, { allowedSources });
    if (verified.incomplete) anyIncomplete = true;

    let hitSizeCap = false;
    for (const row of verified.rows) {
      const rowLen = JSON.stringify(row).length + 1 + ROOM_OVERHEAD_PER_ROW;
      if (kept.length > 0 && usedChars + rowLen > LINK_READ_REMOTE_MAX_CHARS) {
        hitSizeCap = true;
        break;
      }
      kept.push(row);
      usedChars += rowLen;
      cursorIdx++;
    }
    if (hitSizeCap) break;
  }

  // Single-row safety guard if even row 0 exceeds the compact ceiling.
  if (kept.length === 1 && usedChars > LINK_READ_REMOTE_MAX_CHARS && kept[0]!.context) {
    const excess = usedChars - LINK_READ_REMOTE_MAX_CHARS + 16;
    const allow = Math.max(0, kept[0]!.context.length - excess);
    const cut = safeSplitIndex(kept[0]!.context, allow);
    kept[0] = { ...kept[0]!, context: cut > 0 ? kept[0]!.context.slice(0, cut) + '…' : '' };
  }

  if (anyIncomplete) {
    ctx.emitNotice?.(linkContextVerificationIncompleteNotice());
  }

  const nextOffset = cursorIdx < paths.length ? cursorIdx : undefined;
  return finalizeTraversePage(ctx, p, kept, { depth, direction, listing, nextOffset });
}

function finalizeTraversePage(
  ctx: OperationContext,
  p: Record<string, unknown>,
  rows: GraphPath[],
  opts: {
    depth: number;
    direction?: 'in' | 'out' | 'both';
    listing: TraverseListing;
    nextOffset?: number;
  },
): Array<GraphPath & { truncated?: boolean; next_cursor?: string }> {
  const { listing, nextOffset, depth, direction } = opts;
  const nextCursor = nextOffset !== undefined ? encodeCursor(nextOffset, listing.binding) : undefined;
  const shouldEmitPagination = listing.offset > 0 || listing.limit !== undefined || nextCursor !== undefined;
  if (shouldEmitPagination) {
    ctx.emitResponseMeta?.('pagination', {
      offset: listing.offset,
      ...(listing.limit !== undefined ? { limit: listing.limit } : {}),
      returned: rows.length,
      truncated: nextCursor !== undefined,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
    });
  }
  if (nextCursor && ctx.remote !== false) {
    const nextArgs = { ...restartArgs(p, depth, direction), cursor: nextCursor };
    ctx.emitNotice?.({
      code: 'listing_truncated',
      kind: 'info',
      why: `${rows.length} graph edges were returned and more match; continue with cursor to read the remaining edges.`,
      fix: {
        mcp: { tool: 'traverse_graph', arguments: nextArgs },
        consent: [],
        actor: 'agent',
        requires_exclusive: false,
        why: 'Fetches the next edges of the same traversal; keep paging until no next_cursor is returned.',
      },
    });
  }
  if (!nextCursor || rows.length === 0) return rows;
  return [...rows.slice(0, -1), { ...rows[rows.length - 1]!, truncated: true, next_cursor: nextCursor }];
}

function chainBindingOf(
  slug: string,
  hops: readonly ChainHop[],
  policy: PageReadPolicy,
  temporalKey: string,
): string {
  const scope = [policy.sourceId ?? null, policy.sourceIds ?? null, policy.excludePrivate === true];
  return createHash('sha256')
    .update(JSON.stringify(['traverse_graph:chain', slug, hops, temporalKey, ...scope]))
    .digest('hex')
    .slice(0, 16);
}

function chainRestartArgs(p: Record<string, unknown>, slug: string): Record<string, unknown> {
  return {
    slug,
    hops: p.hops,
    ...(p.source_id !== undefined ? { source_id: p.source_id } : {}),
    ...(p.all_sources === true ? { all_sources: true } : {}),
    ...(p.status !== undefined ? { status: p.status } : {}),
    ...(p.as_of !== undefined ? { as_of: p.as_of } : {}),
    ...(p.during !== undefined ? { during: p.during } : {}),
    ...(p.limit !== undefined ? { limit: p.limit } : {}),
  };
}

/** Validate optional `limit` and `cursor` parameters for typed-chain `traverse_graph` (`hops`). */
export function parseTraverseChainListing(
  ctx: OperationContext,
  p: Record<string, unknown>,
  opts: {
    slug: string;
    hops: readonly ChainHop[];
    policy: PageReadPolicy;
    temporalKey: string;
  },
): TraverseListing {
  let limit: number | undefined;
  if (p.limit !== undefined && p.limit !== null) {
    const n = typeof p.limit === 'string' ? Number(p.limit) : p.limit;
    if (!(typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= TRAVERSE_PATH_ROW_CAP)) {
      throw invalidParam(
        ctx,
        'traverse_graph',
        'limit',
        `traverse_graph: limit must be an integer from 1 to ${TRAVERSE_PATH_ROW_CAP}.`,
        { example: 100 },
      );
    }
    limit = n;
  }
  const binding = chainBindingOf(opts.slug, opts.hops, opts.policy, opts.temporalKey);
  if (p.cursor === undefined || p.cursor === null) {
    return { limit, offset: 0, binding };
  }
  const offset = decodeCursor(p.cursor, binding);
  if (offset === null) {
    throw opError(
      'link_cursor_invalid',
      'traverse_graph: cursor is not one this typed chain returned (different slug, hops, filters, or source scope).',
      'Restart traverse_graph with the same hops and parameters and no cursor, then pass each next_cursor unchanged.',
      {
        legacy_error: 'invalid_params',
        fix: {
          mcp: { tool: 'traverse_graph', arguments: chainRestartArgs(p, opts.slug) },
          consent: [],
          actor: 'agent',
          requires_exclusive: false,
          why: 'Restarts the typed chain from its first page with the same parameters and no cursor; pass each next_cursor unchanged.',
        },
      },
    );
  }
  return { limit, offset, binding };
}

function sortChainAnswersDeterministically(answers: readonly RelationalChainRow[]): RelationalChainRow[] {
  return [...answers].sort((a, b) =>
    (b.score - a.score)
    || (b.path_count - a.path_count)
    || compareCodeUnits(a.source_id, b.source_id)
    || compareCodeUnits(a.slug, b.slug),
  );
}

/**
 * Verify edge contexts in bounded <= LINK_CONTEXT_PAGE_BOUND batches and pack
 * typed-chain answers/paths in one linear pass under the remote MCP 50k limit,
 * returning cursor continuation so callers can reach every chain answer.
 */
export async function pageAndVerifyTraverseChain(
  ctx: OperationContext,
  p: Record<string, unknown>,
  rawAnswers: readonly RelationalChainRow[],
  opts: {
    slug: string;
    policy: PageReadPolicy;
    listing: TraverseListing;
    diagnostics: ChainDiagnostics;
    ignored: readonly string[];
    remote: boolean;
  },
): Promise<Record<string, unknown>> {
  const { slug, policy, listing, diagnostics, ignored, remote } = opts;
  const sorted = sortChainAnswersDeterministically(rawAnswers);
  const maxAnswers = listing.limit ?? sorted.length;
  const enforceCharBudget = remote && ctx.thinClient !== true && !isEnforcedMemberContext(ctx);
  const allowedSources = allowedSourcesOf(policy);

  const setAside = ignored.length
    ? {
        ignored: [...ignored],
        note: `Walked the hops chain; ignored ${ignored.length > 1 ? `${ignored.slice(0, -1).join(', ')} and ${ignored[ignored.length - 1]}` : ignored[0]}: each hop names its link type and direction (toward), and the chain length is the number of hops.`,
      }
    : undefined;
  const baseShell: Record<string, unknown> = {
    anchor: slug,
    answers: [],
    paths: [],
    diagnostics,
    ...(setAside ? { set_aside: setAside } : {}),
  };
  const baseOverhead = JSON.stringify(baseShell).length + CURSOR_SUFFIX_OVERHEAD + 64;

  const keptAnswers: Array<{ slug: string; source_id: string; path_count: number; score: number }> = [];
  const keptPaths: Array<{ nodes: string[]; edges: ChainEvidenceEdge[] }> = [];
  let usedChars = baseOverhead;
  let idx = listing.offset;
  let incomplete = false;
  let budgetFull = false;

  while (idx < sorted.length && keptAnswers.length < maxAnswers && !budgetFull) {
    // Accumulate a candidate batch whose total edges stay <= LINK_CONTEXT_PAGE_BOUND
    // (each batch touches at most 200 distinct origin pages).
    const batch: RelationalChainRow[] = [];
    let batchEdges = 0;
    while (idx < sorted.length && batch.length + keptAnswers.length < maxAnswers) {
      const candidate = sorted[idx]!;
      const edgeCount = Math.max(1, candidate.best_path.edges.length);
      if (batch.length > 0 && batchEdges + edgeCount > VERIFY_STEP_EDGES) break;
      batch.push(candidate);
      batchEdges += edgeCount;
      idx++;
    }
    const flatEdges = batch.flatMap(r => r.best_path.edges.map(e => ({ ...e, source_id: r.source_id })));
    const verified = await worldLinkContextsDetailed(ctx.engine, ctx.remote, flatEdges, chainStoredEdge, { allowedSources });
    if (verified.incomplete) incomplete = true;
    const contexts = verified.rows.map(e => e.context);
    let edgeCursor = 0;

    for (let b = 0; b < batch.length; b++) {
      const r = batch[b]!;
      const answerObj = { slug: r.slug, source_id: r.source_id, path_count: r.path_count, score: r.score };
      const pathEdges: ChainEvidenceEdge[] = r.best_path.edges.map(e => ({
        ...e,
        context: presentEdgeContext(contexts[edgeCursor++] ?? null, remote),
      }));
      let pathObj = { nodes: r.best_path.nodes, edges: pathEdges };
      let entryCost = JSON.stringify(answerObj).length + JSON.stringify(pathObj).length + ROOM_OVERHEAD_PER_ROW + 4;

      if (enforceCharBudget && keptAnswers.length > 0 && usedChars + entryCost > LINK_READ_REMOTE_MAX_CHARS) {
        budgetFull = true;
        break;
      }
      if (enforceCharBudget && keptAnswers.length === 0 && usedChars + entryCost > LINK_READ_REMOTE_MAX_CHARS) {
        const overflow = usedChars + entryCost - LINK_READ_REMOTE_MAX_CHARS;
        const trimmedEdges = pathEdges.map(e => {
          if (typeof e.context !== 'string' || e.context.length <= 256) return e;
          const keepLen = Math.max(128, e.context.length - Math.ceil(overflow / Math.max(1, pathEdges.length)) - 64);
          return { ...e, context: e.context.slice(0, safeSplitIndex(e.context, keepLen)) + '…' };
        });
        pathObj = { nodes: r.best_path.nodes, edges: trimmedEdges };
        entryCost = JSON.stringify(answerObj).length + JSON.stringify(pathObj).length + ROOM_OVERHEAD_PER_ROW + 4;
      }

      keptAnswers.push(answerObj);
      keptPaths.push(pathObj);
      usedChars += entryCost;
    }
  }

  if (incomplete) ctx.emitNotice?.(linkContextVerificationIncompleteNotice());

  const nextOffset = listing.offset + keptAnswers.length;
  const hasMore = nextOffset < sorted.length;
  const nextCursor = hasMore ? encodeCursor(nextOffset, listing.binding) : undefined;
  const shouldEmitPagination = listing.offset > 0 || listing.limit !== undefined || nextCursor !== undefined;
  if (shouldEmitPagination) {
    ctx.emitResponseMeta?.('pagination', {
      offset: listing.offset,
      ...(listing.limit !== undefined ? { limit: listing.limit } : {}),
      returned: keptAnswers.length,
      truncated: hasMore,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
    });
  }
  if (nextCursor && ctx.remote !== false) {
    const nextArgs = { ...chainRestartArgs(p, slug), cursor: nextCursor };
    ctx.emitNotice?.({
      code: 'listing_truncated',
      kind: 'info',
      why: `traverse_graph returned ${keptAnswers.length} chain answers and more match; continue with cursor to read the remaining answers.`,
      fix: {
        mcp: { tool: 'traverse_graph', arguments: nextArgs },
        consent: [],
        actor: 'agent',
        requires_exclusive: false,
        why: 'Fetches the next chain answers for the same hops query; keep paging until no next_cursor is returned.',
      },
    });
  }

  return {
    anchor: slug,
    answers: keptAnswers,
    paths: keptPaths,
    diagnostics,
    ...(setAside ? { set_aside: setAside } : {}),
    ...(nextCursor ? { truncated: true, next_cursor: nextCursor } : {}),
  };
}
