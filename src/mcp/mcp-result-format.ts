/**
 * Issue #13137: unified post-handler MCP delivery formatting and size budgeting.
 *
 * - Compact tools (`search`, `query`, `get_backlinks`, `traverse_graph`, etc.)
 *   serialize compact JSON and stay strictly under the 50,000 UTF-16 char MCP cutoff.
 * - Whole-document retrieval tools (`get_page`, `fetch`, `get_chunks`,
 *   explicit-override `recall`, `assemble_evidence`) declare
 *   `_meta["anthropic/maxResultSizeChars"]` (300,000), serialize readable
 *   multiline JSON (`JSON.stringify(body, null, 2)`) so disk spills work cleanly
 *   with line-based `Read`, and enforce their bounded 300,000-char ceiling.
 */

import type { Notice, ToolResultShape } from '../core/agent-output.ts';
import { rebindKeywordRetrievalMeta } from '../core/search/keyword-paging.ts';
import { TIMELINE_SEPARATOR } from '../core/page-window/separator.ts';
import {
  budgetMcpRecallResult,
  hasExplicitSizingParam,
  ROOM_ACCESS_ROW_OVERHEAD_BYTES,
} from './recall-inline-budget.ts';
import {
  budgetMcpSearchResult,
  MCP_COMPACT_TOTAL_MAX_CHARS,
  truncatePreservingWrappers,
  truncateUnwrappedText,
  unwrapProtectedText,
  widenQuoteFence,
  type UnwrappedProtectedText,
} from './search-inline-budget.ts';
import { WHOLE_READ_MAX_RESULT_CHARS } from './tool-defs.ts';
export { isRetrievalRedactedPolicy, prepareRedactedEgress, sweepRedactedToolBlocks } from './egress-redaction.ts';

/** Body ceiling for multiline whole-read JSON, leaving headroom for notices and room marks under 300,000 chars. */
export const WHOLE_READ_BODY_MAX_CHARS = WHOLE_READ_MAX_RESULT_CHARS - 20_000;

const ALWAYS_MULTILINE_WHOLE_READ_OPS: ReadonlySet<string> = new Set([
  'get_page',
  'fetch',
  'get_chunks',
  'assemble_evidence',
]);

const COMPACT_CAPPED_OPS: ReadonlySet<string> = new Set([
  'search',
  'query',
  'get_backlinks',
  'get_links',
  'traverse_graph',
]);

export interface McpResultBudgetOpts {
  remote?: boolean;
  thinClient?: boolean;
  enforcedMember?: true;
  resultRows?: 'lean' | 'full';
  surface?: 'verbs' | 'core' | 'starter' | 'full';
  canGetPage?: boolean;
  roomDeclaration?: boolean;
  retrievalMeta?: unknown;
}

/** Decide compact vs readable multiline JSON serialization for an MCP tool call. */
export function mcpResultFormat(
  name: string,
  params: Record<string, unknown> | undefined,
  opts: { remote?: boolean; thinClient?: boolean; enforcedMember?: true },
): 'compact' | 'multiline' {
  if (opts.remote === false || opts.thinClient === true || opts.enforcedMember === true) return 'compact';
  if (ALWAYS_MULTILINE_WHOLE_READ_OPS.has(name)) return 'multiline';
  if (name === 'recall' && hasExplicitSizingParam(params)) return 'multiline';
  return 'compact';
}

function multilineJsonLength(value: unknown): number {
  return JSON.stringify(value, null, 2).length;
}

/** Enforce the 300,000-char declared whole-read ceiling on explicit-override recall responses. */
function capExplicitRecallWholeRead(
  result: unknown,
  params: Record<string, unknown> | undefined,
  opts: McpResultBudgetOpts,
): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const rec = result as { facts?: unknown[]; results?: unknown[] };
  const rowCount = (Array.isArray(rec.facts) ? rec.facts.length : 0) + (Array.isArray(rec.results) ? rec.results.length : 0);
  if (multilineJsonLength(result) + rowCount * ROOM_ACCESS_ROW_OVERHEAD_BYTES <= WHOLE_READ_BODY_MAX_CHARS) {
    return result;
  }
  // Compact through the existing recall budgeter at a generous budget scaled for 2-space multiline JSON.
  let targetBytes = Math.floor(WHOLE_READ_BODY_MAX_CHARS * 0.78);
  let out: unknown = result;
  for (let attempt = 0; attempt < 4; attempt++) {
    out = budgetMcpRecallResult(result, undefined, { ...opts, resultRows: undefined, maxBytes: targetBytes });
    const outRec = out as { facts?: unknown[]; results?: unknown[] };
    const outRows = (Array.isArray(outRec.facts) ? outRec.facts.length : 0) + (Array.isArray(outRec.results) ? outRec.results.length : 0);
    if (multilineJsonLength(out) + outRows * ROOM_ACCESS_ROW_OVERHEAD_BYTES <= WHOLE_READ_BODY_MAX_CHARS) {
      return out;
    }
    targetBytes = Math.floor(targetBytes * 0.7);
  }
  return out;
}

/** Enforce the 300,000-char declared whole-read ceiling on assemble_evidence responses. */
function capAssembleEvidenceWholeRead(result: unknown): { result: unknown; notice?: Notice } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { result };
  const rec = result as { results?: Array<Record<string, unknown>>; delivery?: Record<string, unknown> };
  if (!Array.isArray(rec.results) || rec.results.length === 0) return { result };
  if (multilineJsonLength(result) + rec.results.length * ROOM_ACCESS_ROW_OVERHEAD_BYTES <= WHOLE_READ_BODY_MAX_CHARS) {
    return { result };
  }
  const kept = [...rec.results];
  while (kept.length > 1) {
    kept.pop();
    const candidate = { ...rec, results: kept };
    if (multilineJsonLength(candidate) + kept.length * ROOM_ACCESS_ROW_OVERHEAD_BYTES <= WHOLE_READ_BODY_MAX_CHARS) {
      return {
        result: candidate,
        notice: {
          code: 'listing_truncated',
          kind: 'info',
          why: `assemble_evidence returned ${kept.length} of ${rec.results.length} hits to stay within its 300,000-char limit; pass fewer hits or a smaller budget_tokens to read the rest.`,
        },
      };
    }
  }
  const single = { ...kept[0]! };
  if (typeof single.chunk_text === 'string' && multilineJsonLength({ ...rec, results: [single] }) > WHOLE_READ_BODY_MAX_CHARS) {
    const origChunkText = single.chunk_text;
    const isQuoted = single.quoted !== undefined;
    let charBudget = Math.floor(WHOLE_READ_BODY_MAX_CHARS * 0.85);
    for (let attempt = 0; attempt < 6; attempt++) {
      const cut = truncatePreservingWrappers(origChunkText, charBudget, { isQuoted, suffix: '\n\n[…]' });
      if (cut.failClosed) {
        // Fail closed: omit raw body rather than emitting unclosed prompt-injection delimiters.
        single.chunk_text = '';
        single.truncated = true;
        break;
      }
      single.chunk_text = cut.text;
      if (multilineJsonLength({ ...rec, results: [single] }) <= WHOLE_READ_BODY_MAX_CHARS) break;
      charBudget = Math.max(4_000, Math.floor(charBudget * 0.75));
    }
  }
  return {
    result: { ...rec, results: [single] },
    notice: {
      code: 'listing_truncated',
      kind: 'info',
      why: 'assemble_evidence was trimmed to stay within its 300,000-char limit; use get_page with lines or bytes to read the remaining text.',
    },
  };
}

/**
 * Copy all own symbol descriptors (including non-enumerable symbols such as
 * ROOM_BODY from keepRoomBody) so post-handler budgeting never strips room or
 * privacy metadata consumed later by markForRoom.
 */
function copyOwnSymbols<T extends Record<string, unknown>>(src: Record<string, unknown>, dst: T): T {
  for (const sym of Object.getOwnPropertySymbols(src)) {
    const desc = Object.getOwnPropertyDescriptor(src, sym);
    if (desc) Object.defineProperty(dst, sym, desc);
  }
  return dst;
}

/**
 * Enforce the 300,000-char whole-read ceiling on remote `get_page`:
 * 1. When `include_content: true` pushes the payload past 280k by returning both
 *    `compiled_truth`/`timeline` AND canonical `content`, drop the duplicate
 *    `compiled_truth`/`timeline` fields so complete lossless `content` fits
 *    inline under `_meta["anthropic/maxResultSizeChars"] = 300_000`.
 * 2. If a single copy still exceeds 280k, never return a truncated `content`
 *    field (prevents `put_page` data loss); return a safe non-round-trip window
 *    preview with exact `next` line continuation while preserving outer quote
 *    fences, `<external-data>` envelopes, and non-enumerable `ROOM_BODY` symbols.
 */
const GET_PAGE_DUPLICATE_FIELDS = ['compiled_truth', 'timeline'] as const;

function ownStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc && !desc.get && typeof desc.value === 'string' ? desc.value : undefined;
}

function omitOwnFields(obj: Record<string, unknown>, keys: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!keys.has(k)) out[k] = v;
  }
  return out;
}

function capGetPageWholeRead(result: unknown): { result: unknown; notice?: Notice } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { result };
  if (multilineJsonLength(result) <= WHOLE_READ_BODY_MAX_CHARS) return { result };
  const rec = result as Record<string, unknown>;
  const contentText = ownStringField(rec, 'content');
  const duplicateParts = GET_PAGE_DUPLICATE_FIELDS.map(k => ownStringField(rec, k));
  const hasDuplicateBody = duplicateParts.some(v => v !== undefined);

  if (contentText !== undefined && hasDuplicateBody) {
    const deduped = copyOwnSymbols(rec, { ...omitOwnFields(rec, new Set(GET_PAGE_DUPLICATE_FIELDS)), chars: contentText.length });
    if (multilineJsonLength(deduped) <= WHOLE_READ_BODY_MAX_CHARS) {
      return {
        result: deduped,
        notice: {
          code: 'get_page_deduped_content',
          kind: 'info',
          why: 'get_page omitted duplicate compiled_truth and timeline to stay within the 300,000-char whole-read limit; the complete canonical markdown is in content (pass content_only: true to request this shape directly).',
        },
      };
    }
  }

  const fromContent = contentText !== undefined;
  const nonEmptyParts = duplicateParts.filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (!fromContent && nonEmptyParts.length === 0) return { result };
  if (fromContent && !contentText) return { result };

  const metaRest = omitOwnFields(rec, new Set(['content', ...GET_PAGE_DUPLICATE_FIELDS]));
  const slug = typeof rec.slug === 'string' ? rec.slug : '';
  const sourceId = typeof rec.source_id === 'string' && rec.source_id.length > 0 ? rec.source_id : undefined;
  const isQuoted = rec.quoted !== undefined;
  const isEnveloped = Boolean((rec.quarantined as { body_enveloped?: boolean } | undefined)?.body_enveloped);

  // Unwrap compiled_truth and timeline independently when both are present so joining never
  // embeds an internal closing fence or mismatched backtick lengths, and match TIMELINE_SEPARATOR
  // line coordinates from src/core/page-window/document.ts.
  let combinedUnwrapped: UnwrappedProtectedText | null = null;
  let fallbackTotalLines = 0;
  if (fromContent) {
    combinedUnwrapped = unwrapProtectedText(contentText, { isQuoted, isEnveloped });
    fallbackTotalLines = contentText.split('\n').length;
  } else if (nonEmptyParts.length === 1) {
    combinedUnwrapped = unwrapProtectedText(nonEmptyParts[0]!, { isQuoted, isEnveloped });
    fallbackTotalLines = nonEmptyParts[0]!.split('\n').length;
  } else {
    const uTruth = unwrapProtectedText(nonEmptyParts[0]!, { isQuoted, isEnveloped });
    const uTime = unwrapProtectedText(nonEmptyParts[1]!, { isQuoted, isEnveloped });
    fallbackTotalLines = nonEmptyParts[0]!.split('\n').length + TIMELINE_SEPARATOR.split('\n').length - 1 + nonEmptyParts[1]!.split('\n').length;
    if (uTruth && uTime && uTruth.hadFence === uTime.hadFence && uTruth.hadEnvelope === uTime.hadEnvelope) {
      const joinedBody = uTruth.body + TIMELINE_SEPARATOR + uTime.body;
      combinedUnwrapped = widenQuoteFence(uTruth, joinedBody);
    }
  }

  let charBudget = Math.floor(WHOLE_READ_BODY_MAX_CHARS * 0.88);
  let windowed: Record<string, unknown> = metaRest;
  let keptLines = 0;
  let totalLines = 0;
  let keptBytes = 0;
  let midLineCut = false;
  let failedClosed = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    const cut = combinedUnwrapped
      ? truncateUnwrappedText(combinedUnwrapped, charBudget)
      : { text: '', keptLines: 0, totalLines: fallbackTotalLines, keptBytes: 0, midLineCut: false, truncated: false, failClosed: true };
    if (cut.failClosed) {
      failedClosed = true;
      keptLines = 0;
      totalLines = cut.totalLines;
      keptBytes = 0;
      midLineCut = false;
      windowed = copyOwnSymbols(rec, {
        ...metaRest,
        body_mode: 'window',
        window_truncated: true,
        ...(slug ? { next: { slug, ...(sourceId ? { source_id: sourceId } : {}), body: 'window', ...(fromContent ? { view: 'markdown' } : {}), lines: { from: 1, count: 200 } } } : {}),
      });
      break;
    }
    keptLines = cut.keptLines;
    totalLines = cut.totalLines;
    keptBytes = cut.keptBytes;
    midLineCut = cut.midLineCut;
    const nextSelector = midLineCut
      ? { bytes: { offset: keptBytes, length: 40_000 } }
      : { lines: { from: keptLines + 1, count: 200 } };
    windowed = copyOwnSymbols(rec, {
      ...metaRest,
      body_mode: 'window',
      window_truncated: true,
      window_text: cut.text,
      window_lines: { from: 1, count: keptLines, total_lines: totalLines, ...(midLineCut ? { partial_last_line: true } : {}) },
      ...(slug ? { next: { slug, ...(sourceId ? { source_id: sourceId } : {}), body: 'window', ...(fromContent ? { view: 'markdown' } : {}), ...nextSelector } } : {}),
    });
    if (multilineJsonLength(windowed) <= WHOLE_READ_BODY_MAX_CHARS) break;
    charBudget = Math.max(4_000, Math.floor(charBudget * 0.78));
  }
  const nextLine = failedClosed ? 1 : keptLines + 1;
  const viewHint = fromContent ? ', view: "markdown"' : '';
  return {
    result: windowed,
    notice: {
      code: 'listing_truncated',
      kind: 'info',
      why: failedClosed
        ? `get_page omitted the raw body because it exceeded the 300,000-char whole-read limit with an unrecognized protection wrapper; read it in bounded windows with get_page({ slug: ${JSON.stringify(slug)}, body: "window"${viewHint}, lines: { from: 1, count: 200 } }) or get_chunks.`
        : midLineCut
          ? `get_page returned lines 1-${keptLines} of ${totalLines} (line ${keptLines} cut mid-line at UTF-8 byte ${keptBytes}) to stay within the 300,000-char whole-read limit. Continue without skipping bytes via get_page({ slug: ${JSON.stringify(slug)}, body: "window"${viewHint}, bytes: { offset: ${keptBytes}, length: 40000 } }) or get_chunks.`
          : `get_page returned lines 1-${keptLines} of ${totalLines} to stay within the 300,000-char whole-read limit (full round-trip content was omitted so a partial window is never written back whole). Continue with get_page({ slug: ${JSON.stringify(slug)}, body: "window"${viewHint}, lines: { from: ${nextLine}, count: 200 } }) or get_chunks.`,
    },
  };
}

/** Enforce the 300,000-char declared whole-read ceiling on remote `fetch`. */
function capFetchWholeRead(result: unknown): { result: unknown; notice?: Notice } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { result };
  if (multilineJsonLength(result) <= WHOLE_READ_BODY_MAX_CHARS) return { result };
  const rec = result as Record<string, unknown>;
  if (typeof rec.text !== 'string') return { result };
  const prevMeta = rec.metadata && typeof rec.metadata === 'object' && !Array.isArray(rec.metadata)
    ? rec.metadata as Record<string, unknown>
    : {};
  const isQuoted = prevMeta.quoted !== undefined || rec.text.startsWith('[quoted ');
  const isEnveloped = Boolean((prevMeta.quarantined as { body_enveloped?: boolean } | undefined)?.body_enveloped);
  let charBudget = Math.floor(WHOLE_READ_BODY_MAX_CHARS * 0.88);
  let out: Record<string, unknown> = rec;
  let keptLines = 0;
  let totalLines = 0;
  let keptBytes = 0;
  let midLineCut = false;
  let failedClosed = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    const cut = truncatePreservingWrappers(rec.text, charBudget, { isQuoted, isEnveloped, suffix: '\n\n[…]' });
    if (cut.failClosed) {
      failedClosed = true;
      keptLines = 0;
      totalLines = cut.totalLines;
      keptBytes = 0;
      midLineCut = false;
      out = {
        ...rec,
        text: '',
        metadata: { ...prevMeta, truncated: true, kept_lines: 0, total_lines: totalLines },
      };
      break;
    }
    keptLines = cut.keptLines;
    totalLines = cut.totalLines;
    keptBytes = cut.keptBytes;
    midLineCut = cut.midLineCut;
    out = {
      ...rec,
      text: cut.text,
      metadata: {
        ...prevMeta,
        truncated: true,
        kept_lines: keptLines,
        total_lines: totalLines,
        ...(midLineCut ? { partial_last_line: true, next_byte_offset: keptBytes } : {}),
      },
    };
    if (multilineJsonLength(out) <= WHOLE_READ_BODY_MAX_CHARS) break;
    charBudget = Math.max(4_000, Math.floor(charBudget * 0.78));
  }
  return {
    result: out,
    notice: {
      code: 'listing_truncated',
      kind: 'info',
      why: failedClosed
        ? 'fetch omitted the raw body because it exceeded the 300,000-char whole-read limit with an unrecognized protection wrapper; use get_page with lines or cursor to read it safely.'
        : midLineCut
          ? `fetch returned lines 1-${keptLines} of ${totalLines} (line ${keptLines} cut mid-line at UTF-8 byte ${keptBytes}) to stay within the 300,000-char whole-read limit; use get_page with body: "window", view: "markdown", bytes: { offset: ${keptBytes}, length: 40000 } or cursor to read further.`
          : `fetch returned lines 1-${keptLines} of ${totalLines} to stay within the 300,000-char whole-read limit; use get_page with lines or cursor to read further.`,
    },
  };
}

/**
 * Single dispatch seam for post-handler MCP result budgeting:
 * - default `recall` -> 23 KB compact inline budget (GST-5567)
 * - explicit-override `recall` -> bounded <= 300k multiline whole-read ceiling
 * - `search` / `query` -> query-relevant compact excerpts (< 50k chars)
 * - `get_page` / `fetch` / `assemble_evidence` -> bounded <= 300k multiline whole-read ceiling
 */
export function applyMcpResultBudget(
  name: string,
  result: unknown,
  params: Record<string, unknown> | undefined,
  opts: McpResultBudgetOpts,
  notices: Notice[],
): unknown {
  if (opts.remote === false || opts.thinClient === true || opts.enforcedMember === true) return result;
  if (name === 'recall') {
    return hasExplicitSizingParam(params)
      ? capExplicitRecallWholeRead(result, params, opts)
      : budgetMcpRecallResult(result, params, opts);
  }
  if (name === 'search' || name === 'query') {
    const { result: budgeted, notice } = budgetMcpSearchResult(name, result, params, {
      ...opts,
      onRowsDropped: name === 'search' ? kept => { rebindKeywordRetrievalMeta(opts.retrievalMeta, kept); } : undefined,
    });
    if (notice) notices.push(notice);
    return budgeted;
  }
  if (name === 'get_page') {
    const { result: budgeted, notice } = capGetPageWholeRead(result);
    if (notice) notices.push(notice);
    return budgeted;
  }
  if (name === 'fetch') {
    const { result: budgeted, notice } = capFetchWholeRead(result);
    if (notice) notices.push(notice);
    return budgeted;
  }
  if (name === 'assemble_evidence') {
    const { result: budgeted, notice } = capAssembleEvidenceWholeRead(result);
    if (notice) notices.push(notice);
    return budgeted;
  }
  return result;
}

/**
 * Final guard on extra evidence blocks spliced after content[0] so notices +
 * evidence blocks never push a compact MCP response past 50,000 UTF-16 chars.
 */
export function clampCompactExtraBlocks(
  name: string,
  built: ToolResultShape,
  evidenceBlockCount: number,
  opts: { remote?: boolean; thinClient?: boolean; enforcedMember?: true },
): void {
  if (opts.remote === false || opts.thinClient === true || opts.enforcedMember === true) return;
  if (!COMPACT_CAPPED_OPS.has(name) || evidenceBlockCount <= 0) return;
  const total = () => built.content.reduce((sum, b) => sum + b.text.length, 0);
  if (total() <= MCP_COMPACT_TOTAL_MAX_CHARS) return;
  // Drop whole trailing extra evidence blocks (indices 1..evidenceBlockCount) rather than
  // slicing mid-block through quoted saved facts, <external-data> envelopes, or room_access tags.
  for (let i = evidenceBlockCount; i >= 1 && total() > MCP_COMPACT_TOTAL_MAX_CHARS; i--) {
    if (!built.content[i]) continue;
    built.content.splice(i, 1);
  }
}
