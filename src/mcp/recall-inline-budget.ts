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
 * (`remote: false`), thin CLI calls (`thinClient: true`) and hosts opting into
 * `mcp.result_rows: full` (`resultRows: 'full'`) bypass inline compaction. A
 * call carrying an explicit sizing parameter keeps its rows whole up to the
 * most a client shows (`MAX_ANSWER_BYTES`). Rows left over are read with the
 * same call and `cursor: "rows:<facts>.<results>"` (`answer-fit.ts`).
 */

import { atomicRedactionSplit } from '../core/search/output-redaction.ts';
import { countEvidenceTokens } from '../core/search/evidence-delivery.ts';
import { safeSplitIndex } from '../core/text-safe.ts';
import { boundLibraryEvidenceBundle } from '../core/libraries/render.ts';
import type { LibraryEvidenceBundle } from '../core/libraries/types.ts';

/** Target UTF-8 JSON ceiling for content[0].text (23 KB leaves headroom for notice blocks so total visible text stays <= 25 KB, well below Claude Code's inline spill threshold). */
export const DEFAULT_RECALL_INLINE_BYTES = 23_000;
/**
 * Worst-case UTF-8 byte overhead added per kept row by `assessRoom` in
 * `src/core/access/room.ts`. Longest possible mark is
 * `,"room_access":{"readable":"unknown","reason":"unknown_principal"}`
 * (66 UTF-8 bytes); reserving 80 bytes per row before `markForRoom` guarantees
 * room marks never push the final body over cap while keeping `room.meta`,
 * `room.notices`, and room audit counts derived from the exact emitted rows.
 */
export const ROOM_ACCESS_ROW_OVERHEAD_BYTES = 80;
/**
 * How much of its passage a result keeps, by rank. A matched passage is up to about 4,000 characters and the answer can
 * stand anywhere in it, so the first results keep it whole while each stays under its share of the answer; the next ones
 * keep an excerpt, and the rest enough to judge the page.
 */
const WHOLE_RESULT_COUNT = 3;
const WHOLE_RESULT_SHARE = 0.2;
const TOP_RESULT_EXCERPT_COUNT = 5;
const TOP_RESULT_EXCERPT_CHARS = 1_200;
const TAIL_RESULT_EXCERPT_CHARS = 500;
/** Single-fact body cap applied only when the overall response already exceeds the inline byte budget. */
export const MAX_INLINE_FACT_CHARS = 1_500;
/** One row of a call that named a size: past this it is an excerpt too, so one row cannot fill the answer. */
const WHOLE_ROW_CHARS = 30_000;
/** Cap on oversized title / fact context text when an oversized response is compacted. */
const MAX_INLINE_META_FIELD_CHARS = 240;
/** Floor for progressive rank-0 shrinking when a single hit alone exceeds its arm share. */
const MIN_FALLBACK_EXCERPT_CHARS = 120;
/** When both facts[] and results[] are non-empty, reserve 35% for facts (with bidirectional spillover). */
const FACTS_DUAL_ARM_SHARE = 0.35;
/** Substring appended by excerpt truncation markers. */
const TRUNCATED_MARKER_TOKEN = '… [truncated ';

export interface RecallInlineBudgetOptions {
  remote?: boolean;
  thinClient?: boolean;
  resultRows?: 'lean' | 'full';
  /** Effective MCP surface ('verbs' | 'core' | 'starter' | 'full'); gates advertised parameter hints. */
  surface?: 'verbs' | 'core' | 'starter' | 'full';
  /** Whether get_page is callable on this MCP connection (false on the frozen verbs surface). */
  canGetPage?: boolean;
  /** Byte budget of the JSON body. Unset: DEFAULT_RECALL_INLINE_BYTES, and none for a call that names a size. */
  maxBytes?: number;
  /** The caller named a size: rows stay whole and only their number is cut. */
  wholeRows?: boolean;
  /** One part ends after this many results once they hold this many bytes; the rest is named with the call that returns it. */
  enough?: { results: number; bytes: number };
  /** Continue after this many facts and results (`rows:<facts>.<results>`). */
  after?: { rows: number; results: number };
  /** Told how far this part reaches in each list, when rows are left. */
  onLeft?: (reached: { rows: number; results: number }) => void;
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
    || isExplicitParam(params.return_unit)
    // Its resume_after counts every fact of the page as read, so none may be cut.
    || params.since_by === 'saved';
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
  const chunkId = caps.canAdvertiseChunkId && Array.isArray(delivered?.chunk_ids) ? positiveInt(delivered.chunk_ids[0]) : null;
  if (chunkId !== null) {
    return `${TRUNCATED_MARKER_TOKEN}${droppedChars} chars — get_page(${JSON.stringify(slug)}${sourceArg}, around_chunk_id=${chunkId})]`;
  }
  return `${TRUNCATED_MARKER_TOKEN}${droppedChars} chars — get_page(${JSON.stringify(slug)}${sourceArg}) for full text]`;
}

function factTruncationMarker(droppedChars: number, canAdvertiseLimit: boolean): string {
  return `${TRUNCATED_MARKER_TOKEN}${droppedChars} chars — pass ${recallSizingPhrase(canAdvertiseLimit)} to recall for full fact]`;
}

/**
 * Where an excerpt of `maxChars` starts: 0, or the line break before `focus` (where the match is) when the head of the
 * text would end before the match or just inside it.
 */
function excerptStart(text: string, maxChars: number, focus: number | undefined): number {
  if (focus === undefined || focus <= maxChars / 2) return 0;
  const want = Math.min(focus, Math.max(0, text.length - maxChars), Math.max(0, focus - Math.floor(maxChars / 4)));
  const line = text.indexOf('\n', want);
  const start = line >= 0 && line < focus ? line + 1 : want;
  return safeSplitIndex(text, atomicRedactionSplit(text, start, { keepLeading: true }));
}

/** The `[observed ...]` line a text can start with; an excerpt keeps it. */
const dateHeaderLength = (text: string): number => (text.startsWith('[observed ') ? text.indexOf('\n') + 1 : 0);

export function compactText(
  text: string,
  maxChars: number,
  buildMarker: (droppedChars: number) => string,
  isQuoted: boolean,
  focus?: number,
): { text: string; compacted: boolean; keptStart: number; keptEnd: number; lead: number } {
  const whole = { text, compacted: false, keptStart: 0, keptEnd: text.length, lead: 0 };
  const fenced = splitTranscriptFence(text);
  // Fail closed: if a row is marked quoted but its fence did not parse, never slice off an unrecognized closing fence.
  if (!fenced && isQuoted) return whole;
  const head = fenced ? 0 : dateHeaderLength(text);
  const { open, body, close } = fenced ?? { open: text.slice(0, head), body: text.slice(head), close: '' };
  if (body.length <= maxChars) return whole;
  const from = excerptStart(body, maxChars, focus === undefined ? undefined : focus - open.length);
  const kept = body.slice(from);
  const cut = safeExcerptCut(kept, maxChars);
  if (from === 0 && cut >= body.length) return whole;
  const dropped = body.length - cut;
  const lead = from > 0 ? '… ' : '';
  return {
    text: `${open}${lead}${kept.slice(0, cut)}${close}${fenced ? '\n' : ''}${buildMarker(dropped)}`,
    compacted: true,
    keptStart: from > 0 ? open.length + from : 0,
    keptEnd: open.length + from + cut,
    lead: lead.length,
  };
}

function compactDeliveredMeta(
  delivered: unknown,
  kept: { keptStart: number; keptEnd: number; lead: number },
  headLen: number,
  nextChunkText: string,
  tokenizer: 'cl100k' | 'heuristic',
): Record<string, unknown> | undefined {
  if (!delivered || typeof delivered !== 'object' || Array.isArray(delivered)) return undefined;
  const d = delivered as RecallDeliveredLike;
  const out: Record<string, unknown> = { ...d, truncated: true };
  // Text before the excerpt left (the quote's opening stays), so the spans move back by it.
  const shift = kept.keptStart > 0 ? kept.keptStart - headLen - kept.lead : 0;
  if (Array.isArray(d.match_spans)) {
    const keptSpans: Array<Record<string, unknown>> = [];
    const lostChunkIds: number[] = [];
    for (const rawSpan of d.match_spans) {
      if (!rawSpan || typeof rawSpan !== 'object') continue;
      const span = rawSpan as { start?: unknown; end?: unknown; chunk_id?: unknown };
      if (typeof span.start !== 'number' || typeof span.end !== 'number') continue;
      const start = Math.max(span.start, kept.keptStart);
      const end = Math.min(span.end, kept.keptEnd);
      if (end > start) {
        keptSpans.push({ ...span, start: start - shift, end: end - shift });
        continue;
      }
      if (typeof span.chunk_id === 'number' && !lostChunkIds.includes(span.chunk_id)) {
        lostChunkIds.push(span.chunk_id);
      }
    }
    out.match_spans = keptSpans;
    if (lostChunkIds.length > 0) {
      const existing = Array.isArray(d.unmapped_chunk_ids)
        ? d.unmapped_chunk_ids.filter((id): id is number => typeof id === 'number')
        : [];
      const merged = [...existing];
      for (const id of lostChunkIds) {
        if (!merged.includes(id)) merged.push(id);
      }
      out.unmapped_chunk_ids = merged;
    }
  }
  if (typeof d.tokens === 'number') {
    out.tokens = countEvidenceTokens(nextChunkText, tokenizer);
  }
  return out;
}

/** Where the best-matching passage starts in the row's text. */
function matchStart(row: RecallResultLike): number | undefined {
  const delivered = row.delivered as RecallDeliveredLike | undefined;
  if (!Array.isArray(delivered?.match_spans)) return undefined;
  const spans = delivered.match_spans as Array<{ start?: unknown; chunk_id?: unknown }>;
  const best = Array.isArray(delivered.chunk_ids) ? delivered.chunk_ids[0] : undefined;
  const start = (spans.find(s => s?.chunk_id === best) ?? spans[0])?.start;
  return typeof start === 'number' ? start : undefined;
}

interface CompactedItem<T> {
  /** The row's place in its list. */
  at?: number;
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
  let compacted = false;

  if (typeof row.title === 'string') {
    // Titles are plain unquoted metadata; cap oversized titles so a single 24 KB title never blows the budget.
    const titleNext = compactText(row.title, MAX_INLINE_META_FIELD_CHARS, () => '…', false);
    if (titleNext.compacted) {
      nextRow = { ...nextRow, title: titleNext.text };
      compacted = true;
    }
  }
  if (typeof row.chunk === 'string') {
    const chunkNext = compactText(row.chunk, maxChars, dropped => resultDrillDownMarker(row, dropped, caps), isQuoted, matchStart(row));
    if (chunkNext.compacted) {
      const delivered = compactDeliveredMeta(row.delivered, chunkNext, splitTranscriptFence(row.chunk)?.open.length ?? dateHeaderLength(row.chunk), chunkNext.text, tokenizer);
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
  let compacted = false;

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
    ? 'get_page("slug", source_id=..., around_chunk_id=...)'
    : 'get_page("slug", source_id=...)';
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

/**
 * Tracks the exact marginal byte cost of `facts_groups` and `entity_unspecified`
 * as individual facts are selected, rather than charging all unpruned groups
 * upfront (which starves grouped recalls with many distinct long entity slugs).
 */
class FactGroupSizer {
  private readonly factToGroup = new Map<string, number>();
  private readonly groupShellBytes: number[] = [];
  private readonly groupCandidateKey: Array<string | null> = [];
  private readonly candidateBytes = new Map<string, number>();
  private readonly unspecifiedShellBytes: number;
  private readonly keptGroups = new Set<number>();
  private readonly keptCandidates = new Set<string>();
  private firstCandidateBytes = 0;

  constructor(raw: RecallBodyLike) {
    const groups = raw.facts_groups ?? [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]!;
      this.groupShellBytes.push(utf8JsonBytes({ ...g, fact_ids: [] }) + 1);
      const key = g.entity_slug !== null ? `${g.source_id}\u0000${g.entity_slug}` : null;
      this.groupCandidateKey.push(key);
      for (const id of g.fact_ids) {
        if (!this.factToGroup.has(id)) this.factToGroup.set(id, i);
      }
    }
    if (raw.entity_unspecified && Array.isArray(raw.entity_unspecified.candidates)) {
      this.unspecifiedShellBytes = utf8JsonBytes({ ...raw.entity_unspecified, candidates: [] }) + 24;
      for (const c of raw.entity_unspecified.candidates) {
        const key = `${c.source_id}\u0000${c.entity_slug}`;
        this.candidateBytes.set(key, (this.candidateBytes.get(key) ?? 0) + utf8JsonBytes(c) + 1);
      }
    } else {
      this.unspecifiedShellBytes = 0;
    }
  }

  marginalBytes(fact: RecallFactLike): number {
    const id = String(fact.id);
    const gi = this.factToGroup.get(id);
    if (gi === undefined) return 0;
    let delta = utf8JsonBytes(id) + 1;
    if (!this.keptGroups.has(gi)) {
      delta += this.groupShellBytes[gi] ?? 0;
      const key = this.groupCandidateKey[gi];
      if (key !== null && !this.keptCandidates.has(key) && this.candidateBytes.has(key)) {
        const cb = this.candidateBytes.get(key)!;
        if (this.keptCandidates.size === 1) {
          // Reaching 2 distinct named entities materializes entity_unspecified with both candidates.
          delta += this.unspecifiedShellBytes + this.firstCandidateBytes + cb;
        } else if (this.keptCandidates.size >= 2) {
          delta += cb;
        }
      }
    }
    return delta;
  }

  commit(fact: RecallFactLike): void {
    const id = String(fact.id);
    const gi = this.factToGroup.get(id);
    if (gi === undefined || this.keptGroups.has(gi)) return;
    this.keptGroups.add(gi);
    const key = this.groupCandidateKey[gi];
    if (key !== null && !this.keptCandidates.has(key) && this.candidateBytes.has(key)) {
      if (this.keptCandidates.size === 0) this.firstCandidateBytes = this.candidateBytes.get(key)!;
      this.keptCandidates.add(key);
    }
  }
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

/**
 * Progressively shrink a single item until it fits `budgetBytes` (down to
 * `MIN_FALLBACK_EXCERPT_CHARS`), returning `null` if the item is unshrinkable
 * or cannot fit even at minimum cap.
 */
function fitSingleItem<T>(
  rawItem: T,
  startCap: number,
  budgetBytes: number,
  compactAt: (item: T, maxChars: number) => CompactedItem<T>,
): CompactedItem<T> | null {
  if (budgetBytes <= 0) return null;
  let cap = startCap;
  while (cap >= MIN_FALLBACK_EXCERPT_CHARS) {
    const candidate = compactAt(rawItem, cap);
    if (candidate.bytes <= budgetBytes) return candidate;
    if (cap === MIN_FALLBACK_EXCERPT_CHARS) break;
    cap = Math.max(MIN_FALLBACK_EXCERPT_CHARS, Math.floor(cap / 2));
  }
  return null;
}

/**
 * Pack an arm in ranked order within `budgetBytes`. Preserves strict
 * contiguous top-K order for normal shrinkable hits, while skipping any
 * fundamentally unrepresentable row (e.g. a >budget unparseable quoted row
 * that cannot fit even alone in `totalArmBudget`) so subsequent valid hits
 * are never discarded by one bad row.
 */
function packArm<T>(
  candidates: readonly CompactedItem<T>[],
  originals: readonly T[],
  startCapFor: (index: number) => number,
  compactAt: (item: T, maxChars: number) => CompactedItem<T>,
  budgetBytes: number,
  totalArmBudget: number,
  rowReserve: number,
  startIdx: number,
  existingKeptCount: number,
  extraBytesFor?: (item: T) => number,
  onKeep?: (item: T) => void,
): { kept: CompactedItem<T>[]; used: number; nextIdx: number } {
  const kept: CompactedItem<T>[] = [];
  let used = 0;
  let i = startIdx;
  while (i < candidates.length) {
    const c = candidates[i]!;
    const extra = (extraBytesFor ? extraBytesFor(c.item) : 0) + rowReserve;
    const totalCost = c.bytes + extra;
    const remaining = budgetBytes - used;
    if (totalCost <= remaining) {
      kept.push({ ...c, at: i });
      used += totalCost;
      onKeep?.(c.item);
      i++;
      continue;
    }
    if (existingKeptCount + kept.length === 0) {
      // First item in this arm: try shrinking its excerpt to fit remaining space.
      const shrunk = fitSingleItem(originals[i]!, startCapFor(i), remaining - extra, compactAt);
      if (shrunk) {
        kept.push({ ...shrunk, at: i });
        used += shrunk.bytes + extra;
        onKeep?.(shrunk.item);
        i++;
        continue;
      }
      // If unrepresentable even alone in totalArmBudget, skip it so later hits survive.
      if (totalCost > totalArmBudget && fitSingleItem(originals[i]!, startCapFor(i), totalArmBudget - extra, compactAt) === null) {
        i++;
        continue;
      }
      break;
    }
    // Past the first kept item: skip only if unrepresentable even alone in totalArmBudget; otherwise stop to keep prefix order.
    if (totalCost > totalArmBudget && fitSingleItem(originals[i]!, startCapFor(i), totalArmBudget - extra, compactAt) === null) {
      i++;
      continue;
    }
    break;
  }
  return { kept, used, nextIdx: i };
}

interface OriginCounts {
  facts: number;
  results: number;
  /** Rows an earlier part of this answer showed. */
  after: { rows: number; results: number };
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
  const factsArr = keptFacts.map(x => x.item);
  const resultsArr = keptResults ? keptResults.map(x => x.item) : undefined;
  const factsDropped = Math.max(0, origin.facts - origin.after.rows - factsArr.length);
  const resultsDropped = origin.hasResults ? Math.max(0, origin.results - origin.after.results - (resultsArr?.length ?? 0)) : 0;
  const resultsCompacted = keptResults ? keptResults.filter(x => x.compacted).length : 0;
  const excerptsCompacted = keptFacts.filter(x => x.compacted).length + resultsCompacted;
  const resultsAffected = origin.hasResults && (resultsDropped > 0 || resultsCompacted > 0);

  const out: Record<string, unknown> = { ...raw };
  delete out.facts_groups;
  delete out.entity_unspecified;
  // Suppress whole-answer feedback handles whenever result rows are dropped so rate_answer never scores unseen pages.
  if (resultsDropped > 0) {
    delete out.answer_id;
    delete out.feedback;
  }

  out.facts = factsArr;
  out.total = factsArr.length;
  Object.assign(out, pruneFactGroups(raw, factsArr));
  if (origin.hasResults && resultsArr) {
    out.results = resultsArr;
    const newlyDropped = Math.max(0, (raw.results?.length ?? 0) - resultsArr.length);
    const reconciled = reconcileDeliveryMeta(raw.delivery, resultsArr, newlyDropped, resultsCompacted, tokenizer);
    if (reconciled) out.delivery = reconciled;
  }
  out.truncated = true;
  out.total_available = origin.hasResults
    ? { facts: origin.facts, results: origin.results }
    : { facts: origin.facts };
  out.inline_budget = {
    max_bytes: maxBytes,
    facts_kept: factsArr.length,
    facts_dropped: factsDropped,
    ...(origin.hasResults ? { results_kept: resultsArr?.length ?? 0, results_dropped: resultsDropped } : {}),
    excerpts_compacted: excerptsCompacted,
    continuation: inlineContinuation(caps, resultsAffected),
  };
  return out;
}

/**
 * Last-resort strict-cap fallback when non-array metadata on `raw` alone
 * exceeds `maxBytes`. Emits a schema-valid `RESPONSE_SCHEMAS.recall`
 * continuation envelope strictly <= `maxBytes`.
 */
function buildMinimalContinuationBody(
  raw: RecallBodyLike,
  origin: OriginCounts,
  maxBytes: number,
  caps: { canGetPage: boolean; canAdvertiseChunkId: boolean; canAdvertiseLimit: boolean },
): Record<string, unknown> {
  const minimal: Record<string, unknown> = {
    ...(raw.protocol_version !== undefined ? { protocol_version: raw.protocol_version } : {}),
    facts: [],
    total: 0,
    ...(origin.hasResults ? { results: [] } : {}),
    truncated: true,
    total_available: origin.hasResults ? { facts: origin.facts, results: origin.results } : { facts: origin.facts },
    inline_budget: {
      max_bytes: maxBytes,
      facts_kept: 0,
      facts_dropped: origin.facts - origin.after.rows,
      ...(origin.hasResults ? { results_kept: 0, results_dropped: origin.results - origin.after.results } : {}),
      excerpts_compacted: 0,
      continuation: inlineContinuation(caps, origin.hasResults && origin.results > 0),
    },
  };
  for (const key of ['facts_order', 'facts_degraded', 'search_degraded'] as const) {
    if (raw[key] === undefined) continue;
    const candidate = { ...minimal, [key]: raw[key] };
    if (utf8JsonBytes(candidate) <= maxBytes) minimal[key] = raw[key];
  }
  return minimal;
}

/**
 * Compact and pack an oversized remote MCP `recall` response into an inline-safe
 * UTF-8 JSON byte budget while preserving top-ranked recall quality, frozen
 * schemas, room-access accounting, and explicit caller controls.
 */
export function budgetMcpRecallResult(
  answer: unknown,
  params: Record<string, unknown> | undefined,
  opts: RecallInlineBudgetOptions,
): unknown {
  if (opts.remote === false || opts.thinClient === true || opts.resultRows === 'full') return answer;
  if (!isRecallBody(answer) || (opts.maxBytes === undefined && hasExplicitSizingParam(params))) return answer;
  const after = { rows: Math.min(opts.after?.rows ?? 0, answer.facts.length), results: Math.min(opts.after?.results ?? 0, answer.results?.length ?? 0) };
  const result = after.rows + after.results === 0 ? answer : leftOf(answer, after);

  const maxBytes = opts.maxBytes ?? DEFAULT_RECALL_INLINE_BYTES;
  const hasResults = Array.isArray(result.results);
  const origFacts = result.facts;
  const origResults = hasResults ? result.results! : [];

  const maxResults = opts.enough ? enoughResults(origResults, opts.enough) : origResults.length;
  if (origResults.length <= maxResults && utf8JsonBytes(result) <= maxBytes) return result;

  // Reserve worst-case room_access headroom unconditionally when compacting an oversized response so:
  // (1) markForRoom never pushes compacted replies over maxBytes, (2) room.meta/notices/audit match the exact emitted rows,
  // and (3) GBRA-498 Rule 1 holds (adding a room declaration never shortens or reorders a recall reply).
  const rowReserve = ROOM_ACCESS_ROW_OVERHEAD_BYTES;

  const caps = surfaceCapabilities(opts);
  const tokenizer: 'cl100k' | 'heuristic' = result.delivery?.tokenizer === 'cl100k' ? 'cl100k' : 'heuristic';
  const origin: OriginCounts = {
    facts: answer.facts.length,
    results: answer.results?.length ?? 0,
    after,
    hasResults,
  };

  const compactFact = (f: RecallFactLike, cap: number) => compactFactRow(f, cap, caps.canAdvertiseLimit);
  const compactRes = (r: RecallResultLike, cap: number) => compactResultRow(r, cap, caps, tokenizer);

  const wholeResultBytes = maxBytes * WHOLE_RESULT_SHARE * (origFacts.length > 0 ? 1 - FACTS_DUAL_ARM_SHARE : 1);
  const excerptCap = (i: number) => {
    const rank = i + after.results;
    if (rank >= TOP_RESULT_EXCERPT_COUNT) return TAIL_RESULT_EXCERPT_CHARS;
    const chunk = origResults[i]?.chunk;
    if (rank >= WHOLE_RESULT_COUNT || typeof chunk !== 'string') return TOP_RESULT_EXCERPT_CHARS;
    return Math.max(TOP_RESULT_EXCERPT_CHARS, Math.floor(chunk.length * Math.min(1, wholeResultBytes / utf8JsonBytes(chunk))));
  };
  const resultCapFor = opts.wholeRows ? () => WHOLE_ROW_CHARS : excerptCap;
  const factCapFor = () => (opts.wholeRows ? WHOLE_ROW_CHARS : MAX_INLINE_FACT_CHARS);
  const candidateFacts = origFacts.map(f => compactFact(f, factCapFor()));
  const candidateResults = origResults.slice(0, maxResults).map((r, i) => compactRes(r, resultCapFor(i)));

  // Proportionally bound library_evidence (at most 25% of maxBytes in exact UTF-8 JSON bytes)
  // so large archive excerpts or coverage notices never starve personal facts/results.
  let budgetedBase: RecallBodyLike = result;
  if (result.library_evidence && typeof result.library_evidence === 'object') {
    const libCap = Math.floor(maxBytes * 0.25);
    const bounded = boundLibraryEvidenceBundle(result.library_evidence as LibraryEvidenceBundle, libCap);
    const hasLibContent = bounded.bundle.items.length > 0
      || bounded.bundle.coverage.length > 0
      || (bounded.bundle.degraded !== undefined && bounded.bundle.degraded.length > 0);
    if (hasLibContent) {
      budgetedBase = { ...result, library_evidence: bounded.bundle };
    } else {
      const { library_evidence: _omitted, ...withoutLib } = result;
      budgetedBase = withoutLib as RecallBodyLike;
    }
  }

  // Measure fixed envelope overhead (skeleton already omits unpruned facts_groups / entity_unspecified).
  const skeleton = assembleCompactedBody(budgetedBase, origin, [], hasResults ? [] : undefined, maxBytes, caps, tokenizer);
  const avail = Math.max(0, maxBytes - utf8JsonBytes(skeleton) - 48);

  const groupSizer = result.facts_groups ? new FactGroupSizer(result) : null;
  const extraFactBytes = groupSizer ? (f: RecallFactLike) => groupSizer.marginalBytes(f) : undefined;
  const commitFact = groupSizer ? (f: RecallFactLike) => groupSizer.commit(f) : undefined;

  let keptFacts: CompactedItem<RecallFactLike>[] = [];
  let keptResults: CompactedItem<RecallResultLike>[] = [];

  if (candidateFacts.length > 0 && candidateResults.length > 0) {
    const factsTarget = Math.floor(avail * FACTS_DUAL_ARM_SHARE);
    const resultsTarget = Math.max(0, avail - factsTarget);

    const f1 = packArm(candidateFacts, origFacts, factCapFor, compactFact, factsTarget, avail, rowReserve, 0, 0, extraFactBytes, commitFact);
    keptFacts = f1.kept;
    const r1 = packArm(candidateResults, origResults, resultCapFor, compactRes, resultsTarget, avail, rowReserve, 0, 0);
    keptResults = r1.kept;

    // Bidirectional spillover of any unused arm share.
    let spill = Math.max(0, avail - f1.used - r1.used);
    if (spill > 0 && r1.nextIdx < candidateResults.length) {
      const r2 = packArm(candidateResults, origResults, resultCapFor, compactRes, spill, avail, rowReserve, r1.nextIdx, keptResults.length);
      keptResults.push(...r2.kept);
      spill = Math.max(0, spill - r2.used);
    }
    if (spill > 0 && f1.nextIdx < candidateFacts.length) {
      const f2 = packArm(candidateFacts, origFacts, factCapFor, compactFact, spill, avail, rowReserve, f1.nextIdx, keptFacts.length, extraFactBytes, commitFact);
      keptFacts.push(...f2.kept);
    }
  } else if (candidateResults.length > 0) {
    keptResults = packArm(candidateResults, origResults, resultCapFor, compactRes, avail, avail, rowReserve, 0, 0).kept;
  } else if (candidateFacts.length > 0) {
    keptFacts = packArm(candidateFacts, origFacts, factCapFor, compactFact, avail, avail, rowReserve, 0, 0, extraFactBytes, commitFact).kept;
  }

  // Exact UTF-8 JSON verification pass (including room_access headroom): trim tail rows until strictly <= maxBytes.
  const libItemCount = (body: Record<string, unknown>): number => {
    const lb = body.library_evidence as { items?: unknown[] } | undefined;
    return Array.isArray(lb?.items) ? lb.items.length : 0;
  };
  const fits = (body: Record<string, unknown>) =>
    utf8JsonBytes(body) + (keptFacts.length + keptResults.length + libItemCount(body)) * rowReserve <= maxBytes;

  const shrinkLibraryEvidence = (): boolean => {
    const cur = budgetedBase.library_evidence as LibraryEvidenceBundle | undefined;
    if (!cur || typeof cur !== 'object') return false;
    if (cur.items.length > 0) {
      const nextItems = cur.items.slice(0, -1);
      const keptGroupIds = new Set(nextItems.map((i) => i.evidence_group));
      const nextGroups = cur.groups
        .filter((g) => keptGroupIds.has(g.evidence_group))
        .map((g) => ({ ...g, item_count: nextItems.filter((i) => i.evidence_group === g.evidence_group).length }));
      budgetedBase = {
        ...budgetedBase,
        library_evidence: { ...cur, groups: nextGroups, items: nextItems, pins: nextItems.map((i) => i.pin) },
      };
      return true;
    }
    if (cur.coverage.length > 0) {
      budgetedBase = { ...budgetedBase, library_evidence: { ...cur, coverage: cur.coverage.slice(0, -1) } };
      return true;
    }
    if (cur.degraded && cur.degraded.length > 0) {
      const nextDeg = cur.degraded.slice(0, -1);
      const { degraded: _oldDeg, ...restCur } = cur;
      budgetedBase = { ...budgetedBase, library_evidence: nextDeg.length > 0 ? { ...restCur, degraded: nextDeg } : restCur };
      return true;
    }
    const { library_evidence: _drop, ...withoutLib } = budgetedBase;
    budgetedBase = withoutLib as RecallBodyLike;
    return true;
  };

  let out = assembleCompactedBody(budgetedBase, origin, keptFacts, hasResults ? keptResults : undefined, maxBytes, caps, tokenizer);
  while (!fits(out)) {
    if (shrinkLibraryEvidence()) {
      // Drop/shrink external library_evidence before sacrificing personal facts or results.
    } else if (keptResults.length > 0 && (keptFacts.length === 0 || keptResults.length >= keptFacts.length)) {
      keptResults.pop();
    } else if (keptFacts.length > 0) {
      keptFacts.pop();
    } else {
      break;
    }
    out = assembleCompactedBody(budgetedBase, origin, keptFacts, hasResults ? keptResults : undefined, maxBytes, caps, tokenizer);
  }
  if (!fits(out)) {
    return buildMinimalContinuationBody(result, origin, maxBytes, caps);
  }
  const reached = { rows: after.rows + (keptFacts.at(-1)?.at ?? -1) + 1, results: after.results + (keptResults.at(-1)?.at ?? -1) + 1 };
  const progressed = keptFacts.length + keptResults.length > 0;
  if (progressed && (reached.rows < origin.facts || reached.results < origin.results)) opts.onLeft?.(reached);
  return out;
}

/** The answer without the rows an earlier part showed. */
function enoughResults(results: readonly unknown[], enough: { results: number; bytes: number }): number {
  let n = 0;
  let bytes = 0;
  while (n < results.length && (n < enough.results || bytes + utf8JsonBytes(results[n]) <= enough.bytes)) bytes += utf8JsonBytes(results[n++]);
  return n;
}

function leftOf(answer: RecallBodyLike, after: { rows: number; results: number }): RecallBodyLike {
  const { facts_groups: _groups, entity_unspecified: _unspecified, ...rest } = answer;
  const facts = answer.facts.slice(after.rows);
  return { ...rest, facts, total: facts.length, ...(answer.results ? { results: answer.results.slice(after.results) } : {}), ...pruneFactGroups(answer, facts) };
}
