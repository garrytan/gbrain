/**
 * google-render — pure render functions for the google source kind.
 *
 * No I/O, no engine: raw normalized data in, { relPath, markdown } out.
 * Deterministic by construction — Gmail deep links are code-generated via
 * the typed emailCitation scaffold, never composed by an LLM.
 *
 * The noise/signature rules were SPECIFIED as prose in
 * recipes/email-to-brain.md for agent-authored collectors; this is their
 * first real implementation. Keep the two in sync.
 */

import { createHash } from 'node:crypto';
import { shownHtml, styleRules } from './shown-html.ts';
import { renderAttachmentInspection, threadAttachmentReceipts } from './attachment-receipts.ts';

import { emailCitation } from '../output/scaffold.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { truncateUtf8 } from '../text-safe.ts';
import { speakerOwnerFromTurns, type SpeakerOwnerStamp } from '../identity/speaker-owner.ts';
import { BUILTIN_PATTERNS, cleanSpeaker, EMAIL_THREAD_SPEAKER_CLEAN } from '../conversation-parser/builtins.ts';
import { DEFAULT_CONTACTS_DIR, isExcludedGmailMessage, isUnsentGmailDraft, type CalendarEventData, type ContactData, type GmailMessageMeta, type GmailThreadData } from './types.ts';

// ── Noise + signature rules (recipes/email-to-brain.md, now code) ───────────

const NOISE_SENDER_SUBSTRINGS = [
  'noreply',
  'no-reply',
  'notifications@',
  'notification@',
  'calendar-notification',
  'mailer-daemon',
  'postmaster',
  'donotreply',
  'do-not-reply',
];

/**
 * #7856: separator and localized no-reply spellings, matched against the
 * local part only (from its start or after a separator), so a person whose
 * name or domain merely contains a fragment stays a person.
 */
const NOISE_LOCAL_PART = /(?:^|[-._+])(?:no[._]reply|do[-._]not[-._]reply|no[-._]?responder|ne[-._]?pas[-._]?repondre|keine[-._]?antwort)|notifica(?:ciones|coes)$/;

/**
 * Fixed Google system addresses that carry no human obligation (#5103: the
 * Meet notes digest). Matched by EQUALITY, never as a substring, so a
 * lookalike address on another domain is still treated as a person.
 */
const GOOGLE_SYSTEM_SENDERS: ReadonlySet<string> = new Set(['gemini-notes@google.com']);

export function isNoiseSender(fromAddress: string): boolean {
  const f = fromAddress.toLowerCase();
  return GOOGLE_SYSTEM_SENDERS.has(f) || NOISE_SENDER_SUBSTRINGS.some((p) => f.includes(p))
    || NOISE_LOCAL_PART.test(f.replace(/@[^@]*$/, ''));
}

const BULK_PRECEDENCE = new Set(['bulk', 'list', 'junk']);

/**
 * #5012: mail that positively declares itself automated: `Precedence:
 * bulk|list|junk`, a `List-Id` header, or a no-reply `From` or `Reply-To`.
 * Category labels and sender guesses are deliberately not signals, so a cold
 * introduction from a real person still owes a reply.
 */
export function isPositivelyAutomated(m: GmailMessageMeta): boolean {
  return BULK_PRECEDENCE.has(m.precedence ?? '') || m.listId === true || isNoiseSender(m.fromAddress)
    || (m.replyTo ?? []).some((a) => isNoiseSender(a));
}

/**
 * Google Calendar system mail — the invitation/response/cancellation notices
 * Calendar sends ON BEHALF OF a human organiser or attendee.
 *
 * Why this needs its own predicate: the mail arrives FROM the colleague's real
 * address, so neither isNoiseSender nor `loops mute sender` can exclude it —
 * muting the address would also silence that person's genuine email. In a
 * measured audit these notices were a large fraction of all open loops, every
 * one of them a "reply owed" that no human ever expected an answer to.
 *
 * PRIMARY signal is structural: a `calendarMethod` that is one of the
 * iCalendar METHOD values (RFC 5546 — REQUEST/REPLY/CANCEL/…), which Calendar
 * stamps on all of these and which ordinary human mail never has. Only the
 * allowlisted values count: an EMPTY method ('' — an .ics-ish part was seen
 * but no iCalendar METHOD was found, e.g. a human attaching an invite file)
 * and an unrecognised value are both deliberately NOT trusted as a stamp —
 * classifying them as system silenced genuine human questions, which could
 * then neither open nor close loops.
 *
 * The subject prefix is a deliberate FALLBACK, reached when no usable MIME
 * method was captured for the message. It is anchored to the start of the
 * subject and refuses anything carrying a Re:/Fwd: prefix, so a human forward
 * that happens to begin "Invitation: ..." still opens a loop. The prefixes
 * are Calendar's OWN localised headers only — a generic word like
 * "Notification:" is a human/vendor subject and must never match.
 */
const CALENDAR_METHODS = new Set([
  'REQUEST', 'REPLY', 'CANCEL', 'PUBLISH', 'COUNTER', 'DECLINECOUNTER', 'REFRESH', 'ADD',
]);

const CALENDAR_SUBJECT_PREFIXES = [
  // en
  'invitation:', 'updated invitation:', 'invitation with note:',
  'updated invitation with note:', 'accepted:', 'declined:', 'tentative:',
  'canceled event:', 'cancelled event:',
  // ru
  'приглашение:', 'обновлённое приглашение:', 'обновленное приглашение:',
  'принято:', 'отклонено:', 'под вопросом:', 'отменено:', 'отмена мероприятия:',
  // es / fr / de — the locales Calendar localises these headers into
  'invitación:', 'invitación actualizada:', 'aceptada:', 'rechazada:',
  'invitation mise à jour:', 'acceptée:', 'refusée:',
  'einladung:', 'aktualisierte einladung:', 'zugesagt:', 'abgesagt:',
];

const REPLY_OR_FORWARD_PREFIX = /^\s*((re|fwd?|aw|sv|vs)\s*:\s*)+/i;

export function isCalendarSystemMail(
  msg: { calendarMethod?: string | null; subject?: string },
): boolean {
  // Allowlisted iCalendar METHOD only; '' and unknown values fall through.
  if (msg.calendarMethod && CALENDAR_METHODS.has(msg.calendarMethod.trim().toUpperCase())) return true;
  const subject = (msg.subject ?? '').trim();
  // A human reply/forward is never Calendar system mail, whatever it is titled.
  if (REPLY_OR_FORWARD_PREFIX.test(subject)) return false;
  const lowered = subject.toLowerCase();
  return CALENDAR_SUBJECT_PREFIXES.some((p) => lowered.startsWith(p));
}

const SIGNATURE_PATTERNS = [
  /docusign/i,
  /dropbox sign/i,
  /hellosign/i,
  /pandadoc/i,
  /please sign/i,
  /signature needed/i,
  /ready for your signature/i,
  /everyone has signed/i,
  /you just signed/i,
];

/** Signature requests stay rendered (they're often real loops) but tagged. */
export function isSignatureRequest(subject: string, from: string): boolean {
  return SIGNATURE_PATTERNS.some((p) => p.test(subject) || p.test(from));
}

// ── HTML → text (hand-rolled; no dependency) ─────────────────────────────────

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&mdash;': '—',
  '&ndash;': '–',
  '&hellip;': '…',
};

/** `t` with `edit` applied up to the last `close`, past which no match can end: an unclosed opener never rescans the rest. */
function upToLast(t: string, close: RegExp, edit: (head: string) => string): string {
  let end = 0;
  for (const m of t.matchAll(close)) end = m.index + m[0].length;
  return end === 0 ? t : edit(t.slice(0, end)) + t.slice(end);
}

function withoutHiddenParts(html: string): string {
  let t = html;
  for (const tag of ['style', 'script', 'head']) {
    t = upToLast(t, new RegExp(`</${tag}>`, 'gi'), (head) => head.replace(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}>`, 'gi'), ''));
  }
  t = upToLast(t, /-->/g, (head) => head.replace(/<!--[\s\S]*?-->/g, ''));
  return shownHtml(t, styleRules(html));
}

function tagsToText(html: string): string {
  let t = html;
  t = t.replace(/<br\s*\/?>/gi, '\n');
  t = t.replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n');
  t = upToLast(t, />/g, (head) => head.replace(/<li[^>]*>/gi, '- '));
  t = upToLast(t, />/g, (head) => head.replace(/<[^>]+>/g, ''));
  for (const [k, v] of Object.entries(ENTITIES)) t = t.replaceAll(k, v);
  return t.replace(/&#(\d+|x[\da-f]+);/gi, (_m, d: string) => {
    const n = Number(`0${d}`);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? withoutQuoteMarks(String.fromCodePoint(n)) : '';
  });
}

/** Runs of blank lines → one; leading and trailing spaces gone. */
function collapseWhitespace(text: string): string {
  const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t';
  const lines = text.split('\n').map((l) => {
    let from = 0;
    let to = l.length;
    while (to > from && isBlank(l[to - 1])) to--;
    while (from < to && isBlank(l[from])) from++;
    return l.slice(from, to);
  });
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function htmlToText(html: string): string {
  return collapseWhitespace(tagsToText(withoutHiddenParts(html)));
}

function isForwardSeparator(trimmedLine: string): boolean {
  return /^-{2,}\s*Forwarded message\s*-{2,}$/i.test(trimmedLine) || /^Begin forwarded message:$/i.test(trimmedLine);
}

/**
 * The sender's own words in a stored message body: the text above the first
 * forward separator. `trimQuotedReply` keeps what follows it (#8719), and
 * that part was written by someone else.
 */
export function textAboveForward(text: string): string {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => isForwardSeparator(l.trim()));
  return at < 0 ? text : lines.slice(0, at).join('\n');
}

/**
 * Quoted lines start with this mark while a body is read, and a quoted picture
 * leaves one of its own. All are noncharacters, dropped from what a sender wrote before any line is marked, as
 * is NUL, which page storage strips.
 */
const QUOTED = '\uFDD0';
const QUOTE_END = '\uFDD1';
const PICTURE = '\uFDD2';
const withoutQuoteMarks = (text: string): string => text.replace(/[\0\uFDD0-\uFDD2]/g, '');
const isQuoted = (line: string): boolean => line.startsWith(QUOTED);

const REPLY_HEADER = /^On .{4,80} wrote:$/;
/** A mail client's reply header has at least two of a date, a time, an address and a client's date format; "On page 3 the auditor wrote:" has none. */
const HEADER_PARTS = [
  /\b(?:19|20)\d{2}\b|\d[/.-]\d{1,2}[/.-]\d|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}\b/,
  /\d:\d{2}/, /\S@\S/,
  // "On Mon, Dec 21, 2026, Alice wrote:", as a client writes a date with no time.
  /^On (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?:[A-Z][a-z]{2} \d{1,2}|\d{1,2} [A-Z][a-z]{2}),? \d{4}\b(?!.* I wrote:$)/,
];
const namesSender = (line: string): boolean => HEADER_PARTS.filter((part) => part.test(line)).length >= 2;
const ORIGINAL_MESSAGE = /^-{2,}\s*Original Message\s*-{2,}$/i;
/** RFC 3676: the line a mail client puts above a signature. HTML loses its trailing space. */
const SIGNATURE_LINE = /^-- ?$/;
/** The quote blocks Gmail, Apple Mail, Thunderbird and Proton write. An indented paragraph is a blockquote too, and is the sender's. */
const QUOTE_BLOCK_ATTRS = /gmail_quote|\btype\s*=\s*["']?cite|\bcite\s*=/i;
/** The bar other clients draw beside a quote, however its CSS is spaced. */
const quoteBar = (attrs: string): string | undefined =>
  /border(?:-left)?\s*:(?!\s*(?:none|0))([^;"'>]+)/i.exec(attrs)?.[1]!.replace(/\s+/g, '').toLowerCase();
/** A reply header with nothing readable after it. */
const ENDS_WITH_HEADER = /(?:^|\s)On .{4,200} wrote:(?:&#?\w+;|[^\p{L}\p{N}])*$/u;

/** ">50%" or ">$5m": a figure of the sender's own, or a quote whose client puts no space after '>'. ">1. Is it signed?" is a numbered quote. */
const FIGURE = /^\s*>(?!\d{1,3}[.)]\s+\S)(?:\.?\d|[$€£=])/;

/** A quoted line of a client that puts no space after '>'. */
const COMPACT_QUOTE = /^\uFDD0?\s*>(?=[^\s>\d])/;

/** Marks '>' lines. A figure stays the sender's, unless ">text" stands above it in its run of '>' lines. */
function markPlainQuotes(text: string): string {
  let compact = false;
  return text.split('\n').map((line) => {
    if (!line.trimStart().startsWith('>')) { compact = false; return line; }
    if (FIGURE.test(line)) return compact ? QUOTED + line : line;
    compact ||= COMPACT_QUOTE.test(line);
    return QUOTED + line;
  }).join('\n');
}

/**
 * Puts the marks around each outermost quote block: one a mail client labels,
 * or one with a bar right under a reply header, and any with the bar of one of those.
 * The pieces of a message share their blocks, and the header above one, since
 * an attachment splits them. A block that never closes stays unmarked, so it
 * cannot claim the text after it.
 */
function markQuoteBlocks(texts: string[], isHtml: (piece: number) => boolean): string[] {
  const pieces = texts.map((text, piece) => isHtml(piece) ? text : '');
  const tags = pieces.flatMap((html, piece) => [...html.slice(0, html.lastIndexOf('>') + 1).matchAll(/<(\/?)blockquote([^>]*)>/gi)].map((tag) => ({ piece, tag })));
  const open: number[] = [];
  const closedBy = new Map<number, number>();
  tags.forEach(({ tag }, i) => {
    if (!tag[1]) { open.push(i); return; }
    const opener = open.pop();
    if (opener !== undefined) closedBy.set(opener, i);
  });
  // The end of the text above a block, read forward once.
  let above = '';
  let readTo = { piece: 0, at: 0 };
  const underHeader = (piece: number, at: number): boolean => {
    for (let i = readTo.piece; i <= piece; i++) {
      const part = texts[i]!.slice(i === readTo.piece ? readTo.at : 0, i === piece ? at : undefined);
      above = `${above} ${isHtml(i) ? tagsToText(part) : part}`.replace(/\s+/g, ' ').slice(-400);
    }
    readTo = { piece, at };
    return ENDS_WITH_HEADER.test(above);
  };
  const out = pieces.map(() => '');
  const from = pieces.map(() => 0);
  let until = -1;
  const bars = new Set<string>();
  tags.forEach(({ piece, tag }, i) => {
    const html = pieces[piece]!;
    const isEnd = i === until;
    if (!isEnd) {
      if (i < until || !closedBy.has(i)) return;
      const bar = quoteBar(tag[2]!);
      const isQuote = QUOTE_BLOCK_ATTRS.test(tag[2]!) || (bar !== undefined && (bars.has(bar) || underHeader(piece, tag.index)));
      if (!isQuote) return;
      if (bar !== undefined) bars.add(bar);
    }
    const at = isEnd ? tag.index + tag[0].length : tag.index;
    out[piece] += html.slice(from[piece], at) + (isEnd ? QUOTE_END : QUOTED);
    from[piece] = at;
    if (!isEnd) until = closedBy.get(i)!;
  });
  return pieces.map((html, piece) => out[piece] + html.slice(from[piece]));
}

/** Splits a line where a quote block opens after text. */
function quoteBlocksOnOwnLine(line: string): string[] {
  const out: string[] = [];
  for (const part of line.split(/(?=\uFDD0)/)) {
    if (out.length > 0 && !/[^\s\uFDD0\uFDD1]/.test(out.at(-1)!)) out.push(out.pop()! + part);
    else out.push(part);
  }
  return out;
}

/** One HTML piece as text whose quoted lines are marked: those that start inside a quote block, and one that opens a block with no text. */
function htmlPieceToLines(html: string, block: { open: boolean }): string {
  const read = (marks: string) => { for (const c of marks) block.open = c === QUOTED ? true : c === QUOTE_END ? false : block.open; };
  const lines = tagsToText(html.replace(/<img\b/gi, `${PICTURE}<img`)).split('\n').flatMap(quoteBlocksOnOwnLine).map((line) => {
    const at = line.search(/[^\s\uFDD0\uFDD1]/);
    read(at < 0 ? line : line.slice(0, at));
    const mark = (at >= 0 ? block.open : line.includes(QUOTED)) ? QUOTED : '';
    if (at >= 0) read(line.slice(at));
    return mark + (mark && line.includes(PICTURE) ? PICTURE : '') + withoutQuoteMarks(line).replace(/^[ \t]+/, '');
  });
  return markPlainQuotes(collapseWhitespace(lines.join('\n')));
}

/** One text part of a message, in reading order. */
export interface BodyPiece { text: string; isHtml: boolean }

/**
 * What the sender wrote in a message: its pieces as text, without the quote a
 * reply carries. The sender's own lines below or between the quoted ones are
 * kept (#13075).
 * A run of blanks is held to 100: the transcript patterns a page is checked
 * against take quadratic time on a longer one.
 */
export function messageBody(pieces: BodyPiece[]): string {
  const clean = pieces.map(({ text, isHtml }) => {
    const plain = withoutQuoteMarks(text).replace(/\r\n?/g, '\n');
    return isHtml ? withoutHiddenParts(plain) : plain;
  });
  const html = markQuoteBlocks(clean, (piece) => pieces[piece]!.isHtml);
  const block = { open: false };
  const body = withoutReplyQuote(clean.map((text, i) => pieces[i]!.isHtml ? htmlPieceToLines(html[i]!, block) : markPlainQuotes(text)).join('\n'));
  return body.replace(/[^\S\n]{100,}/g, (blanks) => blanks.slice(0, 100));
}

export function trimQuotedReply(text: string): string {
  return messageBody([{ text, isHtml: false }]);
}

/**
 * Trim quoted-reply tails: trailing '>'-quoted runs and the "On ... wrote:"
 * marker line with the quote under it. Conservative: inline quotes mid-message
 * survive, and an "On ... wrote:" line cuts only when it reads as a mail
 * client's or nothing but a quote follows. A forward separator (Gmail, Apple
 * Mail) before any reply marker keeps the whole body (#8719): forwarded
 * content is new to the brain, while a reply's quoted tail repeats a message
 * of the thread.
 */
function withoutReplyQuote(text: string): string {
  const lines = text.split('\n');
  // The first quoted line and the first line of the sender's own below each line.
  const nextQuoted = new Array<number>(lines.length).fill(Infinity);
  const nextOwn = new Array<number>(lines.length).fill(Infinity);
  for (let i = lines.length - 2; i >= 0; i--) {
    const below = lines[i + 1]!;
    nextQuoted[i] = isQuoted(below) ? i + 1 : nextQuoted[i + 1]!;
    nextOwn[i] = below.trim() && !isQuoted(below) ? i + 1 : nextOwn[i + 1]!;
  }
  // Find the "On <date>, <name> wrote:" or Original Message marker.
  let cut = lines.length;
  let hasMarkedQuote = false;
  for (let i = 0; i < lines.length; i++) {
    const l = withoutQuoteMarks(lines[i]!).trim();
    if (isForwardSeparator(l)) return unmarked(lines);
    if (ORIGINAL_MESSAGE.test(l)) { cut = i; break; }
    if (!REPLY_HEADER.test(l)) continue;
    const onlyQuoteFollows = nextQuoted[i]! < nextOwn[i]! && (nextOwn[i] === Infinity || SIGNATURE_LINE.test(lines[nextOwn[i]!]!));
    if (!onlyQuoteFollows && !namesSender(l)) continue;
    cut = i;
    hasMarkedQuote = nextQuoted[i] !== Infinity || isQuoted(lines[i]!);
    // A figure right under the header is the quote when ">text" follows it, or when the message has no other quote.
    const figure = nextOwn[i]!;
    if (figure < nextQuoted[i]! && FIGURE.test(lines[figure]!) && (!hasMarkedQuote || COMPACT_QUOTE.test(lines[figure + 1] ?? ''))) {
      lines[figure] = QUOTED + lines[figure];
      hasMarkedQuote = true;
    }
    break;
  }
  const above = lines.slice(0, cut);
  // Drop a trailing run of quoted lines (and blanks between them).
  while (above.length > 0) {
    const l = above[above.length - 1]!;
    if (l.trim() === '' || (isQuoted(l) && withoutQuoteMarks(l).trimStart().startsWith('>'))) above.pop();
    else break;
  }
  const own = hasMarkedQuote ? ownLinesBelowHeader(lines.slice(cut + 1), above.length > 0) : [];
  return unmarked(own.length === 0 ? above : above.length === 0 ? own : [...above, '', ...own]);
}

/** The lines without their marks. A mark alone on a line stood for a block with no text: no second blank line. */
function unmarked(lines: string[]): string {
  return lines.filter((l, i) => !isQuoted(l) || withoutQuoteMarks(l) !== '' || (lines[i - 1]?.trim() !== '' && lines[i + 1]?.trim() !== '')).map(withoutQuoteMarks).join('\n').trim();
}

/**
 * The unquoted lines under a reply header, blank runs folded: none when they are
 * the signature Gmail puts below a quote, or a message whose client did not mark
 * it as quoted. Text between the header and the first quoted line is such a
 * message when an older header or separator follows it, or when nothing is
 * quoted at all. With no text above the header it stays if an answer follows the
 * last quoted line: then it may be the sender's too.
 */
function ownLinesBelowHeader(tail: string[], repliedAbove: boolean): string[] {
  const isOwn = (l: string): boolean => l.trim() !== '' && !isQuoted(l);
  const last = tail.findLastIndex(isQuoted);
  const answer = tail.slice(last + 1).find(isOwn);
  const answered = answer !== undefined && !SIGNATURE_LINE.test(answer);
  const own: string[] = [];
  for (const [i, line] of tail.entries()) {
    if (isQuoted(line)) continue;
    if (ORIGINAL_MESSAGE.test(line.trim()) && !(i < last && answered)) break;
    if (line.trim() === '' && (own.at(-1) ?? '').trim() === '') continue;
    own.push(line);
  }
  if (own.length === 0 || (repliedAbove && SIGNATURE_LINE.test(own[0]!))) return [];
  const first = tail.findIndex((l) => isQuoted(l) && /[^\s>\uFDD0]/.test(l));
  const direct = (first < 0 ? tail : tail.slice(0, first)).filter(isOwn);
  const olderHeader = (line: string | undefined): boolean => {
    const l = withoutQuoteMarks(line ?? '').replace(/^[\s>]+/, '').trim();
    if (ORIGINAL_MESSAGE.test(l) || isForwardSeparator(l) || /^From: .*\S@\S/.test(l)) return true;
    return namesSender(l) && (REPLY_HEADER.test(l) || (l.endsWith(':') && /\S@\S/.test(l)));
  };
  // An empty mark right under the header quotes nothing, so the text below it is the sender's.
  const nothingQuoted = first < 0 && tail.slice(0, Math.max(0, tail.findIndex(isQuoted))).some(isOwn);
  const isUnmarkedQuote = nothingQuoted || direct.some(olderHeader) || (repliedAbove && direct.length > 0 && olderHeader(tail[first]));
  return isUnmarkedQuote && (repliedAbove || !answered) ? [] : own;
}

// ── Message length ───────────────────────────────────────────────────────────

/**
 * What all message bodies of one thread page share, in UTF-8 bytes. A page
 * over 1 MiB is stored in segments, which an unmanaged Google source cannot
 * rewrite, so later replies on that thread would be refused.
 */
export const THREAD_BODY_BYTES = 500_000;
/** A message keeps at least this much whatever its thread holds. */
export const MESSAGE_MIN_CHARS = 8_000;

/** Cuts the longest messages of a thread to one common length that fits THREAD_BODY_BYTES, never below MESSAGE_MIN_CHARS, and marks each one it cuts. */
export function fitThreadBodies(messages: GmailMessageMeta[]): void {
  const fits = (cap: number): boolean => {
    let bytes = 0;
    for (const m of messages) bytes += Buffer.byteLength(m.bodyText.length > cap ? m.bodyText.slice(0, cap) : m.bodyText);
    return bytes <= THREAD_BODY_BYTES;
  };
  if (fits(Infinity)) return;
  let cap = MESSAGE_MIN_CHARS;
  for (let over = THREAD_BODY_BYTES + 1; over - cap > 1;) {
    const mid = (cap + over) >> 1;
    if (fits(mid)) cap = mid; else over = mid;
  }
  for (const m of messages) {
    if (m.bodyText.length <= cap) continue;
    m.bodyText = truncateUtf8(m.bodyText, cap) + '\n[truncated]';
    m.bodyTruncated = true;
  }
}

// ── Thread page ──────────────────────────────────────────────────────────────

export function sha8(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8);
}

export function subjectSlug(subject: string): string {
  const s = subject
    .replace(/^((re|fwd?|aw):\s*)+/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return s || 'no-subject';
}

function yamlStr(v: string): string {
  return JSON.stringify(v);
}

function yamlList(v: string[]): string {
  if (v.length === 0) return '[]';
  return `\n${v.map((s) => `  - ${yamlStr(s)}`).join('\n')}`;
}

/**
 * Stable path per thread: keyed on the FIRST message's date + de-prefixed
 * subject + sha8(threadId), so re-renders upsert the same page forever.
 */
export function threadRelPath(thread: GmailThreadData): string {
  const anchor = thread.pathAnchor ?? thread.messages[0];
  const d = new Date(anchor?.internalDateMs ?? 0);
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `emails/${yyyy}/${mm}/${yyyy}-${mm}-${day}-${subjectSlug(anchor?.subject ?? '')}-${sha8(thread.threadId)}.md`;
}

export interface RenderedPage {
  relPath: string;
  markdown: string;
}

function threadSender(m: GmailMessageMeta): string {
  const from = (m.from || m.fromAddress).replace(/[\r\n]+/g, ' ');
  return m.labelIds.includes('SENT') ? from : from.replace(/^[\s→]+/u, '');
}

/**
 * Render one Gmail thread as a page. Returns null for pure noise (every
 * message from a noise sender) — those threads never materialize.
 */
/**
 * GST-3216: the account's own messages are the ones Gmail filed as SENT. A From line is set by the sender, so a
 * message that only shows one of the account's addresses is not one.
 */
export function renderThreadPage(thread: GmailThreadData, owner?: SpeakerOwnerStamp): RenderedPage | null {
  const visible = thread.messages.filter((m) => !isExcludedGmailMessage(m.labelIds));
  if (visible.length === 0) return null;
  const nonNoise = visible.filter((m) => !isNoiseSender(m.fromAddress));
  if (nonNoise.length === 0) return null;
  let pathAnchor = thread.pathAnchor;
  if (!pathAnchor && visible.length < thread.messages.length) {
    let earliest: GmailMessageMeta | undefined;
    for (const m of thread.messages) {
      if (isUnsentGmailDraft(m.labelIds)) continue;
      if (!earliest || m.internalDateMs < earliest.internalDateMs) earliest = m;
    }
    if (earliest) pathAnchor = { internalDateMs: earliest.internalDateMs, subject: earliest.subject };
  }
  const visibleThread: GmailThreadData = visible.length === thread.messages.length
    ? thread
    : { ...thread, messages: visible, ...(pathAnchor ? { pathAnchor } : {}) };

  const first = visible[0];
  const last = visible[visible.length - 1];
  const subject = first.subject || '(no subject)';
  const signature = visible.some((m) => isSignatureRequest(m.subject, m.from));
  const participants = new Set<string>();
  // Message AUTHORS only — `loops mute sender` gates on these, never on
  // recipients, so muting one person cannot silence a whole group thread.
  const senders = new Set<string>();
  for (const m of visible) {
    participants.add(m.fromAddress);
    if (m.fromAddress) senders.add(m.fromAddress);
    for (const a of [...m.to, ...m.cc]) participants.add(a);
  }

  const fm: string[] = [
    '---',
    `type: email`,
    `title: ${yamlStr(subject)}`,
    `thread_id: ${yamlStr(visibleThread.threadId)}`,
    `message_id: ${yamlStr(last.id)}`,
    `message_ids: ${yamlList(visible.map((m) => m.id))}`,
    `account: ${yamlStr(visibleThread.account)}`,
    `from: ${yamlStr(last.from)}`,
    `to: ${yamlList(last.to)}`,
    `cc: ${yamlList(last.cc)}`,
    `date: ${yamlStr(last.dateIso)}`,
    `first_message_date: ${yamlStr(first.dateIso)}`,
    `message_count: ${visible.length}`,
    `gmail_attachment_receipts: ${JSON.stringify(threadAttachmentReceipts(visibleThread))}`,
    `participants: ${yamlList([...participants].sort())}`,
    `senders: ${yamlList([...senders].sort())}`,
    `labels: ${yamlList([...new Set(visible.flatMap((m) => m.labelIds))].sort())}`,
    ...(visible.some((m) => m.bodyTruncated || m.omitted) ? ['thread_incomplete: true'] : []),
    ...(signature ? [`noise: signature-request`] : []),
  ];
  if (owner) {
    const turns = visible.map((m) => ({ label: cleanSpeaker(threadSender(m), EMAIL_THREAD_SPEAKER_CLEAN), owner: m.labelIds.includes('SENT') }));
    const marker = speakerOwnerFromTurns(turns, 'gmail_sent', owner.member);
    if (marker) fm.push(`speaker_owner: ${JSON.stringify(marker)}`);
  }
  fm.push('---');

  const body: string[] = ['', neutralizeOutsideText(`# ${subject}`), ''];
  for (const m of visible) {
    const cite = /^[A-Za-z0-9]{10,60}$/.test(m.id) ? emailCitation({
      account: visibleThread.account,
      messageId: m.id,
      subject: m.subject || subject,
      dateISO: m.dateIso.slice(0, 10),
    }) : 'Gmail message link unavailable.';
    const sent = m.labelIds.includes('SENT');
    body.push(
      neutralizeOutsideText(`## ${sent ? '→ ' : ''}${threadSender(m)} · ${m.dateIso.slice(0, 16).replace('T', ' ')}`),
      '',
      cite,
      '',
    );
    if (m.to.length > 0) body.push(neutralizeOutsideText(`To: ${m.to.join(', ')}${m.cc.length > 0 ? ` · Cc: ${m.cc.join(', ')}` : ''}`), '');
    const text = neutralizeOutsideText(m.bodyText || '_empty message_').split('\n')
      .map((line) => (BUILTIN_PATTERNS.some((p) => p.regex.test(line)) ? `\\${line}` : line)).join('\n');
    body.push(text, '', renderAttachmentInspection(m.attachmentInspection), '');
  }

  return { relPath: threadRelPath(visibleThread), markdown: fm.join('\n') + body.join('\n') + '\n' };
}

/** The heading `renderThreadPage` gives each message. It must match no line that `renderThreadPage` leaves unescaped in what a sender wrote. */
const MESSAGE_HEADING = /(?<![^\n])(?=## (?:→ )?\S.* · \d{4}-\d{2}-\d{2} \d{2}:\d{2}(?:\n|$))/;
const MESSAGE_FRAME = /^## .*\n\n(?:(?:\[Source: |Gmail message link unavailable).*\n\n)?(?:To: .*\n\n)?/;

/**
 * The page with each message's text clipped to MESSAGE_MIN_CHARS, for a
 * reader that takes a limited window: one long message never pushes its own
 * opening, or the messages around it, out of that window (#13269).
 */
export function clipLongMessages(body: string): string {
  return body.split(MESSAGE_HEADING).map((section) => {
    const from = MESSAGE_FRAME.exec(section)?.[0].length ?? section.length;
    const footer = section.lastIndexOf('\n\nAttachments: ');
    const to = footer > from ? footer : section.length;
    if (to - from <= MESSAGE_MIN_CHARS) return section;
    return `${section.slice(0, from)}${truncateUtf8(section.slice(from, to), MESSAGE_MIN_CHARS)}\n[truncated]${section.slice(to)}`;
  }).join('');
}

/**
 * The rendered page with `visibility: private` in its frontmatter (any other
 * `visibility` line replaced). A re-render of a page that is private today
 * keeps it private: tighten-only, whoever set the label.
 */
export function withPrivateVisibility(markdown: string): string {
  const match = /^---\n([\s\S]*?)\n---(\n|$)/.exec(markdown);
  if (!match) return `---\nvisibility: private\n---\n${markdown}`;
  const lines = match[1]!.split('\n').filter((line) => !/^visibility\s*:/.test(line));
  return `---\n${[...lines, 'visibility: private'].join('\n')}\n---${markdown.slice(match[0].length - match[2]!.length)}`;
}

// ── Calendar event page ──────────────────────────────────────────────────────

export function calendarRelPath(ev: CalendarEventData): string {
  const d = new Date(ev.startIso || 0);
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `calendar/${yyyy}/${mm}/${yyyy}-${mm}-${day}-${subjectSlug(ev.summary)}-${sha8(ev.id)}.md`;
}

/** Cancelled instances return null (and the caller reconciles deletions). */
export function renderCalendarEventPage(ev: CalendarEventData, opts?: { includeEventDate?: boolean }): RenderedPage | null {
  if (ev.status === 'cancelled') return null;
  const attendees = ev.attendees.filter((a) => a.email.length > 0);
  const fm: string[] = [
    '---',
    `type: meeting`,
    `title: ${yamlStr(ev.summary)}`,
    `event_id: ${yamlStr(ev.id)}`,
    `account: ${yamlStr(ev.account)}`,
    `start: ${yamlStr(ev.startIso)}`,
    `end: ${yamlStr(ev.endIso)}`,
    ...(opts?.includeEventDate !== false && /^\d{4}-\d{2}-\d{2}/.test(ev.startIso) ? [`event_date: ${yamlStr(ev.startIso.slice(0, 10))}`] : []),
    `all_day: ${ev.allDay}`,
    `organizer: ${yamlStr(ev.organizer ?? '')}`,
    `attendees: ${yamlList(attendees.map((a) => a.email))}`,
    ...(ev.location ? [`location: ${yamlStr(ev.location)}`] : []),
    ...(ev.htmlLink ? [`url: ${yamlStr(ev.htmlLink)}`] : []),
    ...(ev.private ? ['visibility: private'] : []),
    '---',
  ];
  const body: string[] = [
    '',
    `# ${ev.summary}`,
    '',
    `${ev.startIso.slice(0, 16).replace('T', ' ')} → ${ev.endIso.slice(11, 16) || ev.endIso.slice(0, 10)}${ev.location ? ` · ${ev.location}` : ''}`,
    '',
  ];
  if (attendees.length > 0) {
    body.push('## Attendees', '');
    for (const a of attendees) {
      body.push(`- ${a.displayName ? `${a.displayName} <${a.email}>` : a.email}${a.responseStatus ? ` · ${a.responseStatus}` : ''}`);
    }
    body.push('');
  }
  if (ev.description) body.push('## Description', '', htmlToText(ev.description), '');
  if (ev.hangoutLink) body.push(`Meet: ${ev.hangoutLink}`, '');
  return { relPath: calendarRelPath(ev), markdown: fm.join('\n') + neutralizeOutsideText(body.join('\n')) + '\n' };
}

// ── Person page (contacts) ───────────────────────────────────────────────────

/**
 * #6324: the page a contact with neither a name nor an email lives at, keyed
 * on its id (never on phone digits). The tombstone path lists it as a delete
 * candidate because the tombstone itself carries no phones.
 */
export function contactIdSlug(resourceName: string, dir: string = DEFAULT_CONTACTS_DIR): string {
  return `${dir}/contact-${sha8(resourceName)}`;
}

export function personSlugFromContact(c: ContactData, disambiguate = false, dir: string = DEFAULT_CONTACTS_DIR): string | null {
  const base = c.displayName ?? c.emails[0]?.split('@')[0] ?? '';
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  // #10450: a contact with no name, or one with no ASCII letters or digits (张三), keeps the stable id path whenever it
  // has an email or phone; the page still carries its own display name.
  if (!slug) return c.emails.length > 0 || c.phones.length > 0 ? contactIdSlug(c.resourceName, dir) : null;
  // Two different contacts named "John Smith" must not fight over one page —
  // the caller requests disambiguation when the base slug is already owned
  // by a DIFFERENT google_contact_id.
  return disambiguate ? `${dir}/${slug}-${sha8(c.resourceName)}` : `${dir}/${slug}`;
}

/**
 * How another contacts source renders the same page shape (apple-contacts): its own ownership key and source line,
 * groups as `tags`, the name parts and nickname, and each value's label in the contact line. Empty for Google.
 */
export interface PersonPageOptions {
  idKey?: string;
  sourceLabel?: string;
  groupsKey?: 'groups' | 'tags';
  names?: { given: string | null; family: string | null; nickname: string | null };
  /** value → label ("mobile", "work") shown beside the value. */
  valueLabels?: ReadonlyMap<string, string>;
  /** `visibility: private`: the page stays database-only, never in a Git checkout. */
  private?: boolean;
}

/**
 * Render a person page for a contact. Ownership rule (enforced in
 * google-source.ts:sweepContacts): pages carrying the google_contact_id
 * marker are connector-owned and fully re-rendered; hand-authored pages at
 * the same path are skipped entirely — body AND frontmatter untouched.
 */
export function renderPersonPage(c: ContactData, disambiguate = false, dir: string = DEFAULT_CONTACTS_DIR, opts: PersonPageOptions = {}): RenderedPage | null {
  const slug = personSlugFromContact(c, disambiguate, dir);
  if (!slug || (c.emails.length === 0 && c.phones.length === 0)) return null;
  const name = c.displayName ?? c.emails[0] ?? c.phones[0];
  // Phones are exact identifiers (`phones:`), not aliases: a digit string as
  // an alias would pollute mention matching.
  const aliases = [...new Set([...c.emails, ...(c.displayName ? [c.displayName] : [])])];
  const groups = c.groups.map((g) => g.name ?? g.id);
  const fm: string[] = [
    '---',
    `type: person`,
    `title: ${yamlStr(name)}`,
    `aliases: ${yamlList(aliases)}`,
    `emails: ${yamlList(c.emails)}`,
    ...(c.phones.length > 0 ? [`phones: ${yamlList(c.phones)}`] : []),
    `${opts.idKey ?? 'google_contact_id'}: ${yamlStr(c.resourceName)}`,
    ...(opts.names?.given ? [`given_name: ${yamlStr(opts.names.given)}`] : []),
    ...(opts.names?.family ? [`family_name: ${yamlStr(opts.names.family)}`] : []),
    ...(opts.names?.nickname ? [`nickname: ${yamlStr(opts.names.nickname)}`] : []),
    ...(c.organization ? [`company: ${yamlStr(c.organization)}`] : []),
    ...(c.title ? [`role: ${yamlStr(c.title)}`] : []),
    ...(groups.length > 0 ? [`${opts.groupsKey ?? 'groups'}: ${yamlList(groups)}`] : []),
    ...(opts.private ? ['visibility: private'] : []),
    '---',
  ];
  const body = [
    '',
    neutralizeOutsideText(`# ${name}`),
    '',
    [
      c.title && c.organization ? neutralizeOutsideText(`${c.title} at ${c.organization}.`) : c.organization ? neutralizeOutsideText(`Works at ${c.organization}.`) : null,
      neutralizeOutsideText(`Contact: ${[...c.emails, ...c.phones].map((v) => opts.valueLabels?.get(v) ? `${v} (${opts.valueLabels.get(v)})` : v).join(', ')}.`),
      `[Source: ${opts.sourceLabel ?? 'Google Contacts'}]`,
    ]
      .filter(Boolean)
      .join(' '),
    '',
    '## Open Threads',
    '',
    '_none yet_',
    '',
  ];
  return { relPath: `${slug}.md`, markdown: fm.join('\n') + body.join('\n') };
}
