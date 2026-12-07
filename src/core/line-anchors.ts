/**
 * Pure line-anchor parsing (`slug#line=N[-M]`) and delivery-time 1-based line
 * span math for `get_page` and expanded search evidence delivery.
 *
 * Line numbers are always 1-based in the caller's authorized read projection
 * (`page-window/document.ts`), never raw stored bytes and never frontmatter.
 */

export const MAX_LINE_ANCHOR_SPAN = 500;
export const LINE_ANCHOR_CONTEXT = 20;

const ANCHOR_MARKER = '#line=';
const ANCHOR_RE = /^(.+?)#line=([1-9]\d*)(?:-([1-9]\d*))?$/;

export interface ParsedLineAnchor {
  baseSlug: string;
  start: number;
  end?: number;
  /** Set only for bare `#line=N` (centers window N +/- 20). */
  focusLine?: number;
  lines: { from: number; count: number };
}

export type SlugLineAnchorResult =
  | { kind: 'none' }
  | { kind: 'anchor'; anchor: ParsedLineAnchor }
  | { kind: 'invalid'; baseSlug: string; reason: string };

/**
 * Inspect a raw slug for a trailing `#line=N` or `#line=N-M` anchor.
 *
 * Returns:
 *   - `none` when `rawSlug` does not carry `#line=` (plain slugs and other `#` fragments)
 *   - `anchor` when syntax, safe-integer bounds, ordering and 500-line span cap all pass
 *   - `invalid` when `#line=` is present but malformed or out of bounds
 */
export function inspectSlugLineAnchor(rawSlug: string): SlugLineAnchorResult {
  const markerIdx = rawSlug.lastIndexOf(ANCHOR_MARKER);
  if (markerIdx === -1) return { kind: 'none' };

  const rawBase = rawSlug.slice(0, markerIdx);
  if (!rawBase.trim()) {
    return { kind: 'invalid', baseSlug: rawBase, reason: 'get_page: slug before #line= cannot be empty.' };
  }

  const m = ANCHOR_RE.exec(rawSlug);
  if (!m) {
    return {
      kind: 'invalid',
      baseSlug: rawBase,
      reason: 'get_page: #line= anchor must be #line=N or #line=N-M with positive 1-based integers (no leading zeros).',
    };
  }

  const baseSlug = m[1]!;
  if (!baseSlug.trim()) {
    return { kind: 'invalid', baseSlug, reason: 'get_page: slug before #line= cannot be empty.' };
  }

  const start = Number(m[2]);
  const end = m[3] !== undefined ? Number(m[3]) : undefined;

  if (!Number.isSafeInteger(start) || start < 1) {
    return { kind: 'invalid', baseSlug, reason: 'get_page: #line= start line must be a safe positive integer (>= 1).' };
  }

  if (end !== undefined) {
    if (!Number.isSafeInteger(end) || end < start) {
      return { kind: 'invalid', baseSlug, reason: 'get_page: #line=N-M requires a safe integer end line >= start line.' };
    }
    const count = end - start + 1;
    if (count > MAX_LINE_ANCHOR_SPAN) {
      return { kind: 'invalid', baseSlug, reason: `get_page: #line=N-M span cannot exceed ${MAX_LINE_ANCHOR_SPAN} lines (requested ${count}).` };
    }
    if (!Number.isSafeInteger(start + count)) {
      return { kind: 'invalid', baseSlug, reason: 'get_page: #line= range exceeds safe integer bounds.' };
    }
    return { kind: 'anchor', anchor: { baseSlug, start, end, lines: { from: start, count } } };
  }

  const from = Math.max(1, start - LINE_ANCHOR_CONTEXT);
  const count = LINE_ANCHOR_CONTEXT * 2 + 1;
  if (!Number.isSafeInteger(from + count)) {
    return { kind: 'invalid', baseSlug, reason: 'get_page: #line= line number exceeds safe integer bounds.' };
  }
  return { kind: 'anchor', anchor: { baseSlug, start, focusLine: start, lines: { from, count } } };
}

/** Parse a valid `slug#line=N[-M]` anchor, or null when absent or invalid. */
export function parseSlugLineAnchor(rawSlug: string): ParsedLineAnchor | null {
  const res = inspectSlugLineAnchor(rawSlug);
  return res.kind === 'anchor' ? res.anchor : null;
}

/** Count LF ('\n') characters in `text` over UTF-16 indices `[from, to)`. */
export function countLfInString(text: string, from: number, to: number): number {
  let count = 0;
  let i = text.indexOf('\n', Math.max(0, from));
  while (i !== -1 && i < to) {
    count++;
    i = text.indexOf('\n', i + 1);
  }
  return count;
}

/**
 * Map a UTF-16 span `[start, end)` inside `text` (where UTF-16 offset
 * `baseOffset` starts on 1-based line `baseLine`) to 1-based inclusive
 * `{ line_start, line_end }`. Trailing whitespace inside the span is ignored so
 * a trailing blank line does not inflate `line_end`.
 */
export function spanLineRange(
  text: string,
  baseOffset: number,
  baseLine: number,
  start: number,
  end: number,
): { line_start: number; line_end: number } | null {
  if (start < baseOffset || end > text.length || end <= start || baseLine < 1) return null;
  let effEnd = end;
  while (effEnd > start && /\s/.test(text[effEnd - 1]!)) effEnd--;
  if (effEnd <= start) return null;
  const line_start = baseLine + countLfInString(text, baseOffset, start);
  const line_end = baseLine + countLfInString(text, baseOffset, effEnd - 1);
  return { line_start, line_end };
}

export interface EvidenceLineBlockInput {
  unit: string;
  doc: {
    text: string;
    pieces: ReadonlyArray<{ run: number; start: number; end: number }>;
    runs?: ReadonlyArray<{ baseOffset: number; lineStart?: number }>;
  };
  anchors: ReadonlyArray<{
    chunk_id: number;
    mapped: boolean;
    pieces: ReadonlyArray<number>;
    start: number;
    end: number;
  }>;
  selected: ReadonlySet<number>;
}

/**
 * Compute authorized 1-based `{ line_start, line_end }` for an emitted evidence
 * block:
 *   - Fallback (`unit === 'chunk'`), unverified (no mapped delivered anchor),
 *     or empty blocks return `undefined`.
 *   - Single contiguous delivered span (no `[…]` gap and one run) reports that
 *     contiguous span's exact 1-based lines.
 *   - Disjoint multi-run or gapped blocks report the primary verified hit's
 *     exact 1-based lines — never a min..max span bridging unread lines.
 */
export function deliveredBlockLineRange(
  block: EvidenceLineBlockInput,
  order: readonly number[],
  trailingTrimmed: number,
): { line_start: number; line_end: number } | undefined {
  if (block.unit === 'chunk' || !block.doc.runs || order.length === 0) return undefined;

  let primary: { anchor: EvidenceLineBlockInput['anchors'][number]; sel: number[] } | undefined;
  for (const a of block.anchors) {
    if (!a.mapped) continue;
    const sel = a.pieces.filter(i => block.selected.has(i));
    if (sel.length > 0) {
      primary = { anchor: a, sel };
      break;
    }
  }
  if (!primary) return undefined;

  let hasGap = false;
  for (let k = 1; k < order.length; k++) {
    const prev = order[k - 1]!;
    const curr = order[k]!;
    if (!(prev === curr - 1 && block.doc.pieces[prev]!.run === block.doc.pieces[curr]!.run)) {
      hasGap = true;
      break;
    }
  }

  if (!hasGap) {
    const first = block.doc.pieces[order[0]!]!;
    const last = block.doc.pieces[order[order.length - 1]!]!;
    const run = block.doc.runs[first.run];
    if (!run || run.lineStart === undefined) return undefined;
    const end = Math.max(first.start, last.end - trailingTrimmed);
    return spanLineRange(block.doc.text, run.baseOffset, run.lineStart, first.start, end) ?? undefined;
  }

  const { anchor, sel } = primary;
  const segFirst = block.doc.pieces[sel[0]!]!;
  let segLastIdx = 0;
  while (
    segLastIdx + 1 < sel.length
    && sel[segLastIdx + 1] === sel[segLastIdx]! + 1
    && block.doc.pieces[sel[segLastIdx + 1]!]!.run === segFirst.run
  ) {
    segLastIdx++;
  }
  const segLast = block.doc.pieces[sel[segLastIdx]!]!;
  const run = block.doc.runs[segFirst.run];
  if (!run || run.lineStart === undefined) return undefined;
  const start = Math.max(segFirst.start, anchor.start);
  const end = Math.min(segLast.end, anchor.end);
  return spanLineRange(block.doc.text, run.baseOffset, run.lineStart, start, end) ?? undefined;
}

/**
 * Reconcile `line_start` / `line_end` after end-truncation (`capEvidenceToBudget`
 * or `capDeliveredSnippets`): drops coordinates when no verified match survives,
 * keeps the primary hit range on disjoint blocks while the primary hit survives,
 * and tightens `line_end` on truncated contiguous blocks.
 */
export function adjustClippedLineRange(
  row: { line_start?: number; line_end?: number; delivered?: { match_spans: ReadonlyArray<{ chunk_id: number }> } },
  keptBody: string,
  keptSpans: ReadonlyArray<{ chunk_id: number }>,
  hasDateHeader: boolean,
  omissionMarker: string,
): { line_start?: number; line_end?: number } {
  if (row.line_start === undefined || row.line_end === undefined) return {};
  if (keptSpans.length === 0) return { line_start: undefined, line_end: undefined };

  if (keptBody.includes(omissionMarker)) {
    const primaryChunkId = row.delivered?.match_spans[0]?.chunk_id;
    if (primaryChunkId !== undefined && keptSpans.some(s => s.chunk_id === primaryChunkId)) {
      return { line_start: row.line_start, line_end: row.line_end };
    }
    return { line_start: undefined, line_end: undefined };
  }

  let pageBody = keptBody;
  if (hasDateHeader) {
    const nl = keptBody.indexOf('\n');
    if (nl === -1) return { line_start: undefined, line_end: undefined };
    pageBody = keptBody.slice(nl + 1);
  }
  const trimmed = pageBody.replace(/\s+$/, '');
  if (!trimmed) return { line_start: undefined, line_end: undefined };
  const clippedEnd = Math.min(row.line_end, row.line_start + countLfInString(trimmed, 0, trimmed.length - 1));
  return { line_start: row.line_start, line_end: Math.max(row.line_start, clippedEnd) };
}
