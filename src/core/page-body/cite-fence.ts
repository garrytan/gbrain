/**
 * The code fence the page-wide citation scan holds open (citation-fence.ts), tracked across a segmenter's lines so a
 * segment's `cite` record groups paragraphs exactly where CitationScan does. The region scan's CommonMark walk is the
 * wrong rule for this: a closing fence line ending in a non-breaking space closes the scan's fence but not the walk's, so
 * the walk read the prose after it as code and the record missed that prose's citation.
 *
 * The scan reads whole `\n` lines, a CRLF line's `\r` included (the fence rule reads it as trailing whitespace). A
 * segmenter line is one of those unless a bare `\r` ends it (the scan line runs on past it, unseen here) or it is a
 * piece of a line longer than a segment. Such a line that could be a fence line is not judged: the state becomes
 * `unknown` and every later segment's record is unjudgeable (null), so the read falls back to the stream scan.
 */
import { fenceAfter, fenceMarker } from '../citation-fence.ts';
import type { EntryState } from './entry-state.ts';
import type { LinePosition } from './region-scan.ts';

/** A long line's first piece that opens as a fence line might (the scan decides on the whole line, which is not seen). */
const FENCE_PREFIX = /^ {0,3}(?:`{3}|~{3})/;

/**
 * Advance `st.citeFence` over one line (`term` null: a piece of a longer line, `at`: where it starts; only a `lf` start
 * begins a scan line). Returns whether the scan reads the line as fenced code (open before it, fence lines included), or
 * null when the state is unknown.
 */
export function stepCiteFence(st: EntryState, text: string, term: string | null, at: LinePosition): boolean | null {
  const before = st.citeFence ?? null;
  if (before === 'unknown') return null;
  let marker = null;
  if (at === 'lf') {
    if (term === null || term === '\r') {
      if (FENCE_PREFIX.test(text)) { st.citeFence = 'unknown'; return null; }
    } else marker = fenceMarker(term === '\r\n' ? `${text}\r` : text);
  }
  const after = fenceAfter(before, marker);
  if (after) st.citeFence = after;
  else delete st.citeFence;
  return before !== null || after !== null;
}
