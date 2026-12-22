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
import { countLfInString, getDeliveredLineMeta, MAX_LINE_ANCHOR_SPAN } from '../core/line-anchors.ts';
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

interface ExcerptMapping {
  srcStart: number;
  srcEnd: number;
  outStart: number;
}

function buildWindowedExcerpt(
  body: string,
  terms: string[],
  budget: number,
): { excerpt: string; primaryStart: number; primaryEnd: number; mappings: ExcerptMapping[] } {
  if (body.length <= budget) {
    return {
      excerpt: body,
      primaryStart: 0,
      primaryEnd: body.length,
      mappings: [{ srcStart: 0, srcEnd: body.length, outStart: 0 }],
    };
  }
  const maxAnchors = budget >= 2_400 ? 2 : 1;
  const anchors = findTopAnchors(body, terms, maxAnchors);

  if (anchors.length === 0) {
    const cut = safeExcerptCut(body, Math.max(40, budget - TRAIL_OMISSION.length));
    return {
      excerpt: cut < body.length ? body.slice(0, cut) + TRAIL_OMISSION : body,
      primaryStart: 0,
      primaryEnd: cut,
      mappings: [{ srcStart: 0, srcEnd: cut, outStart: 0 }],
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
  const rawMappings: ExcerptMapping[] = [];
  let cursor = prefix.length;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]!;
    rawMappings.push({ srcStart: r.start, srcEnd: r.end, outStart: cursor });
    cursor += r.end - r.start;
    if (i + 1 < ranges.length) cursor += OMISSION.length;
  }

  let joined = prefix + pieces.join(OMISSION) + suffix;
  let mappings = rawMappings;
  let primaryStart = primarySpan.start;
  let primaryEnd = primarySpan.end;
  if (joined.length > budget) {
    const safe = atomicRedactionSplit(joined, Math.max(40, budget - TRAIL_OMISSION.length), { keepLeading: true });
    const cutPos = safeSplitIndex(joined, safe);
    joined = joined.slice(0, cutPos) + TRAIL_OMISSION;
    mappings = [];
    for (const m of rawMappings) {
      if (m.outStart >= cutPos) break;
      const keepLen = Math.min(m.srcEnd - m.srcStart, cutPos - m.outStart);
      if (keepLen > 0) mappings.push({ srcStart: m.srcStart, srcEnd: m.srcStart + keepLen, outStart: m.outStart });
    }
    const survivedPrimary = mappings.find(m => primary.center >= m.srcStart && primary.center <= m.srcEnd) ?? mappings[0];
    if (survivedPrimary) {
      primaryStart = survivedPrimary.srcStart;
      primaryEnd = survivedPrimary.srcEnd;
    }
  }
  return { excerpt: joined, primaryStart, primaryEnd, mappings };
}

function remapOffsetRange(
  srcStart: number,
  srcEnd: number,
  bodyOffset: number,
  mappings: readonly ExcerptMapping[],
): { start: number; end: number } | null {
  if (srcEnd <= srcStart) return null;
  // Span lies strictly inside the preserved leading wrapper (fence open + date header).
  if (srcEnd <= bodyOffset) return { start: srcStart, end: srcEnd };
  const relStart = Math.max(0, srcStart - bodyOffset);
  const relEnd = Math.max(relStart, srcEnd - bodyOffset);
  let outStart: number | null = null;
  let outEnd: number | null = null;
  for (const m of mappings) {
    const ovStart = Math.max(relStart, m.srcStart);
    const ovEnd = Math.min(relEnd, m.srcEnd);
    if (ovEnd > ovStart) {
      const mappedStart = bodyOffset + m.outStart + (ovStart - m.srcStart);
      const mappedEnd = bodyOffset + m.outStart + (ovEnd - m.srcStart);
      if (outStart === null) outStart = mappedStart;
      outEnd = mappedEnd;
    }
  }
  if (outStart === null || outEnd === null || outEnd <= outStart) return null;
  return { start: outStart, end: outEnd };
}

export interface ExcerptResult {
  text: string;
  compacted: boolean;
  /** Verified 1-based line range when a verified baseLineStart was supplied. */
  lineStart?: number;
  lineEnd?: number;
  /** Unwrapped body text and primary selected slice offsets inside it. */
  rest?: string;
  primaryStart?: number;
  primaryEnd?: number;
  /** Remap a character span from the original chunk_text into the compacted chunk_text. */
  remapSpan?: (start: number, end: number) => { start: number; end: number } | null;
}

const EXTERNAL_DATA_ENVELOPE_RE = /^(?:([^\n]+)\n)?(<external-data\b[^>]*>\n)([\s\S]*?)(\n<\/external-data>)$/i;
const EXTERNAL_DATA_TAG_RE = /<\/?external-data\b/i;

export interface UnwrappedProtectedText {
  open: string;
  body: string;
  close: string;
  hadEnvelope: boolean;
}

/**
 * Unwrap outer untrusted-data containment delimiters in canonical order:
 *   1. Transcript quote fence (`splitTranscriptFence`)
 *   2. Optional `[observed ...]` evidence date header
 *   3. Optional `[fence trust: ...]` / guest warning line + `<external-data ...>...</external-data>` envelope
 *
 * Returns `null` (fail-closed) when `isQuoted` or `isEnveloped` is true or an
 * `<external-data` tag is present without a matching recognizable wrapper, so
 * callers never slice through and strip closing prompt-injection delimiters.
 */
export function unwrapProtectedText(
  text: string,
  opts: { isQuoted?: boolean; isEnveloped?: boolean } = {},
): UnwrappedProtectedText | null {
  let open = '';
  let close = '';
  let body = text;

  const fenced = splitTranscriptFence(body);
  if (fenced) {
    open += fenced.open;
    close = fenced.close + close;
    body = fenced.body;
  } else if (opts.isQuoted) {
    return null;
  }

  const { header, rest } = stripLeadingDateHeader(body);
  open += header;
  body = rest;

  let hadEnvelope = false;
  const envMatch = EXTERNAL_DATA_ENVELOPE_RE.exec(body);
  if (envMatch) {
    const [, prefixLine, envOpen, inner, envClose] = envMatch;
    if (EXTERNAL_DATA_TAG_RE.test(inner!)) return null;
    open += (prefixLine !== undefined ? prefixLine + '\n' : '') + envOpen!;
    close = envClose! + close;
    body = inner!;
    hadEnvelope = true;
  } else if (opts.isEnveloped || EXTERNAL_DATA_TAG_RE.test(body)) {
    return null;
  }

  return { open, body, close, hadEnvelope };
}

/**
 * Truncate text at a clean newline + redaction-token + surrogate-safe boundary
 * while preserving any outer transcript quote fence and `<external-data>`
 * envelope intact. Returns `failClosed: true` when a protected wrapper cannot
 * be parsed safely.
 */
export function truncatePreservingWrappers(
  text: string,
  maxTotalChars: number,
  opts: { isQuoted?: boolean; isEnveloped?: boolean; suffix?: string } = {},
): {
  text: string;
  keptLines: number;
  totalLines: number;
  truncated: boolean;
  failClosed: boolean;
} {
  const unwrapped = unwrapProtectedText(text, opts);
  if (!unwrapped) {
    const totalLines = text.length === 0 ? 0 : text.split('\n').length;
    return { text, keptLines: totalLines, totalLines, truncated: false, failClosed: true };
  }
  const { open, body, close } = unwrapped;
  const totalLines = body.length === 0 ? 0 : body.split('\n').length;
  if (text.length <= maxTotalChars) {
    return { text, keptLines: totalLines, totalLines, truncated: false, failClosed: false };
  }
  const suffix = opts.suffix ?? '';
  const innerBudget = Math.max(120, maxTotalChars - open.length - close.length - suffix.length);
  const redactionSafe = atomicRedactionSplit(body, innerBudget, { keepLeading: true });
  const safe = safeSplitIndex(body, redactionSafe);
  const lastNl = body.lastIndexOf('\n', safe);
  const cut = lastNl > Math.floor(safe * 0.5) ? lastNl : safe;
  const sliced = body.slice(0, cut);
  const keptLines = sliced.length === 0 ? 0 : sliced.split('\n').length;
  return {
    text: open + sliced + suffix + close,
    keptLines,
    totalLines,
    truncated: true,
    failClosed: false,
  };
}

/**
 * Extract a query-relevant compact excerpt from a search/query row's `chunk_text`,
 * keeping any transcript quote fence, `[observed ...]` date header, and
 * `<external-data>` trust envelope intact.
 */
export function extractQueryRelevantExcerpt(
  text: string,
  query: string,
  maxTotalChars: number,
  isQuoted: boolean,
  verifiedBaseLineStart?: number,
): ExcerptResult {
  if (text.length <= maxTotalChars) return { text, compacted: false };
  const unwrapped = unwrapProtectedText(text, { isQuoted });
  if (!unwrapped) return { text, compacted: false };

  const { open, body: rest, close, hadEnvelope } = unwrapped;
  const bodyOffset = open.length;
  const wrapperLen = bodyOffset + close.length;
  const innerBudget = Math.max(MIN_EXCERPT_CHARS, maxTotalChars - wrapperLen);
  if (rest.length <= innerBudget) return { text, compacted: false };

  const terms = extractQueryTerms(query);
  const { excerpt, primaryStart, primaryEnd, mappings } = buildWindowedExcerpt(rest, terms, innerBudget);
  const out = open + excerpt + close;
  // Do not derive source line numbers from enveloped inner bodies where wrapper lines shifted offsets.
  const canProjectLines = !hadEnvelope && typeof verifiedBaseLineStart === 'number' && verifiedBaseLineStart >= 1;
  const lineStart = canProjectLines ? verifiedBaseLineStart + countLfInString(rest, 0, primaryStart) : undefined;
  const lineEnd = lineStart !== undefined
    ? Math.min(lineStart + MAX_LINE_ANCHOR_SPAN - 1, lineStart + countLfInString(rest, primaryStart, primaryEnd))
    : undefined;
  return {
    text: out,
    compacted: true,
    lineStart,
    lineEnd,
    rest,
    primaryStart,
    primaryEnd,
    remapSpan: (s, e) => remapOffsetRange(s, e, bodyOffset, mappings),
  };
}

function rowCharBudget(index: number, count: number, cap: number): number {
  if (count <= 1) return Math.min(cap, SINGLE_HIT_MAX_EXCERPT_CHARS);
  if (index < 3) return Math.min(cap, MULTI_HIT_TOP_MAX_EXCERPT_CHARS);
  return Math.max(MIN_EXCERPT_CHARS, Math.floor(cap * 0.65));
}

interface MatchSpanLike {
  chunk_id: number;
  start: number;
  end: number;
}

function isMatchSpanArray(value: unknown): value is MatchSpanLike[] {
  return Array.isArray(value) && value.every(
    s => s && typeof s === 'object' && typeof (s as MatchSpanLike).chunk_id === 'number'
      && typeof (s as MatchSpanLike).start === 'number' && typeof (s as MatchSpanLike).end === 'number',
  );
}

function compactSearchRow(row: SearchRowLike, query: string, maxChars: number): { row: SearchRowLike; changed: boolean } {
  if (typeof row.chunk_text !== 'string' || row.chunk_text.length <= maxChars) {
    return { row, changed: false };
  }
  const prevDeliveredObj = row.delivered && typeof row.delivered === 'object' && !Array.isArray(row.delivered)
    ? row.delivered as Record<string, unknown>
    : undefined;
  const lineMeta = getDeliveredLineMeta(prevDeliveredObj);
  // Only supply a verified base line when evidence delivery certified an un-gapped, non-remapped block.
  const verifiedBaseLine = lineMeta && !lineMeta.remapped && typeof lineMeta.blockLineStart === 'number'
    ? lineMeta.blockLineStart
    : undefined;

  const res = extractQueryRelevantExcerpt(row.chunk_text, query, maxChars, Boolean(row.quoted), verifiedBaseLine);
  if (!res.compacted) return { row, changed: false };

  // Remap delivered.match_spans when present so full rows never publish offsets into the old text.
  const nextDelivered: Record<string, unknown> = { ...(prevDeliveredObj ?? {}), truncated: true };
  let remappedSpans: MatchSpanLike[] | undefined;
  let origSpans: MatchSpanLike[] | undefined;
  if (prevDeliveredObj && isMatchSpanArray(prevDeliveredObj.match_spans) && res.remapSpan) {
    origSpans = prevDeliveredObj.match_spans;
    remappedSpans = [];
    const survivingIds = new Set<number>();
    for (const sp of origSpans) {
      const mapped = res.remapSpan(sp.start, sp.end);
      if (mapped) {
        remappedSpans.push({ chunk_id: sp.chunk_id, start: mapped.start, end: mapped.end });
        survivingIds.add(sp.chunk_id);
      }
    }
    const prevUnmapped = Array.isArray(prevDeliveredObj.unmapped_chunk_ids)
      ? (prevDeliveredObj.unmapped_chunk_ids as number[])
      : [];
    const newlyUnmapped = origSpans.map(s => s.chunk_id).filter(id => !survivingIds.has(id));
    const unmapped = [...new Set([...prevUnmapped, ...newlyUnmapped])];
    nextDelivered.match_spans = remappedSpans;
    if (unmapped.length > 0) nextDelivered.unmapped_chunk_ids = unmapped;
  }

  // Reconcile line_start/line_end strictly: never double-count primary_only coordinates or count
  // newlines across gapped or remapped (neutralized/fenced) bodies.
  let nextLineStart: number | undefined;
  let nextLineEnd: number | undefined;
  const bodyHasGap = typeof res.rest === 'string' && res.rest.includes('\n[…]\n');
  if (verifiedBaseLine !== undefined && !bodyHasGap && res.lineStart !== undefined && res.lineEnd !== undefined) {
    nextLineStart = res.lineStart;
    nextLineEnd = res.lineEnd;
  } else if (
    !lineMeta?.remapped
    && typeof row.line_start === 'number'
    && typeof row.line_end === 'number'
    && origSpans
    && remappedSpans
  ) {
    const primaryId = lineMeta?.primaryChunkId ?? (typeof row.chunk_id === 'number' ? row.chunk_id : undefined);
    const origPrimary = primaryId !== undefined ? origSpans.find(s => s.chunk_id === primaryId) : undefined;
    const keptPrimary = primaryId !== undefined ? remappedSpans.find(s => s.chunk_id === primaryId) : undefined;
    if (origPrimary && keptPrimary && (keptPrimary.end - keptPrimary.start) === (origPrimary.end - origPrimary.start)) {
      nextLineStart = row.line_start;
      nextLineEnd = row.line_end;
    }
  }

  const { line_start: _oldStart, line_end: _oldEnd, ...baseRow } = row;
  return {
    changed: true,
    row: {
      ...baseRow,
      chunk_text: res.text,
      ...(nextLineStart !== undefined && nextLineEnd !== undefined
        ? { line_start: nextLineStart, line_end: nextLineEnd }
        : {}),
      delivered: nextDelivered,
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
      : slug && canChunk && chunkId !== undefined
        ? `Read surrounding context with get_page({ slug: ${JSON.stringify(slug)}, around_chunk_id: ${chunkId} }).`
        : 'Read any hit in full with get_page (using slug#line=N-M, lines, around_chunk_id, or cursor).'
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
