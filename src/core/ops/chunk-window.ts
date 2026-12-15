/**
 * get_chunks: one window of a page's chunks as this caller may read them, and the refill that keeps a cut list honest
 * when a remote reader's hidden-citation filter drops whole chunks.
 *
 * - A chunk is checked against its page's visible canonical body, so a continuation chunk of a hidden citation never
 *   slips through as standalone text (mirror of get_page). A member preview (`--as`, remote false with
 *   applyRemoteReadPolicy) answers through the same filter.
 * - Hidden chunks drop before the list is cut: the next window is read until the limit is filled or the page ends, so
 *   the last row's truncated / next_from_index still say where to continue.
 * - A page with a citation this caller cannot read does not report its raw chunk count (it counts the hidden chunks).
 * - A segmented body that cannot be opened fails closed: no chunk text, no raw error, no count.
 */
import { readsAsNonOwner } from '../access/read-audience.ts';
import { segmentedOwnerOnlyError } from '../access/segmented-owner-only.ts';
import type { Chunk } from '../types.ts';
import { dropHeldFenceRows, stampPageTrust } from '../eligibility/stamp.ts';
import { worldOnlyFacts } from '../search/private-visibility.ts';
import { pageQuoteInfoById, quotePageText, quotesStored } from '../search/transcript-quote.ts';
import { isOperatorMeetingRow } from '../search/operator-meetings.ts';
import type { OperationContext } from './contract.ts';
import type { readPolicyOpts } from './context.ts';
import { visibleCanon, visibleChunkTextFor, segmentedDocHidden } from './timeline-quote.ts';

type Scope = Awaited<ReturnType<typeof readPolicyOpts>>;
type PageState = { canon: string[] | null; hasHidden: boolean; failed?: true };

/** Windows read past the first one to refill a list a hidden-citation filter thinned. */
const CHUNK_REFILL_ROUNDS = 16;

export interface ChunkWindow {
  chunks: Chunk[];
  /** The page cites a page this caller cannot read: its raw chunk count stays unreported. */
  hidden: boolean;
  /** A segmented body could not be opened: nothing of the page is returned. */
  failed: boolean;
  totalChunks: number;
  maxChunkIndex: number | null;
  /** Where the next call starts when this list stopped before its last window ended; else undefined. */
  cutAt?: number;
  /** The start of the last window read. */
  windowFrom: number;
}

/** The page's chunks from `fromIndex`, filled to `limit` readable chunks when hidden chunks dropped. */
export async function readChunkWindows(ctx: OperationContext, slug: string, scope: Scope, floor: unknown, fromIndex: number, limit: number): Promise<ChunkWindow> {
  const states = new Map<number, PageState>();
  let windowFrom = fromIndex;
  let w = await readOneWindow(ctx, slug, scope, floor, windowFrom, limit, states);
  const out: ChunkWindow = { chunks: w.chunks, hidden: w.hidden, failed: w.failed, totalChunks: w.totalChunks, maxChunkIndex: w.maxChunkIndex, windowFrom };
  for (let round = 0; round < CHUNK_REFILL_ROUNDS && !out.failed && out.hidden && out.chunks.length < limit
    && w.maxChunkIndex !== null && w.maxChunkIndex >= windowFrom + limit; round++) {
    windowFrom += limit;
    w = await readOneWindow(ctx, slug, scope, floor, windowFrom, limit, states);
    out.failed ||= w.failed;
    out.windowFrom = windowFrom;
    out.maxChunkIndex = w.maxChunkIndex;
    for (const chunk of w.chunks) {
      if (out.chunks.length === limit) { out.cutAt = chunk.chunk_index; break; }
      out.chunks.push(chunk);
    }
    if (out.cutAt !== undefined) break;
  }
  if (out.failed) out.chunks = [];
  return out;
}

async function readOneWindow(ctx: OperationContext, slug: string, scope: Scope, floor: unknown, fromIndex: number, limit: number, states: Map<number, PageState>) {
  const page = await ctx.engine.getChunkPage(slug, { ...scope, fromIndex, limit });
  // GST-2891: a held row is looked up under the source and slug of the page each chunk belongs to.
  const refs = new Map((await ctx.engine.listPageRefsByIds([...new Set(page.chunks.map(c => c.page_id))])).map(o => [Number(o.id), o] as const));
  const owners = worldOnlyFacts(ctx.remote) && page.chunks.length ? refs : null;
  const kept = owners ? (await dropHeldFenceRows(ctx.engine, page.chunks.map(c => ({ ...c, slug: owners.get(c.page_id)?.slug ?? '', source_id: owners.get(c.page_id)?.source_id }))))
    .map(({ source_id: _source, slug: _slug, ...chunk }) => chunk) : page.chunks;
  // #5575: a chunk's tier is its page's (lowered by a fence trust marker); rows below the floor read as missing.
  const stamped = (await stampPageTrust(ctx.engine, kept.map(c => ({ ...c, slug })), floor as never)).map(({ slug: _slug, ...chunk }) => chunk);
  const filtered = !(ctx.remote === false && ctx.applyRemoteReadPolicy !== true);
  let visible = stamped;
  let hidden = false;
  let failed = false;
  if (filtered) {
    for (const pageId of [...new Set(stamped.map(c => Number(c.page_id)))]) {
      if (!states.has(pageId)) states.set(pageId, await pageState(ctx, slug, refs.get(pageId), pageId));
      const state = states.get(pageId)!;
      hidden ||= state.hasHidden;
      failed ||= state.failed === true;
    }
    visible = [];
    for (const c of stamped) {
      if (typeof c.chunk_text !== 'string' || !c.chunk_text) { visible.push(c); continue; }
      const state = states.get(Number(c.page_id));
      const shown = state?.hasHidden && state.canon
        ? await visibleChunkTextFor(ctx, String(refs.get(Number(c.page_id))?.source_id ?? 'default'), c.chunk_text, state.canon)
        : c.chunk_text;
      if (!shown) continue; // a chunk whose whole text is a hidden citation's continuation is not this caller's to read
      visible.push(shown === c.chunk_text ? c : { ...c, chunk_text: shown });
    }
  }
  // GST-687: an untrusted reader gets a chat page's chunks, or chunks below the owner's tier, quoted (tool calls summarized on a chat page).
  // GST-4961: a verified operator-authored meeting's chunks are not a chat page's.
  const info = ctx.remote === false ? null : await pageQuoteInfoById(ctx.engine, stamped.map(c => c.page_id));
  const chunks = info === null ? visible : visible.map(c => {
    const type = info.types.get(c.page_id);
    const own = isOperatorMeetingRow(info.operatorMeetings, { type, page_id: c.page_id, chunk_text: c.chunk_text, trust_tier: (c as { trust_tier?: unknown }).trust_tier });
    return quotesStored(type, (c as { trust_tier?: unknown }).trust_tier, own) ? { ...c, chunk_text: quotePageText(c.chunk_text, slug, type, own), quoted: 'transcript' as const } : c;
  });
  return { chunks: chunks as Chunk[], hidden, failed, totalChunks: page.total_chunks, maxChunkIndex: page.max_chunk_index };
}

/** One page's hidden-citation state for this caller; an unresolvable page or an unreadable segmented body fails closed. */
async function pageState(ctx: OperationContext, slug: string, ref: { slug: string; source_id: string } | undefined, pageId: number): Promise<PageState> {
  if (!ref) return { canon: [], hasHidden: true };
  const [meta] = await ctx.engine.executeRaw<{ body_storage: string | null }>('SELECT body_storage FROM pages WHERE id=$1', [pageId]);
  if (meta?.body_storage === 'segmented') {
    // A non-owner never reaches this scan (get_chunks refuses first). The scan is for an owner whose reads are restricted.
    if (readsAsNonOwner(ctx)) throw segmentedOwnerOnlyError(slug, ref.source_id);
    let docHidden: boolean;
    try {
      const body = await (await import('../page-body/read-range.ts')).openSegmentedBody(ctx.engine, { pageId });
      const seg = await (await import('../page-window/segmented.ts')).segmentedReadDocument(ctx.engine, body);
      docHidden = await segmentedDocHidden(ctx, ref.source_id, seg);
    } catch {
      return { canon: [], hasHidden: true, failed: true };
    }
    if (docHidden) throw segmentedOwnerOnlyError(slug, ref.source_id);
    return { canon: null, hasHidden: false };
  }
  const snap = await ctx.engine.readPageSnapshot(ref.slug, { sourceId: ref.source_id });
  const truth = snap?.page?.compiled_truth ?? '';
  const timeline = snap?.page?.timeline ?? '';
  const canon = snap?.page ? await visibleCanon(ctx, ref.source_id, truth, timeline) : [];
  return { canon, hasHidden: !snap?.page || canon[0] !== truth || canon[1] !== timeline };
}
