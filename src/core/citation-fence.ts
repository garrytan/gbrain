/**
 * The code-fence rule the page-wide citation scan (CitationScan, timeline-source-blocks.ts) follows, in one place so
 * the segmenter's per-segment citation record (page-body/segmenter.ts) applies the SAME rule and can never name fewer
 * sources than the scan. It is stripCodeBlocks' rule (markdown-code.ts), not CommonMark's: a closing fence may be
 * followed by any whitespace JavaScript's `trim()` removes (a non-breaking space, a BOM), where CommonMark (the region
 * scan's fence walk, fence-scan.ts stepCodeFence) allows only spaces and tabs.
 */

/** The code fence open after a line: its character and the length of the run that opened it. */
export interface ScanFence { c: '`' | '~'; n: number }

/** A line that reads as a fence line: up to 3 spaces, a run of 3+ backticks or tildes, then the rest of the line. */
export interface FenceMarker { c: '`' | '~'; n: number; tick: boolean; blank: boolean }

// The rest of the line is `[^\n]*`, stripCodeBlocks' own class: a `\r` (a CRLF line end), U+2028 or U+2029 is part of
// it, and `trim()` drops each, so a fence line written with any of them opens and closes as the extractor reads it.
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;

/** The fence marker `line` (one `\n`-split scan line) holds, or null when it holds none. */
export function fenceMarker(line: string): FenceMarker | null {
  const m = FENCE_LINE.exec(line);
  return m ? { c: m[1]![0] as '`' | '~', n: m[1]!.length, tick: m[2]!.includes('`'), blank: !m[2]!.trim() } : null;
}

/** The fence open after a line holding `marker` (null: none), given the fence open before it. */
export function fenceAfter(open: ScanFence | null, marker: FenceMarker | null): ScanFence | null {
  if (!marker) return open;
  if (!open) return marker.c === '~' || !marker.tick ? { c: marker.c, n: marker.n } : null;
  return marker.c === open.c && marker.n >= open.n && marker.blank ? null : open;
}
