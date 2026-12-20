/**
 * #1663 — structural exact-lookup tier (identity resolution before ranking).
 *
 * The floor/ceiling redesign's floor: when the query IS a page identity — a
 * slug ('people/alice-example'), an exact page title, or a declared alias —
 * no amount of RRF/rerank scoring should be able to bury that page. The
 * alias half already ships (applyAliasHop, T3); this tier adds the two
 * structural probes it deliberately skipped:
 *
 *   slug probe   — a slug-shaped query resolves via engine.getPage directly.
 *   title probe  — an exact (normalized) full-title equality match, read off
 *                  the ALREADY-FETCHED page-grain title arm (zero extra
 *                  queries on the hot path).
 *   identifier   — #7163: a query that is one phone number, email, URL, long
 *                  digit run, hex id or code reads candidate chunks through
 *                  the full-text index in every common written form and keeps
 *                  the pages whose chunk text really contains it
 *                  (search/identifier-query.ts). One keyword read, only for
 *                  identifier-shaped queries.
 *
 * Supersession-filtered: a page that a `supersedes` link marks stale is
 * NEVER top-injected by this tier (the organic pipeline still surfaces it,
 * downranked + stamped, via applySupersedeDownrank). Current canon wins the
 * identity slot. When that supersession read fails the hits are kept (a failed
 * check never hides a row) and the tier records `supersede_check_failed` on
 * `opts.degraded`, so the response says currency was not verified.
 *
 * Wiring: applyExactLookupTier runs right after applyAliasHop on all three
 * hybrid return paths, gated on isLookupShapedQuery (pure, cheap). Hits
 * already in the organic set are promoted to rank-1; absent hits inject at
 * top-of-organic + epsilon (the alias-hop injection shape, page_id
 * included). Injected/promoted rows carry:
 *   - exact_lookup: 'slug' | 'title' | 'identifier'  (autocut preserve predicate + telemetry)
 *   - slug hits: alias_hit=true        (evidence → alias_hit → 'exists')
 *   - title hits: title_match_boost    (evidence → exact_title_match → 'exists')
 * so the T4 evidence/create_safety contract reads them as identity matches
 * without widening the frozen EVIDENCE_ENUM.
 *
 * Fail-open everywhere: a probe error returns the organic results unchanged.
 */

import { pageLeadSource, projectedLead } from '../page-window/bounded-lead.ts';
import { truncateUtf8 } from '../text-safe.ts';
import { hasReadPolicy } from './read-policy-sql.ts';
import { pageSatisfiesDateBoundsExact } from './date-bounds.ts';
import type { BrainEngine } from '../engine.ts';
import type { SearchResult, PageReadPolicy, DegradedStageEntry } from '../types.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isTimeoutError, pushDegraded } from './hybrid/degraded.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { normalizeAlias } from './alias-normalize.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import { isLookupShapedQuery } from './query-intent.ts';
import { applySupersedeDownrank } from './hybrid.ts';
import { identityTypeAllowed, isExcludedIdentity } from './alias-hop.ts';
import { identifierKeywordQuery, parseIdentifier, textContainsIdentifier } from './identifier-query.ts';
import { withoutSearchOutcomeTracking } from './outcome-telemetry.ts';

/** Keyword rows read for an identifier query before the containment check. */
export const IDENTIFIER_POOL = 30;

/** Cap on tier injections per query (mirrors the alias hop's discipline). */
export const MAX_EXACT_LOOKUP_INJECT = 3;
/** title_match_boost stamped on exact-title tier hits (evidence signal). */
export const EXACT_TITLE_STAMP = 1.25;

/** Slug-shaped: one whitespace-free token containing a path separator. */
export function isSlugShapedQuery(query: string): boolean {
  const q = query.trim();
  return q.length > 0 && !/\s/.test(q) && q.includes('/') && !q.startsWith('/') && !q.endsWith('/');
}

export interface ExactLookupOpts extends PageReadPolicy {
  sourceId?: string;
  sourceIds?: string[];
  /**
   * The page-grain title arm hybridSearch already fetched (searchTitles
   * output). The title probe filters THIS list to normalized full-title
   * equality — no second engine query. Callers without the arm omit it and
   * only the slug probe runs.
   */
  titleCandidates?: SearchResult[];
  /**
   * #4480 — shape-filter gating. The scored arms apply type/types/
   * exclude_slugs at SQL level; without the same gate here the tier could
   * top-inject a page the caller's filters explicitly excluded. Same
   * semantics as SearchOpts: `type` and `types` are AND-applied, both empty
   * = no type gate.
   */
  type?: string;
  types?: string[];
  excludeSlugs?: string[];
  /** Resolved prefix excludes (see IdentityTierOpts in hybrid.ts). */
  excludeSlugPrefixes?: string[];
  afterDate?: string;
  afterDateInclusive?: boolean;
  /**
   * The response's degraded list. When the supersession read that keeps a replaced page out of the identity slot
   * fails, the tier records `supersede_check_failed` here (the same stage and reasons as the post-fusion stage).
   */
  degraded?: DegradedStageEntry[];
}

/** The page-read keys of the tier's options: the policy the supersession read runs under, never the tier's own filters. */
function supersedePolicy(opts: ExactLookupOpts): PageReadPolicy | undefined {
  if (!hasReadPolicy(opts)) return undefined;
  const { sourceId, sourceIds, excludePrivate, requireSafeChunks, takesHoldersAllowList, minTrust, suppressFlagged, beforeDate, beforeDateInclusive } = opts;
  return Object.fromEntries(Object.entries({
    sourceId, sourceIds, excludePrivate, requireSafeChunks, takesHoldersAllowList, minTrust, suppressFlagged,
    ...(beforeDate ? { beforeDate, beforeDateInclusive } : {}),
  }).filter(([, value]) => value !== undefined)) as PageReadPolicy;
}

/** Max distinct sources probed for a slug-shaped query on a federated call. */
const MAX_SLUG_PROBE_SOURCES = 5;

/**
 * Probe the structural identity surfaces for a lookup-shaped query. Returns
 * supersession-filtered, deduped, capped hits (empty for non-lookup queries
 * and on any probe failure).
 */
export async function structuralExactLookup(
  engine: BrainEngine,
  query: string,
  opts: ExactLookupOpts = {},
): Promise<SearchResult[]> {
  const q = query.trim();
  if (!q || !isLookupShapedQuery(q)) return [];

  const hits: SearchResult[] = [];
  const seen = new Set<string>();
  // #4480 — mirror the scored arms' shape filters so the tier can never
  // inject a page the caller explicitly filtered out.
  const push = (r: SearchResult) => {
    if (isExcludedIdentity(r.slug, opts)) return;
    if (!identityTypeAllowed(r.type, opts)) return;
    const key = `${r.source_id ?? 'default'}::${r.slug}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push(r);
  };

  // Slug probe — only for slug-shaped queries (zero cost otherwise).
  if (isSlugShapedQuery(q)) {
    const scopes: Array<string | undefined> =
      opts.sourceIds && opts.sourceIds.length > 0
        ? [...new Set(opts.sourceIds)].sort()
        : opts.sourceId != null
          ? [opts.sourceId]
          : [undefined];
    let slugHits = 0;
    for (const scope of scopes) {
      if (slugHits >= MAX_SLUG_PROBE_SOURCES) break;
      try {
        let page = scope != null
          ? await engine.getPage(q, { sourceId: scope, excludePrivate: opts.excludePrivate })
          : await engine.getPage(q, { excludePrivate: opts.excludePrivate }); // gbrain-allow-unscoped-getpage — read-only first-match; no paired write
        const isExcluded = async (candidate: NonNullable<Awaited<ReturnType<BrainEngine['getPage']>>>) =>
          (await isPageHiddenByRederive(engine, candidate)) || !(await pageSatisfiesDateBoundsExact(engine, candidate, opts));
        if (page && await isExcluded(page)) {
          // A marked, archived, or out-of-bounds first match must not shadow the same slug in another active source:
          // probe remaining active sources even when the first match came from an archived source absent from listAllSources.
          const activeSources = scope == null && typeof engine.listAllSources === 'function'
            ? (await engine.listAllSources()).map(s => s.id)
            : [];
          const tried = new Set<string>();
          let live: Awaited<ReturnType<BrainEngine['getPage']>> = null;
          while (!live && page) {
            const skippedIn = page.source_id ?? 'default';
            if (tried.has(skippedIn)) break;
            tried.add(skippedIn);
            const others = activeSources.filter(id => !tried.has(id));
            page = others.length ? await engine.getPage(q, { sourceIds: others, excludePrivate: opts.excludePrivate }) : null;
            if (page && !(await isExcluded(page))) live = page;
          }
          page = live;
        }
        if (!page) continue;
        const beforeHits = hits.length;
        push({
          page_id: page.id,
          slug: page.slug,
          title: page.title,
          type: page.type,
          source_id: page.source_id ?? scope ?? 'default',
          // Large pages: a bounded, withdrawal-overlaid prefix is sanitized, never the whole body.
          chunk_text: truncateUtf8(await projectedLead(engine, { slug: page.slug, source_id: page.source_id ?? scope ?? 'default', compiled_truth: await pageLeadSource(engine, page) }), 200),
          chunk_index: 0,
          chunk_id: 0,
          score: 0, // caller assigns the injection score
          alias_hit: true, // identity match — evidence alias_hit → 'exists'
          exact_lookup: 'slug',
        } as SearchResult);
        if (hits.length > beforeHits) slugHits++;
      } catch (err) {
        if (opts.beforeDate) rethrowCapabilityRefusal(err);
        // fail-open: slug probe error → no tier hit from this scope
      }
    }
  }

  // Title probe — normalized full-title equality over the existing title arm.
  const qNorm = normalizeAlias(q);
  if (qNorm && opts.titleCandidates && opts.titleCandidates.length > 0) {
    for (const cand of opts.titleCandidates) {
      if (!cand.title) continue;
      if (normalizeAlias(cand.title) !== qNorm) continue;
      push({
        ...cand,
        title_match_boost: Math.max(cand.title_match_boost ?? 1.0, EXACT_TITLE_STAMP),
        exact_lookup: cand.exact_lookup ?? 'title',
      });
    }
  }

  // #7163 identifier probe — a phone number, email, URL, long digit run, hex id
  // or code: candidate chunks through the full-text index in every common
  // written form, kept only when the chunk text really contains it.
  const ident = parseIdentifier(q);
  if (ident) {
    try {
      const rows = await withoutSearchOutcomeTracking(() => engine.searchKeyword(identifierKeywordQuery(ident), {
        limit: IDENTIFIER_POOL,
        sourceId: opts.sourceId,
        sourceIds: opts.sourceIds,
        excludePrivate: opts.excludePrivate,
        requireSafeChunks: opts.requireSafeChunks,
        ...(opts.type ? { type: opts.type as SearchResult['type'] } : {}),
        ...(opts.types?.length ? { types: opts.types as SearchResult['type'][] } : {}),
        ...(opts.afterDate ? { afterDate: opts.afterDate, afterDateInclusive: opts.afterDateInclusive } : {}),
        ...(opts.beforeDate ? { beforeDate: opts.beforeDate, beforeDateInclusive: opts.beforeDateInclusive } : {}),
      }));
      for (const r of rows) {
        if (!r.keyword_relaxed && textContainsIdentifier(r.chunk_text, ident)) push({ ...r, keyword_hit: true, exact_lookup: 'identifier' });
      }
    } catch (err) {
      if (opts.beforeDate) rethrowCapabilityRefusal(err);
      // fail-open: identifier probe error → no tier hit
    }
  }

  if (hits.length === 0) return [];

  // Supersession filter — a stale (superseded) page never wins the identity
  // slot. Reuses the shared downrank stage as the lookup (it stamps
  // `superseded`); tier scores are assigned by the caller afterwards, so the
  // stage's score mutation on dropped rows is irrelevant.
  try {
    await applySupersedeDownrank(hits, engine, supersedePolicy(opts));
  } catch (err) {
    rethrowCapabilityRefusal(err);
    // A brain without the links table has no supersedes edge, so keeping the hits is the true answer. Any other
    // failure is not an answer: keep the hits (never hide a row) but say currency was not verified.
    if (!isMissingSchemaObject(err, 'table', 'links') && opts.degraded) {
      pushDegraded(opts.degraded, 'supersede_check_failed', isTimeoutError(err) ? 'timeout' : 'provider_error');
    }
  }
  return hits.filter((h) => h.superseded !== true).slice(0, MAX_EXACT_LOOKUP_INJECT);
}

/**
 * Promote/inject structural exact-lookup hits into a ranked result set.
 * Mirrors applyAliasHop's contract: hits already present are promoted to the
 * top (score = current-top + epsilon) and stamped; absent hits inject with
 * the same top-of-organic + epsilon score shape. Identity rows move to the
 * front in the hits' own order (#7935: the first hit ends at rank 1 with the
 * highest score); every other row keeps its input order (never re-sorted by
 * `score`, which would discard a reranked order). Returns a NEW array;
 * fail-open returns `results` unchanged.
 */
export async function applyExactLookupTier(
  engine: BrainEngine,
  results: SearchResult[],
  query: string,
  opts: ExactLookupOpts = {},
): Promise<SearchResult[]> {
  let hits: SearchResult[];
  try {
    hits = await structuralExactLookup(engine, query, opts);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return results;
  }
  return applyExactLookupHits(results, hits);
}

/**
 * A54 — the apply half of the tier, for hits `structuralExactLookup` already
 * returned (the rerank gate looks them up before reranking; this applies them
 * at the tier's post-rerank position without a second probe). Hit rows are
 * copied before injection, so one hit list can be applied once per search.
 */
export function applyExactLookupHits(results: SearchResult[], hits: readonly SearchResult[]): SearchResult[] {
  if (hits.length === 0) return results;

  const out = [...results];
  const topScore = out.reduce((m, r) => (Number.isFinite(r.score) && r.score > m ? r.score : m), 0);
  let injectScore = topScore > 0 ? topScore : 1.0;

  for (const hit of [...hits].reverse()) {
    injectScore += 1e-6;
    const matchingIndexes: number[] = [];
    for (let i = 0; i < out.length; i++) {
      const r = out[i];
      if (r.slug === hit.slug && (r.source_id ?? 'default') === (hit.source_id ?? 'default')) {
        matchingIndexes.push(i);
      }
    }
    if (matchingIndexes.length > 0) {
      // Search is chunk-grained, but an exact identity lookup is page-grained.
      // Promote the strongest existing chunk (identity match outranks every
      // scored row) and remove the same page's remaining chunks — dedup allows
      // 2 chunks/page, so without the collapse the canonical page could appear
      // twice on the wire for an exact identity lookup.
      const idx = matchingIndexes.reduce((best, cand) =>
        out[cand].score > out[best].score ? cand : best,
      );
      const promoted = out[idx];
      promoted.score = injectScore;
      promoted.exact_lookup = hit.exact_lookup;
      if (hit.alias_hit) promoted.alias_hit = true;
      if (hit.title_match_boost) {
        promoted.title_match_boost = Math.max(promoted.title_match_boost ?? 1.0, hit.title_match_boost);
      }
      // Remove every chunk of the page, then put the promoted one first. No
      // global re-sort: the rest keep their input (reranked) order.
      for (let k = matchingIndexes.length - 1; k >= 0; k--) out.splice(matchingIndexes[k], 1);
      out.unshift(promoted);
      continue;
    }
    out.unshift({ ...hit, score: injectScore, base_score: injectScore });
  }
  return out;
}
