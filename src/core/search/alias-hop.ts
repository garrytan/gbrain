/**
 * Post-rerank identity injection by declared alias (T3 alias hop), and the
 * exclude contract shared with the exact-lookup tier. Split out of hybrid.ts; hybrid.ts re-exports the API.
 */

import type { SearchResult } from '../types.ts';
import { isHardExcludedSlug } from './source-boost.ts';
import { pageLeadSource, projectedLead } from '../page-window/bounded-lead.ts';
import { truncateUtf8 } from '../text-safe.ts';
import { normalizeAlias } from './alias-normalize.ts';
import { pageSatisfiesDateBoundsExact } from './date-bounds.ts';
import { isPrivatePageForCaller } from './private-visibility.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
// T3 — free-text alias hop tuning.
const ALIAS_HOP_PRESENT_BOOST = 1.10; // bounded boost when canonical already in results
const MAX_ALIAS_QUERY_TOKENS = 6;     // skip long queries (clearly not a chosen name)
const MAX_ALIAS_INJECT = 3;           // cap injected pages per query (collision safety)

/**
 * T3 — free-text alias hop (retrieval-maxpool incident, the named-thing fix).
 *
 * When the normalized query EXACTLY matches a page's declared alias
 * ("Hall of Light" / "明堂" -> the Mingtang page), make sure that page is in
 * the result set: boost it if already present, inject it at top-of-organic +
 * epsilon if absent. This is the only layer that bridges true synonyms with
 * zero surface overlap — neither max-pool nor title-boost can.
 *
 * Precision guards (Codex#7/#10):
 *   - FULL normalized-query exact match only (not substring / not n-grams) —
 *     "light" won't fire unless the whole query normalizes to a stored alias.
 *   - skip queries longer than MAX_ALIAS_QUERY_TOKENS (clearly prose, not a name).
 *   - bounded: present-boost is 1.10x; inject score is top-of-organic + ε,
 *     never an absolute 1.0 (D3 — aliases are not a ranking sledgehammer).
 *   - order-preserving: injected rows go to the front and a boosted row only
 *     climbs past lower-scored rows directly above it; every other row keeps
 *     its input (reranked) order.
 *   - collisions (two pages claim one alias): deterministic alpha order, capped.
 *
 * Fail-open: pre-v110 brains (no page_aliases table) and any lookup error
 * degrade to the input unchanged (D9). Returns a NEW array; caller re-slices.
 */
/**
 * Read-policy + exclude contract shared by the post-arm identity injections
 * (alias hop, exact-lookup tier). They add pages the engine arms never
 * filtered, so they re-apply the arms' exact-slug and prefix excludes.
 * `excludeSlugPrefixes` is the RESOLVED list (defaults + GBRAIN_SEARCH_EXCLUDE
 * + per-call, minus include_slug_prefixes — see resolveHardExcludes).
 */
export interface IdentityTierOpts {
  sourceId?: string;
  sourceIds?: string[];
  excludePrivate?: boolean;
  requireSafeChunks?: boolean;
  excludeSlugs?: string[];
  excludeSlugPrefixes?: string[];
  /** The caller's shape filters (#4480, #9923): `type` and `types` AND-applied, both empty = no gate. */
  type?: string;
  types?: string[];
  afterDate?: string;
  afterDateInclusive?: boolean;
  beforeDate?: string;
  beforeDateInclusive?: boolean;
}

/** Internal hygiene callbacks passed from hybrid search into applyAliasHopLookup (kept off exported IdentityTierOpts). */
export interface AliasHopHygieneOpts {
  onFullQueryAliasHit?: (sourceId: string, slug: string) => void;
}

/** True when an identity injection may add a page of `type` under the caller's type filters. */
export function identityTypeAllowed(type: string | undefined | null, opts: Pick<IdentityTierOpts, 'type' | 'types'>): boolean {
  if (opts.type && type !== opts.type) return false;
  return !(opts.types && opts.types.length > 0 && (type == null || !opts.types.includes(type)));
}

/** True when an identity injection must skip `slug` under the caller's excludes. */
export function isExcludedIdentity(slug: string, opts: Pick<IdentityTierOpts, 'excludeSlugs' | 'excludeSlugPrefixes'>): boolean {
  if (opts.excludeSlugs?.includes(slug)) return true;
  return opts.excludeSlugPrefixes ? isHardExcludedSlug(slug, opts.excludeSlugPrefixes) : false;
}

/**
 * A54 — the immutable half of the alias hop: the alias table read for the
 * normalized query. It never touches a result list, so the rerank
 * gate can read it before reranking and the apply step reuses it after, and
 * the alias table is read once per search.
 * `null` means the hop is a no-op for this query (empty, too long, or the
 * table is missing / the read failed — fail-open, D9).
 */
export interface AliasHopLookup {
  qNorm: string;
  aliasMap: Map<string, Array<{ slug: string; source_id: string }>>;
}

export async function lookupAliasHop(
  engine: import('../engine.ts').BrainEngine,
  query: string,
  opts: IdentityTierOpts,
): Promise<AliasHopLookup | null> {
  if (!query) return null;
  const qNorm = normalizeAlias(query);
  if (!qNorm) return null;
  if (qNorm.split(' ').length > MAX_ALIAS_QUERY_TOKENS) return null;
  try {
    return { qNorm, aliasMap: await engine.resolveAliases([qNorm], opts) };
  } catch (err) {
    if (opts.beforeDate) rethrowCapabilityRefusal(err);
    return null; // pre-v110 table-missing OR transient error -> fail-open
  }
}

/** The full-query alias canonicals the hop would boost or inject: excludes applied, deterministic order, capped. */
export function aliasHopCanonicals(lookup: AliasHopLookup, opts: IdentityTierOpts): Array<{ slug: string; source_id: string }> {
  return [...(lookup.aliasMap.get(lookup.qNorm) ?? [])]
    .filter(ref => !isExcludedIdentity(ref.slug, opts))
    .sort((a, b) => (a.source_id === b.source_id ? a.slug.localeCompare(b.slug) : a.source_id.localeCompare(b.source_id)))
    .slice(0, MAX_ALIAS_INJECT);
}

export async function applyAliasHop(
  engine: import('../engine.ts').BrainEngine,
  results: SearchResult[],
  query: string,
  opts: IdentityTierOpts,
): Promise<SearchResult[]> {
  return applyAliasHopLookup(engine, results, await lookupAliasHop(engine, query, opts), opts);
}

/** The apply half of the alias hop: boost or inject the looked-up canonicals into `results`. */
export async function applyAliasHopLookup(
  engine: import('../engine.ts').BrainEngine,
  results: SearchResult[],
  lookup: AliasHopLookup | null,
  opts: IdentityTierOpts & AliasHopHygieneOpts,
): Promise<SearchResult[]> {
  if (!lookup) return results;
  const refs = lookup.aliasMap.get(lookup.qNorm);
  if (!refs || refs.length === 0) return results;

  // Deterministic + capped. Source-scoped: each canonical is a (source_id, slug)
  // pair so a federated caller boosts/injects the RIGHT source's page, never
  // collapsing or cross-injecting (P0 source-isolation contract).
  const ordered = aliasHopCanonicals(lookup, opts);
  const out = [...results];
  let injectScore = topOrganicScore(out);

  for (const ref of ordered) {
    let idx = out.findIndex(r => r.slug === ref.slug && (r.source_id ?? 'default') === ref.source_id);
    if (idx >= 0) {
      const hit = out[idx];
      opts.onFullQueryAliasHit?.(ref.source_id, ref.slug);
      if (Number.isFinite(hit.score)) hit.score *= ALIAS_HOP_PRESENT_BOOST;
      hit.alias_hit = true;
      // Bubble the boosted row past lower-scored rows directly above it; never
      // re-sort the list, which would discard a reranked order (post-rerank
      // `score` is still the fusion score, not the rerank order).
      while (idx > 0 && out[idx - 1].score < hit.score) {
        out[idx] = out[idx - 1];
        idx--;
      }
      out[idx] = hit;
      continue;
    }
    const page = await fetchAliasCanonical(engine, ref, opts);
    if (!page) continue;
    opts.onFullQueryAliasHit?.(page.source_id ?? ref.source_id, page.slug);
    injectScore += 1e-6;
    out.unshift(await aliasInjectedRow(engine, page, ref, injectScore));
  }
  return out;
}

function topOrganicScore(results: SearchResult[]): number {
  const top = results.reduce((m, r) => (Number.isFinite(r.score) && r.score > m ? r.score : m), 0);
  return top > 0 ? top : 1.0;
}

/** Fetch an alias canonical in its OWN source, re-applying the private predicate. */
async function fetchAliasCanonical(
  engine: import('../engine.ts').BrainEngine,
  ref: { slug: string; source_id: string },
  opts: IdentityTierOpts,
): Promise<import('../types.ts').Page | null> {
  let page;
  try {
    page = await engine.getPage(ref.slug, { sourceId: ref.source_id, excludePrivate: opts.excludePrivate });
  } catch {
    return null;
  }
  if (!page || !identityTypeAllowed(page.type, opts)) return null;
  // #4352 — the alias inject path bypasses the engines' SQL visibility
  // clause (getPage, not search); re-apply the private predicate here so
  // an untrusted caller can't hop into a `visibility: private` page.
  if (opts.excludePrivate && isPrivatePageForCaller(page)) return null;
  if (await isPageHiddenByRederive(engine, page)) return null;
  if (!(await pageSatisfiesDateBoundsExact(engine, page, opts))) return null;
  return page;
}

async function aliasInjectedRow(
  engine: import('../engine.ts').BrainEngine, page: import('../types.ts').Page, ref: { source_id: string }, score: number,
): Promise<SearchResult> {
  return {
    // #2339-sibling: include page_id. The `as SearchResult` cast hid its
    // absence, so any consumer reading page_id off an alias-injected result got
    // undefined — e.g. listActiveTakesForPages bound undefined/NaN into
    // ANY($1::int[]) and crashed the contradiction probe on real Postgres.
    page_id: page.id,
    slug: page.slug,
    title: page.title,
    type: page.type,
    source_id: page.source_id ?? ref.source_id,
    // Large pages: a bounded, withdrawal-overlaid prefix is sanitized, never the whole body.
    chunk_text: truncateUtf8(await projectedLead(engine, { slug: page.slug, source_id: page.source_id ?? ref.source_id, compiled_truth: await pageLeadSource(engine, page) }), 200),
    chunk_index: 0,
    chunk_id: 0,
    score,
    base_score: score,
    alias_hit: true,
  } as SearchResult;
}
