/**
 * codex.ts — Codex rollout (.jsonl) adapter (cathedral-4).
 *
 * One rollout file = one session. Line shape: {timestamp, type, payload}.
 * Verified against a live local rollout 2026-08-14 (see SPEC_TARGET).
 *
 * TURN SELECTION IS STRUCTURAL, not heuristic: the human's typed text is
 * recorded as `event_msg` payload.type='user_message' (payload.message) up to
 * codex 0.152, and as `event_msg` payload.type='item_completed' with
 * item.type='UserMessage' (text content blocks) from 0.153 on (#5163); a
 * rollout carrying both shapes for one turn keeps it once
 * (isRepeatedCodexUserTurn);
 * `response_item` rows with role user/developer are INJECTED context
 * (app-context, plugin lists, instruction preambles) and are skipped
 * wholesale. A sub-agent rollout (`session_meta` payload.source.subagent,
 * e.g. the guardian auto-reviewer) receives its task only as such injected
 * context, so it has assistant turns and no user turn by design: it reports
 * `subagentRollout`, never `userTurnsMissing` drift (#6741). Assistant text comes from `response_item` payload.type='message'
 * role='assistant' output_text blocks. reasoning / tool calls / token_count
 * and every other event kind are skipped — the archive records conversation
 * text only (lossy by design).
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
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
import type { RawObservableRecord } from '../experience/schema.ts';

/**
 * Head window kept when a rollout exceeds the parse budget. Only needs to
 * cover `session_meta` (the first record) plus slack; capped at a quarter of
 * the budget so a small --max-bytes cannot spend everything on the head.
 */
const CODEX_HEAD_WINDOW_BYTES = 256 * 1024;

export const CODEX_SPEC_TARGET: HostSpecTarget = {
  id: 'codex-rollout-2026-10',
  status: 'verified',
  verifiedAt: '2026-10-05',
  references: [
    'local ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (codex CLI, live sample 2026-08-14)',
    'codex-cli 0.154.0 and 0.159.3 rollout line shapes quoted in garrytan/gbrain#5163 (observed 2026-10-05)',
    'test/fixtures/transcripts/codex-rollout.jsonl',
    'test/fixtures/transcripts/codex-rollout-0154.jsonl',
  ],
  note:
    'One JSON object per line: {timestamp: ISO, type, payload}; 0.159 adds ' +
    'ordinal/started_at_ms/completed_at_ms, ignored. type ' +
    "'session_meta' header carries payload.{id, session_id, cwd, timestamp, " +
    "cli_version, source}; identity = payload.id (per-thread; session_id is the root " +
    "session shared by forked/subagent threads), first header wins. payload.source is a string ('cli', 'exec', ...) " +
    "or {subagent: ...} for a sub-agent thread, whose task arrives only as injected context. User turns: type 'event_msg' with payload.type " +
    "'user_message' (payload.message = typed text) through 0.152; from 0.153 " +
    "type 'event_msg' with payload.type 'item_completed' and " +
    "payload.item.{type:'UserMessage', content:[{type:'text', text}]} (other " +
    'item types, AgentMessage included, skipped; non-text blocks skipped; ' +
    'both shapes for one turn kept once). Assistant turns: type ' +
    "'response_item' with payload.{type:'message', role:'assistant', " +
    "content:[{type:'output_text', text}]}. response_item rows with role " +
    'user/developer are injected context and are skipped. reasoning, ' +
    'custom_tool_call*, function_call*, token_count, world_state, ' +
    'turn_context, compacted: all skipped. Unknown fields tolerated.',
};

function textFromBlocks(content: unknown, blockType: string): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === blockType && typeof b.text === 'string' && b.text.trim()) parts.push(b.text);
  }
  return parts.join('\n').trim();
}

/**
 * #5163: a rollout written across the 0.152 -> 0.153 change can record one
 * typed turn as both `user_message` and `item_completed` UserMessage. The
 * second copy is the same text with no assistant turn between them.
 */
export function isRepeatedCodexUserTurn(previous: { role: string; text: string } | undefined, text: string): boolean {
  return previous?.role === 'user' && previous.text === text;
}

/**
 * One parsed codex rollout line, classified (mirrors openclaw.ts's
 * mapOpenclawLine precedent: the hook lane's tail-capable parser reuses the
 * SAME line→row mapping as the import adapter, so the dated CODEX_SPEC_TARGET
 * stays the single source of truth).
 *
 * `tool_call` covers `custom_tool_call` (args in payload.`input`,
 * fixture-verified) and `function_call` (args in payload.`arguments`,
 * source-verified at openai/codex tag rust-v0.147.0) — both OBSERVED keys,
 * never guessed. Args arrive as a JSON document serialized into a string;
 * parsed tolerantly (a non-JSON string stays the raw string). `*_output`
 * rows are classified `skip`: 0.147.0 persists no success/error flag on
 * them, so there is no honest `result.ok` to join — calls ship without
 * result rather than with an inferred one.
 */
export interface CodexObservableOptions {
  includeObservableEvents?: boolean;
  sessionId?: string;
  parentSessionId?: string;
  harnessVersion?: string;
  repo?: string;
}

export type CodexLineResult =
  | { kind: 'session'; sessionId?: string; parentSessionId?: string; cwd?: string; startedAt?: string; cliVersion?: string; modelProvider?: string; subagent?: true; source?: string }
  | { kind: 'user'; message: TranscriptMessage; observableEvents?: RawObservableRecord[] }
  | { kind: 'assistant'; message: TranscriptMessage; observableEvents?: RawObservableRecord[] }
  | { kind: 'tool_call'; name: string; input: unknown; callId?: string; observableEvents?: RawObservableRecord[] }
  | { kind: 'boundary'; observableEvents?: RawObservableRecord[] }
  | { kind: 'skip'; observableEvents?: RawObservableRecord[]; droppedExcluded?: { hidden_reasoning: number; internal_prompts: number } };

function tolerantJson(v: unknown): unknown {
  if (typeof v !== 'string') return v ?? null;
  try {
    return JSON.parse(v);
  } catch {
    return v; // a non-JSON args string is still the honest payload
  }
}

/** Map one ALREADY-JSON-PARSED codex rollout line. */
/**
 * GST-3216: `session_meta` sources a person types into (the CLI and the IDE extension). `exec` is headless (a script or
 * another agent drives it) and a sub-agent rollout is another agent's, so their user turns stay speaker-unknown.
 */
const CODEX_INTERACTIVE_SOURCES: readonly string[] = ['cli', 'vscode'];

function parseCodexToolOutputEnvelope(rawOutput: unknown): { stdout: string; stderr?: string; exitStatus: number | null; ok: boolean | null; missingMarkers: string[] } {
  const rawStr = typeof rawOutput === 'string' ? rawOutput : rawOutput === null || rawOutput === undefined ? '' : JSON.stringify(rawOutput);
  let exitStatus: number | null = null;
  let ok: boolean | null = null;
  let stdout = rawStr;
  let stderr: string | undefined;
  if (rawStr.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawStr) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const meta = (parsed.metadata && typeof parsed.metadata === 'object' ? parsed.metadata : parsed) as Record<string, unknown>;
        if (typeof meta.exit_code === 'number') exitStatus = meta.exit_code;
        else if (typeof meta.exitCode === 'number') exitStatus = meta.exitCode;
        if (typeof meta.ok === 'boolean') ok = meta.ok;
        else if (exitStatus !== null) ok = exitStatus === 0;
        if (typeof parsed.output === 'string') stdout = parsed.output;
        else if (typeof parsed.stdout === 'string') stdout = parsed.stdout;
        if (typeof parsed.stderr === 'string') stderr = parsed.stderr;
      }
    } catch { /* raw output string */ }
  }
  const missingMarkers: string[] = [];
  if (exitStatus === null) missingMarkers.push('exit_status_omitted_by_harness');
  if (ok === null) missingMarkers.push('ok_flag_omitted_by_harness');
  return { stdout, ...(stderr !== undefined ? { stderr } : {}), exitStatus, ok, missingMarkers };
}

export function mapCodexLine(entry: unknown, opts?: CodexObservableOptions): CodexLineResult {
  if (typeof entry !== 'object' || entry === null) return { kind: 'skip' };
  const e = entry as Record<string, unknown>;
  const payload = (typeof e.payload === 'object' && e.payload !== null ? e.payload : {}) as Record<string, unknown>;
  const lineTs = utcTimestamp(e.timestamp);
  const includeObs = opts?.includeObservableEvents === true;
  const sid = opts?.sessionId || 'unknown';
  const parentSid = opts?.parentSessionId;
  const ver = opts?.harnessVersion;

  if (e.type === 'session_meta') {
    const ownId = (typeof payload.id === 'string' && payload.id) || (typeof payload.session_id === 'string' && payload.session_id) || undefined;
    const rootId = typeof payload.session_id === 'string' && payload.session_id && payload.session_id !== ownId ? payload.session_id : undefined;
    return {
      kind: 'session',
      // #4981: payload.id is the per-thread identity (present in every real rollout
      // and embedded in its filename); payload.session_id is the ROOT session shared
      // by every forked/subagent thread. Keying on session_id collapsed children onto
      // the parent's page. session_id stays as the legacy/fixture fallback.
      sessionId: ownId,
      ...(rootId ? { parentSessionId: rootId } : {}),
      cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
      startedAt: typeof payload.timestamp === 'string' ? utcTimestamp(payload.timestamp) : lineTs || undefined,
      cliVersion: typeof payload.cli_version === 'string' ? payload.cli_version : undefined,
      modelProvider: typeof payload.model_provider === 'string' ? payload.model_provider : undefined,
      ...(typeof payload.source === 'object' && payload.source !== null && 'subagent' in payload.source ? { subagent: true as const } : {}),
      ...(typeof payload.source === 'string' ? { source: payload.source } : {}),
    };
  }
  if (e.type === 'compacted') {
    if (!includeObs) return { kind: 'boundary' };
    return {
      kind: 'boundary',
      observableEvents: [{
        kind: 'gap_marker',
        timestamp: lineTs || new Date(0).toISOString(),
        raw_session_id: sid,
        ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
        ...(ver ? { harness_version: ver } : {}),
        gap_reason: 'rotation',
        missing_markers: ['compaction_boundary'],
        ...(opts?.repo ? { repo: opts.repo } : {}),
      }],
    };
  }
  if (e.type === 'event_msg' && payload.type === 'user_message') {
    const text = typeof payload.message === 'string' ? payload.message.trim() : '';
    if (!text) return { kind: 'skip' };
    return {
      kind: 'user',
      message: { role: 'user', timestamp: lineTs, text },
      ...(includeObs ? {
        observableEvents: [{
          kind: 'user_message',
          timestamp: lineTs || new Date(0).toISOString(),
          raw_session_id: sid,
          ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
          ...(ver ? { harness_version: ver } : {}),
          text,
          ...(opts?.repo ? { repo: opts.repo } : {}),
        }],
      } : {}),
    };
  }
  if (e.type === 'event_msg' && payload.type === 'item_completed') {
    // #5163: codex >= 0.153 records the typed turn only as an item_completed
    // UserMessage. Every other item type is skipped: AgentMessage duplicates
    // the response_item output_text row, command/tool items are not text.
    const item = (typeof payload.item === 'object' && payload.item !== null ? payload.item : {}) as Record<string, unknown>;
    if (item.type !== 'UserMessage') return { kind: 'skip' };
    const text = textFromBlocks(item.content, 'text');
    if (!text) return { kind: 'skip' };
    return {
      kind: 'user',
      message: { role: 'user', timestamp: lineTs, text },
      ...(includeObs ? {
        observableEvents: [{
          kind: 'user_message',
          timestamp: lineTs || new Date(0).toISOString(),
          raw_session_id: sid,
          ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
          ...(ver ? { harness_version: ver } : {}),
          text,
          ...(opts?.repo ? { repo: opts.repo } : {}),
        }],
      } : {}),
    };
  }
  if (e.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
    const text = textFromBlocks(payload.content, 'output_text');
    if (!text) return { kind: 'skip' };
    return {
      kind: 'assistant',
      message: { role: 'assistant', timestamp: lineTs, text },
      ...(includeObs ? {
        observableEvents: [{
          kind: 'assistant_message',
          timestamp: lineTs || new Date(0).toISOString(),
          raw_session_id: sid,
          ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
          ...(ver ? { harness_version: ver } : {}),
          text,
          ...(opts?.repo ? { repo: opts.repo } : {}),
        }],
      } : {}),
    };
  }
  if (e.type === 'response_item' && (payload.type === 'custom_tool_call' || payload.type === 'function_call')) {
    const name = typeof payload.name === 'string' && payload.name ? payload.name : null;
    if (!name) return { kind: 'skip' };
    const rawArgs = payload.type === 'custom_tool_call' ? payload.input : payload.arguments;
    const parsedInput = tolerantJson(rawArgs);
    const callId = typeof payload.call_id === 'string' ? payload.call_id : typeof payload.id === 'string' ? payload.id : undefined;
    return {
      kind: 'tool_call',
      name,
      input: parsedInput,
      ...(callId ? { callId } : {}),
      ...(includeObs ? {
        observableEvents: [{
          kind: 'tool_call',
          timestamp: lineTs || new Date(0).toISOString(),
          raw_session_id: sid,
          ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
          ...(ver ? { harness_version: ver } : {}),
          ...(callId ? { tool_call_id: callId, anchor: callId } : {}),
          tool_name: name,
          raw_input: parsedInput,
          ...(opts?.repo ? { repo: opts.repo } : {}),
        }],
      } : {}),
    };
  }
  if (includeObs && e.type === 'response_item' && (payload.type === 'custom_tool_call_output' || payload.type === 'function_call_output')) {
    const callId = typeof payload.call_id === 'string' ? payload.call_id : typeof payload.id === 'string' ? payload.id : undefined;
    const out = parseCodexToolOutputEnvelope(payload.output);
    return {
      kind: 'skip',
      observableEvents: [{
        kind: 'tool_result',
        timestamp: lineTs || new Date(0).toISOString(),
        raw_session_id: sid,
        ...(parentSid ? { raw_parent_session_id: parentSid } : {}),
        ...(ver ? { harness_version: ver } : {}),
        ...(callId ? { tool_call_id: callId, anchor: callId } : {}),
        raw_stdout: out.stdout,
        ...(out.stderr !== undefined ? { raw_stderr: out.stderr } : {}),
        exit_status: out.exitStatus,
        ok: out.ok,
        ...(out.missingMarkers.length > 0 ? { missing_markers: out.missingMarkers } : {}),
        ...(opts?.repo ? { repo: opts.repo } : {}),
      }],
    };
  }
  if (includeObs && e.type === 'response_item' && (payload.type === 'reasoning' || 'encrypted_content' in payload)) {
    return { kind: 'skip', droppedExcluded: { hidden_reasoning: 1, internal_prompts: 0 } };
  }
  if (includeObs && e.type === 'response_item' && payload.type === 'message' && (payload.role === 'user' || payload.role === 'developer' || payload.role === 'system')) {
    return { kind: 'skip', droppedExcluded: { hidden_reasoning: 0, internal_prompts: 1 } };
  }
  // reasoning, *_output rows, injected user/developer response_items,
  // telemetry events: skipped by design.
  return { kind: 'skip' };
}

export const codexAdapter: TranscriptAdapter = {
  format: 'codex',
  specTarget: CODEX_SPEC_TARGET,

  detect(path: string, sample: Buffer): boolean {
    if (!path.endsWith('.jsonl')) return false;
    const firstLine = sample.toString('utf8').split('\n', 1)[0]?.trim();
    if (!firstLine || !firstLine.startsWith('{')) return false;
    try {
      const obj = JSON.parse(firstLine) as Record<string, unknown>;
      // STRUCTURAL check — a substring sniff misdetects any transcript whose
      // first message merely QUOTES rollout text (realistic for this repo's
      // own users) and would strand it in the drift lane.
      return obj !== null && typeof obj === 'object' && obj.type === 'session_meta';
    } catch {
      // First line truncated by the sample window (oversized session_meta):
      // fall back to the key sniff for exactly that case.
      return firstLine.includes('"session_meta"') && firstLine.includes('"payload"');
    }
  },

  async *parse(path: string, opts: ParseSessionsOpts = {}): AsyncGenerator<ParsedSession, FileDiagnostics> {
    const budget = Math.max(1, Math.floor(opts.maxBytes ?? TRANSCRIPT_JSONL_HARD_CAP));
    const size = statSync(path).size;
    let raw: string;
    let bytesRead: number;
    let truncated = false;
    if (size <= budget) {
      raw = readFileSync(path, 'utf8');
      bytesRead = size;
    } else {
      // Bounded degrade rather than rejecting the file: the read stays within
      // budget, but a huge rollout still contributes its session.
      //
      // NOTE: this is NOT "what the claude-code adapter does". That adapter's
      // import path (parseClaudeSessionFile) throws over cap like the others;
      // only the hook lane's parseTranscript tail-reads. Oversized *claude*
      // sessions still contribute nothing — this adapter is the first to
      // degrade, which is a deliberate divergence, not parity.
      //
      // HEAD + TAIL, not tail alone: `session_meta` — session_id, cwd,
      // cli_version, provenance — is the FIRST record of a rollout (verified:
      // line 0, byte 0). A pure tail read imports the newest turns with no
      // identity, so the head window is what keeps the session attributable.
      truncated = true;
      const head = Math.min(CODEX_HEAD_WINDOW_BYTES, Math.floor(budget / 4));
      const tail = budget - head;
      const fd = openSync(path, 'r');
      try {
        const hbuf = Buffer.alloc(head);
        const hn = readSync(fd, hbuf, 0, head, 0);
        const tbuf = Buffer.alloc(tail);
        const tn = readSync(fd, tbuf, 0, tail, size - tail);
        // The join is a line boundary neither side owns; both partials fail
        // JSON.parse and land in skippedLines, which is the honest accounting.
        raw = hbuf.subarray(0, hn).toString('utf8') + '\n' + tbuf.subarray(0, tn).toString('utf8');
        bytesRead = hn + tn;
      } finally {
        closeSync(fd);
      }
    }
    let skippedLines = 0;
    let sessionId = '';
    let cwd: string | undefined;
    let startedAt = '';
    let subagent = false;
    let interactive = false;
    const messages: TranscriptMessage[] = [];
    let rawMeta: Record<string, unknown> | undefined;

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
      const mapped = mapCodexLine(entry);
      if (mapped.kind === 'session') {
        // #4981: first header wins — a child rollout carries its inherited parent
        // session_meta later in the file; it must not rewrite identity/cwd/start.
        if (rawMeta) continue;
        if (mapped.sessionId) sessionId = mapped.sessionId;
        if (mapped.cwd) cwd = mapped.cwd;
        if (mapped.startedAt) startedAt = mapped.startedAt;
        subagent = mapped.subagent === true;
        interactive = !subagent && CODEX_INTERACTIVE_SOURCES.includes(mapped.source ?? '');
        rawMeta = {
          session_id: sessionId,
          cwd: cwd ?? null,
          cli_version: mapped.cliVersion ?? null,
          model_provider: mapped.modelProvider ?? null,
          source_path: path,
        };
        continue;
      }
      if (mapped.kind === 'user' && isRepeatedCodexUserTurn(messages.at(-1), mapped.message.text)) continue;
      if (mapped.kind === 'user' || mapped.kind === 'assistant') {
        messages.push(mapped.message);
        continue;
      }
      // tool_call / boundary / skip: the ARCHIVE records conversation text
      // only (lossy by design) — the hook lane's parseCodexHookTranscript is
      // the consumer that keeps calls and boundary positions.
    }

    const userless = messages.length > 0 && !messages.some((m) => m.role === 'user');
    let sessions = 0;
    if (messages.length > 0) {
      sessions = 1;
      const sid = sessionId || basename(path, '.jsonl');
      yield {
        meta: {
          harness: 'codex',
          sessionId: sid,
          cwd,
          startedAt: startedAt || messages[0].timestamp || undefined,
          raw: rawMeta ?? { session_id: sid, source_path: path },
          ...(interactive ? { ownerBasis: 'session_user' as const } : {}),
        },
        messages,
      };
    }
    return {
      bytesRead,
      skippedLines,
      truncated,
      sessions,
      zeroSessionsReason:
        sessions === 0 ? 'no user turns (user_message or item_completed UserMessage) or assistant message items in rollout' : undefined,
      userTurnsMissing: userless && !subagent ? true : undefined,
      subagentRollout: userless && subagent ? true : undefined,
    };
  },
};
