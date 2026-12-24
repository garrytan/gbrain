/**
 * Facts arm for `search` and `query` (`search.query_facts_arm`, default on; gates in
 * docs/eval/decisions/query-facts-arm/). A correction or preference saved with
 * `remember` lives in the facts table, which page search never ranks, so stale
 * page text answers instead, or nothing does. Unless the key is off, `query` adds
 * the active facts that match the question as rows of their own, inside the
 * caller's row count and token budget, and stamps a page row `superseded_claim`
 * when a newer active fact covers the same entity and typed claim slot as a fact
 * taken from that page. Both ops then add one closest-facts row
 * (`closestFactsRow`): up to MAX_CLOSEST_FACTS more facts, whether or not they
 * match, labelled as such.
 *
 * Matching: query terms against the fact text and entity (at least half of
 * the content terms), cosine against the query embedding hybrid search
 * already computed (no extra model call; skipped when there is none), and the
 * facts of the one entity page the query names (in that page's source); the
 * candidate pool is fact-relevance.ts's. Matches are ordered newest
 * valid_from first. Read policy is recall's: source scope, active rows only,
 * audit rows excluded, and world-visible facts with non-private provenance
 * for remote callers.
 */
import type { BrainEngine } from '../engine.ts';
import type { PageReadScope, SearchResult } from '../types.ts';
import { resolveExcludePrivatePages, worldOnlyFacts } from './private-visibility.ts';
import { admitted, collectFactCandidates, FACTS_ARM_COSINE_MIN, factRecency, laterRetractions, queryTerms, scoreFactCandidates, type FactCandidate as PoolCandidate, type FactPoolScope } from './fact-relevance.ts';
import { readSlotHistory, slotWindows } from './slot-history.ts';
import { pageReadFilter } from './read-policy-sql.ts';
import { truncateUtf8 } from '../text-safe.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { enforceTokenBudget, resultTokens } from './token-budget.ts';
import { configFlagOn, factDateHeader, factObservationDates } from './evidence-date.ts';
import { collapseFactReads } from '../facts/capture-dedup.ts';
import type { TrustTier } from '../trust/tier.ts';
import { conversationSignal } from './evidence-delivery.ts';
import { factsFromQuotedPages, isQuotedFactSource } from './transcript-quote.ts';
import { applySlotEnds } from './slot-ends.ts';
import type { RerankRiders } from './rerank-riders.ts';
import { addDays, findTimeMentions, type DayRange } from '../temporal-grammar.ts';
import { withDecideContested, type ContestedLookup } from '../facts/contested-claims.ts';
import type { Contested } from '../eligibility/labels.ts';
import { filterExcludedRows, matchesNegativeFilter, type ParsedQueryOperators } from './query-operators.ts';

export { queryTerms } from './fact-relevance.ts';

export const QUERY_FACTS_ARM_KEY = 'search.query_facts_arm';
/** Fact rows added per query at most. */
export const MAX_FACT_ROWS = 3;
/** Facts the closest-facts row names at most. */
export const MAX_CLOSEST_FACTS = 3;
/** The nearest facts by embedding the closest-facts row chooses from; the match rule reads only the first MATCH_COSINE_DEPTH. */
const CLOSEST_POOL = 20;
const MATCH_COSINE_DEPTH = 10;
/** The closest-facts row may take the last page row's place from this row count on; below it every page row stays. */
export const CLOSEST_ROW_MIN_LIMIT = 3;
const CLOSEST_FACT_MAX_CHARS = 600;
const CLOSEST_NOTE = 'Closest saved facts, may not apply. These are the facts saved with remember whose meaning is nearest to the question. '
  + 'Use one only if it fits the task; `recall` with its words as `grep` returns it in full.';
/** Cosine similarity a fact needs against the query embedding to count as a match on its own. */
export const FACT_COSINE_MIN = FACTS_ARM_COSINE_MIN;
/** Share of the query's content terms a fact's text and entity must hold to match by keyword. */
const TERM_SHARE_MIN = 0.5;

/** Temporal fact reserve (docs/eval/decisions/temporal-fact-reserve/): off by default. */
export const TEMPORAL_FACT_RESERVE_KEY = 'search.temporal_fact_reserve';
/** Share of the caller's token budget reserved facts may take. */
export const TEMPORAL_RESERVE_SHARE = 0.15;
export const MAX_RESERVE_ROWS = 20;
/** Share of the caller's row count reserved facts may take (at least one row). */
export const TEMPORAL_RESERVE_ROW_SHARE = 0.3;

/** GBRA-205 facts block (`search.query_facts_block`, default on): every query with a caller token budget, ahead of the pages. */
export const QUERY_FACTS_BLOCK_KEY = 'search.query_facts_block';
/** Share of the caller's token budget the facts block may take (about 1,800 of 8,100, as the measured combined lane). */
export const QUERY_FACTS_BLOCK_SHARE = 0.22;
export const MAX_FACTS_BLOCK_ROWS = 40;

/** GBRA-205 (`search.fact_source_pages`, default off): the conversations matched facts came from join the hits. */
export const FACT_SOURCE_PAGES_KEY = 'search.fact_source_pages';
export const MAX_FACT_SOURCE_PAGES = 2;
/** Source pages go in after this many organic rows. */
export const FACT_SOURCE_PAGE_RANK = 3;

const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december';
const TEMPORAL_CUE = new RegExp(`\\b(when|before|after|since|until|till|during|ago|earlier|later|earliest|latest|first|last|previous|next|dates?|day|week|month|year|order|sequence|${MONTHS})\\b`
  + `|\\bhow (long|many (days|weeks|months|years))\\b|\\bwhat time\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b`, 'i');

/** Whether `query` carries a deterministic temporal cue (the preregistered word, phrase, ISO date and month-name list). */
export function hasTemporalCue(query: string): boolean {
  return TEMPORAL_CUE.test(query);
}

const HISTORY_CUE = /\b(before|earlier|earliest|previous(ly)?|prior|former(ly)?|used to|originally|first|history|historically|timeline|ever|over time|over the years|chronolog\w*|sequence|ago|back then|at the time|no longer|any ?more|in the past|stints?|changed|changes|changing|evolv\w*|progression|trajectory)\b/i;
const CHRONO_START_NONVERB = String.raw`(?:oldest|earliest|first|initial|beginning)`;
const CHRONO_START_ANCHOR = String.raw`(?:oldest|earliest|first|initial|start|beginning)`;
const CHRONO_END_ANCHOR = String.raw`(?:newest|latest|most\s+recent(?:ly)?|current(?:\s+one)?|(?:the\s+)?present|today|now)`;
const CHRONO_RANGE_CONNECTOR = String.raw`(?:to|through|until|till|up\s+to|and\s+ending\s+(?:with|at))`;
const CHRONO_FIRST_START_VETO = String.raw`(?!(?:-|–|—|\s+(?:quarter|half|name|time|place|step|class|day|week|month|year|round|draft|version|edition|floor|line|page|item|part|row|column|entry|option|choice|hire|responder)\b))`;
const CHRONO_ORDER_FIRST_BOUNDARY = String.raw`(?!(?:-|–|—))(?=\s*(?:[,.;:?!\)\]]|$|\b(?:to|through|until|till|and|or|then|for|in|of|at|from|with|by|please|list|show|give|name|tell|where|who|what|which)\b))`;
const CHRONO_POSSESSIVE = String.raw`(?:(?:the|her|his|their|its|our|my)\s+)?`;
const CHRONO_RANGE_ENDPOINT_SRC = String.raw`\b(?:(?:from|starting\s+(?:with|from|at))\s+${CHRONO_POSSESSIVE}${CHRONO_START_ANCHOR}(?:\s+[\p{L}\p{N}'’-]+){0,2}\s+${CHRONO_RANGE_CONNECTOR}\s+${CHRONO_POSSESSIVE}${CHRONO_END_ANCHOR}|${CHRONO_START_ANCHOR}(?:\s+${CHRONO_RANGE_CONNECTOR}\s+|-to-)(?:the\s+)?${CHRONO_END_ANCHOR}|(?:from\s+)?(?:the\s+)?(?:most\s+recent|latest|newest)\s+first${CHRONO_ORDER_FIRST_BOUNDARY}|from\s+(?:the\s+)?(?:most\s+recent|latest|newest|current(?:\s+one)?)\s+(?:back\s+)?to\s+(?:the\s+)?${CHRONO_START_ANCHOR}|(?:the\s+)?(?:most\s+recent|latest|newest|current(?:\s+one)?)\s+(?:back\s+to\s+(?:the\s+)?${CHRONO_START_ANCHOR}|to\s+(?:the\s+${CHRONO_START_ANCHOR}|${CHRONO_START_NONVERB})))\b`;
const CHRONO_RANGE_ENDPOINT_RE = new RegExp(CHRONO_RANGE_ENDPOINT_SRC, 'iu');
const CHRONO_RANGE_ENDPOINT_GLOBAL = new RegExp(CHRONO_RANGE_ENDPOINT_SRC, 'giu');
const WALK_WH_PAST = String.raw`(?:where|who|which|what)(?!\s+to\b)[^?!.;]{0,80}\b(?:(?:has|have)\s+(?:[\p{L}\p{N}'’.-]+\s+){0,5}(?:ever\s+)?(?:had|been|used|worked|lived|held|led|run|ran|headed|managed|directed|overseen|oversaw|supplied|contracted|hired|resided|relocated|moved|served|joined|partnered|purchased|bought|sourced|changed|switched)|had|was|were|did|lived|worked|held|served|led|ran|headed|managed|directed|oversaw|supplied|contracted|hired|resided|relocated|moved|joined|used|owned|changed|switched|replaced|ever|over\s+time|histor\w*|timeline|past|former\w*|previous\w*|prior|earlier|originally|used\s+to)\b`;
const CHRONO_ORDER_CUE = new RegExp(
  String.raw`\b(?:(?:from|since)\s+the\s+(?:start|beginning|outset)|start\s+to\s+finish|beginning\s+to\s+end|over\s+the\s+course\s+of|succession|successive|track\s+record|in\s+(?:chronological|time|date|reverse(?:\s+chronological)?)\s+order|(?:starting\s+(?:with|from|at)|from)\s+(?:the\s+)?(?:oldest|earliest|first${CHRONO_FIRST_START_VETO})|(?:oldest|earliest|newest|latest|most\s+recent)\s+first${CHRONO_ORDER_FIRST_BOUNDARY}|(?:trace|walk(?:\s+me)?\s+through)\s+(?:the\s+)?(?:history|timeline|changes?|progression|succession|career|tenure|record|evolution|every|all|${WALK_WH_PAST}|(?:[\p{L}\p{N}'’.-]+\s+){0,3}[\p{L}\p{N}'’.-]+['’]s\s+(?:history|timeline|changes?|progression|succession|career|tenure|record|roles?|titles?|jobs?|positions?|employers?|companies|cities|locations?|headquarters|hq|vendors?|suppliers?|leads?|leaders?|managers?|salaries|compensation)))\b`,
  'iu',
);
const PROCEDURAL_ORDER_CUE = /\b(?:step[\s-]+by[\s-]+step|one\s+by\s+one|in\s+order(?!\s+to\b))\b/i;
const PROCEDURAL_HOWTO_VETO = /\bhow\s+to\b/i;
const PROCEDURAL_HISTORY_ANCHOR = /\b(?:roles?|titles?|jobs?|positions?|employers?|companies|firms|organizations?|cities|towns|places|locations?|offices?|headquarters|hq|addresses?|vendors?|suppliers?|providers?|contractors?|leads?|leaders?|managers?|heads?|directors?|ceos?|ctos?|cfos?|coos?|vps?|owners?|teams?|stints?|tenures?|careers?|moves|changes|transitions|shifts|updates|events?|milestones?|versions?|history|timeline|progression|evolution|succession|lived|worked|held|served|led|managed|directed|used|hired|moved|relocated|switched|changed|replaced|owned|ran|joined|studied|has\s+had|have\s+had|had\s+been|used\s+to|over\s+time)\b|\bdid\b[^?!.;]{0,60}\b(?:live|work|hire|move|relocate|hold|serve|lead|manage|direct|run|join|study|use|own|switch|change|replace|employ|supply|contract|reside|head|oversee)\b/i;
const hasChronoOrderCue = (query: string): boolean =>
  CHRONO_ORDER_CUE.test(query)
  || (PROCEDURAL_ORDER_CUE.test(query) && !PROCEDURAL_HOWTO_VETO.test(query) && PROCEDURAL_HISTORY_ANCHOR.test(query));
const CURRENT_VALUE_CUE = /\b(now|nowadays|currently|current|latest|most recent(?:ly)?|newest|today|these days|at the moment|at present|presently|as of (?:today|now))\b/i;
const PRESENT_ENDPOINT_CUE = /\b(?:(?:up\s+to|until|till|through|vs\.?|versus|compared\s+(?:to|with))\s+(?:today|now|the\s+present)|(?:(?:from|since)\s+[^?,.;]{1,40}?\s+(?:to|until|till|through)|between\s+[^?,.;]{1,40}?\s+and)\s+(?:today|now|the\s+present))\b/gi;
const PAST_REFERENCE_CUE = /\b(?:(?:before|prior\s+to|earlier\s+than|until|till)\s+(?:[^?,.;]{0,32}?\b)?(?:current|currently|latest|most\s+recent(?:ly)?|today|now|present)\b|(?:latest|most\s+recent(?:ly)?|newest)\s+[^?,.;]{1,32}?\b(?:before|prior\s+to|until|till|in|as\s+of)\s+(?:(?:19|20)\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+(?:19|20)\d{2}|q[1-4]\s+(?:19|20)\d{2})\b)/gi;
const MIN_WINDOW_DAY = '1900-01-01';
const BEFORE_QUALIFIER_RE = /\b(?:before|prior\s+to|earlier\s+than|up\s+until|until|till|pre-)(?:\s+the)?\s*$/i;
const AFTER_QUALIFIER_RE = /\b(?:after|following|post-)(?:\s+the)?\s*$/i;
const SINCE_QUALIFIER_RE = /\bsince(?:\s+the)?\s*$/i;
const PRESENT_TAIL_RE = /^\s+(?:to|until|till|through)\s+(?:today|now|the\s+present)\b/i;
const NON_YEAR_PREFIX_RE = /(?:\b(?:port|rfc|iso|error|code|issue|pr|bug|id|no\.?)|[#\$€£¥])\s*$/i;
const BARE_YEAR_PREFIX_RE = /\b(?:as\s+of|since|before|prior\s+to|earlier\s+than|after|following|until|till|up\s+(?:to|until)|from|between|through|throughout|in|during|by|around|circa|for|of|pre-|post-)(?:\s+the)?\s*$/i;
const BARE_YEAR_PAIR_PREFIX_RE = /\b(?:19|20)\d{2}\s*(?:,|and|&|or|to|through|-|–|vs\.?|versus)\s*$/i;
const BARE_YEAR_PAIR_SUFFIX_RE = /^\s*(?:to|through|-|–|and|vs\.?|versus)\s+(?:(?:19|20)\d{2}|today|now|the\s+present)\b/i;
const NON_YEAR_SUFFIX_RE = /^\s*(?:%|kg|km|mi|\$|k\b|m\b|b\b|or\s+(?:more|less|fewer)\b|(?:customers|users|employees|people|dollars|euros|pounds|units|items|seats|orders|points)\b)/i;
const today = () => new Date().toISOString().slice(0, 10);

interface ParsedTemporalWindow extends DayRange {
  /** True when the window strictly refers to the past (ended before asOf, or a past-starting since/after/from-to-today span). */
  historical: boolean;
}

function applyWindowDirection(query: string, matchStart: number, matchEnd: number, raw: DayRange, asOf: string): ParsedTemporalWindow | null {
  const prefix = query.slice(Math.max(0, matchStart - 28), matchStart);
  const suffix = query.slice(matchEnd, Math.min(query.length, matchEnd + 28));
  if (BEFORE_QUALIFIER_RE.test(prefix)) {
    const end = addDays(raw.start, -1);
    return end >= MIN_WINDOW_DAY ? { start: MIN_WINDOW_DAY, end, historical: true } : null;
  }
  if (AFTER_QUALIFIER_RE.test(prefix)) {
    const start = addDays(raw.end, 1);
    return start <= asOf ? { start, end: asOf, historical: raw.end < asOf } : null;
  }
  if (SINCE_QUALIFIER_RE.test(prefix) || (/\bfrom\s*$/i.test(prefix) && PRESENT_TAIL_RE.test(suffix))) {
    return raw.start <= asOf ? { start: raw.start, end: asOf, historical: raw.start < asOf } : null;
  }
  return raw.start <= asOf ? { start: raw.start, end: raw.end, historical: raw.end < asOf } : null;
}

function parseTemporalWindows(query: string, asOf = today()): ParsedTemporalWindow[] {
  const mentions = findTimeMentions(query, asOf, 'past');
  const covered: Array<[number, number]> = [];
  const rawEntries: Array<{ pos: number; range: ParsedTemporalWindow }> = [];
  for (const m of mentions) {
    const endIdx = m.index + m.cue.length;
    covered.push([m.index, endIdx]);
    if (m.kind === 'relative' && m.start === asOf && m.end === asOf) continue;
    const adjusted = applyWindowDirection(query, m.index, endIdx, { start: m.start, end: m.end }, asOf);
    if (adjusted) rawEntries.push({ pos: m.index, range: adjusted });
  }
  const hasOtherHistoryCue = HISTORY_CUE.test(query) || hasChronoOrderCue(query) || CHRONO_RANGE_ENDPOINT_RE.test(query);
  for (const m of query.matchAll(/\b((?:19|20)\d{2})\b/gi)) {
    const pos = m.index ?? 0;
    const endIdx = pos + m[0].length;
    if (covered.some(([a, b]) => pos >= a && endIdx <= b)) continue;
    const prefix = query.slice(Math.max(0, pos - 28), pos);
    const suffix = query.slice(endIdx, Math.min(query.length, endIdx + 28));
    if (NON_YEAR_PREFIX_RE.test(prefix) || NON_YEAR_SUFFIX_RE.test(suffix)) continue;
    if (!hasOtherHistoryCue && !BARE_YEAR_PREFIX_RE.test(prefix) && !BARE_YEAR_PAIR_PREFIX_RE.test(prefix) && !BARE_YEAR_PAIR_SUFFIX_RE.test(suffix)) continue;
    const y = m[1]!;
    const adjusted = applyWindowDirection(query, pos, endIdx, { start: `${y}-01-01`, end: `${y}-12-31` }, asOf);
    if (adjusted) rawEntries.push({ pos, range: adjusted });
  }
  rawEntries.sort((a, b) => a.pos - b.pos);
  const seen = new Set<string>();
  const out: ParsedTemporalWindow[] = [];
  for (const { range } of rawEntries) {
    const k = `${range.start}..${range.end}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(range);
  }
  return out;
}

/**
 * Past date windows explicitly named in `query` (YYYY-MM-DD inclusive), preserving directional qualifiers
 * ("before March 2020", "after 2021", "since 2020", "as of 2020", "from 2020 to today") and disjoint multi-year
 * comparisons ("2019 and 2023"). Empty for unbounded timeline questions.
 */
export function extractTemporalWindows(query: string, asOf = today()): DayRange[] {
  return parseTemporalWindows(query, asOf).map(({ start, end }) => ({ start, end }));
}

/**
 * Whether `query` asks for a current/present value rather than historical stints or ended facts.
 * Present-day endpoints of a timeline/comparison ("from 2020 to today", "2020 vs now", "up to today") and present-day
 * reference points inside past clauses ("before her current job", "latest valuation before 2020") are not vetoes.
 */
export function isCurrentValueQuery(query: string): boolean {
  const stripped = query
    .replace(PRESENT_ENDPOINT_CUE, ' ')
    .replace(PAST_REFERENCE_CUE, ' ')
    .replace(CHRONO_RANGE_ENDPOINT_GLOBAL, ' ');
  return CURRENT_VALUE_CUE.test(stripped);
}

/**
 * GBRA-574 B1 + GST-4534 + GST-5852: whether `query` asks about the past, by a plain-English history/ordering cue or a
 * parsed historical window (sharing the same temporal-grammar + bare-year/directional parser used by readSlotHistory).
 * Current-value questions (e.g. "current refund policy after the changes") are vetoed so ended facts never leak into present reads.
 */
export function hasHistoryCue(query: string, asOf = today()): boolean {
  if (isCurrentValueQuery(query)) return false;
  return HISTORY_CUE.test(query)
    || hasChronoOrderCue(query)
    || CHRONO_RANGE_ENDPOINT_RE.test(query)
    || parseTemporalWindows(query, asOf).some(w => w.historical);
}

/** GBRA-574 B3: the one date `query` names (the last day of it, YYYY-MM-DD, by the shared temporal grammar), or null for none or several. */
export function questionDate(query: string, asOf = today()): string | null {
  const ends = [...new Set(findTimeMentions(query, asOf, 'past').filter(m => m.kind === 'absolute').map(m => m.end))];
  return ends.length === 1 ? ends[0]! : null;
}

export interface FactsArmScope {
  sourceId?: string; sourceIds?: string[]; remote: boolean;
  /** #5575 read floor and activation control, applied in the candidate SQL like every retrieval arm. */
  minTrust?: TrustTier; suppressFlagged?: boolean;
  /** sb2-09 PR 2: single-AST exclusions checked on raw authored c.fact before wrapping. */
  operators?: ParsedQueryOperators;
}

type FactCandidate = PoolCandidate;

async function poolScope(engine: BrainEngine, scope: FactsArmScope): Promise<FactPoolScope> {
  return { ...scope, worldOnly: worldOnlyFacts(scope.remote), excludePrivate: await resolveExcludePrivatePages(engine, scope.remote) };
}

const day = (v: Date | string | null) => (v ? new Date(v).toISOString().slice(0, 10) : null);

/** One request's facts: `matched` by the arm's rule, newest first; `nearest` by embedding, copies of one claim together. */
interface FactsArmPool { matched: FactCandidate[]; nearest: Array<{ fact: FactCandidate; ids: number[] }> }

async function readFactsArmPool(engine: BrainEngine, query: string, scope: FactsArmScope, queryEmbedding: Float32Array | null | undefined, closest: boolean): Promise<FactsArmPool> {
  const pool = await poolScope(engine, scope);
  const { candidates } = await collectFactCandidates(engine, query, pool, queryEmbedding, { depth: { keyword: 50, cosine: closest ? CLOSEST_POOL : MATCH_COSINE_DEPTH, entity: MAX_FACT_ROWS } });
  const ops = scope.operators;
  const kept = candidates.filter(c => !(ops?.hasExclusions && matchesNegativeFilter(c.fact, ops)));
  const bySimilarity = candidates.filter(c => c.similarity != null).sort((a, b) => b.similarity! - a.similarity! || Number(b.id) - Number(a.id)).slice(0, CLOSEST_POOL);
  const similar = new Set(bySimilarity.slice(0, MATCH_COSINE_DEPTH).filter(c => c.similarity! >= FACT_COSINE_MIN).map(c => Number(c.id)));
  const terms = queryTerms(query);
  const held = (c: FactCandidate) => { const haystack = `${c.fact} ${c.entity_slug ?? ''}`.toLowerCase(); return terms.filter(t => haystack.includes(t)).length; };
  const matched = kept
    .filter(c => c.entity || similar.has(Number(c.id)) || (terms.length > 0 && held(c) >= Math.max(Math.min(2, terms.length), Math.ceil(terms.length * TERM_SHARE_MIN))))
    .sort((a, b) => factRecency(b) - factRecency(a) || Number(b.id) - Number(a.id))
    .slice(0, MAX_FACT_ROWS);
  if (!closest) return { matched, nearest: [] };
  const keptIds = new Set(kept.map(c => Number(c.id)));
  const near = await applySlotEnds(engine, pool, bySimilarity.filter(c => keptIds.has(Number(c.id))).map(c => ({ ...c, id: Number(c.id) })), { activeOnly: true });
  const byId = new Map(near.map(c => [c.id, c]));
  const nearest = (await collapseFactReads(engine, near.map(c => ({ ...c, created_at: c.created_at ?? c.valid_from ?? new Date(0), visibility: c.visibility ?? '', attributed_to: c.attributed_to ?? null }))))
    .map(r => ({ fact: byId.get(r.id)!, ids: r.collapsed_ids ?? [r.id] }));
  return { matched, nearest };
}

/** The active facts that match `query`, newest valid_from first (at most MAX_FACT_ROWS). */
export async function matchQueryFacts(engine: BrainEngine, query: string, scope: FactsArmScope, queryEmbedding?: Float32Array | null): Promise<FactCandidate[]> {
  return (await readFactsArmPool(engine, query, scope, queryEmbedding, false)).matched;
}

/**
 * The facts arm's one database read per request. `start` begins it as soon as the query embedding exists, beside the
 * page search; `riders` hands the nearest facts to the rerank request that search makes anyway and keeps their scores.
 * With `closestOnly` (`search`, which names the matched facts beside its rows) the arm adds the closest-facts row alone.
 */
export interface FactsArmRead {
  start(queryEmbedding: Float32Array | null | undefined): Promise<FactsArmPool | null>;
  riders: RerankRiders;
  /** The nearest facts in display order: by the reranker's score when it scored them, else by similarity. */
  closest(pool: FactsArmPool): FactsArmPool['nearest'];
}

export function factsArmRead(engine: BrainEngine, query: string, scope: FactsArmScope, closestOnly = false): FactsArmRead {
  let pending: Promise<FactsArmPool | null> | undefined;
  let scores: ReadonlyMap<number, number> | null = null;
  return {
    start: async queryEmbedding => {
      if (closestOnly && !queryEmbedding) return null;
      // silent-read-ok: null means no fact rows, never "no facts saved"; the page rows stand without them, as in applyFactsArm.
      const pool = await (pending ??= readFactsArmPool(engine, query, scope, queryEmbedding, true).catch(() => null));
      return pool && closestOnly ? { ...pool, matched: [] } : pool;
    },
    riders: {
      documents: async () => ((await pending)?.nearest ?? []).map(n => n.fact.fact),
      onScores: s => { scores = s; },
    },
    closest: pool => {
      const s = scores;
      return s ? pool.nearest.map((n, i) => ({ n, at: s.get(i) ?? -Infinity })).sort((a, b) => b.at - a.at).map(x => x.n) : pool.nearest;
    },
  };
}

/**
 * When each fact was said (evidence-date.ts `factObservationDates`, under the caller's page read policy), or null
 * when the read failed: its rows then carry `observed_unavailable` and the response is marked degraded.
 */
async function observedDates(engine: BrainEngine, facts: FactCandidate[], readScope: PageReadScope | undefined): Promise<{ dates: Map<number, string> | null; timeZone: string | null }> {
  const timeZone = (await engine.getConfig('brain.timezone').catch(() => null))?.trim() || null;
  try {
    return { dates: await factObservationDates(engine, facts, timeZone, readScope), timeZone };
  } catch {
    return { dates: null, timeZone };
  }
}

/** `source\0slug` key of a page. */
const pageKey = (sourceId: string, slug: string) => `${sourceId}\u0000${slug}`;
/** The page a fact is on (else its entity's page), when `readable` holds it. */
const factPage = (f: FactCandidate, readable: ReadonlySet<string>) => [f.source_markdown_slug, f.entity_slug].find((s): s is string => !!s && readable.has(pageKey(f.source_id, s)));

const inSource = (f: FactCandidate): Record<string, string> => (f.source_id === 'default' ? {} : { source_id: f.source_id });
/** The recall arguments that return this one fact. */
const grepArgs = (f: FactCandidate): Record<string, string> => ({ grep: truncateUtf8(f.fact, 60), ...inSource(f) });

function factRow(f: FactCandidate, score: number, readable: ReadonlySet<string>, fromQuotedPage: boolean, observed: Map<number, string> | null): SearchResult {
  const pageSlug = f.entity_slug && readable.has(pageKey(f.source_id, f.entity_slug)) ? f.entity_slug : undefined;
  const page = factPage(f, readable);
  const from = day(f.valid_from);
  const until = day(f.valid_until);
  const args = f.entity_slug ? { entity: f.entity_slug, ...inSource(f) } : grepArgs(f);
  return {
    result_type: 'fact', fact_id: String(f.id), ...(pageSlug ? { page_slug: pageSlug } : {}), follow_up: { op: 'recall', args },
    slug: `facts/${f.id}`, page_id: 0, title: f.entity_slug ? `Saved fact about ${f.entity_slug}` : 'Saved fact', type: 'note',
    chunk_text: `Saved fact (${f.kind}; valid from ${from ?? 'unknown'}${until ? ` to ${until}` : ''}; provenance: ${f.source}): ${f.fact}`,
    chunk_source: 'compiled_truth', chunk_id: -Number(f.id), chunk_index: 0, score, stale: false, source_id: f.source_id,
    fact_row: { id: Number(f.id), ...(page ? { page } : {}), valid_from: f.valid_from == null ? null : new Date(f.valid_from).toISOString(), valid_until: f.valid_until ? new Date(f.valid_until).toISOString() : null, source: f.source,
      ...(fromQuotedPage ? { from_quoted_page: true as const } : {}),
      ...(observed === null ? { observed_unavailable: true as const } : observed.has(Number(f.id)) ? { observed: observed.get(Number(f.id))! } : {}) },
  } as SearchResult;
}

const oneLine = (text: string, max: number) => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > max ? `${truncateUtf8(flat, max)}…` : flat; };

/**
 * One row for the nearest facts, labelled as possibly not applying, one line per fact with its own date and provenance.
 * It is judged as all of them: `fact_row.ids` gates and labels it by the least trusted (eligibility/stamp.ts), and it is
 * quoted when any of them came from quoted text.
 */
function closestFactsRow(facts: FactCandidate[], score: number, readable: ReadonlySet<string>, fromQuoted: ReadonlySet<number>, observed: Map<number, string> | null): SearchResult {
  const ids = facts.map(f => Number(f.id));
  const top = factRow(facts[0]!, score, readable, false, observed);
  const lines = facts.map(f => {
    const said = observed?.get(Number(f.id)) ?? day(f.valid_from ?? f.created_at ?? null);
    const until = day(f.valid_until);
    return `- ${oneLine(f.fact, CLOSEST_FACT_MAX_CHARS)} (${[f.kind, ...(said ? [`said ${said}`] : []), ...(until ? [`valid until ${until}`] : []), `provenance: ${oneLine(f.source, 120)}`].join('; ')})`;
  });
  const quoted = facts.some(f => isQuotedFactSource(f.source) || fromQuoted.has(Number(f.id)));
  return { ...top, title: 'Closest saved facts', fact_ids: ids.map(String), follow_up: { op: 'recall', args: grepArgs(facts[0]!) }, chunk_text: `${CLOSEST_NOTE}\n${lines.join('\n')}`,
    fact_row: { ...top.fact_row!, ids, ...(quoted ? { from_quoted_page: true as const } : {}) } };
}

/**
 * Stamp `superseded_claim` on page rows whose page is the source of an older
 * fact for the same entity and typed claim slot as a newer matched fact.
 * Untyped claims are never compared.
 */
async function stampSupersededClaims(engine: BrainEngine, results: SearchResult[], facts: FactCandidate[]): Promise<void> {
  const typed = facts.filter(f => f.entity_slug && f.claim_metric);
  const pages = results.filter(r => !r.fact_row && r.slug);
  if (!typed.length || !pages.length) return;
  const rows = await engine.executeRaw<{ id: number; source_markdown_slug: string; source_id: string; entity_slug: string; claim_metric: string; claim_period: string | null; valid_from: Date | string | null }>(
    `SELECT f.id, f.source_markdown_slug, f.source_id, f.entity_slug, f.claim_metric, f.claim_period, f.valid_from FROM facts f
     WHERE f.source_markdown_slug = ANY($1::text[]) AND f.entity_slug = ANY($2::text[]) AND f.claim_metric IS NOT NULL`,
    [[...new Set(pages.map(r => r.slug))], [...new Set(typed.map(f => f.entity_slug!))]]);
  for (const r of pages) {
    for (const old of rows.filter(o => o.source_markdown_slug === r.slug && o.source_id === (r.source_id ?? o.source_id))) {
      const newer = typed.find(f => f.entity_slug === old.entity_slug && f.claim_metric === old.claim_metric
        && (!f.claim_period || !old.claim_period || f.claim_period === old.claim_period)
        && Number(f.id) !== Number(old.id) && f.valid_from != null && old.valid_from != null && new Date(f.valid_from).getTime() > new Date(old.valid_from).getTime());
      if (newer?.valid_from != null) { r.superseded_claim = { fact_id: Number(newer.id), valid_from: new Date(newer.valid_from).toISOString() }; break; }
    }
  }
}

/** `source\0slug` keys of the pages the facts are on and are about (same source) that the caller may read. */
async function readableFactPages(engine: BrainEngine, facts: FactCandidate[], scope: PageReadScope | undefined): Promise<Set<string>> {
  const slugs = [...new Set(facts.flatMap(f => [f.source_markdown_slug, f.entity_slug].filter((s): s is string => !!s)))];
  if (!slugs.length) return new Set();
  const params: unknown[] = [slugs];
  const filter = pageReadFilter('p', scope, params, true);
  const rows = await engine.executeRaw<{ slug: string; source_id: string }>(`SELECT p.slug, p.source_id FROM pages p WHERE p.slug = ANY($1::text[]) AND ${filter}`, params);
  return new Set(rows.map(r => pageKey(r.source_id, r.slug)));
}

/**
 * What a caller sees of a fact row: the fact, its identity and how to follow it. `slug` is the page the fact is on (else
 * its entity's page) when the caller may read one, and '' otherwise, so code that reads `slug` off every row still works;
 * the other page fields (id, type, chunk_id) stay off, because the row is not that page.
 */
export function factRowOutput<T extends Partial<SearchResult>>(row: T): T {
  if (row.result_type !== 'fact') return row;
  const { slug: _slug, id: _id, type: _type, chunk_id: _chunk, page_id: _page, chunk_index: _index, chunk_source: _source, fact_row: fact, ...rest } = row as T & { id?: string };
  return { slug: fact?.page ?? '', ...rest } as unknown as T;
}

export interface FactsArmOpts extends FactsArmScope {
  /** The caller's page read policy: a fact's entity page is named (`page_slug`) only when the caller may read it. */
  readScope?: PageReadScope;
  tokenBudget?: number;
  queryEmbedding?: Float32Array | null;
  /** The caller's row count (explicit limit or the mode's default), read only when a fact matches. */
  rowCap?: () => Promise<number>;
  /** The request's facts read when the caller started it beside the page search; otherwise the arm reads by itself. */
  read?: FactsArmRead;
}

/**
 * The facts arm. Matched facts are appended as rows in spare capacity only (free
 * slots under the caller's row count, and what the pages leave of the token
 * budget). Then the closest-facts row: the nearest facts not already shown, in a
 * free slot, or in place of the last page row when none is free, the row count is
 * at least CLOSEST_ROW_MIN_LIMIT and another page row stays. It needs a query
 * embedding, so a keyless brain never has one, and appears only when the caller
 * may read a fact. Superseded page claims are stamped. No fact or any error: the
 * results unchanged.
 */
export async function applyFactsArm(engine: BrainEngine, query: string, results: SearchResult[], opts: FactsArmOpts): Promise<SearchResult[]> {
  try {
    const read = opts.read ?? factsArmRead(engine, query, opts);
    const pool = await read.start(opts.queryEmbedding);
    if (!pool || (!pool.matched.length && !pool.nearest.length)) return results;
    const cap = (await opts.rowCap?.().catch(() => 0)) ?? 0;
    const free = Math.max(0, cap - results.length);
    const shown = pool.matched.slice(0, free);
    const shownIds = new Set(shown.map(f => Number(f.id)));
    const replacesPage = shown.length === free && cap >= CLOSEST_ROW_MIN_LIMIT && results.length > 1;
    const closest = shown.length < free || replacesPage
      ? read.closest(pool).filter(n => !n.ids.some(id => shownIds.has(id))).slice(0, MAX_CLOSEST_FACTS).map(n => n.fact) : [];
    if (!shown.length && !closest.length) return results;
    const facts = [...shown, ...closest];
    const pages = results.map(r => ({ ...r }));
    const floor = pages.reduce((m, r) => (Number.isFinite(r.score) && r.score < m ? r.score : m), pages[0]?.score ?? 1);
    const readable = await readableFactPages(engine, facts, opts.readScope).catch(() => new Set<string>());
    const fromQuoted = await factsFromQuotedPages(engine, facts.map(f => Number(f.id)));
    const { dates } = await observedDates(engine, facts, opts.readScope);
    let rows = shown.map((f, i) => factRow(f, floor - (i + 1) * 1e-6, readable, fromQuoted.has(Number(f.id)), dates));
    let kept = pages;
    const closestRow = closest.length ? closestFactsRow(closest, floor - (rows.length + 1) * 1e-6, readable, fromQuoted, dates) : null;
    if (closestRow && replacesPage) kept = pages.slice(0, -1);
    if (opts.tokenBudget) {
      let left = opts.tokenBudget - enforceTokenBudget(kept, opts.tokenBudget).meta.used;
      rows = rows.filter(r => { const cost = resultTokens(r); if (cost > left) return false; left -= cost; return true; });
      if (closestRow && resultTokens(closestRow) <= left) rows.push(closestRow); else kept = pages;
    } else if (closestRow) rows.push(closestRow);
    if (!rows.length) return results;
    const merged = [...kept, ...rows];
    await stampSupersededClaims(engine, merged, pool.matched).catch(() => undefined);
    return merged;
  } catch {
    return results;
  }
}

interface ReservePolicy {
  share: number;
  maxRows: number;
  /** Share of the caller's row count the facts may take (they replace the lowest page rows); null: they add rows. */
  rowShare: number | null;
  /** Where the facts go: after the pages (temporal reserve) or ahead of them (facts block). */
  position: 'after' | 'before';
  /** GBRA-574 B1, B3, G1 and B5: ended facts on a history cue, the asked date in each header, contested labels and later retractions. */
  dated: boolean;
}

const TEMPORAL_RESERVE: ReservePolicy = { share: TEMPORAL_RESERVE_SHARE, maxRows: MAX_RESERVE_ROWS, rowShare: TEMPORAL_RESERVE_ROW_SHARE, position: 'after', dated: false };
const FACTS_BLOCK: ReservePolicy = { share: QUERY_FACTS_BLOCK_SHARE, maxRows: MAX_FACTS_BLOCK_ROWS, rowShare: null, position: 'before', dated: true };

/**
 * Temporal fact reserve: for a query with a temporal cue and a token budget,
 * the facts that best match the question (the shared scorer in
 * fact-relevance.ts: cosine + term share, +0.1 when the fact carries a real
 * date, admitted by the reserve rule) take up to TEMPORAL_RESERVE_SHARE of the budget and
 * TEMPORAL_RESERVE_ROW_SHARE of the row count (1 to MAX_RESERVE_ROWS rows), rendered with their date header and ordered oldest
 * first after the pages. The row count never grows (a fact takes a free row,
 * else the lowest page row) and pages fill the rest of the budget. No match or
 * any error: the results unchanged.
 */
export function applyTemporalFactReserve(engine: BrainEngine, query: string, results: SearchResult[], opts: FactsArmOpts & { budget: number }): Promise<SearchResult[]> {
  return applyFactReserve(engine, query, results, opts, TEMPORAL_RESERVE);
}

/**
 * Facts block (GBRA-205): the same question-ranked, dated facts as the
 * temporal reserve, for every query whose caller passed a token budget, up to
 * QUERY_FACTS_BLOCK_SHARE of the budget and MAX_FACTS_BLOCK_ROWS rows and
 * never more rows than the caller's row count (#8411), oldest first ahead of
 * the pages. Copies of one claim take one row, dated as first stated with
 * "(stated N times, last D)" after the fact (GBRA-574 A2), and each row's date
 * header carries when the fact was said (A1). On a history cue (`hasHistoryCue`)
 * the pool also takes the named entity's ended facts with their windows (B1;
 * never a withdrawn or forgotten one); when the question names one date each
 * header says whether the fact was told after it (B3); and a fact in a pending
 * supersede proposal ends "(contested by #<id>)" when the caller can read the
 * other fact, as recall labels it (G1). A later fact of the same entity that retracts a shown fact or calls it off (a
 * plain-English cue not negated just before it, whose non-name terms are all in the fact or share two with it, or
 * carrying the fact's slot; fact-relevance.ts `laterRetractions`) follows it with
 * its own date, inside the same share and row count (B5). Block rows take the top page's
 * score: they are placed, not ranked against the pages, and never outscore them. The facts add rows
 * (every page row stays) and pages fill the rest of the budget. No match or
 * any error: the results unchanged.
 */
export function applyFactsBlock(engine: BrainEngine, query: string, results: SearchResult[], opts: FactsArmOpts & { budget: number }): Promise<SearchResult[]> {
  return applyFactReserve(engine, query, results, opts, FACTS_BLOCK);
}

async function applyFactReserve(engine: BrainEngine, query: string, results: SearchResult[], opts: FactsArmOpts & { budget: number }, policy: ReservePolicy): Promise<SearchResult[]> {
  try {
    const scope = await poolScope(engine, opts);
    const readScope: PageReadScope = opts.readScope ?? { sourceId: opts.sourceId, sourceIds: opts.sourceIds, excludePrivate: scope.excludePrivate };
    // GBRA-574 F: a history question about one slot dimension of one named entity takes every value it has had, first in line (slot-history.ts).
    let historyUnavailable = false;
    const history = policy.dated ? await readSlotHistory(engine, query, scope, readScope).catch(() => { historyUnavailable = true; return null; }) : null;
    const pinned = new Set((history?.rows ?? []).map(c => Number(c.id)));
    const { candidates, stems } = await collectFactCandidates(engine, query, scope, opts.queryEmbedding,
      { depth: { keyword: 50, cosine: 50, entity: policy.maxRows }, cosineForAll: true, history: policy.dated && hasHistoryCue(query), resolvedEntity: history?.entity });
    const ranked = scoreFactCandidates(query, candidates, queryTerms(query), stems)
      .filter(s => admitted(s, 'reserve') && !pinned.has(Number(s.candidate.id))).map(s => s.candidate);
    const seen = new Set([...pinned, ...ranked.map(c => Number(c.id))]);
    const fallback = (history?.fallbackRows ?? []).filter(c => !seen.has(Number(c.id)));
    const ops = opts.operators;
    const rawScored = [...(history?.rows ?? []), ...ranked, ...fallback];
    const scored = ops?.hasExclusions ? rawScored.filter(c => !matchesNegativeFilter(c.fact, ops)) : rawScored;
    if (!scored.length) return results;
    const callerRows = (await opts.rowCap?.().catch(() => 0)) ?? 0;
    const rowCap = Math.max(results.length, callerRows);
    const maxRows = policy.rowShare === null ? Math.min(policy.maxRows, callerRows || policy.maxRows) : Math.min(policy.maxRows, Math.max(1, Math.floor(rowCap * policy.rowShare)));
    // GBRA-574 A2: copies of one claim (exact fingerprint, capture-dedup.ts) take one row, shown as first stated; a differing value never merges.
    const byId = new Map(scored.map(c => [Number(c.id), c]));
    const collapsed = await collapseFactReads(engine, scored.map(c => ({ ...c, id: Number(c.id), created_at: c.created_at ?? c.valid_from ?? new Date(0), visibility: c.visibility ?? '', attributed_to: c.attributed_to ?? null })));
    const members = collapsed.map(r => (r.collapsed_ids ?? [r.id]).map(id => byId.get(id)!));
    // GBRA-574 B5: later facts that retract or call off a pooled fact, read under the same policy.
    const rawAnswers = policy.dated ? await laterRetractions(engine, scope, members.flat()).catch(() => new Map<number, FactCandidate[]>()) : new Map<number, FactCandidate[]>();
    const answers = ops?.hasExclusions
      ? new Map([...rawAnswers.entries()].map(([k, v]) => [k, v.filter(r => !matchesNegativeFilter(r.fact, ops))]))
      : rawAnswers;
    const retracting = [...new Map([...answers.values()].flat().filter(r => !byId.has(r.id)).map(r => [r.id, r])).values()];
    const { dates } = await observedDates(engine, [...members.flat(), ...retracting], opts.readScope);
    const said = (c: FactCandidate) => dates?.get(Number(c.id)) ?? day(c.created_at ?? c.valid_from) ?? '';
    const groups = members.map(g => g.sort((a, b) => said(a).localeCompare(said(b)) || Number(a.id) - Number(b.id)));
    const shown = groups.map(g => g[0]!);
    // GBRA-574 B2/G4 and F: a slot value's window ends at read time, from the rows the caller may read under every key of its entity (slot-history.ts).
    const ends = await slotWindows(engine, scope, readScope, shown, history?.keys ?? null)
      .catch(() => { historyUnavailable ||= history !== null; return new Map<number, Date>(); });
    const readable = await readableFactPages(engine, shown, opts.readScope).catch(() => new Set<string>());
    const fromQuoted = await factsFromQuotedPages(engine, [...shown, ...retracting].map(c => Number(c.id)));
    const asked = policy.dated ? questionDate(query) : null;
    const lookup: ContestedLookup = {};
    const contested = policy.dated
      ? new Map((await withDecideContested<{ id: number; contested?: Contested }>(engine, shown.map(c => ({ id: Number(c.id) })),
        { remote: opts.remote, excludePrivate: scope.excludePrivate, eligibility: { floor: opts.minTrust, suppressFlagged: opts.suppressFlagged } }, lookup))
        .flatMap(r => (r.contested ? [[r.id, r.contested.fact_id] as const] : [])))
      : new Map<number, string>();
    let left = Math.floor(opts.budget * policy.share);
    const render = (group: FactCandidate[]) => {
      const c = group[0]!;
      const restated = group.length > 1 ? ` (stated ${group.length} times, last ${said(group[group.length - 1]!)})` : '';
      const row = factRow(c, 0, readable, fromQuoted.has(Number(c.id)), dates);
      const window = c.valid_until ? c : { ...c, valid_until: ends.get(Number(group[group.length - 1]!.id)) ?? null };
      const label = contested.has(Number(c.id)) ? ` (contested by #${contested.get(Number(c.id))})` : '';
      row.chunk_text = `${factDateHeader(window, undefined, dates?.get(Number(c.id)), asked)}\n${c.fact}${restated}${label}`;
      if (lookup.degraded) row.fact_row = { ...row.fact_row!, contested_unavailable: true };
      if (historyUnavailable) row.fact_row = { ...row.fact_row!, history_unavailable: true };
      return row;
    };
    type Shown = { c: FactCandidate; row: SearchResult; after: Array<{ c: FactCandidate; row: SearchResult }> };
    const chosen: Shown[] = [];
    const groupOf = new Map(groups.flatMap(g => g.map(m => [Number(m.id), g] as const)));
    const attached = new Set<number>();
    let count = 0;
    for (const group of groups) {
      if (count >= maxRows) break;
      const c = group[0]!;
      if (attached.has(Number(c.id))) continue;
      const row = render(group);
      const cost = resultTokens(row);
      if (cost > left) continue;
      left -= cost;
      const entry: Shown = { c, row, after: [] };
      chosen.push(entry);
      count++;
      // GBRA-574 B5: each later retraction goes right after the fact it answers; one already shown moves there.
      for (const r of answers.get(Number(c.id)) ?? []) {
        const g = groupOf.get(r.id) ?? [r];
        const head = Number(g[0]!.id);
        if (head === Number(c.id) || attached.has(head)) continue;
        const at = chosen.findIndex(x => Number(x.c.id) === head);
        if (at >= 0) {
          const [moved] = chosen.splice(at, 1);
          entry.after.push({ c: moved!.c, row: moved!.row }, ...moved!.after);
          attached.add(head);
          continue;
        }
        if (count >= maxRows) break;
        const answer = render(g);
        const answerCost = resultTokens(answer);
        if (answerCost > left) continue;
        left -= answerCost;
        entry.after.push({ c: g[0]!, row: answer });
        attached.add(head);
        count++;
      }
    }
    if (!chosen.length) return results;
    chosen.sort((a, b) => factRecency(a.c) - factRecency(b.c) || Number(a.c.id) - Number(b.c.id));
    const pagesFloor = results.reduce((m, r) => (Number.isFinite(r.score) && r.score < m ? r.score : m), results[0]?.score ?? 1);
    const pagesTop = results.reduce((m, r) => (Number.isFinite(r.score) && r.score > m ? r.score : m), results[0]?.score ?? 1);
    const placed = chosen.flatMap(({ c, row, after }) => [{ c, row }, ...after]);
    const rows = policy.position === 'after'
      ? placed.map(({ row }, i) => ({ ...row, score: pagesFloor - (i + 1) * 1e-6 }))
      : placed.map(({ row }) => ({ ...row, score: pagesTop }));
    let pages = (policy.rowShare === null ? results : results.slice(0, Math.max(0, Math.min(results.length, rowCap - rows.length)))).map(r => ({ ...r }));
    if (opts.tokenBudget) pages = enforceTokenBudget(pages, Math.max(1, opts.tokenBudget - rows.reduce((n, r) => n + resultTokens(r), 0))).results;
    const merged = policy.position === 'after' ? [...pages, ...rows] : [...rows, ...pages];
    await stampSupersededClaims(engine, merged, placed.map(x => x.c)).catch(() => undefined);
    return merged;
  } catch {
    return results;
  }
}

/**
 * Fact source pages (GBRA-205): the conversations the question's best-matching
 * facts were extracted from (`facts.source_markdown_slug`, never the fact's
 * own entity page), up to MAX_FACT_SOURCE_PAGES not already in the results,
 * go in after the top FACT_SOURCE_PAGE_RANK rows, so evidence delivery can
 * hand over the whole session. Each page is read through `getChunkWindows`
 * under the caller's read scope, so an unreadable page is absent. The row
 * count never grows (the lowest rows give way). No match or any error: the
 * results unchanged.
 */
export async function applyFactSourcePages(engine: BrainEngine, query: string, results: SearchResult[], opts: FactsArmOpts): Promise<SearchResult[]> {
  try {
    const { candidates, stems } = await collectFactCandidates(engine, query, await poolScope(engine, opts), opts.queryEmbedding,
      { depth: { keyword: 50, cosine: 50, entity: MAX_RESERVE_ROWS }, cosineForAll: true });
    const ops = opts.operators;
    const keptCands = ops?.hasExclusions ? candidates.filter(c => !matchesNegativeFilter(c.fact, ops)) : candidates;
    const ranked = scoreFactCandidates(query, keptCands, queryTerms(query), stems).filter(s => admitted(s, 'reserve')).map(s => Number(s.candidate.id));
    if (!ranked.length) return results;
    const sources = await engine.executeRaw<{ id: number; page_id: number; slug: string; title: string | null; type: string | null }>(
      `SELECT f.id, p.id AS page_id, p.slug, p.title, p.type FROM facts f
       JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'p')}
       WHERE f.id = ANY($1::bigint[]) AND f.source_markdown_slug IS DISTINCT FROM f.entity_slug`, [ranked]);
    const rank = new Map(ranked.map((id, i) => [id, i]));
    const present = new Set(results.map(r => r.page_id));
    const wanted: typeof sources = [];
    for (const s of [...sources].sort((a, b) => rank.get(Number(a.id))! - rank.get(Number(b.id))!)) {
      if (wanted.length >= MAX_FACT_SOURCE_PAGES) break;
      if (present.has(Number(s.page_id)) || !conversationSignal({ type: s.type, slug: s.slug })) continue;
      present.add(Number(s.page_id));
      wanted.push(s);
    }
    if (!wanted.length) return results;
    const windows = await engine.getChunkWindows(wanted.map((w, i) => ({ page_id: Number(w.page_id), from_index: 0, to_index: 0, priority: i })),
      { sourceId: opts.readScope?.sourceId, sourceIds: opts.readScope?.sourceIds, excludePrivate: opts.readScope?.excludePrivate, requireSafeChunks: opts.readScope?.requireSafeChunks,
        minTrust: opts.readScope?.minTrust, suppressFlagged: opts.readScope?.suppressFlagged, chunkSources: ['compiled_truth'], maxRows: wanted.length });
    const byId = new Map(windows.map(w => [w.page_id, w]));
    const at = Math.min(FACT_SOURCE_PAGE_RANK, results.length);
    const above = results[at - 1]?.score ?? 1;
    const added: SearchResult[] = [];
    for (const w of wanted) {
      const window = byId.get(Number(w.page_id));
      const chunk = window?.chunks[0];
      if (!window || !chunk) continue;
      added.push({
        page_id: Number(w.page_id), slug: window.slug, title: w.title ?? window.slug, type: window.type as SearchResult['type'], source_id: window.source_id,
        chunk_text: chunk.chunk_text, chunk_index: chunk.chunk_index, chunk_id: chunk.id, chunk_source: chunk.chunk_source as SearchResult['chunk_source'],
        score: above - (added.length + 1) * 1e-9, stale: false,
      } as SearchResult);
    }
    const filteredAdded = ops?.hasExclusions ? filterExcludedRows(added, ops) : added;
    if (!filteredAdded.length) return results;
    const rowCap = Math.max(results.length, (await opts.rowCap?.().catch(() => 0)) ?? 0);
    return [...results.slice(0, at), ...filteredAdded, ...results.slice(at)].slice(0, rowCap);
  } catch {
    return results;
  }
}

/** `search.temporal_fact_reserve` is on ('true' | 'on' | '1' | 'yes'); off by default and on any read error. */
export async function temporalFactReserveEnabled(engine: { getConfig(key: string): Promise<string | null> }): Promise<boolean> {
  try {
    return configFlagOn(await engine.getConfig(TEMPORAL_FACT_RESERVE_KEY));
  } catch {
    return false;
  }
}

/** `search.query_facts_block` is on by default; 'false' | 'off' | '0' | 'no' turns it off, and so does any read error. */
export async function queryFactsBlockEnabled(engine: { getConfig(key: string): Promise<string | null> }): Promise<boolean> {
  try {
    const raw = (await engine.getConfig(QUERY_FACTS_BLOCK_KEY))?.trim().toLowerCase();
    return !(raw === 'false' || raw === 'off' || raw === '0' || raw === 'no');
  } catch {
    return false;
  }
}

/** `search.fact_source_pages` is on ('true' | 'on' | '1' | 'yes'); off by default and on any read error. */
export async function factSourcePagesEnabled(engine: { getConfig(key: string): Promise<string | null> }): Promise<boolean> {
  try {
    return configFlagOn(await engine.getConfig(FACT_SOURCE_PAGES_KEY));
  } catch {
    return false;
  }
}

/**
 * `search.query_facts_arm`: on by default (gates 1b and 2 passed,
 * docs/eval/decisions/query-facts-arm/); 'false' | 'off' | '0' | 'no' turns it
 * off. A config read error leaves it off.
 */
export async function queryFactsArmEnabled(engine: { getConfig(key: string): Promise<string | null> }): Promise<boolean> {
  try {
    const raw = (await engine.getConfig(QUERY_FACTS_ARM_KEY))?.trim().toLowerCase();
    return !(raw === 'false' || raw === 'off' || raw === '0' || raw === 'no');
  } catch {
    return false;
  }
}
