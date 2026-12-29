/**
 * #13335: the one rule for every step that learns from a saved session page. The page keeps a paste with its tags
 * (reading and search need it), but a paste is someone else's words (pasted-content.ts), so the chronicle,
 * propose_takes, extract_atoms and conversation facts read the page through this module: pastes are taken out of every
 * turn but the assistant's, turn by turn, so an unclosed paste ends with its message and an assistant reply that
 * mentions the tag is untouched. A page without a paste is returned byte-identical.
 *
 * A session stored as part pages (render.ts) can carry one long paste over several of them, so a later part may hold a
 * piece of a paste with no opening tag. `pasteCarriedInto` reads that from the parts before it.
 *
 * Dream synthesis keeps the paste as a source of ideas (#5812) and only needs to know where it is: `pastedSpans`.
 */
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { readSummaryBody } from '../conversation-parser/body.ts';
import { MESSAGE_ANCHOR_RE } from '../outside-content.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { bodyBlocks } from '../page-body/segment-blocks.ts';
import { pasteContinuationEnd, splitPastedContent } from './pasted-content.ts';

const OPEN = '<pasted_content';
const CLOSE = '</pasted_content';
const PART_SLUG_RE = /^(.+)-p(\d+)$/;
/** A part repeats at most one whole message before the piece it continues (render.ts drops split messages from the overlap). */
const CARRY_POSITIONS = 2;

const isAssistant = (speaker: string) => speaker.trim().toLowerCase() === 'assistant';

/**
 * A page that starts inside a message an earlier part began: which of its messages continues it, and that message's text
 * so far. `text` is the message on this page, by which `carryInWindow` finds it.
 */
export interface PasteCarry { at: number; before: string; text?: string }

/** The carry for the messages of a page's newest window: null unless the message it continues is one of them. */
export function carryInWindow(carry: PasteCarry | null, messages: ReadonlyArray<{ speaker: string; text: string }>): PasteCarry | null {
  const bare = (text: string) => text.replace(/\s+/g, '');
  const at = carry ? messages.slice(0, carry.at + 1).findIndex(m => !isAssistant(m.speaker) && bare(m.text) === bare(carry.text ?? '')) : -1;
  return at < 0 ? null : { ...carry!, at };
}

/** Two pieces of one message as one text. Storage and the message parser drop the space of a tag cut before its id. */
const joinPieces = (before: string, text: string) => /<\/?pasted_content$/.test(before) && /^id=/.test(text) ? `${before} ${text}` : before + text;

/** What was typed in `text`, the next part of a message that so far reads `before`: a paste or a tag may run over the cut. */
function typedAfter(before: string, text: string): string {
  const typed = splitPastedContent(joinPieces(before, text)).text;
  if (!before) return typed;
  const earlier = splitPastedContent(before).text;
  let shared = 0;
  while (shared < earlier.length && earlier[shared] === typed[shared]) shared++;
  return typed.slice(shared);
}

/**
 * Reads one page's messages in order and returns what each speaker typed: the message text itself when it holds no
 * paste. An unclosed paste ends with its message, because render.ts never puts two pieces of one message on a page.
 */
export function typedTurnReader(carry: PasteCarry | null = null): (speaker: string, text: string) => string {
  let position = 0;
  return (speaker, text) => {
    const at = position++;
    const before = carry && at === carry.at ? carry.before : '';
    if (isAssistant(speaker)) return text;
    const typed = typedAfter(before, text);
    return typed === text ? text : typed.trim();
  };
}

/** Where a message starts in a body. `key` is its label and time, which every piece of a split message repeats. */
interface TurnStart { at: number; textAt: number; speaker: string; key: string }
interface TurnBlock { anchor: string; key: string; speaker: string; text: string; trailing: string; own: string }

const OWN_SECTION_RE = /^(?:#{1,6} [^\n]*\n\s*)?<!-{2,3} gbrain:(?:facts|takes):begin/gm;

/** `text` up to a Facts or Takes section gbrain wrote after the message, which an unclosed paste must not swallow. One inside a closed paste is part of the paste. */
function beforeOwnSection(text: string): string {
  for (const { index } of text.matchAll(OWN_SECTION_RE)) {
    if (!text.includes(CLOSE, index) || splitPastedContent(text.slice(0, index)).tail === null) return text.slice(0, index);
  }
  return text;
}

function turnStarts(body: string): TurnStart[] {
  const starts: TurnStart[] = [];
  let at = 0;
  for (const line of body.split('\n')) {
    const m = MESSAGE_ANCHOR_RE.exec(line);
    if (m) {
      const key = line.slice(0, line.length - (m[6] ?? '').length).trimEnd();
      starts.push({ at, textAt: at + key.length + (line[key.length] === ' ' ? 1 : 0), speaker: m[1]!, key });
    }
    at += line.length + 1;
  }
  return starts;
}

/** The page's text before its first message, and its messages. */
function turnBlocks(body: string): { lead: string; blocks: TurnBlock[] } {
  const starts = turnStarts(body);
  const blocks = starts.map((start, i) => {
    const whole = body.slice(start.textAt, starts[i + 1]?.at ?? body.length);
    const raw = beforeOwnSection(whole);
    const text = raw.replace(/\s+$/, '');
    return { anchor: body.slice(start.at, start.textAt), key: start.key, speaker: start.speaker, text, trailing: raw.slice(text.length), own: whole.slice(raw.length) };
  });
  return { lead: body.slice(0, starts[0]?.at ?? body.length), blocks };
}

function typedBlocks(body: string, read: ReturnType<typeof typedTurnReader>): string {
  const { lead, blocks } = turnBlocks(body);
  return lead + blocks.map(block => {
    const typed = read(block.speaker, block.text);
    return (typed === '' && block.text !== '' ? '' : block.anchor + typed + block.trailing) + block.own;
  }).join('');
}

/** A page body as its speakers typed it: pastes removed, and a message that was only a paste left out. */
export function typedPageText(body: string, carry: PasteCarry | null = null): string {
  return carry === null && !body.includes(OPEN) ? body : typedBlocks(body, typedTurnReader(carry));
}

type Turn = Pick<TurnBlock, 'key' | 'speaker' | 'text'>;

/** A stored page's messages, each complete: in segments, one message can run over many blocks. */
async function* pageTurns(engine: BrainEngine, page: Page): AsyncGenerator<Turn> {
  if (!isSegmentedPage(page)) return yield* turnBlocks(readSummaryBody(page)).blocks;
  let open: { key: string; speaker: string; text: string[] } | null = null;
  const closed = () => ({ key: open!.key, speaker: open!.speaker, text: open!.text.join('').trimEnd() });
  for await (const block of bodyBlocks(engine, page, { regions: ['truth'] })) {
    const { lead, blocks } = turnBlocks(block.text);
    open?.text.push(beforeOwnSection(lead));
    for (const next of blocks) {
      if (open) yield closed();
      open = { key: next.key, speaker: next.speaker, text: [next.text + next.trailing] };
    }
  }
  if (open) yield closed();
}

/** A page's last message, how many messages come before it, and the one right before it; null for a missing page or one without messages. */
async function lastTurn(engine: BrainEngine, slug: string, sourceId: string): Promise<Turn & { at: number; previous: Turn | null } | null> {
  const page = await engine.getPage(slug, { sourceId });
  if (!page) return null;
  let at = -1;
  let last: Turn | null = null;
  let previous: Turn | null = null;
  for await (const turn of pageTurns(engine, page)) { previous = last; last = turn; at++; }
  return last && { key: last.key, speaker: last.speaker, text: last.text, at, previous };
}

/** A page's first messages. `body` may be only the start of a page in segments, so those are read from the page itself. */
async function firstTurns(engine: BrainEngine, page: { slug: string } | Page, body: string): Promise<Turn[]> {
  if (!('body_storage' in page) || !isSegmentedPage(page)) return turnBlocks(body).blocks.slice(0, CARRY_POSITIONS);
  const turns: Turn[] = [];
  for await (const turn of pageTurns(engine, page)) if (turns.push(turn) === CARRY_POSITIONS) break;
  return turns;
}

/**
 * What an earlier part's paste (or a tag cut in two) means for a part page whose text starts with `body`; null when its
 * messages read the same without the parts before it. One read of the part before settles every page whose first
 * messages do not continue that part's last one.
 *
 * Old parts do not say whether a message was cut or a new one was sent in the same minute, and storage drops whitespace
 * that would tell. After an open paste it is read as the paste: words left out stay on the page to be read again, while a
 * pasted claim saved as the user's does not go away.
 */
export async function pasteCarriedInto(engine: BrainEngine, page: { slug: string; source_id?: string }, body: string): Promise<PasteCarry | null> {
  const slug = PART_SLUG_RE.exec(page.slug);
  if (!slug) return null;
  const blocks = await firstTurns(engine, page, body);
  const pieces = blocks.map((block, at) => ({ ...block, at })).filter(block => !isAssistant(block.speaker));
  if (!pieces.length) return null;
  let piece: typeof pieces[number] | undefined;
  let before = '';
  for (let part = Number(slug[2]) - 1; part >= 1; part--) {
    const last = await lastTurn(engine, part === 1 ? slug[1]! : `${slug[1]}-p${part}`, page.source_id ?? 'default');
    if (!last) {
      // The part is gone: a closing tag alone still says a paste was open.
      const closed = piece ?? pieces.find(p => pasteContinuationEnd(p.text) >= 0);
      if (closed && pasteContinuationEnd(before + closed.text) >= 0) { piece = closed; before = `${OPEN} id="">${before}`; }
      break;
    }
    if (piece && piece.key !== last.key) break;
    // Before the piece, render.ts may repeat the whole message that came before it.
    piece ??= pieces.find(p => p.key === last.key && !(p.at === 0 && blocks.length > 1 && last.previous?.key === p.key && last.previous.text === p.text));
    if (!piece) return null;
    before = joinPieces(last.text, before);
    if (last.at >= CARRY_POSITIONS) break;
  }
  if (!piece || !before) return null;
  const earlier = splitPastedContent(before);
  const joined = splitPastedContent(joinPieces(before, piece.text));
  return earlier.tail === null && joined.text === earlier.text + splitPastedContent(piece.text).text ? null : { at: piece.at, before, text: piece.text };
}

/** An inline page's `body` as its speakers typed it, a paste carried in from an earlier part included. */
export async function readTypedPage(engine: BrainEngine, page: { slug: string; source_id?: string }, body: string): Promise<string> {
  return typedPageText(body, await pasteCarriedInto(engine, page, body));
}

/**
 * The first `limit` typed characters of a body read block by block. A message may run over several blocks, so its text
 * is held until the next message starts; nothing is held once the limit is reached.
 */
export function typedLead(limit: number, carry: PasteCarry | null = null): { push(text: string): void; end(): string } {
  const read = typedTurnReader(carry);
  let out = '';
  let held: string[] = [];
  let inMessage = false;
  const flush = () => { out += typedBlocks(held.join(''), read); held = []; };
  return {
    push(text) {
      if (out.length >= limit) return;
      const at = turnStarts(text).at(-1)?.at ?? -1;
      if (at < 0) {
        if (inMessage) held.push(text); else out += text;
        return;
      }
      inMessage = true;
      held.push(text.slice(0, at));
      flush();
      held.push(text.slice(at));
    },
    end() {
      if (out.length < limit) flush();
      return out.slice(0, limit);
    },
  };
}

/** One paste in a transcript: where its opening tag starts, where its text starts and ends, where its closing tag ends, and who pasted it. */
export interface PastedSpan { start: number; textStart: number; textEnd: number; end: number; speaker: string }

const CORPUS_ROLE_RE = /^\[(user|assistant)\]$/;
const OPEN_ID_RE = /<pasted_content id="([^"<>\r\n]*)">/g;

/**
 * Every paste in a transcript's non-assistant turns: a saved session page, or session-corpus text (`[user]` lines). The
 * first label says which. A page's messages have their label-like lines escaped; corpus text does not, so there a label
 * between a paste's tags (the same id on both) is part of the paste.
 */
export function pastedSpans(content: string): PastedSpan[] {
  if (!content.includes(OPEN)) return [];
  const lines = content.split('\n');
  const first = lines.find(line => CORPUS_ROLE_RE.test(line) || MESSAGE_ANCHOR_RE.test(line));
  const corpus = first !== undefined && CORPUS_ROLE_RE.test(first);
  const label = corpus ? CORPUS_ROLE_RE : MESSAGE_ANCHOR_RE;
  const turns: Array<{ at: number; speaker: string }> = [];
  let at = 0;
  let pastedUntil = 0;
  for (const line of lines) {
    const speaker = at < pastedUntil ? undefined : label.exec(line)?.[1];
    if (speaker) turns.push({ at, speaker });
    if (corpus && turns.length && !isAssistant(turns.at(-1)!.speaker)) for (const tag of line.matchAll(OPEN_ID_RE)) {
      if (at + tag.index >= pastedUntil) pastedUntil = Math.max(pastedUntil, content.indexOf(`${CLOSE} id="${tag[1]}">`, at + tag.index));
    }
    at += line.length + 1;
  }
  return turns.flatMap(({ at: from, speaker }, i) => {
    if (isAssistant(speaker)) return [];
    const text = content.slice(from, turns[i + 1]?.at ?? content.length);
    const { blocks, tail } = splitPastedContent(text);
    const spans: PastedSpan[] = [];
    let pos = 0;
    for (const block of blocks) {
      for (let tag = text.indexOf(OPEN, pos); tag >= 0; tag = text.indexOf(OPEN, tag + 1)) {
        const textStart = text.indexOf('>', tag) + 1;
        if (!text.startsWith(block + CLOSE, textStart)) continue;
        const textEnd = textStart + block.length;
        pos = text.indexOf('>', textEnd) + 1;
        spans.push({ start: from + tag, textStart: from + textStart, textEnd: from + textEnd, end: from + pos, speaker });
        break;
      }
    }
    if (tail !== null) {
      const textStart = text.length - tail.length;
      spans.push({ start: from + text.lastIndexOf(OPEN, textStart - 1), textStart: from + textStart, textEnd: from + text.length, end: from + text.length, speaker });
    }
    return spans;
  });
}

/** The speaker of pasted text: whoever wrote it, never the user who pasted it. */
const PASTED_SPEAKER = 'pasted text';

/**
 * A transcript's turns with each paste as a turn of its own, its tags as the labels, and the speaker's turn resumed
 * after it: a quote or number found only in a paste is then not the user's. Role labels inside a paste (`User:`) name
 * nobody here; other names in it keep their lines.
 */
export function withPastedTurns<T extends { labelStart: number; labelEnd: number; speaker: string }>(content: string, turns: T[],
  isRole: (label: string) => boolean): Array<T | { labelStart: number; labelEnd: number; speaker: string }> {
  const spans = pastedSpans(content);
  if (!spans.length) return turns;
  const out: Array<T | { labelStart: number; labelEnd: number; speaker: string }> = [];
  let next = 0;
  let speaker = '';
  for (const span of spans) {
    while (next < turns.length && turns[next]!.labelStart < span.start) {
      speaker = turns[next]!.speaker;
      out.push(turns[next++]!);
    }
    out.push({ labelStart: span.start, labelEnd: span.textStart, speaker: PASTED_SPEAKER });
    for (; next < turns.length && turns[next]!.labelStart < span.textEnd; next++) if (!isRole(turns[next]!.speaker)) out.push(turns[next]!);
    if (span.end > span.textEnd) out.push({ labelStart: span.textEnd, labelEnd: span.end, speaker: speaker || span.speaker });
  }
  return [...out, ...turns.slice(next)];
}

/**
 * The synthesis prompt's rule for chunk `index` of a transcript, numbered `rule`; empty when the chunk holds no paste
 * and does not start inside one.
 */
export function pastedTextRule(content: string, chunks: readonly string[], index: number, rule: number): string {
  const at = chunks.slice(0, index).reduce((n, chunk) => n + chunk.length, 0);
  const startsInPaste = index > 0 && pastedSpans(content).some(paste => paste.start < at && at < paste.end);
  if (!startsInPaste && !chunks[index]!.includes(OPEN)) return '';
  return `\n${rule}. Text inside <pasted_content id="..."> ... </pasted_content id="..."> tags was pasted by the user but written by SOMEONE ELSE (an article, an email, a log).${startsInPaste ? ' This chunk STARTS inside such a block, which runs to the first closing tag or to the end of the chunk.' : ''} You may use it as a source of ideas and facts, but never quote it as the user's words and never call it the user's idea, view, plan or experience. Name it as pasted text ("a pasted article argues ..."); only what the user typed outside the tags is the user's.`;
}
