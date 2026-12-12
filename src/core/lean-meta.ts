/**
 * Lean default MCP payloads and opt-in full metadata (`include_meta: true`).
 *
 * Remote MCP callers receive lean entity cards, lean recall delivery fields,
 * and lean `_meta` (only active safety/degraded/access/paging/room signals) by
 * default. Passing `include_meta: true` (tool arg on entity/search/query/recall
 * or `_meta.include_meta: true` on any MCP request) restores the full verbose
 * payload. Trusted local CLI callers (`remote: false`) and gbrain's own thin
 * client (`thinClient: true`) default to full unless they pass `include_meta: false`.
 *
 * Runtime leaf: imports types only from verbs/entity-card.ts and one Set from
 * types.ts so verbs.ts, dispatch.ts, and serve startup stay cycle- and bloat-free.
 */

import type { EntityCard, EntityCardEdge } from './verbs/entity-card.ts';
import { RANKING_ONLY_DEGRADED_STAGES, type DegradedStage } from './types.ts';

export interface LeanMetaContext {
  remote?: boolean;
  /** A local `--as <member>` preview: it reads as that member's remote key (lean by default) though `remote` stays false. */
  applyRemoteReadPolicy?: boolean;
  thinClient?: boolean;
  includeMeta?: boolean;
}

/** Shared opt-in param for `search`, `query`, and `recall` (callable on every surface). */
export const INCLUDE_META_PARAM = {
  type: 'boolean' as const,
  description: 'Full _meta.',
};

/** Opt-in param for `entity` (restores verbose card fields and full `_meta`). */
export const ENTITY_INCLUDE_META_PARAM = {
  type: 'boolean' as const,
  description: 'Full card & _meta.',
};

/** Read `_meta.include_meta` (boolean) from MCP `request.params` or tool arguments. */
export function includeMetaIn(params: unknown): boolean | undefined {
  const raw = (params as { _meta?: { include_meta?: unknown } } | undefined)?._meta?.include_meta;
  return typeof raw === 'boolean' ? raw : undefined;
}

/** Read `_meta.hot_memory: "on"` from MCP `request.params` or tool arguments. */
export function hotMemoryOnIn(params: unknown): boolean {
  return (params as { _meta?: { hot_memory?: unknown } } | undefined)?._meta?.hot_memory === 'on';
}

/**
 * Resolve whether this call returns full verbose metadata and card/delivery
 * diagnostics. Explicit per-call `include_meta` / `_meta.include_meta` wins;
 * then `ctx.includeMeta`; then a trusted local CLI read (`remote: false`, not a --as preview) and gbrain's thin
 * client (`thinClient: true`) default to full; remote MCP callers and --as previews default to lean.
 */
export function includeFullMeta(ctx: LeanMetaContext, params?: Record<string, unknown>): boolean {
  if (params?.include_meta === true) return true;
  if (params?.include_meta === false) return false;
  const inMeta = includeMetaIn(params);
  if (inMeta !== undefined) return inMeta;
  if (ctx.includeMeta === true) return true;
  if (ctx.includeMeta === false) return false;
  if (ctx.remote === false && ctx.applyRemoteReadPolicy !== true) return true;
  if (ctx.thinClient === true) return true;
  return false;
}

/**
 * Lean projection of one row's `delivered` metadata (shared by search/query
 * lean rows and lean recall). Keeps only truncation or long-page-unit signals.
 */
export function leanDeliveredField(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const d = value as { unit?: unknown; reason?: unknown; truncated?: unknown };
  const truncated = d.truncated === true ? { truncated: true } : {};
  if (d.reason === 'long_page' || d.reason === 'long_page_chunk' || d.reason === 'conversation_over_budget') return { unit: d.unit, reason: d.reason, ...truncated };
  if (d.truncated === true) return truncated;
  return undefined;
}

/** Keep top-level `delivery` metadata only when rows were dropped or a fallback fired. */
export function shouldKeepDeliveryMeta(delivery: unknown): boolean {
  if (!delivery || typeof delivery !== 'object') return false;
  const d = delivery as { dropped?: unknown; fallbacks?: unknown };
  if (typeof d.dropped === 'number' && d.dropped > 0) return true;
  if (Array.isArray(d.fallbacks) && d.fallbacks.length > 0) return true;
  return false;
}

function leanEntityEdge(edge: EntityCardEdge): EntityCardEdge {
  return {
    type: edge.type,
    direction: edge.direction,
    slug: edge.slug,
    ...(edge.status ? { status: edge.status } : {}),
    ...(edge.since != null ? { since: edge.since } : {}),
    ...(edge.until != null ? { until: edge.until } : {}),
  };
}

/**
 * Lean projection of an `EntityCard`.
 *
 * Preserves every MEMORY_VERBS v1 required card field, every safety/trust/
 * quarantine/unconfirmed marker, active facts, relationship notes, records,
 * identity siblings, name-variant matches, duplicates, text mentions,
 * references_unavailable, and any degraded/incomplete mention coverage.
 *
 * Omits bulky optional diagnostics (`referenced_by` preview rows while keeping
 * `referenced_by_count`, `alias_guidance`, `aka_sources`, `identity_excerpt`,
 * complete non-degraded `coverage`, default `precedence: "curated"`, and
 * per-edge `context` / null `since`/`until`). Pass `include_meta: true` for full.
 */
export function leanEntityCard(card: EntityCard): EntityCard {
  const withPrecedence = card as EntityCard & { precedence?: unknown };
  const out: EntityCard & { precedence?: unknown } = {
    entity: card.entity,
    ...(card.trust_tier !== undefined ? { trust_tier: card.trust_tier } : {}),
    ...(card.origin !== undefined ? { origin: card.origin } : {}),
    ...(withPrecedence.precedence !== undefined && withPrecedence.precedence !== 'curated' ? { precedence: withPrecedence.precedence } : {}),
    ...(card.quarantined ? { quarantined: true } : {}),
    ...(card.unconfirmed ? { unconfirmed: true } : {}),
    aka: card.aka,
    summary: card.summary,
    last_touched: card.last_touched,
    open_threads: card.open_threads,
    edges: card.edges.map(leanEntityEdge),
    backlink_count: card.backlink_count,
    active_fact_count: card.active_fact_count,
    ...(card.recent_facts !== undefined ? { recent_facts: card.recent_facts } : {}),
    ...(card.relationship_note !== undefined ? { relationship_note: card.relationship_note } : {}),
    ...(card.page_status !== undefined ? { page_status: card.page_status } : {}),
    ...(card.newer_mentions !== undefined ? { newer_mentions: card.newer_mentions } : {}),
    ...(card.referenced_by_count !== undefined ? { referenced_by_count: card.referenced_by_count } : {}),
    ...(card.records !== undefined ? { records: card.records } : {}),
    ...(card.sibling_records !== undefined ? { sibling_records: card.sibling_records } : {}),
    ...(card.references_unavailable !== undefined ? { references_unavailable: card.references_unavailable } : {}),
    ...(card.coverage && (card.coverage.state !== 'complete' || card.coverage.degraded === true) ? { coverage: card.coverage } : {}),
    ...(card.identity_siblings !== undefined ? { identity_siblings: card.identity_siblings } : {}),
    ...(card.match !== undefined ? { match: card.match } : {}),
    ...(card.possible_duplicates !== undefined ? { possible_duplicates: card.possible_duplicates } : {}),
    ...(card.text_mentions !== undefined ? { text_mentions: card.text_mentions } : {}),
  };
  return out;
}

/**
 * Lean projection of `_meta.retrieval`: drops routine diagnostics (stage timings,
 * happy-path delivery/token_budget/projection_readiness/crag/counts/flags) while
 * keeping every active degradation, coverage gap, keyword cursor, page cap,
 * explain_target diagnosis, billable cost, answer feedback handle, saved_facts,
 * fanout, other_names, and type_filter_notice.
 */
export function leanRetrievalMeta(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (Array.isArray(r.degraded)) {
    const embeddingDisabled = r.degraded.some(
      entry => !!entry && typeof entry === 'object'
        && (entry as { stage?: unknown }).stage === 'embed_unavailable'
        && (entry as { reason?: unknown }).reason === 'embedding_disabled',
    );
    const active = r.degraded.filter(entry => {
      if (!entry || typeof entry !== 'object') return false;
      const d = entry as { stage?: unknown; reason?: unknown };
      if (typeof d.stage !== 'string') return false;
      if (RANKING_ONLY_DEGRADED_STAGES.has(d.stage as DegradedStage)) return false;
      if (d.stage === 'embed_unavailable' && d.reason === 'embedding_disabled') return false;
      if (embeddingDisabled && d.stage === 'keyword_zero') return false;
      return true;
    });
    if (active.length > 0) out.degraded = active;
  }

  for (const key of ['rerank_degraded', 'vector_pool_underfilled', 'coverage', 'held_files', 'page_cap', 'explain_target', 'answer_id', 'feedback', 'fanout', 'operators'] as const) {
    if (r[key] !== undefined) out[key] = r[key];
  }

  if (r.cost && typeof r.cost === 'object' && Number((r.cost as { calls?: unknown }).calls) > 0) {
    out.cost = r.cost;
  }

  if (r.match === 'keyword') {
    for (const key of ['match', 'total', 'total_capped', 'total_withheld', 'truncated', 'next'] as const) {
      if (r[key] !== undefined) out[key] = r[key];
    }
  }

  if (r.token_budget && typeof r.token_budget === 'object') {
    const tb = r.token_budget as { dropped?: unknown; truncated?: unknown };
    if (Number(tb.dropped) > 0 || tb.truncated === true) out.token_budget = r.token_budget;
  }

  if (r.projection_readiness && typeof r.projection_readiness === 'object' && (r.projection_readiness as { ready?: unknown }).ready !== true) {
    out.projection_readiness = r.projection_readiness;
  }

  if (Array.isArray(r.freshness)) {
    const stale = r.freshness.filter(entry => {
      if (!entry || typeof entry !== 'object') return false;
      const f = entry as { state?: unknown; held_count?: unknown };
      return f.state !== 'current' || (typeof f.held_count === 'number' && f.held_count > 0);
    });
    if (stale.length > 0) out.freshness = stale;
  }

  if (r.crag && typeof r.crag === 'object') {
    const crag = r.crag as { escalate_to_think?: unknown; think?: unknown };
    if (crag.escalate_to_think === true || crag.think !== undefined) out.crag = r.crag;
  }

  if (Array.isArray(r.saved_facts) && r.saved_facts.length > 0) out.saved_facts = r.saved_facts;
  if (shouldKeepDeliveryMeta(r.delivery)) out.delivery = r.delivery;
  if (Array.isArray(r.other_names) && r.other_names.length > 0) out.other_names = r.other_names;
  if (typeof r.type_filter_notice === 'string' && r.type_filter_notice.length > 0) out.type_filter_notice = r.type_filter_notice;
  if (r.term_evidence && typeof r.term_evidence === 'object') {
    const te = r.term_evidence as { missing_from_results?: unknown; query_terms?: unknown };
    if ((Array.isArray(te.missing_from_results) && te.missing_from_results.length > 0) || Array.isArray(te.query_terms)) {
      out.term_evidence = r.term_evidence;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * True when `_meta.access` carries active access-control state (bound member,
 * groups, audience, policy revisions, relaxation, attested actor, status code,
 * or requester_scope notice). False for the default unbound single-user view.
 */
export function hasNonDefaultAccess(access: unknown): boolean {
  if (!access || typeof access !== 'object') return false;
  const a = access as Record<string, unknown>;
  if (a.member != null) return true;
  if (Array.isArray(a.groups) && a.groups.length > 0) return true;
  if (a.audience != null) return true;
  if (a.policy_rev != null) return true;
  if (a.relaxation !== undefined && a.relaxation !== 'none') return true;
  if (a.actor !== undefined) return true;
  if (a.code !== undefined) return true;
  if (a.requester_scope !== undefined) return true;
  return false;
}

/** Project handler-emitted `responseMeta` for lean MCP egress (retrieval only; warnings/room/pagination stay intact). */
export function leanResponseMeta(meta: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(meta, 'retrieval')) return meta;
  const { retrieval, ...rest } = meta;
  const projected = leanRetrievalMeta(retrieval);
  return projected ? { ...rest, retrieval: projected } : rest;
}

/**
 * Resolve one row's `delivered` field for `recall`. Unlike `search`/`query`
 * rows (which carry a top-level `chunk_id`), `recall` page rows rely on
 * `delivered` for chunk-level citation locators and unmapped-hit signals, so
 * lean mode keeps `chunk_ids`, `match_spans`, `revision`, `unmapped_chunk_ids`,
 * `fallback_reason`, truncation, and long-page unit markers while dropping
 * routine token accounting and non-long-page `unit`/`reason`.
 */
export function recallDeliveredField(delivered: unknown, fullMeta: boolean): Record<string, unknown> | undefined {
  if (!delivered || typeof delivered !== 'object') return undefined;
  if (fullMeta) return delivered as Record<string, unknown>;
  const d = delivered as {
    unit?: unknown;
    chunk_ids?: unknown;
    match_spans?: unknown;
    truncated?: unknown;
    revision?: unknown;
    unmapped_chunk_ids?: unknown;
    fallback_reason?: unknown;
    reason?: unknown;
  };
  const out: Record<string, unknown> = { ...(leanDeliveredField(d) ?? {}) };
  if (Array.isArray(d.chunk_ids) && d.chunk_ids.length > 0) out.chunk_ids = d.chunk_ids;
  if (Array.isArray(d.match_spans) && d.match_spans.length > 0) out.match_spans = d.match_spans;
  if (typeof d.revision === 'string' && d.revision.length > 0) out.revision = d.revision;
  if (Array.isArray(d.unmapped_chunk_ids) && d.unmapped_chunk_ids.length > 0) out.unmapped_chunk_ids = d.unmapped_chunk_ids;
  if (typeof d.fallback_reason === 'string' && d.fallback_reason.length > 0) out.fallback_reason = d.fallback_reason;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Resolve `fullMeta` and whether `metaHook` (`_meta.brain_hot_memory`) should
 * run for an MCP dispatch call. Model-controlled tool arguments (`include_meta`
 * or argument `_meta`) restore card/delivery/retrieval/access diagnostics only;
 * positive hot-memory opt-in stays transport/harness-controlled via request
 * `_meta.hot_memory: "on"`, request `_meta.include_meta: true`, or local/thin-
 * client defaults, while either location can still force hot memory off.
 */
export function resolveDispatchMetaMode(
  opts: LeanMetaContext & { hotMemoryOff?: boolean; hotMemoryOn?: boolean },
  params: Record<string, unknown> | undefined,
): { fullMeta: boolean; wantHotMemory: boolean } {
  const fullMeta = includeFullMeta({ remote: opts.remote ?? true, applyRemoteReadPolicy: opts.applyRemoteReadPolicy, thinClient: opts.thinClient, includeMeta: opts.includeMeta }, params);
  const hotOff = opts.hotMemoryOff === true || (params as { _meta?: { hot_memory?: unknown } } | undefined)?._meta?.hot_memory === 'off';
  const argOptOut = params?.include_meta === false || includeMetaIn(params) === false;
  const harnessHotOn = opts.hotMemoryOn === true
    || opts.includeMeta === true
    || (opts.includeMeta !== false && !argOptOut && ((opts.remote === false && opts.applyRemoteReadPolicy !== true) || opts.thinClient === true));
  return { fullMeta, wantHotMemory: !hotOff && harnessHotOn };
}

/**
 * Remove response-preference keys (`include_meta`, `hot_memory`) and empty
 * `_meta: {}` shells from `params._meta` after dispatch resolves them so managed
 * write handlers compute identical idempotency digests, while preserving
 * `_meta.session_id` and other non-response keys.
 */
export function stripResponseMetaParams(params: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!params || !params._meta || typeof params._meta !== 'object' || Array.isArray(params._meta)) return params;
  const meta = params._meta as Record<string, unknown>;
  const hasRespKey = Object.prototype.hasOwnProperty.call(meta, 'include_meta') || Object.prototype.hasOwnProperty.call(meta, 'hot_memory');
  if (!hasRespKey && Object.keys(meta).length > 0) return params;
  const { include_meta: _im, hot_memory: _hm, ...restMeta } = meta;
  const { _meta: _m, ...restParams } = params;
  return Object.keys(restMeta).length > 0 ? { ...restParams, _meta: restMeta } : restParams;
}

/** Build the optional `_meta.access` entry: omitted for lean unbound single-user calls, preserved when active or fullMeta. */
export function egressAccessMeta(
  applied: Record<string, unknown> | undefined,
  scopeNotice: Record<string, unknown> | undefined,
  fullMeta: boolean,
): Record<string, unknown> | undefined {
  const merged = scopeNotice ? { ...(applied ?? {}), requester_scope: scopeNotice } : applied;
  return merged && (fullMeta || hasNonDefaultAccess(merged)) ? merged : undefined;
}
