/**
 * Whether a page another program wrote holds a chat, and up to which message. Only letters, digits and pictographs are
 * compared, so headings, bold text, quotes and line breaks may differ. No model and no word list.
 */
import type { TranscriptMessage } from './types.ts';

/** Messages with fewer compared characters ("yes please") count only as all of what a speaker said. */
const SHORT = 20;
/** A longer message counts when this much of its beginning is there. */
const BEGINNING = 200;
/** A speaker's name and time stand in front of a line's first words within this many characters. */
const LABEL = 80;

const plain = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{Extended_Pictographic}]+/gu, '');

export interface ComparableMessage { role: TranscriptMessage['role']; /** The message as saved and as sent: an old page may have either. */ texts: readonly string[] }

interface Line { raw: string; start: number; end: number }

export interface PageWords { text: string; lines: Line[] }

export function pageWords(body: string): PageWords {
  const lines: Line[] = [];
  const parts: string[] = [];
  let at = 0;
  for (const raw of body.split('\n')) {
    const words = plain(raw);
    if (!words) continue;
    lines.push({ raw, start: at, end: at + words.length });
    parts.push(words);
    at += words.length;
  }
  return { text: parts.join(''), lines };
}

/** The line says exactly `key`, alone or behind a speaker's name. */
function says(line: Line, key: string): boolean {
  if (line.end - line.start < key.length) return false;
  if (line.end - line.start === key.length) return plain(line.raw) === key;
  for (let colon = line.raw.indexOf(':'); colon >= 0 && colon < LABEL; colon = line.raw.indexOf(':', colon + 1)) {
    if (plain(line.raw.slice(colon + 1)) === key) return true;
  }
  return false;
}

/** Which messages the page holds, in the chat's order. A message without letters or digits counts as the one before it does. */
export function heldMessages(page: PageWords, messages: readonly ComparableMessage[]): boolean[] {
  const keys = messages.map(m => [...new Set(m.texts.map(plain))].filter(Boolean));
  const spans: Array<{ start: number; end: number } | null> = messages.map(() => null);
  let cursor = 0;
  for (const [i, key] of keys.entries()) {
    for (const words of [...key, ...key.filter(k => k.length > BEGINNING).map(k => k.slice(0, BEGINNING))]) {
      if (words.length < SHORT) continue;
      const start = page.text.indexOf(words, cursor);
      if (start < 0) continue;
      cursor = start + words.length;
      spans[i] = { start, end: cursor };
      break;
    }
  }
  const limits: number[] = [];
  for (let i = messages.length - 1, limit = page.text.length; i >= 0; i--) { limits[i] = limit; limit = spans[i]?.start ?? limit; }
  let line = 0;
  cursor = 0;
  return keys.map((key, i) => {
    const long = spans[i];
    if (long) { cursor = long.end; return true; }
    const short = key.filter(k => k.length < SHORT);
    if (!key.length) return i > 0 && !!spans[i - 1];
    if (!short.length) return false;
    while (line < page.lines.length && page.lines[line]!.start < cursor) line++;
    for (let at = line; at < page.lines.length && page.lines[at]!.end <= limits[i]!; at++) {
      if (!short.some(k => says(page.lines[at]!, k))) continue;
      spans[i] = page.lines[at]!;
      cursor = page.lines[at]!.end;
      return true;
    }
    return false;
  });
}

/** The chat's first question and the first answer to it are among the held messages. */
export function holdsBeginning(messages: readonly ComparableMessage[], held: readonly boolean[]): boolean {
  const question = messages.findIndex(m => m.role === 'user');
  const answer = messages.findIndex((m, i) => i > question && m.role === 'assistant');
  return question >= 0 && held[question]! && (answer < 0 || held[answer]!);
}
