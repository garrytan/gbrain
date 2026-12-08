/**
 * Per-subagent 10-call sliding-window DoomLoopTracker (GST-5462 / sb2-07 A1 B1 E1).
 *
 * Pure TypeScript, zero heavy imports. Tracks recent settled tool observations
 * inside a bounded sliding window to:
 *   1. Nudge the model at `warnAt` (default 3) identical repeats via the
 *      triggering tool_result payload (surviving both Anthropic Direct and
 *      gateway `toModelMessages()`), while keeping DB execution rows raw.
 *   2. Hard-stop at `stopAt` (default 5) on repeated errors, exhausted read
 *      budgets, or unchanged reads (and repeated writes when `stopOnWrites`),
 *      skipping all remaining suffix tool calls in the same turn with zero DB
 *      execution rows and persisting a server-owned `gbrain_doom_loop_stop`
 *      terminal marker atomically with the closing user turn.
 *   3. Replay identically across worker crashes from persisted
 *      `subagent_messages` + `subagent_tool_executions` with zero new SQL
 *      tables or schema migrations.
 */

import { createHash } from 'node:crypto';
import { isPersistenceIpcMutation } from '../persistence/ipc.ts';
import type { BrainEngine } from '../engine.ts';
import type { PersistedMessage, PersistedToolExec } from './handlers/subagent-persistence.ts';
import { putPageRejection } from './tools/put-page-result.ts';
import type { ContentBlock } from './types.ts';

// ── Public types ────────────────────────────────────────────

export interface DoomLoopConfigSnapshot {
  version: 1;
  enabled: boolean;
  windowSize: number;
  warnAt: number;
  stopAt: number;
  stopOnReads: boolean;
  stopOnWrites: boolean;
}

export type DoomLoopOutcomeKind = 'error' | 'read_budget' | 'read' | 'write';

export interface DoomLoopDiagnostic {
  tool_name: string;
  kind: DoomLoopOutcomeKind;
  count: number;
  window_size: number;
  burst: boolean;
  message_idx?: number;
  ordinal?: number;
}

export interface DoomLoopStopBlock {
  type: 'gbrain_doom_loop_stop';
  version: 1;
  message_idx: number;
  ordinal: number;
  tool_name: string;
  kind: DoomLoopOutcomeKind;
  count: number;
  window_size: number;
  burst: boolean;
}

export interface DoomLoopConfigBlock extends DoomLoopConfigSnapshot {
  type: 'gbrain_doom_loop_config';
}

export interface RawDoomLoopDbConfig {
  enabled?: string | null;
  window?: string | null;
  warn?: string | null;
  stop?: string | null;
}

export interface DoomLoopObservation {
  messageIdx: number;
  ordinal: number;
  toolName: string;
  input: unknown;
  output: unknown;
  isError: boolean;
}

export interface DoomLoopDecision {
  action: 'none' | 'warn' | 'stop';
  toolName: string;
  kind?: DoomLoopOutcomeKind;
  count?: number;
  windowSize?: number;
  warningText?: string;
  stopBlock?: DoomLoopStopBlock;
  diagnostic?: DoomLoopDiagnostic;
}

// ── Constants ───────────────────────────────────────────────

export const DEFAULT_DOOM_LOOP_CONFIG: Readonly<DoomLoopConfigSnapshot> = {
  version: 1,
  enabled: true,
  windowSize: 10,
  warnAt: 3,
  stopAt: 5,
  stopOnReads: true,
  stopOnWrites: false,
};

export const DOOM_LOOP_SKIP_MESSAGE =
  'Tool call skipped: subagent stopped after detecting a repeated loop.';

export const DOOM_LOOP_WARNING_PREFIX = '[system] Loop warning:';

const MAX_WINDOW_SIZE = 50;
const MAX_HASH_WORK_BYTES = 256 * 1024; // 256 KiB work cap; oversize -> ineligible for hard-stop
const MAX_CANONICAL_DEPTH = 64; // Recursion cap; deeper structures -> ineligible for hard-stop

/** Mutating subagent tools (successful calls classify as `write` rather than `read`). */
const MUTATING_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'brain_put_page',
  'put_page',
  'brain_put_pages',
  'put_pages',
  'brain_add_timeline_entry',
  'add_timeline_entry',
  'brain_edit_page',
  'edit_page',
  'brain_delete_page',
  'delete_page',
  'brain_remember',
  'remember',
  'brain_forget',
  'forget',
]);

/** Status-polling tools exempted from identical-read hard-stops. */
export const POLL_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  'get_write_request',
  'brain_get_write_request',
  'get_job',
  'brain_get_job',
  'get_agent_job',
  'brain_get_agent_job',
  'wait_job',
  'brain_wait_job',
]);

const VOLATILE_OUTPUT_KEYS: ReadonlySet<string> = new Set([
  'ms_elapsed',
  'duration_ms',
  'request_id',
  'timings',
  '_gbrain_loop_warning',
]);

const VALID_KINDS: ReadonlySet<string> = new Set(['error', 'read_budget', 'read', 'write']);

// ── Config resolution, validation & remote clamp ────────────

function parseOptionalBool(raw: string | null | undefined): boolean | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase();
  if (s === '') return undefined;
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return undefined;
}

function parseOptionalInt(raw: string | number | null | undefined): number | undefined {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) ? raw : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function isValidThresholdTriple(windowSize: number, warnAt: number, stopAt: number): boolean {
  return (
    Number.isSafeInteger(windowSize) &&
    Number.isSafeInteger(warnAt) &&
    Number.isSafeInteger(stopAt) &&
    warnAt > 1 &&
    warnAt < stopAt &&
    stopAt <= windowSize &&
    windowSize <= MAX_WINDOW_SIZE
  );
}

/**
 * Resolve effective DoomLoopConfigSnapshot from DB config + optional per-job
 * override, enforcing the remote authority clamp when `isRemote === true`.
 *
 * Remote callers (`submit_agent` / delegated jobs) can NEVER disable an
 * operator-enabled tracker or loosen thresholds; they may only tighten or
 * inherit operator policy.
 */
export function resolveDoomLoopConfig(
  rawDb: RawDoomLoopDbConfig,
  override: Partial<DoomLoopConfigSnapshot> | undefined,
  isRemote: boolean,
): DoomLoopConfigSnapshot {
  const opEnabled = parseOptionalBool(rawDb.enabled) ?? DEFAULT_DOOM_LOOP_CONFIG.enabled;
  const rawWin = parseOptionalInt(rawDb.window) ?? DEFAULT_DOOM_LOOP_CONFIG.windowSize;
  const rawWarn = parseOptionalInt(rawDb.warn) ?? DEFAULT_DOOM_LOOP_CONFIG.warnAt;
  const rawStop = parseOptionalInt(rawDb.stop) ?? DEFAULT_DOOM_LOOP_CONFIG.stopAt;

  const opValid = isValidThresholdTriple(rawWin, rawWarn, rawStop);
  const op: DoomLoopConfigSnapshot = {
    version: 1,
    enabled: opEnabled,
    windowSize: opValid ? rawWin : DEFAULT_DOOM_LOOP_CONFIG.windowSize,
    warnAt: opValid ? rawWarn : DEFAULT_DOOM_LOOP_CONFIG.warnAt,
    stopAt: opValid ? rawStop : DEFAULT_DOOM_LOOP_CONFIG.stopAt,
    stopOnReads: DEFAULT_DOOM_LOOP_CONFIG.stopOnReads,
    stopOnWrites: DEFAULT_DOOM_LOOP_CONFIG.stopOnWrites,
  };

  if (!override || typeof override !== 'object') return op;

  const reqWin = parseOptionalInt(override.windowSize);
  const reqWarn = parseOptionalInt(override.warnAt);
  const reqStop = parseOptionalInt(override.stopAt);

  if (!isRemote) {
    const win = reqWin ?? op.windowSize;
    const warn = reqWarn ?? op.warnAt;
    const stop = reqStop ?? op.stopAt;
    const tripleOk = isValidThresholdTriple(win, warn, stop);
    return {
      version: 1,
      enabled: typeof override.enabled === 'boolean' ? override.enabled : op.enabled,
      windowSize: tripleOk ? win : op.windowSize,
      warnAt: tripleOk ? warn : op.warnAt,
      stopAt: tripleOk ? stop : op.stopAt,
      stopOnReads: typeof override.stopOnReads === 'boolean' ? override.stopOnReads : op.stopOnReads,
      stopOnWrites: typeof override.stopOnWrites === 'boolean' ? override.stopOnWrites : op.stopOnWrites,
    };
  }

  // Remote authority clamp: only tightening is permitted.
  const enabled = op.enabled ? true : override.enabled === true;
  const stopOnReads = op.stopOnReads || override.stopOnReads === true;
  const stopOnWrites = op.stopOnWrites || override.stopOnWrites === true;
  const win = reqWin !== undefined && reqWin >= op.windowSize && reqWin <= MAX_WINDOW_SIZE
    ? reqWin
    : op.windowSize;
  const stop = reqStop !== undefined && reqStop <= op.stopAt ? reqStop : op.stopAt;
  const warn = reqWarn !== undefined && reqWarn <= op.warnAt ? reqWarn : op.warnAt;
  const tripleOk = isValidThresholdTriple(win, warn, stop);
  return {
    version: 1,
    enabled,
    windowSize: tripleOk ? win : op.windowSize,
    warnAt: tripleOk ? warn : op.warnAt,
    stopAt: tripleOk ? stop : op.stopAt,
    stopOnReads,
    stopOnWrites,
  };
}

export async function loadDoomLoopDbConfig(engine: BrainEngine): Promise<RawDoomLoopDbConfig> {
  if (typeof engine.getConfig !== 'function') return {};
  const [enabled, window, warn, stop] = await Promise.all([
    engine.getConfig('agent.doom_loop.enabled'),
    engine.getConfig('agent.doom_loop.window'),
    engine.getConfig('agent.doom_loop.warn'),
    engine.getConfig('agent.doom_loop.stop'),
  ]);
  return { enabled, window, warn, stop };
}

// ── Server-owned transcript marker blocks ───────────────────

export function makeDoomLoopConfigBlock(cfg: DoomLoopConfigSnapshot): DoomLoopConfigBlock {
  return {
    type: 'gbrain_doom_loop_config',
    version: 1,
    enabled: cfg.enabled,
    windowSize: cfg.windowSize,
    warnAt: cfg.warnAt,
    stopAt: cfg.stopAt,
    stopOnReads: cfg.stopOnReads,
    stopOnWrites: cfg.stopOnWrites,
  };
}

export function isDoomLoopConfigBlock(b: unknown): b is DoomLoopConfigBlock {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  const obj = b as Record<string, unknown>;
  return (
    obj.type === 'gbrain_doom_loop_config' &&
    obj.version === 1 &&
    typeof obj.enabled === 'boolean' &&
    typeof obj.windowSize === 'number' &&
    typeof obj.warnAt === 'number' &&
    typeof obj.stopAt === 'number' &&
    typeof obj.stopOnReads === 'boolean' &&
    typeof obj.stopOnWrites === 'boolean' &&
    isValidThresholdTriple(obj.windowSize, obj.warnAt, obj.stopAt)
  );
}

export function isDoomLoopStopBlock(b: unknown): b is DoomLoopStopBlock {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  const obj = b as Record<string, unknown>;
  return (
    obj.type === 'gbrain_doom_loop_stop' &&
    obj.version === 1 &&
    typeof obj.message_idx === 'number' &&
    Number.isSafeInteger(obj.message_idx) &&
    typeof obj.ordinal === 'number' &&
    Number.isSafeInteger(obj.ordinal) &&
    typeof obj.tool_name === 'string' &&
    typeof obj.kind === 'string' &&
    VALID_KINDS.has(obj.kind) &&
    typeof obj.count === 'number' &&
    typeof obj.window_size === 'number' &&
    typeof obj.burst === 'boolean'
  );
}

export function isDoomLoopServerBlock(b: unknown): boolean {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  const t = (b as { type?: unknown }).type;
  return t === 'gbrain_doom_loop_config' || t === 'gbrain_doom_loop_stop';
}

export function extractFrozenDoomLoopConfig(priorMessages: PersistedMessage[]): DoomLoopConfigSnapshot | null {
  const seed = priorMessages.find(m => m.message_idx === 0 && m.role === 'user') ?? priorMessages[0];
  if (!seed || seed.role !== 'user' || !Array.isArray(seed.content_blocks)) return null;
  for (const b of seed.content_blocks) {
    if (isDoomLoopConfigBlock(b)) {
      return {
        version: 1,
        enabled: b.enabled,
        windowSize: b.windowSize,
        warnAt: b.warnAt,
        stopAt: b.stopAt,
        stopOnReads: b.stopOnReads,
        stopOnWrites: b.stopOnWrites,
      };
    }
  }
  return null;
}

export function findTerminalDoomLoopStop(priorMessages: PersistedMessage[]): DoomLoopStopBlock | null {
  const last = priorMessages[priorMessages.length - 1];
  if (!last || last.role !== 'user' || !Array.isArray(last.content_blocks)) return null;
  for (const b of last.content_blocks) {
    if (isDoomLoopStopBlock(b)) return b;
  }
  return null;
}

export function doomLoopStopToDiagnostic(stop: DoomLoopStopBlock): DoomLoopDiagnostic {
  return {
    tool_name: stop.tool_name,
    kind: stop.kind,
    count: stop.count,
    window_size: stop.window_size,
    burst: stop.burst,
    message_idx: stop.message_idx,
    ordinal: stop.ordinal,
  };
}

/** Strip server-owned doom-loop metadata blocks before sending messages to Anthropic Messages API. */
export function sanitizeAnthropicContentBlocks(blocks: ContentBlock[]): ContentBlock[] {
  return blocks.filter(b => !isDoomLoopServerBlock(b));
}

// ── Audit tool-name sanitization ────────────────────────────

export function sanitizeAuditToolName(toolName: string, registeredToolNames: ReadonlySet<string>): string {
  return registeredToolNames.has(toolName) ? toolName : 'unknown';
}

// ── Warning rendering & wire attachment ─────────────────────

export function buildDoomLoopWarningText(
  sanitizedToolName: string,
  kind: DoomLoopOutcomeKind,
  count: number,
  windowSize: number,
): string {
  if (kind === 'error') {
    return `${DOOM_LOOP_WARNING_PREFIX} you have received this identical error from ${sanitizedToolName} ${count} times within your last ${windowSize} tool calls. Do not repeat the same call; change your approach, fix the input, or stop and report what you have.`;
  }
  if (kind === 'read_budget') {
    return `${DOOM_LOOP_WARNING_PREFIX} ${sanitizedToolName} has returned the same read-budget summary ${count} times within your last ${windowSize} tool calls. Work from the pages already read, perform any remaining writes, or finish with what you have.`;
  }
  if (kind === 'write') {
    return `${DOOM_LOOP_WARNING_PREFIX} ${sanitizedToolName} has been called with the identical input and result ${count} times within your last ${windowSize} tool calls. Avoid repeating identical writes unless intended, or finish with what you have.`;
  }
  return `${DOOM_LOOP_WARNING_PREFIX} ${sanitizedToolName} has returned the identical result ${count} times within your last ${windowSize} tool calls. Try a different query or tool, or finish with the information you already have.`;
}

export function attachLoopWarningToAnthropicContent(rendered: string, warningText: string): string {
  return rendered.length > 0 ? `${rendered}\n\n${warningText}` : warningText;
}

export function attachLoopWarningToGatewayOutput(output: unknown, isError: boolean, warningText: string): unknown {
  if (isError || typeof output === 'string') {
    const base = typeof output === 'string' ? output : safeJsonStringify(output);
    return base.length > 0 ? `${base}\n\n${warningText}` : warningText;
  }
  if (output !== null && typeof output === 'object' && !Array.isArray(output)) {
    return { ...(output as Record<string, unknown>), _gbrain_loop_warning: warningText };
  }
  return { _gbrain_doom_loop_wrapped: true, value: output ?? null, _gbrain_loop_warning: warningText };
}

export function stripLoopWarningFromTranscriptOutput(output: unknown): { output: unknown; hadWarning: boolean } {
  if (typeof output === 'string') {
    const marker = `\n\n${DOOM_LOOP_WARNING_PREFIX}`;
    const idx = output.indexOf(marker);
    if (idx >= 0) return { output: output.slice(0, idx), hadWarning: true };
    if (output.startsWith(DOOM_LOOP_WARNING_PREFIX)) return { output: '', hadWarning: true };
    return { output, hadWarning: false };
  }
  if (output !== null && typeof output === 'object' && !Array.isArray(output)) {
    const obj = output as Record<string, unknown>;
    if (typeof obj._gbrain_loop_warning === 'string') {
      if (obj._gbrain_doom_loop_wrapped === true) {
        return { output: obj.value, hadWarning: true };
      }
      const copy: Record<string, unknown> = {};
      for (const k of Object.keys(obj)) {
        if (k !== '_gbrain_loop_warning') copy[k] = obj[k];
      }
      return { output: copy, hadWarning: true };
    }
  }
  return { output, hadWarning: false };
}

function safeJsonStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return String(v);
  }
}

// ── Deterministic bounded canonicalizer ─────────────────────

interface CanonOpts {
  quantizeFloats: boolean;
  stripTopLevelKeys?: ReadonlySet<string>;
  stripRecursiveKeys?: ReadonlySet<string>;
}

interface CanonState {
  bytes: number;
  seen: Set<object>;
}

function chargeBytes(state: CanonState, chunk: string): boolean {
  state.bytes += Buffer.byteLength(chunk, 'utf8');
  return state.bytes <= MAX_HASH_WORK_BYTES;
}

function canonicalizeNode(value: unknown, depth: number, opts: CanonOpts, state: CanonState): string | null {
  if (depth > MAX_CANONICAL_DEPTH) return null;
  if (value === null || value === undefined) {
    return chargeBytes(state, 'null') ? 'null' : null;
  }
  const t = typeof value;
  if (t === 'boolean') {
    const s = value ? 'true' : 'false';
    return chargeBytes(state, s) ? s : null;
  }
  if (t === 'number') {
    const n = value as number;
    if (!Number.isFinite(n)) {
      return chargeBytes(state, 'null') ? 'null' : null;
    }
    const q = opts.quantizeFloats && !Number.isInteger(n)
      ? Math.round(n * 10_000) / 10_000
      : n;
    const s = String(Object.is(q, -0) ? 0 : q);
    return chargeBytes(state, s) ? s : null;
  }
  if (t === 'string') {
    if ((value as string).length > MAX_HASH_WORK_BYTES) return null;
    const s = JSON.stringify(value);
    return chargeBytes(state, s) ? s : null;
  }
  if (t === 'bigint' || t === 'symbol' || t === 'function') {
    return null;
  }
  if (value instanceof Date) {
    const s = Number.isNaN(value.getTime()) ? 'null' : JSON.stringify(value.toISOString());
    return chargeBytes(state, s) ? s : null;
  }
  const obj = value as object;
  if (state.seen.has(obj)) return null;
  state.seen.add(obj);
  try {
    if (Array.isArray(value)) {
      if (!chargeBytes(state, '[]')) return null;
      const parts: string[] = [];
      for (let i = 0; i < value.length; i++) {
        if (i > 0 && !chargeBytes(state, ',')) return null;
        const elem = canonicalizeNode(value[i], depth + 1, opts, state);
        if (elem === null) return null;
        parts.push(elem);
      }
      return `[${parts.join(',')}]`;
    }
    if (!chargeBytes(state, '{}')) return null;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (depth === 0 && opts.stripTopLevelKeys?.has(k)) continue;
      if (opts.stripRecursiveKeys?.has(k)) continue;
      const v = record[k];
      if (v === undefined) continue;
      if (k.length > MAX_HASH_WORK_BYTES) return null;
      const ks = JSON.stringify(k);
      if (!chargeBytes(state, parts.length > 0 ? `,${ks}:` : `${ks}:`)) return null;
      const vs = canonicalizeNode(v, depth + 1, opts, state);
      if (vs === null) return null;
      parts.push(`${ks}:${vs}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    state.seen.delete(obj);
  }
}

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

export function computeTargetKey(toolName: string, input: unknown): string | null {
  const stripTopLevelKeys = isPersistenceIpcMutation(toolName.replace(/^brain_/, ''))
    ? new Set(['_meta', 'request_id'])
    : new Set(['_meta']);
  const state: CanonState = { bytes: 0, seen: new Set() };
  const canon = canonicalizeNode(input ?? null, 0, {
    quantizeFloats: false,
    stripTopLevelKeys,
  }, state);
  if (canon === null) return null;
  return sha256Hex(`${toolName}\0${canon}`);
}

// ── Outcome classification & error normalization ────────────

function tryParseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_HASH_WORK_BYTES) return null;
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Normalize an error payload strictly from its persisted representation so
 * live direct Anthropic (`e.stack`), live gateway (`e.message`), and DB
 * crash-replay (`subagent_tool_executions.error` / `output`) always produce
 * the exact same normalized string.
 */
function stripErrorEnvelope(text: string): string {
  const trimmed = text.trim();
  const beforeStack = trimmed.split(/\r?\n\s+at\s+/)[0] ?? trimmed;
  return beforeStack.replace(/^(?:[A-Za-z_$][A-Za-z0-9_$]*)?Error:\s*/i, '').trim();
}

export function normalizeErrorOutcome(raw: unknown): string {
  const cleaned = typeof raw === 'string' ? stripLoopWarningFromTranscriptOutput(raw).output : raw;
  const normalizedInput = typeof cleaned === 'string' ? stripErrorEnvelope(cleaned) : cleaned;
  const obj = tryParseJsonObject(normalizedInput);
  if (obj) {
    if (typeof obj.code === 'string' && obj.code.trim().length > 0) {
      return `code:${obj.code.trim()}`;
    }
    const nested = typeof obj.error === 'string'
      ? obj.error
      : typeof obj.message === 'string'
        ? obj.message
        : safeJsonStringify(obj);
    return normalizeErrorString(nested);
  }
  return normalizeErrorString(typeof normalizedInput === 'string' ? normalizedInput : safeJsonStringify(normalizedInput));
}

function normalizeErrorString(text: string): string {
  const withoutClassPrefix = (stripErrorEnvelope(text).split(/\r?\n/)[0] ?? '').trim();
  if (/^tool ".*" is not (?:in the registry for this subagent|available)$/i.test(withoutClassPrefix)) {
    return 'code:tool_not_registered';
  }
  const scrubbed = withoutClassPrefix
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g, '<ts>')
    .replace(/\b(request|job|req|run|attempt|pid)(?:[-_ ]?id)?\s*[:=#]\s*\d+\b/gi, '$1=<id>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 256);
  return `msg:${scrubbed}`;
}

export function isExcludedDoomLoopError(errText: string): boolean {
  const trimmed = errText.trim();
  return /^DelegationDeniedError(?::|\b)/i.test(trimmed)
    || /^(?:(?:[A-Za-z_$][A-Za-z0-9_$]*)?Error:\s*)?agent_bindings_invalid:/i.test(trimmed);
}

function classifyAndHashOutcome(
  toolName: string,
  output: unknown,
  isError: boolean,
): { kind: DoomLoopOutcomeKind; hash: string | null } {
  if (isError) {
    return { kind: 'error', hash: sha256Hex(`error\0${normalizeErrorOutcome(output)}`) };
  }

  const parsedObj = tryParseJsonObject(output);
  if (parsedObj && parsedObj.code === 'read_budget_exhausted') {
    const slug = typeof parsedObj.slug === 'string' ? parsedObj.slug : null;
    const rev = typeof parsedObj.revision === 'string' ? parsedObj.revision : null;
    return {
      kind: 'read_budget',
      hash: sha256Hex(`read_budget\0${JSON.stringify([slug, rev])}`),
    };
  }

  const isPutRejection = putPageRejection(output) !== null;
  const isErrorEnvelope = parsedObj !== null
    && typeof parsedObj.error === 'string'
    && parsedObj.error.trim().length > 0
    && parsedObj.content === undefined;
  if (isPutRejection || isErrorEnvelope) {
    return { kind: 'error', hash: sha256Hex(`error\0${normalizeErrorOutcome(parsedObj ?? output)}`) };
  }

  const kind: DoomLoopOutcomeKind = (MUTATING_SUBAGENT_TOOLS.has(toolName) || isPersistenceIpcMutation(toolName.replace(/^brain_/, ''))) ? 'write' : 'read';
  const canonicalInput = parsedObj ?? (typeof output === 'string' ? tryParseJsonValue(output) : output);
  const state: CanonState = { bytes: 0, seen: new Set() };
  const canon = canonicalizeNode(canonicalInput ?? null, 0, {
    quantizeFloats: true,
    stripRecursiveKeys: VOLATILE_OUTPUT_KEYS,
  }, state);
  if (canon === null) return { kind, hash: null };
  return { kind, hash: sha256Hex(`${kind}\0${canon}`) };
}

function tryParseJsonValue(raw: string): unknown {
  if (raw.length > MAX_HASH_WORK_BYTES) return raw;
  const trimmed = raw.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

// ── Sliding-window DoomLoopTracker ──────────────────────────

type WindowSlot =
  | { eligible: false }
  | {
      eligible: true;
      invalidated: boolean;
      targetKey: string;
      outcomeHash: string;
      kind: DoomLoopOutcomeKind;
      toolName: string;
      messageIdx: number;
      ordinal: number;
    };

export class DoomLoopTracker {
  private readonly slots: WindowSlot[] = [];
  /** Tracks active warning state per targetKey -> { outcomeHash, warnMessageIdx }. */
  private readonly warnedByTarget = new Map<string, { outcomeHash: string; warnMessageIdx: number }>();

  constructor(
    public readonly config: DoomLoopConfigSnapshot,
    private readonly registeredToolNames: ReadonlySet<string> = new Set(),
  ) {}

  get windowLength(): number {
    return this.slots.length;
  }

  private pushSlot(slot: WindowSlot): void {
    this.slots.push(slot);
    while (this.slots.length > this.config.windowSize) {
      const evicted = this.slots.shift();
      if (evicted && evicted.eligible && !evicted.invalidated) {
        // If no active slot for that targetKey remains in the window, clear its warn flag.
        const stillActive = this.slots.some(
          s => s.eligible && !s.invalidated && s.targetKey === evicted.targetKey,
        );
        if (!stillActive) this.warnedByTarget.delete(evicted.targetKey);
      }
    }
  }

  private invalidateTarget(targetKey: string): void {
    for (const s of this.slots) {
      if (s.eligible && !s.invalidated && s.targetKey === targetKey) {
        s.invalidated = true;
      }
    }
    this.warnedByTarget.delete(targetKey);
  }

  private canHardStop(kind: DoomLoopOutcomeKind, toolName: string): boolean {
    if (kind === 'error') return true;
    if (kind === 'read_budget') return this.config.stopOnReads;
    if (kind === 'read') return this.config.stopOnReads && !POLL_EXEMPT_TOOLS.has(toolName);
    if (kind === 'write') return this.config.stopOnWrites;
    return false;
  }

  /**
   * Record one settled tool observation and return the loop decision.
   * Pass `silent: true` during historical replay of already-closed turns so
   * `warnedByTarget` and slot state rehydrate identically without re-emitting
   * warnings or stops.
   */
  record(obs: DoomLoopObservation, opts: { silent?: boolean } = {}): DoomLoopDecision {
    const sanitizedName = sanitizeAuditToolName(obs.toolName, this.registeredToolNames);
    if (!this.config.enabled) {
      return { action: 'none', toolName: sanitizedName };
    }
    if (obs.isError && typeof obs.output === 'string' && isExcludedDoomLoopError(obs.output)) {
      // Excluded failure never counts as a match, but still advances the 10-call sliding clock.
      this.pushSlot({ eligible: false });
      return { action: 'none', toolName: sanitizedName };
    }

    let targetKey: string | null;
    try {
      targetKey = computeTargetKey(obs.toolName, obs.input);
    } catch {
      targetKey = null;
    }
    if (targetKey === null) {
      // Oversize, over-depth, or non-serializable input: advance clock, never collide/hard-stop.
      this.pushSlot({ eligible: false });
      return { action: 'none', toolName: sanitizedName };
    }

    let kind: DoomLoopOutcomeKind;
    let outcomeHash: string | null;
    try {
      ({ kind, hash: outcomeHash } = classifyAndHashOutcome(obs.toolName, obs.output, obs.isError));
    } catch {
      kind = 'read';
      outcomeHash = null;
    }
    if (outcomeHash === null) {
      // Oversize or non-serializable output: progress-reset any prior eligible hits for this target
      // (a >256 KiB result differs from an earlier small error/read), advance clock, ineligible for hard-stop.
      this.invalidateTarget(targetKey);
      this.pushSlot({ eligible: false });
      return { action: 'none', toolName: sanitizedName };
    }

    // Progress reset: if any active slot for targetKey had a DIFFERENT outcomeHash,
    // invalidate prior entries in place (preserving 10-slot clock positions) and clear warn flag.
    const hadDifferentOutcome = this.slots.some(
      s => s.eligible && !s.invalidated && s.targetKey === targetKey && s.outcomeHash !== outcomeHash,
    );
    if (hadDifferentOutcome) {
      this.invalidateTarget(targetKey);
    }

    this.pushSlot({
      eligible: true,
      invalidated: false,
      targetKey,
      outcomeHash,
      kind,
      toolName: sanitizedName,
      messageIdx: obs.messageIdx,
      ordinal: obs.ordinal,
    });

    // Count active matching observations inside the sliding window.
    let count = 0;
    for (const s of this.slots) {
      if (s.eligible && !s.invalidated && s.targetKey === targetKey && s.outcomeHash === outcomeHash) {
        count++;
      }
    }

    const priorWarn = this.warnedByTarget.get(targetKey);
    const alreadyWarned = priorWarn !== undefined && priorWarn.outcomeHash === outcomeHash;

    // Hard-stop check (evaluated at count >= stopAt for eligible kinds).
    if (count >= this.config.stopAt && this.canHardStop(kind, obs.toolName)) {
      // Intra-turn burst: the model had no intervening turn after the warnAt warning.
      const burst = !alreadyWarned || priorWarn.warnMessageIdx === obs.messageIdx;
      const stopBlock: DoomLoopStopBlock = {
        type: 'gbrain_doom_loop_stop',
        version: 1,
        message_idx: obs.messageIdx,
        ordinal: obs.ordinal,
        tool_name: sanitizedName,
        kind,
        count,
        window_size: this.config.windowSize,
        burst,
      };
      if (opts.silent) {
        return { action: 'none', toolName: sanitizedName, kind, count, windowSize: this.config.windowSize };
      }
      return {
        action: 'stop',
        toolName: sanitizedName,
        kind,
        count,
        windowSize: this.config.windowSize,
        stopBlock,
        diagnostic: doomLoopStopToDiagnostic(stopBlock),
      };
    }

    // Warning check (emit once per unbroken run at count >= warnAt).
    if (count >= this.config.warnAt && !alreadyWarned) {
      this.warnedByTarget.set(targetKey, { outcomeHash, warnMessageIdx: obs.messageIdx });
      if (opts.silent) {
        return { action: 'none', toolName: sanitizedName, kind, count, windowSize: this.config.windowSize };
      }
      return {
        action: 'warn',
        toolName: sanitizedName,
        kind,
        count,
        windowSize: this.config.windowSize,
        warningText: buildDoomLoopWarningText(sanitizedName, kind, count, this.config.windowSize),
      };
    }

    return { action: 'none', toolName: sanitizedName, kind, count, windowSize: this.config.windowSize };
  }
}

// ── Shared ordered replay reducer ───────────────────────────

export interface PersistedExecIndex {
  execByOrdinal: Map<string, PersistedToolExec>;
  execByKey: Map<string, PersistedToolExec>;
  legacyByMsg: Map<number, PersistedToolExec[]>;
}

export function buildPersistedExecIndex(priorTools: PersistedToolExec[]): PersistedExecIndex {
  const execByOrdinal = new Map<string, PersistedToolExec>();
  const execByKey = new Map<string, PersistedToolExec>();
  const legacyByMsg = new Map<number, PersistedToolExec[]>();
  for (const t of priorTools) {
    execByKey.set(`${t.message_idx}:${t.tool_use_id}`, t);
    if (t.ordinal != null) {
      execByOrdinal.set(`${t.message_idx}:${t.ordinal}`, t);
    } else {
      const arr = legacyByMsg.get(t.message_idx) ?? [];
      arr.push(t);
      legacyByMsg.set(t.message_idx, arr);
    }
  }
  return { execByOrdinal, execByKey, legacyByMsg };
}

export function resolvePersistedToolExec(
  index: PersistedExecIndex,
  messageIdx: number,
  ordinal: number,
  toolCallId: string,
  toolName: string,
  idIsUniqueInTurn: boolean,
): PersistedToolExec | undefined {
  const stamped = index.execByOrdinal.get(`${messageIdx}:${ordinal}`);
  if (stamped && stamped.tool_use_id === toolCallId) return stamped;
  if (idIsUniqueInTurn) {
    const byKey = index.execByKey.get(`${messageIdx}:${toolCallId}`);
    if (byKey) return byKey;
  }
  const legacyPositional = index.legacyByMsg.get(messageIdx)?.[ordinal];
  if (legacyPositional && legacyPositional.tool_name === toolName) return legacyPositional;
  return undefined;
}

interface NormalizedCall {
  id: string;
  name: string;
  input: unknown;
}

interface NormalizedResult {
  toolCallId: string;
  output: unknown;
  isError: boolean;
}

export function extractAssistantToolCalls(blocks: ContentBlock[]): NormalizedCall[] {
  const out: NormalizedCall[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
      out.push({ id: b.id, name: b.name, input: b.input ?? {} });
    } else if (b.type === 'tool-call' && typeof b.toolCallId === 'string' && typeof b.toolName === 'string') {
      out.push({ id: b.toolCallId, name: b.toolName, input: b.input ?? {} });
    }
  }
  return out;
}

function extractUserToolResults(blocks: ContentBlock[]): NormalizedResult[] {
  const out: NormalizedResult[] = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
      out.push({ toolCallId: b.tool_use_id, output: b.content ?? null, isError: b.is_error === true });
    } else if (b.type === 'tool-result' && typeof b.toolCallId === 'string') {
      out.push({ toolCallId: b.toolCallId, output: b.output ?? null, isError: b.isError === true });
    }
  }
  return out;
}

export function isBalancedToolResultMessage(msg: PersistedMessage | undefined): boolean {
  if (!msg || msg.role !== 'user' || !Array.isArray(msg.content_blocks)) return false;
  return msg.content_blocks.some(b => b && (b.type === 'tool_result' || b.type === 'tool-result'));
}

/**
 * Replay one ALREADY-CLOSED assistant turn (whose following user tool-result
 * message was persisted) silently into `tracker`.
 *
 * Uses `subagent_tool_executions` first (raw unmutated output/error) and falls
 * back to the persisted user turn's `tool-result`/`tool_result` block when no
 * execution row exists (e.g. gateway live unknown-tool errors).
 */
export function replayBalancedAssistantTurn(
  tracker: DoomLoopTracker,
  assistantMsg: PersistedMessage,
  closingUserMsg: PersistedMessage,
  execIndex: PersistedExecIndex,
): void {
  const calls = extractAssistantToolCalls(assistantMsg.content_blocks);
  if (calls.length === 0) return;

  let stopBlock: DoomLoopStopBlock | null = null;
  for (const b of closingUserMsg.content_blocks) {
    if (isDoomLoopStopBlock(b)) {
      stopBlock = b;
      break;
    }
  }
  const results = extractUserToolResults(closingUserMsg.content_blocks);
  const idCounts = new Map<string, number>();
  for (const c of calls) idCounts.set(c.id, (idCounts.get(c.id) ?? 0) + 1);

  for (let ordinal = 0; ordinal < calls.length; ordinal++) {
    if (stopBlock && stopBlock.message_idx === assistantMsg.message_idx && ordinal > stopBlock.ordinal) {
      // Skipped suffix calls after a persisted stop marker are never recorded.
      break;
    }
    const call = calls[ordinal]!;
    const idIsUnique = (idCounts.get(call.id) ?? 0) <= 1;
    const exec = resolvePersistedToolExec(execIndex, assistantMsg.message_idx, ordinal, call.id, call.name, idIsUnique);

    if (exec && exec.status === 'complete') {
      tracker.record({
        messageIdx: assistantMsg.message_idx,
        ordinal,
        toolName: call.name,
        input: exec.input ?? call.input,
        output: exec.output,
        isError: false,
      }, { silent: true });
      continue;
    }
    if (exec && exec.status === 'failed') {
      tracker.record({
        messageIdx: assistantMsg.message_idx,
        ordinal,
        toolName: call.name,
        input: exec.input ?? call.input,
        output: exec.error ?? 'tool failed',
        isError: true,
      }, { silent: true });
      continue;
    }

    // No settled execution row (e.g. gateway live unknown-tool call): recover from closing user turn.
    const resBlock = (results.length === calls.length && results[ordinal]?.toolCallId === call.id)
      ? results[ordinal]
      : (idIsUnique ? results.find(r => r.toolCallId === call.id) : undefined);
    if (!resBlock) continue;
    if (resBlock.isError && resBlock.output === DOOM_LOOP_SKIP_MESSAGE) continue;

    const { output: stripped } = stripLoopWarningFromTranscriptOutput(resBlock.output);
    tracker.record({
      messageIdx: assistantMsg.message_idx,
      ordinal,
      toolName: call.name,
      input: call.input,
      output: stripped,
      isError: resBlock.isError,
    }, { silent: true });
  }
}

/**
 * Rehydrate a `DoomLoopTracker` silently from all ALREADY-CLOSED turns in
 * `priorMessages`, stopping before any dangling assistant turn at the tail (or
 * before `stopBeforeMessageIdx` if supplied).
 */
export function reduceSubagentReplay(args: {
  priorMessages: PersistedMessage[];
  priorTools: PersistedToolExec[];
  config: DoomLoopConfigSnapshot;
  registeredToolNames: ReadonlySet<string>;
  stopBeforeMessageIdx?: number;
}): {
  tracker: DoomLoopTracker;
  execIndex: PersistedExecIndex;
  terminalStop: DoomLoopStopBlock | null;
} {
  const { priorMessages, priorTools, config, registeredToolNames, stopBeforeMessageIdx } = args;
  const tracker = new DoomLoopTracker(config, registeredToolNames);
  const execIndex = buildPersistedExecIndex(priorTools);
  const terminalStop = findTerminalDoomLoopStop(priorMessages);

  for (let i = 0; i < priorMessages.length; i++) {
    const msg = priorMessages[i]!;
    if (stopBeforeMessageIdx !== undefined && msg.message_idx >= stopBeforeMessageIdx) break;
    if (msg.role !== 'assistant') continue;
    const next = priorMessages[i + 1];
    if (!isBalancedToolResultMessage(next)) continue;
    replayBalancedAssistantTurn(tracker, msg, next!, execIndex);
  }

  return { tracker, execIndex, terminalStop };
}
