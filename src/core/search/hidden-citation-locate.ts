/**
 * Where a chunk (or a delivered evidence block) sits in its page's projected document, for the hidden-citation resolver.
 * A stored chunk is found by its span, else by its text as one unique exact match. A text that is not a verbatim slice
 * (a fenced_code chunk: synthesized `[Lang] file:N-M` header, statements re-flowed; delivered evidence: `[observed DATE]`
 * header, `[…]` between windows) is split into its pieces, and each piece must be found, by exact text or whitespace-folded
 * text, as one unique match. A piece that is not found or not unique fails the whole text (the caller drops the row).
 */
import { chunkDocumentSpan, spanHoldsChunk, type PageDocument } from '../page-window/document.ts';
import { CHUNK_HEADER_RE } from '../chunkers/code.ts';

export type Range = { start: number; end: number };
export interface LocateView {
  doc: PageDocument;
  text: string;
  spans: Map<number, { chunk_source: string; projected_byte_start?: number | null; projected_byte_end?: number | null }>;
}
interface LocateRow { chunk_index?: number | null; chunk_source?: string | null; projected_byte_start?: number | null; projected_byte_end?: number | null }
/** whole: the row text is one verbatim slice of the document, so it can be cut back; else it is rebuilt from pieces. */
export interface Located { ranges: Range[]; whole: boolean }

const OBSERVED_HEADER_RE = /^\[observed [^\]\n]*\][^\n]*\n/;
const OMISSION_RE = /\n\n\[…\]\n\n/;
const CUT_MARKER_RE = /\n\n\[…\]$/;
const MIN_PIECE_BYTES = 16;
const folds = new WeakMap<LocateView, { solid: string; at: number[] }>();

export function locate(view: LocateView, row: LocateRow, text: string): Located | null {
  const stored = typeof row.chunk_index === 'number' ? view.spans.get(row.chunk_index) : undefined;
  for (const candidate of [row, stored]) {
    if (!candidate?.chunk_source) continue;
    const span = chunkDocumentSpan(view.doc, { chunk_source: candidate.chunk_source, projected_byte_start: candidate.projected_byte_start, projected_byte_end: candidate.projected_byte_end });
    if (span && spanHoldsChunk(view.doc, span, text)) return { ranges: [span], whole: true };
  }
  const exact = exactRange(view, text.trim());
  if (exact) return { ranges: [exact], whole: true };
  const ranges: Range[] = [];
  for (const piece of piecesOf(row, text)) {
    const at = exactRange(view, piece) ?? foldedRange(view, piece);
    if (!at) return null;
    ranges.push(at);
  }
  return ranges.length ? { ranges, whole: false } : null;
}

function piecesOf(row: LocateRow, text: string): string[] {
  let body = text.replace(OBSERVED_HEADER_RE, '').replace(CUT_MARKER_RE, '');
  if (row.chunk_source === 'fenced_code') body = body.replace(CHUNK_HEADER_RE, '');
  return body.split(OMISSION_RE).map(p => (row.chunk_source === 'fenced_code' ? p.replace(CHUNK_HEADER_RE, '') : p).trim());
}

function exactRange(view: LocateView, needle: string): Range | null {
  if (Buffer.byteLength(needle, 'utf8') < MIN_PIECE_BYTES) return null;
  const at = view.text.indexOf(needle);
  if (at < 0 || view.text.indexOf(needle, at + 1) >= 0) return null;
  const start = Buffer.byteLength(view.text.slice(0, at), 'utf8');
  return { start, end: start + Buffer.byteLength(needle, 'utf8') };
}

/** The piece's non-whitespace characters as one unique run of the document's, mapped back to document bytes. */
function foldedRange(view: LocateView, piece: string): Range | null {
  const solid = piece.replace(/\s+/g, '');
  if (solid.length < MIN_PIECE_BYTES) return null;
  let fold = folds.get(view);
  if (!fold) {
    const at: number[] = [];
    let s = '';
    for (let i = 0; i < view.text.length; i++) { if (!/\s/.test(view.text[i]!)) { s += view.text[i]; at.push(i); } }
    fold = { solid: s, at };
    folds.set(view, fold);
  }
  const hit = fold.solid.indexOf(solid);
  if (hit < 0 || fold.solid.indexOf(solid, hit + 1) >= 0) return null;
  const from = fold.at[hit]!;
  const to = fold.at[hit + solid.length - 1]! + 1;
  const start = Buffer.byteLength(view.text.slice(0, from), 'utf8');
  return { start, end: start + Buffer.byteLength(view.text.slice(from, to), 'utf8') };
}
