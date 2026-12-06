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
const ROW_ECHOES = Symbol('gbrain.row_echoes');

interface RowEchoRecord {
  titleEchoes: Map<string, string>;
  subjectEchoes: Map<string, string>;
  lines: Array<{ redacted: string; echoes: Map<string, string> }>;
}

function setRowEchoes(target: object, rec: RowEchoRecord): void {
  Object.defineProperty(target, ROW_ECHOES, { value: rec, enumerable: false, configurable: true });
}

/** Copy per-row redaction echo provenance onto a rebuilt result object (non-enumerable, never serialized). */
export function copyRowEchoes<T extends object>(from: unknown, into: T): T {
  const rec = from && typeof from === 'object' ? (from as Record<symbol, unknown>)[ROW_ECHOES] as RowEchoRecord | undefined : undefined;
  if (rec) setRowEchoes(into, rec);
  return into;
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
  attachRowEchoRecords(results, output.results, echoValues);
  return output;
}

function matchingEchoesIn(text: string, echoValues: ReadonlyMap<string, string>): Map<string, string> {
  const hit = new Map<string, string>();
  for (const [val, pat] of echoValues) if (text.includes(val)) hit.set(val, pat);
  return hit;
}

function attachRowEchoRecords(origRows: ReadonlyArray<unknown>, outRows: ReadonlyArray<unknown>, echoValues: ReadonlyMap<string, string>): void {
  for (let i = 0; i < outRows.length; i++) {
    const orig = origRows[i];
    const out = outRows[i];
    if (!orig || typeof orig !== 'object' || !out || typeof out !== 'object') continue;
    const prev = (orig as Record<symbol, unknown>)[ROW_ECHOES] as RowEchoRecord | undefined;
    if (echoValues.size === 0) {
      if (prev) setRowEchoes(out, prev);
      continue;
    }
    const origRec = orig as Record<string, unknown>;
    const outRec = out as Record<string, unknown>;
    const titleEchoes = new Map(prev?.titleEchoes);
    if (typeof origRec.title === 'string' && typeof outRec.title === 'string' && origRec.title !== outRec.title && outRec.title !== OUTPUT_REDACTION_LIMIT) {
      for (const [k, v] of matchingEchoesIn(origRec.title, echoValues)) titleEchoes.set(k, v);
    }
    const subjectEchoes = new Map(prev?.subjectEchoes);
    if (typeof origRec.source_subject === 'string' && typeof outRec.source_subject === 'string' && origRec.source_subject !== outRec.source_subject && outRec.source_subject !== OUTPUT_REDACTION_LIMIT) {
      for (const [k, v] of matchingEchoesIn(origRec.source_subject, echoValues)) subjectEchoes.set(k, v);
    }
    const lines: RowEchoRecord['lines'] = prev ? [...prev.lines] : [];
    if (typeof origRec.chunk_text === 'string' && typeof outRec.chunk_text === 'string' && origRec.chunk_text !== outRec.chunk_text && outRec.chunk_text !== OUTPUT_REDACTION_LIMIT) {
      const origLines = origRec.chunk_text.split('\n');
      const redLines = outRec.chunk_text.split('\n');
      if (origLines.length === redLines.length) {
        for (let ln = 0; ln < origLines.length; ln++) {
          if (origLines[ln] === redLines[ln]) continue;
          const hits = matchingEchoesIn(origLines[ln]!, echoValues);
          if (hits.size > 0) lines.push({ redacted: redLines[ln]!, echoes: hits });
        }
      } else {
        const hits = matchingEchoesIn(origRec.chunk_text, echoValues);
        if (hits.size > 0) lines.push({ redacted: outRec.chunk_text, echoes: hits });
      }
    }
    if (titleEchoes.size > 0 || subjectEchoes.size > 0 || lines.length > 0) {
      setRowEchoes(out, { titleEchoes, subjectEchoes, lines });
    }
  }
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
 * Collect redacted echo values ONLY from the final caller-visible rows and lines
 * that actually survived trust-floor filtering, held-line stripping, and snippet/budget
 * caps. Withheld rows or stripped held lines never contribute to query diagnostics.
 */
function rowEchoIdentity(row: Record<string, unknown>): string {
  return String(row.source_id ?? '') + '\0' + String(row.page_id ?? '') + '\0' + String(row.chunk_id ?? '') + '\0' + String(row.slug ?? '');
}

export function collectVisibleRowEchoes(visibleRows: ReadonlyArray<unknown>, sourceRows?: ReadonlyArray<unknown>): Map<string, string> {
  const merged = new Map<string, string>();
  let srcCursor = 0;
  const findRecord = (row: object): RowEchoRecord | undefined => {
    const direct = (row as Record<symbol, unknown>)[ROW_ECHOES] as RowEchoRecord | undefined;
    if (direct || !sourceRows) return direct;
    const id = rowEchoIdentity(row as Record<string, unknown>);
    const visChunk = typeof (row as Record<string, unknown>).chunk_text === 'string'
      ? stripVisibleSuffix((row as Record<string, unknown>).chunk_text as string) : undefined;
    for (let i = srcCursor; i < sourceRows.length; i++) {
      const s = sourceRows[i];
      if (!s || typeof s !== 'object') continue;
      const sRec = s as Record<string, unknown>;
      const sameChunk = visChunk === undefined || typeof sRec.chunk_text !== 'string' || sRec.chunk_text.startsWith(visChunk);
      if (s === row || (rowEchoIdentity(sRec) === id && sameChunk)) {
        srcCursor = i + 1;
        return (s as Record<symbol, unknown>)[ROW_ECHOES] as RowEchoRecord | undefined;
      }
    }
    return undefined;
  };
  for (const row of visibleRows) {
    if (!row || typeof row !== 'object') continue;
    const rec = findRecord(row);
    if (!rec) continue;
    const r = row as Record<string, unknown>;
    if (rec.titleEchoes.size > 0 && typeof r.title === 'string' && r.title.includes('<REDACTED:')) {
      for (const [k, v] of rec.titleEchoes) if (!merged.has(k)) merged.set(k, v);
    }
    if (rec.subjectEchoes.size > 0 && typeof r.source_subject === 'string' && r.source_subject.includes('<REDACTED:')) {
      for (const [k, v] of rec.subjectEchoes) if (!merged.has(k)) merged.set(k, v);
    }
    if (rec.lines.length > 0 && typeof r.chunk_text === 'string' && r.chunk_text.includes('<REDACTED:')) {
      const visibleText = stripVisibleSuffix(r.chunk_text);
      const visLines = visibleText.split('\n');
      const lineSet = new Set(visLines);
      const lastLine = visLines[visLines.length - 1] ?? '';
      const lastHasRedacted = lastLine.includes('<REDACTED:');
      for (const entry of rec.lines) {
        const visible = lineSet.has(entry.redacted)
          || (lastHasRedacted && entry.redacted.startsWith(lastLine))
          || (entry.redacted.includes('\n') && (visibleText.includes(entry.redacted) || (visibleText.includes('<REDACTED:') && entry.redacted.startsWith(visibleText))));
        if (!visible) continue;
        for (const [k, v] of entry.echoes) if (!merged.has(k)) merged.set(k, v);
      }
    }
  }
  return merged;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redact a caller's query text for diagnostic signals without letting the query
 * mutate row redaction. Runs query-local secret scanning with its own full echo
 * quota first, then scrubs any caller-visible row echoes case-insensitively at
 * exact original offsets (safe with Unicode length-changing case folds).
 */
export function redactQueryWithEchoValues(query: string, rowEchoValues?: ReadonlyMap<string, string>): string {
  if (!query) return '';
  if (query.length > OUTPUT_REDACTION_MAX_FIELD_CHARS) return OUTPUT_REDACTION_LIMIT;
  let out = applyRedaction(planRedaction(query, { highEntropy: true }));
  if (rowEchoValues && rowEchoValues.size > 0) {
    const entries = [...rowEchoValues].sort((a, b) => b[0].length - a[0].length);
    for (const [secret, pattern] of entries) {
      if (!secret) continue;
      const re = new RegExp(escapeRegex(secret), 'gi');
      const marker = '<REDACTED:' + pattern + '>';
      const parts = out.split(/(<REDACTED:[^>]+>)/g);
      for (let i = 0; i < parts.length; i += 2) {
        parts[i] = parts[i]!.replace(re, () => marker);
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
