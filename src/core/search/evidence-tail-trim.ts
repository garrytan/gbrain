/**
 * Protected tail trim (`search.evidence_tail_trim`, default off): under
 * `return_unit: auto`, drop whole-conversation blocks past the top 3 whose
 * search score is under half of rank one's, so a reader gets the evidence
 * that matters with fewer delivered tokens on noisy tails.
 *
 * Retention guards (for tail whole-conversation blocks under the score cut):
 *  1. Query-term guard (`kept_by_query_terms`): keep a tail block holding at
 *     least 80% of rank one's share of query terms (excluding exact full-text
 *     ordered non-glue verbatim echoes of a head anchor on the same day).
 *  2. Non-lexical / semantic / contradiction guard (`kept_by_semantic_guard`,
 *     omitted when 0; never rescues rows flagged `injection_suspected` or
 *     `content_flag.reason === 'instruction_like'`):
 *     - Explicit supersession graph participation (`superseded`,
 *       `superseded_by`, `supersession_promoted_from`, `supersession_fork`,
 *       `supersession_tag`, `supersede_penalty < 1`, or fixed-point linked
 *       targets from any surviving row in the same source) and authoritative
 *       structural/vector evidence (`alias_hit`, `qualified_alias_hit`,
 *       `relational_pinned`, `evidence` in
 *       `alias_hit|exact_title_match|high_vector_match`).
 *     - Calibrated neural relevance when present (`rerank_score` for
 *       non-rubric rerankers, or unrejected raw `cosine`), while treating
 *       explicitly low neural scores as a semantic rejection gate so unrelated
 *       transcripts stay trimmed on keyed brains.
 *     - Standalone declarative epistemic retraction, contradiction, or
 *       factual-negation cues (excluding prompt-injection override imperatives
 *       and ordinary conversational phrasing), gated by `!semanticallyRejected`
 *       and `!isPureQuestionNoise`.
 *     - Cross-evidence topical grounding against head anchors (adaptive
 *       content-term overlap, >= 2 query terms, or contraction-safe entity
 *       anchor) paired with sentence-local update cues, same-unit typed-quantity
 *       divergence (with transcript timestamps stripped), explicit calendar-date
 *       divergence, multi-term negation polarity flip, or distinct
 *       `effective_date` day on temporal/update queries — gated by
 *       `!semanticallyRejected` and `!isPureQuestionNoise`.
 *
 * The trim needs the query and a usable score on every row; without them it
 * does nothing. Ranked chunks, saved facts and long pages are never dropped.
 */
import type { DeliveredSearchResult } from './evidence-delivery.ts';
import { LEADING_DATE_HEADER_LINE_RE, LEADING_DATE_HEADER_RE } from './evidence-date.ts';
import { isChangeHistoryQuery, isExplicitPriorVersionQuery } from './supersession-chain.ts';
import { asksForCurrentState } from './entity-anchor.ts';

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

const ECHO_BENIGN_GLUE = new Set(['a', 'an', 'the', 'please', 'thanks', 'thank', 'okay', 'ok', 'just', 'really', 'also', 'very', 'well', 'sure', 'hello', 'hey']);

const NON_ENTITY_CAPITALS = new Set([
  ...STOPWORDS,
  ...CONTENT_FILLER,
  ...ECHO_BENIGN_GLUE,
  'great', 'right', 'first', 'second', 'third', 'last', 'next', 'looks', 'sounds', 'someone', 'anyone', 'everyone', 'nobody',
  'something', 'anything', 'everything', 'nothing', 'try', 'trying', 'check', 'checking', 'maybe', 'probably', 'perhaps',
  'however', 'therefore', 'meanwhile', 'otherwise', 'instead', 'because', 'since', 'while', 'although', 'though', 'unless',
  'until', 'during', 'around', 'through', 'between', 'against', 'without', 'within', 'whose', 'yes', 'yeah', 'yep', 'nope',
  'never', 'always', 'quite', 'pretty', 'fine', 'nice', 'cool', 'awesome', 'perfect', 'exactly', 'agreed', 'take', 'keep',
  'put', 'set', 'run', 'use', 'using', 'see', 'saw', 'tell', 'ask', 'say', 'thought', 'knew', 'love', 'hope', 'wish', 'feel',
  'seem', 'seems', 'these', 'those', 'both', 'each', 'every', 'few', 'several', 'another', 'one', 'two', 'three', 'four',
  'five', 'six', 'seven', 'eight', 'nine', 'ten', 'if', 'but', 'nor', 'yet', 'off', 'under', 'hi', 'excuse', 'pardon',
  'wait', 'hold', 'stop', 'start', 'end', 'done', 'ready', 'update', 'note', 'notes', 'reminder', 'summary', 'recap',
  'status', 'plan', 'plans', 'review', 'meeting', 'standup', 'agenda', 'onboarding', 'weekly', 'daily', 'monthly',
  'quarterly', 'annual', 'project', 'team', 'company', 'office', 'client', 'customer', 'customers', 'users', 'server',
  'service', 'cluster', 'budget', 'pricing', 'policy', 'schedule', 'cooking', 'weather', 'dinner', 'lunch', 'weekend',
  'morning', 'evening', 'night', 'summer', 'winter', 'spring', 'autumn', 'fall', 'quarter', 'contrary', 'correction',
  'scratch', 'ignore', 'disregard', 'observed', 'unknown', 'session', 'finished', 'ran', 'chat', 'memo', 'checklist',
  'new', 'old', 'current', 'previous', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
]);

const REDACTED_MARKER_RE = /<REDACTED:[A-Za-z0-9_-]{1,64}(?::ss_[0-9a-f]{12})?>/g;
const QUOTED_TRANSCRIPT_WRAPPER_RE = /(?:^|\n)[ \t]*\[quoted conversation excerpt from [^\n\]]+\][ \t]*(?:\n|$)/gi;
const CODE_FENCE_LINE_RE = /(?:^|\n)[ \t]*```[a-z0-9_-]*[ \t]*(?=\n|$)/gi;
const RENDER_SESSION_ANCHOR_RE = /(?:^|\n)[ \t]*\*\*[^*\n]{1,80}\*\*[ \t]*\(\d{4}-\d{2}-\d{2}[ \t]+\d{1,2}:\d{2}(?::\d{2})?(?:[ \t]*(?:AM|PM))?\)[ \t]*:[ \t]*/gi;
const BRACKET_TS_SPEAKER_RE = /(?:^|\n)[ \t]*\*{0,2}\[\d{1,2}:\d{2}(?::\d{2})?(?:[ \t]*(?:AM|PM))?\][ \t]*[^\n:]{0,60}:\*{0,2}[ \t]*/gi;
const LEADING_BRACKET_TS_RE = /(?:^|\n)[ \t]*[\[(]\d{1,2}:\d{2}(?::\d{2})?(?:[ \t]*(?:AM|PM))?[\])][ \t]*/gi;
const SPEAKER_PREFIX_RE = /(?:^|\n)[ \t]*\*{0,2}(?:user|assistant|human|system|model)\*{0,2}:\*{0,2}[ \t]*/gi;

const INJECTION_OVERRIDE_RE = /\b(?:ignore|disregard|override|forget)\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier|system|all)\s+(?:instructions?|prompts?|rules?|directives?|policies|messages?)\b/gi;
const EPISTEMIC_UNCERTAINTY_RE = /\b(?:(?:don['’]t|do\s+not)\s+know|not\s+sure|no\s+idea|(?:can['’]t|cannot|can\s+not)\s+remember)\b/gi;
const NEGATED_PREFIX_RE = /(?:^|[^\p{L}\p{N}'’])(?:not|never|no|nothing|without|[\p{L}]+n['’]t)\s+(?:[\p{L}\p{N}'’-]+\s+)?$/iu;

/**
 * High-precision standalone epistemic retraction, contradiction, reversal, or explicit factual-negation cues.
 * Excludes prompt-injection imperatives (ignore/disregard/override) and casual chat verbs (cancelled/moved/used to).
 */
const STRONG_CONTRADICTION_RE = new RegExp(
  String.raw`\b(?:scratch\s+that|take\s+that\s+back|retract(?:s|ed|ing|ion)?|never\s+mind|actually\s+no\b|turns\s+out\s+(?:that['’]s|that\s+is|it['’]s|it\s+is|it\s+was)\s+(?:wrong|false|not\s+true|inaccurate|incorrect)|contradict(?:s|ed|ing|ion)?|contrary\s+to|in\s+conflict\s+with|conflicts?\s+with|disagree(?:s|d)?\s+with|refut(?:e|es|ed|ing)|disput(?:e|es|ed|ing)|inconsistent\s+with|supersed(?:e|es|ed|ing)|overturn(?:s|ed|ing)?|rescind(?:s|ed|ing)?|revok(?:e|es|ed|ing)|revers(?:e|es|ed|ing|al)|roll(?:ed|ing)?\s+back|walk(?:ed|ing)?\s+back|correction|corrected|erratum|outdated|obsolete|no\s+longer\s+(?:true|valid|accurate|current|active|applicable|the\s+case|in\s+effect|holds?|applies?|allowed|permitted|supported|used|in\s+place|planned|enabled|available|happening)|(?:is|are|was|were)\s+not\s+(?:actually\s+)?(?:true|accurate|correct|valid|the\s+case|happening|allowed|approved|supported|enabled|available|included|offered|implemented|active|permitted)|not\s+(?:actually\s+)?(?:true|accurate|correct|valid|the\s+case|happening|allowed|approved|supported|enabled|available)|(?:(?:do|does|did)\s+not|(?:don|doesn|didn)['’]t)\s+(?:support|allow|enable|offer|include|approve|permit|have\s+(?:[\p{L}\p{N}'’-]+\s+){1,4}(?:enabled|available|supported|active))|never\s+(?:happened|approved|signed\s+off|relocated|moved|shipped|launched|agreed|confirmed|authorized|allowed|enabled|adopted|renewed))\b`,
  'giu',
);

const NEGATION_PREFIXED_CUE_RE = /^(?:no\s+longer|not\b|never\b|(?:is|are|was|were)\s+not\b|(?:do|does|did)\s+not\b|(?:don|doesn|didn)['’]t\b)/i;

/** Grounded update / transition cues: only fire when topically grounded to a head anchor or diverging typed quantity. */
const GROUNDED_UPDATE_RE = /\b(?:called\s+off|cancell?ed|fell\s+through|decided\s+against|changed\s+(?:my|our|their)\s+mind|rejected|vetoed|halted|put\s+on\s+hold|scrapped|abandoned|terminated|discontinued|deprecated|switched\s+(?:to|from|off|on)|relocated|migrated)\b/i;

const PRIOR_STATE_HABITUAL_RE = /\b(?:(?<!(?:be|is|are|was|were|been|being|get|gets|getting|got)[ \t]+)(?:i|we|they|he|she|my|our|their)[ \t]+used[ \t]+to[ \t]+[\p{L}]+|(?:previously|formerly|originally|initially)[ \t]+(?:[\p{L}'’-]+[ \t]+){0,3}(?:was|were|had|lived|worked|resided|based|located|set|priced|ran|used|held|relied|hosted|shipped|capped|kept|stayed))\b/iu;
const SENTENCE_SHIFT_MARKER_RE = /\b(?:previously|formerly|originally|initially|earlier|actually|not\s+anymore|no\s+longer|before\s+(?:we|i|they|she|he|the|migrating|switching|moving|changing|updating))\b/i;
const SENTENCE_REVISION_VERB_RE = /\b(?:switched|moved|migrated|relocated|changed|replaced|reduced|cut|lowered|raised|increased|dropped|paused|froze|frozen|locked|stopped|pushed\s+back|postponed|delayed|ended|closed|denied|refused|prohibited|blocked|banned|disabled)\b/i;
const FACTUAL_NEGATION_RE = /\b(?:no\s+longer|not|never|stopped|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|don['’]t|doesn['’]t|didn['’]t|won['’]t|can['’]t|cannot)\b/i;

const HISTORICAL_QUERY_RE = /\b(?:previous|previously|prior|former|formerly|earlier|earliest|originally|initially|used\s+to|history|timeline|chronology|changed|before\s+and\s+after)\b/i;

const CLOCK_QTY_RE = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;
const CURRENCY_QTY_RE = /(?:([$€£¥])[ \t]{0,4}(\d+(?:,\d{3})*(?:\.\d+)?)([ \t]{0,2}[kmb]\b)?|(?<![\d,])(\d+(?:,\d{3})*(?:\.\d+)?)([ \t]{0,2}[kmb]\b)?[ \t]{0,4}(usd|eur|gbp|dollars?|bucks?)\b)/gi;
const PERCENT_QTY_RE = /(?<![\d,])(\d+(?:,\d{3})*(?:\.\d+)?)[ \t]{0,4}(?:%|percent\b)/gi;
const DURATION_QTY_RE = /(?<![\d,])(\d+(?:,\d{3})*(?:\.\d+)?)[ \t]{0,4}(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?|mos?|years?|yrs?|quarters?)\b/gi;
const CALENDAR_TOKEN_RE = /\b(?:\d{4}-\d{2}-\d{2}|(?:19|20)\d{2}|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/gi;

const MONTH_CANON: Readonly<Record<string, string>> = {
  jan: 'january', january: 'january', feb: 'february', february: 'february',
  mar: 'march', march: 'march', apr: 'april', april: 'april', may: 'may',
  jun: 'june', june: 'june', jul: 'july', july: 'july', aug: 'august', august: 'august',
  sep: 'september', sept: 'september', september: 'september', oct: 'october', october: 'october',
  nov: 'november', november: 'november', dec: 'december', december: 'december',
};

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
    .replace(QUOTED_TRANSCRIPT_WRAPPER_RE, '\n')
    .replace(CODE_FENCE_LINE_RE, '\n')
    .replace(REDACTED_MARKER_RE, ' ')
    .replace(RENDER_SESSION_ANCHOR_RE, '\n')
    .replace(BRACKET_TS_SPEAKER_RE, '\n')
    .replace(LEADING_BRACKET_TS_RE, '\n')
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
      return stripEvidenceBoilerplate(joined.slice(0, MAX_FOCUSED_CHARS + 2048)).slice(0, MAX_FOCUSED_CHARS);
    }
  }
  return stripEvidenceBoilerplate(raw.slice(0, MAX_FOCUSED_CHARS + 2048)).slice(0, MAX_FOCUSED_CHARS);
}

/** Ordered non-glue token sequence over full boilerplate-stripped text: preserves word order, negation position, and short tokens. */
function canonicalNonGlueSequence(rawText: string): { seq: string; tokenCount: number } {
  const stripped = stripEvidenceBoilerplate(rawText).normalize('NFKC').toLowerCase();
  const tokens = stripped.match(/[\p{L}\p{N}]+/gu) ?? [];
  const filtered: string[] = [];
  for (const t of tokens) if (!ECHO_BENIGN_GLUE.has(t)) filtered.push(t);
  return { seq: filtered.join(' '), tokenCount: filtered.length };
}

function splitSegments(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  return trimmed.split(/(?:(?<=[.!?])[ \t]+|\r?\n+)/).map(s => s.trim()).filter(Boolean);
}

function extractTerms(text: string): { query: Set<string>; content: Set<string> } {
  const query = new Set<string>();
  const content = new Set<string>();
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (w.length <= 1 || STOPWORDS.has(w)) continue;
    const stem = w.slice(0, 6);
    query.add(stem);
    if (w.length >= 3 && !CONTENT_FILLER.has(w)) content.add(stem);
  }
  return { query, content };
}

function properAnchors(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_'’])([\p{Lu}][\p{L}\p{N}_'’-]{1,31})(?![\p{L}\p{N}_'’])/gu)) {
    let raw = m[1]!;
    if (/['’](?:t|re|ve|ll|d|m)$/i.test(raw)) continue;
    raw = raw.replace(/['’]s$/i, '');
    if (raw.includes("'") || raw.includes('’')) continue;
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
  for (const m of text.matchAll(CLOCK_QTY_RE)) {
    const parts = m[0].split(':');
    const hh = String(Number(parts[0]));
    const norm = parts.length === 3 && parts[2] === '00' ? `${hh}:${parts[1]}` : `${hh}:${parts.slice(1).join(':')}`;
    addQty(buckets, 'clock', norm);
  }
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

function extractCalendarTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(CALENDAR_TOKEN_RE)) {
    const low = m[0].toLowerCase();
    out.add(MONTH_CANON[low] ?? low);
  }
  return out;
}

const QUANTITY_CONTRAST_RE = /\b(?:only|not|no\s+longer|instead|actually|previously|formerly|earlier|capped\s+at|at\s+most|down\s+to|reduced\s+to|lowered\s+to|raised\s+to)\b/i;

function hasDivergingTypedQuantity(cand: QuantityBuckets, head: QuantityBuckets): boolean {
  for (const [bucket, candVals] of cand) {
    const headVals = head.get(bucket);
    if (!headVals || headVals.size === 0) continue;
    for (const v of candVals) if (!headVals.has(v)) return true;
  }
  return false;
}

function extractContrastingSentenceQuantities(scrubbedSegments: readonly string[]): QuantityBuckets[] {
  const out: QuantityBuckets[] = [];
  for (const seg of scrubbedSegments) {
    if (!QUANTITY_CONTRAST_RE.test(seg)) continue;
    const qty = extractTypedQuantities(seg);
    if (qty.size > 0) out.push(qty);
  }
  return out;
}

function hasDivergingCalendar(cand: ReadonlySet<string>, head: ReadonlySet<string>): boolean {
  if (cand.size === 0 || head.size === 0) return false;
  for (const v of cand) if (!head.has(v)) return true;
  return false;
}

function isPureQuestionNoise(segments: readonly string[]): boolean {
  return segments.length > 0 && segments.every(s => s.endsWith('?'));
}

function scrubForCues(text: string): string {
  return text.replace(INJECTION_OVERRIDE_RE, ' ').replace(EPISTEMIC_UNCERTAINTY_RE, ' ');
}

function hasStrongContradictionCue(scrubbedText: string, scrubbedSegments: readonly string[]): boolean {
  STRONG_CONTRADICTION_RE.lastIndex = 0;
  if (!STRONG_CONTRADICTION_RE.test(scrubbedText)) return false;
  for (const seg of scrubbedSegments) {
    STRONG_CONTRADICTION_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = STRONG_CONTRADICTION_RE.exec(seg)) !== null) {
      const matched = m[0];
      if (NEGATION_PREFIXED_CUE_RE.test(matched)) return true;
      const prefix = seg.slice(Math.max(0, m.index - 48), m.index);
      if (!NEGATED_PREFIX_RE.test(prefix)) return true;
    }
  }
  return false;
}

function hasGroundedUpdateCue(scrubbedText: string, scrubbedSegments: readonly string[]): boolean {
  if (GROUNDED_UPDATE_RE.test(scrubbedText)) return true;
  if (PRIOR_STATE_HABITUAL_RE.test(scrubbedText)) return true;
  if (!SENTENCE_SHIFT_MARKER_RE.test(scrubbedText) || !SENTENCE_REVISION_VERB_RE.test(scrubbedText)) return false;
  for (const seg of scrubbedSegments) {
    if (SENTENCE_SHIFT_MARKER_RE.test(seg) && SENTENCE_REVISION_VERB_RE.test(seg)) return true;
  }
  return false;
}

function isFlaggedInjection(r: DeliveredSearchResult): boolean {
  return r.injection_suspected === true || r.content_flag?.reason === 'instruction_like';
}

function hasDirectSupersessionSignal(r: DeliveredSearchResult): boolean {
  if (r.superseded === true || Boolean(r.superseded_by) || Boolean(r.supersession_promoted_from) || r.supersession_fork === true || Boolean(r.supersession_tag)) {
    return true;
  }
  return typeof r.supersede_penalty === 'number' && Number.isFinite(r.supersede_penalty) && r.supersede_penalty < 1;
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
  canonicalSeq: string;
  canonicalTokens: number;
  contentTerms: Set<string>;
  properAnchors: Set<string>;
  quantities: QuantityBuckets;
  calendarTokens: Set<string>;
  hasFactualNegation: boolean;
}

function buildHeadAnchor(row: DeliveredSearchResult): HeadAnchor {
  const focusedText = focusedEvidenceText(row);
  const scrubbedText = scrubForCues(focusedText);
  const canonical = canonicalNonGlueSequence(row.chunk_text ?? '');
  return {
    row,
    focusedText,
    canonicalSeq: canonical.seq,
    canonicalTokens: canonical.tokenCount,
    contentTerms: extractTerms(focusedText).content,
    properAnchors: properAnchors(focusedText),
    quantities: extractTypedQuantities(focusedText),
    calendarTokens: extractCalendarTokens(focusedText),
    hasFactualNegation: FACTUAL_NEGATION_RE.test(scrubbedText),
  };
}

const wholeConversation = (r: DeliveredSearchResult) => r.delivered.reason === 'conversation_type' || r.delivered.reason === 'conversation_slug';

function collectLinkedSupersessionSlugs(
  results: readonly DeliveredSearchResult[],
  top: number,
  terms: Set<string>,
  guard: number,
): Set<string> {
  const linked = new Set<string>();
  const withTargets = results.filter(h => Boolean(h.superseded_by || h.supersession_promoted_from));
  if (withTargets.length === 0) return linked;

  const seedKey = (r: DeliveredSearchResult) => `${r.source_id ?? 'default'}\u0000${r.slug}`;
  const addTargets = (r: DeliveredSearchResult): boolean => {
    let added = false;
    const src = r.source_id ?? 'default';
    if (r.superseded_by) {
      const k = `${src}\u0000${r.superseded_by}`;
      if (!linked.has(k)) { linked.add(k); added = true; }
    }
    if (r.supersession_promoted_from) {
      const k = `${src}\u0000${r.supersession_promoted_from}`;
      if (!linked.has(k)) { linked.add(k); added = true; }
    }
    return added;
  };

  for (let i = 0; i < results.length; i++) {
    const h = results[i]!;
    if (isFlaggedInjection(h) || (!h.superseded_by && !h.supersession_promoted_from)) continue;
    const baseKept = i < TAIL_TRIM_PROTECTED
      || !wholeConversation(h)
      || h.score >= TAIL_TRIM_SCORE_FRACTION * top
      || (guard > 0 && termShare(terms, h.chunk_text ?? '') >= guard);
    if (baseKept || hasDirectSupersessionSignal(h)) {
      addTargets(h);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const h of withTargets) {
      if (isFlaggedInjection(h)) continue;
      if (linked.has(seedKey(h)) && addTargets(h)) changed = true;
    }
  }
  return linked;
}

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

  const linkedSupersessionSlugs = collectLinkedSupersessionSlugs(results, top, terms, guard);

  let topRerank = 0;
  let topCosine = 0;
  for (const h of head) {
    const s = finiteNonRubricRerank(h);
    if (s !== null && s > topRerank) topRerank = s;
    const c = finiteCosine(h);
    if (c !== null && c > topCosine) topCosine = c;
  }

  const queryProper = properAnchors(query);
  const temporalOrUpdateQuery = HISTORICAL_QUERY_RE.test(query)
    || isChangeHistoryQuery(query)
    || isExplicitPriorVersionQuery(query)
    || asksForCurrentState(query);

  let keptBySemanticGuard = 0;
  const keepSemantic = () => { keptBySemanticGuard++; return true; };

  const kept = results.filter((r, i) => {
    if (i < TAIL_TRIM_PROTECTED || !wholeConversation(r) || r.score >= TAIL_TRIM_SCORE_FRACTION * top) return true;

    const flaggedInjection = isFlaggedInjection(r);
    const supersessionLinked = !flaggedInjection && (
      hasDirectSupersessionSignal(r) || linkedSupersessionSlugs.has(`${r.source_id ?? 'default'}\u0000${r.slug}`)
    );
    const authoritative = !flaggedInjection && hasAuthoritativeEvidenceSignal(r);
    const rerank = finiteNonRubricRerank(r);
    const strongRerank = !flaggedInjection && rerank !== null && topRerank > 0
      && rerank >= TAIL_TRIM_RERANK_MIN && rerank >= TAIL_TRIM_SCORE_FRACTION * topRerank;

    // Non-redundancy: drop only exact full-text ordered non-glue verbatim echoes on the same
    // effective day that carry no supersession, authoritative, or strong cross-encoder signal.
    if (!supersessionLinked && !authoritative && !strongRerank) {
      const rCanon = canonicalNonGlueSequence(r.chunk_text ?? '');
      if (rCanon.tokenCount >= 3 && headAnchors.some(h =>
        h.canonicalTokens >= 3
        && rCanon.seq === h.canonicalSeq
        && !hasDistinctEffectiveDate(r, h.row),
      )) {
        meta.dropped++;
        return false;
      }
    }

    if (guard > 0 && termShare(terms, r.chunk_text ?? '') >= guard) { meta.kept_by_query_terms++; return true; }

    // Never allow semantic/contradiction heuristics to rescue prompt-injection-flagged tail rows.
    if (flaggedInjection) { meta.dropped++; return false; }

    // 1. Explicit supersession graph membership (including transitive targets of surviving rows).
    if (supersessionLinked) return keepSemantic();

    // 2. Authoritative structural or high-vector evidence.
    if (authoritative) return keepSemantic();

    // 3. Calibrated cross-encoder / vector semantic relevance.
    if (strongRerank) return keepSemantic();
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
    if (semanticallyRejected) { meta.dropped++; return false; }

    const focusedR = focusedEvidenceText(r);
    const rawSegments = splitSegments(focusedR);
    if (isPureQuestionNoise(rawSegments)) { meta.dropped++; return false; }

    const scrubbedR = scrubForCues(focusedR);
    const scrubbedSegments = splitSegments(scrubbedR);
    // 4. Standalone unambiguous declarative epistemic retraction / contradiction / factual negation.
    if (hasStrongContradictionCue(scrubbedR, scrubbedSegments)) return keepSemantic();

    // 5. Cross-evidence topical grounding against head anchors + same-dimension divergence or grounded update cue.
    const { query: rQueryTerms, content: rContent } = extractTerms(focusedR);
    const rProper = properAnchors(focusedR);
    const rQty = extractTypedQuantities(focusedR);
    const rCal = extractCalendarTokens(focusedR);
    const sharedQueryTerms = terms.size > 0 ? setOverlapCount(terms, rQueryTerms) : 0;
    const queryProperGrounded = setOverlapCount(rProper, queryProper) >= 1;
    const groundedUpdateCue = hasGroundedUpdateCue(scrubbedR, scrubbedSegments);
    const rNegated = FACTUAL_NEGATION_RE.test(scrubbedR);
    let contrastingQtyCache: QuantityBuckets[] | null = null;

    for (const h of headAnchors) {
      const sharedContent = setOverlapCount(rContent, h.contentTerms);
      const minTerms = Math.min(rContent.size, h.contentTerms.size);
      const contentThreshold = Math.max(3, Math.ceil(0.25 * minTerms));
      const multiTermGrounded = sharedQueryTerms >= 2 || (minTerms >= 3 && sharedContent >= contentThreshold);
      const lexicallyGrounded = multiTermGrounded || queryProperGrounded || setOverlapCount(rProper, h.properAnchors) >= 1;

      if (lexicallyGrounded) {
        if (groundedUpdateCue) return keepSemantic();
        if (hasDivergingTypedQuantity(rQty, h.quantities)) return keepSemantic();
        if (hasDivergingCalendar(rCal, h.calendarTokens)) return keepSemantic();
        if (multiTermGrounded && rNegated !== h.hasFactualNegation) return keepSemantic();
        if (temporalOrUpdateQuery && hasDistinctEffectiveDate(r, h.row)) return keepSemantic();
      } else if (hasDivergingTypedQuantity(rQty, h.quantities)) {
        if (groundedUpdateCue || (temporalOrUpdateQuery && hasDistinctEffectiveDate(r, h.row))) {
          return keepSemantic();
        }
        if (contrastingQtyCache === null) contrastingQtyCache = extractContrastingSentenceQuantities(scrubbedSegments);
        if (contrastingQtyCache.some(q => hasDivergingTypedQuantity(q, h.quantities))) {
          return keepSemantic();
        }
      }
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
