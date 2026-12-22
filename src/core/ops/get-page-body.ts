/**
 * Large pages (Wave A read contract): get_page body modes.
 *
 *   body: 'full'    the page as today (compiled_truth, timeline, and `content`
 *                   with include_content); refused with
 *                   page_too_large_for_inline when the complete result does not
 *                   fit the connection's egress cap. Trusted local reads are
 *                   never refused.
 *   body: 'auto'    (default) 'full' up to mcp.inline_body_bytes (256 KB of
 *                   body), else the outline plus the first window.
 *   body: 'none'    metadata, revision, size and chunk/embedding counts, no text:
 *                   the cheap read before edit_page / put_page.
 *   body: 'outline' metadata, size and a paged outline.
 *   body: 'window'  metadata, size and one window chosen by one selector:
 *                   lines {from, count}, bytes {offset, length}, around_chunk_id
 *                   (+ context_lines) or cursor; none = from the start. With
 *                   several, cursor, then around_chunk_id, then lines, then
 *                   bytes applies, and `window_selector` names what was set aside.
 *
 * A partial shape NEVER carries compiled_truth, timeline or content, so no
 * caller can mistake a window for the page and write it back whole. Windows
 * and outlines slice the read projection (page-window/document.ts), the same
 * text for every caller; view 'markdown' slices the canonical round-trip
 * markdown `content` instead (thin-client complete downloads), with its
 * sha256 for verification.
 *
 * Precedence: a window selector means 'window' (body 'full', include_content
 * and content_only beside it are set aside; body 'none' or 'outline' beside it
 * is refused); otherwise an explicit `body` wins; without it include_content
 * or content_only mean 'full' (content_only keeps the round-trip shape),
 * gbrain's thin client means 'full' (an older thin
 * client renders compiled_truth as the whole page), a trusted local read means
 * 'full', anything else 'auto'.
 */
import type { Page } from '../types.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { appliesRemoteReadPolicy, callerIsOwner, currentCallerAccess, isPrivatePageForCaller, storedFactsShown, worldOnlyFacts } from '../search/private-visibility.ts';
import { remoteReadStrips } from '../remote-body.ts';
import { loadFenceChunkOverlay } from '../eligibility/fence-overlay.ts';
import { federatedSearchScope, parseSourceIdParam, readHolders } from './context.ts';
import { readPageEvents } from '../belief/page-at-time.ts';
import { dropHeldFenceRows } from '../eligibility/stamp.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import type { OperationContext, ParamDef } from './contract.ts';
import { opError, OperationError } from './contract.ts';
import { invalidParam, readFix } from './op-fix.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { isSegmentedPage, pageBodyBytes } from '../page-body/page-shape.ts';
import { deepResearchPageUrl, encodeDeepResearchId } from '../deep-research-id.ts';
import { encodedFrameBytes, EGRESS_CAP_CONFIG_KEYS, egressTransport, FRAME_RESERVE_BYTES, resultByteCap } from '../egress-budget.ts';
import { DEFAULT_INLINE_BODY_BYTES, chunkDocumentSpan, readPageDocument, spanHoldsChunk, type PageDocument } from '../page-window/document.ts';
import {
  DEFAULT_CONTEXT_LINES, DEFAULT_OUTLINE_LIMIT, DEFAULT_WINDOW_BYTES, HEADING_MAX_CHARS, MAX_CONTEXT_LINES, MAX_OUTLINE_LIMIT, MAX_WINDOW_BYTES,
  decodeCursor, encodeCursor, pageOutline, sha256Hex, totalLines, windowAround, windowForBytes, windowForLines, windowFrom,
  type PageOutline, type WindowSlice, type WindowView,
} from '../page-window/window.ts';
import {
  markdownDigest, markdownHead, readViewLines, segmentedBodyStrips, segmentedMarkdownDocument, segmentedOutline, segmentedReadDocument, tailDigest, type SegmentedDocument,
} from '../page-window/segmented.ts';
import { confirmBodyPin, hiddenBefore, openSegmentedBody, projectedLayout, type BodyPin } from '../page-body/read-range.ts';
import { OUTLINE_MAX_HEADINGS, type FactsSlot, type OutlineHeading } from '../page-body/segmenter.ts';
import { inlineRegions, inlineTailDigest } from '../page-body/tail-digest.ts';
import { TIMELINE_SEPARATOR } from '../page-window/document.ts';
import { normalizeParsedSectionHeading, normalizeSectionHeading, scanMarkdownSectionsStream } from '../markdown-sections.ts';
import { renderTrustedText, type TrustFields } from '../eligibility/labels.ts';
import { WHOLE_READ_BODY_MAX_CHARS } from '../engine-constants.ts';
import { isEnforcedMemberContext } from './read-paging.ts';
import { fenceTranscriptText, neutralizeToolCalls } from '../search/transcript-quote.ts';
import { pageTrustForRead, quotedPageMeta, type QuarantinedView } from './get-page-projection.ts';
import { GET_PAGE_SLICE_PARAMS, parseSliceRequest, readGrep, readSectionWithSpan, sliceCharBudget, type SliceRequest } from './get-page-slice.ts';
import { inspectSlugLineAnchor, LINE_ANCHOR_CONTEXT, MAX_LINE_ANCHOR_SPAN, parseSlugLineAnchor, type ParsedLineAnchor, type SlugLineAnchorResult } from '../line-anchors.ts';
export { inspectSlugLineAnchor, MAX_LINE_ANCHOR_SPAN, parseSlugLineAnchor, type ParsedLineAnchor };

export const BODY_MODES = ['auto', 'full', 'none', 'outline', 'window'] as const;
export type BodyMode = typeof BODY_MODES[number];
export const INLINE_BODY_BYTES_KEY = 'mcp.inline_body_bytes';
/** `auto` returns the whole body up to this many bytes of compiled truth plus timeline. */
export { DEFAULT_INLINE_BODY_BYTES };
/** Room a partial response keeps for its metadata, notices and escaping inside the egress cap. */
const ENVELOPE_RESERVE_BYTES = 64 * 1024;
/** The first window `auto` returns next to the outline. */
const AUTO_WINDOW_BYTES = 16_000;

/** Advertised in get_brain_identity.capabilities: this host speaks the windowed get_page contract (body modes, cursors, view markdown + sha256). */
export const LARGE_PAGES_CAPABILITY = 'large_pages_v1';

export const GET_PAGE_BODY_PARAMS: Record<string, ParamDef> = {
  body: { type: 'string', enum: [...BODY_MODES], description: 'auto: whole up to 256 KB, else outline + window; a window\'s edit_target is edit_page `within`. none: revision + size + tail_sha256 (append_page expected_tail_sha256).', fullSurfaceOnly: true },
  lines: { type: 'object', cliRange: ['from', 'count'], description: 'Window: 1-based lines.', properties: { from: { type: 'number', required: true }, count: { type: 'number', required: true } }, fullSurfaceOnly: true },
  bytes: { type: 'object', cliRange: ['offset', 'length'], description: 'Window: UTF-8 bytes of size.total_bytes, not body_bytes (snapped to a line start).', properties: { offset: { type: 'number', required: true }, length: { type: 'number', required: true } }, fullSurfaceOnly: true },
  around_chunk_id: { type: 'number', minimum: 1, description: 'Window around a search hit chunk_id.', fullSurfaceOnly: true },
  context_lines: { type: 'number', description: 'Lines around around_chunk_id (20).', fullSurfaceOnly: true },
  cursor: { type: 'string', description: 'next_cursor: read on.', fullSurfaceOnly: true },
  max_bytes: { type: 'number', minimum: 1, description: 'Window bytes (40000).', fullSurfaceOnly: true },
  view: { type: 'string', enum: ['read', 'markdown'], description: 'markdown: page the round-trip content.', fullSurfaceOnly: true },
  outline_from: { type: 'number', description: 'Outline next_from_index.', fullSurfaceOnly: true },
  ...GET_PAGE_SLICE_PARAMS,
};

type Selector =
  | { kind: 'lines'; from: number; count: number }
  | { kind: 'bytes'; offset: number; length: number }
  | { kind: 'around'; chunkId: number }
  | { kind: 'cursor'; raw: string };

/** Several window selectors: the first of these applies, most specific first (GBRA-280: GPT-6.1 Sol sends them all and never followed the refusal's fix). */
const SELECTOR_ORDER: readonly Selector['kind'][] = ['cursor', 'around', 'lines', 'bytes'];
const PRECEDENCE_NOTE = 'get_page reads one window: cursor, then around_chunk_id, then lines, then bytes.';
const CONTENT_SET_ASIDE_NOTE = "This window is not the page's content: put_page with it would replace the whole page with this window, so edit through edit_page with edit_target, or read with include_content alone.";
const selectorParam = (s: Selector) => (s.kind === 'around' ? 'around_chunk_id' : s.kind);

/** The response's account of a read that set window arguments aside: what applied, what was ignored, and the rule. */
function selectorNote(applied: Selector, ignored: string[], failed: Array<[string, string]> = []): { applied: string; ignored: string[]; note: string } {
  const list = (ks: string[]) => ks.length > 1 ? `${ks.slice(0, -1).join(', ')} and ${ks[ks.length - 1]}` : ks[0]!;
  const rest = ignored.filter(k => !failed.some(([key]) => key === k));
  const what = failed.length
    ? `${failed.map(([, why]) => why).join('; ')}, so this is the ${selectorParam(applied)} window${rest.length ? `; ignored ${list(rest)}` : ''}`
    : `Read the ${selectorParam(applied)} window; ignored ${list(rest)}`;
  const notContent = ignored.includes('include_content') || ignored.includes('content_only') ? `${CONTENT_SET_ASIDE_NOTE} ` : '';
  return { applied: selectorParam(applied), ignored, note: `${what}. ${notContent}${PRECEDENCE_NOTE}` };
}

export interface BodyRequest {
  mode: BodyMode;
  selector?: Selector;
  /** The remaining selectors by precedence, tried in order when a cursor or around_chunk_id cannot read this page at its current revision. */
  fallbacks?: Selector[];
  /** Window arguments the read set aside: lower-precedence selectors, and body 'full', include_content or content_only beside a selector. */
  ignored?: string[];
  view: WindowView;
  maxBytes?: number;
  contextLines: number;
  outlineFrom: number;
  /** The caller named no mode and is gbrain's thin client (full or refused, never a window). */
  legacyThin: boolean;
  /** section or grep (#7180): one part of the read view instead of a window. */
  slice?: SliceRequest;
  /** slug#line=N[-M] deep-link anchor (sb2-09). */
  lineAnchor?: ParsedLineAnchor;
}

const SELECTOR_EXAMPLE = { slug: 'notes/acme-example-log', body: 'window', lines: { from: 1, count: 200 } };

function int(v: unknown): v is number { return typeof v === 'number' && Number.isSafeInteger(v); }

/** Validate and resolve the body-mode params; throws invalid_params naming the conflict. */
export function parseBodyRequest(ctx: Pick<OperationContext, 'remote' | 'transport' | 'thinClient'>, p: Record<string, unknown>, lineAnchor?: ParsedLineAnchor): BodyRequest {
  const bad = (param: string, message: string, example: unknown = SELECTOR_EXAMPLE) => invalidParam(ctx, 'get_page', param, message, { example });
  const body = p.body;
  if (body !== undefined && (typeof body !== 'string' || !(BODY_MODES as readonly string[]).includes(body))) {
    throw invalidParam(ctx, 'get_page', 'body', `get_page: body must be one of ${BODY_MODES.join(', ')}.`, { choices: BODY_MODES, example: 'none' });
  }
  if (lineAnchor) {
    const anchorExample = { slug: `${lineAnchor.baseSlug}#line=${lineAnchor.start}` };
    if (p.section !== undefined) throw bad('section', 'get_page: slug#line= anchor cannot be combined with section.', anchorExample);
    if (p.grep !== undefined) throw bad('grep', 'get_page: slug#line= anchor cannot be combined with grep.', anchorExample);
    if (p.lines !== undefined) throw bad('lines', 'get_page: slug#line= anchor cannot be combined with explicit lines.', anchorExample);
    if (p.bytes !== undefined) throw bad('bytes', 'get_page: slug#line= anchor cannot be combined with explicit bytes.', anchorExample);
    if (p.around_chunk_id !== undefined) throw bad('around_chunk_id', 'get_page: slug#line= anchor cannot be combined with around_chunk_id.', anchorExample);
    if (p.view !== undefined && p.view !== 'read') throw bad('view', "get_page: slug#line= anchor reads view 'read' only (frontmatter in view: 'markdown' shifts line numbers).", anchorExample);
    if (body !== undefined && body !== 'auto' && body !== 'window') throw bad('body', `get_page: slug#line= anchor returns a line window; it cannot be combined with body: '${body}'.`, anchorExample);
    if (p.include_content === true) throw bad('include_content', 'get_page: slug#line= anchor returns a line window; it cannot be combined with include_content.', anchorExample);
    if (p.content_only === true) throw bad('content_only', 'get_page: slug#line= anchor returns a line window; it cannot be combined with content_only.', anchorExample);
  }
  const slice = parseSliceRequest(ctx, p);
  if (slice) return { mode: 'window', view: 'read', contextLines: DEFAULT_CONTEXT_LINES, outlineFrom: 0, legacyThin: false, slice };
  const selectors: Selector[] = [];
  if (lineAnchor) {
    selectors.push({ kind: 'lines', from: lineAnchor.lines.from, count: lineAnchor.lines.count });
  } else if (p.lines !== undefined) {
    const l = p.lines as Record<string, unknown> | null;
    if (!l || typeof l !== 'object' || !int(l.from) || !int(l.count) || l.from < 1 || l.count < 1) {
      throw bad('lines', 'get_page: lines must be { from: <1-based line>, count: <lines> } with positive integers.', { from: 1, count: 200 });
    }
    selectors.push({ kind: 'lines', from: l.from, count: l.count });
  }
  if (p.bytes !== undefined) {
    const b = p.bytes as Record<string, unknown> | null;
    if (!b || typeof b !== 'object' || !int(b.offset) || !int(b.length) || b.offset < 0 || b.length < 1) {
      throw bad('bytes', 'get_page: bytes must be { offset: <byte offset >= 0>, length: <bytes >= 1> }.', { offset: 0, length: DEFAULT_WINDOW_BYTES });
    }
    selectors.push({ kind: 'bytes', offset: b.offset, length: b.length });
  }
  if (p.around_chunk_id !== undefined) {
    if (!int(p.around_chunk_id) || p.around_chunk_id < 1) throw bad('around_chunk_id', 'get_page: around_chunk_id must be a positive chunk_id from a search result.', 8812);
    selectors.push({ kind: 'around', chunkId: p.around_chunk_id });
  }
  if (p.cursor !== undefined) {
    if (typeof p.cursor !== 'string' || !p.cursor) throw bad('cursor', 'get_page: cursor must be the next_cursor string from the previous window.', 'gpw1.…');
    selectors.push({ kind: 'cursor', raw: p.cursor });
  }
  selectors.sort((a, b) => SELECTOR_ORDER.indexOf(a.kind) - SELECTOR_ORDER.indexOf(b.kind));
  const view = p.view === undefined ? 'read' : p.view;
  if (view !== 'read' && view !== 'markdown') throw invalidParam(ctx, 'get_page', 'view', "get_page: view must be 'read' or 'markdown'.", { choices: ['read', 'markdown'], example: 'markdown' });
  const usable = view === 'markdown' && selectors.length > 1 ? selectors.filter(s => s.kind !== 'around') : selectors;
  const ignored: string[] = selectors.filter(s => s !== usable[0]).map(selectorParam);
  const includeContent = p.include_content === true;
  const contentOnly = p.content_only === true;
  let mode: BodyMode;
  if (selectors.length && (body === undefined || body === 'full' || body === 'auto' || body === 'window')) {
    mode = 'window';
    if (body === 'full') ignored.push('body');
    if (includeContent) ignored.push('include_content');
    if (contentOnly) ignored.push('content_only');
  } else if (typeof body === 'string') {
    mode = body as BodyMode;
    if ((includeContent || contentOnly) && mode !== 'full') {
      throw bad('body', `get_page: include_content and content_only return the whole page; they cannot be combined with body: '${mode}'.`, { slug: 'notes/acme-example-log', body: 'full', include_content: true });
    }
    if (selectors.length) throw bad('body', `get_page: a window selector needs body: 'window' (got body: '${mode}').`);
  } else if (includeContent || contentOnly) mode = 'full';
  else if (ctx.thinClient === true || !appliesRemoteReadPolicy(ctx.remote)) mode = 'full';
  else mode = 'auto';
  if (view === 'markdown' && (mode !== 'window' || usable[0]?.kind === 'around')) {
    throw bad('view', "get_page: view: 'markdown' pages the round-trip markdown with body: 'window' and a lines, bytes or cursor selector.", { slug: 'notes/acme-example-log', body: 'window', view: 'markdown', bytes: { offset: 0, length: 1_000_000 } });
  }
  let maxBytes: number | undefined;
  if (p.max_bytes !== undefined) {
    if (!int(p.max_bytes) || p.max_bytes < 1) throw bad('max_bytes', 'get_page: max_bytes must be a positive integer.', DEFAULT_WINDOW_BYTES);
    maxBytes = p.max_bytes;
  }
  let contextLines = DEFAULT_CONTEXT_LINES;
  if (p.context_lines !== undefined) {
    if (!int(p.context_lines) || p.context_lines < 0) throw bad('context_lines', 'get_page: context_lines must be a non-negative integer.', DEFAULT_CONTEXT_LINES);
    contextLines = Math.min(MAX_CONTEXT_LINES, p.context_lines);
  }
  let outlineFrom = 0;
  if (p.outline_from !== undefined) {
    if (!int(p.outline_from) || p.outline_from < 0) throw bad('outline_from', 'get_page: outline_from must be a non-negative integer (the previous next_from_index).', 100);
    outlineFrom = p.outline_from;
  }
  return { mode, ...(usable[0] ? { selector: usable[0] } : {}), ...(usable.length > 1 ? { fallbacks: usable.slice(1) } : {}), ...(ignored.length ? { ignored } : {}), view, ...(maxBytes !== undefined ? { maxBytes } : {}), contextLines, outlineFrom,
    ...(lineAnchor ? { lineAnchor } : {}),
    legacyThin: !lineAnchor && typeof body !== 'string' && ctx.thinClient === true && !includeContent && !contentOnly && !selectors.length };
}

export interface LineAnchorResolution {
  slug: string;
  bodyRequest?: BodyRequest;
  snapshot?: PageSnapshot;
  page?: Page;
  readable?: NonNullable<Awaited<ReturnType<typeof pageTrustForRead>>>;
}

/**
 * Historical `as_of` / `known_as_of` read when the slug carries `#line=`: for
 * `known_as_of`, resolve any authorized historical literal slug first under the
 * historical read policy (preserving `coverage_from` for real literals and
 * hiding unauthorized ones), and refuse as an anchor/history conflict only when
 * no literal exists. `as_of` rejects `#` in slugs via `validatePageSlug` and
 * refuses `#line=` anchors directly.
 */
export async function readHistoricalWithLineAnchor(
  ctx: OperationContext,
  p: Record<string, unknown>,
  anchorInfo: Exclude<SlugLineAnchorResult, { kind: 'none' }>,
  reader: (ctx: OperationContext, p: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  if (p.as_of === undefined) {
    try {
      return await reader(ctx, p);
    } catch (err) {
      const code = err instanceof OperationError ? (err.canonical ?? err.code) : undefined;
      if (code === 'coverage_from') {
        if (appliesRemoteReadPolicy(ctx.remote) || (err instanceof OperationError && (err.reason === 'backfill_only' || err.reason === 'backfill_incomplete'))) throw err;
        const rawSlug = String(p.slug);
        const scope = federatedSearchScope(ctx, parseSourceIdParam(p.source_id, 'get_page', { allowAll: true }));
        const litSnap = await ctx.engine.readPageSnapshot(rawSlug, { includeDeleted: true, ...scope, resolveAlias: true });
        if (litSnap && !(await isPageHiddenByRederive(ctx.engine, litSnap.page, { includeDeleted: true }))) throw err;
        const sources = scope.sourceId ? [scope.sourceId] : scope.sourceIds?.length ? scope.sourceIds : ['default'];
        for (const src of sources) {
          if ((await readPageEvents(ctx.engine, src, rawSlug, new Date())).length > 0) throw err;
        }
      } else if (code !== 'not_found' && code !== 'page_not_found') {
        throw err;
      }
    }
  }
  if (anchorInfo.kind === 'invalid') {
    throw invalidParam(ctx, 'get_page', 'slug', anchorInfo.reason, { example: 'docs/auth-spec#line=42' });
  }
  const param = p.as_of !== undefined ? 'as_of' : 'known_as_of';
  const exampleVal = p.as_of !== undefined ? '2026-01-01' : '2026-01-01T00:00:00Z';
  throw invalidParam(ctx, 'get_page', param, `get_page: slug#line= anchors read the current page's read projection and cannot be combined with ${param}.`, { example: { slug: anchorInfo.anchor.baseSlug, [param]: exampleVal } });
}

/** Resolve `slug#line=N[-M]`: exact authorized literal slug wins before anchor stripping and conflict checks. */
export async function resolveSlugLineAnchor(
  ctx: OperationContext,
  p: Record<string, unknown>,
  rawSlug: string,
  anchorInfo: Exclude<SlugLineAnchorResult, { kind: 'none' }>,
  opts: { includeDeleted: boolean; excludePrivate: boolean; sourceIdParam: string | undefined; sourceOpts: { sourceId?: string; sourceIds?: string[] } },
): Promise<LineAnchorResolution> {
  const { resolvePreferredPageSnapshot } = await import('./get-page-twin.ts');
  const litSnap = await resolvePreferredPageSnapshot(ctx, rawSlug, {
    snapshot: await ctx.engine.readPageSnapshot(rawSlug, { includeDeleted: opts.includeDeleted, excludePrivate: opts.excludePrivate, ...opts.sourceOpts, resolveAlias: true }),
    sourceIdParam: opts.sourceIdParam, sourceOpts: opts.sourceOpts, includeDeleted: opts.includeDeleted, excludePrivate: opts.excludePrivate, minTrust: p.min_trust,
  });
  let litPage = litSnap?.page ?? null;
  if (litPage && opts.excludePrivate && isPrivatePageForCaller(litPage)) litPage = null;
  const litReadable = litPage ? await pageTrustForRead(ctx, litPage, p.min_trust) : null;
  if (litPage && litReadable) {
    return { slug: rawSlug, bodyRequest: parseBodyRequest(ctx, p), snapshot: litSnap!, page: litPage, readable: litReadable };
  }
  if (anchorInfo.kind === 'invalid') {
    throw invalidParam(ctx, 'get_page', 'slug', anchorInfo.reason, { example: 'docs/auth-spec#line=42' });
  }
  return { slug: anchorInfo.anchor.baseSlug, bodyRequest: parseBodyRequest(ctx, p, anchorInfo.anchor) };
}

function positiveInlineBytes(raw: unknown): number | null {
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
}

export async function inlineBodyBytes(
  ctx: { engine: Pick<OperationContext['engine'], 'getConfig'>; config?: OperationContext['config'] },
  opts?: { failClosed?: boolean },
): Promise<number> {
  let raw: unknown;
  if (opts?.failClosed) {
    raw = await ctx.engine.getConfig(INLINE_BODY_BYTES_KEY);
  } else {
    try {
      raw = await ctx.engine.getConfig(INLINE_BODY_BYTES_KEY);
    } catch { /* config unreadable: the file plane, then the default */ }
  }
  const n = positiveInlineBytes(raw);
  if (n !== null) return n;
  return positiveInlineBytes((ctx.config?.mcp as Record<string, unknown> | undefined)?.inline_body_bytes) ?? DEFAULT_INLINE_BODY_BYTES;
}

/** Bytes of the body a full read returns (compiled truth plus timeline). */
export function bodyBytes(page: Pick<Page, 'compiled_truth' | 'timeline'>): number {
  return Buffer.byteLength(page.compiled_truth ?? '', 'utf8') + Buffer.byteLength(page.timeline ?? '', 'utf8');
}

function sizeFix(slug: string, sourceId: string, why: string) {
  return readFix(why, { argv: ['gbrain', 'get', '--source', sourceId, '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: sourceId, body: 'outline' } } });
}

/**
 * A full read must fit the connection: measured as the complete encoded frame
 * of the result (content[0] holds the JSON text, which the JSON-RPC frame
 * escapes again). Trusted local reads have no cap.
 */
export async function assertFullReadFits(ctx: OperationContext, page: Pick<Page, 'slug' | 'source_id' | 'compiled_truth' | 'timeline'>, result: unknown, req: BodyRequest): Promise<void> {
  const cap = await resultByteCap({ remote: ctx.remote, transport: ctx.transport, engine: ctx.engine, config: ctx.config });
  if (!Number.isFinite(cap)) return;
  const raw = bodyBytes(page);
  // Escaping grows text at most ~12x through two JSON levels; well under the cap needs no measurement.
  if (raw * 12 + ENVELOPE_RESERVE_BYTES < cap) return;
  const frame = encodedFrameBytes({ content: [{ type: 'text', text: JSON.stringify(result) }] }) + ENVELOPE_RESERVE_BYTES - FRAME_RESERVE_BYTES;
  if (frame <= cap) return;
  const transport = egressTransport(ctx)!;
  throw opError('page_too_large_for_inline',
    `Page ${page.slug} is too large to return whole on this connection (about ${frame} bytes encoded; the cap is ${cap}).`,
    req.legacyThin
      ? 'This gbrain CLI is older than the host and reads pages whole. Upgrade it (gbrain upgrade) to page through large pages, or read windows over MCP with get_page body: \'window\'.'
      : "Read it in windows: get_page body: 'outline' lists the sections, then body: 'window' with lines, bytes, around_chunk_id or next_cursor. Edit with edit_page (revision from body: 'none').",
    { legacy_error: 'invalid_params', detail: JSON.stringify({ total_bytes: raw, result_bytes: frame, max_result_bytes: cap, transport, config_key: EGRESS_CAP_CONFIG_KEYS[transport] }),
      fix: sizeFix(page.slug, page.source_id, "Returns the page's size, revision and outline; each entry names the lines to read with body: 'window'.") });
}

/**
 * A segmented page is never built whole (spec 7.2). Every caller gets page_body_segmented with a fix that reads it in
 * pieces (body: 'auto' gives the outline and the first window), and a trusted local `gbrain get` answers it by
 * streaming the page. The thin client's whole-page read keeps page_too_large_for_inline: that is its paging signal
 * (it pages view: 'markdown' to the end), refused before any window is read. A remote caller is told the size of the
 * read projection (as an inline page reports its privacy-stripped body), never the stored body_bytes, whose difference
 * would say how much text the projection hides.
 */
export async function segmentedFullReadError(ctx: OperationContext, page: Page, req: BodyRequest, pin: BodyPin): Promise<OperationError> {
  const remoteRead = appliesRemoteReadPolicy(ctx.remote);
  let total = pageBodyBytes(page);
  if (remoteRead) {
    const body = await openSegmentedBody(ctx.engine, { pageId: page.id, pin, hideHeld: worldOnlyFacts(ctx.remote) });
    total = (await segmentedReadDocument(ctx.engine, body)).total;
    await confirmBodyPin(ctx.engine, body);
  }
  const windows = "Read it in pieces: get_page body: 'auto' returns the outline and the first window, then body: 'window' with lines, bytes, around_chunk_id or next_cursor reads on.";
  const fix = segmentedReadFix(page.slug, page.source_id);
  if (!remoteRead) {
    return opError('page_body_segmented', `get_page: page ${page.slug} (source ${page.source_id}) stores its ${total}-byte body in segments; it is not returned as one string.`,
      `${windows} gbrain get (no --body) prints it whole, streamed.`, { fix });
  }
  const transport = egressTransport(ctx) ?? 'cli';
  const detail = JSON.stringify({ total_bytes: total, body_storage: 'segmented', transport });
  if (ctx.thinClient !== true) {
    return opError('page_body_segmented', `get_page: page ${page.slug} (source ${page.source_id}) stores its ${total}-byte body in segments; it is never returned as one string.`,
      `${windows} Edit with edit_page (revision from body: 'none').`, { detail, fix });
  }
  return opError('page_too_large_for_inline', `Page ${page.slug} is stored in segments (${total} bytes) and is never returned whole on this connection.`,
    req.legacyThin
      ? 'This gbrain CLI is older than the host and reads pages whole. Upgrade it (gbrain upgrade) to page through large pages, or read windows over MCP with get_page body: \'window\'.'
      : `${windows} Edit with edit_page (revision from body: 'none').`,
    { legacy_error: 'invalid_params', detail,
      fix: sizeFix(page.slug, page.source_id, "Returns the page's size, revision and outline; each entry names the lines to read with body: 'window'.") });
}

/** The read a segmented page's whole-body refusal names: body 'auto' (outline plus the first window, with a cursor to read on). */
export function segmentedReadFix(slug: string, sourceId: string) {
  return readFix("Returns the page's outline and its first window, with next_cursor to read on; body: 'window' reads any lines or bytes.",
    { argv: ['gbrain', 'get', '--source', sourceId, '--body', 'auto', '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: sourceId, body: 'auto' } } });
}

/** The largest window this caller may receive: the request, the per-window ceiling and the egress cap minus metadata room. */
async function windowBudget(ctx: OperationContext, requested: number | undefined, fallback: number): Promise<number> {
  const cap = await resultByteCap({ remote: ctx.remote, transport: ctx.transport, engine: ctx.engine, config: ctx.config });
  // A window's text can grow ~2x through the two JSON levels of a frame (newlines, quotes).
  const egressRoom = Number.isFinite(cap) ? Math.max(4096, Math.floor((cap - ENVELOPE_RESERVE_BYTES) / 2)) : Number.POSITIVE_INFINITY;
  const ceiling = ctx.remote === false ? Number.POSITIVE_INFINITY : MAX_WINDOW_BYTES;
  return Math.max(1, Math.min(requested ?? fallback, ceiling, egressRoom));
}

export interface PartialReadInput {
  page: Page;
  /** The body this caller may see (privacy fences already stripped for untrusted readers): the source of view 'markdown'. */
  visibleBody: Page;
  revision: string;
  tags: string[];
  quarantined: QuarantinedView | null;
  trust?: TrustFields;
  extras: Record<string, unknown>;
  /** A segmented page's reads are pinned to `revision`, this body generation (from the same snapshot) and `admit` (openSegmentedBody). */
  pin?: Omit<BodyPin, 'revision'>;
  /** #8042: the page's text is third-party and the reader untrusted: every returned window is fenced as quoted source material (`quoted: "transcript"`). */
  quote?: boolean;
  /** GST-687 (get-page-projection.ts neutralizesBody): view 'read' windows carry tool-call blocks summarized; view 'markdown' stays byte-exact. */
  neutralize?: boolean;
}

/** The pin of a segmented read after get_page's or fetch's authorization: the snapshot's generation, with the trust floor re-checked when the read confirms. */
export function authorizedReadPin(ctx: OperationContext, page: Page, generation: number | undefined, minTrust: unknown, refuse: () => Error): Omit<BodyPin, 'revision'> {
  return { generation, admit: async () => { if (!await pageTrustForRead(ctx, page, minTrust)) throw refuse(); } };
}

/** Window text as the reader gets it: fenced as a quote of `quote` (#8042), then data-enveloped when quarantined. */
function envelopeText(text: string, quarantined: QuarantinedView | null, trust: TrustFields | undefined, quote: string | null): string {
  const quoted = quote && text ? fenceTranscriptText(text, quote) : text;
  return quarantined?.body_enveloped && quoted ? renderTrustedText(quoted, { trust_tier: 'external_untrusted', origin: trust?.origin ?? 'quarantined' }) : quoted;
}

/**
 * Resolve a chunk-centered window: stored span first, then an unambiguous text match, else the chunk itself. A
 * segmented page has no text match: its chunk's occurrence must be live (else revision_changed) and its
 * segment-relative span must still hold the chunk.
 */
async function aroundChunk(ctx: OperationContext, page: Page, doc: WindowDocument, chunkId: number, contextLines: number, maxBytes: number, revision: string):
  Promise<{ window: WindowSlice | null; chunkText: string; anchor: 'stored_span' | 'located' | 'chunk_only'; span?: { byte_start: number; byte_end: number } }> {
  const row = await ctx.engine.readWindowChunk(chunkId, Number(page.id));
  if (!row || (doc.segments && !doc.segments.body.rows.some(r => r.occurrenceId === Number(row.occurrence_id)))) {
    throw opError('revision_changed', `Chunk ${chunkId} is not part of page ${page.slug} at its current revision.`,
      "The page was re-chunked or edited since that search. Search again for a current chunk_id, or read the page's outline.",
      { legacy_error: 'invalid_params', detail: JSON.stringify({ revision, chunk_id: chunkId }),
        fix: sizeFix(page.slug, page.source_id, "Returns the current revision and outline; search again for a current chunk_id.") });
  }
  // GST-2891: a caller whose fact reads are world-only reads the chunk without the fence rows held from it.
  const chunkText = worldOnlyFacts(ctx.remote)
    ? (await dropHeldFenceRows(ctx.engine, [{ source_id: page.source_id, slug: page.slug, chunk_text: row.chunk_text }]))[0]?.chunk_text ?? ''
    : row.chunk_text;
  const chunk = { chunk_source: row.chunk_source,
    projected_byte_start: row.projected_byte_start == null ? null : Number(row.projected_byte_start),
    projected_byte_end: row.projected_byte_end == null ? null : Number(row.projected_byte_end) };
  if (doc.segments) {
    const found = await doc.segments.aroundChunk({ ...chunk, occurrence_id: Number(row.occurrence_id), chunk_text: row.chunk_text }, contextLines, maxBytes);
    return found
      ? { window: found.window, chunkText, anchor: 'stored_span', span: { byte_start: found.span.start, byte_end: found.span.end } }
      : { window: null, chunkText, anchor: 'chunk_only' };
  }
  const inline = doc.inline!;
  const stored = chunkDocumentSpan(inline, chunk);
  if (stored && spanHoldsChunk(inline, stored, row.chunk_text)) {
    return { window: windowAround(inline.bytes, stored, contextLines, maxBytes), chunkText, anchor: 'stored_span', span: { byte_start: stored.start, byte_end: stored.end } };
  }
  // No stored span (a chunk written before spans were recorded) or a stale one: accept a text match only when it is unique.
  const needle = Buffer.from(row.chunk_text.trim(), 'utf8');
  if (needle.length >= 16) {
    const at = inline.bytes.indexOf(needle);
    if (at !== -1 && inline.bytes.indexOf(needle, at + 1) === -1) {
      const span = { start: at, end: at + needle.length };
      return { window: windowAround(inline.bytes, span, contextLines, maxBytes), chunkText, anchor: 'located', span: { byte_start: span.start, byte_end: span.end } };
    }
  }
  return { window: null, chunkText, anchor: 'chunk_only' };
}

/** What a partial read cuts: an inline page's document bytes, or a segmented page's stored sums and segments. */
interface WindowDocument {
  total: number;
  segmented: boolean;
  outline(from: number, limit: number): Promise<PageOutline>;
  from(offset: number, maxBytes: number): Promise<WindowSlice>;
  lines(from: number, count: number, maxBytes: number): Promise<WindowSlice>;
  bytes(offset: number, length: number): Promise<WindowSlice>;
  /** The whole document in order, one segment (or the inline page) at a time: what section and grep scan. */
  stream(): AsyncIterable<Buffer>;
  /** around_chunk_id's text: the inline document, or the segmented read view. */
  inline?: PageDocument;
  segments?: SegmentedDocument;
}

function inlineDocument(doc: PageDocument): WindowDocument {
  return {
    total: doc.bytes.length, segmented: false, inline: doc,
    outline: async (from, limit) => pageOutline(doc.bytes, from, limit),
    from: async (offset, maxBytes) => windowFrom(doc.bytes, offset, maxBytes),
    lines: async (from, count, maxBytes) => windowForLines(doc.bytes, from, count, maxBytes),
    bytes: async (offset, length) => windowForBytes(doc.bytes, offset, length),
    stream: async function* () { yield doc.bytes; },
  };
}

/** Who a segmented page's markdown view is paged for: the stored body for the local CLI and (GST-3058) the owner's own credential reading every holder, else the read projection. */
function markdownAudienceFor(ctx: OperationContext): 'trusted' | 'remote' {
  return !appliesRemoteReadPolicy(ctx.remote) || storedFactsShown(readHolders(ctx), true) ? 'trusted' : 'remote';
}

/** GST-3058: the room marker's check (keepRoomBody) for a whole body this caller reads: remoteReadStrips over each column, with the rows held from world-only readers. */
export function bodyStripsFor(ctx: OperationContext, page: Pick<Page, 'source_id' | 'slug'>, body: { compiled_truth: string; timeline?: string | null }): () => Promise<boolean> {
  return async () => {
    const held = (await loadFenceChunkOverlay(ctx.engine, { sourceId: page.source_id, slug: page.slug, compiled_truth: body.compiled_truth, timeline: body.timeline ?? '' }, { hideHeld: true }))?.held;
    return remoteReadStrips(body.compiled_truth, held) || remoteReadStrips(body.timeline ?? '', held);
  };
}

/**
 * The room marker's check for a partial read: view 'markdown' is judged on the whole body it pages (the mark is per
 * page), the caller's visible body inline or the stored body when markdownAudienceFor gives the stored one. The read
 * view needs none: it is sanitizeRemoteBody's output for every caller, the local CLI included.
 */
export function partialBodyStrips(ctx: OperationContext, input: Pick<PartialReadInput, 'page' | 'visibleBody' | 'pin' | 'revision'>, req: BodyRequest): (() => Promise<boolean>) | undefined {
  if (req.view !== 'markdown') return undefined;
  if (!isSegmentedPage(input.page)) return bodyStripsFor(ctx, input.page, input.visibleBody);
  if (markdownAudienceFor(ctx) === 'remote') return undefined;
  return async () => segmentedBodyStrips(ctx.engine, await openSegmentedBody(ctx.engine, { pageId: input.page.id, pin: { ...input.pin, revision: input.revision } }));
}

/**
 * A segmented page's document and size (spec 7.2): read-view totals from the stored sums (the line count cached
 * per revision), for a trusted caller the stored body size, and for `none` the tail digest; a markdown view's size
 * is its cached digest. A remote caller gets projected totals only, as for an inline page.
 */
async function segmentedWindows(ctx: OperationContext, input: PartialReadInput, req: BodyRequest, mode: BodyMode): Promise<{ doc: WindowDocument; size: Record<string, unknown> }> {
  const { page, revision, tags } = input;
  const body = await openSegmentedBody(ctx.engine, { pageId: page.id, pin: { ...input.pin, revision }, hideHeld: worldOnlyFacts(ctx.remote) });
  const audience = !appliesRemoteReadPolicy(ctx.remote) ? 'trusted' : 'remote';
  const stored = audience === 'trusted' ? { body_bytes: body.bodyBytes, body_lines: body.bodyLines } : {};
  let seg: SegmentedDocument;
  let size: Record<string, unknown>;
  if (req.view === 'markdown') {
    const markdownAudience = markdownAudienceFor(ctx);
    seg = await segmentedMarkdownDocument(ctx.engine, body, markdownHead(page, tags), markdownAudience);
    size = { ...await markdownDigest(seg, revision, markdownAudience), ...stored };
  } else {
    seg = await segmentedReadDocument(ctx.engine, body);
    size = { total_bytes: seg.total, total_lines: await readViewLines(seg, revision), ...(seg.timelineByte >= 0 ? { timeline_byte_start: seg.timelineByte } : {}),
      ...stored, ...(mode === 'none' ? await tailDigest(ctx.engine, body, appliesRemoteReadPolicy(ctx.remote)) : {}) };
  }
  return { size, doc: {
    total: seg.total, segmented: true, segments: seg,
    outline: (from, limit) => segmentedOutline(seg, from, limit, Number(size.total_lines)),
    from: (offset, maxBytes) => seg.from(offset, maxBytes),
    lines: (from, count, maxBytes) => seg.lines(from, count, maxBytes),
    bytes: (offset, length) => seg.bytes(offset, length),
    stream: () => seg.stream(),
  } };
}

/**
 * Wave B (spec 6.3): the stored-body range under a read-view window, for edit_page's `within`. A row (or an inline
 * region) whose read projection is its stored bytes maps byte for byte; any other widens to its stored bounds, so the
 * range always covers the window. A remote caller gets it only while nothing hidden precedes the window's end: stored
 * offsets would otherwise measure the hidden text.
 */
async function editTarget(ctx: OperationContext, page: Page, doc: WindowDocument, win: WindowSlice, revision: string, exactOnly = false):
  Promise<{ revision: string; byte_start: number; byte_end: number } | undefined> {
  const remote = appliesRemoteReadPolicy(ctx.remote);
  if (doc.segments) {
    const seg = doc.segments;
    const { rows, truthBytes, bodyBytes } = seg.body;
    const atEof = win.byte_end >= seg.total;
    const hiddenTimelineAtEof = atEof && seg.timelineByte < 0 && bodyBytes > truthBytes;
    const isExactUnit = (u: { row: number; bytes: number }) => {
      if (u.row < 0) return false;
      const row = rows[u.row]!;
      return u.bytes === row.byteLen && !row.hasFacts;
    };
    /** Stored offset of read-view byte `p`: a window start (the unit holding p) or end (the unit holding p - 1). */
    const map = (p: number, side: 'start' | 'end'): number | undefined => {
      if (p >= seg.total) {
        if (exactOnly && hiddenTimelineAtEof) return undefined;
        return bodyBytes;
      }
      const u = seg.units[seg.unitAt(side === 'end' ? Math.max(0, p - 1) : p)];
      if (!u) return 0;
      if (u.row < 0) return exactOnly ? undefined : truthBytes;
      const row = rows[u.row]!;
      if (u.bytes === row.byteLen && !row.hasFacts) return row.byteStart + Math.min(row.byteLen, p - u.start);
      if (exactOnly) return undefined;
      const last = rows[u.last ?? u.row]!;
      return side === 'start' ? row.byteStart : last.byteStart + last.byteLen;
    };
    if (remote && (hiddenTimelineAtEof || await hiddenBefore(ctx.engine, seg.body, atEof ? seg.total + 1 : win.byte_end, 'projected'))) return undefined;
    if (exactOnly) {
      if (hiddenTimelineAtEof) return undefined;
      if (win.byte_end > win.byte_start) {
        const sIdx = seg.unitAt(win.byte_start);
        const eIdx = atEof ? seg.units.length - 1 : seg.unitAt(Math.max(0, win.byte_end - 1));
        if (sIdx < 0 || eIdx < sIdx) return undefined;
        for (let k = sIdx; k <= eIdx; k++) {
          if (!isExactUnit(seg.units[k]!)) return undefined;
        }
      } else if (atEof && bodyBytes > 0) {
        for (let k = 0; k < seg.units.length; k++) {
          if (!isExactUnit(seg.units[k]!)) return undefined;
        }
      }
    }
    const start = map(win.byte_start, 'start');
    const end = map(win.byte_end, 'end');
    if (start === undefined || end === undefined) return undefined;
    if (exactOnly && Math.max(start, end) - start !== win.byte_end - win.byte_start) return undefined;
    return { revision, byte_start: start, byte_end: Math.max(start, end) };
  }
  const { truth, timeline } = await inlineRegions(ctx.engine, page.id);
  const truthBytes = Buffer.byteLength(truth, 'utf8'), bodyBytes = truthBytes + Buffer.byteLength(timeline, 'utf8');
  const raw = timeline.trim() ? truth + TIMELINE_SEPARATOR + timeline : truth;
  const bytes = doc.inline!.bytes;
  if (bytes.equals(Buffer.from(raw, 'utf8'))) {
    const at = (p: number) => p <= truthBytes ? p : p < truthBytes + Buffer.byteLength(TIMELINE_SEPARATOR) ? truthBytes : p - Buffer.byteLength(TIMELINE_SEPARATOR);
    return { revision, byte_start: at(win.byte_start), byte_end: at(win.byte_end) };
  }
  if (remote || exactOnly) return undefined;
  const timelineAt = doc.inline!.timelineByte;
  const inTruth = timelineAt < 0 || win.byte_end <= timelineAt - Buffer.byteLength(TIMELINE_SEPARATOR);
  const inTimeline = timelineAt >= 0 && win.byte_start >= timelineAt;
  return { revision, byte_start: inTimeline ? truthBytes : 0, byte_end: inTruth ? truthBytes : bodyBytes };
}

/**
 * Count ATX headings matching `heading` across one region of a segmented page without reading segment texts
 * when manifest outlines are complete and CommonMark-aligned (keeping early section reads O(section) in segmentedReadWork.bytes).
 */
async function countSegmentedSectionMatches(
  ctx: OperationContext,
  doc: WindowDocument,
  heading: string,
  region: 'truth' | 'timeline',
  timelineCutoffByte?: number,
): Promise<number> {
  const seg = doc.segments;
  if (!seg) return 1;
  const wantExact = normalizeParsedSectionHeading(heading);
  const wantStripped = normalizeSectionHeading(heading);
  const wantFallback = wantStripped !== wantExact ? wantStripped : null;
  const { body } = seg;
  const layout = await projectedLayout(ctx.engine, body);
  const visibleRows = body.rows
    .map((row, i) => ({ row, i }))
    .filter(({ row, i }) => row.region === region && layout.rowStart[i]! >= 0);
  const canUseOutline = !body.stale
    && body.flags.outline_commonmark === true
    && wantExact.length < HEADING_MAX_CHARS
    && visibleRows.every(({ row }) => row.outlineCount < OUTLINE_MAX_HEADINGS);
  if (!canUseOutline) {
    return (await scanMarkdownSectionsStream(doc.stream(), {
      targetHeading: heading,
      timelinePolicy: region === 'timeline' ? 'continue-if-unmatched' : 'stop',
    })).matches.length;
  }
  const withHeadings = visibleRows.filter(({ row }) => row.outlineCount > 0);
  if (withHeadings.length === 0) return 0;
  const rows = await ctx.engine.readBodyManifestOutline(
    body.pageId,
    withHeadings.map(({ row }) => row.occurrenceId),
    body.generation,
  );
  const byOcc = new Map(rows.map(m => [Number(m.occurrence_id), m]));
  const toJson = (v: unknown) => typeof v === 'string' ? JSON.parse(v) as unknown : v;
  const cutoff = timelineCutoffByte !== undefined && (seg.timelineByte < 0 || timelineCutoffByte < seg.timelineByte)
    ? timelineCutoffByte : undefined;
  let exactCount = 0;
  let fallbackCount = 0;
  for (const { row, i } of withHeadings) {
    const m = byOcc.get(row.occurrenceId);
    if (!m) continue;
    const slots = (toJson(m.facts_slots) ?? []) as FactsSlot[];
    const facts = layout.rowFacts[i] ?? [];
    for (const h of (toJson(m.outline) ?? []) as OutlineHeading[]) {
      if (cutoff !== undefined) {
        let byte = layout.rowStart[i]! + h.proj_byte;
        slots.forEach((slot, k) => { if (slot.proj_byte <= h.proj_byte) byte += facts[k] ?? 0; });
        if (byte >= cutoff) continue;
      }
      const norm = normalizeParsedSectionHeading(h.text);
      if (norm === wantExact) exactCount++;
      else if (wantFallback !== null && norm === wantFallback) fallbackCount++;
    }
  }
  return exactCount > 0 ? exactCount : fallbackCount;
}

/** next_cursor plus `next`, the exact call that reads on (the starter surface does not advertise `cursor`; dispatch accepts it). */
function setNext(out: Record<string, unknown>, page: Page, cursor: string, markdown: boolean): void {
  out.next_cursor = cursor;
  out.next = { tool: 'get_page', arguments: { slug: page.slug, source_id: page.source_id, cursor, ...(markdown ? { view: 'markdown' } : {}) } };
}

/**
 * The `body: 'none'` response: `out` plus chunk and embedding counts, no text. A segmented page reports no counts:
 * counting its chunks is O(page), and its `none` stays O(1) in the page size (spec 7.2).
 */
async function noneResult(ctx: OperationContext, page: Page, out: Record<string, unknown>, truncated: boolean): Promise<Record<string, unknown>> {
  const fm = (page.frontmatter ?? {}) as Record<string, unknown>;
  if (isSegmentedPage(page)) return { ...out, ...(fm.embed_skip ? { embed_skip: true } : {}), truncated };
  const counts = await ctx.engine.countPageChunks(Number(page.id));
  return { ...out, chunks: { total: counts.total, embedded: counts.embedded },
    ...(fm.embed_skip ? { embed_skip: true } : {}), truncated };
}

/**
 * The partial (none / outline / window / auto-above-threshold) response. Never
 * carries compiled_truth, timeline or content.
 */
export async function readPartialBody(ctx: OperationContext, input: PartialReadInput, req: BodyRequest): Promise<Record<string, unknown>> {
  const { page, revision, tags, quarantined, trust } = input;
  const omitted = quarantined?.body_omitted === true;
  const extras = omitted ? { ...input.extras } : input.extras;
  if (omitted) delete extras.timeline_entries;
  const neutralize = input.neutralize === true && req.view !== 'markdown';
  const wrap = (text: string) => envelopeText(neutralize && text ? neutralizeToolCalls(text) : text, quarantined, trust, input.quote ? page.slug : null);
  const base: Record<string, unknown> = {
    slug: page.slug, source_id: page.source_id, type: page.type, revision, ...quotedPageMeta({ slug: page.slug, title: page.title, frontmatter: page.frontmatter ?? {} }, input.quote === true, tags),
    ...(page.deleted_at ? { deleted_at: page.deleted_at } : {}),
    ...(trust ?? {}), ...extras, ...(input.quote ? { quoted: 'transcript' } : {}),
  };
  const mode = req.mode === 'auto' ? 'outline' : req.mode;
  if (omitted) return { ...base, body: mode, truncated: true, body_omitted: true, chars: 0 };

  const markdown = req.view === 'markdown';
  let doc: WindowDocument;
  let size: Record<string, unknown>;
  if (isSegmentedPage(page)) ({ doc, size } = await segmentedWindows(ctx, input, req, mode));
  else {
    const whole: PageDocument = markdown
      ? { bytes: Buffer.from(serializePageToMarkdown(input.visibleBody, tags), 'utf8'), timelineByte: -1 }
      : await readPageDocument(ctx.engine, page, { hideHeld: worldOnlyFacts(ctx.remote) });
    size = {
      total_bytes: whole.bytes.length, total_lines: totalLines(whole.bytes),
      ...(whole.timelineByte >= 0 ? { timeline_byte_start: whole.timelineByte } : {}),
      ...(markdown ? { sha256: sha256Hex(whole.bytes) } : {}),
      ...(mode === 'none' ? await inlineTailDigest(ctx.engine, page.id, appliesRemoteReadPolicy(ctx.remote)) : {}),
    };
    doc = inlineDocument(whole);
  }
  const out: Record<string, unknown> = { ...base, body: mode, view: req.view, ...(doc.segmented ? { body_storage: 'segmented' } : {}), size };
  // A segmented read is returned only while the page is still at the revision its caller was authorized for.
  const confirmed = async (result: Record<string, unknown>) => {
    if (doc.segments) await confirmBodyPin(ctx.engine, doc.segments.body);
    const text = (result.window as { text?: unknown } | undefined)?.text;
    return 'chars' in result ? result : { ...result, chars: typeof text === 'string' ? text.length : 0 };
  };
  if (req.slice) {
    const budget = await sliceCharBudget(ctx);
    if (req.slice.kind === 'grep') {
      const sliced = await readGrep(doc.stream(), req.slice.term, req.slice.context, budget, wrap);
      return confirmed({ ...out, ...sliced });
    }
    const { fields, hit, matchCount } = await readSectionWithSpan(
      page, doc.stream(), req.slice.heading, budget, wrap,
      { stopAfterFirstMatch: Boolean(doc.segments) },
    );
    const target = hit.inTimeline ? undefined : await editTarget(ctx, page, doc, {
      text: '', byte_start: hit.byteStart, byte_end: hit.byteEnd, line_start: hit.lineStart, line_end: hit.lineEnd,
    }, revision, true);
    let totalMatches = matchCount;
    if (doc.segments) {
      totalMatches = await countSegmentedSectionMatches(
        ctx,
        doc,
        req.slice.heading,
        hit.inTimeline ? 'timeline' : 'truth',
        !hit.inTimeline && hit.endedAtTimeline ? hit.byteEnd : undefined,
      );
    }
    return confirmed({
      ...out,
      ...fields,
      ...(target ? { edit_target: target } : {}),
      ...(totalMatches > 1 ? { duplicate_headings_count: totalMatches } : {}),
    });
  }

  if (mode === 'none') return confirmed(await noneResult(ctx, page, out, doc.total > 0));

  const remoteMultilineCap = appliesRemoteReadPolicy(ctx.remote) && ctx.thinClient !== true && !isEnforcedMemberContext(ctx)
    ? WHOLE_READ_BODY_MAX_CHARS
    : Infinity;

  if (mode === 'outline') {
    const limit = Math.min(MAX_OUTLINE_LIMIT, DEFAULT_OUTLINE_LIMIT);
    out.outline = await doc.outline(req.outlineFrom, limit);
    if (req.mode === 'auto') {
      const baseCursorMax = req.maxBytes ?? DEFAULT_WINDOW_BYTES;
      let autoMaxBytes = await windowBudget(ctx, req.maxBytes, AUTO_WINDOW_BYTES);
      let shrunkAuto = false;
      let lastAutoByteEnd = 0;
      out.truncated = true;
      out.auto_reason = 'over_inline_bytes';
      for (let attempt = 0; ; attempt++) {
        const first = await doc.from(0, autoMaxBytes);
        out.window = { ...first, text: wrap(first.text) };
        lastAutoByteEnd = first.byte_end;
        if (first.byte_end < doc.total) {
          setNext(out, page, encodeCursor({ page_id: page.id, revision, view: 'read', offset: first.byte_end, max_bytes: shrunkAuto ? Math.min(baseCursorMax, autoMaxBytes) : baseCursorMax }), false);
        } else {
          delete out.next_cursor;
          delete out.next;
        }
        if (!Number.isFinite(remoteMultilineCap) || attempt >= 6) break;
        const multilineLen = JSON.stringify(out, null, 2).length;
        if (multilineLen <= remoteMultilineCap || first.byte_end - first.byte_start <= 1) break;
        const shellChars = JSON.stringify({ ...out, window: { ...first, text: '' } }, null, 2).length;
        const targetTextChars = remoteMultilineCap - shellChars;
        if (targetTextChars <= 0) {
          const fallbackBytes = Math.min(autoMaxBytes, AUTO_WINDOW_BYTES);
          if (fallbackBytes < autoMaxBytes) {
            const capped = await doc.from(0, fallbackBytes);
            out.window = { ...capped, text: wrap(capped.text) };
            lastAutoByteEnd = capped.byte_end;
            shrunkAuto = true;
            if (capped.byte_end < doc.total) {
              setNext(out, page, encodeCursor({ page_id: page.id, revision, view: 'read', offset: capped.byte_end, max_bytes: Math.min(baseCursorMax, DEFAULT_WINDOW_BYTES) }), false);
            }
          } else if (first.byte_end < doc.total) {
            setNext(out, page, encodeCursor({ page_id: page.id, revision, view: 'read', offset: first.byte_end, max_bytes: Math.min(baseCursorMax, DEFAULT_WINDOW_BYTES) }), false);
          }
          break;
        }
        shrunkAuto = true;
        autoMaxBytes = Math.max(1, Math.floor((first.byte_end - first.byte_start) * (targetTextChars / Math.max(1, multilineLen - shellChars)) * 0.9));
      }
      const res = await confirmed(out);
      if (shrunkAuto && typeof res.next_cursor === 'string') {
        ctx.emitNotice?.({
          code: 'listing_truncated',
          kind: 'info',
          why: `get_page reduced the window to stay within the 300,000-char whole-read limit; continue from byte ${lastAutoByteEnd} with next_cursor.`,
        });
      }
      return res;
    }
    return confirmed({ ...out, truncated: true });
  }

  // window: chosen, then measured as the final encoded frame; text that escapes heavily shrinks the window until it fits.
  let sel = req.selector;
  const fallbacks = [...(req.fallbacks ?? [])];
  const failed: Array<[string, string]> = [];
  const note = (applied: Selector) => {
    const ignored = [selectorParam(req.selector!), ...(req.ignored ?? [])].filter(k => k !== selectorParam(applied));
    out.window_selector = selectorNote(applied, ignored, failed);
  };
  if (sel && req.ignored) note(sel);
  let cursorMax = req.maxBytes ?? DEFAULT_WINDOW_BYTES;
  const select = async (maxBytes: number): Promise<WindowSlice | null> => {
    const fallBack = (e: unknown, key: string, why: string): Promise<WindowSlice | null> => {
      const next = fallbacks.shift();
      if (!next) throw e;
      failed.push([key, why]);
      sel = next;
      note(next);
      return select(maxBytes);
    };
    if (!sel) return doc.from(0, maxBytes);
    if (sel.kind === 'lines') return doc.lines(sel.from, sel.count, maxBytes);
    if (sel.kind === 'bytes') return doc.bytes(sel.offset, Math.min(sel.length, maxBytes));
    if (sel.kind === 'cursor') {
      const c = decodeCursor(sel.raw);
      if (!c || c.page_id !== page.id) {
        return fallBack(invalidParam(ctx, 'get_page', 'cursor', `get_page: cursor is not a window cursor for page ${page.slug}.`, { example: 'gpw1.…' }),
          'cursor', 'the cursor is not a window cursor for this page');
      }
      if (c.view !== req.view) {
        return fallBack(invalidParam(ctx, 'get_page', 'view', `get_page: this cursor pages view '${c.view}'; pass view: '${c.view}' with it.`, { choices: ['read', 'markdown'], example: c.view }),
          'cursor', `the cursor pages view '${c.view}'`);
      }
      if (c.revision !== revision) {
        const position = Math.min(c.offset, doc.total);
        return fallBack(opError('revision_changed', `Page ${page.slug} changed since this cursor was issued (revision ${c.revision}, now ${revision}).`,
          `Continue from the same byte offset at the current revision (bytes: { offset: ${position}, length: ${c.max_bytes} }), or start over from the outline.`,
          { legacy_error: 'invalid_params', detail: JSON.stringify({ revision, cursor_revision: c.revision, offset: position }),
            fix: readFix('Reads on from the same byte offset at the current revision.', { argv: ['gbrain', 'get', '--source', page.source_id, '--', page.slug],
              mcp: { tool: 'get_page', arguments: { slug: page.slug, source_id: page.source_id, body: 'window', ...(markdown ? { view: 'markdown' } : {}), bytes: { offset: position, length: c.max_bytes } } } }) }),
          'cursor', 'the page changed since the cursor was issued');
      }
      cursorMax = c.max_bytes;
      return doc.from(c.offset, Math.min(c.max_bytes, maxBytes));
    }
    const chunkId = sel.chunkId;
    let around: Awaited<ReturnType<typeof aroundChunk>>;
    try { around = await aroundChunk(ctx, page, doc, chunkId, req.contextLines, maxBytes, revision); }
    catch (e) {
      if (!(e instanceof OperationError) || (e.canonical ?? e.code) !== 'revision_changed') throw e;
      return fallBack(e, 'around_chunk_id', `around_chunk_id ${chunkId} is not on this page at its current revision`);
    }
    out.anchor = around.anchor;
    if (around.span) out.chunk_span = around.span;
    // T46: no exact position for the chunk, so no estimated neighborhood either: the chunk itself, without coordinates.
    if (!around.window) out.window = { text: wrap(around.chunkText) };
    return around.window;
  };
  const cap = await resultByteCap({ remote: ctx.remote, transport: ctx.transport, engine: ctx.engine, config: ctx.config });
  const startCursor = sel?.kind === 'cursor' ? decodeCursor(sel.raw) : null;
  const cursorReads = startCursor !== null && startCursor.page_id === page.id && startCursor.view === req.view && startCursor.revision === revision;
  let maxBytes = await windowBudget(ctx, req.maxBytes ?? (cursorReads ? startCursor.max_bytes : undefined), DEFAULT_WINDOW_BYTES);
  let shrunkForWholeReadCap = false;
  let lastWindowByteEnd = 0;
  const finishWindow = async () => {
    const res = await confirmed(out);
    if (typeof res.notice === 'string') {
      ctx.emitNotice?.({ code: 'line_anchor_past_eof', kind: 'info', why: res.notice });
    }
    if (shrunkForWholeReadCap && typeof res.next_cursor === 'string') {
      ctx.emitNotice?.({
        code: 'listing_truncated',
        kind: 'info',
        why: `get_page reduced the window to stay within the 300,000-char whole-read limit; continue from byte ${lastWindowByteEnd} with next_cursor.`,
      });
    }
    return res;
  };
  let effectiveCursorMax = cursorMax;
  for (let attempt = 0; ; attempt++) {
    let win = await select(maxBytes);
    if (!win) return confirmed({ ...out, truncated: true });
    if (
      req.lineAnchor?.focusLine !== undefined
      && sel?.kind === 'lines'
      && typeof size.total_lines === 'number'
      && req.lineAnchor.focusLine <= size.total_lines
      && win.line_end < req.lineAnchor.focusLine
    ) {
      win = await doc.lines(req.lineAnchor.focusLine, LINE_ANCHOR_CONTEXT + 1, maxBytes);
    }
    out.window = { ...win, text: wrap(win.text) };
    lastWindowByteEnd = win.byte_end;
    if (req.lineAnchor && sel?.kind === 'lines') {
      out.line_start = win.line_start;
      out.line_end = win.line_end;
      if (req.lineAnchor.focusLine !== undefined) out.focus_line = req.lineAnchor.focusLine;
      const totalLineCount = typeof size.total_lines === 'number' ? size.total_lines : 0;
      if (req.lineAnchor.start > totalLineCount) {
        out.notice = `Line ${req.lineAnchor.start} is past end of page (${totalLineCount} lines) at revision ${revision}; search again for a current line anchor.`;
      } else if (req.lineAnchor.focusLine === undefined && req.lineAnchor.end !== undefined && req.lineAnchor.end > totalLineCount) {
        out.notice = `Lines ${req.lineAnchor.start}-${req.lineAnchor.end} extend past end of page (${totalLineCount} lines) at revision ${revision}; search again for a current line anchor.`;
      } else {
        delete out.notice;
      }
    }
    const target = markdown || typeof win.byte_start !== 'number' ? undefined : await editTarget(ctx, page, doc, win, revision);
    if (target) out.edit_target = target; else delete out.edit_target;
    out.truncated = win.byte_start > 0 || win.byte_end < doc.total;
    effectiveCursorMax = Math.min(cursorMax, maxBytes);
    if (win.byte_end < doc.total) setNext(out, page, encodeCursor({ page_id: page.id, revision, view: req.view, offset: win.byte_end, max_bytes: effectiveCursorMax }), markdown);
    else { delete out.next_cursor; delete out.next; }
    if ((!Number.isFinite(cap) && !Number.isFinite(remoteMultilineCap)) || attempt >= 6) return finishWindow();
    const frame = Number.isFinite(cap)
      ? encodedFrameBytes({ content: [{ type: 'text', text: JSON.stringify(out) }] }) + ENVELOPE_RESERVE_BYTES - FRAME_RESERVE_BYTES
      : 0;
    const multilineLen = Number.isFinite(remoteMultilineCap) ? JSON.stringify(out, null, 2).length : 0;
    const frameRatio = Number.isFinite(cap) && frame > cap ? cap / frame : 1;
    let multilineRatio = 1;
    let metadataDominates = false;
    if (Number.isFinite(remoteMultilineCap) && multilineLen > remoteMultilineCap) {
      const shellChars = JSON.stringify({ ...out, window: { ...win, text: '' } }, null, 2).length;
      const targetTextChars = remoteMultilineCap - shellChars;
      if (targetTextChars <= 0) {
        metadataDominates = true;
      } else {
        multilineRatio = Math.min(1, targetTextChars / Math.max(1, multilineLen - shellChars));
      }
    }
    if (metadataDominates && frameRatio >= 1) {
      const fallbackBytes = Math.min(maxBytes, DEFAULT_WINDOW_BYTES);
      if (fallbackBytes < maxBytes) {
        shrunkForWholeReadCap = true;
        maxBytes = fallbackBytes;
        continue;
      }
      if (win.byte_end < doc.total) {
        setNext(out, page, encodeCursor({ page_id: page.id, revision, view: req.view, offset: win.byte_end, max_bytes: Math.min(cursorMax, DEFAULT_WINDOW_BYTES) }), markdown);
      }
      return finishWindow();
    }
    if ((frameRatio >= 1 && multilineRatio >= 1) || win.byte_end - win.byte_start <= 1) return finishWindow();
    if (multilineRatio < 1) shrunkForWholeReadCap = true;
    maxBytes = Math.max(1, Math.floor((win.byte_end - win.byte_start) * Math.min(frameRatio, multilineRatio) * 0.9));
  }
}


/**
 * Large pages (T24): fetch's window for a page over the inline read size, on
 * the search/fetch-only surface. A chunk anchor (from the search result id)
 * centers the window on that hit; a cursor anchor reads on. A chunk that is no
 * longer on the page falls back to the first window, and a cursor from an
 * older revision reads on from the same byte offset, so a fetch-only client
 * can always finish the page.
 */
export async function readFetchWindow(ctx: OperationContext, input: PartialReadInput, anchor: { chunkId?: number; cursor?: string } | null):
  Promise<{ partial: Record<string, any>; anchorStatus: 'chunk' | 'cursor' | 'start' | 'chunk_not_current' | 'cursor_rebased' }> {
  const req = (selector?: Selector): BodyRequest => ({ mode: 'window', view: 'read', contextLines: DEFAULT_CONTEXT_LINES, outlineFrom: 0, legacyThin: false, ...(selector ? { selector } : {}) });
  const stale = (e: unknown) => e instanceof OperationError && (e.canonical ?? e.code) === 'revision_changed';
  if (anchor?.chunkId !== undefined) {
    try { return { partial: await readPartialBody(ctx, input, req({ kind: 'around', chunkId: anchor.chunkId })), anchorStatus: 'chunk' }; }
    catch (e) { if (!stale(e)) throw e; return { partial: await readPartialBody(ctx, input, req()), anchorStatus: 'chunk_not_current' }; }
  }
  if (anchor?.cursor !== undefined) {
    try { return { partial: await readPartialBody(ctx, input, req({ kind: 'cursor', raw: anchor.cursor })), anchorStatus: 'cursor' }; }
    catch (e) {
      const c = decodeCursor(anchor.cursor);
      if (!stale(e) || !c) throw e;
      return { partial: await readPartialBody(ctx, input, req({ kind: 'bytes', offset: c.offset, length: c.max_bytes })), anchorStatus: 'cursor_rebased' };
    }
  }
  return { partial: await readPartialBody(ctx, input, req()), anchorStatus: 'start' };
}

/** fetch's response for a windowed page: the window as `text`, its position and the continuation id in metadata. */
export async function fetchWindowResult(ctx: OperationContext, input: PartialReadInput, id: string, anchor: { chunkId?: number; cursor?: string } | null): Promise<Record<string, unknown>> {
  const { page, revision, tags, quarantined, trust } = input;
  const { partial, anchorStatus } = await readFetchWindow(ctx, input, anchor);
  const w = partial.window ?? { text: '' };
  const meta = quotedPageMeta(page, input.quote === true, tags);
  return {
    id,
    title: meta.title,
    text: w.text,
    url: deepResearchPageUrl(page.source_id, page.slug),
    metadata: {
      revision, type: page.type, source_id: page.source_id, updated_at: page.updated_at, tags: meta.tags, ...(quarantined ? { quarantined } : {}), ...(trust ?? {}),
      ...(input.quote ? { quoted: 'transcript' } : {}), truncated: true, total_bytes: partial.size?.total_bytes, anchor: anchorStatus,
      ...(typeof w.byte_start === 'number' ? { window: { byte_start: w.byte_start, byte_end: w.byte_end, line_start: w.line_start, line_end: w.line_end } } : {}),
      ...(partial.next_cursor ? { next_id: encodeDeepResearchId(page.source_id, page.slug, { cursor: partial.next_cursor }) } : {}),
    },
  };
}

/**
 * GST-6435 (GBEV-267): verify whether a caller-visible soft-deleted row
 * (`deleted_at IS NOT NULL`) actually exists for `slug` before emitting a
 * `fix.next: "run"` retry with `include_deleted: true`. Enforces every read
 * gate (member exclusion, surface param callability, source scope, private
 * visibility, trust floor via pageTrustForRead, and rederive hiding) and fails
 * closed so hidden/private tombstones never leak to unauthorized callers.
 */
export async function hasVisibleSoftDeletedPage(
  ctx: OperationContext,
  slug: string,
  opts: { sourceIdParam?: string; sourceOpts: { sourceId?: string; sourceIds?: string[] }; excludePrivate: boolean; minTrust: unknown },
): Promise<string | null> {
  if (appliesRemoteReadPolicy(ctx.remote) && (Boolean(ctx.auth?.member) || (!callerIsOwner() && currentCallerAccess().identity.length > 0))) return null;
  if (ctx.remote !== false && ctx.isCallable && !ctx.isCallable('get_page', { slug, include_deleted: true })) return null;
  try {
    const raw = await ctx.engine.readPageSnapshot(slug, {
      includeDeleted: true,
      excludePrivate: opts.excludePrivate,
      ...opts.sourceOpts,
      resolveAlias: true,
    });
    const snap = await (await import('./get-page-twin.ts')).resolvePreferredPageSnapshot(ctx, slug, {
      snapshot: raw,
      sourceIdParam: opts.sourceIdParam,
      sourceOpts: opts.sourceOpts,
      includeDeleted: true,
      excludePrivate: opts.excludePrivate,
      minTrust: opts.minTrust,
    });
    const deletedPage = snap?.page ?? null;
    if (!deletedPage || deletedPage.deleted_at == null) return null;
    if (opts.excludePrivate && isPrivatePageForCaller(deletedPage)) return null;
    const readable = await pageTrustForRead(ctx, deletedPage, opts.minTrust);
    if (!readable) return null;
    if (await isPageHiddenByRederive(ctx.engine, deletedPage, { includeDeleted: true })) return null;
    return deletedPage.source_id;
  // silent-read-ok: optional tombstone hint probe must fail closed on any error (including Rust capability refusals) so it never leaks below-trust tombstones or masks page_not_found
  } catch {
    return null;
  }
}
