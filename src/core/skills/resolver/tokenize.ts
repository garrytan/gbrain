/**
 * The skill resolver's word rule, shared with `scoreSkillMatch`
 * (src/core/skill-catalog.ts), which keeps its own stopword list so
 * `list_skills` ranks exactly as before.
 *
 * `splitWords` is the Unicode split both rankers use: lowercase, then cut on
 * every run that is not a letter or a number. `lexTerms` (gbrain-skill-lex-v2)
 * adds CamelCase sub-token splitting for mixed-case identifiers, iterative
 * morphological suffix stripping with consonant undoubling (so running/run,
 * shipping/ship, summarizing/summarize, reminders/remind and weekly/week
 * match), and preserves non-plural -s terms (news, status, postgres, redis).
 * CJK runs become overlapping bigrams (a lone CJK character stays a unigram).
 * `queryTerms` layers high-precision, zero-network conversational intent
 * expansions at a reduced weight on top of the direct query terms.
 *
 * Leaf module: no imports beyond the CJK ranges.
 */
import { CJK_SLUG_CHARS } from '../../cjk.ts';

export const TOKENIZER_ID = 'gbrain-skill-lex-v2';

const WORD_SPLIT = /[^\p{L}\p{N}]+/u;
const HAS_CJK = new RegExp(`[${CJK_SLUG_CHARS}]`);
const CJK_SEGMENTS = new RegExp(`[${CJK_SLUG_CHARS}]+|[^${CJK_SLUG_CHARS}]+`, 'g');
const ASCII_ALNUM = /^[A-Za-z0-9]+$/;
const PLURAL_ALLCAPS = /^[A-Z]{2,}s$/;
const CAMEL_PARTS = /[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+|\d+/g;
const HAS_LOWER = /[a-z]/;
const HAS_UPPER = /[A-Z]/;

/** Lowercased pieces between non-letter, non-number runs (empty pieces included). */
export function splitWords(text: string): string[] {
  return text.toLowerCase().split(WORD_SPLIT);
}

export const STOPWORDS: ReadonlySet<string> = new Set(('a an the and or of to for in on at by with my me is it be this that from as are was were i you your we our us can could ' +
  'would should will do does did have has had not no so if then than but about into over up out what which who how when where why please just also any all ' +
  'some them they their there here its am been being after before without within between through during very really much more most each every other another ' +
  'let might must shall onto').split(' '));

const NON_PLURAL_S_WORDS: ReadonlySet<string> = new Set([
  'news', 'status', 'alias', 'canvas', 'focus', 'bonus', 'virus', 'atlas', 'lens',
  'axis', 'basis', 'analysis', 'gas', 'bus', 'plus', 'macos', 'devops', 'postgres',
  'redis', 'kubernetes', 'cypress', 'pandas', 'cors', 'unix',
]);
const UNDOUBLING_SUFFIXES: ReadonlySet<string> = new Set(['ing', 'ed']);
const KEPT_DOUBLE_CONSONANTS: ReadonlySet<string> = new Set(['l', 's', 'f', 'z']);

function undoubleFinalConsonant(token: string): string {
  const last = token.at(-1);
  if (!last || last !== token.at(-2) || KEPT_DOUBLE_CONSONANTS.has(last) || 'aeiou'.includes(last) || token.length <= 3) return token;
  return token.slice(0, -1);
}

function stripOneSuffix(token: string): string {
  if (token.length <= 3 || NON_PLURAL_S_WORDS.has(token)) return token;
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith('ily')) return `${token.slice(0, -3)}y`;
  for (const suffix of ['ing', 'ed', 'ly', 'es', 's', 'e'] as const) {
    if (!token.endsWith(suffix) || token.length - suffix.length < 3) continue;
    if (suffix === 's' && /(ss|us|is)$/.test(token)) continue;
    if (suffix === 'e' && token.endsWith('ee')) continue;
    if (suffix === 'es' && !/(s|x|z|ch|sh)es$/.test(token)) continue;
    const stripped = token.slice(0, -suffix.length);
    return UNDOUBLING_SUFFIXES.has(suffix) ? undoubleFinalConsonant(stripped) : stripped;
  }
  return token;
}

export function stem(w: string): string {
  let cur = w;
  for (let pass = 0; pass < 3; pass++) {
    const next = stripOneSuffix(cur);
    if (next === cur) return cur;
    cur = next;
  }
  return cur;
}

function pushWord(out: string[], w: string): string | null {
  if (w.length < 2 || STOPWORDS.has(w)) return null;
  const s = stem(w);
  out.push(s);
  return s;
}

function pushRawWord(out: string[], raw: string, wholeOut?: string[], rawWholeOut?: string[]): void {
  const lower = raw.toLowerCase();
  const whole = pushWord(out, lower);
  if (whole) {
    if (wholeOut) wholeOut.push(whole);
    if (rawWholeOut) rawWholeOut.push(lower);
  }
  if (PLURAL_ALLCAPS.test(raw)) {
    const singular = raw.slice(0, -1).toLowerCase();
    if (singular.length >= 2 && !STOPWORDS.has(singular)) {
      const singStem = stem(singular);
      if (singStem !== whole) {
        out.push(singStem);
        if (wholeOut) wholeOut.push(singStem);
      }
    }
    return;
  }
  if (ASCII_ALNUM.test(raw) && HAS_LOWER.test(raw) && HAS_UPPER.test(raw)) {
    const parts = raw.match(CAMEL_PARTS);
    if (parts && parts.length >= 2) {
      for (const p of parts) {
        const pl = p.toLowerCase();
        if (pl.length < 2 || STOPWORDS.has(pl)) continue;
        const ps = stem(pl);
        if (ps !== whole) out.push(ps);
      }
    }
  }
}

function lexWithWhole(text: string, wholeOut?: string[], rawWholeOut?: string[]): string[] {
  const out: string[] = [];
  for (const piece of text.split(WORD_SPLIT)) {
    if (!piece) continue;
    if (!HAS_CJK.test(piece)) { pushRawWord(out, piece, wholeOut, rawWholeOut); continue; }
    for (const seg of piece.match(CJK_SEGMENTS) ?? []) {
      if (!HAS_CJK.test(seg)) { pushRawWord(out, seg, wholeOut, rawWholeOut); continue; }
      if (seg.length === 1) { out.push(seg); if (wholeOut) wholeOut.push(seg); if (rawWholeOut) rawWholeOut.push(seg); continue; }
      for (let i = 0; i + 1 < seg.length; i++) {
        const bi = seg.slice(i, i + 2);
        out.push(bi);
        if (wholeOut) wholeOut.push(bi);
        if (rawWholeOut) rawWholeOut.push(bi);
      }
    }
  }
  return out;
}

/** BM25F terms of a text, in order (duplicates kept). */
export function lexTerms(text: string): string[] {
  return lexWithWhole(text);
}

export interface QueryTerm { term: string; weight: number; direct: boolean; expandedFrom?: readonly string[] }

export const EXPANSION_WEIGHT = 0.55;

/** One-way colloquial/abbreviation to canonical skill-vocabulary intent expansions (zero network, deterministic). */
const QUERY_EXPANSIONS: ReadonlyArray<{ triggers: readonly string[]; rawTriggers?: readonly string[]; add: readonly string[] }> = [
  { triggers: ['google', 'lookup'], add: ['search', 'web'] },
  { triggers: ['weather', 'news', 'price', 'pricing'], add: ['search', 'web'] },
  { triggers: ['link', 'webpage', 'website', 'article'], add: ['url', 'fetch', 'web'] },
  { triggers: ['remember', 'forgot', 'previously'], add: ['memory', 'recall'] },
  { triggers: ['remind', 'reminder'], add: ['schedule', 'reminder', 'cron'] },
  { triggers: ['photo', 'picture'], rawTriggers: ['meme', 'memes'], add: ['image', 'screenshot'] },
  { triggers: ['voice'], rawTriggers: ['recording', 'recordings'], add: ['audio', 'speech', 'transcribe'] },
  { triggers: ['bash', 'terminal'], add: ['shell', 'exec', 'command'] },
  { triggers: ['inbox', 'mail', 'gmail', 'unread'], add: ['email', 'inbox'] },
  { triggers: ['appointment', 'invite', 'standup'], add: ['calendar', 'meeting'] },
  { triggers: ['prep', 'recap', 'tldr'], rawTriggers: ['briefing', 'briefings'], add: ['prepare', 'summary', 'digest'] },
  { triggers: ['pr', 'diff'], add: ['pull', 'github', 'review'] },
  { triggers: ['todo', 'checklist'], add: ['task'] },
  { triggers: ['rollout', 'ship'], add: ['deploy'] },
  { triggers: ['outage', 'crash', 'stacktrace', 'traceback'], add: ['incident', 'error', 'debug'] },
  { triggers: ['ssl', 'cert'], add: ['tls', 'certificate'] },
  { triggers: ['snapshot'], add: ['backup'] },
];

const STEMMED_EXPANSIONS = QUERY_EXPANSIONS.map(g => ({
  triggers: new Set(g.triggers.map(stem)),
  rawTriggers: new Set(g.rawTriggers ?? []),
  add: [...new Set(g.add.map(stem))],
}));

/** Unique query terms in first-occurrence order: direct terms at weight 1, intent expansions (matched on whole direct tokens only) at EXPANSION_WEIGHT. */
export function queryTerms(text: string): QueryTerm[] {
  const byTerm = new Map<string, QueryTerm>();
  const wholeTerms: string[] = [];
  const rawWholeTerms: string[] = [];
  for (const t of lexWithWhole(text, wholeTerms, rawWholeTerms)) {
    if (!byTerm.has(t)) byTerm.set(t, { term: t, weight: 1, direct: true });
  }
  if (byTerm.size === 0) return [];
  const wholeSet = new Set(wholeTerms);
  const rawWholeSet = new Set(rawWholeTerms);
  const expFrom = new Map<string, Set<string>>();
  for (const g of STEMMED_EXPANSIONS) {
    const parents: string[] = [];
    for (const trig of g.triggers) if (wholeSet.has(trig)) parents.push(trig);
    for (const trig of g.rawTriggers) if (rawWholeSet.has(trig)) { const s = stem(trig); if (!parents.includes(s)) parents.push(s); }
    if (parents.length === 0) continue;
    for (const a of g.add) {
      const prev = byTerm.get(a);
      if (!prev) {
        const set = new Set(parents);
        expFrom.set(a, set);
        byTerm.set(a, { term: a, weight: EXPANSION_WEIGHT, direct: false });
      } else if (!prev.direct) {
        const set = expFrom.get(a)!;
        for (const p of parents) set.add(p);
      }
    }
  }
  for (const [a, set] of expFrom) byTerm.get(a)!.expandedFrom = [...set];
  return [...byTerm.values()];
}
