/**
 * Zero-DB structural/proper-noun discriminator guard and pure Fellegi-Sunter
 * corpus-IDF veto predicate for near-duplicate fact deduplication (sb2-02,
 * GST-5459).
 *
 * Design attribution (Apache-2.0): inspired by the asymmetric rare-token
 * veto concept in `thedotmack/claude-mem` @ `b1887292`
 * (`src/services/dedup/idfVeto.ts`, `nearDuplicate.ts`, `idf.ts`).
 * Implemented cleanly in gbrain-native TypeScript for GBrain's cosine dedup,
 * untyped consolidation, and shadow-measurement lanes.
 */

export const DEDUP_VETO_KEY = 'facts.dedup_veto';

export type DedupVetoMode = 'on' | 'shadow' | 'off';

export type DedupVetoReason = 'symbol' | 'structural' | 'proper_noun' | 'rare_word';

export interface DedupVetoResult {
  vetoed: boolean;
  reason: DedupVetoReason | null;
  tokens: string[];
}

export interface DedupVetoReasonCounts {
  symbol: number;
  structural: number;
  proper_noun: number;
  rare_word: number;
}

export function emptyDedupVetoReasonCounts(): DedupVetoReasonCounts {
  return { symbol: 0, structural: 0, proper_noun: 0, rare_word: 0 };
}

export interface CorpusDfLookup {
  /** Total active facts in the scoped corpus. */
  docCount: number;
  /** Document frequency for a normalized lowercase token (0 if unseen). */
  df(token: string): number;
}

export interface DedupVetoContext {
  /** 'on' (default): block + record; 'shadow': record only; 'off': skip veto. */
  mode?: DedupVetoMode;
  /** Optional Tier B corpus-DF provider (unused in Step 1; eval-gated Step 2). */
  dfLookup?: CorpusDfLookup;
  /** Optional telemetry callback fired only when the veto itself triggers. */
  onVeto?: (result: DedupVetoResult) => void;
}

export interface VetoToken {
  raw: string;
  lower: string;
  index: number;
  afterSentenceEnd: boolean;
}

export const DEFAULT_MAX_DF = 2;
export const DEFAULT_MIN_CORPUS_N = 50;

const LEADING_WRAPPERS = /^[([{"'‘“«]+/;
const TRAILING_WRAPPER_CHARS = '.,;:!?()\]}"\'’”»';
const TRAILING_CLOSER_CHARS = ')\]}"\'’”»';
const OPERAND_TRAILING_CHARS = '.,;:!?\]}"\'’”»';
const SENTENCE_END_CHARS = '.!?:;—';

function trimTrailingChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end--;
  return end === s.length ? s : s.slice(0, end);
}

const UPPER_ACRONYM_RE = /^[A-Z]{2,}[0-9]*$/;
const IGNORED_UPPER_ACRONYMS = new Set(['OK', 'AM', 'PM']);
const SLOT_LABEL_RE = /^(?:[A-Z]|II|III|IV|VI|VII|VIII|IX)$/;
const PROPER_NOUN_WORD_RE = /^\p{Lu}\p{Ll}+$/u;
const POSSESSIVE_SUFFIX_RE = /['’]s$/;
const INTERNAL_CAMEL_RE = /[a-z][A-Z]/;

const SLASH_PROSE_EXCLUSIONS = new Set([
  'and/or', 'either/or', 'w/', 'w/o', 'n/a', 'c/o', 'he/she', 'him/her', 'his/her',
]);
const SLASH_DATE_OR_FRACTION_RE = /^\d{1,4}\/\d{1,2}(?:\/\d{1,4})?$/;
const HYPHEN_DATE_RE = /^\d{1,4}-\d{1,2}(?:-\d{1,4})?$/;
const SIGNED_NUMBER_RE = /^[+-]\d/;
const PLAIN_DECIMAL_RE = /^[+-]?\d+\.\d+$/;
const CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|sql|json|yaml|yml|toml|md|conf)$/i;
const DOT_PREFIX_TECH_RE = /^\.[A-Za-z][A-Za-z0-9]*$/;
const DOTTED_CONFIG_KEY_RE = /^[a-z][a-z0-9_-]+(?:\.[a-z][a-z0-9_-]+)+$/;
const PATH_OR_SYMBOL_MARKER_RE = /[\\/_+#@]|::/;

const TECH_HYPHEN_SEGMENTS = new Set([
  'api', 'plugin', 'cli', 'sdk', 'svc', 'db', 'worker', 'proxy', 'mcp', 'core',
]);

const ENGLISH_MULTI_HYPHEN_IDIOMS = new Set([
  'up-to-date', 'out-of-date', 'day-to-day', 'end-to-end', 'face-to-face',
  'one-on-one', 'step-by-step', 'back-to-back', 'year-over-year', 'month-over-month',
  'week-over-week', 'go-to-market', 'word-for-word', 'side-by-side', 'head-to-head',
  'door-to-door', 'hand-in-hand', 'out-of-the-box', 'state-of-the-art',
]);

const DAY_AND_MONTH_WORDS = new Set([
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'mondays', 'tuesdays', 'wednesdays', 'thursdays', 'fridays', 'saturdays', 'sundays',
  'jan', 'january', 'feb', 'february', 'mar', 'march', 'apr', 'april', 'may',
  'jun', 'june', 'jul', 'july', 'aug', 'august', 'sep', 'sept', 'september',
  'oct', 'october', 'nov', 'november', 'dec', 'december',
]);

const TITLE_CASE_MINOR_WORDS = new Set([
  'a', 'an', 'the', 'and', 'but', 'or', 'nor', 'for', 'yet', 'so',
  'as', 'at', 'by', 'in', 'of', 'on', 'per', 'to', 'up', 'via',
]);

/** Closed-class English stopwords (~75 function words) exempt from Tier B IDF veto. */
export const IDF_STOPWORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'nor', 'yet', 'so', 'for',
  'of', 'in', 'on', 'at', 'to', 'from', 'by', 'with', 'about', 'into',
  'over', 'after', 'before', 'between', 'under', 'during', 'without', 'within', 'through', 'across',
  'per', 'via', 'as', 'is', 'am', 'are', 'was', 'were', 'be', 'been',
  'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'shall',
  'should', 'can', 'could', 'may', 'might', 'must', 'this', 'that', 'these', 'those',
  'it', 'its', 'he', 'him', 'his', 'she', 'her', 'hers', 'they', 'them',
  'their', 'we', 'us', 'our', 'you', 'your', 'my', 'me', 'who', 'whom',
  'which', 'what', 'where', 'when', 'why', 'how', 'if', 'then', 'than', 'also',
  'just', 'only', 'still', 'even', 'very', 'now', 'here', 'there', 'up', 'out',
]);

const OPERATOR_RE = /(?<![!<>=])(?:<=|>=|===|!==|==|!=|<(?!-(?!\d))|(?<!-)>)(?![=<>])/g;
const OPERAND_STOP_RE = /[\s;,!<>=]/;
const SIGNED_NUMBER_CORE_RE = /[+-]?[$€£¥]?\d[\d,.:/-]*/g;
const SIGNED_UNIT_WORD_RE = /^(?:percent|bn|k|m|b)\b(?![\p{L}\p{N}])/u;
const SIGNED_SEP_CHARS = ',.:/-';
const UNI_WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const NEGATIVE_ZERO_RE = /^-[$€£¥]?0+(?:\.0+)?(?:[a-z]+|%)?$/i;

/** Parse `facts.dedup_veto`: `on` (default) | `shadow` | `off`; unknown values fail safe to `on`. */
export function parseDedupVetoMode(raw: string | null | undefined): DedupVetoMode {
  const v = raw?.trim().toLowerCase();
  if (v === 'off') return 'off';
  if (v === 'shadow') return 'shadow';
  return 'on';
}

/** Read `facts.dedup_veto` from brain config; config read errors fail safe to `on`. */
export async function readDedupVetoMode(
  engine: { getConfig(key: string): Promise<string | null> },
): Promise<DedupVetoMode> {
  try {
    return parseDedupVetoMode(await engine.getConfig(DEDUP_VETO_KEY));
  } catch {
    return 'on';
  }
}

/**
 * Case-preserving Unicode tokenizer for near-duplicate veto checks.
 * Strips outer sentence wrappers only, retaining raw casing, index, and
 * `afterSentenceEnd` for subject-aware mid-sentence proper-noun detection.
 */
export function tokenizeForVeto(text: string): VetoToken[] {
  const normalized = text.normalize('NFKC').trim();
  if (!normalized) return [];
  const rawParts = normalized.split(/\s+/u);
  const tokens: VetoToken[] = [];
  let prevEndedSentence = true;
  for (const part of rawParts) {
    const stripped = trimTrailingChars(part.replace(LEADING_WRAPPERS, ''), TRAILING_WRAPPER_CHARS);
    const withoutClosers = trimTrailingChars(part, TRAILING_CLOSER_CHARS);
    const endsSentence = withoutClosers.length > 0 && SENTENCE_END_CHARS.includes(withoutClosers[withoutClosers.length - 1]!);
    if (stripped.length > 0) {
      tokens.push({
        raw: stripped,
        lower: stripped.toLowerCase(),
        index: tokens.length,
        afterSentenceEnd: prevEndedSentence,
      });
      prevEndedSentence = endsSentence;
    } else if (endsSentence) {
      prevEndedSentence = true;
    }
  }
  return tokens;
}

function stripCapitalizedPossessive(raw: string): string {
  if (POSSESSIVE_SUFFIX_RE.test(raw) && /^\p{Lu}/u.test(raw) && raw.length >= 4) {
    return raw.slice(0, -2);
  }
  return raw;
}

function isCaseSensitiveTechToken(tok: VetoToken, allCapsClaim: boolean): boolean {
  const { raw, lower, afterSentenceEnd } = tok;
  if ((/[\\/_]|::/.test(raw) || raw.startsWith('#')) && isPathOrSymbolIdentifier(raw, lower)) return true;
  if (isTechnicalDotted(raw)) return true;
  if (!allCapsClaim && isTechnicalHyphenated(raw, lower) && (!afterSentenceEnd || /[A-Z]/.test(raw.slice(1)))) return true;
  if (INTERNAL_CAMEL_RE.test(raw)) return true;
  if (!allCapsClaim && UPPER_ACRONYM_RE.test(raw) && !IGNORED_UPPER_ACRONYMS.has(raw)) return true;
  return false;
}

function tokenMatchKey(tok: VetoToken, allCapsClaim: boolean): string {
  if (isCaseSensitiveTechToken(tok, allCapsClaim)) {
    return tok.raw;
  }
  return stripCapitalizedPossessive(tok.raw).toLowerCase();
}

function isAllCapsClaim(tokens: readonly VetoToken[]): boolean {
  const alpha = tokens.filter(t => /^\p{L}{2,}$/u.test(stripCapitalizedPossessive(t.raw)));
  return alpha.length >= 2 && alpha.every(t => t.raw === t.raw.toUpperCase() && t.raw !== t.raw.toLowerCase());
}

function isCapitalizedWord(raw: string): boolean {
  const base = stripCapitalizedPossessive(raw);
  return PROPER_NOUN_WORD_RE.test(base) || UPPER_ACRONYM_RE.test(base);
}

/**
 * Subject-aware Title-Case detector.
 * Returns true for genuine Title-Case headings/clauses ("The Office Moved To
 * Lisbon", "Acme Corp Launches New Service", "Acme Corp Launches a New
 * Service") while returning false for normal subject-verb sentences even when
 * capitalized words exceed 60% ("Alice Example lives in Lisbon", "Alice
 * Example prefers Stripe", "Alice Example is in Lisbon").
 */
export function isTitleCaseSentence(tokens: readonly VetoToken[]): boolean {
  const words = tokens
    .map(t => stripCapitalizedPossessive(t.raw))
    .filter(w => /^\p{L}+$/u.test(w));
  if (words.length < 3) return false;
  const longWords = words.filter(w => w.length >= 4);
  if (longWords.length < 2) return false;
  if (longWords.some(w => !isCapitalizedWord(w))) return false;
  const lowercaseIdx: number[] = [];
  for (let i = 0; i < words.length; i++) {
    if (!isCapitalizedWord(words[i]!)) {
      if (words[i]!.length > 3 || !TITLE_CASE_MINOR_WORDS.has(words[i]!.toLowerCase())) {
        return false;
      }
      lowercaseIdx.push(i);
    }
  }
  if (lowercaseIdx.length === 0) return true;
  // When a lowercase minor word appears right after a 1-2 word leading subject
  // (e.g., "Alice Example in Lisbon"), require at least 2 capitalized words
  // after the subject so normal subject+preposition+name clauses are not skipped.
  const firstLower = lowercaseIdx[0]!;
  if (firstLower <= 2) {
    const capsAfterSubject = words.slice(firstLower + 1).filter(isCapitalizedWord).length;
    return capsAfterSubject >= 2;
  }
  return true;
}

function cleanOperand(raw: string): string {
  const trimmed = trimTrailingChars(raw.replace(/^[[{"'‘“«]+/, ''), OPERAND_TRAILING_CHARS);
  const match = new Int32Array(trimmed.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '(') stack.push(i);
    else if (trimmed[i] === ')' && stack.length > 0) match[stack.pop()!] = i;
  }
  let lo = 0;
  let hi = trimmed.length - 1;
  while (lo < hi && trimmed[lo] === '(' && match[lo] === hi) {
    lo++;
    hi--;
    while (lo <= hi && /\s/.test(trimmed[lo]!)) lo++;
    while (hi >= lo && /\s/.test(trimmed[hi]!)) hi--;
  }
  const s = trimmed.slice(lo, hi + 1);
  return trimTrailingChars(s.replace(/^[[{"'‘“«]+/, ''), OPERAND_TRAILING_CHARS).toLowerCase();
}

function scanLeftOperand(text: string, opStart: number): string {
  let end = opStart;
  while (end > 0 && /\s/.test(text[end - 1]!)) end--;
  let start = end;
  let depth = 0;
  while (start > 0) {
    const ch = text[start - 1]!;
    if (ch === ')') { depth++; start--; continue; }
    if (ch === '(') {
      if (depth === 0) break;
      depth--;
      start--;
      continue;
    }
    if (OPERAND_STOP_RE.test(ch)) break;
    start--;
  }
  return cleanOperand(text.slice(start, end));
}

function scanRightOperand(text: string, opEnd: number): string {
  let start = opEnd;
  while (start < text.length && /\s/.test(text[start]!)) start++;
  let end = start;
  let depth = 0;
  while (end < text.length) {
    const ch = text[end]!;
    if (ch === '(') { depth++; end++; continue; }
    if (ch === ')') {
      if (depth === 0) break;
      depth--;
      end++;
      continue;
    }
    if (OPERAND_STOP_RE.test(ch)) break;
    end++;
  }
  return cleanOperand(text.slice(start, end));
}

function hasAngleUrlScheme(text: string, from: number, to: number): boolean {
  const head = text.slice(from, Math.min(to, from + 8)).toLowerCase();
  if (head.startsWith('https://')) return to - from > 8;
  if (head.startsWith('http://')) return to - from > 7;
  if (head.startsWith('mailto:')) return to - from > 7;
  return false;
}

function isAngleBracketWrapper(text: string, op: string, start: number, end: number): boolean {
  if (op === '<') {
    if (!hasAngleUrlScheme(text, end, text.length)) return false;
    for (let i = end; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === '>') return hasAngleUrlScheme(text, end, i);
      if (ch === '<' || /\s/.test(ch)) return false;
    }
    return false;
  }
  if (op === '>') {
    let i = start - 1;
    while (i >= 0) {
      const ch = text[i]!;
      if (ch === '<') return hasAngleUrlScheme(text, i + 1, start);
      if (ch === '>' || /\s/.test(ch)) return false;
      i--;
    }
  }
  return false;
}

/** Extract position-anchored `(leftNorm|op|rightNorm)` operator triples. */
export function extractOperatorTriples(text: string): Set<string> {
  const norm = text
    .normalize('NFKC')
    .replace(/\u2212/g, '-')
    .replace(/\u2264/g, '<=')
    .replace(/\u2265/g, '>=')
    .replace(/\u2260/g, '!=');
  const triples = new Set<string>();
  OPERATOR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = OPERATOR_RE.exec(norm)) !== null) {
    const op = match[0];
    const start = match.index;
    const end = start + op.length;
    if (isAngleBracketWrapper(norm, op, start, end)) continue;
    const left = scanLeftOperand(norm, start);
    const right = scanRightOperand(norm, end);
    if (!left && !right) continue;
    triples.add(`${left}|${op}|${right}`);
  }
  return triples;
}

function normalizeSignedNumber(raw: string): string {
  const compact = trimTrailingChars(raw.replace(/\s+/g, ''), '.,');
  const noPlus = compact.startsWith('+') ? compact.slice(1) : compact;
  if (noPlus.startsWith('-') && NEGATIVE_ZERO_RE.test(noPlus)) return noPlus.slice(1);
  return noPlus;
}

/** Give the signed and unsigned amount scanners the same spelling for Arabic-Indic and ASCII numbers. */
export function normalizeArabicIndicNumbers(text: string): string {
  return text.replace(/[\u0660-\u0669\u066b\u066c]/g, ch => {
    if (ch === '\u066b') return '.'; // decimal separator
    if (ch === '\u066c') return ','; // thousands separator
    return String(ch.charCodeAt(0) - 0x0660);
  });
}

/** Count normalized negative numeric tokens preserving occurrence multiplicity (normalizing `+` and `-0` away). */
export function countNegativeNumbers(text: string): Map<string, number> {
  const norm = normalizeArabicIndicNumbers(text.normalize('NFKC')).toLowerCase().replace(/\u2212/g, '-');
  const counts = new Map<string, number>();
  SIGNED_NUMBER_CORE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SIGNED_NUMBER_CORE_RE.exec(norm)) !== null) {
    let raw = m[0];
    const start = m.index;
    if (!raw.startsWith('-')) continue;
    if (start > 0 && UNI_WORD_CHAR_RE.test(norm[start - 1]!)) continue;
    let end = start + raw.length;
    const firstDigitIdx = raw[1]! >= '0' && raw[1]! <= '9' ? 1 : 2;
    let aEnd = end;
    while (aEnd < norm.length) {
      const code = norm.charCodeAt(aEnd);
      if (code < 97 || code > 122) break;
      aEnd++;
    }
    if (aEnd > end && (aEnd >= norm.length || !UNI_WORD_CHAR_RE.test(norm[aEnd]!))) {
      raw += norm.slice(end, aEnd);
      end = aEnd;
    } else {
      let wsEnd = end;
      while (wsEnd < norm.length && /\s/.test(norm[wsEnd]!)) wsEnd++;
      if (wsEnd < norm.length && norm[wsEnd] === '%' && (wsEnd + 1 >= norm.length || !UNI_WORD_CHAR_RE.test(norm[wsEnd + 1]!))) {
        raw += '%';
        end = wsEnd + 1;
      } else if (wsEnd > end) {
        const unit = SIGNED_UNIT_WORD_RE.exec(norm.slice(wsEnd, wsEnd + 9));
        if (unit) {
          raw += unit[0];
          end = wsEnd + unit[0].length;
        }
      }
    }
    if (end < norm.length && UNI_WORD_CHAR_RE.test(norm[end]!)) {
      // Linear single-pass equivalent of backtracking [\d,.:/-]* for (?![\p{L}\p{N}]):
      // find the rightmost separator in raw after the first digit so the char after the slice is non-alphanumeric.
      let sepIdx = raw.length - 1;
      while (sepIdx > firstDigitIdx && !SIGNED_SEP_CHARS.includes(raw[sepIdx]!)) sepIdx--;
      if (sepIdx <= firstDigitIdx) continue;
      raw = raw.slice(0, sepIdx);
    }
    const token = normalizeSignedNumber(raw);
    if (!token.startsWith('-')) continue;
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

function negativeNumberMultisetDiff(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): string[] {
  const diff: string[] = [];
  for (const [token, countA] of a) {
    if (countA !== (b.get(token) ?? 0)) diff.push(token);
  }
  for (const [token] of b) {
    if (!a.has(token)) diff.push(token);
  }
  return diff;
}

function setSymmetricDifference(a: ReadonlySet<string>, b: ReadonlySet<string>): string[] {
  const diff: string[] = [];
  for (const x of a) if (!b.has(x)) diff.push(x);
  for (const x of b) if (!a.has(x)) diff.push(x);
  return diff;
}

function isTechnicalHyphenated(raw: string, lower: string): boolean {
  if (!raw.includes('-') || SIGNED_NUMBER_RE.test(raw) || HYPHEN_DATE_RE.test(raw)) return false;
  const parts = lower.split('-').filter(Boolean);
  if (parts.length < 2) return false;
  if (/\d/.test(lower)) return true;
  if (parts.length >= 3 && !ENGLISH_MULTI_HYPHEN_IDIOMS.has(lower)) return true;
  return TECH_HYPHEN_SEGMENTS.has(parts[0]!) || TECH_HYPHEN_SEGMENTS.has(parts[parts.length - 1]!);
}

function isTechnicalDotted(raw: string): boolean {
  if (!raw.includes('.') || PLAIN_DECIMAL_RE.test(raw)) return false;
  if (/\d/.test(raw)) return true;
  if (CODE_EXT_RE.test(raw)) return true;
  if (DOT_PREFIX_TECH_RE.test(raw)) return true;
  if (DOTTED_CONFIG_KEY_RE.test(raw)) return true;
  return false;
}

function isPathOrSymbolIdentifier(raw: string, lower: string): boolean {
  if (!PATH_OR_SYMBOL_MARKER_RE.test(raw)) return false;
  if (SLASH_PROSE_EXCLUSIONS.has(lower)) return false;
  if (SLASH_DATE_OR_FRACTION_RE.test(raw)) return false;
  if (SIGNED_NUMBER_RE.test(raw) && !/[\\/_#@]|::/.test(raw)) return false;
  return true;
}

function isTechnicalIdentifier(tok: VetoToken, allCapsClaim: boolean): boolean {
  const { raw, lower } = tok;
  if (isPathOrSymbolIdentifier(raw, lower)) return true;
  if (isTechnicalHyphenated(raw, lower)) return true;
  if (isTechnicalDotted(raw)) return true;
  if (INTERNAL_CAMEL_RE.test(raw)) return true;
  if (!allCapsClaim && UPPER_ACRONYM_RE.test(raw) && !IGNORED_UPPER_ACRONYMS.has(raw)) return true;
  return false;
}

function extractPairedSlots(tokens: readonly VetoToken[]): Map<string, string[]> {
  const slots = new Map<string, string[]>();
  for (let i = 1; i < tokens.length; i++) {
    const cur = tokens[i]!;
    if (cur.afterSentenceEnd || !SLOT_LABEL_RE.test(cur.raw)) continue;
    const prev = tokens[i - 1]!.lower;
    const list = slots.get(prev);
    if (list) list.push(cur.raw);
    else slots.set(prev, [cur.raw]);
  }
  return slots;
}

function divergingPairedSlots(tokensA: readonly VetoToken[], tokensB: readonly VetoToken[]): string[] {
  const slotsA = extractPairedSlots(tokensA);
  const slotsB = extractPairedSlots(tokensB);
  const diff: string[] = [];
  for (const [prefix, seqA] of slotsA) {
    const seqB = slotsB.get(prefix);
    if (!seqB) continue;
    if (seqA.length !== seqB.length || seqA.some((v, idx) => v !== seqB[idx])) {
      for (const v of seqA) diff.push(`${prefix} ${v}`);
      for (const v of seqB) diff.push(`${prefix} ${v}`);
    }
  }
  return diff;
}

function isMidSentenceProperNoun(tok: VetoToken, titleCase: boolean): boolean {
  if (titleCase || tok.afterSentenceEnd) return false;
  const base = stripCapitalizedPossessive(tok.raw);
  if (!PROPER_NOUN_WORD_RE.test(base)) return false;
  if (DAY_AND_MONTH_WORDS.has(base.toLowerCase())) return false;
  return true;
}

/**
 * Evaluate Tier A (zero-DB) structural, symbol, and subject-aware mid-sentence
 * proper-noun discriminators between two claims.
 */
export function evaluateStructuralDiscriminator(a: string, b: string): DedupVetoResult {
  const opDiff = setSymmetricDifference(extractOperatorTriples(a), extractOperatorTriples(b));
  if (opDiff.length > 0) {
    return { vetoed: true, reason: 'symbol', tokens: opDiff };
  }

  const signedDiff = negativeNumberMultisetDiff(countNegativeNumbers(a), countNegativeNumbers(b));
  if (signedDiff.length > 0) {
    return { vetoed: true, reason: 'symbol', tokens: signedDiff };
  }

  const tokensA = tokenizeForVeto(a);
  const tokensB = tokenizeForVeto(b);
  const allCapsA = isAllCapsClaim(tokensA);
  const allCapsB = isAllCapsClaim(tokensB);
  const rawSetA = new Set(tokensA.map(t => t.raw));
  const rawSetB = new Set(tokensB.map(t => t.raw));
  const keysA = new Set(tokensA.map(t => tokenMatchKey(t, allCapsA)));
  const keysB = new Set(tokensB.map(t => tokenMatchKey(t, allCapsB)));
  const diffA = tokensA.filter(t => !rawSetB.has(t.raw) && !keysB.has(tokenMatchKey(t, allCapsA)));
  const diffB = tokensB.filter(t => !rawSetA.has(t.raw) && !keysA.has(tokenMatchKey(t, allCapsB)));
  const techTokens = [
    ...diffA.filter(t => isTechnicalIdentifier(t, allCapsA)).map(t => t.raw),
    ...diffB.filter(t => isTechnicalIdentifier(t, allCapsB)).map(t => t.raw),
  ];
  if (techTokens.length > 0) {
    return { vetoed: true, reason: 'structural', tokens: [...new Set(techTokens)] };
  }

  const slotDiff = divergingPairedSlots(tokensA, tokensB);
  if (slotDiff.length > 0) {
    return { vetoed: true, reason: 'structural', tokens: [...new Set(slotDiff)] };
  }

  const titleCaseA = isTitleCaseSentence(tokensA);
  const titleCaseB = isTitleCaseSentence(tokensB);
  const properNouns = [
    ...diffA.filter(t => isMidSentenceProperNoun(t, titleCaseA)).map(t => t.raw),
    ...diffB.filter(t => isMidSentenceProperNoun(t, titleCaseB)).map(t => t.raw),
  ];
  if (properNouns.length > 0) {
    return { vetoed: true, reason: 'proper_noun', tokens: [...new Set(properNouns)] };
  }

  return { vetoed: false, reason: null, tokens: [] };
}

/** Boolean shorthand for Tier A zero-DB structural/proper-noun/symbol discriminator checks. */
export function structuralDiscriminatorDiverges(a: string, b: string): boolean {
  return evaluateStructuralDiscriminator(a, b).vetoed;
}

/** Fellegi-Sunter smoothed inverse document frequency: `ln(1 + N / (df + 0.5))`. */
export function computeIdf(df: number, corpusN: number): number {
  const safeDf = Math.max(0, df);
  const safeN = Math.max(0, corpusN);
  return Math.log(1 + safeN / (safeDf + 0.5));
}

/**
 * Pure Tier B Fellegi-Sunter corpus-IDF veto predicate.
 * Gated on `docCount >= minCorpusN` (default 50), exempts closed-class English
 * stopwords, and assigns maximal IDF to unseen tokens (`df = 0`).
 * Step 1 invokes this ONLY when a Step 2 corpus-DF lookup is explicitly supplied.
 */
export function evaluateIdfVeto(
  a: string,
  b: string,
  dfLookup: CorpusDfLookup,
  opts: { maxDf?: number; minCorpusN?: number } = {},
): DedupVetoResult {
  const maxDf = opts.maxDf ?? DEFAULT_MAX_DF;
  const minCorpusN = opts.minCorpusN ?? DEFAULT_MIN_CORPUS_N;
  if (!Number.isFinite(dfLookup.docCount) || dfLookup.docCount < minCorpusN) {
    return { vetoed: false, reason: null, tokens: [] };
  }
  const tokensA = tokenizeForVeto(a);
  const tokensB = tokenizeForVeto(b);
  const keysA = new Set(tokensA.map(t => stripCapitalizedPossessive(t.raw).toLowerCase()));
  const keysB = new Set(tokensB.map(t => stripCapitalizedPossessive(t.raw).toLowerCase()));
  const symDiff = setSymmetricDifference(keysA, keysB);
  const thetaIdf = computeIdf(maxDf + 1, dfLookup.docCount);
  const rareTokens: string[] = [];
  for (const tok of symDiff) {
    if (tok.length < 2 || /^\d+$/.test(tok) || IDF_STOPWORDS.has(tok)) continue;
    if (computeIdf(dfLookup.df(tok), dfLookup.docCount) > thetaIdf) {
      rareTokens.push(tok);
    }
  }
  if (rareTokens.length > 0) {
    return { vetoed: true, reason: 'rare_word', tokens: rareTokens };
  }
  return { vetoed: false, reason: null, tokens: [] };
}

/** Boolean shorthand for the pure Tier B corpus-IDF predicate. */
export function idfVetoFires(
  a: string,
  b: string,
  dfLookup: CorpusDfLookup,
  opts?: { maxDf?: number; minCorpusN?: number },
): boolean {
  return evaluateIdfVeto(a, b, dfLookup, opts).vetoed;
}

/**
 * Combined near-duplicate discriminator evaluator: runs Tier A (zero-DB) first,
 * and runs Tier B corpus-IDF only when a `dfLookup` provider is supplied.
 */
export function evaluateDedupVeto(
  a: string,
  b: string,
  opts?: { dfLookup?: CorpusDfLookup; maxDf?: number; minCorpusN?: number },
): DedupVetoResult {
  const tierA = evaluateStructuralDiscriminator(a, b);
  if (tierA.vetoed) return tierA;
  if (opts?.dfLookup) return evaluateIdfVeto(a, b, opts.dfLookup, opts);
  return { vetoed: false, reason: null, tokens: [] };
}
