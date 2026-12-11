/**
 * SRF (ruling A2): the hidden-citation check of a segmented page whose segment read failed. The page's stored chunk rows
 * stand in for its text, but only when they hold all of it: every text chunk_index from 0 to the stored maximum is
 * present, and in each segment with a projection the spanned chunks start at 0 and leave no gap wider than 1 byte (the
 * chunker trims the whitespace between chunks). Each chunk text is checked, and so is each line rebuilt across a chunk
 * or segment boundary (a line open at the end of a segment is carried through a first chunk that holds no newline, so a
 * bullet cut over three pieces is rebuilt whole), so a bullet header split between two chunks is still seen. Any hidden
 * block, or any doubt, drops every hit of the page: a segment that holds a facts fence is never judged from its chunks,
 * and one whose last chunk ends more than the trimmed byte short of its projected bytes lost a chunk (carbon 11).
 * Residual: a chunk lost from a segment with no projection (a fenced chunk keeps no span) cannot be seen here.
 */
import type { BrainEngine } from '../engine.ts';
import type { BodyRow, SegmentedBody } from '../page-body/read-range.ts';
import type { ChunkWindowChunk, ChunkWindowOpts, ChunkWindowPage, ChunkWindowRequest } from './chunk-windows.ts';
import { hiddenSourceSlugs } from '../timeline-source-blocks.ts';

/** Cap on the chunk rows the fallback reads; a page with more drops its hits. */
export const FALLBACK_MAX_ROWS = 50_000;
const LAST_INDEX = 2_147_483_647;

type Spanned = ChunkWindowChunk & { projected_byte_start: number; projected_byte_end: number };
type Read = (requests: ChunkWindowRequest[], opts: ChunkWindowOpts) => Promise<ChunkWindowPage[]>;

/** True when the page's hits must drop: its chunks do not tile it, or a hidden citation block shows in them. */
export async function segmentFallbackDrops(engine: BrainEngine, page: ChunkWindowPage, body: SegmentedBody, read: Read,
  hidden: (slug: string) => Promise<boolean>): Promise<boolean> {
  const [stored] = await read([{ page_id: page.page_id, from_index: 0, to_index: LAST_INDEX, priority: 0 }],
    { chunkSources: ['compiled_truth', 'timeline', 'fenced_code'], maxRows: FALLBACK_MAX_ROWS });
  if (!stored || stored.row_limited) return true;
  const indexes = new Set(stored.chunks.map(c => c.chunk_index));
  if (indexes.size !== stored.chunks.length || indexes.size !== stored.max_chunk_index + 1
    || stored.chunks.some(c => c.chunk_index < 0 || c.chunk_index > stored.max_chunk_index)) return true;
  const byOccurrence = new Map<number, Spanned[]>();
  for (const c of stored.chunks) {
    if (typeof c.projected_byte_start !== 'number' || typeof c.projected_byte_end !== 'number' || c.occurrence_id === undefined) continue;
    const list = byOccurrence.get(Number(c.occurrence_id)) ?? [];
    list.push(c as Spanned);
    byOccurrence.set(Number(c.occurrence_id), list);
  }
  for (const list of byOccurrence.values()) list.sort((a, b) => a.projected_byte_start - b.projected_byte_start || a.projected_byte_end - b.projected_byte_end);
  const rows = [...body.rows].sort((a, b) => a.seq - b.seq);
  if (rows.some(row => row.hasFacts || (row.staticProjBytes > 0 && !tiles(byOccurrence.get(row.occurrenceId) ?? [], row.staticProjBytes)))) return true;
  const lines = crossingLines(rows, byOccurrence);
  if (!lines) return true;
  const texts = [...stored.chunks.map(c => c.chunk_text), ...lines.flatMap(bulletStarts)];
  const seen = new Map<string, Promise<boolean>>();
  const once = (slug: string) => seen.get(slug) ?? (seen.set(slug, hidden(slug)), seen.get(slug)!);
  for (const text of texts) {
    if (text.includes('|') && (await hiddenSourceSlugs(engine, page.source_id, [text], once)).size > 0) return true;
  }
  return false;
}

/**
 * The spanned chunks start at 0 and each starts at most 1 byte past the furthest end so far (overlaps allowed), and the
 * last one ends within the trimmed byte of the segment's projected bytes.
 */
function tiles(spans: readonly Spanned[], projected: number): boolean {
  if (spans.length === 0 || spans[0]!.projected_byte_start !== 0) return false;
  let end = 0;
  for (const s of spans) {
    if (s.projected_byte_start > end + 1) return false;
    end = Math.max(end, s.projected_byte_end);
  }
  return end + 1 >= projected;
}

/** Cap on the open-line variants carried across segments; a page past it drops its hits. */
const MAX_OPEN_LINES = 8;

/**
 * The lines that cross a chunk boundary (inside a segment, by byte span) or a segment boundary (in the same region),
 * rebuilt from the open last line before the boundary and the first line after it. A boundary line holds no newline,
 * so its byte offsets are exact; the neighbouring offsets and both joins of a 1-byte gap are checked too. A first chunk
 * with no newline is wholly one line fragment, so the open line is carried through it into the next chunk (the chunker
 * trims the whitespace at a segment's edge, so the carry is tried with and without a space). Null: too many variants.
 */
function crossingLines(rows: readonly BodyRow[], byOccurrence: ReadonlyMap<number, Spanned[]>): string[] | null {
  const out: string[] = [];
  let opens: string[] = [];
  let region: string | undefined;
  for (const row of rows) {
    const spans = byOccurrence.get(row.occurrenceId) ?? [];
    if (row.region !== region) { opens = []; region = row.region; }
    if (spans.length === 0) { opens = []; continue; }
    const first = headOf(spans[0]!.chunk_text);
    for (const open of opens) out.push(open + first, `${open} ${first}`);
    const carried = opens.length > 0 && !spans[0]!.chunk_text.includes('\n');
    const seeds = carried ? opens.flatMap(open => [open + first, `${open} ${first}`]) : [''];
    opens = [...new Set(seeds.map(seed => scanRow(spans, carried ? seed : '', out)).filter(Boolean))];
    if (opens.length > MAX_OPEN_LINES) return null;
  }
  return out;
}

/** The lines rebuilt across the chunk boundaries of one segment; returns its open last line (seeded: the first chunk is in it). */
function scanRow(spans: readonly Spanned[], seed: string, out: string[]): string {
  let tail = seed;
  let end = seed ? spans[0]!.projected_byte_end : -2;
  for (const s of seed ? spans.slice(1) : spans) {
    const head = headOf(s.chunk_text);
    const tailStart = end - Buffer.byteLength(tail, 'utf8');
    let joined: string | null = null;
    if (tail && s.projected_byte_start > tailStart && s.projected_byte_start <= end) {
      const k = end - s.projected_byte_start;
      const bytes = Buffer.from(head, 'utf8');
      for (const d of [-1, 1]) out.push(tail + bytes.subarray(Math.max(0, k + d)).toString('utf8'));
      joined = tail + bytes.subarray(k).toString('utf8');
    } else if (tail && s.projected_byte_start === end + 1) {
      out.push(tail + head);
      joined = `${tail} ${head}`;
    }
    if (joined !== null) out.push(joined);
    if (s.projected_byte_end < end) continue;
    tail = joined !== null && !s.chunk_text.includes('\n') ? joined : s.chunk_text.slice(s.chunk_text.lastIndexOf('\n') + 1);
    end = s.projected_byte_end;
  }
  return tail;
}

/**
 * The start of a dated bullet in any form the source filter accepts (TIMELINE_LINE_RE and TIMELINE_LINE_RE_CN): an
 * optional dash, then a bold ISO date or a CJK date (bold or not). No whitespace is required before it: the gap byte of a
 * join may be the newline, so the rebuilt line holds the previous line's text right up to the bullet.
 */
const BULLET_START_RE = /(?:-\s*)?(?:\*\*\d{4}-\d{2}-\d{2}\*\*|(?:\*\*)?\d{4}年\d{1,2}月\d{1,2}日?(?:\*\*)?)/g;

/** A rebuilt line and each of its tails that starts at a bullet marker: the gap byte of a join may be the newline before it. */
function bulletStarts(line: string): string[] {
  const out = [line];
  for (const m of line.matchAll(BULLET_START_RE)) if (m.index > 0) out.push(line.slice(m.index));
  return out;
}

const headOf = (text: string) => { const nl = text.indexOf('\n'); return nl < 0 ? text : text.slice(0, nl); };
