import { extname } from 'node:path';
import { eventBase, opaqueId } from './identity.ts';
import type { EpisodeEvent, EpisodeRead, EpisodeSlice, EpisodeStatus } from './types.ts';
import {
  addGap,
  checkFileGeneration,
  finalizeEvent,
  inTimeWindow,
  isDeadlineReached,
  isRecord,
  jsonDepthExceeds,
  MAX_ENVELOPE_JSON_DEPTH,
  MAX_JSON_DEPTH,
  MAX_RECORD_BYTES,
  nonEmptyString,
  normalizeUtcTimestamp,
  readBoundedSlice,
  recordCommittedCall,
  resolvePinnedRun,
  resolvePinnedSession,
  resolvePinnedWorker,
  runWorkerTargets,
  type FileCursorState,
  type FileReadContext,
  type FileReadOutcome,
  type WorkerCursor,
} from './worker-common.ts';

const CAPY_STATUS_MAP: Record<string, EpisodeStatus> = {
  working: 'running',
  waiting: 'waiting',
  idle: 'ok',
  done: 'completed',
  failed: 'failed',
  archived: 'abandoned',
};

const CAPY_SSE_ERROR_CODES = new Set(['unauthorized', 'forbidden', 'stream_unavailable', 'internal']);
const CAPY_SENDER_RELATIONS = new Set(['parent', 'ancestor', 'captain', 'peer']);
const CONTENT_SHA_RE = /^(?:sha256:)?([0-9a-f]{40}|[0-9a-f]{64})$/i;

function mapCapyStatus(
  rawStatus: unknown,
  archived: boolean,
  gaps: Record<string, number>,
): { status: EpisodeStatus; unmapped: boolean } {
  const s = nonEmptyString(rawStatus);
  if (!s || !Object.hasOwn(CAPY_STATUS_MAP, s)) {
    addGap(gaps, 'unmapped_status');
    return { status: 'unknown', unmapped: true };
  }
  const mapped = CAPY_STATUS_MAP[s]!;
  if (archived && (mapped === 'running' || mapped === 'waiting' || mapped === 'ok')) {
    return { status: 'abandoned', unmapped: false };
  }
  return { status: mapped, unmapped: false };
}

function mapSubagentItem(
  req: EpisodeRead,
  item: Record<string, unknown>,
  gaps: Record<string, number>,
): EpisodeEvent[] {
  const id = nonEmptyString(item.id);
  const threadId = nonEmptyString(item.threadId);
  const parentId = nonEmptyString(item.parentId);
  const pathStr = nonEmptyString(item.subagentPath) ?? nonEmptyString(item.taskPath);
  if (!id || !threadId || !parentId || !pathStr) {
    addGap(gaps, 'malformed_record');
    return [];
  }
  if (req.input.project_id) {
    const proj = nonEmptyString(item.projectId);
    if (proj !== req.input.project_id) {
      addGap(gaps, 'context_mismatch');
      return [];
    }
  }
  if (req.input.session_key && threadId !== req.input.session_key && id !== req.input.session_key) {
    addGap(gaps, 'context_mismatch');
    return [];
  }

  const producer = req.input.producer;
  const sessionId = resolvePinnedSession(req, threadId);
  const isPinnedSelf = req.input.session_key === id;
  const subRunId = isPinnedSelf && req.input.run_id ? req.input.run_id : opaqueId('run', producer, id);
  const parentRunId =
    parentId === threadId
      ? req.input.run_id && !isPinnedSelf
        ? req.input.run_id
        : opaqueId('run', producer, threadId)
      : opaqueId('run', producer, parentId);
  const subWorkerId = isPinnedSelf && req.input.worker_id ? req.input.worker_id : opaqueId('worker', producer, id);
  const taskId = opaqueId('task', producer, id);
  const archived = item.archived === true;

  const createdIso = normalizeUtcTimestamp(item.createdAt);
  const updatedIso =
    normalizeUtcTimestamp(item.updatedAt) ?? normalizeUtcTimestamp(item.lastActivityAt) ?? createdIso;

  const del = eventBase(req, 'delegation', 'capy:subagent:delegation:' + id);
  del.occurred_at = createdIso;
  del.status = 'ok';
  del.run_id = subRunId;
  del.parent_run_id = parentRunId;
  del.session_id = sessionId;
  del.task_id = taskId;
  del.worker_id = subWorkerId;
  del.runtime = 'capy';
  if (parentId !== threadId) {
    del.parent_event_id = eventBase(req, 'delegation', 'capy:subagent:delegation:' + parentId).event_id;
  }
  del.unknown_fields = ['args', 'error_code', 'reason', 'task_verified_ok'];
  if (createdIso === null) del.unknown_fields.push('occurred_at');

  const { status, unmapped } = mapCapyStatus(item.status, archived, gaps);
  const runEv = eventBase(
    req,
    'run',
    'capy:subagent:status:' + id + ':' + status + ':' + (archived ? '1' : '0') + ':' + (updatedIso ?? 'null'),
  );
  runEv.occurred_at = updatedIso;
  runEv.status = status;
  runEv.run_id = subRunId;
  runEv.parent_run_id = parentRunId;
  runEv.parent_event_id = del.event_id;
  runEv.session_id = sessionId;
  runEv.task_id = taskId;
  runEv.worker_id = subWorkerId;
  runEv.runtime = 'capy';
  runEv.unknown_fields = ['error_code', 'reason', 'task_verified_ok'];
  if (updatedIso === null) runEv.unknown_fields.push('occurred_at');
  if (unmapped) runEv.unknown_fields.push('status');

  const out: EpisodeEvent[] = [];
  const fDel = finalizeEvent(del, gaps);
  if (fDel) out.push(fDel);
  const fRun = finalizeEvent(runEv, gaps);
  if (fRun) out.push(fRun);
  return out;
}

function mapCapyToolMessage(
  req: EpisodeRead,
  msg: Record<string, unknown>,
  id: string,
  dict: Set<string>,
  gaps: Record<string, number>,
  createdIso: string | null,
  sessionId: string | null,
  runId: string | null,
  workerId: string | null,
  mappedModel: string | undefined,
  unmappedModel: boolean,
): EpisodeEvent[] {
  const producer = req.input.producer;
  const rawCallId = nonEmptyString(msg.callId) ?? id;
  const calls = Array.isArray(msg.calls) ? msg.calls : null;
  const out: EpisodeEvent[] = [];

  if (calls && calls.length > 0) {
    for (let i = 0; i < calls.length; i++) {
      const entry = calls[i];
      if (!isRecord(entry)) {
        addGap(gaps, 'malformed_record');
        continue;
      }
      const nativeId = calls.length === 1 ? 'capy:msg:tool:' + rawCallId : 'capy:msg:tool:' + rawCallId + ':call:' + i;
      const callKey = calls.length === 1 ? rawCallId : rawCallId + '#' + i;
      const ev = eventBase(req, 'tool_call', nativeId);
      ev.occurred_at = createdIso;
      ev.status = 'unknown';
      ev.run_id = runId;
      ev.session_id = sessionId;
      ev.worker_id = workerId;
      ev.call_id = opaqueId('call', producer, callKey);
      ev.runtime = 'capy';
      if (mappedModel) ev.model = mappedModel;
      ev.unknown_fields = ['args', 'error_code', 'reason', 'task_verified_ok', 'tool_exit_ok'];
      if (createdIso === null) ev.unknown_fields.push('occurred_at');
      if (unmappedModel) ev.unknown_fields.push('model');

      const rawTool = nonEmptyString(entry.tool);
      if (rawTool && dict.has(rawTool)) {
        ev.tool = rawTool;
      } else {
        ev.unknown_fields.push('tool');
        addGap(gaps, rawTool ? 'unmapped_tool' : 'missing_tool');
      }

      const dur = entry.durationMs;
      if (typeof dur === 'number' && Number.isFinite(dur) && dur >= 0) {
        ev.duration_ms = Math.round(dur);
      } else {
        ev.unknown_fields.push('duration_ms');
        addGap(gaps, 'invalid_duration');
      }

      const finalized = finalizeEvent(ev, gaps);
      if (finalized) out.push(finalized);
    }
    return out;
  }

  const ev = eventBase(req, 'tool_call', 'capy:msg:tool:' + rawCallId);
  ev.occurred_at = createdIso;
  ev.status = 'unknown';
  ev.run_id = runId;
  ev.session_id = sessionId;
  ev.worker_id = workerId;
  ev.call_id = opaqueId('call', producer, rawCallId);
  ev.runtime = 'capy';
  if (mappedModel) ev.model = mappedModel;
  ev.unknown_fields = ['args', 'duration_ms', 'error_code', 'reason', 'task_verified_ok', 'tool_exit_ok'];
  if (createdIso === null) ev.unknown_fields.push('occurred_at');
  if (unmappedModel) ev.unknown_fields.push('model');

  const rawTool = nonEmptyString(msg.tool);
  if (rawTool && dict.has(rawTool)) {
    ev.tool = rawTool;
  } else {
    ev.unknown_fields.push('tool');
    addGap(gaps, rawTool ? 'unmapped_tool' : 'missing_tool');
  }
  const finalized = finalizeEvent(ev, gaps);
  if (finalized) out.push(finalized);
  return out;
}

interface ResolvedCapyIds {
  sessionId: string | null;
  runId: string | null;
  workerId: string | null;
}

function mapCapyMessage(
  req: EpisodeRead,
  msg: Record<string, unknown>,
  dict: Set<string>,
  gaps: Record<string, number>,
  rawThreadId: string | null,
  resolvedIds?: ResolvedCapyIds,
): EpisodeEvent[] {
  const id = nonEmptyString(msg.id);
  const source = nonEmptyString(msg.source);
  if (!id || !source) {
    addGap(gaps, 'malformed_record');
    return [];
  }

  const producer = req.input.producer;
  const createdIso = normalizeUtcTimestamp(msg.createdAt);
  const sessionId = resolvedIds ? resolvedIds.sessionId : resolvePinnedSession(req, rawThreadId);
  const runId = resolvedIds ? resolvedIds.runId : resolvePinnedRun(req, rawThreadId);
  const workerId = resolvedIds ? resolvedIds.workerId : resolvePinnedWorker(req, rawThreadId);
  const rawModel = nonEmptyString(msg.model);
  let mappedModel: string | undefined;
  let unmappedModel = false;
  if (rawModel) {
    if (dict.has(rawModel)) {
      mappedModel = rawModel;
    } else {
      unmappedModel = true;
      addGap(gaps, 'unmapped_model');
    }
  }

  if (source === 'tool') {
    return mapCapyToolMessage(
      req,
      msg,
      id,
      dict,
      gaps,
      createdIso,
      sessionId,
      runId,
      workerId,
      mappedModel,
      unmappedModel,
    );
  }

  const out: EpisodeEvent[] = [];

  if (source === 'assistant') {
    const rawCallId = nonEmptyString(msg.callId);
    const ev = eventBase(req, 'run', 'capy:msg:assistant:' + id);
    ev.occurred_at = createdIso;
    ev.run_id = runId;
    ev.session_id = sessionId;
    ev.worker_id = workerId;
    ev.turn_id = opaqueId('turn', producer, rawCallId ?? id);
    if (rawCallId) ev.call_id = opaqueId('call', producer, rawCallId);
    ev.runtime = 'capy';
    if (mappedModel) ev.model = mappedModel;
    const fb = isRecord(msg.feedbackRequest) ? nonEmptyString(msg.feedbackRequest.state) : null;
    ev.status = fb === 'proposed' ? 'waiting' : 'ok';
    ev.unknown_fields = ['error_code', 'reason', 'task_verified_ok'];
    if (createdIso === null) ev.unknown_fields.push('occurred_at');
    if (unmappedModel) ev.unknown_fields.push('model');

    const finalized = finalizeEvent(ev, gaps);
    if (finalized) {
      out.push(finalized);
      if (Array.isArray(msg.attachments)) {
        for (let i = 0; i < msg.attachments.length; i++) {
          const att = msg.attachments[i];
          if (!isRecord(att) || !isRecord(att.file)) continue;
          const fileId = nonEmptyString(att.file.fileId);
          const rawSha = nonEmptyString(att.file.contentSha);
          const shaMatch = rawSha ? CONTENT_SHA_RE.exec(rawSha) : null;
          if (!fileId || !shaMatch) continue;
          const contentSha = shaMatch[1]!.toLowerCase();
          const art = eventBase(req, 'artifact', 'capy:msg:artifact:' + id + ':' + fileId);
          art.occurred_at = createdIso;
          art.status = 'ok';
          art.run_id = runId;
          art.session_id = sessionId;
          art.worker_id = workerId;
          art.parent_event_id = finalized.event_id;
          art.artifact_ref = opaqueId('artifact', producer, fileId);
          art.artifact_hash = contentSha;
          art.runtime = 'capy';
          if (createdIso === null) art.unknown_fields.push('occurred_at');
          const fArt = finalizeEvent(art, gaps);
          if (fArt) out.push(fArt);
        }
      }
    }
    return out;
  }

  if (source === 'user') {
    if (isRecord(msg.sender)) {
      const senderId = nonEmptyString(msg.sender.id);
      const relation = nonEmptyString(msg.sender.relation);
      if (senderId && relation && CAPY_SENDER_RELATIONS.has(relation)) {
        const ev = eventBase(req, 'handoff', 'capy:msg:handoff:' + id);
        ev.occurred_at = createdIso;
        ev.status = 'ok';
        ev.run_id = runId;
        ev.parent_run_id = opaqueId('run', producer, senderId);
        ev.session_id = sessionId;
        ev.worker_id = workerId;
        ev.runtime = 'capy';
        ev.unknown_fields = ['args', 'error_code', 'reason', 'task_verified_ok'];
        if (createdIso === null) ev.unknown_fields.push('occurred_at');
        const finalized = finalizeEvent(ev, gaps);
        if (finalized) out.push(finalized);
      }
    }
    return out;
  }

  addGap(gaps, 'unsupported_message_source');
  return out;
}

function isSseFile(filePath: string, reqFormat: string | undefined, headSample: string): boolean {
  if (reqFormat === 'capy-sse' || reqFormat === 'sse') return true;
  const ext = extname(filePath).toLowerCase();
  if (ext === '.sse' || ext === '.events') return true;
  const trimmed = headSample.trimStart();
  return (
    trimmed.startsWith('event:') ||
    trimmed.startsWith('id:') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('retry:') ||
    trimmed.startsWith(':')
  );
}

interface ParsedSseFrame {
  event: string;
  id: string | null;
  data: string;
  endByteOffset: number;
}

function findSseSeparator(buf: Buffer, from: number): { idx: number; len: number } | null {
  const len = buf.length;
  for (let i = from; i < len - 1; i++) {
    if (buf[i] === 0x0a && buf[i + 1] === 0x0a) return { idx: i, len: 2 };
    if (
      i + 3 < len &&
      buf[i] === 0x0d &&
      buf[i + 1] === 0x0a &&
      buf[i + 2] === 0x0d &&
      buf[i + 3] === 0x0a
    ) {
      return { idx: i, len: 4 };
    }
  }
  return null;
}

function sseTailOverlap(buf: Buffer): number {
  let back = 0;
  while (back < 3 && back < buf.length - 1) {
    const b = buf[buf.length - 1 - back];
    if (b === 0x0a || b === 0x0d) back++;
    else break;
  }
  return back;
}

function extractSseFrames(
  buf: Buffer,
  baseOffset: number,
  eof: boolean,
  live: boolean,
  gaps: Record<string, number>,
  initialDiscarding = false,
): { frames: ParsedSseFrame[]; nextOffset: number; discardingOversized: boolean } {
  const frames: ParsedSseFrame[] = [];
  let pos = 0;
  const len = buf.length;
  let discarding = initialDiscarding;

  if (discarding) {
    const sep = findSseSeparator(buf, 0);
    if (!sep) {
      if (eof && !live) return { frames, nextOffset: baseOffset + len, discardingOversized: false };
      const overlap = eof ? 0 : sseTailOverlap(buf);
      return { frames, nextOffset: baseOffset + len - overlap, discardingOversized: true };
    }
    pos = sep.idx + sep.len;
    discarding = false;
  }

  while (pos < len) {
    const sep = findSseSeparator(buf, pos);
    const sepIdx = sep ? sep.idx : -1;
    const sepLen = sep ? sep.len : 0;

    if (sepIdx === -1) {
      const remaining = len - pos;
      if (remaining > MAX_RECORD_BYTES) {
        addGap(gaps, 'oversized_record');
        if (eof && !live) return { frames, nextOffset: baseOffset + len, discardingOversized: false };
        const overlap = eof ? 0 : sseTailOverlap(buf);
        return { frames, nextOffset: baseOffset + len - overlap, discardingOversized: true };
      }
      const trailing = buf.subarray(pos).toString('utf8').trim();
      if (trailing.length === 0) {
        return { frames, nextOffset: baseOffset + len, discardingOversized: false };
      }
      if (eof && !live) {
        addGap(gaps, 'truncated_frame');
        return { frames, nextOffset: baseOffset + len, discardingOversized: false };
      }
      return { frames, nextOffset: baseOffset + pos, discardingOversized: false };
    }

    const frameBytes = sepIdx - pos;
    const frameEnd = sepIdx + sepLen;
    if (frameBytes > MAX_RECORD_BYTES) {
      addGap(gaps, 'oversized_record');
      pos = frameEnd;
      continue;
    }

    const rawBlock = buf.subarray(pos, sepIdx).toString('utf8');
    pos = frameEnd;

    let eventName = 'message';
    let frameId: string | null = null;
    const dataLines: string[] = [];
    for (const rawLine of rawBlock.split(/\r?\n/)) {
      if (rawLine.length === 0 || rawLine.startsWith(':')) continue;
      const colon = rawLine.indexOf(':');
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
      let val = colon === -1 ? '' : rawLine.slice(colon + 1);
      if (val.startsWith(' ')) val = val.slice(1);
      if (field === 'event') eventName = val;
      else if (field === 'id') frameId = val;
      else if (field === 'data') dataLines.push(val);
    }
    if (dataLines.length > 0) {
      frames.push({
        event: eventName,
        id: frameId,
        data: dataLines.join('\n'),
        endByteOffset: baseOffset + frameEnd,
      });
    }
  }

  return { frames, nextOffset: baseOffset + pos, discardingOversized: false };
}

interface SseStreamState {
  turnOrdinal: number;
  runOrdinal: number;
  openTurnOrdinal: number | undefined;
  lastEventId: string | undefined;
  lastStatus: string | undefined;
  streamDone: boolean;
  activeSessionId: string | undefined;
  activeRunId: string | undefined;
  activeWorkerId: string | undefined;
  committedCalls: Set<string>;
  newlyCommittedCalls: string[];
  pendingTools: Map<string, { event: EpisodeEvent; turnOrdinal: number; endOffset: number }>;
  pendingTurn: { ordinal: number; event: EpisodeEvent; endOffset: number } | null;
  resolved: Array<{ event: EpisodeEvent; endOffset: number }>;
}

function resolveSseSession(req: EpisodeRead, state: SseStreamState): string | null {
  if (req.input.session_id) return req.input.session_id;
  if (state.activeSessionId) return state.activeSessionId;
  return resolvePinnedSession(req, null);
}

function resolveSseRun(req: EpisodeRead, state: SseStreamState): string | null {
  if (req.input.run_id) return req.input.run_id;
  if (state.activeRunId) return state.activeRunId;
  return resolvePinnedRun(req, null);
}

function resolveSseWorker(req: EpisodeRead, state: SseStreamState): string | null {
  if (req.input.worker_id) return req.input.worker_id;
  if (state.activeWorkerId) return state.activeWorkerId;
  return resolvePinnedWorker(req, null);
}

function pushSseEvent(
  state: SseStreamState,
  ev: EpisodeEvent | null,
  endOffset: number,
  sinceMs: number | null,
  untilMs: number | null,
): void {
  if (!ev) return;
  if (!inTimeWindow(ev.occurred_at, sinceMs, untilMs)) return;
  state.resolved.push({ event: ev, endOffset });
}

function flushPendingTurn(
  state: SseStreamState,
  gaps: Record<string, number>,
  sinceMs: number | null,
  untilMs: number | null,
): void {
  if (!state.pendingTurn) return;
  pushSseEvent(state, finalizeEvent(state.pendingTurn.event, gaps), state.pendingTurn.endOffset, sinceMs, untilMs);
  state.pendingTurn = null;
}

function flushPendingTools(
  state: SseStreamState,
  gaps: Record<string, number>,
  sinceMs: number | null,
  untilMs: number | null,
  overrideStatus?: EpisodeStatus,
  onlyTurn?: number,
): void {
  for (const [callKey, entry] of state.pendingTools.entries()) {
    if (onlyTurn !== undefined && entry.turnOrdinal !== onlyTurn) continue;
    if (overrideStatus) entry.event.status = overrideStatus;
    pushSseEvent(state, finalizeEvent(entry.event, gaps), entry.endOffset, sinceMs, untilMs);
    state.pendingTools.delete(callKey);
  }
}

function applySseFrame(
  ctx: FileReadContext,
  dict: Set<string>,
  state: SseStreamState,
  frame: ParsedSseFrame,
): void {
  const { req, fileName, cursor, gaps, sinceMs, untilMs } = ctx;
  const producer = req.input.producer;

  if (frame.event === 'heartbeat') return;
  if (frame.event === 'done') {
    state.streamDone = true;
    flushPendingTools(state, gaps, sinceMs, untilMs);
    flushPendingTurn(state, gaps, sinceMs, untilMs);
    state.openTurnOrdinal = undefined;
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(frame.data);
  } catch {
    addGap(gaps, 'malformed_record');
    return;
  }
  if (!isRecord(payload) || jsonDepthExceeds(payload, MAX_JSON_DEPTH)) {
    addGap(gaps, 'malformed_record');
    return;
  }

  if (frame.event === 'assistant') return;

  if (frame.event === 'status') {
    const threadId = nonEmptyString(payload.threadId);
    const subId = nonEmptyString(payload.subagentId) ?? nonEmptyString(payload.taskId);
    if (threadId && req.input.session_key && threadId !== req.input.session_key) {
      addGap(gaps, 'context_mismatch');
      return;
    }
    if (threadId) {
      state.activeSessionId = opaqueId('session', producer, threadId);
      state.activeRunId = opaqueId('run', producer, threadId);
      state.activeWorkerId = opaqueId('worker', producer, threadId);
    }
    const entityId = subId ?? threadId;
    if (!entityId) {
      addGap(gaps, 'malformed_record');
      return;
    }
    const { status, unmapped } = mapCapyStatus(payload.status, payload.archived === true, gaps);
    const sig = opaqueId('status', producer, entityId, status);
    if (sig === state.lastStatus) return;
    state.lastStatus = sig;

    const ev = eventBase(req, 'run', 'capy:sse:status:' + fileName + ':' + frame.endByteOffset + ':' + status);
    ev.occurred_at = null;
    ev.status = status;
    ev.session_id = resolveSseSession(req, state);
    ev.run_id = subId ? opaqueId('run', producer, subId) : resolveSseRun(req, state);
    ev.worker_id = subId ? opaqueId('worker', producer, subId) : resolveSseWorker(req, state);
    if (subId) ev.task_id = opaqueId('task', producer, subId);
    ev.runtime = 'capy';
    ev.result = { provisional: true };
    ev.unknown_fields = ['error_code', 'occurred_at', 'reason', 'task_verified_ok'];
    if (unmapped) ev.unknown_fields.push('status');
    pushSseEvent(state, finalizeEvent(ev, gaps), frame.endByteOffset, sinceMs, untilMs);
    return;
  }

  if (frame.event === 'subagent' || frame.event === 'task') {
    const childId = nonEmptyString(payload.subagentId) ?? nonEmptyString(payload.taskId);
    if (!childId) {
      addGap(gaps, 'malformed_record');
      return;
    }
    const { status, unmapped } = mapCapyStatus(payload.status, payload.archived === true, gaps);
    const ev = eventBase(req, 'run', 'capy:sse:subagent:' + childId + ':' + frame.endByteOffset + ':' + status);
    ev.occurred_at = null;
    ev.status = status;
    ev.session_id = resolveSseSession(req, state);
    ev.run_id = opaqueId('run', producer, childId);
    ev.parent_run_id = resolveSseRun(req, state);
    ev.task_id = opaqueId('task', producer, childId);
    ev.worker_id = opaqueId('worker', producer, childId);
    ev.runtime = 'capy';
    ev.result = { provisional: true };
    ev.unknown_fields = ['error_code', 'occurred_at', 'reason', 'task_verified_ok'];
    if (unmapped) ev.unknown_fields.push('status');
    pushSseEvent(state, finalizeEvent(ev, gaps), frame.endByteOffset, sinceMs, untilMs);
    return;
  }

  if (frame.event === 'run') {
    const phase = nonEmptyString(payload.phase);
    if (phase === 'start') state.runOrdinal++;
    else if (phase === 'end') {
      flushPendingTools(state, gaps, sinceMs, untilMs);
      flushPendingTurn(state, gaps, sinceMs, untilMs);
      state.openTurnOrdinal = undefined;
    }
    return;
  }

  if (frame.event === 'turn') {
    const phase = nonEmptyString(payload.phase);
    if (phase === 'start') {
      flushPendingTurn(state, gaps, sinceMs, untilMs);
      state.turnOrdinal++;
      state.openTurnOrdinal = state.turnOrdinal;
      const ev = eventBase(req, 'run', 'capy:sse:turn:' + fileName + ':' + state.turnOrdinal);
      ev.occurred_at = null;
      ev.status = 'running';
      ev.session_id = resolveSseSession(req, state);
      ev.run_id = resolveSseRun(req, state);
      ev.worker_id = resolveSseWorker(req, state);
      ev.turn_id = opaqueId('turn', producer, fileName, state.turnOrdinal);
      ev.runtime = 'capy';
      ev.result = { provisional: true };
      ev.unknown_fields = ['error_code', 'occurred_at', 'reason', 'task_verified_ok'];
      state.pendingTurn = { ordinal: state.turnOrdinal, event: ev, endOffset: frame.endByteOffset };
    } else if (phase === 'end') {
      const outcome = nonEmptyString(payload.outcome);
      const ordinal = state.pendingTurn
        ? state.pendingTurn.ordinal
        : (state.openTurnOrdinal ?? ++state.turnOrdinal);
      let status: EpisodeStatus = 'unknown';
      if (outcome === 'settled') status = 'ok';
      else if (outcome === 'aborted') {
        status = 'cancelled';
        flushPendingTools(state, gaps, sinceMs, untilMs, 'cancelled', ordinal);
      } else if (outcome === 'dropped') {
        status = 'unknown';
        addGap(gaps, 'sse_turn_dropped');
      }
      const ev = state.pendingTurn
        ? state.pendingTurn.event
        : eventBase(req, 'run', 'capy:sse:turn:' + fileName + ':' + ordinal);
      ev.occurred_at = null;
      ev.status = status;
      ev.session_id = resolveSseSession(req, state);
      ev.run_id = resolveSseRun(req, state);
      ev.worker_id = resolveSseWorker(req, state);
      ev.turn_id = opaqueId('turn', producer, fileName, ordinal);
      ev.runtime = 'capy';
      delete ev.result;
      ev.unknown_fields = ['error_code', 'occurred_at', 'reason', 'task_verified_ok'];
      state.pendingTurn = null;
      state.openTurnOrdinal = undefined;
      pushSseEvent(state, finalizeEvent(ev, gaps), frame.endByteOffset, sinceMs, untilMs);
    }
    return;
  }

  if (frame.event === 'tool_call') {
    const callId = nonEmptyString(payload.callId);
    if (!callId) {
      addGap(gaps, 'malformed_record');
      return;
    }
    const opaqueCall = opaqueId('call', producer, callId);
    if (state.committedCalls.has(opaqueCall)) return;
    const ev = eventBase(req, 'tool_call', 'capy:msg:tool:' + callId);
    ev.occurred_at = null;
    ev.status = 'pending';
    ev.session_id = resolveSseSession(req, state);
    ev.run_id = resolveSseRun(req, state);
    ev.worker_id = resolveSseWorker(req, state);
    ev.call_id = opaqueCall;
    if (state.turnOrdinal > 0) ev.turn_id = opaqueId('turn', producer, fileName, state.turnOrdinal);
    ev.runtime = 'capy';
    ev.result = { provisional: true };
    ev.unknown_fields = ['args', 'duration_ms', 'error_code', 'occurred_at', 'reason', 'task_verified_ok', 'tool_exit_ok'];
    const rawTool = nonEmptyString(payload.name);
    if (rawTool && dict.has(rawTool)) {
      ev.tool = rawTool;
    } else {
      ev.unknown_fields.push('tool');
      addGap(gaps, rawTool ? 'unmapped_tool' : 'missing_tool');
    }
    state.pendingTools.set(callId, { event: ev, turnOrdinal: state.turnOrdinal, endOffset: frame.endByteOffset });
    return;
  }

  if (frame.event === 'transcript') {
    if (frame.id) {
      state.lastEventId = opaqueId('cursor', producer, frame.id);
    }
    const msgId = nonEmptyString(payload.id);
    const msgCallId = nonEmptyString(payload.callId);
    if (payload.source === 'tool') {
      if (msgId) state.pendingTools.delete(msgId);
      if (msgCallId) state.pendingTools.delete(msgCallId);
      const committedKey = msgCallId ?? msgId;
      if (committedKey) {
        const tok = opaqueId('call', producer, committedKey);
        state.committedCalls.add(tok);
        state.newlyCommittedCalls.push(tok);
      }
    }
    const mapped = mapCapyMessage(req, payload, dict, gaps, null, {
      sessionId: resolveSseSession(req, state),
      runId: resolveSseRun(req, state),
      workerId: resolveSseWorker(req, state),
    });
    for (const ev of mapped) {
      pushSseEvent(state, ev, frame.endByteOffset, sinceMs, untilMs);
    }
    return;
  }

  if (frame.event === 'error') {
    addGap(gaps, 'sse_error');
    const rawCode = nonEmptyString(payload.code);
    const ev = eventBase(req, 'run', 'capy:sse:error:' + fileName + ':' + frame.endByteOffset);
    ev.occurred_at = null;
    ev.status = 'error';
    ev.session_id = resolveSseSession(req, state);
    ev.run_id = resolveSseRun(req, state);
    ev.worker_id = resolveSseWorker(req, state);
    ev.runtime = 'capy';
    ev.unknown_fields = ['occurred_at', 'reason', 'task_verified_ok'];
    if (rawCode && CAPY_SSE_ERROR_CODES.has(rawCode)) {
      ev.error_code = rawCode;
    } else {
      ev.unknown_fields.push('error_code');
    }
    pushSseEvent(state, finalizeEvent(ev, gaps), frame.endByteOffset, sinceMs, untilMs);
    return;
  }

  addGap(gaps, 'unknown_sse_event');
}

function readCapySseFile(ctx: FileReadContext, dict: Set<string>): FileReadOutcome {
  const { req, filePath, st, prevState, cursor, gaps, remainingEvents, remainingBytes, sliceBytesSoFar, sinceMs, untilMs } = ctx;
  const gen = checkFileGeneration(prevState, st, true);
  if (gen === 'generation_changed') {
    addGap(gaps, 'generation_changed');
    return {
      events: [],
      bytesRead: 0,
      fileState: prevState!,
      done: false,
      moreInFile: false,
      retry: 'generation_changed',
    };
  }
  if (gen === 'unchanged_done') {
    return { events: [], bytesRead: 0, fileState: prevState!, done: true, moreInFile: false };
  }

  const startOffset = prevState?.byteOffset ?? 0;
  const skip = prevState?.frameEventSkip ?? 0;
  const pinnedBytes = skip > 0 && prevState?.frameChunkBytes !== undefined ? prevState.frameChunkBytes : undefined;
  if (pinnedBytes !== undefined && remainingBytes < pinnedBytes && sliceBytesSoFar > 0) {
    return { events: [], bytesRead: 0, fileState: prevState!, done: false, moreInFile: true };
  }
  const parseGaps: Record<string, number> = skip === 0 ? gaps : {};
  const chunk = readBoundedSlice(filePath, startOffset, pinnedBytes !== undefined ? Math.min(remainingBytes, pinnedBytes) : remainingBytes);
  const parseEof = pinnedBytes !== undefined ? prevState?.frameChunkEof === true : chunk.eof;
  const initialDiscarding = prevState?.discardingOversized === true;
  const extracted = extractSseFrames(
    chunk.buf,
    startOffset,
    parseEof,
    req.live,
    parseGaps,
    initialDiscarding,
  );
  const frames = extracted.frames;
  let nextOffset = extracted.nextOffset;
  let discardingOversized = extracted.discardingOversized;
  if (frames.length === 0 && nextOffset === startOffset && !chunk.eof && chunk.bytesRead > 0) {
    if (sliceBytesSoFar > 0) {
      return {
        events: [],
        bytesRead: 0,
        fileState: prevState ?? {
          ino: st.ino,
          size: st.size,
          mtimeMs: st.mtimeMs,
          done: false,
          streamable: true,
          byteOffset: startOffset,
        },
        done: false,
        moreInFile: true,
      };
    }
    addGap(parseGaps, 'oversized_record');
    nextOffset = startOffset + chunk.bytesRead - sseTailOverlap(chunk.buf);
    discardingOversized = true;
  }

  const state: SseStreamState = {
    turnOrdinal: prevState?.sseTurnOrdinal ?? 0,
    runOrdinal: prevState?.sseRunOrdinal ?? 0,
    openTurnOrdinal: prevState?.sseOpenTurnOrdinal,
    lastEventId: prevState?.sseLastEventId,
    lastStatus: prevState?.sseLastStatus,
    streamDone: prevState?.sseStreamDone === true,
    activeSessionId: prevState?.sseActiveSessionId,
    activeRunId: prevState?.sseActiveRunId,
    activeWorkerId: prevState?.sseActiveWorkerId,
    committedCalls: new Set<string>(cursor.sseCommittedCalls ?? []),
    newlyCommittedCalls: [],
    pendingTools: new Map(),
    pendingTurn: null,
    resolved: [],
  };

  const frameCtx: FileReadContext = skip === 0 ? ctx : { ...ctx, gaps: parseGaps };
  for (let i = 0; i < frames.length; i++) {
    applySseFrame(frameCtx, dict, state, frames[i]!);
  }
  flushPendingTools(state, parseGaps, sinceMs, untilMs);
  flushPendingTurn(state, parseGaps, sinceMs, untilMs);

  const available = state.resolved.slice(skip);
  const sliced = available.slice(0, remainingEvents);
  const exhaustedResolved = skip + sliced.length >= state.resolved.length;
  if (exhaustedResolved) {
    for (const tok of state.newlyCommittedCalls) recordCommittedCall(cursor, tok);
  }
  const reachedEof = chunk.eof && exhaustedResolved && nextOffset >= st.size;

  const fileState: FileCursorState = {
    ino: st.ino,
    size: st.size,
    mtimeMs: st.mtimeMs,
    done: reachedEof,
    streamable: true,
    byteOffset: exhaustedResolved ? nextOffset : startOffset,
    ...(exhaustedResolved
      ? (discardingOversized ? { discardingOversized: true } : {})
      : {
          frameEventSkip: skip + sliced.length,
          frameChunkBytes: chunk.bytesRead,
          ...(parseEof ? { frameChunkEof: true } : {}),
          ...(initialDiscarding ? { discardingOversized: true } : {}),
        }),
    sseTurnOrdinal: exhaustedResolved ? state.turnOrdinal : prevState?.sseTurnOrdinal ?? 0,
    sseRunOrdinal: exhaustedResolved ? state.runOrdinal : prevState?.sseRunOrdinal ?? 0,
    ...(exhaustedResolved
      ? {
          ...(state.openTurnOrdinal !== undefined ? { sseOpenTurnOrdinal: state.openTurnOrdinal } : {}),
          ...(state.activeSessionId ? { sseActiveSessionId: state.activeSessionId } : {}),
          ...(state.activeRunId ? { sseActiveRunId: state.activeRunId } : {}),
          ...(state.activeWorkerId ? { sseActiveWorkerId: state.activeWorkerId } : {}),
          ...(state.lastEventId ? { sseLastEventId: state.lastEventId } : {}),
          ...(state.lastStatus ? { sseLastStatus: state.lastStatus } : {}),
          ...(state.streamDone ? { sseStreamDone: true } : {}),
        }
      : {
          ...(prevState?.sseOpenTurnOrdinal !== undefined ? { sseOpenTurnOrdinal: prevState.sseOpenTurnOrdinal } : {}),
          ...(prevState?.sseActiveSessionId ? { sseActiveSessionId: prevState.sseActiveSessionId } : {}),
          ...(prevState?.sseActiveRunId ? { sseActiveRunId: prevState.sseActiveRunId } : {}),
          ...(prevState?.sseActiveWorkerId ? { sseActiveWorkerId: prevState.sseActiveWorkerId } : {}),
          ...(prevState?.sseLastEventId ? { sseLastEventId: prevState.sseLastEventId } : {}),
          ...(prevState?.sseLastStatus ? { sseLastStatus: prevState.sseLastStatus } : {}),
          ...(prevState?.sseStreamDone ? { sseStreamDone: true } : {}),
        }),
  };

  return {
    events: sliced.map((r) => r.event),
    bytesRead: chunk.bytesRead,
    fileState,
    done: reachedEof,
    moreInFile: !exhaustedResolved || (!chunk.eof && nextOffset < st.size),
  };
}

function applyTranscriptPageCursor(
  req: EpisodeRead,
  rawCursor: unknown,
  cursor: WorkerCursor,
  gaps: Record<string, number>,
  emittedCount: number,
): EpisodeSlice['retry'] | undefined {
  if (rawCursor === null) {
    cursor.unsettled = false;
    cursor.snapshotEnded = true;
    return undefined;
  }
  if (typeof rawCursor === 'string' && rawCursor.length > 0) {
    const token = opaqueId('cursor', req.input.producer, rawCursor);
    if (cursor.lastPageCursor !== undefined && cursor.lastPageCursor === token) {
      addGap(gaps, 'unsettled_cursor');
      cursor.unsettled = true;
      cursor.snapshotEnded = false;
      return emittedCount === 0 ? 'busy' : undefined;
    }
    cursor.lastPageCursor = token;
    cursor.unsettled = false;
    cursor.snapshotEnded = false;
  }
  return undefined;
}

function readCapyJsonFile(ctx: FileReadContext, dict: Set<string>): FileReadOutcome {
  const {
    req,
    filePath,
    st,
    prevState,
    cursor,
    gaps,
    remainingEvents,
    remainingBytes,
    sliceBytesSoFar,
    sinceMs,
    untilMs,
    isMultiFile,
  } = ctx;
  const gen = checkFileGeneration(prevState, st, false);
  if (gen === 'generation_changed') {
    addGap(gaps, 'generation_changed');
    return {
      events: [],
      bytesRead: 0,
      fileState: prevState!,
      done: false,
      moreInFile: false,
      retry: 'generation_changed',
    };
  }
  if (gen === 'unchanged_done') {
    return { events: [], bytesRead: 0, fileState: prevState!, done: true, moreInFile: false };
  }

  if (st.size > remainingBytes) {
    if (sliceBytesSoFar > 0) {
      return {
        events: [],
        bytesRead: 0,
        fileState: prevState ?? { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, done: false, streamable: false, itemIndex: 0 },
        done: false,
        moreInFile: true,
      };
    }
    addGap(gaps, 'oversized_file');
    return {
      events: [],
      bytesRead: 0,
      fileState: { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, done: true, streamable: false },
      done: true,
      moreInFile: false,
      permanentSkip: true,
      ...(isMultiFile ? {} : { retry: 'invalid_input' as const }),
    };
  }

  let parsed: unknown;
  let bytesRead = 0;
  try {
    const buf = readBoundedSlice(filePath, 0, st.size).buf;
    bytesRead = buf.length;
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    addGap(gaps, 'malformed_json');
    return {
      events: [],
      bytesRead,
      fileState: { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, done: true, streamable: false },
      done: true,
      moreInFile: false,
      permanentSkip: true,
      ...(isMultiFile ? {} : { retry: 'invalid_input' as const }),
    };
  }

  if (!isRecord(parsed) || jsonDepthExceeds(parsed, MAX_ENVELOPE_JSON_DEPTH)) {
    addGap(gaps, 'unsupported_format');
    return {
      events: [],
      bytesRead,
      fileState: { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, done: true, streamable: false },
      done: true,
      moreInFile: false,
      permanentSkip: true,
      ...(isMultiFile ? {} : { retry: 'invalid_input' as const }),
    };
  }

  const startIdx = prevState?.itemIndex ?? 0;
  const parseGaps: Record<string, number> = startIdx === 0 ? gaps : {};
  const allEvents: EpisodeEvent[] = [];
  let isMessagePage = false;

  if (Array.isArray(parsed.items) && 'cursor' in parsed) {
    const hasBeforeCursor = 'beforeCursor' in parsed;
    const firstItem = parsed.items.find((x) => isRecord(x)) as Record<string, unknown> | undefined;
    const looksLikeSubagent =
      !hasBeforeCursor &&
      (req.input.format === 'capy-subagents' ||
        req.input.format === 'capy-tasks' ||
        (firstItem !== undefined &&
          typeof firstItem.threadId === 'string' &&
          typeof firstItem.parentId === 'string' &&
          (typeof firstItem.subagentPath === 'string' || typeof firstItem.taskPath === 'string')));
    isMessagePage = !looksLikeSubagent;

    for (let i = 0; i < parsed.items.length; i++) {
      const item = parsed.items[i];
      if (!isRecord(item) || jsonDepthExceeds(item, MAX_JSON_DEPTH)) {
        addGap(parseGaps, 'malformed_record');
        continue;
      }
      const mapped = looksLikeSubagent
        ? mapSubagentItem(req, item, parseGaps)
        : mapCapyMessage(req, item, dict, parseGaps, req.input.session_key ?? null);
      for (const ev of mapped) {
        if (inTimeWindow(ev.occurred_at, sinceMs, untilMs)) {
          allEvents.push(ev);
        }
      }
    }
  } else if (
    typeof parsed.id === 'string' &&
    typeof parsed.threadId === 'string' &&
    typeof parsed.parentId === 'string' &&
    (typeof parsed.subagentPath === 'string' || typeof parsed.taskPath === 'string')
  ) {
    for (const ev of mapSubagentItem(req, parsed, parseGaps)) {
      if (inTimeWindow(ev.occurred_at, sinceMs, untilMs)) allEvents.push(ev);
    }
  } else {
    addGap(gaps, 'unsupported_format');
    return {
      events: [],
      bytesRead,
      fileState: { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, done: true, streamable: false },
      done: true,
      moreInFile: false,
      permanentSkip: true,
      ...(isMultiFile ? {} : { retry: 'invalid_input' as const }),
    };
  }

  const sliced = allEvents.slice(startIdx, startIdx + remainingEvents);
  const nextIdx = startIdx + sliced.length;
  const done = nextIdx >= allEvents.length;
  let retry: EpisodeSlice['retry'] | undefined;

  if (done && isMessagePage) {
    retry = applyTranscriptPageCursor(req, parsed.cursor, cursor, gaps, allEvents.length);
  } else if (done && !isMessagePage && 'cursor' in parsed && parsed.cursor === null) {
    cursor.snapshotEnded = true;
    cursor.unsettled = false;
  }

  return {
    events: sliced,
    bytesRead,
    fileState: {
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      done,
      streamable: false,
      ...(done ? {} : { itemIndex: nextIdx }),
    },
    done,
    moreInFile: !done,
    ...(retry ? { retry } : {}),
  };
}

function handleCapyFile(ctx: FileReadContext): FileReadOutcome {
  if (isDeadlineReached(ctx.req.deadline)) {
    addGap(ctx.gaps, 'deadline_exceeded');
    return {
      events: [],
      bytesRead: 0,
      fileState: ctx.prevState ?? {
        ino: ctx.st.ino,
        size: ctx.st.size,
        mtimeMs: ctx.st.mtimeMs,
        done: false,
        streamable: false,
      },
      done: false,
      moreInFile: true,
      retry: 'busy',
    };
  }

  const dict = new Set(ctx.req.dictionary);
  const peek = readBoundedSlice(ctx.filePath, 0, Math.min(256, ctx.st.size));
  const sample = peek.buf.toString('utf8');
  if (isSseFile(ctx.filePath, ctx.req.input.format, sample)) {
    return readCapySseFile(ctx, dict);
  }
  return readCapyJsonFile(ctx, dict);
}

export async function readCapyWorker(req: EpisodeRead): Promise<EpisodeSlice> {
  return runWorkerTargets(req, handleCapyFile);
}
