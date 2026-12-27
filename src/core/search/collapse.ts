/**
 * Result-time collapse (#4612, #7153, #7154): one document takes one slot.
 *
 * Runs on the deduped candidate pool before the reranker, so the slots it
 * frees go to other pages, and on both keyword-only return paths. Three kinds
 * of page fold into the best-ranked member of their group, which lists the
 * others in `collapsed`:
 *   - twin: the same slug in another source, when the two pages are copies
 *     (identical bodies, or most of the shorter body's words in the other).
 *     Page identity stays (source_id, slug) everywhere else in search
 *     (dedup.ts); only result slots fold, and the twin stays named on the row.
 *   - redirect: a page that hands its identity to another page of its source:
 *     frontmatter `redirect_to` / `redirect` / `merged_into` (or an
 *     alias/redirect `status` with `superseded_by`), a `*-redirect` page
 *     type, or a whole page body of at most REDIRECT_BODY_MAX_CHARS that says
 *     it was merged or moved into a linked page. The target takes the stub's slot. A target missing from the pool
 *     is read in under the alias hop's read policy (its own source, the
 *     private and exclude predicates re-applied); a bare-word target resolves
 *     only when exactly one page of the source ends in that word. A stub
 *     whose target can't be returned stays, stamped `redirect_to` with the
 *     target as the stub itself writes it (never a slug resolved from the
 *     database, so a private page's slug is never named), and the rank
 *     priors demote it.
 *   - family: copies of one document: pages whose bodies are identical, or,
 *     in one source and outside entity types, with bodies that share most of
 *     the shorter one's words: slugs in one directory whose last segment
 *     differs only by a derivative suffix (-summary, -transcript, ...), or a
 *     last segment extending the other's while both carry the same document
 *     date (a meeting and its transcript).
 * Only rows already in the pool are folded, so no page outside the caller's
 * results is named. `search.collapse false` turns it off.
 */
import type { BrainEngine } from '../engine.ts';
import type { PageTwinRow } from '../engine-sql/search-reads.ts';
import type { SearchResult } from '../types.ts';
import { pageLeadSource, projectedLead } from '../page-window/bounded-lead.ts';
import { truncateUtf8 } from '../text-safe.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { type IdentityTierOpts, isExcludedIdentity } from './alias-hop.ts';
import { isPrivatePageForCaller } from './private-visibility.ts';
import { pageSatisfiesDateBoundsExact } from './date-bounds.ts';
import { sameImportedFile } from '../duplicate-import-check.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import {
  REDIRECT_BODY_MAX_CHARS,
  REDIRECT_TYPE_RE as REDIRECT_TYPE,
  extractRedirectTargetFromBody,
} from './stub-hygiene.ts';

export type CollapseReason = 'twin' | 'redirect' | 'family' | 'echo';
export interface CollapsedRef { slug: string; source_id?: string; reason: CollapseReason }

export interface CollapseDecision { twins: number; redirects: number; families: number; redirect_reads: number }
const DERIVATIVE_SUFFIX = /-(?:summary|summarized|summarised|transcript|transcription|verbatim|diarized|diarised|raw|clean|cleaned|full|copy)$/;
const ENTITY_TYPES = new Set(['person', 'company', 'organization', 'deal', 'yc', 'civic', 'project']);
const DATED_SOURCES = new Set(['date', 'published', 'filename', 'event_date']);
/** Pages compared pairwise for families: the head the reranker and the caller read. */
const FAMILY_HEAD = 40;
const INJECTED_LEAD_CHARS = 1500;
/** Share of the shorter body's words the other must contain: twins are copies, a summary keeps fewer. */
export const TWIN_OVERLAP = 0.5;
const FAMILY_OVERLAP = 0.4;
const STOPWORDS = new Set(['the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were', 'has', 'have', 'had', 'but', 'not', 'you', 'our', 'their', 'its', 'into', 'about', 'will', 'can', 'all', 'any', 'one', 'they', 'them', 'his', 'her', 'she', 'him', 'who', 'what', 'when', 'which', 'also', 'than', 'then', 'there', 'these', 'those', 'been', 'more', 'most', 'some', 'such', 'only', 'other', 'over', 'each']);

const pageKey = (r: Pick<SearchResult, 'source_id' | 'slug'>) => `${r.source_id ?? 'default'}:${r.slug}`;
const leaf = (slug: string) => (slug.split('/').pop() ?? slug).replace(/\.(md|mdx|txt)$/i, '').toLowerCase();
const dir = (slug: string) => slug.includes('/') ? slug.slice(0, slug.lastIndexOf('/')) : '';

/** A redirect value as a slug: `[[people/x|X]]`, `[X](/people/x.md#a)`, `people/x.md` and `/people/x` are `people/x`. */
export function redirectTargetSlug(value: string): string | null {
  let v = value.trim();
  const md = v.match(/^\[[^\]]*\]\(([^)]+)\)$/);
  if (md) v = md[1];
  v = v.replace(/^\[\[/, '').replace(/\]\]$/, '').replace(/^`+|`+$/g, '').split('|')[0].split('#')[0].trim();
  v = v.replace(/^<|>$/g, '').replace(/[.,;:]+$/, '').replace(/^\.?\/+/, '').replace(/\.md$/i, '').trim();
  return v && !/^[a-z]+:\/\//i.test(v) ? v : null;
}

export function wordSet(text: string | null): Set<string> | null {
  if (!text) return null;
  const words = new Set((text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(w => !STOPWORDS.has(w)));
  return words.size >= 5 ? words : null;
}

/** Share of the smaller word set found in the larger; 0 when either body is too short to say. */
export function overlap(a: Set<string> | null | undefined, b: Set<string> | null | undefined): number {
  if (!a || !b) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const w of small) if (large.has(w)) shared++;
  return shared / small.size;
}

/** Same source and directory, same stem once derivative suffixes are stripped, or one leaf extending the other on the same document date. */
function slugFamily(a: SearchResult, b: SearchResult): boolean {
  if ((a.source_id ?? 'default') !== (b.source_id ?? 'default')) return false;
  if (ENTITY_TYPES.has(a.type) || ENTITY_TYPES.has(b.type)) return false;
  const strip = (s: string) => { for (let prev = ''; prev !== s;) { prev = s; s = s.replace(DERIVATIVE_SUFFIX, ''); } return s; };
  const [la, lb] = [leaf(a.slug), leaf(b.slug)];
  const [sa, sb] = [strip(la), strip(lb)];
  if (sa.length >= 6 && !/^\d{4}(-\d{2}){0,2}$/.test(sa) && sa === sb && (sa !== la || sb !== lb)) return dir(a.slug) === dir(b.slug);
  const [short, long] = la.length <= lb.length ? [la, lb] : [lb, la];
  const sameDate = !!a.effective_date && a.effective_date === b.effective_date
    && DATED_SOURCES.has(a.effective_date_source ?? '') && DATED_SOURCES.has(b.effective_date_source ?? '');
  return sameDate && dir(a.slug) !== dir(b.slug) && short.length >= 6 && long.startsWith(`${short}-`);
}

class Groups {
  private parent = new Map<string, string>();
  private reason = new Map<string, CollapseReason>();
  constructor(private readonly order: Map<string, number>) {}
  find(k: string): string {
    let root = k;
    while (this.parent.has(root)) root = this.parent.get(root)!;
    return root;
  }
  /** Join two pages; the better-ranked root stays the representative. */
  join(a: string, b: string, reason: CollapseReason): void {
    const [ra, rb] = [this.find(a), this.find(b)];
    if (ra === rb) return;
    const [keep, fold] = this.order.get(ra)! <= this.order.get(rb)! ? [ra, rb] : [rb, ra];
    this.parent.set(fold, keep);
    this.reason.set(fold, reason);
  }
  /** Join two pages with an explicit winning representative root. */
  joinWithWinner(winner: string, loser: string, reason: CollapseReason): void {
    const [rw, rl] = [this.find(winner), this.find(loser)];
    if (rw === rl) return;
    this.parent.set(rl, rw);
    this.reason.set(rl, reason);
  }
  reasonOf(k: string): CollapseReason | undefined { return this.reason.get(k); }
}


export interface PageFacts { target: string | null; body: string | null; bodyChars: number | null; words: Set<string> | null; lead?: string | null }

/**
 * Per page id: the frontmatter redirect target, the body's length (bounded prefix: a body under the bound is whole),
 * and, for `bodyIds`, an identity hash of a substantial body and its leading words. Every id gets an entry: a page
 * the read does not return has no facts.
 */
async function readFactRows(engine: Pick<BrainEngine, 'pageCollapseFacts'>, ids: number[], bodyIds: number[]): Promise<Map<number, PageFacts>> {
  const rows = await engine.pageCollapseFacts(ids, bodyIds);
  const facts = new Map<number, PageFacts>(ids.map(id => [id, { target: null, body: null, bodyChars: null, words: null, lead: null }]));
  for (const r of rows) facts.set(Number(r.id), { target: r.target, body: r.body, bodyChars: r.body_chars === null ? null : Number(r.body_chars), words: wordSet(r.lead), lead: r.lead });
  return facts;
}

/**
 * GBRA-156: the facts of every page in `ids`, body identity included, read now. Hybrid search starts it for the fused
 * pages beside the post-fusion reads; collapseResults then takes its pages' entries from it (body identity only for
 * the pages it compares, as its own read would) instead of a round trip of its own. Null when the read fails.
 */
export function prefetchPageFacts(engine: Pick<BrainEngine, 'pageCollapseFacts'>, ids: number[]): Promise<Map<number, PageFacts> | null> {
  const valid = [...new Set(ids)].filter(id => Number.isSafeInteger(id) && id > 0);
  if (!valid.length) return Promise.resolve(null);
  const read = readFactRows(engine, valid, valid).catch(err => { rethrowCapabilityRefusal(err); return null; });
  read.catch(() => undefined); // a refusal counts as handled until collapse awaits it
  return read;
}

/** The facts of `allIds` into `cache` (ids already there are not read again; `prefetched` entries are not read at all). */
async function readPageFacts(engine: Pick<BrainEngine, 'pageCollapseFacts'>, allIds: number[], bodyIds: number[], cache: Map<number, PageFacts>,
  prefetched?: Promise<Map<number, PageFacts> | null>): Promise<Map<number, PageFacts>> {
  const ids = allIds.filter(id => !cache.has(id));
  if (ids.length === 0) return cache;
  const early = prefetched ? await prefetched : null;
  const bodies = new Set(bodyIds);
  for (const id of ids) {
    const known = early?.get(id);
    if (known) cache.set(id, bodies.has(id) ? known : { ...known, body: null, words: null, lead: null });
  }
  const unread = ids.filter(id => !cache.has(id));
  if (unread.length === 0) return cache;
  try {
    for (const [id, facts] of await readFactRows(engine, unread, bodyIds)) cache.set(id, facts);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    // fail-open: no frontmatter redirects or body identity this call
  }
  return cache;
}

/** A bare-word target resolves only to the one page of the source whose slug is that word or ends in it. */
async function resolveBareTarget(engine: Pick<BrainEngine, 'slugsEndingIn'>, sourceId: string, word: string, pages: Map<string, SearchResult[]>, opts?: IdentityTierOpts): Promise<string | null> {
  const inPool = [...pages.values()].map(rows => rows[0]).filter(r => (r.source_id ?? 'default') === sourceId && leaf(r.slug) === word.toLowerCase());
  if (inPool.length === 1) return inPool[0].slug;
  const policy = (opts?.beforeDate || (opts?.excludePrivate && !lacksRawSql(engine)))
    ? { sourceId, excludePrivate: opts.excludePrivate, ...(opts?.beforeDate ? { beforeDate: opts.beforeDate, beforeDateInclusive: opts.beforeDateInclusive } : {}) }
    : undefined;
  try {
    const slugs = await engine.slugsEndingIn(sourceId, word, policy);
    return slugs.length === 1 ? slugs[0] : null;
  } catch (err) {
    if (opts?.beforeDate) rethrowCapabilityRefusal(err);
    return null;
  }
}

/** Read a redirect target the arms did not return, under the alias hop's policy; null when it may not be shown. */
async function readTarget(engine: BrainEngine, sourceId: string, slug: string, score: number, opts: IdentityTierOpts): Promise<SearchResult | 'excluded_by_date' | null> {
  if (isExcludedIdentity(slug, opts)) return null;
  if (opts.sourceIds && !opts.sourceIds.includes(sourceId)) return null;
  if (opts.sourceId && opts.sourceId !== sourceId) return null;
  try {
    const page = await engine.getPage(slug, { sourceId, excludePrivate: opts.excludePrivate });
    if (!page || (opts.excludePrivate && isPrivatePageForCaller(page)) || await isPageHiddenByRederive(engine, page)) return null;
    if (!(await pageSatisfiesDateBoundsExact(engine, page, opts))) return 'excluded_by_date';
    const lead = await projectedLead(engine, { slug: page.slug, source_id: page.source_id ?? sourceId, compiled_truth: await pageLeadSource(engine, page) });
    if (!lead.trim()) return null;
    return {
      page_id: page.id, slug: page.slug, title: page.title, type: page.type, source_id: page.source_id ?? sourceId,
      chunk_text: truncateUtf8(lead, INJECTED_LEAD_CHARS), chunk_source: 'compiled_truth', chunk_id: 0, chunk_index: 0,
      score, base_score: score, stale: false,
    };
  } catch (err) {
    if (opts.beforeDate) rethrowCapabilityRefusal(err);
    return null;
  }
}

/**
 * Fold twins, redirect stubs and document families into one row group each
 * (module comment). Order-preserving: surviving rows keep their relative
 * order, and a redirect target takes its stub's slot when the stub ranked
 * higher. Returns a new array; rows that gain `collapsed` or `redirect_to` are copies.
 */
type TwinMeta = PageTwinRow;

const twinTs = (v: Date | string | null | undefined): number => {
  if (!v) return 0;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : 0;
  const n = Date.parse(String(v));
  return Number.isFinite(n) ? n : 0;
};

const isTwinSynced = (m: TwinMeta | undefined): boolean => m != null && (m.last_sync_at != null || m.last_commit != null);

async function readTwinMeta(engine: BrainEngine, ids: number[]): Promise<Map<number, TwinMeta>> {
  const out = new Map<number, TwinMeta>();
  if (ids.length === 0 || typeof engine.readPageTwinMeta !== 'function') return out;
  try {
    const rows = await engine.readPageTwinMeta(ids);
    for (const r of rows) out.set(Number(r.id), { ...r, id: Number(r.id) });
  } catch (err) { // silent-read-ok: stub engines without sources table keep existing rank order
    rethrowCapabilityRefusal(err);
  }
  return out;
}

export async function collapseResults(
  engine: BrainEngine,
  results: SearchResult[],
  opts: IdentityTierOpts & { onDecision?: (d: CollapseDecision) => void; facts?: Map<number, PageFacts>; prefetched?: Promise<Map<number, PageFacts> | null>; skipRedirectReads?: boolean } = {},
): Promise<SearchResult[]> {
  if (results.length === 0) return results;
  const pages = new Map<string, SearchResult[]>();
  const order = new Map<string, number>();
  for (const r of results) {
    const k = pageKey(r);
    if (!pages.has(k)) { pages.set(k, []); order.set(k, order.size); }
    pages.get(k)!.push(r);
  }
  const head = [...pages.keys()].slice(0, FAMILY_HEAD);
  const idOf = (k: string) => pages.get(k)![0].page_id;
  const valid = (id: number) => Number.isSafeInteger(id) && id > 0;
  const slugCount = new Map<string, number>();
  for (const rows of pages.values()) slugCount.set(rows[0].slug, (slugCount.get(rows[0].slug) ?? 0) + 1);
  const compared = [...pages.keys()].filter((k, i) => i < FAMILY_HEAD || slugCount.get(pages.get(k)![0].slug)! > 1);
  const facts = await readPageFacts(engine, [...pages.keys()].map(idOf).filter(valid), compared.map(idOf).filter(valid), opts.facts ?? new Map(), opts.prefetched);
  const decision: CollapseDecision = { twins: 0, redirects: 0, families: 0, redirect_reads: 0 };

  // Redirect stubs and their targets (same source).
  const targets = new Map<string, string>();
  const written_ = new Map<string, string>();
  for (const [k, rows] of pages) {
    const r = rows[0];
    const fm = facts.get(r.page_id)?.target;
    const bodyChars = facts.get(r.page_id)?.bodyChars;
    const stubBody = bodyChars !== null && bodyChars !== undefined && bodyChars <= REDIRECT_BODY_MAX_CHARS;
    const combinedChunks = stubBody
      ? [...new Set(
          [...rows]
            .sort((a, b) => (a.chunk_index ?? 0) - (b.chunk_index ?? 0))
            .map(x => (x.chunk_text ?? '').trim())
            .filter(Boolean),
        )].join('\n\n')
      : '';
    const bodyTarget = stubBody ? extractRedirectTargetFromBody(combinedChunks) : undefined;
    const raw = fm ?? bodyTarget ?? (REDIRECT_TYPE.test(r.type) ? rows.map(x => x.chunk_text ?? '').join(' ').match(/\[\[[^\]]+\]\]|\[[^\]]*\]\([^)]+\)|`[^`\n\r]+`/)?.[0] : undefined);
    const written = raw ? redirectTargetSlug(raw) : null;
    if (!written || written === r.slug) continue;
    const hasCutoff = Boolean(opts.beforeDate || opts.afterDate);
    if (r.exact_lookup === 'slug' && !hasCutoff) {
      written_.set(k, written);
      continue;
    }
    const target = written.includes('/') ? written : await resolveBareTarget(engine, r.source_id ?? 'default', written, pages, opts);
    if (r.exact_lookup === 'slug') {
      if (!target || target === r.slug) continue;
      const targetKey = pageKey({ source_id: r.source_id, slug: target });
      if (!pages.has(targetKey)) {
        if (opts.skipRedirectReads) continue;
        const probe = await readTarget(engine, r.source_id ?? 'default', target, r.score, opts);
        if (probe === 'excluded_by_date' || probe === null) continue;
      }
      written_.set(k, written);
      continue;
    }
    const canWriteStubTarget = !hasCutoff
      || (target && target !== r.slug && (!opts.skipRedirectReads || pages.has(pageKey({ source_id: r.source_id, slug: target }))));
    if (canWriteStubTarget) written_.set(k, written);
    if (target && target !== r.slug) targets.set(k, target);
  }
  const injected = new Map<string, SearchResult>();
  if (!opts.skipRedirectReads) {
    const hasCutoff = Boolean(opts.beforeDate || opts.afterDate);
    for (const [stubKey, target] of targets) {
      const stub = pages.get(stubKey)![0];
      const targetKey = pageKey({ source_id: stub.source_id, slug: target });
      if (pages.has(targetKey) || injected.has(targetKey)) continue;
      const row = await readTarget(engine, stub.source_id ?? 'default', target, stub.score, opts);
      if (row === 'excluded_by_date' || (hasCutoff && row === null)) {
        written_.delete(stubKey);
      } else if (row) {
        injected.set(targetKey, row);
        decision.redirect_reads++;
      }
    }
    for (const [targetKey, row] of injected) { pages.set(targetKey, [row]); order.set(targetKey, Number.MAX_SAFE_INTEGER - order.size); }
  }

  const sameBody = (a: SearchResult, b: SearchResult) => { const h = facts.get(a.page_id)?.body; return !!h && h === facts.get(b.page_id)?.body; };
  const copies = (a: SearchResult, b: SearchResult, min: number) => sameBody(a, b) || overlap(facts.get(a.page_id)?.words, facts.get(b.page_id)?.words) >= min;
  const groups = new Groups(order);
  const redirectStubs = new Set<string>();
  for (const [stubKey, target] of targets) {
    const stub = pages.get(stubKey)![0];
    const targetKey = pageKey({ source_id: stub.source_id, slug: target });
    if (!pages.has(targetKey)) continue;
    redirectStubs.add(stubKey);
    // The target represents the group and takes the stub's slot when the stub ranked higher.
    order.set(targetKey, Math.min(order.get(targetKey)!, order.get(stubKey)! - 0.5));
    groups.join(targetKey, stubKey, 'redirect');
  }

  const duplicateSlugIds = [...pages.keys()]
    .filter(k => !redirectStubs.has(k) && (slugCount.get(pages.get(k)![0].slug) ?? 0) > 1)
    .map(idOf)
    .filter(valid);
  const twinMeta = duplicateSlugIds.length > 0 ? await readTwinMeta(engine, duplicateSlugIds) : new Map<number, TwinMeta>();
  const preferSecondTwin = (a: SearchResult, b: SearchResult): boolean => {
    const ma = twinMeta.get(a.page_id);
    const mb = twinMeta.get(b.page_id);
    const sa = isTwinSynced(ma);
    const sb = isTwinSynced(mb);
    if (sa !== sb) {
      const ta = twinTs(ma?.updated_at);
      const tb = twinTs(mb?.updated_at);
      if (tb > ta) return true;
      if (ta > tb) return false;
      return sb;
    }
    if (sa && sb && Math.abs((a.score ?? 0) - (b.score ?? 0)) <= 1e-6 && !sameBody(a, b) && ma?.updated_at && mb?.updated_at) {
      if (twinTs(mb.updated_at) > twinTs(ma.updated_at)) return true;
      if (twinTs(ma.updated_at) > twinTs(mb.updated_at)) return false;
    }
    return false;
  };

  const bySlug = new Map<string, string>();
  for (const [k, rows] of pages) {
    if (redirectStubs.has(k)) continue;
    const twin = bySlug.get(rows[0].slug);
    if (!twin) { bySlug.set(rows[0].slug, k); continue; }
    const a = pages.get(twin)![0];
    const b = rows[0];
    const ma = twinMeta.get(a.page_id);
    const mb = twinMeta.get(b.page_id);
    const importedPair =
      (!isTwinSynced(ma) && isTwinSynced(mb) && sameImportedFile(ma?.source_uri, mb?.local_path, mb?.source_path)) ||
      (!isTwinSynced(mb) && isTwinSynced(ma) && sameImportedFile(mb?.source_uri, ma?.local_path, ma?.source_path));
    if (!copies(a, b, TWIN_OVERLAP) && !importedPair) continue;
    if (preferSecondTwin(a, b)) {
      order.set(k, Math.min(order.get(k)!, order.get(twin)! - 0.5));
      groups.joinWithWinner(k, twin, 'twin');
      bySlug.set(rows[0].slug, k);
    } else {
      groups.join(twin, k, 'twin');
    }
  }
  const family = head.filter(k => !redirectStubs.has(k));
  for (let i = 0; i < family.length; i++) {
    for (let j = i + 1; j < family.length; j++) {
      const [a, b] = [pages.get(family[i])![0], pages.get(family[j])![0]];
      if (groups.find(family[i]) === groups.find(family[j])) continue;
      if (sameBody(a, b) || (slugFamily(a, b) && copies(a, b, FAMILY_OVERLAP))) groups.join(family[i], family[j], 'family');
    }
  }

  const members = new Map<string, CollapsedRef[]>();
  for (const k of pages.keys()) {
    const root = groups.find(k);
    if (root === k) continue;
    const r = pages.get(k)![0];
    // A page an identity tier re-injected after the first pass is already listed on its representative.
    if (pages.get(root)![0].collapsed?.some(c => c.slug === r.slug && c.source_id === r.source_id)) continue;
    const reason = groups.reasonOf(k)!;
    decision[reason === 'twin' ? 'twins' : reason === 'redirect' ? 'redirects' : 'families']++;
    members.set(root, [...members.get(root) ?? [], { slug: r.slug, ...(r.source_id ? { source_id: r.source_id } : {}), reason }]);
  }
  const unresolved = new Map([...written_].filter(([k]) => !redirectStubs.has(k)));
  const folded = [...pages.keys()].some(k => groups.find(k) !== k);
  if (!folded && unresolved.size === 0) return results;

  const mark = (r: SearchResult, k: string): SearchResult => {
    const collapsed = members.get(k);
    const redirectTo = unresolved.get(k);
    if (!collapsed && !redirectTo) return r;
    return { ...r, ...(collapsed ? { collapsed: [...(r.collapsed ?? []), ...collapsed] } : {}), ...(redirectTo ? { redirect_to: redirectTo } : {}) };
  };
  const out: SearchResult[] = [];
  const moved = new Set<SearchResult>();
  for (const r of results) {
    const k = pageKey(r);
    const root = groups.find(k);
    if (root !== k) {
      // A redirect target or preferred fresher twin takes the higher-ranked slot.
      const lead = pages.get(root)![0];
      const reason = groups.reasonOf(k);
      if ((reason === 'redirect' || reason === 'twin') && !moved.has(lead) && !out.some(o => pageKey(o) === root)) {
        const promoted = reason === 'twin' && r.score > lead.score
          ? { ...lead, score: r.score, ...(lead.fused_score === undefined ? { fused_score: lead.score } : {}) }
          : lead;
        out.push(mark(promoted, root));
        moved.add(lead);
      }
      continue;
    }
    if (!moved.has(r)) out.push(mark(r, k));
  }
  opts.onDecision?.(decision);
  return out;
}
