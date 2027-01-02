/**
 * Which messages of a chat a page another program wrote holds, each of them whole. A message is there when its lines stand
 * on the page one after the other, as written and behind the same kind of speaker's name as that speaker's other messages.
 * Only blank lines, runs of spaces, emphasis, outside of code also the shape of quotes, lists, headings and tables, a quote
 * mark before every line and what stands in place of a source's mark may differ. Everything else counts as missing, so it is saved a second time rather than not at all. No model and no word list.
 */
import type { SavedTurn } from './saved-page.ts';
import type { TranscriptMessage } from './types.ts';

/** A speaker's name and time before the text on the same line take up no more than this. */
const LABEL = 80;
/** Lines between two messages: a name and a time. */
const BETWEEN = 2;
/** Longer messages are placed first: short ones ("yes please") are said more often. */
const LENGTHS = [200, 20, 0];

/** Marks that ChatGPT puts where a source is cited; programs leave them out or write a link there. */
const SOURCE_MARK = /【[^】†\n]{0,40}†[^】\n]{0,200}】|\uE200[^\uE201\n]{0,400}\uE201|\bcite(?:turn\d+[a-z]+\d+)+|:contentReference\[oaicite:\d+\]\{index=\d+\}/;
const EMPHASIS = /(^|[\s([{"'“‘])(\*{1,3}|_{1,3}|`+)(?=\S)(.+?)(?<=\S)\2(?=$|[\s.,:;!?)\]}"'”’])/g;
/** A list item and a heading, whatever mark or depth a program writes them with. */
const opened = (text: string): string => text.replace(/^[*•] /, '- ').replace(/^#{2,6} /, '# ');
const unpadded = (line: string): string => (line.startsWith('|') ? line.replace(/ *\| */g, '|').replace(/:?-{2,}:?(?=\||$)/g, '--') : line);
/** Where code stands every sign counts, and a line with a backtick in it can be code. */
const isCode = (text: string, code: boolean): boolean => code || text.includes('`');
const shaped = (text: string, code: boolean): string => (isCode(text, code) ? text : unpadded(opened(text)));
/** One line as it is compared. */
function key(line: string, code: boolean): string {
  const text = line.normalize('NFC').replace(/[\s\u200b\ufeff]+/g, ' ').trim();
  if (code) return text;
  return (isCode(text, code) ? text : shaped(text, code).replace(/[‘’]/g, "'").replace(/[“”]/g, '"')).replace(EMPHASIS, '$1$3').replace(EMPHASIS, '$1$3');
}
/** The beginning of a code block, also behind a speaker's name. */
const FENCE = /^(?:[\s>]*|[^`~]{0,80}:[*_]*\s*)(`{3,}|~{3,})([^`]*)$/;
/** The lines, and which of them belong to a code block. */
function linesWithCode(text: string): Array<{ raw: string; code: boolean }> {
  let open: string | null = null;
  return text.split('\n').map(raw => {
    const [, fence, info] = FENCE.exec(raw) ?? [], code = open !== null || fence !== undefined;
    if (fence && open === null) open = fence;
    else if (fence && open !== null && fence.startsWith(open) && !info!.trim()) open = null;
    return { raw, code };
  });
}

export interface ComparableMessage { role: TranscriptMessage['role']; /** The message as saved and as sent: a page may have either. */ texts: readonly string[] }

/** `bare`: without a quote mark. `labels`: what on it can be a speaker's name. */
interface Line { full: string; bare: string | null; labels: string[] }
/** A line that says `text` behind `label`, which is null when nothing stands before it. */
interface Head { line: number; label: string | null; bare: boolean }

/** The pages of one older copy as one text. */
export interface PageWords { lines: Line[]; /** Where each page begins in `lines`. */ starts: number[]; heads: Map<string, Head[]> }

function headsOf(raw: string, code: boolean, bare: boolean, line: number): Array<Head & { text: string }> {
  const full = key(raw, code), found = [{ text: full, label: null as string | null }];
  for (let colon = full.indexOf(':'); colon >= 0 && colon < LABEL; colon = full.indexOf(':', colon + 1)) found.push({ text: shaped(full.slice(colon + 1).trim(), code), label: full.slice(0, colon + 1) });
  const bold = /^\s*(\*\*|__)[^*_\n]{1,60}\1/.exec(raw)?.[0];
  if (bold) found.push({ text: key(raw.slice(bold.length), code), label: key(bold, false) });
  return found.filter(({ text }, i) => text && found.findIndex(other => other.text === text) === i).map(one => ({ ...one, line, bare }));
}

export function pageWords(bodies: readonly string[]): PageWords {
  const page: PageWords = { lines: [], starts: [], heads: new Map() };
  for (const body of bodies) {
    page.starts.push(page.lines.length);
    for (const { raw, code } of linesWithCode(body)) {
      const full = key(raw, code);
      if (!full) continue;
      const unquoted = /^\s*>/.test(raw) ? raw.replace(/^\s*>/, '') : null, line = page.lines.length;
      const heads = [...headsOf(raw, code, false, line), ...(unquoted === null ? [] : headsOf(unquoted, code, true, line))];
      page.lines.push({ full, bare: unquoted === null ? null : key(unquoted, code), labels: heads.flatMap(({ label }) => label ?? []) });
      for (const { text, ...head } of heads) (page.heads.get(text) ?? page.heads.set(text, []).get(text)!).push(head);
    }
  }
  return page;
}

/** One line of a message. With a source's mark in it: the pieces around the marks. */
type Said = string | string[];
function linesOf({ role }: ComparableMessage, text: string): Said[] {
  return linesWithCode(text).flatMap(({ raw, code }): Said[] => {
    if (role === 'user' || !SOURCE_MARK.test(raw)) return key(raw, code) ? [key(raw, code)] : [];
    const pieces = raw.split(SOURCE_MARK).map(piece => key(piece, code));
    return pieces.some(Boolean) ? [pieces] : [];
  });
}

/** The line says the pieces in their order, from its beginning to its end. */
function saysPieces(line: string, pieces: readonly string[]): boolean {
  let at = 0;
  for (const [i, piece] of pieces.entries()) {
    const found = i === pieces.length - 1 && piece ? line.length - piece.length : line.indexOf(piece, at);
    if (found < at || !line.startsWith(piece, found) || i === 0 && piece && found) return false;
    at = found + piece.length;
  }
  return true;
}

/** The lines that say the pieces, alone or behind a label. */
function citedHeads(lines: readonly Line[], pieces: readonly string[], from: number, to: number): Head[] {
  const found: Head[] = [], longest = pieces.reduce((a, b) => (b.length > a.length ? b : a));
  for (let line = from; line < to; line++) {
    const { full } = lines[line]!;
    if (!full.includes(longest)) continue;
    const at = [0, ...[...full.slice(0, LABEL).matchAll(/:/g)].map(m => m.index + 1)].find(at => saysPieces(shaped(full.slice(at).trim(), false), pieces));
    if (at !== undefined) found.push({ line, label: at ? full.slice(0, at) : null, bare: false });
  }
  return found;
}

interface Span { start: number; end: number; label: string | null }

/** Every place from `from` to `to` where the page has these lines, one after the other. */
function* placesOf({ lines, heads }: PageWords, said: readonly Said[], from: number, to: number): Iterable<Span> {
  const [first, ...others] = said;
  if (first === undefined) return;
  const begins = typeof first === 'string' ? heads.get(first) ?? [] : citedHeads(lines, first, from, to);
  for (const { line, label, bare } of begins) {
    if (line < from || line + said.length > to) continue;
    const same = (one: Said, i: number) => { const text = bare ? lines[line + 1 + i]!.bare : lines[line + 1 + i]!.full; return text !== null && (typeof one === 'string' ? text === one : saysPieces(text, one)); };
    if (others.every(same)) yield { start: line, end: line + said.length, label };
  }
}

const named = (n: number, part: 'month' | 'weekday', dateOf: (i: number) => number) => (['short', 'long'] as const).flatMap(form =>
  Array.from({ length: n }, (_, i) => new Date(dateOf(i)).toLocaleDateString('en-US', { [part]: form, timeZone: 'UTC' }).toLowerCase()));
const TIME_WORDS = new Set(['am', 'pm', ...named(12, 'month', i => Date.UTC(2024, i, 1)), ...named(7, 'weekday', i => Date.UTC(2024, 0, i + 1))]);
/** What stays the same in one speaker's labels: numbers and the words of a date don't. */
const labelKey = (label: string): string => /\d/.test(label)
  ? label.replace(/\d+/g, '#').replace(/\p{L}+/gu, word => (TIME_WORDS.has(word.toLowerCase()) ? '' : word)).replace(/\s+/g, ' ').trim() : label;
/** Right behind the message before, without a name. */
const NO_LABEL = '';

export interface Held { /** Where the page has each message, in the chat's order, or null. */ spans: Array<Span | null>; /** The page goes on with turns that aren't this chat's. */ others: boolean }

/** gbrain's own pages have a message of this many bytes on in several blocks, each of them a turn. */
const BLOCKS = 10_000;
const dense = (text: string) => text.replace(/\s+/g, ''), spaced = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * Finds a message among the turns: as one of them, or as the blocks that one speaker's turns of one time are. `begun`: also
 * where they are only its beginning, of at least that length, or have other spaces.
 */
export function turnFinder(turns: readonly SavedTurn[], begun = 0) {
  const words = begun ? dense : spaced, said = turns.map(({ text }) => words(text));
  return (message: string, fits: (turn: SavedTurn) => boolean, from = 0): { label: string; end: number } | null => {
    const whole = words(message), long = Buffer.byteLength(message, 'utf8') >= BLOCKS;
    for (let at = from; whole && at < turns.length; at++) {
      const { label, timestamp } = turns[at]!;
      let left = whole;
      for (let to = at; to < turns.length && left.startsWith(said[to]!) && fits(turns[at]!) && (to === at || long && turns[to]!.label === label && turns[to]!.timestamp === timestamp); to++) {
        left = left.slice(said[to]!.length).trimStart();
        if (!left || begun && whole.length - left.length >= begun) return { label, end: to + 1 };
      }
    }
    return null;
  };
}

/** What the turns of gbrain's own pages hold of the chat, in its order. */
export function heldTurns(turns: readonly SavedTurn[], messages: readonly ComparableMessage[]): boolean[] {
  const find = turnFinder(turns), whose = new Map<string, TranscriptMessage['role']>([['User', 'user'], ['Assistant', 'assistant']]);
  let cursor = 0;
  return messages.map(({ role, texts }) => {
    for (const text of texts) {
      const found = find(text, ({ label }) => (whose.get(label) ?? role) === role, cursor);
      if (found) { cursor = found.end; whose.set(found.label, role); return true; }
    }
    return false;
  });
}

/** Somebody's note can quote a message, so one counts only behind the same kind of label as its speaker's others. */
export function heldMessages(page: PageWords, messages: readonly ComparableMessage[]): Held {
  const { lines } = page;
  const ways = messages.map(m => [...new Set(m.texts)].map(text => linesOf(m, text)).filter(said => said.length));
  const sizes = messages.map(({ texts }) => texts[0]!.length);
  /** The name before a place: on its line, or on the line before. */
  const labelAt = ({ start, label }: Span) => label !== null ? `:${labelKey(label)}` : start ? labelKey(lines[start - 1]!.full) : NO_LABEL;

  // A speaker's label is the one that stands before at least two, and half, of what the page has of his messages.
  const usual = new Map<string, string>();
  for (const role of new Set(messages.map(m => m.role))) {
    const counts = new Map<string, number>();
    let found = 0;
    for (const [i, m] of messages.entries()) {
      if (m.role !== role) continue;
      const labels = new Set(ways[i]!.flatMap(said => [...placesOf(page, said, 0, lines.length)].map(labelAt)));
      if (labels.size) found++;
      for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const [label, count] = [...counts].reduce((a, b) => (b[1] > a[1] ? b : a), ['', 0]);
    if (count >= 2 && count * 2 >= found) usual.set(role, label);
  }

  const spans: Array<Span | null> = messages.map(() => null);
  for (const [stage, least] of LENGTHS.entries()) {
    const limits: number[] = [];
    for (let i = messages.length - 1, limit = lines.length; i >= 0; i--) { limits[i] = limit; limit = spans[i]?.start ?? limit; }
    let cursor = 0;
    for (const [i, { role }] of messages.entries()) {
      if (!spans[i] && sizes[i]! >= least && (stage === 0 || sizes[i]! < LENGTHS[stage - 1]!)) {
        const label = usual.get(role);
        for (const said of ways[i]!) for (const place of placesOf(page, said, cursor, limits[i]!)) {
          if ((label === undefined || labelAt(place) === label) && (!spans[i] || place.start < spans[i]!.start)) spans[i] = place;
        }
      }
      cursor = spans[i]?.end ?? cursor;
    }
  }

  // Where no label says it, a speaker's first message sets it, and the other speaker's has to be of its kind.
  const labels = new Map(usual);
  const kind = (label: string) => (label === NO_LABEL ? 'none' : label.startsWith(':') ? 'inline' : 'line');
  let end: number | null = null;
  for (const [i, { role }] of messages.entries()) {
    const span = spans[i];
    if (!span) continue;
    const label = usual.has(role) || span.label !== null || span.start !== end ? labelAt(span) : NO_LABEL;
    const known = labels.get(role), other = [...labels.values()][0];
    const fits = known !== undefined ? label === known || label === NO_LABEL && [...labels].some(([who, name]) => who !== role && name === NO_LABEL)
      : (end === null || span.start - end <= BETWEEN) && (other === undefined || end === null || kind(other) === kind(label) || kind(label) === 'none');
    if (!fits) { spans[i] = null; continue; }
    labels.set(role, label);
    end = span.end;
  }
  if (messages.length > 1 && spans.filter(Boolean).length < 2) spans.fill(null);

  const first = spans.find(Boolean);
  let others = false;
  if (first) {
    const covered = new Set<number>();
    for (const span of spans) if (span) for (let line = span.start - (span.label === null && span.start ? 1 : 0); line < span.end; line++) covered.add(line);
    const names = [...labels.values()];
    for (let line = 0; line < lines.length && !others; line++) {
      if (covered.has(line)) continue;
      const { full, labels: on } = lines[line]!;
      others = names.includes(NO_LABEL) && (line > 0 || !full.startsWith('#')) || names.includes(labelKey(full)) || on.some(label => names.includes(`:${labelKey(label)}`));
    }
  }
  return { spans, others };
}

/** The chat's first question (its first message when it has none) and the first answer after it are among the held messages. */
export function holdsBeginning(messages: readonly ComparableMessage[], held: readonly boolean[]): boolean {
  const { question, answer } = openingOf(messages);
  return held[question] === true && (answer < 0 || held[answer]!);
}

/** One of the two, and another message. */
export function holdsSomeBeginning(messages: readonly ComparableMessage[], held: readonly boolean[]): boolean {
  const { question, answer } = openingOf(messages);
  return (held[question] === true || held[answer] === true) && held.filter(Boolean).length >= 2;
}

function openingOf(messages: readonly ComparableMessage[]): { question: number; answer: number } {
  const question = Math.max(0, messages.findIndex(m => m.role === 'user'));
  return { question, answer: messages.findIndex((m, i) => i > question && m.role === 'assistant') };
}
