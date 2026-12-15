/**
 * openclaw.ts — OpenClaw session (.jsonl) adapter (cathedral-4).
 *
 * One session file = one session; `.checkpoint.<uuid>.jsonl` siblings are
 * point-in-time copies and are excluded at DISCOVERY time (detect.ts glob)
 * AND defensively here in detect(). Verified against a live local session
 * 2026-08-14 (see SPEC_TARGET).
 */

import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { HostSpecTarget } from '../bootstrap/host-specs.ts';
import type {
  FileDiagnostics,
  ParsedSession,
  ParseSessionsOpts,
  TranscriptAdapter,
  TranscriptMessage,
} from './types.ts';
import { TRANSCRIPT_JSONL_HARD_CAP, utcTimestamp } from './types.ts';
import { isHiddenReasoningBlock, isInternalPromptEntry, type GapMarkerReason, type RawObservableRecord } from '../experience/schema.ts';

export const OPENCLAW_SPEC_TARGET: HostSpecTarget = {
  id: 'openclaw-session-2026-08',
  status: 'verified',
  verifiedAt: '2026-08-14',
  references: [
    'local ~/.openclaw/agents/<agent>/sessions/<uuid>.jsonl (live sample 2026-08-14)',
    'test/fixtures/transcripts/agent-session.jsonl',
  ],
  note:
    "One JSON object per line. Header: {type:'session', id, cwd, timestamp, " +
    "version}. Turns: {type:'message', timestamp, message:{role, content, " +
    "timestamp}} where content is [{type:'text', text}] blocks (non-text " +
    'blocks skipped for TEXT). model_change / thinking_level_change / custom / ' +
    "compaction lines are skipped. Sibling files named " +
    "'<id>.checkpoint.<uuid>.jsonl' are snapshots, never imported. Unknown " +
    'fields tolerated. Tool calls: content blocks {type:\'toolCall\', id, name} ' +
    '(fixture-verified NAME-ONLY — the args field name and any result block ' +
    'shape are PROVISIONAL/unobserved as of 2026-08-25; extraction ships ' +
    'input:null and no result until a live session store characterizes them, ' +
    'deliberately never guessing keys into an egress payload).',
};

const CHECKPOINT_RE = /\.checkpoint\.[^./]+\.jsonl$/;

/** True for `<id>.checkpoint.<uuid>.jsonl` snapshot siblings. */
export function isOpenclawCheckpointFile(path: string): boolean {
  return CHECKPOINT_RE.test(path);
}

/**
 * GST-2768: the retained transcript archives OpenClaw keeps under sessions/ (its isRetainedSessionTranscriptArchiveName,
 * OpenClaw 2026.10.9 and 2026.11.3): `<id>.jsonl.reset.<stamp>`, `<id>.jsonl.deleted.<stamp>` and the legacy
 * pre-compaction backup `<id>.jsonl.bak.<stamp>`, each optionally `.<32 hex>` and zstd `.zst` (recorded on both
 * versions: `<id>.jsonl.deleted.2026-11-15T06-38-21.539Z.<hex>.zst`). Same line format as a live session file, so they
 * are read; two files of one session merge in the archive reader.
 */
const ARCHIVED_RE = /\.jsonl\.(?:reset|deleted|bak)\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:\.\d{3})?Z(?:\.[0-9a-f]{32})?(?:\.zst)?$/;

export function isOpenclawArchivedFile(path: string): boolean {
  return ARCHIVED_RE.test(path);
}

/**
 * Files OpenClaw keeps beside sessions that are never read as conversations: migration rollback copies
 * (`*.migrated`, `*.migrated.<n>` and `<id>.jsonl.pre-doctor-<kind>-repair-<stamp>.bak`, its
 * isMigrationArchiveArtifactName: the original of a transcript already imported into the session database, which
 * the Gateway serves) and Doctor's recovery copies of a zero-byte transcript (`<id>.jsonl.bak-<pid>-<timestamp>`).
 * Reading them would count one conversation twice.
 */
const SKIPPED_RE = /(?:\.migrated(?:\.\d+)?|\.jsonl\.pre-doctor-[a-z-]+-repair-[0-9TZ:.-]+\.bak|\.jsonl\.bak-\d+-[0-9TZ:.-]+)$/;

export function isOpenclawSkippedArtifact(path: string): boolean {
  return SKIPPED_RE.test(path);
}

async function readSessionText(path: string): Promise<string> {
  const bytes = readFileSync(path);
  if (!path.endsWith('.zst')) return bytes.toString('utf8');
  const zlib = (await import('node:zlib')) as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer };
  const bun = (globalThis as { Bun?: { zstdDecompressSync?: (b: Buffer) => Uint8Array } }).Bun;
  const out = zlib.zstdDecompressSync ? zlib.zstdDecompressSync(bytes) : bun?.zstdDecompressSync?.(bytes);
  if (!out) throw new Error('openclaw archived session is zstd-compressed and this runtime has no zstd decoder');
  return Buffer.from(out).toString('utf8');
}

/**
 * One parsed openclaw session line, classified (cathedral-5). Exported so the
 * compaction-boundary tail reader (corpus-segments) reuses the SAME
 * line→message mapping as the import adapter — the dated SPEC_TARGET above
 * stays the single source of truth for the format. `boundary` is a
 * {type:'compaction'} line (excluded from messages, positions recorded by
 * boundary-aware callers); `session` is the header line; `skip` covers
 * model_change / thinking_level_change / custom / non-text / malformed.
 */
export interface OpenclawObservableOptions {
  includeObservableEvents?: boolean;
  sessionId?: string;
  parentSessionId?: string;
  repo?: string;
}

export type OpenclawLineResult =
  | { kind: 'message'; message: TranscriptMessage; toolCalls?: OpenclawToolCall[]; observableEvents?: RawObservableRecord[] }
  | { kind: 'boundary'; observableEvents?: RawObservableRecord[] }
  | { kind: 'session'; id?: string; parentSessionId?: string; cwd?: string; startedAt?: string; observableEvents?: RawObservableRecord[] }
  | { kind: 'skip'; toolCalls?: OpenclawToolCall[]; observableEvents?: RawObservableRecord[] };

/**
 * A tool call surfaced from an openclaw message's content blocks
 * (ToolCallRecord-shaped, memorable integration). NAME-ONLY v1: the fixture
 * and spec target pin only {type:'toolCall', id, name}; the args field name is
 * unobserved, and guessing keys (`arguments` ?? `args` ?? `input`) would feed
 * speculative data into an egress payload — so `input` is literally null until
 * an observation run characterizes the field. `result` is omitted for the
 * same reason. Rides on OpenclawLineResult (a `skip` line can still carry
 * calls — a placeholder-only message has no text but its calls are real work).
 */
export interface OpenclawToolCall {
  name: string;
  input: null;
}

function extractOpenclawToolOutputText(block: Record<string, unknown>): { stdout?: string; stderr?: string } {
  const stdout =
    typeof block.stdout === 'string'
      ? block.stdout
      : typeof block.output === 'string'
        ? block.output
        : typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content
                .map((p) => (p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string' ? (p as Record<string, unknown>).text : ''))
                .filter(Boolean)
                .join('\n')
            : undefined;
  const stderr = typeof block.stderr === 'string' ? block.stderr : undefined;
  return { ...(stdout !== undefined ? { stdout } : {}), ...(stderr !== undefined ? { stderr } : {}) };
}

function mapOpenclawRuntimeOrGap(e: Record<string, unknown>, obs: OpenclawObservableOptions): RawObservableRecord[] {
  const ts = utcTimestamp(e.timestamp) || new Date(0).toISOString();
  const sid = (typeof e.session_id === 'string' && e.session_id) || obs.sessionId || 'unknown';
  const parentSid = (typeof e.parent_session_id === 'string' && e.parent_session_id) || obs.parentSessionId;
  const runId = typeof e.run_id === 'string' ? e.run_id : undefined;
  if (e.type === 'gap_marker' || e.type === 'eviction' || e.type === 'fifo_eviction' || e.type === 'reset_eviction' || e.type === 'cold_storage_missing') {
    const rawReason = typeof e.reason === 'string' ? e.reason : e.type;
    const reason: GapMarkerReason =
      rawReason === 'fifo_eviction' || rawReason === 'reset_eviction' || rawReason === 'cold_storage_missing' || rawReason === 'rotation' || rawReason === 'crash_incomplete' || rawReason === 'size_cap'
        ? rawReason
        : 'unobserved_window';
    return [{
      kind: 'gap_marker',
      timestamp: ts,
      raw_session_id: sid,
      ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
      ...(runId ? { run_id: runId } : {}),
      gap_reason: reason,
      missing_markers: [reason],
      ...(obs.repo ? { repo: obs.repo } : {}),
    }];
  }
  if (e.type === 'artifact' || e.type === 'artifact_ref' || (e.type === 'trajectory_runtime_event' && typeof e.path_rel === 'string' && typeof e.sha256 === 'string')) {
    const pathRel = typeof e.path_rel === 'string' ? e.path_rel : typeof e.path === 'string' ? e.path : '';
    const sha256 = typeof e.sha256 === 'string' ? e.sha256 : '';
    if (pathRel && sha256) {
      return [{
        kind: 'artifact_ref',
        timestamp: ts,
        raw_session_id: sid,
        ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
        ...(runId ? { run_id: runId } : {}),
        artifact_ref: {
          path_rel: pathRel,
          sha256,
          bytes: typeof e.bytes === 'number' ? e.bytes : 0,
          ...(typeof e.commit_sha === 'string' ? { commit_sha: e.commit_sha } : {}),
          ...(typeof e.pr_ref === 'string' ? { pr_ref: e.pr_ref } : {}),
          ...(typeof e.check_verdict === 'string' ? { check_verdict: e.check_verdict } : {}),
        },
        ...(obs.repo ? { repo: obs.repo } : {}),
      }];
    }
  }
  return [];
}

/** Map one ALREADY-JSON-PARSED openclaw session line. */
export function mapOpenclawLine(entry: unknown, opts?: OpenclawObservableOptions): OpenclawLineResult {
  if (typeof entry !== 'object' || entry === null) return { kind: 'skip' };
  const e = entry as Record<string, unknown>;
  const includeObs = opts?.includeObservableEvents === true;
  if (e.type === 'session') {
    return {
      kind: 'session',
      id: typeof e.id === 'string' ? e.id : typeof e.session_id === 'string' ? e.session_id : undefined,
      parentSessionId: typeof e.parent_session_id === 'string' ? e.parent_session_id : typeof e.parentSessionId === 'string' ? e.parentSessionId : undefined,
      cwd: typeof e.cwd === 'string' ? e.cwd : undefined,
      startedAt: typeof e.timestamp === 'string' ? utcTimestamp(e.timestamp) : undefined,
    };
  }
  if (e.type === 'compaction') {
    if (!includeObs) return { kind: 'boundary' };
    return {
      kind: 'boundary',
      observableEvents: [{
        kind: 'gap_marker',
        timestamp: utcTimestamp(e.timestamp) || new Date(0).toISOString(),
        raw_session_id: opts?.sessionId || 'unknown',
        ...(opts?.parentSessionId ? { raw_parent_session_id: opts.parentSessionId } : {}),
        gap_reason: 'rotation',
        missing_markers: ['compaction_boundary'],
        ...(opts?.repo ? { repo: opts.repo } : {}),
      }],
    };
  }
  if (e.type !== 'message') {
    if (!includeObs) return { kind: 'skip' };
    const runtimeObs = mapOpenclawRuntimeOrGap(e, opts ?? {});
    return runtimeObs.length > 0 ? { kind: 'skip', observableEvents: runtimeObs } : { kind: 'skip' };
  }
  const msg = e.message;
  if (typeof msg !== 'object' || msg === null) return { kind: 'skip' };
  const m = msg as Record<string, unknown>;
  const ts = utcTimestamp(typeof m.timestamp === 'string' && m.timestamp ? m.timestamp : e.timestamp);
  const sid = (typeof e.session_id === 'string' && e.session_id) || opts?.sessionId || 'unknown';
  const parentSid = (typeof e.parent_session_id === 'string' && e.parent_session_id) || opts?.parentSessionId;
  const runId = typeof e.run_id === 'string' ? e.run_id : typeof m.run_id === 'string' ? m.run_id : undefined;

  if (includeObs && (isInternalPromptEntry(e) || isInternalPromptEntry(m))) {
    return { kind: 'skip' };
  }

  // OpenClaw toolResult messages can arrive with role === 'toolResult' | 'tool'.
  if (includeObs && (m.role === 'toolResult' || m.role === 'tool')) {
    const out = extractOpenclawToolOutputText(m);
    const exitRaw = typeof m.exitCode === 'number' ? m.exitCode : typeof m.exit_code === 'number' ? m.exit_code : null;
    const isErr = typeof m.isError === 'boolean' ? m.isError : typeof m.is_error === 'boolean' ? m.is_error : null;
    const ok = isErr !== null ? !isErr : exitRaw !== null ? exitRaw === 0 : null;
    return {
      kind: 'skip',
      observableEvents: [{
        kind: 'tool_result',
        timestamp: ts || new Date(0).toISOString(),
        raw_session_id: sid,
        ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
        ...(runId ? { run_id: runId } : {}),
        tool_call_id: typeof m.toolCallId === 'string' ? m.toolCallId : typeof m.tool_call_id === 'string' ? m.tool_call_id : undefined,
        tool_name: typeof m.toolName === 'string' ? m.toolName : typeof m.name === 'string' ? m.name : undefined,
        ...(out.stdout !== undefined ? { raw_stdout: out.stdout } : {}),
        ...(out.stderr !== undefined ? { raw_stderr: out.stderr } : {}),
        exit_status: exitRaw,
        ok,
        ...(exitRaw === null ? { missing_markers: ['exit_status_omitted_by_harness'] } : {}),
        ...(opts?.repo ? { repo: opts.repo } : {}),
      }],
    };
  }

  const role = m.role === 'user' || m.role === 'assistant' ? m.role : null;
  if (!role) return { kind: 'skip' };
  const content = m.content;
  let text = '';
  const toolCalls: OpenclawToolCall[] = [];
  const observableEvents: RawObservableRecord[] = [];
  let hiddenReasoningDropped = 0;
  let internalPromptsDropped = 0;
  const model = typeof m.model === 'string' ? m.model : typeof e.model === 'string' ? e.model : undefined;

  if (typeof content === 'string') {
    if (includeObs && isInternalPromptEntry(m, content)) {
      internalPromptsDropped++;
    } else {
      text = content;
    }
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue;
      const b = block as Record<string, unknown>;
      if (isHiddenReasoningBlock(b)) {
        hiddenReasoningDropped++;
        continue;
      }
      if (isInternalPromptEntry(b, typeof b.text === 'string' ? b.text : undefined)) {
        internalPromptsDropped++;
        continue;
      }
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) parts.push(b.text);
      if (b.type === 'toolCall' && typeof b.name === 'string' && b.name) {
        toolCalls.push({ name: b.name, input: null });
        if (includeObs) {
          observableEvents.push({
            kind: 'tool_call',
            timestamp: ts || new Date(0).toISOString(),
            raw_session_id: sid,
            ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
            ...(runId ? { run_id: runId } : {}),
            tool_call_id: typeof b.id === 'string' ? b.id : undefined,
            tool_name: b.name,
            raw_input: (() => {
              const raw = b.input ?? b.arguments ?? b.args ?? null;
              if (typeof raw === 'string') {
                const t = raw.trim();
                if (t.startsWith('{') && t.endsWith('}')) {
                  try { return JSON.parse(t); } catch { /* keep raw string */ }
                }
              }
              return raw;
            })(),
            ...(model ? { model } : {}),
            ...(opts?.repo ? { repo: opts.repo } : {}),
          });
        }
      }
      if (includeObs && (b.type === 'toolResult' || b.type === 'tool_result')) {
        const out = extractOpenclawToolOutputText(b);
        const exitRaw = typeof b.exitCode === 'number' ? b.exitCode : typeof b.exit_code === 'number' ? b.exit_code : null;
        const isErr = typeof b.isError === 'boolean' ? b.isError : typeof b.is_error === 'boolean' ? b.is_error : null;
        const ok = isErr !== null ? !isErr : exitRaw !== null ? exitRaw === 0 : null;
        observableEvents.push({
          kind: 'tool_result',
          timestamp: ts || new Date(0).toISOString(),
          raw_session_id: sid,
          ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
          ...(runId ? { run_id: runId } : {}),
          tool_call_id: typeof b.toolCallId === 'string' ? b.toolCallId : typeof b.tool_call_id === 'string' ? b.tool_call_id : typeof b.id === 'string' ? b.id : undefined,
          tool_name: typeof b.name === 'string' ? b.name : typeof b.toolName === 'string' ? b.toolName : undefined,
          ...(out.stdout !== undefined ? { raw_stdout: out.stdout } : {}),
          ...(out.stderr !== undefined ? { raw_stderr: out.stderr } : {}),
          exit_status: exitRaw,
          ok,
          ...(exitRaw === null ? { missing_markers: ['exit_status_omitted_by_harness'] } : {}),
          ...(opts?.repo ? { repo: opts.repo } : {}),
        });
      }
    }
    text = parts.join('\n');
  }
  text = text.trim();
  if (includeObs && text) {
    observableEvents.unshift({
      kind: role === 'user' ? 'user_message' : 'assistant_message',
      timestamp: ts || new Date(0).toISOString(),
      raw_session_id: sid,
      ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
      ...(runId ? { run_id: runId } : {}),
      text,
      ...(model ? { model } : {}),
      ...(hiddenReasoningDropped > 0 || internalPromptsDropped > 0
        ? { dropped_excluded_blocks: { hidden_reasoning: hiddenReasoningDropped, internal_prompts: internalPromptsDropped } }
        : {}),
      ...(opts?.repo ? { repo: opts.repo } : {}),
    });
  } else if (includeObs && observableEvents.length > 0 && (hiddenReasoningDropped > 0 || internalPromptsDropped > 0)) {
    observableEvents[0]!.dropped_excluded_blocks = {
      hidden_reasoning: hiddenReasoningDropped,
      internal_prompts: internalPromptsDropped,
    };
  }
  if (!text) {
    return {
      kind: 'skip',
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(includeObs && observableEvents.length > 0 ? { observableEvents } : {}),
    };
  }
  return {
    kind: 'message',
    message: { role, timestamp: ts, text },
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(includeObs && observableEvents.length > 0 ? { observableEvents } : {}),
  };
}

export const openclawAdapter: TranscriptAdapter = {
  format: 'openclaw',
  specTarget: OPENCLAW_SPEC_TARGET,

  detect(path: string, sample: Buffer): boolean {
    if (isOpenclawCheckpointFile(path)) return false;
    if (isOpenclawArchivedFile(path) && path.endsWith('.zst')) return true;
    if (!path.endsWith('.jsonl') && !isOpenclawArchivedFile(path)) return false;
    const firstLine = sample.toString('utf8').split('\n', 1)[0]?.trim();
    if (!firstLine) return false;
    try {
      const obj = JSON.parse(firstLine) as Record<string, unknown>;
      return obj !== null && typeof obj === 'object' && obj.type === 'session' && typeof obj.id === 'string';
    } catch {
      return false;
    }
  },

  async *parse(path: string, opts: ParseSessionsOpts = {}): AsyncGenerator<ParsedSession, FileDiagnostics> {
    const cap = opts.maxBytes ?? TRANSCRIPT_JSONL_HARD_CAP;
    const size = statSync(path).size;
    if (size > cap) {
      throw new Error(`openclaw session too large for import: ${size} bytes (cap ${cap})`);
    }
    const raw = await readSessionText(path);
    if (raw.length > cap) {
      throw new Error(`openclaw session too large for import: ${raw.length} characters decompressed (cap ${cap})`);
    }
    let skippedLines = 0;
    let sessionId = '';
    let cwd: string | undefined;
    let startedAt = '';
    const messages: TranscriptMessage[] = [];

    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(t);
      } catch {
        skippedLines++;
        continue;
      }
      const mapped = mapOpenclawLine(entry);
      if (mapped.kind === 'session') {
        if (mapped.id) sessionId = mapped.id;
        if (mapped.cwd) cwd = mapped.cwd;
        if (mapped.startedAt) startedAt = mapped.startedAt;
        continue;
      }
      if (mapped.kind !== 'message') continue; // boundary / model_change / custom
      messages.push(mapped.message);
    }

    let sessions = 0;
    if (messages.length > 0) {
      sessions = 1;
      const sid = sessionId || basename(path).split('.jsonl')[0]!;
      yield {
        meta: {
          harness: 'openclaw',
          sessionId: sid,
          cwd,
          startedAt: startedAt || messages[0].timestamp || undefined,
          raw: { session_id: sid, cwd: cwd ?? null, source_path: path },
        },
        messages,
      };
    }
    return {
      bytesRead: size,
      skippedLines,
      truncated: false,
      sessions,
      zeroSessionsReason: sessions === 0 ? 'no text-bearing message lines in session file' : undefined,
    };
  },
};
