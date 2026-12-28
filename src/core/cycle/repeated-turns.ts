/**
 * #10883: OpenClaw compactions of one session overlap: a retry, or a window that grew, saves the earlier turns again. Every
 * segment file keeps its whole window. This finds the turns of a segment that Dream already reads from an earlier one, so
 * each turn is synthesized once. A turn counts as repeated only when the session ledger names the same OpenClaw event in
 * both files and the text is the same; anything unclear leaves the whole file to be read.
 */

import { basename, dirname, join } from 'node:path';
import { parseSegmentFileName, readSegmentLedger, segmentFileName } from '../context/corpus-segments.ts';
import { parseCorpusTurns } from '../context/corpus-turns.ts';

/** How much of the repeated turns goes along with a short remainder, so a reply like "The second one." makes sense. */
const EARLIER_CONTEXT_CHARS = 1500;

export interface UnreadTurns {
  /** The turns no earlier segment holds; empty when all of them are repeated. */
  unread: string;
  /** The end of the repeated turns before a short `unread`. */
  earlier?: string;
}

/** A segment file's text: as saved, and without its switched-off turns. */
export interface SegmentText { raw: string; visible: string }

interface KeyedTurn { id: string | null; text: string }

/** The visible turns with their event identity, or null when the file does not match its ledger entry. */
function keyedTurns({ raw, visible }: SegmentText, keys: ReadonlyArray<string | null> | undefined): KeyedTurn[] | null {
  if (!keys) return null;
  const turns = parseCorpusTurns(raw);
  if (turns.length !== keys.length) return null;
  const shown = visible === raw ? null : new Set(parseCorpusTurns(visible).map(t => t.sha256));
  const bytes = Buffer.from(raw, 'utf8');
  return turns.flatMap((t, i) => shown && !shown.has(t.sha256) ? [] : [{
    id: keys[i] ? `${keys[i]}:${t.sha256}` : null, text: bytes.subarray(t.start, t.end).toString('utf8').trimEnd(),
  }]);
}

/**
 * What Dream still has to read of the segment `file`; null when that is the whole file. `readable` gives the text of an
 * earlier segment, or null when Dream does not read that file.
 */
export function unreadTurns(file: string, segment: SegmentText, minChars: number, readable: (path: string) => SegmentText | null): UnreadTurns | null {
  const name = parseSegmentFileName(basename(file));
  if (!name) return null;
  const ledger = readSegmentLedger(dirname(file), name.sessionId);
  const at = ledger.findIndex(e => e.hash === name.hash);
  if (at < 1) return null;
  const own = keyedTurns(segment, ledger[at]!.turns);
  if (!own) return null;
  const ownKeys = new Set(ledger[at]!.turns);
  const read = new Set<string>();
  for (const entry of ledger.slice(0, at)) {
    if (!entry.turns?.some(key => key && ownKeys.has(key))) continue;
    const earlier = readable(join(dirname(file), segmentFileName(name.sessionId, entry.hash, name.stamp)));
    for (const turn of (earlier && keyedTurns(earlier, entry.turns)) ?? []) if (turn.id) read.add(turn.id);
  }
  const isRepeated = (turn: KeyedTurn) => turn.id !== null && read.has(turn.id);
  const firstNew = own.findIndex(turn => !isRepeated(turn));
  if (firstNew === -1) return { unread: '' };
  if (!own.some(isRepeated)) return null;
  const unread = own.filter(turn => !isRepeated(turn)).map(turn => turn.text).join('\n\n') + '\n';
  const before = own.slice(0, firstNew).map(turn => turn.text).join('\n\n');
  return { unread, ...(before && unread.length < minChars ? { earlier: before.slice(-EARLIER_CONTEXT_CHARS) } : {}) };
}

/** The text synthesis sends. Chunk keys name the whole file, so new turns that need chunks of their own go with the whole file. */
export function synthesisText(t: { content: string; unread?: string }, maxCharsPerChunk: number): string {
  return t.unread !== undefined && t.unread.length <= maxCharsPerChunk ? t.unread : t.content;
}

/** The prompt block for `earlier`; empty for a transcript that has none. */
export function earlierTurnsBlock(t: { earlier?: string }): string {
  return t.earlier ? `EARLIER TURNS (already processed from another file; read them only to understand the transcript below: never score, quote or write about them)
<earlier_turns>
${t.earlier.replace(/<\/earlier_turns/gi, '<\\/earlier_turns')}
</earlier_turns>

` : '';
}
