/**
 * Retrieval hygiene predicates for merged redirect stubs and thin contact-only
 * person stubs (GST-5496).
 *
 * Pure, zero-IO helpers shared by result-time collapse (collapse.ts), rank
 * priors (rank-priors.ts), and sub-query alias hops (alias-hop.ts).
 *
 * Guardrails:
 *   - Real multi-sentence content mentioning a merge or relocation ("Moved to
 *     <city>") is never classified as a redirect stub.
 *   - Substantive person pages (facts, bio prose, notes, meetings, timeline
 *     chunks, CJK bios, or body length past THIN_CONTACT_MAX_BODY_CHARS) are
 *     never classified as thin contact stubs even when they begin with an
 *     email/contact header.
 *   - Exact person-name queries, emails, phones, handles, slugs, contact-intent
 *     queries, and explicit person-only type filters (--types '["person"]')
 *     never down-rank contact stubs.
 */
import type { SearchResult } from '../types.ts';
import { isSlugShapedQuery } from './exact-lookup.ts';
import { parseIdentifier } from './identifier-query.ts';

/** A page with a body longer than this carries real content and is not a redirect stub by body text alone. */
export const REDIRECT_BODY_MAX_CHARS = 600;
/** A person page longer than this carries substantive content and is not a 1-line thin contact stub. */
export const THIN_CONTACT_MAX_BODY_CHARS = 400;
/** Redirect page type suffix convention (e.g. concept-redirect, person-redirect). */
export const REDIRECT_TYPE_RE = /(?:^|-)redirect$/i;
/** Queries longer than this are never short contact/identifier lookups (caps regex work on untrusted inputs). */
const MAX_CONTACT_QUERY_CHARS = 512;

export interface StubPageFact {
  target?: string | null;
  bodyChars?: number | null;
  lead?: string | null;
}

const TARGET_CAP = '(\\[\\[[^\\]]+\\]\\]|\\[[^\\]]*\\]\\([^)]+\\)|`[^`\\n\\r]+`|(?<![a-z0-9:/])\\/?[a-z][a-z0-9_-]{1,}\\/[a-z0-9](?:[a-z0-9_.-]*[a-z0-9])?(?:\\/[a-z0-9](?:[a-z0-9_.-]*[a-z0-9])?)*(?:\\.md)?)';
const PAGE_SUBJECT = String.raw`this[ \t]+(?:page|note|file|entry|profile|doc(?:ument)?|stub|record)`;
const DIRECTIVE_PREFIX = String.raw`^(?:>[ \t]*)?(?:\*{1,2})?`;

/** Anchored redirect directive with explicit target (wikilink, markdown link, backtick slug, or bare path). */
const DIRECTIVE_TARGET_RE = new RegExp(
  String.raw`${DIRECTIVE_PREFIX}(?:(?:${PAGE_SUBJECT}[ \t]+)?(?:has[ \t]+been|was|is[ \t]+now|is)[ \t]+)?(?:merged|moved|redirected|consolidated|folded)[ \t]+(?:in)?to[ \t]+${TARGET_CAP}`,
  'i',
);

/** Anchored two-sentence merged stub ("This page has been merged. See [[target]].") with optional boilerplate only. */
const DIRECTIVE_SEE_TARGET_RE = new RegExp(
  String.raw`${DIRECTIVE_PREFIX}${PAGE_SUBJECT}[ \t]+(?:has[ \t]+been|was|is[ \t]+now|is)[ \t]+(?:merged|moved|redirected|consolidated|folded)(?:[ \t]+(?:elsewhere|here|away|previously|already|on[ \t]+\d{4}-\d{2}-\d{2}))?[.;:\u2014\u2013-]\s*(?:see|use|go[ \t]+to|replaced[ \t]+by|redirect(?:ed)?[ \t]+to)?[ \t]*${TARGET_CAP}`,
  'i',
);

/** Single plain-name target token (never crosses sentence periods or newlines). */
const PLAIN_TOKEN = String.raw`[\p{L}\p{N}](?:[\p{L}\p{N}_/'\u2019"-]*[\p{L}\p{N}])?`;

/** Short plain-name target phrase after "merged into ..." (same line, at most 5 tokens, stops at sentence boundaries). */
const PLAIN_TARGET_PHRASE = String.raw`(?:[ \t]+(?:in)?to[ \t]+(?:the[ \t]+)?(?!a\b|an\b)${PLAIN_TOKEN}(?:[ \t]+${PLAIN_TOKEN}){0,4})`;

/** Anchored page-level targetless/plain-name redirect directive ("This page has been merged." / "This page was merged into Bob Example."). */
const DIRECTIVE_PAGE_PLAIN_RE = new RegExp(
  String.raw`${DIRECTIVE_PREFIX}${PAGE_SUBJECT}[ \t]+(?:has[ \t]+been|was|is[ \t]+now|is)[ \t]+(?:merged|moved|redirected|consolidated|folded|superseded|replaced)(?:${PLAIN_TARGET_PHRASE})?`,
  'iu',
);

/**
 * Anchored leading plain-name redirect directive ("Merged into Bob Example canonical profile.").
 * Intentionally omits bare "moved to <plain text>" so bios like "Moved to Austin in 2024"
 * are never misclassified as redirect stubs.
 */
const DIRECTIVE_LEADING_PLAIN_RE = new RegExp(
  String.raw`${DIRECTIVE_PREFIX}(?:merged|redirected|consolidated|folded)${PLAIN_TARGET_PHRASE}`,
  'iu',
);

const CLAUSE_WORD_RE = /\b(?:and|or|but|so|yet|then|after|before|when|where|while|because|since|during|until|which|although|though)\b/i;
/** Bare leading plain-name redirects (without "this page" or an explicit link/slug) must name a page/profile noun so git notes like "Merged into main" never match. */
const PAGE_TARGET_NOUN_RE = /\b(?:canonical|profile|page|entry|record|note|file|doc(?:ument)?)\b/i;

/** Optional closing emphasis/date/punctuation immediately following a redirect directive. */
const DIRECTIVE_CLOSE_RE = /^(?:\*{1,2})?(?:[ \t]+on[ \t]+\d{4}-\d{2}-\d{2})?[.;!:\u2014\u2013-]?/i;

/**
 * Complete recognized trailing redirect boilerplate phrases allowed after a
 * directive (never individual stopwords; each phrase has a distinct leading
 * token so matching is strictly linear).
 */
const TRAILING_BOILERPLATE_PHRASE = String.raw`(?:on[ \t]+\d{4}-\d{2}-\d{2}|\(?(?:(?:stub|page|note|entry)[ \t]+)?(?:retained|kept)[ \t]+for[ \t]+(?:back)?links\.?\)?|(?:please[ \t]+)?(?:see|use|visit|go[ \t]+to)[ \t]+(?:the[ \t]+)?(?:canonical|new|main|primary|updated)[ \t]+(?:page|note|profile|entry|doc(?:ument)?|record)(?:[ \t]+for[ \t]+(?:details|updates|more[ \t]+info(?:rmation)?))?|(?:duplicate|canonical|redirect|stub)(?:[ \t]+(?:page|note|profile|entry|record|stub))?|all[ \t]+(?:facts|notes|content)[ \t]+(?:were|have[ \t]+been)[ \t]+(?:moved|merged)[ \t]+there)`;

const TRAILING_BOILERPLATE_RE = new RegExp(
  String.raw`^(?:(?:\s+|[ \t]*[.;!:\u2014\u2013-]\s*)${TRAILING_BOILERPLATE_PHRASE}[.;!]?)*\s*$`,
  'i',
);

/** Strip at most one leading H1 `# title` line from the ORIGINAL text (never `##` subheadings). */
function stripOriginalLeadingTitle(trimmed: string): string {
  return trimmed.replace(/^#[ \t]+[^\n]*(?:\n+|$)/, '').trim();
}

/** True when `afterDirective` consists solely of optional directive closing punctuation and complete trailing boilerplate phrases. */
function isOnlyTrailingRedirectBoilerplate(afterDirective: string): boolean {
  const afterClose = afterDirective.replace(DIRECTIVE_CLOSE_RE, '');
  return TRAILING_BOILERPLATE_RE.test(afterClose);
}

/** Extract a raw redirect target expression (wikilink, markdown link, backtick slug, or path slug) from a short stub body. */
export function extractRedirectTargetFromBody(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > REDIRECT_BODY_MAX_CHARS) return null;
  const body = stripOriginalLeadingTitle(trimmed);
  if (!body) return null;
  const match = body.match(DIRECTIVE_TARGET_RE) ?? body.match(DIRECTIVE_SEE_TARGET_RE);
  if (!match?.[1]) return null;
  return isOnlyTrailingRedirectBoilerplate(body.slice(match[0].length)) ? match[1] : null;
}

/**
 * True when `text` is a short merged/redirect stub body (including targetless
 * or plain-name forms like "This page has been merged.") with only complete
 * recognized redirect boilerplate remaining after the anchored directive.
 */
export function isMergedRedirectStubBody(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > REDIRECT_BODY_MAX_CHARS) return false;
  const body = stripOriginalLeadingTitle(trimmed);
  if (!body) return false;
  const targeted = body.match(DIRECTIVE_TARGET_RE) ?? body.match(DIRECTIVE_SEE_TARGET_RE);
  if (targeted) return isOnlyTrailingRedirectBoilerplate(body.slice(targeted[0].length));
  const pagePlain = body.match(DIRECTIVE_PAGE_PLAIN_RE);
  if (pagePlain && !CLAUSE_WORD_RE.test(pagePlain[0])) {
    return isOnlyTrailingRedirectBoilerplate(body.slice(pagePlain[0].length));
  }
  const leadingPlain = body.match(DIRECTIVE_LEADING_PLAIN_RE);
  if (leadingPlain && !CLAUSE_WORD_RE.test(leadingPlain[0]) && PAGE_TARGET_NOUN_RE.test(leadingPlain[0])) {
    return isOnlyTrailingRedirectBoilerplate(body.slice(leadingPlain[0].length));
  }
  return false;
}

/** True when a search result row represents a merged or redirect stub page (uses caller-visible chunk_text, never raw unprojected lead). */
export function isMergedRedirectStubRow(
  row: Pick<SearchResult, 'type' | 'chunk_text' | 'redirect_to'>,
  fact?: StubPageFact,
): boolean {
  if (row.redirect_to) return true;
  if (REDIRECT_TYPE_RE.test(row.type)) return true;
  if (fact?.target) return true;
  if (fact?.bodyChars != null && fact.bodyChars > REDIRECT_BODY_MAX_CHARS) return false;
  return isMergedRedirectStubBody(row.chunk_text ?? '');
}

// ── Thin contact-only stub detection ────────────────────────────────────────

const SUBSTANTIVE_SECTION_RE = /^##\s+(?:facts|meetings|notes|interviews?|timeline|bio(?:graphy)?|background|summary|history|highlights|projects?|publications?|works?)\b/im;
const FACTS_TABLE_ROW_RE = /^\s*\|\s*\d+\s*\|/m;
const CONTACT_SOURCE_BADGE_RE = /\[Source:\s*[^\]]*contacts[^\]]*\]/i;
const CONTACT_FIELD_RE = /(?:^|\n|\s)(?:Contact|Emails?|E-?mails?|Phones?|Tel|Mobile|Cell|Handles?|Twitter|LinkedIn|Address)\s*:/i;
const EMPTY_OPEN_THREADS_RE = /^##\s+Open\s+Threads\s*\n+\s*(?:_none(?:\s+yet)?_|\(none\)|none)\s*$/im;
/** Linear RFC 5321 bounded email matcher (negative lookbehind prevents O(N^2) dot/dash backtracking). */
const EMAIL_INLINE_RE = /(?<![a-z0-9._%+-])[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}\b/i;
const HANDLE_INLINE_RE = /(?:^|[\s(|,;])@[a-z0-9_]{2,64}\b/i;
/** Linear phone matcher (alternating single separator + digit avoids overlapping quantifier backtracking). */
const PHONE_INLINE_RE = /(?:^|[\s(|,;:])\+?\d(?:[().\s-]?\d){6,14}\b/;
const CONTACT_SOURCE_ID_RE = /(?:^|[-_])contacts?(?:$|[-_])/i;
const HEADING_ONLY_STUB_RE = /^#\s+[^\n]+(?:\n+\s*(?:##\s+Open\s+Threads\s*\n+\s*)?(?:_none(?:\s+yet)?_|\(none\)|none|tbd|n\/a)\s*)?$/i;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

const CONTACT_INTENT_RE = /\b(?:contact|contacts|email|e-?mail|emails|phone|phones|telephone|mobile|cell|number|address|reach|handle|whois|vcard|directory)\b/i;

const PERSON_LOOKUP_STOP = new Set([
  'the', 'a', 'an', 'of', 'and', 'or', 'for', 'to', 'in', 'on', 'at', 'by', 'with', 'from',
  'is', 'are', 'was', 'were', 'did', 'does', 'do', 'what', 'who', 'whom', 'whose', 'about',
  'that', 'this', 'tell', 'me', 'find', 'lookup', 'search', 'know', 'we', 'i', 'you',
  'profile', 'bio', 'biography', 'background', 'info', 'information', 'person', 'people',
  'dr', 'mr', 'mrs', 'ms', 'prof', 'jr', 'sr', 'ii', 'iii', 'iv', 'phd', 'md',
]);

const PROSE_STOP = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were', 'has', 'have',
  'had', 'but', 'not', 'you', 'our', 'their', 'its', 'into', 'about', 'will', 'can', 'all',
  'any', 'one', 'they', 'them', 'his', 'her', 'she', 'him', 'who', 'what', 'when', 'which',
  'also', 'than', 'then', 'there', 'these', 'those', 'been', 'more', 'most', 'some', 'such',
  'only', 'other', 'over', 'each', 'via', 'per', 'etc',
]);

const tokenizeWords = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

const slugLeaf = (slug: string): string => (slug.split('/').pop() ?? slug).replace(/\.(md|mdx|txt)$/i, '');

function personNameWords(title?: string | null, slug?: string | null): Set<string> {
  const out = new Set<string>();
  for (const w of tokenizeWords(title ?? '')) if (w.length >= 2) out.add(w);
  for (const w of tokenizeWords(slug ? slugLeaf(slug) : '')) if (w.length >= 2) out.add(w);
  return out;
}

/** True when the caller explicitly restricted retrieval to person pages (--types '["person"]'). */
export function isPersonOnlyTypeFilter(opts?: { type?: string; types?: readonly string[] }): boolean {
  if (!opts) return false;
  if (opts.type === 'person') return true;
  return Array.isArray(opts.types) && opts.types.length === 1 && opts.types[0] === 'person';
}

/** True when the query is a contact, identifier (email/phone/handle), or exact slug lookup. */
export function isContactOrIdentifierQuery(query: string): boolean {
  const q = query.trim();
  if (!q) return true;
  if (q.length > MAX_CONTACT_QUERY_CHARS) return false;
  if (isSlugShapedQuery(q)) return true;
  const id = parseIdentifier(q);
  if (id && (id.kind === 'email' || id.kind === 'phone')) return true;
  if (q.includes('@') && (EMAIL_INLINE_RE.test(q) || HANDLE_INLINE_RE.test(q))) return true;
  if (/\d/.test(q) && PHONE_INLINE_RE.test(q)) return true;
  return CONTACT_INTENT_RE.test(q);
}

/**
 * True when `query` asks about a topic beyond just the person's own name
 * (e.g. "Alice Example interview solar manufacturing" or "solar manufacturing
 * policy"), and is not a contact/identifier lookup.
 * Exact-name lookups ("Alice Example", "Who is Alice Example?", "Alice") return false.
 */
export function isTopicalQueryForPersonRow(
  query: string,
  row: Pick<SearchResult, 'title' | 'slug'>,
  contactQueryAlreadyCleared = false,
): boolean {
  if (!contactQueryAlreadyCleared && isContactOrIdentifierQuery(query)) return false;
  const nameWords = personNameWords(row.title, row.slug);
  const queryWords = tokenizeWords(query).filter(w => !PERSON_LOOKUP_STOP.has(w));
  if (queryWords.length === 0) return false;
  return queryWords.some(w => (w.length >= 2 || /[^\x00-\x7F]/.test(w)) && !nameWords.has(w));
}

/**
 * True when `rawText` is an ultra-thin contact-only person stub (name + email /
 * phone / handle / connector contact template) with no substantive notes,
 * facts, meetings, or bio prose.
 */
export function isThinContactStubText(
  rawText: string,
  title?: string | null,
  slug?: string | null,
  sourceId?: string | null,
): boolean {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.length > THIN_CONTACT_MAX_BODY_CHARS) return false;
  if (/gbrain:facts:begin/i.test(trimmed) || FACTS_TABLE_ROW_RE.test(trimmed) || SUBSTANTIVE_SECTION_RE.test(trimmed)) {
    return false;
  }

  const hasBadge = CONTACT_SOURCE_BADGE_RE.test(trimmed);
  const hasField = CONTACT_FIELD_RE.test(trimmed);
  const hasEmptyThreads = EMPTY_OPEN_THREADS_RE.test(trimmed);
  const hasContactVal =
    (trimmed.includes('@') && (EMAIL_INLINE_RE.test(trimmed) || HANDLE_INLINE_RE.test(trimmed)))
    || (/\d/.test(trimmed) && PHONE_INLINE_RE.test(trimmed));
  const inContactScope = (slug != null && /^contacts\//i.test(slug)) || (sourceId != null && CONTACT_SOURCE_ID_RE.test(sourceId));
  const headingOnly = HEADING_ONLY_STUB_RE.test(trimmed);
  if (!hasBadge && !hasField && !hasEmptyThreads && !hasContactVal && !inContactScope && !headingOnly) {
    return false;
  }

  let cleaned = trimmed
    .replace(/^##\s+Open\s+Threads\b.*$/gim, ' ')
    .replace(/^#\s+[^\n]*$/gm, ' ')
    .replace(/\[Source:\s*[^\]]*\]/gi, ' ')
    .replace(/\b_?none(?:\s+yet)?_?\b|\(none\)|\btbd\b|\bn\/a\b/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(?<![a-z0-9._%+-])[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}\b/gi, ' ')
    .replace(/(?:^|[\s(|,;])@[a-z0-9_.-]{1,64}/gi, ' ')
    .replace(/(?:^|[\s(|,;:])\+?\d(?:[().\s-]?\d){6,14}\b/g, ' ')
    .replace(/\b(?:Contact|Emails?|E-?mails?|Phones?|Tel|Mobile|Cell|Handles?|Twitter|X|LinkedIn|GitHub|Website|Address|Location|Org(?:anization)?|Company|Role|Title|Groups?)\s*:/gi, ' ')
    .replace(/\((?:work|mobile|home|personal|main|other|cell|office|primary)\)/gi, ' ');

  // Connector contact templates (renderPersonPage) emit a single short "<Role> at <Org>." or "Works at <Org>." line.
  if (hasBadge || hasField || hasEmptyThreads) {
    cleaned = cleaned.replace(/(?:^|\n|\.)\s*(?:Works\s+at\s+[^.\n]{1,60}|[^.\n]{1,40}\s+at\s+[^.\n]{1,60})\./gi, (m) => {
      return tokenizeWords(m).length <= 8 ? ' ' : m;
    });
  }

  const nameWords = personNameWords(title, slug);
  // CJK scripts do not delimit words with spaces; substantive non-name CJK bio prose is never a thin contact stub.
  let cjkProse = cleaned;
  for (const nw of nameWords) {
    if (/[^\x00-\x7F]/.test(nw)) cjkProse = cjkProse.split(nw).join(' ');
  }
  const cjkChars = cjkProse.match(CJK_CHAR_RE);
  if (cjkChars && cjkChars.length >= 12) return false;

  const remaining = tokenizeWords(cleaned).filter(w => w.length >= 3 && !PROSE_STOP.has(w) && !nameWords.has(w));
  return remaining.length <= 2;
}

/** True when a search result row is a thin contact-only person stub. */
export function isThinContactStubRow(
  row: Pick<SearchResult, 'type' | 'slug' | 'title' | 'chunk_text' | 'chunk_source' | 'source_id'>,
  fact?: StubPageFact,
): boolean {
  if (row.type !== 'person') return false;
  // A timeline match proves the page carries substantive timeline history even if compiled_truth is a contact header.
  if (row.chunk_source === 'timeline') return false;
  if (fact?.bodyChars != null && fact.bodyChars > THIN_CONTACT_MAX_BODY_CHARS) return false;
  const chunkText = (row.chunk_text ?? '').trim();
  if (chunkText.length > THIN_CONTACT_MAX_BODY_CHARS) return false;
  if (chunkText.length > 0 && !isThinContactStubText(chunkText, row.title, row.slug, row.source_id)) {
    return false;
  }
  const text = fact?.lead && fact.lead.trim() ? fact.lead : chunkText;
  return isThinContactStubText(text, row.title, row.slug, row.source_id);
}
