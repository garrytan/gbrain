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
  readBoundedSlice,
  recordSpanKind,
  resolvePinnedRun,
  resolvePinnedSession,
  resolvePinnedWorker,
  runWorkerTargets,
  unixNanoToUtcMs,
  type FileCursorState,
  type FileReadContext,
  type FileReadOutcome,
  type WorkerCursor,
} from './worker-common.ts';

const AGENTRUN_HARNESSES = new Set([
  'pi',
  'claude-agent',
  'codex',
  'workflow',
  'claude-agent-sdk',
  'codex-sdk',
  'eve',
  'external',
  'claude-code-cli',
  'codex-cli',
  'claude-code',
]);

const AGENTRUN_STATUS_MAP: Record<string, EpisodeStatus> = {
  queued: 'pending',
  pending: 'pending',
  created: 'pending',
  running: 'running',
  in_progress: 'running',
  claimed: 'running',
  active: 'running',
  waiting: 'waiting',
  paused: 'waiting',
  waiting_for_input: 'waiting',
  awaiting_approval: 'waiting',
  suspended: 'waiting',
  blocked: 'blocked',
  completed: 'completed',
  succeeded: 'completed',
  done: 'completed',
  failed: 'failed',
  error: 'failed',
  errored: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  aborted: 'cancelled',
  timed_out: 'timeout',
  timeout: 'timeout',
  expired: 'timeout',
  crashed: 'crashed',
};

const SAFE_ERROR_CODES = new Set([
  'timeout',
  'cancelled',
  'permission_denied',
  'not_found',
  'rate_limited',
  'invalid_argument',
  'internal_error',
  'tool_error',
  'unauthorized',
  'forbidden',
]);

function mapAgentRunSnapshot(
  req: EpisodeRead,
  obj: Record<string, unknown>,
  dict: Set<string>,
  gaps: Record<string, number>,
): EpisodeEvent[] {
  const rawRunId = nonEmptyString(obj.run_id);
  const rawStatus = nonEmptyString(obj.status);
  if (!rawRunId || !rawStatus) {
    addGap(gaps, 'malformed_record');
    return [];
  }
  if (req.input.session_key && rawRunId !== req.input.session_key) {
    addGap(gaps, 'context_mismatch');
    return [];
  }

  let mappedStatus: EpisodeStatus = 'unknown';
  let unmappedStatus = false;
  if (Object.hasOwn(AGENTRUN_STATUS_MAP, rawStatus)) {
    mappedStatus = AGENTRUN_STATUS_MAP[rawStatus]!;
  } else {
    unmappedStatus = true;
    addGap(gaps, 'unmapped_status');
  }

  let hasPending = false;
  let mappedPendingKind: string | undefined;
  let unmappedPending = false;
  if (isRecord(obj.pending)) {
    const rawKind = nonEmptyString(obj.pending.kind);
    if (rawKind) {
      hasPending = true;
      if (dict.has(rawKind)) {
        mappedPendingKind = rawKind;
      } else {
        unmappedPending = true;
        addGap(gaps, 'unmapped_pending_kind');
      }
      if (mappedStatus === 'running' || mappedStatus === 'unknown') {
        mappedStatus = 'waiting';
      }
    }
  }

  const pendingTag = mappedPendingKind ?? (hasPending ? 'pending' : 'none');
  const ev = eventBase(req, 'run', 'agentrun:snapshot:' + rawRunId + ':' + mappedStatus + ':' + pendingTag);
  ev.occurred_at = null;
  ev.status = mappedStatus;
  ev.run_id = resolvePinnedRun(req, rawRunId);
  ev.session_id = resolvePinnedSession(req, rawRunId);
  if (req.input.worker_id) ev.worker_id = req.input.worker_id;
  ev.runtime = 'agentrun';
  if (mappedPendingKind) ev.reason = mappedPendingKind;
  if (hasPending) ev.result = { has_pending: true };

  ev.unknown_fields = ['duration_ms', 'error_code', 'model', 'occurred_at', 'task_verified_ok', 'tool'];
  if (!mappedPendingKind) ev.unknown_fields.push('reason');
  if (unmappedStatus) ev.unknown_fields.push('status');
  if (unmappedPending && !ev.unknown_fields.includes('reason')) ev.unknown_fields.push('reason');

  const finalized = finalizeEvent(ev, gaps);
  return finalized ? [finalized] : [];
}

function readOtlpAttrMap(rawAttrs: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>();
  if (!Array.isArray(rawAttrs)) return map;
  for (let i = 0; i < rawAttrs.length; i++) {
    const entry = rawAttrs[i];
    if (!isRecord(entry) || typeof entry.key !== 'string' || !isRecord(entry.value)) continue;
    map.set(entry.key, entry.value);
  }
  return map;
}

function otlpString(attrs: Map<string, unknown>, key: string): string | null {
  const val = attrs.get(key);
  if (!isRecord(val)) return null;
  return nonEmptyString(val.stringValue);
}

function otlpNonNegInt(attrs: Map<string, unknown>, key: string): number | null {
  const val = attrs.get(key);
  if (!isRecord(val)) return null;
  const raw = val.intValue ?? val.doubleValue;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.trunc(raw);
  if (typeof raw === 'string' && /^[0-9]{1,15}$/.test(raw)) {
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function parseOtlpStatusCode(rawStatus: unknown): 'unset' | 'ok' | 'error' {
  if (!isRecord(rawStatus)) return 'unset';
  const code = rawStatus.code;
  if (code === 2 || code === 'STATUS_CODE_ERROR' || code === 'ERROR') return 'error';
  if (code === 1 || code === 'STATUS_CODE_OK' || code === 'OK') return 'ok';
  return 'unset';
}

function extractOtlpErrorType(span: Record<string, unknown>, attrs: Map<string, unknown>): string | null {
  const direct = otlpString(attrs, 'error.type');
  if (direct) return direct;
  if (Array.isArray(span.events)) {
    for (let i = 0; i < span.events.length; i++) {
      const ev = span.events[i];
      if (!isRecord(ev) || ev.name !== 'exception') continue;
      const evAttrs = readOtlpAttrMap(ev.attributes);
      const exType = otlpString(evAttrs, 'exception.type');
      if (exType) return exType;
    }
  }
  return null;
}

function extractOtlpSpans(doc: Record<string, unknown>): Record<string, unknown>[] {
  const spans: Record<string, unknown>[] = [];
  if (!Array.isArray(doc.resourceSpans)) return spans;
  for (let i = 0; i < doc.resourceSpans.length; i++) {
    const rs = doc.resourceSpans[i];
    if (!isRecord(rs)) continue;
    const scopeList = Array.isArray(rs.scopeSpans)
      ? rs.scopeSpans
      : Array.isArray(rs.instrumentationLibrarySpans)
        ? rs.instrumentationLibrarySpans
        : null;
    if (!scopeList) continue;
    for (let j = 0; j < scopeList.length; j++) {
      const ss = scopeList[j];
      if (!isRecord(ss) || !Array.isArray(ss.spans)) continue;
      for (let k = 0; k < ss.spans.length; k++) {
        const sp = ss.spans[k];
        if (isRecord(sp)) spans.push(sp);
      }
    }
  }
  return spans;
}

function mapOtlpSpans(
  req: EpisodeRead,
  spans: Record<string, unknown>[],
  dict: Set<string>,
  cursor: WorkerCursor,
  gaps: Record<string, number>,
): EpisodeEvent[] {
  const producer = req.input.producer;
  const localKinds = new Map<string, 'run' | 'tool_call'>();

  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    const traceId = nonEmptyString(span.traceId);
    const spanId = nonEmptyString(span.spanId);
    if (!traceId || !spanId) continue;
    const attrs = readOtlpAttrMap(span.attributes);
    const op = otlpString(attrs, 'gen_ai.operation.name');
    if (op === 'invoke_agent' || op === 'chat') {
      const key = opaqueId('span', producer, traceId, spanId);
      localKinds.set(key, 'run');
      recordSpanKind(cursor, key, 'run');
    } else if (op === 'execute_tool') {
      const key = opaqueId('span', producer, traceId, spanId);
      localKinds.set(key, 'tool_call');
      recordSpanKind(cursor, key, 'tool_call');
    }
  }

  const out: EpisodeEvent[] = [];

  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    if (jsonDepthExceeds(span, MAX_JSON_DEPTH)) {
      addGap(gaps, 'malformed_record');
      continue;
    }
    const traceId = nonEmptyString(span.traceId);
    const spanId = nonEmptyString(span.spanId);
    if (!traceId || !spanId) {
      addGap(gaps, 'malformed_record');
      continue;
    }
    const attrs = readOtlpAttrMap(span.attributes);
    const op = otlpString(attrs, 'gen_ai.operation.name');
    if (op !== 'invoke_agent' && op !== 'chat' && op !== 'execute_tool') {
      addGap(gaps, 'unsupported_span_operation');
      continue;
    }

    const rawRunId =
      otlpString(attrs, 'agentrun.run.id') ??
      otlpString(attrs, 'gen_ai.conversation.id') ??
      otlpString(attrs, 'session.id');
    if (req.input.session_key && rawRunId && rawRunId !== req.input.session_key) {
      addGap(gaps, 'context_mismatch');
      continue;
    }
    const rawSessionId = otlpString(attrs, 'session.id') ?? otlpString(attrs, 'gen_ai.conversation.id') ?? rawRunId;
    const rawAgentId = otlpString(attrs, 'gen_ai.agent.id');
    const rawHarness = otlpString(attrs, 'agentrun.harness');

    const startTime = unixNanoToUtcMs(span.startTimeUnixNano);
    const endTime = unixNanoToUtcMs(span.endTimeUnixNano);
    let durationMs: number | undefined;
    if (startTime && endTime && endTime.ns >= startTime.ns) {
      durationMs = Number((endTime.ns - startTime.ns) / 1_000_000n);
    }

    const otlpStatus = parseOtlpStatusCode(span.status);
    const rawErrorType = otlpStatus === 'error' ? extractOtlpErrorType(span, attrs) : null;
    let mappedErrorCode: string | undefined;
    let unmappedErrorCode = false;
    if (rawErrorType) {
      if (SAFE_ERROR_CODES.has(rawErrorType) || dict.has(rawErrorType)) {
        mappedErrorCode = rawErrorType;
      } else {
        unmappedErrorCode = true;
        addGap(gaps, 'unmapped_error_code');
      }
    }

    const kind = op === 'execute_tool' ? 'tool_call' : 'run';
    const ev = eventBase(req, kind, 'agentrun:otlp:' + traceId + ':' + spanId);
    ev.occurred_at = startTime ? startTime.iso : null;
    if (durationMs !== undefined) ev.duration_ms = durationMs;
    ev.run_id = resolvePinnedRun(req, rawRunId);
    ev.session_id = resolvePinnedSession(req, rawSessionId);
    ev.worker_id = resolvePinnedWorker(req, rawAgentId);

    if (rawHarness) {
      if (AGENTRUN_HARNESSES.has(rawHarness) || dict.has(rawHarness)) {
        ev.runtime = rawHarness;
      } else {
        ev.unknown_fields.push('runtime');
        addGap(gaps, 'unmapped_runtime');
      }
    } else {
      ev.unknown_fields.push('runtime');
    }

    const parentSpanId = nonEmptyString(span.parentSpanId);
    if (parentSpanId) {
      const parentKey = opaqueId('span', producer, traceId, parentSpanId);
      const parentKind = localKinds.get(parentKey) ?? cursor.spanKinds?.[parentKey];
      if (parentKind) {
        ev.parent_event_id = eventBase(req, parentKind, 'agentrun:otlp:' + traceId + ':' + parentSpanId).event_id;
      }
    }

    if (startTime === null) ev.unknown_fields.push('occurred_at');
    if (durationMs === undefined) ev.unknown_fields.push('duration_ms');
    if (mappedErrorCode) ev.error_code = mappedErrorCode;
    else if (unmappedErrorCode || otlpStatus === 'error') ev.unknown_fields.push('error_code');

    ev.unknown_fields.push('reason', 'task_verified_ok');

    if (op === 'invoke_agent') {
      if (otlpStatus === 'error') {
        ev.status = mappedErrorCode === 'timeout' ? 'timeout' : 'error';
      } else {
        ev.status = 'unknown';
      }
    } else if (op === 'chat') {
      ev.turn_id = opaqueId('turn', producer, traceId, spanId);
      if (otlpStatus === 'error') ev.status = mappedErrorCode === 'timeout' ? 'timeout' : 'error';
      else if (otlpStatus === 'ok') ev.status = 'ok';
      else ev.status = 'unknown';

      const spanName = nonEmptyString(span.name);
      const nameModel = spanName && spanName.startsWith('chat ') ? spanName.slice(5).trim() : null;
      const rawModel = otlpString(attrs, 'gen_ai.response.model') ?? otlpString(attrs, 'gen_ai.request.model') ?? nameModel;
      if (rawModel) {
        if (dict.has(rawModel)) {
          ev.model = rawModel;
        } else {
          ev.unknown_fields.push('model');
          addGap(gaps, 'unmapped_model');
        }
      } else {
        ev.unknown_fields.push('model');
      }

      const inputTokens = otlpNonNegInt(attrs, 'gen_ai.usage.input_tokens');
      const outputTokens = otlpNonNegInt(attrs, 'gen_ai.usage.output_tokens');
      const cacheRead =
        otlpNonNegInt(attrs, 'gen_ai.usage.cache_read.input_tokens') ??
        otlpNonNegInt(attrs, 'gen_ai.usage.cache_read_input_tokens');
      const cacheCreation =
        otlpNonNegInt(attrs, 'gen_ai.usage.cache_creation.input_tokens') ??
        otlpNonNegInt(attrs, 'gen_ai.usage.cache_write.input_tokens') ??
        otlpNonNegInt(attrs, 'gen_ai.usage.cache_creation_input_tokens');
      const usage: Record<string, number> = {};
      if (inputTokens !== null) usage.input_tokens = inputTokens;
      if (outputTokens !== null) usage.output_tokens = outputTokens;
      if (cacheRead !== null) usage.cache_read_tokens = cacheRead;
      if (cacheCreation !== null) usage.cache_creation_tokens = cacheCreation;
      if (Object.keys(usage).length > 0) ev.result = usage;
    } else {
      const rawCallId = otlpString(attrs, 'gen_ai.tool.call.id') ?? traceId + ':' + spanId;
      ev.call_id = opaqueId('call', producer, rawCallId);
      ev.unknown_fields.push('args');

      if (otlpStatus === 'error') {
        ev.status = mappedErrorCode === 'timeout' ? 'timeout' : 'error';
        ev.tool_exit_ok = false;
      } else if (otlpStatus === 'ok') {
        ev.status = 'ok';
        ev.tool_exit_ok = true;
      } else {
        ev.status = 'unknown';
        ev.unknown_fields.push('tool_exit_ok');
      }

      const spanName = nonEmptyString(span.name);
      const nameTool = spanName && spanName.startsWith('execute_tool ') ? spanName.slice(13).trim() : null;
      const rawTool = otlpString(attrs, 'gen_ai.tool.name') ?? nameTool;
      if (rawTool) {
        if (dict.has(rawTool)) {
          ev.tool = rawTool;
        } else {
          ev.unknown_fields.push('tool');
          addGap(gaps, 'unmapped_tool');
        }
      } else {
        ev.unknown_fields.push('tool');
        addGap(gaps, 'missing_tool');
      }
    }

    const finalized = finalizeEvent(ev, gaps);
    if (finalized) out.push(finalized);
  }

  return out;
}

function mapAgentRunObject(
  req: EpisodeRead,
  obj: Record<string, unknown>,
  dict: Set<string>,
  cursor: WorkerCursor,
  gaps: Record<string, number>,
): { matched: boolean; events: EpisodeEvent[] } {
  if (Array.isArray(obj.resourceSpans)) {
    const spans = extractOtlpSpans(obj);
    return { matched: true, events: mapOtlpSpans(req, spans, dict, cursor, gaps) };
  }
  if (typeof obj.run_id === 'string' && typeof obj.status === 'string') {
    return { matched: true, events: mapAgentRunSnapshot(req, obj, dict, gaps) };
  }
  return { matched: false, events: [] };
}

function readAgentRunJsonlFile(ctx: FileReadContext, dict: Set<string>): FileReadOutcome {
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
  const buf = chunk.buf;

  const resolved: Array<{ event: EpisodeEvent; endOffset: number }> = [];
  let pos = 0;
  let nextOffset = startOffset;
  const initialDiscarding = prevState?.discardingOversized === true;
  let discardingOversized = initialDiscarding;

  if (discardingOversized) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) {
      pos = buf.length;
      nextOffset = startOffset + buf.length;
      if (parseEof && !req.live) discardingOversized = false;
    } else {
      pos = nl + 1;
      nextOffset = startOffset + pos;
      discardingOversized = false;
    }
  }

  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl === -1) {
      const rem = buf.length - pos;
      if (rem > MAX_RECORD_BYTES) {
        addGap(parseGaps, 'oversized_record');
        nextOffset = startOffset + buf.length;
        discardingOversized = !(parseEof && !req.live);
        break;
      }
      const trimmed = buf.subarray(pos).toString('utf8').trim();
      if (trimmed.length === 0) {
        nextOffset = startOffset + buf.length;
        break;
      }
      if (!parseEof || req.live) {
        nextOffset = startOffset + pos;
        break;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed) && !jsonDepthExceeds(parsed, MAX_ENVELOPE_JSON_DEPTH)) {
          const mapped = mapAgentRunObject(req, parsed, dict, cursor, parseGaps);
          if (!mapped.matched) addGap(parseGaps, 'unsupported_format');
          for (const ev of mapped.events) {
            if (inTimeWindow(ev.occurred_at, sinceMs, untilMs)) {
              resolved.push({ event: ev, endOffset: startOffset + buf.length });
            }
          }
        } else {
          addGap(parseGaps, 'malformed_record');
        }
      } catch {
        addGap(parseGaps, 'truncated_record');
      }
      nextOffset = startOffset + buf.length;
      break;
    }

    const lineLen = nl - pos;
    const lineEnd = nl + 1;
    if (lineLen > MAX_RECORD_BYTES) {
      addGap(parseGaps, 'oversized_record');
      pos = lineEnd;
      nextOffset = startOffset + lineEnd;
      continue;
    }

    const trimmed = buf.subarray(pos, nl).toString('utf8').trim();
    pos = lineEnd;
    nextOffset = startOffset + lineEnd;
    if (trimmed.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      addGap(parseGaps, 'malformed_record');
      continue;
    }
    if (!isRecord(parsed) || jsonDepthExceeds(parsed, MAX_ENVELOPE_JSON_DEPTH)) {
      addGap(parseGaps, 'malformed_record');
      continue;
    }
    const mapped = mapAgentRunObject(req, parsed, dict, cursor, parseGaps);
    if (!mapped.matched) {
      addGap(parseGaps, 'unsupported_format');
      continue;
    }
    for (const ev of mapped.events) {
      if (inTimeWindow(ev.occurred_at, sinceMs, untilMs)) {
        resolved.push({ event: ev, endOffset: nextOffset });
      }
    }
  }

  if (resolved.length === 0 && nextOffset === startOffset && !chunk.eof && chunk.bytesRead > 0) {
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
    nextOffset = startOffset + chunk.bytesRead;
    discardingOversized = true;
  }

  const available = resolved.slice(skip);
  const sliced = available.slice(0, remainingEvents);
  const exhaustedResolved = skip + sliced.length >= resolved.length;
  const reachedEof = chunk.eof && exhaustedResolved && nextOffset >= st.size;

  return {
    events: sliced.map((r) => r.event),
    bytesRead: chunk.bytesRead,
    fileState: {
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
    },
    done: reachedEof,
    moreInFile: !exhaustedResolved || (!chunk.eof && nextOffset < st.size),
  };
}

function readAgentRunJsonFile(ctx: FileReadContext, dict: Set<string>): FileReadOutcome {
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
  const mapped = mapAgentRunObject(req, parsed, dict, cursor, parseGaps);
  if (!mapped.matched) {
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

  const filtered = mapped.events.filter((ev) => inTimeWindow(ev.occurred_at, sinceMs, untilMs));
  const sliced = filtered.slice(startIdx, startIdx + remainingEvents);
  const nextIdx = startIdx + sliced.length;
  const done = nextIdx >= filtered.length;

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
  };
}

function handleAgentRunFile(ctx: FileReadContext): FileReadOutcome {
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
  const ext = extname(ctx.filePath).toLowerCase();
  if (
    ctx.req.input.format === 'agentrun-jsonl' ||
    ctx.req.input.format === 'jsonl' ||
    ext === '.jsonl' ||
    ext === '.ndjson'
  ) {
    return readAgentRunJsonlFile(ctx, dict);
  }
  return readAgentRunJsonFile(ctx, dict);
}

export async function readAgentRunWorker(req: EpisodeRead): Promise<EpisodeSlice> {
  return runWorkerTargets(req, handleAgentRunFile);
}
