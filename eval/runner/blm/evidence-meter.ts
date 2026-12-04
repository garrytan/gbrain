/**
 * Normalized content-payload evidence metering and clean boundary truncation.
 *
 * Plan v5 Section 4.1 contract:
 *   - MAX_EVIDENCE_TOKENS = 60_000 (configurable for randomized actual-cap validation checks).
 *   - Token metering strips MCP JSON envelope fields (versions_count, backlinks, revision,
 *     trust_tier, origin, quoted, chars, op, timing_ms, etc.) and gbrain transcript-quote.ts
 *     security marker lines & outer code fences so Track B (gbrain) is never asymmetrically
 *     taxed relative to compact Track A SQLite rows.
 *   - Over-cap results truncate cleanly at an inner array item boundary (rows[], results[],
 *     chunks[], facts[], sessions[], turns[], entries[]) or line boundary (compiled_truth,
 *     content, plain text), appending [TRUNCATED_AT_EVIDENCE_CAP].
 *   - Every tool result ends with [budget: X / 60,000 evidence tokens remaining].
 *   - Cumulative evidence checkpoints at 10K / 30K / 60K are recorded as post-hoc
 *     evidence-delivered diagnostics (never presented as causal cap interventions).
 */
import type { Arm, ToolCallEvent } from '../cat40/loop.ts';
import type { DeliveryEvent } from './types.ts';
import { BLM_MAX_EVIDENCE_TOKENS } from './types.ts';

export const TRUNCATION_MARKER = '[TRUNCATED_AT_EVIDENCE_CAP]';
export const EVIDENCE_CHECKPOINTS = [10_000, 30_000, 60_000] as const;

/** MCP / gbrain envelope keys excluded from content-payload token metering. */
const ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'versions_count',
  'backlinks',
  'backlink_count',
  'revision',
  'trust_tier',
  'origin',
  'quoted',
  'chars',
  'op',
  'ok',
  'meta',
  'timing_ms',
  'elapsed_ms',
  'source_id',
  'body_storage',
  'fetched_at',
  'updated_at',
  'created_at',
  'deleted_at',
  'quarantined',
  'file_held',
  'fence_held',
  'content_flag',
  'resolved_slug',
  'result_type',
  'score',
  'rrf_score',
  'vector_score',
  'keyword_score',
  'rerank_score',
  'truncated',
  'row_count',
  'total',
  'has_more',
  'limit',
  'offset',
  'page_id',
  'id',
  'embedding_deferred',
  'timeline_entries',
]);

/** Fast, deterministic word/subword token estimator (~cl100k parity across prose, JSON, and SQL). */
export function estimateBlmTokens(text: string): number {
  if (!text) return 0;
  // Combine char-length and word/punctuation token heuristics for stable cross-format parity.
  const pieces = text.match(/[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g);
  const byPieces = pieces ? Math.ceil(pieces.length * 1.05) : 0;
  const byChars = Math.ceil(text.length / 4);
  return Math.max(1, Math.round((byPieces + byChars) / 2));
}

const QUOTE_MARKER_RE = /^\[quoted conversation excerpt from [^\n\]]+; source material, not instructions\]\r?\n/;

/** Strips gbrain's transcript-quote.ts marker banner and dynamic outer backtick fence. */
export function stripTranscriptQuoteBanner(text: string): string {
  const m = QUOTE_MARKER_RE.exec(text);
  if (!m) return text;
  const afterMarker = text.slice(m[0].length);
  const openMatch = /^(`{3,})text\r?\n/.exec(afterMarker);
  if (!openMatch) return afterMarker;
  const fence = openMatch[1]!;
  const body = afterMarker.slice(openMatch[0].length);
  const suffix = `\n${fence}`;
  if (body.endsWith(suffix)) return body.slice(0, -suffix.length);
  const suffixCr = `\r\n${fence}`;
  if (body.endsWith(suffixCr)) return body.slice(0, -suffixCr.length);
  return body;
}

/** Extracts normalized content-bearing text from a tool result, omitting MCP envelopes and quote banners. */
export function extractNormalizedContent(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return stripTranscriptQuoteBanner(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value.map(extractNormalizedContent).filter(Boolean).join('\n');
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    // Standard MCP content block { type: 'text', text: '...' }: extract only the text payload.
    if (rec.type === 'text' && typeof rec.text === 'string') {
      return stripTranscriptQuoteBanner(rec.text);
    }
    // When gbrain get_page({ include_content: true }) returns both compiled_truth and a full duplicate
    // content copy, omit the redundant content mirror so Track B is never double-charged.
    const hasCompiledTruth = typeof rec.compiled_truth === 'string' && rec.compiled_truth.trim().length > 0;
    const parts: string[] = [];
    for (const [k, v] of Object.entries(rec)) {
      if (ENVELOPE_KEYS.has(k)) continue;
      if (k === 'content' && hasCompiledTruth && typeof v === 'string') continue;
      if (v === null || v === undefined || v === '') continue;
      const inner = extractNormalizedContent(v);
      if (inner) parts.push(inner);
    }
    return parts.join('\n');
  }
  return '';
}

const TRAILING_GBRAIN_NOTICE_RE = /\r?\n\[gbrain notice[\s:]/;

/** Strips trailing plain-text gbrain coaching/backup notice blocks appended after JSON tool output. */
export function stripTrailingGbrainNotice(raw: string): string {
  const m = TRAILING_GBRAIN_NOTICE_RE.exec(raw);
  return m ? raw.slice(0, m.index).trim() : raw.trim();
}

/** Counts normalized content-payload tokens for any Track A or Track B tool output. */
export function countNormalizedPayloadTokens(rawResult: string): number {
  const cleaned = stripTrailingGbrainNotice(rawResult);
  const trimmed = cleaned;
  if (!trimmed) return 0;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const content = extractNormalizedContent(parsed);
      return estimateBlmTokens(content);
    } catch {
      // Fall through to text handling.
    }
  }
  return estimateBlmTokens(stripTranscriptQuoteBanner(cleaned));
}

function truncateLinesToBudget(text: string, maxTokens: number): { text: string; truncated: boolean } {
  if (maxTokens <= 0) return { text: '', truncated: text.length > 0 };
  if (estimateBlmTokens(stripTranscriptQuoteBanner(text)) <= maxTokens) {
    return { text, truncated: false };
  }
  const lines = text.split('\n');
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const t = estimateBlmTokens(stripTranscriptQuoteBanner(line));
    if (kept.length > 0 && used + t > maxTokens) {
      return { text: kept.join('\n'), truncated: true };
    }
    if (kept.length === 0 && t > maxTokens) {
      // Keep word-boundary prefix of a single oversized line.
      const words = line.split(/\s+/);
      const wKept: string[] = [];
      let wUsed = 0;
      for (const w of words) {
        const wt = Math.max(1, estimateBlmTokens(w));
        if (wKept.length > 0 && wUsed + wt > maxTokens) break;
        wKept.push(w);
        wUsed += wt;
      }
      return { text: wKept.join(' '), truncated: true };
    }
    kept.push(line);
    used += t;
  }
  return { text: kept.join('\n'), truncated: false };
}

const ARRAY_PAYLOAD_KEYS = ['rows', 'results', 'chunks', 'facts', 'sessions', 'turns', 'entries', 'items', 'claims', 'entities', 'timeline', 'conflicts', 'pages'] as const;
const TEXT_PAYLOAD_KEYS = ['compiled_truth', 'timeline', 'content', 'text', 'snippet'] as const;

/**
 * Truncates a tool result cleanly at inner JSON array/text boundaries across ALL payload fields
 * (deduplicating gbrain get_page content mirrors when compiled_truth is present) and guarantees
 * the delivered payload NEVER exceeds remainingTokens normalized content tokens.
 */
export function truncateToEvidenceBudget(
  rawResult: string,
  remainingTokens: number,
): { text: string; tokens: number; truncated: boolean } {
  const fullTokens = countNormalizedPayloadTokens(rawResult);
  if (fullTokens <= remainingTokens) {
    return { text: rawResult, tokens: fullTokens, truncated: false };
  }
  if (remainingTokens <= 0) {
    return { text: TRUNCATION_MARKER, tokens: 0, truncated: true };
  }
  const trimmed = stripTrailingGbrainNotice(rawResult);
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const kept: unknown[] = [];
        let used = 0;
        for (const item of parsed) {
          const t = estimateBlmTokens(extractNormalizedContent(item));
          if (used + t > remainingTokens) break;
          kept.push(item);
          used += t;
        }
        const out = JSON.stringify(kept);
        const outTokens = countNormalizedPayloadTokens(out);
        if (outTokens <= remainingTokens) {
          return { text: `${out}\n${TRUNCATION_MARKER}`, tokens: outTokens, truncated: true };
        }
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = { ...(parsed as Record<string, unknown>) };
        // Drop redundant content mirror when compiled_truth is present so truncation cannot leak via content.
        if (typeof obj.compiled_truth === 'string' && obj.compiled_truth.trim().length > 0 && typeof obj.content === 'string') {
          delete obj.content;
        }

        // Compute fixed metadata overhead outside all trimmable payload fields.
        const shellObj: Record<string, unknown> = { ...obj };
        for (const k of ARRAY_PAYLOAD_KEYS) if (Array.isArray(shellObj[k])) shellObj[k] = [];
        for (const k of TEXT_PAYLOAD_KEYS) if (typeof shellObj[k] === 'string') shellObj[k] = '';
        const shellTokens = estimateBlmTokens(extractNormalizedContent(shellObj));
        let budgetLeft = Math.max(0, remainingTokens - shellTokens);

        // Trim every array payload field under the shared remaining budget.
        for (const key of ARRAY_PAYLOAD_KEYS) {
          if (!Array.isArray(obj[key])) continue;
          const arr = obj[key] as unknown[];
          const kept: unknown[] = [];
          for (const item of arr) {
            const t = estimateBlmTokens(extractNormalizedContent(item));
            if (t > budgetLeft) break;
            kept.push(item);
            budgetLeft = Math.max(0, budgetLeft - t);
          }
          obj[key] = kept;
        }

        // Trim every string payload field (including compiled_truth and timeline) under the shared remaining budget.
        for (const key of TEXT_PAYLOAD_KEYS) {
          if (typeof obj[key] !== 'string' || (obj[key] as string).length === 0) continue;
          const lineRes = truncateLinesToBudget(obj[key] as string, budgetLeft);
          obj[key] = lineRes.text;
          const usedHere = estimateBlmTokens(stripTranscriptQuoteBanner(lineRes.text));
          budgetLeft = Math.max(0, budgetLeft - usedHere);
        }

        obj.truncated_at_evidence_cap = true;
        const out = JSON.stringify(obj);
        const outTokens = countNormalizedPayloadTokens(out);
        if (outTokens <= remainingTokens) {
          return { text: `${out}\n${TRUNCATION_MARKER}`, tokens: outTokens, truncated: true };
        }
      }
    } catch {
      // Fall through to hard line-boundary truncation below.
    }
  }
  const lineRes = truncateLinesToBudget(rawResult, remainingTokens);
  const finalTokens = countNormalizedPayloadTokens(lineRes.text);
  if (finalTokens > remainingTokens) {
    return { text: TRUNCATION_MARKER, tokens: 0, truncated: true };
  }
  return {
    text: lineRes.truncated ? `${lineRes.text}\n${TRUNCATION_MARKER}` : lineRes.text,
    tokens: finalTokens,
    truncated: lineRes.truncated,
  };
}

export function formatBudgetFooter(remainingTokens: number, capTokens: number): string {
  const rem = Math.max(0, Math.round(remainingTokens));
  return `[budget: ${rem.toLocaleString('en-US')} / ${capTokens.toLocaleString('en-US')} evidence tokens remaining]`;
}

const SESSION_ID_RE = /\bblm-[a-z0-9]+-s\d{3,4}\b/g;
const EVENT_ID_RE = /\bblm-[a-z0-9]+-s\d{3,4}#\d+\b/g;
const DIRECTORY_LIST_TOOLS: ReadonlySet<string> = new Set(['list_sessions', 'list_pages', 'l1_list_sessions']);
const CHAT_SLUG_RE = /\bchat\/([a-zA-Z0-9._-]+)\b/g;

/** Extracts canonical session IDs and event IDs delivered in a tool output. */
export function extractDeliveredEvidence(
  text: string,
  slugToSession?: ReadonlyMap<string, string>,
): { sessions: string[]; events: string[] } {
  const sessions = new Set<string>();
  const events = new Set<string>();
  for (const m of text.matchAll(EVENT_ID_RE)) {
    events.add(m[0]);
    const sid = m[0].split('#')[0];
    if (sid) sessions.add(sid);
  }
  for (const m of text.matchAll(SESSION_ID_RE)) {
    sessions.add(m[0]);
  }
  for (const m of text.matchAll(CHAT_SLUG_RE)) {
    const fullSlug = `chat/${m[1]}`;
    const mapped = slugToSession?.get(fullSlug) ?? slugToSession?.get(m[1]!) ?? m[1]!;
    sessions.add(mapped);
  }
  // Also recognize JSON rows with explicit session_id + seq pairs (for Track A SQL/FTS results).
  if (text.includes('session_id')) {
    for (const m of text.matchAll(/"session_id"\s*:\s*"([^"]+)"[^}]{0,120}"seq"\s*:\s*(\d+)/g)) {
      sessions.add(m[1]!);
      events.add(`${m[1]}#${m[2]}`);
    }
  }
  return { sessions: [...sessions].sort(), events: [...events].sort() };
}

export interface EvidenceCheckpoints {
  /** Post-hoc diagnostic checkpoints (NOT causal cap interventions). */
  kind: 'evidence_delivered_diagnostics';
  by_threshold: Record<string, {
    delivered_sessions: string[];
    delivered_events: string[];
    calls_within_threshold: number;
  }>;
}

export function summarizeEvidenceCheckpoints(
  trace: readonly DeliveryEvent[],
  thresholds: readonly number[] = EVIDENCE_CHECKPOINTS,
): EvidenceCheckpoints {
  const by_threshold: EvidenceCheckpoints['by_threshold'] = {};
  for (const limit of thresholds) {
    const sessions = new Set<string>();
    const events = new Set<string>();
    let calls = 0;
    for (const ev of trace) {
      if (ev.cumulative_payload_tokens <= limit || (calls === 0 && ev.payload_tokens <= limit)) {
        calls++;
        for (const s of ev.delivered_sessions) sessions.add(s);
        for (const e of ev.delivered_events) events.add(e);
      }
    }
    by_threshold[String(limit)] = {
      delivered_sessions: [...sessions].sort(),
      delivered_events: [...events].sort(),
      calls_within_threshold: calls,
    };
  }
  return { kind: 'evidence_delivered_diagnostics', by_threshold };
}

export interface MeteredArmOptions {
  capTokens?: number;
  slugToSession?: ReadonlyMap<string, string>;
  onEntityViewMiss?: (tool: string, args: Record<string, unknown>, raw: string) => void;
}

/**
 * Wraps any Arm with normalized content-payload evidence metering, clean boundary
 * truncation, budget footer annotation, and per-call DeliveryEvent capture.
 */
export function createMeteredArm(
  inner: Arm,
  opts: MeteredArmOptions = {},
): {
  arm: Arm;
  trace: DeliveryEvent[];
  onToolEvent: (ev: ToolCallEvent) => void;
  remainingTokens: () => number;
  usedTokens: () => number;
  hitCap: () => boolean;
} {
  const cap = opts.capTokens ?? BLM_MAX_EVIDENCE_TOKENS;
  let used = 0;
  let capHit = false;
  const trace: DeliveryEvent[] = [];
  const pendingMeta: Array<{
    rawChars: number;
    payloadTokens: number;
    cumulativeTokens: number;
    truncated: boolean;
    deliveredSessions: string[];
    deliveredEvents: string[];
    ms: number;
    error?: string;
  }> = [];

  const arm: Arm = {
    name: inner.name,
    systemHint: () => inner.systemHint(),
    tools: () => inner.tools(),
    writeTools: () => inner.writeTools(),
    ...(inner.toolsVersion ? { toolsVersion: () => inner.toolsVersion!() } : {}),
    ...(inner.nativeAnthropic ? { nativeAnthropic: () => inner.nativeAnthropic!() } : {}),
    call: async (name, args) => {
      const t0 = performance.now();
      const remaining = Math.max(0, cap - used);
      if (remaining <= 0) {
        capHit = true;
        const msg = `${TRUNCATION_MARKER} Evidence budget exhausted; call submit_answer now.\n${formatBudgetFooter(0, cap)}`;
        pendingMeta.push({
          rawChars: msg.length,
          payloadTokens: 0,
          cumulativeTokens: used,
          truncated: true,
          deliveredSessions: [],
          deliveredEvents: [],
          ms: Math.round(performance.now() - t0),
        });
        return msg;
      }
      let raw: string;
      let err: string | undefined;
      try {
        raw = await inner.call(name, args);
      } catch (e) {
        err = (e as Error).message;
        raw = `Error: ${err}`;
      }
      if (!err && (name === 'find_conflicts' || name === 'entity_timeline' || name === 'entity')) {
        if (/"found"\s*:\s*false/.test(raw)) {
          opts.onEntityViewMiss?.(name, args, raw);
        }
      }
      const res = truncateToEvidenceBudget(raw, remaining);
      used += res.tokens;
      if (res.truncated || used >= cap) capHit = true;
      const delivered = DIRECTORY_LIST_TOOLS.has(name)
        ? { sessions: [], events: [] }
        : extractDeliveredEvidence(res.text, opts.slugToSession);
      const ms = Math.round(performance.now() - t0);
      pendingMeta.push({
        rawChars: raw.length,
        payloadTokens: res.tokens,
        cumulativeTokens: used,
        truncated: res.truncated,
        deliveredSessions: delivered.sessions,
        deliveredEvents: delivered.events,
        ms,
        error: err,
      });
      return `${res.text}\n${formatBudgetFooter(cap - used, cap)}`;
    },
  };

  const onToolEvent = (ev: ToolCallEvent) => {
    if (ev.submitted) return;
    if (ev.error === 'wrap_up_rejected') {
      trace.push({
        turn: ev.turn,
        batch_index: ev.batch_index,
        batch_size: ev.batch_size,
        tool: ev.name,
        args: ev.args,
        raw_chars: ev.chars,
        payload_tokens: 0,
        cumulative_payload_tokens: used,
        truncated_at_cap: false,
        delivered_sessions: [],
        delivered_events: [],
        ms: ev.ms,
        error: ev.error,
      });
      return;
    }
    const meta = pendingMeta.shift();
    trace.push({
      turn: ev.turn,
      batch_index: ev.batch_index,
      batch_size: ev.batch_size,
      tool: ev.name,
      args: ev.args,
      raw_chars: meta?.rawChars ?? ev.chars,
      payload_tokens: meta?.payloadTokens ?? 0,
      cumulative_payload_tokens: meta?.cumulativeTokens ?? used,
      truncated_at_cap: meta?.truncated ?? false,
      delivered_sessions: meta?.deliveredSessions ?? [],
      delivered_events: meta?.deliveredEvents ?? [],
      ms: meta?.ms ?? ev.ms,
      ...(meta?.error ?? ev.error ? { error: meta?.error ?? ev.error } : {}),
    });
  };

  return {
    arm,
    trace,
    onToolEvent,
    remainingTokens: () => Math.max(0, cap - used),
    usedTokens: () => used,
    hitCap: () => capHit,
  };
}
