/**
 * C3-5: one resolver for every surface that hands an untrusted reader a stored chunk (get_chunks, get_page
 * around_chunk_id, search/query/assemble_evidence/recall hits). The text filter (filterSourceBlocks) strips a hidden
 * citation block only when the chunk holds its bullet line; a chunk the chunker cut inside a block (its continuation)
 * holds no bullet line, so the filter cannot see it. The resolver locates each chunk in its page's projected document
 * (the stored span when spanHoldsChunk passes, else a unique text match) and drops it when a hidden block starts
 * before the chunk and runs into it; a chunk it cannot locate on a page with a hidden block is dropped too, and so is
 * every chunk of a segmented page that holds one (a failed segment read checks its stored chunks instead, SRF). A
 * segmented page is read only when its source holds a page hidden from the caller (one cheap read per source per call;
 * a failed one counts as yes). Fail closed: a page the batched read does not return is dropped.
 * A trusted local caller returns before any read; one batched page read per call, one view per distinct page.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import type { ChunkWindowOpts, ChunkWindowPage, ChunkWindowRequest } from './chunk-windows.ts';
import { chunkDocumentSpan, readPageDocument, spanHoldsChunk, TIMELINE_SEPARATOR, type PageDocument } from '../page-window/document.ts';
import { openSegmentedBody, segmentedRegionTexts } from '../page-body/read-range.ts';
import { hiddenBlockRanges, hiddenSourceSlugs } from '../timeline-source-blocks.ts';
import { unquoteAnyTranscriptText } from './transcript-quote.ts';
import { segmentFallbackDrops } from './hidden-citation-fallback.ts';

/** The one read the resolver makes per call (a seam tests count). */
export const citationReads = {
  pages: (engine: BrainEngine, requests: ChunkWindowRequest[], opts: ChunkWindowOpts): Promise<ChunkWindowPage[]> => engine.getChunkWindows(requests, opts),
};

export interface CitationChunk {
  page_id: number | string;
  /** 'fact': a saved-fact hit (page_id 0) cites no page; the facts arm already admitted it, so it passes unchanged. */
  result_type?: string | null;
  chunk_index?: number | null;
  chunk_source?: string | null;
  chunk_text?: unknown;
  projected_byte_start?: number | null;
  projected_byte_end?: number | null;
}

type Range = { start: number; end: number };
/** drop: every chunk of the page drops (missing, or a segmented page with a hidden block). */
type PageView = { drop: true } | { drop: false; doc: PageDocument; text: string; hidden: Range[];
  spans: Map<number, { chunk_source: string; projected_byte_start?: number | null; projected_byte_end?: number | null }> };

/** Per-call views keyed by the call's params object, so a search's pre- and post-evidence passes read once. */
const views = new WeakMap<object, Map<number, PageView>>();

export async function withoutHiddenCitationChunks<T extends CitationChunk>(ctx: OperationContext, rows: T[], call?: object): Promise<T[]> {
  if (ctx.remote === false || rows.length === 0) return rows;
  const cache = call ? views.get(call) ?? new Map<number, PageView>() : new Map<number, PageView>();
  if (call) views.set(call, cache);
  // COST: per call (or request) and source, whether the source holds any page hidden from the caller (fail closed).
  const sourceHides = async (sourceId: string) =>
    (await import('../persistence/page-visibility.ts')).remoteSourceHidesAnyOnce(call ?? ctx, ctx.engine, sourceId);
  const want = new Map<number, Set<number>>();
  for (const r of rows) {
    if (r.result_type === 'fact') continue;
    const id = Number(r.page_id);
    if (cache.has(id)) continue;
    const set = want.get(id) ?? new Set<number>();
    if (typeof r.chunk_index === 'number') set.add(r.chunk_index);
    want.set(id, set);
  }
  if (want.size > 0) {
    const requests: ChunkWindowRequest[] = [];
    for (const [page_id, idx] of want) {
      for (const i of idx.size ? idx : [0]) requests.push({ page_id, from_index: i, to_index: i, priority: requests.length });
    }
    const pages = await citationReads.pages(ctx.engine, requests, { chunkSources: ['compiled_truth', 'timeline'], maxRows: requests.length });
    const byId = new Map(pages.map(p => [Number(p.page_id), p] as const));
    await Promise.all([...want.keys()].map(async id => {
      const page = byId.get(id);
      cache.set(id, page ? await pageView(ctx, page, sourceHides).catch((): PageView => ({ drop: true })) : { drop: true });
    }));
  }
  return rows.flatMap(r => {
    if (r.result_type === 'fact') return [r];
    const kept = keep(cache.get(Number(r.page_id)), r);
    return kept ? [kept === true ? r : { ...r, chunk_text: kept.text }] : [];
  });
}

async function pageView(ctx: OperationContext, page: ChunkWindowPage, sourceHides: (sourceId: string) => Promise<boolean>): Promise<PageView> {
  const { remoteTargetHidden } = await import('../persistence/page-visibility.ts');
  const hidden = (slug: string) => remoteTargetHidden(ctx.engine, true, page.source_id, slug);
  const kept: PageView = { drop: false, doc: { bytes: Buffer.alloc(0), timelineByte: -1 }, text: '', hidden: [], spans: new Map() };
  if (page.segmented) {
    // COST: no page of the source is hidden from the caller, so no citation on this page can be.
    if (!await sourceHides(page.source_id)) return kept;
    const body = await openSegmentedBody(ctx.engine, { pageId: page.page_id });
    // SRF: a failed segment read falls back to the page's stored chunks, kept only when they tile it and hide nothing.
    const texts = await segmentedRegionTexts(ctx.engine, body).catch(() => null);
    const drops = texts ? (await hiddenSourceSlugs(ctx.engine, page.source_id, texts, hidden)).size > 0
      : await segmentFallbackDrops(ctx.engine, page, body, (requests, opts) => citationReads.pages(ctx.engine, requests, opts), hidden);
    return drops ? { drop: true } : kept;
  }
  const doc = await readPageDocument(ctx.engine, page);
  const text = doc.bytes.toString('utf8');
  // Truth and timeline separately, so an unclosed fence in compiled truth cannot hide the timeline's bullets.
  const truthEnd = doc.timelineByte < 0 ? doc.bytes.length : doc.timelineByte - Buffer.byteLength(TIMELINE_SEPARATOR, 'utf8');
  const parts: Array<[number, number]> = doc.timelineByte < 0 ? [[0, truthEnd]] : [[0, truthEnd], [doc.timelineByte, doc.bytes.length]];
  const ranges: Range[] = [];
  for (const [from, to] of parts) {
    for (const r of await hiddenBlockRanges(ctx.engine, page.source_id, doc.bytes.subarray(from, to).toString('utf8'), hidden)) ranges.push({ start: from + r.start, end: from + r.end });
  }
  return { drop: false, doc, text, hidden: ranges, spans: new Map(page.chunks.map(c => [c.chunk_index, c] as const)) };
}

/** true: the row stays as it is; { text }: it stays cut back to the text before a hidden block; false: it drops. */
function keep(view: PageView | undefined, row: CitationChunk): boolean | { text: string } {
  if (!view || view.drop) return false;
  if (view.hidden.length === 0) return true;
  // Delivered evidence arrives already quoted; it is located by the text inside the fence.
  const text = typeof row.chunk_text === 'string' ? unquoteAnyTranscriptText(row.chunk_text) : '';
  if (!text.trim()) return true;
  const at = locate(view, row, text);
  if (!at) return false;
  // A hidden block that starts inside the chunk is stripped by the text filter (the chunk holds its bullet line);
  // one that starts before the chunk and runs into it is a continuation the filter cannot see.
  if (view.hidden.some(h => h.start < at.start && h.end > at.start)) return false;
  // carbon 9: a slice that ends inside a hidden block holds its header cut short of the ' — ' delimiter (a lead cut at
  // 200 or 240 characters, a block cut to fit), which the text filter cannot see either. Keep only what lies before it.
  const cut = view.hidden.find(h => h.start >= at.start && h.start < at.end && at.end < h.end)?.start;
  if (cut === undefined) return true;
  // A quoted row keeps its frame whole or not at all; so does any row whose text does not map onto the located span.
  if (text !== row.chunk_text) return false;
  const before = view.doc.bytes.subarray(at.start, cut).toString('utf8');
  const solid = before.replace(/\s+/g, '');
  let left = solid.length;
  let end = 0;
  while (end < text.length && left > 0) { if (!/\s/.test(text[end]!)) left--; end++; }
  const kept = text.slice(0, end).trimEnd();
  return kept && kept.replace(/\s+/g, '') === solid ? { text: kept } : false;
}

function locate(view: Extract<PageView, { drop: false }>, row: CitationChunk, text: string): Range | null {
  const stored = typeof row.chunk_index === 'number' ? view.spans.get(row.chunk_index) : undefined;
  for (const candidate of [row, stored]) {
    if (!candidate?.chunk_source) continue;
    const span = chunkDocumentSpan(view.doc, { chunk_source: candidate.chunk_source, projected_byte_start: candidate.projected_byte_start, projected_byte_end: candidate.projected_byte_end });
    if (span && spanHoldsChunk(view.doc, span, text)) return span;
  }
  const needle = text.trim();
  if (Buffer.byteLength(needle, 'utf8') < 16) return null;
  const at = view.text.indexOf(needle);
  if (at < 0 || view.text.indexOf(needle, at + 1) >= 0) return null;
  const start = Buffer.byteLength(view.text.slice(0, at), 'utf8');
  return { start, end: start + Buffer.byteLength(needle, 'utf8') };
}
