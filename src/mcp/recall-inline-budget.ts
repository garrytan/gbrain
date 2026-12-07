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
import { countEvidenceTokens } from '../core/search/evidence-delivery.ts';
import { safeSplitIndex } from '../core/text-safe.ts';

/** Target UTF-8 JSON ceiling for content[0].text (23 KB leaves headroom for notice blocks so total visible text stays <= 25 KB, well below Claude Code's inline spill threshold). */
export const DEFAULT_RECALL_INLINE_BYTES = 23_000;
/** Top-ranked results keep richer excerpts so agents often answer inline without a follow-up get_page call. */
export const TOP_RESULT_EXCERPT_COUNT = 5;
export const TOP_RESULT_EXCERPT_CHARS = 1_200;
export const TAIL_RESULT_EXCERPT_CHARS = 500;
/** Single-fact body cap applied only when the overall response already exceeds the inline byte budget. */
export const MAX_INLINE_FACT_CHARS = 1_500;
/** Cap on oversized title / fact context text when an oversized response is compacted. */
const MAX_INLINE_META_FIELD_CHARS = 240;
/** Floor for progressive rank-0 shrinking when a single hit alone exceeds its arm share. */
const MIN_FALLBACK_EXCERPT_CHARS = 120;
/** When both facts[] and results[] are non-empty, reserve 35% for facts (with bidirectional spillover). */
const FACTS_DUAL_ARM_SHARE = 0.35;
/** Substring appended by excerpt truncation markers; used to preserve excerpt counts on post-room re-trims. */
const TRUNCATED_MARKER_TOKEN = '… [truncated ';

export interface RecallInlineBudgetOptions {
  remote?: boolean;
  thinClient?: boolean;
  resultRows?: 'lean' | 'full';
  /** Effective MCP surface ('verbs' | 'core' | 'starter' | 'full'); gates advertised parameter hints. */
  surface?: 'verbs' | 'core' | 'starter' | 'full';
  /** Whether get_page is callable on this MCP connection (false on the frozen verbs surface). */
  canGetPage?: boolean;
  /** Override byte budget for unit tests; defaults to DEFAULT_RECALL_INLINE_BYTES. */
  maxBytes?: number;
}

interface RecallFactLike {
  id?: unknown;
  fact: string;
  context?: unknown;
  quoted?: unknown;
  [key: string]: unknown;
}

interface RecallDeliveredLike {
  chunk_ids?: unknown;
  line_start?: unknown;
  line_end?: unknown;
  match_spans?: unknown;
  unmapped_chunk_ids?: unknown;
  tokens?: unknown;
  truncated?: unknown;
  [key: string]: unknown;
}

interface RecallResultLike {
  slug: string;
  title?: unknown;
  chunk?: unknown;
  source_id?: unknown;
  quoted?: unknown;
  line_start?: unknown;
  line_end?: unknown;
  delivered?: unknown;
  [key: string]: unknown;
}

interface RecallDeliveryLike {
  tokenizer?: unknown;
  blocks?: unknown;
  dropped?: unknown;
  dropped_reasons?: Record<string, number>;
  tokens_delivered?: unknown;
  budget_used?: unknown;
  [key: string]: unknown;
}

interface RecallBodyLike {
  protocol_version?: unknown;
  facts: RecallFactLike[];
  total: number;
  results?: RecallResultLike[];
  delivery?: RecallDeliveryLike;
  facts_order?: unknown;
  facts_degraded?: unknown;
  search_degraded?: unknown;
  answer_id?: unknown;
  feedback?: unknown;
  facts_groups?: Array<{ source_id: string; entity_slug: string | null; fact_ids: string[] }>;
  entity_unspecified?: { candidates: Array<{ source_id: string; entity_slug: string }>; [key: string]: unknown };
  total_available?: { facts?: number; results?: number };
  inline_budget?: { max_bytes?: number; excerpts_compacted?: number; [key: string]: unknown };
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

function surfaceCapabilities(opts: RecallInlineBudgetOptions): {
  canGetPage: boolean;
  canAdvertiseChunkId: boolean;
  canAdvertiseLimit: boolean;
} {
  const surface = opts.surface ?? 'full';
  const canGetPage = opts.canGetPage ?? surface !== 'verbs';
  return {
    canGetPage,
    // around_chunk_id on get_page is fullSurfaceOnly; only advertise it on full so strict client-side schema validators never reject it.
    canAdvertiseChunkId: canGetPage && surface === 'full',
    // limit on recall is listed on full and verbs, hidden (fullSurfaceOnly) on starter/core where budget_tokens is advertised.
    canAdvertiseLimit: surface === 'full' || surface === 'verbs',
  };
}

function recallSizingPhrase(canAdvertiseLimit: boolean): string {
  return canAdvertiseLimit ? 'budget_tokens or limit' : 'budget_tokens';
}

function resultDrillDownMarker(
  row: RecallResultLike,
  droppedChars: number,
  caps: { canGetPage: boolean; canAdvertiseChunkId: boolean; canAdvertiseLimit: boolean },
): string {
  if (!caps.canGetPage) {
    return `${TRUNCATED_MARKER_TOKEN}${droppedChars} chars — pass ${recallSizingPhrase(caps.canAdvertiseLimit)} to recall for full text]`;
  }
  const slug = typeof row.slug === 'string' && row.slug.length > 0 ? row.slug : '<slug>';
  const sourceArg = typeof row.source_id === 'string' && row.source_id.length > 0
    ? `, source_id=${JSON.stringify(row.source_id)}`
    : '';
  const delivered = row.delivered && typeof row.delivered === 'object' && !Array.isArray(row.delivered)
    ? row.delivered as RecallDeliveredLike
    : null;
  const lineStart = positiveInt(row.line_start) ?? positiveInt(delivered?.line_start);
  const lineEnd = positiveInt(row.line_end) ?? positiveInt(delivered?.line_end);
  if (lineStart !== null) {
    const anchor = lineEnd !== null && lineEnd >= lineStart ? `#line=${lineStart}-${lineEnd}` : `#line=${lineStart}`;
    return `${TRUNCATED_MARKER_TOKEN}${droppedChars} chars — get_page(${JSON.stringify(`${slug}${anchor}`)}${sourceArg})]`;
  }
  const chunkId = caps.canAdvertiseChunkId && Array.isArray(delivered?.chunk_ids) ? positiveInt(delivered.chunk_ids[0]) : null;
  if (chunkId !== null) {
    return `${TRUNCATED_MARKER_TOKEN}${droppedChars} chars — get_page(${JSON.stringify(slug)}${sourceArg}, around_chunk_id=${chunkId})]`;
  }
  return `${TRUNCATED_MARKER_TOKEN}${droppedChars} chars — get_page(${JSON.stringify(slug)}${sourceArg}) for full text]`;
}

function factTruncationMarker(droppedChars: number, canAdvertiseLimit: boolean): string {
  return `${TRUNCATED_MARKER_TOKEN}${droppedChars} chars — pass ${recallSizingPhrase(canAdvertiseLimit)} to recall for full fact]`;
}

function compactText(
  text: string,
  maxChars: number,
  buildMarker: (droppedChars: number) => string,
  isQuoted: boolean,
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
  // Fail closed: if a row is marked quoted but its fence did not parse, never slice off an unrecognized closing fence.
  if (isQuoted) return { text, compacted: false, keptEnd: text.length };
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

function compactDeliveredMeta(
  delivered: unknown,
  keptEnd: number,
  nextChunkText: string,
  tokenizer: 'cl100k' | 'heuristic',
): Record<string, unknown> | undefined {
  if (!delivered || typeof delivered !== 'object' || Array.isArray(delivered)) return undefined;
  const orig = delivered as RecallDeliveredLike;
  const copy: Record<string, unknown> = { ...orig, truncated: true };
  if (Array.isArray(orig.match_spans)) {
    const origSpans = orig.match_spans as Array<{ start?: unknown; end?: unknown; chunk_id?: unknown }>;
    const clipped = origSpans
      .filter(s => s && typeof s.start === 'number' && typeof s.end === 'number' && s.start < keptEnd)
      .map(s => ({ ...s, end: Math.min(s.end as number, keptEnd) }))
      .filter(s => (s.end as number) > (s.start as number));
    const keptChunkIds = new Set(clipped.map(s => s.chunk_id).filter((id): id is number => typeof id === 'number'));
    const existingUnmapped = Array.isArray(orig.unmapped_chunk_ids)
      ? (orig.unmapped_chunk_ids as unknown[]).filter((id): id is number => typeof id === 'number')
      : [];
    const lostChunkIds = origSpans
      .map(s => s?.chunk_id)
      .filter((id): id is number => typeof id === 'number' && !keptChunkIds.has(id));
    const unmapped = [...new Set([...existingUnmapped, ...lostChunkIds])];
    copy.match_spans = clipped;
    if (unmapped.length > 0) copy.unmapped_chunk_ids = unmapped;
  }
  if (typeof orig.tokens === 'number') {
    copy.tokens = countEvidenceTokens(nextChunkText, tokenizer);
  }
  return copy;
}

interface CompactedItem<T> {
  item: T;
  compacted: boolean;
  bytes: number;
}

function compactResultRow(
  row: RecallResultLike,
  maxChars: number,
  caps: { canGetPage: boolean; canAdvertiseChunkId: boolean; canAdvertiseLimit: boolean },
  tokenizer: 'cl100k' | 'heuristic',
): CompactedItem<RecallResultLike> {
  const isQuoted = Boolean(row.quoted);
  let nextRow = row;
  let compacted = typeof row.chunk === 'string' && row.chunk.includes(TRUNCATED_MARKER_TOKEN);

  if (typeof row.title === 'string') {
    const titleNext = compactText(row.title, MAX_INLINE_META_FIELD_CHARS, () => '…', isQuoted);
    if (titleNext.compacted) {
      nextRow = { ...nextRow, title: titleNext.text };
      compacted = true;
    }
  }
  if (typeof row.chunk === 'string') {
    const chunkNext = compactText(row.chunk, maxChars, dropped => resultDrillDownMarker(row, dropped, caps), isQuoted);
    if (chunkNext.compacted) {
      const delivered = compactDeliveredMeta(row.delivered, chunkNext.keptEnd, chunkNext.text, tokenizer);
      nextRow = {
        ...nextRow,
        chunk: chunkNext.text,
        ...(delivered ? { delivered } : {}),
      };
      compacted = true;
    }
  }
  return { item: nextRow, compacted, bytes: utf8JsonBytes(nextRow) + 1 };
}

function compactFactRow(row: RecallFactLike, maxChars: number, canAdvertiseLimit: boolean): CompactedItem<RecallFactLike> {
  const isQuoted = Boolean(row.quoted);
  let nextRow = row;
  let compacted = typeof row.fact === 'string' && row.fact.includes(TRUNCATED_MARKER_TOKEN);

  if (typeof row.context === 'string') {
    // quoteFacts fences f.fact only, never f.context.
    const ctxNext = compactText(row.context, MAX_INLINE_META_FIELD_CHARS, () => '…', false);
    if (ctxNext.compacted) {
      nextRow = { ...nextRow, context: ctxNext.text };
      compacted = true;
    }
  }
  if (typeof row.fact === 'string') {
    const factNext = compactText(row.fact, maxChars, dropped => factTruncationMarker(dropped, canAdvertiseLimit), isQuoted);
    if (factNext.compacted) {
      nextRow = { ...nextRow, fact: factNext.text };
      compacted = true;
    }
  }
  return { item: nextRow, compacted, bytes: utf8JsonBytes(nextRow) + 1 };
}

function inlineContinuation(
  caps: { canGetPage: boolean; canAdvertiseChunkId: boolean; canAdvertiseLimit: boolean },
  resultsAffected: boolean,
): string {
  const sizing = recallSizingPhrase(caps.canAdvertiseLimit);
  if (!resultsAffected) {
    return `Trimmed to stay inline. Pass ${sizing} to recall for more facts or full text.`;
  }
  if (!caps.canGetPage) {
    return `Trimmed to stay inline. Pass ${sizing} to recall for more results or full excerpts.`;
  }
  const drill = caps.canAdvertiseChunkId
    ? 'get_page("slug#line=start-end", source_id=...) or around_chunk_id'
    : 'get_page("slug#line=start-end", source_id=...)';
  return `Trimmed to stay inline. Read any hit in full with ${drill}, or pass ${sizing} to recall.`;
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

function reconcileDeliveryMeta(
  origDelivery: RecallDeliveryLike | undefined,
  keptResults: RecallResultLike[],
  newlyDropped: number,
  resultsCompacted: number,
  tokenizer: 'cl100k' | 'heuristic',
): RecallDeliveryLike | undefined {
  if (!origDelivery || typeof origDelivery !== 'object' || Array.isArray(origDelivery)) return undefined;
  if (newlyDropped === 0 && resultsCompacted === 0) return origDelivery;
  const tokensDelivered = keptResults.reduce((sum, r) => {
    const d = r.delivered && typeof r.delivered === 'object' ? r.delivered as RecallDeliveredLike : null;
    if (typeof d?.tokens === 'number') return sum + d.tokens;
    return sum + countEvidenceTokens(typeof r.chunk === 'string' ? r.chunk : '', tokenizer);
  }, 0);
  const titleTokens = keptResults.reduce(
    (sum, r) => sum + countEvidenceTokens(typeof r.title === 'string' ? r.title : '', tokenizer),
    0,
  );
  const next: RecallDeliveryLike = {
    ...origDelivery,
    blocks: keptResults.length,
    tokens_delivered: tokensDelivered,
    budget_used: tokensDelivered + titleTokens,
  };
  if (newlyDropped > 0) {
    const prevDropped = typeof origDelivery.dropped === 'number' ? origDelivery.dropped : 0;
    const prevReasons = origDelivery.dropped_reasons && typeof origDelivery.dropped_reasons === 'object'
      ? origDelivery.dropped_reasons
      : {};
    next.dropped = prevDropped + newlyDropped;
    next.dropped_reasons = { ...prevReasons, inline_budget: (prevReasons.inline_budget ?? 0) + newlyDropped };
  }
  return next;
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
): CompactedItem<T> | null {
  let cap = initialCap;
  let current = compact(rawItem, cap);
  while (current.bytes > budgetBytes && cap > MIN_FALLBACK_EXCERPT_CHARS) {
    cap = Math.max(MIN_FALLBACK_EXCERPT_CHARS, Math.floor(cap / 2));
    current = compact(rawItem, cap);
  }
  return current.bytes <= budgetBytes ? current : null;
}

interface OriginCounts {
  facts: number;
  results: number;
  hasResults: boolean;
}

function assembleCompactedBody(
  raw: RecallBodyLike,
  origin: OriginCounts,
  keptFacts: CompactedItem<RecallFactLike>[],
  keptResults: CompactedItem<RecallResultLike>[] | undefined,
  maxBytes: number,
  caps: { canGetPage: boolean; canAdvertiseChunkId: boolean; canAdvertiseLimit: boolean },
  tokenizer: 'cl100k' | 'heuristic',
): Record<string, unknown> {
  const facts = keptFacts.map(f => f.item);
  const results = keptResults?.map(r => r.item);
  const resultsCompacted = keptResults?.filter(r => r.compacted).length ?? 0;
  const resultsDropped = origin.hasResults ? Math.max(0, origin.results - results!.length) : 0;
  const newlyDroppedResults = origin.hasResults ? Math.max(0, (raw.results?.length ?? 0) - results!.length) : 0;
  const excerptsCompacted = keptFacts.filter(f => f.compacted).length + resultsCompacted;
  const resultsAffected = origin.hasResults && (resultsDropped > 0 || resultsCompacted > 0);

  const {
    facts_groups: _origGroups,
    entity_unspecified: _origUnspec,
    delivery: _origDelivery,
    answer_id: origAnswerId,
    feedback: origFeedback,
    total_available: _prevAvail,
    inline_budget: _prevBudget,
    ...rest
  } = raw;
  const groups = pruneFactGroups(raw, facts);
  const delivery = origin.hasResults
    ? reconcileDeliveryMeta(raw.delivery, results!, newlyDroppedResults, resultsCompacted, tokenizer)
    : raw.delivery;

  // Suppress feedback handles whenever result rows were dropped so rate_answer never rates unseen pages.
  const feedbackFields = resultsDropped === 0
    ? {
        ...(origAnswerId !== undefined ? { answer_id: origAnswerId } : {}),
        ...(origFeedback !== undefined ? { feedback: origFeedback } : {}),
      }
    : {};

  return {
    ...rest,
    facts,
    total: facts.length,
    ...groups,
    ...(origin.hasResults ? { results } : {}),
    ...feedbackFields,
    ...(delivery !== undefined ? { delivery } : {}),
    truncated: true,
    total_available: {
      facts: origin.facts,
      ...(origin.hasResults ? { results: origin.results } : {}),
    },
    inline_budget: {
      max_bytes: maxBytes,
      facts_kept: facts.length,
      facts_dropped: Math.max(0, origin.facts - facts.length),
      ...(origin.hasResults ? { results_kept: results!.length, results_dropped: resultsDropped } : {}),
      excerpts_compacted: excerptsCompacted,
      continuation: inlineContinuation(caps, resultsAffected),
    },
  };
}

function buildMinimalContinuationBody(
  raw: RecallBodyLike,
  origin: OriginCounts,
  maxBytes: number,
  caps: { canGetPage: boolean; canAdvertiseChunkId: boolean; canAdvertiseLimit: boolean },
): Record<string, unknown> {
  const resultsAffected = origin.hasResults && origin.results > 0;
  const minimal: Record<string, unknown> = {
    protocol_version: raw.protocol_version ?? 1,
    facts: [],
    total: 0,
    ...(origin.hasResults ? { results: [] } : {}),
    truncated: true,
    total_available: {
      facts: origin.facts,
      ...(origin.hasResults ? { results: origin.results } : {}),
    },
    inline_budget: {
      max_bytes: maxBytes,
      facts_kept: 0,
      facts_dropped: origin.facts,
      ...(origin.hasResults ? { results_kept: 0, results_dropped: origin.results } : {}),
      excerpts_compacted: 0,
      continuation: inlineContinuation(caps, resultsAffected),
    },
  };
  for (const key of ['facts_order', 'search_degraded', 'facts_degraded'] as const) {
    if (raw[key] === undefined) continue;
    const candidate = { ...minimal, [key]: raw[key] };
    if (utf8JsonBytes(candidate) <= maxBytes) minimal[key] = raw[key];
  }
  return minimal;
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

  const caps = surfaceCapabilities(opts);
  const hasResults = Array.isArray(result.results);
  const origFacts = result.facts;
  const origResults = hasResults ? result.results! : [];
  const tokenizer: 'cl100k' | 'heuristic' = result.delivery?.tokenizer === 'cl100k' ? 'cl100k' : 'heuristic';

  // Preserve original pre-trim totals when re-enforcing the cap after markForRoom adds room_access labels.
  const priorAvailable = result.inline_budget && result.total_available ? result.total_available : undefined;
  const origin: OriginCounts = {
    facts: typeof priorAvailable?.facts === 'number' ? Math.max(priorAvailable.facts, origFacts.length) : origFacts.length,
    results: hasResults
      ? (typeof priorAvailable?.results === 'number' ? Math.max(priorAvailable.results, origResults.length) : origResults.length)
      : 0,
    hasResults,
  };

  const alreadyBudgeted = Boolean(priorAvailable);
  const candidateFacts = alreadyBudgeted
    ? origFacts.map(f => ({
        item: f,
        compacted: (typeof f.fact === 'string' && f.fact.includes(TRUNCATED_MARKER_TOKEN))
          || (typeof f.context === 'string' && f.context.endsWith('…')),
        bytes: utf8JsonBytes(f) + 1,
      }))
    : origFacts.map(f => compactFactRow(f, MAX_INLINE_FACT_CHARS, caps.canAdvertiseLimit));
  const candidateResults = alreadyBudgeted
    ? origResults.map(r => ({
        item: r,
        compacted: (typeof r.chunk === 'string' && r.chunk.includes(TRUNCATED_MARKER_TOKEN))
          || (typeof r.title === 'string' && r.title.endsWith('…')),
        bytes: utf8JsonBytes(r) + 1,
      }))
    : origResults.map((r, i) =>
        compactResultRow(r, i < TOP_RESULT_EXCERPT_COUNT ? TOP_RESULT_EXCERPT_CHARS : TAIL_RESULT_EXCERPT_CHARS, caps, tokenizer));

  // Measure the fixed envelope overhead (non-array fields + worst-case continuation metadata).
  const skeleton = assembleCompactedBody(result, origin, [], hasResults ? [] : undefined, maxBytes, caps, tokenizer);
  const groupsOverhead = result.facts_groups
    ? utf8JsonBytes({ facts_groups: result.facts_groups, ...(result.entity_unspecified ? { entity_unspecified: result.entity_unspecified } : {}) })
    : 0;
  // Add small margin (48B) for integer digit growth and delivery counter expansion.
  const avail = Math.max(0, maxBytes - utf8JsonBytes(skeleton) - groupsOverhead - 48);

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
      const topFact = fitTopItem(origFacts[0]!, MAX_INLINE_FACT_CHARS, factsTarget, (f, cap) => compactFactRow(f, cap, caps.canAdvertiseLimit));
      if (topFact) {
        keptFacts = [topFact];
        fNext = 1;
        fUsed = topFact.bytes;
      }
    }

    const r1 = packArm(candidateResults, resultsTarget, 0);
    keptResults = r1.kept;
    let rNext = r1.nextIdx;
    let rUsed = r1.used;
    if (keptResults.length === 0) {
      const topResult = fitTopItem(origResults[0]!, TOP_RESULT_EXCERPT_CHARS, resultsTarget, (r, cap) => compactResultRow(r, cap, caps, tokenizer));
      if (topResult) {
        keptResults = [topResult];
        rNext = 1;
        rUsed = topResult.bytes;
      }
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
      const topResult = fitTopItem(origResults[0]!, TOP_RESULT_EXCERPT_CHARS, avail, (r, cap) => compactResultRow(r, cap, caps, tokenizer));
      if (topResult) keptResults = [topResult];
    }
  } else if (candidateFacts.length > 0) {
    const f1 = packArm(candidateFacts, avail, 0);
    keptFacts = f1.kept;
    if (keptFacts.length === 0) {
      const topFact = fitTopItem(origFacts[0]!, MAX_INLINE_FACT_CHARS, avail, (f, cap) => compactFactRow(f, cap, caps.canAdvertiseLimit));
      if (topFact) keptFacts = [topFact];
    }
  }

  // Exact UTF-8 JSON verification pass: trim tail rows until serialized bytes <= maxBytes.
  let out = assembleCompactedBody(result, origin, keptFacts, hasResults ? keptResults : undefined, maxBytes, caps, tokenizer);
  while (utf8JsonBytes(out) > maxBytes) {
    if (keptResults.length > 0 && (keptFacts.length === 0 || keptResults.length >= keptFacts.length)) {
      keptResults.pop();
    } else if (keptFacts.length > 0) {
      keptFacts.pop();
    } else {
      break;
    }
    out = assembleCompactedBody(result, origin, keptFacts, hasResults ? keptResults : undefined, maxBytes, caps, tokenizer);
  }
  if (utf8JsonBytes(out) > maxBytes) {
    return buildMinimalContinuationBody(result, origin, maxBytes, caps);
  }
  return out;
}
