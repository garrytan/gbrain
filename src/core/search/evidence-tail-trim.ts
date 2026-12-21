/**
 * Protected tail trim (`search.evidence_tail_trim`, default off): under
 * `return_unit: auto`, drop whole-conversation blocks past the top 3 whose
 * search score is under half of rank one's, so a reader gets the evidence
 * that matters with fewer delivered tokens on noisy tails.
 *
 * Retention guards (for tail whole-conversation blocks under the score cut):
 *  1. Query-term guard (`kept_by_query_terms`): keep a tail block holding at
 *     least 80% of rank one's share of query terms.
 *  2. Non-lexical / semantic / contradiction guard (`kept_by_semantic_guard`,
 *     omitted when 0; never rescues `injection_suspected` rows or redundant
 *     near-duplicate echoes without claim divergence):
 *     - Explicit supersession graph participation (`superseded`,
 *       `superseded_by`, `supersession_promoted_from`, `supersession_fork`,
 *       `supersession_tag`, `supersede_penalty < 1`, or head-linked target)
 *       and authoritative structural/vector evidence (`alias_hit`,
 *       `qualified_alias_hit`, `relational_pinned`, `evidence` in
 *       `alias_hit|exact_title_match|high_vector_match`).
 *     - Calibrated neural relevance when present (`rerank_score` for
 *       non-rubric rerankers, or unrejected raw `cosine`), while treating
 *       explicitly low neural scores as a semantic rejection gate so unrelated
 *       transcripts stay trimmed on keyed brains.
 *     - Cross-evidence topical grounding against query-matched head anchors
 *       (partial query term, >= 2 shared content terms, shared proper-noun
 *       anchor, or diverging typed quantity such as clock time, currency,
 *       percent, or duration) paired with factual divergence (`claimsDiverge`),
 *       distinct `effective_date` on history/update/current-state queries, or
 *       contradiction/update cues inside the boilerplate-stripped matched span.
 *     - Standalone declarative epistemic retraction, contradiction,
 *       supersession, or contrastive prior-state transition cues when not
 *       semantically rejected by neural scores and not purely interrogative.
 *
 * The trim needs the query and a usable score on every row; without them it
 * does nothing. Ranked chunks, saved facts and long pages are never dropped.
 */
import type { DeliveredSearchResult } from './evidence-delivery.ts';
import { LEADING_DATE_HEADER_LINE_RE, LEADING_DATE_HEADER_RE } from './evidence-date.ts';
import { RETRACTION } from './retraction-cues.ts';
import { isChangeHistoryQuery, isExplicitPriorVersionQuery } from './supersession-chain.ts';
import { asksForCurrentState } from './entity-anchor.ts';
import { claimsDiverge, claimsDivergeWithVeto } from '../facts/capture-dedup.ts';
import { evaluateDedupVeto } from '../facts/idf-veto.ts';

export const EVIDENCE_TAIL_TRIM_KEY = 'search.evidence_tail_trim';
export const TAIL_TRIM_PROTECTED = 3;
export const TAIL_TRIM_SCORE_FRACTION = 0.5;
export const TAIL_TRIM_TERM_FRACTION = 0.8;
/** Minimum calibrated cross-encoder score for semantic retention (matches autocut minTopScore). */
export const TAIL_TRIM_RERANK_MIN = 0.35;
/** Cross-encoder score ceiling below which an explicitly scored row is treated as semantically rejected. */
export const TAIL_TRIM_RERANK_REJECT_CEILING = 0.15;
/** Minimum raw cosine for standalone semantic retention (matches FACTS_ARM_COSINE_MIN). */
export const TAIL_TRIM_COSINE_FLOOR = 0.60;
/** Minimum share of head cosine for standalone semantic retention. */
export const TAIL_TRIM_COSINE_FRACTION = 0.85;
/** Moderate raw cosine floor when paired with textual contradiction/divergence cues. */
export const TAIL_TRIM_CONTRADICTION_COSINE_FLOOR = 0.48;
/** Moderate share of head cosine below which a cosine-scored row is treated as semantically unrelated. */
export const TAIL_TRIM_CONTRADICTION_COSINE_FRACTION = 0.72;
/** Token Jaccard ceiling above which a non-diverging tail block is treated as a redundant echo. */
export const TAIL_TRIM_ECHO_JACCARD = 0.85;

const MAX_FOCUSED_CHARS = 16_000;
const LONG_CONVERSATION_CHARS = 2_400;
const SPAN_NEIGHBOR_CHARS = 400;

/** `delivery.tail_trim`: blocks dropped, blocks kept by lexical query-term overlap, and (when > 0) blocks kept by semantic/contradiction/supersession guards. */
export interface TailTrimMeta {
  dropped: number;
  kept_by_query_terms: number;
  kept_by_semantic_guard?: number;
}

const STOPWORDS = new Set(('a an the of to in on for and or is are was were be been am do does did have has had i my me we our you your it its this that ' +
  'what which who whom how many much when where why with at by from as about any some all not no so than then there their they them he she his her ' +
  'up out into over after before again more most other such only own same can will just should now could would get got also').split(' '));

const CONTENT_FILLER = new Set(('user assistant human system model said told asked think know really like want need make well good sure okay thanks thank ' +
  'hello hey please sorry question answer let lets thing things way time day days week weeks month months year years today tomorrow yesterday ' +
  'actually earlier previously formerly originally initially back here very much still even into onto per via').split(' '));

const NON_ENTITY_CAPITALS = new Set([
  ...STOPWORDS,
  ...CONTENT_FILLER,
  'contrary', 'correction', 'update', 'wait', 'yes', 'however', 'therefore', 'meanwhile', 'otherwise', 'instead',
  'scratch', 'ignore', 'disregard', 'observed', 'unknown', 'session', 'customers', 'finished', 'ran', 'cooking',
  'weather', 'weekly', 'onboarding', 'dinner', 'weekend', 'morning', 'evening', 'night', 'summer', 'winter',
  'spring', 'autumn', 'fall', 'quarter', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'note', 'notes', 'chat', 'memo', 'plan', 'plans', 'review', 'check', 'checklist', 'new', 'old', 'current', 'previous',
]);

const ECHO_BENIGN_GLUE = new Set(['a', 'an', 'the', 'please', 'thanks', 'thank', 'okay', 'ok', 'just', 'really', 'also', 'very', 'well', 'sure', 'hello', 'hey']);

const REDACTED_MARKER_RE = /<REDACTED:[A-Za-z0-9_-]{1,64}(?::ss_[0-9a-f]{12})?>/g;
const SPEAKER_PREFIX_RE = /(?:^|\n)[ \t]*\*{0,2}(?:user|assistant|human|system|model)\*{0,2}:\*{0,2}[ \t]*/gi;
const NEGATED_PREFIX_RE = /(?:^|[^\p{L}\p{N}'’])(?:not|never|no|nothing|without|[\p{L}]+n['’]t)\s+(?:[\p{L}\p{N}'’-]+\s+)?$/iu;

const STRONG_CONTRADICTION_RE = new RegExp(
  String.raw`\b(?:${RETRACTION}|contradict(?:s|ed|ing|ion)?|contrary\s+to|in\s+conflict\s+with|conflicts?\s+with|disagree(?:s|d)?\s+with|refut(?:e|es|ed|ing)|disput(?:e|es|ed|ing)|inconsistent\s+with|supersed(?:e|es|ed|ing)|overrid(?:e|es|den|ing)|overturn(?:s|ed|ing)?|rescind(?:s|ed|ing)?|revok(?:e|es|ed|ing)|revers(?:e|es|ed|ing|al)|roll(?:ed|ing)?\s+back|walk(?:ed|ing)?\s+back|correction|corrected|erratum|outdated|obsolete|no\s+longer\s+(?:true|valid|accurate|current|active|applicable|the\s+case|in\s+effect|holds?|applies?|allowed|permitted|supported|used|in\s+place|planned|enabled|available)|(?:is|are|was|were)\s+not\s+(?:actually\s+)?(?:true|accurate|correct|valid|the\s+case|happening|allowed|approved|supported|enabled|available|included|offered|implemented|active|permitted)|not\s+(?:actually\s+)?(?:true|accurate|correct|valid|the\s+case|happening|allowed|approved|supported|enabled|available)|(?:(?:do|does|did)\s+not|(?:don|doesn|didn)['’]t)\s+(?:support|allow|enable|offer|include|approve|permit|have\s+(?:[\p{L}\p{N}'’-]+\s+){1,4}(?:enabled|available|supported|active))|never\s+(?:happened|approved|signed\s+off|relocated|moved|shipped|launched|agreed|confirmed|authorized|allowed|enabled|adopted|renewed)|called\s+off|cancell?ed|fell\s+through|decided\s+against|changed\s+(?:my|our|their)\s+mind|rejected|vetoed|halted|put\s+on\s+hold|scrapped|abandoned|terminated|discontinued|deprecated)\b`,
  'giu',
);

const NEGATION_PREFIXED_CUE_RE = /^(?:no\s+longer|not\b|never\b|(?:is|are|was|were)\s+not\b|(?:do|does|did)\s+not\b|(?:don|doesn|didn)['’]t\b)/i;

const TEMPORAL_OR_CONTRAST_SHIFT_RE = /\b(?:previously|formerly|originally|initially|used\s+to|back\s+in|earlier|actually|instead\s+of|rather\s+than|not\s+anymore|no\s+longer|before\s+(?:we|i|they|she|he|the|migrating|switching|moving|changing|updating|improving|winter|summer|spring|fall|autumn))\b/i;

const PRIOR_STATE_HABITUAL_RE = /\b(?:used\s+to\s+[\p{L}]+|(?:previously|formerly|originally|initially)\s+(?:[\p{L}'’-]+\s+){0,3}(?:was|were|had|lived|worked|resided|based|located|set|priced|ran|used|held|relied|hosted|shipped|capped|kept|stayed))\b/iu;

const TRANSITION_OR_NEGATION_RE = /\b(?:not|never|no|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|don['’]t|doesn['’]t|didn['’]t|won['’]t|can['’]t|cannot|switched|moved|migrated|relocated|changed|replaced|reduced|cut|lowered|raised|increased|dropped|paused|froze|frozen|locked|stopped|stayed|kept|pushed\s+back|postponed|delayed|ended|left|quit|closed|denied|refused|prohibited|blocked|banned|disabled|instead)\b/i;

const EPISTEMIC_UNCERTAINTY_RE = /\b(?:(?:don['’]t|do\s+not)\s+know|not\s+sure|no\s+idea|(?:can['’]t|cannot|can\s+not)\s+remember)\b/i;

const NEGATION_POLARITY_RE = /\b(?:no\s+longer|not|never|stopped|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|don['’]t|doesn['’]t|didn['’]t|won['’]t|can['’]t|cannot)\b/i;
const EXPLICIT_NUMERIC_RE = /[$€£¥]?\d[\d,.:/-]*|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|thousand|million|billion|dozen|half|twice)\b/i;
const EXPLICIT_CALENDAR_RE = /\b(?:\d{4}-\d{2}-\d{2}|(?:19|20)\d{2}|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;

const HISTORICAL_QUERY_RE = /\b(?:previous|previously|prior|former|formerly|earlier|earliest|originally|initially|used\s+to|history|timeline|chronology|changed|before\s+and\s+after)\b/i;

const CLOCK_QTY_RE = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;
const CURRENCY_QTY_RE = /(?:([$€£¥])\s*(\d[\d,]*(?:\.\d+)?)(\s*[kmb]\b)?|\b(\d[\d,]*(?:\.\d+)?)(\s*[kmb]\b)?\s*(usd|eur|gbp|dollars?|bucks?)\b)/gi;
const PERCENT_QTY_RE = /\b(\d[\d,]*(?:\.\d+)?)\s*(?:%|percent\b)/gi;
const DURATION_QTY_RE = /\b(\d[\d,]*(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?|mos?|years?|yrs?|quarters?)\b/gi;

const DURATION_UNIT_CANON: Readonly<Record<string, string>> = {
  s: 'second', sec: 'second', secs: 'second', second: 'second', seconds: 'second',
  min: 'minute', mins: 'minute', minute: 'minute', minutes: 'minute',
  hr: 'hour', hrs: 'hour', hour: 'hour', hours: 'hour',
  day: 'day', days: 'day',
  wk: 'week', wks: 'week', week: 'week', weeks: 'week',
  mo: 'month', mos: 'month', month: 'month', months: 'month',
  yr: 'year', yrs: 'year', year: 'year', years: 'year',
  quarter: 'quarter', quarters: 'quarter',
};

const CURRENCY_CANON: Readonly<Record<string, string>> = {
  '$': 'usd', usd: 'usd', dollar: 'usd', dollars: 'usd', buck: 'usd', bucks: 'usd',
  '€': 'eur', eur: 'eur',
  '£': 'gbp', gbp: 'gbp',
  '¥': 'jpy',
};

/** Query terms: lowercased letter/digit runs, stopwords and single characters dropped, each cut to its first six characters. */
export function queryTerms(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) if (w.length > 1 && !STOPWORDS.has(w)) out.add(w.slice(0, 6));
  return out;
}

function termShare(terms: Set<string>, text: string): number {
  if (terms.size === 0) return 0;
  const have = queryTerms(text);
  let n = 0;
  for (const t of terms) if (have.has(t)) n++;
  return n / terms.size;
}

function stripEvidenceBoilerplate(text: string): string {
  const withoutHeader = text
    .replace(LEADING_DATE_HEADER_RE, '')
    .replace(LEADING_DATE_HEADER_LINE_RE, '');
  return withoutHeader
    .replace(REDACTED_MARKER_RE, ' ')
    .replace(SPEAKER_PREFIX_RE, '\n')
    .trim();
}

function focusedEvidenceText(r: DeliveredSearchResult): string {
  const raw = r.chunk_text ?? '';
  const spans = r.delivered?.match_spans ?? [];
  if (raw.length > LONG_CONVERSATION_CHARS && spans.length > 0) {
    const windows = spans
      .filter(s => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start && s.start < raw.length)
      .map(s => [Math.max(0, s.start - SPAN_NEIGHBOR_CHARS), Math.min(raw.length, s.end + SPAN_NEIGHBOR_CHARS)] as const)
      .sort((a, b) => a[0] - b[0]);
    if (windows.length > 0) {
      const merged: Array<[number, number]> = [[windows[0]![0], windows[0]![1]]];
      for (let i = 1; i < windows.length; i++) {
        const [lo, hi] = windows[i]!;
        const last = merged[merged.length - 1]!;
        if (lo <= last[1]) last[1] = Math.max(last[1], hi);
        else merged.push([lo, hi]);
      }
      const joined = merged.map(([lo, hi]) => raw.slice(lo, hi)).join('\n');
      return stripEvidenceBoilerplate(joined).slice(0, MAX_FOCUSED_CHARS);
    }
  }
  return stripEvidenceBoilerplate(raw).slice(0, MAX_FOCUSED_CHARS);
}

function contentTerms(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (w.length < 3 || STOPWORDS.has(w) || CONTENT_FILLER.has(w)) continue;
    out.add(w.slice(0, 6));
  }
  return out;
}

function exactNormalizedTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) out.add(w);
  return out;
}

function isNonDivergingEcho(
  candText: string,
  candExact: ReadonlySet<string>,
  headText: string,
  headExact: ReadonlySet<string>,
): boolean {
  if (candExact.size < 3 || headExact.size < 3) return false;
  if (jaccardSimilarity(candExact, headExact) < TAIL_TRIM_ECHO_JACCARD) return false;
  if (claimsDivergeWithVeto(candText, headText)) return false;
  for (const t of candExact) if (!headExact.has(t) && !ECHO_BENIGN_GLUE.has(t)) return false;
  for (const t of headExact) if (!candExact.has(t) && !ECHO_BENIGN_GLUE.has(t)) return false;
  return true;
}

function properAnchors(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_])([\p{Lu}][\p{L}\p{N}_-]{1,31})(?![\p{L}\p{N}_])/gu)) {
    const raw = m[1]!;
    const low = raw.toLowerCase();
    const isAllCaps = raw.length >= 2 && raw === raw.toUpperCase() && /[\p{Lu}]/u.test(raw);
    if (!isAllCaps && raw.length < 3) continue;
    if (NON_ENTITY_CAPITALS.has(low)) continue;
    out.add(low);
  }
  return out;
}

function setOverlapCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let n = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of small) if (big.has(t)) n++;
  return n;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const inter = setOverlapCount(a, b);
  return inter / (a.size + b.size - inter);
}

function normalizeMagnitude(numStr: string, suffix?: string): string {
  const base = Number(numStr.replace(/,/g, ''));
  if (!Number.isFinite(base)) return numStr.toLowerCase();
  const s = suffix?.trim().toLowerCase();
  const mult = s === 'k' ? 1e3 : s === 'm' ? 1e6 : s === 'b' ? 1e9 : 1;
  return String(base * mult);
}

type QuantityBuckets = Map<string, Set<string>>;

function addQty(buckets: QuantityBuckets, key: string, value: string): void {
  let set = buckets.get(key);
  if (!set) { set = new Set<string>(); buckets.set(key, set); }
  set.add(value);
}

function extractTypedQuantities(text: string): QuantityBuckets {
  const buckets: QuantityBuckets = new Map();
  for (const m of text.matchAll(CLOCK_QTY_RE)) addQty(buckets, 'clock', m[0]);
  for (const m of text.matchAll(CURRENCY_QTY_RE)) {
    if (m[1] && m[2]) {
      const unit = CURRENCY_CANON[m[1].toLowerCase()] ?? m[1].toLowerCase();
      addQty(buckets, `currency:${unit}`, normalizeMagnitude(m[2], m[3]));
    } else if (m[4] && m[6]) {
      const unit = CURRENCY_CANON[m[6].toLowerCase()] ?? m[6].toLowerCase();
      addQty(buckets, `currency:${unit}`, normalizeMagnitude(m[4], m[5]));
    }
  }
  for (const m of text.matchAll(PERCENT_QTY_RE)) addQty(buckets, 'percent', normalizeMagnitude(m[1]!));
  for (const m of text.matchAll(DURATION_QTY_RE)) {
    const unit = DURATION_UNIT_CANON[m[2]!.toLowerCase()];
    if (unit) addQty(buckets, `duration:${unit}`, normalizeMagnitude(m[1]!));
  }
  return buckets;
}

function hasDivergingTypedQuantity(cand: QuantityBuckets, head: QuantityBuckets): boolean {
  for (const [bucket, candVals] of cand) {
    const headVals = head.get(bucket);
    if (!headVals || headVals.size === 0) continue;
    for (const v of candVals) if (!headVals.has(v)) return true;
  }
  return false;
}

function hasSameDimensionDivergence(
  candText: string,
  headText: string,
  candQty: QuantityBuckets,
  headQty: QuantityBuckets,
  multiTermGrounded: boolean,
): boolean {
  if (hasDivergingTypedQuantity(candQty, headQty)) return true;
  const cleanCand = candText.replace(EPISTEMIC_UNCERTAINTY_RE, ' ');
  const cleanHead = headText.replace(EPISTEMIC_UNCERTAINTY_RE, ' ');
  if (NEGATION_POLARITY_RE.test(cleanCand) !== NEGATION_POLARITY_RE.test(cleanHead)) return true;
  if (!multiTermGrounded) return false;
  if (EXPLICIT_NUMERIC_RE.test(cleanCand) && EXPLICIT_NUMERIC_RE.test(cleanHead) && claimsDiverge(cleanCand, cleanHead)) {
    return true;
  }
  if (EXPLICIT_CALENDAR_RE.test(cleanCand) && EXPLICIT_CALENDAR_RE.test(cleanHead) && claimsDiverge(cleanCand, cleanHead)) {
    return true;
  }
  return evaluateDedupVeto(cleanCand, cleanHead).vetoed;
}

function isPureQuestionNoise(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.endsWith('?')) return false;
  const segments = trimmed.split(/(?:(?<=[.!?])[ \t]+|\r?\n+)/).map(s => s.trim()).filter(Boolean);
  return segments.length > 0 && segments.every(s => s.endsWith('?'));
}

function hasStrongContradictionCue(text: string): boolean {
  STRONG_CONTRADICTION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = STRONG_CONTRADICTION_RE.exec(text)) !== null) {
    const matched = m[0];
    if (NEGATION_PREFIXED_CUE_RE.test(matched)) return true;
    const prefix = text.slice(Math.max(0, m.index - 48), m.index);
    if (!NEGATED_PREFIX_RE.test(prefix)) return true;
  }
  return false;
}

function hasContrastiveTransitionCue(text: string): boolean {
  if (PRIOR_STATE_HABITUAL_RE.test(text)) return true;
  if (!TEMPORAL_OR_CONTRAST_SHIFT_RE.test(text)) return false;
  if (!TRANSITION_OR_NEGATION_RE.test(text)) return false;
  // Exclude pure epistemic uncertainty ("actually I don't know") when no other transition verb exists.
  const withoutUncertainty = text.replace(EPISTEMIC_UNCERTAINTY_RE, ' ');
  return TRANSITION_OR_NEGATION_RE.test(withoutUncertainty);
}

function hasContradictionOrUpdateCue(text: string): boolean {
  return hasStrongContradictionCue(text) || hasContrastiveTransitionCue(text);
}

function hasTemporalShiftOrNegationCue(text: string): boolean {
  if (TEMPORAL_OR_CONTRAST_SHIFT_RE.test(text)) return true;
  const withoutUncertainty = text.replace(EPISTEMIC_UNCERTAINTY_RE, ' ');
  return /\b(?:not|never|no|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|don['’]t|doesn['’]t|didn['’]t|won['’]t|can['’]t|cannot|only|before|instead)\b/i.test(withoutUncertainty);
}

function hasSupersessionSignal(r: DeliveredSearchResult, linkedSlugs: ReadonlySet<string>): boolean {
  if (r.superseded === true || Boolean(r.superseded_by) || Boolean(r.supersession_promoted_from) || r.supersession_fork === true || Boolean(r.supersession_tag)) {
    return true;
  }
  if (typeof r.supersede_penalty === 'number' && Number.isFinite(r.supersede_penalty) && r.supersede_penalty < 1) {
    return true;
  }
  return linkedSlugs.has(`${r.source_id ?? 'default'}\u0000${r.slug}`);
}

function hasAuthoritativeEvidenceSignal(r: DeliveredSearchResult): boolean {
  if (r.alias_hit === true || r.qualified_alias_hit === true || r.relational_pinned === true) return true;
  return r.evidence === 'alias_hit' || r.evidence === 'exact_title_match' || r.evidence === 'high_vector_match';
}

function finiteNonRubricRerank(r: DeliveredSearchResult): number | null {
  if (r.rerank_score_kind === 'rubric') return null;
  return typeof r.rerank_score === 'number' && Number.isFinite(r.rerank_score) ? r.rerank_score : null;
}

function finiteCosine(r: DeliveredSearchResult): number | null {
  return typeof r.cosine === 'number' && Number.isFinite(r.cosine) ? r.cosine : null;
}

function normalizedEffectiveDay(d: string | null | undefined): string | null {
  if (typeof d !== 'string') return null;
  const trimmed = d.trim();
  if (!trimmed) return null;
  const isoDay = /^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/.exec(trimmed);
  return isoDay ? isoDay[1]! : trimmed;
}

function hasDistinctEffectiveDate(a: DeliveredSearchResult, b: DeliveredSearchResult): boolean {
  const dayA = normalizedEffectiveDay(a.effective_date);
  const dayB = normalizedEffectiveDay(b.effective_date);
  return dayA !== null && dayB !== null && dayA !== dayB;
}

interface HeadAnchor {
  row: DeliveredSearchResult;
  focusedText: string;
  contentTerms: Set<string>;
  exactTokens: Set<string>;
  properAnchors: Set<string>;
  quantities: QuantityBuckets;
}

function buildHeadAnchor(row: DeliveredSearchResult): HeadAnchor {
  const focusedText = focusedEvidenceText(row);
  return {
    row,
    focusedText,
    contentTerms: contentTerms(focusedText),
    exactTokens: exactNormalizedTokens(focusedText),
    properAnchors: properAnchors(focusedText),
    quantities: extractTypedQuantities(focusedText),
  };
}

const wholeConversation = (r: DeliveredSearchResult) => r.delivered.reason === 'conversation_type' || r.delivered.reason === 'conversation_slug';

/** Rank-order rows in, rank-order rows out; the meta is returned whenever the trim ran. */
export function trimEvidenceTail(results: DeliveredSearchResult[], query: string): { results: DeliveredSearchResult[]; meta: TailTrimMeta } {
  const meta: TailTrimMeta = { dropped: 0, kept_by_query_terms: 0 };
  const top = results[0]?.score;
  if (!(Number.isFinite(top) && top > 0) || results.some(r => !Number.isFinite(r.score))) return { results, meta };
  const terms = queryTerms(query);
  const guard = TAIL_TRIM_TERM_FRACTION * termShare(terms, results[0]!.chunk_text ?? '');

  const head = results.slice(0, TAIL_TRIM_PROTECTED);
  const headAnchorCandidates = head.map(buildHeadAnchor);
  const queryMatchedHead = headAnchorCandidates.filter(a => termShare(terms, a.focusedText) > 0);
  const rankOne = headAnchorCandidates[0];
  const rankOneNonLexical = rankOne !== undefined && (
    hasAuthoritativeEvidenceSignal(rankOne.row)
    || finiteNonRubricRerank(rankOne.row) !== null
    || finiteCosine(rankOne.row) !== null
  );
  const headAnchors: HeadAnchor[] = [];
  if (rankOne && (rankOneNonLexical || queryMatchedHead.length === 0 || queryMatchedHead.includes(rankOne))) {
    headAnchors.push(rankOne);
  }
  for (const a of queryMatchedHead) if (a !== rankOne) headAnchors.push(a);

  const linkedSupersessionSlugs = new Set<string>();
  for (const h of results) {
    if (h.score < TAIL_TRIM_SCORE_FRACTION * top && !head.includes(h)) continue;
    const src = h.source_id ?? 'default';
    if (h.superseded_by) linkedSupersessionSlugs.add(`${src}\u0000${h.superseded_by}`);
    if (h.supersession_promoted_from) linkedSupersessionSlugs.add(`${src}\u0000${h.supersession_promoted_from}`);
  }

  const topRerank = (() => {
    const r0 = finiteNonRubricRerank(results[0]!);
    if (r0 !== null && r0 > 0) return r0;
    let max = 0;
    for (const h of head) {
      const s = finiteNonRubricRerank(h);
      if (s !== null && s > max) max = s;
    }
    return max;
  })();

  const topCosine = (() => {
    const c0 = finiteCosine(results[0]!);
    if (c0 !== null && c0 > 0) return c0;
    let max = 0;
    for (const h of head) {
      const c = finiteCosine(h);
      if (c !== null && c > max) max = c;
    }
    return max;
  })();

  const queryProper = properAnchors(query);
  const temporalOrUpdateQuery = HISTORICAL_QUERY_RE.test(query)
    || isChangeHistoryQuery(query)
    || isExplicitPriorVersionQuery(query)
    || asksForCurrentState(query);

  let keptBySemanticGuard = 0;
  const keepSemantic = () => { keptBySemanticGuard++; return true; };

  const kept = results.filter((r, i) => {
    if (i < TAIL_TRIM_PROTECTED || !wholeConversation(r) || r.score >= TAIL_TRIM_SCORE_FRACTION * top) return true;
    if (r.injection_suspected === true) { meta.dropped++; return false; }

    const focusedR = focusedEvidenceText(r);
    const rContent = contentTerms(focusedR);
    const rExact = exactNormalizedTokens(focusedR);
    const supersessionLinked = hasSupersessionSignal(r, linkedSupersessionSlugs);

    // Non-redundancy: drop only genuinely non-diverging verbatim/glue-variant echoes that carry
    // no claim/entity/short-token flip, no distinct observation day, no supersession link, and no retraction cue.
    const isRedundantEcho = !supersessionLinked && !hasStrongContradictionCue(focusedR) && headAnchors.some(h =>
      isNonDivergingEcho(focusedR, rExact, h.focusedText, h.exactTokens)
      && !hasDistinctEffectiveDate(r, h.row),
    );
    if (isRedundantEcho) { meta.dropped++; return false; }

    if (guard > 0 && termShare(terms, r.chunk_text ?? '') >= guard) { meta.kept_by_query_terms++; return true; }

    // 1. Explicit supersession graph membership always survives trimming.
    if (supersessionLinked) return keepSemantic();

    // 2. Authoritative structural or high-vector evidence.
    if (hasAuthoritativeEvidenceSignal(r)) return keepSemantic();

    // 3. Calibrated cross-encoder / vector semantic relevance.
    const rerank = finiteNonRubricRerank(r);
    if (rerank !== null && topRerank > 0 && rerank >= TAIL_TRIM_RERANK_MIN && rerank >= TAIL_TRIM_SCORE_FRACTION * topRerank) {
      return keepSemantic();
    }
    const rerankerRejected = topRerank >= 0.5 && rerank !== null && rerank < TAIL_TRIM_RERANK_REJECT_CEILING;

    const cosine = finiteCosine(r);
    if (!rerankerRejected && cosine !== null && cosine >= TAIL_TRIM_COSINE_FLOOR && (topCosine <= 0 || cosine >= TAIL_TRIM_COSINE_FRACTION * topCosine)) {
      return keepSemantic();
    }

    const positiveCrossEncoder = rerank !== null && rerank >= TAIL_TRIM_RERANK_MIN;
    const semanticallyRejected = rerankerRejected || (
      !positiveCrossEncoder && cosine !== null && (
        cosine < TAIL_TRIM_CONTRADICTION_COSINE_FLOOR
        || (topCosine > 0 && cosine < TAIL_TRIM_CONTRADICTION_COSINE_FRACTION * topCosine)
      )
    );

    // 4. Cross-evidence topical grounding against query-matched head anchors + factual divergence/contradiction.
    const pureQuestion = isPureQuestionNoise(focusedR);
    if (!rerankerRejected && !pureQuestion) {
      const rProper = properAnchors(focusedR);
      const rQty = extractTypedQuantities(focusedR);
      const rQueryTerms = queryTerms(focusedR);
      const sharedQueryTerms = terms.size > 0 ? setOverlapCount(terms, rQueryTerms) : 0;
      const queryProperGrounded = setOverlapCount(rProper, queryProper) >= 1;
      const cuePresent = hasContradictionOrUpdateCue(focusedR);
      const shiftOrNeg = cuePresent || hasTemporalShiftOrNegationCue(focusedR);
      for (const h of headAnchors) {
        const multiTermGrounded = sharedQueryTerms >= 2 || setOverlapCount(rContent, h.contentTerms) >= 2;
        const lexicallyGrounded = multiTermGrounded || queryProperGrounded || setOverlapCount(rProper, h.properAnchors) >= 1;
        if (lexicallyGrounded) {
          if (cuePresent) return keepSemantic();
          if (!semanticallyRejected && hasSameDimensionDivergence(focusedR, h.focusedText, rQty, h.quantities, multiTermGrounded)) {
            return keepSemantic();
          }
          if (!semanticallyRejected && temporalOrUpdateQuery && hasDistinctEffectiveDate(r, h.row)) return keepSemantic();
        } else if (!semanticallyRejected && hasDivergingTypedQuantity(rQty, h.quantities)) {
          if (shiftOrNeg || (temporalOrUpdateQuery && hasDistinctEffectiveDate(r, h.row))) return keepSemantic();
        }
      }
    }

    // 5. Standalone declarative epistemic contradiction / retraction / contrastive transition cues
    //    (gated by neural semantic rejection when embeddings/reranker ran, and excluding pure questions).
    if (!semanticallyRejected && !pureQuestion && hasContradictionOrUpdateCue(focusedR)) {
      return keepSemantic();
    }

    meta.dropped++;
    return false;
  });

  if (keptBySemanticGuard > 0) meta.kept_by_semantic_guard = keptBySemanticGuard;
  return { results: kept, meta };
}

/** `search.evidence_tail_trim` is on ('true' | 'on' | '1' | 'yes'); off by default and on any read error. */
export async function evidenceTailTrimEnabled(engine: { getConfig(key: string): Promise<string | null> }): Promise<boolean> {
  try {
    const raw = (await engine.getConfig(EVIDENCE_TAIL_TRIM_KEY))?.trim().toLowerCase();
    return raw === 'true' || raw === 'on' || raw === '1' || raw === 'yes';
  } catch {
    return false;
  }
}
