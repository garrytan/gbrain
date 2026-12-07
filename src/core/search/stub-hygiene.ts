/**
 * Retrieval hygiene predicates for merged redirect stubs and thin contact-only
 * person stubs (GST-5496).
 *
 * Pure, zero-IO helpers shared by result-time collapse (collapse.ts), rank
 * priors (rank-priors.ts), and sub-query alias hops (alias-hop.ts).
 *
 * Guardrails:
 *   - Real multi-sentence content mentioning a merge/acquisition is never
 *     classified as a redirect stub.
 *   - Substantive person pages (facts, bio prose, notes, meetings, or body
 *     length past THIN_CONTACT_MAX_BODY_CHARS) are never classified as thin
 *     contact stubs even when they begin with an email/contact header.
 *   - Exact person-name queries, emails, phones, handles, slugs, contact-intent
 *     queries, and explicit person-only type filters (--types '["person"]')
 *     never down-rank contact stubs.
 */
import type { SearchResult } from '../types.ts';
import { parseIdentifier } from './identifier-query.ts';
import { isSlugShapedQuery } from './exact-lookup.ts';

/** A page with a body longer than this carries real content and is not a redirect stub by body text alone. */
export const REDIRECT_BODY_MAX_CHARS = 600;
/** A person page longer than this carries substantive content and is not a 1-line thin contact stub. */
export const THIN_CONTACT_MAX_BODY_CHARS = 400;
/** Redirect page type suffix convention (e.g. concept-redirect, person-redirect). */
export const REDIRECT_TYPE_RE = /(?:^|-)redirect$/i;

export interface StubPageFact {
  target?: string | null;
  bodyChars?: number | null;
  lead?: string | null;
}

const TARGET_CAP = '(\\[\\[[^\\]]+\\]\\]|\\[[^\\]]*\\]\\([^)]+\\)|`[^`\\n\\r]+`|(?<![a-z0-9:/])\\/?[a-z][a-z0-9_-]{1,}\\/[a-z0-9][a-z0-9_.-]*(?:\\/[a-z0-9][a-z0-9_.-]*)*(?:\\.md)?)';

/** Explicit verb + target link/slug inside a short stub body (back-compat with collapse.ts + backtick/path slugs). */
const REDIRECT_VERB_TARGET_RE = new RegExp(
  String.raw`\b(?:has been|was|is now|been)\s+(?:merged|moved|redirected|consolidated|folded)\s+(?:in)?to\s+${TARGET_CAP}`,
  'i',
);

/** Leading redirect directive without an auxiliary verb ("Merged into [[target]]", "Redirected to `people/x`"). */
const LEADING_REDIRECT_TARGET_RE = new RegExp(
  String.raw`^\s*(?:#[^\n]*\n+\s*)?(?:>\s*)?(?:\*{1,2})?(?:merged|moved|redirected|consolidated|folded)\s+(?:in)?to\s+${TARGET_CAP}`,
  'im',
);

/** Two-sentence merged stub ("This page has been merged. See [[target]]."). */
const MERGED_SEE_TARGET_RE = new RegExp(
  String.raw`\b(?:this\s+(?:page|note|file|entry|profile|doc(?:ument)?)|page|entry)\s+(?:has\s+been|was|is\s+now|is)\s+(?:merged|moved|redirected|consolidated|folded)[^.\n]{0,80}[.;:\u2014\u2013-]\s*(?:see|use|go\s+to|replaced\s+by|redirect(?:ed)?\s+to)?\s*${TARGET_CAP}`,
  'i',
);

/** Explicit page-level merge/redirect statement (matches targetless and plain-name stubs too). */
const PAGE_MERGED_STUB_RE = /\bthis\s+(?:page|note|file|entry|profile|doc(?:ument)?)\s+(?:has\s+been|was|is\s+now|is)\s+(?:merged|moved|redirected|consolidated|folded|superseded|replaced)\b/i;

/** Leading directive stub ("# Old Title\n\nMerged into ..."). */
const LEADING_MERGED_STUB_RE = /^\s*(?:#[^\n]*\n+\s*)?(?:>\s*)?(?:\*{1,2})?(?:this\s+page\s+)?(?:has\s+been\s+|was\s+|is\s+now\s+)?(?:merged|moved|redirected|consolidated|folded)\s+(?:in)?to\b/im;

/** Extract a raw redirect target expression (wikilink, markdown link, backtick slug, or path slug) from a short stub body. */
export function extractRedirectTargetFromBody(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > REDIRECT_BODY_MAX_CHARS) return null;
  const hit =
    trimmed.match(REDIRECT_VERB_TARGET_RE)?.[1]
    ?? trimmed.match(LEADING_REDIRECT_TARGET_RE)?.[1]
    ?? trimmed.match(MERGED_SEE_TARGET_RE)?.[1];
  return hit ?? null;
}

/**
 * True when `text` is a short merged/redirect stub body (including targetless
 * or plain-name forms like "This page has been merged.").
 * When `knownShortBody` is true (DB confirmed bodyChars <= REDIRECT_BODY_MAX_CHARS),
 * generic verb+target redirect text also qualifies.
 */
export function isMergedRedirectStubBody(text: string, knownShortBody = false): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > REDIRECT_BODY_MAX_CHARS) return false;
  if (PAGE_MERGED_STUB_RE.test(trimmed) || LEADING_MERGED_STUB_RE.test(trimmed)) return true;
  return knownShortBody && extractRedirectTargetFromBody(trimmed) !== null;
}

/** True when a search result row represents a merged or redirect stub page. */
export function isMergedRedirectStubRow(
  row: Pick<SearchResult, 'type' | 'chunk_text' | 'redirect_to'>,
  fact?: StubPageFact,
): boolean {
  if (row.redirect_to) return true;
  if (REDIRECT_TYPE_RE.test(row.type)) return true;
  if (fact?.target) return true;
  if (fact?.bodyChars != null && fact.bodyChars > REDIRECT_BODY_MAX_CHARS) return false;
  const knownShort = fact?.bodyChars != null && fact.bodyChars <= REDIRECT_BODY_MAX_CHARS;
  if (fact?.lead && isMergedRedirectStubBody(fact.lead, knownShort)) return true;
  return isMergedRedirectStubBody(row.chunk_text ?? '', knownShort);
}

// ── Thin contact-only stub detection ────────────────────────────────────────

const SUBSTANTIVE_SECTION_RE = /^##\s+(?:facts|meetings|notes|interviews?|timeline|bio(?:graphy)?|background|summary|history|highlights|projects?|publications?|works?)\b/im;
const FACTS_TABLE_ROW_RE = /^\s*\|\s*\d+\s*\|/m;
const CONTACT_SOURCE_BADGE_RE = /\[Source:\s*[^\]]*contacts[^\]]*\]/i;
const CONTACT_FIELD_RE = /(?:^|\n|\s)(?:Contact|Emails?|E-?mails?|Phones?|Tel|Mobile|Cell|Handles?|Twitter|LinkedIn|Address)\s*:/i;
const EMPTY_OPEN_THREADS_RE = /^##\s+Open\s+Threads\s*\n+\s*(?:_none(?:\s+yet)?_|\(none\)|none)\s*$/im;
const EMAIL_INLINE_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/i;
const HANDLE_INLINE_RE = /(?:^|[\s(|,;])@[a-z0-9_]{2,}/i;
const PHONE_INLINE_RE = /(?:^|[\s(|,;:])\+?\d[\d\s().-]{6,}\d\b/;
const CONTACT_SOURCE_ID_RE = /(?:^|[-_])contacts?(?:$|[-_])/i;
const HEADING_ONLY_STUB_RE = /^#\s+[^\n]+(?:\n+\s*(?:##\s+Open\s+Threads\s*\n+\s*)?(?:_none(?:\s+yet)?_|\(none\)|none|tbd|n\/a)\s*)?$/i;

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
  if (isSlugShapedQuery(q)) return true;
  const id = parseIdentifier(q);
  if (id && (id.kind === 'email' || id.kind === 'phone')) return true;
  if (EMAIL_INLINE_RE.test(q) || HANDLE_INLINE_RE.test(q) || PHONE_INLINE_RE.test(q)) return true;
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
): boolean {
  if (isContactOrIdentifierQuery(query)) return false;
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
  const hasContactVal = EMAIL_INLINE_RE.test(trimmed) || HANDLE_INLINE_RE.test(trimmed) || PHONE_INLINE_RE.test(trimmed);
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
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, ' ')
    .replace(/(?:^|[\s(|,;])@[a-z0-9_.-]+/gi, ' ')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, ' ')
    .replace(/\b(?:Contact|Emails?|E-?mails?|Phones?|Tel|Mobile|Cell|Handles?|Twitter|X|LinkedIn|GitHub|Website|Address|Location|Org(?:anization)?|Company|Role|Title|Groups?)\s*:/gi, ' ')
    .replace(/\((?:work|mobile|home|personal|main|other|cell|office|primary)\)/gi, ' ');

  // Connector contact templates (renderPersonPage) emit a single short "<Role> at <Org>." or "Works at <Org>." line.
  if (hasBadge || hasField || hasEmptyThreads) {
    cleaned = cleaned.replace(/(?:^|\n|\.)\s*(?:Works\s+at\s+[^.\n]{1,60}|[^.\n]{1,40}\s+at\s+[^.\n]{1,60})\./gi, (m) => {
      return tokenizeWords(m).length <= 8 ? ' ' : m;
    });
  }

  const nameWords = personNameWords(title, slug);
  const remaining = tokenizeWords(cleaned).filter(w => w.length >= 3 && !PROSE_STOP.has(w) && !nameWords.has(w));
  return remaining.length <= 2;
}

/** True when a search result row is a thin contact-only person stub. */
export function isThinContactStubRow(
  row: Pick<SearchResult, 'type' | 'slug' | 'title' | 'chunk_text' | 'source_id'>,
  fact?: StubPageFact,
): boolean {
  if (row.type !== 'person') return false;
  if (fact?.bodyChars != null && fact.bodyChars > THIN_CONTACT_MAX_BODY_CHARS) return false;
  const text = fact?.lead && fact.lead.trim() ? fact.lead : (row.chunk_text ?? '');
  return isThinContactStubText(text, row.title, row.slug, row.source_id);
}
