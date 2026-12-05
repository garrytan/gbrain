/**
 * D1 OpenClaw Context Folding + unfold(id) (GST-5100).
 *
 * Replaces OpenClaw's default summary compaction with deterministic folding of
 * older finished tool outputs into compact labelled notes carrying fold id,
 * tool name, original char/byte/line size, head/tail preview lines, and an
 * explicit unfold(id) instruction. Recent active tool-calling steps stay whole.
 *
 * Full payloads live in a bounded, owner-only (0700/0600) per-session disk
 * store under `<gbrain-home>/context-folds/` so folded outputs survive across
 * turns and gateway restarts, work identically on Postgres and repo-less PGLite
 * brains, isolate sessions strictly, and never leak memory or disk unboundedly.
 *
 * Pure Node-loadable (no Bun-only APIs or static asset imports) because
 * OpenClaw loads context-engine plugins under Node/jiti.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isEnvDisabled, loadConfig, type GBrainConfig } from '../config.ts';
import { ensureGbrainHome, resolveGbrainHome } from '../gbrain-home.ts';
import { estimateMessageTokens } from './openclaw-core.ts';

export const DEFAULT_FOLD_TARGET_RATIO = 0.5;
export const DEFAULT_FOLD_KEEP_STEPS = 2;
export const DEFAULT_FOLD_MIN_CHARS = 600;
export const DEFAULT_FOLD_UNFOLD_CAP = 12_000;
export const DEFAULT_FOLD_MAX_ENTRIES_PER_SESSION = 200;
export const DEFAULT_FOLD_MAX_BYTES_PER_SESSION = 20 * 1024 * 1024;
export const DEFAULT_FOLD_MAX_SESSIONS = 64;
export const DEFAULT_FOLD_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const FOLD_ID_RE = /^f([1-9]\d{0,7})$/;
const FOLDED_NOTE_ID_RE = /\[folded f([1-9]\d{0,7}):/g;
const PREVIEW_LINE_CHARS = 160;
const MAX_TOOL_NAME_CHARS = 80;
const INDEX_VERSION = 1;
const SESSION_MARKER_FILE = '.gbrain-fold-session';
const DISK_TOUCH_INTERVAL_MS = 60_000;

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

export interface ContextFoldingOptions {
  enabled?: boolean;
  targetRatio?: number;
  keepRecentSteps?: number;
  minChars?: number;
  unfoldCap?: number;
  maxEntriesPerSession?: number;
  maxBytesPerSession?: number;
  maxSessions?: number;
  sessionTtlMs?: number;
  storeDir?: string;
}

export interface ResolvedContextFoldingConfig {
  enabled: boolean;
  targetRatio: number;
  keepRecentSteps: number;
  minChars: number;
  unfoldCap: number;
  maxEntriesPerSession: number;
  maxBytesPerSession: number;
  maxSessions: number;
  sessionTtlMs: number;
  storeDir: string;
  disabledReason?: string;
}

export interface FoldedEntryMeta {
  id: string;
  callKey: string;
  toolName: string;
  isError: boolean;
  chars: number;
  bytes: number;
  lines: number;
  digest: string;
  createdAt: number;
}

export interface PendingFoldBudget {
  currentTokenCount: number;
  tokenBudget: number;
}

export interface FoldRunResult<T extends FoldableMessage = FoldableMessage> {
  messages: T[];
  foldedNow: number;
  foldedTotal: number;
  tokensBefore: number;
  tokensAfter: number;
  room: number;
  need: number;
  fellShort: boolean;
}

export type UnfoldErrorCode = 'invalid_fold_id' | 'fold_not_found' | 'fold_evicted';
type SessionIdArg = string | null | undefined;

function unfoldErr(code: UnfoldErrorCode, id: string, message: string): Extract<UnfoldResult, { ok: false }> {
  return { ok: false, code, id, message };
}

export type UnfoldResult =
  | {
      ok: true;
      id: string;
      toolName: string;
      text: string;
      totalChars: number;
      totalBytes: number;
      totalLines: number;
      truncated: boolean;
    }
  | {
      ok: false;
      code: UnfoldErrorCode;
      id: string;
      message: string;
    };

export interface UnfoldToolResult {
  content: Array<{ type: 'text'; text: string }>;
  details: Record<string, unknown>;
}

export interface UnfoldToolDefinition {
  name: 'unfold';
  label: string;
  catalogMode: 'direct-only';
  description: string;
  parameters: {
    type: 'object';
    properties: {
      id: { type: 'string'; description: string };
    };
    required: ['id'];
    additionalProperties: false;
  };
  execute(toolCallId: string, params: { id?: unknown } | undefined): Promise<UnfoldToolResult>;
}

export interface PluginFoldingConfigInput {
  contextFolding?: boolean;
  contextFoldingTargetRatio?: number;
  contextFoldingKeepSteps?: number;
  contextFoldingMinChars?: number;
  contextFoldingUnfoldCap?: number;
  contextFoldingDir?: string;
}

interface PersistedSessionIndex {
  version: number;
  next: number;
  entries: FoldedEntryMeta[];
  evictedDigests?: Array<{ callKey: string; digest: string }>;
}

interface ObservedFoldables {
  foldableCount: number;
  foldableSavingsTokens: number;
  assembledTokens: number;
}

interface SessionFoldState {
  dirKey: string;
  next: number;
  entries: FoldedEntryMeta[];
  byId: Map<string, FoldedEntryMeta>;
  byCallKey: Map<string, FoldedEntryMeta>;
  evictedDigests: Map<string, string>;
  totalBytes: number;
  pending: PendingFoldBudget | null;
  fellShort: boolean;
  loadedFromDisk: boolean;
  lastTouchedAt: number;
  lastDiskTouchAt: number;
  lastObserved: ObservedFoldables | null;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function safeAbsoluteDir(value: unknown): string | undefined {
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
  if (typeof pluginConfig.contextFolding === 'boolean') {
    out.enabled = pluginConfig.contextFolding;
    hasAny = true;
  }
  if (typeof pluginConfig.contextFoldingTargetRatio === 'number') {
    out.targetRatio = pluginConfig.contextFoldingTargetRatio;
    hasAny = true;
  }
  if (typeof pluginConfig.contextFoldingKeepSteps === 'number') {
    out.keepRecentSteps = pluginConfig.contextFoldingKeepSteps;
    hasAny = true;
  }
  if (typeof pluginConfig.contextFoldingMinChars === 'number') {
    out.minChars = pluginConfig.contextFoldingMinChars;
    hasAny = true;
  }
  if (typeof pluginConfig.contextFoldingUnfoldCap === 'number') {
    out.unfoldCap = pluginConfig.contextFoldingUnfoldCap;
    hasAny = true;
  }
  const dir = safeAbsoluteDir(pluginConfig.contextFoldingDir);
  if (dir) {
    out.storeDir = dir;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

/**
 * Resolve effective context folding configuration across env > explicit options
 * > file-plane ~/.gbrain/config.json > defaults. Works without a database or git repo.
 */
export function resolveContextFoldingConfig(
  opts?: boolean | ContextFoldingOptions,
  cfg?: GBrainConfig | null,
): ResolvedContextFoldingConfig {
  const fileCfg = cfg !== undefined ? cfg : safeLoadFileConfig();
  const fileFold = fileCfg?.context_folding;
  const fileFoldObj = fileFold && typeof fileFold === 'object' ? fileFold : undefined;
  const optObj = opts && typeof opts === 'object' ? opts : undefined;

  const envRaw = process.env.GBRAIN_CONTEXT_FOLDING;
  let enabled = true;
  if (envRaw != null && envRaw.trim() !== '') {
    enabled = !isEnvDisabled(envRaw);
  } else if (typeof opts === 'boolean') {
    enabled = opts;
  } else if (typeof optObj?.enabled === 'boolean') {
    enabled = optObj.enabled;
  } else if (typeof fileFold === 'boolean') {
    enabled = fileFold;
  } else if (typeof fileFoldObj?.enabled === 'boolean') {
    enabled = fileFoldObj.enabled;
  }

  const base = {
    targetRatio: clampNumber(optObj?.targetRatio ?? fileFoldObj?.target_ratio, 0.1, 0.95, DEFAULT_FOLD_TARGET_RATIO),
    keepRecentSteps: clampInt(optObj?.keepRecentSteps ?? fileFoldObj?.keep_steps, 0, 50, DEFAULT_FOLD_KEEP_STEPS),
    minChars: clampInt(optObj?.minChars ?? fileFoldObj?.min_chars, 100, 100_000, DEFAULT_FOLD_MIN_CHARS),
    unfoldCap: clampInt(optObj?.unfoldCap ?? fileFoldObj?.unfold_cap, 500, 500_000, DEFAULT_FOLD_UNFOLD_CAP),
    maxEntriesPerSession: clampInt(optObj?.maxEntriesPerSession, 1, 2000, DEFAULT_FOLD_MAX_ENTRIES_PER_SESSION),
    maxBytesPerSession: clampInt(optObj?.maxBytesPerSession, 1024, 100 * 1024 * 1024, DEFAULT_FOLD_MAX_BYTES_PER_SESSION),
    maxSessions: clampInt(optObj?.maxSessions, 1, 512, DEFAULT_FOLD_MAX_SESSIONS),
    sessionTtlMs: clampInt(optObj?.sessionTtlMs, 1000, 365 * 24 * 60 * 60 * 1000, DEFAULT_FOLD_SESSION_TTL_MS),
  };

  if (!enabled) {
    return { enabled: false, ...base, storeDir: '' };
  }

  let storeDir = safeAbsoluteDir(optObj?.storeDir) ?? safeAbsoluteDir(fileFoldObj?.dir);
  if (!storeDir) {
    try {
      storeDir = join(resolveGbrainHome(), 'context-folds');
    } catch (err) {
      return {
        enabled: false,
        ...base,
        storeDir: '',
        disabledReason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return { enabled: true, ...base, storeDir };
}

function safeLoadFileConfig(): GBrainConfig | null {
  try {
    return loadConfig();
  } catch { // silent-read-ok: file-plane config is optional in config-less OpenClaw workspaces; defaults apply when absent
    return null;
  }
}

function shortHash(value: string, len = 12): string {
  return createHash('sha256').update(value).digest('hex').slice(0, len);
}

/**
 * Collision-free, path-traversal-safe directory name for a session identifier.
 * Distinct raw IDs like "a:b" and "a/b" map to distinct directory keys.
 */
export function canonicalSessionDirKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'default';
  const cleaned = trimmed.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 96);
  if (!cleaned || /^\.+$/.test(cleaned)) {
    return `session-${shortHash(trimmed, 16)}`;
  }
  return cleaned === trimmed ? cleaned : `${cleaned}-${shortHash(trimmed, 12)}`;
}

function sanitizeToolName(raw: unknown): string {
  if (typeof raw !== 'string') return 'tool';
  // Strip control characters and collapse whitespace so tool names stay single-line.
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? ' ' : raw[i]!;
  }
  const collapsed = out.replace(/\s+/g, ' ').trim();
  return collapsed ? collapsed.slice(0, MAX_TOOL_NAME_CHARS) : 'tool';
}

function countLogicalLines(body: string): number {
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
export function formatFoldDigest(
  id: string,
  toolName: unknown,
  isError: boolean,
  body: string,
): string {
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

function isToolResultMessage(m: FoldableMessage): boolean {
  return m.role === 'toolResult' || m.role === 'tool';
}

function extractTextOnlyBody(m: FoldableMessage): string | null {
  if (typeof m.content === 'string') return m.content;
  if (!Array.isArray(m.content)) return null;
  const chunks: string[] = [];
  for (const part of m.content) {
    if (!part || typeof part !== 'object') return null;
    const p = part as { type?: unknown; text?: unknown };
    if (p.type !== 'text' || typeof p.text !== 'string') {
      // Never fold non-text media (images, audio, documents) because text-only
      // unfold(id) cannot restore binary content verbatim.
      return null;
    }
    chunks.push(p.text);
  }
  return chunks.join('\n');
}

function toolResultCallKey(m: FoldableMessage, body: string): string {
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
  if (m.role !== 'assistant') return [];
  const ids: string[] = [];
  if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (!part || typeof part !== 'object') continue;
      const p = part as { type?: unknown; id?: unknown };
      if ((p.type === 'toolCall' || p.type === 'tool_use') && typeof p.id === 'string' && p.id) {
        ids.push(p.id);
      }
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
    for (const s of kept) {
      for (const id of s.ids) keepIds.add(id);
    }
    return { keepIds, protectedFromIndex: kept[0]!.index };
  }

  // Fallback for message lists without preceding assistant toolCall entries:
  // protect the newest keepSteps toolResult/tool messages directly.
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
  return {
    keepIds,
    protectedFromIndex: keptIndices.length > 0 ? keptIndices[0]! : messages.length,
  };
}

function replaceMessageWithDigest<T extends FoldableMessage>(m: T, digest: string): T {
  if (m.role === 'tool' && typeof m.content === 'string') {
    return { ...m, content: digest };
  }
  return { ...m, content: [{ type: 'text', text: digest }] };
}

function estimateSingleMessageTokens(m: { content?: unknown }): number {
  const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
  return typeof text === 'string' ? Math.ceil(text.length / 4) : 0;
}

function ensureOwnerDir(dir: string, opts: { chmodExisting?: boolean } = {}): void {
  const existed = existsSync(dir);
  if (!existed) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (!existed || opts.chmodExisting) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best-effort on filesystems without POSIX modes */
    }
  }
}

function scanHighestReferencedFoldId(messages: ReadonlyArray<FoldableMessage>): number {
  let maxId = 0;
  const scanText = (text: string) => {
    FOLDED_NOTE_ID_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FOLDED_NOTE_ID_RE.exec(text)) !== null) {
      const n = Number(match[1]);
      if (n > maxId) maxId = n;
    }
  };
  for (const m of messages) {
    if (typeof m.content === 'string') {
      scanText(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown; input?: unknown };
        if (typeof p.text === 'string') scanText(p.text);
        if ((p.type === 'toolCall' || p.type === 'tool_use') && p.name === 'unfold') {
          const argObj = (p.arguments ?? p.input) as { id?: unknown } | undefined;
          const idMatch = typeof argObj?.id === 'string' ? FOLD_ID_RE.exec(argObj.id.trim()) : null;
          if (idMatch) {
            const n = Number(idMatch[1]);
            if (n > maxId) maxId = n;
          }
        }
      }
    }
  }
  return maxId;
}

function isRegularFileSafe(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function atomicWriteOwnerFile(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    /* best-effort */
  }
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* noop */
    }
    throw err;
  }
}

export interface ContextFoldStoreOptions {
  storeDir: string;
  maxEntriesPerSession?: number;
  maxBytesPerSession?: number;
  maxSessions?: number;
  sessionTtlMs?: number;
}

export class ContextFoldStore {
  readonly storeDir: string;
  private readonly maxEntriesPerSession: number;
  private readonly maxBytesPerSession: number;
  private readonly maxSessions: number;
  private readonly sessionTtlMs: number;
  private readonly sessions = new Map<string, SessionFoldState>();
  private readonly sessionKeyAliases = new Map<string, string>();
  private readonly highWaterNext = new Map<string, number>();
  private rootEnsured = false;

  constructor(opts: ContextFoldStoreOptions) {
    this.storeDir = opts.storeDir;
    this.maxEntriesPerSession = clampInt(
      opts.maxEntriesPerSession,
      1,
      2000,
      DEFAULT_FOLD_MAX_ENTRIES_PER_SESSION,
    );
    this.maxBytesPerSession = clampInt(
      opts.maxBytesPerSession,
      1024,
      100 * 1024 * 1024,
      DEFAULT_FOLD_MAX_BYTES_PER_SESSION,
    );
    this.maxSessions = clampInt(opts.maxSessions, 1, 512, DEFAULT_FOLD_MAX_SESSIONS);
    this.sessionTtlMs = clampInt(
      opts.sessionTtlMs,
      1000,
      365 * 24 * 60 * 60 * 1000,
      DEFAULT_FOLD_SESSION_TTL_MS,
    );
  }

  private resolveDirKey(
    sessionId?: string | null,
    sessionKey?: string | null,
    opts: { allowAlias?: boolean; recordAlias?: boolean } = {},
  ): string | null {
    const rawId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    const rawKey = typeof sessionKey === 'string' && sessionKey.trim() ? sessionKey.trim() : null;

    if (rawId) {
      const idDir = canonicalSessionDirKey(rawId);
      if (opts.recordAlias && rawKey && rawKey !== rawId) {
        this.recordAlias(canonicalSessionDirKey(rawKey), idDir);
      }
      return idDir;
    }
    if (rawKey) {
      const keyDir = canonicalSessionDirKey(rawKey);
      if (opts.allowAlias) {
        const aliased = this.sessionKeyAliases.get(keyDir);
        if (aliased) return aliased;
      }
      return keyDir;
    }
    return null;
  }

  private recordHighWater(dirKey: string, next: number): void {
    const prev = this.highWaterNext.get(dirKey) ?? 1;
    const best = Math.max(prev, next);
    this.highWaterNext.delete(dirKey);
    this.highWaterNext.set(dirKey, best);
    while (this.highWaterNext.size > this.maxSessions * 8) {
      const oldest = this.highWaterNext.keys().next().value;
      if (oldest === undefined) break;
      this.highWaterNext.delete(oldest);
    }
  }

  private ensureSessionMarker(sessionDir: string): void {
    const markerPath = join(sessionDir, SESSION_MARKER_FILE);
    if (!isRegularFileSafe(markerPath)) {
      atomicWriteOwnerFile(markerPath, 'v1\n');
    }
  }

  private touchSessionOnDisk(state: SessionFoldState): void {
    const now = Date.now();
    if (state.lastDiskTouchAt > 0 && now - state.lastDiskTouchAt < DISK_TOUCH_INTERVAL_MS) {
      return;
    }
    state.lastDiskTouchAt = now;
    const sec = now / 1000;
    const dir = this.sessionPath(state.dirKey);
    for (const p of [join(dir, 'index.json'), join(dir, SESSION_MARKER_FILE), dir]) {
      try {
        utimesSync(p, sec, sec);
      } catch {
        /* best-effort activity refresh */
      }
    }
  }

  private recordAlias(sessionKeyDir: string, sessionIdDir: string): void {
    this.sessionKeyAliases.delete(sessionKeyDir);
    this.sessionKeyAliases.set(sessionKeyDir, sessionIdDir);
    while (this.sessionKeyAliases.size > this.maxSessions * 2) {
      const oldest = this.sessionKeyAliases.keys().next().value;
      if (oldest === undefined) break;
      this.sessionKeyAliases.delete(oldest);
    }
  }

  private sessionPath(dirKey: string): string {
    return join(this.storeDir, dirKey);
  }

  private getOrLoadSession(dirKey: string): SessionFoldState {
    const existing = this.sessions.get(dirKey);
    if (existing) {
      existing.lastTouchedAt = Date.now();
      this.sessions.delete(dirKey);
      this.sessions.set(dirKey, existing);
      return existing;
    }

    const state: SessionFoldState = {
      dirKey,
      next: this.highWaterNext.get(dirKey) ?? 1,
      entries: [],
      byId: new Map(),
      byCallKey: new Map(),
      evictedDigests: new Map(),
      totalBytes: 0,
      pending: null,
      fellShort: false,
      loadedFromDisk: false,
      lastTouchedAt: Date.now(),
      lastDiskTouchAt: 0,
      lastObserved: null,
    };
    this.loadIndexFromDisk(state);
    const hw = this.highWaterNext.get(dirKey);
    if (hw && hw > state.next) state.next = hw;
    this.recordHighWater(dirKey, state.next);
    this.sessions.set(dirKey, state);
    this.pruneInMemorySessions();
    return state;
  }

  private pruneInMemorySessions(): void {
    while (this.sessions.size > this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.sessions.delete(oldestKey);
    }
  }

  private loadIndexFromDisk(state: SessionFoldState): void {
    state.loadedFromDisk = true;
    const indexPath = join(this.sessionPath(state.dirKey), 'index.json');
    if (!isRegularFileSafe(indexPath)) return;
    try {
      const raw = JSON.parse(readFileSync(indexPath, 'utf8')) as Partial<PersistedSessionIndex>;
      if (raw?.version !== INDEX_VERSION || !Array.isArray(raw.entries)) return;
      const next = typeof raw.next === 'number' && Number.isInteger(raw.next) && raw.next >= 1 ? raw.next : 1;
      state.next = next;
      for (const e of raw.entries) {
        if (
          !e ||
          typeof e.id !== 'string' ||
          !FOLD_ID_RE.test(e.id) ||
          typeof e.callKey !== 'string' ||
          typeof e.digest !== 'string'
        ) {
          continue;
        }
        const entry: FoldedEntryMeta = {
          id: e.id,
          callKey: e.callKey,
          toolName: sanitizeToolName(e.toolName),
          isError: Boolean(e.isError),
          chars: typeof e.chars === 'number' && Number.isFinite(e.chars) ? e.chars : 0,
          bytes: typeof e.bytes === 'number' && Number.isFinite(e.bytes) ? e.bytes : 0,
          lines: typeof e.lines === 'number' && Number.isFinite(e.lines) ? e.lines : 0,
          digest: e.digest,
          createdAt: typeof e.createdAt === 'number' && Number.isFinite(e.createdAt) ? e.createdAt : 0,
        };
        const num = Number(entry.id.slice(1));
        if (num >= state.next) state.next = num + 1;
        state.entries.push(entry);
        state.byId.set(entry.id, entry);
        state.byCallKey.set(entry.callKey, entry);
        state.totalBytes += entry.bytes;
      }
      if (Array.isArray(raw.evictedDigests)) {
        const cap = this.maxEntriesPerSession * 4;
        for (const item of raw.evictedDigests.slice(-cap)) {
          if (item && typeof item.callKey === 'string' && typeof item.digest === 'string') {
            state.evictedDigests.set(item.callKey, item.digest);
          }
        }
      }
    } catch { // silent-read-ok: corrupt or unreadable fold index degrades fail-open to empty session state so assemble() never crashes
      /* corrupt index degrades cleanly to empty session state */
    }
  }

  private persistIndex(state: SessionFoldState): void {
    const dir = this.sessionPath(state.dirKey);
    ensureOwnerDir(dir, { chmodExisting: true });
    this.ensureSessionMarker(dir);
    const evictedDigests: Array<{ callKey: string; digest: string }> = [];
    for (const [callKey, digest] of state.evictedDigests) {
      evictedDigests.push({ callKey, digest });
    }
    const payload: PersistedSessionIndex = {
      version: INDEX_VERSION,
      next: state.next,
      entries: state.entries,
      ...(evictedDigests.length > 0 ? { evictedDigests } : {}),
    };
    atomicWriteOwnerFile(join(dir, 'index.json'), JSON.stringify(payload));
    this.recordHighWater(state.dirKey, state.next);
    state.lastDiskTouchAt = Date.now();
  }

  private ensureStoreRootAndPrune(activeDirKey: string): void {
    if (!this.rootEnsured) {
      try {
        ensureGbrainHome();
      } catch {
        /* custom storeDir outside GBRAIN_HOME still works */
      }
      ensureOwnerDir(this.storeDir, { chmodExisting: false });
      this.rootEnsured = true;
    } else {
      ensureOwnerDir(this.storeDir, { chmodExisting: false });
    }
    this.pruneDiskSessions(activeDirKey);
  }

  private pruneDiskSessions(activeDirKey: string): void {
    try {
      const names = readdirSync(this.storeDir);
      const now = Date.now();
      const kept: Array<{ name: string; mtimeMs: number }> = [];
      let protectedActiveOther = 0;
      for (const name of names) {
        if (name === activeDirKey) continue;
        const full = join(this.storeDir, name);
        let st;
        try {
          st = lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        // Only ever touch directories explicitly created and marked by ContextFoldStore.
        if (!isRegularFileSafe(join(full, SESSION_MARKER_FILE))) continue;

        let mtimeMs = st.mtimeMs;
        for (const probe of ['index.json', SESSION_MARKER_FILE]) {
          try {
            const pStat = statSync(join(full, probe));
            if (pStat.mtimeMs > mtimeMs) mtimeMs = pStat.mtimeMs;
          } catch {
            /* directory mtime fallback */
          }
        }

        const inMem = this.sessions.get(name);
        if (inMem && now - inMem.lastTouchedAt <= this.sessionTtlMs) {
          protectedActiveOther += 1;
          continue;
        }

        if (now - mtimeMs > this.sessionTtlMs) {
          rmSync(full, { recursive: true, force: true });
          this.sessions.delete(name);
          continue;
        }
        kept.push({ name, mtimeMs });
      }
      const maxOther = Math.max(0, this.maxSessions - 1 - protectedActiveOther);
      if (kept.length > maxOther) {
        kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const toDrop = kept.slice(0, kept.length - maxOther);
        for (const item of toDrop) {
          rmSync(join(this.storeDir, item.name), { recursive: true, force: true });
          this.sessions.delete(item.name);
        }
      }
    } catch { // silent-read-ok: best-effort disk session pruning must never break or delay context assembly
      /* best-effort pruning must never break context assembly */
    }
  }

  private evictForCapacity(state: SessionFoldState, incomingBytes: number): void {
    const dir = this.sessionPath(state.dirKey);
    const evictedCap = this.maxEntriesPerSession * 4;
    while (
      state.entries.length > 0 &&
      (state.entries.length >= this.maxEntriesPerSession ||
        state.totalBytes + incomingBytes > this.maxBytesPerSession)
    ) {
      const oldest = state.entries.shift()!;
      state.byId.delete(oldest.id);
      state.byCallKey.delete(oldest.callKey);
      state.totalBytes = Math.max(0, state.totalBytes - oldest.bytes);
      state.evictedDigests.set(oldest.callKey, oldest.digest);
      while (state.evictedDigests.size > evictedCap) {
        const firstKey = state.evictedDigests.keys().next().value;
        if (firstKey === undefined) break;
        state.evictedDigests.delete(firstKey);
      }
      try {
        unlinkSync(join(dir, `${oldest.id}.txt`));
      } catch {
        /* already removed */
      }
    }
  }

  stagePendingFold(sessionId: SessionIdArg, sessionKey: SessionIdArg, budget: PendingFoldBudget): void {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (dirKey) this.getOrLoadSession(dirKey).pending = budget;
  }

  hasPendingFold(sessionId: SessionIdArg, sessionKey: SessionIdArg): boolean {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    const pending = dirKey ? this.sessions.get(dirKey)?.pending : null;
    return pending !== null && pending !== undefined;
  }

  consumePendingFold(sessionId: SessionIdArg, sessionKey: SessionIdArg): PendingFoldBudget | null {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) return null;
    const state = this.getOrLoadSession(dirKey);
    const pending = state.pending;
    state.pending = null;
    return pending;
  }

  didLastFoldFallShort(sessionId: SessionIdArg, sessionKey: SessionIdArg): boolean {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    return Boolean(dirKey && this.sessions.get(dirKey)?.fellShort === true);
  }

  clearFellShort(sessionId: SessionIdArg, sessionKey: SessionIdArg): void {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    const state = dirKey ? this.sessions.get(dirKey) : undefined;
    if (state) {
      state.fellShort = false;
      state.pending = null;
    }
  }

  getLastObserved(sessionId: SessionIdArg, sessionKey: SessionIdArg): ObservedFoldables | null {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    return dirKey ? (this.sessions.get(dirKey)?.lastObserved ?? null) : null;
  }

  observeMessages<T extends FoldableMessage>(
    sessionId: string | null | undefined,
    sessionKey: string | null | undefined,
    appliedMessages: ReadonlyArray<T>,
    config: ResolvedContextFoldingConfig,
  ): void {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) return;
    const state = this.getOrLoadSession(dirKey);
    const { keepIds, protectedFromIndex } = extractRecentToolCallIds(appliedMessages, config.keepRecentSteps);
    let foldableCount = 0;
    let foldableSavingsTokens = 0;
    for (let i = 0; i < appliedMessages.length; i++) {
      const m = appliedMessages[i]!;
      if (!isToolResultMessage(m)) continue;
      const body = extractTextOnlyBody(m);
      if (body === null || body.length < config.minChars) continue;
      const callKey = toolResultCallKey(m, body);
      if (state.byCallKey.has(callKey) || state.evictedDigests.has(callKey)) continue;
      if (keepIds.has(callKey) || i >= protectedFromIndex) continue;
      if (Buffer.byteLength(body, 'utf8') > this.maxBytesPerSession) continue;
      const digest = formatFoldDigest(`f${state.next + foldableCount}`, m.toolName ?? m.name, Boolean(m.isError), body);
      const delta = estimateSingleMessageTokens(m) - estimateSingleMessageTokens(replaceMessageWithDigest(m, digest));
      if (delta <= 0) continue;
      foldableCount += 1;
      foldableSavingsTokens += delta;
    }
    state.lastObserved = {
      foldableCount,
      foldableSavingsTokens,
      assembledTokens: estimateMessageTokens(appliedMessages as T[]),
    };
  }

  /**
   * Apply already-folded digests for this session to `messages`.
   * Returns the exact same `messages` array reference when nothing matches,
   * avoiding unnecessary allocations and keeping untouched turns reference-identical.
   */
  applyFolds<T extends FoldableMessage>(
    sessionId: string | null | undefined,
    sessionKey: string | null | undefined,
    messages: T[],
  ): T[] {
    if (messages.length === 0) return messages;
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) return messages;
    const state = this.getOrLoadSession(dirKey);
    if (state.byCallKey.size === 0 && state.evictedDigests.size === 0) return messages;

    let changed = false;
    const out = messages.map((m) => {
      if (!isToolResultMessage(m)) return m;
      const callKey = toolResultCallKeyFast(m);
      if (!callKey) return m;
      const digest = state.byCallKey.get(callKey)?.digest ?? state.evictedDigests.get(callKey);
      if (!digest) return m;
      changed = true;
      return replaceMessageWithDigest(m, digest);
    });
    if (changed) {
      this.touchSessionOnDisk(state);
      return out;
    }
    return messages;
  }

  /**
   * Fold oldest eligible finished tool outputs outside the active tail window
   * until the message list fits `targetRatio` of the available token room.
   */
  foldMessages<T extends FoldableMessage>(
    sessionId: string | null | undefined,
    sessionKey: string | null | undefined,
    messages: T[],
    budget: PendingFoldBudget,
    config: ResolvedContextFoldingConfig,
    opts: { fromCompact?: boolean } = {},
  ): FoldRunResult<T> {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) {
      const tokens = estimateMessageTokens(messages);
      const overhead = Math.max(0, budget.currentTokenCount - tokens);
      const room = Math.max(0, budget.tokenBudget - overhead);
      return {
        messages,
        foldedNow: 0,
        foldedTotal: 0,
        tokensBefore: tokens,
        tokensAfter: tokens,
        room,
        need: Math.max(1, tokens - Math.floor(config.targetRatio * room)),
        fellShort: true,
      };
    }
    const state = this.getOrLoadSession(dirKey);
    if (state.entries.length === 0) {
      const seenMax = scanHighestReferencedFoldId(messages);
      if (seenMax >= state.next) {
        state.next = seenMax + 1;
        this.recordHighWater(dirKey, state.next);
      }
    }
    const appliedBefore = this.applyFolds(sessionId, sessionKey, messages);
    const tokensBefore = estimateMessageTokens(appliedBefore);
    const overhead = Math.max(0, budget.currentTokenCount - tokensBefore);
    const room = Math.max(0, budget.tokenBudget - overhead);
    const targetTokens = Math.floor(config.targetRatio * room);
    const need = Math.max(1, tokensBefore - targetTokens);

    const { keepIds, protectedFromIndex } = extractRecentToolCallIds(messages, config.keepRecentSteps);
    let savedTokens = 0;
    let foldedNow = 0;
    let persistedAny = false;
    const sessionDir = this.sessionPath(dirKey);
    let sessionDirReady = false;

    for (let i = 0; i < messages.length; i++) {
      if (savedTokens >= need) break;
      const m = messages[i]!;
      if (!isToolResultMessage(m)) continue;

      const body = extractTextOnlyBody(m);
      if (body === null || body.length < config.minChars) continue;

      const callKey = toolResultCallKey(m, body);
      if (state.byCallKey.has(callKey) || state.evictedDigests.has(callKey)) continue;
      if (keepIds.has(callKey) || i >= protectedFromIndex) continue;

      const bytes = Buffer.byteLength(body, 'utf8');
      if (bytes > this.maxBytesPerSession) continue;

      const id = `f${state.next}`;
      const toolName = sanitizeToolName(m.toolName ?? m.name);
      const isError = Boolean(m.isError);
      const digest = formatFoldDigest(id, toolName, isError, body);
      const replacement = replaceMessageWithDigest(m, digest);
      const delta = estimateSingleMessageTokens(m) - estimateSingleMessageTokens(replacement);
      if (delta <= 0) continue;

      try {
        if (!sessionDirReady) {
          this.ensureStoreRootAndPrune(dirKey);
          ensureOwnerDir(sessionDir, { chmodExisting: true });
          this.ensureSessionMarker(sessionDir);
          sessionDirReady = true;
        }
        this.evictForCapacity(state, bytes);
        atomicWriteOwnerFile(join(sessionDir, `${id}.txt`), body);
      } catch {
        continue;
      }

      const meta: FoldedEntryMeta = {
        id,
        callKey,
        toolName,
        isError,
        chars: body.length,
        bytes,
        lines: countLogicalLines(body),
        digest,
        createdAt: Date.now(),
      };
      state.next += 1;
      state.entries.push(meta);
      state.byId.set(id, meta);
      state.byCallKey.set(callKey, meta);
      state.totalBytes += bytes;
      savedTokens += delta;
      foldedNow += 1;
      persistedAny = true;
    }

    if (persistedAny) {
      this.recordHighWater(dirKey, state.next);
      try {
        this.persistIndex(state);
      } catch {
        /* best-effort index persistence; payloads are already durable */
      }
    }

    const out = this.applyFolds(sessionId, sessionKey, messages);
    const tokensAfter = estimateMessageTokens(out);
    const fellShort = foldedNow === 0 || tokensAfter > room;
    if (opts.fromCompact) {
      state.fellShort = fellShort;
    }

    return {
      messages: out,
      foldedNow,
      foldedTotal: state.entries.length,
      tokensBefore,
      tokensAfter,
      room,
      need,
      fellShort,
    };
  }

  /**
   * Expand a previously folded tool output verbatim (up to `maxChars`) for the
   * calling session. Never crosses session boundaries; returns typed error codes
   * for invalid, evicted, or unknown IDs without throwing.
   */
  unfold(params: { sessionId?: SessionIdArg; sessionKey?: SessionIdArg; id: string; maxChars?: number }): UnfoldResult {
    const rawId = typeof params.id === 'string' ? params.id.trim() : '';
    const match = FOLD_ID_RE.exec(rawId);
    if (!match) {
      return unfoldErr('invalid_fold_id', rawId, `[unfold error: invalid_fold_id] Invalid fold id ${JSON.stringify(rawId)}. Expected an id from a [folded <id>: ...] note, such as "f1".`);
    }

    const num = Number(match[1]);
    const dirKey = this.resolveDirKey(params.sessionId, params.sessionKey, { allowAlias: true });
    if (!dirKey) {
      return unfoldErr('fold_not_found', rawId, `[unfold error: fold_not_found] No folded output exists with id "${rawId}".`);
    }
    const state = this.getOrLoadSession(dirKey);
    const entry = state.byId.get(rawId);

    if (!entry) {
      if (num < state.next) {
        return unfoldErr('fold_evicted', rawId, `[unfold error: fold_evicted] Folded output "${rawId}" was evicted to stay within session storage limits and is no longer available.`);
      }
      return unfoldErr('fold_not_found', rawId, `[unfold error: fold_not_found] No folded output exists with id "${rawId}".`);
    }

    const filePath = join(this.sessionPath(dirKey), `${rawId}.txt`);
    if (!isRegularFileSafe(filePath)) {
      return unfoldErr('fold_evicted', rawId, `[unfold error: fold_evicted] Folded output "${rawId}" is no longer available on disk.`);
    }

    let body: string;
    try {
      body = readFileSync(filePath, 'utf8');
    } catch {
      return unfoldErr('fold_evicted', rawId, `[unfold error: fold_evicted] Folded output "${rawId}" could not be read.`);
    }

    this.touchSessionOnDisk(state);
    const cap =
      typeof params.maxChars === 'number' && Number.isFinite(params.maxChars) && params.maxChars > 0
        ? Math.floor(params.maxChars)
        : DEFAULT_FOLD_UNFOLD_CAP;
    const truncated = body.length > cap;
    const text = truncated
      ? `${body.slice(0, cap)}\n[unfold cut this output at ${cap} of ${body.length} chars]`
      : body;

    return {
      ok: true,
      id: rawId,
      toolName: entry.toolName,
      text,
      totalChars: body.length,
      totalBytes: Buffer.byteLength(body, 'utf8'),
      totalLines: countLogicalLines(body),
      truncated,
    };
  }
}

const sharedStores = new Map<string, ContextFoldStore>();

/**
 * Shared process-wide store keyed by resolved `storeDir`, so the OpenClaw
 * context engine and the `unfold` tool share state for the same workspace/home
 * while respecting per-test `GBRAIN_HOME` isolation.
 */
export function getSharedFoldStore(config: ResolvedContextFoldingConfig): ContextFoldStore | null {
  if (!config.enabled || !config.storeDir) return null;
  let store = sharedStores.get(config.storeDir);
  if (!store) {
    store = new ContextFoldStore({
      storeDir: config.storeDir,
      maxEntriesPerSession: config.maxEntriesPerSession,
      maxBytesPerSession: config.maxBytesPerSession,
      maxSessions: config.maxSessions,
      sessionTtlMs: config.sessionTtlMs,
    });
    sharedStores.set(config.storeDir, store);
  }
  return store;
}

/** Test-only: clear the process-wide shared fold store map (simulates restart). */
export function __resetSharedFoldStoresForTests(): void {
  sharedStores.clear();
}

export function unfoldWithConfig(params: { store?: ContextFoldStore | null; config: ResolvedContextFoldingConfig; sessionId?: SessionIdArg; sessionKey?: SessionIdArg; id: string; maxChars?: number }): UnfoldResult {
  const { store, config, sessionId, sessionKey, id, maxChars } = params;
  const rawId = typeof id === 'string' ? id.trim() : '';
  if (!store) {
    return FOLD_ID_RE.test(rawId)
      ? unfoldErr('fold_not_found', rawId, `[unfold error: fold_not_found] No folded output exists with id "${rawId}".`)
      : unfoldErr('invalid_fold_id', rawId, `[unfold error: invalid_fold_id] Invalid fold id ${JSON.stringify(rawId)}. Expected an id from a [folded <id>: ...] note, such as "f1".`);
  }
  try {
    return store.unfold({ sessionId, sessionKey, id, maxChars: maxChars ?? config.unfoldCap });
  } catch {
    return unfoldErr('fold_not_found', rawId, `[unfold error: fold_not_found] Folded output "${rawId}" is unavailable.`);
  }
}

/**
 * Context-engine helper for `assemble()`: executes a pending compaction fold,
 * applies active folds, or folds when messages directly exceed `tokenBudget`.
 * Always fails open: any store/filesystem error returns `messages` unchanged.
 */
export function assembleMessagesWithFolding<T extends FoldableMessage>(params: {
  store?: ContextFoldStore | null;
  config: ResolvedContextFoldingConfig;
  sessionId?: string | null;
  sessionKey?: string | null;
  messages: T[];
  tokenBudget?: number;
}): T[] {
  const { store, config, sessionId, sessionKey, messages, tokenBudget } = params;
  if (!config.enabled || !store || messages.length === 0) {
    return messages;
  }
  try {
    const pending = store.consumePendingFold(sessionId, sessionKey);
    let out: T[];
    if (pending) {
      out = store.foldMessages(sessionId, sessionKey, messages, pending, config, { fromCompact: true }).messages;
    } else {
      const applied = store.applyFolds(sessionId, sessionKey, messages);
      if (
        typeof tokenBudget === 'number' &&
        Number.isFinite(tokenBudget) &&
        tokenBudget > 0 &&
        estimateMessageTokens(applied) > tokenBudget
      ) {
        out = store.foldMessages(
          sessionId,
          sessionKey,
          messages,
          { currentTokenCount: estimateMessageTokens(applied), tokenBudget },
          config,
          { fromCompact: false },
        ).messages;
      } else {
        out = applied;
      }
    }
    store.observeMessages(sessionId, sessionKey, out, config);
    return out;
  } catch { // silent-read-ok: assemble() must fail open (#2880) if the fold store cannot read or write
    return messages;
  }
}

export type CompactFoldDelegateReason =
  | 'disabled'
  | 'no_session_id'
  | 'no_budget'
  | 'custom_instructions'
  | 'manual_threshold'
  | 'fold_fell_short'
  | 'fold_pending_unapplied'
  | 'nothing_to_fold'
  | 'fold_insufficient';

/**
 * Context-engine helper for `compact()`: returns a fold compaction result when
 * folding handles this compaction, or a fallback reason when the engine should
 * delegate to OpenClaw's runtime compactor.
 */
export function planCompactWithFolding(params: {
  store?: ContextFoldStore | null;
  config: ResolvedContextFoldingConfig;
  sessionId?: string | null;
  sessionKey?: string | null;
  currentTokenCount?: number;
  tokenBudget?: number;
  customInstructions?: string;
  reason?: string;
  force?: boolean;
  compactionTarget?: string;
}):
  | { action: 'fold'; tokensBefore: number; tokenBudget: number }
  | { action: 'delegate'; reason: CompactFoldDelegateReason } {
  const {
    store,
    config,
    sessionId,
    sessionKey,
    currentTokenCount,
    tokenBudget,
    customInstructions,
    reason,
    compactionTarget,
  } = params;
  if (!config.enabled || !store) return { action: 'delegate', reason: 'disabled' };

  const hasId =
    (typeof sessionId === 'string' && sessionId.trim().length > 0) ||
    (typeof sessionKey === 'string' && sessionKey.trim().length > 0);
  if (!hasId) return { action: 'delegate', reason: 'no_session_id' };

  try {
    const hasCustomInstructions = typeof customInstructions === 'string' && customInstructions.trim().length > 0;
    if (hasCustomInstructions) {
      store.clearFellShort(sessionId, sessionKey);
      return { action: 'delegate', reason: 'custom_instructions' };
    }

    if (reason === 'manual' && compactionTarget === 'threshold') {
      store.clearFellShort(sessionId, sessionKey);
      return { action: 'delegate', reason: 'manual_threshold' };
    }

    const knownBudget =
      typeof currentTokenCount === 'number' &&
      Number.isFinite(currentTokenCount) &&
      typeof tokenBudget === 'number' &&
      Number.isFinite(tokenBudget) &&
      tokenBudget > 0;
    if (!knownBudget) {
      store.clearFellShort(sessionId, sessionKey);
      return { action: 'delegate', reason: 'no_budget' };
    }

    if (store.didLastFoldFallShort(sessionId, sessionKey)) {
      store.clearFellShort(sessionId, sessionKey);
      return { action: 'delegate', reason: 'fold_fell_short' };
    }

    if (store.hasPendingFold(sessionId, sessionKey)) {
      store.clearFellShort(sessionId, sessionKey);
      return { action: 'delegate', reason: 'fold_pending_unapplied' };
    }

    const observed = store.getLastObserved(sessionId, sessionKey);
    if (observed !== null) {
      if (observed.foldableCount === 0) {
        return { action: 'delegate', reason: 'nothing_to_fold' };
      }
      const overhead = Math.max(0, currentTokenCount - observed.assembledTokens);
      const room = Math.max(0, tokenBudget - overhead);
      if (observed.assembledTokens - observed.foldableSavingsTokens > room) {
        return { action: 'delegate', reason: 'fold_insufficient' };
      }
    }

    store.stagePendingFold(sessionId, sessionKey, { currentTokenCount, tokenBudget });
    return { action: 'fold', tokensBefore: currentTokenCount, tokenBudget };
  } catch {
    return { action: 'delegate', reason: 'disabled' };
  }
}

/**
 * Build the OpenClaw `unfold` agent tool bound to a specific session's context.
 */
export function createUnfoldTool(params: {
  store: ContextFoldStore;
  sessionId?: string | null;
  sessionKey?: string | null;
  unfoldCap: number;
}): UnfoldToolDefinition {
  const { store, sessionId, sessionKey, unfoldCap } = params;
  return {
    name: 'unfold',
    label: 'Unfold tool output',
    catalogMode: 'direct-only',
    description:
      'Read in full a tool output that was folded to save context. Folded outputs say [folded <id>: ...]; pass that id.',
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'The id from the [folded <id>: ...] note, for example f1',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(_toolCallId, args) {
      const id = typeof args?.id === 'string' ? args.id : String(args?.id ?? '');
      const res = store.unfold({
        sessionId,
        sessionKey,
        id,
        maxChars: unfoldCap,
      });
      if (!res.ok) {
        return {
          content: [{ type: 'text', text: res.message }],
          details: { ok: false, code: res.code, id: res.id },
        };
      }
      return {
        content: [{ type: 'text', text: res.text }],
        details: {
          ok: true,
          id: res.id,
          toolName: res.toolName,
          chars: res.totalChars,
          bytes: res.totalBytes,
          lines: res.totalLines,
          truncated: res.truncated,
        },
      };
    },
  };
}
