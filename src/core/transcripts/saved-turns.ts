/**
 * A turn already on a saved page stays there when the chat file no longer holds it (#13414). Tools shorten their own chat
 * files (Grok replaces the file when it compacts, a very large Codex rollout is read only at its start and end), and a
 * shorter file does not say that the user removed anything. Every path that writes a session's page passes its messages
 * through `keepSavedTurns` first: the import (ingest.ts) and the conversation archive (archive.ts), whatever the tool.
 *
 * The saved turns are read back from the page's own message anchors and lined up with the file's messages by speaker,
 * text and minute, in order. A file without message times (Grok restamps its chat) lines up by text alone, so there a
 * few short equal turns prove nothing. When it is not certain that two turns are one, both stay. What has no counterpart
 * in the file goes back between its neighbours. Three things are not kept:
 *   - a message the adapter names as taken back or as no message at all (`setFilteredMessages`);
 *   - the start of a message the file now holds in full;
 *   - text the redaction rules now remove: the saved turns pass through the same redaction as the file's.
 * A reply saved in full stays when the file now has only the note that it was omitted (libraries/session-mark.ts).
 * A turn the page shows redacted stays redacted when the turn that gave its secret away is no longer in the file
 * (known-secrets.ts, and `keepMarks` for a page of an older version).
 */
import type { BrainEngine } from '../engine.ts';
import { LIBRARY_REPLY_WITHHELD, withheldText } from '../libraries/session-mark.ts';
import { archiveMessageId, namedLines } from './archive-message-id.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { IMPERATIVE_RES, OVERLAP_MESSAGES, loginsKnown, scanOnlyTurns, setLoginsKnown, setScanOnlyTurns, speakerLabel, type RedactedSession } from './render.ts';
import { aboveNext, isAddressShape, namesLogin } from '../address-logins.ts';
import { namedByContext, stripped } from './known-secrets.ts';
import { allStoodFor, bare, fillWords, hasFormerMark, hiddenBefore, hidesName, isOrdinaryMark, LABEL_MARK, labelBefore, MARK_RE, markEnd, maskedBefore, MAX_SECRET_CHARS, ORDINARY_MARK, pageTurns, piecesBefore, readOwnText, readSavedParts, shownBefore, stoodFor, USER_MARK, withFormer, withNamesHidden, withoutAddedText, type Filler, type Piece, type SavedPart, type SavedTurn, type Words } from './saved-page.ts';
import { isRelayedMessageText } from './claude-code-jsonl.ts';
import { OTHER_AGENT_SPEAKER, fileHasTimes, filteredMessages, type ParsedSession, type TranscriptMessage } from './types.ts';

/** What a reply said that is left out because it followed library text. */
export const leftOutWords = (m: TranscriptMessage): readonly string[] => (m.text === LIBRARY_REPLY_WITHHELD ? withheldText(m) : []);

export interface SavedTurns {
  turns: SavedTurn[];
  /** Every page's text is an importer's own and names the owner's speaker label; otherwise a kept turn proves no speaker. */
  ownerKnown: boolean;
  /** Part pages the session or day has now. */
  parts: number;
  /** The exact time of an archived day's last message; the anchors show minutes. */
  lastTime?: string;
  /** Who may read the page, as it says now. */
  readableBy?: string[];
}

const same = (a: SavedTurn | undefined, b: SavedTurn | undefined) => !!a && !!b && a.label === b.label && a.timestamp === b.timestamp && a.text === b.text;

/** The turns of a session's part pages, in order; the messages a part repeats from the one before it count once. */
export function joinParts(pages: ReadonlyArray<readonly SavedTurn[]>): SavedTurn[] {
  const out: SavedTurn[] = [];
  for (const turns of pages) {
    let repeated = Math.min(OVERLAP_MESSAGES, turns.length, out.length);
    while (repeated && !turns.slice(0, repeated).every((turn, i) => same(turn, out[out.length - repeated + i]))) repeated--;
    // A continued message is never repeated, so the one before it can be.
    if (!repeated && out.length > 1 && same(turns[0], out[out.length - OVERLAP_MESSAGES])) repeated = 1;
    out.push(...turns.slice(repeated));
  }
  return out;
}

export const parseSavedTurns = (pages: ReadonlyArray<readonly string[]>): SavedTurn[] => joinParts(pages.map(lines => pageTurns(lines).turns));

/** A message as a page has it. */
export const turnOf = (m: TranscriptMessage, text: string): SavedTurn => ({ label: speakerLabel(m), timestamp: m.timestamp ? `${new Date(m.timestamp).toISOString().slice(0, 16)}:00.000Z` : '', text: pageText(text) });

/**
 * The saved turns of the session or day whose part pages are `baseSlug`, `baseSlug-p2`, ... and carry the ids
 * `${idPrefix}1`, ..., without what someone added under them; null when none is live. `now`: the messages the file has,
 * as the page would show them. `raw`: the same before redaction, which alone know what a left-out reply said. `undated`:
 * their times are the chat's, which moves its last message when it goes on, so there a page's last turn is also the
 * message that follows the same one.
 * `ids`: what the ledger of a release that knew no `position` names for a Grok day. They prove where a turn's words end,
 * so there `now` is not asked. `words`: what the chat says after a password label (`RedactedSession.besideLabel`).
 */
export async function readSavedTurns(engine: BrainEngine, sourceId: string, baseSlug: string, idPrefix: string, now: readonly TranscriptMessage[], raw: readonly TranscriptMessage[],
  { undated, ids, words }: { undated: boolean; ids?: readonly string[]; words?: Words }): Promise<SavedTurns | null> {
  const parts = await readSavedParts(engine, sourceId, baseSlug, idPrefix);
  const [first] = parts;
  if (!first) return null;
  const leftOut = raw.flatMap(m => leftOutWords(m).map(text => turnOf(m, text)));
  const own = await readOwnText(engine, sourceId, baseSlug);
  // A left-out reply that the page shows redacted, in the page's words.
  const redacted = parts.flatMap(part => part.turns).filter(turn => turn.text.includes('<REDACTED:')).map(turn => ({ ...turn,
    text: turn.text.slice(0, endOf(turn, leftOut.filter(one => one.label === turn.label && (!one.timestamp || one.timestamp === turn.timestamp)).map(one => one.text))) })).filter(turn => turn.text);
  const wordsOf = (i: number) => [now[i]!.text, ...leftOutWords(raw[i]!)].map(pageText);
  const lastWords = ({ turns }: SavedPart): string[] => {
    const [last, before] = [turns.at(-1), turns.at(-2)];
    if (!undated || !last) return [];
    const follows = (i: number) => (before && i ? speakerLabel(now[i - 1]!) === before.label && endOf(before, wordsOf(i - 1)) === before.text.trimEnd().length : !before && !i);
    const words = now.flatMap((m, i) => (speakerLabel(m) === last.label && follows(i) ? wordsOf(i) : []));
    return [...words, last.text.slice(0, endOf(last, words))];
  };
  const pages = parts.map(part => (ids ? withoutAddedText(part, [], own) : withoutAddedText(part, [...now.map(m => turnOf(m, m.text)), ...leftOut, ...redacted], own, lastWords(part), words)));
  if (ids) {
    const cut = cutByLedger(new Set(ids), [first.firstTime, first.lastTime].filter(time => time !== undefined), raw, pages.flat());
    parts.forEach((part, i) => { if (part.edited) pages[i] = pages[i]!.map(turn => ({ ...turn, text: turn.text.slice(0, cut(turn)) })); });
  }
  return {
    turns: joinParts(pages), ownerKnown: parts.every(part => part.ownerKnown), parts: parts[parts.length - 1]!.part,
    ...(first.lastTime ? { lastTime: first.lastTime } : {}), ...(first.readableBy ? { readableBy: first.readableBy } : {}),
  };
}

const lastLine = (text: string) => text.slice(text.lastIndexOf('\n') + 1);

/** Whether `own`, the start of the turn, is the message `text`, its secrets redacted or not. */
function isMessage(turn: SavedTurn, own: string, text: string): boolean {
  if (own === text) return true;
  const last = lastLine(own);
  return (last.includes('<REDACTED:') || last === lastLine(text)) && own.includes('<REDACTED:') && shownUntil([{ ...turn, text: own }], 0, text) > 0;
}

/** Where the turn's own words end when they are one of `texts`; what follows was added. 0 when they are none of them. */
function endOf(turn: SavedTurn, texts: readonly string[]): number {
  const { text } = turn;
  const whole = Math.max(0, ...texts.filter(one => text.startsWith(one) && (text.length === one.length || text[one.length] === '\n')).map(one => one.length));
  const mark = text.indexOf('<REDACTED:');
  if (texts.length && mark >= 0) for (let end = text.length; end > Math.max(whole, mark); end = text.lastIndexOf('\n', end - 1)) {
    const own = text.slice(0, end).trimEnd();
    if (texts.some(one => isMessage(turn, own, one))) return own.length;
  }
  return whole;
}

/** The same by what `ids` (role, session time and exact words, hashed) names, for the turns of a day's pages. The turn's length when it names nothing. */
function cutByLedger(ids: ReadonlySet<string>, times: readonly string[], raw: readonly TranscriptMessage[], page: readonly SavedTurn[]): (turn: SavedTurn) => number {
  const inFile = raw.flatMap(m => [m.text, ...leftOutWords(m)].map(text => ({ label: speakerLabel(m), text: pageText(text), names: times.map(timestamp => archiveMessageId({ role: m.role, timestamp, text })).filter(id => ids.has(id)) }))).filter(one => one.names.length);
  const found = new Set<string>();
  const ends = new Map(page.map(turn => {
    const { text, label } = turn;
    // The page escapes what gbrain would read as its own, and ends every line the same way.
    const said = text.replace(/\\:/g, ':').replace(/^\\/gm, '');
    const matches = [text, said, said.replace(/\n/g, '\r\n')].flatMap(words => ['user', 'assistant'].flatMap(role => times.map(timestamp => namedLines({ role, timestamp, text: words }, ids))));
    const most = Math.max(...matches.map(one => one.lines));
    const named = text.split('\n').slice(0, most).join('\n').trimEnd().length;
    const known = inFile.filter(one => one.label === label);
    const end = Math.max(named, endOf(turn, known.map(one => one.text)));
    if (end === named) for (const one of matches) if (one.lines === most) found.add(one.id);
    for (const one of known) if (isMessage(turn, text.slice(0, end), one.text)) for (const id of one.names) found.add(id);
    return [turn, end];
  }));
  // A turn whose words the page shows otherwise (redacted, say) can begin with the words of another one. So while a name is
  // left that no turn answers to, one that repeats the words of another stays whole.
  const all = [...ids].every(id => found.has(id));
  const wordsOf = (turn: SavedTurn) => `${turn.label}\u0000${turn.text.slice(0, ends.get(turn))}`;
  const alike = Map.groupBy(page, wordsOf);
  return turn => (ends.get(turn) && (all || alike.get(wordsOf(turn))!.length === 1) ? ends.get(turn)! : turn.text.length);
}

/** The turns of a page and of the one that was to replace it when only a part of that one was written: what both have counts once. */
export function turnsOfBoth(a: SavedTurns, b: SavedTurns): SavedTurns {
  const left = [...a.turns];
  const more = b.turns.filter(turn => {
    const at = left.findIndex(one => same(one, turn));
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
  const turns = more.length ? [...a.turns, ...more].sort((x, y) => (x.timestamp < y.timestamp ? -1 : x.timestamp > y.timestamp ? 1 : 0)) : a.turns;
  return { ...a, ...b, turns, ownerKnown: a.ownerKnown && b.ownerKnown };
}

// ── Lining up the saved turns with the file's ────────────────────────────────

/** `free`: the file gives the message no time of its own. `chars`: its text without redaction marks. `omitted`: a note stands for the reply (libraries/session-mark.ts); for one of the file, `key` is what the reply said. `hidden`: what stands where `key` has a mark, in a chat with these `words` (`unmaskFormer`). */
interface Line { label: string; minute: number; free: boolean; key: string; chars: number; omitted: boolean; hidden?: readonly Piece[]; words?: Words }

/** Whether a page with these messages can be the only place that knows one of their secrets (`keepMarks`). */
export const holdsContextMarks = (messages: readonly TranscriptMessage[]) => messages.some(m => [...m.text.matchAll(MARK_RE)].some(mark => namedByContext(mark[1]!)));
/** Equal text this long, in one turn or in several in a row, is the same also where no time proves it. */
const TELLING_CHARS = 20;
/** Whether the start of a message tells which one it is. A login's mark says nothing of its words. */
const tells = (shown: string) => shown.replaceAll(USER_MARK, '').length >= TELLING_CHARS;
/** Above this many comparisons a stretch is lined up by its next equal turn only. */
const MAX_CELLS = 4_000_000;
/** A message shorter than this was never cut into continuation blocks. */
const CONTINUED_MIN_BYTES = 10_000;
/** More blocks of one message than this are not joined to find a secret in them. */
const MAX_BLOCKS = 12;

/** Where OpenClaw's chat.history cut a text (openclaw-gateway.ts). */
export const CUT_MARK = '\n...(truncated)...';
const OMITTED_KEY = LIBRARY_REPLY_WITHHELD.replace(/\s+/g, '');
const minuteOf = (timestamp: string) => Math.floor(Date.parse(timestamp) / 60_000);
function lineOf(label: string, timestamp: string, text: string, free = false): Line {
  const key = neutralizeOutsideText(text).replace(/\s+/g, '').replace(MARK_RE, '<REDACTED>');
  const omitted = key === OMITTED_KEY;
  return { label, minute: minuteOf(timestamp), free, key, omitted, chars: omitted ? 0 : key.replaceAll('<REDACTED>', '').length };
}

/** `fillWords` for a text known to be the marked one as a whole, whatever stands in the places of its marks. */
function fillWhole(marked: string, text: string): Filler[] | null {
  const pieces = marked.split(MARK_RE);
  if (pieces.length < 2 || !text.startsWith(pieces[0]!)) return null;
  let at = pieces[0]!.length;
  const fillers: Filler[] = [];
  for (let k = 1; k < pieces.length; k += 2) {
    const next = pieces[k + 1]!;
    const to = k + 2 >= pieces.length ? text.length - next.length : markEnd(text, at) || text.indexOf(next, at + 1);
    if (to <= at || to - at > MAX_SECRET_CHARS || !text.startsWith(next, to)) return null;
    fillers.push({ rule: pieces[k]!, from: at, to });
    at = to + next.length;
  }
  return fillers;
}

/** `fillWhole` on texts without their spaces, for a message longer than a part: the page does not show where its blocks were cut. */
function fillLong(marked: string, text: string): Filler[] | null {
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) if (!/\s/.test(text[i]!)) at.push(i);
  return fillWhole(marked, text.replace(/\s+/g, ''))?.map(f => ({ rule: f.rule, from: at[f.from]!, to: at[f.to - 1]! + 1 })) ?? null;
}

const isMark = (value: string) => value.startsWith('<REDACTED:');
/** A text with everything hidden that an earlier version hid, ordinary text too. */
const canonical = (text: string, words: Words) => piecesBefore(text, words).map(bare).join('');

/** `text` as an earlier version showed it, and where a stretch of that stands in `text`. */
function asShownBefore(text: string): { shown: string; within: (f: Filler) => Filler } {
  const pieces: Array<{ was?: string; from: number; to: number; at: number; end: number }> = [];
  let [shown, at] = ['', 0];
  for (const piece of maskedBefore(text, true)) {
    const start = shown.length;
    shown += piece.was ?? piece.text;
    pieces.push({ ...(piece.was ? { was: piece.was } : {}), from: at, to: at += piece.text.length, at: start, end: shown.length });
  }
  const first = (pos: number) => { const p = pieces.find(one => pos < one.end)!; return p.was ? p.from : p.from + pos - p.at; };
  const last = (pos: number) => { const p = pieces.find(one => pos <= one.end && pos > one.at)!; return p.was ? p.to : p.from + pos - p.at; };
  return { shown, within: f => ({ rule: f.rule, from: first(f.from), to: last(f.to) }) };
}
const pageText = (text: string) => neutralizeOutsideText(text).trimEnd();
const longerThanAPart = (text: string) => Buffer.byteLength(text, 'utf8') >= CONTINUED_MIN_BYTES;

/**
 * The file's messages, with the ones the page shows redacted redacted again: the page can be the only place left that knows
 * the secret. `redactAgain` (known-secrets.ts) has done this for every message its record knows, so only the redacted turns
 * it cannot explain are looked at here (`unexplained`): the ones an older version saved. A text the page shows word for
 * word is never touched. An address or name an older version masked is no secret: both texts are compared as that version
 * showed them, and it stays readable in the file's. A message is the page's when the archive's ledger names it (`onPage`), or when it has the page's
 * words around the mark, with one word in the mark's place, in the same minute. Without a time of its own it is the page's
 * when a long secret with a digit is there and, for a turn that is nothing but a mark, the next turn is the same too.
 */
function keepMarks(saved: readonly SavedTurn[], messages: readonly TranscriptMessage[], times: readonly string[], dated: boolean, unexplained: ReadonlySet<number>, words: Words, onPage?: readonly boolean[]): { messages: TranscriptMessage[]; masked: number } {
  if (!unexplained.size) return { messages: [...messages], masked: 0 };
  const idOf = (label: string, timestamp: string, text: string) => `${label}\u0000${dated ? minuteOf(timestamp) : ''}\u0000${stripped(text)}`;
  const wasOrdinary = (one: string, rule: string) => isOrdinaryMark(`<REDACTED:${rule}>`) && piecesBefore(one, words).every(piece => !piece.text || stoodFor({ text: `<REDACTED:${rule}>`, was: ORDINARY_MARK }, piece, words));
  const shown = new Set(saved.map(turn => idOf(turn.label, turn.timestamp, turn.text)));
  const inFile = new Map<string, number>();
  const exact = messages.map((m, i) => {
    const id = idOf(speakerLabel(m), times[i]!, m.text);
    if (shown.has(id)) inFile.set(id, (inFile.get(id) ?? 0) + 1);
    return shown.has(id);
  });
  // The marked turns the file does not have as the page has them. The blocks of a message longer than a part count as one.
  const open: Array<{ label: string; minute: number; text: string; words: number; long: boolean; next?: SavedTurn }> = [];
  const add = (turn: SavedTurn, text: string, long: boolean, next?: SavedTurn) =>
    open.push({ next, label: turn.label, minute: minuteOf(turn.timestamp), text: shownBefore(text, true), words: stripped(text.replace(MARK_RE, '')).length, long });
  for (let i = 0; i < saved.length; i++) {
    const turn = saved[i]!;
    if (unexplained.has(i)) {
      const id = idOf(turn.label, turn.timestamp, turn.text);
      const n = inFile.get(id) ?? 0;
      if (n) inFile.set(id, n - 1);
      else add(turn, pageText(turn.text), false, saved[i + 1]);
    }
    let whole = turn.text;
    let marked = unexplained.has(i);
    for (let end = i + 1; end < saved.length && end - i < MAX_BLOCKS && saved[end]!.label === turn.label && saved[end]!.timestamp === turn.timestamp; end++) {
      whole += `\n${saved[end]!.text}`;
      marked ||= unexplained.has(end);
      if (marked && longerThanAPart(whole)) add(turn, stripped(shownBefore(whole, true)), true);
    }
  }
  // The turn with the most words of its own first: a mark alone fits any message.
  open.sort((a, b) => b.words - a.words);
  let masked = 0;
  const out = messages.map((m, i) => {
    if (exact[i]) return m;
    const [label, minute, text] = [speakerLabel(m), minuteOf(times[i]!), pageText(m.text)];
    const { shown: before, within } = asShownBefore(text);
    const was = labelBefore(label, true);
    for (let k = 0; k < open.length; k++) {
      const turn = open[k]!;
      if ((turn.label !== label && turn.label !== was) || (dated && m.timestamp && turn.minute !== minute) || (turn.long && !longerThanAPart(text))) continue;
      const fillers = (turn.long ? fillLong(turn.text, before) : onPage?.[i] ? fillWhole(turn.text, before) : fillWords(turn.text, before))
        ?.filter(f => !(USER_MARK === `<REDACTED:${f.rule}>` && before.slice(f.from, f.to) === USER_MARK)).map(within).filter(f => !isMark(text.slice(f.from, f.to)) && !wasOrdinary(text.slice(f.from, f.to), f.rule));
      if (!fillers?.some(f => namedByContext(f.rule))) continue;
      const secret = (f: Filler) => { const value = text.slice(f.from, f.to); return value.length >= 16 && /\d/.test(value) && !/^https?:/.test(value); };
      const [next, after] = [turn.next, messages[i + 1]];
      const inPlace = () => turn.words > 0 || (next ? !!after && (stripped(next.text) === stripped(after.text) || fillWords(shownBefore(pageText(next.text), true), shownBefore(pageText(after.text), true)) !== null) : i === 0);
      if (!onPage?.[i] && !(fillers.every(f => namedByContext(f.rule)) && ((dated && turn.minute === minute) || ((!dated || !m.timestamp) && fillers.every(secret) && inPlace())))) continue;
      open.splice(k, 1);
      masked++;
      let [redacted, at] = ['', 0];
      for (const f of fillers) { redacted += `${text.slice(at, f.from)}<REDACTED:${f.rule}>`; at = f.to; }
      return { ...m, text: redacted + text.slice(at) };
    }
    return m;
  });
  return { messages: out, masked };
}

/** Whether gbrain recorded what it redacted in a turn (known-secrets.ts); `login` asks whether it also knows which logins the turn gave away. */
type Explains = (label: string, strippedText: string, login?: boolean) => boolean;

/** The saved turns with a redaction mark that `explains` (known-secrets.ts) does not know, the blocks of one message together too. */
function unexplainedTurns(saved: readonly SavedTurn[], explains: Explains): Set<number> {
  const out = new Set<number>();
  const known = new Set<number>();
  saved.forEach((turn, i) => {
    if (turn.text.includes('<REDACTED:')) out.add(i);
    let whole = '';
    let marked = false;
    for (let end = i; end < saved.length && end - i < MAX_BLOCKS && saved[end]!.label === turn.label && saved[end]!.timestamp === turn.timestamp; end++) {
      whole += stripped(saved[end]!.text);
      marked ||= saved[end]!.text.includes('<REDACTED:');
      if (marked && (end === i || longerThanAPart(whole)) && explains(turn.label, whole)) for (let k = i; k <= end; k++) known.add(k);
    }
  });
  for (const i of known) out.delete(i);
  return out;
}

/** Less than any number of turns with the same words. */
const STANDS_FOR = 2 ** -24;
/** More for a turn that shows a message's own links and words than for one that hides them. */
const SHOWS_THEM = 2 ** -20;
const sameKey = (saved: Line, now: Line) => saved.key === now.key && (!saved.hidden || allStoodFor(saved.hidden, now.hidden!, saved.words));
/** How surely a saved turn is this message of the file: 0 it is not, 10 the same words, 11 at the same time too. A page's note can stand for any reply of its time. */
function likeness(saved: Line, now: Line, dated: boolean): number {
  if (saved.label !== now.label || (!sameKey(saved, now) && !saved.omitted)) return 0;
  const time = saved.minute === now.minute ? 11 : !dated || now.free ? 10 : 0;
  const score = time && saved.hidden?.length && saved.hidden.every(({ text }, n) => text === now.hidden![n]?.text) ? time + SHOWS_THEM : time;
  return sameKey(saved, now) || now.omitted ? score : score && STANDS_FOR;
}

/** The pairs of the best common order of `a[a0..a1)` and `b[b0..b1)`, the latest where several are equally good. */
function alignStretch(a: readonly Line[], b: readonly Line[], dated: boolean, a0: number, a1: number, b0: number, b1: number, pairs: Array<[number, number]>): void {
  const n = a1 - a0;
  const m = b1 - b0;
  if (!n || !m) return;
  if (n * m > MAX_CELLS) {
    const found: Array<[number, number]> = [];
    let from = b1 - 1;
    for (let i = a1 - 1; i >= a0; i--) {
      let j = from;
      while (j >= b0 && !likeness(a[i]!, b[j]!, dated)) j--;
      if (j >= b0) { found.push([i, j]); from = j - 1; }
    }
    pairs.push(...found.reverse());
    return;
  }
  const width = m + 1;
  const best = new Float64Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const score = likeness(a[a0 + i]!, b[b0 + j]!, dated);
      best[i * width + j] = Math.max(best[(i + 1) * width + j]!, best[i * width + j + 1]!, score ? score + best[(i + 1) * width + j + 1]! : 0);
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (best[i * width + j] === best[(i + 1) * width + j]) i++;
    else if (best[i * width + j] === best[i * width + j + 1]) j++;
    else pairs.push([a0 + i++, b0 + j++]);
  }
}

/** The candidate pairs in one order. In a long chat, turns said once on both sides (at the same time, where the file has times) anchor the rest. */
function commonOrder(saved: readonly Line[], now: readonly Line[], dated: boolean): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  let start = 0;
  while (start < saved.length && start < now.length && likeness(saved[start]!, now[start]!, dated)) start++;
  // One or two equal first turns can as well be new ones after a shortened start.
  if (start < 3) start = 0;
  for (let k = 0; k < start; k++) pairs.push([k, k]);
  if ((saved.length - start) * (now.length - start) <= MAX_CELLS) { alignStretch(saved, now, dated, start, saved.length, start, now.length, pairs); return pairs; }
  const once = (lines: readonly Line[]) => {
    const at = new Map<string, number>();
    for (let i = start; i < lines.length; i++) { const id = `${lines[i]!.label}\u0000${lines[i]!.key}`; at.set(id, at.has(id) ? -1 : i); }
    return at;
  };
  const inNow = once(now);
  const candidates = [...once(saved)].flatMap(([id, i]): Array<[number, number]> => { const j = inNow.get(id); return i >= 0 && j !== undefined && j >= 0 && likeness(saved[i]!, now[j]!, dated) ? [[i, j]] : []; });
  // The longest run of anchors in one order on both sides (patience sorting over the file's positions).
  const tails: number[] = [];
  const previous = candidates.map(() => -1);
  candidates.forEach(([, j], k) => {
    let low = 0;
    let high = tails.length;
    while (low < high) { const mid = (low + high) >> 1; if (candidates[tails[mid]!]![1] < j) low = mid + 1; else high = mid; }
    if (low) previous[k] = tails[low - 1]!;
    tails[low] = k;
  });
  const anchors: Array<[number, number]> = [];
  for (let k = tails[tails.length - 1] ?? -1; k >= 0; k = previous[k]!) anchors.unshift(candidates[k]!);
  let [i, j] = [start, start];
  for (const [ai, aj] of [...anchors, [saved.length, now.length] as [number, number]]) {
    alignStretch(saved, now, dated, i, ai, j, aj, pairs);
    if (ai < saved.length) pairs.push([ai, aj]);
    [i, j] = [ai + 1, aj + 1];
  }
  return pairs;
}

/** Which saved turn is which message of the file, in order. */
function align(saved: readonly Line[], now: readonly Line[], texts: { saved: (i: number) => string; now: (j: number) => string }, dated: boolean): Array<[number, number]> {
  // Without times: the file begins with everything the page has, so nothing was cut.
  if (!dated && saved.length <= now.length && saved.every((s, i) => likeness(s, now[i]!, dated))) return saved.map((_, i) => [i, i]);
  const pairs: Array<[number, number]> = [];
  const found = commonOrder(saved, now, dated);
  // Nothing in the file is new, and it ends where the page ends: importing it once more adds nothing.
  if (found.length === now.length && found[found.length - 1]![0] === saved.length - 1 && saved[saved.length - 1]!.minute === now[now.length - 1]!.minute) pairs.push(...found.splice(0));
  for (let from = 0, to = 0; from < found.length; from = to) {
    to = from + 1;
    while (to < found.length && found[to]![0] === found[to - 1]![0] + 1 && found[to]![1] === found[to - 1]![1] + 1) to++;
    const run = found.slice(from, to);
    if (run.reduce((n, [i]) => n + saved[i]!.chars, 0) >= TELLING_CHARS
      || (dated && run.some(([i, j]) => likeness(saved[i]!, now[j]!, dated) >= 11))) pairs.push(...run);
  }
  const sameTime = (i: number, j: number) => !dated || now[j]!.free || saved[i]!.minute === now[j]!.minute;
  // Between two turns both sides have, as many turns on each side with the same words are the same turns, also when their
  // times moved or a redaction rule of then no longer applies.
  const out: Array<[number, number]> = [];
  let [i, j] = [0, 0];
  for (const [pi, pj] of [...pairs, [saved.length, now.length] as [number, number]]) {
    const one = (k: number) => {
      const [was, is] = [saved[i + k]!, now[j + k]!];
      if (was.label !== is.label) return false;
      if (sameKey(was, is) || (was.omitted && sameTime(i + k, j + k))) return true;
      // The user may have removed the pattern since; it can have matched several words.
      const text = texts.now(j + k);
      if (!was.chars || !sameTime(i + k, j + k) || !texts.saved(i + k).includes('<REDACTED:user-pattern>')) return false;
      const around = was.key.split('<REDACTED>');
      return fillWords(texts.saved(i + k), text) !== null || (was.chars >= TELLING_CHARS && is.key.length >= was.chars
        && is.key.startsWith(around[0]!) && is.key.endsWith(around[around.length - 1]!));
    };
    const rows = Array.from({ length: pi - i }, (_, k) => k);
    if (i > 0 && pi < saved.length && rows.length && rows.length === pj - j && rows.every(one)) out.push(...rows.map((k): [number, number] => [i + k, j + k]));
    if (pi < saved.length) out.push([pi, pj]);
    [i, j] = [pi + 1, pj + 1];
  }
  return out;
}

interface Kept { turn: SavedTurn }
interface Merge {
  entries: Array<{ now: number; text?: string } | Kept>;
  kept: number;
  /** Messages written with the page's redaction instead of the file's text. */
  restored: number;
  removed: number;
  added: number;
  /** Saved turns the file now holds with more text. */
  grown: number;
}

function merge(saved: readonly SavedTurn[], messages: readonly TranscriptMessage[], times: readonly string[], filtered: ReadonlyArray<{ message: TranscriptMessage; onPage: boolean }>, dated: boolean, hidden: ReadonlyArray<readonly string[]>, words: Words): Merge {
  const gone = filtered.map(({ message: m, onPage }) => ({ ...lineOf(speakerLabel(m), m.timestamp, m.text), onPage, text: pageText(m.text), was: stripped(canonical(pageText(m.text), words)), hidden: hiddenBefore(pageText(m.text), words) }));
  // One without a time names a saved turn for certain only when the ledger has it.
  const names = (g: typeof gone[number], line: Line, { text }: SavedTurn) => g.label === line.label && (g.key === line.key || (g.was === stripped(canonical(text, words)) && allStoodFor(hiddenBefore(text, words), g.hidden, words))) && (g.minute === line.minute || (Number.isNaN(g.minute) && g.onPage));
  const old = saved.map(turn => lineOf(turn.label, turn.timestamp, turn.text));
  const marked = saved.filter(turn => turn.text.includes('<REDACTED:'));
  // What an omitted reply said, as the page shows it if it does.
  const said = messages.map((m, i) => {
    const label = speakerLabel(m);
    const shown = hidden[i]!.map(text => marked.find(turn => turn.label === label && fillWords(pageText(turn.text), pageText(text)))?.text ?? text);
    return shown.find(text => { const { key } = lineOf(label, '', text); return old.some(line => line.label === label && line.key === key); }) ?? shown[shown.length - 1] ?? m.text;
  });
  const now = messages.map((m, i): Line => ({ ...lineOf(speakerLabel(m), times[i]!, said[i]!, !m.timestamp), omitted: hidden[i]!.length > 0 }));
  const pairs = align(old, now, { saved: i => pageText(saved[i]!.text), now: j => pageText(said[j]!) }, dated);
  const out: Merge = { entries: [], kept: 0, restored: 0, removed: 0, added: messages.length - pairs.length, grown: 0 };
  // Two long messages of a minute can begin the same but for their spaces, so a shortened copy stands for its exact words only.
  const takenBack = (i: number) => {
    const at = gone.findIndex(g => names(g, old[i]!, saved[i]!) && (!g.text.includes(CUT_MARK) || g.text === saved[i]!.text.trimEnd()));
    if (at < 0) return false;
    gone.splice(at, 1);
    out.removed++;
    return true;
  };
  const pair = (s: number, n: number) => {
    // The page still has the reply that the file's note stands for.
    if (now[n]!.omitted && !old[s]!.omitted) out.kept++;
    else if (old[s]!.key !== now[n]!.key && !old[s]!.omitted) out.restored++;
    else { if (old[s]!.omitted && !now[n]!.omitted) out.grown++; out.entries.push({ now: n }); return; }
    out.entries.push({ now: n, text: saved[s]!.text });
  };
  let i = 0;
  let j = 0;
  for (const [pi, pj] of [...pairs, [saved.length, messages.length] as [number, number]]) {
    const missing: number[] = [];
    for (; i < pi; i++) if (!takenBack(i)) missing.push(i);
    // A message still being written was saved with its text so far. It keeps its time; one of another time, or without one, is another message.
    const at = missing[missing.length - 1];
    const next = j < pj ? now[j]! : undefined;
    if (at !== undefined && next && old[at]!.label === next.label && old[at]!.key && next.key.startsWith(old[at]!.key)) {
      const sameMinute = dated && !next.free && old[at]!.minute === next.minute;
      if (old[at]!.chars >= TELLING_CHARS && sameMinute && (at === saved.length - 1 || missing.length === 1)) {
        for (const k of missing.slice(0, -1)) out.entries.push({ turn: saved[k]! });
        out.kept += missing.length - 1;
        out.added--;
        if (next.omitted) out.kept++;
        else if (old[at]!.key !== next.key) out.grown++;
        out.entries.push({ now: j++, ...(next.omitted ? { text: saved[at]!.text } : {}) });
        missing.length = 0;
      }
    }
    out.kept += missing.length;
    // Between two turns both sides have, a message goes first only when the file dates it before the saved one.
    while (missing.length || j < pj) {
      if (missing.length && (j >= pj || !dated || !(now[j]!.minute < old[missing[0]!]!.minute))) out.entries.push({ turn: saved[missing.shift()!]! });
      else out.entries.push({ now: j++ });
    }
    if (pi === saved.length) break;
    pair(pi, pj);
    [i, j] = [pi + 1, pj + 1];
  }
  return out;
}

/** The start of `text` with this many characters that are not spaces. */
function startOf(text: string, chars: number): string {
  let end = 0;
  for (let left = chars; left && end < text.length; end++) if (!/\s/.test(text[end]!)) left--;
  return text.slice(0, end);
}

/**
 * The saved turns with what an earlier version took for a secret, taken from the file's own message: names, addresses, links
 * and words. Only a turn that is that message as it was shown then: a mark of the user's own pattern, or one the file no
 * longer explains, stays, and so does a turn that shows another link, word or address than the file's.
 */
function unmaskFormer(saved: readonly SavedTurn[], messages: readonly TranscriptMessage[], times: readonly string[], dated: boolean, words: Words): SavedTurn[] {
  const out = [...saved];
  if (!saved.some(turn => hasFormerMark(turn.text) || turn.label.includes(LABEL_MARK))) return out;
  const read = (one: string) => {
    const text = pageText(one);
    const pieces = piecesBefore(text, words);
    return { text: stripped(text), pieces, key: stripped(pieces.map(bare).join('')), hidden: pieces.filter(piece => piece.was), taken: false };
  };
  const file = messages.map((m, i) => ({ ...read(m.text), label: speakerLabel(m), minute: minuteOf(times[i]!), long: longerThanAPart(m.text) }));
  const turns = saved.map(turn => read(turn.text));
  const cut = (pieces: ReturnType<typeof maskedBefore>, from: number, to: number) => {
    let [text, at] = ['', 0];
    for (const piece of pieces) {
      const length = stripped(bare(piece)).length;
      const [a, b] = [Math.max(from - at, 0), Math.min(to - at, length)];
      if (piece.was ? a === 0 && b === length : a < b) text += piece.was ? piece.text : piece.text.slice(startOf(piece.text, a).length, b === length ? undefined : startOf(piece.text, b).length);
      else if (!length && at > from && at < to) text += piece.text;
      at += length;
    }
    return text.trim();
  };
  const same = (turn: SavedTurn, message: typeof file[number]) => (message.label === turn.label || labelBefore(message.label, true) === turn.label) && (!dated || message.minute === minuteOf(turn.timestamp));
  const starts = (i: number, message: typeof file[number], from = 0) => allStoodFor(turns[i]!.hidden, message.hidden.slice(from, from + turns[i]!.hidden.length), words);
  const unmask = (k: number, message: typeof file[number], from: number, to: number) => {
    out[k] = { ...saved[k]!, label: message.label, ...(turns[k]!.hidden.some(({ text }) => text.includes('<REDACTED:')) ? { text: cut(message.pieces, from, to) } : {}) };
  };
  // In the order of the chat first: of several that read the same then, each gets its own.
  const lines = (list: typeof turns, label: (i: number) => string, time: (i: number) => string, free: (i: number) => boolean) => list.map((one, i): Line => ({ ...lineOf(label(i), time(i), one.key, free(i)), hidden: one.hidden, words }));
  const paired = new Map(align(lines(turns, i => saved[i]!.label, i => saved[i]!.timestamp, () => false), lines(file, i => file[i]!.label, i => times[i]!, i => !messages[i]!.timestamp), { saved: i => turns[i]!.key, now: i => file[i]!.key }, dated)
    .filter(([i, at]) => turns[i]!.key === file[at]!.key));
  for (const [i, at] of paired) {
    file[at]!.taken = true;
    unmask(i, file[at]!, 0, turns[i]!.key.length);
  }
  for (let i = 0; i < saved.length; i++) {
    if (paired.has(i)) continue;
    const turn = saved[i]!;
    // Who a masked address was is only sure where the words stand at their place in the chat.
    const inPlace = (at: number) => dated || !turn.label.includes(LABEL_MARK) || (saved.length === 1 && file.length === 1)
      || [-1, 1].some(step => file[at + step] && file[at + step]!.key === turns[i + step]?.key);
    const whole = file.filter((message, at) => !message.taken && message.key === turns[i]!.key && same(turn, message) && allStoodFor(turns[i]!.hidden, message.hidden, words) && inPlace(at));
    let message = whole.find(one => one.text === turns[i]!.text) ?? whole[0];
    let end = i + 1;
    if (message) {
      // With fewer of them in the file than on the page, which one is gone can't be told.
      if (message.text !== turns[i]!.text && whole.length < saved.slice(i).filter((other, k) => !paired.has(i + k) && turns[i + k]!.key === turns[i]!.key && other.label === turn.label && (!dated || minuteOf(other.timestamp) === minuteOf(turn.timestamp))).length) continue;
    } else {
      let text = turns[i]!.key;
      if (turns[i]!.text.replace(MARK_RE, '').length < TELLING_CHARS) continue;
      const found = file.filter(other => !other.taken && same(turn, other) && other.key.startsWith(text) && starts(i, other) && (other.long || !turn.label.includes(LABEL_MARK)));
      if (found.length !== 1) continue;
      message = found[0]!;
      for (let hidden = turns[i]!.hidden.length; end < saved.length && !paired.has(end) && saved[end]!.label === turn.label && saved[end]!.timestamp === turn.timestamp && message.key.startsWith(text + turns[end]!.key) && starts(end, message, hidden); end++) {
        text += turns[end]!.key;
        hidden += turns[end]!.hidden.length;
      }
      // A message that went on is the last one of those that read the same.
      if (text !== message.key && turns.some((other, k) => k >= end && !paired.has(k) && other.key === turns[i]!.key && same(saved[k]!, message!))) continue;
    }
    message.taken = true;
    let at = 0;
    for (let k = i; k < end; k++) {
      const next = at + turns[k]!.key.length;
      unmask(k, message, at, next);
      at = next;
    }
    i = end - 1;
  }
  return out;
}

/** A message too long for its page was saved as blocks that repeat its anchor: joined again when the file holds the whole or, for the page's last message, more, or names it as taken back. */
function joinContinued(saved: readonly SavedTurn[], messages: readonly TranscriptMessage[]): SavedTurn[] {
  const whole = messages.filter(m => longerThanAPart(m.text)).map(m => ({ label: speakerLabel(m), key: stripped(m.text), text: m.text }));
  if (!whole.length) return [...saved];
  const out: SavedTurn[] = [];
  for (let i = 0; i < saved.length; i++) {
    const first = saved[i]!;
    let text = stripped(first.text);
    let end = i;
    let left = whole.filter(m => m.label === first.label && m.key.startsWith(text));
    let found: string | undefined;
    for (let k = i + 1; found === undefined && left.length && k < saved.length && saved[k]!.label === first.label && saved[k]!.timestamp === first.timestamp; k++) {
      text += stripped(saved[k]!.text);
      left = left.filter(m => m.key.startsWith(text));
      const now = left.find(m => m.key === text) ?? (k === saved.length - 1 ? left[0] : undefined);
      found = now && startOf(neutralizeOutsideText(now.text), text.length);
      end = k;
    }
    out.push(found !== undefined ? { ...first, text: found } : first);
    if (found !== undefined) i = end;
  }
  return out;
}

export interface KeptSession {
  redacted: RedactedSession;
  /** Per message: its index in the session it came from, or -1 for a turn only the page still had. */
  origin: number[];
  /** Turns only the page still had. */
  kept: number;
  /** Turns of the file the page did not have, or not in full. */
  added: number;
  /** Saved turns the adapter names as taken back. */
  removed: number;
  /** The page hides a login that nothing records (`hasLostLogin`), or can hide one (`Unread`). */
  lost: boolean;
}

/** A page saved before #12768 shows a teammate's message under `User`: such a turn goes by the label it has now, unless the user typed the same words. */
function relabelRelayed(saved: readonly SavedTurn[], now: readonly TranscriptMessage[]): SavedTurn[] {
  const typed = new Set(now.filter(m => m.role === 'user' && !m.fromAgent).map(m => stripped(pageText(m.text))));
  return saved.map(turn => (turn.label === 'User' && isRelayedMessageText(turn.text) && !typed.has(stripped(turn.text)) ? { ...turn, label: OTHER_AGENT_SPEAKER } : turn));
}

/** Whether the page already has these messages, word for word. */
export const sameWords = (saved: SavedTurns, messages: readonly TranscriptMessage[]) =>
  saved.turns.map(turn => stripped(turn.text)).join('') === messages.map(m => stripped(m.text)).join('')
  && [...new Set(saved.turns.map(turn => turn.label))].sort().join('\n') === [...new Set(messages.map(speakerLabel))].sort().join('\n');

/** The place after the saved turn or turns at `at` when they show this text, else 0. A redacted turn shows any text with its words around the mark. */
export function shownUntil(turns: readonly SavedTurn[], at: number, text: string): number {
  const words = stripped(pageText(text));
  let shown = '';
  for (let end = at; end < turns.length && end - at < MAX_BLOCKS && turns[end]!.label === turns[at]!.label; end++) {
    shown += stripped(turns[end]!.text);
    if (shown === words || fillWhole(shown, words)) return end + 1;
    if (shown.length > words.length && !shown.includes('<REDACTED:')) break;
  }
  return 0;
}

/**
 * What a page of an earlier version can hide when a message the chat lost is on no page: `place`, a login where the page has a
 * mark; `all`, one that is said anywhere, in a brain that was built again from its pages.
 */
export type Unread = 'place' | 'all';

/** The turns with a login's mark that no record knows, if there are any. `hides`: whether a turn has one; the rust-next archive asks for whole ones alone. */
export const openMarks = (saved: readonly SavedTurn[], explains: Explains, hides = (text: string) => text.includes(USER_MARK)) => {
  const open = unexplainedTurns(saved, (label, text) => explains(label, text, true));
  return [...open].some(i => hides(saved[i]!.text)) ? open : undefined;
};

/** Per turn of the page: whether the file has no message that reads the same. `byKey`: the words of the file's messages. `partly`: as in `maskedBefore`. */
export function goneFrom(saved: readonly SavedTurn[], messages: readonly TranscriptMessage[], dated: boolean, partly = false): { gone: boolean[]; byKey: ReadonlyMap<string, number[]>; keys: string[] } {
  const file = messages.map(m => ({ label: speakerLabel(m), minute: m.timestamp && dated ? minuteOf(m.timestamp) : undefined, key: stripped(shownBefore(pageText(m.text), partly)), text: shownBefore(pageText(m.text), partly), long: longerThanAPart(m.text) }));
  const keys = saved.map(turn => stripped(shownBefore(turn.text, partly)));
  // A secret that only another message named can stand in the clear in the file now, but may not be one of the addresses.
  const fills = (fillers: Filler[] | null, text: string) => fillers?.every(f => `<REDACTED:${f.rule}>` === USER_MARK || !text.slice(f.from, f.to).includes(USER_MARK)) === true;
  /** The first of the turns up to `i` that together show the message; -1 when none do. */
  const startOfTurns = (i: number, message: typeof file[number]) => {
    const turn = saved[i]!;
    if ((message.label !== turn.label && labelBefore(message.label, partly) !== turn.label) || (message.minute !== undefined && message.minute !== minuteOf(turn.timestamp))) return -1;
    const last = i === saved.length - 1;
    let shown = '';
    for (let from = i; from >= 0 && saved[from]!.label === turn.label && saved[from]!.timestamp === turn.timestamp && (from === i || message.long); from--) {
      shown = keys[from]! + shown;
      if (shown === message.key || (last && tells(shown) && message.key.startsWith(shown)) || (shown.replaceAll(USER_MARK, '').includes('<REDACTED:') && (message.long ? fills(fillWhole(shown, message.key), message.key) : fills(fillWords(shownBefore(turn.text, partly), message.text), message.text)))) return from;
      if (shown.length > message.key.length && !shown.replaceAll(USER_MARK, '').includes('<REDACTED:')) break;
    }
    return -1;
  };
  const byKey = Map.groupBy(file.keys(), at => (file[at]!.long ? '' : file[at]!.key));
  // A turn that shows a message whole has its words; the last one can show its start, and a secret stands for any words.
  const candidates = (i: number) => (i === saved.length - 1 || keys[i]!.replaceAll(USER_MARK, '').includes('<REDACTED:') ? [...file.keys()] : [...new Set([...(byKey.get('') ?? []), ...(byKey.get(keys[i]!) ?? [])])].sort((a, b) => a - b));
  // From the end, in order: a turn with the same words as a later message is not that one.
  const gone = saved.map(() => true);
  let left = file.length;
  for (let i = saved.length - 1; i >= 0; i--) for (const at of candidates(i).reverse()) {
    const from = at < left ? startOfTurns(i, file[at]!) : -1;
    if (from < 0) continue;
    gone.fill(false, from, i + 1);
    [left, i] = [at, from];
    break;
  }
  return { gone, byKey, keys };
}

/**
 * Whether the page hides a login that a message the chat no longer has gave away, and gbrain has no record of it: on a page
 * of an earlier version, which masked every address, or in a brain that was built again. Which of the addresses it was can't
 * be told then. Only a message counts that would hide the login elsewhere if the chat still had it: `reset the password of
 * ADDRESS?` does not. Never asked of a chat with a complete record (known-secrets.ts).
 */
export function hasLostLogin(saved: readonly SavedTurn[], messages: readonly TranscriptMessage[], dated: boolean, explains: Explains, above = ''): boolean {
  const open = openMarks(saved, explains, hidesName);
  if (!open) return false;
  const { gone, byKey, keys } = goneFrom(saved, messages, dated, true);
  return saved.some((turn, i) => {
    // Known, and by itself: no message of the file reads the same now.
    if (!open.has(i) && !byKey.has(keys[i]!)) return false;
    const text = withNamesHidden(turn.text);
    const itself = namesLogin(text, USER_MARK);
    // A key with a vendor's own format is no login with the shape of an address.
    if (gone[i] && (itself || [...turn.text.matchAll(MARK_RE)].some(mark => namedByContext(mark[1]!)))) return true;
    // `pw:` in one message and the password alone in the next.
    return !itself && (gone[i] || gone[i - 1] === true) && namesLogin(text, USER_MARK, aboveNext(saved[i - 1]?.text ?? above));
  });
}
/** Every address as the earlier version showed it, but for those the pages show as they are. `place`: only in a message the pages show with a mark, `dated` at the same time. */
export function asBefore(redacted: RedactedSession, saved: readonly SavedTurn[], place?: { dated: boolean }): RedactedSession {
  const shown = new Set(saved.flatMap(turn => maskedBefore(turn.text, !!redacted.besideLabel).flatMap(piece => (piece.was ? [piece.text] : []))));
  const masked = (text: string) => maskedBefore(text, !!redacted.besideLabel).map(piece => (piece.was && isAddressShape(piece.text) && !shown.has(piece.text) ? piece.was : piece.text)).join('');
  const { meta, messages } = redacted.session;
  if (place) {
    const was = (text: string) => stripped(canonical(text, redacted.besideLabel));
    const keys = saved.map(turn => was(turn.text));
    // The page gives a message without a time the one before it.
    const turns = new Set(saved.flatMap((turn, i) => (hidesName(turn.text) ? [` ${keys[i]}`, ...(place.dated ? [`${minuteOf(turn.timestamp)} ${keys[i]}`] : [])] : [])));
    const whole = keys.join('');
    // The page's last message can have grown since: it was saved with its text so far.
    const last = saved.at(-1);
    const start = last && hidesName(last.text) && tells(keys.at(-1)!) ? `${place.dated ? minuteOf(last.timestamp) : ''} ${keys.at(-1)}` : undefined;
    const again = (m: TranscriptMessage) => {
      const text = masked(m.text);
      if (text === m.text) return m;
      const key = was(pageText(m.text));
      const now = `${place.dated && m.timestamp ? minuteOf(m.timestamp) : ''} ${key}`;
      return turns.has(now) || (start !== undefined && now.startsWith(start)) || (longerThanAPart(m.text) && whole.includes(key)) ? { ...m, text } : m;
    };
    return { ...redacted, session: { meta, messages: messages.map(again) } };
  }
  return { ...redacted, session: {
    meta: { ...meta, ...(meta.title ? { title: masked(meta.title) } : {}), ...(meta.raw ? { raw: Object.fromEntries(Object.entries(meta.raw).map(([key, value]) => [key, typeof value === 'string' ? masked(value) : value])) } : {}) },
    messages: messages.map(m => ({ ...m, text: masked(m.text) })),
  } };
}

/**
 * The session to write: the file's messages with the saved turns it no longer holds. Null when it holds every one of
 * them, so the page is rendered from the file alone, as before. `only` are the message indexes of the page when the
 * session has more than one (the archive's days). `known` tells whether a message is on the page for certain (the
 * archive's ledger), `explains` whether gbrain recorded a redacted turn (known-secrets.ts), `unread` that the chat lost a
 * message no page can tell, `elsewhere` the turns of other pages that hide a login the chat lost, `dayBefore` the last
 * turn of the page before this one, when the chat lost a message there.
 */
export function keepSavedTurns(saved: SavedTurns, session: ParsedSession, plain: RedactedSession, redactPlain: (session: ParsedSession) => RedactedSession,
  { only, known, explains = () => false, unread, elsewhere = [], dayBefore = [] }: { only?: readonly number[]; known?: (message: TranscriptMessage) => boolean; explains?: Explains; unread?: Unread; elsewhere?: readonly SavedTurn[]; dayBefore?: readonly SavedTurn[] } = {}): KeptSession | null {
  const dated = fileHasTimes(session);
  const own = relabelRelayed(saved.turns, session.messages);
  const maybe = unread && openMarks(own, explains, hidesName) ? unread : undefined;
  const everywhere = elsewhere.length > 0 || maybe === 'all' || hasLostLogin([...dayBefore, ...own], plain.session.messages, dated, explains, plain.session.messages[(only?.[0] ?? 0) - 1]?.text);
  const lost = everywhere || maybe !== undefined;
  const pages = [...saved.turns, ...elsewhere];
  const before = (one: RedactedSession) => (lost ? asBefore(one, pages, everywhere ? undefined : { dated }) : one);
  const redacted = before(plain);
  const pick = (r: RedactedSession, from = 0) => (only ?? r.session.messages.slice(from).map((_, i) => i)).map(i => r.session.messages[from + i]!);
  // As the renderer dates them: a message without a time carries the one before it.
  const timesOf = (messages: readonly TranscriptMessage[]) => {
    let last = (only ? undefined : session.meta.startedAt) || messages.find(m => m.timestamp)?.timestamp || '';
    return messages.map(m => last = m.timestamp || last);
  };
  const mine = pick(redacted);
  const times = timesOf(mine);
  const hidden = (only ?? session.messages.map((_, i) => i)).map(i => leftOutWords(session.messages[i]!));
  const said = (messages: readonly TranscriptMessage[]) => messages.flatMap((m, i) => (hidden[i]?.length ? hidden[i].map(text => ({ ...m, text })) : [m]));
  const words = plain.besideLabel;
  const turns = joinContinued(unmaskFormer(relabelRelayed(saved.turns, [...mine, ...session.messages]), mine, times, dated, words), said(mine));
  const onPage = known && (only ?? session.messages.map((_, i) => i)).map(i => known(session.messages[i]!));
  const unexplained = unexplainedTurns(turns, explains);
  const safe = keepMarks(turns, mine, times, dated, unexplained, words, onPage);
  const first = merge(turns, safe.messages, times, [], dated, hidden, words);
  if (!first.kept && !first.restored && !safe.masked && !lost) return null;
  // One redaction over the saved turns, what was taken back and the file: a secret any of them names is removed from all.
  const roles = new Map<string, TranscriptMessage['role']>();
  for (const m of session.messages) { const label = speakerLabel(m); roles.set(label, roles.get(label) === 'assistant' ? 'assistant' : m.role); }
  const roleOf = (label: string) => roles.get(label) ?? (label === 'User' || label === OTHER_AGENT_SPEAKER ? 'user' : 'assistant');
  // A turn without a speaker's name shows its role, which no redaction rule applies to.
  const named = new Set(session.messages.map(m => m.speaker));
  const speakerOf = (label: string) => (!named.has(label) && label === (roleOf(label) === 'user' ? 'User' : 'Assistant') ? {} : { speaker: label, ...(label === OTHER_AGENT_SPEAKER ? { fromAgent: true as const } : {}) });
  const stop: TranscriptMessage = { role: 'assistant', timestamp: '', text: '' };
  const removed = filteredMessages(session);
  const lead: TranscriptMessage[] = [
    ...turns.map((turn): TranscriptMessage => ({ role: roleOf(turn.label), ...speakerOf(turn.label), timestamp: turn.timestamp, text: turn.text })), stop,
    ...removed.flatMap(m => [m, stop]),
  ];
  const joined: ParsedSession = { meta: session.meta, messages: [...lead, ...session.messages] };
  setScanOnlyTurns(joined, scanOnlyTurns(session) ?? new Map());
  setLoginsKnown(joined, loginsKnown(session));
  const all = before(redactPlain(joined));
  const redactedTurns = turns.map((turn, i): SavedTurn => {
    const label = speakerLabel(all.session.messages[i]!);
    if (!roles.has(label)) roles.set(label, roleOf(turn.label));
    return { ...turn, label, text: all.session.messages[i]!.text };
  });
  const file = keepMarks(redactedTurns, pick(all, lead.length), times, dated, unexplained, words, onPage);
  const taken = removed.map((_, i) => all.session.messages[turns.length + 1 + 2 * i]!);
  const filtered = keepMarks(redactedTurns, taken, taken.map(m => m.timestamp || saved.turns[0]!.timestamp), dated, unexplained, words).messages;
  const now = file.messages;
  // Again, now that a message hidden beside its speaker's masked address has the page's words.
  const merged = merge(joinContinued(unmaskFormer(redactedTurns, now, times, dated, words), [...said(now), ...filtered]), now, times, filtered.map((message, i) => ({ message, onPage: known?.(removed[i]!) === true })), dated, hidden, words);
  if (!merged.kept && !merged.restored && !file.masked && !lost) return null;
  const messages: TranscriptMessage[] = [];
  const origin: number[] = [];
  const flags: boolean[] = [];
  for (const entry of merged.entries) {
    if ('turn' in entry) {
      const { label, timestamp, text } = entry.turn;
      messages.push({ role: roleOf(label), timestamp, text, ...speakerOf(label) });
      origin.push(-1);
    } else {
      const message = now[entry.now]!;
      messages.push(entry.text === undefined ? message : { ...message, text: withFormer(entry.text, message.text, words) });
      origin.push(only ? only[entry.now]! : entry.now);
    }
    flags.push(IMPERATIVE_RES.some(re => re.test(messages[messages.length - 1]!.text)));
  }
  const { ownerBasis, ...meta } = all.session.meta;
  return {
    redacted: {
      session: { meta: ownerBasis && (saved.ownerKnown || !merged.kept) ? { ...meta, ownerBasis } : meta, messages },
      redactionCount: redacted.redactionCount, imperativesFlagged: flags.filter(Boolean).length, imperativeFlags: flags,
      ...(all.echoValues ? { echoValues: all.echoValues } : {}), ...(words ? { besideLabel: words } : {}),
    },
    origin, kept: merged.kept, added: merged.added + merged.grown, removed: merged.removed, lost,
  };
}
