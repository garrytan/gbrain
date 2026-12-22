/**
 * Large pages (Wave A): paging for the row reads that used to return
 * everything, get_chunks (every chunk of a page), get_versions (every
 * snapshot with its body) and list_jobs (any limit a caller named, so one call
 * could load and describe the whole job table on a serve). All keep a bare array result, because
 * deployed thin clients and agents parse an array; the paging facts travel
 * the way list_pages carries them:
 *
 * - `_meta.pagination` (structured, docs/protocol/MCP_META_CHANNELS.md);
 * - the model-visible `listing_truncated` notice for remote callers when more
 *   rows remain, whose fix is the exact next call;
 * - one stderr line for the trusted local CLI when the caller named no limit
 *   and the default cut the result;
 * - get_chunks and list_jobs: the last row of a cut list carries
 *   `truncated: true` and `next_from_index` (get_chunks) or `next_cursor`
 *   (list_jobs), so a client that reads only the array (and ignores
 *   `_meta` and notices) still sees the list is incomplete. Additive fields on
 *   one element keep the array shape older clients parse.
 */
import type { Notice } from '../agent-output.ts';
import type { OperationContext } from './contract.ts';
import { invalidParam } from './op-fix.ts';

export const GET_CHUNKS_DEFAULT_LIMIT = 50;
export const GET_CHUNKS_REMOTE_MAX_LIMIT = 500;
/** Multiline JSON char ceiling for remote get_chunks (leaves headroom under _meta["anthropic/maxResultSizeChars"] = 300,000). */
const ENFORCED_MEMBER_CTX_SYMBOL = Symbol.for('gbrain.enforcedMemberContext');

/** Mark an OperationContext as local enforced-member CLI dispatch (exempts MCP size/listing caps without altering public OperationContext .d.ts, module state, or trust policy). */
export function markEnforcedMemberContext<T extends object>(ctx: T): T {
  Object.defineProperty(ctx, ENFORCED_MEMBER_CTX_SYMBOL, { value: true, enumerable: false, configurable: true });
  return ctx;
}

/** True when ctx originated from local enforced-member CLI dispatch (GBRAIN_ENFORCED_MEMBER). */
export function isEnforcedMemberContext(ctx: object): boolean {
  return (ctx as Record<symbol, unknown>)[ENFORCED_MEMBER_CTX_SYMBOL] === true;
}

export const GET_CHUNKS_REMOTE_MAX_CHARS = 280_000;
/** Per-row multiline room_access headroom reserved before markForRoom runs. */
export const CHUNK_ROOM_OVERHEAD_CHARS = 96;
export const GET_VERSIONS_DEFAULT_LIMIT = 20;
export const GET_VERSIONS_REMOTE_MAX_LIMIT = 100;
/** list_jobs: a serve never loads and describes an unbounded job table for one request; page with next_cursor. */
export const LIST_JOBS_DEFAULT_LIMIT = 50;
export const LIST_JOBS_REMOTE_MAX_LIMIT = 500;

/**
 * The effective limit: the default when unset, an explicit value as given
 * for the trusted local CLI, capped for every other caller. A value that is
 * not a positive safe integer is invalid_params (never echoed).
 */
export function pagingLimit(ctx: OperationContext, op: string, raw: unknown, dflt: number, remoteMax: number): { limit: number; clampedFrom?: number } {
  if (raw === undefined || raw === null) return { limit: dflt };
  if (!(typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1)) {
    throw invalidParam(ctx, op, 'limit', `${op}: limit must be a positive integer.`, { example: 5 });
  }
  if (ctx.remote === false || raw <= remoteMax) return { limit: raw };
  return { limit: remoteMax, clampedFrom: raw };
}

function emitTruncated(ctx: OperationContext, why: string, fix: Notice['fix']): void {
  if (ctx.remote === false) return;
  ctx.emitNotice?.({ code: 'listing_truncated', kind: 'info', why, ...(fix ? { fix } : {}) });
}

/**
 * Trim trailing remote get_chunks rows when multiline JSON would exceed
 * GET_CHUNKS_REMOTE_MAX_CHARS.
 *
 * Groups rows atomically by their engine paging position (document-order ordinal
 * for segmented pages; chunk_index for inline pages) in ascending position order
 * so a cut never splits a shared federated position and always sets
 * `next_from_index` to the exact next unread paging position.
 */
export function trimChunksToCharBudget<T extends { chunk_index: number }>(
  chunks: T[],
  opts?: {
    maxChars?: number;
    positionOf?: (chunk: T) => number;
  },
): { chunks: T[]; nextFromIndexOverride?: number } {
  const maxChars = opts?.maxChars ?? GET_CHUNKS_REMOTE_MAX_CHARS;
  if (chunks.length <= 1 || JSON.stringify(chunks, null, 2).length + chunks.length * CHUNK_ROOM_OVERHEAD_CHARS <= maxChars) {
    return { chunks };
  }
  const positionOf = opts?.positionOf ?? ((c: T) => c.chunk_index);
  const byPos = new Map<number, T[]>();
  for (const chunk of chunks) {
    const pos = positionOf(chunk);
    const list = byPos.get(pos);
    if (list) list.push(chunk);
    else byPos.set(pos, [chunk]);
  }
  const positions = [...byPos.keys()].sort((a, b) => a - b);
  const kept: T[] = [];
  // Account for opening/closing array brackets + per-row indent/comma/room headroom (~96 chars/row).
  let used = 128;
  for (const pos of positions) {
    const group = byPos.get(pos)!;
    const groupLen = group.reduce((sum, c) => sum + JSON.stringify(c, null, 2).length + 96, 0);
    if (kept.length > 0 && used + groupLen > maxChars) {
      return { chunks: kept, nextFromIndexOverride: pos };
    }
    kept.push(...group);
    used += groupLen;
  }
  return { chunks: kept };
}

/** get_chunks: meta, notice and local stderr for one page of chunks; returns next_from_index when more chunks remain. */
export function reportChunkPage(ctx: OperationContext, p: Record<string, unknown>, page: {
  fromIndex: number; limit: number; clampedFrom?: number; returned: number; totalChunks: number; maxChunkIndex: number | null; nextFromIndexOverride?: number;
}): number | undefined {
  const more = page.nextFromIndexOverride !== undefined || (page.maxChunkIndex !== null && page.maxChunkIndex >= page.fromIndex + page.limit);
  const next = page.nextFromIndexOverride ?? (more ? page.fromIndex + page.limit : undefined);
  ctx.emitResponseMeta?.('pagination', {
    from_index: page.fromIndex, limit: page.limit, returned: page.returned, total_chunks: page.totalChunks,
    ...(page.clampedFrom !== undefined ? { clamped_from: page.clampedFrom } : {}),
    ...(next !== undefined ? { next_from_index: next } : {}),
  });
  if (next === undefined) return undefined;
  if (ctx.remote === false) {
    if (p.limit === undefined || p.limit === null) {
      console.error(`[get_chunks] output truncated at ${page.limit} chunks (default ${GET_CHUNKS_DEFAULT_LIMIT}) of ${page.totalChunks}. Pass --limit <n>, or continue with --from-index ${next}.`);
    }
    return next;
  }
  const clamp = page.clampedFrom !== undefined ? ` (limit ${page.clampedFrom} was capped at ${page.limit})` : '';
  emitTruncated(ctx, `The page has ${page.totalChunks} chunks; chunks from chunk_index ${page.fromIndex} below ${next} were returned${clamp}, so this list is not complete.`, {
    mcp: { tool: 'get_chunks', arguments: { slug: p.slug, ...(p.min_trust !== undefined ? { min_trust: p.min_trust } : {}), from_index: next, limit: page.limit } },
    consent: [], actor: 'agent', requires_exclusive: false,
    why: 'Fetches the next chunks; every other parameter stays the same. Keep paging until no listing_truncated notice comes back.',
  });
  return next;
}

/** get_versions: meta, notice and local stderr when the limit cut the history. */
export function reportVersionPage(ctx: OperationContext, p: Record<string, unknown>, page: { limit: number; clampedFrom?: number; truncated: boolean }): void {
  ctx.emitResponseMeta?.('pagination', {
    limit: page.limit, truncated: page.truncated, ...(page.clampedFrom !== undefined ? { clamped_from: page.clampedFrom } : {}),
  });
  if (!page.truncated) return;
  if (ctx.remote === false) {
    if (p.limit === undefined || p.limit === null) {
      console.error(`[get_versions] showing the newest ${page.limit} versions (default ${GET_VERSIONS_DEFAULT_LIMIT}); older versions exist. Pass --limit <n> for more.`);
    }
    return;
  }
  const clamp = page.clampedFrom !== undefined ? ` (limit ${page.clampedFrom} was capped at ${page.limit})` : '';
  const canWiden = page.limit < GET_VERSIONS_REMOTE_MAX_LIMIT;
  emitTruncated(ctx, `Older versions exist than the newest ${page.limit} returned${clamp}.${canWiden ? '' : ` ${GET_VERSIONS_REMOTE_MAX_LIMIT} is the most one MCP call returns.`}`, canWiden ? {
    mcp: { tool: 'get_versions', arguments: { slug: p.slug, ...(p.include_body === true ? { include_body: true } : {}), limit: GET_VERSIONS_REMOTE_MAX_LIMIT } },
    consent: [], actor: 'agent', requires_exclusive: false,
    why: `Returns up to the newest ${GET_VERSIONS_REMOTE_MAX_LIMIT} versions.`,
  } : undefined);
}

/** list_jobs: meta, notice and local stderr when more jobs match than the page returned. */
export function reportJobPage(ctx: OperationContext, p: Record<string, unknown>, page: { limit: number; clampedFrom?: number; returned: number; nextCursor?: string }): void {
  ctx.emitResponseMeta?.('pagination', {
    limit: page.limit, returned: page.returned,
    ...(page.clampedFrom !== undefined ? { clamped_from: page.clampedFrom } : {}),
    ...(page.nextCursor !== undefined ? { next_cursor: page.nextCursor } : {}),
  });
  if (page.nextCursor === undefined) return;
  if (ctx.remote === false) {
    if (p.limit === undefined || p.limit === null) {
      console.error(`[list_jobs] showing the newest ${page.limit} jobs (default ${LIST_JOBS_DEFAULT_LIMIT}); older jobs match. Pass a larger limit, or cursor ${page.nextCursor} for the next page.`);
    }
    return;
  }
  const clamp = page.clampedFrom !== undefined ? ` (limit ${page.clampedFrom} was capped at ${page.limit})` : '';
  const keep = Object.fromEntries(['status', 'queue', 'name', 'fields'].filter(k => p[k] !== undefined && p[k] !== null).map(k => [k, p[k]]));
  emitTruncated(ctx, `Older jobs match than the newest ${page.returned} returned${clamp}, so this list is not complete.`, {
    mcp: { tool: 'list_jobs', arguments: { ...keep, cursor: page.nextCursor, limit: page.limit } },
    consent: [], actor: 'agent', requires_exclusive: false,
    why: 'Fetches the next older jobs; every other parameter stays the same. Keep paging until no listing_truncated notice comes back.',
  });
}
