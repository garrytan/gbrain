#!/usr/bin/env bun
/**
 * Pure stream-json transcript context-metrics parser (R149, GST-5402).
 *
 * Parses stream-json agent logs offline with zero product output or API calls
 * and computes three transcript-derived context metrics:
 *
 *   1. Residual Context Occupancy (RCO): tokens of tool responses still
 *      resident in context at turn end (pricing multi-turn headroom). Strictly
 *      isolates assistant redacted_thinking / empty thinking gaps so thinking
 *      payloads or zero-usage gap frames are never mischarged as tool results.
 *   2. Explore Sufficiency: classifies the agent's reaction in a *subsequent*
 *      substantive assistant message after each gbrain lookup
 *      (`answered_or_moved_on` | `queried_again` | `read_file_or_grep`, plus
 *      `unresolved` when the transcript ends or compacts before any subsequent
 *      turn), strictly ignoring parallel tool calls issued in the same
 *      assistant turn (including split frames interleaved with tool results).
 *   3. Allocation Efficiency: share of delivered tool-response bytes coming
 *      from pages/chunks the final answer actually drew on (grounded citations,
 *      `submit_answer.sources`, matched contiguous spans, or distinctive
 *      identifiers), plus duplicate re-delivery accounting.
 *
 *   bun eval/runner/transcript-context-metrics.ts --input <file.jsonl|dir> [--format markdown|json|both] [--strict]
 *
 * Pure local parser: makes zero network or provider calls and never writes
 * into gbrain's entity-KPI `src/core/trajectory.ts`.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';

export const TRANSCRIPT_CONTEXT_METRICS_SCHEMA = 'gbrain-evals/transcript-context-metrics/v1' as const;
export const TRANSCRIPT_CONTEXT_AGGREGATE_SCHEMA = 'gbrain-evals/transcript-context-metrics-aggregate/v1' as const;

export type TokenCounter = (text: string) => number;
export type TokenCounterKind = 'cl100k_base' | 'char_div4' | 'custom';

export class TranscriptParseError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(message);
    this.name = 'TranscriptParseError';
  }
}

// ─── Token Counting ──────────────────────────────────────────────────

interface TiktokenEncoder {
  encode(text: string, allowedSpecial?: readonly string[], disallowedSpecial?: readonly string[]): Uint32Array | number[];
}

let cachedEncoder: TiktokenEncoder | null | undefined;

function getTiktokenEncoder(): TiktokenEncoder | null {
  if (cachedEncoder !== undefined) return cachedEncoder;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('@dqbd/tiktoken') as { get_encoding: (name: string) => TiktokenEncoder };
    cachedEncoder = mod.get_encoding('cl100k_base');
  } catch {
    cachedEncoder = null;
  }
  return cachedEncoder;
}

/** Pure byte-length token estimate (ceil(utf8Bytes / 4)), zero external dependency. */
export function estimateTokensCharDiv4(text: string): number {
  if (!text) return 0;
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

/** Deterministic cl100k_base token counter (special-token-safe) with char/4 fallback. */
export function defaultTokenCounter(text: string): number {
  if (!text) return 0;
  const enc = getTiktokenEncoder();
  if (!enc) return estimateTokensCharDiv4(text);
  return enc.encode(text, [], []).length;
}

export function resolveTokenCounterKind(counter?: TokenCounter): TokenCounterKind {
  if (!counter || counter === defaultTokenCounter) {
    return getTiktokenEncoder() ? 'cl100k_base' : 'char_div4';
  }
  if (counter === estimateTokensCharDiv4) return 'char_div4';
  return 'custom';
}

// ─── Tool Classification ─────────────────────────────────────────────

export type ToolCategory = 'gbrain_lookup' | 'gbrain_write' | 'read_file_or_grep' | 'other';

export type ToolClassifier = (toolName: string, input: Record<string, unknown>) => ToolCategory;

export const GBRAIN_LOOKUP_VERBS = new Set([
  'query', 'search', 'get_page', 'getpage', 'entity', 'recall', 'traverse_graph', 'traversegraph',
  'list_pages', 'listpages', 'get_backlinks', 'getbacklinks', 'context_pack', 'contextpack',
  'synthesize', 'resolve_slugs', 'resolveslugs', 'find_conflicts', 'findconflicts',
  'entity_timeline', 'entitytimeline', 'delta', 'get_recent_salience', 'getrecentsalience',
  'find_anomalies', 'findanomalies', 'get_ingest_log', 'getingestlog', 'get_skill', 'getskill',
  'list_skills', 'listskills', 'fetch', 'whoami',
  'code_explore', 'code_search', 'code_node', 'code_callers', 'code_callees', 'code_impact',
  'code_files', 'code_status',
]);

export const GBRAIN_WRITE_VERBS = new Set([
  'put_page', 'putpage', 'edit_page', 'editpage', 'append_page', 'appendpage',
  'remember', 'capture', 'forget', 'add_timeline_entry', 'addtimelineentry',
  'settle_pick', 'settlepick', 'settle_undo', 'settleundo', 'cancel_write_request',
]);

const GBRAIN_CLI_LOOKUP_SUBCOMMANDS = new Set([
  'query', 'search', 'get', 'get-page', 'entity', 'recall', 'list', 'list-pages',
  'graph', 'traverse', 'backlinks', 'context', 'context-pack', 'synthesize', 'status',
  'doctor', 'inspect', 'show', 'find', 'code',
]);

const GBRAIN_CLI_WRITE_SUBCOMMANDS = new Set([
  'put', 'put-page', 'edit', 'edit-page', 'append', 'remember', 'capture', 'forget',
  'import', 'sync', 'ingest', 'reindex', 'index', 'init',
]);

const READ_FILE_OR_GREP_TOOLS = new Set([
  'read', 'grep', 'glob', 'ls', 'find', 'view', 'read_file', 'readfile', 'grep_search',
  'grepsearch', 'ripgrep', 'rg', 'list_dir', 'listdir', 'find_files', 'findfiles',
  'search_files', 'searchfiles', 'view_file', 'viewfile', 'cat_file', 'catfile',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash', 'shell', 'exec_command', 'run_command', 'run_shell', 'terminal', 'sh',
]);

const SHELL_READ_OR_GREP_COMMANDS = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ripgrep', 'ag', 'ack', 'find', 'fd',
  'cat', 'head', 'tail', 'sed', 'awk', 'nl', 'bat', 'less', 'more', 'ls', 'tree',
]);

const SHELL_WRAPPERS = new Set([
  'env', 'command', 'exec', 'nohup', 'nice', 'sudo', 'time', 'xargs', 'timeout',
]);

const SHELL_CONTROL_KEYWORDS = new Set([
  '!', '{', '}', '(', ')', 'if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'while', 'until', 'coproc',
]);

const FS_MCP_SERVER_RE = /(?:^|[_-])(?:fs|file|files|filesystem|workspace|repo|code)(?:$|[_-])/i;

const SHELL_INTERPRETER_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);

function extractShellCommandString(input: Record<string, unknown>): string {
  const raw = input.command ?? input.cmd ?? input.script;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    const parts = raw.map(String);
    const unwrapped = unwrapCommandTokens(parts);
    const headBase = unwrapped[0] ? unwrapped[0]!.slice(unwrapped[0]!.lastIndexOf('/') + 1).toLowerCase() : '';
    if (SHELL_INTERPRETER_BINS.has(headBase)) {
      const cIdx = unwrapped.findIndex((t, i) => i > 0 && /^-[a-z]*c[a-z]*$/i.test(t));
      if (cIdx !== -1 && unwrapped[cIdx + 1]) {
        return unwrapped[cIdx + 1]!;
      }
    }
    return parts.map(p => (/^[A-Za-z0-9_./:=+-]+$/.test(p) ? p : JSON.stringify(p))).join(' ');
  }
  return '';
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: '\'' | '"' | null = null;
  let escape = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      if (ch === '|' && command[i + 1] === '|') i++;
      continue;
    }
    if (ch === '&') {
      const prev = i > 0 ? command[i - 1] : '';
      if (command[i + 1] === '&') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        i++;
        continue;
      }
      if (prev !== '>' && prev !== '<') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeSimpleShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '\'' | '"' | null = null;
  let escape = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '>' || ch === '<') {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      if (ch === '>' || ch === '<') {
        if (segment[i + 1] === ch || segment[i + 1] === '&') i++;
        // Skip redirection target token cleanly
        while (i + 1 < segment.length && /\s/.test(segment[i + 1]!)) i++;
        while (i + 1 < segment.length && !/[\s;|&()]/.test(segment[i + 1]!)) i++;
      } else {
        tokens.push(ch);
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function unwrapCommandTokens(tokens: string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (SHELL_CONTROL_KEYWORDS.has(tok)) {
      idx++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    const base = tok.slice(tok.lastIndexOf('/') + 1).toLowerCase();
    if (!SHELL_WRAPPERS.has(base)) break;
    idx++;
    while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
      const flag = tokens[idx]!;
      idx++;
      if ((base === 'timeout' || base === 'env' || base === 'nice' || base === 'exec') && /^-[uskncCa]$/.test(flag)) {
        idx++;
      }
    }
    if (base === 'timeout' && idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[idx]!)) {
      idx++;
    }
  }
  return tokens.slice(idx);
}

function stripPackageVersion(spec: string): string {
  const s = spec.trim().toLowerCase();
  if (s.startsWith('@')) {
    const slash = s.indexOf('/');
    if (slash > 0) {
      const rest = s.slice(slash + 1);
      const at = rest.indexOf('@');
      return at > 0 ? rest.slice(0, at) : rest;
    }
  }
  const at = s.indexOf('@');
  return at > 0 ? s.slice(0, at) : s;
}

function classifyShellCommand(command: string, depth = 0): ToolCategory {
  if (!command.trim() || depth > 4) return 'other';
  const segments = splitShellSegments(command);
  let sawReadOrGrep = false;
  for (const seg of segments) {
    const tokens = unwrapCommandTokens(tokenizeSimpleShellSegment(seg));
    if (tokens.length === 0) continue;
    const rawBin = tokens[0]!;
    const bin = rawBin.slice(rawBin.lastIndexOf('/') + 1).toLowerCase();

    if (SHELL_INTERPRETER_BINS.has(bin)) {
      const cIdx = tokens.findIndex((t, i) => i > 0 && /^-[a-z]*c[a-z]*$/i.test(t));
      if (cIdx !== -1 && tokens[cIdx + 1]) {
        const innerCat = classifyShellCommand(tokens[cIdx + 1]!, depth + 1);
        if (innerCat === 'gbrain_write' || innerCat === 'gbrain_lookup') return innerCat;
        if (innerCat === 'read_file_or_grep') sawReadOrGrep = true;
        continue;
      }
    }

    if (bin === 'gbrain' || bin === 'gbrain-cli' || /(?:^|\/)gbrain(?:\/|$).*cli\.(?:ts|js|mjs)$/i.test(rawBin)) {
      const sub = (tokens.find((t, i) => i > 0 && !t.startsWith('-')) ?? '').toLowerCase();
      if (GBRAIN_CLI_WRITE_SUBCOMMANDS.has(sub)) return 'gbrain_write';
      if (GBRAIN_CLI_LOOKUP_SUBCOMMANDS.has(sub) || sub === '') return 'gbrain_lookup';
      return 'gbrain_lookup';
    }
    if ((bin === 'bunx' || bin === 'npx') && tokens[1] && stripPackageVersion(tokens[1]) === 'gbrain') {
      const sub = (tokens.find((t, i) => i > 1 && !t.startsWith('-')) ?? '').toLowerCase();
      return GBRAIN_CLI_WRITE_SUBCOMMANDS.has(sub) ? 'gbrain_write' : 'gbrain_lookup';
    }
    if ((bin === 'bun' || bin === 'node') && tokens[1] && /(?:^|\/)gbrain(?:\/|$).*cli\.(?:ts|js|mjs)$/i.test(tokens[1])) {
      const sub = (tokens.find((t, i) => i > 1 && !t.startsWith('-')) ?? '').toLowerCase();
      return GBRAIN_CLI_WRITE_SUBCOMMANDS.has(sub) ? 'gbrain_write' : 'gbrain_lookup';
    }

    if (SHELL_READ_OR_GREP_COMMANDS.has(bin)) {
      sawReadOrGrep = true;
    } else if (bin === 'git') {
      const gitSub = (tokens.find((t, i) => i > 0 && !t.startsWith('-')) ?? '').toLowerCase();
      if (gitSub === 'grep' || gitSub === 'show' || gitSub === 'log') {
        sawReadOrGrep = true;
      }
    }
  }
  return sawReadOrGrep ? 'read_file_or_grep' : 'other';
}

/** Strips MCP/provider namespaces such as `mcp__gbrain__query` -> { server: 'gbrain', verb: 'query' }. */
export function parseToolNamespace(toolName: string): { server: string | null; verb: string } {
  const trimmed = toolName.trim();
  const mcpMatch = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/i.exec(trimmed);
  if (mcpMatch) {
    return { server: mcpMatch[1]!.toLowerCase(), verb: mcpMatch[2]!.toLowerCase() };
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    return { server: trimmed.slice(0, colonIdx).toLowerCase(), verb: trimmed.slice(colonIdx + 1).toLowerCase() };
  }
  const gbrainPrefix = /^gbrain(?:[-_]io)?[_-](.+)$/i.exec(trimmed);
  if (gbrainPrefix) {
    return { server: 'gbrain', verb: gbrainPrefix[1]!.toLowerCase() };
  }
  return { server: null, verb: trimmed.toLowerCase() };
}

/** True when a parsed MCP server identifier names a gbrain server (e.g., `gbrain`, `gbrain-io`, `claude_ai_gbrain`). */
export function isGbrainMcpServer(server: string | null): boolean {
  if (server === null) return false;
  return /(?:^|[_-])gbrain(?:$|[_-])/i.test(server);
}

/** Default deterministic classifier for gbrain lookups, gbrain writes, file/grep reads, and other tools. */
export function classifyToolCall(toolName: string, input: Record<string, unknown> = {}): ToolCategory {
  const { server, verb } = parseToolNamespace(toolName);

  if (isGbrainMcpServer(server)) {
    if (GBRAIN_WRITE_VERBS.has(verb)) return 'gbrain_write';
    return 'gbrain_lookup';
  }
  // Explicitly namespaced non-gbrain MCP server (e.g. mcp__exa__search, mcp__docs__search):
  // never match bare gbrain verbs against another server's tools.
  if (server !== null) {
    if (FS_MCP_SERVER_RE.test(server) && READ_FILE_OR_GREP_TOOLS.has(verb)) {
      return 'read_file_or_grep';
    }
    return 'other';
  }

  if (GBRAIN_WRITE_VERBS.has(verb)) return 'gbrain_write';
  if (GBRAIN_LOOKUP_VERBS.has(verb)) return 'gbrain_lookup';
  if (READ_FILE_OR_GREP_TOOLS.has(verb)) return 'read_file_or_grep';
  if (SHELL_TOOL_NAMES.has(verb)) {
    return classifyShellCommand(extractShellCommandString(input));
  }
  return 'other';
}

export function isGbrainToolCategory(category: ToolCategory): boolean {
  return category === 'gbrain_lookup' || category === 'gbrain_write';
}

// ─── Parsed Transcript Structures ────────────────────────────────────

export interface NormalizedUsage {
  /** Total prompt/context tokens reported by the provider entering this turn. */
  context_tokens: number;
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
}

export interface ParsedToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
  category: ToolCategory;
  turn_index: number;
  event_index: number;
  parent_tool_use_id: string | null;
}

export interface ParsedToolResult {
  tool_use_id: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  category: ToolCategory;
  content: string;
  bytes: number;
  tokens: number;
  is_error: boolean;
  evicted: boolean;
  eviction_reason: 'compaction' | 'explicit_flag' | 'cleared_stub' | null;
  delivered_after_turn_index: number;
  /** Turn index at which an explicit clear/eviction occurred (null if never cleared or evicted at delivery). */
  evicted_after_turn_index: number | null;
  compaction_epoch: number;
  event_index: number;
  parent_tool_use_id: string | null;
}

export interface LogicalAssistantTurn {
  turn_index: number;
  message_ids: string[];
  text: string;
  tool_uses: ParsedToolUse[];
  usage: NormalizedUsage | null;
  event_indices: number[];
  compaction_epoch: number;
  /** Visible non-thinking assistant tokens cached with the parse-time token counter. */
  visible_tokens?: number;
}

export interface UserTextEvent {
  epoch: number;
  /** Substantive turn count already emitted when this user prompt arrived. */
  before_turn_index: number;
  tokens: number;
}

export interface ParsedTranscript {
  session_id: string | null;
  model: string | null;
  token_counter: TokenCounterKind;
  events_total: number;
  recognized_events: number;
  unrecognized_tool_like_events: number;
  malformed_lines: number;
  malformed_line_numbers: number[];
  skipped_subagent_events: number;
  compaction_events: number;
  isolated_thinking_gap_events: number;
  isolated_thinking_tokens: number;
  duplicate_tool_result_events: number;
  turns: LogicalAssistantTurn[];
  tool_uses: ParsedToolUse[];
  tool_results: ParsedToolResult[];
  user_text_events: UserTextEvent[];
  result_event_text: string | null;
  result_event_usage: NormalizedUsage | null;
}

export interface ParseTranscriptOptions {
  /** Include events carrying non-null `parent_tool_use_id` (default false: main agent context only). */
  includeSubagentEvents?: boolean;
  /** Throw `TranscriptParseError` on malformed JSON lines instead of counting and skipping (default false). */
  strict?: boolean;
  /** Custom tool classifier override. */
  toolClassifier?: ToolClassifier;
  /** Custom token counter (default cl100k_base via @dqbd/tiktoken). */
  tokenCounter?: TokenCounter;
}

const CLEARED_TOOL_RESULT_PATTERNS = [
  /^\[?\s*tool[_\s-]?result\s+(?:cleared|pruned|evicted|omitted)\s*\]?$/i,
  /^<\s*tool[_\s-]?result[_\s-]?(?:cleared|pruned|evicted)\s*\/?>$/i,
];

function isClearedToolResultStub(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 96) return false;
  return CLEARED_TOOL_RESULT_PATTERNS.some(re => re.test(trimmed));
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseJsonObjectSafe(raw: unknown): Record<string, unknown> {
  if (asRecord(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return asRecord(parsed) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

function normalizeProviderUsage(raw: unknown): NormalizedUsage | null {
  const u = asRecord(raw);
  if (!u) return null;
  const num = (k: string): number => {
    const v = u[k];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
  };
  const promptTokens = num('prompt_tokens');
  const inputTokens = num('input_tokens');
  const cacheCreate = num('cache_creation_input_tokens') || num('cache_write_tokens');
  const anthropicCacheRead = num('cache_read_input_tokens');
  const openaiCachedInput = num('cached_input_tokens');
  const cacheRead = anthropicCacheRead || openaiCachedInput;
  const outputTokens = num('output_tokens') || num('completion_tokens');

  // Anthropic's cache_read_input_tokens + cache_creation_input_tokens are additive to input_tokens.
  // OpenAI/Codex's cached_input_tokens is a subset ALREADY included in input_tokens (never add twice).
  const contextTokens = promptTokens > 0
    ? promptTokens
    : anthropicCacheRead > 0 || cacheCreate > 0
      ? inputTokens + cacheCreate + anthropicCacheRead
      : Math.max(inputTokens, openaiCachedInput);

  if (contextTokens === 0 && outputTokens === 0) return null;
  return {
    context_tokens: contextTokens,
    input_tokens: promptTokens > 0 ? promptTokens : inputTokens,
    cache_creation_input_tokens: cacheCreate,
    cache_read_input_tokens: cacheRead,
    output_tokens: outputTokens,
  };
}

function flattenToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else {
        const rec = asRecord(block);
        if (!rec) continue;
        if (typeof rec.text === 'string') {
          parts.push(rec.text);
        } else if (typeof rec.content === 'string') {
          parts.push(rec.content);
        } else if (rec.type === 'json' && rec.json !== undefined) {
          parts.push(JSON.stringify(rec.json));
        } else if (rec.type === 'image') {
          parts.push('[image]');
        } else {
          parts.push(JSON.stringify(rec));
        }
      }
    }
    return parts.join('\n');
  }
  if (content !== null && content !== undefined) {
    return JSON.stringify(content);
  }
  return '';
}

function extractThinkingText(block: Record<string, unknown>): string {
  if (typeof block.thinking === 'string') return block.thinking;
  if (typeof block.data === 'string') return block.data;
  if (typeof block.reasoning === 'string') return block.reasoning;
  if (typeof block.text === 'string') return block.text;
  if (Array.isArray(block.summary)) {
    return block.summary.map(s => (typeof s === 'string' ? s : String(asRecord(s)?.text ?? ''))).join('\n');
  }
  return '';
}

function isThinkingBlockType(type: unknown): boolean {
  return type === 'thinking' || type === 'redacted_thinking' || type === 'reasoning' || type === 'thought';
}

function parseRawEvents(raw: string, strict: boolean): { events: Array<{ line: number; obj: Record<string, unknown> }>; malformed: number[] } {
  const trimmed = raw.trim();
  if (!trimmed) return { events: [], malformed: [] };

  // 1. JSON array transcript
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        const events: Array<{ line: number; obj: Record<string, unknown> }> = [];
        const malformed: number[] = [];
        for (let i = 0; i < arr.length; i++) {
          const rec = asRecord(arr[i]);
          if (rec) events.push({ line: i + 1, obj: rec });
          else {
            malformed.push(i + 1);
            if (strict) throw new TranscriptParseError(`Expected JSON object at array index ${i}`, i + 1);
          }
        }
        return { events, malformed };
      }
    } catch (err) {
      if (err instanceof TranscriptParseError) throw err;
      if (strict) throw new TranscriptParseError('Invalid JSON array transcript', 1);
      return { events: [], malformed: [1] };
    }
  }

  // 2. Whole-file JSON object (compact with trailing newline OR pretty-printed multi-line wrapper)
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const whole = JSON.parse(trimmed);
      const single = asRecord(whole);
      if (single) {
        const nested = Array.isArray(single.events)
          ? single.events
          : Array.isArray(single.messages)
            ? single.messages
            : Array.isArray(single.transcript)
              ? single.transcript
              : null;
        if (nested) {
          const events: Array<{ line: number; obj: Record<string, unknown> }> = [];
          const malformed: number[] = [];
          for (let i = 0; i < nested.length; i++) {
            const rec = asRecord(nested[i]);
            if (rec) events.push({ line: i + 1, obj: rec });
            else {
              malformed.push(i + 1);
              if (strict) throw new TranscriptParseError(`Expected JSON object at wrapper index ${i}`, i + 1);
            }
          }
          return { events, malformed };
        }
        return { events: [{ line: 1, obj: single }], malformed: [] };
      }
    } catch (err) {
      if (err instanceof TranscriptParseError) throw err;
      // Multi-line JSONL stream-json falls through cleanly below.
    }
  }

  // 3. Newline-delimited JSONL (stream-json)
  const lines = raw.split(/\r?\n/);
  const events: Array<{ line: number; obj: Record<string, unknown> }> = [];
  const malformed: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const lineStr = lines[i]!.trim();
    if (!lineStr) continue;
    try {
      const parsed = JSON.parse(lineStr);
      const rec = asRecord(parsed);
      if (rec) {
        events.push({ line: i + 1, obj: rec });
      } else {
        malformed.push(i + 1);
        if (strict) throw new TranscriptParseError(`Expected JSON object on line ${i + 1}`, i + 1);
      }
    } catch (err) {
      if (err instanceof TranscriptParseError) throw err;
      malformed.push(i + 1);
      if (strict) throw new TranscriptParseError(`Malformed JSON on line ${i + 1}`, i + 1);
    }
  }
  return { events, malformed };
}

/**
 * Parses a stream-json transcript (Claude Code, Anthropic messages, OpenAI chat/responses,
 * agent-runtime, or Codex `exec --json`) into logical assistant turns, tool calls,
 * tool results, compaction boundaries, and isolated thinking/empty gap counts.
 */
export function parseStreamJsonTranscript(raw: string, opts: ParseTranscriptOptions = {}): ParsedTranscript {
  const includeSubagent = opts.includeSubagentEvents ?? false;
  const strict = opts.strict ?? false;
  const classifier = opts.toolClassifier ?? classifyToolCall;
  const countTokens = opts.tokenCounter ?? defaultTokenCounter;
  const tokenCounterKind = resolveTokenCounterKind(opts.tokenCounter);

  const { events, malformed } = parseRawEvents(raw, strict);

  let sessionId: string | null = null;
  let model: string | null = null;
  let recognizedEvents = 0;
  let unrecognizedToolLikeEvents = 0;
  let skippedSubagentEvents = 0;
  let compactionEvents = 0;
  let compactionEpoch = 0;
  let isolatedThinkingGapEvents = 0;
  let isolatedThinkingTokens = 0;
  let duplicateToolResultEvents = 0;
  let resultEventText: string | null = null;
  let resultEventUsage: NormalizedUsage | null = null;

  const turns: LogicalAssistantTurn[] = [];
  const toolUses: ParsedToolUse[] = [];
  const toolUseById = new Map<string, ParsedToolUse>();
  const toolResults: ParsedToolResult[] = [];
  const toolResultIndexById = new Map<string, number>();
  const userTextEvents: UserTextEvent[] = [];
  const pendingUsageByMessageId = new Map<string, NormalizedUsage>();
  const turnByMessageId = new Map<string, LogicalAssistantTurn>();

  let currentTurn: LogicalAssistantTurn | null = null;
  let syntheticToolSeq = 0;

  const closeCurrentTurn = () => {
    currentTurn = null;
  };

  const ensureTurnForAssistant = (eventIndex: number, messageId: string | null): LogicalAssistantTurn => {
    // Reattach to an existing turn in the current compaction epoch when stream-json
    // interleaves a tool_result between split frames of the same assistant message.id.
    if (messageId) {
      const existing = turnByMessageId.get(messageId);
      if (existing && existing.compaction_epoch === compactionEpoch) {
        if (!existing.event_indices.includes(eventIndex)) existing.event_indices.push(eventIndex);
        currentTurn = existing;
        return existing;
      }
    }
    if (!currentTurn) {
      currentTurn = {
        turn_index: turns.length,
        message_ids: messageId ? [messageId] : [],
        text: '',
        tool_uses: [],
        usage: null,
        event_indices: [eventIndex],
        compaction_epoch: compactionEpoch,
      };
      turns.push(currentTurn);
    } else {
      if (messageId && !currentTurn.message_ids.includes(messageId)) {
        currentTurn.message_ids.push(messageId);
      }
      if (!currentTurn.event_indices.includes(eventIndex)) {
        currentTurn.event_indices.push(eventIndex);
      }
    }
    if (messageId) turnByMessageId.set(messageId, currentTurn);
    return currentTurn;
  };

  const recordToolUse = (
    turn: LogicalAssistantTurn,
    id: string,
    name: string,
    input: Record<string, unknown>,
    eventIndex: number,
    parentToolUseId: string | null,
  ) => {
    const category = classifier(name, input);
    const existing = toolUseById.get(id);
    if (existing && existing.turn_index === turn.turn_index) {
      const nextKeys = Object.keys(input).length;
      if (nextKeys > 0 && nextKeys >= Object.keys(existing.input).length) {
        existing.input = input;
        existing.category = classifier(name, input);
      }
      return;
    }
    const tu: ParsedToolUse = {
      id,
      name,
      input,
      category,
      turn_index: turn.turn_index,
      event_index: eventIndex,
      parent_tool_use_id: parentToolUseId,
    };
    toolUses.push(tu);
    toolUseById.set(id, tu);
    turn.tool_uses.push(tu);
  };

  const recordToolResult = (
    toolUseId: string,
    content: string,
    isError: boolean,
    explicitEvicted: boolean,
    eventIndex: number,
    parentToolUseId: string | null,
    explicitToolName?: string,
  ) => {
    const linked = toolUseById.get(toolUseId);
    const toolName = linked?.name ?? explicitToolName ?? 'unknown';
    const toolInput = linked?.input ?? {};
    const category = linked?.category ?? (explicitToolName ? classifier(explicitToolName, toolInput) : 'other');
    const clearedStub = isClearedToolResultStub(content);
    const evicted = explicitEvicted || clearedStub;
    const evictionReason: ParsedToolResult['eviction_reason'] = explicitEvicted
      ? 'explicit_flag'
      : clearedStub
        ? 'cleared_stub'
        : null;
    const currentLastTurnIdx = turns.length > 0 ? turns.length - 1 : -1;

    const existingIdx = toolResultIndexById.get(toolUseId);
    if (existingIdx !== undefined) {
      duplicateToolResultEvents++;
      const prev = toolResults[existingIdx]!;
      // Preserve original delivered payload & bytes idempotently on first AND repeated clear markers.
      if (evicted && prev.bytes > 0) {
        if (!prev.evicted) {
          prev.evicted = true;
          prev.eviction_reason = evictionReason;
          prev.evicted_after_turn_index = currentLastTurnIdx;
        }
        return;
      }
    }

    const bytes = Buffer.byteLength(content, 'utf8');
    const tokens = countTokens(content);
    const deliveredAfterTurnIndex = linked ? linked.turn_index : currentLastTurnIdx;

    const record: ParsedToolResult = {
      tool_use_id: toolUseId,
      tool_name: toolName,
      tool_input: toolInput,
      category,
      content,
      bytes,
      tokens,
      is_error: isError,
      evicted,
      eviction_reason: evictionReason,
      delivered_after_turn_index: deliveredAfterTurnIndex,
      evicted_after_turn_index: evicted ? currentLastTurnIdx : null,
      compaction_epoch: compactionEpoch,
      event_index: eventIndex,
      parent_tool_use_id: parentToolUseId,
    };

    if (existingIdx !== undefined) {
      toolResults[existingIdx] = record;
    } else {
      toolResultIndexById.set(toolUseId, toolResults.length);
      toolResults.push(record);
    }
  };

  const markCompaction = () => {
    closeCurrentTurn();
    turnByMessageId.clear();
    compactionEvents++;
    compactionEpoch++;
    for (const r of toolResults) {
      if (!r.evicted) {
        r.evicted = true;
        r.eviction_reason = 'compaction';
      }
    }
  };

  const processAssistantPayload = (
    payload: Record<string, unknown>,
    eventIndex: number,
    parentToolUseId: string | null,
  ) => {
    if (!model && typeof payload.model === 'string') model = payload.model;
    const messageId = typeof payload.id === 'string' ? payload.id : null;
    const usage = normalizeProviderUsage(payload.usage);

    const textParts: string[] = [];
    const postInlineResultTextParts: string[] = [];
    const extractedToolUses: Array<{ id: string; name: string; input: Record<string, unknown> }> = [];
    const extractedInlineToolResults: Array<{ toolUseId: string; body: string; isError: boolean; evicted: boolean }> = [];
    let eventThinkingTokens = 0;

    const content = payload.content;
    if (typeof content === 'string') {
      if (content.trim().length > 0) textParts.push(content);
    } else if (Array.isArray(content)) {
      for (const rawBlock of content) {
        if (typeof rawBlock === 'string') {
          if (rawBlock.trim().length > 0) {
            if (extractedInlineToolResults.length > 0) postInlineResultTextParts.push(rawBlock);
            else textParts.push(rawBlock);
          }
          continue;
        }
        const block = asRecord(rawBlock);
        if (!block) continue;
        if (isThinkingBlockType(block.type)) {
          eventThinkingTokens += countTokens(extractThinkingText(block));
          continue;
        }
        if (block.type === 'text' || block.type === 'output_text') {
          const t = typeof block.text === 'string' ? block.text : '';
          if (t.trim().length > 0) {
            if (extractedInlineToolResults.length > 0) postInlineResultTextParts.push(t);
            else textParts.push(t);
          }
          continue;
        }
        if (block.type === 'tool_use' || block.type === 'server_tool_use' || block.type === 'mcp_tool_use' || block.type === 'function_call') {
          const rawName = String(block.name ?? '');
          if (!rawName) continue;
          const serverName = typeof block.server_name === 'string' && block.server_name.trim().length > 0
            ? block.server_name.trim()
            : typeof block.server === 'string' && block.server.trim().length > 0
              ? block.server.trim()
              : null;
          const name = serverName && !/^mcp__/i.test(rawName) && !rawName.includes(':')
            ? `mcp__${serverName}__${rawName}`
            : rawName;
          const id = typeof block.id === 'string' && block.id
            ? block.id
            : typeof block.call_id === 'string' && block.call_id
              ? block.call_id
              : `toolu_synth_${++syntheticToolSeq}`;
          const input = parseJsonObjectSafe(block.input ?? block.arguments);
          extractedToolUses.push({ id, name, input });
          continue;
        }
        if (block.type === 'mcp_tool_result' || block.type === 'server_tool_result' || block.type === 'web_search_tool_result') {
          const toolUseId = typeof block.tool_use_id === 'string' && block.tool_use_id
            ? block.tool_use_id
            : `toolu_orphan_${++syntheticToolSeq}`;
          const body = flattenToolResultContent(block.content);
          const explicitEvicted = block.evicted === true || block.cleared === true || block.pruned === true;
          extractedInlineToolResults.push({ toolUseId, body, isError: block.is_error === true, evicted: explicitEvicted });
        }
      }
    }

    if (Array.isArray(payload.tool_calls)) {
      for (const rawTc of payload.tool_calls) {
        const tc = asRecord(rawTc);
        if (!tc) continue;
        const fn = asRecord(tc.function);
        const name = String(fn?.name ?? tc.name ?? '');
        if (!name) continue;
        const id = typeof tc.id === 'string' && tc.id ? tc.id : `toolu_synth_${++syntheticToolSeq}`;
        const input = parseJsonObjectSafe(fn?.arguments ?? tc.arguments ?? tc.input);
        extractedToolUses.push({ id, name, input });
      }
    }

    isolatedThinkingTokens += eventThinkingTokens;

    if (textParts.length === 0 && extractedToolUses.length === 0 && extractedInlineToolResults.length === 0) {
      isolatedThinkingGapEvents++;
      if (messageId && usage && usage.context_tokens > 0 && !pendingUsageByMessageId.has(messageId)) {
        pendingUsageByMessageId.set(messageId, usage);
      }
      return;
    }

    if (textParts.length > 0 || extractedToolUses.length > 0) {
      const turn = ensureTurnForAssistant(eventIndex, messageId);
      if (textParts.length > 0) {
        const joined = textParts.join('\n');
        turn.text = turn.text ? `${turn.text}\n${joined}` : joined;
      }
      for (const tu of extractedToolUses) {
        recordToolUse(turn, tu.id, tu.name, tu.input, eventIndex, parentToolUseId);
      }
      const effectiveUsage = usage ?? (messageId ? pendingUsageByMessageId.get(messageId) ?? null : null);
      if (effectiveUsage && effectiveUsage.context_tokens > 0) {
        if (!turn.usage || effectiveUsage.context_tokens >= turn.usage.context_tokens) {
          turn.usage = effectiveUsage;
        }
      }
    }
    if (extractedInlineToolResults.length > 0) {
      for (const ir of extractedInlineToolResults) {
        recordToolResult(ir.toolUseId, ir.body, ir.isError, ir.evicted, eventIndex, parentToolUseId);
      }
      // Inline server-executed tool results (e.g. Anthropic mcp_tool_result) close the calling turn
      // so subsequent text or frames start a distinct reaction turn.
      closeCurrentTurn();
      if (postInlineResultTextParts.length > 0) {
        const followTurn = ensureTurnForAssistant(eventIndex, null);
        const joined = postInlineResultTextParts.join('\n');
        followTurn.text = followTurn.text ? `${followTurn.text}\n${joined}` : joined;
      }
    }
  };

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!.obj;
    if (!sessionId && typeof ev.session_id === 'string') sessionId = ev.session_id;
    if (!sessionId && typeof ev.thread_id === 'string') sessionId = ev.thread_id;
    if (!model && typeof ev.model === 'string') model = ev.model;

    const parentToolUseId = typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id.length > 0
      ? ev.parent_tool_use_id
      : null;
    if (parentToolUseId !== null && !includeSubagent) {
      skippedSubagentEvents++;
      continue;
    }

    const evType = typeof ev.type === 'string' ? ev.type : null;
    const evSubtype = typeof ev.subtype === 'string' ? ev.subtype : null;
    const evRole = typeof ev.role === 'string' ? ev.role : null;

    if (
      (evType === 'system' && (evSubtype === 'compact_boundary' || evSubtype === 'compaction' || evSubtype === 'context_compaction' || evSubtype === 'context_cleared'))
      || evType === 'compact_boundary'
      || evType === 'compaction'
      || evType === 'context_compaction'
      || (evType === 'summary' && ev.isCompactSummary === true)
    ) {
      recognizedEvents++;
      markCompaction();
      continue;
    }

    if (evType === 'system' || evType === 'thread.started' || evType === 'turn.started') {
      recognizedEvents++;
      continue;
    }

    if (evType === 'turn.completed') {
      recognizedEvents++;
      const u = normalizeProviderUsage(ev.usage);
      if (u && turns.length > 0) {
        const last = turns[turns.length - 1]!;
        if (!last.usage || u.context_tokens >= last.usage.context_tokens) last.usage = u;
      }
      closeCurrentTurn();
      continue;
    }

    // Codex `exec --json` item.started / item.updated / item.completed dialect (eval/runner/cat41/transcript.ts)
    if ((evType === 'item.started' || evType === 'item.updated' || evType === 'item.completed') && asRecord(ev.item)) {
      recognizedEvents++;
      const isCompleted = evType === 'item.completed';
      const item = ev.item as Record<string, unknown>;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'reasoning') {
        if (isCompleted) {
          isolatedThinkingGapEvents++;
          isolatedThinkingTokens += countTokens(String(item.text ?? item.reasoning ?? ''));
        }
      } else if (itemType === 'agent_message') {
        if (isCompleted) {
          const text = String(item.text ?? '');
          if (text.trim().length === 0) {
            isolatedThinkingGapEvents++;
          } else {
            const turn = ensureTurnForAssistant(i, typeof item.id === 'string' ? item.id : null);
            turn.text = turn.text ? `${turn.text}\n${text}` : text;
          }
        }
      } else if (itemType === 'command_execution' || itemType === 'local_shell_call' || itemType === 'shell_call') {
        const actionRec = asRecord(item.action);
        const rawCmd = item.command ?? actionRec?.command ?? '';
        const cmdVal: string | string[] = Array.isArray(rawCmd) ? rawCmd.map(String) : String(rawCmd);
        const hasCmd = Array.isArray(cmdVal) ? cmdVal.length > 0 : cmdVal.length > 0;
        const id = typeof item.id === 'string' && item.id
          ? item.id
          : typeof item.call_id === 'string' && item.call_id
            ? item.call_id
            : `codex_cmd_${++syntheticToolSeq}`;
        const existingUse = toolUseById.get(id);
        if (!existingUse) {
          const turn = ensureTurnForAssistant(i, null);
          recordToolUse(turn, id, 'Bash', { command: cmdVal }, i, parentToolUseId);
        } else if (hasCmd && !existingUse.input.command) {
          existingUse.input = { command: cmdVal };
          existingUse.category = classifier('Bash', existingUse.input);
        }
        if (isCompleted) {
          closeCurrentTurn();
          const out = String(item.aggregated_output ?? item.output ?? '');
          const isErr = item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0);
          recordToolResult(id, out, isErr, false, i, parentToolUseId, 'Bash');
        }
      } else if (itemType === 'mcp_tool_call') {
        const server = typeof item.server === 'string' && item.server.trim()
          ? item.server.trim()
          : typeof item.server_name === 'string' && item.server_name.trim()
            ? item.server_name.trim()
            : null;
        const tool = String(item.tool ?? item.name ?? '');
        const fullName = server && !/^mcp__/i.test(tool) && !tool.includes(':') ? `mcp__${server}__${tool}` : tool;
        const id = typeof item.id === 'string' && item.id ? item.id : `codex_mcp_${++syntheticToolSeq}`;
        const args = parseJsonObjectSafe(item.arguments);
        const existingUse = toolUseById.get(id);
        if (!existingUse) {
          const turn = ensureTurnForAssistant(i, null);
          recordToolUse(turn, id, fullName, args, i, parentToolUseId);
        } else if (Object.keys(args).length > Object.keys(existingUse.input).length) {
          existingUse.input = args;
          existingUse.category = classifier(fullName, args);
        }
        if (isCompleted) {
          closeCurrentTurn();
          const resObj = asRecord(item.result);
          const errText = item.error ? flattenToolResultContent(asRecord(item.error)?.message ?? item.error) : '';
          const body = resObj ? flattenToolResultContent(resObj.content ?? resObj) : errText;
          const isErr = item.status === 'failed' || Boolean(item.error) || resObj?.is_error === true || resObj?.isError === true;
          recordToolResult(id, body, isErr, false, i, parentToolUseId, fullName);
        }
      } else if (itemType === 'web_search') {
        const id = typeof item.id === 'string' && item.id ? item.id : `codex_web_${++syntheticToolSeq}`;
        if (!toolUseById.has(id)) {
          const turn = ensureTurnForAssistant(i, null);
          recordToolUse(turn, id, 'web_search', { query: item.query ?? '' }, i, parentToolUseId);
        }
      } else if (/(?:call|command|exec|tool|shell)/i.test(itemType)) {
        unrecognizedToolLikeEvents++;
      }
      continue;
    }

    // OpenAI Responses API top-level local_shell_call / shell_call
    if (evType === 'local_shell_call' || evType === 'shell_call') {
      recognizedEvents++;
      const actionRec = asRecord(ev.action);
      const rawCmd = ev.command ?? actionRec?.command ?? '';
      const cmdVal: string | string[] = Array.isArray(rawCmd) ? rawCmd.map(String) : String(rawCmd);
      const id = typeof ev.call_id === 'string' && ev.call_id
        ? ev.call_id
        : typeof ev.id === 'string' && ev.id
          ? ev.id
          : `resp_shell_${++syntheticToolSeq}`;
      const turn = ensureTurnForAssistant(i, null);
      recordToolUse(turn, id, 'Bash', { command: cmdVal }, i, parentToolUseId);
      continue;
    }

    if (
      evType === 'assistant'
      || ((evType === null || (evType === 'message' && typeof ev.message_type !== 'string')) && evRole === 'assistant')
    ) {
      recognizedEvents++;
      const msg = asRecord(ev.message) ?? ev;
      processAssistantPayload(msg, i, parentToolUseId);
      continue;
    }

    if (
      evType === 'user'
      || ((evType === null || (evType === 'message' && typeof ev.message_type !== 'string')) && evRole === 'user')
    ) {
      recognizedEvents++;
      closeCurrentTurn();
      const msg = asRecord(ev.message) ?? ev;
      const content = msg.content;
      const beforeTurnIdx = turns.length;
      if (typeof content === 'string') {
        const tok = countTokens(content);
        if (tok > 0) userTextEvents.push({ epoch: compactionEpoch, before_turn_index: beforeTurnIdx, tokens: tok });
      } else if (Array.isArray(content)) {
        for (const rawBlock of content) {
          if (typeof rawBlock === 'string') {
            const tok = countTokens(rawBlock);
            if (tok > 0) userTextEvents.push({ epoch: compactionEpoch, before_turn_index: beforeTurnIdx, tokens: tok });
            continue;
          }
          const block = asRecord(rawBlock);
          if (!block) continue;
          if (block.type === 'tool_result' || block.type === 'mcp_tool_result' || block.type === 'server_tool_result') {
            const toolUseId = typeof block.tool_use_id === 'string' && block.tool_use_id
              ? block.tool_use_id
              : `toolu_orphan_${++syntheticToolSeq}`;
            const body = flattenToolResultContent(block.content);
            const explicitEvicted = block.evicted === true || block.cleared === true || block.pruned === true;
            recordToolResult(toolUseId, body, block.is_error === true, explicitEvicted, i, parentToolUseId);
          } else if (block.type === 'text' && typeof block.text === 'string') {
            const tok = countTokens(block.text);
            if (tok > 0) userTextEvents.push({ epoch: compactionEpoch, before_turn_index: beforeTurnIdx, tokens: tok });
          }
        }
      }
      continue;
    }

    if (evRole === 'tool' || evType === 'function_call_output') {
      recognizedEvents++;
      closeCurrentTurn();
      const toolUseId = typeof ev.tool_call_id === 'string'
        ? ev.tool_call_id
        : typeof ev.call_id === 'string'
          ? ev.call_id
          : `toolu_orphan_${++syntheticToolSeq}`;
      const body = flattenToolResultContent(ev.content ?? ev.output ?? '');
      const explicitEvicted = ev.evicted === true || ev.cleared === true || ev.pruned === true;
      recordToolResult(
        toolUseId,
        body,
        ev.is_error === true,
        explicitEvicted,
        i,
        parentToolUseId,
        typeof ev.name === 'string' ? ev.name : undefined,
      );
      continue;
    }

    if (evType === 'function_call') {
      recognizedEvents++;
      const name = typeof ev.name === 'string' ? ev.name : '';
      if (name) {
        const turn = ensureTurnForAssistant(i, null);
        const id = typeof ev.call_id === 'string' && ev.call_id ? ev.call_id : `toolu_synth_${++syntheticToolSeq}`;
        recordToolUse(turn, id, name, parseJsonObjectSafe(ev.arguments ?? ev.input), i, parentToolUseId);
      }
      continue;
    }

    if (evType === 'message' && typeof ev.message_type === 'string') {
      if (ev.message_type === 'reasoning_message') {
        recognizedEvents++;
        isolatedThinkingGapEvents++;
        isolatedThinkingTokens += countTokens(String(ev.reasoning ?? ev.content ?? ''));
        continue;
      }
      if (ev.message_type === 'assistant_message') {
        recognizedEvents++;
        const text = String(ev.content ?? '');
        if (text.trim().length === 0) {
          isolatedThinkingGapEvents++;
        } else {
          const turn = ensureTurnForAssistant(i, typeof ev.id === 'string' ? ev.id : null);
          turn.text = turn.text ? `${turn.text}\n${text}` : text;
        }
        continue;
      }
      if (ev.message_type === 'tool_call_message' && asRecord(ev.tool_call)) {
        recognizedEvents++;
        const tc = ev.tool_call as Record<string, unknown>;
        const name = String(tc.name ?? '');
        if (name) {
          const turn = ensureTurnForAssistant(i, typeof ev.id === 'string' ? ev.id : null);
          const id = typeof tc.tool_call_id === 'string' && tc.tool_call_id ? tc.tool_call_id : `toolu_synth_${++syntheticToolSeq}`;
          recordToolUse(turn, id, name, parseJsonObjectSafe(tc.arguments), i, parentToolUseId);
        }
        continue;
      }
      if (ev.message_type === 'tool_return_message') {
        recognizedEvents++;
        closeCurrentTurn();
        const toolUseId = typeof ev.tool_call_id === 'string' && ev.tool_call_id
          ? ev.tool_call_id
          : `toolu_orphan_${++syntheticToolSeq}`;
        const body = flattenToolResultContent(ev.tool_return ?? ev.content ?? '');
        recordToolResult(toolUseId, body, String(ev.status ?? '') === 'error', false, i, parentToolUseId);
        continue;
      }
      if (ev.message_type === 'usage_statistics') {
        recognizedEvents++;
        // Skip cumulative multi-step session totals (step_count > 1); only attach per-step usage.
        const isCumulativeTotal = typeof ev.step_count === 'number' && ev.step_count > 1;
        if (!isCumulativeTotal) {
          const stepUsage = normalizeProviderUsage(ev.usage ?? ev);
          if (stepUsage && stepUsage.context_tokens > 0 && turns.length > 0) {
            const target = currentTurn ?? turns[turns.length - 1]!;
            if (!target.usage || stepUsage.context_tokens >= target.usage.context_tokens) {
              target.usage = stepUsage;
            }
          }
        }
        continue;
      }
    }

    if (evType === 'usage_statistics') {
      recognizedEvents++;
      const isCumulativeTotal = typeof ev.step_count === 'number' && ev.step_count > 1;
      if (!isCumulativeTotal) {
        const stepUsage = normalizeProviderUsage(ev.usage ?? ev);
        if (stepUsage && stepUsage.context_tokens > 0 && turns.length > 0) {
          const target = currentTurn ?? turns[turns.length - 1]!;
          if (!target.usage || stepUsage.context_tokens >= target.usage.context_tokens) {
            target.usage = stepUsage;
          }
        }
      }
      continue;
    }

    if (evType === 'result') {
      recognizedEvents++;
      closeCurrentTurn();
      if (typeof ev.result === 'string' && ev.result.trim().length > 0) {
        resultEventText = ev.result;
      }
      const resUsage = normalizeProviderUsage(ev.usage);
      if (resUsage) resultEventUsage = resUsage;
      continue;
    }

    // Track unrecognized tool/command-like event shapes so control-arm auditing fails closed.
    const itemTypeHint = asRecord(ev.item) && typeof (ev.item as Record<string, unknown>).type === 'string'
      ? String((ev.item as Record<string, unknown>).type)
      : '';
    if ((evType && /(?:call|command|exec|tool|shell)/i.test(evType)) || (itemTypeHint && /(?:call|command|exec|tool|shell)/i.test(itemTypeHint))) {
      unrecognizedToolLikeEvents++;
    }
  }

  for (const turn of turns) {
    let vis = turn.text ? countTokens(turn.text) : 0;
    for (const tu of turn.tool_uses) {
      vis += countTokens(tu.name) + countTokens(JSON.stringify(tu.input));
    }
    turn.visible_tokens = vis;
  }

  return {
    session_id: sessionId,
    model,
    token_counter: tokenCounterKind,
    events_total: events.length,
    recognized_events: recognizedEvents,
    unrecognized_tool_like_events: unrecognizedToolLikeEvents,
    malformed_lines: malformed.length,
    malformed_line_numbers: malformed,
    skipped_subagent_events: skippedSubagentEvents,
    compaction_events: compactionEvents,
    isolated_thinking_gap_events: isolatedThinkingGapEvents,
    isolated_thinking_tokens: isolatedThinkingTokens,
    duplicate_tool_result_events: duplicateToolResultEvents,
    turns,
    tool_uses: toolUses,
    tool_results: toolResults,
    user_text_events: userTextEvents,
    result_event_text: resultEventText,
    result_event_usage: resultEventUsage,
  };
}

// ─── Metric 1: Residual Context Occupancy (RCO) ──────────────────────

export interface PerTurnRcoSnapshot {
  turn_index: number;
  resident_tool_tokens_entering: number;
  resident_tool_tokens_at_turn_end: number;
  resident_gbrain_tool_tokens_at_turn_end: number;
  turn_context_tokens: number;
  rco_ratio: number | null;
}

export interface ResidualContextOccupancyMetrics {
  token_counter: TokenCounterKind;
  rco_ratio_basis: 'cross_tokenizer_approx' | 'same_tokenizer_estimated';
  resident_tool_tokens: number;
  resident_gbrain_tool_tokens: number;
  resident_other_tool_tokens: number;
  evicted_tool_tokens: number;
  total_delivered_tool_tokens: number;
  turn_end_context_tokens: number;
  context_tokens_source: 'provider_usage' | 'estimated_from_transcript';
  rco_ratio: number | null;
  gbrain_rco_ratio: number | null;
  compaction_events: number;
  isolated_thinking_gap_events: number;
  isolated_thinking_tokens: number;
  skipped_subagent_events: number;
  per_turn: PerTurnRcoSnapshot[];
}

function roundRatio(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function visibleAssistantTokens(turn: LogicalAssistantTurn, countTokens: TokenCounter): number {
  if (typeof turn.visible_tokens === 'number') return turn.visible_tokens;
  let total = turn.text ? countTokens(turn.text) : 0;
  for (const tu of turn.tool_uses) {
    total += countTokens(tu.name) + countTokens(JSON.stringify(tu.input));
  }
  return total;
}

function isResidentAtTurn(tr: ParsedToolResult, epoch: number, turnIdx: number): boolean {
  if (tr.compaction_epoch !== epoch) return false;
  if (tr.delivered_after_turn_index > turnIdx) return false;
  if (tr.evicted_after_turn_index !== null && tr.evicted_after_turn_index <= turnIdx) return false;
  return true;
}

function computeRco(parsed: ParsedTranscript, countTokens: TokenCounter): ResidualContextOccupancyMetrics {
  let residentToolTokens = 0;
  let residentGbrainToolTokens = 0;
  let residentOtherToolTokens = 0;
  let evictedToolTokens = 0;

  for (const tr of parsed.tool_results) {
    if (tr.evicted) {
      evictedToolTokens += tr.tokens;
    } else {
      residentToolTokens += tr.tokens;
      if (isGbrainToolCategory(tr.category)) residentGbrainToolTokens += tr.tokens;
      else residentOtherToolTokens += tr.tokens;
    }
  }
  const totalDeliveredToolTokens = residentToolTokens + evictedToolTokens;

  const latestEpoch = parsed.compaction_events;
  const latestEpochUserTokens = parsed.user_text_events
    .filter(e => e.epoch === latestEpoch)
    .reduce((acc, e) => acc + e.tokens, 0);

  let estimatedContextTokens = latestEpochUserTokens + residentToolTokens;
  for (const turn of parsed.turns) {
    if (turn.compaction_epoch !== latestEpoch) continue;
    estimatedContextTokens += visibleAssistantTokens(turn, countTokens);
  }

  let lastSubstantiveTurnWithUsage: LogicalAssistantTurn | null = null;
  for (let i = parsed.turns.length - 1; i >= 0; i--) {
    const t = parsed.turns[i]!;
    if (t.compaction_epoch !== latestEpoch) break;
    if (t.usage && t.usage.context_tokens > 0) {
      lastSubstantiveTurnWithUsage = t;
      break;
    }
  }

  let turnEndContextTokens = estimatedContextTokens;
  let contextTokensSource: 'provider_usage' | 'estimated_from_transcript' = 'estimated_from_transcript';

  if (lastSubstantiveTurnWithUsage?.usage) {
    const lastTurnIdx = lastSubstantiveTurnWithUsage.turn_index;
    // Include visible non-thinking assistant completion tokens for the last turn
    // (and any later turns lacking usage) plus trailing resident tool results,
    // strictly excluding thinking/redacted_thinking blocks.
    let postPromptTokens = visibleAssistantTokens(lastSubstantiveTurnWithUsage, countTokens);
    for (const later of parsed.turns) {
      if (later.compaction_epoch === latestEpoch && later.turn_index > lastTurnIdx) {
        postPromptTokens += visibleAssistantTokens(later, countTokens);
      }
    }
    for (const ue of parsed.user_text_events) {
      if (ue.epoch === latestEpoch && ue.before_turn_index > lastTurnIdx) {
        postPromptTokens += ue.tokens;
      }
    }
    const trailingResidentTokens = parsed.tool_results
      .filter(tr => !tr.evicted && tr.compaction_epoch === latestEpoch && tr.delivered_after_turn_index >= lastTurnIdx)
      .reduce((acc, tr) => acc + tr.tokens, 0);
    // Deduct results that were inside the provider prompt snapshot (< lastTurnIdx) and explicitly cleared at/after lastTurnIdx.
    const postSnapshotEvictedTokens = parsed.tool_results
      .filter(tr =>
        tr.evicted
        && tr.compaction_epoch === latestEpoch
        && tr.delivered_after_turn_index < lastTurnIdx
        && tr.evicted_after_turn_index !== null
        && tr.evicted_after_turn_index >= lastTurnIdx,
      )
      .reduce((acc, tr) => acc + tr.tokens, 0);
    turnEndContextTokens = Math.max(
      lastSubstantiveTurnWithUsage.usage.context_tokens + postPromptTokens + trailingResidentTokens - postSnapshotEvictedTokens,
      residentToolTokens,
    );
    contextTokensSource = 'provider_usage';
  }

  // O(N) prefix accumulation of visible assistant tokens per compaction epoch
  const cumVisibleByEpoch = new Map<number, number>();
  const perTurn: PerTurnRcoSnapshot[] = [];
  for (const turn of parsed.turns) {
    const epoch = turn.compaction_epoch;
    const thisTurnVisibleOut = visibleAssistantTokens(turn, countTokens);
    const cumVisible = (cumVisibleByEpoch.get(epoch) ?? 0) + thisTurnVisibleOut;
    cumVisibleByEpoch.set(epoch, cumVisible);

    const entering = parsed.tool_results
      .filter(tr =>
        tr.compaction_epoch === epoch
        && tr.delivered_after_turn_index < turn.turn_index
        && (tr.evicted_after_turn_index === null || tr.evicted_after_turn_index >= turn.turn_index),
      )
      .reduce((acc, tr) => acc + tr.tokens, 0);

    const endResults = parsed.tool_results.filter(tr => isResidentAtTurn(tr, epoch, turn.turn_index));
    const atEndTotal = endResults.reduce((acc, tr) => acc + tr.tokens, 0);
    const atEndGbrain = endResults
      .filter(tr => isGbrainToolCategory(tr.category))
      .reduce((acc, tr) => acc + tr.tokens, 0);

    const afterThisTurnTokens = endResults
      .filter(tr => tr.delivered_after_turn_index === turn.turn_index)
      .reduce((acc, tr) => acc + tr.tokens, 0);

    const clearedAtThisTurnTokens = parsed.tool_results
      .filter(tr =>
        tr.evicted
        && tr.compaction_epoch === epoch
        && tr.delivered_after_turn_index < turn.turn_index
        && tr.evicted_after_turn_index === turn.turn_index,
      )
      .reduce((acc, tr) => acc + tr.tokens, 0);

    let turnCtx: number;
    if (turn.usage && turn.usage.context_tokens > 0) {
      turnCtx = Math.max(
        turn.usage.context_tokens + thisTurnVisibleOut + afterThisTurnTokens - clearedAtThisTurnTokens,
        atEndTotal,
      );
    } else {
      // Sum only user prompts that had arrived at or before this turn (never future prompts).
      const userTokUpToTurn = parsed.user_text_events
        .filter(e => e.epoch === epoch && e.before_turn_index <= turn.turn_index)
        .reduce((acc, e) => acc + e.tokens, 0);
      turnCtx = Math.max(userTokUpToTurn + atEndTotal + cumVisible, atEndTotal);
    }

    perTurn.push({
      turn_index: turn.turn_index,
      resident_tool_tokens_entering: entering,
      resident_tool_tokens_at_turn_end: atEndTotal,
      resident_gbrain_tool_tokens_at_turn_end: atEndGbrain,
      turn_context_tokens: turnCtx,
      rco_ratio: turnCtx > 0 ? roundRatio(Math.min(1, atEndTotal / turnCtx)) : null,
    });
  }

  const rcoRatio = turnEndContextTokens > 0 ? roundRatio(Math.min(1, residentToolTokens / turnEndContextTokens)) : null;
  const gbrainRcoRatio = turnEndContextTokens > 0 ? roundRatio(Math.min(1, residentGbrainToolTokens / turnEndContextTokens)) : null;

  return {
    token_counter: parsed.token_counter,
    rco_ratio_basis: contextTokensSource === 'provider_usage' ? 'cross_tokenizer_approx' : 'same_tokenizer_estimated',
    resident_tool_tokens: residentToolTokens,
    resident_gbrain_tool_tokens: residentGbrainToolTokens,
    resident_other_tool_tokens: residentOtherToolTokens,
    evicted_tool_tokens: evictedToolTokens,
    total_delivered_tool_tokens: totalDeliveredToolTokens,
    turn_end_context_tokens: turnEndContextTokens,
    context_tokens_source: contextTokensSource,
    rco_ratio: rcoRatio,
    gbrain_rco_ratio: gbrainRcoRatio,
    compaction_events: parsed.compaction_events,
    isolated_thinking_gap_events: parsed.isolated_thinking_gap_events,
    isolated_thinking_tokens: parsed.isolated_thinking_tokens,
    skipped_subagent_events: parsed.skipped_subagent_events,
    per_turn: perTurn,
  };
}

// ─── Metric 2: Explore Sufficiency ───────────────────────────────────

export type ExploreReaction =
  | 'answered_or_moved_on'
  | 'queried_again'
  | 'read_file_or_grep'
  | 'unresolved';

export interface ExploreLookupRecord {
  tool_use_id: string;
  tool_name: string;
  turn_index: number;
  reaction: ExploreReaction;
  next_turn_index: number | null;
  next_turn_tools: string[];
  same_turn_parallel_tools: string[];
  mixed_followup: boolean;
}

export interface ExploreSufficiencyMetrics {
  total_gbrain_lookups: number;
  resolved_lookups: number;
  unresolved_lookups: number;
  counts: Record<ExploreReaction, number>;
  rates: {
    answered_or_moved_on: number | null;
    queried_again: number | null;
    read_file_or_grep: number | null;
  };
  /** Share of resolved gbrain lookups where the subsequent assistant turn answered or moved on. */
  sufficiency_rate: number | null;
  /** Count of parallel tool calls issued in the same assistant turn as a gbrain lookup (strictly ignored). */
  ignored_same_turn_parallel_calls: number;
  lookups: ExploreLookupRecord[];
}

function computeExploreSufficiency(parsed: ParsedTranscript): ExploreSufficiencyMetrics {
  const counts: Record<ExploreReaction, number> = {
    answered_or_moved_on: 0,
    queried_again: 0,
    read_file_or_grep: 0,
    unresolved: 0,
  };
  const lookups: ExploreLookupRecord[] = [];
  let ignoredSameTurnParallelCalls = 0;

  for (let tIdx = 0; tIdx < parsed.turns.length; tIdx++) {
    const turn = parsed.turns[tIdx]!;
    const gbrainLookupsInTurn = turn.tool_uses.filter(tu => tu.category === 'gbrain_lookup');
    if (gbrainLookupsInTurn.length === 0) continue;

    if (turn.tool_uses.length > 1) {
      ignoredSameTurnParallelCalls += turn.tool_uses.length - 1;
    }

    const candidateNext = tIdx + 1 < parsed.turns.length ? parsed.turns[tIdx + 1]! : null;
    // Never cross a compaction boundary when classifying the reaction to a lookup.
    const nextTurn = candidateNext && candidateNext.compaction_epoch === turn.compaction_epoch
      ? candidateNext
      : null;

    for (const lookup of gbrainLookupsInTurn) {
      const sameTurnParallelTools = turn.tool_uses
        .filter(other => other.id !== lookup.id)
        .map(other => other.name);

      if (!nextTurn) {
        // When a terminal result event delivered the final answer in the same compaction epoch
        // without a separate trailing assistant frame (e.g. agent-runtime), count it as answered_or_moved_on.
        const hasTerminalResult =
          tIdx === parsed.turns.length - 1
          && turn.compaction_epoch === parsed.compaction_events
          && Boolean(parsed.result_event_text && parsed.result_event_text.trim().length > 0);
        const terminalReaction: ExploreReaction = hasTerminalResult ? 'answered_or_moved_on' : 'unresolved';
        counts[terminalReaction]++;
        lookups.push({
          tool_use_id: lookup.id,
          tool_name: lookup.name,
          turn_index: turn.turn_index,
          reaction: terminalReaction,
          next_turn_index: null,
          next_turn_tools: [],
          same_turn_parallel_tools: sameTurnParallelTools,
          mixed_followup: false,
        });
        continue;
      }

      const nextTools = nextTurn.tool_uses;
      const hasReadOrGrep = nextTools.some(tu => tu.category === 'read_file_or_grep');
      const hasGbrainLookup = nextTools.some(tu => tu.category === 'gbrain_lookup');
      const mixedFollowup = hasReadOrGrep && hasGbrainLookup;

      let reaction: ExploreReaction;
      if (hasReadOrGrep) {
        reaction = 'read_file_or_grep';
      } else if (hasGbrainLookup) {
        reaction = 'queried_again';
      } else {
        reaction = 'answered_or_moved_on';
      }

      counts[reaction]++;
      lookups.push({
        tool_use_id: lookup.id,
        tool_name: lookup.name,
        turn_index: turn.turn_index,
        reaction,
        next_turn_index: nextTurn.turn_index,
        next_turn_tools: nextTools.map(tu => tu.name),
        same_turn_parallel_tools: sameTurnParallelTools,
        mixed_followup: mixedFollowup,
      });
    }
  }

  const total = lookups.length;
  const resolved = total - counts.unresolved;

  return {
    total_gbrain_lookups: total,
    resolved_lookups: resolved,
    unresolved_lookups: counts.unresolved,
    counts,
    rates: {
      answered_or_moved_on: resolved > 0 ? roundRatio(counts.answered_or_moved_on / resolved) : null,
      queried_again: resolved > 0 ? roundRatio(counts.queried_again / resolved) : null,
      read_file_or_grep: resolved > 0 ? roundRatio(counts.read_file_or_grep / resolved) : null,
    },
    sufficiency_rate: resolved > 0 ? roundRatio(counts.answered_or_moved_on / resolved) : null,
    ignored_same_turn_parallel_calls: ignoredSameTurnParallelCalls,
    lookups,
  };
}

// ─── Metric 3: Allocation Efficiency ─────────────────────────────────

export type GroundingMatchKind = 'citation' | 'span' | 'identifier' | 'none';
export type FinalAnswerSource = 'explicit' | 'submit_answer' | 'result_event' | 'last_assistant_text' | 'none';

export interface DeliveredUnitAudit {
  unit_key: string;
  unit_id: string;
  tool_use_id: string;
  tool_name: string;
  is_gbrain: boolean;
  bytes: number;
  used: boolean;
  match_kind: GroundingMatchKind;
  matched_evidence: string | null;
  duplicate_of: string | null;
}

export interface AllocationEfficiencyMetrics {
  /** Sum of extracted page/chunk unit bytes across all tool responses. */
  total_delivered_bytes: number;
  /** Raw UTF-8 bytes of all tool_result strings before unit extraction (includes JSON envelopes). */
  raw_tool_response_bytes: number;
  used_bytes: number;
  unused_bytes: number;
  unique_used_bytes: number;
  duplicate_delivered_bytes: number;
  gbrain_delivered_bytes: number;
  gbrain_used_bytes: number;
  /** Share of delivered tool-response bytes from pages/chunks the final answer drew on. */
  allocation_efficiency: number | null;
  gbrain_allocation_efficiency: number | null;
  /** Share of delivered bytes from unique (non-duplicate) used pages/chunks. */
  unique_allocation_efficiency: number | null;
  units_total: number;
  units_used: number;
  units_unused: number;
  final_answer_source: FinalAnswerSource;
  units: DeliveredUnitAudit[];
}

interface ExtractedUnit {
  unit_id: string;
  aliases: string[];
  title: string | null;
  card_index: number | null;
  body: string;
  bytes: number;
  ungroundable?: boolean;
}

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'at', 'by', 'for', 'with',
  'about', 'against', 'between', 'into', 'through', 'during', 'before', 'after', 'above', 'below',
  'to', 'from', 'up', 'down', 'in', 'out', 'on', 'off', 'over', 'under', 'again', 'further', 'once',
  'here', 'there', 'where', 'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most',
  'other', 'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than', 'too', 'very',
  'can', 'will', 'just', 'should', 'now', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'this', 'that', 'these', 'those', 'it', 'its',
  'of', 'as', 'we', 'they', 'he', 'she', 'you', 'i', 'our', 'their', 'your', 'my',
]);

const CONTAINER_ARRAY_KEYS = [
  'results', 'hits', 'pages', 'chunks', 'files', 'items', 'facts',
  'documents', 'entities', 'sections', 'matches', 'nodes', 'cards',
] as const;

const UNIT_ID_KEYS = ['slug', 'path', 'file_path', 'file', 'chunk_id', 'page_id', 'source_id', 'uri', 'id'] as const;
const UNIT_BODY_KEYS = ['content', 'compiled_truth', 'body', 'text', 'snippet', 'excerpt', 'source', 'summary', 'fact', 'value'] as const;

export function normalizeUnitRef(ref: string): string {
  return ref
    .trim()
    .replace(/^`+|`+$/g, '')
    .replace(/^["']+|["']+$/g, '')
    .replace(/^\.?\//, '')
    .replace(/^\/+/, '')
    .replace(/#.*$/, '')
    .toLowerCase();
}

function stripMdExt(ref: string): string {
  return ref.endsWith('.md') ? ref.slice(0, -3) : ref;
}

function tryExtractJsonFromText(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // fall through
    }
  }
  const fence = /```json\s*([\s\S]*?)```/i.exec(trimmed);
  if (fence?.[1]) {
    try {
      return JSON.parse(fence[1].trim());
    } catch {
      // fall through
    }
  }
  const braceIdx = trimmed.indexOf('{');
  if (braceIdx > 0 && braceIdx < 512) {
    try {
      return JSON.parse(trimmed.slice(braceIdx));
    } catch {
      // not JSON
    }
  }
  return undefined;
}

function collectObjectBodyText(obj: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of UNIT_BODY_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) parts.push(val);
  }
  if (typeof obj.title === 'string' && obj.title.trim().length > 0) parts.push(obj.title);
  if (parts.length > 0) return parts.join('\n');
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'type' || k === 'score' || k === 'rank') continue;
    if (typeof v === 'string' && v.trim().length > 0) parts.push(v);
  }
  return parts.join('\n');
}

function extractUnitFromJsonObject(
  obj: Record<string, unknown>,
  fallbackId: string,
  cardIndex: number | null,
  explicitBytes?: number,
): ExtractedUnit {
  const aliases: string[] = [];
  for (const key of UNIT_ID_KEYS) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      const norm = normalizeUnitRef(val);
      if (norm && !aliases.includes(norm)) aliases.push(norm);
      const noMd = stripMdExt(norm);
      if (noMd && !aliases.includes(noMd)) aliases.push(noMd);
    }
  }
  const unitId = aliases[0] ?? fallbackId;
  const title = typeof obj.title === 'string' && obj.title.trim().length > 0 ? obj.title.trim() : null;
  const serialized = JSON.stringify(obj);
  const bytes = explicitBytes ?? Buffer.byteLength(serialized, 'utf8');
  const body = collectObjectBodyText(obj) || serialized;
  return { unit_id: unitId, aliases, title, card_index: cardIndex, body, bytes };
}

function fallbackUnitIdFromTool(tr: ParsedToolResult): { unitId: string; aliases: string[] } {
  const aliases: string[] = [];
  for (const key of ['slug', 'file_path', 'path', 'file', 'entity', 'page_id', 'chunk_id', 'target']) {
    const val = tr.tool_input[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      const norm = normalizeUnitRef(val);
      if (norm && !aliases.includes(norm)) aliases.push(norm);
      const noMd = stripMdExt(norm);
      if (noMd && !aliases.includes(noMd)) aliases.push(noMd);
    }
  }
  return { unitId: aliases[0] ?? tr.tool_use_id, aliases };
}

function splitDelimitedTextUnits(text: string): ExtractedUnit[] | null {
  const xmlMatches = [...text.matchAll(/<(?:file|page|chunk)\s+(?:path|slug|id)=["']([^"']+)["'][^>]*>([\s\S]*?)<\/(?:file|page|chunk)>/gi)];
  if (xmlMatches.length >= 2) {
    return xmlMatches.map((m, idx) => {
      const norm = normalizeUnitRef(m[1]!);
      const body = m[2]!;
      return {
        unit_id: norm || `block-${idx + 1}`,
        aliases: norm ? [...new Set([norm, stripMdExt(norm)])] : [],
        title: null,
        card_index: idx + 1,
        body,
        bytes: Buffer.byteLength(m[0], 'utf8'),
      };
    });
  }

  const bannerRe = /^(?:===|---)\s*(?:(?:file|page|slug)\s*:\s*)?([^\s=][^=\n-]*?)\s*(?:===|---)\s*$/gm;
  const banners = [...text.matchAll(bannerRe)];
  if (banners.length >= 2) {
    const units: ExtractedUnit[] = [];
    for (let i = 0; i < banners.length; i++) {
      const cur = banners[i]!;
      const start = cur.index!;
      const end = i + 1 < banners.length ? banners[i + 1]!.index! : text.length;
      const slice = text.slice(start, end);
      const norm = normalizeUnitRef(cur[1]!);
      units.push({
        unit_id: norm || `section-${i + 1}`,
        aliases: norm ? [...new Set([norm, stripMdExt(norm)])] : [],
        title: null,
        card_index: i + 1,
        body: slice,
        bytes: Buffer.byteLength(slice, 'utf8'),
      });
    }
    return units;
  }

  const lines = text.split('\n').filter(l => l.length > 0);
  if (lines.length >= 2) {
    const grouped = new Map<string, string[]>();
    let matchedLines = 0;
    for (const line of lines) {
      const m = /^([A-Za-z0-9_./-]+\.[A-Za-z0-9]+):(\d+):(.*)$/.exec(line);
      if (m) {
        matchedLines++;
        const file = normalizeUnitRef(m[1]!);
        const list = grouped.get(file) ?? [];
        list.push(line);
        grouped.set(file, list);
      }
    }
    if (grouped.size >= 2 && matchedLines >= Math.ceil(lines.length * 0.6)) {
      let idx = 0;
      return [...grouped.entries()].map(([file, fileLines]) => {
        idx++;
        const joined = fileLines.join('\n');
        return {
          unit_id: file,
          aliases: [...new Set([file, stripMdExt(file)])],
          title: null,
          card_index: idx,
          body: joined,
          bytes: Buffer.byteLength(joined, 'utf8'),
        };
      });
    }
  }

  return null;
}

function extractDeliveredUnits(tr: ParsedToolResult): ExtractedUnit[] {
  const rawBytes = tr.bytes;
  const fallback = fallbackUnitIdFromTool(tr);

  if (rawBytes === 0) {
    return [{ unit_id: fallback.unitId, aliases: fallback.aliases, title: null, card_index: null, body: '', bytes: 0, ungroundable: true }];
  }

  if (tr.is_error) {
    return [{ unit_id: fallback.unitId, aliases: [], title: null, card_index: null, body: tr.content, bytes: rawBytes, ungroundable: true }];
  }

  const parsedJson = tryExtractJsonFromText(tr.content);
  if (Array.isArray(parsedJson)) {
    if (parsedJson.length === 0) {
      return [{ unit_id: fallback.unitId, aliases: [], title: null, card_index: null, body: tr.content, bytes: rawBytes, ungroundable: true }];
    }
    const objects = parsedJson.filter((item): item is Record<string, unknown> => asRecord(item) !== null);
    if (objects.length > 0) {
      return objects.map((obj, idx) => extractUnitFromJsonObject(obj, `${fallback.unitId}#${idx + 1}`, idx + 1));
    }
  } else if (asRecord(parsedJson)) {
    const obj = parsedJson as Record<string, unknown>;
    const extracted: ExtractedUnit[] = [];
    let sawEmptyContainer = false;
    let cardCounter = 0;
    for (const key of CONTAINER_ARRAY_KEYS) {
      const arr = obj[key];
      if (!Array.isArray(arr)) continue;
      if (arr.length === 0) {
        sawEmptyContainer = true;
        continue;
      }
      for (const item of arr) {
        const rec = asRecord(item);
        if (rec) {
          cardCounter++;
          extracted.push(extractUnitFromJsonObject(rec, `${fallback.unitId}#${cardCounter}`, cardCounter));
        } else if (typeof item === 'string' && item.trim().length > 0) {
          cardCounter++;
          const norm = normalizeUnitRef(item);
          extracted.push({
            unit_id: norm || `${fallback.unitId}#${cardCounter}`,
            aliases: norm ? [...new Set([norm, stripMdExt(norm)])] : [],
            title: null,
            card_index: cardCounter,
            body: item,
            bytes: Buffer.byteLength(JSON.stringify(item), 'utf8'),
          });
        }
      }
    }
    if (extracted.length > 0) return extracted;
    if (sawEmptyContainer && !UNIT_BODY_KEYS.some(k => typeof obj[k] === 'string' && String(obj[k]).trim().length > 0)) {
      return [{ unit_id: fallback.unitId, aliases: [], title: null, card_index: null, body: tr.content, bytes: rawBytes, ungroundable: true }];
    }

    const single = extractUnitFromJsonObject(obj, fallback.unitId, null, rawBytes);
    for (const a of fallback.aliases) {
      if (!single.aliases.includes(a)) single.aliases.push(a);
    }
    return [single];
  }

  const delimited = splitDelimitedTextUnits(tr.content);
  if (delimited && delimited.length > 0) return delimited;

  return [{
    unit_id: fallback.unitId,
    aliases: fallback.aliases,
    title: null,
    card_index: null,
    body: tr.content,
    bytes: rawBytes,
  }];
}

function tokenizeWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9_./:-]*/g) ?? [])
    .map(w => w.replace(/^[:./-]+|[:./-]+$/g, ''))
    .filter(w => w.length > 0);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isDistinctiveAlias(alias: string): boolean {
  if (alias.length < 4) return false;
  if (alias.includes('/') || alias.includes('.') || alias.includes('-') || alias.includes('_') || /\d/.test(alias)) {
    return true;
  }
  return alias.length >= 6 && !STOPWORDS.has(alias);
}

function containsBoundedMatch(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || !haystackLower.includes(needleLower)) return false;
  const re = new RegExp(`(?:^|[^a-z0-9_/-])${escapeRegExp(needleLower)}(?:$|[^a-z0-9_/-])`, 'i');
  return re.test(haystackLower);
}

function extractAnswerIdentifiers(finalAnswer: string): string[] {
  const found = new Set<string>();
  for (const m of finalAnswer.matchAll(/`([^`\n]{5,120})`/g)) {
    const token = m[1]!.trim();
    if (token.length >= 5 && !/\s{2,}/.test(token)) found.add(token);
  }
  const identPatterns = [
    /\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]{4,}\b/g,
    /\b[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]{3,}\b/g,
    /\b[a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+){1,}\b/g,
    /\b[A-Z]{2,}(?:_[A-Z0-9]{2,})+\b/g,
    /\b[a-z][a-z0-9-]+\.[a-z][a-z0-9_.-]{3,}\b/g,
    /\b\d{4}-\d{2}-\d{2}\b/g,
    /\bv?\d+\.\d+\.\d+(?:\.\d+)?\b/g,
  ];
  for (const re of identPatterns) {
    for (const m of finalAnswer.matchAll(re)) {
      const tok = m[0];
      if (tok.length >= 6) found.add(tok);
    }
  }
  return [...found];
}

function extractAnswerBracketIndices(finalAnswer: string): Set<number> {
  const out = new Set<number>();
  for (const m of finalAnswer.matchAll(/\[(\d{1,3})\]/g)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1) out.add(n);
  }
  return out;
}

function buildAnswerSpanSet(finalAnswer: string, minSpanTokens: number): string[] {
  const tokens = tokenizeWords(finalAnswer);
  if (tokens.length < minSpanTokens) return [];
  const spans = new Set<string>();
  for (let i = 0; i <= tokens.length - minSpanTokens; i++) {
    const window = tokens.slice(i, i + minSpanTokens);
    const nonStop = window.filter(w => !STOPWORDS.has(w) && w.length >= 2);
    const joined = window.join(' ');
    if (nonStop.length >= 2 && joined.length >= 18) {
      spans.add(joined);
    }
  }
  return [...spans];
}

function extractFinalAnswer(
  parsed: ParsedTranscript,
  explicitFinalAnswer?: string,
): { text: string; source: FinalAnswerSource; submittedSources: string[] } {
  if (typeof explicitFinalAnswer === 'string') {
    return { text: explicitFinalAnswer, source: 'explicit', submittedSources: [] };
  }
  for (let i = parsed.tool_uses.length - 1; i >= 0; i--) {
    const tu = parsed.tool_uses[i]!;
    if (parseToolNamespace(tu.name).verb === 'submit_answer') {
      const parts: string[] = [];
      const ans = tu.input.answer ?? tu.input.text ?? tu.input.response;
      if (typeof ans === 'string' && ans.trim().length > 0) parts.push(ans.trim());
      const fields = asRecord(tu.input.fields);
      if (fields) {
        for (const [k, v] of Object.entries(fields)) {
          if (typeof v === 'string' && v.trim().length > 0) parts.push(`${k}: ${v.trim()}`);
        }
      }
      if (typeof tu.input.notes === 'string' && tu.input.notes.trim().length > 0) {
        parts.push(tu.input.notes.trim());
      }
      const submittedSources = Array.isArray(tu.input.sources)
        ? tu.input.sources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : [];
      if (parts.length > 0 || submittedSources.length > 0) {
        return { text: parts.join('\n'), source: 'submit_answer', submittedSources };
      }
    }
  }
  if (parsed.result_event_text && parsed.result_event_text.trim().length > 0) {
    return { text: parsed.result_event_text, source: 'result_event', submittedSources: [] };
  }
  for (let i = parsed.turns.length - 1; i >= 0; i--) {
    const t = parsed.turns[i]!;
    if (t.text.trim().length > 0) {
      return { text: t.text, source: 'last_assistant_text', submittedSources: [] };
    }
  }
  return { text: '', source: 'none', submittedSources: [] };
}

function computeAllocationEfficiency(
  parsed: ParsedTranscript,
  opts: {
    finalAnswer?: string;
    explicitCitations?: readonly string[];
    minSpanTokens?: number;
  } = {},
): AllocationEfficiencyMetrics {
  const minSpanTokens = Math.max(2, opts.minSpanTokens ?? 4);
  const { text: finalAnswer, source: finalAnswerSource, submittedSources } = extractFinalAnswer(parsed, opts.finalAnswer);
  const finalAnswerLower = finalAnswer.toLowerCase();
  const explicitSet = new Set(
    [...(opts.explicitCitations ?? []), ...submittedSources]
      .flatMap(c => {
        const norm = normalizeUnitRef(c);
        return norm ? [norm, stripMdExt(norm)] : [];
      }),
  );

  const answerSpans = finalAnswer ? buildAnswerSpanSet(finalAnswer, minSpanTokens) : [];
  const answerIdentifiers = finalAnswer ? extractAnswerIdentifiers(finalAnswer) : [];
  const answerBracketIndices = finalAnswer ? extractAnswerBracketIndices(finalAnswer) : new Set<number>();
  const answerContentTokens = new Set(tokenizeWords(finalAnswer).filter(w => !STOPWORDS.has(w) && w.length >= 4));

  const rawToolResponseBytes = parsed.tool_results.reduce((acc, tr) => acc + tr.bytes, 0);

  // Pre-extract units so we can check how many tool results carry each card_index K.
  const extractedByResult = parsed.tool_results.map(tr => ({ tr, extracted: extractDeliveredUnits(tr) }));
  const cardIndexCounts = new Map<number, number>();
  for (const { extracted } of extractedByResult) {
    for (const u of extracted) {
      if (u.card_index !== null) {
        cardIndexCounts.set(u.card_index, (cardIndexCounts.get(u.card_index) ?? 0) + 1);
      }
    }
  }

  const units: DeliveredUnitAudit[] = [];
  const firstUnitKeyByFingerprint = new Map<string, string>();

  let unitSeq = 0;
  for (const { tr, extracted } of extractedByResult) {
    const isGbrain = isGbrainToolCategory(tr.category);

    for (const u of extracted) {
      unitSeq++;
      const unitKey = `${tr.tool_use_id}:u${unitSeq}`;
      const normBody = u.body.trim().replace(/\s+/g, ' ');
      const stableUnitId = u.unit_id === tr.tool_use_id ? '' : u.unit_id;
      const fpBasis = normBody.length >= 32
        ? `${stableUnitId}\0${normBody}`
        : `${stableUnitId}\0${tr.tool_name}\0${normBody}`;
      const fingerprint = createHash('sha256').update(fpBasis).digest('hex');
      const duplicateOf = firstUnitKeyByFingerprint.get(fingerprint) ?? null;
      if (!duplicateOf) firstUnitKeyByFingerprint.set(fingerprint, unitKey);

      let matchKind: GroundingMatchKind = 'none';
      let matchedEvidence: string | null = null;

      if (!u.ungroundable && (finalAnswer.trim().length > 0 || explicitSet.size > 0)) {
        for (const alias of u.aliases) {
          if (explicitSet.has(alias)) {
            matchKind = 'citation';
            matchedEvidence = alias;
            break;
          }
          if (finalAnswerLower && isDistinctiveAlias(alias) && containsBoundedMatch(finalAnswerLower, alias)) {
            matchKind = 'citation';
            matchedEvidence = alias;
            break;
          }
        }

        if (matchKind === 'none' && u.title && u.title.length >= 8 && finalAnswerLower.includes(u.title.toLowerCase())) {
          matchKind = 'citation';
          matchedEvidence = u.title;
        }

        // Scoped [K] citation match: require unique card index K with >=1 shared content token,
        // or (when multiple tool results have a card #K) >=2 distinct shared content tokens.
        if (matchKind === 'none' && u.card_index !== null && answerBracketIndices.has(u.card_index)) {
          const uniqueShared = [...new Set(tokenizeWords(u.body).filter(w => answerContentTokens.has(w)))];
          const minRequired = (cardIndexCounts.get(u.card_index) ?? 0) <= 1 ? 1 : 2;
          if (uniqueShared.length >= minRequired) {
            matchKind = 'citation';
            matchedEvidence = `[${u.card_index}]:${uniqueShared.slice(0, 2).join(',')}`;
          }
        }

        if (matchKind === 'none' && answerSpans.length > 0 && u.body.trim().length > 0) {
          const unitNormalizedWords = tokenizeWords(u.body).join(' ');
          for (const span of answerSpans) {
            if (unitNormalizedWords.includes(span)) {
              matchKind = 'span';
              matchedEvidence = span;
              break;
            }
          }
        }

        if (matchKind === 'none' && answerIdentifiers.length > 0 && u.body.trim().length > 0) {
          const bodyLower = u.body.toLowerCase();
          for (const ident of answerIdentifiers) {
            if (containsBoundedMatch(bodyLower, ident.toLowerCase())) {
              matchKind = 'identifier';
              matchedEvidence = ident;
              break;
            }
          }
        }
      }

      units.push({
        unit_key: unitKey,
        unit_id: u.unit_id,
        tool_use_id: tr.tool_use_id,
        tool_name: tr.tool_name,
        is_gbrain: isGbrain,
        bytes: u.bytes,
        used: matchKind !== 'none',
        match_kind: matchKind,
        matched_evidence: matchedEvidence,
        duplicate_of: duplicateOf,
      });
    }
  }

  let totalDeliveredBytes = 0;
  let usedBytes = 0;
  let uniqueUsedBytes = 0;
  let duplicateDeliveredBytes = 0;
  let gbrainDeliveredBytes = 0;
  let gbrainUsedBytes = 0;
  let unitsUsed = 0;

  for (const u of units) {
    totalDeliveredBytes += u.bytes;
    if (u.is_gbrain) gbrainDeliveredBytes += u.bytes;
    if (u.duplicate_of !== null) duplicateDeliveredBytes += u.bytes;
    if (u.used) {
      unitsUsed++;
      usedBytes += u.bytes;
      if (u.is_gbrain) gbrainUsedBytes += u.bytes;
      if (u.duplicate_of === null) uniqueUsedBytes += u.bytes;
    }
  }

  const unusedBytes = totalDeliveredBytes - usedBytes;

  return {
    total_delivered_bytes: totalDeliveredBytes,
    raw_tool_response_bytes: rawToolResponseBytes,
    used_bytes: usedBytes,
    unused_bytes: unusedBytes,
    unique_used_bytes: uniqueUsedBytes,
    duplicate_delivered_bytes: duplicateDeliveredBytes,
    gbrain_delivered_bytes: gbrainDeliveredBytes,
    gbrain_used_bytes: gbrainUsedBytes,
    allocation_efficiency: totalDeliveredBytes > 0 ? roundRatio(usedBytes / totalDeliveredBytes) : null,
    gbrain_allocation_efficiency: gbrainDeliveredBytes > 0 ? roundRatio(gbrainUsedBytes / gbrainDeliveredBytes) : null,
    unique_allocation_efficiency: totalDeliveredBytes > 0 ? roundRatio(uniqueUsedBytes / totalDeliveredBytes) : null,
    units_total: units.length,
    units_used: unitsUsed,
    units_unused: units.length - unitsUsed,
    final_answer_source: finalAnswerSource,
    units,
  };
}

// ─── Combined Report & Aggregation ───────────────────────────────────

export interface TranscriptContextMetrics {
  schema: typeof TRANSCRIPT_CONTEXT_METRICS_SCHEMA;
  transcript_id: string | null;
  session_id: string | null;
  model: string | null;
  token_counter: TokenCounterKind;
  recognized_events: number;
  turns_count: number;
  tool_calls_count: number;
  tool_results_count: number;
  malformed_lines: number;
  rco: ResidualContextOccupancyMetrics;
  explore_sufficiency: ExploreSufficiencyMetrics;
  allocation_efficiency: AllocationEfficiencyMetrics;
}

export interface ContextMetricsOptions extends ParseTranscriptOptions {
  transcriptId?: string;
  finalAnswer?: string;
  explicitCitations?: readonly string[];
  minSpanTokens?: number;
}

/** Computes all three transcript-derived context metrics from raw stream-json or a ParsedTranscript. */
export function computeTranscriptContextMetrics(
  input: string | ParsedTranscript,
  opts: ContextMetricsOptions = {},
): TranscriptContextMetrics {
  const countTokens = opts.tokenCounter ?? defaultTokenCounter;
  const parsed = typeof input === 'string'
    ? parseStreamJsonTranscript(input, opts)
    : input;

  return {
    schema: TRANSCRIPT_CONTEXT_METRICS_SCHEMA,
    transcript_id: opts.transcriptId ?? parsed.session_id,
    session_id: parsed.session_id,
    model: parsed.model,
    token_counter: parsed.token_counter,
    recognized_events: parsed.recognized_events,
    turns_count: parsed.turns.length,
    tool_calls_count: parsed.tool_uses.length,
    tool_results_count: parsed.tool_results.length,
    malformed_lines: parsed.malformed_lines,
    rco: computeRco(parsed, countTokens),
    explore_sufficiency: computeExploreSufficiency(parsed),
    allocation_efficiency: computeAllocationEfficiency(parsed, {
      finalAnswer: opts.finalAnswer,
      explicitCitations: opts.explicitCitations,
      minSpanTokens: opts.minSpanTokens,
    }),
  };
}

export interface NumericSummary {
  mean: number | null;
  median: number | null;
  p95: number | null;
  min: number | null;
  max: number | null;
}

export interface AggregateTranscriptContextMetrics {
  schema: typeof TRANSCRIPT_CONTEXT_AGGREGATE_SCHEMA;
  transcripts_count: number;
  token_counters: TokenCounterKind[];
  total_malformed_lines: number;
  empty_transcripts_count: number;
  rco: {
    resident_tool_tokens: NumericSummary;
    resident_gbrain_tool_tokens: NumericSummary;
    rco_ratio: NumericSummary;
    total_isolated_thinking_gap_events: number;
    total_compaction_events: number;
  };
  explore_sufficiency: {
    total_gbrain_lookups: number;
    resolved_lookups: number;
    unresolved_lookups: number;
    counts: Record<ExploreReaction, number>;
    pooled_rates: {
      answered_or_moved_on: number | null;
      queried_again: number | null;
      read_file_or_grep: number | null;
    };
    pooled_sufficiency_rate: number | null;
    macro_sufficiency_rate: number | null;
    total_ignored_same_turn_parallel_calls: number;
  };
  allocation_efficiency: {
    total_delivered_bytes: number;
    total_used_bytes: number;
    total_unique_used_bytes: number;
    total_duplicate_delivered_bytes: number;
    pooled_allocation_efficiency: number | null;
    pooled_unique_allocation_efficiency: number | null;
    macro_allocation_efficiency: number | null;
  };
  transcripts: TranscriptContextMetrics[];
}

function summarizeNumbers(values: readonly number[], precision = 6): NumericSummary {
  if (values.length === 0) return { mean: null, median: null, p95: null, min: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const scale = 10 ** precision;
  const round = (x: number) => Math.round(x * scale) / scale;
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const p95Idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return {
    mean: round(mean),
    median: round(median),
    p95: round(sorted[p95Idx]!),
    min: round(sorted[0]!),
    max: round(sorted[sorted.length - 1]!),
  };
}

/** Aggregates per-transcript context metrics into deterministic pooled and macro summaries. */
export function aggregateTranscriptContextMetrics(
  reports: readonly TranscriptContextMetrics[],
): AggregateTranscriptContextMetrics {
  const sorted = [...reports].sort((a, b) => (a.transcript_id ?? '').localeCompare(b.transcript_id ?? ''));

  const residentTokens = sorted.map(r => r.rco.resident_tool_tokens);
  const residentGbrainTokens = sorted.map(r => r.rco.resident_gbrain_tool_tokens);
  const rcoRatios = sorted.map(r => r.rco.rco_ratio).filter((v): v is number => v !== null);
  const tokenCounters = [...new Set(sorted.map(r => r.token_counter))].sort() as TokenCounterKind[];
  const totalMalformedLines = sorted.reduce((acc, r) => acc + r.malformed_lines, 0);
  const emptyTranscriptsCount = sorted.filter(r => r.recognized_events === 0).length;

  const counts: Record<ExploreReaction, number> = {
    answered_or_moved_on: 0,
    queried_again: 0,
    read_file_or_grep: 0,
    unresolved: 0,
  };
  let totalLookups = 0;
  let resolvedLookups = 0;
  let unresolvedLookups = 0;
  let totalIgnoredParallel = 0;
  const perTranscriptSuff: number[] = [];

  let totalDeliveredBytes = 0;
  let totalUsedBytes = 0;
  let totalUniqueUsedBytes = 0;
  let totalDuplicateBytes = 0;
  const perTranscriptAlloc: number[] = [];

  for (const r of sorted) {
    totalLookups += r.explore_sufficiency.total_gbrain_lookups;
    resolvedLookups += r.explore_sufficiency.resolved_lookups;
    unresolvedLookups += r.explore_sufficiency.unresolved_lookups;
    totalIgnoredParallel += r.explore_sufficiency.ignored_same_turn_parallel_calls;
    counts.answered_or_moved_on += r.explore_sufficiency.counts.answered_or_moved_on;
    counts.queried_again += r.explore_sufficiency.counts.queried_again;
    counts.read_file_or_grep += r.explore_sufficiency.counts.read_file_or_grep;
    counts.unresolved += r.explore_sufficiency.counts.unresolved;
    if (r.explore_sufficiency.sufficiency_rate !== null) {
      perTranscriptSuff.push(r.explore_sufficiency.sufficiency_rate);
    }

    totalDeliveredBytes += r.allocation_efficiency.total_delivered_bytes;
    totalUsedBytes += r.allocation_efficiency.used_bytes;
    totalUniqueUsedBytes += r.allocation_efficiency.unique_used_bytes;
    totalDuplicateBytes += r.allocation_efficiency.duplicate_delivered_bytes;
    if (r.allocation_efficiency.allocation_efficiency !== null) {
      perTranscriptAlloc.push(r.allocation_efficiency.allocation_efficiency);
    }
  }

  return {
    schema: TRANSCRIPT_CONTEXT_AGGREGATE_SCHEMA,
    transcripts_count: sorted.length,
    token_counters: tokenCounters,
    total_malformed_lines: totalMalformedLines,
    empty_transcripts_count: emptyTranscriptsCount,
    rco: {
      resident_tool_tokens: summarizeNumbers(residentTokens, 2),
      resident_gbrain_tool_tokens: summarizeNumbers(residentGbrainTokens, 2),
      rco_ratio: summarizeNumbers(rcoRatios, 6),
      total_isolated_thinking_gap_events: sorted.reduce((acc, r) => acc + r.rco.isolated_thinking_gap_events, 0),
      total_compaction_events: sorted.reduce((acc, r) => acc + r.rco.compaction_events, 0),
    },
    explore_sufficiency: {
      total_gbrain_lookups: totalLookups,
      resolved_lookups: resolvedLookups,
      unresolved_lookups: unresolvedLookups,
      counts,
      pooled_rates: {
        answered_or_moved_on: resolvedLookups > 0 ? roundRatio(counts.answered_or_moved_on / resolvedLookups) : null,
        queried_again: resolvedLookups > 0 ? roundRatio(counts.queried_again / resolvedLookups) : null,
        read_file_or_grep: resolvedLookups > 0 ? roundRatio(counts.read_file_or_grep / resolvedLookups) : null,
      },
      pooled_sufficiency_rate: resolvedLookups > 0 ? roundRatio(counts.answered_or_moved_on / resolvedLookups) : null,
      macro_sufficiency_rate: summarizeNumbers(perTranscriptSuff, 6).mean,
      total_ignored_same_turn_parallel_calls: totalIgnoredParallel,
    },
    allocation_efficiency: {
      total_delivered_bytes: totalDeliveredBytes,
      total_used_bytes: totalUsedBytes,
      total_unique_used_bytes: totalUniqueUsedBytes,
      total_duplicate_delivered_bytes: totalDuplicateBytes,
      pooled_allocation_efficiency: totalDeliveredBytes > 0 ? roundRatio(totalUsedBytes / totalDeliveredBytes) : null,
      pooled_unique_allocation_efficiency: totalDeliveredBytes > 0 ? roundRatio(totalUniqueUsedBytes / totalDeliveredBytes) : null,
      macro_allocation_efficiency: summarizeNumbers(perTranscriptAlloc, 6).mean,
    },
    transcripts: sorted,
  };
}

// ─── Deterministic JSON & Markdown Formatters ────────────────────────

function fmtPct(v: number | null): string {
  if (v === null) return '—';
  return `${(v * 100).toFixed(1)}%`;
}

function fmtInt(v: number | null): string {
  if (v === null) return '—';
  return Math.round(v).toLocaleString('en-US');
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** Deterministic JSON formatter (stable key order, 2-space indent, trailing newline). */
export function formatTranscriptContextMetricsJson(
  report: TranscriptContextMetrics | AggregateTranscriptContextMetrics,
): string {
  return `${JSON.stringify(canonicalizeValue(report), null, 2)}\n`;
}

/** Deterministic Markdown summary formatter for single or aggregated context metrics. */
export function formatTranscriptContextMetricsMarkdown(
  report: TranscriptContextMetrics | AggregateTranscriptContextMetrics,
): string {
  if (report.schema === TRANSCRIPT_CONTEXT_METRICS_SCHEMA) {
    const r = report;
    const lines = [
      `### Transcript Context Metrics${r.transcript_id ? ` (${r.transcript_id})` : ''}`,
      '',
      '| Metric | Value | Detail |',
      '|---|---:|---|',
      `| Residual Context Occupancy (RCO) | ${fmtInt(r.rco.resident_tool_tokens)} tok (${fmtPct(r.rco.rco_ratio)}) | gbrain: ${fmtInt(r.rco.resident_gbrain_tool_tokens)} tok, other: ${fmtInt(r.rco.resident_other_tool_tokens)} tok, evicted: ${fmtInt(r.rco.evicted_tool_tokens)} tok, ctx: ${fmtInt(r.rco.turn_end_context_tokens)} tok (${r.rco.context_tokens_source}, counter=${r.rco.token_counter}), thinking gaps isolated: ${r.rco.isolated_thinking_gap_events} |`,
      `| Explore Sufficiency | ${fmtPct(r.explore_sufficiency.sufficiency_rate)} | ${r.explore_sufficiency.counts.answered_or_moved_on} answered/moved on, ${r.explore_sufficiency.counts.queried_again} queried again, ${r.explore_sufficiency.counts.read_file_or_grep} read/grep (${r.explore_sufficiency.resolved_lookups}/${r.explore_sufficiency.total_gbrain_lookups} resolved; ${r.explore_sufficiency.ignored_same_turn_parallel_calls} same-turn parallel ignored) |`,
      `| Allocation Efficiency | ${fmtPct(r.allocation_efficiency.allocation_efficiency)} | ${fmtInt(r.allocation_efficiency.used_bytes)} / ${fmtInt(r.allocation_efficiency.total_delivered_bytes)} B used (${r.allocation_efficiency.units_used}/${r.allocation_efficiency.units_total} units; unique: ${fmtPct(r.allocation_efficiency.unique_allocation_efficiency)}; duplicate: ${fmtInt(r.allocation_efficiency.duplicate_delivered_bytes)} B) |`,
    ];
    return lines.join('\n');
  }

  const agg = report;
  const lines = [
    `### Transcript Context Metrics Summary (n=${agg.transcripts_count})`,
    '',
    '| Metric | Aggregate | Detail |',
    '|---|---:|---|',
    `| Residual Context Occupancy (RCO) | mean ${fmtInt(agg.rco.resident_tool_tokens.mean)} tok / median ${fmtInt(agg.rco.resident_tool_tokens.median)} tok | p95 ${fmtInt(agg.rco.resident_tool_tokens.p95)} tok, mean ratio ${fmtPct(agg.rco.rco_ratio.mean)}, counter=${agg.token_counters.join(',') || 'none'}, thinking gaps isolated: ${agg.rco.total_isolated_thinking_gap_events} |`,
    `| Explore Sufficiency | ${fmtPct(agg.explore_sufficiency.pooled_sufficiency_rate)} pooled | ${agg.explore_sufficiency.counts.answered_or_moved_on} answered/moved on, ${agg.explore_sufficiency.counts.queried_again} queried again, ${agg.explore_sufficiency.counts.read_file_or_grep} read/grep (macro ${fmtPct(agg.explore_sufficiency.macro_sufficiency_rate)}, ${agg.explore_sufficiency.total_ignored_same_turn_parallel_calls} same-turn parallel ignored) |`,
    `| Allocation Efficiency | ${fmtPct(agg.allocation_efficiency.pooled_allocation_efficiency)} pooled | ${fmtInt(agg.allocation_efficiency.total_used_bytes)} / ${fmtInt(agg.allocation_efficiency.total_delivered_bytes)} B used (unique ${fmtPct(agg.allocation_efficiency.pooled_unique_allocation_efficiency)}, macro ${fmtPct(agg.allocation_efficiency.macro_allocation_efficiency)}) |`,
  ];

  if (agg.transcripts.length > 0) {
    lines.push(
      '',
      '| Transcript | Resident Tool Tok | RCO Ratio | Explore Sufficiency | Allocation Efficiency |',
      '|---|---:|---:|---:|---:|',
    );
    for (const t of agg.transcripts) {
      lines.push(
        `| ${t.transcript_id ?? '—'} | ${fmtInt(t.rco.resident_tool_tokens)} | ${fmtPct(t.rco.rco_ratio)} | ${fmtPct(t.explore_sufficiency.sufficiency_rate)} | ${fmtPct(t.allocation_efficiency.allocation_efficiency)} |`,
      );
    }
  }
  return lines.join('\n');
}

// ─── CLI ─────────────────────────────────────────────────────────────

function argValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function collectInputFiles(target: string): string[] {
  const st = statSync(target);
  if (st.isFile()) return [target];
  if (st.isDirectory()) {
    return readdirSync(target)
      .filter(f => f.endsWith('.jsonl') || f.endsWith('.ndjson') || f.endsWith('.json'))
      .sort()
      .map(f => join(target, f));
  }
  return [];
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const inputPath = argValue(argv, '--input');
  if (!inputPath || !existsSync(inputPath)) {
    console.error('usage: bun eval/runner/transcript-context-metrics.ts --input <file.jsonl|dir> [--format markdown|json|both] [--strict]');
    process.exit(2);
  }
  const format = argValue(argv, '--format') ?? 'markdown';
  const strict = argv.includes('--strict');
  const files = collectInputFiles(inputPath);
  if (files.length === 0) {
    console.error(`[transcript-context-metrics] no transcript files found at ${inputPath}`);
    process.exit(2);
  }

  let reports: TranscriptContextMetrics[];
  try {
    reports = files.map(f =>
      computeTranscriptContextMetrics(readFileSync(f, 'utf8'), { transcriptId: basename(f), strict }),
    );
  } catch (err) {
    console.error(`[transcript-context-metrics] parse error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const emptyFiles = reports.filter(r => r.recognized_events === 0).map(r => r.transcript_id ?? 'unknown');
  if (emptyFiles.length > 0) {
    console.error(`[transcript-context-metrics] zero recognized events in: ${emptyFiles.join(', ')}`);
    process.exit(1);
  }

  const output = reports.length === 1 && statSync(inputPath).isFile()
    ? reports[0]!
    : aggregateTranscriptContextMetrics(reports);

  if (format === 'json') {
    process.stdout.write(formatTranscriptContextMetricsJson(output));
  } else if (format === 'both') {
    console.log(formatTranscriptContextMetricsMarkdown(output));
    console.log('');
    process.stdout.write(formatTranscriptContextMetricsJson(output));
  } else if (format === 'markdown') {
    console.log(formatTranscriptContextMetricsMarkdown(output));
  } else {
    console.error(`unknown --format "${format}" (expected markdown, json, or both)`);
    process.exit(2);
  }
}
