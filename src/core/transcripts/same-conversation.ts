/**
 * Whether a page another program wrote holds a chat, and up to which message. Only letters, digits and pictographs are
 * compared, so headings, bold text, quotes and line breaks may differ. No model and no word list.
 */
import type { TranscriptMessage } from './types.ts';

/** Messages with fewer compared characters ("yes please") count only as all of what a speaker said. */
const SHORT = 20;
/** A longer message counts when this much of its beginning is there, and after it a piece of its second half. */
const BEGINNING = 200;
const PIECE = 40;
/** A speaker's name and time stand in front of a line's first words within this many characters. */
const LABEL = 80;

const plain = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{Extended_Pictographic}]+/gu, '');

export interface ComparableMessage { role: TranscriptMessage['role']; /** The message as saved and as sent: an old page may have either. */ texts: readonly string[] }

interface Line { words: string; /** The line without its speaker's name, where that leaves few words. */ spoken: string[]; start: number; end: number }

export interface PageWords { text: string; lines: Line[] }

export function pageWords(body: string): PageWords {
  const lines: Line[] = [];
  const parts: string[] = [];
  let at = 0;
  for (const raw of body.split('\n')) {
    const words = plain(raw);
    if (!words) continue;
    const spoken: string[] = words.length < SHORT ? [words] : [];
    for (let colon = raw.indexOf(':'); colon >= 0 && colon < LABEL; colon = raw.indexOf(':', colon + 1)) spoken.push(plain(raw.slice(colon + 1)));
    lines.push({ words, spoken: spoken.filter(s => s && s.length < SHORT), start: at, end: at + words.length });
    parts.push(words);
    at += words.length;
  }
  return { text: parts.join(''), lines };
}

/** The line that ends `key`, when the lines from `at` on say exactly that, alone or behind a speaker's name; null when they don't. */
function says(lines: readonly Line[], at: number, key: string): Line | null {
  for (let said of lines[at]!.spoken) {
    let last = at;
    while (said.length < key.length && key.startsWith(said) && last + 1 < lines.length) said += lines[++last]!.words;
    if (said === key) return lines[last]!;
  }
  return null;
}

/** Where the page has the message from `cursor` on. Its links and marks may be written in another way than in the chat. */
function find(text: string, key: string, cursor: number): { start: number; end: number } | null {
  const whole = text.indexOf(key, cursor);
  if (whole >= 0) return { start: whole, end: whole + key.length };
  if (key.length <= BEGINNING) return null;
  const head = Math.min(BEGINNING, key.length >> 1), start = text.indexOf(key.slice(0, head), cursor);
  if (start < 0) return null;
  const rest = text.slice(start + head, start + 2 * key.length);
  for (let at = key.length - PIECE; at >= key.length / 2; at -= PIECE) {
    const piece = rest.indexOf(key.slice(at, at + PIECE));
    if (piece >= 0) return { start, end: start + head + piece + PIECE };
  }
  return null;
}

/**
 * Which messages the page holds, in the chat's order. A message without letters or digits counts as the one before it does.
 * Behind the last long message a short one counts only right after one that is there: alone it may be a word of a note.
 */
export function heldMessages(page: PageWords, messages: readonly ComparableMessage[]): boolean[] {
  const keys = messages.map(m => [...new Set(m.texts.map(plain))].filter(Boolean));
  const spans: Array<{ start: number; end: number } | null> = messages.map(() => null);
  let cursor = 0;
  for (const [i, key] of keys.entries()) {
    const found = key.filter(k => k.length >= SHORT).flatMap(k => find(page.text, k, cursor) ?? []);
    if (!found.length) continue;
    spans[i] = found.reduce((a, b) => (b.start < a.start ? b : a));
    cursor = spans[i]!.end;
  }
  const limits: number[] = [];
  for (let i = messages.length - 1, limit = page.text.length; i >= 0; i--) { limits[i] = limit; limit = spans[i]?.start ?? limit; }
  let line = 0;
  cursor = 0;
  const lastLong = spans.findLastIndex(Boolean);
  const held: boolean[] = [];
  const holds = (key: readonly string[], i: number): boolean => {
    const long = spans[i];
    if (long) { cursor = long.end; return true; }
    if (!key.length) return i > 0 && held[i - 1]!;
    const short = key.filter(k => k.length < SHORT);
    if (!short.length || i > lastLong && i > 0 && !held[i - 1]) return false;
    while (line < page.lines.length && page.lines[line]!.start < cursor) line++;
    for (let at = line; at < page.lines.length && page.lines[at]!.end <= limits[i]!; at++) {
      const last = short.flatMap(k => says(page.lines, at, k) ?? [])[0];
      if (!last || last.end > limits[i]!) continue;
      cursor = last.end;
      return true;
    }
    return false;
  };
  for (const [i, key] of keys.entries()) held.push(holds(key, i));
  return held;
}

/** The chat's first question (its first message when it has none) and the first answer after it are among the held messages. */
export function holdsBeginning(messages: readonly ComparableMessage[], held: readonly boolean[]): boolean {
  const question = Math.max(0, messages.findIndex(m => m.role === 'user'));
  const answer = messages.findIndex((m, i) => i > question && m.role === 'assistant');
  return held[question] === true && (answer < 0 || held[answer]!);
}
