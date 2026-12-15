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

import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { canonicalizeExperienceTimestamp, isHiddenReasoningBlock, isInternalPromptEntry, type RawObservableRecord } from '../experience/schema.ts';
import { isPathContained } from '../path-confine.ts';
import { StorageNotPrivateError } from '../storage.ts';
import { detectWslMountRoot, translateWindowsPath } from '../wsl-paths.ts';
import { stripPastedContent } from './pasted-content.ts';
import { claudeProjectsDir, type HostSpecTarget } from '../bootstrap/host-specs.ts';
import type { WindowTurn } from '../context/entity-salience.ts';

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
    'isSidechain?, uuid, sessionId, timestamp, …}. content is a string or a ' +
    'block array ({type: "text"|"tool_use"|"tool_result"|"thinking"|"image", …}). ' +
    'Non-turn lines: {type: "summary"} and {type: "system", subtype: ' +
    '"compact_boundary"} among others — anything that is not a non-sidechain ' +
    'user/assistant message is skipped, as are root isMeta/isCompactSummary: true. ' +
    'User text with a non-empty string origin.kind other than "human" is excluded; ' +
    'missing/unstructured origins stay compatible. Unknown fields tolerated elsewhere.',
};

// ── Byte caps ───────────────────────────────────────────────────────────────

/** Default parse budget: over this, only the newest tail is read. */
export const TRANSCRIPT_MAX_BYTES_DEFAULT = 10 * 1024 * 1024;

/** Confinement hard cap [S3#8]: files above this are rejected outright. */
export const TRANSCRIPT_HARD_CAP_BYTES = 50 * 1024 * 1024;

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
}

/**
 * Parse a transcript file. When the file exceeds `maxBytes`, the NEWEST tail
 * is read (recent turns are the valuable ones for both the per-turn window
 * and the corpus) and the partial first line is dropped as skipped. Throws
 * only on filesystem errors — callers confine + fail-open.
 */
export function parseTranscript(
  path: string,
  opts: { maxBytes?: number; collectToolCalls?: boolean } = {},
): ParsedTranscript {
  // Tool calls exist only for the memorable receipt, so collection is OPT-IN:
  // the per-prompt lanes parse this file in front of every prompt, and a
  // default-on here would make every one of those parses collect and retain
  // tool INPUTS (which can embed whole file contents) for users who never
  // opted in. The session-end lane is the only caller that asks, and only
  // when the memorable gate is open.
  const collectToolCalls = opts.collectToolCalls === true;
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
  let parsedLines = 0;
  let skippedLines = 0;
  let compactBoundaries = 0;
  // Records that carry a conversation message. A session holding none (only
  // bookkeeping: permission-mode, cost-state, queue-operation, local slash
  // commands, meta user records) is empty, not drifted.
  let messageRecords = 0;
  let scaffoldRecords = 0;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(t);
    } catch {
      // Includes a tail-read's partial first line (truncatedHead) — counted
      // as skipped so the caller's telemetry sees it.
      skippedLines++;
      continue;
    }
    parsedLines++;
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
    // turns.length is this entry's own index in turn space (entryToTurn runs
    // just below), so a call is stamped with the turn it belongs to.
    if (collectToolCalls) {
      for (const c of entryToToolCalls(entry)) { toolCalls.push(c); toolCallTurnIndexes.push(turns.length); }
      for (const r of entryToToolResults(entry)) toolResults.set(r.tool_use_id, r.ok);
    }
    const parsedTurn = entryToTurn(entry);
    if (parsedTurn) {
      if (parsedTurn.genuineUser) genuineUserTurnIndexes.push(turns.length);
      turns.push(parsedTurn.turn);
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
  return { turns, genuineUserTurnIndexes, injectedContextBlocks, bytesRead, parsedLines, skippedLines, compactBoundaries, boundaryTurnIndexes, toolCalls: joinedToolCalls, toolCallTurnIndexes, ...(recognizedOnly ? { recognizedOnly } : {}) };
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
const RELAYED_SESSION_MESSAGE_RE = /^\s*Another Claude session sent a message(?: while you were working)?:\s*<cross-session-message[\s>]/;

function isRelayedSessionMessage(e: Record<string, unknown>): boolean {
  const content = typeof e.message === 'object' && e.message !== null ? (e.message as Record<string, unknown>).content : undefined;
  const first = Array.isArray(content)
    ? (content.find(b => typeof b === 'object' && b !== null && (b as Record<string, unknown>).type === 'text') as Record<string, unknown> | undefined)?.text
    : content;
  return typeof first === 'string' && RELAYED_SESSION_MESSAGE_RE.test(first);
}

function hasNonHumanOrigin(e: Record<string, unknown>): boolean {
  if (isRelayedSessionMessage(e)) return true;
  if (typeof e.origin !== 'object' || e.origin === null) return false;
  const kind = (e.origin as Record<string, unknown>).kind;
  return typeof kind === 'string' && kind.length > 0 && kind !== 'human';
}

/** One transcript line → a turn plus its structural human-prompt origin. */
function entryToTurn(entry: unknown): { turn: WindowTurn; genuineUser: boolean } | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const e = entry as Record<string, unknown>;
  if (isSkippedTurnEntry(e)) return null;
  const type = e.type;
  if (type !== 'user' && type !== 'assistant') return null; // summary / system / compact boundary
  const msg = e.message;
  if (typeof msg !== 'object' || msg === null) return null;
  const m = msg as Record<string, unknown>;
  const role: WindowTurn['role'] =
    m.role === 'assistant' || m.role === 'user' ? m.role : (type as WindowTurn['role']);
  const acceptText = role !== 'user' || !hasNonHumanOrigin(e);

  const content = m.content;
  let text = '';
  let hasGenuineText = false;
  if (typeof content === 'string') {
    if (!acceptText) return null;
    text = content;
    hasGenuineText = isGenuineUserText(content);
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue;
      const b = block as Record<string, unknown>;
      switch (b.type) {
        case 'text':
          if (acceptText && typeof b.text === 'string' && b.text.trim()) {
            parts.push(b.text);
            if (isGenuineUserText(b.text)) hasGenuineText = true;
          }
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
  if (!text) return null;
  return { turn: { role, text }, genuineUser: role === 'user' && hasGenuineText };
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

/** tool_result blocks in one entry → [{tool_use_id, ok}]. `ok` is `is_error !== true`. */
function entryToToolResults(entry: unknown): Array<{ tool_use_id: string; ok: boolean }> {
  const content = entryContentBlocks(entry);
  if (!content) return [];
  const out: Array<{ tool_use_id: string; ok: boolean }> = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
      out.push({ tool_use_id: b.tool_use_id, ok: b.is_error !== true });
    }
  }
  return out;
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
  let sessionId = '';
  let cwd: string | undefined;
  let skippedLines = 0;
  let turnShapedLines = 0;
  let excludedUserLines = 0;
  const userEntrypoints = new Set<unknown>();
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
    const e = entry as Record<string, unknown>;
    if (!sessionId && typeof e.sessionId === 'string' && e.sessionId) sessionId = e.sessionId;
    if (!cwd && typeof e.cwd === 'string' && e.cwd) cwd = e.cwd;
    const turn = entryToTurn(entry);
    if (
      !isSkippedTurnEntry(e) && (e.type === 'user' || e.type === 'assistant') &&
      (turn || e.type === 'assistant' || !hasNonHumanOrigin(e))
    ) {
      turnShapedLines++;
    }
    if (e.type === 'user' && (isSkippedTurnEntry(e) || hasNonHumanOrigin(e))) excludedUserLines++;
    if (!turn) continue;
    if (turn.turn.role === 'user') userEntrypoints.add(e.entrypoint);
    const timestamp = typeof e.timestamp === 'string' ? e.timestamp : '';
    turns.push({ role: turn.turn.role, text: turn.turn.text, timestamp });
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

// ── Observable experience mode (single-source extension, GST-5807) ─────────

export interface ParsedClaudeObservableSession {
  sessionId: string;
  parentSessionId?: string;
  subagent: boolean;
  cwd?: string;
  records: RawObservableRecord[];
  droppedHiddenReasoning: number;
  droppedInternalPrompts: number;
  skippedLines: number;
}

function isClaudeSubagentPath(path: string | undefined): { isSubagent: boolean; agentId?: string } {
  if (!path) return { isSubagent: false };
  const segs = path.split(/[/\\]/);
  const base = segs[segs.length - 1] ?? '';
  const m = /^(agent-[^/\\]+)\.jsonl$/.exec(base);
  if (m?.[1] && segs.slice(0, -1).includes('subagents')) {
    return { isSubagent: true, agentId: m[1] };
  }
  return { isSubagent: false };
}

function extractClaudeToolResultContent(content: unknown): { stdout?: string; stderr?: string; exitStatus: number | null } {
  let stdout: string | undefined;
  let stderr: string | undefined;
  let exitStatus: number | null = null;
  if (typeof content === 'string') {
    stdout = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
        parts.push((part as Record<string, unknown>).text as string);
      }
    }
    stdout = parts.join('\n');
  } else if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if (typeof rec.stdout === 'string') stdout = rec.stdout;
    if (typeof rec.stderr === 'string') stderr = rec.stderr;
    if (typeof rec.exit_code === 'number') exitStatus = rec.exit_code;
    else if (typeof rec.exitCode === 'number') exitStatus = rec.exitCode;
  }
  if (exitStatus === null && stdout) {
    const m = /(?:^|\n)Exit code:\s*(-?\d+)/i.exec(stdout);
    if (m?.[1]) exitStatus = Number(m[1]);
  }
  return { ...(stdout !== undefined ? { stdout } : {}), ...(stderr !== undefined ? { stderr } : {}), exitStatus };
}

/**
 * Parse a Claude Code session (or isSidechain:true subagent file under
 * <parent_uuid>/subagents/agent-<id>.jsonl) into pre-redaction observable records.
 * Reuses this module's single-source format rules while preserving parent/child
 * session linkage (agent-<id> -> raw_session_id, entry.sessionId -> raw_parent_session_id)
 * and unconditionally dropping hidden reasoning (thinking/redacted_thinking) and
 * internal prompts (isMeta/hook_additional_context/hook_success).
 */
export function parseClaudeObservableLines(
  raw: string,
  opts: { filePath?: string; repo?: string } = {},
): ParsedClaudeObservableSession {
  const sub = isClaudeSubagentPath(opts.filePath);
  const records: RawObservableRecord[] = [];
  let entrySessionId = '';
  let entryParentSessionId = '';
  let cwd: string | undefined;
  let droppedHiddenReasoning = 0;
  let droppedInternalPrompts = 0;
  let skippedLines = 0;
  let lineIndex = 0;
  const streamName = sub.isSubagent && sub.agentId ? 'sub-' + sub.agentId : 'main';

  for (const line of raw.split('\n')) {
    lineIndex++;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skippedLines++;
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const e = parsed as Record<string, unknown>;
    if (!entrySessionId && typeof e.sessionId === 'string' && e.sessionId) entrySessionId = e.sessionId;
    if (!entryParentSessionId && typeof e.parentSessionId === 'string' && e.parentSessionId) entryParentSessionId = e.parentSessionId;
    if (!cwd && typeof e.cwd === 'string' && e.cwd) cwd = e.cwd;
    const ts = canonicalizeExperienceTimestamp(e.timestamp);
    const isSidechain = e.isSidechain === true;
    const ownSessionId = sub.isSubagent
      ? sub.agentId!
      : isSidechain && typeof e.agentId === 'string' && e.agentId
        ? e.agentId
        : entrySessionId || (opts.filePath ? basename(opts.filePath, '.jsonl') : 'unknown');
    const explicitParent = typeof e.parentSessionId === 'string' && e.parentSessionId ? e.parentSessionId : undefined;
    const parentSessionId = sub.isSubagent || (isSidechain && ownSessionId !== entrySessionId)
      ? (explicitParent ?? (entrySessionId || undefined))
      : undefined;
    const subagentPath = sub.isSubagent ? sub.agentId : (isSidechain ? ownSessionId : undefined);
    const repo = opts.repo ?? cwd;
    const lineAnchor = typeof e.uuid === 'string' && e.uuid.trim() ? e.uuid.trim() : 'l' + lineIndex;

    if (isCompactBoundary(e)) {
      records.push({
        kind: 'gap_marker',
        timestamp: ts,
        raw_session_id: ownSessionId,
        stream: streamName,
        anchor: lineAnchor + '-gap',
        ...(parentSessionId ? { raw_parent_session_id: parentSessionId } : {}),
        ...(subagentPath ? { subagent_path: subagentPath } : {}),
        gap_reason: 'rotation',
        missing_markers: ['compact_boundary'],
        ...(repo ? { repo } : {}),
      });
      continue;
    }

    if (isInternalPromptEntry(e)) {
      droppedInternalPrompts++;
      continue;
    }
    if (e.type !== 'user' && e.type !== 'assistant') continue;
    if (isSidechain && !sub.isSubagent && !e.agentId) {
      // Sidechain entries inside a parent session file without a distinct subagent file/id
      // are skipped in parent parse; subagent files parse them with distinct agent-<id>.
      continue;
    }

    const msg = e.message;
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) continue;
    const m = msg as Record<string, unknown>;
    const role = m.role === 'user' || m.role === 'assistant' ? m.role : e.type;
    const model = typeof m.model === 'string' ? m.model : undefined;
    const content = m.content;
    const textParts: string[] = [];
    let lineHidden = 0;
    let lineInternal = 0;
    const lineToolRecords: RawObservableRecord[] = [];

    if (typeof content === 'string') {
      if (isInternalPromptEntry(m, content)) lineInternal++;
      else if (content.trim()) textParts.push(content.trim());
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
        const b = block as Record<string, unknown>;
        if (isHiddenReasoningBlock(b)) {
          lineHidden++;
          continue;
        }
        if (isInternalPromptEntry(b, typeof b.text === 'string' ? b.text : undefined)) {
          lineInternal++;
          continue;
        }
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          textParts.push(b.text.trim());
        } else if (b.type === 'tool_use' && typeof b.name === 'string' && b.name) {
          const callIdx = lineToolRecords.length;
          lineToolRecords.push({
            kind: 'tool_call',
            timestamp: ts,
            raw_session_id: ownSessionId,
            stream: streamName,
            anchor: typeof b.id === 'string' && b.id ? 'call-' + b.id : lineAnchor + '-t' + callIdx,
            ...(parentSessionId ? { raw_parent_session_id: parentSessionId } : {}),
            ...(subagentPath ? { subagent_path: subagentPath } : {}),
            tool_call_id: typeof b.id === 'string' ? b.id : undefined,
            tool_name: b.name,
            raw_input: b.input ?? null,
            ...(model ? { model } : {}),
            ...(repo ? { repo } : {}),
          });
        } else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
          const out = extractClaudeToolResultContent(b.content);
          const isError = b.is_error === true;
          lineToolRecords.push({
            kind: 'tool_result',
            timestamp: ts,
            raw_session_id: ownSessionId,
            stream: streamName,
            anchor: b.tool_use_id ? 'res-' + b.tool_use_id : lineAnchor + '-r' + lineToolRecords.length,
            ...(parentSessionId ? { raw_parent_session_id: parentSessionId } : {}),
            ...(subagentPath ? { subagent_path: subagentPath } : {}),
            tool_call_id: b.tool_use_id,
            ...(out.stdout !== undefined ? { raw_stdout: out.stdout } : {}),
            ...(out.stderr !== undefined ? { raw_stderr: out.stderr } : {}),
            exit_status: out.exitStatus,
            ok: !isError,
            ...(out.exitStatus === null ? { missing_markers: ['exit_status_omitted_by_harness'] } : {}),
            ...(repo ? { repo } : {}),
          });
        }
      }
    }

    droppedHiddenReasoning += lineHidden;
    droppedInternalPrompts += lineInternal;
    const text = textParts.join('\n').trim();
    if (text) {
      records.push({
        kind: role === 'user' ? 'user_message' : 'assistant_message',
        timestamp: ts,
        raw_session_id: ownSessionId,
        stream: streamName,
        anchor: lineAnchor + '-msg',
        ...(parentSessionId ? { raw_parent_session_id: parentSessionId } : {}),
        ...(subagentPath ? { subagent_path: subagentPath } : {}),
        text,
        ...(model ? { model } : {}),
        ...(lineHidden > 0 || lineInternal > 0
          ? { dropped_excluded_blocks: { hidden_reasoning: lineHidden, internal_prompts: lineInternal } }
          : {}),
        ...(repo ? { repo } : {}),
      });
    } else if (lineToolRecords.length > 0 && (lineHidden > 0 || lineInternal > 0)) {
      lineToolRecords[0]!.dropped_excluded_blocks = {
        hidden_reasoning: lineHidden,
        internal_prompts: lineInternal,
      };
    }
    records.push(...lineToolRecords);
  }

  const finalSessionId = sub.isSubagent
    ? sub.agentId!
    : entrySessionId || (opts.filePath ? basename(opts.filePath, '.jsonl') : 'unknown');
  const resolvedParentSessionId = entryParentSessionId || entrySessionId;
  return {
    sessionId: finalSessionId,
    ...(sub.isSubagent && resolvedParentSessionId ? { parentSessionId: resolvedParentSessionId } : {}),
    subagent: sub.isSubagent,
    cwd,
    records,
    droppedHiddenReasoning,
    droppedInternalPrompts,
    skippedLines,
  };
}

function readConfinedFileNoFollow(filePath: string, cap: number): string | null {
  const flags = fsConstants.O_RDONLY
    | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    | (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
  const fd = openSync(filePath, flags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > cap) return null;
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function readMainClaudeFileNoFollow(filePath: string, cap: number): { text: string; size: number } {
  const pre = lstatSync(filePath);
  if (pre.isSymbolicLink() || !pre.isFile()) {
    throw new StorageNotPrivateError(filePath, 'refusing symlinked or non-regular Claude transcript input', 'symlink');
  }
  const flags = fsConstants.O_RDONLY
    | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    | (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new StorageNotPrivateError(filePath, 'refusing symlinked Claude transcript input (ELOOP)', 'symlink');
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new StorageNotPrivateError(filePath, 'refusing non-regular Claude transcript input', 'symlink');
    }
    if (st.size > cap) {
      throw new Error('transcript too large for observable capture: ' + st.size + ' bytes (cap ' + cap + ')');
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { text: buf.subarray(0, offset).toString('utf8'), size: offset };
  } finally {
    closeSync(fd);
  }
}

export function parseClaudeObservableSessionFile(
  path: string,
  opts: { maxBytes?: number; repo?: string; includeSubagents?: boolean; transcriptRoot?: string } = {},
): ParsedClaudeObservableSession {
  const cap = Math.max(1, Math.floor(opts.maxBytes ?? TRANSCRIPT_HARD_CAP_BYTES));
  const { text: mainText, size } = readMainClaudeFileNoFollow(path, cap);
  const main = parseClaudeObservableLines(mainText, { filePath: path, repo: opts.repo });
  if (opts.includeSubagents && !main.subagent) {
    const realMain = realpathSync(path);
    const realParent = dirname(realMain);
    const realRoot = opts.transcriptRoot && existsSync(opts.transcriptRoot) ? realpathSync(opts.transcriptRoot) : realParent;
    if (!isPathContained(realMain, realRoot)) return main;
    const stem = basename(realMain, '.jsonl');
    const candidateDirs: Array<{ dir: string; shared: boolean }> = [
      { dir: join(realParent, stem, 'subagents'), shared: false },
      { dir: join(realParent, 'subagents'), shared: true },
    ];
    const seen = new Set<string>();
    let remainingBudget = Math.max(0, cap - size);
    for (const { dir: subDir, shared } of candidateDirs) {
      if (remainingBudget <= 0) break;
      if (!existsSync(subDir)) continue;
      // Reject symlinked stem or subagents directory and verify realpath containment inside realRoot.
      const stemDir = dirname(subDir);
      if (stemDir !== realParent) {
        try {
          const stemStat = lstatSync(stemDir);
          if (stemStat.isSymbolicLink() || !stemStat.isDirectory() || !isPathContained(realpathSync(stemDir), realRoot)) continue;
        } catch { continue; }
      }
      let realSubDir: string;
      try {
        const subStat = lstatSync(subDir);
        if (subStat.isSymbolicLink() || !subStat.isDirectory()) continue;
        realSubDir = realpathSync(subDir);
        if (!isPathContained(realSubDir, realRoot)) continue;
      } catch { continue; }
      let entries: string[];
      try { entries = readdirSync(realSubDir); } catch { continue; }
      for (const name of entries.sort()) {
        if (!/^agent-[^/\\]+\.jsonl$/.test(name)) continue;
        const full = join(realSubDir, name);
        if (seen.has(full)) continue;
        seen.add(full);
        if (remainingBudget <= 0) break;
        try {
          const conf = confineTranscriptPath(full, { root: realRoot, maxBytes: remainingBudget });
          if (!conf.ok || conf.absent) continue;
          const childRaw = readConfinedFileNoFollow(conf.path, remainingBudget);
          if (childRaw === null) continue;
          remainingBudget = Math.max(0, remainingBudget - Buffer.byteLength(childRaw, 'utf8'));
          const child = parseClaudeObservableLines(childRaw, { filePath: conf.path, repo: opts.repo ?? main.cwd });
          // In the shared <project>/subagents/ directory, merge ONLY subagents whose parentSessionId matches this main session.
          if (shared && child.parentSessionId !== main.sessionId) continue;
          main.records.push(...child.records);
          main.droppedHiddenReasoning += child.droppedHiddenReasoning;
          main.droppedInternalPrompts += child.droppedInternalPrompts;
          main.skippedLines += child.skippedLines;
        } catch { // silent-read-ok: optional sibling subagent JSONL files are skipped best-effort if unreadable or racing cleanup
        }
      }
    }
  }
  return main;
}
