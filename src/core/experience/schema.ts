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

export interface ExperienceCitationStub {
  slug: string;
  source_id: string;
  content_hash: string | null;
  chunk_id: string | null;
  redacted_reason: 'brain_memory_reference_only';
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
  [/\[\s*AGENT\s*\]/g, '[neutralized-agent-marker]'],
];

export function neutralizePromptInjectionMarkers(text: string): string {
  let out = text;
  for (const [re, replacement] of PROMPT_INJECTION_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

export function neutralizeUntrustedValue(value: unknown, depth = 0): unknown {
  if (depth > 32) return '[truncated-depth]';
  if (typeof value === 'string') return neutralizePromptInjectionMarkers(value);
  if (Array.isArray(value)) return value.map((item) => neutralizeUntrustedValue(item, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = neutralizeUntrustedValue(v, depth + 1);
    }
    return out;
  }
  return value;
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

const BRAIN_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'get_page',
  'fetch',
  'query',
  'search',
  'search_exact',
  'assemble_evidence',
  'recall',
  'entity',
  'find_pages',
  'get_links',
  'get_backlinks',
  'traverse_graph',
  'get_timeline',
  'entity_timeline',
  'find_conflicts',
  'context_pack',
  'delta',
  'list_pages',
  'get_chunks',
  'get_versions',
  'get_raw_data',
  'whois',
  'known_names',
  'takes_list',
  'takes_search',
  'get_recent_transcripts',
  'storage_find',
  'storage_get',
  'storage_list',
  'get_skill',
  'list_skills',
]);

const BRAIN_CLI_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'get', 'get-page', 'get_page', 'fetch',
  'query', 'search', 'search-exact', 'search_exact', 'assemble-evidence', 'assemble_evidence',
  'recall', 'entity', 'find', 'find-pages', 'find_pages',
  'links', 'get-links', 'get_links', 'backlinks', 'get-backlinks', 'get_backlinks',
  'traverse-graph', 'traverse_graph', 'timeline', 'get-timeline', 'get_timeline',
  'entity-timeline', 'entity_timeline', 'conflicts', 'find-conflicts', 'find_conflicts',
  'list', 'list-pages', 'list_pages', 'context-pack', 'context_pack', 'delta',
  'chunks', 'get-chunks', 'get_chunks', 'versions', 'get-versions', 'get_versions',
  'raw-data', 'get-raw-data', 'get_raw_data',
  'whois', 'known-names', 'known_names',
  'takes', 'takes-list', 'takes_list', 'takes-search', 'takes_search', 'beliefs',
  'transcripts', 'get-recent-transcripts', 'get_recent_transcripts',
  'storage-find', 'storage_find', 'storage-get', 'storage_get', 'storage-list', 'storage_list',
  'skills', 'get-skill', 'get_skill', 'list-skills', 'list_skills',
]);

const GBRAIN_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--source', '--source-id', '--profile', '--home', '--config', '--db', '--url', '--token',
  '--timeout', '--format', '--as', '--seat', '--output', '-o', '-s', '-c',
]);

function tokenizeShellSegment(seg: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < seg.length) {
        cur += seg[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function isGbrainExecutableToken(tok: string): boolean {
  const norm = tok.replace(/\\/g, '/').toLowerCase();
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  return base === 'gbrain' || base === 'gbrain.exe' || norm.endsWith('/src/cli.ts') || norm === 'src/cli.ts';
}

function segmentInvokesGbrainRead(tokens: string[]): boolean {
  let i = 0;
  // Skip leading env assignments (KEY=VAL) and wrapper commands (env, bun, bun run, npx, timeout <d>).
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; }
    if (t === 'env' || t === 'npx' || t === 'command') { i++; continue; }
    if (t === 'bun' || t === 'node') {
      i++;
      if (tokens[i] === 'run') i++;
      continue;
    }
    if (t === 'timeout' && i + 1 < tokens.length) { i += 2; continue; }
    break;
  }
  if (i >= tokens.length || !isGbrainExecutableToken(tokens[i]!)) return false;
  i++;
  // Skip any leading global flags before the subcommand.
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === '--') { i++; break; }
    if (tok.startsWith('-')) {
      if (tok.includes('=')) { i++; continue; }
      if (GBRAIN_GLOBAL_VALUE_FLAGS.has(tok.toLowerCase())) { i += 2; continue; }
      i++;
      continue;
    }
    break;
  }
  const sub = tokens[i]?.toLowerCase();
  return sub !== undefined && BRAIN_CLI_READ_SUBCOMMANDS.has(sub);
}

export function commandInvokesGbrainRead(cmd: string): boolean {
  // Split compound shell pipelines/chains while preserving quoted substrings loosely by splitting outside quotes.
  const segments: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) { cur += ch + cmd[++i]!; continue; }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\n' || ch === '|') {
      if (cur.trim()) segments.push(cur);
      cur = '';
      if (ch === '|' && cmd[i + 1] === '|') i++;
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      if (cur.trim()) segments.push(cur);
      cur = '';
      i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur);
  return segments.some((seg) => segmentInvokesGbrainRead(tokenizeShellSegment(seg)));
}

export function normalizeToolLeafName(toolName: string): string {
  const trimmed = toolName.trim();
  const byDoubleUnderscore = trimmed.split('__');
  const tail = byDoubleUnderscore[byDoubleUnderscore.length - 1] ?? trimmed;
  const byColon = tail.split(':');
  const byDot = (byColon[byColon.length - 1] ?? tail).split('.');
  return (byDot[byDot.length - 1] ?? tail).toLowerCase();
}

export function isGbrainReadTool(toolName: string | undefined, rawInput?: unknown): boolean {
  if (toolName) {
    const leaf = normalizeToolLeafName(toolName);
    if (BRAIN_READ_TOOL_NAMES.has(leaf)) return true;
  }
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    for (const field of ['command', 'cmd', 'args']) {
      const val = rec[field];
      if (typeof val === 'string' && commandInvokesGbrainRead(val)) return true;
      if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
        if (segmentInvokesGbrainRead(val as string[]) || commandInvokesGbrainRead((val as string[]).join(' '))) {
          return true;
        }
      }
    }
  } else if (typeof rawInput === 'string' && commandInvokesGbrainRead(rawInput)) {
    return true;
  }
  return false;
}

function collectStubsFromJson(node: unknown, defaultSourceId: string, out: ExperienceCitationStub[], depth = 0): void {
  if (depth > 8 || node === null || node === undefined || out.length >= 64) return;
  if (Array.isArray(node)) {
    for (const item of node) collectStubsFromJson(item, defaultSourceId, out, depth + 1);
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
    const sourceId = typeof rec.source_id === 'string' && rec.source_id.trim() ? rec.source_id.trim() : defaultSourceId;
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
  for (const key of ['results', 'pages', 'items', 'hits', 'chunks', 'page', 'facts', 'entries', 'data']) {
    if (key in rec) collectStubsFromJson(rec[key], defaultSourceId, out, depth + 1);
  }
}

export function extractCitationStubsFromToolResult(
  rawOutput: string | undefined,
  defaultSourceId: string,
  fallbackSlug?: string,
): ExperienceCitationStub[] {
  const stubs: ExperienceCitationStub[] = [];
  if (rawOutput && rawOutput.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawOutput);
      collectStubsFromJson(parsed, defaultSourceId, stubs);
    } catch {
      const slugMatch = /slug["']?\s*[:=]\s*["']?([a-z0-9][a-z0-9/_.-]{1,160})/i.exec(rawOutput);
      if (slugMatch?.[1]) {
        stubs.push({
          slug: slugMatch[1],
          source_id: defaultSourceId,
          content_hash: null,
          chunk_id: null,
          redacted_reason: 'brain_memory_reference_only',
        });
      }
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
    const key = s.source_id + ' ' + s.slug + ' ' + (s.content_hash ?? '') + ' ' + (s.chunk_id ?? '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const HARNESS_SET: ReadonlySet<string> = new Set(EXPERIENCE_HARNESSES);
const KIND_SET: ReadonlySet<string> = new Set(EXPERIENCE_EVENT_KINDS);

export function isValidObservableExperienceEvent(value: unknown): value is ObservableExperienceEventV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  for (const key of Object.keys(r)) {
    if (BANNED_TOP_LEVEL_EXECUTABLE_KEYS.has(key.toLowerCase())) return false;
  }
  if (r.schema_version !== EXPERIENCE_SCHEMA_VERSION) return false;
  if (typeof r.event_id !== 'string' || !r.event_id) return false;
  if (typeof r.source_id !== 'string' || !r.source_id) return false;
  if (typeof r.harness !== 'string' || !HARNESS_SET.has(r.harness)) return false;
  if (typeof r.session_id_hash !== 'string' || !r.session_id_hash) return false;
  if (typeof r.seq !== 'number' || !Number.isInteger(r.seq) || r.seq < 0) return false;
  if (typeof r.timestamp !== 'string' || !r.timestamp) return false;
  if (typeof r.rotation_generation !== 'number' || !Number.isInteger(r.rotation_generation) || r.rotation_generation < 0) return false;
  if (typeof r.dedup_key !== 'string' || !r.dedup_key) return false;
  if (typeof r.kind !== 'string' || !KIND_SET.has(r.kind)) return false;
  if (!Array.isArray(r.missing_markers)) return false;
  const red = r.redaction;
  if (!red || typeof red !== 'object' || Array.isArray(red)) return false;
  const redRec = red as Record<string, unknown>;
  if (typeof redRec.version !== 'string' || !Array.isArray(redRec.rules_applied) || typeof redRec.count !== 'number') return false;
  return true;
}
