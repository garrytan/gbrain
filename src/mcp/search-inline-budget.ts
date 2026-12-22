/**
 * Issue #13137: query-relevant compact inline delivery for remote MCP `search`
 * and `query` responses so every reply stays cleanly under the 50,000 UTF-16
 * character MCP cutoff across all MCP hosts without dumping whole 50-120 KB
 * transcripts or dumb head-truncating past late-in-document evidence.
 *
 * Responses already within budget return the original array reference untouched
 * (zero overhead, byte-identical for normal searches and size-ceiling goldens).
 */

import type { Notice } from '../core/agent-output.ts';
import { countLfInString } from '../core/line-anchors.ts';
import { atomicRedactionSplit } from '../core/search/output-redaction.ts';
import { safeSplitIndex } from '../core/text-safe.ts';
import { ROOM_ACCESS_ROW_OVERHEAD_BYTES, safeExcerptCut, splitTranscriptFence } from './recall-inline-budget.ts';

/** Hard ceiling for total model-visible UTF-16 chars across all content blocks of compact MCP responses. */
export const MCP_COMPACT_TOTAL_MAX_CHARS = 49_500;
/**
 * Target UTF-16 char budget for `content[0].text` on `search`/`query` before
 * room marks and notices attach (leaves clean headroom for notices, evidence
 * blocks, degraded stamp, and room_access marks so total stays < 50,000).
 */
export const MCP_SEARCH_INLINE_BODY_CHARS = 42_000;

const MIN_EXCERPT_CHARS = 280;
const SINGLE_HIT_MAX_EXCERPT_CHARS = 18_000;
const MULTI_HIT_TOP_MAX_EXCERPT_CHARS = 7_500;
const WINDOW_STRIDE_CHARS = 180;
const WINDOW_SPAN_CHARS = 420;
const OMISSION = '\n\n[…]\n\n';
const LEAD_OMISSION = '[…]\n\n';
const TRAIL_OMISSION = '\n\n[…]';

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were',
  'what', 'when', 'where', 'who', 'why', 'how', 'is', 'in', 'on', 'of', 'to',
  'at', 'by', 'or', 'an', 'as', 'be', 'it', 'its', 'into', 'about', 'all',
  'any', 'can', 'did', 'does', 'has', 'have', 'had', 'not', 'but', 'our',
  'their', 'there', 'they', 'them', 'you', 'your',
]);

interface SearchRowLike {
  slug?: unknown;
  source_id?: unknown;
  title?: unknown;
  chunk_id?: unknown;
  chunk_text?: unknown;
  line_start?: unknown;
  line_end?: unknown;
  quoted?: unknown;
  delivered?: unknown;
  [key: string]: unknown;
}

export interface SearchInlineBudgetOptions {
  remote?: boolean;
  thinClient?: boolean;
  /** Surface name; gates whether full-surface params like around_chunk_id are advertised. */
  surface?: 'verbs' | 'core' | 'starter' | 'full';
  /** Whether get_page is callable on this connection. */
  canGetPage?: boolean;
  /** Override max body UTF-16 chars for tests; defaults to MCP_SEARCH_INLINE_BODY_CHARS. */
  maxBodyChars?: number;
}

export interface SearchInlineBudgetResult {
  result: unknown;
  compacted: boolean;
  notice?: Notice;
}

/** Extract meaningful lowercase search tokens for locating query-relevant spans. */
function extractQueryTerms(query: string): string[] {
  const raw = query
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .map(t => t.replace(/^[._-]+|[._-]+$/g, ''))
    .filter(t => t.length >= 2 && !STOPWORDS.has(t));
  const unique = [...new Set(raw)];
  if (unique.length > 0) return unique;
  return [...new Set(query.toLowerCase().split(/\s+/).filter(t => t.length >= 2))];
}

function stripLeadingDateHeader(body: string): { header: string; rest: string } {
  if (!body.startsWith('[observed ')) return { header: '', rest: body };
  const nl = body.indexOf('\n');
  if (nl < 0) return { header: '', rest: body };
  return { header: body.slice(0, nl + 1), rest: body.slice(nl + 1) };
}

function safeStartIndex(text: string, rawStart: number): number {
  if (rawStart <= 0) return 0;
  let idx = safeSplitIndex(text, Math.min(rawStart, text.length));
  // Never start inside a <REDACTED:...> marker.
  const open = text.lastIndexOf('<REDACTED:', idx);
  if (open >= 0) {
    const close = text.indexOf('>', open);
    if (close >= idx) idx = open;
  }
  // Prefer snapping forward slightly to the next line boundary when nearby.
  const maxSnap = Math.min(text.length, idx + 120);
  const nl = text.indexOf('\n', idx);
  if (nl >= idx && nl < maxSnap) return nl + 1;
  const ws = text.indexOf(' ', idx);
  if (ws >= idx && ws < maxSnap) return ws + 1;
  return idx;
}

function safeEndIndex(text: string, start: number, rawEnd: number): number {
  const maxLen = Math.max(0, rawEnd - start);
  const relCut = safeExcerptCut(text.slice(start), maxLen);
  return start + relCut;
}

interface ScoredAnchor {
  center: number;
  score: number;
}

function findTopAnchors(body: string, terms: string[], maxAnchors: number): ScoredAnchor[] {
  if (terms.length === 0 || body.length === 0) return [];
  const lower = body.toLowerCase();
  const hits: Array<{ pos: number; termIdx: number; weight: number }> = [];
  for (let t = 0; t < terms.length; t++) {
    const term = terms[t]!;
    const weight = /\d/.test(term) ? 2.5 : term.length >= 6 ? 1.6 : 1.0;
    let from = 0;
    let perTerm = 0;
    while (from < lower.length && perTerm < 64) {
      const idx = lower.indexOf(term, from);
      if (idx < 0) break;
      hits.push({ pos: idx, termIdx: t, weight });
      from = idx + term.length;
      perTerm++;
    }
  }
  if (hits.length === 0) return [];
  hits.sort((a, b) => a.pos - b.pos);

  const windows: ScoredAnchor[] = [];
  let left = 0;
  for (let start = 0; start < body.length; start += WINDOW_STRIDE_CHARS) {
    const end = start + WINDOW_SPAN_CHARS;
    while (left < hits.length && hits[left]!.pos < start) left++;
    if (left >= hits.length) break;
    let distinctWeight = 0;
    let totalHits = 0;
    const seen = new Set<number>();
    let firstPos = -1;
    let lastPos = -1;
    for (let j = left; j < hits.length && hits[j]!.pos < end; j++) {
      const h = hits[j]!;
      totalHits++;
      if (firstPos < 0) firstPos = h.pos;
      lastPos = h.pos;
      if (!seen.has(h.termIdx)) {
        seen.add(h.termIdx);
        distinctWeight += h.weight;
      }
    }
    if (totalHits > 0) {
      const score = seen.size * 10 + distinctWeight * 4 + Math.min(totalHits, 6);
      windows.push({ center: Math.floor((firstPos + lastPos) / 2), score });
    }
  }
  windows.sort((a, b) => b.score - a.score || a.center - b.center);

  const picked: ScoredAnchor[] = [];
  const minGap = Math.max(WINDOW_SPAN_CHARS * 2, Math.floor(body.length / (maxAnchors + 2)));
  for (const w of windows) {
    if (picked.every(p => Math.abs(p.center - w.center) >= minGap)) {
      picked.push(w);
      if (picked.length >= maxAnchors) break;
    }
  }
  return picked;
}

function buildWindowedExcerpt(
  body: string,
  terms: string[],
  budget: number,
): { excerpt: string; primaryStart: number; primaryEnd: number } {
  if (body.length <= budget) return { excerpt: body, primaryStart: 0, primaryEnd: body.length };
  const maxAnchors = budget >= 2_400 ? 2 : 1;
  const anchors = findTopAnchors(body, terms, maxAnchors);

  if (anchors.length === 0) {
    const cut = safeExcerptCut(body, Math.max(40, budget - TRAIL_OMISSION.length));
    return {
      excerpt: cut < body.length ? body.slice(0, cut) + TRAIL_OMISSION : body,
      primaryStart: 0,
      primaryEnd: cut,
    };
  }

  // Primary anchor is highest scoring; keep spans ordered by document position.
  const primary = anchors[0]!;
  const ordered = [...anchors].sort((a, b) => a.center - b.center);
  const overhead = LEAD_OMISSION.length + TRAIL_OMISSION.length + (ordered.length - 1) * OMISSION.length;
  const usable = Math.max(80, budget - overhead);
  const perSpan = Math.floor(usable / ordered.length);

  const ranges: Array<{ start: number; end: number }> = [];
  for (const anchor of ordered) {
    const lead = Math.floor(perSpan * 0.4);
    let start = Math.max(0, anchor.center - lead);
    let end = Math.min(body.length, start + perSpan);
    if (end - start < perSpan && start > 0) {
      start = Math.max(0, end - perSpan);
    }
    start = safeStartIndex(body, start);
    end = safeEndIndex(body, start, Math.min(body.length, start + perSpan));
    if (end <= start) end = Math.min(body.length, safeSplitIndex(body, start + Math.max(40, perSpan)));
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + OMISSION.length) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  let primarySpan = ranges[0]!;
  for (const r of ranges) {
    if (primary.center >= r.start && primary.center <= r.end) {
      primarySpan = r;
      break;
    }
  }

  const pieces = ranges.map(r => body.slice(r.start, r.end));
  const prefix = ranges[0]!.start > 0 ? LEAD_OMISSION : '';
  const suffix = ranges[ranges.length - 1]!.end < body.length ? TRAIL_OMISSION : '';
  let joined = prefix + pieces.join(OMISSION) + suffix;
  if (joined.length > budget) {
    const safe = atomicRedactionSplit(joined, Math.max(40, budget - TRAIL_OMISSION.length), { keepLeading: true });
    joined = joined.slice(0, safeSplitIndex(joined, safe)) + TRAIL_OMISSION;
  }
  return { excerpt: joined, primaryStart: primarySpan.start, primaryEnd: primarySpan.end };
}

/**
 * Extract a query-relevant compact excerpt from a search/query row's `chunk_text`,
 * keeping any transcript quote fence and `[observed ...]` date header intact.
 */
export function extractQueryRelevantExcerpt(
  text: string,
  query: string,
  maxTotalChars: number,
  isQuoted: boolean,
  baseLineStart?: number,
): { text: string; compacted: boolean; lineStart?: number; lineEnd?: number } {
  if (text.length <= maxTotalChars) return { text, compacted: false };
  const terms = extractQueryTerms(query);
  const fenced = splitTranscriptFence(text);
  if (fenced) {
    const { header, rest } = stripLeadingDateHeader(fenced.body);
    const wrapperLen = fenced.open.length + header.length + fenced.close.length;
    const innerBudget = Math.max(MIN_EXCERPT_CHARS, maxTotalChars - wrapperLen);
    if (rest.length <= innerBudget) return { text, compacted: false };
    const { excerpt, primaryStart, primaryEnd } = buildWindowedExcerpt(rest, terms, innerBudget);
    const out = fenced.open + header + excerpt + fenced.close;
    const base = typeof baseLineStart === 'number' && baseLineStart >= 1 ? baseLineStart : 1;
    const lineStart = base + countLfInString(rest, 0, primaryStart);
    const lineEnd = lineStart + countLfInString(rest, primaryStart, primaryEnd);
    return { text: out, compacted: true, lineStart, lineEnd };
  }
  // Fail closed: if marked quoted with an unrecognized fence, never risk stripping a closing fence.
  if (isQuoted) return { text, compacted: false };
  const { header, rest } = stripLeadingDateHeader(text);
  const innerBudget = Math.max(MIN_EXCERPT_CHARS, maxTotalChars - header.length);
  if (rest.length <= innerBudget) return { text, compacted: false };
  const { excerpt, primaryStart, primaryEnd } = buildWindowedExcerpt(rest, terms, innerBudget);
  const base = typeof baseLineStart === 'number' && baseLineStart >= 1 ? baseLineStart : 1;
  const lineStart = base + countLfInString(rest, 0, primaryStart);
  const lineEnd = lineStart + countLfInString(rest, primaryStart, primaryEnd);
  return { text: header + excerpt, compacted: true, lineStart, lineEnd };
}

function rowCharBudget(index: number, count: number, cap: number): number {
  if (count <= 1) return Math.min(cap, SINGLE_HIT_MAX_EXCERPT_CHARS);
  if (index < 3) return Math.min(cap, MULTI_HIT_TOP_MAX_EXCERPT_CHARS);
  return Math.max(MIN_EXCERPT_CHARS, Math.floor(cap * 0.65));
}

function compactSearchRow(row: SearchRowLike, query: string, maxChars: number): { row: SearchRowLike; changed: boolean } {
  if (typeof row.chunk_text !== 'string' || row.chunk_text.length <= maxChars) {
    return { row, changed: false };
  }
  const baseLine = typeof row.line_start === 'number' && Number.isSafeInteger(row.line_start) && row.line_start >= 1
    ? row.line_start
    : 1;
  const res = extractQueryRelevantExcerpt(row.chunk_text, query, maxChars, Boolean(row.quoted), baseLine);
  if (!res.compacted) return { row, changed: false };
  const prevDelivered = row.delivered && typeof row.delivered === 'object' && !Array.isArray(row.delivered)
    ? row.delivered as Record<string, unknown>
    : {};
  return {
    changed: true,
    row: {
      ...row,
      chunk_text: res.text,
      ...(res.lineStart !== undefined ? { line_start: res.lineStart, line_end: res.lineEnd } : {}),
      delivered: { ...prevDelivered, truncated: true },
    },
  };
}

function bodyCharsWithReserve(rows: SearchRowLike[]): number {
  return JSON.stringify(rows).length + rows.length * ROOM_ACCESS_ROW_OVERHEAD_BYTES;
}

function buildCompactionNotice(
  opName: 'search' | 'query',
  kept: SearchRowLike[],
  origCount: number,
  params: Record<string, unknown> | undefined,
  opts: SearchInlineBudgetOptions,
): Notice {
  const dropped = origCount - kept.length;
  const first = kept[0];
  const slug = typeof first?.slug === 'string' ? first.slug : undefined;
  const lineStart = typeof first?.line_start === 'number' ? first.line_start : undefined;
  const lineEnd = typeof first?.line_end === 'number' ? first.line_end : undefined;
  const chunkId = typeof first?.chunk_id === 'number' ? first.chunk_id : undefined;
  const canGetPage = opts.canGetPage ?? opts.surface !== 'verbs';
  const canChunk = canGetPage && (opts.surface ?? 'full') === 'full';
  const drill = canGetPage
    ? slug && lineStart !== undefined && lineEnd !== undefined
      ? `Read surrounding context with get_page({ slug: ${JSON.stringify(`${slug}#line=${lineStart}-${lineEnd}`)} })${canChunk && chunkId !== undefined ? ` or around_chunk_id: ${chunkId}` : ''}.`
      : 'Read any hit in full with get_page (using slug#line=N-M, lines, or cursor).'
    : 'Narrow the query or pass a smaller limit for fuller excerpts.';
  const dropNote = dropped > 0
    ? ` Dropped ${dropped} lower-ranked row${dropped === 1 ? '' : 's'} (${kept.length} of ${origCount} kept); pass offset: ${(typeof params?.offset === 'number' ? params.offset : 0) + kept.length} to read more.`
    : '';
  return {
    code: 'search_result_compacted',
    kind: 'info',
    why: `${opName} results were compacted to query-relevant excerpts to stay under the 50,000-char MCP inline limit.${dropNote} ${drill}`,
  };
}

/**
 * Keep remote MCP `search` and `query` responses cleanly under 50,000 UTF-16
 * chars by extracting query-relevant excerpts around matched terms rather than
 * dumping whole chat transcripts or head-truncating past late evidence.
 */
export function budgetMcpSearchResult(
  opName: string,
  result: unknown,
  params: Record<string, unknown> | undefined,
  opts: SearchInlineBudgetOptions,
): SearchInlineBudgetResult {
  if (opName !== 'search' && opName !== 'query') return { result, compacted: false };
  if (opts.remote === false || opts.thinClient === true) return { result, compacted: false };
  if (!Array.isArray(result) || result.length === 0) return { result, compacted: false };

  const rows = result as SearchRowLike[];
  const maxBody = opts.maxBodyChars ?? MCP_SEARCH_INLINE_BODY_CHARS;
  if (bodyCharsWithReserve(rows) <= maxBody) return { result, compacted: false };

  const query = typeof params?.query === 'string' ? params.query : '';
  const origCount = rows.length;
  let working = rows;
  let cap = Math.max(MIN_EXCERPT_CHARS, Math.floor((maxBody - origCount * 380) / Math.max(1, origCount)));
  cap = Math.min(cap, SINGLE_HIT_MAX_EXCERPT_CHARS);

  for (let pass = 0; pass < 6; pass++) {
    working = rows.map((r, i) => compactSearchRow(r, query, rowCharBudget(i, rows.length, cap)).row);
    if (bodyCharsWithReserve(working) <= maxBody) break;
    if (cap <= MIN_EXCERPT_CHARS) break;
    cap = Math.max(MIN_EXCERPT_CHARS, Math.floor(cap * 0.6));
  }

  // If still over budget (e.g. very high limit), drop lowest-ranked trailing rows while keeping rank 0.
  while (working.length > 1 && bodyCharsWithReserve(working) > maxBody) {
    working = working.slice(0, -1);
  }

  // Final guard on single remaining hit if still over budget.
  if (working.length === 1 && bodyCharsWithReserve(working) > maxBody) {
    const tightCap = Math.max(MIN_EXCERPT_CHARS, maxBody - 1_200);
    working = [compactSearchRow(working[0]!, query, tightCap).row];
  }

  return {
    result: working,
    compacted: true,
    notice: buildCompactionNotice(opName, working, origCount, params, opts),
  };
}
