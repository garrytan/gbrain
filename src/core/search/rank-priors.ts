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
 * `search.rank_priors false` turns them off.
 */
import type { SearchResult } from '../types.ts';
import { keywordTier } from './cjk-keyword-sql.ts';
import { isSlugShapedQuery } from './exact-lookup.ts';
import { matchSourceBoost } from './source-boost.ts';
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
  const skipThinContact = isPersonOnlyTypeFilter(ctx) || isContactOrIdentifierQuery(query);
  const isThinContact = rows.map(r => {
    if (skipThinContact) return false;
    if (ctx?.verifiedNonStubPageIds?.has(r.page_id)) return false;
    if (ctx?.fullQueryAliasKeys?.has(fullQueryAliasKey(r))) return false;
    if (r.exact_lookup === 'slug' || (slugLookup && r.slug.toLowerCase() === queryLower)) return false;
    return isThinContactStubRow(r, ctx?.facts?.get(r.page_id)) && isTopicalQueryForPersonRow(query, r, true);
  });
  const hasThinContactCompetitor = isThinContact.some(Boolean) && isThinContact.some(flag => !flag);
  return rows.map((r, i) => {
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
    if (supersededDemoted && r.superseded && Number.isFinite(r.rerank_score) && Number.isFinite(r.supersede_penalty) && r.supersede_penalty! > 0 && r.supersede_penalty! < 1) {
      prior *= r.supersede_penalty!;
    }
    if (hasSourceDemotionCompetitor && sourceDemotion[i]! < 1) {
      prior *= sourceDemotion[i]!;
    }
    if (written.length && archiveDay(r) !== undefined && written.some(v => v < value(r) && v >= value(r) * ARCHIVE_PRIOR)) prior *= ARCHIVE_PRIOR;
    return prior;
  });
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
  const priors = rankPriors(rows, query, ctx);
  if (priors.every(p => p === 1) && !rows.some(isImageRow)) return rows;
  const stamped = rows.map((r, i) => {
    const image = isImageRow(r) ? { image_page: true as const } : {};
    return priors[i] === 1 && !image.image_page ? r : { ...r, ...image, ...(priors[i] !== 1 ? { rank_prior: priors[i] } : {}) };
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

export const TOP_BUCKET_DIVERSITY_K = 5;
export const TOP_BUCKET_DIVERSITY_MAX_PER_BUCKET = 2;
export const TOP_BUCKET_DIVERSITY_RATIO_FLOOR = 0.70;
export const TOP_BUCKET_DIVERSITY_ABS_DELTA = 0.15;
export const TOP_BUCKET_DIVERSITY_MIN_FLOOR = 0.01;
export const TOP_BUCKET_DIVERSITY_STRICT_RRF_RATIO = 0.30;
export const TOP_BUCKET_DIVERSITY_STRICT_COSINE_MIN = 0.55;

const NUMBERED_SERIES_LEAF_RE = /^([a-z][a-z0-9_-]*?)[-_][0-9]+$/i;
const ARCHIVE_DAY_INDEX_SLUG_RE = /^conversations\/days\/(\d{4}-\d{2}-\d{2})$/i;
const EXEMPT_ENTITY_ROOTS: ReadonlySet<string> = new Set(['people', 'companies', 'meetings', 'projects']);
/**
 * Repetitive history, tracker, and log stems whose flat/nested `<stem>-<digits>` pages
 * can flood Top-5 recall. Generic wiki concepts/notes (e.g. `concepts/fixture-077`) stay uncapped.
 */
const CAPPED_HISTORY_SERIES_STEMS: ReadonlySet<string> = new Set([
  'pr', 'pull', 'pull-request', 'pull_request', 'mr',
  'issue', 'ticket', 'bug', 'commit', 'diff', 'patch',
  'run', 'job', 'build', 'deploy', 'release', 'alert', 'incident', 'inc',
  'log', 'event', 'msg', 'message', 'email', 'mail', 'thread',
  'chat', 'session', 'transcript', 'conv', 'conversation',
]);

export interface TopBucketDiversityOpts {
  /** Top window size to diversify (default 5). */
  k?: number;
  /** Max hits from the same capped bucket inside Top-k (default 2). */
  maxPerBucket?: number;
  /** Relative score floor vs the displaced bucket's waiting rank-3 hit (default 0.70). */
  ratioFloor?: number;
  /** Absolute score delta tolerance on [0, 1] scores (default 0.15). */
  absDelta?: number;
  /** Minimum positive normalized score for the displaced rank-3 score on [0, 1] domains (default 0.01). */
  minFloor?: number;
}

/**
 * Entity-safe bucket key for Top-k diversity (GST-6366, harn-w3-mem: B1).
 * Caps ONLY repetitive homogeneous series:
 *   1. Same-day conversation groups (`conversations/<harness>/<YYYY-MM-DD>/*` and `conversations/days/<YYYY-MM-DD>`),
 *      matching ARCHIVE_HITS_PER_DAY per-day granularity so multi-day conversations stay in separate buckets.
 *   2. Numbered-series stems (`<stem>-<digits>` / `<stem>_<digits>`, e.g. `pr-101`, `issue-55`, `history/pr-12`).
 * Standard entity folders (`people/*`, `companies/*`, `meetings/*`, `projects/*`) return null and are NEVER capped.
 */
export function diversityBucketKey(row: Pick<SearchResult, 'source_id' | 'slug'>): string | null {
  const sourceId = row.source_id ?? 'default';
  const slug = row.slug;
  const convDay = ARCHIVE_SLUG.exec(slug)?.[1] ?? ARCHIVE_DAY_INDEX_SLUG_RE.exec(slug)?.[1];
  if (convDay) return `${sourceId}:conv-day:${convDay}`;

  const lastSlash = slug.lastIndexOf('/');
  const dir = lastSlash >= 0 ? slug.slice(0, lastSlash) : '';
  const topDir = dir ? dir.split('/')[0]!.toLowerCase() : '';
  if (EXEMPT_ENTITY_ROOTS.has(topDir)) return null;
  const leaf = lastSlash >= 0 ? slug.slice(lastSlash + 1) : slug;
  const m = NUMBERED_SERIES_LEAF_RE.exec(leaf);
  if (!m) return null;
  const stem = m[1]!.toLowerCase();
  if (!CAPPED_HISTORY_SERIES_STEMS.has(stem)) return null;
  const prefix = dir ? dir.toLowerCase() + '/' : '';
  return `${sourceId}:series:${prefix}${stem}`;
}

function isProtectedDiversityRow(r: SearchResult): boolean {
  return (
    r.exact_lookup !== undefined ||
    r.alias_hit === true ||
    r.qualified_alias_hit === true ||
    r.relational_pinned === true
  );
}

function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

/**
 * Calibrated post-collapse / post-autocut Top-k bucket diversity cap (GST-6366, B1).
 * Prevents homogeneous numbered-series (e.g. flat `pr-<N>`) or same-day conversation
 * bursts from consuming more than `maxPerBucket` of the Top-`k` slots when score-qualified
 * alternate-bucket hits exist.
 *
 * Guarantees:
 * - Returns the exact input array reference on no-op (single-bucket corpora, entity folders,
 *   or when no alternate candidate clears the calibrated score floor).
 * - Overflow rows move behind Top-k (never deleted) with monotonic non-increasing scores
 *   preserved across pagination (`offset=0..5` + `offset=5..10` === `offset=0..10`).
 * - Never displaces `exact_lookup`, `alias_hit`, `qualified_alias_hit`, `relational_pinned`,
 *   or crosses CJK `keywordTier(r)` boundaries.
 * - Score-domain safe across [0, 1] rerankers, raw-logit rerankers (<0 or >1 via sigmoid),
 *   rubric rerankers (excluded -> `r.score` ratio), and unreranked RRF / FTS scores.
 */
export function applyTopBucketDiversity(
  rows: SearchResult[],
  opts?: TopBucketDiversityOpts,
): SearchResult[] {
  const k = Math.max(1, Math.floor(opts?.k ?? TOP_BUCKET_DIVERSITY_K));
  const maxPerBucket = Math.max(1, Math.floor(opts?.maxPerBucket ?? TOP_BUCKET_DIVERSITY_MAX_PER_BUCKET));
  const ratioFloor = opts?.ratioFloor ?? TOP_BUCKET_DIVERSITY_RATIO_FLOOR;
  const absDelta = opts?.absDelta ?? TOP_BUCKET_DIVERSITY_ABS_DELTA;
  const minFloor = opts?.minFloor ?? TOP_BUCKET_DIVERSITY_MIN_FLOOR;

  if (rows.length <= maxPerBucket || k <= maxPerBucket) return rows;

  const window = Math.min(k, rows.length);
  const locked = new Set<number>();
  const unlockedSlots: number[] = [];
  const bucketCounts = new Map<string, number>();

  for (let i = 0; i < window; i++) {
    const r = rows[i]!;
    if (isProtectedDiversityRow(r)) {
      locked.add(i);
      const b = diversityBucketKey(r);
      if (b !== null) bucketCounts.set(b, (bucketCounts.get(b) ?? 0) + 1);
    } else {
      unlockedSlots.push(i);
    }
  }
  if (unlockedSlots.length === 0) return rows;

  const nonRubricRerankScore = (r: SearchResult): number | undefined => {
    if (r.rerank_score_kind === 'rubric') return undefined;
    const v = r.rank_score ?? r.rerank_score;
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  };
  const hasNonRubricRerank = rows.some((r) => nonRubricRerankScore(r) !== undefined);
  const isRawLogit =
    hasNonRubricRerank &&
    rows.some((r) => {
      const v = nonRubricRerankScore(r);
      return v !== undefined && (v < 0 || v > 1);
    });

  const passesFloor = (displaced: SearchResult, cand: SearchResult): boolean => {
    const dTier = keywordTier(displaced);
    const cTier = keywordTier(cand);
    if (dTier !== undefined || cTier !== undefined) {
      if ((cTier ?? -Infinity) < (dTier ?? -Infinity)) return false;
    }

    if (hasNonRubricRerank) {
      const dRaw = nonRubricRerankScore(displaced);
      const cRaw = nonRubricRerankScore(cand);
      if (dRaw !== undefined && cRaw !== undefined) {
        const dNorm = isRawLogit ? sigmoid(dRaw) : dRaw;
        const cNorm = isRawLogit ? sigmoid(cRaw) : cRaw;
        return dNorm > minFloor && cNorm >= Math.max(dNorm * ratioFloor, dNorm - absDelta);
      }
      if (dRaw !== undefined && cRaw === undefined) return false;
    }

    const dScore = displaced.score;
    const cScore = cand.score;
    if (!Number.isFinite(dScore) || !Number.isFinite(cScore) || dScore <= 0 || cScore <= 0) {
      return false;
    }
    if (dScore <= 1) {
      if (cScore >= Math.max(dScore * ratioFloor, dScore - absDelta)) return true;
    } else if (cScore >= dScore * ratioFloor) {
      return true;
    }
    if (!hasNonRubricRerank) {
      const strictLexical = cand.keyword_hit === true && !cand.keyword_relaxed && !cand.keyword_fill;
      const strongSemantic =
        typeof cand.cosine === 'number' &&
        Number.isFinite(cand.cosine) &&
        cand.cosine >= TOP_BUCKET_DIVERSITY_STRICT_COSINE_MIN;
      if ((strictLexical || strongSemantic) && cScore >= dScore * TOP_BUCKET_DIVERSITY_STRICT_RRF_RATIO) {
        return true;
      }
    }
    return false;
  };

  const chosen: SearchResult[] = [];
  const overflow: SearchResult[] = [];
  const deferredLow: SearchResult[] = [];
  const unvisitedTail: SearchResult[] = [];
  let promoted = 0;

  for (let i = 0; i < rows.length; i++) {
    if (i < window && locked.has(i)) continue;
    const r = rows[i]!;
    if (chosen.length >= unlockedSlots.length) {
      unvisitedTail.push(r);
      continue;
    }
    const b = diversityBucketKey(r);
    const count = b !== null ? (bucketCounts.get(b) ?? 0) : 0;
    if (b !== null && count >= maxPerBucket) {
      overflow.push(r);
      continue;
    }
    if (overflow.length === 0) {
      chosen.push(r);
      if (b !== null) bucketCounts.set(b, count + 1);
      continue;
    }
    if (passesFloor(overflow[0]!, r)) {
      chosen.push(r);
      if (b !== null) bucketCounts.set(b, count + 1);
      promoted++;
    } else {
      deferredLow.push(r);
    }
  }

  if (promoted === 0) return rows;

  // Compute monotonic clamping bounds for overflow rows pushed behind promoted rows.
  const promotedLast = chosen[chosen.length - 1]!;
  const afterOverflow = [...deferredLow, ...unvisitedTail];
  const nextTail = afterOverflow[0];

  const hiScore = promotedLast.score;
  const loScore = nextTail && Number.isFinite(nextTail.score) && nextTail.score <= hiScore ? nextTail.score : undefined;
  const hiRank = nonRubricRerankScore(promotedLast);
  const nextTailRank = nextTail ? nonRubricRerankScore(nextTail) : undefined;
  const loRank = hiRank !== undefined && nextTailRank !== undefined && nextTailRank <= hiRank ? nextTailRank : undefined;

  const clampedOverflow = overflow.map((o, idx): SearchResult => {
    let copy: SearchResult | null = null;
    if (Number.isFinite(hiScore) && Number.isFinite(o.score) && o.score > hiScore) {
      const m = overflow.length;
      const clamped = loScore !== undefined
        ? hiScore - (hiScore - loScore) * ((idx + 1) / (m + 1))
        : hiScore >= 0
          ? hiScore * (1 - 1e-6 * (idx + 1))
          : hiScore - 1e-6 * (idx + 1);
      copy = { ...o, base_score: o.base_score ?? o.score, score: clamped };
    }
    const oRank = nonRubricRerankScore(o);
    if (hiRank !== undefined && oRank !== undefined && oRank > hiRank) {
      const m = overflow.length;
      const clampedRank = loRank !== undefined
        ? hiRank - (hiRank - loRank) * ((idx + 1) / (m + 1))
        : hiRank >= 0
          ? hiRank * (1 - 1e-6 * (idx + 1))
          : hiRank - 1e-6 * (idx + 1);
      copy = { ...(copy ?? o), rank_score: clampedRank };
    }
    return copy ?? o;
  });

  // Backfill any unfilled Top-k unlocked slots from clamped overflow, then afterOverflow.
  let ovCursor = 0;
  let tailCursor = 0;
  while (chosen.length < unlockedSlots.length && ovCursor < clampedOverflow.length) {
    chosen.push(clampedOverflow[ovCursor++]!);
  }
  while (chosen.length < unlockedSlots.length && tailCursor < afterOverflow.length) {
    chosen.push(afterOverflow[tailCursor++]!);
  }

  const out: SearchResult[] = new Array(window);
  for (const idx of locked) out[idx] = rows[idx]!;
  for (let u = 0; u < unlockedSlots.length; u++) {
    out[unlockedSlots[u]!] = chosen[u]!;
  }
  for (let i = ovCursor; i < clampedOverflow.length; i++) out.push(clampedOverflow[i]!);
  for (let i = tailCursor; i < afterOverflow.length; i++) out.push(afterOverflow[i]!);
  return out;
}

