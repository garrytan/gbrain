import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { opaqueId } from './identity.ts';
import type { EpisodeEvent, EpisodeRead, EpisodeSlice } from './types.ts';

export const MAX_RECORD_BYTES = 64 * 1024;
export const MAX_NORMALIZED_BYTES = 4096;
export const MAX_JSON_DEPTH = 8;
export const MAX_ENVELOPE_JSON_DEPTH = 16;
export const MAX_LINKS = 32;
export const MAX_SPAN_KIND_CACHE = 256;
export const MAX_COMMITTED_CALL_CACHE = 128;

const SUPPORTED_EXTENSIONS = new Set(['.json', '.jsonl', '.ndjson', '.sse', '.events', '.txt']);
const IGNORED_TEMP_SUFFIXES = ['.tmp', '.part', '.lock'];
const MIN_VALID_EPOCH_MS = Date.UTC(2000, 0, 1);
const MAX_VALID_EPOCH_MS = Date.UTC(2100, 0, 1);

export interface FileCursorState {
  ino: number;
  size: number;
  mtimeMs: number;
  done: boolean;
  streamable: boolean;
  itemIndex?: number;
  byteOffset?: number;
  frameEventSkip?: number;
  frameChunkBytes?: number;
  frameChunkEof?: boolean;
  discardingOversized?: boolean;
  anchor?: string;
  sseTurnOrdinal?: number;
  sseRunOrdinal?: number;
  sseOpenTurnOrdinal?: number;
  sseActiveSessionId?: string;
  sseActiveRunId?: string;
  sseActiveWorkerId?: string;
  sseLastEventId?: string;
  sseLastStatus?: string;
  sseStreamDone?: boolean;
}

export interface WorkerCursor extends Record<string, unknown> {
  v: 1;
  mode?: 'file' | 'dir' | 'manifest';
  afterFile?: string;
  manifestIndex?: number;
  manifestIno?: number;
  manifestSize?: number;
  manifestMtimeMs?: number;
  file?: FileCursorState;
  activeFile?: {
    name: string;
    state: FileCursorState;
  };
  lastPageCursor?: string;
  unsettled?: boolean;
  snapshotEnded?: boolean;
  spanKinds?: Record<string, 'run' | 'tool_call'>;
  sseCommittedCalls?: string[];
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function nonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export function addGap(gaps: Record<string, number>, key: string, count = 1): void {
  if (count <= 0) return;
  gaps[key] = (gaps[key] ?? 0) + count;
}

export function isDeadlineReached(deadline: number): boolean {
  return Number.isFinite(deadline) && deadline > 0 && Date.now() >= deadline;
}

export function parseTimeBound(raw: string): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function normalizeUtcTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length < 10 || raw.length > 64) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || ms < MIN_VALID_EPOCH_MS || ms > MAX_VALID_EPOCH_MS) return null;
  return new Date(ms).toISOString();
}

export function unixNanoToUtcMs(raw: unknown): { iso: string; ms: number; ns: bigint } | null {
  let ns: bigint;
  if (typeof raw === 'string') {
    if (!/^[0-9]{10,22}$/.test(raw)) return null;
    ns = BigInt(raw);
  } else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    ns = BigInt(Math.trunc(raw));
  } else {
    return null;
  }
  const msBig = ns / 1_000_000n;
  const ms = Number(msBig);
  if (!Number.isFinite(ms) || ms < MIN_VALID_EPOCH_MS || ms > MAX_VALID_EPOCH_MS) return null;
  return { iso: new Date(ms).toISOString(), ms, ns };
}

export function inTimeWindow(occurredAt: string | null, sinceMs: number | null, untilMs: number | null): boolean {
  if (occurredAt === null) return true;
  const ms = Date.parse(occurredAt);
  if (!Number.isFinite(ms)) return true;
  if (sinceMs !== null && ms < sinceMs) return false;
  if (untilMs !== null && ms > untilMs) return false;
  return true;
}

export function jsonDepthExceeds(value: unknown, maxDepth: number, depth = 0): boolean {
  if (depth > maxDepth) return true;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (jsonDepthExceeds(value[i], maxDepth, depth + 1)) return true;
    }
    return false;
  }
  if (isRecord(value)) {
    for (const val of Object.values(value)) {
      if (jsonDepthExceeds(val, maxDepth, depth + 1)) return true;
    }
  }
  return false;
}

export function finalizeEvent(ev: EpisodeEvent, gaps: Record<string, number>): EpisodeEvent | null {
  if (ev.unknown_fields.length > 1) {
    ev.unknown_fields = Array.from(new Set(ev.unknown_fields)).sort();
  }
  if (ev.cited_event_ids.length > MAX_LINKS) {
    ev.cited_event_ids = ev.cited_event_ids.slice(0, MAX_LINKS);
    addGap(gaps, 'truncated_links');
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
  if (serializedBytes > MAX_NORMALIZED_BYTES) {
    addGap(gaps, 'oversized_normalized');
    return null;
  }
  return ev;
}

export function resolvePinnedSession(req: EpisodeRead, rawSessionId: string | null): string | null {
  if (req.input.session_id) return req.input.session_id;
  if (rawSessionId) return opaqueId('session', req.input.producer, rawSessionId);
  if (req.input.session_key) return opaqueId('session', req.input.producer, req.input.session_key);
  return null;
}

export function resolvePinnedRun(req: EpisodeRead, rawRunId: string | null): string | null {
  if (req.input.run_id) return req.input.run_id;
  if (rawRunId) return opaqueId('run', req.input.producer, rawRunId);
  if (req.input.session_key) return opaqueId('run', req.input.producer, req.input.session_key);
  return null;
}

export function resolvePinnedWorker(req: EpisodeRead, rawWorkerId: string | null): string | null {
  if (req.input.worker_id) return req.input.worker_id;
  if (rawWorkerId) return opaqueId('worker', req.input.producer, rawWorkerId);
  if (req.input.session_key) return opaqueId('worker', req.input.producer, req.input.session_key);
  return null;
}

export function cloneCursor(raw: Record<string, unknown> | undefined): WorkerCursor {
  if (!isRecord(raw)) return { v: 1 };
  const copy: WorkerCursor = { v: 1 };
  if (raw.mode === 'file' || raw.mode === 'dir' || raw.mode === 'manifest') copy.mode = raw.mode;
  if (typeof raw.afterFile === 'string') copy.afterFile = raw.afterFile;
  if (typeof raw.manifestIndex === 'number' && Number.isInteger(raw.manifestIndex) && raw.manifestIndex >= 0) {
    copy.manifestIndex = raw.manifestIndex;
  }
  if (typeof raw.manifestIno === 'number') copy.manifestIno = raw.manifestIno;
  if (typeof raw.manifestSize === 'number') copy.manifestSize = raw.manifestSize;
  if (typeof raw.manifestMtimeMs === 'number') copy.manifestMtimeMs = raw.manifestMtimeMs;
  if (isRecord(raw.file)) copy.file = cloneFileCursor(raw.file);
  if (isRecord(raw.activeFile) && typeof raw.activeFile.name === 'string' && isRecord(raw.activeFile.state)) {
    copy.activeFile = { name: raw.activeFile.name, state: cloneFileCursor(raw.activeFile.state) };
  }
  if (typeof raw.lastPageCursor === 'string') copy.lastPageCursor = raw.lastPageCursor;
  if (typeof raw.unsettled === 'boolean') copy.unsettled = raw.unsettled;
  if (typeof raw.snapshotEnded === 'boolean') copy.snapshotEnded = raw.snapshotEnded;
  if (isRecord(raw.spanKinds)) {
    const sk: Record<string, 'run' | 'tool_call'> = {};
    let count = 0;
    for (const [k, v] of Object.entries(raw.spanKinds)) {
      if (count >= MAX_SPAN_KIND_CACHE) break;
      if (v === 'run' || v === 'tool_call') {
        sk[k] = v;
        count++;
      }
    }
    copy.spanKinds = sk;
  }
  if (Array.isArray(raw.sseCommittedCalls)) {
    copy.sseCommittedCalls = raw.sseCommittedCalls
      .filter((x): x is string => typeof x === 'string' && x.startsWith('id-'))
      .slice(-MAX_COMMITTED_CALL_CACHE);
  }
  return copy;
}

function cloneFileCursor(raw: Record<string, unknown>): FileCursorState {
  return {
    ino: typeof raw.ino === 'number' ? raw.ino : 0,
    size: typeof raw.size === 'number' ? raw.size : 0,
    mtimeMs: typeof raw.mtimeMs === 'number' ? raw.mtimeMs : 0,
    done: raw.done === true,
    streamable: raw.streamable === true,
    ...(typeof raw.itemIndex === 'number' ? { itemIndex: raw.itemIndex } : {}),
    ...(typeof raw.byteOffset === 'number' ? { byteOffset: raw.byteOffset } : {}),
    ...(typeof raw.frameEventSkip === 'number' ? { frameEventSkip: raw.frameEventSkip } : {}),
    ...(typeof raw.frameChunkBytes === 'number' && Number.isInteger(raw.frameChunkBytes) && raw.frameChunkBytes > 0 ? { frameChunkBytes: raw.frameChunkBytes } : {}),
    ...(raw.frameChunkEof === true ? { frameChunkEof: true } : {}),
    ...(raw.discardingOversized === true ? { discardingOversized: true } : {}),
    ...(typeof raw.anchor === 'string' ? { anchor: raw.anchor } : {}),
    ...(typeof raw.sseTurnOrdinal === 'number' ? { sseTurnOrdinal: raw.sseTurnOrdinal } : {}),
    ...(typeof raw.sseRunOrdinal === 'number' ? { sseRunOrdinal: raw.sseRunOrdinal } : {}),
    ...(typeof raw.sseOpenTurnOrdinal === 'number' && Number.isInteger(raw.sseOpenTurnOrdinal) && raw.sseOpenTurnOrdinal > 0 ? { sseOpenTurnOrdinal: raw.sseOpenTurnOrdinal } : {}),
    ...(typeof raw.sseActiveSessionId === 'string' && raw.sseActiveSessionId.startsWith('id-') ? { sseActiveSessionId: raw.sseActiveSessionId } : {}),
    ...(typeof raw.sseActiveRunId === 'string' && raw.sseActiveRunId.startsWith('id-') ? { sseActiveRunId: raw.sseActiveRunId } : {}),
    ...(typeof raw.sseActiveWorkerId === 'string' && raw.sseActiveWorkerId.startsWith('id-') ? { sseActiveWorkerId: raw.sseActiveWorkerId } : {}),
    ...(typeof raw.sseLastEventId === 'string' ? { sseLastEventId: raw.sseLastEventId } : {}),
    ...(typeof raw.sseLastStatus === 'string' ? { sseLastStatus: raw.sseLastStatus } : {}),
    ...(raw.sseStreamDone === true ? { sseStreamDone: true } : {}),
  };
}

export function validateBaseRequest(req: EpisodeRead): EpisodeSlice | null {
  if (!Number.isFinite(req.maxEvents) || req.maxEvents <= 0 || !Number.isFinite(req.maxBytes) || req.maxBytes <= 0) {
    return {
      events: [],
      cursor: req.cursor ?? {},
      gaps: { invalid_budget: 1 },
      bytes: 0,
      more: false,
      retry: 'invalid_input',
    };
  }
  if (!req.input.path || typeof req.input.path !== 'string') {
    return {
      events: [],
      cursor: req.cursor ?? {},
      gaps: { missing_input: 1 },
      bytes: 0,
      more: false,
      retry: 'invalid_input',
    };
  }
  if (isDeadlineReached(req.deadline)) {
    return {
      events: [],
      cursor: req.cursor ?? {},
      gaps: { deadline_exceeded: 1 },
      bytes: 0,
      more: true,
      retry: 'busy',
    };
  }
  return null;
}

export function safeLstat(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

export function checkFileGeneration(
  prev: FileCursorState | undefined,
  st: Stats,
  streamable: boolean,
): 'unchanged_done' | 'ok' | 'generation_changed' {
  if (!prev) return 'ok';
  if (streamable) {
    const prevOffset = prev.byteOffset ?? prev.size;
    if (st.ino !== prev.ino || st.size < prevOffset || st.size < prev.size) {
      return 'generation_changed';
    }
    if (st.size === prevOffset && prev.done) {
      return 'unchanged_done';
    }
    return 'ok';
  }
  if (prev.done) {
    if (st.ino === prev.ino && st.size === prev.size && st.mtimeMs === prev.mtimeMs) {
      return 'unchanged_done';
    }
    return 'generation_changed';
  }
  if (st.ino !== prev.ino || st.size !== prev.size) {
    return 'generation_changed';
  }
  return 'ok';
}

export function readBoundedSlice(filePath: string, offset: number, maxBytes: number): { buf: Buffer; bytesRead: number; eof: boolean } {
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('invalid_input');
    const remaining = Math.max(0, st.size - offset);
    const toRead = Math.min(remaining, maxBytes);
    if (toRead <= 0) {
      return { buf: Buffer.alloc(0), bytesRead: 0, eof: true };
    }
    const buf = Buffer.allocUnsafe(toRead);
    let total = 0;
    while (total < toRead) {
      const n = readSync(fd, buf, total, toRead - total, offset + total);
      if (n <= 0) break;
      total += n;
    }
    return {
      buf: total === toRead ? buf : buf.subarray(0, total),
      bytesRead: total,
      eof: offset + total >= st.size,
    };
  } finally {
    closeSync(fd);
  }
}

export function isSupportedExportFilename(name: string): boolean {
  if (!name || name.startsWith('.')) return false;
  for (const suffix of IGNORED_TEMP_SUFFIXES) {
    if (name.endsWith(suffix)) return false;
  }
  return SUPPORTED_EXTENSIONS.has(extname(name).toLowerCase());
}

export function listSortedDirFiles(dirPath: string): string[] | null {
  const dir = opendirSync(dirPath);
  const eligible: string[] = [];
  try {
    for (let count = 0; ; count++) {
      const entry = dir.readSync();
      if (!entry) break;
      if (count >= 4096) return null;
      const name = entry.name;
      if (name.startsWith('.')) continue;
      if (IGNORED_TEMP_SUFFIXES.some((s) => name.endsWith(s))) continue;
      eligible.push(name);
    }
  } finally {
    dir.closeSync();
  }
  eligible.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return eligible;
}

export interface ManifestParseResult {
  isManifest: boolean;
  files: string[];
  malformed?: boolean;
}

export function tryParseWorkerManifest(filePath: string, st: Stats, maxBytes: number): ManifestParseResult | null {
  if (extname(filePath).toLowerCase() !== '.json') return null;
  if (st.size > Math.min(maxBytes, 256 * 1024)) return null;
  try {
    const raw = readBoundedSlice(filePath, 0, st.size).buf.toString('utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.schema !== 'gbrain-worker-manifest/v1') {
      return null;
    }
    if (!Array.isArray(parsed.files)) {
      return { isManifest: true, files: [], malformed: true };
    }
    const files: string[] = [];
    for (const entry of parsed.files) {
      if (typeof entry !== 'string') {
        return { isManifest: true, files: [], malformed: true };
      }
      files.push(entry);
    }
    return { isManifest: true, files };
  } catch {
    return { isManifest: false, files: [], malformed: true };
  }
}

export function resolveConfinedChildPath(rootDir: string, relPath: string): string | null {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath)) return null;
  const parts = relPath.split(/[\\/]/);
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  const resolvedRoot = resolve(rootDir);
  const resolvedChild = resolve(join(resolvedRoot, relPath));
  if (!resolvedChild.startsWith(resolvedRoot + sep)) return null;
  let parent = resolvedRoot;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    if (!safeLstat(parent)?.isDirectory()) return null;
  }
  return resolvedChild;
}

export function recordSpanKind(cursor: WorkerCursor, key: string, kind: 'run' | 'tool_call'): void {
  if (!cursor.spanKinds) cursor.spanKinds = {};
  const keys = Object.keys(cursor.spanKinds);
  if (keys.length >= MAX_SPAN_KIND_CACHE && !(key in cursor.spanKinds)) {
    delete cursor.spanKinds[keys[0]!];
  }
  cursor.spanKinds[key] = kind;
}

export function recordCommittedCall(cursor: WorkerCursor, opaqueCall: string): void {
  if (!cursor.sseCommittedCalls) cursor.sseCommittedCalls = [];
  if (cursor.sseCommittedCalls.includes(opaqueCall)) return;
  cursor.sseCommittedCalls.push(opaqueCall);
  if (cursor.sseCommittedCalls.length > MAX_COMMITTED_CALL_CACHE) {
    cursor.sseCommittedCalls.splice(0, cursor.sseCommittedCalls.length - MAX_COMMITTED_CALL_CACHE);
  }
}

export interface FileReadContext {
  req: EpisodeRead;
  filePath: string;
  fileName: string;
  st: Stats;
  prevState: FileCursorState | undefined;
  cursor: WorkerCursor;
  gaps: Record<string, number>;
  remainingEvents: number;
  remainingBytes: number;
  sliceBytesSoFar: number;
  sinceMs: number | null;
  untilMs: number | null;
  isMultiFile: boolean;
}

export interface FileReadOutcome {
  events: EpisodeEvent[];
  bytesRead: number;
  fileState: FileCursorState;
  done: boolean;
  moreInFile: boolean;
  retry?: EpisodeSlice['retry'];
  permanentSkip?: boolean;
}

export type WorkerFileHandler = (ctx: FileReadContext) => FileReadOutcome;

function runDirectoryTargets(
  req: EpisodeRead,
  dirPath: string,
  cursor: WorkerCursor,
  gaps: Record<string, number>,
  sinceMs: number | null,
  untilMs: number | null,
  handler: WorkerFileHandler,
): EpisodeSlice {
  cursor.mode = 'dir';
  const files = listSortedDirFiles(dirPath);
  if (!files) {
    addGap(gaps, 'directory_limit');
    return { events: [], cursor: req.cursor ?? {}, gaps, bytes: 0, more: false, retry: 'invalid_input' };
  }
  const keys = files.map(name => opaqueId('file', req.input.producer, name));
  const after = cursor.afterFile ? keys.indexOf(cursor.afterFile) : -1;
  if ((cursor.afterFile && after < 0) || (cursor.activeFile && keys[after + 1] !== cursor.activeFile.name)) {
    addGap(gaps, 'generation_changed');
    return { events: [], cursor: req.cursor ?? {}, gaps, bytes: 0, more: false, retry: 'generation_changed' };
  }
  const events: EpisodeEvent[] = [];
  let bytes = 0;
  let more = false;
  let pendingRetry: EpisodeSlice['retry'];

  for (let i = after + 1; i < files.length; i++) {
    const name = files[i]!;
    const key = keys[i]!;
    const isResuming = cursor.activeFile?.name === key;
    if (isDeadlineReached(req.deadline) || events.length >= req.maxEvents || bytes >= req.maxBytes) {
      more = true;
      break;
    }
    const childPath = join(dirPath, name);
    const childSt = safeLstat(childPath);
    if (!childSt) {
      addGap(gaps, 'missing_input');
      cursor.afterFile = key;
      delete cursor.activeFile;
      continue;
    }
    if (childSt.isDirectory()) {
      cursor.afterFile = key;
      delete cursor.activeFile;
      continue;
    }
    if (childSt.isSymbolicLink() || !childSt.isFile()) {
      addGap(gaps, 'unsafe_path');
      cursor.afterFile = key;
      delete cursor.activeFile;
      continue;
    }
    if (!isSupportedExportFilename(name)) {
      addGap(gaps, 'unsupported_format');
      cursor.afterFile = key;
      delete cursor.activeFile;
      continue;
    }
    const outcome = handler({
      req,
      filePath: childPath,
      fileName: name,
      st: childSt,
      prevState: isResuming ? cursor.activeFile!.state : undefined,
      cursor,
      gaps,
      remainingEvents: req.maxEvents - events.length,
      remainingBytes: req.maxBytes - bytes,
      sliceBytesSoFar: bytes,
      sinceMs,
      untilMs,
      isMultiFile: true,
    });
    if (outcome.retry === 'generation_changed') {
      return { events: [], cursor: req.cursor ?? {}, gaps, bytes, more: false, retry: 'generation_changed' };
    }
    events.push(...outcome.events);
    bytes += outcome.bytesRead;
    if (outcome.done || outcome.permanentSkip) {
      cursor.afterFile = key;
      delete cursor.activeFile;
      if (outcome.retry === 'busy' && outcome.events.length === 0) {
        pendingRetry = 'busy';
      }
    } else if (outcome.moreInFile) {
      cursor.activeFile = { name: key, state: outcome.fileState };
      more = true;
      break;
    } else {
      cursor.activeFile = { name: key, state: outcome.fileState };
      break;
    }
  }

  return {
    events,
    cursor,
    gaps,
    bytes,
    more,
    ...(pendingRetry && events.length === 0 && !more ? { retry: pendingRetry } : {}),
  };
}

function runManifestTargets(
  req: EpisodeRead,
  manifestPath: string,
  manifestSt: Stats,
  manifestFiles: string[],
  cursor: WorkerCursor,
  gaps: Record<string, number>,
  sinceMs: number | null,
  untilMs: number | null,
  handler: WorkerFileHandler,
): EpisodeSlice {
  cursor.mode = 'manifest';
  if (
    cursor.manifestIno !== undefined &&
    (cursor.manifestIno !== manifestSt.ino || cursor.manifestSize !== manifestSt.size || cursor.manifestMtimeMs !== manifestSt.mtimeMs)
  ) {
    addGap(gaps, 'generation_changed');
    return { events: [], cursor: req.cursor ?? {}, gaps, bytes: 0, more: false, retry: 'generation_changed' };
  }
  cursor.manifestIno = manifestSt.ino;
  cursor.manifestSize = manifestSt.size;
  cursor.manifestMtimeMs = manifestSt.mtimeMs;

  const rootDir = dirname(manifestPath);
  const startIdx = cursor.manifestIndex ?? 0;
  const events: EpisodeEvent[] = [];
  let bytes = 0;
  let more = false;
  let pendingRetry: EpisodeSlice['retry'];

  for (let i = startIdx; i < manifestFiles.length; i++) {
    if (isDeadlineReached(req.deadline) || events.length >= req.maxEvents || bytes >= req.maxBytes) {
      more = true;
      break;
    }
    const rel = manifestFiles[i]!;
    const resolved = resolveConfinedChildPath(rootDir, rel);
    if (!resolved) {
      addGap(gaps, 'unsafe_path');
      cursor.manifestIndex = i + 1;
      delete cursor.activeFile;
      continue;
    }
    const childSt = safeLstat(resolved);
    if (!childSt) {
      addGap(gaps, 'missing_input');
      cursor.manifestIndex = i + 1;
      delete cursor.activeFile;
      continue;
    }
    if (childSt.isSymbolicLink() || !childSt.isFile()) {
      addGap(gaps, 'unsafe_path');
      cursor.manifestIndex = i + 1;
      delete cursor.activeFile;
      continue;
    }
    const key = opaqueId('file', req.input.producer, rel);
    const isResuming = cursor.activeFile?.name === key;
    const outcome = handler({
      req,
      filePath: resolved,
      fileName: rel,
      st: childSt,
      prevState: isResuming ? cursor.activeFile!.state : undefined,
      cursor,
      gaps,
      remainingEvents: req.maxEvents - events.length,
      remainingBytes: req.maxBytes - bytes,
      sliceBytesSoFar: bytes,
      sinceMs,
      untilMs,
      isMultiFile: true,
    });
    if (outcome.retry === 'generation_changed') {
      return { events: [], cursor: req.cursor ?? {}, gaps, bytes, more: false, retry: 'generation_changed' };
    }
    events.push(...outcome.events);
    bytes += outcome.bytesRead;
    if (outcome.done || outcome.permanentSkip) {
      cursor.manifestIndex = i + 1;
      delete cursor.activeFile;
      if (outcome.retry === 'busy' && outcome.events.length === 0) {
        pendingRetry = 'busy';
      }
    } else if (outcome.moreInFile) {
      cursor.activeFile = { name: key, state: outcome.fileState };
      more = true;
      break;
    } else {
      cursor.activeFile = { name: key, state: outcome.fileState };
      break;
    }
  }

  return {
    events,
    cursor,
    gaps,
    bytes,
    more,
    ...(pendingRetry && events.length === 0 && !more ? { retry: pendingRetry } : {}),
  };
}

export function runWorkerTargets(req: EpisodeRead, handler: WorkerFileHandler): EpisodeSlice {
  const invalid = validateBaseRequest(req);
  if (invalid) return invalid;

  const targetPath = req.input.path!;
  const rootSt = safeLstat(targetPath);
  if (!rootSt) {
    return {
      events: [],
      cursor: req.cursor ?? {},
      gaps: { missing_input: 1 },
      bytes: 0,
      more: false,
      retry: 'invalid_input',
    };
  }
  if (!rootSt.isDirectory() && !rootSt.isFile()) {
    return {
      events: [],
      cursor: req.cursor ?? {},
      gaps: { unsafe_path: 1 },
      bytes: 0,
      more: false,
      retry: 'invalid_input',
    };
  }

  const cursor = cloneCursor(req.cursor);
  const gaps: Record<string, number> = {};
  const sinceMs = parseTimeBound(req.since);
  const untilMs = parseTimeBound(req.until);

  if (rootSt.isDirectory()) {
    return runDirectoryTargets(req, targetPath, cursor, gaps, sinceMs, untilMs, handler);
  }

  const manifest = tryParseWorkerManifest(targetPath, rootSt, req.maxBytes);
  if (manifest?.isManifest) {
    if (manifest.malformed) {
      addGap(gaps, 'malformed_json');
      return { events: [], cursor: req.cursor ?? {}, gaps, bytes: 0, more: false, retry: 'invalid_input' };
    }
    return runManifestTargets(req, targetPath, rootSt, manifest.files, cursor, gaps, sinceMs, untilMs, handler);
  }

  cursor.mode = 'file';
  const outcome = handler({
    req,
    filePath: targetPath,
    fileName: basename(targetPath),
    st: rootSt,
    prevState: cursor.file,
    cursor,
    gaps,
    remainingEvents: req.maxEvents,
    remainingBytes: req.maxBytes,
    sliceBytesSoFar: 0,
    sinceMs,
    untilMs,
    isMultiFile: false,
  });

  if (outcome.retry === 'generation_changed') {
    return { events: [], cursor: req.cursor ?? {}, gaps, bytes: outcome.bytesRead, more: false, retry: 'generation_changed' };
  }

  cursor.file = outcome.fileState;
  return {
    events: outcome.events,
    cursor,
    gaps,
    bytes: outcome.bytesRead,
    more: outcome.moreInFile,
    ...(outcome.retry ? { retry: outcome.retry } : {}),
  };
}

export function workerFence(input: EpisodeRead['input']): WorkerCursor {
  const path = input.path!;
  const st = lstatSync(path);
  if (st.isDirectory()) {
    const files = listSortedDirFiles(path);
    if (!files) throw new Error('directory_limit');
    const last = files.at(-1);
    return { v: 1, mode: 'dir', ...(last ? { afterFile: opaqueId('file', input.producer, last) } : {}) };
  }
  if (!st.isFile()) throw new Error('invalid_input');
  const manifest = tryParseWorkerManifest(path, st, 1048576);
  if (manifest?.isManifest) {
    if (manifest.malformed) throw new Error('invalid_input');
    return { v: 1, mode: 'manifest', manifestIno: st.ino, manifestMtimeMs: st.mtimeMs,
      manifestSize: st.size, manifestIndex: manifest.files.length };
  }
  const streamable = /\.(sse|events|jsonl|ndjson)$/i.test(path) || ['sse', 'capy-sse', 'jsonl', 'agentrun-jsonl'].includes(input.format ?? '');
  if (st.size && streamable) {
    const tail = readBoundedSlice(path, Math.max(0, st.size - 4), 4).buf.toString('utf8');
    if (input.origin === 'capy' ? !/\r?\n\r?\n$/.test(tail) : !tail.endsWith('\n')) throw new Error('incomplete_export');
  }
  return { v: 1, mode: 'file', file: { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, done: true,
    streamable, byteOffset: st.size } };
}
