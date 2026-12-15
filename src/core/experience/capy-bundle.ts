/**
 * Capy Path B offline portable bundle exporter & parser,
 * plus Wave 2 contract-conformance fixture parsing (Hermes, OpenCode, Muse Code, GrokBot).
 *
 * Converts `tools.thread.get({ transcript: { tools: true } })` JSON into a redacted
 * portable NDJSON bundle (observable-experience-bundle/v1) that OpenClaw, Codex, or
 * Claude Code can ingest and inspect completely offline without Capy login or network.
 */
import { createHash } from 'node:crypto';
import { opError } from '../ops/contract.ts';
import { assertValidSourceId as validateSourceId } from '../source-id.ts';
import { isHiddenReasoningBlock, isInternalPromptEntry, redactObservableBatch } from './redact.ts';
import {
  canonicalizeExperienceTimestamp,
  CONTRACT_CONFORMANCE_HARNESSES,
  EXPERIENCE_BUNDLE_VERSION,
  EXPERIENCE_HARNESSES,
  EXPERIENCE_SCHEMA_VERSION,
  isValidObservableExperienceEvent,
  type ExperienceHarness,
  type ObservableExperienceEventV1,
  type RawObservableRecord,
} from './schema.ts';

const HARNESS_SET: ReadonlySet<string> = new Set(EXPERIENCE_HARNESSES);
import { deriveExperienceEventId, hashExperienceSessionId } from './vault.ts';

export interface CapyBundleHeader {
  schema_version: typeof EXPERIENCE_BUNDLE_VERSION;
  harness: ExperienceHarness;
  source_id: string;
  exported_at: string;
  thread_code?: string;
  event_count: number;
  contract_conformance?: boolean;
  contract_label?: 'SYNTHETIC-CONTRACT / LIVE-HARNESS-UNVERIFIED';
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function extractCapyToolCallsFromMessage(msg: Record<string, unknown>, base: { ts: string; sid: string; parentSid?: string; captainId?: string; subagentPath?: string; senderRelation?: string; model?: string; repo?: string }): RawObservableRecord[] {
  const out: RawObservableRecord[] = [];
  const tools = Array.isArray(msg.tools) ? msg.tools : Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  for (let i = 0; i < tools.length; i++) {
    const t = asRecord(tools[i]);
    if (!t) continue;
    const toolName = str(t.name) ?? str(t.tool) ?? 'unknown_tool';
    const callId = str(t.id) ?? str(t.tool_call_id) ?? ('capy-call-' + i);
    const rawInputRaw = t.input ?? t.arguments ?? t.args ?? null;
    let rawInput: unknown = rawInputRaw;
    if (typeof rawInputRaw === 'string') {
      const trimmed = rawInputRaw.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try { rawInput = JSON.parse(trimmed); } catch { /* keep raw string */ }
      }
    }
    const toolSubagentPath = str(t.subagent_path) ?? str(t.subagentPath) ?? base.subagentPath;
    const toolSenderRelation = str(t.sender_relation) ?? str(t.senderRelation) ?? base.senderRelation;
    out.push({
      kind: 'tool_call',
      timestamp: canonicalizeExperienceTimestamp(str(t.timestamp) ?? base.ts),
      raw_session_id: base.sid,
      ...(base.parentSid ? { raw_parent_session_id: base.parentSid } : {}),
      ...(base.captainId ? { raw_captain_id: base.captainId } : {}),
      ...(toolSubagentPath ? { subagent_path: toolSubagentPath } : {}),
      ...(toolSenderRelation ? { sender_relation: toolSenderRelation } : {}),
      tool_call_id: callId,
      tool_name: toolName,
      raw_input: rawInput,
      ...(base.model ? { model: base.model } : {}),
      ...(base.repo ? { repo: base.repo } : {}),
    });
    const hasResult = 'result' in t || 'output' in t || 'stdout' in t || 'stderr' in t || 'is_error' in t || 'isError' in t || 'exit_code' in t || 'exitCode' in t;
    if (hasResult) {
      const rawStdout = typeof t.stdout === 'string' ? t.stdout : typeof t.result === 'string' ? t.result : typeof t.output === 'string' ? t.output : t.result !== undefined && t.result !== null ? JSON.stringify(t.result) : undefined;
      const rawStderr = typeof t.stderr === 'string' ? t.stderr : undefined;
      const isError = typeof t.is_error === 'boolean' ? t.is_error : typeof t.isError === 'boolean' ? t.isError : null;
      const exitStatus = typeof t.exit_code === 'number' ? t.exit_code : typeof t.exitCode === 'number' ? t.exitCode : null;
      const ok = isError !== null ? !isError : exitStatus !== null ? exitStatus === 0 : null;
      const chars = typeof t.chars === 'number' ? t.chars : undefined;
      const observedLen = (rawStdout?.length ?? 0) + (rawStderr?.length ?? 0);
      const truncated = (chars !== undefined && chars > observedLen) || t.truncated === true;
      const missingMarkers: string[] = [];
      if (exitStatus === null) missingMarkers.push('exit_status_omitted_by_harness');
      if (truncated) missingMarkers.push('capy_tool_io_bounded');
      out.push({
        kind: 'tool_result',
        timestamp: canonicalizeExperienceTimestamp(str(t.completed_at) ?? str(t.timestamp) ?? base.ts),
        raw_session_id: base.sid,
        ...(base.parentSid ? { raw_parent_session_id: base.parentSid } : {}),
        ...(base.captainId ? { raw_captain_id: base.captainId } : {}),
        ...(toolSubagentPath ? { subagent_path: toolSubagentPath } : {}),
        ...(toolSenderRelation ? { sender_relation: toolSenderRelation } : {}),
        tool_call_id: callId,
        tool_name: toolName,
        ...(rawStdout !== undefined ? { raw_stdout: rawStdout } : {}),
        ...(rawStderr !== undefined ? { raw_stderr: rawStderr } : {}),
        exit_status: exitStatus,
        ok,
        ...(truncated ? { truncated: true, truncation_reason: 'capy_tool_io_bounded', original_bytes: chars ?? observedLen } : {}),
        ...(missingMarkers.length > 0 ? { missing_markers: missingMarkers } : {}),
        ...(base.repo ? { repo: base.repo } : {}),
      });
    }
  }
  return out;
}

/**
 * Parse raw `tools.thread.get({ transcript: { tools: true } })` JSON into
 * pre-redaction observable records (preserving captain/subagent linkage,
 * tool I/O truncation markers, and PR/check artifact evidence while dropping
 * hidden reasoning and internal prompts).
 */
export function extractCapyThreadRecords(rawInput: unknown, opts: { repo?: string } = {}): { threadId: string; threadCode?: string; records: RawObservableRecord[] } {
  const root = asRecord(rawInput);
  if (!root) {
    throw opError('invalid_params', 'Capy thread export input must be a JSON object.', 'Pass the JSON saved from tools.thread.get({ transcript: { tools: true } }).');
  }
  const thread = asRecord(root.thread) ?? root;
  const threadId = str(thread.id) ?? str(thread.thread_id) ?? str(thread.code) ?? 'capy-thread-unknown';
  const threadCode = str(thread.code);
  const captainObj = asRecord(thread.captain);
  const captainId = str(captainObj?.id) ?? str(captainObj?.jamId) ?? str(captainObj?.code) ?? str(thread.captain_id);
  const parentSid = str(thread.parent_thread_id) ?? str(thread.parentId);
  const subagentPath = str(thread.subagent_path) ?? str(thread.subagentPath);
  const repo = opts.repo ?? str(thread.repo) ?? (Array.isArray(thread.repos) && typeof thread.repos[0] === 'string' ? thread.repos[0] : undefined);
  const model = str(thread.model);

  const transcriptObj = asRecord(thread.transcript);
  const messages = Array.isArray(transcriptObj?.messages)
    ? transcriptObj.messages
    : Array.isArray(thread.transcript)
      ? thread.transcript
      : Array.isArray(thread.messages)
        ? thread.messages
        : Array.isArray(root.messages)
          ? root.messages
          : [];

  const records: RawObservableRecord[] = [];

  for (const rawMsg of messages) {
    const msg = asRecord(rawMsg);
    if (!msg) continue;
    if (isInternalPromptEntry(msg)) continue;
    const ts = canonicalizeExperienceTimestamp(str(msg.created_at) ?? str(msg.timestamp) ?? str(msg.at) ?? str(thread.created_at));
    const senderObj = asRecord(msg.sender);
    const senderRelation = str(senderObj?.relation) ?? str(msg.sender_relation);
    const msgSubagentPath = str(msg.subagent_path) ?? str(msg.subagentPath) ?? subagentPath;
    const msgParentSid = str(msg.parent_session_id) ?? parentSid;
    const msgModel = str(msg.model) ?? model;

    let hiddenDropped = 0;
    let internalDropped = 0;
    const textParts: string[] = [];
    if (typeof msg.text === 'string' && msg.text.trim()) {
      if (isInternalPromptEntry(msg, msg.text)) internalDropped++;
      else textParts.push(msg.text.trim());
    } else if (typeof msg.content === 'string' && msg.content.trim()) {
      if (isInternalPromptEntry(msg, msg.content)) internalDropped++;
      else textParts.push(msg.content.trim());
    } else if (Array.isArray(msg.content)) {
      for (const blk of msg.content) {
        if (isHiddenReasoningBlock(blk)) { hiddenDropped++; continue; }
        const b = asRecord(blk);
        if (!b) continue;
        if (isInternalPromptEntry(b, typeof b.text === 'string' ? b.text : undefined)) { internalDropped++; continue; }
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) textParts.push(b.text.trim());
      }
    }
    if ('thinking' in msg || 'reasoning' in msg || 'redacted_thinking' in msg) hiddenDropped++;

    const role = str(msg.role) ?? (senderObj?.from === 'user' ? 'user' : 'assistant');
    if (role === 'tool') {
      const rawStdout = typeof msg.stdout === 'string'
        ? msg.stdout
        : typeof msg.output === 'string'
          ? msg.output
          : typeof msg.result === 'string'
            ? msg.result
            : typeof msg.content === 'string'
              ? msg.content
              : msg.output !== undefined && msg.output !== null
                ? JSON.stringify(msg.output)
                : msg.result !== undefined && msg.result !== null
                  ? JSON.stringify(msg.result)
                  : msg.content !== undefined && msg.content !== null
                    ? JSON.stringify(msg.content)
                    : undefined;
      const rawStderr = typeof msg.stderr === 'string' ? msg.stderr : undefined;
      const exitStatus = typeof msg.exit_code === 'number' ? msg.exit_code : typeof msg.exitCode === 'number' ? msg.exitCode : null;
      const isError = typeof msg.is_error === 'boolean' ? msg.is_error : typeof msg.isError === 'boolean' ? msg.isError : null;
      const ok = isError !== null ? !isError : exitStatus !== null ? exitStatus === 0 : null;
      const explicitToolName = str(msg.tool_name) ?? str(msg.toolName) ?? str(msg.name);
      records.push({
        kind: 'tool_result',
        timestamp: ts,
        raw_session_id: threadId,
        ...(msgParentSid ? { raw_parent_session_id: msgParentSid } : {}),
        ...(captainId ? { raw_captain_id: captainId } : {}),
        ...(msgSubagentPath ? { subagent_path: msgSubagentPath } : {}),
        ...(senderRelation ? { sender_relation: senderRelation } : {}),
        tool_call_id: str(msg.tool_call_id) ?? str(msg.toolCallId) ?? 'capy-tool-result',
        ...(explicitToolName ? { tool_name: explicitToolName } : {}),
        ...(rawStdout !== undefined ? { raw_stdout: rawStdout } : {}),
        ...(rawStderr !== undefined ? { raw_stderr: rawStderr } : {}),
        exit_status: exitStatus,
        ok,
        ...(exitStatus === null ? { missing_markers: ['exit_status_omitted_by_harness'] } : {}),
        ...(repo ? { repo } : {}),
      });
      continue;
    }
    const joinedText = textParts.join('\n').trim();
    if (joinedText) {
      records.push({
        kind: role === 'user' ? 'user_message' : 'assistant_message',
        timestamp: ts,
        raw_session_id: threadId,
        ...(msgParentSid ? { raw_parent_session_id: msgParentSid } : {}),
        ...(captainId ? { raw_captain_id: captainId } : {}),
        ...(msgSubagentPath ? { subagent_path: msgSubagentPath } : {}),
        ...(senderRelation ? { sender_relation: senderRelation } : {}),
        text: joinedText,
        ...(msgModel ? { model: msgModel } : {}),
        ...(hiddenDropped > 0 || internalDropped > 0
          ? { dropped_excluded_blocks: { hidden_reasoning: hiddenDropped, internal_prompts: internalDropped } }
          : {}),
        ...(repo ? { repo } : {}),
      });
    }

    records.push(
      ...extractCapyToolCallsFromMessage(msg, {
        ts,
        sid: threadId,
        parentSid: msgParentSid,
        captainId,
        subagentPath: msgSubagentPath,
        senderRelation,
        model: msgModel,
        repo,
      }),
    );
  }

  // Extract PR / commit / check artifact references if present on the thread object.
  const artifacts = Array.isArray(thread.artifacts)
    ? thread.artifacts
    : Array.isArray(thread.prs)
      ? thread.prs
      : Array.isArray(thread.pull_requests)
        ? thread.pull_requests
        : [];
  for (const rawArt of artifacts) {
    const a = asRecord(rawArt);
    if (!a) continue;
    const derivedPrRef = str(a.pr_ref)
      ?? (str(a.repo) && typeof a.number === 'number' ? str(a.repo)! + '#' + a.number : undefined);
    const commitSha = str(a.commit_sha) ?? str(a.head_sha);
    const checkVerdict = str(a.check_verdict) ?? str(a.checks);
    const pathRel = str(a.path_rel) ?? str(a.path) ?? derivedPrRef ?? str(a.repo) ?? 'artifact';
    const sha256 = str(a.sha256) ?? createHash('sha256').update(JSON.stringify(a)).digest('hex');
    records.push({
      kind: 'artifact_ref',
      timestamp: canonicalizeExperienceTimestamp(str(a.timestamp) ?? str(thread.updated_at)),
      raw_session_id: threadId,
      ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
      ...(captainId ? { raw_captain_id: captainId } : {}),
      artifact_ref: {
        path_rel: pathRel,
        sha256,
        bytes: typeof a.bytes === 'number' ? a.bytes : 0,
        ...(commitSha ? { commit_sha: commitSha } : {}),
        ...(derivedPrRef ? { pr_ref: derivedPrRef } : {}),
        ...(checkVerdict ? { check_verdict: checkVerdict } : {}),
      },
      ...(repo ? { repo } : {}),
    });
  }

  return { threadId, ...(threadCode ? { threadCode } : {}), records };
}

export interface ExportCapyBundleOpts {
  sourceId: string;
  hmacKey: Buffer;
  repo?: string;
  now?: Date;
  capturePromptSummary?: boolean;
}

export interface ExportCapyBundleResult {
  header: CapyBundleHeader;
  events: ObservableExperienceEventV1[];
  quarantinedCount: number;
  totalRedactions: number;
  ndjson: string;
}

export function exportCapyThreadToBundle(
  rawThreadGetJson: unknown,
  opts: ExportCapyBundleOpts,
): ExportCapyBundleResult {
  validateSourceId(opts.sourceId);
  const extracted = extractCapyThreadRecords(rawThreadGetJson, { repo: opts.repo });
  const redacted = redactObservableBatch({
    harness: 'capy',
    sourceId: opts.sourceId,
    records: extracted.records,
    capturePromptSummary: opts.capturePromptSummary === true,
    hashSession: (rawId) => hashExperienceSessionId(opts.hmacKey, 'capy', rawId),
    deriveEventId: (d) => deriveExperienceEventId(opts.hmacKey, d),
  });
  const header: CapyBundleHeader = {
    schema_version: EXPERIENCE_BUNDLE_VERSION,
    harness: 'capy',
    source_id: opts.sourceId,
    exported_at: (opts.now ?? new Date()).toISOString(),
    ...(extracted.threadCode ? { thread_code: extracted.threadCode } : {}),
    event_count: redacted.events.length,
  };
  const lines = [JSON.stringify(header), ...redacted.events.map((ev) => JSON.stringify(ev))];
  return {
    header,
    events: redacted.events,
    quarantinedCount: redacted.quarantined.length,
    totalRedactions: redacted.totalRedactions,
    ndjson: lines.join('\n') + '\n',
  };
}

export interface ParsedExperienceBundle {
  header: CapyBundleHeader;
  events: ObservableExperienceEventV1[];
}

/**
 * Parse a portable observable-experience-bundle/v1 NDJSON file (from Capy Path B
 * export OR Wave 2 synthetic contract-conformance fixtures for Hermes/OpenCode/Muse Code/GrokBot).
 */
export function parseExperienceBundleNdjson(rawText: string): ParsedExperienceBundle {
  const rawLines = rawText.split('\n').map((l) => l.trim()).filter(Boolean);
  if (rawLines.length === 0) {
    throw opError('invalid_params', 'Experience bundle is empty.', 'Export a non-empty bundle first with gbrain experience export-capy-bundle.');
  }
  let first: unknown;
  try {
    first = JSON.parse(rawLines[0]!);
  } catch {
    throw opError('invalid_params', 'Experience bundle header is not valid JSON.', 'Ensure the input file is an NDJSON bundle with a valid header line.');
  }
  const hdr = asRecord(first);
  if (!hdr || hdr.schema_version !== EXPERIENCE_BUNDLE_VERSION || typeof hdr.harness !== 'string') {
    throw opError('invalid_params', 'Experience bundle header missing schema_version observable-experience-bundle/v1.', 'Generate the bundle with gbrain experience export-capy-bundle.');
  }
  if (!HARNESS_SET.has(hdr.harness)) {
    throw opError('invalid_params', 'Experience bundle header has unsupported harness: ' + hdr.harness, 'Use one of: ' + EXPERIENCE_HARNESSES.join(', ') + '.');
  }
  if (hdr.source_id !== undefined) {
    if (typeof hdr.source_id !== 'string') {
      throw opError('invalid_params', 'Experience bundle header has invalid source_id.', 'Supply a valid source_id string.');
    }
    validateSourceId(hdr.source_id);
  }
  const header = hdr as unknown as CapyBundleHeader;
  const isContract = CONTRACT_CONFORMANCE_HARNESSES.has(header.harness) || header.contract_conformance === true;
  const events: ObservableExperienceEventV1[] = [];
  for (let i = 1; i < rawLines.length; i++) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLines[i]!);
    } catch {
      throw opError('invalid_params', 'Invalid JSON on experience bundle line ' + (i + 1) + '.', 'Re-export the bundle cleanly.');
    }
    if (!isValidObservableExperienceEvent(parsed)) {
      throw opError('invalid_params', 'Invalid observable-experience/v1 event on bundle line ' + (i + 1) + '.', 'Verify every event matches observable-experience/v1 with no executable top-level keys.');
    }
    const ev: ObservableExperienceEventV1 = isContract
      ? {
          ...parsed,
          missing_markers: parsed.missing_markers.includes('synthetic_contract_live_harness_unverified')
            ? parsed.missing_markers
            : [...parsed.missing_markers, 'synthetic_contract_live_harness_unverified'],
        }
      : parsed;
    if (ev.schema_version !== EXPERIENCE_SCHEMA_VERSION) {
      throw opError('invalid_params', 'Unsupported schema_version on bundle line ' + (i + 1) + '.', 'Use observable-experience/v1.');
    }
    events.push(ev);
  }
  return { header, events };
}
