/**
 * Deterministic, zero-LLM meeting & transcript attendance extraction and
 * strict exact/unambiguous identity resolution (GST-5469 / GST-5452 Item 1).
 *
 * Shared by live write/ingest/sync extraction (link-extraction.ts,
 * link-reconciliation.ts, commands/extract.ts, derived-links.ts) and the
 * chunked backfill repair (core/repair/backfill-attended.ts).
 */
import { foldNonDecomposingLatin } from './latin-fold.ts';
import { stripCodeBlocks } from './markdown-code.ts';
import { normalizeAlias, normalizeAliasList } from './search/alias-normalize.ts';
import { isValidSourceId } from './source-id.ts';
import { slugifyPath, slugifySegment } from './sync.ts';
import { normalizeSlug } from './utils.ts';
import { isRetiredPageFrontmatter, resolveRetiredChainFromMap, type RetirementMetadata } from './entities/resolve.ts';

/** Canonical page types that can author reversed person --attended--> origin edges. */
export const ATTENDANCE_ORIGIN_TYPES: ReadonlySet<string> = new Set([
  'meeting',
  'transcript',
  'conversation',
  'call',
]);

/** Frontmatter fields on attendance origins that name attendees/participants/speakers. */
export const ATTENDANCE_FRONTMATTER_FIELDS = [
  'attendees',
  'participants',
  'people',
  'speakers',
] as const;

const TRANSCRIPT_OR_MEETING_SUBTYPES: ReadonlySet<string> = new Set([
  'meeting',
  'transcript',
  'call',
]);

const ATTENDANCE_SLUG_PREFIXES: readonly string[] = [
  'meetings/',
  'meeting/',
  'transcripts/',
  'transcript/',
  'calls/',
];

const TRANSCRIPT_SLUG_PREFIXES: readonly string[] = [
  'transcripts/',
  'transcript/',
  'calls/',
];

/**
 * Whether a page may author canonical person --attended--> origin links.
 * Keep in exact parity with is_attendance_origin_page in
 * rust/crates/gbrain-store/src/link_queries.rs.
 */
export function isAttendanceOriginPage(page: {
  type: string;
  slug?: string | null;
  frontmatter?: Record<string, unknown> | null;
}): boolean {
  const type = (page.type ?? '').trim().toLowerCase();
  if (ATTENDANCE_ORIGIN_TYPES.has(type)) return true;
  const fm = page.frontmatter && typeof page.frontmatter === 'object' ? page.frontmatter : null;
  const subtype = typeof fm?.subtype === 'string' ? fm.subtype.trim().toLowerCase() : '';
  const legacyType = typeof fm?.legacy_type === 'string' ? fm.legacy_type.trim().toLowerCase() : '';
  if (type === 'source') {
    if (TRANSCRIPT_OR_MEETING_SUBTYPES.has(subtype) || TRANSCRIPT_OR_MEETING_SUBTYPES.has(legacyType)) return true;
    const slug = (page.slug ?? '').toLowerCase();
    if (ATTENDANCE_SLUG_PREFIXES.some(prefix => slug.startsWith(prefix))) return true;
  }
  return type === 'note' && TRANSCRIPT_OR_MEETING_SUBTYPES.has(legacyType);
}

/** Whether an attendance origin is primarily a transcript/call (enables untagged speaker headers outside a Transcript heading). */
export function isTranscriptLikeOrigin(page: {
  type: string;
  slug?: string | null;
  frontmatter?: Record<string, unknown> | null;
}): boolean {
  const type = (page.type ?? '').trim().toLowerCase();
  if (type === 'transcript' || type === 'call') return true;
  const fm = page.frontmatter && typeof page.frontmatter === 'object' ? page.frontmatter : null;
  const subtype = typeof fm?.subtype === 'string' ? fm.subtype.trim().toLowerCase() : '';
  const legacyType = typeof fm?.legacy_type === 'string' ? fm.legacy_type.trim().toLowerCase() : '';
  if (subtype === 'transcript' || subtype === 'call' || legacyType === 'transcript' || legacyType === 'call') return true;
  const slug = (page.slug ?? '').toLowerCase();
  return TRANSCRIPT_SLUG_PREFIXES.some(prefix => slug.startsWith(prefix));
}

const EDGE_QUOTES_RE = /^[\s"'`\u2018\u2019\u201c\u201d\u00ab\u00bb*_]+|[\s"'`\u2018\u2019\u201c\u201d\u00ab\u00bb*_]+$/g;
const WIKILINK_WHOLE_RE = /^\s*\[\[(.+?)\]\]\s*$/;
const EMAIL_WHOLE_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const EMAIL_ANGLED_RE = /<\s*(?:mailto:)?([^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)\s*>/i;
const MAILTO_PREFIX_RE = /^mailto:/i;

const NEGATIVE_ATTENDANCE_RE = /\b(?:absent|declined|invited|optional|tentative|maybe|regrets|no-?show|excused|unavailable|unable\s+to\s+attend|not\s+attending|did\s+not\s+attend|didn't\s+attend|was\s+invited|were\s+invited|nobody|no\s+one|cancel(?:l)?ed|skipped|missed)\b/i;

const GENERIC_SPEAKER_RE = /^(?:speaker(?:\s*\d+|\s+[a-z])?|unknown(?:\s+speaker|\s+participant|\s+user)?|unidentified(?:\s+speaker)?|user|assistant|system|host|organizer|organiser|moderator|narrator|interviewer|interviewee|me|you|all|everyone|team|guests?|attendees?|participants?|tbd|none|n\/a|anonymous)$/i;

const STRUCTURAL_LABELS: ReadonlySet<string> = new Set([
  'date', 'time', 'when', 'call', 'title', 'subject', 'meeting', 'topic', 'topics', 'duration',
  'location', 'where', 'organizer', 'organiser', 'host', 'recorded', 'recording', 'source',
  'platform', 'agenda', 'attendees', 'participants', 'present', 'speakers', 'summary', 'notes',
  'action', 'actions', 'action items', 'next steps', 'decisions', 'decision', 'key points',
  'takeaways', 'key takeaways', 'outcomes', 'outcome', 'status', 'owner', 'tags', 'links',
  'type', 'context', 'background', 'overview', 'transcript', 'dialogue', 'conversation',
  'recording transcript', 'call transcript', 'timeline', 'questions', 'question', 'answer',
  'answers', 'highlights', 'metadata', 'references', 'follow-ups', 'follow ups', 'goal',
  'goals', 'from', 'to', 'cc', 'bcc', 'url', 'link', 'project', 'company', 'companies',
]);

const PROSE_VERB_RE = /\b(?:was|were|did|didn't|is|are|will|would|could|should|has|have|had|said|asked|mentioned|discussed|joined|left|attended|hosted|invited|spoke|talked|noted|proposed|agreed)\b/i;

const MAX_ATTENDEE_LINE_CHARS = 8192;
const MAX_PLAIN_ATTENDEES_PER_PAGE = 512;

/** Normalize a person display name or alias the same way whois does: NFKD + diacritics stripped + stroke-folded + lowercased + whitespace collapsed. */
export function attendanceNameKey(raw: string): string {
  const cleaned = normalizeAlias(raw).replace(EDGE_QUOTES_RE, '').trim();
  if (!cleaned) return '';
  return foldNonDecomposingLatin(
    cleaned.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC'),
  ).replace(/\s+/g, ' ').trim();
}

export function hasNegativeAttendanceQualifier(text: string): boolean {
  return NEGATIVE_ATTENDANCE_RE.test(text);
}

/** True when a raw frontmatter value is an explicit page reference ([[...]] or slash-containing slug like people/alice-example). */
export function isExplicitAttendanceRef(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (WIKILINK_WHOLE_RE.test(trimmed)) return true;
  if (trimmed.includes('@') || /\s/.test(trimmed)) return false;
  return trimmed.includes('/');
}

function unwrapWikiTarget(raw: string): { text: string; wasWikilink: boolean } {
  const m = WIKILINK_WHOLE_RE.exec(raw);
  if (!m) return { text: raw.trim(), wasWikilink: false };
  const target = m[1]!.split('|')[0]!.split('#')[0]!.split('^')[0]!.replace(/\\+$/, '').trim();
  return { text: target, wasWikilink: true };
}

/** Strip trailing balanced parenthetical role/org metadata such as (Acme) or (CEO, Acme). */
function stripTrailingParens(raw: string): { base: string; parens: string[] } {
  let base = raw.trim();
  const parens: string[] = [];
  while (base.endsWith(')')) {
    const open = base.lastIndexOf('(');
    if (open <= 0) break;
    const inside = base.slice(open + 1, -1).trim();
    if (!inside || inside.includes('(') || inside.includes(')')) break;
    parens.push(inside);
    base = base.slice(0, open).trim();
  }
  return { base, parens };
}

export interface ParsedAttendanceEntry {
  raw: string;
  explicitSlug?: string;
  email?: string;
  name?: string;
  sourcePrefix?: string;
  wasWikilink: boolean;
  isSingleWord: boolean;
  negative: boolean;
  generic: boolean;
}

/** Parse one raw attendee string (wikilink, slug, email, Name <email>, Name (Org), or bare name). */
export function parseAttendanceEntry(raw: string): ParsedAttendanceEntry {
  const trimmed = raw.trim().replace(/^[-*+]\s+/, '').trim();
  if (!trimmed) return { raw, wasWikilink: false, isSingleWord: false, negative: false, generic: true };

  const { text: unwrapped, wasWikilink } = unwrapWikiTarget(trimmed);
  if (!unwrapped) return { raw, wasWikilink, isSingleWord: false, negative: false, generic: true };

  // Check for cross-source prefix sourceId:slug (preserve non-source colons like "Example Person: host").
  let sourcePrefix: string | undefined;
  let value = unwrapped;
  const colonIdx = value.indexOf(':');
  if (colonIdx > 0 && !MAILTO_PREFIX_RE.test(value)) {
    const maybeSource = value.slice(0, colonIdx);
    const rest = value.slice(colonIdx + 1);
    if (isValidSourceId(maybeSource) && rest.length > 0 && !rest.startsWith(' ')) {
      sourcePrefix = maybeSource;
      value = rest;
    }
  }

  let email: string | undefined;
  const angled = EMAIL_ANGLED_RE.exec(value);
  if (angled) {
    email = angled[1]!.trim().toLowerCase();
    value = (value.slice(0, angled.index) + ' ' + value.slice(angled.index + angled[0].length)).replace(/\s+/g, ' ').trim();
  } else {
    const noMailto = value.replace(MAILTO_PREFIX_RE, '').trim();
    if (EMAIL_WHOLE_RE.test(noMailto)) {
      email = noMailto.toLowerCase();
      value = '';
    }
  }

  const { base, parens } = stripTrailingParens(value);
  if (parens.some(hasNegativeAttendanceQualifier) || (base && hasNegativeAttendanceQualifier(base) && !email && !base.includes('/'))) {
    return { raw, wasWikilink, isSingleWord: false, negative: true, generic: false };
  }

  const cleaned = base.replace(EDGE_QUOTES_RE, '').replace(/\s+/g, ' ').trim();

  if (cleaned && cleaned.includes('/') && !/\s/.test(cleaned) && !cleaned.includes('@')) {
    return {
      raw,
      explicitSlug: cleaned,
      ...(email ? { email } : {}),
      ...(sourcePrefix ? { sourcePrefix } : {}),
      wasWikilink,
      isSingleWord: false,
      negative: false,
      generic: false,
    };
  }

  if (!email && cleaned && EMAIL_WHOLE_RE.test(cleaned)) {
    return {
      raw,
      email: cleaned.toLowerCase(),
      ...(sourcePrefix ? { sourcePrefix } : {}),
      wasWikilink,
      isSingleWord: false,
      negative: false,
      generic: false,
    };
  }

  const generic = !email && (!cleaned || GENERIC_SPEAKER_RE.test(cleaned));
  const isSingleWord = Boolean(cleaned) && !cleaned.includes(' ') && !cleaned.includes('/');

  return {
    raw,
    ...(email ? { email } : {}),
    ...(cleaned ? { name: cleaned } : {}),
    ...(sourcePrefix ? { sourcePrefix } : {}),
    wasWikilink,
    isSingleWord,
    negative: false,
    generic,
  };
}

/**
 * Split a comma/semicolon-separated attendee list while keeping commas inside
 * parenthetical qualifiers like "Alice Example (CEO, Acme), Bob Example" or
 * wikilinks / markdown links intact.
 */
export function splitAttendeeList(text: string): string[] {
  const items: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '<') angleDepth++;
    else if (ch === '>' && angleDepth > 0) angleDepth--;
    else if ((ch === ',' || ch === ';' || ch === '\u00b7' || ch === '|') && parenDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
      const piece = text.slice(start, i).trim();
      if (piece) items.push(piece);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}


// ─── Code-fence / HTML-comment masking (length-preserving) ───────

function maskFencesAndComments(content: string): { masked: string; visible: string; comments: Array<[number, number]> } {
  const comments: Array<[number, number]> = [];
  let visible = '';
  let afterComment = 0;
  const masked = stripCodeBlocks(content, {
    onHtmlComment(start, end) {
      comments.push([start, end]);
      visible += content.slice(afterComment, start) + content.slice(start, end).replace(/[^\r\n]/g, ' ');
      afterComment = end;
    },
  });
  visible += content.slice(afterComment);
  return { masked, visible, comments };
}

/** O(n) bracket validator: rejects unclosed or nested brackets and backtick spans inside an attendee line (DoS-safe). */
function hasMalformedBrackets(text: string): boolean {
  if (text.length > MAX_ATTENDEE_LINE_CHARS) return true;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '`') return true;
    if (ch === '[') {
      if (text[i + 1] === '[') {
        const close = text.indexOf(']]', i + 2);
        if (close === -1) return true;
        const inner = text.slice(i + 2, close);
        if (inner.includes('[') || inner.includes(']') || inner.includes('\n')) return true;
        i = close + 2;
        continue;
      }
      const close = text.indexOf(']', i + 1);
      if (close === -1 || text[close + 1] !== '(') return true;
      const inner = text.slice(i + 1, close);
      if (inner.includes('[') || inner.includes('\n')) return true;
      const parenClose = text.indexOf(')', close + 2);
      if (parenClose === -1) return true;
      const href = text.slice(close + 2, parenClose);
      if (!href || /\s/.test(href) || href.includes('(')) return true;
      i = parenClose + 1;
      continue;
    }
    if (ch === ']') return true;
    i++;
  }
  return false;
}

const LINK_SPAN_RE = /\[\[[^\[\]\n]+\]\]|\[[^\[\]\n]+\]\([^\s()\n]+\)/g;
const INLINE_ATTENDEE_LABEL_RE = /^(?:(?:Attendees|Participants|Present|Speakers):|\*\*(?:Attendees|Participants|Present|Speakers):\*\*|\*\*(?:Attendees|Participants|Present|Speakers)\*\*:)[ \t]*(.*)$/i;
const SECTION_ATTENDEE_HEADING_RE = /^(#{2,3})[ \t]+(?:Attendees|Participants|Present|Speakers)[ \t]*\r?$/i;
const TRANSCRIPT_HEADING_RE = /^(#{2,3})[ \t]+(?:(?:Call|Meeting|Recording)\s+)?(?:Transcript|Dialogue|Conversation)[ \t]*\r?$/i;

/** Check whether a plain-text (non-link) attendee segment looks like a valid attendee token (name/email + optional non-negative parens), not prose. */
function isValidPlainAttendeeItem(item: string): boolean {
  const trimmed = item.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (hasNegativeAttendanceQualifier(trimmed)) return false;
  if (trimmed.includes('`')) return false;
  const parsed = parseAttendanceEntry(trimmed);
  if (parsed.negative) return false;
  if (parsed.email) return true;
  if (!parsed.name) return false;
  if (PROSE_VERB_RE.test(parsed.name)) return false;
  const words = parsed.name.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 6) return false;
  if (/[.!?]$/.test(parsed.name) && words.length > 2 && !/^[A-Z]\.$/.test(words.at(-1)!)) return false;
  return true;
}

/** True when any standalone parenthetical qualifier `(...)` (not a Markdown link target `](...)`) contains a wikilink or Markdown link. */
function hasLinkInsideParenthetical(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '[' && text[i + 1] === '[') {
      const endWiki = text.indexOf(']]', i + 2);
      if (endWiki !== -1) { i = endWiki + 1; continue; }
    } else if (text[i] === '[' && text[i - 1] !== '[') {
      const closeBracket = text.indexOf('](', i + 1);
      if (closeBracket !== -1 && text[closeBracket - 1] !== ']' && !text.slice(i + 1, closeBracket).includes('[')) {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) { i = closeParen; continue; }
      }
    }
    if (text[i] === '(' && !(text[i - 1] === ']' && text[i - 2] !== ']')) {
      let depth = 1;
      let j = i + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === '(') depth++;
        else if (text[j] === ')') depth--;
        j++;
      }
      const inside = text.slice(i + 1, depth === 0 ? j - 1 : j);
      if (inside.includes('[[') || inside.includes('](')) return true;
      i = j - 1;
    }
  }
  return false;
}

/** Validate a line (after header label or bullet marker) for attendanceEvidenceRanges when it contains linked attendees. */
function isValidLinkedAttendanceLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || hasMalformedBrackets(trimmed)) return false;
  if (hasNegativeAttendanceQualifier(trimmed)) return false;
  // Reject wikilinks or markdown links nested inside a parenthetical qualifier
  // (e.g. "[[alice]] (standing in for [[bob]])" or "[[alice]] (standing in for [Bob](../people/bob.md))").
  if (hasLinkInsideParenthetical(trimmed)) return false;
  let linkCount = 0;
  const withoutLinks = trimmed.replace(LINK_SPAN_RE, () => { linkCount++; return ' '; });
  if (linkCount === 0) return false;
  const pieces = splitAttendeeList(withoutLinks);
  for (const piece of pieces) {
    const cleanPiece = piece.replace(/^&+\s*|\s*&+$/g, '').trim();
    if (!cleanPiece) continue;
    const withoutParens = cleanPiece.replace(/\([^()]*\)/g, '').trim();
    if (!withoutParens) continue;
    if (EMAIL_ANGLED_RE.test(withoutParens) && withoutParens.replace(EMAIL_ANGLED_RE, '').trim() === '') continue;
    if (!isValidPlainAttendeeItem(cleanPiece)) return false;
  }
  return true;
}

/** Validate any line in an Attendees / Participants / Present / Speakers section. */
function isValidSectionLine(rawLine: string): { hasLinks: boolean; valid: boolean } {
  if (/^(?: {4}|\t)/.test(rawLine)) return { hasLinks: false, valid: false };
  const isBullet = /^[ \t]*[-*+][ \t]+/.test(rawLine);
  const body = rawLine.replace(/^[ \t]*[-*+][ \t]+/, '').trim();
  if (!body || hasMalformedBrackets(body)) return { hasLinks: false, valid: false };
  if (hasNegativeAttendanceQualifier(body)) {
    return { hasLinks: false, valid: isBullet && /\([^()]+\)/.test(body) };
  }
  const hasLinks = LINK_SPAN_RE.test(body);
  LINK_SPAN_RE.lastIndex = 0;
  if (hasLinks) return { hasLinks: true, valid: isValidLinkedAttendanceLine(body) };
  const items = splitAttendeeList(body);
  return { hasLinks: false, valid: items.length > 0 && items.every(isValidPlainAttendeeItem) };
}

/**
 * Character ranges in content where explicit Markdown/wikilink person
 * references count as canonical attendance evidence.
 *
 * Excludes frontmatter, fenced code blocks, HTML comments, negative qualifiers
 * ((absent), (invited), (declined), maybe), backtick code, and
 * malformed/nested brackets in O(n) time.
 */
export function attendanceEvidenceRanges(content: string): Array<[number, number]> {
  const { masked, visible, comments } = maskFencesAndComments(content);
  const lines: Array<{ text: string; start: number; end: number }> = [];
  let start = 0;
  for (const text of visible.split('\n')) {
    lines.push({ text, start, end: start + text.length });
    start += text.length + 1;
  }

  const ranges: Array<[number, number]> = [];
  let section: { level: number; valid: boolean; entries: Array<[number, number]> } | undefined;
  const finishSection = () => {
    if (section?.valid) ranges.push(...section.entries);
    section = undefined;
  };

  let inFrontmatter = lines[0]?.text.trim() === '---';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (inFrontmatter) {
      if (i > 0 && /^(?:---|\.\.\.)\s*$/.test(line.text)) inFrontmatter = false;
      continue;
    }
    if (!masked.slice(line.start, line.end).trim()) {
      if (section && line.text.trim()) section.valid = false;
      continue;
    }
    const headingMatch = /^(#{1,6})[ \t]/.exec(line.text);
    if (headingMatch && section && headingMatch[1]!.length <= section.level) finishSection();
    const secHeading = SECTION_ATTENDEE_HEADING_RE.exec(line.text);
    if (secHeading) {
      finishSection();
      section = { level: secHeading[1]!.length, valid: true, entries: [] };
      continue;
    }
    if (section) {
      if (!line.text.trim()) continue;
      const check = isValidSectionLine(line.text);
      if (!check.valid) section.valid = false;
      else if (check.hasLinks) section.entries.push([line.start, line.end]);
      continue;
    }
    const inline = INLINE_ATTENDEE_LABEL_RE.exec(line.text);
    if (inline && isValidLinkedAttendanceLine(inline[1]!)) ranges.push([line.start, line.end]);
  }
  finishSection();

  const admitted: Array<[number, number]> = [];
  let commentIndex = 0;
  for (const [rangeStart, rangeEnd] of ranges) {
    let cursor = rangeStart;
    while (commentIndex < comments.length && comments[commentIndex]![1] <= rangeStart) commentIndex++;
    for (let i = commentIndex; i < comments.length && comments[i]![0] < rangeEnd; i++) {
      if (comments[i]![0] > cursor) admitted.push([cursor, comments[i]![0]]);
      cursor = Math.max(cursor, comments[i]![1]);
    }
    if (cursor < rangeEnd) admitted.push([cursor, rangeEnd]);
  }
  return admitted;
}

// ─── Plain-text body attendee & transcript speaker extraction ───

export interface PlainTextBodyAttendee {
  raw: string;
  index: number;
  source: 'header' | 'section' | 'speaker';
  context: string;
}

const BOLD_TS_SPEAKER_RE = /^\*\*([^*\r\n]{2,80}?)\*\*\s*(?:\(\s*(?:\d{4}-\d{2}-\d{2}\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?\s*\)|\[\s*(?:\d{4}-\d{2}-\d{2}\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?\s*\])\s*:/i;
const PREFIX_TS_SPEAKER_RE = /^(?:\*\*)?(?:\[\s*(?:\d{4}-\d{2}-\d{2}\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?\s*\]|\(\s*(?:\d{4}-\d{2}-\d{2}\s+)?\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?\s*\)|\d{1,2}:\d{2}(?::\d{2})?)\s*(?:[-–—]\s*)?(?:\*\*)?([^:*[\]()\r\n]{2,80}?)(?:\*\*)?\s*:/i;
const PLAIN_TS_SPEAKER_RE = /^([A-Z\p{Lu}][^:*[\]()\r\n]{1,79}?)\s*(?:(?:\(\s*\d{1,2}:\d{2}(?::\d{2})?\s*\)|\[\s*\d{1,2}:\d{2}(?::\d{2})?\s*\])\s*:|\s{2,}\d{1,2}:\d{2}(?::\d{2})?\s*$)/u;

const BOLD_SPEAKER_TURN_RE = /^\*\*([^*\r\n:]{2,70}?)(?::\*\*|\*\*:)\s+\S/;
const H3_SPEAKER_RE = /^###[ \t]+([^#\r\n]{2,70}?)[ \t]*\r?$/;
const PLAIN_COLON_TURN_RE = /^([A-Z\p{Lu}][\p{L}\p{M}'’.-]+(?:[ \t]+[\p{L}\p{M}'’.-]+){0,4}):[ \t]+\S/u;

function cleanSpeakerCandidate(raw: string): string | null {
  const cleaned = raw.trim().replace(/^[-*+]\s+/, '').replace(EDGE_QUOTES_RE, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 80) return null;
  if (cleaned.includes('[[') || cleaned.includes('](') || cleaned.includes('http://') || cleaned.includes('https://')) return null;
  if (STRUCTURAL_LABELS.has(cleaned.toLowerCase())) return null;
  if (GENERIC_SPEAKER_RE.test(cleaned)) return null;
  if (hasNegativeAttendanceQualifier(cleaned)) return null;
  if (cleaned.split(/\s+/).length > 6) return null;
  return cleaned;
}

function extractPlainItemsFromLine(
  lineText: string,
  lineStart: number,
  source: 'header' | 'section',
  out: PlainTextBodyAttendee[],
): void {
  if (hasMalformedBrackets(lineText)) return;
  const withoutLinks = lineText.replace(LINK_SPAN_RE, ' ');
  for (const piece of splitAttendeeList(withoutLinks)) {
    const cleaned = piece.replace(/^&+\s*|\s*&+$/g, '').trim();
    if (!cleaned || /^\([^()]*\)$/.test(cleaned)) continue;
    if (!isValidPlainAttendeeItem(cleaned)) continue;
    const parsed = parseAttendanceEntry(cleaned);
    if (parsed.negative || parsed.generic) continue;
    out.push({
      raw: cleaned,
      index: lineStart,
      source,
      context: lineText.trim().slice(0, 240),
    });
  }
}

/**
 * Extract plain-text attendee names/emails from Markdown attendee headers,
 * attendee bullet sections, and transcript speaker headings/turns.
 */
/** Determine active transcript heading level from an open-heading stack (`openHeadings` in segment-links.ts). */
export function transcriptSectionLevelFromHeadings(open: ReadonlyArray<string | null | undefined>): number | null {
  let level: number | null = null;
  for (let i = 0; i < open.length; i++) {
    const h = open[i];
    if (!h) continue;
    const lvl = i + 1;
    if (level !== null && lvl <= level) level = null;
    if (TRANSCRIPT_HEADING_RE.test(h)) level = lvl;
  }
  return level;
}

/** Count distinct plain 'Speaker: text' candidates across one text block (carrying transcript heading level across blocks). */
export function collectPlainColonSpeakerKeys(
  content: string,
  isTranscriptLike: boolean,
  target: Set<string>,
  limit = 2,
  initialTranscriptSectionLevel: number | null = null,
): number | null {
  const { masked, visible } = maskFencesAndComments(content);
  let start = 0;
  let transcriptSectionLevel: number | null = initialTranscriptSectionLevel;
  const rawLines = visible.split('\n');
  let inFrontmatter = initialTranscriptSectionLevel === null && rawLines[0]?.trim() === '---';
  for (let i = 0; i < rawLines.length; i++) {
    const text = rawLines[i]!;
    const end = start + text.length;
    const lineStart = start;
    start = end + 1;
    if (inFrontmatter) {
      if (i > 0 && /^(?:---|\.\.\.)\s*$/.test(text)) inFrontmatter = false;
      continue;
    }
    if (!masked.slice(lineStart, end).trim()) continue;
    const headingMatch = /^(#{1,6})[ \t]/.exec(text);
    if (headingMatch && transcriptSectionLevel !== null && headingMatch[1]!.length <= transcriptSectionLevel) transcriptSectionLevel = null;
    const trHeading = TRANSCRIPT_HEADING_RE.exec(text);
    if (trHeading) { transcriptSectionLevel = trHeading[1]!.length; continue; }
    if (target.size >= limit) continue;
    if (transcriptSectionLevel === null && !isTranscriptLike) continue;
    if (/^(?: {4}|\t)/.test(text)) continue;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > MAX_ATTENDEE_LINE_CHARS) continue;
    const plainTurn = PLAIN_COLON_TURN_RE.exec(trimmed);
    if (!plainTurn) continue;
    const speaker = cleanSpeakerCandidate(plainTurn[1]!);
    if (speaker) target.add(speaker.toLowerCase());
  }
  return transcriptSectionLevel;
}

export function extractPlainTextBodyAttendees(
  content: string,
  opts: { isTranscriptLike?: boolean; plainColonMinSpeakers?: number } = {},
): PlainTextBodyAttendee[] {
  const { masked, visible } = maskFencesAndComments(content);
  const lines: Array<{ text: string; start: number; end: number }> = [];
  let start = 0;
  for (const text of visible.split('\n')) {
    lines.push({ text, start, end: start + text.length });
    start += text.length + 1;
  }

  const out: PlainTextBodyAttendee[] = [];
  const seenOutKeys = new Set<string>();
  const pushUnique = (item: PlainTextBodyAttendee) => {
    const key = item.raw.trim().toLowerCase();
    if (!key || seenOutKeys.has(key) || out.length >= MAX_PLAIN_ATTENDEES_PER_PAGE) return;
    seenOutKeys.add(key);
    out.push(item);
  };
  const plainColonCandidates: PlainTextBodyAttendee[] = [];
  const seenPlainColon = new Set<string>();
  let attendeeSection: { level: number; valid: boolean; items: PlainTextBodyAttendee[] } | undefined;
  let transcriptSectionLevel: number | null = null;
  const finishAttendeeSection = () => {
    if (attendeeSection?.valid) for (const item of attendeeSection.items) pushUnique(item);
    attendeeSection = undefined;
  };

  let inFrontmatter = lines[0]?.text.trim() === '---';
  for (let i = 0; i < lines.length && out.length < MAX_PLAIN_ATTENDEES_PER_PAGE; i++) {
    const line = lines[i]!;
    if (inFrontmatter) {
      if (i > 0 && /^(?:---|\.\.\.)\s*$/.test(line.text)) inFrontmatter = false;
      continue;
    }
    if (!masked.slice(line.start, line.end).trim()) {
      if (attendeeSection && line.text.trim()) attendeeSection.valid = false;
      continue;
    }

    const headingMatch = /^(#{1,6})[ \t]/.exec(line.text);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      if (attendeeSection && level <= attendeeSection.level) finishAttendeeSection();
      if (transcriptSectionLevel !== null && level <= transcriptSectionLevel) transcriptSectionLevel = null;
    }

    const secHeading = SECTION_ATTENDEE_HEADING_RE.exec(line.text);
    if (secHeading) {
      finishAttendeeSection();
      attendeeSection = { level: secHeading[1]!.length, valid: true, items: [] };
      continue;
    }

    const trHeading = TRANSCRIPT_HEADING_RE.exec(line.text);
    if (trHeading) {
      finishAttendeeSection();
      transcriptSectionLevel = trHeading[1]!.length;
      continue;
    }

    if (attendeeSection) {
      if (!line.text.trim()) continue;
      const check = isValidSectionLine(line.text);
      if (!check.valid) {
        attendeeSection.valid = false;
      } else {
        const body = line.text.replace(/^[ \t]*[-*+][ \t]+/, '').trim();
        extractPlainItemsFromLine(body, line.start, 'section', attendeeSection.items);
      }
      continue;
    }

    const inline = INLINE_ATTENDEE_LABEL_RE.exec(line.text);
    if (inline) {
      const lineItems: PlainTextBodyAttendee[] = [];
      extractPlainItemsFromLine(inline[1]!, line.start, 'header', lineItems);
      for (const item of lineItems) pushUnique(item);
      continue;
    }

    if (/^(?: {4}|\t)/.test(line.text)) continue;
    const trimmed = line.text.trim();
    if (!trimmed || trimmed.length > MAX_ATTENDEE_LINE_CHARS) continue;

    const tsMatch = BOLD_TS_SPEAKER_RE.exec(trimmed)
      ?? PREFIX_TS_SPEAKER_RE.exec(trimmed)
      ?? PLAIN_TS_SPEAKER_RE.exec(trimmed);
    if (tsMatch) {
      const speaker = cleanSpeakerCandidate(tsMatch[1]!);
      if (speaker) pushUnique({ raw: speaker, index: line.start, source: 'speaker', context: trimmed.slice(0, 240) });
      continue;
    }

    if (transcriptSectionLevel !== null || opts.isTranscriptLike) {
      const boldTurn = BOLD_SPEAKER_TURN_RE.exec(trimmed);
      if (boldTurn) {
        const speaker = cleanSpeakerCandidate(boldTurn[1]!);
        if (speaker) pushUnique({ raw: speaker, index: line.start, source: 'speaker', context: trimmed.slice(0, 240) });
        continue;
      }
      const h3 = H3_SPEAKER_RE.exec(trimmed);
      if (h3) {
        const speaker = cleanSpeakerCandidate(h3[1]!);
        if (speaker) pushUnique({ raw: speaker, index: line.start, source: 'speaker', context: trimmed.slice(0, 240) });
        continue;
      }
      const plainTurn = PLAIN_COLON_TURN_RE.exec(trimmed);
      if (plainTurn) {
        const speaker = cleanSpeakerCandidate(plainTurn[1]!);
        const key = speaker?.toLowerCase();
        if (speaker && key && !seenPlainColon.has(key) && plainColonCandidates.length < MAX_PLAIN_ATTENDEES_PER_PAGE) {
          seenPlainColon.add(key);
          plainColonCandidates.push({ raw: speaker, index: line.start, source: 'speaker', context: trimmed.slice(0, 240) });
        }
      }
    }
  }
  finishAttendeeSection();

  const minPlainSpeakers = opts.plainColonMinSpeakers ?? 2;
  if (plainColonCandidates.length >= minPlainSpeakers) {
    for (const c of plainColonCandidates) pushUnique(c);
  }

  return out;
}

// ─── Exact / Unambiguous Person Attendance Index ────────────────

export interface PersonAttendanceRecord {
  id?: number;
  slug: string;
  title: string;
  email?: unknown;
  emails?: unknown;
  aliases?: unknown;
  extraAliases?: readonly string[];
  aliasSlugs?: readonly string[];
  extraTitles?: readonly string[];
}

export interface RetirablePersonAttendanceRecord extends PersonAttendanceRecord, RetirementMetadata {
  type?: string;
}

/**
 * Fold retired person pages onto their live canonical person target so
 * attendance indices resolve old slugs, titles, aliases and emails to the live
 * canonical person while dropping dead-end, cyclic, or non-person redirects.
 */
export function collapseRetiredAttendancePeople<T extends RetirablePersonAttendanceRecord>(
  people: readonly T[],
  allPagesBySlug?: ReadonlyMap<string, RetirementMetadata & { slug: string; type?: string }>,
): {
  people: PersonAttendanceRecord[];
  retiredToLive: Map<string, string | null>;
  retiredContributorsByLive: Map<string, string[]>;
} {
  const lookup = allPagesBySlug ?? new Map(people.map(p => [p.slug, p]));
  const liveBySlug = new Map<string, {
    id?: number;
    slug: string;
    title: string;
    emails: Set<string>;
    aliases: unknown;
    extraAliases: string[];
    aliasSlugs: string[];
    extraTitles: string[];
  }>();
  const retiredToLive = new Map<string, string | null>();
  const retiredContributorsByLive = new Map<string, string[]>();
  for (const p of people) {
    if (isRetiredPageFrontmatter(p as unknown as Record<string, unknown>)) continue;
    retiredToLive.set(p.slug, p.slug);
    liveBySlug.set(p.slug, {
      id: p.id,
      slug: p.slug,
      title: p.title,
      emails: new Set(extractEmails(p.email, p.emails)),
      aliases: p.aliases,
      extraAliases: [...(p.extraAliases ?? [])],
      aliasSlugs: [...(p.aliasSlugs ?? [])],
      extraTitles: [...(p.extraTitles ?? [])],
    });
  }
  for (const p of people) {
    if (!isRetiredPageFrontmatter(p as unknown as Record<string, unknown>)) continue;
    const { target, hops } = resolveRetiredChainFromMap(lookup, p.slug);
    const live = target && (target.type === undefined || target.type === 'person') ? liveBySlug.get(target.slug) : undefined;
    retiredToLive.set(p.slug, live?.slug ?? null);
    if (!live) continue;
    const contributors = retiredContributorsByLive.get(live.slug) ?? [];
    for (const hop of hops) {
      if (!contributors.includes(hop)) contributors.push(hop);
    }
    retiredContributorsByLive.set(live.slug, contributors);
    live.aliasSlugs.push(p.slug);
    if (p.title) {
      live.extraAliases.push(p.title);
      live.extraTitles.push(p.title);
    }
    for (const alias of normalizeAliasList(p.aliases)) live.extraAliases.push(alias);
    for (const alias of p.extraAliases ?? []) live.extraAliases.push(alias);
    for (const em of extractEmails(p.email, p.emails)) live.emails.add(em);
  }
  return {
    people: [...liveBySlug.values()].map(acc => ({
      id: acc.id,
      slug: acc.slug,
      title: acc.title,
      emails: [...acc.emails],
      aliases: acc.aliases,
      extraAliases: acc.extraAliases,
      aliasSlugs: acc.aliasSlugs,
      extraTitles: acc.extraTitles,
    })),
    retiredToLive,
    retiredContributorsByLive,
  };
}

export type AttendanceResolution =
  | { status: 'matched'; slug: string; id?: number; by: 'slug' | 'email' | 'title_or_alias' }
  | { status: 'ambiguous'; candidates: string[]; reason: 'ambiguous_email' | 'ambiguous_name' | 'single_first_name_collision' }
  | { status: 'unmatched' }
  | { status: 'skipped'; reason: 'negative' | 'generic' | 'cross_source' };

export interface PersonAttendanceIndex {
  size: number;
  resolve(raw: string, dirHint?: string | string[], sourceId?: string): AttendanceResolution;
}

function extractEmails(emailField: unknown, emailsField: unknown): string[] {
  const result = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v !== 'string') return;
    const cleaned = v.trim().replace(MAILTO_PREFIX_RE, '').toLowerCase();
    if (EMAIL_WHOLE_RE.test(cleaned)) result.add(cleaned);
  };
  add(emailField);
  if (Array.isArray(emailField)) for (const v of emailField) add(v);
  add(emailsField);
  if (Array.isArray(emailsField)) for (const v of emailsField) add(v);
  return [...result];
}

function addToMapSet(map: Map<string, Set<string>>, key: string, value: string): void {
  if (!key) return;
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(value);
}

/**
 * Build an in-memory exact/unambiguous identity index over live person
 * pages of one source. Zero fuzzy guessing; refuses ambiguous single first names.
 */
export function buildPersonAttendanceIndex(people: readonly PersonAttendanceRecord[]): PersonAttendanceIndex {
  const bySlug = new Map<string, string>();
  const slugToId = new Map<string, number>();
  const slugHasEmail = new Set<string>();
  const byEmail = new Map<string, Set<string>>();
  const byName = new Map<string, Set<string>>();
  const byFirstName = new Map<string, Set<string>>();

  for (const person of people) {
    bySlug.set(person.slug, person.slug);
    const normSlug = normalizeSlug(person.slug);
    if (normSlug && !bySlug.has(normSlug)) bySlug.set(normSlug, person.slug);
    for (const aliasSlug of person.aliasSlugs ?? []) {
      if (!bySlug.has(aliasSlug)) bySlug.set(aliasSlug, person.slug);
      const normAlias = normalizeSlug(aliasSlug);
      if (normAlias && !bySlug.has(normAlias)) bySlug.set(normAlias, person.slug);
    }
    if (person.id !== undefined) slugToId.set(person.slug, person.id);

    const emails = extractEmails(person.email, person.emails);
    if (emails.length > 0) slugHasEmail.add(person.slug);
    for (const email of emails) {
      addToMapSet(byEmail, email, person.slug);
    }

    for (const title of [person.title, ...(person.extraTitles ?? [])]) {
      const titleKey = attendanceNameKey(title);
      if (titleKey) {
        addToMapSet(byName, titleKey, person.slug);
        const firstToken = titleKey.split(' ')[0]!;
        if (firstToken) addToMapSet(byFirstName, firstToken, person.slug);
      }
    }

    const rawAliases = [
      ...normalizeAliasList(person.aliases),
      ...(person.extraAliases ?? []),
    ];
    for (const alias of rawAliases) {
      const k = attendanceNameKey(alias);
      if (k) addToMapSet(byName, k, person.slug);
    }
  }

  const resolveByEmail = (email: string): AttendanceResolution => {
    const hits = byEmail.get(email.toLowerCase());
    if (!hits || hits.size === 0) return { status: 'unmatched' };
    if (hits.size > 1) return { status: 'ambiguous', candidates: [...hits].sort(), reason: 'ambiguous_email' };
    const slug = [...hits][0]!;
    return { status: 'matched', slug, id: slugToId.get(slug), by: 'email' };
  };

  const resolveExplicitSlug = (slugCandidate: string): AttendanceResolution => {
    const candidates = new Set<string>();
    for (const form of [slugCandidate, normalizeSlug(slugCandidate), slugifyPath(slugCandidate)]) {
      const hit = bySlug.get(form);
      if (hit) candidates.add(hit);
    }
    if (candidates.size === 1) {
      const slug = [...candidates][0]!;
      return { status: 'matched', slug, id: slugToId.get(slug), by: 'slug' };
    }
    if (candidates.size > 1) return { status: 'ambiguous', candidates: [...candidates].sort(), reason: 'ambiguous_name' };
    return { status: 'unmatched' };
  };

  const resolveByName = (name: string, isSingleWord: boolean, dirHint?: string | string[]): AttendanceResolution => {
    const hints = Array.isArray(dirHint) ? dirHint : dirHint ? [dirHint] : ['people'];
    const exact = new Set<string>();
    const folded = attendanceNameKey(name);
    if (folded) {
      for (const slug of byName.get(folded) ?? []) exact.add(slug);
    }
    const forms = new Set<string>();
    const slugSeg = slugifySegment(name);
    if (slugSeg) forms.add(slugSeg);
    const asciiFolded = folded.replace(/[^a-z0-9\s-]/g, '').trim().replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    if (asciiFolded) forms.add(asciiFolded);
    for (const hint of hints) {
      if (!hint) continue;
      for (const form of forms) {
        const hit = bySlug.get(hint + '/' + form);
        if (hit) exact.add(hit);
      }
    }

    if (exact.size > 1) {
      return { status: 'ambiguous', candidates: [...exact].sort(), reason: 'ambiguous_name' };
    }

    if (isSingleWord && folded) {
      const firstHits = byFirstName.get(folded);
      if (exact.size === 1) {
        const matched = [...exact][0]!;
        if (firstHits && [...firstHits].some(s => s !== matched)) {
          return {
            status: 'ambiguous',
            candidates: [...new Set([matched, ...firstHits])].sort(),
            reason: 'single_first_name_collision',
          };
        }
        return { status: 'matched', slug: matched, id: slugToId.get(matched), by: 'title_or_alias' };
      }
      if (firstHits && firstHits.size > 0) {
        return {
          status: 'ambiguous',
          candidates: [...firstHits].sort(),
          reason: 'single_first_name_collision',
        };
      }
      return { status: 'unmatched' };
    }

    if (exact.size === 1) {
      const slug = [...exact][0]!;
      return { status: 'matched', slug, id: slugToId.get(slug), by: 'title_or_alias' };
    }
    return { status: 'unmatched' };
  };

  const resolve = (raw: string, dirHint?: string | string[], sourceId?: string): AttendanceResolution => {
    const parsed = parseAttendanceEntry(raw);
    if (parsed.negative) return { status: 'skipped', reason: 'negative' };
    if (parsed.generic) return { status: 'skipped', reason: 'generic' };
    if (parsed.sourcePrefix && sourceId && parsed.sourcePrefix !== sourceId) {
      return { status: 'skipped', reason: 'cross_source' };
    }
    if (parsed.explicitSlug) return resolveExplicitSlug(parsed.explicitSlug);
    if (parsed.email) {
      const byEm = resolveByEmail(parsed.email);
      if (byEm.status === 'matched' || byEm.status === 'ambiguous') return byEm;
      if (!parsed.name) return { status: 'unmatched' };
      const byNm = resolveByName(parsed.name, parsed.isSingleWord, dirHint);
      if (byNm.status === 'matched' && slugHasEmail.has(byNm.slug)) return { status: 'unmatched' };
      return byNm;
    }
    if (parsed.name) return resolveByName(parsed.name, parsed.isSingleWord, dirHint);
    return { status: 'unmatched' };
  };

  return {
    size: people.length,
    resolve,
  };
}

/** Escape SQL LIKE wildcards (\, %, _) for ESCAPE '\'. */
export function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, ch => '\\' + ch);
}
