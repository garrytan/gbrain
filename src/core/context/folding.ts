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
import { configPath, isEnvDisabled, type GBrainConfig } from '../config.ts';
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
const MAX_FOLD_ID = 99_999_999;
const MAX_SCAN_BUMP = 100_000;
const TRUSTED_DIGEST_RE = /^\[folded f([1-9]\d{0,5}): output of [^\n]+\. Call unfold with id "f\1" to read it in full\.\]$/;
const PREVIEW_LINE_CHARS = 160;
const MAX_TOOL_NAME_CHARS = 80;
const INDEX_VERSION = 1;
const SESSION_MARKER_FILE = '.gbrain-fold-session';
const SESSION_LOCK_DIR = '.lock';
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_TOTAL_MS = 200;
const DISK_TOUCH_INTERVAL_MS = 60_000;

export interface FoldableMessage {
  role: string; content: string | unknown;
  toolCallId?: string; tool_call_id?: string; toolName?: string; name?: string;
  isError?: boolean; tool_calls?: unknown[]; [key: string]: unknown;
}
export interface ContextFoldingOptions {
  enabled?: boolean; targetRatio?: number; keepRecentSteps?: number; minChars?: number; unfoldCap?: number;
  maxEntriesPerSession?: number; maxBytesPerSession?: number; maxSessions?: number; sessionTtlMs?: number; storeDir?: string;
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
export interface PendingFoldBudget { currentTokenCount: number; tokenBudget: number; }
export interface FoldRunResult<T extends FoldableMessage = FoldableMessage> {
  messages: T[]; foldedNow: number; foldedTotal: number; tokensBefore: number; tokensAfter: number;
  room: number; need: number; fellShort: boolean;
}
export type UnfoldErrorCode = 'invalid_fold_id' | 'fold_not_found' | 'fold_evicted';
type SessionIdArg = string | null | undefined;
function unfoldErr(code: UnfoldErrorCode, id: string, message: string): Extract<UnfoldResult, { ok: false }> {
  return { ok: false, code, id, message };
}
export type UnfoldResult =
  | { ok: true; id: string; toolName: string; text: string; totalChars: number; totalBytes: number; totalLines: number; truncated: boolean }
  | { ok: false; code: UnfoldErrorCode; id: string; message: string };
export interface UnfoldToolResult { content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown>; }
export interface UnfoldToolDefinition {
  name: 'unfold'; label: string; catalogMode: 'direct-only'; description: string;
  parameters: { type: 'object'; properties: { id: { type: 'string'; description: string } }; required: ['id']; additionalProperties: false };
  execute(toolCallId: string, params: { id?: unknown } | undefined): Promise<UnfoldToolResult>;
}
export interface PluginFoldingConfigInput {
  contextFolding?: boolean; contextFoldingTargetRatio?: number; contextFoldingKeepSteps?: number;
  contextFoldingMinChars?: number; contextFoldingUnfoldCap?: number; contextFoldingDir?: string;
}
interface EvictedDigestRecord { callKey: string; bodyHash: string; digest: string; }
interface PersistedSessionIndex { version: number; next: number; entries: FoldedEntryMeta[]; evictedDigests?: EvictedDigestRecord[]; }
interface ObservedFoldables { foldableCount: number; foldableSavingsTokens: number; assembledTokens: number; unfoldUnavailable: boolean; maxRoom?: number; }
interface SessionFoldState {
  dirKey: string; next: number; entries: FoldedEntryMeta[];
  byId: Map<string, FoldedEntryMeta>; byContentKey: Map<string, FoldedEntryMeta>; evictedDigests: Map<string, EvictedDigestRecord>;
  totalBytes: number; fellShort: boolean; loadedFromDisk: boolean; indexStatSig: string | null;
  lastTouchedAt: number; lastDiskTouchAt: number; lastObserved: ObservedFoldables | null;
}
interface KeyAliasEntry { dirKey: string; generation: number; }
interface FrozenToolBinding { kind: 'fixed' | 'key'; dirKey: string | null; sessionKeyDir: string | null; lockedDirKey: string | null; generation: number; }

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
  if (typeof pluginConfig.contextFolding === 'boolean') { out.enabled = pluginConfig.contextFolding; hasAny = true; }
  if (typeof pluginConfig.contextFoldingTargetRatio === 'number') { out.targetRatio = pluginConfig.contextFoldingTargetRatio; hasAny = true; }
  if (typeof pluginConfig.contextFoldingKeepSteps === 'number') { out.keepRecentSteps = pluginConfig.contextFoldingKeepSteps; hasAny = true; }
  if (typeof pluginConfig.contextFoldingMinChars === 'number') { out.minChars = pluginConfig.contextFoldingMinChars; hasAny = true; }
  if (typeof pluginConfig.contextFoldingUnfoldCap === 'number') { out.unfoldCap = pluginConfig.contextFoldingUnfoldCap; hasAny = true; }
  const dir = safeAbsoluteDir(pluginConfig.contextFoldingDir);
  if (dir) { out.storeDir = dir; hasAny = true; }
  return hasAny ? out : undefined;
}

type FileConfigRead =
  | { status: 'absent' }
  | { status: 'ok'; config: GBrainConfig }
  | { status: 'error'; reason: string };

/**
 * Read ~/.gbrain/config.json directly without loading ~/.gbrain/.env into
 * process.env. Distinguishes absent config (ENOENT -> defaults apply) from
 * corrupt/unreadable config (fail-closed so an unreadable opt-out never turns
 * persistence on silently).
 */
function readFilePlaneConfig(): FileConfigRead {
  let cfgFile: string;
  try {
    cfgFile = configPath();
  } catch (err) {
    return { status: 'error', reason: err instanceof Error ? err.message : String(err) };
  }
  try {
    const raw = readFileSync(cfgFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'error', reason: 'config.json root must be a JSON object' };
    }
    return { status: 'ok', config: parsed as GBrainConfig };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { status: 'absent' };
    }
    return { status: 'error', reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Resolve effective context folding configuration across env > explicit options
 * > file-plane ~/.gbrain/config.json > defaults. Works without a database, git
 * repo, or ~/.gbrain/.env mutation, and never throws on invalid GBRAIN_HOME.
 */
export function resolveContextFoldingConfig(
  opts?: boolean | ContextFoldingOptions,
  cfg?: GBrainConfig | null,
): ResolvedContextFoldingConfig {
  const optObj = opts && typeof opts === 'object' ? opts : undefined;
  const envRaw = process.env.GBRAIN_CONTEXT_FOLDING;
  const envExplicit = envRaw != null && envRaw.trim() !== '' ? !isEnvDisabled(envRaw) : undefined;
  const optExplicit = typeof opts === 'boolean' ? opts : typeof optObj?.enabled === 'boolean' ? optObj.enabled : undefined;

  const baseFrom = (fileFoldObj?: { target_ratio?: number; keep_steps?: number; min_chars?: number; unfold_cap?: number }) => ({
    targetRatio: clampNumber(optObj?.targetRatio ?? fileFoldObj?.target_ratio, 0.1, 0.95, DEFAULT_FOLD_TARGET_RATIO),
    keepRecentSteps: clampInt(optObj?.keepRecentSteps ?? fileFoldObj?.keep_steps, 0, 50, DEFAULT_FOLD_KEEP_STEPS),
    minChars: clampInt(optObj?.minChars ?? fileFoldObj?.min_chars, 100, 100_000, DEFAULT_FOLD_MIN_CHARS),
    unfoldCap: clampInt(optObj?.unfoldCap ?? fileFoldObj?.unfold_cap, 500, 500_000, DEFAULT_FOLD_UNFOLD_CAP),
    maxEntriesPerSession: clampInt(optObj?.maxEntriesPerSession, 1, 2000, DEFAULT_FOLD_MAX_ENTRIES_PER_SESSION),
    maxBytesPerSession: clampInt(optObj?.maxBytesPerSession, 1024, 100 * 1024 * 1024, DEFAULT_FOLD_MAX_BYTES_PER_SESSION),
    maxSessions: clampInt(optObj?.maxSessions, 1, 512, DEFAULT_FOLD_MAX_SESSIONS),
    sessionTtlMs: clampInt(optObj?.sessionTtlMs, 1000, 365 * 24 * 60 * 60 * 1000, DEFAULT_FOLD_SESSION_TTL_MS),
  });

  if (envExplicit === false || (envExplicit === undefined && optExplicit === false)) {
    return { enabled: false, ...baseFrom(undefined), storeDir: '' };
  }

  let fileCfg: GBrainConfig | null = null;
  if (cfg !== undefined) {
    fileCfg = cfg;
  } else {
    const read = readFilePlaneConfig();
    if (read.status === 'ok') {
      fileCfg = read.config;
    } else if (read.status === 'error' && envExplicit !== true && optExplicit !== true) {
      return { enabled: false, ...baseFrom(undefined), storeDir: '', disabledReason: read.reason };
    }
  }

  const fileFold = fileCfg?.context_folding;
  const fileFoldObj = fileFold && typeof fileFold === 'object' ? fileFold : undefined;
  const base = baseFrom(fileFoldObj);

  let enabled = true;
  if (envExplicit !== undefined) {
    enabled = envExplicit;
  } else if (optExplicit !== undefined) {
    enabled = optExplicit;
  } else if (typeof fileFold === 'boolean') {
    enabled = fileFold;
  } else if (typeof fileFoldObj?.enabled === 'boolean') {
    enabled = fileFoldObj.enabled;
  }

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

function shortHash(value: string, len = 12): string {
  return createHash('sha256').update(value).digest('hex').slice(0, len);
}

function contentKey(callKey: string, bodyHash: string): string {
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

function sanitizeToolName(raw: unknown): string {
  if (typeof raw !== 'string') return 'tool';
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
    if (p.type !== 'text' || typeof p.text !== 'string') return null;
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

function replaceMessageWithDigest<T extends FoldableMessage>(m: T, digest: string): T {
  if (m.role === 'tool' && typeof m.content === 'string') return { ...m, content: digest };
  return { ...m, content: [{ type: 'text', text: digest }] };
}

function estimateSingleMessageTokens(m: { content?: unknown }): number {
  const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
  return typeof text === 'string' ? Math.ceil(text.length / 4) : 0;
}

function isRegularFileSafe(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function isOwnedSessionDir(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return st.isDirectory() && !st.isSymbolicLink() && isRegularFileSafe(join(dir, SESSION_MARKER_FILE));
  } catch {
    return false;
  }
}

function ensureStoreRootSafe(dir: string): void {
  let existed = false;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('fold store root must be a non-symlink directory');
    }
    existed = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  if (!existed) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* best-effort */ }
  }
}

/**
 * Claim a session subdirectory strictly: accept only a newly created directory
 * or an existing non-symlink directory that already carries our ownership
 * marker. Never chmod, mark, or adopt an unmarked existing directory or symlink.
 */
function claimOwnedSessionDir(sessionDir: string): void {
  try {
    const st = lstatSync(sessionDir);
    if (st.isSymbolicLink() || !st.isDirectory() || !isRegularFileSafe(join(sessionDir, SESSION_MARKER_FILE))) {
      throw new Error('refusing to adopt unmarked or symlink session directory');
    }
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  try {
    mkdirSync(sessionDir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST' && isOwnedSessionDir(sessionDir)) return;
    throw err;
  }
  try { chmodSync(sessionDir, 0o700); } catch { /* best-effort */ }
  atomicWriteOwnerFile(join(sessionDir, SESSION_MARKER_FILE), 'v1\n');
}

function syncSleepMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) { /* bounded fallback */ }
  }
}

function withSessionLock<T>(sessionDir: string, fn: () => T): T | null {
  const lockDir = join(sessionDir, SESSION_LOCK_DIR);
  const deadline = Date.now() + LOCK_WAIT_TOTAL_MS;
  let acquired = false;
  while (!acquired) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      acquired = true;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return null;
      try {
        const st = lstatSync(lockDir);
        if (!st.isSymbolicLink() && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return null;
      syncSleepMs(10);
    }
  }
  try {
    return fn();
  } finally {
    try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

/**
 * Scan ONLY toolResult messages whose entire text matches our exact store-format
 * digest (never untrusted user/web prose or failed unfold calls) and cap values
 * strictly so untrusted text can never overflow FOLD_ID_RE.
 */
function scanTrustedFoldDigestMax(messages: ReadonlyArray<FoldableMessage>): number {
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

function atomicWriteOwnerFile(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch { /* best-effort */ }
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* noop */ }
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
  private readonly pendingFolds = new Map<string, PendingFoldBudget>();
  private readonly sessionKeyAliases = new Map<string, KeyAliasEntry>();
  private readonly highWaterNext = new Map<string, number>();
  private rootEnsured = false;

  constructor(opts: ContextFoldStoreOptions) {
    this.storeDir = opts.storeDir;
    this.maxEntriesPerSession = clampInt(opts.maxEntriesPerSession, 1, 2000, DEFAULT_FOLD_MAX_ENTRIES_PER_SESSION);
    this.maxBytesPerSession = clampInt(opts.maxBytesPerSession, 1024, 100 * 1024 * 1024, DEFAULT_FOLD_MAX_BYTES_PER_SESSION);
    this.maxSessions = clampInt(opts.maxSessions, 1, 512, DEFAULT_FOLD_MAX_SESSIONS);
    this.sessionTtlMs = clampInt(opts.sessionTtlMs, 1000, 365 * 24 * 60 * 60 * 1000, DEFAULT_FOLD_SESSION_TTL_MS);
  }

  private resolveDirKey(
    sessionId?: SessionIdArg,
    sessionKey?: SessionIdArg,
    opts: { allowAlias?: boolean; recordAlias?: boolean } = {},
  ): string | null {
    const rawId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    const rawKey = typeof sessionKey === 'string' && sessionKey.trim() ? sessionKey.trim() : null;

    if (rawId) {
      const idDir = canonicalSessionDirKey(rawId, 'id');
      if (opts.recordAlias && rawKey) {
        this.recordAlias(canonicalSessionDirKey(rawKey, 'key'), idDir);
      }
      return idDir;
    }
    if (rawKey) {
      const keyDir = canonicalSessionDirKey(rawKey, 'key');
      if (opts.allowAlias) {
        const aliased = this.sessionKeyAliases.get(keyDir);
        if (aliased) return aliased.dirKey;
      }
      return keyDir;
    }
    return null;
  }

  /** Capture an immutable session binding when creating an unfold tool. */
  snapshotToolBinding(sessionId?: SessionIdArg, sessionKey?: SessionIdArg): FrozenToolBinding {
    const rawId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    if (rawId) {
      return { kind: 'fixed', dirKey: canonicalSessionDirKey(rawId, 'id'), sessionKeyDir: null, lockedDirKey: null, generation: 0 };
    }
    const rawKey = typeof sessionKey === 'string' && sessionKey.trim() ? sessionKey.trim() : null;
    if (!rawKey) {
      return { kind: 'fixed', dirKey: null, sessionKeyDir: null, lockedDirKey: null, generation: 0 };
    }
    const keyDir = canonicalSessionDirKey(rawKey, 'key');
    const existing = this.sessionKeyAliases.get(keyDir);
    return {
      kind: 'key',
      dirKey: keyDir,
      sessionKeyDir: keyDir,
      lockedDirKey: existing?.dirKey ?? null,
      generation: existing?.generation ?? 0,
    };
  }

  resolveFrozenToolDirKey(binding: FrozenToolBinding): string | null {
    if (binding.kind === 'fixed') return binding.dirKey;
    if (binding.lockedDirKey) return binding.lockedDirKey;
    if (!binding.sessionKeyDir) return null;
    const current = this.sessionKeyAliases.get(binding.sessionKeyDir);
    if (!current) return binding.dirKey;
    if (current.generation === binding.generation + 1) {
      binding.lockedDirKey = current.dirKey;
      return current.dirKey;
    }
    return null;
  }

  private recordAlias(sessionKeyDir: string, sessionIdDir: string): void {
    const prev = this.sessionKeyAliases.get(sessionKeyDir);
    const generation = prev ? (prev.dirKey === sessionIdDir ? prev.generation : prev.generation + 1) : 1;
    this.sessionKeyAliases.delete(sessionKeyDir);
    this.sessionKeyAliases.set(sessionKeyDir, { dirKey: sessionIdDir, generation });
    while (this.sessionKeyAliases.size > this.maxSessions * 2) {
      const oldest = this.sessionKeyAliases.keys().next().value;
      if (oldest === undefined) break;
      this.sessionKeyAliases.delete(oldest);
    }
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

  private readIndexStatSig(dirKey: string): string | null {
    const dir = this.sessionPath(dirKey);
    if (!isOwnedSessionDir(dir)) return null;
    const indexPath = join(dir, 'index.json');
    try {
      const st = lstatSync(indexPath, { bigint: true });
      if (!st.isFile() || st.isSymbolicLink()) return null;
      return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch {
      return null;
    }
  }

  private refreshIndexIfChangedOnDisk(state: SessionFoldState): void {
    const sig = this.readIndexStatSig(state.dirKey);
    if (sig === null || sig === state.indexStatSig) return;
    this.reloadIndexFromDisk(state);
  }

  private touchSessionOnDisk(state: SessionFoldState): void {
    const now = Date.now();
    if (state.lastDiskTouchAt > 0 && now - state.lastDiskTouchAt < DISK_TOUCH_INTERVAL_MS) return;
    const dir = this.sessionPath(state.dirKey);
    if (!isOwnedSessionDir(dir)) return;
    state.lastDiskTouchAt = now;
    const sec = now / 1000;
    for (const p of [join(dir, 'index.json'), join(dir, SESSION_MARKER_FILE), dir]) {
      try { utimesSync(p, sec, sec); } catch { /* best-effort */ }
    }
    state.indexStatSig = this.readIndexStatSig(state.dirKey);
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
      byContentKey: new Map(),
      evictedDigests: new Map(),
      totalBytes: 0,
      fellShort: false,
      loadedFromDisk: false,
      indexStatSig: null,
      lastTouchedAt: Date.now(),
      lastDiskTouchAt: 0,
      lastObserved: null,
    };
    this.reloadIndexFromDisk(state);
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

  private reloadIndexFromDisk(state: SessionFoldState): void {
    state.loadedFromDisk = true;
    const dir = this.sessionPath(state.dirKey);
    const hw = this.highWaterNext.get(state.dirKey) ?? 1;
    if (!isOwnedSessionDir(dir)) {
      if (hw > state.next) state.next = hw;
      return;
    }
    const indexPath = join(dir, 'index.json');
    if (!isRegularFileSafe(indexPath)) {
      if (hw > state.next) state.next = hw;
      return;
    }
    const sigBeforeRead = this.readIndexStatSig(state.dirKey);
    try {
      const raw = JSON.parse(readFileSync(indexPath, 'utf8')) as Partial<PersistedSessionIndex>;
      if (raw?.version !== INDEX_VERSION || !Array.isArray(raw.entries)) return;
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
        const cap = this.maxEntriesPerSession * 4;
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
      state.next = Math.max(next, hw);
      state.entries = entries;
      state.byId = byId;
      state.byContentKey = byContentKey;
      state.evictedDigests = evictedDigests;
      state.totalBytes = totalBytes;
      state.indexStatSig = sigBeforeRead;
      this.recordHighWater(state.dirKey, state.next);
    } catch { // silent-read-ok: corrupt or unreadable fold index degrades fail-open so assemble() never crashes
      /* corrupt index degrades cleanly */
    }
  }

  private persistIndex(state: SessionFoldState): void {
    const dir = this.sessionPath(state.dirKey);
    claimOwnedSessionDir(dir);
    const evictedDigests: EvictedDigestRecord[] = [];
    for (const rec of state.evictedDigests.values()) evictedDigests.push(rec);
    const payload: PersistedSessionIndex = {
      version: INDEX_VERSION,
      next: state.next,
      entries: state.entries,
      ...(evictedDigests.length > 0 ? { evictedDigests } : {}),
    };
    atomicWriteOwnerFile(join(dir, 'index.json'), JSON.stringify(payload));
    this.recordHighWater(state.dirKey, state.next);
    state.lastDiskTouchAt = Date.now();
    state.indexStatSig = this.readIndexStatSig(state.dirKey);
  }

  private ensureStoreRootAndPrune(activeDirKey: string): void {
    if (!this.rootEnsured) {
      try { ensureGbrainHome(); } catch { /* custom storeDir outside GBRAIN_HOME still works */ }
      ensureStoreRootSafe(this.storeDir);
      this.rootEnsured = true;
    } else {
      ensureStoreRootSafe(this.storeDir);
    }
    this.pruneDiskSessions(activeDirKey);
  }

  private pruneDiskSessions(activeDirKey: string): void {
    try {
      const names = readdirSync(this.storeDir);
      const now = Date.now();
      const kept: Array<{ name: string; effectiveMtimeMs: number }> = [];
      for (const name of names) {
        if (name === activeDirKey) continue;
        const full = join(this.storeDir, name);
        if (!isOwnedSessionDir(full)) continue;

        let diskMtimeMs = 0;
        for (const probe of [full, join(full, 'index.json'), join(full, SESSION_MARKER_FILE)]) {
          try {
            const pStat = statSync(probe);
            if (pStat.mtimeMs > diskMtimeMs) diskMtimeMs = pStat.mtimeMs;
          } catch { /* best-effort */ }
        }

        const inMem = this.sessions.get(name);
        const inMemFresh = Boolean(inMem && now - inMem.lastTouchedAt <= this.sessionTtlMs);
        if (!inMemFresh && now - diskMtimeMs > this.sessionTtlMs) {
          rmSync(full, { recursive: true, force: true });
          this.sessions.delete(name);
          continue;
        }
        // Rank all marked sessions fairly by max(disk mtime, in-memory activity) so another
        // process's fresh session outranks a stale in-memory session here.
        const effectiveMtimeMs = Math.max(diskMtimeMs, inMem?.lastTouchedAt ?? 0);
        kept.push({ name, effectiveMtimeMs });
      }
      const maxOther = Math.max(0, this.maxSessions - 1);
      if (kept.length > maxOther) {
        kept.sort((a, b) => a.effectiveMtimeMs - b.effectiveMtimeMs);
        const toDrop = kept.slice(0, kept.length - maxOther);
        for (const item of toDrop) {
          rmSync(join(this.storeDir, item.name), { recursive: true, force: true });
          this.sessions.delete(item.name);
        }
      }
    } catch { // silent-read-ok: best-effort disk session pruning must never break or delay context assembly
      /* best-effort pruning */
    }
  }

  private planCapacityEvictions(state: SessionFoldState, incomingBytes: number, evictedIds: string[]): void {
    const evictedCap = this.maxEntriesPerSession * 4;
    while (
      state.entries.length > 0 &&
      (state.entries.length >= this.maxEntriesPerSession ||
        state.totalBytes + incomingBytes > this.maxBytesPerSession)
    ) {
      const oldest = state.entries.shift()!;
      state.byId.delete(oldest.id);
      state.byContentKey.delete(contentKey(oldest.callKey, oldest.bodyHash));
      state.totalBytes = Math.max(0, state.totalBytes - oldest.bytes);
      state.evictedDigests.set(contentKey(oldest.callKey, oldest.bodyHash), {
        callKey: oldest.callKey,
        bodyHash: oldest.bodyHash,
        digest: oldest.digest,
      });
      while (state.evictedDigests.size > evictedCap) {
        const firstKey = state.evictedDigests.keys().next().value;
        if (firstKey === undefined) break;
        state.evictedDigests.delete(firstKey);
      }
      evictedIds.push(oldest.id);
    }
  }

  stagePendingFold(sessionId: SessionIdArg, sessionKey: SessionIdArg, budget: PendingFoldBudget): void {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) return;
    this.pendingFolds.delete(dirKey);
    this.pendingFolds.set(dirKey, budget);
    const pendingCap = Math.max(this.maxSessions * 8, 256);
    while (this.pendingFolds.size > pendingCap) {
      const oldest = this.pendingFolds.keys().next().value;
      if (oldest === undefined) break;
      this.pendingFolds.delete(oldest);
    }
  }

  hasPendingFold(sessionId: SessionIdArg, sessionKey: SessionIdArg): boolean {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    return Boolean(dirKey && this.pendingFolds.has(dirKey));
  }

  consumePendingFold(sessionId: SessionIdArg, sessionKey: SessionIdArg): PendingFoldBudget | null {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) return null;
    const pending = this.pendingFolds.get(dirKey) ?? null;
    if (pending !== null) this.pendingFolds.delete(dirKey);
    return pending;
  }

  didLastFoldFallShort(sessionId: SessionIdArg, sessionKey: SessionIdArg): boolean {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    return Boolean(dirKey && this.sessions.get(dirKey)?.fellShort === true);
  }

  clearFellShort(sessionId: SessionIdArg, sessionKey: SessionIdArg): void {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) return;
    this.pendingFolds.delete(dirKey);
    const state = this.sessions.get(dirKey);
    if (state) state.fellShort = false;
  }

  getLastObserved(sessionId: SessionIdArg, sessionKey: SessionIdArg): ObservedFoldables | null {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    return dirKey ? (this.sessions.get(dirKey)?.lastObserved ?? null) : null;
  }

  markUnfoldUnavailable(sessionId: SessionIdArg, sessionKey: SessionIdArg, messages: ReadonlyArray<FoldableMessage>): void {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) return;
    const state = this.getOrLoadSession(dirKey);
    state.lastObserved = {
      foldableCount: 0,
      foldableSavingsTokens: 0,
      assembledTokens: estimateMessageTokens(messages as FoldableMessage[]),
      unfoldUnavailable: true,
    };
  }

  private eligibleCandidate(
    m: FoldableMessage,
    index: number,
    state: SessionFoldState,
    config: ResolvedContextFoldingConfig,
    keepIds: Set<string>,
    protectedFromIndex: number,
  ): { body: string; callKey: string; bodyHash: string; cKey: string; bytes: number } | null {
    if (!isToolResultMessage(m)) return null;
    const body = extractTextOnlyBody(m);
    if (body === null || body.length < config.minChars) return null;
    const callKey = toolResultCallKey(m, body);
    const bodyHash = shortHash(body, 24);
    const cKey = contentKey(callKey, bodyHash);
    if (state.byContentKey.has(cKey) || state.evictedDigests.has(cKey)) return null;
    if (keepIds.has(callKey) || index >= protectedFromIndex) return null;
    const bytes = Buffer.byteLength(body, 'utf8');
    if (bytes > this.maxBytesPerSession) return null;
    return { body, callKey, bodyHash, cKey, bytes };
  }

  observeMessages<T extends FoldableMessage>(
    sessionId: SessionIdArg,
    sessionKey: SessionIdArg,
    appliedMessages: ReadonlyArray<T>,
    config: ResolvedContextFoldingConfig,
    maxRoom?: number,
  ): void {
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) return;
    const state = this.getOrLoadSession(dirKey);
    const { keepIds, protectedFromIndex } = extractRecentToolCallIds(appliedMessages, config.keepRecentSteps);
    let foldableCount = 0;
    let foldableSavingsTokens = 0;
    for (let i = 0; i < appliedMessages.length; i++) {
      const m = appliedMessages[i]!;
      const cand = this.eligibleCandidate(m, i, state, config, keepIds, protectedFromIndex);
      if (!cand) continue;
      const digest = formatFoldDigest(`f${Math.min(MAX_FOLD_ID, state.next + foldableCount)}`, m.toolName ?? m.name, Boolean(m.isError), cand.body);
      const delta = estimateSingleMessageTokens(m) - estimateSingleMessageTokens(replaceMessageWithDigest(m, digest));
      if (delta <= 0) continue;
      foldableCount += 1;
      foldableSavingsTokens += delta;
    }
    state.lastObserved = {
      foldableCount,
      foldableSavingsTokens,
      assembledTokens: estimateMessageTokens(appliedMessages as T[]),
      unfoldUnavailable: false,
      ...(typeof maxRoom === 'number' && Number.isFinite(maxRoom) && maxRoom > 0 ? { maxRoom } : {}),
    };
  }

  /**
   * Apply already-folded digests for this session to `messages`, matching BOTH
   * toolCallId AND text body content hash so reused/redacted/media tool results
   * are never clobbered.
   */
  applyFolds<T extends FoldableMessage>(sessionId: SessionIdArg, sessionKey: SessionIdArg, messages: T[]): T[] {
    if (messages.length === 0) return messages;
    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) return messages;
    const state = this.getOrLoadSession(dirKey);
    this.refreshIndexIfChangedOnDisk(state);
    if (state.byContentKey.size === 0 && state.evictedDigests.size === 0) return messages;

    let changed = false;
    const out = messages.map((m) => {
      if (!isToolResultMessage(m)) return m;
      const body = extractTextOnlyBody(m);
      if (body === null) return m;
      const cKey = contentKey(toolResultCallKey(m, body), shortHash(body, 24));
      const digest = state.byContentKey.get(cKey)?.digest ?? state.evictedDigests.get(cKey)?.digest;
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
   * Serializes writes per session via an atomic lock dir and commits atomically
   * so index write failures never publish orphan fold notes.
   */
  foldMessages<T extends FoldableMessage>(
    sessionId: SessionIdArg,
    sessionKey: SessionIdArg,
    messages: T[],
    budget: PendingFoldBudget,
    config: ResolvedContextFoldingConfig,
    opts: { fromCompact?: boolean; maxRoom?: number } = {},
  ): FoldRunResult<T> {
    const computeRoom = (tokens: number): number => {
      const overhead = Math.max(0, budget.currentTokenCount - tokens);
      const compactRoom = Math.max(0, budget.tokenBudget - overhead);
      return typeof opts.maxRoom === 'number' && Number.isFinite(opts.maxRoom) && opts.maxRoom > 0
        ? Math.min(compactRoom, opts.maxRoom)
        : compactRoom;
    };
    const failResult = (baseMsgs: T[], total = 0): FoldRunResult<T> => {
      const tokens = estimateMessageTokens(baseMsgs);
      const room = computeRoom(tokens);
      return {
        messages: baseMsgs,
        foldedNow: 0,
        foldedTotal: total,
        tokensBefore: tokens,
        tokensAfter: tokens,
        room,
        need: Math.max(1, tokens - Math.floor(config.targetRatio * room)),
        fellShort: true,
      };
    };

    const dirKey = this.resolveDirKey(sessionId, sessionKey, { recordAlias: true });
    if (!dirKey) return failResult(messages, 0);

    const state = this.getOrLoadSession(dirKey);
    const appliedBefore = this.applyFolds(sessionId, sessionKey, messages);
    const sessionDir = this.sessionPath(dirKey);

    // Quick pre-check before touching the filesystem: skip disk work if nothing can be folded.
    const { keepIds, protectedFromIndex } = extractRecentToolCallIds(messages, config.keepRecentSteps);
    const hasCandidate = messages.some((m, i) => this.eligibleCandidate(m, i, state, config, keepIds, protectedFromIndex) !== null);
    if (!hasCandidate) {
      const r = failResult(appliedBefore, state.entries.length);
      if (opts.fromCompact) state.fellShort = r.fellShort;
      return r;
    }

    try {
      this.ensureStoreRootAndPrune(dirKey);
      claimOwnedSessionDir(sessionDir);
    } catch {
      const r = failResult(appliedBefore, state.entries.length);
      if (opts.fromCompact) state.fellShort = r.fellShort;
      return r;
    }

    const locked = withSessionLock(sessionDir, (): FoldRunResult<T> => {
      // Reload latest disk index under lock to coordinate across concurrent processes.
      this.reloadIndexFromDisk(state);
      if (state.entries.length === 0) {
        const seenMax = scanTrustedFoldDigestMax(messages);
        if (seenMax >= state.next) {
          state.next = Math.min(MAX_FOLD_ID, seenMax + 1);
          this.recordHighWater(dirKey, state.next);
        }
      }

      const appliedUnderLock = this.applyFolds(sessionId, sessionKey, messages);
      const tokensBefore = estimateMessageTokens(appliedUnderLock);
      const room = computeRoom(tokensBefore);
      const targetTokens = Math.floor(config.targetRatio * room);
      const need = Math.max(1, tokensBefore - targetTokens);

      const prevNext = state.next;
      const prevTotalBytes = state.totalBytes;
      const prevEntries = [...state.entries];
      const prevEvicted = new Map(state.evictedDigests);
      const writtenFiles: string[] = [];
      const evictedIds: string[] = [];

      let savedTokens = 0;
      let foldedNow = 0;
      let persistedAny = false;

      for (let i = 0; i < messages.length; i++) {
        if (savedTokens >= need || state.next > MAX_FOLD_ID) break;
        const m = messages[i]!;
        const cand = this.eligibleCandidate(m, i, state, config, keepIds, protectedFromIndex);
        if (!cand) continue;
        const { body, callKey, bodyHash, cKey, bytes } = cand;
        const id = `f${state.next}`;
        const toolName = sanitizeToolName(m.toolName ?? m.name);
        const isError = Boolean(m.isError);
        const digest = formatFoldDigest(id, toolName, isError, body);
        const replacement = replaceMessageWithDigest(m, digest);
        const delta = estimateSingleMessageTokens(m) - estimateSingleMessageTokens(replacement);
        if (delta <= 0) continue;

        const payloadPath = join(sessionDir, `${id}.txt`);
        try {
          atomicWriteOwnerFile(payloadPath, body);
          writtenFiles.push(payloadPath);
        } catch {
          continue;
        }

        this.planCapacityEvictions(state, bytes, evictedIds);
        const meta: FoldedEntryMeta = {
          id,
          callKey,
          bodyHash,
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
        state.byContentKey.set(cKey, meta);
        state.totalBytes += bytes;
        savedTokens += delta;
        foldedNow += 1;
        persistedAny = true;
      }

      if (persistedAny) {
        try {
          this.persistIndex(state);
        } catch {
          // Atomic rollback: remove new payloads and restore prior in-memory index untouched.
          for (const p of writtenFiles) {
            try { unlinkSync(p); } catch { /* best-effort */ }
          }
          state.next = prevNext;
          state.totalBytes = prevTotalBytes;
          state.entries = prevEntries;
          state.byId = new Map(prevEntries.map((e) => [e.id, e]));
          state.byContentKey = new Map(prevEntries.map((e) => [contentKey(e.callKey, e.bodyHash), e]));
          state.evictedDigests = prevEvicted;
          const r = failResult(appliedUnderLock, state.entries.length);
          if (opts.fromCompact) state.fellShort = r.fellShort;
          return r;
        }
        // Only delete evicted payload files after index.json has atomically committed.
        for (const oldId of evictedIds) {
          try { unlinkSync(join(sessionDir, `${oldId}.txt`)); } catch { /* already removed */ }
        }
      }

      const out = this.applyFolds(sessionId, sessionKey, messages);
      const tokensAfter = estimateMessageTokens(out);
      const fellShort = foldedNow === 0 || tokensAfter > room;
      if (opts.fromCompact) state.fellShort = fellShort;
      return { messages: out, foldedNow, foldedTotal: state.entries.length, tokensBefore, tokensAfter, room, need, fellShort };
    });

    if (locked) return locked;
    const r = failResult(appliedBefore, state.entries.length);
    if (opts.fromCompact) state.fellShort = r.fellShort;
    return r;
  }

  /**
   * Expand a previously folded tool output verbatim (up to `maxChars`) for the
   * calling session. Never crosses session boundaries; returns typed error codes
   * for invalid, evicted, or unknown IDs without throwing.
   */
  unfold(params: { sessionId?: SessionIdArg; sessionKey?: SessionIdArg; dirKeyOverride?: string | null; id: string; maxChars?: number }): UnfoldResult {
    const rawId = typeof params.id === 'string' ? params.id.trim() : '';
    const match = FOLD_ID_RE.exec(rawId);
    if (!match) {
      return unfoldErr('invalid_fold_id', rawId, `[unfold error: invalid_fold_id] Invalid fold id ${JSON.stringify(rawId)}. Expected an id from a [folded <id>: ...] note, such as "f1".`);
    }

    const num = Number(match[1]);
    const dirKey = params.dirKeyOverride !== undefined
      ? params.dirKeyOverride
      : this.resolveDirKey(params.sessionId, params.sessionKey, { allowAlias: true });
    if (!dirKey) {
      return unfoldErr('fold_not_found', rawId, `[unfold error: fold_not_found] No folded output exists with id "${rawId}".`);
    }
    const state = this.getOrLoadSession(dirKey);
    let entry = state.byId.get(rawId);
    if (!entry) {
      // Refresh from disk once in case another process folded into this session.
      this.reloadIndexFromDisk(state);
      entry = state.byId.get(rawId);
    }

    if (!entry) {
      if (num < state.next) {
        return unfoldErr('fold_evicted', rawId, `[unfold error: fold_evicted] Folded output "${rawId}" was evicted to stay within session storage limits and is no longer available.`);
      }
      return unfoldErr('fold_not_found', rawId, `[unfold error: fold_not_found] No folded output exists with id "${rawId}".`);
    }

    const sessionDir = this.sessionPath(dirKey);
    const filePath = join(sessionDir, `${rawId}.txt`);
    if (!isOwnedSessionDir(sessionDir) || !isRegularFileSafe(filePath)) {
      return unfoldErr('fold_evicted', rawId, `[unfold error: fold_evicted] Folded output "${rawId}" is no longer available on disk.`);
    }

    let body: string;
    try {
      body = readFileSync(filePath, 'utf8');
    } catch {
      return unfoldErr('fold_evicted', rawId, `[unfold error: fold_evicted] Folded output "${rawId}" could not be read.`);
    }

    this.touchSessionOnDisk(state);
    const cap = typeof params.maxChars === 'number' && Number.isFinite(params.maxChars) && params.maxChars > 0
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
 * Context-engine helper for `assemble()`: executes a pending compaction fold
 * staged by `compact()`, or replays already-persisted folds byte-identically
 * without creating new prefix-mutating folds on ordinary turns.
 * Skips folding when `availableTools` explicitly excludes `unfold`, and always
 * fails open (#2880) on store/filesystem errors.
 */
export function assembleMessagesWithFolding<T extends FoldableMessage>(params: {
  store?: ContextFoldStore | null;
  config: ResolvedContextFoldingConfig;
  sessionId?: SessionIdArg;
  sessionKey?: SessionIdArg;
  messages: T[];
  tokenBudget?: number;
  availableTools?: Set<string>;
}): T[] {
  const { store, config, sessionId, sessionKey, messages, tokenBudget, availableTools } = params;
  if (!config.enabled || !store || messages.length === 0) return messages;
  try {
    if (availableTools instanceof Set && availableTools.size > 0 && !availableTools.has('unfold')) {
      store.consumePendingFold(sessionId, sessionKey);
      store.markUnfoldUnavailable(sessionId, sessionKey, messages);
      return messages;
    }
    const pending = store.consumePendingFold(sessionId, sessionKey);
    const out = pending
      ? store.foldMessages(sessionId, sessionKey, messages, pending, config, {
          fromCompact: true,
          maxRoom: tokenBudget,
        }).messages
      : store.applyFolds(sessionId, sessionKey, messages);
    store.observeMessages(sessionId, sessionKey, out, config, tokenBudget);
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
  | 'unfold_unavailable'
  | 'no_observation'
  | 'fold_fell_short'
  | 'fold_pending_unapplied'
  | 'nothing_to_fold'
  | 'fold_insufficient';

/**
 * Context-engine helper for `compact()`: returns a fold compaction result only
 * when live `assemble()` observations prove foldable tool outputs exist and can
 * reclaim enough budget; otherwise returns a fallback reason so OpenClaw's
 * runtime compactor runs immediately without wasted retries.
 */
export function planCompactWithFolding(params: {
  store?: ContextFoldStore | null;
  config: ResolvedContextFoldingConfig;
  sessionId?: SessionIdArg;
  sessionKey?: SessionIdArg;
  currentTokenCount?: number;
  tokenBudget?: number;
  customInstructions?: string;
  reason?: string;
  compactionTarget?: string;
}):
  | { action: 'fold'; tokensBefore: number; tokenBudget: number }
  | { action: 'delegate'; reason: CompactFoldDelegateReason } {
  const { store, config, sessionId, sessionKey, currentTokenCount, tokenBudget, customInstructions, reason, compactionTarget } = params;
  if (!config.enabled || !store) return { action: 'delegate', reason: 'disabled' };

  const hasId = (typeof sessionId === 'string' && sessionId.trim().length > 0) || (typeof sessionKey === 'string' && sessionKey.trim().length > 0);
  if (!hasId) return { action: 'delegate', reason: 'no_session_id' };

  try {
    if (typeof customInstructions === 'string' && customInstructions.trim().length > 0) {
      store.clearFellShort(sessionId, sessionKey);
      return { action: 'delegate', reason: 'custom_instructions' };
    }
    if (reason === 'manual' && compactionTarget === 'threshold') {
      store.clearFellShort(sessionId, sessionKey);
      return { action: 'delegate', reason: 'manual_threshold' };
    }
    const knownBudget =
      typeof currentTokenCount === 'number' && Number.isFinite(currentTokenCount) &&
      typeof tokenBudget === 'number' && Number.isFinite(tokenBudget) && tokenBudget > 0;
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
    if (observed === null) {
      return { action: 'delegate', reason: 'no_observation' };
    }
    if (observed.unfoldUnavailable) {
      return { action: 'delegate', reason: 'unfold_unavailable' };
    }
    if (observed.foldableCount === 0) {
      return { action: 'delegate', reason: 'nothing_to_fold' };
    }
    const overhead = Math.max(0, currentTokenCount - observed.assembledTokens);
    const compactRoom = Math.max(0, tokenBudget - overhead);
    const room =
      typeof observed.maxRoom === 'number' && Number.isFinite(observed.maxRoom) && observed.maxRoom > 0
        ? Math.min(compactRoom, observed.maxRoom)
        : compactRoom;
    if (observed.assembledTokens - observed.foldableSavingsTokens > room) {
      return { action: 'delegate', reason: 'fold_insufficient' };
    }

    store.stagePendingFold(sessionId, sessionKey, { currentTokenCount, tokenBudget });
    return { action: 'fold', tokensBefore: currentTokenCount, tokenBudget };
  } catch {
    return { action: 'delegate', reason: 'disabled' };
  }
}

/**
 * Build the OpenClaw `unfold` agent tool bound to a specific session's context.
 * Captures the session identity at tool-creation time so a later /new reset
 * reusing the same sessionKey cannot redirect an existing tool instance.
 */
export function createUnfoldTool(params: {
  store: ContextFoldStore;
  sessionId?: SessionIdArg;
  sessionKey?: SessionIdArg;
  unfoldCap: number;
}): UnfoldToolDefinition {
  const { store, sessionId, sessionKey, unfoldCap } = params;
  const binding = store.snapshotToolBinding(sessionId, sessionKey);
  return {
    name: 'unfold',
    label: 'Unfold tool output',
    catalogMode: 'direct-only',
    description: 'Read in full a tool output that was folded to save context. Folded outputs say [folded <id>: ...]; pass that id.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The id from the [folded <id>: ...] note, for example f1' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(_toolCallId, args) {
      const id = typeof args?.id === 'string' ? args.id : String(args?.id ?? '');
      const dirKeyOverride = store.resolveFrozenToolDirKey(binding);
      const res = store.unfold({ dirKeyOverride, id, maxChars: unfoldCap });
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
