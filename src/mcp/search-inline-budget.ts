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
import { chunkFenceMarker } from '../core/eligibility/fence-overlay.ts';
import { countLfInString, getDeliveredLineMeta, MAX_LINE_ANCHOR_SPAN } from '../core/line-anchors.ts';
import { readRetrievalRowMatchSpans } from '../core/search/lean-rows.ts';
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
const MIN_INNER_EXCERPT_CHARS = 64;
const MAX_WRAPPER_FLOOR_CHARS = 600;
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
  enforcedMember?: true;
  /** Surface name; gates whether full-surface params like around_chunk_id are advertised. */
  surface?: 'verbs' | 'core' | 'starter' | 'full';
  /** Whether get_page is callable on this connection. */
  canGetPage?: boolean;
  /** True when room-access marks will be attached to rows (reserves per-row overhead). */
  roomDeclaration?: boolean;
  /** Override max body UTF-16 chars for tests; defaults to MCP_SEARCH_INLINE_BODY_CHARS. */
  maxBodyChars?: number;
  /** Internal retrieval response meta carrying non-enumerable per-row match_spans for lean rows. */
  retrievalMeta?: unknown;
  /** Invoked before building the compaction notice when trailing rows are dropped. */
  onRowsDropped?: (kept: SearchRowLike[]) => void;
}

export interface SearchInlineBudgetResult {
  result: unknown;
  compacted: boolean;
  notice?: Notice;
}

const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]{2,}/g;
const NON_ASCII_WORD_RE = /[\p{L}\p{N}_.-]+/gu;

/** Extract meaningful lowercase search tokens (ASCII, CJK, and Unicode words) for locating query-relevant spans. */
function extractQueryTerms(query: string): string[] {
  const lower = query.toLowerCase();
  const ascii = lower
    .split(/[^a-z0-9_.-]+/)
    .map(t => t.replace(/^[._-]+|[._-]+$/g, ''))
    .filter(t => t.length >= 2 && !STOPWORDS.has(t));
  const cjk = query.match(CJK_RUN_RE) ?? [];
  const otherUnicode: string[] = [];
  for (const m of lower.matchAll(NON_ASCII_WORD_RE)) {
    const tok = m[0].replace(/^[._-]+|[._-]+$/g, '');
    if (tok.length >= 2 && /[^\x00-\x7f]/.test(tok) && !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(tok)) {
      otherUnicode.push(tok);
    }
  }
  const unique = [...new Set([...ascii, ...cjk, ...otherUnicode])];
  if (unique.length > 0) return unique;
  return [...new Set(lower.split(/\s+/).filter(t => t.length >= 2))];
}

/** Light morphological stem fallbacks for inflected ASCII query terms when no literal occurrence exists. */
function asciiStemFallbacks(term: string): string[] {
  if (term.length < 4 || /[^a-z]/.test(term)) return [];
  const out: string[] = [];
  const push = (s: string) => {
    if (s.length >= 4 && s !== term && !out.includes(s)) out.push(s);
  };
  const pushUndoubled = (base: string) => {
    push(base);
    if (base.length >= 5 && base[base.length - 1] === base[base.length - 2]) {
      push(base.slice(0, -1));
    }
  };
  if (term.endsWith('ies') && term.length >= 5) {
    push(term.slice(0, -3) + 'y');
    push(term.slice(0, -3));
  } else if (term.endsWith('ied') && term.length >= 5) {
    push(term.slice(0, -3) + 'y');
    push(term.slice(0, -3));
  } else if (/(ings?)$/.test(term) && term.length >= 6) {
    pushUndoubled(term.replace(/ings?$/, ''));
  } else if (term.endsWith('ed') && term.length >= 5) {
    pushUndoubled(term.slice(0, -2));
  } else if (/(ers?)$/.test(term) && term.length >= 5) {
    pushUndoubled(term.replace(/ers?$/, ''));
  } else if (term.endsWith('es') && term.length >= 5) {
    push(term.slice(0, -2));
    push(term.slice(0, -1));
  } else if (term.endsWith('s') && !term.endsWith('ss')) {
    push(term.slice(0, -1));
  }
  return out;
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
  start: number;
  end: number;
  center: number;
  score: number;
  /** Tight span of the rarest/highest-weight hit in the window, used when end-start exceeds perSpan. */
  focusStart?: number;
  focusEnd?: number;
}

function findTopAnchors(
  body: string,
  terms: string[],
  maxAnchors: number,
  preferredSpans?: ReadonlyArray<{ start: number; end: number }>,
): ScoredAnchor[] {
  if (terms.length === 0 || body.length === 0) return [];
  const lower = body.toLowerCase();
  const hits: Array<{ pos: number; len: number; termIdx: number; weight: number }> = [];
  const termCounts = new Array<number>(terms.length).fill(0);
  const scanTerm = (needle: string, termIdx: number, weight: number): number => {
    let from = 0;
    let count = 0;
    while (from < lower.length && count < 256) {
      const idx = lower.indexOf(needle, from);
      if (idx < 0) break;
      hits.push({ pos: idx, len: needle.length, termIdx, weight });
      from = idx + needle.length;
      count++;
    }
    termCounts[termIdx] = count;
    return count;
  };
  for (let t = 0; t < terms.length; t++) {
    const term = terms[t]!;
    const weight = /\d/.test(term) || /[^\x00-\x7f]/.test(term) ? 2.5 : term.length >= 6 ? 1.6 : 1.0;
    const exactCount = scanTerm(term, t, weight);
    if (exactCount === 0) {
      for (const stem of asciiStemFallbacks(term)) {
        if (scanTerm(stem, t, weight * 0.8) > 0) break;
      }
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
    let lastEnd = -1;
    let focusStart = -1;
    let focusEnd = -1;
    let bestFocusWeight = -1;
    for (let j = left; j < hits.length && hits[j]!.pos < end; j++) {
      const h = hits[j]!;
      totalHits++;
      if (firstPos < 0) firstPos = h.pos;
      lastEnd = Math.max(lastEnd, h.pos + h.len);
      const focusWeight = h.weight + 1 / Math.max(1, termCounts[h.termIdx] ?? 1);
      if (focusWeight > bestFocusWeight) {
        bestFocusWeight = focusWeight;
        focusStart = h.pos;
        focusEnd = h.pos + h.len;
      }
      if (!seen.has(h.termIdx)) {
        seen.add(h.termIdx);
        distinctWeight += h.weight;
      }
    }
    if (totalHits > 0) {
      const inPreferred = preferredSpans?.some(sp => firstPos < sp.end && lastEnd > sp.start) ? 6 : 0;
      const score = seen.size * 10 + distinctWeight * 5 + Math.min(totalHits, 3) + inPreferred;
      windows.push({ start: firstPos, end: lastEnd, center: Math.floor((firstPos + lastEnd) / 2), score, focusStart, focusEnd });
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
  preferredSpans?: ReadonlyArray<{ start: number; end: number }>,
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
  const validPreferred = (preferredSpans ?? [])
    .map(sp => ({ start: Math.max(0, Math.min(body.length, sp.start)), end: Math.max(0, Math.min(body.length, sp.end)) }))
    .filter(sp => sp.end > sp.start);
  const lexAnchors = findTopAnchors(body, terms, maxAnchors + 2, validPreferred);
  let anchors: ScoredAnchor[];
  if (validPreferred.length > 0) {
    const picked: ScoredAnchor[] = [];
    const minGap = Math.max(WINDOW_SPAN_CHARS * 2, Math.floor(body.length / (maxAnchors + 2)));
    for (const sp of validPreferred) {
      if (picked.length >= maxAnchors) break;
      let candidate = lexAnchors.find(a => a.start < sp.end && a.end > sp.start);
      if (!candidate && terms.length > 0) {
        const inner = findTopAnchors(body.slice(sp.start, sp.end), terms, 1)[0];
        if (inner) {
          candidate = {
            start: sp.start + inner.start,
            end: sp.start + inner.end,
            center: sp.start + inner.center,
            score: inner.score,
            ...(inner.focusStart !== undefined ? { focusStart: sp.start + inner.focusStart } : {}),
            ...(inner.focusEnd !== undefined ? { focusEnd: sp.start + inner.focusEnd } : {}),
          };
        }
      }
      const chosen: ScoredAnchor = candidate ?? {
        start: sp.start,
        end: sp.end,
        center: Math.floor((sp.start + sp.end) / 2),
        score: Number.MAX_SAFE_INTEGER - picked.length,
      };
      if (picked.length === 0 || picked.every(p => Math.abs(p.center - chosen.center) >= minGap)) {
        picked.push(chosen);
      }
    }
    for (const a of lexAnchors) {
      if (picked.length >= maxAnchors) break;
      if (picked.every(p => Math.abs(p.center - a.center) >= minGap)) {
        picked.push(a);
      }
    }
    anchors = picked;
  } else {
    anchors = lexAnchors.slice(0, maxAnchors);
  }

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
  const usable = Math.max(40, budget - overhead);
  const perSpan = Math.floor(usable / ordered.length);

  const ranges: Array<{ start: number; end: number }> = [];
  for (const anchor of ordered) {
    const useFocus = anchor.focusStart !== undefined && anchor.focusEnd !== undefined && (anchor.end - anchor.start) > perSpan;
    const targetStart = useFocus ? anchor.focusStart! : anchor.start;
    const targetEnd = useFocus ? anchor.focusEnd! : anchor.end;
    const targetCenter = useFocus ? Math.floor((targetStart + targetEnd) / 2) : anchor.center;
    const lead = Math.floor(perSpan * 0.4);
    let start = Math.max(0, targetCenter - lead);
    let end = Math.min(body.length, start + perSpan);
    if (end - start < perSpan && start > 0) {
      start = Math.max(0, end - perSpan);
    }
    const maxSafeStart = Math.min(targetStart, targetCenter - Math.min(16, lead));
    const snapped = safeStartIndex(body, start);
    start = snapped <= maxSafeStart ? snapped : safeSplitIndex(body, Math.min(start, targetStart));
    const rawEnd = Math.min(body.length, start + perSpan);
    end = safeEndIndex(body, start, rawEnd);
    const minAnchorEnd = Math.min(rawEnd, targetEnd);
    if (end < minAnchorEnd) end = Math.min(body.length, safeSplitIndex(body, Math.max(minAnchorEnd, start + Math.max(40, perSpan))));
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
  failClosed?: boolean;
  failClosedReason?: 'protection_wrapper_unrecognized' | 'excerpt_budget_exceeded';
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

const LEGACY_ENVELOPE_PREFIX_LINE_RE = /^\[(?:fence|outside guest|guest|observed|quarantined)[^\n]{0,240}\]$/i;
const EXTERNAL_DATA_BODY_RE = /^(<external-data\b[^>]{1,240}>\n)([\s\S]*?)(\n<\/external-data>)$/i;
const EXTERNAL_DATA_OPEN_LINE_RE = /^<external-data\b[^>]{1,240}>\n/i;
const EXTERNAL_DATA_TAG_RE = /<\/?external-data\b/i;

function splitEnvelopePrefixLines(text: string): { prefixLines: string; rest: string } {
  let prefixLines = '';
  let rest = text;
  for (let i = 0; i < 2; i++) {
    const nl = rest.indexOf('\n');
    if (nl <= 0 || nl > 242) break;
    const line = rest.slice(0, nl);
    if (chunkFenceMarker(line) !== null || LEGACY_ENVELOPE_PREFIX_LINE_RE.test(line)) {
      prefixLines += rest.slice(0, nl + 1);
      rest = rest.slice(nl + 1);
    } else {
      break;
    }
  }
  return { prefixLines, rest };
}

export interface UnwrappedProtectedText {
  open: string;
  body: string;
  close: string;
  hadEnvelope: boolean;
  hadFence: boolean;
  fenceTicks?: number;
}

const CLOSING_FENCE_LINE_RE = /^ {0,3}(`{3,})[ \t]*\r?$/;

function hasInternalClosingFence(body: string, closeFence: string): boolean {
  const ticks = closeFence.trim();
  if (!/^`{3,}$/.test(ticks)) return false;
  const minTicks = ticks.length;
  for (const line of body.split('\n')) {
    const m = CLOSING_FENCE_LINE_RE.exec(line);
    if (m && m[1]!.length >= minTicks) return true;
  }
  return false;
}

/**
 * Widen a backtick quote fence inside an unwrapped `open`/`close` pair so its
 * tick length strictly exceeds any backtick run in `body`.
 */
export function widenQuoteFence(unwrapped: UnwrappedProtectedText, body: string): UnwrappedProtectedText {
  if (!unwrapped.hadFence || !unwrapped.fenceTicks) return { ...unwrapped, body };
  const runs = body.match(/`+/g);
  const longest = runs ? runs.reduce((m, s) => Math.max(m, s.length), 0) : 0;
  const needed = Math.max(unwrapped.fenceTicks, longest + 1);
  if (needed === unwrapped.fenceTicks) return { ...unwrapped, body };
  const oldTicks = '`'.repeat(unwrapped.fenceTicks);
  const newTicks = '`'.repeat(needed);
  const openIdx = unwrapped.open.lastIndexOf(oldTicks);
  const closeIdx = unwrapped.close.indexOf(oldTicks);
  if (openIdx < 0 || closeIdx < 0) return { ...unwrapped, body };
  return {
    ...unwrapped,
    body,
    fenceTicks: needed,
    open: unwrapped.open.slice(0, openIdx) + newTicks + unwrapped.open.slice(openIdx + oldTicks.length),
    close: unwrapped.close.slice(0, closeIdx) + newTicks + unwrapped.close.slice(closeIdx + oldTicks.length),
  };
}

/**
 * Unwrap outer untrusted-data containment delimiters in either nesting order:
 *   - `<external-data ...>` wrapping `[quoted ...]` (used by `projectGetPage` / `projectFetchText`)
 *   - `[quoted ...]` wrapping `<external-data ...>` (used by search/recall rows)
 *   - Optional `[observed ...]` evidence date header and up to 2 leading metadata/guest/fence lines
 *
 * Returns `null` (fail-closed) when `isQuoted` or `isEnveloped` is true without a
 * matching wrapper, when a quote fence contains an internal closing fence line, or
 * when an `<external-data` tag remains unmatched inside `body`.
 */
export function unwrapProtectedText(
  text: string,
  opts: { isQuoted?: boolean; isEnveloped?: boolean } = {},
): UnwrappedProtectedText | null {
  let open = '';
  let close = '';
  let body = text;
  let hadEnvelope = false;
  let hadFence = false;
  let fenceTicks: number | undefined;

  const tryEnvelope = (): 'matched' | 'corrupt' | 'none' => {
    const { prefixLines, rest: afterPrefix } = splitEnvelopePrefixLines(body);
    const envMatch = EXTERNAL_DATA_BODY_RE.exec(afterPrefix);
    if (!envMatch) {
      return EXTERNAL_DATA_OPEN_LINE_RE.test(afterPrefix) ? 'corrupt' : 'none';
    }
    const [, envOpen, inner, envClose] = envMatch;
    if (EXTERNAL_DATA_TAG_RE.test(inner!)) return 'corrupt';
    open += prefixLines + envOpen!;
    close = envClose! + close;
    body = inner!;
    hadEnvelope = true;
    return 'matched';
  };

  const tryFence = (): 'matched' | 'corrupt' | 'none' => {
    const fenced = splitTranscriptFence(body);
    if (!fenced) return 'none';
    if (hasInternalClosingFence(fenced.body, fenced.close)) return 'corrupt';
    open += fenced.open;
    close = fenced.close + close;
    body = fenced.body;
    hadFence = true;
    fenceTicks = fenced.close.trim().length;
    return 'matched';
  };

  // Order A: outer <external-data> wrapping optional inner [quoted ...] fence (projectGetPage / projectFetchText).
  const outerEnv = tryEnvelope();
  if (outerEnv === 'corrupt') return null;
  if (outerEnv === 'matched') {
    const f = tryFence();
    if (f === 'corrupt') return null;
  } else {
    // Order B: outer [quoted ...] fence wrapping optional [observed ...] header and <external-data>.
    const f = tryFence();
    if (f === 'corrupt') return null;
  }

  const { header, rest } = stripLeadingDateHeader(body);
  open += header;
  body = rest;

  if (!hadEnvelope) {
    if (tryEnvelope() === 'corrupt') return null;
  }

  if (opts.isQuoted && !hadFence) return null;
  if (opts.isEnveloped && !hadEnvelope) return null;
  if ((hadEnvelope || opts.isEnveloped) && EXTERNAL_DATA_TAG_RE.test(body)) return null;

  return { open, body, close, hadEnvelope, hadFence, fenceTicks };
}

/**
 * Truncate an already-unwrapped protected text at a clean newline + redaction-token +
 * surrogate-safe boundary while re-applying its outer `open`/`close` wrappers.
 */
export function truncateUnwrappedText(
  unwrapped: UnwrappedProtectedText,
  maxTotalChars: number,
  suffix = '',
): {
  text: string;
  keptLines: number;
  totalLines: number;
  keptBytes: number;
  midLineCut: boolean;
  truncated: boolean;
  failClosed: boolean;
} {
  const { open, body, close } = unwrapped;
  const full = open + body + close;
  const totalLines = body.length === 0 ? 0 : body.split('\n').length;
  if (full.length <= maxTotalChars) {
    return { text: full, keptLines: totalLines, totalLines, keptBytes: Buffer.byteLength(body, 'utf8'), midLineCut: false, truncated: false, failClosed: false };
  }
  const available = maxTotalChars - open.length - close.length - suffix.length;
  if (available < 120) {
    return { text: '', keptLines: 0, totalLines, keptBytes: 0, midLineCut: false, truncated: false, failClosed: true };
  }
  const redactionSafe = atomicRedactionSplit(body, available, { keepLeading: true });
  const safe = safeSplitIndex(body, redactionSafe);
  const lastNl = body.lastIndexOf('\n', safe);
  const cut = lastNl > Math.floor(safe * 0.5) ? lastNl : safe;
  const sliced = body.slice(0, cut);
  const keptLines = sliced.length === 0 ? 0 : sliced.split('\n').length;
  const midLineCut = cut < body.length && body[cut] !== '\n' && (cut === 0 || body[cut - 1] !== '\n');
  return {
    text: open + sliced + suffix + close,
    keptLines,
    totalLines,
    keptBytes: Buffer.byteLength(sliced, 'utf8'),
    midLineCut,
    truncated: true,
    failClosed: false,
  };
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
  keptBytes: number;
  midLineCut: boolean;
  truncated: boolean;
  failClosed: boolean;
} {
  const unwrapped = unwrapProtectedText(text, opts);
  if (!unwrapped) {
    const totalLines = text.length === 0 ? 0 : text.split('\n').length;
    return { text, keptLines: totalLines, totalLines, keptBytes: 0, midLineCut: false, truncated: false, failClosed: true };
  }
  return truncateUnwrappedText(unwrapped, maxTotalChars, opts.suffix ?? '');
}

/**
 * Extract a query-relevant compact excerpt from a search/query row's `chunk_text`,
 * keeping any transcript quote fence, `[observed ...]` date header, and
 * `<external-data>` trust envelope intact. Fails closed (empty text with
 * `compacted: true`, `failClosed: true`) when an oversized row carries an
 * unrecognized wrapper so it never evicts sibling hits or overflows 50,000 chars.
 */
export function extractQueryRelevantExcerpt(
  text: string,
  query: string,
  maxTotalChars: number,
  isQuoted: boolean,
  verifiedBaseLineStart?: number,
  preferredRawSpans?: ReadonlyArray<{ start: number; end: number }>,
): ExcerptResult {
  if (text.length <= maxTotalChars) return { text, compacted: false };
  const unwrapped = unwrapProtectedText(text, { isQuoted });
  if (!unwrapped) return { text: '', compacted: true, failClosed: true, failClosedReason: 'protection_wrapper_unrecognized' };

  const { open, body: rest, close, hadEnvelope } = unwrapped;
  const bodyOffset = open.length;
  const wrapperLen = bodyOffset + close.length;
  const available = maxTotalChars - wrapperLen;
  if (available < MIN_INNER_EXCERPT_CHARS) return { text: '', compacted: true, failClosed: true, failClosedReason: 'excerpt_budget_exceeded' };
  const innerBudget = available;
  if (rest.length <= innerBudget) return { text, compacted: false };

  const terms = extractQueryTerms(query);
  const bodyRelativeSpans = preferredRawSpans
    ?.map(sp => ({ start: Math.max(0, sp.start - bodyOffset), end: Math.min(rest.length, sp.end - bodyOffset) }))
    .filter(sp => sp.end > sp.start);
  const { excerpt, primaryStart, primaryEnd, mappings } = buildWindowedExcerpt(rest, terms, innerBudget, bodyRelativeSpans);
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

function compactSearchRow(
  row: SearchRowLike,
  query: string,
  maxChars: number,
  sidebandSpans?: ReadonlyArray<MatchSpanLike>,
  allowWrapperFloor = true,
): { row: SearchRowLike; changed: boolean } {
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

  const rawSpansCandidate = prevDeliveredObj && isMatchSpanArray(prevDeliveredObj.match_spans)
    ? prevDeliveredObj.match_spans
    : isMatchSpanArray(sidebandSpans)
      ? sidebandSpans
      : undefined;
  const primaryChunkId = lineMeta?.primaryChunkId ?? (typeof row.chunk_id === 'number' ? row.chunk_id : undefined);
  const orderedSpans = rawSpansCandidate
    ? [...rawSpansCandidate].sort((a, b) => (a.chunk_id === primaryChunkId ? -1 : b.chunk_id === primaryChunkId ? 1 : 0))
    : undefined;
  let res = extractQueryRelevantExcerpt(row.chunk_text, query, maxChars, Boolean(row.quoted), verifiedBaseLine, orderedSpans);
  if (res.failClosed && res.failClosedReason === 'excerpt_budget_exceeded' && allowWrapperFloor) {
    const unwrapped = unwrapProtectedText(row.chunk_text, { isQuoted: Boolean(row.quoted) });
    if (unwrapped) {
      const wrapperLen = unwrapped.open.length + unwrapped.close.length;
      if (wrapperLen <= MAX_WRAPPER_FLOOR_CHARS) {
        res = extractQueryRelevantExcerpt(
          row.chunk_text,
          query,
          wrapperLen + MIN_INNER_EXCERPT_CHARS,
          Boolean(row.quoted),
          verifiedBaseLine,
          orderedSpans,
        );
      }
    }
  }
  if (!res.compacted) return { row, changed: false };

  if (res.failClosed) {
    const { line_start: _oldStart, line_end: _oldEnd, ...baseRow } = row;
    const { match_spans: _droppedSpans, ...restDelivered } = prevDeliveredObj ?? {};
    return {
      changed: true,
      row: {
        ...baseRow,
        chunk_text: '',
        evidence_omitted: true,
        delivered: {
          ...restDelivered,
          truncated: true,
          excerpt_omitted: true,
          excerpt_omitted_reason: res.failClosedReason ?? 'protection_wrapper_unrecognized',
        },
      },
    };
  }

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

function bodyCharsWithReserve(rows: SearchRowLike[], roomDeclaration?: boolean): number {
  return JSON.stringify(rows).length + (roomDeclaration ? rows.length * ROOM_ACCESS_ROW_OVERHEAD_BYTES : 0);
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
  const shownFrom = typeof (opts.retrievalMeta as { shown_from?: unknown } | undefined)?.shown_from === 'number'
    ? (opts.retrievalMeta as { shown_from: number }).shown_from
    : undefined;
  const hasCursor = typeof params?.cursor === 'string' && params.cursor.length > 0;
  const baseOffset = hasCursor
    ? (shownFrom !== undefined && shownFrom >= 1 ? shownFrom - 1 : 0)
    : (typeof params?.offset === 'number' && Number.isFinite(params.offset)
        ? Math.max(0, Math.floor(params.offset))
        : (shownFrom !== undefined && shownFrom >= 1 ? shownFrom - 1 : 0));
  const nextOffset = baseOffset + kept.length;
  const hasNextCursor = typeof (opts.retrievalMeta as { next?: { cursor?: unknown } } | undefined)?.next?.cursor === 'string';
  const continueHint = hasNextCursor
    ? `continue with the returned next.cursor (or pass offset: ${nextOffset} without cursor, or a smaller limit)`
    : `pass offset: ${nextOffset}${hasCursor ? ' without cursor' : ''} or a smaller limit`;
  const dropNote = dropped > 0
    ? ` Dropped ${dropped} lower-ranked row${dropped === 1 ? '' : 's'} (${kept.length} of ${origCount} kept); ${continueHint} to read more.`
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
  if (opts.remote === false || opts.thinClient === true || opts.enforcedMember === true) return { result, compacted: false };
  if (!Array.isArray(result) || result.length === 0) return { result, compacted: false };

  const rows = result as SearchRowLike[];
  const roomReserve = opts.roomDeclaration === true;
  const maxBody = opts.maxBodyChars ?? MCP_SEARCH_INLINE_BODY_CHARS;
  if (bodyCharsWithReserve(rows, roomReserve) <= maxBody) return { result, compacted: false };

  const query = typeof params?.query === 'string' ? params.query : '';
  const origCount = rows.length;
  const rowMatchSpans = readRetrievalRowMatchSpans(opts.retrievalMeta);
  let fixedOverhead = 32;
  const textLens: number[] = [];
  for (const r of rows) {
    const textLen = typeof r.chunk_text === 'string' ? r.chunk_text.length : 0;
    const shell = typeof r.chunk_text === 'string' ? { ...r, chunk_text: '' } : r;
    fixedOverhead += JSON.stringify(shell).length + (roomReserve ? ROOM_ACCESS_ROW_OVERHEAD_BYTES : 0) + 4;
    textLens.push(textLen);
  }
  let remainingText = Math.max(0, Math.floor((maxBody - fixedOverhead) * 0.92));
  const sortedLens = [...textLens].sort((a, b) => a - b);
  let remainingOversized = sortedLens.length;
  for (const len of sortedLens) {
    if (remainingOversized <= 0) break;
    const fair = Math.floor(remainingText / remainingOversized);
    if (len <= fair) {
      remainingText -= len;
      remainingOversized--;
    } else {
      break;
    }
  }
  const oversizedCount = Math.max(1, remainingOversized);
  const fairCap = Math.floor(remainingText / oversizedCount);
  let working = rows;
  let cap = Math.min(SINGLE_HIT_MAX_EXCERPT_CHARS, Math.max(MIN_EXCERPT_CHARS, fairCap));

  for (let pass = 0; pass < 6; pass++) {
    const passOversized = Math.max(1, textLens.filter(l => l > cap).length);
    let oversizedRank = 0;
    working = rows.map((r, i) => {
      const len = textLens[i] ?? 0;
      const limit = len > cap ? rowCharBudget(oversizedRank++, passOversized, cap) : cap;
      return compactSearchRow(r, query, limit, rowMatchSpans?.[i]).row;
    });
    if (bodyCharsWithReserve(working, roomReserve) <= maxBody) break;
    if (cap <= MIN_EXCERPT_CHARS) break;
    cap = Math.max(MIN_EXCERPT_CHARS, Math.floor(cap * 0.6));
  }

  // If still over budget (e.g. very high limit), drop lowest-ranked trailing rows while keeping rank 0.
  while (working.length > 1 && bodyCharsWithReserve(working, roomReserve) > maxBody) {
    working = working.slice(0, -1);
  }

  // Final guard on single remaining hit if still over budget.
  if (working.length === 1 && bodyCharsWithReserve(working, roomReserve) > maxBody) {
    const tightCap = Math.max(MIN_EXCERPT_CHARS, maxBody - 1_200);
    working = [compactSearchRow(working[0]!, query, tightCap, rowMatchSpans?.[0], false).row];
  }

  if (working.length < origCount) {
    opts.onRowsDropped?.(working);
  }

  return {
    result: working,
    compacted: true,
    notice: buildCompactionNotice(opName, working, origCount, params, opts),
  };
}
