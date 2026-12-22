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
 *   while concept pages keep the #9653 72h expiry hold unless a content/link
 *   match is proven.
 */
import type { BrainEngine } from '../engine.ts';
import { extractCitedSlugs } from '../cycle/dream-taint.ts';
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
 * - Synthesized concepts (`synthesize_concepts%`) are held regardless of mark reason (#9653).
 * - Other `type = 'concept'` pages keep the #9653 hold for every input-purge reason
 *   (retention, legacy `page purge`, `restore replay`, `purge:<token>`, and precautionary
 *   `explicit page purge: uncertain`) except a proven `explicit page purge: content match`.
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
               (p.type = 'concept' AND COALESCE(p.frontmatter->>'synthesized_by', '') LIKE 'synthesize_concepts%')
               OR (p.type = 'concept' AND n.reason NOT LIKE 'explicit page purge: content match%')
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
]);

const SYSTEM_FRONTMATTER_KEYS = new Set([
  'title', 'type', 'visibility', 'aliases', 'dream_generated', 'synthesized_by', 'id',
  'revision', 'source_id', 'created_at', 'updated_at', 'source_slug', 'source_hash',
  'extracted_at', 'trust_tier', 'content_hash', 'body_storage', 'body_bytes', 'slug',
  'ingested_at', 'ingested_via', 'source_kind', 'captured_at', 'quarantine',
  'content_flag', 'embed_skip', 'atoms_scan_hash', 'content_origin', 'write_origin',
  'imported_at', 'synced_at', 'schema_version', 'gbrain_id',
]);

const WIKILINK_TARGET_RE = /\[\[([^\[\]|#]+)(?:[|#][^\[\]]*)?\]\]/g;
const UNICODE_WORD_RE = /[\p{L}\p{M}\p{N}]+(?:['-][\p{L}\p{M}\p{N}]+)*/gu;
// True non-Latin scripts only (accented Latin letters like é, ü, ñ stay in Script=Latin).
const NON_LATIN_LETTER_RE = /(?!\p{Script=Latin})\p{L}/u;
const NON_LATIN_SPAN_RE = /(?:(?!\p{Script=Latin})[\p{L}\p{M}]+[\s\p{P}\p{S}]*)+/gu;
const SENTENCE_SPLIT_RE = /[.!?\u3002\uFF01\uFF1F\u0964\u061B;\n]+/;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const URL_RE = /https?:\/\/[^\s<>"')\]}]+/gi;
const HASHTAG_RE = /(?:^|\s)(#[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}_-]{2,})/gu;
const DIGIT_TOKEN_RE = /(?<![\p{L}\p{M}\p{N}])(?=[A-Za-z0-9_.:/-]*\d)[A-Za-z0-9][A-Za-z0-9_.:/-]{3,}(?![\p{L}\p{M}\p{N}])/gu;
const PLAIN_YEAR_RE = /^(?:19|20)\d{2}$/;
const PLAIN_DATE_RE = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[t ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?z?)?|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})$/i;
const PLAIN_TIME_RE = /^\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?z?$/i;
const TABLE_SEP_RE = /^\|?[\s:|-]+\|?$/;
const HR_RE = /^[-*_]{3,}$/;

function normalizeText(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function compactNonLatin(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');
}

function stripWikilinksAndMarkdown(text: string): string {
  return text
    .normalize('NFC')
    .replace(WIKILINK_TARGET_RE, (_, slug: string, label?: string) => ` ${label || slug} `)
    .replace(/[#*_~>`()\[\]{}|]/g, ' ');
}

function tokenizeWords(text: string): string[] {
  const cleaned = stripWikilinksAndMarkdown(text).toLowerCase();
  return cleaned.match(UNICODE_WORD_RE) ?? [];
}

function isContentWord(word: string): boolean {
  return [...word].length >= 4 && !STOPWORDS.has(word) && !/^\d+$/.test(word);
}

function extractWordShingles(text: string): Set<string> {
  const shingles = new Set<string>();
  const words = tokenizeWords(text);
  for (let i = 0; i + 5 <= words.length; i++) {
    const slice = words.slice(i, i + 5);
    let contentCount = 0;
    for (const w of slice) {
      if (isContentWord(w)) contentCount++;
    }
    if (contentCount >= 2) shingles.add(slice.join(' '));
  }
  return shingles;
}

/**
 * Extract 5-codepoint sliding shingles ONLY over true non-Latin script spans
 * (CJK, Japanese, spaced Korean, Hindi/Devanagari with combining marks, Thai, Arabic, etc.),
 * keeping accented Latin words out of character shingling, plus 2..4 codepoint short non-Latin spans.
 */
function extractNonLatinSignatures(text: string): { shingles: Set<string>; shortSpans: Set<string> } {
  const shingles = new Set<string>();
  const shortSpans = new Set<string>();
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
      }
    }
  }
  return { shingles, shortSpans };
}

function extractQuotedSpans(text: string): string[] {
  const quotes: string[] = [];
  for (const m of text.normalize('NFC').matchAll(/["\u201c\u300c\u300e\u00ab]([^"\u201c\u201d\u300c\u300d\u300e\u300f\u00ab\u00bb\n]{4,240})["\u201d\u300d\u300f\u00bb]/g)) {
    const norm = normalizeText(m[1] ?? '');
    if (norm.length >= 4) quotes.push(norm);
  }
  return quotes;
}

function extractDistinctiveTokens(text: string): string[] {
  const tokens = new Set<string>();
  // Strip wikilinks so references to unrelated live pages inside a cascaded sibling never become distinctive tokens.
  const prose = text.normalize('NFC').replace(WIKILINK_TARGET_RE, ' ');
  for (const m of prose.matchAll(EMAIL_RE)) tokens.add(m[0].toLowerCase());
  for (const m of prose.matchAll(URL_RE)) tokens.add(m[0].toLowerCase().replace(/[.,;:!?)]+$/, ''));
  for (const m of prose.matchAll(HASHTAG_RE)) {
    const tag = (m[1] ?? '').toLowerCase();
    if (tag.length >= 4) tokens.add(tag);
  }
  for (const m of prose.matchAll(DIGIT_TOKEN_RE)) {
    // Trim leading/trailing punctuation so sentence-final codes like "4829." normalize to "4829".
    const tok = m[0].toLowerCase().replace(/^[:/.-]+/, '').replace(/[.,;:!?/-]+$/, '');
    if (tok.length < 4 || !/\d/.test(tok)) continue;
    if (PLAIN_YEAR_RE.test(tok) || PLAIN_DATE_RE.test(tok) || PLAIN_TIME_RE.test(tok)) continue;
    tokens.add(tok);
  }
  return [...tokens];
}

function hasBoundaryMatch(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || !haystackLower) return false;
  let idx = haystackLower.indexOf(needleLower);
  while (idx >= 0) {
    const before = idx > 0 ? haystackLower[idx - 1]! : '';
    const after = idx + needleLower.length < haystackLower.length ? haystackLower[idx + needleLower.length]! : '';
    const okBefore = !before || !/[\p{L}\p{M}\p{N}_/-]/u.test(before);
    const okAfter = !after || !/[\p{L}\p{M}\p{N}_/-]/u.test(after);
    if (okBefore && okAfter) return true;
    idx = haystackLower.indexOf(needleLower, idx + 1);
  }
  return false;
}

/** Extract user-authored string/number values from frontmatter without emitting JSON key names or system boilerplate. */
function extractFrontmatterValues(fm: Record<string, unknown> | null): string[] {
  if (!fm || typeof fm !== 'object') return [];
  const out: string[] = [];
  const walk = (val: unknown, depth: number) => {
    if (depth > 5 || val === null || val === undefined) return;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) out.push(trimmed);
      return;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      out.push(String(val));
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) walk(item, depth + 1);
      return;
    }
    if (typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (depth === 0 && SYSTEM_FRONTMATTER_KEYS.has(k.toLowerCase())) continue;
        walk(v, depth + 1);
      }
    }
  };
  walk(fm, 0);
  return out;
}

interface PurgedSignature {
  unreadable: boolean;
  pageIds: Set<number>;
  factIds: Set<number>;
  takeIds: Set<number>;
  timelineIds: Set<number>;
  slugsLower: Set<string>;
  basenamesLower: Set<string>;
  titlesLower: Set<string>;
  nonLatinNames: Set<string>;
  distinctiveTokens: Set<string>;
  claimsLower: Set<string>;
  quotesLower: Set<string>;
  clausesLower: Set<string>;
  wordShingles: Set<string>;
  charShingles: Set<string>;
  shortNonLatinSpans: Set<string>;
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
  const norm = normalizeText(raw);
  if (!norm) return;
  if (NON_LATIN_LETTER_RE.test(norm)) {
    const compact = compactNonLatin(norm);
    const len = [...compact].length;
    if (len >= 2) sig.nonLatinNames.add(compact);
    else if (len === 1) sig.unreadable = true;
    return;
  }
  if (norm.length >= 2) {
    sig.titlesLower.add(norm);
  } else {
    sig.unreadable = true;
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
  opts: { allowGenericHeading?: boolean } = {},
): void {
  const trimmed = segment.trim();
  if (!trimmed) return;
  const normWhole = normalizeText(trimmed);
  if (opts.allowGenericHeading && GENERIC_HEADINGS.has(normWhole)) return;

  for (const q of extractQuotedSpans(trimmed)) sig.quotesLower.add(q);
  const segTokens = extractDistinctiveTokens(trimmed);
  for (const tok of segTokens) sig.distinctiveTokens.add(tok);

  for (const sent of trimmed.split(SENTENCE_SPLIT_RE)) {
    const sTrim = sent.trim();
    if (!sTrim) continue;
    const nonWsLen = sTrim.replace(/\s+/g, '').length;
    if (nonWsLen === 0) continue;

    let sentAdded = 0;
    for (const tok of extractDistinctiveTokens(sTrim)) { sig.distinctiveTokens.add(tok); sentAdded++; }
    for (const q of extractQuotedSpans(sTrim)) { sig.quotesLower.add(q); sentAdded++; }
    for (const s of extractWordShingles(sTrim)) { sig.wordShingles.add(s); sentAdded++; }
    const nl = extractNonLatinSignatures(sTrim);
    for (const cs of nl.shingles) { sig.charShingles.add(cs); sentAdded++; }
    for (const sp of nl.shortSpans) { sig.shortNonLatinSpans.add(sp); sentAdded++; }

    if (sentAdded === 0) {
      const norm = normalizeText(sTrim);
      const compactLen = norm.replace(/\s+/g, '').length;
      const words = tokenizeWords(sTrim);
      if (opts.allowGenericHeading && GENERIC_HEADINGS.has(norm)) continue;
      if (words.length >= 2 && compactLen >= 6) {
        sig.clausesLower.add(norm);
        sentAdded++;
      } else if (compactLen >= 10) {
        sig.clausesLower.add(norm);
        sentAdded++;
      } else if (!opts.allowGenericHeading && compactLen >= 2) {
        // Short single-word prose/cell/value (e.g. "Canceled") cannot be safely matched without false positives -> fail closed.
        sig.unreadable = true;
      }
    }
  }
}

function ingestBodyTextIntoSignature(sig: PurgedSignature, body: string): void {
  const nfc = body.normalize('NFC');
  for (const rawLine of nfc.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || HR_RE.test(line) || TABLE_SEP_RE.test(line)) continue;

    // Markdown headings: strip leading # markers and ingest heading text.
    const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      ingestSegmentIntoSignature(sig, headingMatch[1]!, { allowGenericHeading: true });
      continue;
    }

    // Markdown table rows: split into individual cells and ingest each substantive cell.
    if (line.includes('|') && (line.startsWith('|') || line.endsWith('|'))) {
      const cells = line.split('|').map(c => c.trim()).filter(Boolean);
      for (const cell of cells) {
        if (TABLE_SEP_RE.test(cell)) continue;
        // Skip 1-word generic table headers like "Topic" / "Detail" when the cell is a single short English word?
        // Only treat table cells with >= 2 words, digits, non-Latin, or >= 10 chars as content; short single-word table headers don't poison sig.unreadable.
        const words = tokenizeWords(cell);
        if (words.length <= 1 && !NON_LATIN_LETTER_RE.test(cell) && !/\d/.test(cell) && cell.length < 10) continue;
        ingestSegmentIntoSignature(sig, cell);
      }
      continue;
    }

    const stripped = line.replace(/^[-*+]\s+/, '').trim();
    if (!stripped) continue;
    ingestSegmentIntoSignature(sig, stripped);
  }
}

function matchesSignature(sig: PurgedSignature, textRaw: string): boolean {
  const nfc = textRaw.normalize('NFC');
  const lower = nfc.toLowerCase();
  const norm = normalizeText(nfc);
  for (const slug of sig.slugsLower) {
    if (hasBoundaryMatch(lower, slug)) return true;
  }
  for (const m of nfc.matchAll(WIKILINK_TARGET_RE)) {
    const target = (m[1] ?? '').trim().replace(/\.md$/i, '').toLowerCase();
    if (!target) continue;
    if (sig.slugsLower.has(target) || sig.basenamesLower.has(target)) return true;
  }
  for (const title of sig.titlesLower) {
    if (hasBoundaryMatch(norm, title)) return true;
  }
  if (sig.nonLatinNames.size > 0 || sig.shortNonLatinSpans.size > 0 || sig.charShingles.size > 0) {
    const stripped = stripWikilinksAndMarkdown(nfc);
    const nonLatinCompacts: string[] = [];
    for (const m of stripped.matchAll(NON_LATIN_SPAN_RE)) {
      const c = compactNonLatin(m[0]);
      if (c) nonLatinCompacts.push(c);
    }
    for (const candCompact of nonLatinCompacts) {
      for (const name of sig.nonLatinNames) {
        if (candCompact.includes(name)) return true;
      }
      for (const span of sig.shortNonLatinSpans) {
        if (candCompact.includes(span)) return true;
      }
      if (sig.charShingles.size > 0) {
        const chars = [...candCompact];
        for (let i = 0; i + 5 <= chars.length; i++) {
          if (sig.charShingles.has(chars.slice(i, i + 5).join(''))) return true;
        }
      }
    }
  }
  for (const tok of sig.distinctiveTokens) {
    if (hasBoundaryMatch(lower, tok)) return true;
  }
  for (const claim of sig.claimsLower) {
    if (norm.includes(claim)) return true;
  }
  for (const quote of sig.quotesLower) {
    if (norm.includes(quote)) return true;
  }
  for (const clause of sig.clausesLower) {
    if (norm.includes(clause)) return true;
  }
  if (sig.wordShingles.size > 0) {
    const candidateShingles = extractWordShingles(nfc);
    for (const shingle of candidateShingles) {
      if (sig.wordShingles.has(shingle)) return true;
    }
  }
  return false;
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
    titlesLower: new Set<string>(),
    nonLatinNames: new Set<string>(),
    distinctiveTokens: new Set<string>(),
    claimsLower: new Set<string>(),
    quotesLower: new Set<string>(),
    clausesLower: new Set<string>(),
    wordShingles: new Set<string>(),
    charShingles: new Set<string>(),
    shortNonLatinSpans: new Set<string>(),
  };
  const uncertainPageIds = new Set<number>();

  for (const n of opts.needles ?? []) {
    const norm = normalizeText(n);
    if (norm.length >= 6) sig.claimsLower.add(norm);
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
      for (const fv of extractFrontmatterValues(p.frontmatter)) ingestSegmentIntoSignature(sig, fv);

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
      for (const fv of extractFrontmatterValues(v.frontmatter)) ingestSegmentIntoSignature(sig, fv);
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
        const norm = normalizeText(field ?? '');
        if (norm.length >= 6) sig.claimsLower.add(norm);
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
    // Include claims from newly cascaded pages (e.g. an intermediate atom) in addition to initial needles.
    const extraFacts = await engine.executeRaw<{ fact: string }>(
      `SELECT DISTINCT f.fact FROM facts f JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug
        WHERE p.id = ANY($1::int[])`,
      [fresh],
    );
    for (const f of extraFacts) {
      const norm = normalizeText(f.fact ?? '');
      if (norm.length >= 6) sig.claimsLower.add(norm);
      ingestBodyTextIntoSignature(sig, f.fact ?? '');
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
        const norm = normalizeText(r.fact ?? '');
        if (norm.length >= 6) sig.claimsLower.add(norm);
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
        const norm = normalizeText(r.claim ?? '');
        if (norm.length >= 6) sig.claimsLower.add(norm);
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
          const norm = normalizeText(field ?? '');
          if (norm.length >= 6) sig.claimsLower.add(norm);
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

    // Any link between a candidate page and any of its OTHER live input pages (proves grounded citation via links table).
    const allOtherLiveIds = [...new Set([...otherLiveInputsByCandidate.values()].flat().map(x => x.id))];
    const linkedToOtherLive = new Map<number, Set<number>>();
    if (allOtherLiveIds.length) {
      const liveLinkRows = await engine.executeRaw<{ from_page_id: number | string; to_page_id: number | string }>(
        `SELECT from_page_id, to_page_id FROM links
          WHERE (from_page_id = ANY($1::int[]) AND to_page_id = ANY($2::int[]))
             OR (to_page_id = ANY($1::int[]) AND from_page_id = ANY($2::int[]))`,
        [[...candidatePageIds], allOtherLiveIds],
      );
      for (const r of liveLinkRows) {
        const f = Number(r.from_page_id), t = Number(r.to_page_id);
        if (pageById.has(f)) {
          const s = linkedToOtherLive.get(f) ?? new Set<number>();
          s.add(t);
          linkedToOtherLive.set(f, s);
        }
        if (pageById.has(t)) {
          const s = linkedToOtherLive.get(t) ?? new Set<number>();
          s.add(f);
          linkedToOtherLive.set(t, s);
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
      for (const fv of extractFrontmatterValues(v.frontmatter)) appendExtra(pid, fv);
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
      const fmText = [...extractFrontmatterAliases(page.frontmatter), ...extractFrontmatterValues(page.frontmatter)].join('\n');
      const currentText = unreadable ? [page.title ?? '', fmText].join('\n') : [page.title ?? '', body, fmText].join('\n');
      const combined = [currentText, ...(candidateExtraTexts.get(cid) ?? [])].join('\n');

      // Check proven content match first so any page carrying purged text/names/tokens is marked proven match.
      if (matchesSignature(sig, combined)) {
        hide.add(cid);
        uncertainPageIds.delete(cid);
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
