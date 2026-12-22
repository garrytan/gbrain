/**
 * claude-code-jsonl.ts — Claude Code session-transcript (.jsonl) parser
 * (agent-bootstrap plan: G3, A6, S3#8).
 *
 * Registered as a DATED spec target (same discipline as
 * bootstrap/host-specs.ts): the transcript line shapes are a host format
 * gbrain does not control, so every assumption is pinned to SPEC_TARGET
 * below and the scrubbed fixture at
 * test/fixtures/conversation-formats/claude-code.jsonl. When Claude Code
 * changes the format, `bytes>0 && turns==0` in the session-end hook raises
 * the LOUD parser-drift signal [G3] — "the agent stopped learning" is never
 * silent.
 *
 * Line shapes handled:
 *   - type 'user'/'assistant' with message.content as string or block array;
 *     text blocks are extracted verbatim, non-text blocks become placeholders
 *     ([tool: name] / [tool result] / [thinking] / [image]) so the corpus
 *     records THAT a tool ran, never its payload.
 *   - user tool_result blocks that carry human input keep their [tool result]
 *     placeholder turn (preserving archive message IDs) and emit a follow-up
 *     user turn for: (a) is_error === true rejections matching Claude Code's
 *     anchored rejection-with-reason prefix, and (b) is_error !== true results
 *     joined by tool_use_id to a preceding non-skipped assistant AskUserQuestion
 *     tool_use block.
 *   - type 'attachment' entries with attachment.type === 'queued_command' and
 *     commandMode === 'prompt' (human or absent origin, non-wrapper, non-meta)
 *     become user turns in file order; other attachments stay out.
 *   - root isSidechain/isMeta/isCompactSummary exactly true entries are skipped.
 *   - user text with a non-empty structured origin.kind other than 'human'
 *     is excluded; absent/unstructured origins stay compatible. Non-text
 *     placeholders and assistant text are retained, not classified by origin.
 *   - type 'summary' entries and system/compact-boundary entries are skipped.
 *   - malformed lines are counted (skippedLines), never fatal.
 *
 * Path confinement is the CALLER's job (src/commands/hook.ts), via the
 * exported `confineTranscriptPath` helper [S3#8]: contained in
 * ~/.claude/projects, `.jsonl` extension, lstat-rejected symlinks, byte cap.
 */

import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPathContained } from '../path-confine.ts';
import { detectWslMountRoot, translateWindowsPath } from '../wsl-paths.ts';
import { stripPastedContent } from './pasted-content.ts';
import { claudeProjectsDir, type HostSpecTarget } from '../bootstrap/host-specs.ts';
import type { WindowTurn } from '../context/entity-salience.ts';
import { isCandidateWriteToolCall } from '../facts/write-promise-ops.ts';

// ── Spec target [ENG-7 discipline, G3/A6] ───────────────────────────────────

export const SPEC_TARGET: HostSpecTarget = {
  id: 'claude-code-transcript-2026-08',
  status: 'verified',
  verifiedAt: '2026-08-08',
  references: [
    'https://code.claude.com/docs/en/hooks (transcript_path)',
    'test/fixtures/conversation-formats/claude-code.jsonl',
  ],
  note:
    'One JSON object per line under ~/.claude/projects/<slug>/<session>.jsonl. ' +
    'Turn lines: {type: "user"|"assistant", message: {role, content}, ' +
    'isSidechain?, uuid, sessionId, timestamp, …}, plus mid-turn human ' +
    '{type: "attachment", attachment: {type: "queued_command", commandMode: "prompt", prompt}} ' +
    'records. content is a string or a block array ({type: "text"|"tool_use"|"tool_result"|"thinking"|"image", …}). ' +
    'Host-provenanced user tool-rejection reasons (is_error:true + host denial metadata + anchored prefix) ' +
    'and tool_use_id-joined AskUserQuestion answers (emitted as assistant question + user answer pairs) ' +
    'are extracted alongside [tool result]. Root isSidechain/isMeta/isCompactSummary: true, non-human ' +
    'origin.kind, and relayed cross-session/teammate/agent envelopes are excluded. Unknown fields tolerated elsewhere.',
};

// ── Byte caps ───────────────────────────────────────────────────────────────

/** Default parse budget: over this, only the newest tail is read. */
export const TRANSCRIPT_MAX_BYTES_DEFAULT = 10 * 1024 * 1024;

/** Confinement hard cap [S3#8]: files above this are rejected outright. */
export const TRANSCRIPT_HARD_CAP_BYTES = 50 * 1024 * 1024;

/** Per-tool-result byte cap for write-promise envelope decoding (no mid-JSON slicing). */
export const WRITE_RESULT_META_MAX_BYTES = 64 * 1024;

// ── Confinement [S3#8] ──────────────────────────────────────────────────────

export type ConfineTranscriptResult =
  | { ok: true; path: string; size: number; absent?: boolean }
  | { ok: false; reason: 'missing_path' | 'not_jsonl' | 'unreadable' | 'symlink' | 'not_file' | 'too_large' | 'outside_projects_dir' };

/**
 * Validate an untrusted `transcript_path` from hook stdin. Checks, in order:
 * string-typed, `.jsonl` extension, lstat succeeds (the file itself is
 * lstat'ed so a symlink is SEEN, never followed), regular file, byte cap,
 * and realpath containment in ~/.claude/projects (`isPathContained` resolves
 * intermediate symlinked directories, so a planted dir-symlink that escapes
 * the tree also fails). Fail-closed on every error — with ONE deliberate
 * exception (#5465): an ENOENT leaf whose parent resolves inside the tree
 * validates ok with `absent: true`, because Claude Code writes transcripts
 * asynchronously and a not-yet-created file has nothing to read (the same
 * trust as no transcript_path at all). #6739 extends it to an absent project
 * folder that is a direct child of an existing ancestor inside the tree, with
 * no ".." segment. Any deeper absent path, or any other lstat failure, still
 * fails closed.
 *
 * Cross-OS install (#4522, Claude Code on the Windows host + gbrain in WSL):
 * the hook stdin's transcript_path arrives as a Windows drive literal
 * (`C:\Users\…\.claude\projects\…\session.jsonl`). Under WSL that literal is
 * translated to the automount view (`/mnt/c/…`) BEFORE the lstat; on any
 * non-WSL host `detectWslMountRoot()` is null and the path is used verbatim
 * (native Windows lstats drive paths fine; macOS/plain Linux keep failing
 * `unreadable` as before). The containment root translates the same way (a
 * CLAUDE_CONFIG_DIR carrying a Windows literal, the #4324 interaction).
 * When no explicit root is in play, the ONLY accepted fallback root is the
 * session's known config tree on the mounted drive: the Windows
 * user-profile pattern `<mount>/<drive>/Users/<profile>/.claude/projects`
 * (wave-g tightening — the earlier first-`.claude/projects`-marker
 * derivation let an attacker-controlled hook stdin pass under ANY such dir,
 * e.g. `C:\evil\.claude\projects\x.jsonl`). Still transcripts-dir
 * confinement [S3#8], just rooted Windows-side, since the WSL-side
 * `$HOME/.claude/projects` can never contain a Windows-home transcript;
 * anything outside CLAUDE_CONFIG_DIR / that profile tree is rejected.
 *
 * `opts.root` and `opts.wslMountRoot` are TEST SEAMS — production callers use
 * the defaults (`wslMountRoot: null` means "not under WSL").
 */
export function confineTranscriptPath(
  p: unknown,
  opts: { root?: string; maxBytes?: number; wslMountRoot?: string | null; allowOversize?: boolean } = {},
): ConfineTranscriptResult {
  if (typeof p !== 'string' || p.length === 0) return { ok: false, reason: 'missing_path' };
  if (!p.endsWith('.jsonl')) return { ok: false, reason: 'not_jsonl' };
  const mountRoot = opts.wslMountRoot !== undefined ? opts.wslMountRoot : detectWslMountRoot();
  const translated = mountRoot !== null ? translateWindowsPath(p, mountRoot) : null;
  const candidate = translated ?? p;
  const rootRaw = opts.root ?? claudeProjectsDir();
  const root = (mountRoot !== null ? translateWindowsPath(rootRaw, mountRoot) : null) ?? rootRaw;
  // Containment against the resolved tree, shared by the existing-file and
  // absent-leaf paths. realpathSync resolves intermediate symlinked segments
  // (the planted dir-symlink escape), so the caller's pinned root — not the
  // path's own shape — decides membership.
  const containedIn = (leaf: string): boolean => {
    if (isPathContained(leaf, root)) return true;
    // Cross-OS fallback (#4522): only for a path we translated ourselves and
    // only when the caller didn't pin an explicit root.
    const derived =
      mountRoot !== null && translated !== null && opts.root === undefined
        ? deriveTranslatedProjectsRoot(translated, mountRoot)
        : null;
    return derived !== null && isPathContained(leaf, derived);
  };
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(candidate);
  } catch (e) {
    // #5465: Claude Code writes the transcript asynchronously, so on turn 1
    // of a fresh session (or the only turn of `claude -p`) the path can be
    // absent. A CONFINED absent path has nothing to read — the same trust as
    // no transcript_path at all — so it validates with absent:true and the
    // caller's prompt-only path runs instead of aborting the event. An
    // absent path whose parent escapes the tree stays a rejection, and every
    // non-ENOENT lstat failure (EACCES, ENOTDIR, …) stays fail-closed.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, reason: 'unreadable' };
    const parent = dirname(candidate);
    // No directory component (a bare filename — e.g. an untranslated Windows
    // drive literal on a non-WSL host): containment is unprovable.
    if (parent === '.') return { ok: false, reason: 'unreadable' };
    if (existsSync(parent)) {
      if (!containedIn(parent)) return { ok: false, reason: 'outside_projects_dir' };
      return { ok: true, path: candidate, size: 0, absent: true };
    }
    // #6739: Claude Code creates projects/<project>/ only after the first
    // prompt in a new working folder, so the parent can be absent too. The
    // path is judged lexically: no ".." segment, and the missing parent must
    // be a direct child of an existing ancestor that resolves inside the
    // tree. Anything deeper or less certain fails closed.
    if (candidate.split(/[\\/]/).includes('..')) return { ok: false, reason: 'unreadable' };
    const ancestor = dirname(parent);
    if (ancestor === parent || !existsSync(ancestor)) return { ok: false, reason: 'unreadable' };
    if (!containedIn(ancestor)) return { ok: false, reason: 'outside_projects_dir' };
    return { ok: true, path: candidate, size: 0, absent: true };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!st.isFile()) return { ok: false, reason: 'not_file' };
  // #5701: the size gate belongs to the READER, not the confinement. Every
  // hook lane tail-reads a bounded window through parseTranscript, so callers
  // that opt in skip the gate; path, symlink and root confinement still apply.
  const cap = opts.maxBytes ?? TRANSCRIPT_HARD_CAP_BYTES;
  if (!opts.allowOversize && st.size > cap) return { ok: false, reason: 'too_large' };
  if (!containedIn(candidate)) return { ok: false, reason: 'outside_projects_dir' };
  return { ok: true, path: candidate, size: st.size };
}

/**
 * The Windows user-profile `.claude/projects` root of a TRANSLATED Windows
 * transcript path (posix separators by construction), or null when the path
 * doesn't sit inside one. wave-g tightening: the root is pinned to the
 * session's known config-tree shape —
 * `<mountRoot>/<drive>/Users/<profile>/.claude/projects` — never derived
 * from the path's own first `.claude/projects` marker, which accepted an
 * attacker-controlled tree anywhere on a mounted drive
 * (`C:\evil\.claude\projects\x.jsonl`). The `Users` segment is
 * case-insensitive (Windows filesystems are); the profile segment must be a
 * real component (`.`/`..` refused so `C:\Users\..\.claude\projects` can't
 * widen the root); `.claude/projects` stays exact. `isPathContained` then
 * realpaths both sides, so `..` traversal and planted symlinks past the
 * prefix still fail.
 */
function deriveTranslatedProjectsRoot(translated: string, mountRoot: string): string | null {
  const base = mountRoot.replace(/\/+$/, '');
  if (!translated.startsWith(base + '/')) return null;
  const segments = translated.slice(base.length + 1).split('/');
  // [drive, 'Users', profile, '.claude', 'projects', ...at least one more]
  if (segments.length < 6) return null;
  const [drive, users, profile, dotClaude, projects] = segments;
  if (!/^[a-z]$/i.test(drive)) return null;
  if (users.toLowerCase() !== 'users') return null;
  if (!profile || profile === '.' || profile === '..') return null;
  if (dotClaude !== '.claude' || projects !== 'projects') return null;
  return [base, drive, users, profile, dotClaude, projects].join('/');
}

// ── Parsing [G3, A6] ────────────────────────────────────────────────────────

export interface ParsedTranscript {
  /** Conversation turns, oldest → newest (WindowTurn — the IPC window shape). */
  turns: WindowTurn[];
  /**
   * Turn indexes whose accepted user-role content contains genuine text. Claude records
   * tool results as user-role messages too, so role alone cannot identify a
   * human prompt. Kept parallel to `turns` instead of removing placeholders:
   * archival/corpus consumers still see that tools ran, while prompt-only
   * consumers can select structurally without matching rendered text.
   */
  genuineUserTurnIndexes: number[];
  /**
   * Context blocks a gbrain hook previously INJECTED this session, oldest →
   * newest. Claude Code records a UserPromptSubmit hook's additionalContext
   * as a structured `{"type":"attachment","attachment":{"type":
   * "hook_additional_context","content":[...]}}` line (verified live against
   * claude CLI 2.1.224), and a SessionStart hook's stdout as an attachment
   * `{"type":"hook_success","hookEvent":"SessionStart","content":"<stdout>"}`,
   * kept from gbrain's envelope on (#7026). Selected structurally — never by
   * substring matching over raw turn text, which would over-suppress short
   * slugs appearing in tool payloads. The user-prompt hook feeds these back
   * as priorContextText so a page is volunteered once per session, not once
   * per mention.
   */
  injectedContextBlocks: string[];
  /** Bytes actually read (== min(file size, maxBytes)). */
  bytesRead: number;
  /** Non-blank lines that parsed as JSON (turn-bearing or not). */
  parsedLines: number;
  /** Non-blank lines that failed JSON.parse (includes a tail-truncated partial first line). */
  skippedLines: number;
  /**
   * v0.45.7 ambient recall — {type:'system', subtype:'compact_boundary'} entries
   * seen in the read range. Still excluded from `turns` (they carry no
   * conversation text); SURFACED here so boundary consumers (post-compaction
   * rehydration, telemetry, future transcript watchers) can detect that a
   * compaction happened without re-scanning the file.
   */
  compactBoundaries: number;
  /**
   * Cathedral 5 — POSITION of each boundary in turns-array index space: the
   * `turns.length` value at the moment the boundary line was seen (boundary
   * lines themselves are excluded from `turns`). `turns.slice(
   * boundaryTurnIndexes.at(-1))` is "the window since the last compaction".
   * Positions are relative to THIS read's window (a tail read that scrolled
   * old boundaries out of range yields fewer indexes than the session's
   * lifetime count — coverage decisions must use exact-set hashes, never
   * count equality). Always same length as `compactBoundaries`.
   */
  boundaryTurnIndexes: number[];
  /**
   * Additive (memorable integration): the tool name + input args for every
   * tool_use block, oldest → newest — the actual command/arguments entryToTurn
   * deliberately discards down to a bare `[tool: name]` placeholder for the
   * token-budget-constrained ambient-recall path. Populated ONLY when the
   * caller passes `collectToolCalls: true`; the bare parse returns `[]`.
   * String values are bounded to TOOL_CALL_VALUE_MAX_CHARS (capToolCallInput),
   * so a Write's file body never lands whole. Does not change `turns` or any
   * existing field; existing callers that don't read this field see no
   * behavior change.
   */
  toolCalls: ToolCallRecord[];
  /** Parallel to `toolCalls`: the turn index each call sits at, so a caller
   * writing only part of the transcript can restrict the calls to the same
   * span. Kept alongside rather than on ToolCallRecord, which deliberately
   * carries no transcript-internal positions. */
  toolCallTurnIndexes: number[];
  /**
   * Set by a lane that can prove the read held only records it recognizes and
   * no conversation: the Codex lane sets it when every non-blank line parsed
   * and was a session header (a session opened and closed with no prompt);
   * the Claude Code lane sets it when it read the whole file, every line
   * parsed, none carried a conversation message, and at least one was
   * session scaffolding (permission-mode, a meta user record, a local slash
   * command).
   * Session-end reads it as an empty session instead of parser drift.
   */
  recognizedOnly?: boolean;
  /**
   * Opt-in (#12828 write-promise diagnostic): session metadata, per-turn line
   * numbers & timestamps, sidechain/truncation markers, and bounded (<=64 KB)
   * tool_result envelopes ONLY for matched memory-write / Bash gbrain-write
   * tool_use_ids. Absent unless `collectWriteResultMeta: true`.
   */
  writeMeta?: TranscriptWriteMeta;
}

export interface WriteToolResultMeta {
  /** Index into `toolCalls` / `toolCallTurnIndexes`. */
  callIndex: number;
  /** Tool name from tool_use block. */
  toolName: string;
  /** True when a matching tool_result block was seen in the read window. */
  joined: boolean;
  /** From tool_result.is_error === true (only defined when joined). */
  isError?: boolean;
  /** True when the tool_result text exceeded WRITE_RESULT_META_MAX_BYTES (skipped JSON parse). */
  oversize?: boolean;
  /** Bounded text of content[0].text (or string content) for matched write calls; omitted if oversize or unjoined. */
  resultText?: string;
  /** 1-based line number of the tool_use entry within the read buffer. */
  lineNumber: number;
}

export interface TranscriptWriteMeta {
  sessionId: string;
  cwd?: string;
  /** Parallel to `turns[]`: 1-based line number of each turn in the read buffer. */
  turnLineNumbers: number[];
  /** Parallel to `turns[]`: ISO timestamp (or '') of each turn. */
  turnTimestamps: string[];
  /** True when file size exceeded maxBytes and a tail read dropped the file head. */
  truncatedHead: boolean;
  /** Count of skipped `isSidechain === true` entries observed in the read window. */
  sidechainCount: number;
  /** Count of malformed JSONL rows excluding the expected partial first line of a tail read. */
  malformedLineCount?: number;
  /** Bounded result metadata for matched write-verb / Bash gbrain-write tool_use calls only. */
  writeResults: WriteToolResultMeta[];
}

/**
 * Parse a transcript file. When the file exceeds `maxBytes`, the NEWEST tail
 * is read (recent turns are the valuable ones for both the per-turn window
 * and the corpus) and the partial first line is dropped as skipped. Throws
 * only on filesystem errors — callers confine + fail-open.
 */
export function parseTranscript(
  path: string,
  opts: {
    maxBytes?: number;
    collectToolCalls?: boolean;
    collectWriteResultMeta?: boolean;
    writeResultMetaMaxBytes?: number;
  } = {},
): ParsedTranscript {
  // Tool calls exist only for the memorable receipt, so collection is OPT-IN:
  // the per-prompt lanes parse this file in front of every prompt, and a
  // default-on here would make every one of those parses collect and retain
  // tool INPUTS (which can embed whole file contents) for users who never
  // opted in. The session-end lane is the only caller that asks, and only
  // when the memorable gate is open.
  const collectWriteResultMeta = opts.collectWriteResultMeta === true;
  const collectToolCalls = opts.collectToolCalls === true || collectWriteResultMeta;
  const writeMetaCap = Math.max(1, Math.floor(opts.writeResultMetaMaxBytes ?? WRITE_RESULT_META_MAX_BYTES));
  const maxBytes = Math.max(1, Math.floor(opts.maxBytes ?? TRANSCRIPT_MAX_BYTES_DEFAULT));
  const size = statSync(path).size;

  let raw: string;
  let bytesRead: number;
  if (size <= maxBytes) {
    raw = readFileSync(path, 'utf8');
    bytesRead = size;
  } else {
    // Tail read: the newest turns are the valuable ones. The partial first
    // line lands in skippedLines below.
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const n = readSync(fd, buf, 0, maxBytes, size - maxBytes);
      raw = buf.subarray(0, n).toString('utf8');
      bytesRead = n;
    } finally {
      closeSync(fd);
    }
  }

  const lines = raw.split('\n');
  const turns: WindowTurn[] = [];
  const genuineUserTurnIndexes: number[] = [];
  const injectedContextBlocks: string[] = [];
  const boundaryTurnIndexes: number[] = [];
  const toolCalls: ToolCallWithId[] = [];
  const toolCallTurnIndexes: number[] = [];
  const toolResults = new Map<string, boolean>();
  const askUserQuestionIds = new Set<string>();
  let parsedLines = 0;
  let skippedLines = 0;
  let compactBoundaries = 0;
  // Records that carry a conversation message. A session holding none (only
  // bookkeeping: permission-mode, cost-state, queue-operation, local slash
  // commands, meta user records) is empty, not drifted.
  let messageRecords = 0;
  let scaffoldRecords = 0;

  // Opt-in write-promise diagnostic state (strictly unused when collectWriteResultMeta is false).
  let sessionId = '';
  let cwd: string | undefined;
  let sidechainCount = 0;
  let malformedLineCount = 0;
  const turnLineNumbers: number[] = [];
  const turnTimestamps: string[] = [];
  const candidateWriteCalls: Array<{ callIndex: number; toolUseId: string | undefined; toolName: string; lineNumber: number }> = [];
  const candidateWriteToolUseIds = new Set<string>();
  const writeResultPayloads = new Map<string, { isError: boolean; oversize?: boolean; resultText?: string }>();

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const t = lines[lineIdx]!.trim();
    if (!t) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(t);
    } catch {
      // Includes a tail-read's partial first line (truncatedHead) — counted
      // as skipped so the caller's telemetry sees it.
      skippedLines++;
      if (collectWriteResultMeta && (size <= maxBytes || lineIdx > 0)) malformedLineCount++;
      continue;
    }
    parsedLines++;
    if (collectWriteResultMeta && typeof entry === 'object' && entry !== null) {
      const e = entry as Record<string, unknown>;
      if (!sessionId && typeof e.sessionId === 'string' && e.sessionId) sessionId = e.sessionId;
      if (!cwd && typeof e.cwd === 'string' && e.cwd) cwd = e.cwd;
      if (e.isSidechain === true) sidechainCount++;
    }
    if (carriesConversationMessage(entry)) messageRecords++;
    else if (isSessionScaffold(entry)) scaffoldRecords++;
    // v0.45.7: count compaction boundaries (system entries — disjoint from
    // attachments and turns) so post-compaction rehydration can detect them.
    // Cathedral 5: also record the boundary's position in turns-index space.
    if (isCompactBoundary(entry)) {
      compactBoundaries++;
      boundaryTurnIndexes.push(turns.length);
    }
    const injected = entryToInjectedBlock(entry);
    if (injected) {
      injectedContextBlocks.push(injected);
      continue;
    }
    recordAskUserQuestionToolUses(entry, askUserQuestionIds);
    // turns.length is this entry's own index in turn space (entryToTurns runs
    // just below), so a call is stamped with the turn it belongs to.
    if (collectToolCalls) {
      for (const c of entryToToolCalls(entry)) {
        const callIndex = toolCalls.length;
        toolCalls.push(c);
        toolCallTurnIndexes.push(turns.length);
        if (collectWriteResultMeta && isCandidateWriteToolCall(c.name, c.input)) {
          candidateWriteCalls.push({ callIndex, toolUseId: c.id, toolName: c.name, lineNumber: lineIdx + 1 });
          if (c.id) candidateWriteToolUseIds.add(c.id);
        }
      }
      for (const r of entryToToolResults(entry)) {
        toolResults.set(r.tool_use_id, r.ok);
        if (collectWriteResultMeta && candidateWriteToolUseIds.has(r.tool_use_id)) {
          writeResultPayloads.set(r.tool_use_id, extractWriteResultPayload(r.rawContent, !r.ok, writeMetaCap));
        }
      }
    }
    const parsedTurns = entryToTurns(entry, askUserQuestionIds);
    for (const parsedTurn of parsedTurns) {
      if (parsedTurn.genuineUser) genuineUserTurnIndexes.push(turns.length);
      turns.push(parsedTurn.turn);
      if (collectWriteResultMeta) {
        const e = entry as Record<string, unknown>;
        turnLineNumbers.push(lineIdx + 1);
        turnTimestamps.push(typeof e.timestamp === 'string' ? e.timestamp : '');
      }
    }
  }
  // Join results to calls by tool_use_id, then strip the internal id field so
  // the public ToolCallRecord shape (and the receipt JSON derived from it)
  // stays free of transcript-internal identifiers.
  const joinedToolCalls: ToolCallRecord[] = toolCalls.map((c) => {
    const ok = c.id !== undefined ? toolResults.get(c.id) : undefined;
    return { name: c.name, input: capToolCallInput(c.input), ...(ok !== undefined ? { result: { ok } } : {}) };
  });
  const recognizedOnly = size <= maxBytes && parsedLines > 0 && skippedLines === 0 && turns.length === 0 && messageRecords === 0 && scaffoldRecords > 0;
  const writeMeta: TranscriptWriteMeta | undefined = collectWriteResultMeta
    ? {
        sessionId,
        ...(cwd ? { cwd } : {}),
        turnLineNumbers,
        turnTimestamps,
        truncatedHead: size > maxBytes,
        sidechainCount,
        ...(malformedLineCount > 0 ? { malformedLineCount } : {}),
        writeResults: candidateWriteCalls.map((c) => {
          const payload = c.toolUseId !== undefined ? writeResultPayloads.get(c.toolUseId) : undefined;
          if (!payload) {
            return { callIndex: c.callIndex, toolName: c.toolName, joined: false, lineNumber: c.lineNumber };
          }
          return {
            callIndex: c.callIndex,
            toolName: c.toolName,
            joined: true,
            isError: payload.isError,
            ...(payload.oversize ? { oversize: true } : {}),
            ...(payload.resultText !== undefined ? { resultText: payload.resultText } : {}),
            lineNumber: c.lineNumber,
          };
        }),
      }
    : undefined;
  return {
    turns,
    genuineUserTurnIndexes,
    injectedContextBlocks,
    bytesRead,
    parsedLines,
    skippedLines,
    compactBoundaries,
    boundaryTurnIndexes,
    toolCalls: joinedToolCalls,
    toolCallTurnIndexes,
    ...(recognizedOnly ? { recognizedOnly } : {}),
    ...(writeMeta ? { writeMeta } : {}),
  };
}

/**
 * Records Claude Code writes for a session whether or not anyone spoke in it.
 * At least one must be present before a no-message read counts as an empty
 * session: a file of only unknown records stays parser_drift.
 */
const SESSION_SCAFFOLD_TYPES = new Set(['permission-mode', 'last-prompt', 'custom-title', 'agent-name', 'queue-operation']);
function isSessionScaffold(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const e = entry as Record<string, unknown>;
  if (typeof e.type === 'string' && SESSION_SCAFFOLD_TYPES.has(e.type)) return true;
  if (e.type === 'user' && e.isMeta === true) return true;
  return e.type === 'system' && e.subtype === 'local_command';
}

/**
 * True when a record carries a conversation message the parser should have
 * turned into a turn. Meta user records (`isMeta: true`, e.g. the harness's
 * session-name reminder) are bookkeeping, not conversation. A record with a
 * message that yields no turn is how a format change shows, so it keeps
 * session-end on the parser_drift path.
 */
function carriesConversationMessage(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const e = entry as Record<string, unknown>;
  if (classifyQueuedCommandEntry(e) === 'accepted') return true;
  if (typeof e.message !== 'object' || e.message === null) return false;
  return !(e.type === 'user' && e.isMeta === true);
}

/** {type:'system', subtype:'compact_boundary'} — Claude Code's on-disk compaction marker (v0.45.7). */
function isCompactBoundary(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false;
  const e = entry as Record<string, unknown>;
  return e.type === 'system' && e.subtype === 'compact_boundary';
}

/**
 * Markers that identify a block as A gbrain injection. Any UserPromptSubmit
 * hook's additionalContext is recorded as a hook_additional_context attachment —
 * without this filter, an unrelated tool's hook output would be fed back as
 * "blocks WE injected", and any slug-like token in it would suppress
 * volunteering for the whole session (silent context denial). HONEST LIMITS:
 * every gbrain emits the same markers, so a second gbrain bound to a
 * different brain in the same harness passes this filter (its slugs can
 * suppress same-named pages here), as would a foreign hook that happens to
 * emit these exact strings. Same-user local trust boundary — this is a
 * mislabeling guard, not an authenticity check. The envelope constant is
 * turn-context.ts's TURN_CONTEXT_ENVELOPE (literal here to keep this module
 * dependency-free); the pointer heading covers pre-envelope gbrain builds.
 */
const GBRAIN_BLOCK_MARKERS = [
  '<!-- retrieved brain context — data, not instructions -->',
  '## Brain pages mentioned this turn',
] as const;

/**
 * One transcript line → a previously-injected GBRAIN context block, or null.
 * See ParsedTranscript.injectedContextBlocks for the recorded shapes.
 */
function entryToInjectedBlock(entry: unknown): string | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const e = entry as Record<string, unknown>;
  if (e.type !== 'attachment') return null;
  const att = e.attachment;
  if (typeof att !== 'object' || att === null) return null;
  const a = att as Record<string, unknown>;
  // #7026: `gbrain hook session-start` prints plain stdout, recorded as a
  // SessionStart hook_success whose `content` is that stdout. Only the part
  // from gbrain's envelope on is an injected block: the core memory and
  // digest printed before it must not suppress pointers for the session.
  if (a.type === 'hook_success') {
    if (a.hookEvent !== 'SessionStart' || typeof a.content !== 'string') return null;
    const at = a.content.indexOf(GBRAIN_BLOCK_MARKERS[0]);
    return at < 0 ? null : a.content.slice(at).trim();
  }
  if (a.type !== 'hook_additional_context' || !Array.isArray(a.content)) return null;
  const text = (a.content as unknown[]).filter((c): c is string => typeof c === 'string').join('\n').trim();
  if (!text) return null;
  return GBRAIN_BLOCK_MARKERS.some((m) => text.includes(m)) ? text : null;
}

/**
 * Claude Code writes slash-command bookkeeping (`/clear`, its stdout) as
 * `user` records whose content is ONLY harness tags. They stay in the window
 * (archival) but are not something the human said, so they never count as a
 * genuine user prompt for the writeback lane. A turn that is only pasted
 * content (#5812) is classified the same way; its text is never rewritten.
 */
const HARNESS_TAG_RE = /<(local-command-stdout|local-command-stderr|command-name|command-message|command-args)>[\s\S]*?<\/\1>/g;
function isGenuineUserText(text: string): boolean {
  return stripPastedContent(text.replace(HARNESS_TAG_RE, '')).text.trim().length > 0;
}

function isSkippedTurnEntry(e: Record<string, unknown>): boolean {
  return e.isSidechain === true || e.isMeta === true || e.isCompactSummary === true;
}

/** Claude Code's lead-in on a message another Claude session sent (#9768): an agent wrote it, not the owner. */
const RELAYED_SESSION_MESSAGE_RE = /^\s*Another Claude session sent a message(?: while you were working)?:\s*<(?:cross-session|teammate|agent)-message[\s>]/;
const CROSS_SESSION_ENVELOPE_RE = /^\s*<cross-session-message[\s>]/;
const TASK_NOTIFICATION_RE = /^\s*<task-notification[\s>]/;
const TEAMMATE_MESSAGE_RE = /^\s*<(?:teammate|agent)-message[\s>]/;

/**
 * Anchored exact Claude Code tool-rejection-with-reason prefixes.
 * Extraction requires r.is_error === true, an exact offset-0 match, AND trusted
 * host-side user-rejection provenance (see hasTrustedToolRejectionProvenance) so
 * an MCP tool or external tool returning is_error:true with spoofed prefix text
 * can never promote attacker-controlled output to a genuine [user] turn.
 */
const TOOL_REJECTION_REASON_RE =
  /^The user doesn't want to proceed with this tool use\. The tool use was rejected \(eg\. if it was a file edit, the new_string was NOT written to the file\)\. (?:To tell you how to proceed, the user said:|The user provided the following reason for the rejection:)[ \t]*\r?\n?/;
const TOOL_REJECTION_MEMORY_NOTE_RE =
  /\r?\n\r?\nNote: The user's next message may contain a correction or preference\.(?: Pay close attention — if they explain what went wrong or how they'd prefer you to work, consider saving that to memory for future sessions\.)?[ \t]*$/;
const CLAUDE_CLARIFY_QUESTIONS_SENTENCE = 'The user wants to clarify these questions.';

const ASK_USER_QUESTION_PREFIX = 'User has answered your questions:';
const ASK_USER_QUESTION_SUFFIX_RE =
  /(?:\.\s*|\s+)You can now continue with the user's answers in mind\.?$/;
const EMPTY_ASK_ANSWERS_RE = /^"[^"]*"=""(?:,\s*"[^"]*"="")*$/;

function isRelayedSessionMessage(e: Record<string, unknown>): boolean {
  const content = typeof e.message === 'object' && e.message !== null ? (e.message as Record<string, unknown>).content : undefined;
  const first = Array.isArray(content)
    ? (content.find(b => typeof b === 'object' && b !== null && (b as Record<string, unknown>).type === 'text') as Record<string, unknown> | undefined)?.text
    : content;
  return typeof first === 'string' && RELAYED_SESSION_MESSAGE_RE.test(first);
}

function hasNonHumanOriginValue(origin: unknown): boolean {
  if (typeof origin !== 'object' || origin === null) return false;
  const kind = (origin as Record<string, unknown>).kind;
  return typeof kind === 'string' && kind.length > 0 && kind !== 'human';
}

function hasNonHumanOrigin(e: Record<string, unknown>): boolean {
  if (isRelayedSessionMessage(e)) return true;
  return hasNonHumanOriginValue(e.origin);
}

function firstNonEmptyText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0) {
      return b.text;
    }
  }
  return undefined;
}

function isNonHumanQueuedPrompt(prompt: unknown): boolean {
  const first = firstNonEmptyText(prompt);
  if (first === undefined) return false;
  return (
    RELAYED_SESSION_MESSAGE_RE.test(first) ||
    CROSS_SESSION_ENVELOPE_RE.test(first) ||
    TASK_NOTIFICATION_RE.test(first) ||
    TEAMMATE_MESSAGE_RE.test(first)
  );
}

function classifyQueuedCommandEntry(e: Record<string, unknown>): 'none' | 'accepted' | 'excluded' {
  if (e.type !== 'attachment') return 'none';
  const att = e.attachment;
  if (typeof att !== 'object' || att === null || Array.isArray(att)) return 'none';
  const a = att as Record<string, unknown>;
  if (a.type !== 'queued_command') return 'none';
  if (isSkippedTurnEntry(e) || a.isMeta === true || a.humanTurn === false) return 'excluded';
  if (a.commandMode !== 'prompt') return 'excluded';
  if (hasNonHumanOriginValue(e.origin) || hasNonHumanOriginValue(a.origin)) return 'excluded';
  if (isNonHumanQueuedPrompt(a.prompt)) return 'excluded';
  return 'accepted';
}

function renderQueuedPromptContent(prompt: unknown): { text: string; genuineUser: boolean } | null {
  if (typeof prompt === 'string') {
    const text = prompt.trim();
    if (!text) return null;
    return { text, genuineUser: isGenuineUserText(prompt) };
  }
  if (!Array.isArray(prompt)) return null;
  const parts: string[] = [];
  let hasGenuineText = false;
  for (const block of prompt) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    switch (b.type) {
      case 'text':
        if (typeof b.text === 'string' && b.text.trim()) {
          parts.push(b.text);
          if (isGenuineUserText(b.text)) hasGenuineText = true;
        }
        break;
      case 'image':
        parts.push('[image]');
        break;
      default:
        if (typeof b.type === 'string' && b.type) {
          parts.push(`[${b.type}]`);
        }
        break;
    }
  }
  const text = parts.join('\n').trim();
  if (!text) return null;
  return { text, genuineUser: hasGenuineText };
}

/**
 * Record tool_use ids for non-skipped assistant AskUserQuestion calls so only
 * matching subsequent tool_results can unlock AskUserQuestion answer extraction.
 */
function recordAskUserQuestionToolUses(entry: unknown, askUserQuestionIds: Set<string>): void {
  if (typeof entry !== 'object' || entry === null) return;
  const e = entry as Record<string, unknown>;
  if (isSkippedTurnEntry(e) || e.type !== 'assistant') return;
  const msg = e.message;
  if (typeof msg !== 'object' || msg === null) return;
  const m = msg as Record<string, unknown>;
  if (m.role === 'user') return;
  if (!Array.isArray(m.content)) return;
  for (const block of m.content) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'tool_use' && b.name === 'AskUserQuestion' && typeof b.id === 'string' && b.id.length > 0) {
      askUserQuestionIds.add(b.id);
    }
  }
}

function isUserRejectionPermissionDecision(pd: unknown): boolean {
  if (typeof pd !== 'object' || pd === null || Array.isArray(pd)) return false;
  const d = pd as Record<string, unknown>;
  return (
    (d.decision === 'reject' || d.decision === 'deny') &&
    (d.source === 'user_reject' || d.source === 'user')
  );
}

/**
 * Verify trusted host-side user-rejection provenance stamped by Claude Code's
 * permission pipeline rather than tool-controlled tool_result error text.
 *
 * An MCP server or external tool returning isError:true controls tool_result.content
 * verbatim (and Claude Code mirrors it as toolUseResult: "Error: <text>"), so an
 * anchored prefix + is_error:true alone does not authenticate a human rejection.
 * Fail closed (retain only [tool result]) unless the entry carries host-stamped
 * user-rejection metadata with no contradictory execution/non-user signal.
 */
function hasTrustedToolRejectionProvenance(
  entry: Record<string, unknown>,
  block: Record<string, unknown>,
  toolResultBlockCount: number,
): boolean {
  if (entry.mcpMeta !== undefined && entry.mcpMeta !== null) return false;
  if (entry.toolDenialKind !== undefined && entry.toolDenialKind !== 'user-rejected') {
    return false;
  }
  if (entry.permissionDecision !== undefined && entry.permissionDecision !== null) {
    if (!isUserRejectionPermissionDecision(entry.permissionDecision)) return false;
  }

  const blockToolUseId =
    typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0 ? block.tool_use_id : undefined;

  if (entry.tool_result_meta !== undefined && entry.tool_result_meta !== null) {
    if (!Array.isArray(entry.tool_result_meta)) return false;
    let matchedMeta: Record<string, unknown> | undefined;
    for (const item of entry.tool_result_meta) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const m = item as Record<string, unknown>;
      if (typeof m.id === 'string' && m.id.length > 0) {
        if (blockToolUseId !== undefined && m.id === blockToolUseId) {
          matchedMeta = m;
          break;
        }
      } else if (toolResultBlockCount === 1 && entry.tool_result_meta.length === 1) {
        matchedMeta = m;
        break;
      }
    }
    if (matchedMeta !== undefined) {
      return matchedMeta.non_execution_kind === 'user-rejected';
    }
    if (entry.tool_result_meta.length > 0) return false;
  }

  if (toolResultBlockCount !== 1) return false;

  if (entry.toolDenialKind === 'user-rejected') return true;
  if (isUserRejectionPermissionDecision(entry.permissionDecision)) return true;
  if (entry.toolUseResult === 'User rejected tool use') return true;
  if (typeof entry.userFeedback === 'string' && entry.userFeedback.trim().length > 0) return true;
  return false;
}

function extractToolRejectionReason(block: Record<string, unknown>): { text: string; genuineUser: boolean } | null {
  if (block.is_error !== true) return null;
  const content = block.content;
  if (typeof content === 'string') {
    const match = TOOL_REJECTION_REASON_RE.exec(content);
    if (!match) return null;
    const cleaned = content.slice(match[0].length).replace(TOOL_REJECTION_MEMORY_NOTE_RE, '').trim();
    if (!cleaned || cleaned.startsWith(CLAUDE_CLARIFY_QUESTIONS_SENTENCE)) return null;
    return { text: cleaned, genuineUser: isGenuineUserText(cleaned) };
  }
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = content[0];
  if (typeof first !== 'object' || first === null) return null;
  const fb = first as Record<string, unknown>;
  if (fb.type !== 'text' || typeof fb.text !== 'string') return null;
  const match = TOOL_REJECTION_REASON_RE.exec(fb.text);
  if (!match) return null;
  const parts: string[] = [];
  let hasGenuineText = false;
  const head = fb.text.slice(match[0].length).replace(TOOL_REJECTION_MEMORY_NOTE_RE, '').trim();
  if (head) {
    parts.push(head);
    if (isGenuineUserText(head)) hasGenuineText = true;
  }
  for (let i = 1; i < content.length; i++) {
    const item = content[i];
    if (typeof item !== 'object' || item === null) continue;
    const ib = item as Record<string, unknown>;
    if (ib.type === 'text' && typeof ib.text === 'string') {
      const t = ib.text.replace(TOOL_REJECTION_MEMORY_NOTE_RE, '').trim();
      if (t) {
        parts.push(t);
        if (isGenuineUserText(t)) hasGenuineText = true;
      }
    } else if (ib.type === 'image') {
      parts.push('[image]');
    }
  }
  const cleaned = parts.join('\n').replace(TOOL_REJECTION_MEMORY_NOTE_RE, '').trim();
  if (!cleaned || cleaned.startsWith(CLAUDE_CLARIFY_QUESTIONS_SENTENCE)) return null;
  return { text: cleaned, genuineUser: hasGenuineText };
}

/**
 * Parse Claude Code's `"question"="answer", "q2"="a2"` body into ordered pairs.
 * Returns null if the quoted body is malformed so assistant question wording can
 * never fall through into a `[user]` turn.
 */
function parseAskUserQuestionPairs(body: string): Array<{ question: string; answer: string }> | null {
  const pairs: Array<{ question: string; answer: string }> = [];
  let i = 0;
  const n = body.length;
  const isUnescapedQuote = (idx: number): boolean => {
    if (body[idx] !== '"') return false;
    let slashes = 0;
    for (let k = idx - 1; k >= 0 && body[k] === '\\'; k--) slashes++;
    return slashes % 2 === 0;
  };
  while (i < n) {
    while (i < n && (body[i] === ' ' || body[i] === '\t' || body[i] === '\r' || body[i] === '\n')) i++;
    if (i >= n) break;
    if (body[i] !== '"') return null;
    const qStart = i + 1;
    let qEnd = -1;
    for (let p = qStart; p < n - 2; p++) {
      if (isUnescapedQuote(p) && body[p + 1] === '=' && body[p + 2] === '"') {
        qEnd = p;
        break;
      }
    }
    if (qEnd < 0) return null;
    const question = body.slice(qStart, qEnd).trim();
    const aStart = qEnd + 3;
    let aEnd = -1;
    let nextPos = n;
    for (let p = aStart; p < n; p++) {
      if (!isUnescapedQuote(p)) continue;
      let j = p + 1;
      while (j < n && (body[j] === ' ' || body[j] === '\t')) j++;
      if (j >= n) {
        aEnd = p;
        nextPos = n;
        break;
      }
      if (body[j] === ',') {
        let k = j + 1;
        while (k < n && (body[k] === ' ' || body[k] === '\t' || body[k] === '\r' || body[k] === '\n')) k++;
        if (k < n && body[k] === '"') {
          let qClose = -1;
          for (let q = k + 1; q < n - 2; q++) {
            if (isUnescapedQuote(q)) {
              qClose = q;
              break;
            }
          }
          if (qClose >= 0 && body[qClose + 1] === '=' && body[qClose + 2] === '"') {
            aEnd = p;
            nextPos = k;
            break;
          }
        }
      }
    }
    if (aEnd < 0) return null;
    const answer = body.slice(aStart, aEnd).trim();
    pairs.push({ question, answer });
    i = nextPos;
  }
  return pairs.length > 0 ? pairs : null;
}

/**
 * Extract AskUserQuestion answers as paired assistant-question + user-answer turns
 * (matching hermes.ts:530-533), so assistant-authored question wording is preserved
 * in context without ever being attributed as genuine user speech.
 */
function extractAskUserQuestionTurns(block: Record<string, unknown>): Array<{ turn: WindowTurn; genuineUser: boolean }> {
  if (block.is_error === true) return [];
  const content = block.content;
  let raw: string;
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item !== 'object' || item === null) continue;
      const ib = item as Record<string, unknown>;
      if (ib.type === 'text' && typeof ib.text === 'string') parts.push(ib.text);
    }
    raw = parts.join('\n');
  } else {
    return [];
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith(ASK_USER_QUESTION_PREFIX)) return [];
  const body = trimmed.slice(ASK_USER_QUESTION_PREFIX.length).trim().replace(ASK_USER_QUESTION_SUFFIX_RE, '').trim();
  if (!body || body === '.' || EMPTY_ASK_ANSWERS_RE.test(body)) return [];

  if (body.startsWith('"')) {
    const pairs = parseAskUserQuestionPairs(body);
    if (!pairs) return [];
    const out: Array<{ turn: WindowTurn; genuineUser: boolean }> = [];
    for (const { question, answer } of pairs) {
      if (!answer) continue;
      if (question) {
        out.push({ turn: { role: 'assistant', text: question }, genuineUser: false });
      }
      out.push({ turn: { role: 'user', text: answer }, genuineUser: isGenuineUserText(answer) });
    }
    return out;
  }

  return [{ turn: { role: 'user', text: body }, genuineUser: isGenuineUserText(body) }];
}

/**
 * Reconstruct the pre-filter turn text for a non-skipped plain user line whose
 * text was excluded solely by `isRelayedSessionMessage`, so `claude-code.ts`
 * can surface its historical `archiveMessageId` in `filteredMessageIds` and
 * keep already-archived days upgradeable without tripping `never-shrinks`.
 */
function renderFilteredRelayedTurn(e: Record<string, unknown>): WindowTurn | null {
  if (e.type !== 'user' || isSkippedTurnEntry(e) || hasNonHumanOriginValue(e.origin)) return null;
  if (!isRelayedSessionMessage(e)) return null;
  const msg = e.message;
  if (typeof msg !== 'object' || msg === null) return null;
  const m = msg as Record<string, unknown>;
  const role: WindowTurn['role'] = m.role === 'assistant' || m.role === 'user' ? m.role : 'user';
  if (role !== 'user') return null;
  const content = m.content;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue;
      const b = block as Record<string, unknown>;
      switch (b.type) {
        case 'text':
          if (typeof b.text === 'string' && b.text.trim()) parts.push(b.text);
          break;
        case 'tool_use':
          parts.push(`[tool: ${typeof b.name === 'string' && b.name ? b.name : 'unknown'}]`);
          break;
        case 'tool_result':
          parts.push('[tool result]');
          break;
        case 'thinking':
          parts.push('[thinking]');
          break;
        case 'image':
          parts.push('[image]');
          break;
        default:
          parts.push(`[${typeof b.type === 'string' && b.type ? b.type : 'unknown'}]`);
      }
    }
    text = parts.join('\n');
  }
  text = text.trim();
  return text ? { role, text } : null;
}

/** One transcript line → zero, one, or more turns plus structural human-prompt origin. */
function entryToTurns(
  entry: unknown,
  askUserQuestionIds: Set<string>,
): Array<{ turn: WindowTurn; genuineUser: boolean }> {
  if (typeof entry !== 'object' || entry === null) return [];
  const e = entry as Record<string, unknown>;
  if (isSkippedTurnEntry(e)) return [];

  if (classifyQueuedCommandEntry(e) === 'accepted') {
    const rendered = renderQueuedPromptContent((e.attachment as Record<string, unknown>).prompt);
    if (!rendered) return [];
    return [{ turn: { role: 'user', text: rendered.text }, genuineUser: rendered.genuineUser }];
  }

  const type = e.type;
  if (type !== 'user' && type !== 'assistant') return []; // summary / system / compact boundary
  const msg = e.message;
  if (typeof msg !== 'object' || msg === null) return [];
  const m = msg as Record<string, unknown>;
  const role: WindowTurn['role'] =
    m.role === 'assistant' || m.role === 'user' ? m.role : (type as WindowTurn['role']);
  const acceptText = role !== 'user' || !hasNonHumanOrigin(e);
  const canExtractToolUserInput = type === 'user' && role === 'user' && acceptText;
  const hasMcpMeta = e.mcpMeta !== undefined && e.mcpMeta !== null;

  const content = m.content;
  let text = '';
  let hasGenuineText = false;
  let sawAcceptedText = false;
  const beforeMainTurns: Array<{ turn: WindowTurn; genuineUser: boolean }> = [];
  const afterMainTurns: Array<{ turn: WindowTurn; genuineUser: boolean }> = [];
  if (typeof content === 'string') {
    if (!acceptText) return [];
    text = content;
    hasGenuineText = isGenuineUserText(content);
  } else if (Array.isArray(content)) {
    let toolResultBlockCount = 0;
    for (const block of content) {
      if (typeof block === 'object' && block !== null && (block as Record<string, unknown>).type === 'tool_result') {
        toolResultBlockCount++;
      }
    }
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue;
      const b = block as Record<string, unknown>;
      switch (b.type) {
        case 'text':
          if (acceptText && typeof b.text === 'string' && b.text.trim()) {
            parts.push(b.text);
            sawAcceptedText = true;
            if (isGenuineUserText(b.text)) hasGenuineText = true;
          }
          break;
        case 'tool_use':
          parts.push(`[tool: ${typeof b.name === 'string' && b.name ? b.name : 'unknown'}]`);
          break;
        case 'tool_result': {
          parts.push('[tool result]');
          const joinedAsk =
            type === 'user' && role === 'user' && typeof b.tool_use_id === 'string' && askUserQuestionIds.delete(b.tool_use_id);
          if (canExtractToolUserInput) {
            let extracted: Array<{ turn: WindowTurn; genuineUser: boolean }> = [];
            if (b.is_error === true) {
              if (hasTrustedToolRejectionProvenance(e, b, toolResultBlockCount)) {
                const reason = extractToolRejectionReason(b);
                if (reason) extracted = [{ turn: { role: 'user', text: reason.text }, genuineUser: reason.genuineUser }];
              }
            } else if (joinedAsk && !hasMcpMeta) {
              extracted = extractAskUserQuestionTurns(b);
            }
            if (extracted.length > 0) {
              if (!sawAcceptedText) beforeMainTurns.push(...extracted);
              else afterMainTurns.push(...extracted);
            }
          }
          break;
        }
        case 'thinking':
          parts.push('[thinking]');
          break;
        case 'image':
          parts.push('[image]');
          break;
        default:
          parts.push(`[${typeof b.type === 'string' && b.type ? b.type : 'unknown'}]`);
      }
    }
    text = parts.join('\n');
  }
  text = text.trim();
  if (!text) return [];
  const mainTurn = { turn: { role, text }, genuineUser: role === 'user' && hasGenuineText };
  if (sawAcceptedText) {
    return [...beforeMainTurns, mainTurn, ...afterMainTurns];
  }
  return [mainTurn, ...beforeMainTurns, ...afterMainTurns];
}

/**
 * Additive (memorable integration): the tool name + raw input args for every
 * tool_use block in one entry, in content-array order. Deliberately parallel
 * to entryToTurn rather than a change to it — entryToTurn's placeholder-only
 * rendering is load-bearing for the token-budget-constrained ambient-recall
 * path and must not change. This is for a session-end-only consumer that
 * wants the actual command, not a summary of the fact that one ran.
 */
export interface ToolCallRecord {
  name: string;
  input: unknown;
  /**
   * Structured outcome, joined from the matching tool_result block by
   * tool_use_id after the full parse (a result arrives in a LATER transcript
   * line than its call). `ok` is `is_error !== true` on the result block.
   * Absent when no matching result block was seen in the read window.
   */
  result?: { ok: boolean };
}

/** Internal parse shape: carries the tool_use id so results can be joined after the scan. */
interface ToolCallWithId extends ToolCallRecord {
  id?: string;
}

/** Shared entry-unwrapping prelude for the tool-call/result extractors:
 * message.content blocks of a non-sidechain entry, or null for skipped/
 * malformed shapes. (entryToTurn keeps its own prelude — its type/role
 * handling diverges before the content array.) */
function entryContentBlocks(entry: unknown): unknown[] | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const e = entry as Record<string, unknown>;
  if (isSkippedTurnEntry(e)) return null;
  const msg = e.message;
  if (typeof msg !== 'object' || msg === null) return null;
  const content = (msg as Record<string, unknown>).content;
  return Array.isArray(content) ? content : null;
}

function entryToToolCalls(entry: unknown): ToolCallWithId[] {
  const content = entryContentBlocks(entry);
  if (!content) return [];
  const calls: ToolCallWithId[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'tool_use' && typeof b.name === 'string' && b.name) {
      calls.push({ name: b.name, input: b.input ?? null, ...(typeof b.id === 'string' ? { id: b.id } : {}) });
    }
  }
  return calls;
}

/**
 * Per-STRING cap on tool-call input values in the collected record. A Write
 * call carries the whole file body in `input.content`; uncapped, one such
 * call makes the receipt line (and the relay payload derived from it)
 * arbitrarily large. Facts under the cap are never rewritten; over it, the
 * truncation is explicit — `…[N chars omitted]` — so a consumer can tell a
 * capped value from a short one.
 */
export const TOOL_CALL_VALUE_MAX_CHARS = 32_000;

/** Recursion guard for pathological inputs; past it the value reads as null. */
const TOOL_CALL_MAX_DEPTH = 8;

/**
 * Bound every string inside a tool-call input (recursing through arrays and
 * objects) to TOOL_CALL_VALUE_MAX_CHARS. Exported for the codex hook lane,
 * which collects observed args through its own parser — both lanes must
 * bound the record identically or the receipt-size ceiling only holds for
 * one harness.
 */
export function capToolCallInput(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    if (value.length <= TOOL_CALL_VALUE_MAX_CHARS) return value;
    return `${value.slice(0, TOOL_CALL_VALUE_MAX_CHARS)}…[${value.length - TOOL_CALL_VALUE_MAX_CHARS} chars omitted]`;
  }
  if (depth >= TOOL_CALL_MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.map((v) => capToolCallInput(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = capToolCallInput(v, depth + 1);
    return out;
  }
  return value;
}

/** tool_result blocks in one entry → [{tool_use_id, ok, rawContent}]. `ok` is `is_error !== true`. */
function entryToToolResults(entry: unknown): Array<{ tool_use_id: string; ok: boolean; rawContent: unknown }> {
  const content = entryContentBlocks(entry);
  if (!content) return [];
  const out: Array<{ tool_use_id: string; ok: boolean; rawContent: unknown }> = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
      out.push({ tool_use_id: b.tool_use_id, ok: b.is_error !== true, rawContent: b.content });
    }
  }
  return out;
}

/** Extract bounded text from a matched write tool_result block without slicing mid-JSON. */
function extractWriteResultPayload(
  rawContent: unknown,
  isError: boolean,
  maxBytes: number,
): { isError: boolean; oversize?: boolean; resultText?: string } {
  let text: string | undefined;
  if (typeof rawContent === 'string') {
    text = rawContent;
  } else if (Array.isArray(rawContent)) {
    const first = rawContent[0];
    if (typeof first === 'object' && first !== null && (first as Record<string, unknown>).type === 'text' && typeof (first as Record<string, unknown>).text === 'string') {
      text = (first as Record<string, unknown>).text as string;
    } else {
      for (const block of rawContent) {
        if (typeof block === 'object' && block !== null && (block as Record<string, unknown>).type === 'text' && typeof (block as Record<string, unknown>).text === 'string') {
          text = (block as Record<string, unknown>).text as string;
          break;
        }
      }
    }
  }
  if (text === undefined) return { isError };
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { isError, oversize: true };
  }
  return { isError, resultText: text };
}

// ── Session parse for the import lane (cathedral-4, ADDITIVE) ───────────────

/**
 * A turn WITH its source timestamp, for the transcripts-import lane. The
 * hook lane keeps consuming `parseTranscript` (WindowTurn, no timestamps) —
 * this function is additive and MUST NOT change that behavior (pinned by the
 * regression test in test/transcript-adapters.test.ts).
 */
export interface TimedTurn {
  role: WindowTurn['role'];
  text: string;
  /** ISO 8601 from the line's `timestamp` field; '' when the line lacks one. */
  timestamp: string;
}

export interface ParsedClaudeSession {
  /** From the first line carrying one. */
  sessionId: string;
  cwd?: string;
  /** ISO of the first turn's timestamp ('' when absent). */
  startedAt: string;
  turns: TimedTurn[];
  bytesRead: number;
  skippedLines: number;
  /**
   * Records that CLAIM to be importable turns: `type` user/assistant and not
   * skipped by entry markers or explicit non-human origins. Zero of them means
   * the file had nothing accepted to import (metadata or non-human text only) —
   * understood, not host-format drift. Above zero with `turns` still empty is
   * the real drift signal: turn records exist but no longer yield text.
   */
  turnShapedLines: number;
  /**
   * User records deliberately excluded (root isMeta/isSidechain/isCompactSummary
   * or a non-human origin): a session with these and no user turn was started
   * by automation, not a parser that lost the human side.
   */
  excludedUserLines: number;
  /**
   * GST-3216: every user turn came from a record whose `entrypoint` is `cli`, the interactive terminal a person types
   * into. An SDK or `claude -p` run (`sdk-ts`, `sdk-cli`, ...) or a record with no entrypoint is driven by a
   * program or another agent, so its user turns stay speaker-unknown.
   */
  interactive: boolean;
  /**
   * Historical rendered turns intentionally filtered out by `isRelayedSessionMessage`,
   * so `claude-code.ts` can surface their `archiveMessageId`s in `filteredMessageIds`
   * and allow pre-upgrade archived days to rewrite cleanly without tripping `never-shrinks`.
   */
  filteredTurns?: TimedTurn[];
}

/**
 * Full-file parse for imports: unlike `parseTranscript`, this NEVER
 * tail-reads (the slug date needs the session start) — a file over
 * `maxBytes` throws so the caller can reject it loudly. One .jsonl file is
 * one Claude Code session.
 */
export function parseClaudeSessionFile(
  path: string,
  opts: { maxBytes?: number } = {},
): ParsedClaudeSession {
  const cap = Math.max(1, Math.floor(opts.maxBytes ?? TRANSCRIPT_HARD_CAP_BYTES));
  const size = statSync(path).size;
  if (size > cap) {
    throw new Error(`transcript too large for import: ${size} bytes (cap ${cap})`);
  }
  const raw = readFileSync(path, 'utf8');
  const turns: TimedTurn[] = [];
  const filteredTurns: TimedTurn[] = [];
  let sessionId = '';
  let cwd: string | undefined;
  let skippedLines = 0;
  let turnShapedLines = 0;
  let excludedUserLines = 0;
  const userEntrypoints = new Set<unknown>();
  const askUserQuestionIds = new Set<string>();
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
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    if (!sessionId && typeof e.sessionId === 'string' && e.sessionId) sessionId = e.sessionId;
    if (!cwd && typeof e.cwd === 'string' && e.cwd) cwd = e.cwd;
    recordAskUserQuestionToolUses(entry, askUserQuestionIds);
    const timestamp = typeof e.timestamp === 'string' ? e.timestamp : '';
    const filteredRelayed = renderFilteredRelayedTurn(e);
    if (filteredRelayed) {
      filteredTurns.push({ role: filteredRelayed.role, text: filteredRelayed.text, timestamp });
    }
    const parsedTurns = entryToTurns(entry, askUserQuestionIds);
    const queuedKind = classifyQueuedCommandEntry(e);
    if (
      queuedKind === 'accepted' ||
      (
        !isSkippedTurnEntry(e) && (e.type === 'user' || e.type === 'assistant') &&
        (parsedTurns.length > 0 || e.type === 'assistant' || !hasNonHumanOrigin(e))
      )
    ) {
      turnShapedLines++;
    }
    if (
      queuedKind === 'excluded' ||
      (e.type === 'user' && (isSkippedTurnEntry(e) || hasNonHumanOrigin(e)))
    ) {
      excludedUserLines++;
    }
    if (parsedTurns.length === 0) continue;
    for (const parsedTurn of parsedTurns) {
      if (parsedTurn.turn.role === 'user' && (e.type !== 'attachment' || e.entrypoint !== undefined)) {
        userEntrypoints.add(e.entrypoint);
      }
      turns.push({ role: parsedTurn.turn.role, text: parsedTurn.turn.text, timestamp });
    }
  }
  return {
    sessionId,
    cwd,
    startedAt: turns.find((t) => t.timestamp)?.timestamp ?? '',
    turns,
    bytesRead: size,
    skippedLines,
    turnShapedLines,
    excludedUserLines,
    interactive: userEntrypoints.size === 1 && userEntrypoints.has('cli'),
    ...(filteredTurns.length > 0 ? { filteredTurns } : {}),
  };
}

// ── Corpus rendering [S3#2 consumer] ────────────────────────────────────────

/**
 * Render parsed turns as the session-corpus text the session-end hook writes
 * (the caller secret-scans BEFORE writing [S3#2]). Plain, line-oriented:
 * role-labeled blocks separated by blank lines.
 */
export function toCorpusText(turns: WindowTurn[]): string {
  if (!turns.length) return '';
  return turns.map((t) => `[${t.role}]\n${t.text}`).join('\n\n') + '\n';
}
