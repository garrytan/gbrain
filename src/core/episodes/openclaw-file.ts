import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import {
  isOpenclawArchivedFile,
  isOpenclawCheckpointFile,
  isOpenclawSkippedArtifact,
} from '../transcripts/openclaw.ts';
import { TRANSCRIPT_JSONL_HARD_CAP } from '../transcripts/types.ts';
import { eventBase, opaqueId } from './identity.ts';
import type { EpisodeEvent, EpisodeRead, EpisodeSlice } from './types.ts';
import {
  OPENCLAW_DEFAULT_MAX_BYTES,
  OPENCLAW_DEFAULT_MAX_EVENTS,
  OPENCLAW_FILE_ANCHOR_BYTES,
  OPENCLAW_FILE_MAX_RECORD_BYTES,
  OPENCLAW_FILE_RESCAN_BYTES,
  addGap,
  asRecord,
  buildDictionarySet,
  firstString,
  mapClosedToolStatus,
  mapDictionaryToken,
  mapErrorCode,
  nonEmptyString,
  normalizeUtcTimestamp,
  parseIsoMs,
  pushUnknown,
  resolveCallId,
  resolveRootRunId,
  resolveRootSessionId,
  resolveRootWorkerId,
  sha256Hex,
} from './openclaw-shared.ts';

interface OpenClawFileCursor {
  v: 1;
  offset: number;
  line: number;
  seq: number;
  generation: number;
  blockOffset: number;
  headerHash?: string;
  inodeHash?: string;
  sessionHash?: string;
  anchorHash?: string;
  anchorLen?: number;
  lastOccurredMs?: number;
  fenced?: boolean;
  fenceAt?: string;
  activeModel?: string;
  discardingOversized?: boolean;
  oversizedCounted?: boolean;
  pendingRestart?: boolean;
  held?: boolean;
  recentEntries?: Array<[string, string]>;
}

interface ByteSource {
  size: number;
  inodeHash: string;
  readSlice(start: number, length: number): Buffer;
  close(): void;
}

interface HeaderInfo {
  present: boolean;
  valid: boolean;
  hash: string;
  sessionId?: string;
  timestampIso: string | null;
  timestampMs: number | null;
  runId?: string;
  workerId?: string;
}

interface MappedCandidate {
  event: EpisodeEvent;
  gapKeys?: string[];
}

const MAX_RECENT_ENTRIES = 8;

function parseFileCursor(raw: Record<string, unknown>, dict: ReadonlySet<string>): OpenClawFileCursor {
  const c = asRecord(raw);
  if (!c || c.v !== 1) {
    return { v: 1, offset: 0, line: 0, seq: 0, generation: 0, blockOffset: 0 };
  }
  const num = (v: unknown, def: number): number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : def;
  const hex = (v: unknown, maxLen = 64): string | undefined =>
    typeof v === 'string' && /^[0-9a-f]{8,64}$/.test(v) && v.length <= maxLen ? v : undefined;
  const recentRaw = Array.isArray(c.recentEntries) ? c.recentEntries : [];
  const recentEntries: Array<[string, string]> = [];
  for (const item of recentRaw.slice(-MAX_RECENT_ENTRIES)) {
    if (
      Array.isArray(item) &&
      item.length === 2 &&
      typeof item[0] === 'string' &&
      /^[0-9a-f]{12}$/.test(item[0]) &&
      typeof item[1] === 'string' &&
      /^id-[0-9a-f]{32}$/.test(item[1])
    ) {
      recentEntries.push([item[0], item[1]]);
    }
  }
  const activeModelRaw = nonEmptyString(c.activeModel);
  const activeModel = activeModelRaw && dict.has(activeModelRaw) ? activeModelRaw : undefined;
  const fenceAt = normalizeUtcTimestamp(c.fenceAt) ?? undefined;
  const lastOccurredMs = typeof c.lastOccurredMs === 'number' && Number.isFinite(c.lastOccurredMs) ? c.lastOccurredMs : undefined;
  const anchorLen = typeof c.anchorLen === 'number' && Number.isInteger(c.anchorLen) && c.anchorLen >= 0 && c.anchorLen <= OPENCLAW_FILE_ANCHOR_BYTES
    ? c.anchorLen
    : undefined;

  return {
    v: 1,
    offset: num(c.offset, 0),
    line: num(c.line, 0),
    seq: num(c.seq, 0),
    generation: num(c.generation, 0),
    blockOffset: num(c.blockOffset, 0),
    headerHash: hex(c.headerHash, 32),
    inodeHash: hex(c.inodeHash, 16),
    sessionHash: hex(c.sessionHash, 32),
    anchorHash: hex(c.anchorHash, 32),
    anchorLen,
    lastOccurredMs,
    fenced: c.fenced === true ? true : undefined,
    fenceAt,
    activeModel,
    discardingOversized: c.discardingOversized === true ? true : undefined,
    oversizedCounted: c.oversizedCounted === true ? true : undefined,
    pendingRestart: c.pendingRestart === true ? true : undefined,
    held: c.held === true ? true : undefined,
    recentEntries: recentEntries.length > 0 ? recentEntries : undefined,
  };
}

function serializeFileCursor(c: OpenClawFileCursor): Record<string, unknown> {
  const out: Record<string, unknown> = {
    v: 1,
    offset: c.offset,
    line: c.line,
    seq: c.seq,
    generation: c.generation,
    blockOffset: c.blockOffset,
  };
  if (c.headerHash) out.headerHash = c.headerHash;
  if (c.inodeHash) out.inodeHash = c.inodeHash;
  if (c.sessionHash) out.sessionHash = c.sessionHash;
  if (c.anchorHash) out.anchorHash = c.anchorHash;
  if (c.anchorLen !== undefined) out.anchorLen = c.anchorLen;
  if (c.lastOccurredMs !== undefined) out.lastOccurredMs = c.lastOccurredMs;
  if (c.fenced) out.fenced = true;
  if (c.fenceAt) out.fenceAt = c.fenceAt;
  if (c.activeModel) out.activeModel = c.activeModel;
  if (c.discardingOversized) out.discardingOversized = true;
  if (c.oversizedCounted) out.oversizedCounted = true;
  if (c.pendingRestart) out.pendingRestart = true;
  if (c.held) out.held = true;
  if (c.recentEntries && c.recentEntries.length > 0) out.recentEntries = c.recentEntries.slice(-MAX_RECENT_ENTRIES);
  return out;
}

async function openByteSource(path: string): Promise<{ source?: ByteSource; errorRetry?: EpisodeSlice['retry']; errorGap?: string }> {
  if (isOpenclawArchivedFile(path) && path.endsWith('.zst')) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM') return { errorRetry: 'auth', errorGap: 'file_unreadable' };
      return { errorRetry: 'unreachable', errorGap: 'file_missing' };
    }
    if (!st.isFile()) return { errorRetry: 'invalid_input', errorGap: 'invalid_file_type' };
    if (st.size > TRANSCRIPT_JSONL_HARD_CAP) return { errorRetry: 'failed', errorGap: 'archive_too_large' };
    let decompressed: Buffer;
    try {
      const raw = readFileSync(path);
      const zlib = (await import('node:zlib')) as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer };
      const bun = (globalThis as { Bun?: { zstdDecompressSync?: (b: Buffer) => Uint8Array } }).Bun;
      const out = zlib.zstdDecompressSync ? zlib.zstdDecompressSync(raw) : bun?.zstdDecompressSync?.(raw);
      if (!out) return { errorRetry: 'failed', errorGap: 'zstd_unavailable' };
      decompressed = Buffer.from(out);
    } catch {
      return { errorRetry: 'failed', errorGap: 'zstd_corrupt' };
    }
    if (decompressed.length > TRANSCRIPT_JSONL_HARD_CAP) return { errorRetry: 'failed', errorGap: 'archive_too_large' };
    const inodeHash = sha256Hex(String(st.dev) + ':' + String(st.ino), 16);
    return {
      source: {
        size: decompressed.length,
        inodeHash,
        readSlice(start: number, length: number): Buffer {
          const s = Math.max(0, Math.min(start, decompressed.length));
          const e = Math.max(s, Math.min(s + length, decompressed.length));
          return decompressed.subarray(s, e);
        },
        close() {},
      },
    };
  }

  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') return { errorRetry: 'auth', errorGap: 'file_unreadable' };
    return { errorRetry: 'unreachable', errorGap: 'file_missing' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeSync(fd);
      return { errorRetry: 'invalid_input', errorGap: 'invalid_file_type' };
    }
    const inodeHash = sha256Hex(String(st.dev) + ':' + String(st.ino), 16);
    return {
      source: {
        size: st.size,
        inodeHash,
        readSlice(start: number, length: number): Buffer {
          if (length <= 0 || start >= st.size) return Buffer.alloc(0);
          const toRead = Math.min(length, st.size - start);
          const buf = Buffer.allocUnsafe(toRead);
          let total = 0;
          while (total < toRead) {
            const n = readSync(fd, buf, total, toRead - total, start + total);
            if (n <= 0) break;
            total += n;
          }
          return total === toRead ? buf : buf.subarray(0, total);
        },
        close() {
          try { closeSync(fd); } catch {}
        },
      },
    };
  } catch {
    try { closeSync(fd); } catch {}
    return { errorRetry: 'failed', errorGap: 'file_stat_failed' };
  }
}

function inspectHeader(source: ByteSource): HeaderInfo {
  if (source.size === 0) {
    return { present: false, valid: false, hash: '', timestampIso: null, timestampMs: null };
  }
  const head = source.readSlice(0, Math.min(source.size, OPENCLAW_FILE_MAX_RECORD_BYTES));
  const nl = head.indexOf(0x0a);
  const firstBytes = nl >= 0 ? head.subarray(0, nl + 1) : head;
  const hash = sha256Hex(firstBytes, 32);
  const text = (nl >= 0 ? head.subarray(0, nl) : head).toString('utf8').trim();
  if (!text) return { present: true, valid: false, hash, timestampIso: null, timestampMs: null };
  try {
    const parsed = asRecord(JSON.parse(text));
    if (!parsed || parsed.type !== 'session') {
      return { present: true, valid: false, hash, timestampIso: null, timestampMs: null };
    }
    const sessionId = nonEmptyString(parsed.id);
    const timestampIso = normalizeUtcTimestamp(parsed.timestamp);
    const timestampMs = timestampIso ? Date.parse(timestampIso) : null;
    return {
      present: true,
      valid: Boolean(sessionId),
      hash,
      sessionId,
      timestampIso,
      timestampMs,
      runId: nonEmptyString(parsed.runId),
      workerId: firstString(parsed.workerId, parsed.agentId),
    };
  } catch {
    return { present: true, valid: false, hash, timestampIso: null, timestampMs: null };
  }
}

function computeLineAnchor(source: ByteSource, offset: number): { anchorHash?: string; anchorLen?: number } {
  if (offset <= 0) return {};
  const maxLen = Math.min(offset, OPENCLAW_FILE_ANCHOR_BYTES);
  const tail = source.readSlice(offset - maxLen, maxLen);
  if (tail.length !== maxLen) return {};
  const searchEnd = tail[tail.length - 1] === 0x0a ? tail.length - 2 : tail.length - 1;
  let lineStart = 0;
  for (let i = searchEnd; i >= 0; i--) {
    if (tail[i] === 0x0a) {
      lineStart = i + 1;
      break;
    }
  }
  const slice = tail.subarray(lineStart);
  if (slice.length === 0) return {};
  return { anchorHash: sha256Hex(slice, 32), anchorLen: slice.length };
}

function rescanAnchor(source: ByteSource, oldOffset: number, anchorHash: string, anchorLen: number): number | null {
  if (anchorLen <= 0 || source.size < anchorLen) return null;
  const windowEnd = Math.min(source.size, oldOffset);
  if (windowEnd < anchorLen) return null;
  const windowStart = Math.max(0, windowEnd - OPENCLAW_FILE_RESCAN_BYTES);
  const win = source.readSlice(windowStart, windowEnd - windowStart);
  const matches: number[] = [];
  for (let i = 0; i < win.length; i++) {
    if (win[i] !== 0x0a) continue;
    const absEnd = windowStart + i + 1;
    if (absEnd < anchorLen) continue;
    const cand = i + 1 >= anchorLen
      ? win.subarray(i + 1 - anchorLen, i + 1)
      : source.readSlice(absEnd - anchorLen, anchorLen);
    if (cand.length === anchorLen && sha256Hex(cand, 32) === anchorHash) {
      matches.push(absEnd);
      if (matches.length > 1) return null;
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}

function resolveParentEventId(
  req: EpisodeRead,
  physSession: string,
  parentId: string | undefined,
  entryMap: Map<string, string>,
): string | null {
  if (!parentId) return null;
  const hash12 = sha256Hex(parentId, 12);
  const known = entryMap.get(hash12);
  if (known) return known;
  return opaqueId('entry', req.input.producer, physSession, parentId);
}

function recordEntryEvent(entryId: string | undefined, eventId: string, entryMap: Map<string, string>, cursor: OpenClawFileCursor): void {
  if (!entryId) return;
  const hash12 = sha256Hex(entryId, 12);
  entryMap.set(hash12, eventId);
  const list = cursor.recentEntries ? cursor.recentEntries.filter(([h]) => h !== hash12) : [];
  list.push([hash12, eventId]);
  cursor.recentEntries = list.slice(-MAX_RECENT_ENTRIES);
}

interface MapContext {
  req: EpisodeRead;
  dict: ReadonlySet<string>;
  physSession: string;
  sessionHandle: string | null;
  baseRunHandle: string | null;
  baseWorkerHandle: string | undefined;
  generation: number;
  cursor: OpenClawFileCursor;
  entryMap: Map<string, string>;
  gaps: Record<string, number>;
}

function buildToolResultCandidates(
  ctx: MapContext,
  entryId: string,
  parentEventId: string | null,
  turnId: string | null,
  occurredAt: string | null,
  obj: Record<string, unknown>,
  blockIndex: number,
  model: string | undefined,
): MappedCandidate[] {
  const { req, dict, physSession, sessionHandle, baseRunHandle, baseWorkerHandle } = ctx;
  const rawCallId = firstString(obj.toolCallId, obj.tool_call_id, obj.callId, obj.id);
  const rawToolName = firstString(obj.toolName, obj.tool_name, obj.name);
  const nativeKey = 'oc-file:' + physSession + ':g' + ctx.generation + ':e:' + entryId + ':res:' + (rawCallId ?? String(blockIndex));
  const ev = eventBase(req, 'tool_result', nativeKey);
  const gapKeys: string[] = [];

  ev.occurred_at = occurredAt;
  if (!occurredAt) pushUnknown(ev, 'occurred_at');
  ev.run_id = baseRunHandle;
  ev.session_id = sessionHandle;
  if (baseWorkerHandle) ev.worker_id = baseWorkerHandle;
  if (turnId) ev.turn_id = turnId;
  if (parentEventId) ev.parent_event_id = parentEventId;
  ev.parent_run_id = null;
  if (model) ev.model = model;
  ev.runtime = 'openclaw';

  const callId = resolveCallId(req, rawCallId);
  ev.call_id = callId;
  if (!callId) {
    pushUnknown(ev, 'call_id');
    gapKeys.push('missing_call_id');
  }

  if (rawToolName) {
    const mappedTool = mapDictionaryToken(rawToolName, dict);
    if (mappedTool) {
      ev.tool = mappedTool;
    } else {
      pushUnknown(ev, 'tool');
      gapKeys.push('unmapped_tool');
    }
  } else {
    pushUnknown(ev, 'tool');
  }

  if (obj.isError === true) {
    ev.status = 'error';
    ev.tool_exit_ok = false;
  } else if (typeof obj.status === 'string' && obj.status.length > 0) {
    const mapped = mapClosedToolStatus(obj.status);
    ev.status = mapped.status;
    if (mapped.toolExitOk !== undefined) ev.tool_exit_ok = mapped.toolExitOk;
  } else if (obj.isError === false) {
    ev.status = 'ok';
    ev.tool_exit_ok = true;
  } else if (typeof obj.exitCode === 'number' && Number.isInteger(obj.exitCode)) {
    ev.tool_exit_ok = obj.exitCode === 0;
    ev.status = obj.exitCode === 0 ? 'ok' : 'error';
  } else {
    ev.status = 'unknown';
    pushUnknown(ev, 'status');
  }

  if (typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) && obj.durationMs >= 0) {
    ev.duration_ms = Math.round(obj.durationMs);
  }

  const resultMeta: Record<string, boolean | number> = {};
  if (typeof obj.exitCode === 'number' && Number.isInteger(obj.exitCode)) {
    resultMeta.exit_code = obj.exitCode;
  }
  if (Array.isArray(obj.content)) {
    resultMeta.content_blocks = obj.content.length;
  }
  if (Object.keys(resultMeta).length > 0) {
    ev.result = resultMeta;
  } else {
    pushUnknown(ev, 'result');
  }

  const rawErrorCode = firstString(obj.errorCode, obj.error_code);
  if (rawErrorCode) {
    const mappedErr = mapErrorCode(rawErrorCode, dict);
    if (mappedErr) {
      ev.error_code = mappedErr;
    } else {
      pushUnknown(ev, 'error_code');
      gapKeys.push('unmapped_error_code');
    }
  }

  const out: MappedCandidate[] = [{ event: ev, gapKeys: gapKeys.length > 0 ? gapKeys : undefined }];

  const details = asRecord(obj.details);
  const childSessionId = firstString(details?.childSessionId, details?.spawnedSessionId, obj.childSessionId);
  const childSessionKey = firstString(details?.childSessionKey, details?.spawnedSessionKey, obj.childSessionKey);
  const childRunId = firstString(details?.childRunId, obj.childRunId);
  const childWorkerId = firstString(details?.childWorkerId, details?.childAgentId, obj.childWorkerId);
  if (childSessionId || childSessionKey || childRunId || childWorkerId) {
    const del = eventBase(req, 'delegation', nativeKey + ':delegation');
    del.occurred_at = occurredAt;
    if (!occurredAt) pushUnknown(del, 'occurred_at');
    del.status = ev.tool_exit_ok === false ? 'error' : ev.tool_exit_ok === true ? 'ok' : 'unknown';
    del.parent_run_id = baseRunHandle;
    del.run_id = childRunId ? opaqueId('run', req.input.producer, childRunId) : null;
    del.session_id = childSessionId ? opaqueId('session', req.input.producer, childSessionId) : null;
    if (!childSessionId) pushUnknown(del, 'session_id');
    const rawWorker = childSessionKey ?? childWorkerId;
    if (rawWorker) del.worker_id = opaqueId('worker', req.input.producer, rawWorker);
    del.call_id = callId;
    del.parent_event_id = ev.event_id;
    if (turnId) del.turn_id = turnId;
    del.runtime = 'openclaw';
    out.push({ event: del });
  }

  return out;
}

function mapRawOpenClawEntry(entry: Record<string, unknown>, lineNumber: number, ctx: MapContext): { candidates: MappedCandidate[]; entryId?: string } {
  const { req, dict, physSession, sessionHandle, baseRunHandle, baseWorkerHandle, cursor, entryMap, gaps } = ctx;
  const type = nonEmptyString(entry.type);
  const rawEntryId = nonEmptyString(entry.id);
  const entryKey = rawEntryId ?? 'line-' + String(lineNumber);
  const rawParentId = nonEmptyString(entry.parentId);
  const parentEventId = resolveParentEventId(req, physSession, rawParentId, entryMap);
  const turnId = rawEntryId ? opaqueId('entry', req.input.producer, physSession, rawEntryId) : null;

  if (type === 'session') {
    const occurredAt = normalizeUtcTimestamp(entry.timestamp);
    const ev = eventBase(req, 'run', 'oc-file:' + physSession + ':g' + ctx.generation + ':session');
    ev.occurred_at = occurredAt;
    if (!occurredAt) pushUnknown(ev, 'occurred_at');
    ev.status = 'running';
    ev.run_id = baseRunHandle;
    ev.session_id = sessionHandle;
    if (baseWorkerHandle) ev.worker_id = baseWorkerHandle;
    ev.parent_run_id = null;
    ev.runtime = 'openclaw';
    const explicitParentRun = nonEmptyString(entry.parentRunId);
    if (explicitParentRun) ev.parent_run_id = opaqueId('run', req.input.producer, explicitParentRun);
    return { candidates: [{ event: ev }], entryId: rawEntryId };
  }

  if (type === 'thinking_level_change') {
    return { candidates: [], entryId: rawEntryId };
  }

  if (type === 'model_change') {
    const rawModelId = nonEmptyString(entry.modelId);
    const rawProvider = nonEmptyString(entry.provider);
    const mapped =
      mapDictionaryToken(rawModelId, dict) ??
      (rawProvider && rawModelId ? mapDictionaryToken(rawProvider + '/' + rawModelId, dict) : undefined);
    cursor.activeModel = mapped;
    const occurredAt = normalizeUtcTimestamp(entry.timestamp);
    const ev = eventBase(req, 'run', 'oc-file:' + physSession + ':g' + ctx.generation + ':e:' + entryKey + ':model');
    const gapKeys: string[] = [];
    ev.occurred_at = occurredAt;
    if (!occurredAt) pushUnknown(ev, 'occurred_at');
    ev.status = 'running';
    ev.run_id = baseRunHandle;
    ev.session_id = sessionHandle;
    if (baseWorkerHandle) ev.worker_id = baseWorkerHandle;
    if (turnId) ev.turn_id = turnId;
    if (parentEventId) ev.parent_event_id = parentEventId;
    ev.parent_run_id = null;
    ev.runtime = 'openclaw';
    if (mapped) {
      ev.model = mapped;
    } else {
      pushUnknown(ev, 'model');
      if (rawModelId) gapKeys.push('unmapped_model');
    }
    return { candidates: [{ event: ev, gapKeys: gapKeys.length > 0 ? gapKeys : undefined }], entryId: rawEntryId };
  }

  if (type === 'compaction') {
    const occurredAt = normalizeUtcTimestamp(entry.timestamp);
    const ev = eventBase(req, 'compaction', 'oc-file:' + physSession + ':g' + ctx.generation + ':e:' + entryKey);
    ev.occurred_at = occurredAt;
    if (!occurredAt) pushUnknown(ev, 'occurred_at');
    ev.status = 'completed';
    ev.run_id = baseRunHandle;
    ev.session_id = sessionHandle;
    if (baseWorkerHandle) ev.worker_id = baseWorkerHandle;
    if (turnId) ev.turn_id = turnId;
    if (parentEventId) ev.parent_event_id = parentEventId;
    ev.parent_run_id = null;
    if (cursor.activeModel) ev.model = cursor.activeModel;
    ev.runtime = 'openclaw';
    if (typeof entry.tokensBefore === 'number' && Number.isFinite(entry.tokensBefore)) {
      ev.result = { tokens_before: entry.tokensBefore };
    }
    return { candidates: [{ event: ev }], entryId: rawEntryId };
  }

  if (type === 'custom') {
    const customType = nonEmptyString(entry.customType);
    const occurredAt = normalizeUtcTimestamp(entry.timestamp);
    if (customType === 'run-failed-before-reply') {
      const ev = eventBase(req, 'run', 'oc-file:' + physSession + ':g' + ctx.generation + ':e:' + entryKey + ':custom-fail');
      ev.occurred_at = occurredAt;
      if (!occurredAt) pushUnknown(ev, 'occurred_at');
      ev.status = 'failed';
      ev.run_id = baseRunHandle;
      ev.session_id = sessionHandle;
      if (baseWorkerHandle) ev.worker_id = baseWorkerHandle;
      if (turnId) ev.turn_id = turnId;
      if (parentEventId) ev.parent_event_id = parentEventId;
      ev.parent_run_id = null;
      if (cursor.activeModel) ev.model = cursor.activeModel;
      ev.runtime = 'openclaw';
      pushUnknown(ev, 'reason');
      return { candidates: [{ event: ev }], entryId: rawEntryId };
    }
    if (customType === 'restart' || customType === 'session_reset') {
      const ev = eventBase(req, 'restart', 'oc-file:' + physSession + ':g' + ctx.generation + ':e:' + entryKey + ':reset');
      ev.occurred_at = occurredAt;
      if (!occurredAt) pushUnknown(ev, 'occurred_at');
      ev.status = 'ok';
      ev.run_id = baseRunHandle;
      ev.session_id = sessionHandle;
      if (baseWorkerHandle) ev.worker_id = baseWorkerHandle;
      if (turnId) ev.turn_id = turnId;
      if (parentEventId) ev.parent_event_id = parentEventId;
      ev.parent_run_id = null;
      ev.runtime = 'openclaw';
      return { candidates: [{ event: ev }], entryId: rawEntryId };
    }
    addGap(gaps, 'unsupported_custom_entry');
    return { candidates: [], entryId: rawEntryId };
  }

  if (type === 'delegation' || type === 'handoff' || type === 'subagent_spawn') {
    const kind = type === 'handoff' ? 'handoff' : 'delegation';
    const occurredAt = normalizeUtcTimestamp(entry.timestamp);
    const ev = eventBase(req, kind, 'oc-file:' + physSession + ':g' + ctx.generation + ':e:' + entryKey);
    ev.occurred_at = occurredAt;
    if (!occurredAt) pushUnknown(ev, 'occurred_at');
    ev.status = mapClosedToolStatus(nonEmptyString(entry.status)).status;
    ev.parent_run_id = baseRunHandle;
    const childRunId = nonEmptyString(entry.childRunId);
    ev.run_id = childRunId ? opaqueId('run', req.input.producer, childRunId) : null;
    const childSessionId = firstString(entry.childSessionId, entry.spawnedSessionId);
    ev.session_id = childSessionId ? opaqueId('session', req.input.producer, childSessionId) : null;
    const childWorker = firstString(entry.childSessionKey, entry.childWorkerId, entry.childAgentId);
    if (childWorker) ev.worker_id = opaqueId('worker', req.input.producer, childWorker);
    if (turnId) ev.turn_id = turnId;
    if (parentEventId) ev.parent_event_id = parentEventId;
    ev.runtime = 'openclaw';
    return { candidates: [{ event: ev }], entryId: rawEntryId };
  }

  if (type !== 'message') {
    addGap(gaps, 'unsupported_entry_type');
    return { candidates: [], entryId: rawEntryId };
  }

  const msg = asRecord(entry.message);
  if (!msg) {
    addGap(gaps, 'malformed_message');
    return { candidates: [], entryId: rawEntryId };
  }

  const role = nonEmptyString(msg.role);
  const occurredAt = normalizeUtcTimestamp(msg.timestamp ?? entry.timestamp);
  const msgModelRaw = nonEmptyString(msg.model);
  let effectiveModel = cursor.activeModel;
  let unmappedMsgModel = false;
  if (msgModelRaw) {
    const mappedMsgModel = mapDictionaryToken(msgModelRaw, dict);
    if (mappedMsgModel) effectiveModel = mappedMsgModel;
    else unmappedMsgModel = true;
  }

  if (role === 'toolResult' || role === 'tool') {
    const candidates = buildToolResultCandidates(ctx, entryKey, parentEventId, turnId, occurredAt, msg, 0, effectiveModel);
    if (unmappedMsgModel && candidates[0]) {
      candidates[0].gapKeys = [...(candidates[0].gapKeys ?? []), 'unmapped_model'];
    }
    return { candidates, entryId: rawEntryId };
  }

  if (role === 'system') {
    const ocMeta = asRecord(entry.__openclaw) ?? asRecord(msg.__openclaw);
    if (ocMeta?.kind === 'reset') {
      const ev = eventBase(req, 'restart', 'oc-file:' + physSession + ':g' + ctx.generation + ':e:' + entryKey + ':reset');
      ev.occurred_at = occurredAt;
      if (!occurredAt) pushUnknown(ev, 'occurred_at');
      ev.status = 'ok';
      ev.run_id = baseRunHandle;
      ev.session_id = sessionHandle;
      if (baseWorkerHandle) ev.worker_id = baseWorkerHandle;
      if (turnId) ev.turn_id = turnId;
      if (parentEventId) ev.parent_event_id = parentEventId;
      ev.parent_run_id = null;
      ev.runtime = 'openclaw';
      return { candidates: [{ event: ev }], entryId: rawEntryId };
    }
    return { candidates: [], entryId: rawEntryId };
  }

  if (role === 'user') {
    return { candidates: [], entryId: rawEntryId };
  }

  if (role !== 'assistant') {
    addGap(gaps, 'unsupported_message_role');
    return { candidates: [], entryId: rawEntryId };
  }

  const out: MappedCandidate[] = [];
  const content = Array.isArray(msg.content) ? msg.content : [];
  for (let i = 0; i < content.length; i++) {
    const block = asRecord(content[i]);
    if (!block) continue;
    const bType = nonEmptyString(block.type);
    if (bType === 'toolCall' || bType === 'tool_use') {
      const rawCallId = firstString(block.id, block.callId, block.toolCallId);
      const rawToolName = nonEmptyString(block.name);
      const nativeKey = 'oc-file:' + physSession + ':g' + ctx.generation + ':e:' + entryKey + ':call:' + (rawCallId ?? String(i));
      const ev = eventBase(req, 'tool_call', nativeKey);
      const gapKeys: string[] = [];
      if (unmappedMsgModel && out.length === 0) gapKeys.push('unmapped_model');

      ev.occurred_at = occurredAt;
      if (!occurredAt) pushUnknown(ev, 'occurred_at');
      ev.status = 'pending';
      ev.run_id = baseRunHandle;
      ev.session_id = sessionHandle;
      if (baseWorkerHandle) ev.worker_id = baseWorkerHandle;
      if (turnId) ev.turn_id = turnId;
      if (parentEventId) ev.parent_event_id = parentEventId;
      ev.parent_run_id = null;
      if (effectiveModel) ev.model = effectiveModel;
      ev.runtime = 'openclaw';

      const callId = resolveCallId(req, rawCallId);
      ev.call_id = callId;
      if (!callId) {
        pushUnknown(ev, 'call_id');
        gapKeys.push('missing_call_id');
      }

      if (rawToolName) {
        const mappedTool = mapDictionaryToken(rawToolName, dict);
        if (mappedTool) {
          ev.tool = mappedTool;
        } else {
          pushUnknown(ev, 'tool');
          gapKeys.push('unmapped_tool');
        }
      } else {
        pushUnknown(ev, 'tool');
      }

      pushUnknown(ev, 'args');

      if (typeof block.attempt === 'number' && Number.isInteger(block.attempt) && block.attempt > 0) {
        ev.attempt = block.attempt;
      }
      const rawRetryOf = firstString(block.retryOfCallId, block.retry_of, block.retryOf);
      if (rawRetryOf) {
        ev.retry_of = opaqueId('call', req.input.producer, rawRetryOf);
      }

      out.push({ event: ev, gapKeys: gapKeys.length > 0 ? gapKeys : undefined });

      const childSessionId = firstString(block.childSessionId, block.spawnedSessionId);
      const childSessionKey = firstString(block.childSessionKey, block.spawnedSessionKey);
      const childRunId = nonEmptyString(block.childRunId);
      if (childSessionId || childSessionKey || childRunId) {
        const del = eventBase(req, 'delegation', nativeKey + ':delegation');
        del.occurred_at = occurredAt;
        if (!occurredAt) pushUnknown(del, 'occurred_at');
        del.status = 'pending';
        del.parent_run_id = baseRunHandle;
        del.run_id = childRunId ? opaqueId('run', req.input.producer, childRunId) : null;
        del.session_id = childSessionId ? opaqueId('session', req.input.producer, childSessionId) : null;
        if (childSessionKey) del.worker_id = opaqueId('worker', req.input.producer, childSessionKey);
        del.call_id = callId;
        del.parent_event_id = ev.event_id;
        if (turnId) del.turn_id = turnId;
        del.runtime = 'openclaw';
        out.push({ event: del });
      }
    } else if (bType === 'toolResult' || bType === 'tool_result') {
      out.push(...buildToolResultCandidates(ctx, entryKey, parentEventId, turnId, occurredAt, block, i, effectiveModel));
    }
  }

  if (out.length === 0) {
    const stopReason = nonEmptyString(msg.stopReason);
    if (stopReason === 'error' || stopReason === 'aborted') {
      const ev = eventBase(req, 'run', 'oc-file:' + physSession + ':g' + ctx.generation + ':e:' + entryKey + ':stop');
      const gapKeys: string[] = [];
      if (unmappedMsgModel) gapKeys.push('unmapped_model');
      ev.occurred_at = occurredAt;
      if (!occurredAt) pushUnknown(ev, 'occurred_at');
      ev.status = stopReason === 'aborted' ? 'cancelled' : 'error';
      ev.run_id = baseRunHandle;
      ev.session_id = sessionHandle;
      if (baseWorkerHandle) ev.worker_id = baseWorkerHandle;
      if (turnId) ev.turn_id = turnId;
      if (parentEventId) ev.parent_event_id = parentEventId;
      ev.parent_run_id = null;
      if (effectiveModel) ev.model = effectiveModel;
      ev.runtime = 'openclaw';
      const rawErr = firstString(msg.errorCode, msg.error_code);
      if (rawErr) {
        const mapped = mapErrorCode(rawErr, dict);
        if (mapped) ev.error_code = mapped;
        else {
          pushUnknown(ev, 'error_code');
          gapKeys.push('unmapped_error_code');
        }
      }
      out.push({ event: ev, gapKeys: gapKeys.length > 0 ? gapKeys : undefined });
    }
  }

  return { candidates: out, entryId: rawEntryId };
}

export async function readOpenClawFile(req: EpisodeRead, nowFn: () => number = Date.now): Promise<EpisodeSlice> {
  const dict = buildDictionarySet(req.dictionary);
  const cursor = parseFileCursor(req.cursor, dict);
  const gaps: Record<string, number> = {};

  const filePath = nonEmptyString(req.input.path);
  if (!filePath) {
    addGap(gaps, 'missing_path');
    return { events: [], cursor: serializeFileCursor(cursor), gaps, bytes: 0, more: false, retry: 'invalid_input' };
  }

  if (isOpenclawCheckpointFile(filePath) || isOpenclawSkippedArtifact(filePath)) {
    addGap(gaps, 'skipped_checkpoint_or_artifact');
    return { events: [], cursor: serializeFileCursor(cursor), gaps, bytes: 0, more: false };
  }

  if (cursor.held) {
    addGap(gaps, 'generation_held');
    return { events: [], cursor: serializeFileCursor(cursor), gaps, bytes: 0, more: false, retry: 'generation_changed' };
  }

  const opened = await openByteSource(filePath);
  if (!opened.source) {
    if (opened.errorGap) addGap(gaps, opened.errorGap);
    return { events: [], cursor: serializeFileCursor(cursor), gaps, bytes: 0, more: false, retry: opened.errorRetry ?? 'failed' };
  }

  const source = opened.source;
  try {
    const sinceMs = parseIsoMs(req.since);
    const untilMs = parseIsoMs(req.until);
    if (!cursor.fenceAt && sinceMs !== null) {
      cursor.fenceAt = new Date(sinceMs).toISOString();
    }
    const fenceMs = parseIsoMs(cursor.fenceAt) ?? sinceMs;

    const header = inspectHeader(source);
    if (source.size === 0) {
      return { events: [], cursor: serializeFileCursor(cursor), gaps, bytes: 0, more: false };
    }

    if (cursor.offset > 0 && !cursor.discardingOversized) {
      const sameHeader = Boolean(cursor.headerHash && header.hash === cursor.headerHash);
      const anchorOk = Boolean(
        sameHeader &&
        cursor.anchorHash &&
        cursor.anchorLen &&
        cursor.offset <= source.size &&
        sha256Hex(source.readSlice(cursor.offset - cursor.anchorLen, cursor.anchorLen), 32) === cursor.anchorHash,
      );

      if (!anchorOk) {
        let recovered = false;
        if (sameHeader && cursor.anchorHash && cursor.anchorLen) {
          const rewound = rescanAnchor(source, cursor.offset, cursor.anchorHash, cursor.anchorLen);
          if (rewound !== null) {
            cursor.offset = rewound;
            cursor.blockOffset = 0;
            cursor.inodeHash = source.inodeHash;
            const newAnchor = computeLineAnchor(source, cursor.offset);
            cursor.anchorHash = newAnchor.anchorHash;
            cursor.anchorLen = newAnchor.anchorLen;
            addGap(gaps, 'anchor_rewound');
            recovered = true;
          }
        }

        if (!recovered) {
          const isHeaderChange = !sameHeader || (cursor.inodeHash !== undefined && cursor.inodeHash !== source.inodeHash);
          const forwardEnough =
            header.valid &&
            header.timestampMs !== null &&
            (fenceMs === null || header.timestampMs >= fenceMs) &&
            (cursor.lastOccurredMs === undefined || header.timestampMs >= cursor.lastOccurredMs);

          if (isHeaderChange && forwardEnough) {
            cursor.generation += 1;
            cursor.offset = 0;
            cursor.line = 0;
            cursor.blockOffset = 0;
            cursor.discardingOversized = false;
            cursor.oversizedCounted = false;
            cursor.activeModel = undefined;
            cursor.recentEntries = undefined;
            cursor.headerHash = header.hash;
            cursor.inodeHash = source.inodeHash;
            cursor.sessionHash = header.sessionId ? sha256Hex(header.sessionId, 32) : undefined;
            cursor.anchorHash = undefined;
            cursor.anchorLen = undefined;
            cursor.pendingRestart = true;
            recovered = true;
          }
        }

        if (!recovered) {
          cursor.held = true;
          addGap(gaps, 'unprovable_generation');
          return {
            events: [],
            cursor: serializeFileCursor(cursor),
            gaps,
            bytes: 0,
            more: false,
            retry: 'generation_changed',
          };
        }
      }
    } else if (cursor.offset === 0 && !cursor.headerHash) {
      cursor.headerHash = header.hash;
      cursor.inodeHash = source.inodeHash;
      if (header.sessionId) cursor.sessionHash = sha256Hex(header.sessionId, 32);
    }

    const maxBytes = req.maxBytes > 0 ? Math.min(req.maxBytes, OPENCLAW_DEFAULT_MAX_BYTES) : OPENCLAW_DEFAULT_MAX_BYTES;
    const maxEvents = req.maxEvents > 0 ? req.maxEvents : OPENCLAW_DEFAULT_MAX_EVENTS;
    const lineLimit = Math.min(OPENCLAW_FILE_MAX_RECORD_BYTES, maxBytes);

    const physSession = header.sessionId ?? cursor.sessionHash ?? ('gen-' + String(cursor.generation));
    const sessionHandle = resolveRootSessionId(req, header.sessionId, cursor.generation > 0);
    const baseRunHandle = resolveRootRunId(req, header.runId);
    const baseWorkerHandle = resolveRootWorkerId(req, header.workerId);

    const entryMap = new Map<string, string>(cursor.recentEntries ?? []);
    const events: EpisodeEvent[] = [];
    let bytesRead = 0;

    if (cursor.pendingRestart && events.length < maxEvents) {
      const restartEv = eventBase(req, 'restart', 'oc-file:' + physSession + ':g' + cursor.generation + ':rotation');
      restartEv.occurred_at = header.timestampIso;
      if (!header.timestampIso) pushUnknown(restartEv, 'occurred_at');
      restartEv.status = 'ok';
      restartEv.run_id = baseRunHandle;
      restartEv.session_id = sessionHandle;
      if (baseWorkerHandle) restartEv.worker_id = baseWorkerHandle;
      restartEv.parent_run_id = null;
      restartEv.runtime = 'openclaw';
      cursor.seq += 1;
      restartEv.seq = cursor.seq;
      events.push(restartEv);
      cursor.pendingRestart = false;
      if (events.length >= maxEvents) {
        return {
          events,
          cursor: serializeFileCursor(cursor),
          gaps,
          bytes: bytesRead,
          more: cursor.offset < source.size,
        };
      }
    }

    const ctx: MapContext = {
      req,
      dict,
      physSession,
      sessionHandle,
      baseRunHandle,
      baseWorkerHandle,
      generation: cursor.generation,
      cursor,
      entryMap,
      gaps,
    };

    if (cursor.discardingOversized && cursor.offset < source.size) {
      const budget = Math.max(1, maxBytes - bytesRead);
      const chunk = source.readSlice(cursor.offset, budget);
      bytesRead += chunk.length;
      const nl = chunk.indexOf(0x0a);
      if (nl >= 0) {
        cursor.offset += nl + 1;
        cursor.line += 1;
        cursor.blockOffset = 0;
        cursor.discardingOversized = false;
        cursor.oversizedCounted = false;
        const anc = computeLineAnchor(source, cursor.offset);
        cursor.anchorHash = anc.anchorHash;
        cursor.anchorLen = anc.anchorLen;
      } else {
        cursor.offset += chunk.length;
        return {
          events,
          cursor: serializeFileCursor(cursor),
          gaps,
          bytes: bytesRead,
          more: cursor.offset < source.size,
        };
      }
    }

    while (cursor.offset < source.size && events.length < maxEvents && bytesRead < maxBytes) {
      if (req.deadline > 0 && nowFn() >= req.deadline) {
        return {
          events,
          cursor: serializeFileCursor(cursor),
          gaps,
          bytes: bytesRead,
          more: true,
        };
      }

      const remainingBudget = maxBytes - bytesRead;
      if (remainingBudget <= 0) break;

      const chunk = source.readSlice(cursor.offset, remainingBudget);
      if (chunk.length === 0) break;
      bytesRead += chunk.length;

      let pos = 0;
      let stoppedEarly = false;

      while (pos < chunk.length && events.length < maxEvents) {
        const nl = chunk.indexOf(0x0a, pos);
        if (nl < 0) {
          const tailLen = chunk.length - pos;
          const reachedEof = cursor.offset + tailLen >= source.size;

          if ((!reachedEof && tailLen >= lineLimit) || tailLen > OPENCLAW_FILE_MAX_RECORD_BYTES) {
            if (!cursor.oversizedCounted) {
              addGap(gaps, 'oversized_record');
              cursor.oversizedCounted = true;
            }
            cursor.discardingOversized = true;
            cursor.offset += tailLen;
            cursor.blockOffset = 0;
            stoppedEarly = true;
            break;
          }

          if (!reachedEof || req.live) {
            stoppedEarly = true;
            break;
          }

          const rawLine = chunk.subarray(pos).toString('utf8').trim();
          if (!rawLine) {
            cursor.offset += tailLen;
            pos = chunk.length;
            break;
          }
          let parsedObj: Record<string, unknown> | null = null;
          try {
            parsedObj = asRecord(JSON.parse(rawLine));
          } catch {
            addGap(gaps, 'partial_line');
            stoppedEarly = true;
            break;
          }
          if (!parsedObj) {
            addGap(gaps, 'malformed_line');
            cursor.offset += tailLen;
            cursor.line += 1;
            cursor.blockOffset = 0;
            pos = chunk.length;
            break;
          }

          const mapped = mapRawOpenClawEntry(parsedObj, cursor.line, ctx);
          const filtered = filterCandidatesByTime(mapped.candidates, sinceMs, untilMs, req.live, cursor);
          const room = maxEvents - events.length;
          const sliceOut = filtered.slice(cursor.blockOffset, cursor.blockOffset + room);
          for (const item of sliceOut) {
            cursor.seq += 1;
            item.event.seq = cursor.seq;
            events.push(item.event);
            if (item.gapKeys) for (const k of item.gapKeys) addGap(gaps, k);
            recordEntryEvent(mapped.entryId, item.event.event_id, entryMap, cursor);
          }
          if (cursor.blockOffset + sliceOut.length < filtered.length) {
            cursor.blockOffset += sliceOut.length;
            stoppedEarly = true;
            break;
          }
          cursor.offset += tailLen;
          cursor.line += 1;
          cursor.blockOffset = 0;
          const anc = computeLineAnchor(source, cursor.offset);
          cursor.anchorHash = anc.anchorHash;
          cursor.anchorLen = anc.anchorLen;
          pos = chunk.length;
          break;
        }

        const lineByteLen = nl - pos + 1;
        if (lineByteLen > OPENCLAW_FILE_MAX_RECORD_BYTES) {
          addGap(gaps, 'oversized_record');
          cursor.offset += lineByteLen;
          cursor.line += 1;
          cursor.blockOffset = 0;
          const anc = computeLineAnchor(source, cursor.offset);
          cursor.anchorHash = anc.anchorHash;
          cursor.anchorLen = anc.anchorLen;
          pos = nl + 1;
          continue;
        }

        const text = chunk.subarray(pos, nl).toString('utf8').trim();
        if (!text) {
          cursor.offset += lineByteLen;
          cursor.line += 1;
          cursor.blockOffset = 0;
          const anc = computeLineAnchor(source, cursor.offset);
          cursor.anchorHash = anc.anchorHash;
          cursor.anchorLen = anc.anchorLen;
          pos = nl + 1;
          continue;
        }

        let parsedObj: Record<string, unknown> | null = null;
        try {
          parsedObj = asRecord(JSON.parse(text));
        } catch {
          addGap(gaps, 'malformed_line');
          cursor.offset += lineByteLen;
          cursor.line += 1;
          cursor.blockOffset = 0;
          const anc = computeLineAnchor(source, cursor.offset);
          cursor.anchorHash = anc.anchorHash;
          cursor.anchorLen = anc.anchorLen;
          pos = nl + 1;
          continue;
        }

        if (!parsedObj) {
          addGap(gaps, 'malformed_line');
          cursor.offset += lineByteLen;
          cursor.line += 1;
          cursor.blockOffset = 0;
          const anc = computeLineAnchor(source, cursor.offset);
          cursor.anchorHash = anc.anchorHash;
          cursor.anchorLen = anc.anchorLen;
          pos = nl + 1;
          continue;
        }

        const mapped = mapRawOpenClawEntry(parsedObj, cursor.line, ctx);
        const filtered = filterCandidatesByTime(mapped.candidates, sinceMs, untilMs, req.live, cursor);
        const room = maxEvents - events.length;

        if (cursor.blockOffset === 0 && filtered.length > room && events.length > 0) {
          stoppedEarly = true;
          break;
        }

        const sliceOut = filtered.slice(cursor.blockOffset, cursor.blockOffset + room);
        for (const item of sliceOut) {
          cursor.seq += 1;
          item.event.seq = cursor.seq;
          events.push(item.event);
          if (item.gapKeys) for (const k of item.gapKeys) addGap(gaps, k);
          recordEntryEvent(mapped.entryId, item.event.event_id, entryMap, cursor);
        }

        if (cursor.blockOffset + sliceOut.length < filtered.length) {
          cursor.blockOffset += sliceOut.length;
          stoppedEarly = true;
          break;
        }

        cursor.offset += lineByteLen;
        cursor.line += 1;
        cursor.blockOffset = 0;
        const anc = computeLineAnchor(source, cursor.offset);
        cursor.anchorHash = anc.anchorHash;
        cursor.anchorLen = anc.anchorLen;
        pos = nl + 1;
      }

      if (stoppedEarly) break;
    }

    let more = false;
    if (cursor.discardingOversized || cursor.pendingRestart || cursor.blockOffset > 0) {
      more = true;
    } else if (cursor.offset < source.size) {
      if (events.length >= maxEvents || bytesRead >= maxBytes) {
        more = true;
      } else {
        const rem = source.readSlice(cursor.offset, Math.min(source.size - cursor.offset, 4096));
        more = rem.indexOf(0x0a) >= 0;
      }
    }

    return {
      events,
      cursor: serializeFileCursor(cursor),
      gaps,
      bytes: bytesRead,
      more,
    };
  } finally {
    source.close();
  }
}

function filterCandidatesByTime(
  candidates: MappedCandidate[],
  sinceMs: number | null,
  untilMs: number | null,
  live: boolean,
  cursor: OpenClawFileCursor,
): MappedCandidate[] {
  const out: MappedCandidate[] = [];
  for (const item of candidates) {
    const ms = item.event.occurred_at ? Date.parse(item.event.occurred_at) : null;
    if (ms !== null && Number.isFinite(ms)) {
      if (cursor.lastOccurredMs === undefined || ms > cursor.lastOccurredMs) {
        cursor.lastOccurredMs = ms;
      }
      if (sinceMs !== null && ms < sinceMs) continue;
      if (untilMs !== null && ms > untilMs) continue;
      cursor.fenced = true;
      out.push(item);
    } else {
      if (live && sinceMs !== null && !cursor.fenced) continue;
      out.push(item);
    }
  }
  return out;
}
