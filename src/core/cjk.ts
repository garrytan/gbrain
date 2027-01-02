/**
 * Shared CJK (Chinese / Japanese / Korean) detection and handling primitives.
 *
 * Replaces the inline copy in `src/core/search/expansion.ts:58` and provides
 * a single source of truth for every downstream caller: slug grammar, chunker
 * word-counting, chunker delimiters, PGLite keyword fallback.
 *
 * Scope: BMP-only Unicode ranges that cover ~99% of real CJK content:
 *   - Han (CJK Unified Ideographs): U+4E00–U+9FFF
 *   - Hiragana: U+3040–U+309F
 *   - Katakana: U+30A0–U+30FF
 *   - Hangul Syllables: U+AC00–U+D7AF
 *
 * Out of scope (v0.32.7): Han extensions A/B/C, halfwidth katakana,
 * compatibility ideographs, compatibility Jamo, iteration marks (々/〇).
 * Filed as v0.33+ follow-up.
 */

export const CJK_SLUG_CHARS = '一-鿿぀-ゟ゠-ヿ가-힯';

export const CJK_RANGES_REGEX = new RegExp(`[${CJK_SLUG_CHARS}]`);

/**
 * Slug "word" character class (#3417): every script's letters, not just
 * Latin + CJK. Unicode property escapes — REQUIRES the `u` flag on any
 * regex composed from this string (without `u`, `\p{Ll}` silently matches
 * the literal chars `p`, `L`, `l`, `{`, `}`).
 *
 *   \p{Ll} lowercase letters (a-z, Cyrillic/Greek lowercase, đ, …)
 *   \p{Lm} modifier letters
 *   \p{Lo} caseless-script letters (Hebrew, Arabic, Thai, CJK, Devanagari, …)
 *   \p{M}  combining marks that survive the Latin accent-strip pass
 *          (Hebrew niqqud, Arabic harakat, Thai/Devanagari vowel signs)
 *   \p{N}  numbers (0-9, Arabic-Indic digits, …)
 *
 * Uppercase (\p{Lu}/\p{Lt}) is deliberately excluded: slugifySegment()
 * lowercases before filtering, so validators stay lowercase-canonical.
 *
 * Distinct from CJK_SLUG_CHARS above, which also drives the
 * countCJKAwareWords density heuristic — do NOT merge the two, or slug
 * grammar changes silently change chunking behavior.
 */
export const SLUG_WORD_CHARS = '\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}\\p{N}';

/**
 * Unicode variation selectors (emoji VS1–VS16 U+FE00–FE0F, ideographic IVS
 * U+E0100–E01EF): Mn-category invisibles that survive the \p{M} keep above.
 * Both slug grammars — `sync.ts:slugifySegment` and its #4855 twin
 * `link-extraction.ts:normalizeBasename` — strip them so an emoji folder name
 * written with VS16 lands on the clean slug and its `[[wikilink]]` resolves.
 */
export const SLUG_VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;

/**
 * Page-slug segment grammar (no anchors): word-char lead, then word-char or
 * hyphen continuation. Single source for validatePageSlug (operations.ts),
 * SlugRegistry's SLUG_RE, and the dream-cycle SUMMARY_SLUG_RE so every slug
 * validator shares one grammar (#738). Compose with the `u` flag — see
 * SLUG_WORD_CHARS.
 */
export const PAGE_SLUG_SEG = `[${SLUG_WORD_CHARS}][${SLUG_WORD_CHARS}\\-]*`;

export const CJK_SENTENCE_DELIMITERS = ['。', '！', '？']; // 。！？
export const CJK_CLAUSE_DELIMITERS = ['；', '：', '，', '、']; // ；：，、

/**
 * Density threshold for switching word-count strategy. Below this CJK char
 * density, a doc is treated as Latin-mostly and stays whitespace-tokenized
 * (so a 5000-word English doc with one Japanese term doesn't get char-counted
 * and over-split). At or above, it's CJK-mostly.
 */
export const CJK_DENSITY_THRESHOLD = 0.30;

export function hasCJK(s: string): boolean {
  return CJK_RANGES_REGEX.test(s);
}

/**
 * CJK-aware "word" count. CJK languages aren't whitespace-tokenized, so a
 * paragraph of Chinese collapses to 1 word under /\S+/g and downstream chunkers
 * never split it (the 8192-token OpenAI embedding limit then rejects the chunk).
 *
 * Heuristic (per codex outside-voice C13): switch on CJK character density,
 * not mere presence. Below CJK_DENSITY_THRESHOLD the doc is Latin-dominant
 * and whitespace tokens are the right unit; at or above it's CJK-dominant
 * and char count is the right unit.
 */
export function countCJKAwareWords(s: string): number {
  if (s.length === 0) return 0;
  return wordCountOf(wordStats(s));
}

/**
 * The ONE density test behind countCJKAwareWords: true when CJK chars make
 * up at least CJK_DENSITY_THRESHOLD of the non-whitespace chars. Callers
 * that need to branch on "would countCJKAwareWords count chars here?" (the
 * chunker's overlap extractor) route through this so the two cannot drift.
 */
export function isCJKDominant(s: string): boolean {
  return statsAreCJKDominant(wordStats(s));
}

/**
 * Everything countCJKAwareWords needs, gathered in one pass over UTF-16
 * code units: non-whitespace units, BMP CJK units (the CJK_SLUG_CHARS
 * ranges), and `/\S+/g` runs. The first/last flags let two adjacent
 * strings' stats combine in O(1) (concatWordStats), so a caller that grows
 * a string piece by piece never recounts it.
 */
export interface WordStats {
  length: number;
  nonWhitespace: number;
  cjk: number;
  runs: number;
  startsNonWhitespace: boolean;
  endsNonWhitespace: boolean;
}

const CJK_UNIT_RANGES: ReadonlyArray<readonly [number, number]> = Array.from(
  CJK_SLUG_CHARS.matchAll(/(.)-(.)/g),
  m => [m[1]!.charCodeAt(0), m[2]!.charCodeAt(0)] as const,
);

const CJK_UNIT_MIN = Math.min(...CJK_UNIT_RANGES.map(([lo]) => lo));

function isCJKUnit(c: number): boolean {
  if (c < CJK_UNIT_MIN) return false;
  for (const [lo, hi] of CJK_UNIT_RANGES) if (c >= lo && c <= hi) return true;
  return false;
}

/** Exactly the code units JavaScript's `\s` matches. */
function isWhitespaceUnit(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d);
  if (c < 0xa0) return false;
  return c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a)
    || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f
    || c === 0x3000 || c === 0xfeff;
}

export function wordStats(s: string): WordStats {
  let nonWhitespace = 0;
  let cjk = 0;
  let runs = 0;
  let prevNonWhitespace = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (isWhitespaceUnit(c)) {
      prevNonWhitespace = false;
      continue;
    }
    nonWhitespace++;
    if (isCJKUnit(c)) cjk++;
    if (!prevNonWhitespace) runs++;
    prevNonWhitespace = true;
  }
  return {
    length: s.length,
    nonWhitespace,
    cjk,
    runs,
    startsNonWhitespace: s.length > 0 && !isWhitespaceUnit(s.charCodeAt(0)),
    endsNonWhitespace: prevNonWhitespace,
  };
}

/** Stats of `a + b` from the stats of `a` and `b`. */
export function concatWordStats(a: WordStats, b: WordStats): WordStats {
  return {
    length: a.length + b.length,
    nonWhitespace: a.nonWhitespace + b.nonWhitespace,
    cjk: a.cjk + b.cjk,
    runs: a.runs + b.runs - (a.endsNonWhitespace && b.startsNonWhitespace ? 1 : 0),
    startsNonWhitespace: a.length === 0 ? b.startsNonWhitespace : a.startsNonWhitespace,
    endsNonWhitespace: b.length === 0 ? a.endsNonWhitespace : b.endsNonWhitespace,
  };
}

export function statsAreCJKDominant(st: WordStats): boolean {
  if (st.nonWhitespace === 0) return false;
  return st.cjk / st.nonWhitespace >= CJK_DENSITY_THRESHOLD;
}

/** countCJKAwareWords of the string the stats describe. */
export function wordCountOf(st: WordStats): number {
  return statsAreCJKDominant(st) ? st.nonWhitespace : st.runs;
}

/**
 * LIKE-pattern escape for PGLite/Postgres `ILIKE ... ESCAPE '\'`.
 * Must escape backslash FIRST so the introduced backslashes aren't double-escaped.
 */
export function escapeLikePattern(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * Splits a CJK query into distinct, non-empty whitespace-delimited terms.
 *
 * In Korean and Japanese, word order is flexible and particles attach to nouns,
 * so the same fact or search intent frequently appears in varying token sequences
 * (e.g. "김대리 미팅" vs "미팅 김대리"). Splitting into individual terms allows
 * multi-term conjunction (AND matching) across chunk text regardless of word order.
 *
 * Returns deduplicated terms preserving the original order of appearance.
 */
export function splitCJKQueryTerms(query: string): string[] {
  const terms = query.split(/\s+/).filter(t => t.length > 0);
  return Array.from(new Set(terms));
}


/**
 * Korean postpositions (조사), longest first so `endsWith` takes the longest
 * particle ("에서" before "에"/"서", "으로" before "로").
 */
const KO_PARTICLES: readonly string[] = [
  '에서는', '에게서', '으로는', '으로서',
  '에서', '에게', '한테', '까지', '부터', '보다', '처럼', '마다',
  '조차', '라도', '이나', '으로', '로서',
  '은', '는', '이', '가', '을', '를', '에', '의', '로', '와', '과', '도', '만',
];

/** One-syllable stems ("회의" → "회") match almost everything, so a stem keeps 2+ characters. */
const KO_MIN_STEM_LENGTH = 2;

/**
 * The noun stem of a Korean term with a trailing particle ("혈당에서" →
 * "혈당"), or the term unchanged. Korean attaches particles to the noun, so
 * the substring match would otherwise miss a page that says "혈당 수치". The
 * stem is a substring of the inflected form, so matching the stem alone
 * covers both spellings. Stripping is lexical (고양이 → 고양), which only
 * widens a fallback match.
 */
export function stripKoreanParticle(term: string): string {
  for (const p of KO_PARTICLES) {
    if (term.length - p.length >= KO_MIN_STEM_LENGTH && term.endsWith(p)) return term.slice(0, -p.length);
    if (term.endsWith(p)) return term;
  }
  return term;
}

/**
 * #10417: what a CJK keyword query requires, as OR-ed alternatives of AND-ed
 * substrings, with the operators and precedence the non-CJK branch's
 * websearch_to_tsquery honors (`a OR b c` is `a | (b & c)`). A double-quoted
 * phrase is one exact substring (particles kept; an unclosed quote runs to the
 * end of the query), `OR` in any case between two items starts the next
 * alternative, a dangling `OR` is dropped, and every other whitespace-split
 * word is one more required substring with its Korean particle stripped.
 * Quote characters never reach a pattern. The count, the keyword pages and the
 * chunk search all read this, so a count never disagrees with the rows.
 */
export function cjkMatchGroups(query: string): string[][] {
  const seen = new Set<string>();
  return cjkMatchAlternatives(query).map(alt => alt.terms).filter(terms => {
    const key = JSON.stringify([...terms].sort());
    return !seen.has(key) && !!seen.add(key);
  });
}

/**
 * cjkMatchGroups with the quoted phrases of each alternative (GST-4037): the any-term fallback relaxes only an
 * alternative's unquoted words, so a chunk it returns always holds every quoted phrase of the alternative it matched.
 * Alternatives with the same words but different quotes relax differently, so both are kept.
 */
export function cjkMatchAlternatives(query: string): Array<{ terms: string[]; phrases: string[] }> {
  const items: Array<{ term: string; quoted: boolean } | 'OR'> = [];
  for (const [, quoted, word] of query.matchAll(/"([^"]*)(?:"|$)|([^\s"]+)/g)) {
    if (quoted !== undefined) { const phrase = quoted.trim(); if (phrase) items.push({ term: phrase, quoted: true }); }
    else if (word!.toUpperCase() === 'OR') items.push('OR');
    else items.push({ term: stripKoreanParticle(word!), quoted: false });
  }
  const alternatives: Array<Array<{ term: string; quoted: boolean }>> = [[]];
  for (const item of items) {
    if (item !== 'OR') alternatives[alternatives.length - 1]!.push(item);
    else if (alternatives[alternatives.length - 1]!.length) alternatives.push([]);
  }
  const seen = new Set<string>();
  return alternatives.filter(group => group.length).map(group => ({
    terms: Array.from(new Set(group.map(item => item.term))),
    phrases: Array.from(new Set(group.filter(item => item.quoted).map(item => item.term))),
  })).filter(({ terms, phrases }) => {
    const key = JSON.stringify([[...terms].sort(), [...phrases].sort()]);
    return !seen.has(key) && !!seen.add(key);
  });
}

/** Every substring cjkMatchGroups names (one alternative is the old strict AND), deduplicated in order: ranking and the any-term fallback read it. */
export function cjkMatchTerms(query: string): string[] {
  return Array.from(new Set(cjkMatchGroups(query).flat()));
}

let zhSegmenter: Intl.Segmenter | undefined;
// A question mark is optional in chat. Also recognize a request like 告诉我明天的会议时间.
const ZH_QUESTION = /[?？]|[为為]?[什甚][么麼](?:[时時]候)?|怎[么麼样樣]|如何|(?:[还還]有)?多少|(?:需?要)?多久|哪一?[个個里裡些天年月位家儿兒次种種]|哪一|何[时時地处處]|[为為]何|[几幾][点點年月天日]|[谁誰]|[吗嗎哪呢](?=[?？]?$)|^(?:[请請][问問]|告[诉訴]我|[查找搜]一下)/u;

const ZH_PARTICLE = /[了的在是有与及于於到被把]/u;
const ZH_MODIFIER = /^(?:是否|[现現]在)$/u;

/** A note about 现在 alone cannot answer 现在的汇率是多少. */
export function chineseQuestionAnchors(words: string[]): string[] {
  return words.filter(word => !ZH_MODIFIER.test(word));
}

function chineseRuns(text: string, segmenter: Intl.Segmenter): string[] {
  if (!ZH_PARTICLE.test(text)) return [text];
  const runs: string[] = [];
  let start = 0;
  // Protect compounds before splitting on connectors. An internal 的 in
  // 目的地 belongs to the word. At an edge ICU also joins particles to
  // adjacent words (它的, 是用), which would count them toward the minimum.
  for (const { segment, index } of segmenter.segment(text)) {
    const modifier = segment === '是否' || (index === 0 && ZH_MODIFIER.test(segment));
    const subject = index === 0 && /^[有到在]./u.test(segment);
    const compound = ZH_PARTICLE.test(segment.slice(1, -1));
    if (!modifier && !subject && !compound) continue;
    if (!modifier && ZH_PARTICLE.test(segment.at(-1)!)) continue;
    runs.push(...text.slice(start, index).split(ZH_PARTICLE), segment);
    start = index + segment.length;
  }
  const tail = text.slice(start);
  // ICU splits the short predicate in 是否有货 and 是否到货 into single characters.
  if (/^[还還]?[有到在][一-鿿]$/u.test(tail) && !ZH_PARTICLE.test(tail.at(-1)!)) runs.push(tail.slice(-2));
  else runs.push(...tail.split(ZH_PARTICLE));
  return runs;
}

/**
 * #13824: only relax a single unquoted Chinese question. Return literal
 * substrings so the retry always includes the strict hits. Bound the number
 * of scans and never search for a single character or expand a bare name.
 */
export function chineseQuestionWords(query: string): string[] {
  if (query.length > 256 || !/[一-鿿]/u.test(query)
    || /[\s"“”＂_\\/:\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(query)) return [];
  const parts = query.split(ZH_QUESTION);
  if (parts.length === 1 && !query.startsWith('是否')) return [];
  const words = new Set<string>();
  zhSegmenter ??= new Intl.Segmenter('zh', { granularity: 'word' });
  const segmenter = zhSegmenter;
  // Keep percentages intact so 20% cannot pick up 200 in the substring scan.
  const runs = parts.flatMap(part => part.split(/(\d+(?:\.\d+)?[%％])|[^一-鿿a-zA-Z0-9]/u))
    .filter(Boolean).flatMap(run => chineseRuns(run, segmenter));
  for (const run of runs) {
    if (!run || run.length < 2) continue;
    // A short name is one vote. Counting both 服务费 and 服务 would
    // let a page match the two-word floor with just one mention.
    if (run.length <= 3 || /[%％]$/.test(run)) {
      words.add(run);
      continue;
    }
    // Keep adjacent singletons together when ICU splits an unfamiliar word (复盘).
    let previous = '';
    for (const { segment } of segmenter.segment(run)) {
      if (segment.length > 1) words.add(segment);
      else if (previous) words.add(previous + segment);
      previous = segment.length === 1 ? segment : '';
    }
  }
  const terms = [...words].sort((a, b) => b.length - a.length);
  const anchors = chineseQuestionAnchors(terms);
  // With one subject, 现在 can break a tie between two rates. With more,
  // 现在 + 公园 must not outrank 公园 + 门票. Never retry on modifiers alone.
  return (anchors.length === 1 ? terms : anchors).slice(0, 6);
}
