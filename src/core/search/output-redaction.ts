import { applyRedaction, planRedaction, TRANSCRIPT_LANE_SCAN_OPTS, type RedactionPlan } from '../secret-scan.ts';
import { hidesSavedCredentials } from '../shown-text.ts';
import { copyDeliveredLineMeta } from '../line-anchors.ts';
import { DEGRADED_REASONS, DEGRADED_STAGES } from '../types.ts';
import type { Operation } from '../ops/contract.ts';
import { appliesRemoteReadPolicy } from './private-visibility.ts';

export const OUTPUT_REDACTION_MAX_FIELD_CHARS = 64 * 1024;
export const OUTPUT_REDACTION_MAX_TOTAL_CHARS = 1024 * 1024;
export const OUTPUT_REDACTION_LIMIT = '<REDACTED:output_limit>';

const IDENTITY_FIELDS = new Set([
  'id', 'slug', 'source_id', 'page_id', 'chunk_id', 'message_id', 'thread_id',
  'graph_session_prefix', 'relational_seed', 'relational_path', 'superseded_by',
  'fact_id', 'entity_slug', 'from_slug', 'to_slug', 'origin_slug', 'from_source_id', 'to_source_id', 'origin_source_id',
]);
/**
 * Keys whose text GBrain writes about its own work (a provider's error, a failed step), not text someone saved. It can
 * hold a key GBrain uses itself, so it's scanned whatever secrets.on_write says. Frontmatter is the page's own text.
 */
const DIAGNOSTIC_KEY_RE = /^(?:(?:\w+_)?(?:errors?|warnings?|failures?)|(?:error|failure|failed|fallback|disabled)_\w+)$/i;
const MAX_DEPTH = 24;
const MAX_TEXT_FIELDS = 8192;
const DEGRADED_STAGE_CODES = new Set<string>(DEGRADED_STAGES);
const DEGRADED_REASON_CODES = new Set<string>(DEGRADED_REASONS);
const GUEST_STAMP = Symbol('gbrain.guest_stamp');
const MAX_REDACTION_MARKER_CHARS = 96;
const REDACTED_MARKER_TEST_RE = /<REDACTED:[A-Za-z0-9_-]{1,64}(?::ss_[0-9a-f]{12})?>/;
const REDACTED_MARKER_AT_START_RE = /^<REDACTED:[A-Za-z0-9_-]{1,64}(?::ss_[0-9a-f]{12})?>/;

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

/**
 * Copies a response. With `secrets.on_write` on it hides credentials in every text field; by default people's text
 * comes back as it was saved, whole, and only GBrain's own error and warning text is scanned.
 */
export function redactRetrievalOutput<T, M>(results: T[], meta: M, opts: RetrievalRedactionOpts = {}): { results: T[]; meta: M } {
  const echoValues = new Map<string, string>();
  const plans = new Map<string, RedactionPlan>();
  const writes: Array<() => void> = [];
  const verbatim = new Set(opts.verbatim ?? []);
  const hide = hidesSavedCredentials();
  let remaining = OUTPUT_REDACTION_MAX_TOTAL_CHARS;
  let fields = 0;

  function copy(value: unknown, depth: number, path: Array<string | number>, diagnostic = false): unknown {
    if (typeof value !== 'object' || value === null) return value;
    if (value instanceof Date) return new Date(value.getTime());
    if (depth > MAX_DEPTH) return OUTPUT_REDACTION_LIMIT;
    const entries = Array.isArray(value) ? value.entries() : Object.entries(value);
    const out: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
    for (const [key, item] of entries) {
      let next: unknown;
      const own = !hide && (diagnostic || (DIAGNOSTIC_KEY_RE.test(String(key)) && !path.includes('frontmatter')));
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
      } else if (typeof item === 'string' && !hide && !own) {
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
        next = copy(item, depth + 1, [...path, key], own);
      }
      Object.defineProperty(out, key, { value: next, enumerable: true, writable: true, configurable: true });
    }
    copyDeliveredLineMeta(value, out);
    return out;
  }

  const output = copy({ results, meta }, 0, []) as { results: T[]; meta: M };
  for (const write of writes) write();
  return output;
}

/**
 * Keep valid bounded `<REDACTED:...>` markers atomic when slicing text for snippet
 * or token-budget caps. Scans only a bounded window around `cut` (O(1) time).
 */
export function atomicRedactionSplit(text: string, cut: number, opts: { keepLeading?: boolean } = {}): number {
  if (cut <= 0 || cut >= text.length) return cut;
  const searchStart = Math.max(0, cut - MAX_REDACTION_MARKER_CHARS);
  const window = text.slice(searchStart, Math.min(text.length, cut + MAX_REDACTION_MARKER_CHARS));
  const relCut = cut - searchStart;
  let rel = window.indexOf('<REDACTED:');
  while (rel >= 0 && rel < relCut) {
    const m = REDACTED_MARKER_AT_START_RE.exec(window.slice(rel));
    if (m) {
      const relEnd = rel + m[0].length;
      if (relEnd > relCut) return searchStart + rel === 0 && opts.keepLeading ? searchStart + relEnd : searchStart + rel;
      rel = window.indexOf('<REDACTED:', relEnd);
    } else {
      rel = window.indexOf('<REDACTED:', rel + 10);
    }
  }
  return cut;
}

/** True when any string leaf in a finalized caller-visible response carries a valid `<REDACTED:...>` marker. */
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

/**
 * Validate a caller's query independently of row redaction (zero shared echo
 * state with result rows). Fails closed (returns empty string, suppressing
 * `term_evidence`) whenever the query exceeds the scan cap or, with
 * `secrets.on_write` on, contains any recognized credential, API key, secret
 * URL, or labeled password/passphrase.
 */
export function redactQueryForDiagnostics(query: string): string {
  if (!query || query.length > OUTPUT_REDACTION_MAX_FIELD_CHARS) return '';
  const nfc = query.normalize('NFC');
  if (nfc.length > OUTPUT_REDACTION_MAX_FIELD_CHARS) return '';
  if (!hidesSavedCredentials()) return nfc;
  const plan = planRedaction(nfc, TRANSCRIPT_LANE_SCAN_OPTS);
  return plan.claimed.length > 0 ? '' : nfc;
}

/**
 * The registration-time wrapper behind `Operation.outputRedaction`: a
 * retrieval op's whole response (early returns included) passes through the
 * uncapped `redactRetrievalOutput`; `localVerbatim` keys stay raw for the trusted local CLI.
 * Every other policy returns the handler unchanged.
 */
export function withOutputRedaction(op: Pick<Operation, 'handler' | 'outputRedaction'>): Operation['handler'] {
  const { handler, outputRedaction: policy } = op;
  if (policy !== 'retrieval' && !(typeof policy === 'object' && 'retrieval' in policy)) return handler;
  const localVerbatim = policy === 'retrieval' ? [] : policy.retrieval.localVerbatim;
  return async (ctx, params) => {
    const result = await handler(ctx, params);
    const redacted = redactRetrievalOutput([result], {}, { uncapped: true, verbatim: !appliesRemoteReadPolicy(ctx.remote) ? localVerbatim : [] }).results[0];
    // In-process side channels (symbol keys, e.g. a think answer's room evidence) survive the redaction copy; no response carries them.
    if (result && typeof result === 'object' && redacted && typeof redacted === 'object') {
      for (const key of Object.getOwnPropertySymbols(result)) (redacted as Record<symbol, unknown>)[key] = (result as Record<symbol, unknown>)[key];
    }
    return redacted;
  };
}
