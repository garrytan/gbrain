/**
 * GST-5567: inline payload budget for remote MCP `recall` responses.
 *
 * When a remote MCP caller (such as Claude Code in starter mode) invokes
 * `recall` without explicit sizing (`limit`, `budget_tokens`, `max_chars`, or
 * `return_unit`), `recall`'s default 50-row limit per arm can serialize to
 * 130–163 KB, overflowing Claude Code's inline tool-result limit and spilling
 * to disk.
 *
 * Responses already within `DEFAULT_RECALL_INLINE_BYTES` (23,000 UTF-8 bytes)
 * return the original object reference untouched (zero extra fields, byte-
 * identical for small reads and frozen goldens). Trusted local CLI calls
 * (`remote: false`), thin CLI calls (`thinClient: true`), hosts opting into
 * `mcp.result_rows: full` (`resultRows: 'full'`), and calls carrying an
 * explicit sizing parameter bypass inline compaction.
 */

import { atomicRedactionSplit } from '../core/search/output-redaction.ts';
import { safeSplitIndex } from '../core/text-safe.ts';

/** Target UTF-8 JSON ceiling for content[0].text (23 KB leaves headroom for notice blocks so total visible text stays <= 25 KB, well below Claude Code's inline spill threshold). */
export const DEFAULT_RECALL_INLINE_BYTES = 23_000;
/** Top-ranked results keep richer excerpts so agents often answer inline without a follow-up get_page call. */
export const TOP_RESULT_EXCERPT_COUNT = 5;
export const TOP_RESULT_EXCERPT_CHARS = 1_200;
export const TAIL_RESULT_EXCERPT_CHARS = 500;
/** Single-fact body cap applied only when the overall response already exceeds the inline byte budget. */
export const MAX_INLINE_FACT_CHARS = 1_500;
/** Floor for progressive rank-0 shrinking when a single hit alone exceeds its arm share. */
const MIN_FALLBACK_EXCERPT_CHARS = 120;
/** When both facts[] and results[] are non-empty, reserve 35% for facts (with bidirectional spillover). */
const FACTS_DUAL_ARM_SHARE = 0.35;

export interface RecallInlineBudgetOptions {
  remote?: boolean;
  thinClient?: boolean;
  resultRows?: 'lean' | 'full';
  /** Whether get_page is callable on this MCP connection (false on the frozen verbs surface). */
  canGetPage?: boolean;
  /** Override byte budget for unit tests; defaults to DEFAULT_RECALL_INLINE_BYTES. */
  maxBytes?: number;
}

interface RecallFactLike {
  id?: unknown;
  fact: string;
  [key: string]: unknown;
}

interface RecallDeliveredLike {
  chunk_ids?: unknown;
  line_start?: unknown;
  line_end?: unknown;
  match_spans?: unknown;
  truncated?: unknown;
  [key: string]: unknown;
}

interface RecallResultLike {
  slug: string;
  chunk?: unknown;
  line_start?: unknown;
  line_end?: unknown;
  delivered?: unknown;
  [key: string]: unknown;
}

interface RecallBodyLike {
  facts: RecallFactLike[];
  total: number;
  results?: RecallResultLike[];
  facts_groups?: Array<{ source_id: string; entity_slug: string | null; fact_ids: string[] }>;
  entity_unspecified?: { candidates: Array<{ source_id: string; entity_slug: string }>; [key: string]: unknown };
  [key: string]: unknown;
}

function utf8JsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function isRecallBody(value: unknown): value is RecallBodyLike {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return Array.isArray(rec.facts) && typeof rec.total === 'number';
}

function isExplicitParam(v: unknown): boolean {
  return v !== undefined && v !== null && v !== '';
}

function hasExplicitSizingParam(params: Record<string, unknown> | undefined): boolean {
  if (!params) return false;
  return isExplicitParam(params.limit)
    || isExplicitParam(params.budget_tokens)
    || isExplicitParam(params.max_chars)
    || isExplicitParam(params.return_unit);
}

/**
 * Parse a fenceTranscriptText / relabelGuestQuote wrapper (with optional
 * `[observed ...]` date header) in linear time without regex backtracking.
 * Keeping the opening and closing fence intact ensures untrusted text can never
 * break out of its quote fence after excerpt compaction.
 */
function splitTranscriptFence(text: string): { open: string; body: string; close: string } | null {
  let pos = 0;
  if (text.startsWith('[observed ')) {
    const nl = text.indexOf('\n');
    if (nl < 0) return null;
    pos = nl + 1;
  }
  if (!text.startsWith('[quoted ', pos)) return null;
  const markerEnd = text.indexOf('\n', pos);
  if (markerEnd < 0) return null;
  const fenceStart = markerEnd + 1;
  let backticks = fenceStart;
  while (backticks < text.length && text.charCodeAt(backticks) === 96) backticks++;
  const fenceLen = backticks - fenceStart;
  if (fenceLen < 3 || !text.startsWith('text\n', backticks)) return null;
  const bodyStart = backticks + 5;
  const close = '\n' + '`'.repeat(fenceLen);
  if (!text.endsWith(close) || text.length - close.length < bodyStart) return null;
  return {
    open: text.slice(0, bodyStart),
    body: text.slice(bodyStart, text.length - close.length),
    close,
  };
}

/**
 * Choose a safe cut index <= maxChars that never splits a `<REDACTED:...>`
 * marker or a UTF-16 surrogate pair, snapping to a nearby newline/space when
 * doing so preserves at least 75% of the excerpt budget.
 */
function safeExcerptCut(text: string, maxChars: number): number {
  if (maxChars <= 0) return 0;
  if (text.length <= maxChars) return text.length;
  const redactionSafe = atomicRedactionSplit(text, maxChars, { keepLeading: true });
  let cut = safeSplitIndex(text, Math.min(redactionSafe, text.length));
  if (cut === maxChars) {
    const floor = Math.floor(maxChars * 0.75);
    const nl = text.lastIndexOf('\n', cut);
    const ws = nl >= floor ? nl : text.lastIndexOf(' ', cut);
    if (ws >= floor && atomicRedactionSplit(text, ws, { keepLeading: true }) === ws) {
      cut = safeSplitIndex(text, ws);
    }
  }
  return cut;
}

function positiveInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
}

function resultDrillDownMarker(row: RecallResultLike, droppedChars: number, canGetPage: boolean): string {
  if (!canGetPage) {
    return `… [truncated ${droppedChars} chars — pass explicit limit or budget_tokens to recall for full text]`;
  }
  const slug = typeof row.slug === 'string' && row.slug.length > 0 ? row.slug : '<slug>';
  const delivered = row.delivered && typeof row.delivered === 'object' && !Array.isArray(row.delivered)
    ? row.delivered as RecallDeliveredLike
    : null;
  const lineStart = positiveInt(row.line_start) ?? positiveInt(delivered?.line_start);
  const lineEnd = positiveInt(row.line_end) ?? positiveInt(delivered?.line_end);
  if (lineStart !== null) {
    const range = lineEnd !== null && lineEnd >= lineStart ? `#line=${lineStart}-${lineEnd}` : `#line=${lineStart}`;
    return `… [truncated ${droppedChars} chars — get_page("${slug}") ${range}]`;
  }
  const chunkId = Array.isArray(delivered?.chunk_ids) ? positiveInt(delivered.chunk_ids[0]) : null;
  if (chunkId !== null) {
    return `… [truncated ${droppedChars} chars — get_page("${slug}", around_chunk_id=${chunkId})]`;
  }
  return `… [truncated ${droppedChars} chars — get_page("${slug}") for full text]`;
}

function factTruncationMarker(droppedChars: number): string {
  return `… [truncated ${droppedChars} chars — pass explicit limit or budget_tokens to recall for full fact]`;
}

function compactText(
  text: string,
  maxChars: number,
  buildMarker: (droppedChars: number) => string,
): { text: string; compacted: boolean; keptEnd: number } {
  const fenced = splitTranscriptFence(text);
  if (fenced) {
    if (fenced.body.length <= maxChars) return { text, compacted: false, keptEnd: text.length };
    const cut = safeExcerptCut(fenced.body, maxChars);
    if (cut >= fenced.body.length) return { text, compacted: false, keptEnd: text.length };
    const dropped = fenced.body.length - cut;
    return {
      text: `${fenced.open}${fenced.body.slice(0, cut)}${fenced.close}\n${buildMarker(dropped)}`,
      compacted: true,
      keptEnd: fenced.open.length + cut,
    };
  }
  if (text.length <= maxChars) return { text, compacted: false, keptEnd: text.length };
  const cut = safeExcerptCut(text, maxChars);
  if (cut >= text.length) return { text, compacted: false, keptEnd: text.length };
  const dropped = text.length - cut;
  return {
    text: `${text.slice(0, cut)}${buildMarker(dropped)}`,
    compacted: true,
    keptEnd: cut,
  };
}

function compactDeliveredMeta(delivered: unknown, keptEnd: number): Record<string, unknown> | undefined {
  if (!delivered || typeof delivered !== 'object' || Array.isArray(delivered)) return undefined;
  const copy: Record<string, unknown> = { ...(delivered as Record<string, unknown>), truncated: true };
  if (Array.isArray(copy.match_spans)) {
    const clipped = (copy.match_spans as Array<{ start?: unknown; end?: unknown; chunk_id?: unknown }>)
      .filter(s => s && typeof s.start === 'number' && typeof s.end === 'number' && s.start < keptEnd)
      .map(s => ({ ...s, end: Math.min(s.end as number, keptEnd) }))
      .filter(s => (s.end as number) > (s.start as number));
    if (clipped.length > 0) copy.match_spans = clipped;
    else delete copy.match_spans;
  }
  return copy;
}

interface CompactedItem<T> {
  item: T;
  compacted: boolean;
  bytes: number;
}

function compactResultRow(row: RecallResultLike, maxChars: number, canGetPage: boolean): CompactedItem<RecallResultLike> {
  if (typeof row.chunk !== 'string') return { item: row, compacted: false, bytes: utf8JsonBytes(row) + 1 };
  const next = compactText(row.chunk, maxChars, dropped => resultDrillDownMarker(row, dropped, canGetPage));
  if (!next.compacted) return { item: row, compacted: false, bytes: utf8JsonBytes(row) + 1 };
  const delivered = compactDeliveredMeta(row.delivered, next.keptEnd);
  const item: RecallResultLike = {
    ...row,
    chunk: next.text,
    ...(delivered ? { delivered } : {}),
  };
  return { item, compacted: true, bytes: utf8JsonBytes(item) + 1 };
}

function compactFactRow(row: RecallFactLike, maxChars: number): CompactedItem<RecallFactLike> {
  if (typeof row.fact !== 'string') return { item: row, compacted: false, bytes: utf8JsonBytes(row) + 1 };
  const next = compactText(row.fact, maxChars, factTruncationMarker);
  if (!next.compacted) return { item: row, compacted: false, bytes: utf8JsonBytes(row) + 1 };
  const item: RecallFactLike = { ...row, fact: next.text };
  return { item, compacted: true, bytes: utf8JsonBytes(item) + 1 };
}

function inlineContinuation(canGetPage: boolean, resultsAffected: boolean): string {
  if (!resultsAffected) {
    return 'Trimmed to stay inline. Pass an explicit limit or budget_tokens to recall for more facts or full text.';
  }
  return canGetPage
    ? 'Trimmed to stay inline. Read any hit in full with get_page(slug) (with #line= or around_chunk_id), or pass an explicit limit or budget_tokens to recall.'
    : 'Trimmed to stay inline. Pass an explicit limit or budget_tokens to recall for more results or full excerpts.';
}

function pruneFactGroups(
  raw: RecallBodyLike,
  keptFacts: RecallFactLike[],
): { facts_groups?: RecallBodyLike['facts_groups']; entity_unspecified?: RecallBodyLike['entity_unspecified'] } {
  if (keptFacts.length === raw.facts.length || !raw.facts_groups) {
    return {
      ...(raw.facts_groups ? { facts_groups: raw.facts_groups } : {}),
      ...(raw.entity_unspecified ? { entity_unspecified: raw.entity_unspecified } : {}),
    };
  }
  const ids = new Set(keptFacts.map(f => String(f.id)));
  const facts_groups = raw.facts_groups
    .map(g => ({ ...g, fact_ids: g.fact_ids.filter(id => ids.has(id)) }))
    .filter(g => g.fact_ids.length > 0);
  const named = new Set(
    facts_groups
      .filter(g => g.entity_slug !== null)
      .map(g => `${g.source_id}\u0000${g.entity_slug}`),
  );
  const candidates = raw.entity_unspecified?.candidates.filter(c => named.has(`${c.source_id}\u0000${c.entity_slug}`)) ?? [];
  return {
    facts_groups,
    ...(raw.entity_unspecified && candidates.length >= 2
      ? { entity_unspecified: { ...raw.entity_unspecified, candidates } }
      : {}),
  };
}

function packArm<T>(
  candidates: CompactedItem<T>[],
  budgetBytes: number,
  startIdx = 0,
): { kept: CompactedItem<T>[]; used: number; nextIdx: number } {
  const kept: CompactedItem<T>[] = [];
  let used = 0;
  let i = startIdx;
  while (i < candidates.length) {
    const c = candidates[i]!;
    if (used + c.bytes > budgetBytes) break;
    kept.push(c);
    used += c.bytes;
    i++;
  }
  return { kept, used, nextIdx: i };
}

function fitTopItem<T>(
  rawItem: T,
  initialCap: number,
  budgetBytes: number,
  compact: (item: T, cap: number) => CompactedItem<T>,
): CompactedItem<T> {
  let cap = initialCap;
  let current = compact(rawItem, cap);
  while (current.bytes > budgetBytes && cap > MIN_FALLBACK_EXCERPT_CHARS) {
    cap = Math.max(MIN_FALLBACK_EXCERPT_CHARS, Math.floor(cap / 2));
    current = compact(rawItem, cap);
  }
  return current;
}

function assembleCompactedBody(
  raw: RecallBodyLike,
  keptFacts: CompactedItem<RecallFactLike>[],
  keptResults: CompactedItem<RecallResultLike>[] | undefined,
  maxBytes: number,
  canGetPage: boolean,
): Record<string, unknown> {
  const facts = keptFacts.map(f => f.item);
  const hasResults = keptResults !== undefined;
  const origResultsLen = raw.results?.length ?? 0;
  const results = keptResults?.map(r => r.item);
  const resultsCompacted = keptResults?.filter(r => r.compacted).length ?? 0;
  const resultsDropped = hasResults ? origResultsLen - results!.length : 0;
  const excerptsCompacted = keptFacts.filter(f => f.compacted).length + resultsCompacted;
  const resultsAffected = hasResults && (resultsDropped > 0 || resultsCompacted > 0);
  const { facts_groups: _origGroups, entity_unspecified: _origUnspec, ...rest } = raw;
  const groups = pruneFactGroups(raw, facts);
  return {
    ...rest,
    facts,
    total: facts.length,
    ...groups,
    ...(hasResults ? { results } : {}),
    truncated: true,
    total_available: {
      facts: raw.facts.length,
      ...(hasResults ? { results: origResultsLen } : {}),
    },
    inline_budget: {
      max_bytes: maxBytes,
      facts_kept: facts.length,
      facts_dropped: raw.facts.length - facts.length,
      ...(hasResults ? { results_kept: results!.length, results_dropped: resultsDropped } : {}),
      excerpts_compacted: excerptsCompacted,
      continuation: inlineContinuation(canGetPage, resultsAffected),
    },
  };
}

/**
 * Compact and pack an oversized remote MCP `recall` response into an inline-safe
 * UTF-8 JSON byte budget while preserving top-ranked recall quality, frozen
 * schemas, and explicit caller controls.
 */
export function budgetMcpRecallResult(
  result: unknown,
  params: Record<string, unknown> | undefined,
  opts: RecallInlineBudgetOptions,
): unknown {
  if (opts.remote === false || opts.thinClient === true || opts.resultRows === 'full') return result;
  if (hasExplicitSizingParam(params) || !isRecallBody(result)) return result;

  const maxBytes = opts.maxBytes ?? DEFAULT_RECALL_INLINE_BYTES;
  if (utf8JsonBytes(result) <= maxBytes) return result;

  const canGetPage = opts.canGetPage !== false;
  const hasResults = Array.isArray(result.results);
  const origFacts = result.facts;
  const origResults = hasResults ? result.results! : [];

  const candidateFacts = origFacts.map(f => compactFactRow(f, MAX_INLINE_FACT_CHARS));
  const candidateResults = origResults.map((r, i) =>
    compactResultRow(r, i < TOP_RESULT_EXCERPT_COUNT ? TOP_RESULT_EXCERPT_CHARS : TAIL_RESULT_EXCERPT_CHARS, canGetPage));

  // Measure the fixed envelope overhead (non-array fields + worst-case continuation metadata).
  const skeleton = assembleCompactedBody(result, [], hasResults ? [] : undefined, maxBytes, canGetPage);
  const groupsOverhead = result.facts_groups ? utf8JsonBytes({ facts_groups: result.facts_groups, ...(result.entity_unspecified ? { entity_unspecified: result.entity_unspecified } : {}) }) : 0;
  // Add small margin (32B) for integer digit growth in kept/dropped counts.
  const avail = Math.max(0, maxBytes - utf8JsonBytes(skeleton) - groupsOverhead - 32);

  let keptFacts: CompactedItem<RecallFactLike>[] = [];
  let keptResults: CompactedItem<RecallResultLike>[] = [];

  if (candidateFacts.length > 0 && candidateResults.length > 0) {
    const factsTarget = Math.floor(avail * FACTS_DUAL_ARM_SHARE);
    const resultsTarget = Math.max(0, avail - factsTarget);

    const f1 = packArm(candidateFacts, factsTarget, 0);
    keptFacts = f1.kept;
    let fNext = f1.nextIdx;
    let fUsed = f1.used;
    if (keptFacts.length === 0) {
      const topFact = fitTopItem(origFacts[0]!, MAX_INLINE_FACT_CHARS, factsTarget, compactFactRow);
      keptFacts = [topFact];
      fNext = 1;
      fUsed = topFact.bytes;
    }

    const r1 = packArm(candidateResults, resultsTarget, 0);
    keptResults = r1.kept;
    let rNext = r1.nextIdx;
    let rUsed = r1.used;
    if (keptResults.length === 0) {
      const topResult = fitTopItem(origResults[0]!, TOP_RESULT_EXCERPT_CHARS, resultsTarget, (r, cap) => compactResultRow(r, cap, canGetPage));
      keptResults = [topResult];
      rNext = 1;
      rUsed = topResult.bytes;
    }

    // Bidirectional spillover of any unused arm share.
    let spill = Math.max(0, avail - fUsed - rUsed);
    if (spill > 0 && rNext < candidateResults.length) {
      const r2 = packArm(candidateResults, spill, rNext);
      keptResults.push(...r2.kept);
      spill = Math.max(0, spill - r2.used);
    }
    if (spill > 0 && fNext < candidateFacts.length) {
      const f2 = packArm(candidateFacts, spill, fNext);
      keptFacts.push(...f2.kept);
    }
  } else if (candidateResults.length > 0) {
    const r1 = packArm(candidateResults, avail, 0);
    keptResults = r1.kept;
    if (keptResults.length === 0) {
      keptResults = [fitTopItem(origResults[0]!, TOP_RESULT_EXCERPT_CHARS, avail, (r, cap) => compactResultRow(r, cap, canGetPage))];
    }
  } else if (candidateFacts.length > 0) {
    const f1 = packArm(candidateFacts, avail, 0);
    keptFacts = f1.kept;
    if (keptFacts.length === 0) {
      keptFacts = [fitTopItem(origFacts[0]!, MAX_INLINE_FACT_CHARS, avail, compactFactRow)];
    }
  }

  // Exact UTF-8 JSON verification pass: trim tail items if exact serialization still crosses maxBytes.
  let out = assembleCompactedBody(result, keptFacts, hasResults ? keptResults : undefined, maxBytes, canGetPage);
  while (utf8JsonBytes(out) > maxBytes) {
    if (keptResults.length > 1 && (keptFacts.length <= 1 || keptResults.length >= keptFacts.length)) {
      keptResults.pop();
    } else if (keptFacts.length > 1) {
      keptFacts.pop();
    } else if (keptResults.length > 1) {
      keptResults.pop();
    } else {
      break;
    }
    out = assembleCompactedBody(result, keptFacts, hasResults ? keptResults : undefined, maxBytes, canGetPage);
  }
  return out;
}
