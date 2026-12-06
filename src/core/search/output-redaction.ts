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
const REDACTED_MARKER_TEST_RE = /<REDACTED:[^>]+>/;
const LATIN_GRAPHEME_RE = /^[\p{Script=Latin}\p{N}\p{M}]+$/u;
const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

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
}

export function redactRetrievalOutput<T, M>(results: T[], meta: M, opts: RetrievalRedactionOpts = {}): { results: T[]; meta: M } {
  const echoValues = new Map<string, string>();
  const plans = new Map<string, RedactionPlan>();
  const writes: Array<() => void> = [];
  const verbatim = new Set(opts.verbatim ?? []);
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
          writes.push(() => {
            Object.defineProperty(out, key, { value: applyRedaction(planned), enumerable: true, writable: true, configurable: true });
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

/** Keep `<REDACTED:...>` markers atomic when slicing text for snippet or token-budget caps. */
export function atomicRedactionSplit(text: string, cut: number, opts: { keepLeading?: boolean } = {}): number {
  if (cut <= 0 || cut >= text.length) return cut;
  const open = text.lastIndexOf('<REDACTED:', cut - 1);
  if (open < 0) return cut;
  const close = text.indexOf('>', open + 10);
  if (close <= open + 10 || close < cut) return cut;
  return open === 0 && opts.keepLeading ? close + 1 : open;
}

/** True when any string leaf in a finalized caller-visible response carries a `<REDACTED:...>` marker. */
export function hasRedactionMarker(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return REDACTED_MARKER_TEST_RE.test(value);
  if (typeof value !== 'object' || value === null) return false;
  if (depth > MAX_DEPTH) return true;
  if (Array.isArray(value)) return value.some(item => hasRedactionMarker(item, depth + 1));
  for (const item of Object.values(value)) {
    if (hasRedactionMarker(item, depth + 1)) return true;
  }
  return false;
}

function foldGraphemeForSecret(grapheme: string): string {
  const nfc = grapheme.normalize('NFC');
  return LATIN_GRAPHEME_RE.test(nfc)
    ? nfc.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    : nfc.normalize('NFKC').toLowerCase();
}

function foldSequenceForSecret(text: string): { folded: string; starts: number[]; ends: number[] } {
  let folded = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (const { segment, index } of GRAPHEME_SEGMENTER.segment(text)) {
    const piece = foldGraphemeForSecret(segment);
    const end = index + segment.length;
    for (let k = 0; k < piece.length; k++) {
      folded += piece[k];
      starts.push(index);
      ends.push(end);
    }
  }
  return { folded, starts, ends };
}

function scrubQueryNormalizedEchoes(text: string, echoValues: ReadonlyMap<string, string>): string {
  if (echoValues.size === 0) return text;
  const foldedEntries: Array<{ folded: string; pattern: string }> = [];
  for (const [secret, pattern] of echoValues) {
    const f = foldSequenceForSecret(secret).folded;
    if (f) foldedEntries.push({ folded: f, pattern });
  }
  foldedEntries.sort((a, b) => b.folded.length - a.folded.length);
  if (foldedEntries.length === 0) return text;
  const parts = text.split(/(<REDACTED:[^>]+>)/g);
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i]!;
    if (!seg) continue;
    const { folded, starts, ends } = foldSequenceForSecret(seg);
    if (!folded) continue;
    const spans: Array<{ start: number; end: number; pattern: string }> = [];
    for (const entry of foldedEntries) {
      let pos = folded.indexOf(entry.folded);
      while (pos >= 0) {
        spans.push({ start: starts[pos]!, end: ends[pos + entry.folded.length - 1]!, pattern: entry.pattern });
        pos = folded.indexOf(entry.folded, pos + entry.folded.length);
      }
    }
    if (spans.length === 0) continue;
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    let rebuilt = '';
    let cur = 0;
    for (const s of spans) {
      if (s.start < cur) continue;
      rebuilt += seg.slice(cur, s.start) + `<REDACTED:${s.pattern}>`;
      cur = s.end;
    }
    parts[i] = rebuilt + seg.slice(cur);
  }
  return parts.join('');
}

/**
 * Redact a caller's query text independently of row redaction (zero shared echo
 * state with result rows). Runs NFC normalization first so decomposed Hangul/Latin
 * sequences match consistently with term extraction, then scrubs both direct
 * matches and normalized/Unicode-equivalent repeats of query-local secrets.
 */
export function redactQueryForDiagnostics(query: string): string {
  if (!query) return '';
  if (query.length > OUTPUT_REDACTION_MAX_FIELD_CHARS) return OUTPUT_REDACTION_LIMIT;
  const nfc = query.normalize('NFC');
  if (nfc.length > OUTPUT_REDACTION_MAX_FIELD_CHARS) return OUTPUT_REDACTION_LIMIT;
  const plan = planRedaction(nfc, { highEntropy: true, labeledCredentials: true });
  return scrubQueryNormalizedEchoes(applyRedaction(plan), plan.echoValues);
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
