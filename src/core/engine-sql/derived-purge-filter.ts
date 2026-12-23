/**
 * #13501: Derived-page purge cascade rules and fail-closed explicit-purge filter.
 *
 * - Retention purge (`retention: true`, 72h soft-delete expiry) only cascades to
 *   pure single-input restatements (atoms, chronicle events) and auto-rebuilt
 *   `synthesize_concepts` concepts (#9653). Standalone pages (dream patterns,
 *   people, companies, projects, notes, saved answers) are never hidden or
 *   walked through during retention expiry.
 * - Explicit privacy purge (`delete_page --purge`) hides a derived page
 *   whenever it is single-input, a `synthesize_concepts` concept, unreadable,
 *   uncited, or carries (in its current body, user frontmatter values, or
 *   retained `page_versions`) any link, slug/alias/title reference, claim
 *   (including cascaded facts, takes, and timeline entries), quote, distinctive
 *   token, clause, or word/character shingle from any purged/cascaded item
 *   (including retained `page_versions`). Spared multi-input pages are checked
 *   for copied text and references (not paraphrase) and listed for review.
 * - Explicit hides distinguish proven content/link matches
 *   (`explicit page purge: content match`) from precautionary/uncertain hides
 *   (`explicit page purge: uncertain`). Neither is auto-restorable by repair,
 *   and every `type = 'concept'` page hidden by an input purge keeps the exact
 *   base #9653 72h expiry hold.
 */
import type { BrainEngine } from '../engine.ts';
import { extractCitedSlugs } from '../cycle/dream-taint.ts';
import { outcomeMarkerSql } from '../facts/audit-sources.ts';
import { extractedFromPageSql } from '../facts/gone-page-facts.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';

/** Pure single-note restatement pages that expire on normal retention schedules. */
export const RESTATEMENT_PAGE_SQL = (alias: string): string =>
  `${alias}.type IN ('atom', 'event')`;

/** Synthesized concepts automatically rebuilt by `synthesize_concepts` (#9653). */
export const SYNTHESIZED_CONCEPT_SQL = (alias: string): string =>
  `(${alias}.type = 'concept' AND COALESCE(${alias}.frontmatter->>'synthesized_by', '') LIKE 'synthesize_concepts%')`;

/** Pages eligible to be hidden/cascaded during an automatic retention purge. */
export const RETENTION_CASCADE_PAGE_SQL = (alias: string): string =>
  `(${RESTATEMENT_PAGE_SQL(alias)} OR ${SYNTHESIZED_CONCEPT_SQL(alias)})`;

/**
 * #9653 + #13501: pages hidden solely by an input purge (`needs_rederive.marked_at = pages.deleted_at`)
 * that automatic 72h retention expiry keeps rather than hard-deleting permanently:
 * - Every `type = 'concept'` page keeps the exact base #9653 hold for every input-purge
 *   reason (retention, legacy `page purge`, `restore replay`, `purge:<token>`, and explicit
 *   `explicit page purge:*`).
 * - Non-concept, non-restatement pages are held ONLY on `retention purge%` and legacy ambiguous
 *   `page purge%` marks so wrongly-hidden pages survive past 72h until repaired while explicit
 *   fact/page purges and restore replays on ordinary notes expire normally after 72h.
 */
export async function readRederiveHeldPages(engine: Pick<BrainEngine, 'executeRaw'>): Promise<number[]> {
  const rows = await engine.executeRaw<{ id: number | string }>(
    `SELECT p.id FROM pages p
      WHERE p.deleted_at IS NOT NULL
        AND p.type NOT IN ('atom', 'event')
        AND EXISTS (
          SELECT 1 FROM needs_rederive n
           WHERE n.derived_table = 'pages'
             AND n.derived_id = p.id::text
             AND n.marked_at = p.deleted_at
             AND (
               p.type = 'concept'
               OR n.reason LIKE 'retention purge%'
               OR n.reason LIKE 'page purge%'
             )
        )`,
  );
  return rows.map(row => Number(row.id));
}

const STOPWORDS = new Set([
  'about', 'after', 'again', 'against', 'almost', 'alone', 'along', 'already', 'also', 'although',
  'always', 'among', 'another', 'around', 'because', 'been', 'before', 'being', 'below', 'between',
  'both', 'could', 'doing', 'down', 'during', 'each', 'either', 'else', 'enough', 'even', 'ever',
  'every', 'from', 'further', 'have', 'having', 'here', 'hers', 'herself', 'himself', 'however',
  'into', 'itself', 'just', 'like', 'many', 'more', 'most', 'much', 'must', 'myself', 'neither',
  'never', 'none', 'nothing', 'often', 'only', 'other', 'others', 'ours', 'ourselves', 'over',
  'quite', 'rather', 'really', 'same', 'several', 'shall', 'should', 'since', 'some', 'someone',
  'something', 'sometimes', 'still', 'such', 'than', 'that', 'their', 'theirs', 'them', 'themselves',
  'then', 'there', 'these', 'they', 'this', 'those', 'though', 'through', 'throughout', 'thus',
  'together', 'under', 'until', 'upon', 'very', 'were', 'what', 'whatever', 'when', 'where',
  'whether', 'which', 'while', 'whom', 'whose', 'will', 'with', 'within', 'without', 'would',
  'your', 'yours', 'yourself', 'yourselves',
]);

const GENERIC_HEADINGS = new Set([
  'notes', 'note', 'summary', 'timeline', 'context', 'overview', 'details', 'detail',
  'references', 'reference', 'links', 'background', 'actions', 'tasks', 'open', 'closed',
  'facts', 'takes', 'sources', 'history', 'metadata', 'related', 'misc', 'other',
  'action items', 'next steps', 'key takeaways', 'takeaways', 'open questions', 'questions',
  'follow up', 'follow-up', 'follow ups', 'decisions', 'highlights', 'agenda',
  'meeting notes', 'status', 'updates', 'update', 'goals', 'todos', 'todo',
  'blockers', 'risks', 'metrics', 'people', 'log', 'journal', 'reflections',
]);

const BOILERPLATE_CELL_VALUES = new Set([
  'yes', 'no', 'true', 'false', 'n/a', 'na', 'none', 'null', 'active', 'inactive',
  'open', 'closed', 'done', 'pending', 'draft', 'high', 'medium', 'low', 'world',
  'private', 'public', 'fact', 'preference', 'commitment', 'inferred', 'note',
]);

const GENERIC_TABLE_HEADERS = new Set([
  '#', 'id', 'key', 'field', 'name', 'value', 'val', 'topic', 'detail', 'details',
  'item', 'type', 'kind', 'status', 'date', 'notes', 'note', 'description', 'desc',
  'category', 'metric', 'source', 'label', 'column', 'count', 'summary', 'title',
  'owner', 'author', 'role', 'attribute', 'property', 'parameter', 'setting',
  'claim', 'confidence', 'visibility', 'notability', 'valid_from', 'valid_until', 'context',
  'who', 'weight', 'since',
]);

const SYSTEM_FRONTMATTER_KEYS = new Set([
  'title', 'type', 'visibility', 'aliases', 'dream_generated', 'synthesized_by', 'id',
  'revision', 'source_id', 'created_at', 'updated_at', 'source_slug', 'source_hash',
  'extracted_at', 'trust_tier', 'content_hash', 'body_storage', 'body_bytes', 'slug',
  'ingested_at', 'ingested_via', 'source_kind', 'captured_at', 'quarantine',
  'content_flag', 'embed_skip', 'atoms_scan_hash', 'content_origin', 'write_origin',
  'imported_at', 'synced_at', 'schema_version', 'gbrain_id',
]);

// Capture BOTH the target (group 1) and optional display label after '|' (group 2).
const WIKILINK_TARGET_RE = /\[\[([^\[\]|#]+)(?:#[^\[\]|]*)?(?:\|([^\[\]]+))?\]\]/g;
const UNICODE_WORD_RE = /[\p{L}\p{M}\p{N}]+(?:['-][\p{L}\p{M}\p{N}]+)*/gu;
// True non-Latin scripts only (accented Latin letters like é, ü, ñ stay in Script=Latin).
const NON_LATIN_LETTER_RE = /(?!\p{Script=Latin})\p{L}/u;
const NON_LATIN_SPAN_RE = /(?:(?!\p{Script=Latin})[\p{L}\p{M}]+[\s\p{P}\p{S}]*)+/gu;
const SHORT_STOPWORDS = new Set([
  'a', 'am', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'did', 'do',
  'for', 'get', 'got', 'had', 'has', 'he', 'her', 'him', 'his', 'how', 'i', 'if', 'in', 'is',
  'it', 'its', 'let', 'may', 'me', 'my', 'no', 'nor', 'not', 'now', 'of', 'off', 'on', 'one',
  'or', 'our', 'out', 'own', 'per', 'put', 'ran', 'say', 'see', 'she', 'so', 'the', 'to', 'too',
  'two', 'up', 'us', 'use', 'was', 'way', 'we', 'who', 'why', 'yes', 'yet', 'you',
]);
const ABBREV_DOT_RE = /(?:\b(?:dr|mr|mrs|ms|prof|sr|jr|st|vs|etc|no|fig|inc|ltd|corp|co|e\.g|i\.e|[a-z])|\.\w)$/i;
const SENTENCE_SPLIT_RE = /[.!?\u3002\uFF01\uFF1F\u0964\u061B;\n]+/;
const SUBCLAUSE_SPLIT_RE = /(?:[,:()—–]|\s+-\s+)+/;

function splitSentences(text: string): string[] {
  const out: string[] = [];
  let buf = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '\n' || ch === ';' || ch === '!' || ch === '?' || ch === '\u3002' || ch === '\uFF01' || ch === '\uFF1F' || ch === '\u0964' || ch === '\u061B') {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
      continue;
    }
    if (ch === '.') {
      const next = text[i + 1] ?? '';
      const isDecimalOrInternal = /\w/.test(next);
      const isAbbrev = ABBREV_DOT_RE.test(buf.trimEnd());
      if (!isDecimalOrInternal && !isAbbrev) {
        if (buf.trim()) out.push(buf.trim());
        buf = '';
        continue;
      }
    }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const URL_RE = /https?:\/\/[^\s<>"')\]}]+/gi;
const HASHTAG_RE = /(?:^|\s)(#[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}_-]{2,})/gu;
const DIGIT_TOKEN_RE = /(?<![\p{L}\p{M}\p{N}])(?=[A-Za-z0-9_.:/-]*\d)[A-Za-z0-9][A-Za-z0-9_.:/-]{3,}(?![\p{L}\p{M}\p{N}])/gu;
const GROUPED_NUMBER_RE = /(?<![\p{L}\p{M}\p{N}])\d{1,3}(?:[,\u00A0'\u2019 ]\d{3})+(?:\.\d+)?(?![\p{L}\p{M}\p{N}])/gu;
const PLAIN_YEAR_RE = /^(?:19|20)\d{2}$/;
const PLAIN_DATE_RE = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[t ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?z?)?|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})$/i;
const PLAIN_TIME_RE = /^\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?z?$/i;
const SENSITIVE_CODE_CONTEXT_RE = /\b(?:pin|passcode|pass\s*code|access\s*code|door\s*code|gate\s*code|lock\s*code|alarm\s*code|entry\s*code|security\s*code|code|keypad|combo|combination|vault|safe|otp|2fa|mfa|secret|password|badge|locker|ssn|last\s*(?:4|four))\b/i;
const TABLE_SEP_RE = /^\|?[\s:|-]+\|?$/;
const HR_RE = /^[-*_]{3,}$/;
const GBRAIN_FENCE_BEGIN_RE = /^<!---?\s*gbrain:(facts|takes|timeline):begin\s*-->$/i;
const GBRAIN_FENCE_END_RE = /^<!---?\s*gbrain:(facts|takes|timeline):end\s*-->$/i;

function foldQuotes(text: string): string {
  return text
    .replace(/[\u2018\u2019\u2032\u02BC]/g, "'")
    .replace(/[\u201C\u201D\u2033\u00AB\u00BB]/g, '"');
}

function canonicalizeForMatch(text: string): string {
  return foldQuotes(text.normalize('NFC'))
    .replace(WIKILINK_TARGET_RE, (_, _slug: string, label?: string) => (label ? ' ' + label + ' ' : ' '))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, ' $1 ')
    .replace(/^\s*(?:>\s*)+/gm, '')
    .replace(/^\s*[-*+]\s*\[[ xX]\]\s*/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/(\*\*|__|~~|\x60|\*|_)/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function isDateOrTimeOnly(norm: string): boolean {
  const compact = norm.replace(/\s+/g, '');
  return !compact || PLAIN_DATE_RE.test(compact) || PLAIN_TIME_RE.test(compact) || PLAIN_YEAR_RE.test(compact);
}

function compactNonLatin(text: string): string {
  return foldQuotes(text.normalize('NFC')).toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
}

function stripWikilinksAndMarkdown(text: string): string {
  return foldQuotes(text.normalize('NFC'))
    .replace(WIKILINK_TARGET_RE, (_, _slug: string, label?: string) => (label ? ' ' + label + ' ' : ' '))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, ' $1 ')
    .replace(/^\s*(?:>\s*)+/gm, '')
    .replace(/^\s*[-*+]\s*\[[ xX]\]\s*/gm, '')
    .replace(/[#*_~>\x60()\[\]{}|]/g, ' ');
}

function tokenizeWords(text: string): string[] {
  const cleaned = stripWikilinksAndMarkdown(text).toLowerCase();
  return cleaned.match(UNICODE_WORD_RE) ?? [];
}

function isContentWord(word: string): boolean {
  return [...word].length >= 4 && !STOPWORDS.has(word) && !/^\d+$/.test(word);
}

function isAnyContentWord(word: string): boolean {
  return !STOPWORDS.has(word) && !SHORT_STOPWORDS.has(word) && /\p{L}/u.test(word);
}

function extractWordShingles(text: string): { strong: Set<string>; weak: Set<string>; all: Set<string> } {
  const strong = new Set<string>();
  const weak = new Set<string>();
  const all = new Set<string>();
  const words = tokenizeWords(text);
  for (let i = 0; i + 5 <= words.length; i++) {
    const slice = words.slice(i, i + 5);
    const key = slice.join(' ');
    all.add(key);
    let strongCount = 0;
    let anyCount = 0;
    for (const w of slice) {
      if (isContentWord(w)) strongCount++;
      if (isAnyContentWord(w)) anyCount++;
    }
    if (strongCount >= 2) strong.add(key);
    else if (anyCount >= 1) weak.add(key);
  }
  return { strong, weak, all };
}

/**
 * Extract 5-codepoint sliding shingles ONLY over true non-Latin script spans
 * (CJK, Japanese, spaced Korean, Hindi/Devanagari with combining marks, Thai, Arabic, etc.),
 * keeping accented Latin words out of character shingling, plus 2..4 codepoint short non-Latin spans
 * and a flag for untestable 1-codepoint non-Latin spans.
 */
function extractNonLatinSignatures(text: string): { shingles: Set<string>; shortSpans: Set<string>; hasSingleChar: boolean } {
  const shingles = new Set<string>();
  const shortSpans = new Set<string>();
  let hasSingleChar = false;
  const cleaned = stripWikilinksAndMarkdown(text);
  for (const part of cleaned.split(SENTENCE_SPLIT_RE)) {
    for (const m of part.matchAll(NON_LATIN_SPAN_RE)) {
      const compact = compactNonLatin(m[0]);
      const chars = [...compact];
      if (chars.length >= 5) {
        for (let i = 0; i + 5 <= chars.length; i++) {
          shingles.add(chars.slice(i, i + 5).join(''));
        }
      } else if (chars.length >= 2) {
        shortSpans.add(compact);
      } else if (chars.length === 1) {
        hasSingleChar = true;
      }
    }
  }
  return { shingles, shortSpans, hasSingleChar };
}

function extractQuotedSpans(text: string): string[] {
  const quotes: string[] = [];
  for (const m of text.normalize('NFC').matchAll(/["\u201c\u300c\u300e\u00ab]([^"\u201c\u201d\u300c\u300d\u300e\u300f\u00ab\u00bb\n]{4,240})["\u201d\u300d\u300f\u00bb]/g)) {
    const norm = canonicalizeForMatch(m[1] ?? '');
    if (norm.length >= 4 && !isDateOrTimeOnly(norm)) quotes.push(norm);
  }
  return quotes;
}

function extractDistinctiveTokens(text: string, contextHint?: string): string[] {
  const tokens = new Set<string>();
  // Preserve aliased display labels while dropping target slugs of unrelated live pages.
  const prose = foldQuotes(text.normalize('NFC')).replace(WIKILINK_TARGET_RE, (_, _slug: string, label?: string) => (label ? ' ' + label + ' ' : ' '));
  const hintSensitive = Boolean(contextHint && SENSITIVE_CODE_CONTEXT_RE.test(contextHint.replace(/[_-]+/g, ' ')));
  for (const m of prose.matchAll(EMAIL_RE)) tokens.add(m[0].toLowerCase());
  for (const m of prose.matchAll(URL_RE)) tokens.add(m[0].toLowerCase().replace(/[.,;:!?)]+$/, ''));
  for (const m of prose.matchAll(HASHTAG_RE)) {
    const tag = (m[1] ?? '').toLowerCase();
    if (tag.length >= 4) tokens.add(tag);
  }
  for (const m of prose.matchAll(GROUPED_NUMBER_RE)) {
    const stripped = m[0].replace(/[,\u00A0'\u2019 ]+/g, '');
    if (stripped.replace(/\D/g, '').length >= 4) tokens.add(stripped);
  }
  for (const m of prose.matchAll(DIGIT_TOKEN_RE)) {
    // Trim leading/trailing punctuation so sentence-final codes like "4829." normalize to "4829".
    const tok = m[0].toLowerCase().replace(/^[:/.-]+/, '').replace(/[.,;:!?/-]+$/, '');
    if (tok.length < 4 || !/\d/.test(tok)) continue;
    if (PLAIN_DATE_RE.test(tok) || PLAIN_TIME_RE.test(tok)) continue;
    if (PLAIN_YEAR_RE.test(tok)) {
      const idx = m.index ?? 0;
      const win = prose.slice(Math.max(0, idx - 40), idx + m[0].length + 20);
      if (!hintSensitive && !SENSITIVE_CODE_CONTEXT_RE.test(win)) continue;
    }
    tokens.add(tok);
  }
  return [...tokens];
}

function hasBoundaryMatch(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || !haystackLower) return false;
  const firstChar = [...needleLower][0] ?? '';
  const lastChar = [...needleLower].pop() ?? '';
  const firstNonLatin = NON_LATIN_LETTER_RE.test(firstChar);
  const lastNonLatin = NON_LATIN_LETTER_RE.test(lastChar);
  let idx = haystackLower.indexOf(needleLower);
  while (idx >= 0) {
    const before = idx > 0 ? haystackLower[idx - 1]! : '';
    const after = idx + needleLower.length < haystackLower.length ? haystackLower[idx + needleLower.length]! : '';
    const okBefore = firstNonLatin || !before || !/[\p{L}\p{M}\p{N}_/-]/u.test(before);
    const okAfter = lastNonLatin || !after || !/[\p{L}\p{M}\p{N}_/-]/u.test(after);
    if (okBefore && okAfter) return true;
    idx = haystackLower.indexOf(needleLower, idx + 1);
  }
  return false;
}

/**
 * Extract user-authored string/number values (with their key path as context) from frontmatter
 * without emitting JSON key names or system boilerplate. Sets `truncated: true` if nesting exceeds
 * depth 5 so callers fail closed instead of silently skipping deep values.
 */
function extractFrontmatterValues(
  fm: Record<string, unknown> | null,
): { entries: Array<{ key: string; value: string }>; truncated: boolean } {
  if (!fm || typeof fm !== 'object') return { entries: [], truncated: false };
  const entries: Array<{ key: string; value: string }> = [];
  let truncated = false;
  const walk = (val: unknown, depth: number, keyHint: string) => {
    if (val === null || val === undefined) return;
    if (depth > 5) {
      truncated = true;
      return;
    }
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) entries.push({ key: keyHint, value: trimmed });
      return;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      entries.push({ key: keyHint, value: String(val) });
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) walk(item, depth + 1, keyHint);
      return;
    }
    if (typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (depth === 0 && SYSTEM_FRONTMATTER_KEYS.has(k.toLowerCase())) continue;
        walk(v, depth + 1, keyHint ? `${keyHint} ${k}` : k);
      }
    }
  };
  walk(fm, 0, '');
  return { entries, truncated };
}

interface PurgedSignature {
  unreadable: boolean;
  pageIds: Set<number>;
  factIds: Set<number>;
  takeIds: Set<number>;
  timelineIds: Set<number>;
  slugsLower: Set<string>;
  basenamesLower: Set<string>;
  strongTitlesLower: Set<string>;
  weakTitlesLower: Set<string>;
  strongNonLatinNames: Set<string>;
  weakNonLatinSpans: Set<string>;
  distinctiveTokens: Set<string>;
  claimsLower: Set<string>;
  quotesLower: Set<string>;
  clausesLower: Set<string>;
  weakClausesLower: Set<string>;
  weakWordsLower: Set<string>;
  wordShingles: Set<string>;
  weakWordShingles: Set<string>;
  charShingles: Set<string>;
}

interface PageRow {
  id: number | string;
  source_id: string;
  slug: string;
  type: string;
  title: string | null;
  source_path: string | null;
  frontmatter: Record<string, unknown> | null;
  compiled_truth: string | null;
  timeline: string | null;
  body_storage: string | null;
  body_bytes: number | string | null;
}

interface VersionRow {
  page_id: number | string;
  title: string | null;
  frontmatter: Record<string, unknown> | null;
  compiled_truth: string | null;
  timeline: string | null;
  body_storage: string | null;
}

async function readPageText(engine: BrainEngine, row: PageRow): Promise<{ unreadable: boolean; body: string }> {
  if (row.body_storage === 'segmented') {
    if (Number(row.body_bytes ?? 0) > PAGE_MAX_BYTES) return { unreadable: true, body: '' };
    const { materializeSegmentedBody } = await import('../page-body/ingest.ts');
    const body = await materializeSegmentedBody(engine, Number(row.id), row.source_id);
    return { unreadable: false, body: `${body.compiled_truth ?? ''}\n${body.timeline ?? ''}` };
  }
  return { unreadable: false, body: `${row.compiled_truth ?? ''}\n${row.timeline ?? ''}` };
}

function isSynthesizedConceptRow(row: Pick<PageRow, 'type' | 'frontmatter'>): boolean {
  const synthBy = row.frontmatter && typeof row.frontmatter.synthesized_by === 'string'
    ? row.frontmatter.synthesized_by
    : '';
  return row.type === 'concept' && synthBy.startsWith('synthesize_concepts');
}

function addNameOrAlias(sig: PurgedSignature, raw: string | null | undefined): void {
  if (!raw) return;
  const norm = canonicalizeForMatch(raw);
  if (!norm || isDateOrTimeOnly(norm)) return;
  const words = tokenizeWords(raw);
  const chars = [...norm.replace(/\s+/g, '')];
  if (chars.length < 2) {
    sig.unreadable = true;
    return;
  }
  if (NON_LATIN_LETTER_RE.test(norm)) {
    // Always keep exact canonical form (handles mixed-script like "Project 蓝鸟" and "项目42")!
    if (words.length >= 2 || chars.length >= 3) sig.strongTitlesLower.add(norm);
    else sig.weakTitlesLower.add(norm);
    // Also add pure non-Latin spans for unspaced CJK/Indic/Korean substring matching.
    const nl = extractNonLatinSignatures(raw);
    for (const cs of nl.shingles) sig.charShingles.add(cs);
    for (const sp of nl.shortSpans) {
      if ([...sp].length >= 3) sig.strongNonLatinNames.add(sp);
      else sig.weakNonLatinSpans.add(sp);
    }
    return;
  }
  if (words.length >= 2 && !GENERIC_HEADINGS.has(norm)) {
    sig.strongTitlesLower.add(norm);
  } else if (!GENERIC_HEADINGS.has(norm)) {
    // Single-word titles (e.g. "Health", "Visibility") still hide on match, as weak/uncertain so concepts keep 72h hold.
    sig.weakTitlesLower.add(norm);
  }
}

function extractFrontmatterAliases(fm: Record<string, unknown> | null): string[] {
  if (!fm || !('aliases' in fm)) return [];
  const raw = fm.aliases;
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
  return [];
}

function ingestSegmentIntoSignature(
  sig: PurgedSignature,
  segment: string,
  opts: { isHeading?: boolean; isTableCell?: boolean; contextHint?: string; skipWikilinkRecurse?: boolean } = {},
): void {
  const trimmed = segment.trim();
  if (!trimmed) return;
  const normWhole = canonicalizeForMatch(trimmed);
  if (!normWhole) return;
  const compactWhole = normWhole.replace(/\s+/g, '');
  const hintSensitive = Boolean(opts.contextHint && SENSITIVE_CODE_CONTEXT_RE.test(opts.contextHint.replace(/[_-]+/g, ' ')));
  // Catch separated year-shaped PINs/access codes (table cell, frontmatter key, or heading context) BEFORE date-only return!
  if (PLAIN_YEAR_RE.test(compactWhole) && hintSensitive) {
    sig.distinctiveTokens.add(compactWhole);
    return;
  }
  if (isDateOrTimeOnly(normWhole)) return;
  if (opts.isHeading && GENERIC_HEADINGS.has(normWhole)) return;
  if (opts.isTableCell && BOILERPLATE_CELL_VALUES.has(normWhole)) return;

  // Index each aliased wikilink display label independently so short labels (e.g. [[live|Terminate Dana Friday]])
  // are never glued exclusively to surrounding words.
  if (!opts.skipWikilinkRecurse && trimmed.includes('[[')) {
    for (const m of trimmed.normalize('NFC').matchAll(WIKILINK_TARGET_RE)) {
      const label = m[2]?.trim();
      if (label) ingestSegmentIntoSignature(sig, label, { contextHint: opts.contextHint, skipWikilinkRecurse: true });
    }
  }

  for (const q of extractQuotedSpans(trimmed)) sig.quotesLower.add(q);
  for (const tok of extractDistinctiveTokens(trimmed, opts.contextHint)) sig.distinctiveTokens.add(tok);

  for (const sent of splitSentences(trimmed)) {
    const sTrim = sent.trim();
    if (!sTrim) continue;
    const norm = canonicalizeForMatch(sTrim);
    if (!norm) continue;
    const compactSent = norm.replace(/\s+/g, '');
    if (PLAIN_YEAR_RE.test(compactSent) && hintSensitive) {
      sig.distinctiveTokens.add(compactSent);
      continue;
    }
    if (isDateOrTimeOnly(norm)) continue;
    if (opts.isHeading && GENERIC_HEADINGS.has(norm)) continue;
    if (opts.isTableCell && BOILERPLATE_CELL_VALUES.has(norm)) continue;

    let sentAdded = 0;
    for (const tok of extractDistinctiveTokens(sTrim, opts.contextHint)) { sig.distinctiveTokens.add(tok); sentAdded++; }
    for (const q of extractQuotedSpans(sTrim)) { sig.quotesLower.add(q); sentAdded++; }
    const sh = extractWordShingles(sTrim);
    for (const s of sh.strong) { sig.wordShingles.add(s); sentAdded++; }
    for (const s of sh.weak) { sig.weakWordShingles.add(s); sentAdded++; }
    const nl = extractNonLatinSignatures(sTrim);
    for (const cs of nl.shingles) { sig.charShingles.add(cs); sentAdded++; }
    for (const sp of nl.shortSpans) {
      if ([...sp].length >= 3) sig.strongNonLatinNames.add(sp);
      else sig.weakNonLatinSpans.add(sp);
      sentAdded++;
    }

    // Index comma/colon/paren/dash sub-clauses independently even when another token or shingle
    // was already added elsewhere in the sentence (e.g. "Sam has HIV, see #results").
    const subParts = sTrim.split(SUBCLAUSE_SPLIT_RE).map(p => p.trim()).filter(Boolean);
    if (subParts.length > 1) {
      for (const sub of subParts) {
        const subNorm = canonicalizeForMatch(sub);
        if (!subNorm || isDateOrTimeOnly(subNorm)) continue;
        const subWords = tokenizeWords(sub);
        if (subWords.length >= 5) continue; // 5+ word sub-clauses are already covered by strong+weak 5-word shingles
        const subCompactLen = [...subNorm.replace(/\s+/g, '')].length;
        if (subWords.length >= 3 && subCompactLen >= 6 && subWords.some(isAnyContentWord)) {
          sig.weakClausesLower.add(subNorm);
          sentAdded++;
        } else if (subWords.length === 2 && subCompactLen >= 6 && subWords.every(isAnyContentWord)) {
          sig.weakClausesLower.add(subNorm);
          sentAdded++;
        }
      }
    }

    if (nl.hasSingleChar && sentAdded === 0) {
      // Untestable 1-codepoint non-Latin sentence/cell/heading (e.g. "癌") -> fail closed!
      sig.unreadable = true;
      continue;
    }

    if (sentAdded === 0) {
      const compactLen = [...compactSent].length;
      const words = tokenizeWords(sTrim);
      if (words.length >= 2 && compactLen >= 6) {
        // Headings and short 2-word cells match as weak; substantive 3+ word clauses match as strong.
        if (opts.isHeading || words.length < 3) sig.weakClausesLower.add(norm);
        else sig.clausesLower.add(norm);
      } else if (words.length === 1 && (STOPWORDS.has(words[0]!) || SHORT_STOPWORDS.has(words[0]!))) {
        // Pure stopword remnant (e.g. "See [[other]]." after stripping the bare wikilink target) is not a secret.
        continue;
      } else if (words.length === 1 && !STOPWORDS.has(words[0]!) && !SHORT_STOPWORDS.has(words[0]!) && [...words[0]!].length >= 4 && !/^\d+$/.test(words[0]!)) {
        // Single-word data cell, frontmatter value, or non-generic heading (e.g. "Leukemia", "Melanoma"):
        // match on word boundary as weak. Standalone 1-word prose (e.g. "Canceled") ALSO fails closed as uncertain.
        sig.weakWordsLower.add(words[0]!);
        if (!opts.isHeading && !opts.isTableCell) sig.unreadable = true;
      } else if (compactLen >= 2) {
        // Shorter untestable prose/cell/heading -> fail closed!
        sig.unreadable = true;
      } else if (compactLen === 1 && /\p{L}/u.test(compactSent)) {
        // Untestable single-letter value/cell (e.g. "| Blood type | O |") -> fail closed!
        sig.unreadable = true;
      }
    }
  }
}

function isTableSeparatorLine(line: string): boolean {
  return line.includes('|') && line.includes('-') && TABLE_SEP_RE.test(line);
}

function isGenericHeaderRow(cells: readonly string[]): boolean {
  const nonEmpty = cells.map(c => canonicalizeForMatch(c)).filter(Boolean);
  return nonEmpty.length > 0 && nonEmpty.every(c => GENERIC_TABLE_HEADERS.has(c));
}

function ingestBodyTextIntoSignature(sig: PurgedSignature, body: string): void {
  const nfc = body.normalize('NFC');
  const lines = nfc.split(/\r?\n/);
  let inGbrainFence: string | null = null;
  let inTableBlock = false;
  let tableHeaders: string[] = [];
  let lastHeading: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || HR_RE.test(line)) {
      inTableBlock = false;
      tableHeaders = [];
      continue;
    }

    const beginMatch = line.match(GBRAIN_FENCE_BEGIN_RE);
    if (beginMatch) {
      inGbrainFence = beginMatch[1]!.toLowerCase();
      inTableBlock = false;
      tableHeaders = [];
      continue;
    }
    if (GBRAIN_FENCE_END_RE.test(line)) {
      inGbrainFence = null;
      inTableBlock = false;
      tableHeaders = [];
      continue;
    }

    if (isTableSeparatorLine(line)) {
      inTableBlock = true;
      continue;
    }

    // Markdown headings: strip leading # markers, track nearest heading for context, and ingest heading text.
    const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      inTableBlock = false;
      tableHeaders = [];
      lastHeading = headingMatch[1]!.trim();
      ingestSegmentIntoSignature(sig, lastHeading, { isHeading: true });
      continue;
    }

    // Markdown table rows: support BOTH outer-piped ("| a | b |") AND outer-pipe-less ("a | b") tables!
    const nextLine = i + 1 < lines.length ? lines[i + 1]!.trim() : '';
    const nextIsSep = Boolean(nextLine && isTableSeparatorLine(nextLine));
    const isTableRow = line.includes('|') && (line.startsWith('|') || line.endsWith('|') || nextIsSep || inTableBlock);
    if (isTableRow) {
      inTableBlock = true;
      const rawCells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      if (nextIsSep) {
        tableHeaders = rawCells;
        // Skip first row ONLY inside gbrain:facts / gbrain:takes fences OR when every cell is a generic column name;
        // key/value tables with real data in row 1 (e.g. "| Door code | 4829 |") MUST be ingested!
        if (inGbrainFence === 'facts' || inGbrainFence === 'takes' || isGenericHeaderRow(rawCells)) {
          i++;
          continue;
        }
      }
      if (inGbrainFence === 'facts' || inGbrainFence === 'takes') {
        // GBrain facts/takes fence: | # | claim | kind | confidence | visibility | notability | ... | context |
        // Ingest ONLY the claim cell (index 1, stripping ~~strikethrough~~) and non-boilerplate context cell.
        const claimCell = (rawCells[1] ?? '').replace(/^~~|~~$/g, '').trim();
        if (claimCell) {
          const canonClaim = canonicalizeForMatch(claimCell);
          if (canonClaim.length >= 6 && !isDateOrTimeOnly(canonClaim)) sig.claimsLower.add(canonClaim);
          ingestSegmentIntoSignature(sig, claimCell);
        }
        const ctxCell = (rawCells[9] ?? '').trim();
        if (ctxCell && !/^(?:superseded by #\d+|forgotten:.*)$/i.test(ctxCell)) {
          ingestSegmentIntoSignature(sig, ctxCell, { isTableCell: true });
        }
        continue;
      }
      const rowContext = rawCells.join(' ');
      for (let colIdx = 0; colIdx < rawCells.length; colIdx++) {
        const cell = rawCells[colIdx]!;
        if (!cell || TABLE_SEP_RE.test(cell)) continue;
        const cellContext = [lastHeading, tableHeaders[colIdx], rowContext].filter(Boolean).join(' ');
        ingestSegmentIntoSignature(sig, cell, { isTableCell: true, contextHint: cellContext });
      }
      continue;
    }

    inTableBlock = false;
    tableHeaders = [];
    ingestSegmentIntoSignature(sig, line, { contextHint: lastHeading });
  }
}

function matchesSignature(sig: PurgedSignature, textRaw: string): 'strong' | 'weak' | null {
  const nfc = textRaw.normalize('NFC');
  const lower = foldQuotes(nfc).toLowerCase();
  const canon = canonicalizeForMatch(nfc);
  for (const slug of sig.slugsLower) {
    if (hasBoundaryMatch(lower, slug)) return 'strong';
  }
  for (const m of nfc.matchAll(WIKILINK_TARGET_RE)) {
    const target = (m[1] ?? '').trim().replace(/\.md$/i, '').toLowerCase();
    if (!target) continue;
    if (sig.slugsLower.has(target) || sig.basenamesLower.has(target)) return 'strong';
  }
  if (sig.distinctiveTokens.size > 0) {
    const candGroupedNums = new Set<string>();
    for (const m of lower.matchAll(GROUPED_NUMBER_RE)) {
      candGroupedNums.add(m[0].replace(/[,\u00A0'\u2019 ]+/g, ''));
    }
    for (const tok of sig.distinctiveTokens) {
      if (hasBoundaryMatch(lower, tok) || candGroupedNums.has(tok)) return 'strong';
    }
  }
  for (const claim of sig.claimsLower) {
    if (canon.includes(claim)) return 'strong';
  }
  for (const quote of sig.quotesLower) {
    if (canon.includes(quote)) return 'strong';
  }
  for (const clause of sig.clausesLower) {
    if (canon.includes(clause)) return 'strong';
  }
  for (const title of sig.strongTitlesLower) {
    if (hasBoundaryMatch(canon, title)) return 'strong';
  }
  let matchedWeak = false;
  if (sig.wordShingles.size > 0 || sig.weakWordShingles.size > 0) {
    const candidateShingles = extractWordShingles(nfc).all;
    for (const shingle of candidateShingles) {
      if (sig.wordShingles.has(shingle)) return 'strong';
      if (sig.weakWordShingles.has(shingle)) matchedWeak = true;
    }
  }
  if (sig.strongNonLatinNames.size > 0 || sig.weakNonLatinSpans.size > 0 || sig.charShingles.size > 0) {
    const stripped = stripWikilinksAndMarkdown(nfc);
    const nonLatinCompacts: string[] = [];
    for (const m of stripped.matchAll(NON_LATIN_SPAN_RE)) {
      const c = compactNonLatin(m[0]);
      if (c) nonLatinCompacts.push(c);
    }
    for (const candCompact of nonLatinCompacts) {
      for (const name of sig.strongNonLatinNames) {
        if (candCompact.includes(name)) return 'strong';
      }
      if (sig.charShingles.size > 0) {
        const chars = [...candCompact];
        for (let i = 0; i + 5 <= chars.length; i++) {
          if (sig.charShingles.has(chars.slice(i, i + 5).join(''))) return 'strong';
        }
      }
      for (const span of sig.weakNonLatinSpans) {
        if (candCompact.includes(span)) matchedWeak = true;
      }
    }
  }
  if (matchedWeak) return 'weak';
  for (const title of sig.weakTitlesLower) {
    if (hasBoundaryMatch(canon, title)) return 'weak';
  }
  for (const clause of sig.weakClausesLower) {
    if (hasBoundaryMatch(canon, clause)) return 'weak';
  }
  for (const word of sig.weakWordsLower) {
    if (hasBoundaryMatch(canon, word)) return 'weak';
  }
  return null;
}

/** Resolve up to 50 spared derived page slugs for explicit-purge review receipts (#13501). */
export async function readSparedPageSlugs(
  engine: Pick<BrainEngine, 'executeRaw'>,
  pageIds: readonly number[],
): Promise<string[]> {
  if (!pageIds.length) return [];
  const rows = await engine.executeRaw<{ slug: string }>(
    'SELECT slug FROM pages WHERE id = ANY($1::int[]) ORDER BY slug LIMIT 50',
    [[...pageIds]],
  );
  return rows.map(r => r.slug);
}

export interface ExplicitDerivedPageFilter {
  filterPageIds: (
    candidatePageIds: readonly number[],
    cascadedPageIds: readonly number[],
    cascadedExtra?: { factIds?: readonly number[]; takeIds?: readonly number[]; timelineIds?: readonly number[] },
  ) => Promise<Set<number>>;
  /**
   * Subset of hidden page IDs that were hidden ONLY out of uncertainty (e.g. untestable root,
   * unreadable candidate/version, no live other input, or uncited candidate) rather than a proven
   * link or content match. Still non-restorable by repair, while concepts keep the #9653 72h hold.
   */
  uncertainPageIds: Set<number>;
}

/**
 * Build a stateful, fail-closed page filter for explicit `delete_page --purge`.
 * Returns `{ filterPageIds, uncertainPageIds }` for `derivedRowsFrom(..., { filterPageIds })`.
 */
export function createExplicitDerivedPageFilter(
  engine: BrainEngine,
  opts: { sourceId: string; purgedPageIds: readonly number[]; needles?: readonly string[] },
): ExplicitDerivedPageFilter {
  const sig: PurgedSignature = {
    unreadable: false,
    pageIds: new Set<number>(),
    factIds: new Set<number>(),
    takeIds: new Set<number>(),
    timelineIds: new Set<number>(),
    slugsLower: new Set<string>(),
    basenamesLower: new Set<string>(),
    strongTitlesLower: new Set<string>(),
    weakTitlesLower: new Set<string>(),
    strongNonLatinNames: new Set<string>(),
    weakNonLatinSpans: new Set<string>(),
    distinctiveTokens: new Set<string>(),
    claimsLower: new Set<string>(),
    quotesLower: new Set<string>(),
    clausesLower: new Set<string>(),
    weakClausesLower: new Set<string>(),
    weakWordsLower: new Set<string>(),
    wordShingles: new Set<string>(),
    weakWordShingles: new Set<string>(),
    charShingles: new Set<string>(),
  };
  const uncertainPageIds = new Set<number>();

  for (const n of opts.needles ?? []) {
    const norm = canonicalizeForMatch(n);
    if (norm.length >= 6 && !isDateOrTimeOnly(norm)) sig.claimsLower.add(norm);
    ingestBodyTextIntoSignature(sig, n);
  }

  async function ingestPurgedPages(ids: readonly number[]): Promise<void> {
    const fresh = ids.filter(id => Number.isFinite(id) && !sig.pageIds.has(id));
    if (!fresh.length) return;
    const pages = await engine.executeRaw<PageRow>(
      `SELECT id, source_id, slug, type, title, source_path, frontmatter, compiled_truth, timeline, body_storage, body_bytes
         FROM pages WHERE id = ANY($1::int[])`,
      [fresh],
    );
    const bySource = new Map<string, string[]>();
    for (const p of pages) {
      const pid = Number(p.id);
      sig.pageIds.add(pid);
      if (p.slug) {
        const lowerSlug = p.slug.toLowerCase();
        sig.slugsLower.add(lowerSlug);
        const base = lowerSlug.split('/').pop() ?? '';
        if (base.length >= 3) sig.basenamesLower.add(base);
        const list = bySource.get(p.source_id) ?? [];
        list.push(p.slug);
        bySource.set(p.source_id, list);
      }
      if (p.source_path) {
        const cleaned = p.source_path.trim().replace(/^\.\//, '').replace(/\.md$/i, '').toLowerCase();
        if (cleaned) sig.slugsLower.add(cleaned);
      }
      addNameOrAlias(sig, p.title);
      for (const a of extractFrontmatterAliases(p.frontmatter)) addNameOrAlias(sig, a);
      const fmExtracted = extractFrontmatterValues(p.frontmatter);
      if (fmExtracted.truncated) sig.unreadable = true;
      for (const fv of fmExtracted.entries) {
        ingestSegmentIntoSignature(sig, fv.value, { isTableCell: true, contextHint: fv.key });
      }

      const { unreadable, body } = await readPageText(engine, p);
      if (unreadable) {
        sig.unreadable = true;
        continue;
      }
      ingestBodyTextIntoSignature(sig, body);
    }
    // Include retained historical versions of purged/cascaded pages so earlier-version quotes/aliases/metadata are caught.
    const purgedVersions = await engine.executeRaw<VersionRow>(
      `SELECT page_id, title, frontmatter, compiled_truth, timeline, body_storage
         FROM page_versions WHERE page_id = ANY($1::int[])`,
      [fresh],
    );
    for (const v of purgedVersions) {
      if (v.body_storage === 'segmented') {
        sig.unreadable = true;
        continue;
      }
      addNameOrAlias(sig, v.title);
      for (const a of extractFrontmatterAliases(v.frontmatter)) addNameOrAlias(sig, a);
      const vFm = extractFrontmatterValues(v.frontmatter);
      if (vFm.truncated) sig.unreadable = true;
      for (const fv of vFm.entries) {
        ingestSegmentIntoSignature(sig, fv.value, { isTableCell: true, contextHint: fv.key });
      }
      ingestBodyTextIntoSignature(sig, `${v.compiled_truth ?? ''}\n${v.timeline ?? ''}`);
    }
    // Include timeline_entries owned by purged/cascaded pages.
    const ownedTimelines = await engine.executeRaw<{ id: number | string; summary: string; detail: string; source: string }>(
      `SELECT id, summary, detail, source FROM timeline_entries WHERE page_id = ANY($1::int[])`,
      [fresh],
    );
    for (const te of ownedTimelines) {
      sig.timelineIds.add(Number(te.id));
      for (const field of [te.summary, te.detail]) {
        const norm = canonicalizeForMatch(field ?? '');
        if (norm.length >= 6 && !isDateOrTimeOnly(norm)) sig.claimsLower.add(norm);
        if (field) ingestBodyTextIntoSignature(sig, field);
      }
    }
    // Also record display aliases (page_aliases), slug aliases, and historical renames for purged/cascaded pages.
    for (const [src, slugs] of bySource) {
      const [pageAliases, slugAliases, renames] = await Promise.all([
        engine.executeRaw<{ alias_norm: string }>(
          `SELECT alias_norm FROM page_aliases WHERE source_id = $1 AND slug = ANY($2::text[])`,
          [src, slugs],
        ),
        engine.executeRaw<{ alias_slug: string }>(
          `SELECT alias_slug FROM slug_aliases WHERE source_id = $1 AND canonical_slug = ANY($2::text[])`,
          [src, slugs],
        ),
        engine.executeRaw<{ old_slug: string }>(
          `SELECT old_slug FROM slug_rename_history WHERE source_id = $1 AND new_slug = ANY($2::text[])`,
          [src, slugs],
        ),
      ]);
      for (const pa of pageAliases) addNameOrAlias(sig, pa.alias_norm);
      for (const a of slugAliases) if (a.alias_slug) sig.slugsLower.add(a.alias_slug.toLowerCase());
      for (const r of renames) if (r.old_slug) sig.slugsLower.add(r.old_slug.toLowerCase());
    }
    // Include ALL owned facts (filed OR DB-only extracted via extractedFromPageSql, matching PAGE_FACTS)
    // and takes from purged/cascaded pages independently of any journal sample cap.
    const [extraFacts, extraTakes] = await Promise.all([
      engine.executeRaw<{ fact: string }>(
        `SELECT DISTINCT f.fact FROM facts f
           JOIN pages p ON p.source_id = f.source_id
            AND (f.source_markdown_slug = p.slug OR ${extractedFromPageSql('f', 'p.slug')})
          WHERE p.id = ANY($1::int[])
            AND NOT ${outcomeMarkerSql('f')}
          LIMIT 5001`,
        [fresh],
      ),
      engine.executeRaw<{ id: number | string; claim: string }>(
        `SELECT id, claim FROM takes WHERE page_id = ANY($1::int[]) ORDER BY id LIMIT 5001`,
        [fresh],
      ),
    ]);
    if (extraFacts.length > 5000 || extraTakes.length > 5000) sig.unreadable = true;
    for (const f of extraFacts.slice(0, 5000)) {
      const norm = canonicalizeForMatch(f.fact ?? '');
      if (norm.length >= 6 && !isDateOrTimeOnly(norm)) sig.claimsLower.add(norm);
      ingestBodyTextIntoSignature(sig, f.fact ?? '');
    }
    for (const t of extraTakes.slice(0, 5000)) {
      sig.takeIds.add(Number(t.id));
      const norm = canonicalizeForMatch(t.claim ?? '');
      if (norm.length >= 6 && !isDateOrTimeOnly(norm)) sig.claimsLower.add(norm);
      ingestBodyTextIntoSignature(sig, t.claim ?? '');
    }
  }

  async function ingestCascadedExtras(
    factIds: readonly number[],
    takeIds: readonly number[],
    timelineIds: readonly number[],
  ): Promise<void> {
    const freshFacts = factIds.filter(id => Number.isFinite(id) && !sig.factIds.has(id));
    if (freshFacts.length) {
      for (const id of freshFacts) sig.factIds.add(id);
      const rows = await engine.executeRaw<{ fact: string }>(
        `SELECT fact FROM facts WHERE id = ANY($1::bigint[])`,
        [freshFacts],
      );
      for (const r of rows) {
        const norm = canonicalizeForMatch(r.fact ?? '');
        if (norm.length >= 6 && !isDateOrTimeOnly(norm)) sig.claimsLower.add(norm);
        ingestBodyTextIntoSignature(sig, r.fact ?? '');
      }
    }
    const freshTakes = takeIds.filter(id => Number.isFinite(id) && !sig.takeIds.has(id));
    if (freshTakes.length) {
      for (const id of freshTakes) sig.takeIds.add(id);
      const rows = await engine.executeRaw<{ claim: string }>(
        `SELECT claim FROM takes WHERE id = ANY($1::bigint[])`,
        [freshTakes],
      );
      for (const r of rows) {
        const norm = canonicalizeForMatch(r.claim ?? '');
        if (norm.length >= 6 && !isDateOrTimeOnly(norm)) sig.claimsLower.add(norm);
        ingestBodyTextIntoSignature(sig, r.claim ?? '');
      }
    }
    const freshTimelines = timelineIds.filter(id => Number.isFinite(id) && !sig.timelineIds.has(id));
    if (freshTimelines.length) {
      for (const id of freshTimelines) sig.timelineIds.add(id);
      const rows = await engine.executeRaw<{ summary: string; detail: string }>(
        `SELECT summary, detail FROM timeline_entries WHERE id = ANY($1::bigint[])`,
        [freshTimelines],
      );
      for (const r of rows) {
        for (const field of [r.summary, r.detail]) {
          const norm = canonicalizeForMatch(field ?? '');
          if (norm.length >= 6 && !isDateOrTimeOnly(norm)) sig.claimsLower.add(norm);
          if (field) ingestBodyTextIntoSignature(sig, field);
        }
      }
    }
  }

  const filterPageIds: ExplicitDerivedPageFilter['filterPageIds'] = async (
    candidatePageIds,
    cascadedPageIds,
    cascadedExtra,
  ) => {
    const hide = new Set<number>();
    if (!candidatePageIds.length) return hide;
    const allPurgedIds = [...new Set([...opts.purgedPageIds, ...cascadedPageIds])];
    await ingestPurgedPages(allPurgedIds);
    await ingestCascadedExtras(
      cascadedExtra?.factIds ?? [],
      cascadedExtra?.takeIds ?? [],
      cascadedExtra?.timelineIds ?? [],
    );

    const pages = await engine.executeRaw<PageRow>(
      `SELECT id, source_id, slug, type, title, source_path, frontmatter, compiled_truth, timeline, body_storage, body_bytes
         FROM pages WHERE id = ANY($1::int[])`,
      [[...candidatePageIds]],
    );
    const pageById = new Map<number, PageRow>();
    for (const p of pages) pageById.set(Number(p.id), p);

    // Every page-level derivation input recorded for each candidate (with live status + slug).
    const inputRows = await engine.executeRaw<{ derived_id: string; input_page_id: number | string; slug: string; deleted_at: string | null }>(
      `SELECT d.derived_id, p.id AS input_page_id, p.slug, p.deleted_at::text AS deleted_at
         FROM derivation_inputs d
         JOIN pages p ON d.input_table = 'pages'
          AND p.id = (CASE WHEN d.input_id ~ '^[0-9]{1,18}$' THEN d.input_id::bigint END)
        WHERE d.derived_table = 'pages' AND d.derived_id = ANY($1::text[])`,
      [candidatePageIds.map(String)],
    );
    const otherLiveInputsByCandidate = new Map<number, Array<{ id: number; slug: string }>>();
    for (const row of inputRows) {
      const cid = Number(row.derived_id);
      const iid = Number(row.input_page_id);
      if (iid === cid || sig.pageIds.has(iid) || row.deleted_at !== null) continue;
      const list = otherLiveInputsByCandidate.get(cid) ?? [];
      list.push({ id: iid, slug: row.slug });
      otherLiveInputsByCandidate.set(cid, list);
    }

    // Any direct link between a candidate page and any purged/cascaded page.
    const purgedLinkRows = await engine.executeRaw<{ candidate_id: number | string }>(
      `SELECT DISTINCT CASE
           WHEN from_page_id = ANY($1::int[]) THEN from_page_id
           WHEN to_page_id = ANY($1::int[]) THEN to_page_id
           ELSE origin_page_id
         END AS candidate_id
         FROM links
        WHERE (from_page_id = ANY($1::int[]) AND (to_page_id = ANY($2::int[]) OR origin_page_id = ANY($2::int[])))
           OR (to_page_id = ANY($1::int[]) AND (from_page_id = ANY($2::int[]) OR origin_page_id = ANY($2::int[])))
           OR (origin_page_id = ANY($1::int[]) AND (from_page_id = ANY($2::int[]) OR to_page_id = ANY($2::int[])))`,
      [[...candidatePageIds], [...sig.pageIds]],
    );
    const linkedToPurged = new Set(purgedLinkRows.map(r => Number(r.candidate_id)));

    // Outgoing link FROM a candidate page TO another live input page (proves grounded citation by candidate;
    // incoming backlinks from another input to the candidate never count as citation evidence).
    const allOtherLiveIds = [...new Set([...otherLiveInputsByCandidate.values()].flat().map(x => x.id))];
    const linkedToOtherLive = new Map<number, Set<number>>();
    if (allOtherLiveIds.length) {
      const liveLinkRows = await engine.executeRaw<{ from_page_id: number | string; to_page_id: number | string }>(
        `SELECT from_page_id, to_page_id FROM links
          WHERE from_page_id = ANY($1::int[]) AND to_page_id = ANY($2::int[])`,
        [[...candidatePageIds], allOtherLiveIds],
      );
      for (const r of liveLinkRows) {
        const f = Number(r.from_page_id), t = Number(r.to_page_id);
        if (pageById.has(f)) {
          const s = linkedToOtherLive.get(f) ?? new Set<number>();
          s.add(t);
          linkedToOtherLive.set(f, s);
        }
      }
    }

    // Check candidate-owned facts, takes, timeline entries, and retained page_versions for purged text/slug references.
    const candidateSlugsBySource = new Map<string, string[]>();
    for (const p of pages) {
      const list = candidateSlugsBySource.get(p.source_id) ?? [];
      list.push(p.slug);
      candidateSlugsBySource.set(p.source_id, list);
    }
    const candidateExtraTexts = new Map<number, string[]>();
    const candidateUnreadableVersion = new Set<number>();
    const appendExtra = (pid: number, text: string | null | undefined) => {
      if (!text) return;
      const list = candidateExtraTexts.get(pid) ?? [];
      list.push(text);
      candidateExtraTexts.set(pid, list);
    };
    const [takesRows, timelineRows, candVersions] = await Promise.all([
      engine.executeRaw<{ page_id: number | string; claim: string; source: string | null }>(
        `SELECT page_id, claim, source FROM takes WHERE page_id = ANY($1::int[])`,
        [[...candidatePageIds]],
      ),
      engine.executeRaw<{ page_id: number | string; source: string | null; summary: string | null; detail: string | null }>(
        `SELECT page_id, source, summary, detail FROM timeline_entries WHERE page_id = ANY($1::int[])`,
        [[...candidatePageIds]],
      ),
      engine.executeRaw<VersionRow>(
        `SELECT page_id, title, frontmatter, compiled_truth, timeline, body_storage
           FROM page_versions WHERE page_id = ANY($1::int[])`,
        [[...candidatePageIds]],
      ),
    ]);
    for (const t of takesRows) {
      appendExtra(Number(t.page_id), t.claim);
      appendExtra(Number(t.page_id), t.source);
    }
    for (const te of timelineRows) {
      appendExtra(Number(te.page_id), te.source);
      appendExtra(Number(te.page_id), te.summary);
      appendExtra(Number(te.page_id), te.detail);
    }
    for (const v of candVersions) {
      const pid = Number(v.page_id);
      if (v.body_storage === 'segmented') {
        candidateUnreadableVersion.add(pid);
        continue;
      }
      appendExtra(pid, v.title);
      appendExtra(pid, v.compiled_truth);
      appendExtra(pid, v.timeline);
      for (const a of extractFrontmatterAliases(v.frontmatter)) appendExtra(pid, a);
      const vFm = extractFrontmatterValues(v.frontmatter);
      if (vFm.truncated) candidateUnreadableVersion.add(pid);
      for (const fv of vFm.entries) appendExtra(pid, fv.value);
    }
    const idBySourceSlug = new Map<string, number>();
    for (const p of pages) idBySourceSlug.set(`${p.source_id}\u0000${p.slug}`, Number(p.id));
    for (const [src, slugs] of candidateSlugsBySource) {
      const factRows = await engine.executeRaw<{ slug: string; fact: string; source: string | null }>(
        `SELECT COALESCE(source_markdown_slug, entity_slug) AS slug, fact, source
           FROM facts
          WHERE source_id = $1 AND (source_markdown_slug = ANY($2::text[]) OR entity_slug = ANY($2::text[]))`,
        [src, slugs],
      );
      for (const f of factRows) {
        const pid = idBySourceSlug.get(`${src}\u0000${f.slug}`);
        if (pid !== undefined) {
          appendExtra(pid, f.fact);
          appendExtra(pid, f.source);
        }
      }
    }

    for (const cid of candidatePageIds) {
      const page = pageById.get(cid);
      if (!page) {
        hide.add(cid);
        uncertainPageIds.add(cid);
        continue;
      }
      // Proven matches (synthesized concept or direct link to purged page) are never uncertain.
      if (isSynthesizedConceptRow(page) || linkedToPurged.has(cid)) {
        hide.add(cid);
        uncertainPageIds.delete(cid);
        continue;
      }
      const { unreadable, body } = await readPageText(engine, page);
      // Use ONLY user frontmatter values + aliases (never serialized JSON schema keys like "visibility").
      const pageFm = extractFrontmatterValues(page.frontmatter);
      if (pageFm.truncated) candidateUnreadableVersion.add(cid);
      const fmText = [...extractFrontmatterAliases(page.frontmatter), ...pageFm.entries.map(e => e.value)].join('\n');
      const currentText = unreadable ? [page.title ?? '', fmText].join('\n') : [page.title ?? '', body, fmText].join('\n');
      const combined = [currentText, ...(candidateExtraTexts.get(cid) ?? [])].join('\n');

      // Strong content match -> proven match; weak match (1-word title/cell/heading, 2-char span) still hides
      // immediately while preserving the #9653 72h hold on concepts as uncertain.
      const matchStrength = matchesSignature(sig, combined);
      if (matchStrength === 'strong') {
        hide.add(cid);
        uncertainPageIds.delete(cid);
        continue;
      }
      if (matchStrength === 'weak') {
        hide.add(cid);
        uncertainPageIds.add(cid);
        continue;
      }

      // Precautionary / fail-closed hides when root or candidate could not be verified clean,
      // or when no other live input or grounded citation exists (never equated with a proven copy on concepts).
      if (sig.unreadable || unreadable || candidateUnreadableVersion.has(cid)) {
        hide.add(cid);
        uncertainPageIds.add(cid);
        continue;
      }

      const otherLive = otherLiveInputsByCandidate.get(cid) ?? [];
      if (otherLive.length === 0) {
        hide.add(cid);
        uncertainPageIds.add(cid);
        continue;
      }

      const linkedOtherIds = linkedToOtherLive.get(cid);
      const hasLinkedOther = linkedOtherIds ? otherLive.some(o => linkedOtherIds.has(o.id)) : false;
      const citedOthers = hasLinkedOther ? new Set(['_linked']) : extractCitedSlugs(currentText, otherLive.map(o => o.slug));
      if (citedOthers.size === 0) {
        hide.add(cid);
        uncertainPageIds.add(cid);
      }
    }
    return hide;
  };

  return { filterPageIds, uncertainPageIds };
}
