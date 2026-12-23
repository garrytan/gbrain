/**
 * #10883: OpenClaw compactions of one session overlap: a retry, or a window that grew, saves the earlier turns again. Every
 * segment file keeps its whole window. This finds the turns of a segment that Dream already reads from an earlier one, so
 * each turn is synthesized once. A turn counts as repeated only when the session ledger names the same OpenClaw event in
 * both files and the text is the same; anything unclear leaves the whole file to be read.
 */

import { readFileSync } from 'node:fs';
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

interface KeyedTurn { id: string | null; text: string }

/** The turns of `visible` with their event identity, or null when the file does not match its ledger entry. */
function keyedTurns(file: string, visible: string, keys: ReadonlyArray<string | null> | undefined): KeyedTurn[] | null {
  if (!keys) return null;
  let raw: string;
  try { raw = readFileSync(file, 'utf8'); } catch { return null; } // silent-read-ok: a file that went away is read as whole
  const turns = parseCorpusTurns(raw);
  if (turns.length !== keys.length) return null;
  const shown = visible === raw ? null : new Set(parseCorpusTurns(visible).map(t => t.sha256));
  const bytes = Buffer.from(raw, 'utf8');
  return turns.flatMap((t, i) => shown && !shown.has(t.sha256) ? [] : [{
    id: keys[i] ? `${keys[i]}:${t.sha256}` : null, text: bytes.subarray(t.start, t.end).toString('utf8').trimEnd(),
  }]);
}

/**
 * What Dream still has to read of the segment `file`, whose text without switched-off turns is `visible`; null when that is
 * the whole file. `readable` gives the same text for an earlier segment, or null when Dream does not read that file.
 */
export function unreadTurns(file: string, visible: string, minChars: number, readable: (path: string) => string | null): UnreadTurns | null {
  const name = parseSegmentFileName(basename(file));
  if (!name) return null;
  const ledger = readSegmentLedger(dirname(file), name.sessionId);
  const at = ledger.findIndex(e => e.hash === name.hash);
  if (at < 1) return null;
  const own = keyedTurns(file, visible, ledger[at]!.turns);
  if (!own) return null;
  const ownKeys = new Set(ledger[at]!.turns);
  const read = new Set<string>();
  for (const entry of ledger.slice(0, at)) {
    if (!entry.turns?.some(key => key && ownKeys.has(key))) continue;
    const path = join(dirname(file), segmentFileName(name.sessionId, entry.hash, name.stamp));
    const text = readable(path);
    for (const turn of (text === null ? null : keyedTurns(path, text, entry.turns)) ?? []) if (turn.id) read.add(turn.id);
  }
  const isRepeated = (turn: KeyedTurn) => turn.id !== null && read.has(turn.id);
  const firstNew = own.findIndex(turn => !isRepeated(turn));
  if (firstNew === -1) return { unread: '' };
  if (!own.some(isRepeated)) return null;
  const unread = own.filter(turn => !isRepeated(turn)).map(turn => turn.text).join('\n\n') + '\n';
  const before = own.slice(0, firstNew).map(turn => turn.text).join('\n\n');
  return { unread, ...(before && unread.length < minChars ? { earlier: before.slice(-EARLIER_CONTEXT_CHARS) } : {}) };
}

/** The prompt block for `earlier`; empty for a transcript that has none. */
export function earlierTurnsBlock(t: { earlier?: string }): string {
  return t.earlier ? `EARLIER TURNS (already processed from another file; read them only to understand the transcript below: never score, quote or write about them)
<earlier_turns>
${t.earlier.replace(/<\/earlier_turns/gi, '<\\/earlier_turns')}
</earlier_turns>

` : '';
}
