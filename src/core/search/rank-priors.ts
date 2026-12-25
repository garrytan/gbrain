/**
 * Rank priors (#7155, #7162, #6058, #7153): small, query-gated multipliers on
 * a row's ordering score, applied after the reranker so they shape the order
 * the caller reads. In a reranked list the ordering score is the rerank score
 * (stamped `rank_score` = rerank_score x prior) and only the rerank-scored
 * rows reorder among themselves; otherwise `score` itself is multiplied and
 * the list re-sorted. Every prior needs a competitor of the preferred kind
 * in the same list, so a list with nothing to prefer is unchanged.
 *   - organization over person: a query that describes a company or
 *     product, names no person in the list and doesn't ask for one moves
 *     person pages below company pages that score close to them; a request for a quote or statement prefers the
 *     document that holds it over the speaker's profile.
 *   - image pages: a text row of an image page (a short caption or OCR
 *     text) matching at most half of the query's words is a weak match (row
 *     stamped `image_page`).
 *   - temporal: a "when did ..." question prefers rows with a document or
 *     event date over undated ones.
 *   - redirect stubs that could not be replaced by their target (`redirect_to`).
 *   - conversation archive (GST-2768): an archive row (the archive's day layout
 *     `conversations/<harness>/<YYYY-MM-DD>/...` and `conversations/days/<day>`,
 *     or a row of the archive source) ranks below a non-archive row that scores
 *     close below it, and one list keeps at most ARCHIVE_HITS_PER_DAY archive
 *     rows per day; a query that asks for a conversation or a date is unchanged.
 *   - superseded pages (#10952): in a reranked list with at least one current
 *     rerank-scored row, a row stamped `superseded` carries its stamped
 *     `supersede_penalty` onto its rerank score so current pages are preferred
 *     over stale material; unreranked lists already carry the penalty in `score`.
 *   - source_boosts demotions (#11049): in a reranked list with a less-demoted
 *     rerank-scored competitor, `<1.0` `search.source_boosts` factors re-apply
 *     to `rerank_score` so configured demotions (including default `archive/: 0.5`)
 *     survive reranking; `>1.0` boosts stay SQL-only and unreranked lists already
 *     carry the factor in `score`.
 *   - status priors (`search.status_priors`, empty/off by default): demotes rows
 *     whose normalized `frontmatter.status` matches a configured `<1.0` factor
 *     when an unpenalized competitor exists; lifts on exact slug lookups,
 *     history/prior-version queries, or queries naming that status; combines
 *     with `supersede_penalty` via `Math.min`. Applies under `detail: 'high'`;
 *     `search.mcp_keyword_only` bypasses hybrid rank priors.
 * `search.rank_priors false` turns them off.
 */
import type { SearchResult } from '../types.ts';
import { isSlugShapedQuery } from './exact-lookup.ts';
import { matchSourceBoost } from './source-boost.ts';
import { matchStatusPrior, queryMentionsStatus } from './status-priors.ts';
import { isChangeHistoryQuery, isExplicitPriorVersionQuery } from './supersession-chain.ts';
import {
  type StubPageFact,
  isContactOrIdentifierQuery,
  isMergedRedirectStubRow,
  isPersonOnlyTypeFilter,
  isThinContactStubRow,
  isTopicalQueryForPersonRow,
} from './stub-hygiene.ts';

export const PERSON_PRIOR = 0.85;
export const OCR_PRIOR = 0.6;
export const UNDATED_PRIOR = 0.85;
export const REDIRECT_STUB_PRIOR = 0.2;
export const THIN_CONTACT_STUB_PRIOR = 0.2;
export const ARCHIVE_PRIOR = 0.8;
export const ARCHIVE_HITS_PER_DAY = 2;

export interface RankPriorsContext {
  /** Per-page collapse facts (bodyChars, lead, target) when available from the search pipeline. */
  facts?: ReadonlyMap<number, StubPageFact>;
  /** Page ids already verified as substantive (e.g. via timeline/chunks during alias hop) so short leads are not re-demoted. */
  verifiedNonStubPageIds?: ReadonlySet<number>;
  /** `${source_id}:${slug}` keys matched by an exact full-query declared alias (exempt from thin-contact demotion). */
  fullQueryAliasKeys?: ReadonlySet<string>;
  /** Caller type filter (`--type`) — suppresses thin-contact demotion when explicitly `person`. */
  type?: string;
  /** Caller types filter (`--types`) — suppresses thin-contact demotion when explicitly `['person']`. */
  types?: readonly string[];
  /** Resolved `search.source_boosts` map; `<1.0` demotions re-apply post-rerank (#11049). Omitted when `detail === 'high'`. */
  sourceBoosts?: Readonly<Record<string, number>>;
  /** Opt-in per-status demotion priors (`search.status_priors`); empty/absent = no-op. */
  statusPriors?: Readonly<Record<string, number>>;
}

const fullQueryAliasKey = (r: Pick<SearchResult, 'source_id' | 'slug'>): string => `${r.source_id ?? 'default'}:${r.slug}`;

const PERSON_TYPES = new Set(['person']);
const ORG_TYPES = new Set(['company', 'organization', 'org', 'startup', 'product']);
const DOCUMENT_TYPES = new Set(['media', 'meeting', 'conversation', 'transcript', 'source', 'writing', 'note', 'email', 'slack', 'podcast', 'video', 'talk']);
const ASKS_FOR_PERSON = /\b(who|whom|whose|person|people|founder|founders|co-?founder|ceo|cto|cfo|coo|partner|investor|engineer|bio|biography|background|contact|email|phone)\b/i;
const ASKS_FOR_ORG = /\b(company|companies|startup|startups|business|businesses|firm|product|products|platform|api|apis|app|apps|tool|tools|service|services|software|saas|marketplace|provider|vendor|brand|maker|manufacturer|organization|organisation|org|nonprofit|lab|agency|studio|builds|makes|sells|offers)\b/i;
const ASKS_FOR_QUOTE = /\b(quote|quoted|quotes|said|says|saying|statement|remark|remarks|told)\b/i;
const TEMPORAL = /^\s*when\b|\bwhat (?:date|day|month|year)\b|\bsince when\b|\bhow long ago\b/i;
const DATED_SOURCES = new Set(['date', 'published', 'filename', 'event_date']);
const ARCHIVE_SOURCES = new Set(['conversations', 'conversations-owner']);
const ARCHIVE_SLUG = /^conversations\/[a-z][a-z0-9-]*\/(\d{4}-\d{2}-\d{2})(?:\/|$)/;
const ASKS_FOR_CONVERSATION = /\b(conversations?|chats?|chatted|talk(?:ed|ing)?|discuss(?:ed|ing|ion|ions)?|said|told|mentioned)\b/i;
const NAMES_DATE = /\b\d{4}-\d{2}-\d{2}\b|\b(?:yesterday|today|tonight|last (?:week|night|month|year)|this (?:morning|week|month)|(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|april|june|july|august|september|october|november|december)\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? \d{1,2}\b/i;
const IMAGE_SLUG = /\.(?:jpe?g|png|gif|webp|heic|heif|tiff?)$/i;
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'for', 'to', 'in', 'on', 'at', 'by', 'with', 'from', 'is', 'are', 'was', 'were', 'did', 'does', 'do', 'what', 'when', 'where', 'which', 'how', 'who', 'about', 'that', 'this']);

const words = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

function isImageRow(r: SearchResult): boolean {
  return r.type === 'image' || IMAGE_SLUG.test(r.slug);
}

/** The archive day of an archive row (null: an archive-source row outside the day layout), undefined for any other row. */
function archiveDay(r: SearchResult): string | null | undefined {
  const day = ARCHIVE_SLUG.exec(r.slug)?.[1];
  if (day) return day;
  return ARCHIVE_SOURCES.has(r.source_id ?? '') ? null : undefined;
}

/** A query about a conversation or a date reads archive rows as first-class evidence. */
function archiveGated(query: string): boolean {
  return !TEMPORAL.test(query) && !ASKS_FOR_CONVERSATION.test(query) && !NAMES_DATE.test(query);
}

function isDated(r: SearchResult): boolean {
  return !!r.effective_date && DATED_SOURCES.has(r.effective_date_source ?? '');
}

/** True when a query word is a name word of some person page in the list. */
function namesListedPerson(queryWords: Set<string>, rows: SearchResult[]): boolean {
  for (const r of rows) {
    if (!PERSON_TYPES.has(r.type)) continue;
    const name = [...words(r.title ?? ''), ...words(r.slug.split('/').pop() ?? '')];
    if (name.some(w => w.length >= 3 && !STOP.has(w) && w !== 'example' && queryWords.has(w))) return true;
  }
  return false;
}

/** Share of the query's content words found in the text. */
function coverage(queryWords: string[], text: string): number {
  if (queryWords.length === 0) return 1;
  const have = new Set(words(text));
  return queryWords.filter(w => have.has(w)).length / queryWords.length;
}

/** The prior for each row (1 = none), computed against the whole list. */
export function rankPriors(rows: SearchResult[], query: string, ctx?: RankPriorsContext): number[] {
  return computeRankPriors(rows, query, ctx).priors;
}

function computeRankPriors(rows: SearchResult[], query: string, ctx?: RankPriorsContext): { priors: number[]; statusApplied: number[] } {
  const qList = words(query);
  const qWords = new Set(qList);
  const content = qList.filter(w => !STOP.has(w));
  const types = new Set(rows.map(r => r.type));
  const has = (set: Set<string>) => [...types].some(t => set.has(t));
  const personDemoted = has(PERSON_TYPES) && !namesListedPerson(qWords, rows) && (
    (has(ORG_TYPES) && ASKS_FOR_ORG.test(query) && !ASKS_FOR_PERSON.test(query)) || (ASKS_FOR_QUOTE.test(query) && has(DOCUMENT_TYPES)));
  const temporal = TEMPORAL.test(query) && rows.some(isDated) && rows.some(r => !isDated(r));
  const reranked = rows.some(r => Number.isFinite(r.rerank_score));
  const value = (r: SearchResult) => (reranked ? r.rerank_score ?? -Infinity : r.score);
  const written = archiveGated(query) ? rows.filter(r => archiveDay(r) === undefined).map(value) : [];
  const supersededDemoted = reranked && rows.some(r => !r.superseded && Number.isFinite(r.rerank_score));
  const slugLookup = isSlugShapedQuery(query);
  const queryLower = query.trim().toLowerCase();
  const sourceDemotion = rows.map(r => {
    if (!reranked || !ctx?.sourceBoosts || !Number.isFinite(r.rerank_score)) return 1;
    if (r.exact_lookup === 'slug' || (slugLookup && r.slug.toLowerCase() === queryLower)) return 1;
    const f = matchSourceBoost(r.slug, ctx.sourceBoosts);
    return f >= 0 && f < 1 ? f : 1;
  });
  let maxSourceDemotion = -Infinity;
  let minSourceDemotion = Infinity;
  for (let i = 0; i < rows.length; i++) {
    if (!Number.isFinite(rows[i].rerank_score)) continue;
    const d = sourceDemotion[i]!;
    if (d > maxSourceDemotion) maxSourceDemotion = d;
    if (d < minSourceDemotion) minSourceDemotion = d;
  }
  const hasSourceDemotionCompetitor = reranked && maxSourceDemotion > minSourceDemotion;
  const liftStatusPriors = !ctx?.statusPriors || Object.keys(ctx.statusPriors).length === 0 || isChangeHistoryQuery(query) || isExplicitPriorVersionQuery(query);
  const statusDemotion = rows.map(r => {
    if (liftStatusPriors) return 1;
    if (reranked && !Number.isFinite(r.rerank_score)) return 1;
    if (r.exact_lookup === 'slug' || (slugLookup && r.slug.toLowerCase() === queryLower)) return 1;
    const f = matchStatusPrior(r.status, ctx.statusPriors);
    if (f < 1 && r.status && queryMentionsStatus(query, r.status)) return 1;
    return f;
  });
  const hasStatusCompetitor = !liftStatusPriors
    && rows.some((r, idx) => (!reranked || Number.isFinite(r.rerank_score)) && statusDemotion[idx] === 1)
    && rows.some((r, idx) => (!reranked || Number.isFinite(r.rerank_score)) && statusDemotion[idx]! < 1);
  const skipThinContact = isPersonOnlyTypeFilter(ctx) || isContactOrIdentifierQuery(query);
  const isThinContact = rows.map(r => {
    if (skipThinContact) return false;
    if (ctx?.verifiedNonStubPageIds?.has(r.page_id)) return false;
    if (ctx?.fullQueryAliasKeys?.has(fullQueryAliasKey(r))) return false;
    if (r.exact_lookup === 'slug' || (slugLookup && r.slug.toLowerCase() === queryLower)) return false;
    return isThinContactStubRow(r, ctx?.facts?.get(r.page_id)) && isTopicalQueryForPersonRow(query, r, true);
  });
  const hasThinContactCompetitor = isThinContact.some(Boolean) && isThinContact.some(flag => !flag);
  const statusApplied = rows.map((_, i) => (hasStatusCompetitor && statusDemotion[i]! < 1 ? statusDemotion[i]! : 1));
  const priors = rows.map((r, i) => {
    let prior = 1;
    if (personDemoted && PERSON_TYPES.has(r.type)) prior *= PERSON_PRIOR;
    if (isImageRow(r) && coverage(content, r.chunk_text ?? '') <= 0.5) prior *= OCR_PRIOR;
    if (temporal && !isDated(r)) prior *= UNDATED_PRIOR;
    const isExactSlugHit = r.exact_lookup === 'slug' || (slugLookup && r.slug.toLowerCase() === queryLower);
    if (!isExactSlugHit && isMergedRedirectStubRow(r, ctx?.facts?.get(r.page_id))) {
      prior *= REDIRECT_STUB_PRIOR;
    } else if (hasThinContactCompetitor && isThinContact[i]) {
      prior *= THIN_CONTACT_STUB_PRIOR;
    }
    const hasSupersedePenalty = Boolean(r.superseded && Number.isFinite(r.supersede_penalty) && r.supersede_penalty! > 0 && r.supersede_penalty! < 1);
    const stFactor = statusApplied[i]!;
    if (reranked) {
      const supFactor = supersededDemoted && hasSupersedePenalty && Number.isFinite(r.rerank_score) ? r.supersede_penalty! : 1;
      const staleFactor = Math.min(supFactor, stFactor);
      if (staleFactor < 1) prior *= staleFactor;
    } else if (stFactor < 1) {
      const appliedSup = hasSupersedePenalty ? r.supersede_penalty! : 1;
      if (stFactor < appliedSup) prior *= stFactor / appliedSup;
    }
    if (hasSourceDemotionCompetitor && sourceDemotion[i]! < 1) {
      prior *= sourceDemotion[i]!;
    }
    if (written.length && archiveDay(r) !== undefined && written.some(v => v < value(r) && v >= value(r) * ARCHIVE_PRIOR)) prior *= ARCHIVE_PRIOR;
    return prior;
  });
  return { priors, statusApplied };
}

/** At most ARCHIVE_HITS_PER_DAY archive rows per day, in list order; pinned rows always stay. */
function capArchiveDays(rows: SearchResult[]): SearchResult[] {
  const perDay = new Map<string, number>();
  const kept = rows.filter(r => {
    const day = archiveDay(r);
    if (!day || r.relational_pinned) return true;
    const n = (perDay.get(day) ?? 0) + 1;
    perDay.set(day, n);
    return n <= ARCHIVE_HITS_PER_DAY;
  });
  return kept.length === rows.length ? rows : kept;
}

/** Apply the priors (module comment). Returns a new array; changed rows are copies. */
export function applyRankPriors(input: SearchResult[], query: string, ctx?: RankPriorsContext): SearchResult[] {
  const rows = archiveGated(query) ? capArchiveDays(input) : input;
  if (rows.length === 0) return rows;
  const { priors, statusApplied } = computeRankPriors(rows, query, ctx);
  if (priors.every(p => p === 1) && statusApplied.every(s => s === 1) && !rows.some(isImageRow)) return rows;
  const stamped = rows.map((r, i) => {
    const image = isImageRow(r) ? { image_page: true as const } : {};
    const st = statusApplied[i]! < 1 ? { status_prior: statusApplied[i]! } : {};
    return priors[i] === 1 && !image.image_page && statusApplied[i] === 1 ? r : { ...r, ...image, ...st, ...(priors[i] !== 1 ? { rank_prior: priors[i] } : {}) };
  });
  if (priors.every(p => p === 1)) return stamped;
  const reranked = stamped.some(r => Number.isFinite(r.rerank_score));
  for (let i = 0; i < stamped.length; i++) {
    if (priors[i] === 1) continue;
    if (!reranked) stamped[i] = { ...stamped[i], score: stamped[i].score * priors[i] };
    else if (Number.isFinite(stamped[i].rerank_score)) {
      const base = stamped[i].rerank_score!;
      const scaled = base >= 0 ? base * priors[i] : (priors[i] === 0 ? -Number.MAX_VALUE : base / priors[i]);
      stamped[i] = { ...stamped[i], rank_score: scaled };
    }
  }
  const value = (r: SearchResult) => (reranked ? r.rank_score ?? r.rerank_score! : r.score);
  // Pinned rows and (in a reranked list) rows without a rerank score keep their slots.
  const slots = stamped.map((r, i) => i).filter(i => !stamped[i].relational_pinned && (!reranked || Number.isFinite(stamped[i].rerank_score)));
  // Unchanged rows keep their relative order (feedback and any later adjustment included); a demoted row never
  // climbs above an unchanged row that ranked ahead of it, while multiple demoted rows still order by score.
  const seq = slots.filter(i => priors[i] === 1).map(i => ({ row: stamped[i], orig: i, penalized: false }));
  for (const i of slots.filter(i => priors[i] !== 1)) {
    const v = value(stamped[i]);
    let minPos = 0;
    for (let j = seq.length - 1; j >= 0; j--) {
      if (!seq[j].penalized && seq[j].orig < i) { minPos = j + 1; break; }
    }
    let at = seq.length;
    for (let j = minPos; j < seq.length; j++) {
      if (value(seq[j].row) < v) { at = j; break; }
    }
    seq.splice(at, 0, { row: stamped[i], orig: i, penalized: true });
  }
  slots.forEach((slot, n) => { stamped[slot] = seq[n].row; });
  return stamped;
}

/**
 * Post-identity-tier stub hygiene (GST-5496): runs after the second collapse
 * pass (which follows alias hops and exact-lookup injection). Demotes any
 * unresolved merged redirect stub or thin contact-only person stub (on a
 * non-contact topical query) that an identity tier injected or re-promoted
 * ahead of substantive rows — including rows without a rerank_score in a
 * reranked list. Exact-slug lookups and person-only type filters are untouched.
 */
/** True when a row qualifies for post-collapse stub demotion under `query` and `ctx`. */
export function postCollapseStubPriorForRow(
  r: SearchResult,
  query: string,
  ctx?: RankPriorsContext,
  precomputed?: { slugLookup: boolean; queryLower: string; skipThinContact: boolean },
): number {
  if (r.relational_pinned) return 1;
  const slugLookup = precomputed ? precomputed.slugLookup : isSlugShapedQuery(query);
  const queryLower = precomputed ? precomputed.queryLower : query.trim().toLowerCase();
  if (r.exact_lookup === 'slug' || (slugLookup && r.slug.toLowerCase() === queryLower)) return 1;
  const fact = ctx?.facts?.get(r.page_id);
  if (isMergedRedirectStubRow(r, fact)) return REDIRECT_STUB_PRIOR;
  const skipThinContact = precomputed ? precomputed.skipThinContact : (isPersonOnlyTypeFilter(ctx) || isContactOrIdentifierQuery(query));
  if (
    !skipThinContact
    && !ctx?.verifiedNonStubPageIds?.has(r.page_id)
    && !ctx?.fullQueryAliasKeys?.has(fullQueryAliasKey(r))
    && isThinContactStubRow(r, fact)
    && isTopicalQueryForPersonRow(query, r, true)
  ) {
    return THIN_CONTACT_STUB_PRIOR;
  }
  return 1;
}

export function applyPostCollapseStubPriors(
  input: SearchResult[],
  query: string,
  ctx?: RankPriorsContext,
): SearchResult[] {
  if (input.length <= 1) return input;
  const precomputed = {
    slugLookup: isSlugShapedQuery(query),
    queryLower: query.trim().toLowerCase(),
    skipThinContact: isPersonOnlyTypeFilter(ctx) || isContactOrIdentifierQuery(query),
  };

  const stubPrior = input.map(r => postCollapseStubPriorForRow(r, query, ctx, precomputed));

  if (stubPrior.every(p => p === 1) || !stubPrior.some(p => p === 1)) return input;

  const reranked = input.some(r => Number.isFinite(r.rerank_score));
  const needsWork = stubPrior.some((p, i) => {
    if (p === 1) return false;
    const r = input[i];
    if (r.rank_prior == null || r.rank_prior > p) return true;
    if (r.alias_hit || r.qualified_alias_hit || r.exact_lookup === 'title') {
      return stubPrior.slice(i + 1).some(later => later === 1);
    }
    return false;
  });
  if (!needsWork) return input;

  const out = [...input];
  const substantiveScores = out
    .map((r, i) => (stubPrior[i] === 1 && !r.relational_pinned ? (reranked ? (r.rank_score ?? r.rerank_score) : r.score) : undefined))
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const topSubstantive = substantiveScores.length > 0 ? Math.max(...substantiveScores) : 0;

  for (let i = 0; i < out.length; i++) {
    const p = stubPrior[i];
    if (p === 1) continue;
    const r = out[i];
    const effectivePrior = r.rank_prior != null ? Math.min(r.rank_prior, p) : p;
    if (reranked) {
      const base = Number.isFinite(r.rerank_score) ? r.rerank_score! : topSubstantive;
      const nextRankScore = base > 0 ? base * effectivePrior : base === 0 ? -1e-6 : base / effectivePrior;
      const finalRankScore = r.rank_score != null && Number.isFinite(r.rank_score) ? Math.min(r.rank_score, nextRankScore) : nextRankScore;
      out[i] = { ...r, rank_prior: effectivePrior, rank_score: finalRankScore };
    } else {
      const baseScore = Number.isFinite(r.score) ? r.score : topSubstantive;
      const alreadyApplied = r.rank_prior != null && r.rank_prior <= p && !(r.alias_hit || r.qualified_alias_hit || r.exact_lookup === 'title');
      const nextScore = alreadyApplied ? baseScore : baseScore * effectivePrior;
      out[i] = { ...r, rank_prior: effectivePrior, score: nextScore };
    }
  }

  const slots = out.map((_, i) => i).filter(i => !out[i].relational_pinned);
  const seq = slots.filter(i => stubPrior[i] === 1).map(i => ({ row: out[i], orig: i, penalized: false }));
  const firstRerankedInSeq = reranked
    ? seq.findIndex(item => Number.isFinite(item.row.rank_score) || Number.isFinite(item.row.rerank_score))
    : -1;
  const seqOrderVal = (item: { row: SearchResult; orig: number; penalized: boolean }, pos: number): number => {
    if (!reranked) return item.row.score;
    const score = item.row.rank_score ?? item.row.rerank_score;
    if (Number.isFinite(score)) return score!;
    // Leading unscored non-penalized rows (alias-hopped / exact-lookup / collapse readTarget injections)
    // sit ahead of the reranked head and must never compare as -Infinity against a demoted stub.
    if (!item.penalized && (firstRerankedInSeq === -1 || pos < firstRerankedInSeq || item.row.alias_hit || item.row.qualified_alias_hit || item.row.exact_lookup)) {
      return Infinity;
    }
    return -Infinity;
  };
  for (const i of slots.filter(i => stubPrior[i] !== 1)) {
    const v = reranked ? (out[i].rank_score ?? out[i].rerank_score ?? -Infinity) : out[i].score;
    let minPos = 0;
    for (let j = seq.length - 1; j >= 0; j--) {
      if (!seq[j].penalized && seq[j].orig < i) { minPos = j + 1; break; }
    }
    let at = seq.length;
    for (let j = minPos; j < seq.length; j++) {
      if (seqOrderVal(seq[j], j) < v) { at = j; break; }
    }
    seq.splice(at, 0, { row: out[i], orig: i, penalized: true });
  }
  slots.forEach((slot, n) => { out[slot] = seq[n].row; });
  return out;
}
