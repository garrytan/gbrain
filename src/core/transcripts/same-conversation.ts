/**
 * Which messages of a chat a page another program wrote holds, each of them whole. What isn't found counts as missing, so
 * it is saved a second time rather than not at all. Headings, bold text, quotes and line breaks may differ, and an answer
 * may lack a few letters in places (a source's mark, the name of a code block's language). A question, which its writer
 * can edit, has to be there to the letter. No model and no word list.
 */
import type { TranscriptMessage } from './types.ts';

/** Messages with fewer compared characters ("yes please") count only as all of what a speaker said. */
const SHORT = 20;
/** From this length on an answer may differ in places. */
const LONG = 200;
/** It is compared in pieces of this length, of which two in a row may be missing, never the last one. */
const PIECE = 20;
const MISSING = 2;
/** The next piece stands within this many characters. */
const NEAR = 400;
/** A speaker's name and time take up no more than this between two messages. */
const LABEL = 80;
/** Messages with no more than this between them stand next to each other. */
const GAP = 200;
/** How often a beginning that several answers share is tried. */
const TRIES = 50;

const plain = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{Extended_Pictographic}]+/gu, '');
/** The signs too, without those that a program sets or leaves out for the layout. */
const signs = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[“”„«»]/g, '"').replace(/[‘’‚]/g, "'").replace(/[\s\\*_`#>\u200b\ufe0f]+/g, '');

const TARGET = /\]\(\s*<?((?:[^()\s<>]|\([^()\s]*\))+)>?(?:\s+["'][^"'\n]*["'])?\s*\)/g;
/** Marks that ChatGPT puts where a source is cited, and footnote numbers. */
const SOURCE_MARK = /【[^】\n]{0,200}】|\uE200[^\uE201\n]{0,400}\uE201|\bcite(?:turn\d+[a-z]+\d+)+|:contentReference\[oaicite:\d+\]\{index=\d+\}|\[\^[^\]\s]{1,20}\]/g;
const withoutTargets = (text: string) => text.replace(SOURCE_MARK, ' ').replace(TARGET, '] ');
const targetKey = (url: string) => plain(url.replace(/[?&]utm_[a-z]+=[^&#\s]*/gi, ''));

export interface ComparableMessage { role: TranscriptMessage['role']; /** The message as saved and as sent: a page may have either. */ texts: readonly string[] }

interface Line { words: string; /** The line without its speaker's name, where that leaves few words. */ spoken: string[]; start: number; end: number }

/** The pages of one older copy as one text. */
export interface PageWords { text: string; lines: Line[]; raw: string; signs: string; /** Where each page begins in `text`. */ starts: number[] }

export function pageWords(bodies: readonly string[]): PageWords {
  const lines: Line[] = [], parts: string[] = [], starts: number[] = [];
  let at = 0;
  for (const body of bodies) {
    starts.push(at);
    for (const line of withoutTargets(body).split('\n')) {
      const words = plain(line);
      if (!words) continue;
      const spoken: string[] = words.length < SHORT ? [words] : [];
      for (let colon = line.indexOf(':'); colon >= 0 && colon < LABEL; colon = line.indexOf(':', colon + 1)) spoken.push(plain(line.slice(colon + 1)));
      const bold = /^\s*(\*\*|__)[^*_\n]{1,60}\1/.exec(line)?.[0];
      if (bold) spoken.push(plain(line.slice(bold.length)));
      lines.push({ words, spoken: [...new Set(spoken)].filter(s => s && s.length < SHORT), start: at, end: at + words.length });
      parts.push(words);
      at += words.length;
    }
  }
  const raw = bodies.join('\n');
  return { text: parts.join(''), lines, raw, signs: signs(raw), starts };
}

interface Span { start: number; end: number }

/** The lines from `at` on that say exactly `key`, alone or behind a speaker's name; null when they don't. */
function says(lines: readonly Line[], at: number, key: string): Span | null {
  for (let said of lines[at]!.spoken) {
    let last = at;
    while (said.length < key.length && key.startsWith(said) && last + 1 < lines.length) said += lines[++last]!.words;
    if (said === key) return { start: lines[last]!.end - key.length, end: lines[last]!.end };
  }
  return null;
}

/** Where the answer `key` ends when its pieces follow each other from `start` on, piece `from` first. */
function follows(text: string, key: string, start: number, from: number): number | null {
  let at = start, missing = 0;
  for (let piece = from; ; piece += PIECE) {
    const last = piece + PIECE >= key.length, words = last ? key.slice(-PIECE) : key.slice(piece, piece + PIECE);
    // The last piece may begin inside the one before it.
    const since = last ? Math.max(start, at - PIECE) : at;
    const found = text.startsWith(words, at) ? at : since + text.slice(since, since + NEAR).indexOf(words);
    if (found >= since) { at = found + words.length; missing = 0; } else if (last || ++missing > MISSING) return null;
    if (last) return at;
  }
}

/** Where the page has the message between `cursor` and `limit`. */
function find(text: string, key: string, cursor: number, limit: number, inPieces: boolean): Span | null {
  const whole = text.indexOf(key, cursor);
  if (whole >= 0 && whole + key.length <= limit) return { start: whole, end: whole + key.length };
  if (!inPieces || key.length < LONG) return null;
  for (const from of [0, PIECE, MISSING * PIECE]) {
    const begins = key.slice(from, from + 2 * PIECE);
    for (let start = text.indexOf(begins, cursor), tries = 0; start >= 0 && start < limit && tries < TRIES; start = text.indexOf(begins, start + 1), tries++) {
      const end = follows(text, key, start, from);
      if (end !== null && end <= limit) return { start, end };
    }
  }
  return null;
}

/**
 * Where the page has each message, in the chat's order, or null. `alone`: a message counts also with nothing else of the
 * chat beside it, on a page that is surely a copy; elsewhere it can be a quote.
 */
export function heldMessages(page: PageWords, messages: readonly ComparableMessage[], { alone = false }: { alone?: boolean } = {}): Array<Span | null> {
  const { text, lines } = page;
  let words: string | undefined;
  const hasTarget = (url: string) => page.raw.includes(url) || (words ??= plain(page.raw)).includes(targetKey(url));
  /** The ways the message can stand on the page; none when a link or a sign of it is missing there. */
  const keys = messages.map(({ role, texts }) => [...new Set(texts)]
    .filter(one => [...one.matchAll(TARGET)].every(([, url]) => hasTarget(url!)) && (role !== 'user' || page.signs.includes(signs(one))))
    .map(one => ({ key: plain(withoutTargets(one)), sent: one.trim() })));
  const spans: Array<Span | null> = messages.map(() => null);
  const endBefore = (i: number) => spans.slice(0, i).findLast(Boolean)?.end ?? 0;

  const place = (from: number, to: number) => {
    const limits: number[] = [];
    for (let i = messages.length - 1, limit = text.length; i >= 0; i--) { limits[i] = limit; limit = spans[i]?.start ?? limit; }
    let cursor = 0;
    for (const [i, ways] of keys.entries()) {
      if (!spans[i]) {
        const found = ways.filter(({ key }) => key.length >= from && key.length < to).flatMap(({ key }) => find(text, key, cursor, limits[i]!, messages[i]!.role !== 'user') ?? []);
        if (found.length) spans[i] = found.reduce((a, b) => (b.start < a.start ? b : a));
      }
      cursor = spans[i]?.end ?? cursor;
    }
  };
  place(LONG, Infinity);
  place(SHORT, LONG);

  /** What stands between the message before and this one, when that is no more than a label. */
  const labelOf = (i: number, span = spans[i]) => {
    const before = i ? spans[i - 1]?.end : 0;
    return span && before !== undefined && span.start - before <= LABEL ? text.slice(before, span.start) : null;
  };
  const alike = (a: string, b: string) => a === b || Math.min(a.length, b.length) >= 3 && (a.slice(0, 3) === b.slice(0, 3) || a.slice(-3) === b.slice(-3));
  const labelsOf = (role: string, except: number) => messages.flatMap((m, i) => (i !== except && m.role === role ? labelOf(i) ?? [] : []));

  // A short message counts right in front of one that is there, or right behind one and labelled like others of its speaker. In a chat of nothing else they follow each other.
  const firstLine = (at: number) => { let low = 0, high = lines.length; while (low < high) { const mid = (low + high) >> 1; if (lines[mid]!.start < at) low = mid + 1; else high = mid; } return low; };
  const shortAt = (i: number, from: number, to: number): Span | null => {
    for (let at = firstLine(from); at < lines.length && lines[at]!.start < to; at++) for (const { key } of keys[i]!) {
      const said = key && key.length < SHORT ? says(lines, at, key) : null;
      if (said && said.end <= to) return said;
    }
    return null;
  };
  const allShort = !keys.some(ways => ways.some(({ key }) => key.length >= SHORT));
  if (allShort) spans[0] = shortAt(0, 0, text.length);
  for (let i = messages.length - 2; i >= 0; i--) {
    const next = spans[i + 1];
    if (!spans[i] && next) spans[i] = shortAt(i, Math.max(endBefore(i), next.start - LABEL - SHORT), next.start);
  }
  for (const [i, { role }] of messages.entries()) {
    const before = i ? spans[i - 1] : null;
    if (spans[i] || !before) continue;
    const said = shortAt(i, before.end, Math.min(before.end + LABEL + SHORT, spans.slice(i + 1).find(Boolean)?.start ?? text.length));
    const label = labelOf(i, said);
    if (label !== null && (allShort || labelsOf(role, i).some(other => alike(other, label)))) spans[i] = said;
  }
  // Behind the last message an owner's note may quote the next one.
  for (let i = spans.findLastIndex(Boolean); i > 0 && !alone; i = spans.findLastIndex(Boolean)) {
    const label = labelOf(i), others = labelsOf(messages[i]!.role, i);
    if (label === null || !others.length || others.some(other => alike(other, label))) break;
    spans[i] = null;
  }

  if (!alone && messages.length > 1) for (let from = 0; from < spans.length;) {
    let to = from;
    while (spans[to] && spans[to + 1] && spans[to + 1]!.start - spans[to]!.end <= GAP) to++;
    const run = spans.slice(from, to + 1);
    if (run.length < 2 || run.reduce((sum, span) => sum + span!.end - span!.start, 0) < SHORT) spans.fill(null, from, to + 1);
    from = to + 1;
  }
  // A message without letters or digits is where its neighbour is.
  for (let i = messages.length - 1; i >= 0; i--) {
    const near = spans[i + 1] ?? spans[i - 1];
    if (near && keys[i]!.some(({ key, sent }) => !key && page.raw.includes(sent))) spans[i] = spans[i + 1] ? { start: near.start, end: near.start } : { start: near.end, end: near.end };
  }
  return spans;
}

/** The chat's first question (its first message when it has none) and the first answer after it are among the held messages. */
export function holdsBeginning(messages: readonly ComparableMessage[], held: readonly boolean[]): boolean {
  const question = Math.max(0, messages.findIndex(m => m.role === 'user'));
  const answer = messages.findIndex((m, i) => i > question && m.role === 'assistant');
  return held[question] === true && (answer < 0 || held[answer]!);
}
