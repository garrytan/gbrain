/**
 * Resolution & Chunks operation cluster — pure move from operations.ts
 * (v0.46.x tranche 2). Op consts stay module-private; `chunksOperations`
 * below lists them in EXACTLY the order they appear in the canonical
 * `operations` array in ../operations.ts. Never import from
 * '../operations.ts' here (cycle).
 */

import { MIN_TRUST_PARAM, resolveReadEligibility } from '../eligibility/policy.ts';
import { dropHeldFenceRows, stampPageTrust } from '../eligibility/stamp.ts';
import { worldOnlyFacts } from '../search/private-visibility.ts';
import { pageQuoteInfoById, quotePageText, quotesStored } from '../search/transcript-quote.ts';
import { isOperatorMeetingRow } from '../search/operator-meetings.ts';
import type { Operation } from './contract.ts';
import { opError } from './contract.ts';
import { readPolicyOpts } from './context.ts';
import { federatedSearchScope, parseSourceIdParam } from './context.ts';
import { invalidParam } from './op-fix.ts';
import { GET_CHUNKS_DEFAULT_LIMIT, GET_CHUNKS_REMOTE_MAX_LIMIT, pagingLimit, reportChunkPage } from './read-paging.ts';
import { withoutHiddenSourceBullets } from './timeline-quote.ts';

// --- Resolution & Chunks ---

const resolve_slugs: Operation = {
  name: 'resolve_slugs',
  mutating: false,
  idempotent: true,
  outputRedaction: 'no_stored_text',
  description: 'Fuzzy-match a partial slug or title to page slugs. Use when a slug is uncertain. Needs read scope.',
  params: {
    partial: { type: 'string', required: true, description: 'Partial slug or title.' },
    source_id: {
      type: 'string',
      description: "One source, or '__all__'.",
    },
  },
  handler: async (ctx, p) => {
    // #3242: was fully UNSCOPED — the one read that leaked every source's
    // slugs to any caller (the reporter's "resolve_slugs sees them but
    // get_page doesn't" matrix). Route through the same visibility set as
    // get_page/search: grant > federated set > scalar source. An explicit
    // per-call source_id narrows through resolveRequestedScope.
    const sourceIdParam = parseSourceIdParam(p.source_id, 'resolve_slugs', { allowAll: true });
    const scope = federatedSearchScope(ctx, sourceIdParam);
    return ctx.engine.resolveSlugs(p.partial as string, await readPolicyOpts(ctx, scope));
  },
  scope: 'read',
};

const get_chunks: Operation = {
  name: 'get_chunks',
  mutating: false,
  idempotent: true,
  outputRedaction: { exempt: 'explicit chunk read by slug, the page-read twin of get_page (CEO-17 raw-read exception)' },
  description: `Return a page's indexed content chunks (the units search ranks), in chunk_index order, ${GET_CHUNKS_DEFAULT_LIMIT} at a time by default. Use when debugging why search did or did not match a page. A large page has more chunks than one call returns: the last chunk of a cut list carries truncated: true and next_from_index, _meta.pagination carries total_chunks and next_from_index, and a listing_truncated notice names the next call (from_index). Needs read scope. On page_not_found: resolve the slug with resolve_slugs.`,
  params: {
    slug: { type: 'string', required: true, description: 'Slug of the page whose content chunks to return.' },
    min_trust: MIN_TRUST_PARAM,
    from_index: { type: 'number', description: 'Return chunks from this chunk_index on (a non-negative integer). Default 0.' },
    limit: { type: 'number', minimum: 1, description: `How many chunk_index positions to return (a positive integer). Default ${GET_CHUNKS_DEFAULT_LIMIT}; MCP callers are capped at ${GET_CHUNKS_REMOTE_MAX_LIMIT}.` },
  },
  handler: async (ctx, p) => {
    const fromIndex = p.from_index === undefined || p.from_index === null ? 0 : p.from_index;
    if (!(typeof fromIndex === 'number' && Number.isSafeInteger(fromIndex) && fromIndex >= 0)) {
      throw invalidParam(ctx, 'get_chunks', 'from_index', 'get_chunks: from_index must be a non-negative integer.', { example: 50 });
    }
    const { limit, clampedFrom } = pagingLimit(ctx, 'get_chunks', p.limit, GET_CHUNKS_DEFAULT_LIMIT, GET_CHUNKS_REMOTE_MAX_LIMIT);
    // #2555: route through the canonical scope ladder (federated array >
    // scalar floor > nothing) instead of the pre-#2200 scalar-only pattern —
    // a federated grant could read the page via get_page but got [] here.
    const scope = await readPolicyOpts(ctx);
    // #4352 remediation: a `visibility: private` page's chunks read exactly
    // like a missing page's ([]) for untrusted callers — no existence oracle.
    // Large pages: one range of chunk_index per call, never every chunk.
    const page = await ctx.engine.getChunkPage(p.slug as string, { ...scope, fromIndex, limit });
    // #5575: a chunk's tier is its page's (lowered by a fence trust marker); rows below the floor read as missing.
    const { floor } = await resolveReadEligibility(ctx, { minTrust: p.min_trust });
    // GST-2891: a held row is looked up under the source and slug of the page each chunk belongs to.
    const refs = new Map((await ctx.engine.listPageRefsByIds([...new Set(page.chunks.map(c => c.page_id))])).map(o => [Number(o.id), o] as const));
    const owners = worldOnlyFacts(ctx.remote) && page.chunks.length ? refs : null;
    const kept = owners ? (await dropHeldFenceRows(ctx.engine, page.chunks.map(c => ({ ...c, slug: owners.get(c.page_id)?.slug ?? '', source_id: owners.get(c.page_id)?.source_id }))))
      .map(({ source_id: _source, slug: _slug, ...chunk }) => chunk) : page.chunks;
    const stamped = (await stampPageTrust(ctx.engine, kept.map(c => ({ ...c, slug: p.slug as string })), floor)).map(({ slug: _slug, ...chunk }) => chunk);
    // MUST (carbon 5 / neon NOTE 6): a remote reader's chunks answer through the same hidden-source filter as the
    // page body. A chunk is checked against its page's visible canonical body, so a continuation chunk of a hidden
    // citation never slips through as standalone text.
    // A member preview (`--as`, remote false with applyRemoteReadPolicy) answers through the same
    // hidden-citation filter a remote reader gets (mirror of claims.ts / find-pages.ts).
    const visible = ctx.remote === false && ctx.applyRemoteReadPolicy !== true ? stamped : await (async () => {
      const { visibleCanon, visibleChunkTextFor, segmentedDocHidden } = await import('./timeline-quote.ts');
      const states = new Map<number, { canon: string[] | null; hasHidden: boolean }>();
      for (const pageId of [...new Set(stamped.map(c => Number(c.page_id)))]) {
        const ref = refs.get(pageId);
        if (!ref) { states.set(pageId, { canon: [], hasHidden: true }); continue; }
        const [meta] = await ctx.engine.executeRaw<{ body_storage: string | null }>('SELECT body_storage FROM pages WHERE id=$1', [pageId]);
        if (meta?.body_storage === 'segmented') {
          const body = await (await import('../page-body/read-range.ts')).openSegmentedBody(ctx.engine, { pageId });
          const seg = await (await import('../page-window/segmented.ts')).segmentedReadDocument(ctx.engine, body);
          if (await segmentedDocHidden(ctx, ref.source_id, seg))
            throw opError('body_hidden_citation', `The chunks of page ${p.slug} are not readable through this connection.`, 'This page cites a page this connection cannot read, so its chunk text stays withheld. Read the page with get_page instead.');
          states.set(pageId, { canon: null, hasHidden: false });
          continue;
        }
        const snap = await ctx.engine.readPageSnapshot(ref.slug, { sourceId: ref.source_id });
        const truth = snap?.page?.compiled_truth ?? '';
        const timeline = snap?.page?.timeline ?? '';
        const canon = snap?.page ? await visibleCanon(ctx, ref.source_id, truth, timeline) : [];
        states.set(pageId, { canon, hasHidden: !snap?.page || canon[0] !== truth || canon[1] !== timeline });
      }
      const keptChunks: typeof stamped = [];
      for (const c of stamped) {
        if (typeof c.chunk_text !== 'string' || !c.chunk_text) { keptChunks.push(c); continue; }
        const state = states.get(Number(c.page_id));
        const shown = state?.hasHidden && state.canon
          ? await visibleChunkTextFor(ctx, String(refs.get(Number(c.page_id))?.source_id ?? 'default'), c.chunk_text, state.canon)
          : c.chunk_text;
        if (!shown) continue; // a chunk whose whole text is a hidden citation's continuation is not this caller's to read
        keptChunks.push(shown === c.chunk_text ? c : { ...c, chunk_text: shown });
      }
      return keptChunks;
    })();
    // GST-687: an untrusted reader gets a chat page's chunks, or chunks below the owner's tier, quoted (tool calls summarized on a chat page).
    // GST-4961: a verified operator-authored meeting's chunks are not a chat page's.
    const info = ctx.remote === false ? null : await pageQuoteInfoById(ctx.engine, stamped.map(c => c.page_id));
    const chunks = info === null ? visible : visible.map(c => {
      const type = info.types.get(c.page_id);
      const own = isOperatorMeetingRow(info.operatorMeetings, { type, page_id: c.page_id, chunk_text: c.chunk_text, trust_tier: (c as { trust_tier?: unknown }).trust_tier });
      return quotesStored(type, (c as { trust_tier?: unknown }).trust_tier, own) ? { ...c, chunk_text: quotePageText(c.chunk_text, p.slug as string, type, own), quoted: 'transcript' as const } : c;
    });
    const next = reportChunkPage(ctx, p, { fromIndex, limit, clampedFrom, returned: chunks.length, totalChunks: page.total_chunks, maxChunkIndex: page.max_chunk_index });
    if (next === undefined || chunks.length === 0) return chunks;
    return [...chunks.slice(0, -1), { ...chunks[chunks.length - 1], truncated: true, next_from_index: next }];
  },
  scope: 'read',
};


// Ops in EXACTLY the canonical `operations` array order.
export const chunksOperations: Operation[] = [resolve_slugs, get_chunks];
