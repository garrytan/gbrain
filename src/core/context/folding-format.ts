/**
 * Pure digest formatting, tool-message inspection, and pending-fold validation
 * helpers for OpenClaw context folding (zero filesystem or env access).
 *
 * Pure Node-loadable (no Bun-only APIs) because OpenClaw loads context-engine
 * plugins under Node/jiti.
 */
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';

export const FOLD_INDEX_VERSION = 1;
export const FOLD_ID_RE = /^f([1-9]\d{0,7})$/;
export const PENDING_FOLD_TTL_MS = 5 * 60_000;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
const MAX_SCAN_BUMP = 100_000;
const TRUSTED_DIGEST_RE = /^\[folded f([1-9]\d{0,5}): output of [^\n]+\. Call unfold with id "f\1" to read it in full\.\]$/;
const PREVIEW_LINE_CHARS = 160;
const MAX_TOOL_NAME_CHARS = 80;

export interface FoldableMessage {
  role: string;
  content: string | unknown;
  toolCallId?: string;
  tool_call_id?: string;
  toolName?: string;
  name?: string;
  isError?: boolean;
  tool_calls?: unknown[];
  [key: string]: unknown;
}

export interface PendingFoldBudget {
  currentTokenCount: number;
  tokenBudget: number;
  maxRoom?: number;
}

export interface PersistedPendingFold {
  version: number;
  currentTokenCount: number;
  tokenBudget: number;
  maxRoom?: number;
  createdAt: number;
}

export interface PersistedFellShortMarker {
  version: number;
  createdAt: number;
}

export interface ContextFoldingOptions {
  enabled?: boolean; targetRatio?: number; keepRecentSteps?: number; minChars?: number; unfoldCap?: number;
  maxEntriesPerSession?: number; maxBytesPerSession?: number; maxSessions?: number; sessionTtlMs?: number; storeDir?: string;
}

export interface PluginFoldingConfigInput {
  contextFolding?: boolean; contextFoldingTargetRatio?: number; contextFoldingKeepSteps?: number;
  contextFoldingMinChars?: number; contextFoldingUnfoldCap?: number; contextFoldingDir?: string;
}

export interface ResolvedContextFoldingConfig {
  enabled: boolean; targetRatio: number; keepRecentSteps: number; minChars: number; unfoldCap: number;
  maxEntriesPerSession: number; maxBytesPerSession: number; maxSessions: number; sessionTtlMs: number;
  storeDir: string; disabledReason?: string;
}

export interface FoldedEntryMeta {
  id: string; callKey: string; bodyHash: string; toolName: string; isError: boolean;
  chars: number; bytes: number; lines: number; digest: string; createdAt: number;
}

export interface FoldRunResult<T extends FoldableMessage = FoldableMessage> {
  messages: T[]; foldedNow: number; foldedTotal: number; tokensBefore: number; tokensAfter: number;
  room: number; need: number; fellShort: boolean;
}

export type UnfoldErrorCode = 'invalid_fold_id' | 'fold_not_found' | 'fold_evicted';
export type UnfoldResult =
  | { ok: true; id: string; toolName: string; text: string; totalChars: number; totalBytes: number; totalLines: number; truncated: boolean; offset: number; nextOffset: number | null }
  | { ok: false; code: UnfoldErrorCode; id: string; message: string };
export interface UnfoldToolResult { content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown>; }
export interface UnfoldToolDefinition {
  name: 'unfold'; label: string; catalogMode: 'direct-only'; description: string;
  parameters: { type: 'object'; properties: { id: { type: 'string'; description: string }; offset: { type: 'integer'; minimum: 0; description: string } }; required: ['id']; additionalProperties: false };
  execute(toolCallId: string, params: { id?: unknown; offset?: unknown } | undefined): Promise<UnfoldToolResult>;
}
export function unfoldErr(code: UnfoldErrorCode, id: string, message: string): Extract<UnfoldResult, { ok: false }> {
  return { ok: false, code, id, message };
}

export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export function safeAbsoluteDir(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed && isAbsolute(trimmed) ? trimmed : undefined;
}

export function foldingOptionsFromPluginConfig(
  pluginConfig: PluginFoldingConfigInput | undefined,
): ContextFoldingOptions | undefined {
  if (!pluginConfig || typeof pluginConfig !== 'object') return undefined;
  const out: ContextFoldingOptions = {};
  let hasAny = false;
  if (typeof pluginConfig.contextFolding === 'boolean') { out.enabled = pluginConfig.contextFolding; hasAny = true; }
  if (typeof pluginConfig.contextFoldingTargetRatio === 'number') { out.targetRatio = pluginConfig.contextFoldingTargetRatio; hasAny = true; }
  if (typeof pluginConfig.contextFoldingKeepSteps === 'number') { out.keepRecentSteps = pluginConfig.contextFoldingKeepSteps; hasAny = true; }
  if (typeof pluginConfig.contextFoldingMinChars === 'number') { out.minChars = pluginConfig.contextFoldingMinChars; hasAny = true; }
  if (typeof pluginConfig.contextFoldingUnfoldCap === 'number') { out.unfoldCap = pluginConfig.contextFoldingUnfoldCap; hasAny = true; }
  const dir = safeAbsoluteDir(pluginConfig.contextFoldingDir);
  if (dir) { out.storeDir = dir; hasAny = true; }
  return hasAny ? out : undefined;
}

export function shortHash(value: string, len = 12): string {
  return createHash('sha256').update(value).digest('hex').slice(0, len);
}

export function contentKey(callKey: string, bodyHash: string): string {
  return `${callKey}\0${bodyHash}`;
}

/**
 * Collision-free, path-traversal-safe, kind-namespaced directory key for a
 * session identifier. Every identifier is hashed with its kind prefix so
 * literal IDs, punctuation-bearing IDs, and sessionId vs sessionKey never
 * share a namespace.
 */
export function canonicalSessionDirKey(raw: string, kind: 'id' | 'key' = 'id'): string {
  const trimmed = raw.trim();
  const prefix = kind === 'id' ? 'sid' : 'skey';
  return `${prefix}-${shortHash(`${kind}\0${trimmed}`, 32)}`;
}

export function sanitizeToolName(raw: unknown): string {
  if (typeof raw !== 'string') return 'tool';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? ' ' : raw[i]!;
  }
  const collapsed = out.replace(/\s+/g, ' ').trim();
  return collapsed ? collapsed.slice(0, MAX_TOOL_NAME_CHARS) : 'tool';
}

export function countLogicalLines(body: string): number {
  if (body.length === 0) return 0;
  const parts = body.split('\n');
  return body.endsWith('\n') ? parts.length - 1 : parts.length;
}

/**
 * Build the compact deterministic labelled note that replaces a folded tool
 * output in model context. Preserves fold id, tool name, error flag, exact
 * char/byte/line sizes, first/last non-empty preview lines (JSON-escaped), and
 * the unfold(id) call instruction.
 */
export function formatFoldDigest(id: string, toolName: unknown, isError: boolean, body: string): string {
  const name = sanitizeToolName(toolName);
  const bytes = Buffer.byteLength(body, 'utf8');
  const rawLines = body.split('\n');
  const lineCount = countLogicalLines(body);

  let firstIdx = 0;
  while (firstIdx < rawLines.length && rawLines[firstIdx]!.trim() === '') firstIdx++;
  const firstRaw = firstIdx < rawLines.length ? rawLines[firstIdx]! : (rawLines[0] ?? '');
  const first = firstRaw.slice(0, PREVIEW_LINE_CHARS);

  let lastIdx = rawLines.length - 1;
  while (lastIdx > firstIdx && rawLines[lastIdx]!.trim() === '') lastIdx--;
  const last = lastIdx > firstIdx ? rawLines[lastIdx]!.slice(-PREVIEW_LINE_CHARS) : '';

  const errTag = isError ? ' (error)' : '';
  const tailPart = last ? `. Last line: ${JSON.stringify(last)}` : '';
  return (
    `[folded ${id}: output of ${name}${errTag}, ${body.length} chars (${bytes} bytes), ${lineCount} lines. ` +
    `First line: ${JSON.stringify(first)}${tailPart}. ` +
    `Call unfold with id "${id}" to read it in full.]`
  );
}

export function isToolResultMessage(m: FoldableMessage): boolean {
  return Boolean(m && typeof m === 'object' && (m.role === 'toolResult' || m.role === 'tool'));
}

export function extractTextOnlyBody(m: FoldableMessage): string | null {
  if (!m || typeof m !== 'object') return null;
  if (typeof m.content === 'string') return m.content;
  if (!Array.isArray(m.content)) return null;
  const chunks: string[] = [];
  for (const part of m.content) {
    if (!part || typeof part !== 'object') return null;
    const p = part as { type?: unknown; text?: unknown };
    if (p.type !== 'text' || typeof p.text !== 'string') return null;
    chunks.push(p.text);
  }
  return chunks.join('\n');
}

export function toolResultCallKey(m: FoldableMessage, body: string): string {
  const rawId = typeof m.toolCallId === 'string' && m.toolCallId
    ? m.toolCallId
    : typeof m.tool_call_id === 'string' && m.tool_call_id
      ? m.tool_call_id
      : null;
  if (rawId) return rawId;
  return `anon:${shortHash(`${sanitizeToolName(m.toolName ?? m.name)}\0${body}`, 16)}`;
}

function toolResultCallKeyFast(m: FoldableMessage): string | null {
  if (typeof m.toolCallId === 'string' && m.toolCallId) return m.toolCallId;
  if (typeof m.tool_call_id === 'string' && m.tool_call_id) return m.tool_call_id;
  const body = extractTextOnlyBody(m);
  if (body === null) return null;
  return `anon:${shortHash(`${sanitizeToolName(m.toolName ?? m.name)}\0${body}`, 16)}`;
}

function assistantToolCallIds(m: FoldableMessage): string[] {
  if (!m || typeof m !== 'object' || m.role !== 'assistant') return [];
  const ids: string[] = [];
  if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (!part || typeof part !== 'object') continue;
      const p = part as { type?: unknown; id?: unknown };
      if ((p.type === 'toolCall' || p.type === 'tool_use') && typeof p.id === 'string' && p.id) ids.push(p.id);
    }
  }
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      const id = (tc as { id?: unknown }).id;
      if (typeof id === 'string' && id) ids.push(id);
    }
  }
  return ids;
}

/**
 * Identify tool-call IDs belonging to the newest `keepSteps` tool-calling
 * assistant turns so active recent tool outputs stay unfolded.
 */
export function extractRecentToolCallIds(
  messages: ReadonlyArray<FoldableMessage>,
  keepSteps: number,
): { keepIds: Set<string>; protectedFromIndex: number } {
  if (keepSteps <= 0) return { keepIds: new Set(), protectedFromIndex: messages.length };

  const stepIndexes: Array<{ index: number; ids: string[] }> = [];
  for (let i = 0; i < messages.length; i++) {
    const ids = assistantToolCallIds(messages[i]!);
    if (ids.length > 0) stepIndexes.push({ index: i, ids });
  }
  if (stepIndexes.length > 0) {
    const kept = stepIndexes.slice(-keepSteps);
    const keepIds = new Set<string>();
    for (const s of kept) for (const id of s.ids) keepIds.add(id);
    return { keepIds, protectedFromIndex: kept[0]!.index };
  }

  const resultIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (isToolResultMessage(messages[i]!)) resultIndices.push(i);
  }
  const keptIndices = resultIndices.slice(-keepSteps);
  const keepIds = new Set<string>();
  for (const idx of keptIndices) {
    const key = toolResultCallKeyFast(messages[idx]!);
    if (key) keepIds.add(key);
  }
  return { keepIds, protectedFromIndex: keptIndices.length > 0 ? keptIndices[0]! : messages.length };
}

export function replaceMessageWithDigest<T extends FoldableMessage>(m: T, digest: string): T {
  if (m.role === 'tool' && typeof m.content === 'string') return { ...m, content: digest };
  return { ...m, content: [{ type: 'text', text: digest }] };
}

export function estimateSingleMessageTokens(m: { content?: unknown }): number {
  if (!m || typeof m !== 'object') return 0;
  let text: string | undefined;
  if (typeof m.content === 'string') {
    text = m.content;
  } else if (m.content !== undefined) {
    try {
      text = JSON.stringify(m.content);
    } catch { // silent-read-ok: circular or non-serializable message content counts as 0 tokens
      text = '';
    }
  }
  return typeof text === 'string' ? Math.ceil(text.length / 4) : 0;
}

/**
 * Scan ONLY toolResult messages whose entire text matches our exact store-format
 * digest (never untrusted user/web prose or failed unfold calls) and cap values
 * strictly so untrusted text can never overflow FOLD_ID_RE.
 */
export function scanTrustedFoldDigestMax(messages: ReadonlyArray<FoldableMessage>): number {
  let maxId = 0;
  for (const m of messages) {
    if (!isToolResultMessage(m)) continue;
    const body = extractTextOnlyBody(m);
    if (!body) continue;
    const match = TRUSTED_DIGEST_RE.exec(body);
    if (!match) continue;
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > maxId && n <= MAX_SCAN_BUMP) maxId = n;
  }
  return maxId;
}

function isFreshTimestamp(value: unknown, nowMs: number, ttlMs: number): boolean {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return false;
  return nowMs - value <= ttlMs && value <= nowMs + CLOCK_SKEW_TOLERANCE_MS;
}

export function parsePendingFold(raw: unknown, nowMs = Date.now(), ttlMs = PENDING_FOLD_TTL_MS): PendingFoldBudget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Partial<PersistedPendingFold>;
  if (obj.version !== FOLD_INDEX_VERSION) return null;
  if (!isFreshTimestamp(obj.createdAt, nowMs, ttlMs)) return null;
  if (typeof obj.currentTokenCount !== 'number' || !Number.isFinite(obj.currentTokenCount) || obj.currentTokenCount < 0) return null;
  if (typeof obj.tokenBudget !== 'number' || !Number.isFinite(obj.tokenBudget) || obj.tokenBudget <= 0) return null;
  const budget: PendingFoldBudget = {
    currentTokenCount: obj.currentTokenCount,
    tokenBudget: obj.tokenBudget,
  };
  if (obj.maxRoom !== undefined) {
    if (typeof obj.maxRoom !== 'number' || !Number.isFinite(obj.maxRoom) || obj.maxRoom < 0) return null;
    budget.maxRoom = obj.maxRoom;
  }
  return budget;
}

export function parseFellShortMarker(raw: unknown, nowMs = Date.now(), ttlMs = PENDING_FOLD_TTL_MS): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Partial<PersistedFellShortMarker>;
  return obj.version === FOLD_INDEX_VERSION && isFreshTimestamp(obj.createdAt, nowMs, ttlMs);
}

export interface EvictedDigestRecord { callKey: string; bodyHash: string; digest: string; }
export interface PersistedSessionIndex { version: number; next: number; entries: FoldedEntryMeta[]; evictedDigests?: EvictedDigestRecord[]; }

export function parsePersistedSessionIndex(
  raw: Partial<PersistedSessionIndex> | null | undefined,
  maxEntriesPerSession: number,
): {
  next: number;
  entries: FoldedEntryMeta[];
  byId: Map<string, FoldedEntryMeta>;
  byContentKey: Map<string, FoldedEntryMeta>;
  evictedDigests: Map<string, EvictedDigestRecord>;
  totalBytes: number;
} | null {
  if (raw?.version !== FOLD_INDEX_VERSION || !Array.isArray(raw.entries)) return null;
  const entries: FoldedEntryMeta[] = [];
  const byId = new Map<string, FoldedEntryMeta>();
  const byContentKey = new Map<string, FoldedEntryMeta>();
  const evictedDigests = new Map<string, EvictedDigestRecord>();
  let totalBytes = 0;
  let next = typeof raw.next === 'number' && Number.isInteger(raw.next) && raw.next >= 1 ? raw.next : 1;

  for (const e of raw.entries) {
    if (
      !e ||
      typeof e.id !== 'string' || !FOLD_ID_RE.test(e.id) ||
      typeof e.callKey !== 'string' ||
      typeof e.bodyHash !== 'string' || !e.bodyHash ||
      typeof e.digest !== 'string'
    ) continue;
    const entry: FoldedEntryMeta = {
      id: e.id,
      callKey: e.callKey,
      bodyHash: e.bodyHash,
      toolName: sanitizeToolName(e.toolName),
      isError: Boolean(e.isError),
      chars: typeof e.chars === 'number' && Number.isFinite(e.chars) ? e.chars : 0,
      bytes: typeof e.bytes === 'number' && Number.isFinite(e.bytes) ? e.bytes : 0,
      lines: typeof e.lines === 'number' && Number.isFinite(e.lines) ? e.lines : 0,
      digest: e.digest,
      createdAt: typeof e.createdAt === 'number' && Number.isFinite(e.createdAt) ? e.createdAt : 0,
    };
    const num = Number(entry.id.slice(1));
    if (num >= next) next = num + 1;
    entries.push(entry);
    byId.set(entry.id, entry);
    byContentKey.set(contentKey(entry.callKey, entry.bodyHash), entry);
    totalBytes += entry.bytes;
  }
  if (Array.isArray(raw.evictedDigests)) {
    const cap = maxEntriesPerSession * 4;
    for (const item of raw.evictedDigests.slice(-cap)) {
      if (item && typeof item.callKey === 'string' && typeof item.bodyHash === 'string' && item.bodyHash && typeof item.digest === 'string') {
        evictedDigests.set(contentKey(item.callKey, item.bodyHash), {
          callKey: item.callKey,
          bodyHash: item.bodyHash,
          digest: item.digest,
        });
      }
    }
  }
  return { next, entries, byId, byContentKey, evictedDigests, totalBytes };
}
