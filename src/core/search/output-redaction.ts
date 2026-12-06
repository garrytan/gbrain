import { applyRedaction, planRedaction, type RedactionPlan } from '../secret-scan.ts';
import { DEGRADED_REASONS, DEGRADED_STAGES } from '../types.ts';
import type { Operation } from '../ops/contract.ts';

export const OUTPUT_REDACTION_MAX_FIELD_CHARS = 64 * 1024;
export const OUTPUT_REDACTION_MAX_TOTAL_CHARS = 1024 * 1024;
export const OUTPUT_REDACTION_LIMIT = '<REDACTED:output_limit>';

const IDENTITY_FIELDS = new Set([
  'id', 'slug', 'source_id', 'page_id', 'chunk_id', 'message_id', 'thread_id',
  'graph_session_prefix', 'relational_seed', 'relational_path', 'superseded_by',
  'fact_id', 'entity_slug', 'from_slug', 'to_slug', 'origin_slug', 'from_source_id', 'to_source_id', 'origin_source_id',
]);
const MAX_DEPTH = 24;
const MAX_TEXT_FIELDS = 8192;
const DEGRADED_STAGE_CODES = new Set<string>(DEGRADED_STAGES);
const DEGRADED_REASON_CODES = new Set<string>(DEGRADED_REASONS);
const GUEST_STAMP = Symbol('gbrain.guest_stamp');
const SPAN_SINK = Symbol('gbrain.redaction_span_sink');
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const COMBINING_MARK_RE = /\p{M}/u;

export interface RedactionSpanEntry {
  fieldPath: string[];
  /** Exact redacted text from the start of this line through the end of this `<REDACTED:...>` marker. */
  linePrefix: string;
  secret: string;
  pattern: string;
}

export type RedactionSpanSink = Map<string, RedactionSpanEntry[]>;

/** Attach a request-local redaction span sink to an ephemeral options object without expanding its public type. */
export function attachRedactionSpanSink<T extends object>(carrier: T, sink: RedactionSpanSink): T {
  (carrier as Record<symbol, unknown>)[SPAN_SINK] = sink;
  return carrier;
}

/** Read a request-local redaction span sink attached to an options object, if any. */
export function readRedactionSpanSink(carrier: object | undefined): RedactionSpanSink | undefined {
  return carrier ? (carrier as Record<symbol, unknown>)[SPAN_SINK] as RedactionSpanSink | undefined : undefined;
}

/**
 * Registers a guest mark built by the guest stamp (guests/stamp.ts), so its `writer`, a principal id read from
 * guest_marks, passes redaction while the mark's other fields are scanned like stored text. Only a registered object
 * qualifies, by a symbol key that stored data cannot carry: a stored look-alike `guest.writer`, and a `writer` anywhere
 * else, is still redacted.
 */
export function exemptGuestWriter<T extends object>(guest: T): T {
  (guest as Record<symbol, unknown>)[GUEST_STAMP] = true;
  return guest;
}

export interface RetrievalRedactionOpts {
  /**
   * Scan every text field whole: no per-field, response or field-count
   * replacement with `<REDACTED:output_limit>`. One echo dictionary still
   * spans the response and every field is planned before any write.
   */
  uncapped?: boolean;
  /** Keys of each top-level result object copied verbatim, unscanned. */
  verbatim?: readonly string[];
  /** Optional request-local sink capturing exact per-marker redaction spans for visible-only query scrubbing. */
  spanSink?: RedactionSpanSink;
}

function rowSpanKey(row: unknown): string {
  if (!row || typeof row !== 'object') return '';
  const r = row as Record<string, unknown>;
  const del = r.delivered && typeof r.delivered === 'object' ? (r.delivered as Record<string, unknown>) : undefined;
  const delChunk = Array.isArray(del?.chunk_ids) && del.chunk_ids.length > 0 ? del.chunk_ids[0] : '';
  return [r.source_id, r.page_id, r.chunk_id, r.slug, r.fact_id, delChunk].map(v => String(v ?? '')).join('\0');
}

function extractPlanSpans(plan: RedactionPlan, fieldPath: string[]): RedactionSpanEntry[] {
  const { text, claimed, echoValues } = plan;
  if (echoValues.size === 0) return [];
  const entries = [...echoValues].sort((a, b) => b[0].length - a[0].length);
  const values = entries.map(e => e[0]);
  const patterns = entries.map(e => e[1]);
  const next = new Int32Array(values.length);
  for (let k = 0; k < values.length; k++) next[k] = text.indexOf(values[k]!);

  const out: RedactionSpanEntry[] = [];
  let lineBuf = '';
  const appendPlain = (s: string): void => {
    const nl = s.lastIndexOf('\n');
    lineBuf = nl >= 0 ? s.slice(nl + 1) : lineBuf + s;
  };
  const emitGap = (from: number, to: number): void => {
    let at = from;
    while (at < to) {
      let best = -1;
      let bestPos = to;
      for (let k = 0; k < values.length; k++) {
        let p = next[k]!;
        if (p === -1) continue;
        if (p < at) {
          p = text.indexOf(values[k]!, at);
          next[k] = p;
          if (p === -1) continue;
        }
        if (p >= bestPos || p + values[k]!.length > to) continue;
        best = k;
        bestPos = p;
      }
      if (best === -1) break;
      if (bestPos > at) appendPlain(text.slice(at, bestPos));
      const secret = values[best]!;
      const pattern = patterns[best]!;
      lineBuf += `<REDACTED:${pattern}>`;
      out.push({ fieldPath, linePrefix: lineBuf, secret, pattern });
      at = bestPos + secret.length;
    }
    if (at < to) appendPlain(text.slice(at, to));
  };

  let cur = 0;
  for (const c of claimed) {
    if (c.end <= cur) continue;
    if (c.abs > cur) emitGap(cur, c.abs);
    const raw = text.slice(c.abs, c.end);
    lineBuf += `<REDACTED:${c.pattern}>`;
    if (echoValues.has(raw)) {
      out.push({ fieldPath, linePrefix: lineBuf, secret: raw, pattern: c.pattern });
    }
    cur = c.end;
  }
  emitGap(cur, text.length);
  return out;
}

export function redactRetrievalOutput<T, M>(results: T[], meta: M, opts: RetrievalRedactionOpts = {}): { results: T[]; meta: M } {
  const echoValues = new Map<string, string>();
  const plans = new Map<string, RedactionPlan>();
  const writes: Array<() => void> = [];
  const verbatim = new Set(opts.verbatim ?? []);
  const spanSink = opts.spanSink;
  let remaining = OUTPUT_REDACTION_MAX_TOTAL_CHARS;
  let fields = 0;

  function copy(value: unknown, depth: number, path: Array<string | number>): unknown {
    if (typeof value !== 'object' || value === null) return value;
    if (value instanceof Date) return new Date(value.getTime());
    if (depth > MAX_DEPTH) return OUTPUT_REDACTION_LIMIT;
    const entries = Array.isArray(value) ? value.entries() : Object.entries(value);
    const out: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
    for (const [key, item] of entries) {
      let next: unknown;
      if (path.length === 2 && path[0] === 'results' && verbatim.has(String(key))) {
        next = item;
      } else if (key === 'writer' && typeof item === 'string' && (value as Record<symbol, unknown>)[GUEST_STAMP] === true) {
        next = item;
      } else if (IDENTITY_FIELDS.has(String(key)) && (typeof item !== 'object' || item === null ||
        (Array.isArray(item) && item.every(part => typeof part === 'string')))) {
        next = Array.isArray(item) ? [...item] : item;
      } else if (typeof item === 'string' && path[0] === 'meta' && (
        path.length === 3 && path[1] === 'degraded' && typeof path[2] === 'number' &&
          (key === 'stage' && DEGRADED_STAGE_CODES.has(item) || key === 'reason' && DEGRADED_REASON_CODES.has(item)) ||
        path.length === 2 && path[1] === 'projection_readiness' && key === 'status' &&
          ['ready', 'projection_pending', 'unknown'].includes(item)
      )) {
        next = item;
      } else if (typeof item === 'string') {
        let plan = plans.get(item);
        if (!opts.uncapped && (item.length > OUTPUT_REDACTION_MAX_FIELD_CHARS || item.length > remaining || ++fields > MAX_TEXT_FIELDS)) {
          next = OUTPUT_REDACTION_LIMIT;
        } else {
          remaining -= item.length;
          if (!plan) {
            plan = planRedaction(item, { echoValues, highEntropy: true });
            plans.set(item, plan);
          }
          const planned = plan;
          const fullPath = spanSink && path[0] === 'results' && typeof path[1] === 'number'
            ? [...path.slice(2).map(String), String(key)]
            : null;
          const rowIdx = fullPath ? (path[1] as number) : -1;
          writes.push(() => {
            Object.defineProperty(out, key, { value: applyRedaction(planned), enumerable: true, writable: true, configurable: true });
            if (spanSink && fullPath && echoValues.size > 0) {
              const spans = extractPlanSpans(planned, fullPath);
              if (spans.length > 0) {
                const rowKey = rowSpanKey(results[rowIdx]);
                const bucket = spanSink.get(rowKey);
                if (bucket) bucket.push(...spans);
                else spanSink.set(rowKey, spans);
              }
            }
          });
        }
      } else {
        next = copy(item, depth + 1, [...path, key]);
      }
      Object.defineProperty(out, key, { value: next, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }

  const output = copy({ results, meta }, 0, []) as { results: T[]; meta: M };
  for (const write of writes) write();
  return output;
}

function getFieldAtPath(obj: unknown, fieldPath: ReadonlyArray<string>): unknown {
  let cur: unknown = obj;
  for (const seg of fieldPath) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function stripVisibleSuffix(text: string): string {
  let cleaned = text;
  if (cleaned.endsWith('\n\n[…]')) cleaned = cleaned.slice(0, -5);
  else if (cleaned.endsWith('[…]')) cleaned = cleaned.slice(0, -3);
  const cutIdx = cleaned.lastIndexOf('… [truncated ');
  if (cutIdx >= 0) {
    const tail = cleaned.slice(cutIdx);
    if (!tail.includes('\n') && /^… \[truncated \d+ chars — /.test(tail)) {
      cleaned = cleaned.slice(0, cutIdx);
    }
  }
  return cleaned;
}

/**
 * Collect redacted secrets ONLY for specific `<REDACTED:...>` marker spans that
 * actually appear in the final projected `finalRows` returned to the caller.
 * Rows dropped by trust floors or budgets, held lines stripped by `dropHeldFenceRows`,
 * fields dropped by lean projection, and hidden suffixes past a mid-line snippet cut
 * never contribute.
 */
export function collectVisibleSpanEchoes(
  preProjectionRows: ReadonlyArray<unknown>,
  finalRows: ReadonlyArray<unknown>,
  spanSink?: RedactionSpanSink,
): Map<string, string> {
  const merged = new Map<string, string>();
  if (!spanSink || spanSink.size === 0) return merged;
  for (let i = 0; i < finalRows.length; i++) {
    const finalRow = finalRows[i];
    if (!finalRow || typeof finalRow !== 'object') continue;
    const preKey = i < preProjectionRows.length ? rowSpanKey(preProjectionRows[i]) : '';
    const entries = (preKey ? spanSink.get(preKey) : undefined) ?? spanSink.get(rowSpanKey(finalRow));
    if (!entries || entries.length === 0) continue;
    const fieldLinesCache = new Map<string, string[] | null>();
    for (const entry of entries) {
      const pathKey = entry.fieldPath.join('\0');
      let visLines = fieldLinesCache.get(pathKey);
      if (visLines === undefined) {
        const rawVal = getFieldAtPath(finalRow, entry.fieldPath);
        if (typeof rawVal !== 'string' || !rawVal.includes('<REDACTED:')) {
          visLines = null;
        } else {
          const val = entry.fieldPath.length === 1 && entry.fieldPath[0] === 'chunk_text'
            ? stripVisibleSuffix(rawVal)
            : rawVal;
          visLines = val.split('\n');
        }
        fieldLinesCache.set(pathKey, visLines);
      }
      if (!visLines) continue;
      if (visLines.some(line => line.startsWith(entry.linePrefix))) {
        if (!merged.has(entry.secret)) merged.set(entry.secret, entry.pattern);
      }
    }
  }
  return merged;
}

function foldCharForSecret(cp: string): string {
  return CJK_CHAR_RE.test(cp)
    ? cp.normalize('NFKC').toLowerCase()
    : cp.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

function foldStringForSecret(text: string): { folded: string; starts: number[]; ends: number[] } {
  let folded = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const cp of text) {
    const nextOffset = offset + cp.length;
    if (COMBINING_MARK_RE.test(cp) && !CJK_CHAR_RE.test(cp) && cp !== '\u3099' && cp !== '\u309a') {
      // Attach trailing combining marks to the preceding folded character's end offset.
      if (ends.length > 0) ends[ends.length - 1] = nextOffset;
      offset = nextOffset;
      continue;
    }
    const piece = foldCharForSecret(cp);
    for (let k = 0; k < piece.length; k++) {
      folded += piece[k];
      starts.push(offset);
      ends.push(nextOffset);
    }
    offset = nextOffset;
  }
  return { folded, starts, ends };
}

function scrubNormalizedSegment(seg: string, foldedEntries: ReadonlyArray<{ folded: string; pattern: string }>): string {
  if (!seg) return seg;
  const { folded, starts, ends } = foldStringForSecret(seg);
  if (!folded) return seg;
  const spans: Array<{ start: number; end: number; pattern: string }> = [];
  for (const entry of foldedEntries) {
    if (!entry.folded) continue;
    let pos = folded.indexOf(entry.folded);
    while (pos >= 0) {
      const origStart = starts[pos]!;
      const origEnd = ends[pos + entry.folded.length - 1]!;
      spans.push({ start: origStart, end: origEnd, pattern: entry.pattern });
      pos = folded.indexOf(entry.folded, pos + entry.folded.length);
    }
  }
  if (spans.length === 0) return seg;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '';
  let cur = 0;
  for (const s of spans) {
    if (s.start < cur) continue;
    out += seg.slice(cur, s.start) + `<REDACTED:${s.pattern}>`;
    cur = s.end;
  }
  return out + seg.slice(cur);
}

/**
 * Redact a caller's query text for diagnostic signals without letting the query
 * mutate row redaction. Runs query-local secret scanning with its own full echo
 * quota first, then scrubs any caller-visible row secrets in the same normalized
 * representation used by term extraction (handling case folds, `İstanbul`, Kelvin
 * sign `K`, accents, NFD combining marks, and fullwidth forms at exact offsets).
 */
export function redactQueryWithEchoValues(query: string, rowEchoValues?: ReadonlyMap<string, string>): string {
  if (!query) return '';
  if (query.length > OUTPUT_REDACTION_MAX_FIELD_CHARS) return OUTPUT_REDACTION_LIMIT;
  const qPlan = planRedaction(query, { highEntropy: true });
  let out = applyRedaction(qPlan);
  const combinedEchoes = new Map<string, string>(qPlan.echoValues);
  if (rowEchoValues) for (const [k, v] of rowEchoValues) if (!combinedEchoes.has(k)) combinedEchoes.set(k, v);
  if (combinedEchoes.size > 0) {
    const foldedEntries: Array<{ folded: string; pattern: string }> = [];
    for (const [secret, pattern] of combinedEchoes) {
      const f = foldStringForSecret(secret).folded;
      if (f) foldedEntries.push({ folded: f, pattern });
    }
    foldedEntries.sort((a, b) => b.folded.length - a.folded.length);
    if (foldedEntries.length > 0) {
      const parts = out.split(/(<REDACTED:[^>]+>)/g);
      for (let i = 0; i < parts.length; i += 2) {
        parts[i] = scrubNormalizedSegment(parts[i]!, foldedEntries);
      }
      out = parts.join('');
    }
  }
  return out;
}

/**
 * The registration-time wrapper behind `Operation.outputRedaction`: a
 * retrieval op's whole response (early returns included) passes through the
 * uncapped redactor; `localVerbatim` keys stay raw for the trusted local CLI.
 * Every other policy returns the handler unchanged.
 */
export function withOutputRedaction(op: Pick<Operation, 'handler' | 'outputRedaction'>): Operation['handler'] {
  const { handler, outputRedaction: policy } = op;
  if (policy !== 'retrieval' && !(typeof policy === 'object' && 'retrieval' in policy)) return handler;
  const localVerbatim = policy === 'retrieval' ? [] : policy.retrieval.localVerbatim;
  return async (ctx, params) => {
    const result = await handler(ctx, params);
    const redacted = redactRetrievalOutput([result], {}, { uncapped: true, verbatim: ctx.remote === false ? localVerbatim : [] }).results[0];
    // In-process side channels (symbol keys, e.g. a think answer's room evidence) survive the redaction copy; no response carries them.
    if (result && typeof result === 'object' && redacted && typeof redacted === 'object') {
      for (const key of Object.getOwnPropertySymbols(result)) (redacted as Record<symbol, unknown>)[key] = (result as Record<symbol, unknown>)[key];
    }
    return redacted;
  };
}
