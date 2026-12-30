/**
 * Which places of a page's text a link was read from that not every reader of the page gets: the rows of the facts and
 * takes tables a remote read leaves out (remote-body.ts). A link stated there is stored with the mark in
 * `links.origin_field`, and the read filter (closedLinkFilterForCaller in search/private-visibility.ts) keeps it to the
 * callers who can read the text itself. A link that open text states as well carries no mark: the more open place wins.
 *
 * Fail-closed like the remote read: inside a table everything counts as closed except the rows that parse as open, and
 * so does all that follows a marker nothing closes. Offsets are UTF-16 units of the text given.
 */
import { PROTECTED_PAIRS } from './remote-body.ts';
import { protectedRegions } from './fence-scan.ts';
import { parseRowCells } from './fence-shared.ts';
import { parseFactsFenceFor } from './facts-fence.ts';
import { parseTakesFence } from './takes-fence.ts';
import type { ClosedMark } from './closed-mark.ts';

export interface ClosedRange { start: number; end: number; mark: ClosedMark }

type RowState = 'open' | ClosedMark;

function rowStates(region: string, pair: number): Map<number, RowState> {
  try {
    if (pair === 0) {
      const { facts, warnings } = parseFactsFenceFor(region, { reader: true });
      if (!warnings.length) return new Map(facts.map(f => [f.rowNum, f.forgotten ? 'closed_text' : f.visibility === 'world' ? 'open' : 'private_fact']));
    } else {
      const { takes, warnings } = parseTakesFence(region);
      if (!warnings.length) return new Map(takes.map(t => [t.rowNum, t.holder === 'world' ? 'open' : 'closed_text']));
    }
  } catch {
    // A table that can't be parsed is closed as a whole.
  }
  return new Map();
}

/** The closed ranges of `text`, in order and without overlap. */
export function closedRanges(text: string): ClosedRange[] {
  const { regions, truncatedAt } = protectedRegions(text, PROTECTED_PAIRS);
  const out: ClosedRange[] = [];
  const add = (start: number, end: number, mark: ClosedMark) => {
    const last = out.at(-1);
    if (last && last.end === start && last.mark === mark) last.end = end;
    else if (end > start) out.push({ start, end, mark });
  };
  for (const { pair, start, end } of regions) {
    const region = text.slice(start, end);
    const states = rowStates(region, pair);
    let at = start;
    let numberCell = -1;
    for (const line of region.split('\n')) {
      const next = Math.min(at + line.length + 1, end);
      const cells = parseRowCells(line);
      if (cells && numberCell === -1) numberCell = cells.findIndex(cell => cell.trim() === '#');
      const state = cells && numberCell !== -1 ? states.get(parseInt(cells[numberCell] ?? '', 10)) : undefined;
      if (state !== 'open') add(at, next, state ?? 'closed_text');
      at = next;
    }
  }
  if (truncatedAt !== -1) add(truncatedAt, text.length, 'closed_text');
  return out;
}

/** Where a marker stands in `text` that nothing in it closes, or -1. */
export const unclosedAt = (text: string): number => protectedRegions(text, PROTECTED_PAIRS).truncatedAt;
/** Whether a marker in `text` is never closed, so all that follows it in the page's region is closed too. */
export const closesTheRest = (text: string): boolean => unclosedAt(text) !== -1;

/** The mark of the place at `offset`, or undefined where the text is open. */
export function closedMarkAt(ranges: readonly ClosedRange[], offset: number): ClosedMark | undefined {
  let lo = 0, hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid]!.end <= offset) lo = mid + 1; else hi = mid;
  }
  return lo < ranges.length && ranges[lo]!.start <= offset ? ranges[lo]!.mark : undefined;
}

/** `text` with the closed ranges blanked at the same length; with `only`, just those of that mark. */
export function blankClosed(text: string, ranges: readonly ClosedRange[], only?: ClosedMark): string {
  let out = '', at = 0;
  for (const range of ranges) {
    if (only && range.mark !== only) continue;
    out += text.slice(at, range.start) + ' '.repeat(range.end - range.start);
    at = range.end;
  }
  return out + text.slice(at);
}
