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
import { readSummaryBody } from '../conversation-parser/body.ts';
import { MESSAGE_ANCHOR_RE } from '../outside-content.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { pasteContinuationEnd, splitPastedContent } from './pasted-content.ts';

const OPEN = '<pasted_content';
const CLOSE = '</pasted_content';
const PART_SLUG_RE = /^(.+)-p(\d+)$/;
/** A part repeats at most one whole message before the piece it continues (render.ts drops split messages from the overlap). */
const CARRY_POSITIONS = 2;

const isAssistant = (speaker: string) => speaker.trim().toLowerCase() === 'assistant';

/**
 * Reads one page's messages in order and returns what each speaker typed: the message text itself when it holds no
 * paste. `key` names a message (speaker and time), so a message rendered as several blocks is read as one.
 * `carriedAt` is the position of the message that starts inside a paste an earlier part opened.
 */
export function typedTurnReader(carriedAt: number | null = null): (speaker: string, key: string, text: string) => string {
  let position = 0;
  let open: string | null = null;
  return (speaker, key, text) => {
    const continues = position === carriedAt || open === key;
    position++;
    open = null;
    if (isAssistant(speaker)) return text;
    let rest = text;
    if (continues) {
      const end = pasteContinuationEnd(text);
      if (end < 0) { open = key; return ''; }
      rest = text.slice(end);
    }
    const split = splitPastedContent(rest);
    if (split.tail !== null) open = key;
    return split.text === text ? text : split.text.trim();
  };
}

interface TurnBlock { anchor: string; speaker: string; text: string; trailing: string }

/** The page's text before its first message, and its messages. */
function turnBlocks(body: string): { lead: string; blocks: TurnBlock[] } {
  const starts: Array<{ at: number; textAt: number; speaker: string }> = [];
  let at = 0;
  for (const line of body.split('\n')) {
    const m = MESSAGE_ANCHOR_RE.exec(line);
    if (m) starts.push({ at, textAt: at + line.length - (m[6] ?? '').length, speaker: m[1]! });
    at += line.length + 1;
  }
  const blocks = starts.map((start, i) => {
    const raw = body.slice(start.textAt, starts[i + 1]?.at ?? body.length);
    const text = raw.replace(/\s+$/, '');
    return { anchor: body.slice(start.at, start.textAt), speaker: start.speaker, text, trailing: raw.slice(text.length) };
  });
  return { lead: body.slice(0, starts[0]?.at ?? body.length), blocks };
}

/** A page body as its speakers typed it: pastes removed, and a message that was only a paste left out. */
export function typedPageText(body: string, carriedAt: number | null = null): string {
  if (carriedAt === null && !body.includes(OPEN)) return body;
  const { lead, blocks } = turnBlocks(body);
  const read = typedTurnReader(carriedAt);
  return lead + blocks.map(block => {
    const typed = read(block.speaker, block.anchor, block.text);
    return typed === '' && block.text !== '' ? '' : block.anchor + typed + block.trailing;
  }).join('');
}

/**
 * Where a part page (its inline `body`) starts inside a paste an earlier part opened: the position of the message that
 * continues it, or null. One read of the part before it settles every page whose first messages do not continue that
 * part's last one. A segmented page is no part: render.ts keeps parts far below that size.
 */
export async function pasteCarriedInto(engine: Pick<BrainEngine, 'getPage'>, page: { slug: string; source_id?: string }, body: string): Promise<number | null> {
  const slug = PART_SLUG_RE.exec(page.slug);
  if (!slug) return null;
  const first = turnBlocks(body).blocks.slice(0, CARRY_POSITIONS);
  const pieces = first.map((block, i) => ({ ...block, i })).filter(block => !isAssistant(block.speaker));
  if (!pieces.length) return null;
  for (let part = Number(slug[2]) - 1; part >= 1; part--) {
    const before = await engine.getPage(part === 1 ? slug[1]! : `${slug[1]}-p${part}`, { sourceId: page.source_id ?? 'default' });
    if (before && isSegmentedPage(before)) return null;
    const last = before && turnBlocks(readSummaryBody(before)).blocks.at(-1);
    if (!last) return pieces.find(piece => pasteContinuationEnd(piece.text) >= 0)?.i ?? null;
    const piece = pieces.find(p => p.anchor === last.anchor);
    if (!piece) return null;
    if (!last.text.includes(OPEN) && !last.text.includes(CLOSE)) continue;
    const end = pasteContinuationEnd(last.text);
    return splitPastedContent(end < 0 ? last.text : last.text.slice(end)).tail === null ? null : piece.i;
  }
  return null;
}

/** An inline page's `body` as its speakers typed it, a paste carried in from an earlier part included. */
export async function readTypedPage(engine: Pick<BrainEngine, 'getPage'>, page: { slug: string; source_id?: string }, body: string): Promise<string> {
  return typedPageText(body, await pasteCarriedInto(engine, page, body));
}

/**
 * The first `limit` typed characters of a body read block by block. A message may run over several blocks, so its text
 * is held until the next message starts; nothing is held once the limit is reached.
 */
export function typedLead(limit: number): { push(text: string): void; end(): string } {
  let out = '';
  let held: string[] = [];
  let inMessage = false;
  const flush = () => { out += typedPageText(held.join('')); held = []; };
  return {
    push(text) {
      if (out.length >= limit) return;
      let at = -1;
      let offset = 0;
      for (const line of text.split('\n')) {
        if (MESSAGE_ANCHOR_RE.test(line)) at = offset;
        offset += line.length + 1;
      }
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

/** One paste in a transcript: where its opening tag starts, where its text starts and ends, and where its closing tag ends. */
export interface PastedSpan { start: number; textStart: number; textEnd: number; end: number }

const CORPUS_ROLE_RE = /^\[(user|assistant)\]$/;

/** Every paste in a transcript's non-assistant turns: a saved session page, or session-corpus text (`[user]` lines). */
export function pastedSpans(content: string): PastedSpan[] {
  if (!content.includes(OPEN)) return [];
  const lines = content.split('\n');
  const speakerOf = lines.some(line => MESSAGE_ANCHOR_RE.test(line)) ? (line: string) => MESSAGE_ANCHOR_RE.exec(line)?.[1]
    : (line: string) => CORPUS_ROLE_RE.exec(line)?.[1];
  const turns: Array<{ at: number; speaker: string }> = [];
  let at = 0;
  for (const line of lines) {
    const speaker = speakerOf(line);
    if (speaker) turns.push({ at, speaker });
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
        spans.push({ start: from + tag, textStart: from + textStart, textEnd: from + textEnd, end: from + pos });
        break;
      }
    }
    if (tail !== null) {
      const textStart = text.length - tail.length;
      spans.push({ start: from + text.lastIndexOf(OPEN, textStart - 1), textStart: from + textStart, textEnd: from + text.length, end: from + text.length });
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
    if (span.end > span.textEnd) out.push({ labelStart: span.textEnd, labelEnd: span.end, speaker });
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
