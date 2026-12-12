/**
 * Vector search members (BrainEngine searchVector, searchTakesVector). The store answers with an exact flat scan of
 * the stored vectors (rust/docs/store/vectors.md): every candidate the filters admit is scored, so there is no HNSW
 * candidate pool and the pool callbacks and planner knobs change nothing. Scores are pgvector's cosine in float64
 * from the stored float32 vectors. This shell resolves what the shared statement resolves in TypeScript (limit clamp
 * and its warning, the boost map, hard excludes, source scope, the model guard's model) and sends plain values.
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves (see tags.ts):
 * index.ts spreads the whole module into STORE_MEMBERS, so every export is served.
 */
import { clampSearchLimit } from '../../engine.ts';
import type { TakeHit } from '../../engine.ts';
import type { ReadEligibility } from '../../eligibility/policy.ts';
import { normalizeEngineColumn } from '../../search/embedding-column.ts';
import { hnswIndexExpected } from '../../vector-index.ts';
import { searchLimitCap } from '../../search/eval-pool-depth.ts';
import { requiresSafeChunks } from '../../search/safe-chunks.ts';
import { resolveBoostMap, resolveHardExcludes } from '../../search/source-boost.ts';
import type { SearchOpts, SearchResult } from '../../types.ts';
import { rowToSearchResult } from '../../utils.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';

/** The `SearchOpts` keys the vector statement reads and the store applies. */
const VECTOR_FILTERS = [
  'limit', 'offset', 'type', 'types', 'exclude_slugs', 'exclude_slug_prefixes', 'include_slug_prefixes', 'detail',
  'language', 'symbolKind', 'sourceId', 'sourceIds', 'source_boosts', 'embeddingColumn', 'requireSafeChunks', 'excludePrivate',
  'vectorLegacyGuard',
] as const;

/**
 * Keys the vector statement never reads, or reads only to steer its HNSW candidate pool (`hnswIterativeScan`,
 * `onVectorPoolMeta`), which an exact scan does not have. `vectorLegacyGuard` is applied, not ignored: it picks the
 * statement form, and with it the refusals an offset gets (an exact scan ranks the same either way). A date bound's
 * `*Inclusive` flag does nothing without the bound. `where`, `afterDate`, `beforeDate`, `minTrust` and `suppressFlagged` are absent: the store
 * applies none of them, so a set one refuses. `excludePrivate` is served as the page policy (private-provenance.ts).
 */
const VECTOR_IGNORED = [
  'onVectorPoolMeta', 'hnswIterativeScan', 'cjkKeyword', 'onKeywordIncomplete', 'adaptiveReturn',
  'autocut', 'nearSymbol', 'walkDepth', 'orFallback', 'recallProbes', 'orFill', 'keywordTimeoutCache', 'rankQuery', 'keywordPhrase',
  'afterDateInclusive', 'beforeDateInclusive', 'recencyBoost', 'salience', 'recency', 'since', 'until', 'tokenBudget',
  'useCache', 'intentWeighting', 'reranker', 'floorRatio', 'crossModal', 'graph_signals', 'relationalRetrieval',
  'relationalRetrievalDepth', 'relationalRerankPin', 'relationalPlanner', 'relationalOrientOneHop',
  'relationalChainSlots', 'takesHoldersAllowList',
] as const;

/** `SearchOpts` keys that do not change which takes `searchTakesVector` returns (its SQL never reads them). */
const TAKES_IGNORED = [
  'minTrust', 'suppressFlagged', 'requireSafeChunks', 'offset', 'type', 'types', 'where', 'exclude_slugs',
  'exclude_slug_prefixes', 'source_boosts', 'include_slug_prefixes', 'detail', 'language', 'symbolKind',
  'embeddingColumn', 'afterDate', 'beforeDate', 'vectorLegacyGuard', ...VECTOR_IGNORED.filter((key) => key !== 'takesHoldersAllowList'),
] as const;

/**
 * The largest offset plus candidate window a source-scoped search is answered at, in either direction: 2^31 / 50. The
 * SQL engines walk the index for a scoped search too, and set `hnsw.max_scan_tuples` to
 * `(offset + max(limit * 5, 100)) * overfetch` as an int4, with an overfetch of up to 50 for a small scope. Whether a
 * given scoped search walks, and its overfetch, depend on the scope's share of the stored pages (planner statistics and
 * an asynchronous count), which the store does not estimate. So past this sum the SQL engines refuse in some states and
 * answer an empty page in others, and a window below its negative gets a different refusal text by state (`LIMIT must not
 * be negative`, `integer out of range`, or a bigint text); this engine refuses all of them by name rather than pick one.
 * Up to the limit, from -42,949,672 to 42,949,672, every statement holds the window, and a negative window gets `LIMIT
 * must not be negative` from each engine. One text still differs inside the limit: a fractional offset in a mid or tiny
 * scope with no type filter says `bigint` on the SQL scope scan and `integer` here, because the store does not see the
 * scope's share (a named loss).
 */
const SCOPED_WINDOW_LIMIT = 42_949_672;

/** The SQL module's source filter: a non-empty `sourceIds` wins over a truthy `sourceId`; neither is no scope. */
function sourceScope(opts: { sourceId?: unknown; sourceIds?: unknown }): unknown[] | null {
  if (Array.isArray(opts.sourceIds) && opts.sourceIds.length > 0) return opts.sourceIds;
  if (opts.sourceId) return [opts.sourceId];
  return null;
}

/** A finite number as is; Postgres reads a non-finite one as text, so the store gets the same text. */
function jsNumber(value: number): number | string {
  return Number.isFinite(value) ? value : String(value);
}

/**
 * `buildSourceFactorCase`'s entries as data: none when detail is high; otherwise the non-empty prefixes with a finite,
 * non-negative factor, longest prefix first.
 */
function sourceFactors(boosts: Record<string, number>, detail: unknown): Array<[string, number]> {
  const normalized = typeof detail === 'string' ? detail.trim().toLowerCase() : detail;
  if (normalized === 'high') return [];
  return Object.entries(boosts)
    .filter(([prefix, factor]) => prefix.length > 0 && Number.isFinite(factor) && factor >= 0)
    .sort((a, b) => b[0].length - a[0].length);
}

/**
 * The model the statement's guard binds (the column's embedding model, or none: `embeddingModel || null`), and whether
 * the SQL builder expects an HNSW index on the column (`hnswIndexExpected`), which decides the offset statement.
 */
function guardColumn(column: SearchOpts['embeddingColumn']): { model: string | null; indexed: boolean } {
  const resolved = normalizeEngineColumn(column);
  if (resolved.name !== 'embedding') refuseMember('searchVector', `embedding column ${resolved.name}`);
  return { model: resolved.embeddingModel || null, indexed: hnswIndexExpected(resolved.type, resolved.dimensions) };
}

/** An empty `where` adds no clause; any other refuses (the store applies no frontmatter predicates). */
function refuseUnapplied(opts: SearchOpts): SearchOpts {
  const { where, ...rest } = opts;
  if (where && Object.keys(where).length > 0) refuseMember('searchVector', 'option where');
  return rest;
}

export const searchVector: StoreMember<[embedding: Float32Array, opts?: SearchOpts], SearchResult[]> = async (brain, embedding, opts = {}) => {
  const o = takeOptions('searchVector', refuseUnapplied(opts), VECTOR_FILTERS, VECTOR_IGNORED) as SearchOpts;
  const { model, indexed } = guardColumn(o.embeddingColumn);
  // The store keeps one vector column, `embedding`; a brain whose config routes vectors to another column is refused
  // as the embedding members refuse it, not answered from the wrong space.
  for (const key of ['search_embedding_column', 'embedding_columns']) {
    if (await storeCall({ member: 'searchVector' }, () => brain.getConfig(key))) {
      refuseMember('searchVector', `config ${key} selects another embedding column`);
    }
  }
  const cap = searchLimitCap();
  const limit = clampSearchLimit(o.limit, 20, cap);
  if (o.limit && o.limit > cap) {
    console.warn(`[gbrain] Warning: search limit clamped from ${o.limit} to ${cap}`);
  }
  // `excludePrivate` is the page policy `buildVisibilityClause` adds; a caller whose policy is wider refuses.
  const policy = await storePagePolicy(brain, 'searchVector', o.excludePrivate);
  await refuseUnmodelledLineage(brain, 'searchVector', policy);
  const options = {
    limit,
    offset: jsNumber(Number(o.offset || 0)),
    type: o.type || null,
    types: o.types?.length ? o.types : null,
    exclude_slugs: o.exclude_slugs?.length ? o.exclude_slugs : null,
    hard_excludes: resolveHardExcludes(o.exclude_slug_prefixes, o.include_slug_prefixes),
    detail: o.detail === 'low' ? 'low' : null,
    language: o.language || null,
    symbolKind: o.symbolKind || null,
    where_given: !!opts.where,
    unindexed_column: !indexed,
    source_ids: sourceScope(o),
    model,
    source_factors: sourceFactors(o.source_boosts ?? resolveBoostMap(), o.detail),
    require_safe_chunks: requiresSafeChunks(o),
    exclude_private: policy ?? null,
    vector_legacy_guard: o.vectorLegacyGuard === true,
  };
  // A scoped search past the limit, either way, is refused by name, never answered with an empty page the SQL engines may
  // not give or with a refusal text that only some scope states share. Only the index walk sets the int4 scan limit. The
  // legacy guard and a column with no HNSW index turn it off, so those statements bind bigint parameters and hold the
  // offset on every engine. A type filter or a `where` does not: either turns the index walk off, but the scope scan still
  // sets the int4 scan limit, so a scoped search with one is refused in some scope states too.
  const walkable = !(o.vectorLegacyGuard || !indexed);
  const window = Number(o.offset || 0) + Math.max(limit * 5, 100);
  if (walkable && options.source_ids && (window > SCOPED_WINDOW_LIMIT || window < -SCOPED_WINDOW_LIMIT)) {
    const limitText = SCOPED_WINDOW_LIMIT.toLocaleString('en-US');
    refuseMember('searchVector', window > 0
      ? `source-scoped offset plus candidate window above ${limitText} (2^31 / 50); the SQL engines refuse or return no rows there depending on the scope's share of pages`
      : `source-scoped offset plus candidate window below -${limitText} (2^31 / 50); the SQL engines refuse there with a text that depends on the scope's share of pages`);
  }
  const query = Array.from(embedding);
  const rows: Record<string, unknown>[] = await storeCall({ member: 'searchVector' }, () => brain.searchVector(query, options));
  // PGLite's undated hit carries both date keys as null; a zero vector's score is NaN, which JSON carries as null.
  return rows.map((row) => rowToSearchResult({
    effective_date: null, effective_date_source: null, ...row, score: row.score ?? Number.NaN,
  }));
};

export const searchTakesVector: StoreMember<
  [embedding: Float32Array, opts?: SearchOpts & { takesHoldersAllowList?: string[]; sourceId?: string; sourceIds?: string[]; eligibility?: ReadEligibility }],
  TakeHit[]
> = async (brain, embedding, opts = {}) => {
  const o = takeOptions('searchTakesVector', opts, ['limit', 'takesHoldersAllowList', 'sourceId', 'sourceIds', 'eligibility'], TAKES_IGNORED) as
    { limit?: number; takesHoldersAllowList?: string[]; sourceId?: string; sourceIds?: string[]; eligibility?: ReadEligibility };
  const policy = o.eligibility;
  if (policy?.floor) refuseMember('searchTakesVector', 'option eligibility.floor');
  if (policy?.suppressFlagged) refuseMember('searchTakesVector', 'option eligibility.suppressFlagged');
  const options = {
    limit: clampSearchLimit(o.limit, 30, 100),
    allow_list: o.takesHoldersAllowList ?? null,
    source_ids: sourceScope(o),
    eligible_only: !!policy,
  };
  const query = Array.from(embedding);
  const rows: TakeHit[] = await storeCall({ member: 'searchTakesVector' }, () => brain.searchTakesVector(query, options));
  return rows.map((row) => ({ ...row, score: row.score ?? Number.NaN }));
};
