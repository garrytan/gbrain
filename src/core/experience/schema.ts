/**
 * ObservableExperienceEventV1 — portable local experience event contract.
 *
 * Strictly enforces the Permitted Observable Boundary:
 *   - zero hidden reasoning or internal prompts
 *   - citation-only stubs for GBrain read-tool outputs
 *   - top-level non-executable envelope (no command/cmd/script/exec/shell/instructions)
 *   - untrusted: true + prompt-injection neutralization on every read surface
 */


export const EXPERIENCE_SCHEMA_VERSION = 'observable-experience/v1' as const;
export const EXPERIENCE_BUNDLE_VERSION = 'observable-experience-bundle/v1' as const;
export const EXPERIENCE_META_VERSION = 'observable-experience-meta/v1' as const;
export const EXPERIENCE_PURGE_LEDGER_VERSION = 'experience-purge-ledger/v1' as const;

export const EXPERIENCE_HARNESSES = [
  'openclaw',
  'claude-code',
  'codex',
  'capy',
  'hermes',
  'opencode',
  'muse-code',
  'grok-bot',
] as const;
export type ExperienceHarness = (typeof EXPERIENCE_HARNESSES)[number];

export const V1_EXECUTED_HARNESSES: ReadonlySet<ExperienceHarness> = new Set([
  'openclaw',
  'claude-code',
  'codex',
  'capy',
]);

export const CONTRACT_CONFORMANCE_HARNESSES: ReadonlySet<ExperienceHarness> = new Set([
  'hermes',
  'opencode',
  'muse-code',
  'grok-bot',
]);

export const EXPERIENCE_EVENT_KINDS = [
  'user_message',
  'assistant_message',
  'exposed_explanation',
  'tool_call',
  'tool_result',
  'artifact_ref',
  'retry_marker',
  'gap_marker',
] as const;
export type ExperienceEventKind = (typeof EXPERIENCE_EVENT_KINDS)[number];

export const GAP_MARKER_REASONS = [
  'fifo_eviction',
  'reset_eviction',
  'rotation',
  'crash_incomplete',
  'cold_storage_missing',
  'size_cap',
  'api_omitted',
  'unobserved_window',
  'redaction_quarantined',
] as const;
export type GapMarkerReason = (typeof GAP_MARKER_REASONS)[number];
export const GAP_MARKER_REASON_SET: ReadonlySet<string> = new Set(GAP_MARKER_REASONS);

export const EXPERIENCE_MISSING_MARKERS = [
  'exit_status_omitted_by_harness',
  'ok_flag_omitted_by_harness',
  'capy_tool_io_bounded',
  'compact_boundary',
  'compaction_boundary',
  'synthetic_contract_live_harness_unverified',
  ...GAP_MARKER_REASONS,
] as const;
export const EXPERIENCE_MISSING_MARKER_SET: ReadonlySet<string> = new Set(EXPERIENCE_MISSING_MARKERS);

export type ExperienceCitationRedactedReason = 'brain_memory_reference_only' | 'secret_reveal_redacted';
const CITATION_REDACTED_REASONS: ReadonlySet<string> = new Set(['brain_memory_reference_only', 'secret_reveal_redacted']);

export interface ExperienceCitationStub {
  slug: string;
  source_id: string;
  content_hash: string | null;
  chunk_id: string | null;
  redacted_reason: ExperienceCitationRedactedReason;
}

export interface ExperienceArtifactRef {
  path_rel: string;
  sha256: string;
  bytes: number;
  commit_sha?: string;
  pr_ref?: string;
  check_verdict?: string;
}

export interface ExperienceUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface ExperienceRedactionMeta {
  version: string;
  rules_applied: string[];
  count: number;
}

export interface ExperienceDroppedBlocks {
  hidden_reasoning: number;
  internal_prompts: number;
}

export interface ObservableExperienceEventV1 {
  schema_version: typeof EXPERIENCE_SCHEMA_VERSION;
  event_id: string;
  source_id: string;
  harness: ExperienceHarness;
  harness_version?: string;
  session_id_hash: string;
  parent_session_id_hash?: string;
  captain_id_hash?: string;
  subagent_path?: string;
  sender_relation?: string;
  run_id?: string;
  seq: number;
  timestamp: string;
  rotation_generation: number;
  dedup_key: string;
  kind: ExperienceEventKind;
  text?: string;
  tool_call_id?: string;
  tool_name?: string;
  sanitized_input?: unknown;
  retry_of_event_id?: string;
  bounded_stdout?: string;
  bounded_stderr?: string;
  exit_status?: number | null;
  ok?: boolean | null;
  truncated?: boolean;
  truncation_reason?: string;
  original_bytes?: number;
  citation_stub?: ExperienceCitationStub;
  citation_stubs?: ExperienceCitationStub[];
  artifact_ref?: ExperienceArtifactRef;
  gap_reason?: GapMarkerReason;
  gap_meta?: Record<string, string | number | boolean>;
  model?: string;
  usage?: ExperienceUsage;
  missing_markers: string[];
  redaction: ExperienceRedactionMeta;
  dropped_excluded_blocks?: ExperienceDroppedBlocks;
}

/**
 * Raw pre-redaction event emitted by single-source harness parsers before
 * key derivation, leaf redaction, citation replacement, and vault sealing.
 */
export interface RawObservableRecord {
  kind: ExperienceEventKind;
  timestamp: string;
  raw_session_id: string;
  raw_parent_session_id?: string;
  raw_captain_id?: string;
  subagent_path?: string;
  sender_relation?: string;
  run_id?: string;
  harness_version?: string;
  repo?: string;
  text?: string;
  tool_call_id?: string;
  tool_name?: string;
  raw_input?: unknown;
  raw_stdout?: string;
  raw_stderr?: string;
  citation_stub?: ExperienceCitationStub;
  citation_stubs?: ExperienceCitationStub[];
  exit_status?: number | null;
  ok?: boolean | null;
  truncated?: boolean;
  truncation_reason?: string;
  original_bytes?: number;
  artifact_ref?: ExperienceArtifactRef;
  gap_reason?: GapMarkerReason;
  gap_meta?: Record<string, string | number | boolean>;
  model?: string;
  usage?: ExperienceUsage;
  missing_markers?: string[];
  dropped_excluded_blocks?: ExperienceDroppedBlocks;
  rotation_generation?: number;
  stream?: string;
  anchor?: string;
}

/**
 * Top-level keys banned on every experience event, manifest, and lookup envelope
 * so restored experience records can never masquerade as executable instructions.
 * Nested sanitized_input.command inside tool_call remains allowed as inert data.
 */
export const BANNED_TOP_LEVEL_EXECUTABLE_KEYS: ReadonlySet<string> = new Set([
  'command',
  'cmd',
  'script',
  'exec',
  'shell',
  'instructions',
]);

export function assertNonExecutableEnvelope(record: Record<string, unknown>): void {
  for (const key of Object.keys(record)) {
    if (BANNED_TOP_LEVEL_EXECUTABLE_KEYS.has(key.toLowerCase())) {
      throw new Error('Banned executable top-level key in experience envelope: ' + key);
    }
  }
}

const PROMPT_INJECTION_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/<\s*\/?\s*system-reminder\b[^>]*>/gi, '[neutralized-system-reminder]'],
  [/<\s*\/?\s*instructions\b[^>]*>/gi, '[neutralized-instructions]'],
  [/\[\s*gbrain\s+notice\b[^\]]*\]/gi, '[neutralized-gbrain-notice]'],
  [/\[\s*\/?\s*AGENT\s*\]/gi, '[neutralized-agent-marker]'],
  [/\[\s*\/?\s*SHOW\s+USER\s*\]/gi, '[neutralized-show-user-marker]'],
];

export function neutralizePromptInjectionMarkers(text: string): string {
  let out = text;
  for (const [re, replacement] of PROMPT_INJECTION_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

const FORBIDDEN_UNTRUSTED_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function neutralizeUntrustedValue(value: unknown, depth = 0): unknown {
  if (depth > 32) return '[truncated-depth]';
  if (typeof value === 'string') return neutralizePromptInjectionMarkers(value);
  if (Array.isArray(value)) return value.map((item) => neutralizeUntrustedValue(item, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_UNTRUSTED_OBJECT_KEYS.has(k)) continue;
      const safeKey = neutralizePromptInjectionMarkers(k);
      if (FORBIDDEN_UNTRUSTED_OBJECT_KEYS.has(safeKey)) continue;
      Object.defineProperty(out, safeKey, {
        value: neutralizeUntrustedValue(v, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

const HERMES_INTERNAL_REASONING_RE = /^\[System: Your previous response contained only internal reasoning\b/;
const HIDDEN_REASONING_TYPES = new Set(['thinking', 'redacted_thinking', 'reasoning', 'reasoning_content', 'internal_thought']);
const INTERNAL_PROMPT_TYPES = new Set(['hook_additional_context', 'hook_success', 'system_prompt_addition', 'prepend_context']);

export function isHiddenReasoningBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return false;
  const b = block as Record<string, unknown>;
  if (typeof b.type === 'string' && HIDDEN_REASONING_TYPES.has(b.type)) return true;
  if (b.thought === true) return true;
  if ('thinkingSignature' in b || 'encrypted_content' in b) return true;
  return false;
}

export function isInternalPromptEntry(entry: unknown, text?: string): boolean {
  if (typeof text === 'string' && HERMES_INTERNAL_REASONING_RE.test(text.trim())) return true;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  if (e.role === 'system' || e.role === 'developer') return true;
  if (e.isMeta === true || e.isCompactSummary === true) return true;
  if (typeof e.type === 'string' && INTERNAL_PROMPT_TYPES.has(e.type)) return true;
  if ('systemPromptAddition' in e || 'prependContext' in e) return true;
  const attachment = e.attachment as Record<string, unknown> | undefined;
  if (attachment && typeof attachment.type === 'string' && INTERNAL_PROMPT_TYPES.has(attachment.type)) return true;
  return false;
}

export const RESERVED_EXPERIENCE_SOURCE_IDS: ReadonlySet<string> = new Set([
  'cursors',
  'pending-purges',
  '_meta',
]);

export const EXPERIENCE_MIN_TIMESTAMP_MS = Date.parse('0001-01-01T00:00:00.000Z');
export const EXPERIENCE_MAX_TIMESTAMP_MS = Date.parse('9999-12-31T23:59:59.999Z');

function isWithinValidExperienceYearRange(ms: number): boolean {
  return Number.isFinite(ms) && ms >= EXPERIENCE_MIN_TIMESTAMP_MS && ms <= EXPERIENCE_MAX_TIMESTAMP_MS;
}

const STRICT_ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2}))?$/;

/** Validate strict ISO-8601 date/timestamp (4-digit years 0001..9999, no rollover dates) and return canonical UTC ISO-8601. */
export function parseStrictIsoTimestamp(raw: string): string | null {
  const trimmed = raw.trim();
  const m = STRICT_ISO_TS_RE.exec(trimmed);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const checkDate = new Date(0);
  checkDate.setUTCFullYear(year, month - 1, day);
  if (checkDate.getUTCFullYear() !== year || checkDate.getUTCMonth() !== month - 1 || checkDate.getUTCDate() !== day) {
    return null;
  }
  if (m[4] !== undefined) {
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    if (hour > 23 || minute > 59 || second > 59) return null;
    if (m[8] && m[8] !== 'Z') {
      const tzHour = Number(m[8].slice(1, 3));
      const tzMin = Number(m[8].slice(4, 6));
      if (tzHour > 23 || tzMin > 59) return null;
    }
  }
  const isoInput = m[4] === undefined ? trimmed + 'T00:00:00.000Z' : trimmed;
  const ms = Date.parse(isoInput);
  if (!isWithinValidExperienceYearRange(ms)) return null;
  return new Date(ms).toISOString();
}

/** Canonicalize any ISO-8601 timestamp strictly within 4-digit years 0001..9999 to UTC ISO-8601 with milliseconds. */
export function canonicalizeExperienceTimestamp(raw: unknown): string {
  if (typeof raw === 'string' && raw.trim()) {
    const strict = parseStrictIsoTimestamp(raw);
    if (strict) return strict;
    const trimmed = raw.trim();
    if (!STRICT_ISO_TS_RE.test(trimmed)) {
      const ms = Date.parse(trimmed);
      if (isWithinValidExperienceYearRange(ms)) return new Date(ms).toISOString();
    }
  }
  return new Date(0).toISOString();
}

/** Parse timestamp to epoch milliseconds within 4-digit years 0001..9999, or null when invalid/out-of-range. */
export function parseExperienceTimestampMs(ts: string): number | null {
  const strict = parseStrictIsoTimestamp(ts);
  if (strict) return Date.parse(strict);
  const trimmed = ts.trim();
  if (STRICT_ISO_TS_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return isWithinValidExperienceYearRange(ms) ? ms : null;
}

export interface UntrustedExperienceEnvelope<T> {
  untrusted: true;
  data_handling: 'inert_observation_only';
  data: T;
}

export function wrapUntrustedExperienceResult<T extends Record<string, unknown>>(
  data: T,
): UntrustedExperienceEnvelope<T> {
  assertNonExecutableEnvelope(data);
  return {
    untrusted: true,
    data_handling: 'inert_observation_only',
    data: neutralizeUntrustedValue(data) as T,
  };
}

const CITATION_JSON_PARSE_CAP_BYTES = 1024 * 1024;
const SLUG_FALLBACK_RE = /slug(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?([a-z0-9][a-z0-9/_.-]{1,160})/i;
const SOURCE_ID_FALLBACK_RE = /source_id(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?([a-zA-Z0-9._-]{1,128})/i;
const CHUNK_ID_FALLBACK_RE = /chunk_id(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?([a-zA-Z0-9._:-]{1,128})/i;
const OPTIONAL_EVENT_STRING_FIELDS = [
  'text', 'bounded_stdout', 'bounded_stderr', 'tool_name', 'tool_call_id',
  'subagent_path', 'sender_relation', 'run_id', 'harness_version',
  'retry_of_event_id', 'truncation_reason', 'model',
] as const;

function isValidExperienceSourceIdValue(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length > 0 &&
    v.length <= 128 &&
    /^[a-zA-Z0-9._-]+$/.test(v) &&
    !v.startsWith('.') &&
    !RESERVED_EXPERIENCE_SOURCE_IDS.has(v)
  );
}

function extractFallbackSlugFromText(raw: string, defaultSourceId: string, out: ExperienceCitationStub[]): void {
  if (out.length >= 64) return;
  const bounded = raw.length > CITATION_JSON_PARSE_CAP_BYTES ? raw.slice(0, CITATION_JSON_PARSE_CAP_BYTES) : raw;
  const slugMatch = SLUG_FALLBACK_RE.exec(bounded);
  if (slugMatch?.[1]) {
    const srcMatch = SOURCE_ID_FALLBACK_RE.exec(bounded);
    const chunkMatch = CHUNK_ID_FALLBACK_RE.exec(bounded);
    const sourceId = srcMatch?.[1] && isValidExperienceSourceIdValue(srcMatch[1]) ? srcMatch[1] : defaultSourceId;
    out.push({
      slug: slugMatch[1],
      source_id: sourceId,
      content_hash: null,
      chunk_id: chunkMatch?.[1] ?? null,
      redacted_reason: 'brain_memory_reference_only',
    });
  }
}

function collectStubsFromJson(
  node: unknown,
  defaultSourceId: string,
  out: ExperienceCitationStub[],
  depth = 0,
  budget = { nodes: 0 },
): void {
  if (depth > 8 || node === null || node === undefined || out.length >= 64 || budget.nodes >= 512) return;
  budget.nodes++;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (out.length >= 64 || budget.nodes >= 512) break;
      collectStubsFromJson(item, defaultSourceId, out, depth + 1, budget);
    }
    return;
  }
  if (typeof node !== 'object') return;
  const rec = node as Record<string, unknown>;
  const slug =
    typeof rec.slug === 'string' && rec.slug.trim()
      ? rec.slug.trim()
      : typeof rec.entity_slug === 'string' && rec.entity_slug.trim()
        ? rec.entity_slug.trim()
        : typeof rec.source_markdown_slug === 'string' && rec.source_markdown_slug.trim()
          ? rec.source_markdown_slug.trim()
          : null;
  if (slug) {
    const rawSource = typeof rec.source_id === 'string' ? rec.source_id.trim() : '';
    const sourceId = isValidExperienceSourceIdValue(rawSource) ? rawSource : defaultSourceId;
    const contentHash =
      typeof rec.content_hash === 'string' && rec.content_hash.trim()
        ? rec.content_hash.trim()
        : typeof rec.sha256 === 'string' && rec.sha256.trim()
          ? rec.sha256.trim()
          : null;
    const chunkId =
      typeof rec.chunk_id === 'string' || typeof rec.chunk_id === 'number'
        ? String(rec.chunk_id)
        : null;
    out.push({
      slug,
      source_id: sourceId,
      content_hash: contentHash,
      chunk_id: chunkId,
      redacted_reason: 'brain_memory_reference_only',
    });
  }
  for (const key of ['results', 'pages', 'items', 'hits', 'chunks', 'page', 'facts', 'entries', 'data', 'content', 'result', 'structuredContent']) {
    if (key in rec) collectStubsFromJson(rec[key], defaultSourceId, out, depth + 1, budget);
  }
  if (typeof rec.text === 'string' && rec.text.trim()) {
    const inner = rec.text.trim();
    if (
      (inner.startsWith('{') || inner.startsWith('[')) &&
      Buffer.byteLength(inner, 'utf8') <= CITATION_JSON_PARSE_CAP_BYTES
    ) {
      try {
        collectStubsFromJson(JSON.parse(inner), defaultSourceId, out, depth + 1, budget);
      } catch {
        extractFallbackSlugFromText(inner, defaultSourceId, out);
      }
    } else if (rec.type === 'text') {
      extractFallbackSlugFromText(inner, defaultSourceId, out);
    }
  }
}

export function extractCitationStubsFromToolResult(
  rawOutput: string | undefined,
  defaultSourceId: string,
  fallbackSlug?: string,
): ExperienceCitationStub[] {
  const stubs: ExperienceCitationStub[] = [];
  if (rawOutput && rawOutput.trim()) {
    const bounded = Buffer.byteLength(rawOutput, 'utf8') <= CITATION_JSON_PARSE_CAP_BYTES
      ? rawOutput
      : Buffer.from(rawOutput, 'utf8').subarray(0, CITATION_JSON_PARSE_CAP_BYTES).toString('utf8');
    try {
      const parsed: unknown = JSON.parse(bounded);
      collectStubsFromJson(parsed, defaultSourceId, stubs);
    } catch {
      extractFallbackSlugFromText(bounded, defaultSourceId, stubs);
    }
  }
  if (stubs.length === 0) {
    stubs.push({
      slug: fallbackSlug || '_unparsed_brain_reference',
      source_id: defaultSourceId,
      content_hash: null,
      chunk_id: null,
      redacted_reason: 'brain_memory_reference_only',
    });
  }
  const seen = new Set<string>();
  return stubs.filter((s) => {
    const key = s.source_id + '\0' + s.slug + '\0' + (s.content_hash ?? '') + '\0' + (s.chunk_id ?? '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const HARNESS_SET: ReadonlySet<string> = new Set(EXPERIENCE_HARNESSES);
const KIND_SET: ReadonlySet<string> = new Set(EXPERIENCE_EVENT_KINDS);

function isValidCitationStub(v: unknown): boolean {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const s = v as Record<string, unknown>;
  if (typeof s.slug !== 'string' || !s.slug.trim()) return false;
  if (!isValidExperienceSourceIdValue(s.source_id)) return false;
  if (s.content_hash !== null && typeof s.content_hash !== 'string') return false;
  if (s.chunk_id !== null && typeof s.chunk_id !== 'string') return false;
  return typeof s.redacted_reason === 'string' && CITATION_REDACTED_REASONS.has(s.redacted_reason);
}

export function isValidObservableExperienceEvent(value: unknown): value is ObservableExperienceEventV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (BANNED_TOP_LEVEL_EXECUTABLE_KEYS.has(key.toLowerCase())) return false;
  }
  if (r.schema_version !== EXPERIENCE_SCHEMA_VERSION) return false;
  if (typeof r.event_id !== 'string' || !r.event_id || r.event_id.length > 256) return false;
  if (!isValidExperienceSourceIdValue(r.source_id)) return false;
  if (typeof r.harness !== 'string' || !HARNESS_SET.has(r.harness)) return false;
  if (typeof r.session_id_hash !== 'string' || !/^[0-9a-f]{16,64}$/.test(r.session_id_hash)) return false;
  if (r.parent_session_id_hash !== undefined && (typeof r.parent_session_id_hash !== 'string' || !/^[0-9a-f]{16,64}$/.test(r.parent_session_id_hash))) return false;
  if (r.captain_id_hash !== undefined && (typeof r.captain_id_hash !== 'string' || !/^[0-9a-f]{16,64}$/.test(r.captain_id_hash))) return false;
  for (const field of OPTIONAL_EVENT_STRING_FIELDS) {
    if (r[field] !== undefined && typeof r[field] !== 'string') return false;
  }
  if (typeof r.seq !== 'number' || !Number.isInteger(r.seq) || r.seq < 0) return false;
  if (typeof r.timestamp !== 'string' || !parseStrictIsoTimestamp(r.timestamp)) return false;
  if (typeof r.rotation_generation !== 'number' || !Number.isInteger(r.rotation_generation) || r.rotation_generation < 0) return false;
  if (typeof r.dedup_key !== 'string' || !r.dedup_key || r.dedup_key.length > 256) return false;
  if (typeof r.kind !== 'string' || !KIND_SET.has(r.kind)) return false;
  if (r.exit_status !== undefined && r.exit_status !== null && (typeof r.exit_status !== 'number' || !Number.isInteger(r.exit_status))) return false;
  if (r.ok !== undefined && r.ok !== null && typeof r.ok !== 'boolean') return false;
  if (r.truncated !== undefined && typeof r.truncated !== 'boolean') return false;
  if (r.original_bytes !== undefined && (typeof r.original_bytes !== 'number' || !Number.isInteger(r.original_bytes) || r.original_bytes < 0)) return false;
  if (!Array.isArray(r.missing_markers) || !r.missing_markers.every((m) => typeof m === 'string' && EXPERIENCE_MISSING_MARKER_SET.has(m))) return false;
  if (r.gap_reason !== undefined && (typeof r.gap_reason !== 'string' || !GAP_MARKER_REASON_SET.has(r.gap_reason))) return false;
  if (r.gap_meta !== undefined) {
    if (!r.gap_meta || typeof r.gap_meta !== 'object' || Array.isArray(r.gap_meta)) return false;
    for (const v of Object.values(r.gap_meta as Record<string, unknown>)) {
      const okVal = typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
      if (!okVal) return false;
    }
  }
  if (r.artifact_ref !== undefined) {
    if (!r.artifact_ref || typeof r.artifact_ref !== 'object' || Array.isArray(r.artifact_ref)) return false;
    const art = r.artifact_ref as Record<string, unknown>;
    if (typeof art.path_rel !== 'string' || typeof art.sha256 !== 'string') return false;
    if (typeof art.bytes !== 'number' || !Number.isInteger(art.bytes) || art.bytes < 0) return false;
    if (art.commit_sha !== undefined && typeof art.commit_sha !== 'string') return false;
    if (art.pr_ref !== undefined && typeof art.pr_ref !== 'string') return false;
    if (art.check_verdict !== undefined && typeof art.check_verdict !== 'string') return false;
  }
  if (r.usage !== undefined) {
    if (!r.usage || typeof r.usage !== 'object' || Array.isArray(r.usage)) return false;
    for (const [k, v] of Object.entries(r.usage as Record<string, unknown>)) {
      if (!['input_tokens', 'output_tokens', 'cache_read_tokens', 'total_tokens'].includes(k)) return false;
      if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) return false;
    }
  }
  if (r.dropped_excluded_blocks !== undefined) {
    if (!r.dropped_excluded_blocks || typeof r.dropped_excluded_blocks !== 'object' || Array.isArray(r.dropped_excluded_blocks)) return false;
    const d = r.dropped_excluded_blocks as Record<string, unknown>;
    if (typeof d.hidden_reasoning !== 'number' || !Number.isInteger(d.hidden_reasoning) || d.hidden_reasoning < 0) return false;
    if (typeof d.internal_prompts !== 'number' || !Number.isInteger(d.internal_prompts) || d.internal_prompts < 0) return false;
  }
  if (r.citation_stub !== undefined && !isValidCitationStub(r.citation_stub)) return false;
  if (r.citation_stubs !== undefined && (!Array.isArray(r.citation_stubs) || !r.citation_stubs.every(isValidCitationStub))) return false;
  const red = r.redaction;
  if (!red || typeof red !== 'object' || Array.isArray(red)) return false;
  const redRec = red as Record<string, unknown>;
  if (
    typeof redRec.version !== 'string' ||
    !Array.isArray(redRec.rules_applied) ||
    !redRec.rules_applied.every((rule) => typeof rule === 'string') ||
    typeof redRec.count !== 'number' ||
    !Number.isInteger(redRec.count) ||
    redRec.count < 0
  ) return false;
  return true;
}
