/**
 * Zero-extra-query returned-evidence lexical-gap signal (`missing_from_results`)
 * for `search` and `query` (Wave A PR A2, GST-5393).
 *
 * Computes strictly over the final caller-visible returned rows (title,
 * source_subject, chunk_text — which holds compiled_truth chunks) AFTER all visibility,
 * trust-floor, quarantine, holder, redaction, and budget caps have run.
 * Zero DB queries, zero LLM calls, zero engine-specific behavior.
 *
 * Honest naming: `missing_from_results` reports query content terms absent from
 * every returned row (NOT proof of corpus absence — full batched 3-engine
 * `corpus_missing` lands post-Rust Parts 5–9).
 *
 * Zero-bloat contract:
 *   - Omit `term_evidence` completely when `missing_from_results.length === 0`
 *     (unless `explain: true`) or when the query is empty / stopword-only.
 *   - Emit per-row `missing_terms` ONLY when `explain: true`.
 *   - Never overwrite `_meta.retrieval.coverage` (indexing readiness).
 */

import { stripKoreanParticle } from '../cjk.ts';
import { includeFullMeta, leanRetrievalMeta } from '../lean-meta.ts';
import type { OperationContext } from '../ops/contract.ts';
import { parseIdentifier, textContainsIdentifier, type Identifier } from './identifier-query.ts';
import { hasRedactionMarker, redactQueryForDiagnostics } from './output-redaction.ts';
import type { SearchResult } from '../types.ts';

/** Maximum distinct query content terms evaluated per search/query call. */
export const MAX_TERM_EVIDENCE_TERMS = 12;
/** Maximum display character length for any single reported diagnostic term. */
export const MAX_TERM_EVIDENCE_TERM_CHARS = 128;
/** Maximum combined UTF-8 byte length across all reported terms per call (bounds explain-mode row expansion). */
export const MAX_TERM_EVIDENCE_BYTES = 1024;

export interface TermEvidenceMeta {
  /** Query content terms absent from every returned result row. */
  missing_from_results: string[];
  /** Extracted query content terms (populated only when `explain: true`). */
  query_terms?: string[];
  /** Query content terms matched in at least one returned result row (populated only when `explain: true`). */
  matched_in_results?: string[];
}

export interface QueryContentTerm {
  /** Display form reported in `missing_from_results` / `missing_terms`. */
  term: string;
  /** Canonical deduplication key. */
  key: string;
  /** Normalized form used for matching. */
  normalized: string;
  /** Inflection/stem match keys for non-CJK words. */
  matchKeys: string[];
  /** True for CJK terms (matched via NFKC substring). */
  isCjk: boolean;
  /** Present when preserved from `identifier-query.ts`. */
  identifier?: Identifier;
}

export interface TermEvidenceRow {
  title?: string;
  source_subject?: string;
  chunk_text?: string;
  evidence_omitted?: boolean;
}

export interface TermEvidenceResult {
  /** Top-level `_meta.retrieval.term_evidence`, or undefined when omitted. */
  meta: TermEvidenceMeta | undefined;
  /** Parallel per-row `missing_terms` arrays, emitted ONLY when `explain: true`. */
  perRowMissing: string[][] | undefined;
}

/** Add returned-row term diagnostics only when every caller-visible value is safe to inspect. */
export function attachOutputTermEvidence(
  ctx: OperationContext,
  p: Record<string, unknown>,
  visible: ReadonlyArray<SearchResult>,
  finalRows: SearchResult[],
  outMeta: Record<string, unknown>,
): SearchResult[] {
  const queryText = typeof p.query === 'string' ? p.query : '';
  const visibleMeta = includeFullMeta(ctx, p) ? outMeta : leanRetrievalMeta(outMeta);
  if (!queryText || hasRedactionMarker(finalRows) || hasRedactionMarker(visibleMeta)) return finalRows;
  const evidence = computeTermEvidence(redactQueryForDiagnostics(queryText), visible, { explain: p.explain === true });
  if (evidence.meta) outMeta.term_evidence = evidence.meta;
  return p.explain === true && evidence.perRowMissing
    ? finalRows.map((row, index) => ({ ...row, missing_terms: evidence.perRowMissing![index] ?? [] }))
    : finalRows;
}

// PostgreSQL `english` stopwords plus common auxiliaries, contraction stems,
// indefinite pronouns, and polite question fillers.
const ENGLISH_STOPWORDS: ReadonlySet<string> = new Set((
  'i me my myself we our ours ourselves you your yours yourself yourselves he him his himself ' +
  'she her hers herself it its itself they them their theirs themselves what which who whom whose ' +
  'this that these those am is are was were be been being have has had having do does did doing ' +
  'a an the and but if or because as until while of at by for with about against between into ' +
  'through during before after above below to from up down in out on off over under again further ' +
  'then once here there when where why how all any both each few more most other some such no nor ' +
  'not only own same so than too very s t m d ll ve re can will just don should now ' +
  'would could might must shall may also us mine let lets doesn didn won wouldn couldn shouldn ' +
  'isn aren wasn weren hasn haven hadn ' +
  'anything something everything anyone someone everyone anybody somebody everybody ' +
  'please tell'
).split(' '));

const ENGLISH_CONTRACTIONS: ReadonlySet<string> = new Set([
  "i'm", "i've", "i'll", "i'd", "you're", "you've", "you'll", "you'd",
  "he's", "he'll", "he'd", "she's", "she'll", "she'd", "it's", "it'll",
  "we're", "we've", "we'll", "we'd", "they're", "they've", "they'll", "they'd",
  "that's", "there's", "here's", "what's", "who's", "where's", "when's", "why's", "how's",
  "let's", "don't", "doesn't", "didn't", "won't", "wouldn't", "couldn't", "shouldn't",
  "can't", "isn't", "aren't", "wasn't", "weren't", "hasn't", "haven't", "hadn't",
]);

// Chinese multi-char interrogatives/fillers and pure structural/modal particles
// safe to split on inside unspaced Han runs (longest first).
const ZH_SPLIT_RE = /(?:为什么|怎么样|是不是|有没有|是什么|有什么|怎么|怎样|如何|什么|哪个|哪些|哪里|哪儿|多少|几个|是否|请问|关于|一下|应该|可以|能否|需要|我们|你们|他们|它们|这是|那是|这个|那个|这些|那些|这里|那里|以及|或者|但是|因为|所以|如果|已经|正在|还是|就是|不是|没有|[的了吗呢吧啊呀嘛哦么和与])/gu;

// Single-char Chinese function words dropped only when standalone (not split mid-word).
const ZH_STANDALONE_STOPWORDS: ReadonlySet<string> = new Set([
  '是', '在', '有', '为', '以', '之', '于', '把', '被', '给', '让', '对', '向', '从', '到',
  '也', '都', '就', '才', '还', '很', '太', '更', '最', '不', '没', '我', '你', '他', '她',
  '它', '这', '那', '哪', '谁', '啥', '些', '个', '或', '着', '过', '得', '地', '何',
]);

// Japanese multi-char interrogatives, copulas, and grammatical endings (longest first).
const JA_PHRASE_SPLIT_RE = /(?:教えてください|教えて|でしょうか|ありません|について|ください|あります|います|します|でした|ました|ですか|ますか|とは|です|ます|から|まで|より|ので|のに|けれど|けど|しかし|また|そして|これ|それ|あれ|どれ|ここ|そこ|どこ|なに|なん|だれ|いつ|どう|なぜ|どの|この|その|あの|こと|もの|ため|よう)/gu;

const JA_PARTICLE_STOPWORDS: ReadonlySet<string> = new Set([
  'の', 'は', 'が', 'を', 'に', 'へ', 'で', 'と', 'も', 'や', 'か', 'ね', 'よ', 'わ', 'だ', 'な', 'て', 'た', 'る',
  'ある', 'いる', 'する', 'して', 'した', 'なる', 'れる', 'られる', 'ない', 'なく', 'あり', 'おり',
]);

const JA_TRAILING_PARTICLE_RE = /[のはがをにへでともやか]$/u;

const KO_STOPWORDS: ReadonlySet<string> = new Set([
  '무엇', '뭐', '어디', '언제', '누구', '왜', '어떻게', '어떤', '어느',
  '이것', '그것', '저것', '여기', '거기', '저기', '그리고', '하지만', '또는',
  '대한', '관한', '있습니다', '있는', '하는', '합니다', '입니다', '인가요',
  '알려줘', '알려주세요', '좀', '더', '매우', '정말',
]);

const CJK_ANY_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const HANGUL_RE = /\p{Script=Hangul}/u;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const PURE_HIRAGANA_RE = /^[\p{Script=Hiragana}\u309D\u309E\u30FC]+$/u;
const LATIN_ONLY_RE = /^[\p{Script=Latin}\p{N}\p{M}]+$/u;
const HAS_LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const SCRIPT_SEGMENTS_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}][\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\u3005\u309D\u309E\u30FD\u30FE]*|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\u3005\u309D\u309E\u30FD\u30FE])[\p{L}\p{N}\p{M}])+/gu;
const JA_SUBRUN_RE = /[\p{Script=Han}\u3005]+|[\p{Script=Katakana}\u30FC\u30FD\u30FE]+|[\p{Script=Hiragana}\u309D\u309E\u30FC]+/gu;
const EMBEDDED_PHONE_RE = /(?<![\p{L}\p{N}])\+?\(?\d[\d\s().-]{5,20}\d(?![\p{L}\p{N}])/gu;
const OUTER_PUNCT_START_RE = /^["'`([{<「」『』（）【】《》“”‘’,;:!?。，、？！；：…]+/u;
const OUTER_PUNCT_END_RE = /["'`)\]}>「」『』（）【】《》“”‘’,;:!?。，、？！；：….]+$/u;
const REDACTED_MARKER_RE = /<REDACTED:[A-Za-z0-9_-]{1,64}(?::ss_[0-9a-f]{12})?>/g;
const HOST_WITH_OPTIONAL_PORT_RE = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\]|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})(?::\d{1,5})?$/i;
const DOUBLED_FINAL_CONSONANT_RE = /([bcdfghjklmnpqrstvwxyz])\1$/;
const FLOSS_DOUBLED_RE = /(?:ff|ll|ss|zz)$/;
const SINGLE_SYLLABLE_CVC_RE = /^[^aeiouy]*[aeiou][bcdfghjklmnpqrstvz]$/;
const UTF8_ENCODER = new TextEncoder();

/** Linear-time removal of generated snippet truncation markers (`… [truncated N chars — ...]`). */
function stripSnippetMarkerSuffix(text: string): string {
  const idx = text.lastIndexOf('… [truncated ');
  if (idx < 0) return text;
  const tail = text.slice(idx);
  if (/^… \[truncated \d+ chars — [^\]\n]+\]$/.test(tail)) return text.slice(0, idx);
  const cutBody = tail.endsWith('\n\n[…]') ? tail.slice(0, -5) : tail.endsWith('[…]') ? tail.slice(0, -3) : '';
  if (cutBody && !cutBody.includes('\n') && /^… \[truncated \d+ chars — /.test(cutBody)) return text.slice(0, idx);
  return text;
}

/** O(1)-bounded check for a whitespace token carrying a URL (scheme:// or scheme-less host[:port][/|?|#]) so unparsed/ambiguous URL tokens are discarded whole. */
function isUrlLikeToken(tok: string): boolean {
  if (tok.includes('://')) return true;
  const protoIdx = tok.indexOf('//');
  if (protoIdx === 0 || (protoIdx > 0 && protoIdx <= 260 && !/[a-z0-9/]/i.test(tok[protoIdx - 1]!))) {
    const after = tok.slice(protoIdx + 2, protoIdx + 264);
    const sep = after.search(/[/?#]/);
    const rawAuth = sep > 0 ? after.slice(0, sep) : (after.split(/[^A-Za-z0-9._~:%@\[\]-]+/)[0] ?? '');
    const authority = rawAuth.replace(/\.+$/, '');
    if (authority.length > 0) {
      const at = authority.lastIndexOf('@');
      const host = at >= 0 ? authority.slice(at + 1) : authority;
      if (host.length > 0 && host.length <= 260 && HOST_WITH_OPTIONAL_PORT_RE.test(host)) return true;
    }
  }
  const head = tok.slice(0, 264);
  const sep = head.search(/[/?#]/);
  if (sep <= 0) return false;
  const prefix = head.slice(0, sep);
  const cutAt = Math.max(prefix.lastIndexOf('('), prefix.lastIndexOf('['), prefix.lastIndexOf('<'), prefix.lastIndexOf('@'), prefix.lastIndexOf('='));
  const host = cutAt >= 0 ? prefix.slice(cutAt + 1) : prefix;
  return host.length > 0 && host.length <= 260 && HOST_WITH_OPTIONAL_PORT_RE.test(host);
}

/** Canonical URL key: folds scheme and host to lowercase while preserving path, query, and fragment case. */
function urlCaseSensitiveKey(rawUrl: string): string {
  const noScheme = rawUrl.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '');
  const sep = noScheme.search(/[/?#]/);
  return sep < 0 ? noScheme.toLowerCase() : noScheme.slice(0, sep).toLowerCase() + noScheme.slice(sep);
}

/** Fit a disambiguated label + suffix within both MAX_TERM_EVIDENCE_TERM_CHARS and an exact UTF-8 byte ceiling. */
function fitLabelToBytes(base: string, suffix: string, maxBytes: number): string {
  const suffixBytes = utf8ByteLength(suffix);
  if (suffixBytes >= maxBytes) return suffix;
  const targetBaseBytes = maxBytes - suffixBytes;
  const chars = Array.from(base);
  let hi = Math.min(chars.length, Math.max(1, MAX_TERM_EVIDENCE_TERM_CHARS - Array.from(suffix).length));
  let trimmed = chars.slice(0, hi).join('');
  while (hi > 1 && utf8ByteLength(trimmed) > targetBaseBytes) {
    hi--;
    trimmed = chars.slice(0, hi).join('');
  }
  return trimmed + suffix;
}

/** Display label for a URL identifier: keeps scheme/host while stripping paths, queries, fragments, and credentials so sign-in or reset links cannot be reproduced. */
function safeUrlDisplayLabel(rawUrl: string): string {
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl);
  try {
    const u = new URL(hasScheme ? rawUrl : `https://${rawUrl}`);
    const prefix = hasScheme ? `${u.protocol}//${u.host}` : u.host;
    const hasDetails = (u.pathname && u.pathname !== '/') || u.search.length > 0 || u.hash.length > 0;
    return hasDetails ? `${prefix}/…` : prefix;
  } catch {
    const stripped = rawUrl.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const hostPart = stripped.split(/[/?#]/)[0]?.replace(/^[^@]*@/, '') ?? '';
    return hostPart ? `${hostPart}/…` : '[url]';
  }
}

/** Cap individual diagnostic term display strings on code-point boundaries (middle-truncating long strings to keep distinguishing tails). */
function truncateDisplayTerm(term: string): string {
  const chars = Array.from(term);
  if (chars.length <= MAX_TERM_EVIDENCE_TERM_CHARS) return term;
  const head = 64;
  const tail = MAX_TERM_EVIDENCE_TERM_CHARS - head - 1;
  return chars.slice(0, head).join('') + '…' + chars.slice(-tail).join('');
}

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).length;
}

/** Fold Latin diacritics (NFKD + strip combining marks) while preserving non-Latin script vowel/combining marks. */
function foldNonCjkWord(word: string): string {
  const nfc = word.normalize('NFC');
  if (!HAS_LETTER_OR_DIGIT_RE.test(nfc)) return '';
  if (LATIN_ONLY_RE.test(nfc)) return nfc.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  return nfc.normalize('NFKC').toLowerCase();
}

/** Add conservative English -ing/-ed stem candidates without conflating CVC/silent-e roots (e.g. rating -> rate, not rat). */
function addInflectedStem(keys: Set<string>, base: string): void {
  if (base.length < 2) return;
  if (base.length >= 3 && DOUBLED_FINAL_CONSONANT_RE.test(base)) {
    if (base.length === 3 || FLOSS_DOUBLED_RE.test(base)) keys.add(base);
    else keys.add(base.slice(0, -1));
    return;
  }
  if (SINGLE_SYLLABLE_CVC_RE.test(base)) {
    keys.add(base + 'e');
    return;
  }
  keys.add(base);
  if (!/[wxye]$/.test(base)) keys.add(base + 'e');
}

/** Light inflectional candidate keys for matching English/Latin words without over-stemming. */
function inflectionKeys(word: string): string[] {
  const keys = new Set<string>([word]);
  if (/^\d+$/.test(word)) return [...keys];
  if (word.length > 4 && word.endsWith('ies')) {
    keys.add(word.slice(0, -3) + 'y');
  } else if (word.length > 4 && word.endsWith('ied')) {
    keys.add(word.slice(0, -3) + 'y');
  } else if (word.length > 4 && /(?:ss|x|z|ch|sh)es$/.test(word)) {
    keys.add(word.slice(0, -2));
  } else if (word.length > 3 && word.endsWith('s') && !/(?:ss|us|is)$/.test(word)) {
    keys.add(word.slice(0, -1));
  }
  if (word.length > 5 && word.endsWith('ing')) {
    addInflectedStem(keys, word.slice(0, -3));
  }
  if (word.length > 4 && word.endsWith('ed')) {
    addInflectedStem(keys, word.slice(0, -2));
  }
  return [...keys];
}

function extractChineseTerms(run: string): string[] {
  const out: string[] = [];
  for (const part of run.split(ZH_SPLIT_RE)) {
    if (!part || ZH_STANDALONE_STOPWORDS.has(part)) continue;
    out.push(part);
  }
  return out;
}

function extractJapaneseTerms(run: string): string[] {
  const out: string[] = [];
  for (const chunk of run.split(JA_PHRASE_SPLIT_RE)) {
    if (!chunk) continue;
    if (PURE_HIRAGANA_RE.test(chunk)) {
      if (!JA_PARTICLE_STOPWORDS.has(chunk)) out.push(chunk);
      continue;
    }
    const subruns = chunk.match(JA_SUBRUN_RE) ?? [];
    let current = '';
    const flush = () => {
      if (!current) return;
      if (!JA_PARTICLE_STOPWORDS.has(current) && !ZH_STANDALONE_STOPWORDS.has(current)) {
        if (!KANA_RE.test(current)) {
          out.push(...extractChineseTerms(current));
        } else {
          out.push(current);
        }
      }
      current = '';
    };
    for (let i = 0; i < subruns.length; i++) {
      const seg = subruns[i]!;
      const isHiragana = PURE_HIRAGANA_RE.test(seg);
      if (isHiragana) {
        if (JA_PARTICLE_STOPWORDS.has(seg)) {
          flush();
          continue;
        }
        const hasNext = i + 1 < subruns.length;
        if (hasNext && !current && seg.length >= 3 && JA_TRAILING_PARTICLE_RE.test(seg)) {
          const trimmed = seg.slice(0, -1);
          if (!JA_PARTICLE_STOPWORDS.has(trimmed)) out.push(trimmed);
          continue;
        }
        current += seg;
      } else {
        if (current && PURE_HIRAGANA_RE.test(current)) flush();
        current += seg;
      }
    }
    flush();
  }
  return out;
}

function extractCjkTerms(run: string): string[] {
  const normalized = run.normalize('NFKC');
  if (HANGUL_RE.test(normalized)) {
    const stem = stripKoreanParticle(normalized);
    if (!stem || KO_STOPWORDS.has(stem) || KO_STOPWORDS.has(normalized)) return [];
    return [stem];
  }
  if (KANA_RE.test(normalized)) return extractJapaneseTerms(normalized);
  return extractChineseTerms(normalized);
}

/**
 * Extract up to `MAX_TERM_EVIDENCE_TERMS` (12) distinct content terms from a query:
 * strips English/CJK stopwords and punctuation, preserves identifiers via
 * `identifier-query.ts`, skips websearch `-excluded` terms, and returns `[]`
 * for empty or stopword-only queries.
 */
/** Strip PostgreSQL websearch_to_tsquery exclusions (`-word`, `- word`, `-(word)`, `- "phrase"`) while preserving quoted phrases and double-negated (`--word`, `- -word`) terms. */
function stripWebsearchNegations(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === '"') {
      const end = text.indexOf('"', i + 1);
      const stop = end >= 0 ? end + 1 : n;
      out += text.slice(i, stop);
      i = stop;
      continue;
    }
    const prev = i > 0 ? text[i - 1]! : ' ';
    if (ch === '-' && (i === 0 || /[\s(]/.test(prev))) {
      let dashes = 0;
      let j = i;
      while (j < n) {
        if (text[j] === '-') { dashes++; j++; }
        else if (/[\s(]/.test(text[j]!)) j++;
        else break;
      }
      if (j >= n) { i = n; break; }
      if (dashes % 2 === 0) {
        out += ' ';
        i = j;
        continue;
      }
      const q = text[j]!;
      if (q === '"' || q === "'") {
        const close = text.indexOf(q, j + 1);
        i = close >= 0 ? close + 1 : n;
      } else {
        while (j < n && !/[\s)"']/.test(text[j]!)) j++;
        i = j;
      }
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function extractQueryContentTerms(query: string): QueryContentTerm[] {
  const withoutNegated = stripWebsearchNegations(query.normalize('NFC').replace(REDACTED_MARKER_RE, ' '));
  const trimmed = withoutNegated.trim();
  if (!trimmed) return [];

  const wholeId = parseIdentifier(trimmed);
  if (wholeId) {
    const display = wholeId.kind === 'url' ? safeUrlDisplayLabel(wholeId.raw) : wholeId.raw;
    const idKey = wholeId.kind === 'url' ? urlCaseSensitiveKey(wholeId.raw) : wholeId.needle;
    return [{
      term: truncateDisplayTerm(display),
      key: 'id:' + wholeId.kind + ':' + idKey,
      normalized: idKey,
      matchKeys: [idKey],
      isCjk: false,
      identifier: wholeId,
    }];
  }
  if (!/\s/.test(trimmed) && isUrlLikeToken(trimmed)) return [];

  const out: QueryContentTerm[] = [];
  const rawTerms: string[] = [];
  const seen = new Set<string>();
  let usedBytes = 0;
  const push = (item: QueryContentTerm): boolean => {
    if (out.length >= MAX_TERM_EVIDENCE_TERMS) return false;
    if (seen.has(item.key)) return true;
    const displayTerm = truncateDisplayTerm(item.term);
    const termBytes = utf8ByteLength(displayTerm);
    if (out.length > 0 && usedBytes + termBytes > MAX_TERM_EVIDENCE_BYTES) return false;
    seen.add(item.key);
    usedBytes += termBytes;
    rawTerms.push(item.term);
    out.push(displayTerm === item.term ? item : { ...item, term: displayTerm });
    return out.length < MAX_TERM_EVIDENCE_TERMS && usedBytes < MAX_TERM_EVIDENCE_BYTES;
  };
  const pushIdentifier = (id: Identifier): boolean => {
    const idKey = id.kind === 'url' ? urlCaseSensitiveKey(id.raw) : id.needle;
    return push({
      term: id.kind === 'url' ? safeUrlDisplayLabel(id.raw) : id.raw,
      key: 'id:' + id.kind + ':' + idKey,
      normalized: idKey,
      matchKeys: [idKey],
      isCjk: false,
      identifier: id,
    });
  };
  const pushWordsFromText = (text: string): boolean => {
    for (const rawToken of text.split(/\s+/)) {
      if (!rawToken) continue;
      const stripped = rawToken.replace(OUTER_PUNCT_START_RE, '').replace(OUTER_PUNCT_END_RE, '');
      if (!stripped) continue;

      const wholeTokId = parseIdentifier(stripped);
      if (wholeTokId) {
        if (!pushIdentifier(wholeTokId)) return false;
        continue;
      }
      // Discard any entire URL-bearing token rejected by parseIdentifier (check rawToken before stripping structural brackets like IPv6 `]`).
      if (isUrlLikeToken(rawToken) || isUrlLikeToken(stripped)) continue;

      const parts = /[,;]/.test(stripped) ? stripped.split(/[,;]+/) : [stripped];
      for (const partRaw of parts) {
        const sub = partRaw.replace(OUTER_PUNCT_START_RE, '').replace(OUTER_PUNCT_END_RE, '');
        if (!sub) continue;
        if (parts.length > 1) {
          const subId = parseIdentifier(sub);
          if (subId) {
            if (!pushIdentifier(subId)) return false;
            continue;
          }
          if (isUrlLikeToken(sub)) continue;
        }

        const apostropheNormalized = sub.replace(/’/g, "'").toLowerCase();
        if (ENGLISH_CONTRACTIONS.has(apostropheNormalized)) continue;
        const withoutPossessive = sub.replace(/['’]s$/i, '');

        for (const match of withoutPossessive.matchAll(SCRIPT_SEGMENTS_RE)) {
          const seg = match[0];
          if (!seg) continue;
          if (CJK_ANY_RE.test(seg)) {
            for (const cjkTerm of extractCjkTerms(seg)) {
              const norm = cjkTerm.normalize('NFKC').toLowerCase();
              if (!push({ term: cjkTerm, key: 'cjk:' + norm, normalized: norm, matchKeys: [norm], isCjk: true })) return false;
            }
          } else {
            const folded = foldNonCjkWord(seg);
            if (!folded || ENGLISH_STOPWORDS.has(folded)) continue;
            if (!push({ term: folded, key: 'w:' + folded, normalized: folded, matchKeys: inflectionKeys(folded), isCjk: false })) return false;
          }
        }
      }
    }
    return true;
  };

  // Single linear pass over whitespace tokens to protect URL-bearing tokens and non-phone identifiers from the phone pre-pass.
  const protectedSpans: Array<[number, number]> = [];
  for (const tm of trimmed.matchAll(/\S+/g)) {
    const tok = tm[0].replace(OUTER_PUNCT_START_RE, '').replace(OUTER_PUNCT_END_RE, '');
    if (!tok) continue;
    if (isUrlLikeToken(tm[0]) || isUrlLikeToken(tok)) {
      const s = tm.index ?? 0;
      protectedSpans.push([s, s + tm[0].length]);
      continue;
    }
    const s = tm.index ?? 0;
    const tokId = parseIdentifier(tok);
    if (tokId && tokId.kind !== 'phone') {
      protectedSpans.push([s, s + tm[0].length]);
      continue;
    }
    if (!tokId && /[,;]/.test(tm[0])) {
      for (const sm of tm[0].matchAll(/[^,;]+/g)) {
        const sub = sm[0].replace(OUTER_PUNCT_START_RE, '').replace(OUTER_PUNCT_END_RE, '');
        if (!sub) continue;
        const subId = parseIdentifier(sub);
        if (isUrlLikeToken(sub) || (subId && subId.kind !== 'phone')) {
          const subStart = s + (sm.index ?? 0);
          protectedSpans.push([subStart, subStart + sm[0].length]);
        }
      }
    }
  }

  let cursor = 0;
  let full = false;
  for (const m of trimmed.matchAll(EMBEDDED_PHONE_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (start < cursor) continue;
    if (protectedSpans.some(([pStart, pEnd]) => start < pEnd && end > pStart)) continue;
    const id = parseIdentifier(m[0]);
    if (!id || id.kind !== 'phone') continue;
    if (start > cursor && !pushWordsFromText(trimmed.slice(cursor, start))) { full = true; break; }
    if (!pushIdentifier(id)) { full = true; break; }
    cursor = end;
  }
  if (!full && cursor < trimmed.length) pushWordsFromText(trimmed.slice(cursor));
  return disambiguateDisplayLabels(out, rawTerms);
}

/** Disambiguate colliding middle-truncated display labels while keeping each <= 128 code points and total <= 1024 bytes. */
function disambiguateDisplayLabels(terms: QueryContentTerm[], rawTerms: ReadonlyArray<string>): QueryContentTerm[] {
  const groups = new Map<string, number[]>();
  for (let i = 0; i < terms.length; i++) {
    const label = terms[i]!.term;
    const g = groups.get(label);
    if (g) g.push(i);
    else groups.set(label, [i]);
  }
  const hasCollision = [...groups.values()].some(g => g.length > 1);
  if (!hasCollision) return terms;
  const result = terms.map(t => ({ ...t }));
  const usedLabels = new Set(result.map(t => t.term));
  let totalBytes = result.reduce((n, t) => n + utf8ByteLength(t.term), 0);
  for (const [, indices] of groups) {
    if (indices.length < 2) continue;
    if (indices.some(idx => result[idx]!.identifier?.kind === 'url')) {
      const fitUrl = (label: string, suffix: string, avail: number): string =>
        utf8ByteLength(label + suffix) > avail && label.endsWith('/…')
          ? fitLabelToBytes(label.slice(0, -2), `…${suffix}`, avail)
          : fitLabelToBytes(label, suffix, avail);
      for (let rank = 0; rank < indices.length; rank++) {
        const idx = indices[rank]!;
        const curLabel = result[idx]!.term;
        const prevBytes = utf8ByteLength(curLabel);
        const availBytes = MAX_TERM_EVIDENCE_BYTES - (totalBytes - prevBytes);
        let num = rank + 1;
        let candidate = fitUrl(curLabel, `#${num}`, availBytes);
        while (usedLabels.has(candidate)) {
          num++;
          candidate = fitUrl(curLabel, `#${num}`, availBytes);
        }
        const nextBytes = utf8ByteLength(candidate);
        totalBytes = totalBytes - prevBytes + nextBytes;
        result[idx]!.term = candidate;
        usedLabels.add(candidate);
      }
      continue;
    }
    const decoded = indices.map(idx => Array.from(rawTerms[idx]!));
    const baseChars = decoded[0]!;
    let diffAt = 0;
    while (diffAt < baseChars.length && decoded.every(chars => chars[diffAt] === baseChars[diffAt])) {
      diffAt++;
    }
    for (let rank = 0; rank < indices.length; rank++) {
      const idx = indices[rank]!;
      const chars = decoded[rank]!;
      const prevBytes = utf8ByteLength(result[idx]!.term);
      const headLen = 32;
      const tailLen = 30;
      let midLen = MAX_TERM_EVIDENCE_TERM_CHARS - headLen - tailLen - 5;
      const buildCandidate = (mLen: number, suffix: string): string => {
        const winStart = Math.max(headLen, Math.min(diffAt - 8, chars.length - tailLen - mLen));
        const core = chars.slice(0, headLen).join('') + '…' + chars.slice(winStart, winStart + mLen).join('') + '…' + chars.slice(-tailLen).join('');
        if (!suffix) return core;
        const cArr = Array.from(core);
        return cArr.slice(0, MAX_TERM_EVIDENCE_TERM_CHARS - suffix.length).join('') + suffix;
      };
      let suffix = '';
      let candidate = buildCandidate(midLen, suffix);
      if (usedLabels.has(candidate)) {
        suffix = `#${rank + 1}`;
        candidate = buildCandidate(midLen, suffix);
      }
      while (midLen > 4 && utf8ByteLength(candidate) > prevBytes) {
        midLen -= 2;
        candidate = buildCandidate(midLen, suffix);
      }
      const nextBytes = utf8ByteLength(candidate);
      if (totalBytes - prevBytes + nextBytes <= MAX_TERM_EVIDENCE_BYTES) {
        totalBytes = totalBytes - prevBytes + nextBytes;
        result[idx]!.term = candidate;
        usedLabels.add(candidate);
      }
    }
  }
  return result;
}

interface RowTextIndex {
  fields: string[];
  nfkcLowerFields: string[];
  wordKeys: Set<string>;
}

function rowVisibleFields(row: TermEvidenceRow): string[] {
  const parts: string[] = [];
  if (typeof row.title === 'string' && row.title) parts.push(row.title);
  if (typeof row.source_subject === 'string' && row.source_subject) parts.push(row.source_subject);
  if (typeof row.chunk_text === 'string' && row.chunk_text) {
    parts.push(stripSnippetMarkerSuffix(row.chunk_text));
  }
  return parts.map(p => p.replace(REDACTED_MARKER_RE, ' ').normalize('NFC'));
}

function indexRowText(row: TermEvidenceRow): RowTextIndex {
  const fields = rowVisibleFields(row);
  const nfkcLowerFields = fields.map(f => f.normalize('NFKC').toLowerCase());
  const wordKeys = new Set<string>();
  for (const field of fields) {
    const cleaned = field.replace(/['’]s(?![\p{L}\p{N}])/giu, '');
    for (const match of cleaned.matchAll(SCRIPT_SEGMENTS_RE)) {
      const seg = match[0];
      if (!seg || CJK_ANY_RE.test(seg)) continue;
      const folded = foldNonCjkWord(seg);
      if (!folded) continue;
      for (const k of inflectionKeys(folded)) wordKeys.add(k);
    }
  }
  return { fields, nfkcLowerFields, wordKeys };
}

/** Match a URL identifier with case-insensitive scheme/host and case-sensitive path/query/fragment. */
function fieldContainsUrl(field: string, id: Identifier): boolean {
  if (!textContainsIdentifier(field, id)) return false;
  const expected = urlCaseSensitiveKey(id.raw);
  const sep = expected.search(/[/?#]/);
  if (sep < 0) return true;
  const hostNeedle = expected.slice(0, sep);
  const exactSuffix = expected.slice(sep);
  let pos = field.indexOf(exactSuffix);
  while (pos >= 0) {
    const hostStart = pos - hostNeedle.length;
    if (hostStart >= 0 && field.slice(hostStart, pos).toLowerCase() === hostNeedle) {
      const prev = hostStart > 0 ? field[hostStart - 1]! : '';
      const hostLeftOk = !prev || (prev === '.' ? hostStart >= 4 && field.slice(hostStart - 4, hostStart).toLowerCase() === 'www.' && (hostStart === 4 || !/[a-z0-9.-]/i.test(field[hostStart - 5]!)) : !/[a-z0-9.-]/i.test(prev));
      let tail = pos + exactSuffix.length;
      if (tail < field.length && field[tail] === '/') tail++;
      let p = tail;
      while (p < field.length && /[.,;:!?*]/.test(field[p]!)) p++;
      const afterTrail = p < field.length ? field[p]! : '';
      const rightOk = afterTrail === '' || !/[\p{L}\p{N}\p{M}_~/?#&=%+@$-]/u.test(afterTrail);
      if (hostLeftOk && rightOk) return true;
    }
    pos = field.indexOf(exactSuffix, pos + 1);
  }
  return false;
}

function termMatchesRow(term: QueryContentTerm, row: RowTextIndex): boolean {
  if (term.identifier) {
    return term.identifier.kind === 'url'
      ? row.fields.some(f => fieldContainsUrl(f, term.identifier!))
      : row.fields.some(f => textContainsIdentifier(f, term.identifier!));
  }
  if (term.isCjk) return row.nfkcLowerFields.some(f => f.includes(term.normalized));
  for (const k of term.matchKeys) {
    if (row.wordKeys.has(k)) return true;
  }
  return false;
}

/**
 * Compute returned-evidence lexical coverage over the final caller-visible rows.
 * Omits `meta` on empty/stopword-only queries and on clean hits (`missing_from_results.length === 0`)
 * unless `explain === true`. Per-row `perRowMissing` is emitted ONLY when `explain === true`.
 */
export function computeTermEvidence(
  query: string,
  rows: ReadonlyArray<TermEvidenceRow>,
  opts: { explain?: boolean } = {},
): TermEvidenceResult {
  const explain = opts.explain === true;
  if (!explain && rows.length === 0) return { meta: undefined, perRowMissing: undefined };
  const terms = extractQueryContentTerms(query);
  if (terms.length === 0) return { meta: undefined, perRowMissing: undefined };
  const allOmitted = rows.length > 0 && rows.every(r => r.evidence_omitted === true);
  const matchedAny = new Array<boolean>(terms.length).fill(false);
  let matchedCount = 0;
  const perRowMissing: string[][] | undefined = explain ? [] : undefined;

  for (const row of rows) {
    const rowIdx = indexRowText(row);
    if (row.evidence_omitted === true) {
      for (let i = 0; i < terms.length; i++) {
        if (!matchedAny[i] && termMatchesRow(terms[i]!, rowIdx)) {
          matchedAny[i] = true;
          matchedCount++;
        }
      }
      if (perRowMissing) perRowMissing.push([]);
      if (!explain && matchedCount === terms.length) break;
      continue;
    }
    const rowMissing: string[] | undefined = explain ? [] : undefined;
    for (let i = 0; i < terms.length; i++) {
      if (!explain && matchedAny[i]) continue;
      if (termMatchesRow(terms[i]!, rowIdx)) {
        if (!matchedAny[i]) {
          matchedAny[i] = true;
          matchedCount++;
        }
      } else if (rowMissing) {
        rowMissing.push(terms[i]!.term);
      }
    }
    if (perRowMissing && rowMissing) perRowMissing.push(rowMissing);
    if (!explain && matchedCount === terms.length) break;
  }

  const missing_from_results: string[] = [];
  const matched_in_results: string[] = [];
  for (let i = 0; i < terms.length; i++) {
    if (matchedAny[i]) matched_in_results.push(terms[i]!.term);
    else if (!allOmitted) missing_from_results.push(terms[i]!.term);
  }

  if (!explain && missing_from_results.length === 0) {
    return { meta: undefined, perRowMissing: undefined };
  }

  const meta: TermEvidenceMeta = explain
    ? { missing_from_results, query_terms: terms.map(t => t.term), matched_in_results }
    : { missing_from_results };
  return { meta, perRowMissing };
}

/**
 * Attach computed `term_evidence` + per-row `missing_terms` (only when
 * `explain === true`) onto finalized caller-visible, already-redacted rows.
 */
export function attachTermEvidence<T extends SearchResult>(
  query: string,
  visibleRows: T[],
  explain: boolean,
): { meta: TermEvidenceMeta | undefined; rows: T[] } {
  const computed = computeTermEvidence(query, visibleRows, { explain });
  if (!computed.meta && !computed.perRowMissing) return { meta: undefined, rows: visibleRows };
  const rows = explain && computed.perRowMissing
    ? visibleRows.map((row, idx) => ({ ...row, missing_terms: computed.perRowMissing![idx] ?? [] }))
    : visibleRows;
  return { meta: computed.meta, rows };
}

/** Read a well-formed `term_evidence` block from `_meta.retrieval`, or undefined. */
export function readTermEvidenceMeta(meta: Record<string, unknown> | null | undefined): TermEvidenceMeta | undefined {
  const raw = meta?.term_evidence;
  if (!raw || typeof raw !== 'object') return undefined;
  const missing = (raw as { missing_from_results?: unknown }).missing_from_results;
  if (!Array.isArray(missing)) return undefined;
  return raw as TermEvidenceMeta;
}

/** CLI stderr summary line for missing query terms; null when nothing is missing. */
export function cliTermEvidenceLine(meta: Record<string, unknown> | null | undefined): string | null {
  const te = readTermEvidenceMeta(meta);
  if (!te || te.missing_from_results.length === 0) return null;
  return 'Missing from results: ' + te.missing_from_results.join(', ') + ' (not found in returned rows).';
}
