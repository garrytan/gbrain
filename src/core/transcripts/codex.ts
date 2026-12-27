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

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { archiveMessageId } from './archive-message-id.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { HostSpecTarget } from '../bootstrap/host-specs.ts';
import type {
  FileDiagnostics,
  ParsedSession,
  ParseSessionsOpts,
  TranscriptAdapter,
  TranscriptMessage,
} from './types.ts';
import { utcTimestamp } from './types.ts';
import { LibraryMarkTracker } from '../libraries/session-mark.ts';
import { jsonlLines, observeSkippedRange } from '../../libraries/transcript-side-reads.ts';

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
    "or {subagent: ...} for a sub-agent thread, whose task arrives only as injected context. The app-server writes 'vscode' " +
    "for every client, whose name is in payload.originator (openai/codex bdb67be, 2026-12-22). User turns: type 'event_msg' with payload.type " +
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

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const RESUMED_ROLLOUT_RE = new RegExp(`-(${UUID})_(${UUID})\\.jsonl$`, 'i');

/**
 * #12714: a resumed thread goes on in a new rollout, `rollout-<ts>-<thread id>_<rollout id>.jsonl`, whose session_meta
 * keeps the thread id and which holds only the turns after the resume. Null for every other rollout name.
 */
export function resumedCodexRollout(path: string): { threadId: string; rolloutId: string } | null {
  const m = RESUMED_ROLLOUT_RE.exec(path);
  return m && m[1]!.toLowerCase() !== m[2]!.toLowerCase() ? { threadId: m[1]!, rolloutId: m[2]! } : null;
}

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
 * typed turn as both `user_message` and `item_completed` UserMessage, one
 * right after the other. Only that counts as a copy: the same text in the same
 * shape, or with any record between the two, was typed again.
 */
export function isRepeatedCodexUserTurn(previous: CodexUserLine | null, line: CodexUserLine): boolean {
  return previous !== null && previous.shape !== line.shape && previous.message.text === line.message.text;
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
/** Config key opting into Codex guardian_review approval rollouts (default false). */
export const CODEX_INCLUDE_GUARDIAN_KEY = 'transcripts.codex.include_guardian';

/** Whether Codex guardian_review approval rollouts are enabled by config (default false). */
export async function isCodexGuardianIncluded(engine: Pick<BrainEngine, 'getConfig'>): Promise<boolean> {
  try {
    const value = await engine.getConfig(CODEX_INCLUDE_GUARDIAN_KEY);
    return value != null && ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
  } catch (err) { // silent-read-ok: opt-in guardian flag defaults off on transient config read error
    rethrowCapabilityRefusal(err);
    return false;
  }
}

/**
 * Lightweight first-line header peek for discovery/status: returns true only
 * when the rollout's first JSONL record is a positively identified Codex
 * `guardian_review` `session_meta`. Fails closed to `false` on unreadable or
 * non-JSON lines so discovery never drops an unknown or drifted rollout.
 */
export function isCodexGuardianRolloutFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    const step = 8192;
    let firstLine = '';
    while (total < CODEX_HEAD_WINDOW_BYTES) {
      const want = Math.min(step, CODEX_HEAD_WINDOW_BYTES - total);
      const chunk = Buffer.allocUnsafe(want);
      const n = readSync(fd, chunk, 0, want, total);
      if (n <= 0) break;
      const slice = n === want ? chunk : chunk.subarray(0, n);
      chunks.push(slice);
      total += n;
      const text = Buffer.concat(chunks, total).toString('utf8');
      const nl = text.indexOf('\n');
      if (nl !== -1) {
        const candidate = text.slice(0, nl).trim();
        if (candidate) { firstLine = candidate; break; }
      }
      if (n < want) break;
    }
    if (!firstLine && total > 0) {
      for (const rawLine of Buffer.concat(chunks, total).toString('utf8').split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed) { firstLine = trimmed; break; }
      }
    }
    if (!firstLine) return false;
    const entry = JSON.parse(firstLine) as Record<string, unknown>;
    if (entry?.type !== 'session_meta' || typeof entry.payload !== 'object' || entry.payload === null) return false;
    return isCodexGuardianReviewPayload(entry.payload as Record<string, unknown>);
  } catch { // silent-read-ok: unreadable or non-JSON rollout fails closed to false so discovery never hides drift
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Narrowly identifies Codex guardian_review approval rollouts from session_meta
 * payload (`thread_source === 'guardian_review'` or `source.subagent.other === 'guardian'`).
 * Non-guardian subagents (e.g. `thread_spawn`, `review`, other roles) return false.
 */
export function isCodexGuardianReviewPayload(payload: Record<string, unknown>): boolean {
  if (payload.thread_source === 'guardian_review' || payload.source === 'guardian_review') return true;
  if (typeof payload.source === 'object' && payload.source !== null) {
    const src = payload.source as Record<string, unknown>;
    if (src.thread_source === 'guardian_review') return true;
    if (src.subagent === 'guardian' || src.subagent === 'guardian_review') return true;
    if (typeof src.subagent === 'object' && src.subagent !== null) {
      const sub = src.subagent as Record<string, unknown>;
      if (sub.other === 'guardian' || sub.other === 'guardian_review' || sub.thread_source === 'guardian_review') return true;
    }
  }
  return false;
}

export type CodexUserLine = Extract<CodexLineResult, { kind: 'user' }>;

export type CodexLineResult =
  | { kind: 'session'; sessionId?: string; cwd?: string; startedAt?: string; cliVersion?: string; modelProvider?: string; subagent?: true; guardianReview?: true; source?: string; originator?: string }
  | { kind: 'user'; message: TranscriptMessage; shape: 'user_message' | 'item_completed' }
  | { kind: 'assistant'; message: TranscriptMessage }
  | { kind: 'tool_call'; name: string; input: unknown }
  | { kind: 'boundary' }
  | { kind: 'skip' };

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
/**
 * #12725: `source` does not name the client: the app-server records `vscode` for every program that opens a thread, and
 * `originator` carries the client's own name (Claude Code's Codex plugin writes `Claude Code`). These are Codex's own
 * clients a person types into, as openai/codex names them; `codex_cli_rs` is the CLI before the app-server. Any other
 * name, a new Codex client included, is not shown to be a person until it is listed here. Rollouts from releases that
 * wrote no originator keep the source rule.
 */
const CODEX_INTERACTIVE_ORIGINATORS: readonly string[] = [
  'codex_cli_rs', 'codex-tui', 'codex_vscode', 'Codex Desktop',
  'codex_work_desktop', 'codex_work_web', 'codex_work_mobile',
  'codex_atlas', 'codex_chatgpt_desktop', 'codex_chatgpt_ios_remote', 'codex_chatgpt_android_remote',
];

/** Whether a rollout's header names a client that is not one of Codex's own. */
export function isOtherCodexClient(originator: string | undefined): boolean {
  return originator !== undefined && !CODEX_INTERACTIVE_ORIGINATORS.includes(originator);
}

function isPersonTyped(source: string | undefined, originator: string | undefined): boolean {
  return CODEX_INTERACTIVE_SOURCES.includes(source ?? '') && !isOtherCodexClient(originator);
}

export function mapCodexLine(entry: unknown): CodexLineResult {
  if (typeof entry !== 'object' || entry === null) return { kind: 'skip' };
  const e = entry as Record<string, unknown>;
  const payload = (typeof e.payload === 'object' && e.payload !== null ? e.payload : {}) as Record<string, unknown>;
  const lineTs = utcTimestamp(e.timestamp);
  if (e.type === 'session_meta') {
    return {
      kind: 'session',
      // #4981: payload.id is the per-thread identity (present in every real rollout
      // and embedded in its filename); payload.session_id is the ROOT session shared
      // by every forked/subagent thread. Keying on session_id collapsed children onto
      // the parent's page. session_id stays as the legacy/fixture fallback.
      sessionId:
        (typeof payload.id === 'string' && payload.id) ||
        (typeof payload.session_id === 'string' && payload.session_id) ||
        undefined,
      cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined,
      startedAt: typeof payload.timestamp === 'string' ? utcTimestamp(payload.timestamp) : lineTs || undefined,
      cliVersion: typeof payload.cli_version === 'string' ? payload.cli_version : undefined,
      modelProvider: typeof payload.model_provider === 'string' ? payload.model_provider : undefined,
      ...(typeof payload.source === 'object' && payload.source !== null && 'subagent' in payload.source ? { subagent: true as const } : {}),
      ...(isCodexGuardianReviewPayload(payload) ? { guardianReview: true as const } : {}),
      ...(typeof payload.source === 'string' ? { source: payload.source } : {}),
      ...(typeof payload.originator === 'string' ? { originator: payload.originator } : {}),
    };
  }
  if (e.type === 'compacted') return { kind: 'boundary' };
  if (e.type === 'event_msg' && payload.type === 'user_message') {
    const text = typeof payload.message === 'string' ? payload.message.trim() : '';
    return text ? { kind: 'user', shape: payload.type, message: { role: 'user', timestamp: lineTs, text } } : { kind: 'skip' };
  }
  if (e.type === 'event_msg' && payload.type === 'item_completed') {
    // #5163: codex >= 0.153 records the typed turn only as an item_completed
    // UserMessage. Every other item type is skipped: AgentMessage duplicates
    // the response_item output_text row, command/tool items are not text.
    const item = (typeof payload.item === 'object' && payload.item !== null ? payload.item : {}) as Record<string, unknown>;
    if (item.type !== 'UserMessage') return { kind: 'skip' };
    const text = textFromBlocks(item.content, 'text');
    return text ? { kind: 'user', shape: payload.type, message: { role: 'user', timestamp: lineTs, text } } : { kind: 'skip' };
  }
  if (e.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
    const text = textFromBlocks(payload.content, 'output_text');
    return text ? { kind: 'assistant', message: { role: 'assistant', timestamp: lineTs, text } } : { kind: 'skip' };
  }
  if (e.type === 'response_item' && (payload.type === 'custom_tool_call' || payload.type === 'function_call')) {
    const name = typeof payload.name === 'string' && payload.name ? payload.name : null;
    if (!name) return { kind: 'skip' };
    const rawArgs = payload.type === 'custom_tool_call' ? payload.input : payload.arguments;
    return { kind: 'tool_call', name, input: tolerantJson(rawArgs) };
  }
  // reasoning, *_output rows, injected user/developer response_items,
  // telemetry events: skipped by design.
  return { kind: 'skip' };
}

/** The lines of the head window, then of everything from tailStart on. What lies between is only checked for library text. */
function* headAndTailLines(path: string, head: number, tailStart: number, library: LibraryMarkTracker): Generator<string, void> {
  let line = '';
  for (line of jsonlLines(path, 0, head)) yield line;
  // The join is a line boundary neither side owns; both partials fail
  // JSON.parse and land in skippedLines, which is the honest accounting.
  observeSkippedRange(path, Math.max(0, head - Buffer.byteLength(line)), tailStart, library); // from the line the head window cut
  yield* jsonlLines(path, tailStart);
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
    // Read in pieces, so without an explicit maxBytes the size of a rollout has no limit.
    const budget = opts.maxBytes === undefined ? Infinity : Math.max(1, Math.floor(opts.maxBytes));
    const size = statSync(path).size;
    const library = new LibraryMarkTracker();
    const truncated = size > budget;
    const bytesRead = Math.min(size, budget);
    let lines = jsonlLines(path);
    if (truncated) {
      // Bounded degrade rather than rejecting the file: the read stays within
      // budget, but a huge rollout still contributes its session. (An explicit
      // cap makes the claude-code adapter throw instead.)
      //
      // HEAD + TAIL, not tail alone: `session_meta` — session_id, cwd,
      // cli_version, provenance — is the FIRST record of a rollout (verified:
      // line 0, byte 0). A pure tail read imports the newest turns with no
      // identity, so the head window is what keeps the session attributable.
      const head = Math.min(CODEX_HEAD_WINDOW_BYTES, Math.floor(budget / 4));
      lines = headAndTailLines(path, head, size - (budget - head), library);
    }
    let skippedLines = 0;
    let sessionId = '';
    let cwd: string | undefined;
    let startedAt = '';
    let subagent = false;
    let guardianReview = false;
    let interactive = false;
    let savedInteractive = false;
    const messages: TranscriptMessage[] = [];
    const repeatedIds: string[] = [];
    let previousUser: CodexUserLine | null = null;
    let rawMeta: Record<string, unknown> | undefined;

    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      const lineBefore = previousUser;
      previousUser = null;
      let entry: unknown;
      try {
        entry = JSON.parse(t);
      } catch {
        skippedLines++;
        continue;
      }
      library.observe(entry);
      const mapped = mapCodexLine(entry);
      if (mapped.kind === 'session') {
        // #4981: first header wins — a child rollout carries its inherited parent
        // session_meta later in the file; it must not rewrite identity/cwd/start.
        if (rawMeta) continue;
        if (mapped.sessionId) sessionId = mapped.sessionId;
        if (mapped.cwd) cwd = mapped.cwd;
        if (mapped.startedAt) startedAt = mapped.startedAt;
        subagent = mapped.subagent === true;
        guardianReview = mapped.guardianReview === true;
        if (guardianReview && !opts.includeGuardian) {
          return {
            bytesRead,
            skippedLines: 0,
            truncated: false,
            sessions: 0,
            expectedEmpty: true,
            guardianReviewSkipped: true,
            zeroSessionsReason: 'codex guardian_review rollout skipped by default (pass --include-guardian or set transcripts.codex.include_guardian true to import)',
          };
        }
        interactive = !subagent && !guardianReview && isPersonTyped(mapped.source, mapped.originator);
        savedInteractive = !subagent && !guardianReview && CODEX_INTERACTIVE_SOURCES.includes(mapped.source ?? '');
        rawMeta = {
          session_id: sessionId,
          cwd: cwd ?? null,
          cli_version: mapped.cliVersion ?? null,
          model_provider: mapped.modelProvider ?? null,
          source_path: path,
        };
        continue;
      }
      if (mapped.kind === 'user' && isRepeatedCodexUserTurn(lineBefore, mapped)) {
        // A bounded read whose cut lay between the two copies saved this one. The archive has to know that it is still here.
        repeatedIds.push(archiveMessageId(mapped.message));
        continue;
      }
      if (mapped.kind === 'user' || mapped.kind === 'assistant') {
        if (mapped.kind === 'user') previousUser = mapped;
        messages.push(library.keep(mapped.message));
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
      const resumed = resumedCodexRollout(path);
      yield {
        meta: {
          harness: 'codex',
          sessionId: sid,
          ...(resumed?.threadId.toLowerCase() === sid.toLowerCase() ? { segmentId: resumed.rolloutId } : {}),
          cwd,
          startedAt: startedAt || messages[0].timestamp || undefined,
          raw: rawMeta ?? { session_id: sid, source_path: path },
          ...(interactive ? { ownerBasis: 'session_user' as const } : {}),
          ...(savedInteractive && !interactive ? { savedOwnerBasis: 'session_user' as const } : {}),
        },
        messages,
        ...(repeatedIds.length ? { filteredMessageIds: repeatedIds } : {}),
      };
    }
    return {
      bytesRead,
      skippedLines,
      truncated,
      sessions,
      zeroSessionsReason:
        sessions === 0 ? 'no user turns (user_message or item_completed UserMessage) or assistant message items in rollout' : undefined,
      userTurnsMissing: userless && !subagent && !guardianReview ? true : undefined,
      subagentRollout: userless && (subagent || guardianReview) ? true : undefined,
    };
  },
};
