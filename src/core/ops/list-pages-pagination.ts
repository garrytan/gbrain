/**
 * list_pages pagination for MCP callers (agent operator contract v1, F3b;
 * absorbs community PR #5954).
 *
 * The handler probes limit+1 rows, so it knows whether rows remain, but its
 * truncation notice reaches local CLI stderr only and its remote clamp
 * warning reaches the server log only. Two channels carry the facts to MCP
 * callers:
 *
 * - `_meta.pagination` (structured data, docs/protocol/MCP_META_CHANNELS.md):
 *   `truncated`, the effective `limit`, `clamped_from` when a remote caller's
 *   limit was capped, and `next` — the params that fetch the following page,
 *   every other param unchanged. Under sort=updated_asc `next` is the
 *   lossless (updated_at, slug, source_id) keyset, the source named only when the listing covers several; any other sort continues by offset.
 * - the model-visible `listing_truncated` notice (kind info, never deduped):
 *   `_meta` is not a channel the model sees, so a full page would otherwise
 *   read as a complete listing.
 *
 * GBRA-449: an empty listing filtered by a type no page the caller can read
 * has gets an `empty_retrieval` info notice naming the types present
 * (`unusedTypeNotice`), so a guessed type is not read as "no such pages".
 */
import type { Action, Notice } from '../agent-output.ts';
import type { OperationContext, ParamDef } from './contract.ts';
import { invalidParam } from './op-fix.ts';

/** The `updated_after` cursor of a list_pages call: a timestamp alone, or the keyset of sort=updated_asc's (updated_at, slug, source_id) total order, the only order it is coherent under. */
export function readUpdatedAfterCursor(ctx: OperationContext, p: Record<string, unknown>, defs: Record<string, ParamDef>) {
  const text = (value: unknown) => typeof value === 'string' ? value : undefined;
  const updatedAfter = text(p.updated_after), slug = text(p.updated_after_slug), sourceId = text(p.updated_after_source_id);
  if (slug !== undefined && updatedAfter === undefined) {
    throw invalidParam(ctx, 'list_pages', 'updated_after', "list_pages: updated_after_slug requires updated_after (the cursor row's updated_at_iso).", { def: defs.updated_after, example: '2026-08-11T00:00:00.000000Z' });
  }
  if (sourceId !== undefined && slug === undefined) {
    throw invalidParam(ctx, 'list_pages', 'updated_after_slug', "list_pages: updated_after_source_id requires updated_after_slug (the cursor row's slug).", { def: defs.updated_after_slug, example: 'notes/example' });
  }
  return { updatedAfter, updatedAfterKeyset: updatedAfter !== undefined && slug !== undefined ? { updatedAt: updatedAfter, slug, ...(sourceId !== undefined ? { sourceId } : {}) } : undefined };
}

export interface ListPagesPagination {
  truncated: boolean;
  limit: number;
  clamped_from?: number;
  next?: { sort: 'updated_asc'; updated_after: string; updated_after_slug: string; updated_after_source_id?: string; offset?: 0 } | { offset: number };
}

export function listPagesPagination(opts: {
  truncated: boolean;
  limit: number;
  requestedLimit: number | undefined;
  offset: number | undefined;
  sort: string | undefined;
  last: { slug: string; source_id?: string; updated_at_iso?: string } | undefined;
  /** The listing covers one source, where a slug is unique, so the cursor needs no source. */
  oneSource?: boolean;
}): ListPagesPagination {
  const { truncated, limit, requestedLimit, last } = opts;
  const clamped = requestedLimit !== undefined && Number.isFinite(requestedLimit) && requestedLimit > limit;
  let next: ListPagesPagination['next'];
  if (truncated && last) {
    next = opts.sort === 'updated_asc' && last.updated_at_iso
      ? { sort: 'updated_asc', updated_after: last.updated_at_iso, updated_after_slug: last.slug, ...(last.source_id && !opts.oneSource ? { updated_after_source_id: last.source_id } : {}), ...(opts.offset ? { offset: 0 as const } : {}) }
      : { offset: (opts.offset ?? 0) + limit };
  }
  return {
    truncated,
    limit,
    ...(clamped ? { clamped_from: requestedLimit } : {}),
    ...(next ? { next } : {}),
  };
}

/** Declared list_pages params a continuation call carries over unchanged. */
const CARRIED_PARAMS = ['type', 'tag', 'sort', 'include_deleted', 'source_id', 'source_ids', 'slug_prefix', 'where', 'updated_after'] as const;

/**
 * The `listing_truncated` notice for a truncated result; null when nothing
 * was dropped. The fix is the exact next call: the caller's declared filter
 * params plus the `next` continuation (never page titles or text).
 */
export function listingTruncatedNotice(pagination: ListPagesPagination, params: Record<string, unknown>): Notice | null {
  if (!pagination.truncated || !pagination.next) return null;
  const args: Record<string, unknown> = {};
  for (const key of CARRIED_PARAMS) if (params[key] !== undefined) args[key] = params[key];
  Object.assign(args, { limit: pagination.limit }, pagination.next);
  const clamp = pagination.clamped_from !== undefined ? ` (limit ${pagination.clamped_from} was capped at ${pagination.limit})` : '';
  const fix: Action = {
    mcp: { tool: 'list_pages', arguments: args },
    consent: [],
    actor: 'agent',
    why: 'Fetches the next page; every other parameter stays the same. Keep paging until no listing_truncated notice comes back.',
    requires_exclusive: false,
  };
  return {
    code: 'listing_truncated',
    kind: 'info',
    why: `More pages match than the ${pagination.limit} returned${clamp}; this listing is not complete.`,
    fix,
  };
}

/** How many page types the unused-type notice names, most pages first. */
export const UNUSED_TYPE_NAMED = 12;

/** The notice for an empty list_pages whose `type` no visible page has; null when some visible page has it or the type count failed (null). */
export function unusedTypeNotice(type: string, visible: Array<{ type: string; pages: number }> | null): Notice | null {
  if (!visible || visible.some(t => t.type === type)) return null;
  const named = visible.slice(0, UNUSED_TYPE_NAMED).map(t => `${t.type} (${t.pages})`).join(', ');
  const more = visible.length > UNUSED_TYPE_NAMED ? `, and ${visible.length - UNUSED_TYPE_NAMED} more` : '';
  return {
    code: 'empty_retrieval',
    kind: 'info',
    why: `No page you can read has type "${type}". ${named ? `Page types here, most pages first: ${named}${more}.` : 'No page you can read has a type yet.'}`,
  };
}
