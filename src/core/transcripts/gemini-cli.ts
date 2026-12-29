/**
 * gemini-cli.ts — Gemini CLI (~/.gemini/tmp) session transcript adapter (GST-5928).
 *
 * Layout (verified against Gemini CLI 0.68.0, 2026-12-09; see SPEC_TARGET):
 *   ${GEMINI_CONFIG_DIR || (GEMINI_CLI_HOME || HOME)/.gemini}/tmp/<project>/chats/session-*.jsonl
 *   ${GEMINI_CONFIG_DIR || (GEMINI_CLI_HOME || HOME)/.gemini}/tmp/<project>/chats/session-*.json
 *   ${GEMINI_CONFIG_DIR || (GEMINI_CLI_HOME || HOME)/.gemini}/tmp/<project>/chats/<parentId>/<childId>.jsonl
 *
 * Supports both streaming JSONL (metadata header, message records, $set/$patch/$rewindTo)
 * and legacy single-JSON session files. Text-turn archive only (lossy by design, matching
 * Codex/Grok): user and gemini text turns are kept, thinking parts (`thought: true`),
 * info/error/warning rows, and tool-only turns are skipped.
 *
 * Confinement: symlinks are refused on both discovery and direct parse (lstat + O_NOFOLLOW),
 * and sibling `.project_root` / `projects.json` reads enforce non-symlink canonical containment.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative } from 'node:path';
import type { HostSpecTarget } from '../bootstrap/host-specs.ts';
import { relativeEscapesRoot } from '../path-confine.ts';
import { archiveMessageId } from './archive-message-id.ts';
import {
  TRANSCRIPT_JSONL_HARD_CAP,
  setFilteredMessages,
  utcTimestamp,
  type FileDiagnostics,
  type ParsedSession,
  type ParseSessionsOpts,
  type TranscriptAdapter,
  type TranscriptMessage,
} from './types.ts';
import { LibraryMarkTracker, withholdReply } from '../libraries/session-mark.ts';

export const SPEC_TARGET: HostSpecTarget = {
  id: 'gemini-cli-transcript-2026-12',
  status: 'verified',
  verifiedAt: '2026-12-09',
  references: [
    'Gemini CLI 0.68.0 session storage (~/.gemini/tmp/<project>/chats/session-*.{jsonl,json})',
    'GST-5928 (HARN-326 Wave 2)',
  ],
  note:
    'Gemini CLI writes streaming JSONL sessions (header metadata + user/gemini message records + ' +
    '$set/$patch/$rewindTo ops) and legacy monolithic JSON files under ' +
    '(GEMINI_CONFIG_DIR || (GEMINI_CLI_HOME || HOME)/.gemini)/tmp/<project>/chats/ (plus depth-1 ' +
    'subagent subdirectories). A $patch.removeIds or a $set list says what the model is no longer sent ' +
    '(compression, a cancelled or failed request), not what the user deleted; that is $rewindTo. Working directory resolves from sibling .project_root or ' +
    '<geminiRoot>/projects.json, falling back to inline cwd/directories.',
};

const DETECT_FALLBACK_BYTES = 512 * 1024;
const PROJECT_ROOT_MAX_BYTES = 4096;
const PROJECTS_JSON_MAX_BYTES = 10 * 1024 * 1024;
const CONTROL_CHARS_RE = /[\u0000\r\n]/;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface GeminiMessage {
  id?: string;
  timestamp?: string;
  type?: string;
  content?: unknown;
  displayContent?: unknown;
  toolCalls?: unknown;
}

interface GeminiMetadata {
  sessionId?: string;
  startTime?: string;
  lastUpdated?: string;
  cwd?: string;
  directories?: string[];
  kind?: string;
}

/**
 * Resolve Gemini CLI config directory:
 *   1. Non-blank GEMINI_CONFIG_DIR
 *   2. Non-blank GEMINI_CLI_HOME -> <GEMINI_CLI_HOME>/.gemini
 *   3. <HOME || USERPROFILE || os.homedir()>/.gemini
 */
export function geminiConfigRoot(env: Readonly<Record<string, string | undefined>> = {}): string {
  const configDir = env.GEMINI_CONFIG_DIR?.trim();
  if (configDir) return configDir;
  const cliHome = env.GEMINI_CLI_HOME?.trim();
  if (cliHome) return join(cliHome, '.gemini');
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, '.gemini');
}

/** Static discovery root for Gemini CLI transcripts (`<geminiConfigRoot>/tmp`). */
export function geminiTmpRoot(env: Readonly<Record<string, string | undefined>> = {}): string {
  return join(geminiConfigRoot(env), 'tmp');
}

/**
 * Discovery filter for `~/.gemini/tmp`: admits only `.jsonl` and `.json`
 * files under `<tmpRoot>/<project>/chats/<file>` or depth-1 subagent chats
 * `<tmpRoot>/<project>/chats/<parentId>/<file>`, skipping dot-prefixed
 * segments and sidecars (`logs.json`, `checkpoints/*`, etc.).
 */
export function isGeminiCliSessionFile(filePath: string, tmpRoot: string): boolean {
  const rel = relative(tmpRoot, filePath);
  if (!rel || relativeEscapesRoot(rel)) return false;
  const segs = rel.split(/[/\\]/).filter(Boolean);
  if (segs.length !== 3 && segs.length !== 4) return false;
  if (segs[1] !== 'chats') return false;
  if (segs.some((s) => s.startsWith('.'))) return false;
  const name = segs[segs.length - 1]!;
  return name.endsWith('.jsonl') || name.endsWith('.json');
}

function isWithinCanonical(candidateReal: string, rootReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel !== '' && !relativeEscapesRoot(rel);
}

function safeNonSymlinkWithin(targetPath: string, rootReal: string, expectKind?: 'file' | 'dir'): string | null {
  try {
    const lst = lstatSync(targetPath);
    if (lst.isSymbolicLink()) return null;
    if (expectKind === 'file' && !lst.isFile()) return null;
    if (expectKind === 'dir' && !lst.isDirectory()) return null;
    const real = realpathSync(targetPath);
    return isWithinCanonical(real, rootReal) ? real : null;
  } catch {
    return null;
  }
}

function nonBlockingReadFlags(): number {
  return (
    constants.O_RDONLY |
    (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0) |
    (typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0)
  );
}

function readContainedText(targetPath: string, rootReal: string, maxBytes: number): string | null {
  const real = safeNonSymlinkWithin(targetPath, rootReal, 'file');
  if (!real) return null;
  let preStat;
  try {
    preStat = lstatSync(real);
    if (preStat.isSymbolicLink() || !preStat.isFile()) return null;
  } catch {
    return null;
  }
  let fd: number | undefined;
  try {
    fd = openSync(real, nonBlockingReadFlags());
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes || st.dev !== preStat.dev || st.ino !== preStat.ino) return null;
    return readFileSync(fd, 'utf8');
  } catch { // silent-read-ok: optional .project_root / projects.json fails closed to unattributed cwd
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

function sanitizeCwd(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return undefined;
  return trimmed;
}

function sanitizeSessionId(raw: unknown, filePath: string): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed && SAFE_SESSION_ID_RE.test(trimmed) && !CONTROL_CHARS_RE.test(trimmed)) return trimmed;
  }
  const ext = extname(filePath);
  const stem = basename(filePath, ext);
  return stem || 'gemini-session';
}

interface GeminiAncestry {
  geminiRoot: string;
  tmpDir: string;
  projectDir: string;
  isSubagentPath: boolean;
}

function resolveChatAncestry(sessionFilePath: string): GeminiAncestry | null {
  const parent = dirname(sessionFilePath);
  const parentName = basename(parent);
  let chatsDir: string;
  let isSubagentPath = false;
  if (parentName === 'chats') {
    chatsDir = parent;
  } else {
    const grand = dirname(parent);
    if (basename(grand) !== 'chats') return null;
    chatsDir = grand;
    isSubagentPath = true;
  }
  const projectDir = dirname(chatsDir);
  const tmpDir = dirname(projectDir);
  if (basename(tmpDir) !== 'tmp') return null;
  const geminiRoot = dirname(tmpDir);
  if (!geminiRoot || geminiRoot === tmpDir) return null;
  return { geminiRoot, tmpDir, projectDir, isSubagentPath };
}

function resolveGeminiProjectCwd(sessionFilePath: string): string | undefined {
  const ancestry = resolveChatAncestry(sessionFilePath);
  if (!ancestry) return undefined;
  let canonicalGeminiRoot: string;
  try {
    canonicalGeminiRoot = realpathSync(ancestry.geminiRoot);
  } catch {
    return undefined;
  }
  const canonicalTmp = safeNonSymlinkWithin(ancestry.tmpDir, canonicalGeminiRoot);
  const canonicalProject = canonicalTmp ? safeNonSymlinkWithin(ancestry.projectDir, canonicalTmp) : null;
  if (!canonicalProject) return undefined;

  const projectRootText = readContainedText(join(canonicalProject, '.project_root'), canonicalProject, PROJECT_ROOT_MAX_BYTES);
  if (projectRootText) {
    const first = projectRootText.split(/\r?\n/).find((l) => l.trim().length > 0);
    const clean = sanitizeCwd(first);
    if (clean) return clean;
  }

  const projectId = basename(canonicalProject);
  const projectsJson = readContainedText(join(canonicalGeminiRoot, 'projects.json'), canonicalGeminiRoot, PROJECTS_JSON_MAX_BYTES);
  if (projectsJson) {
    try {
      const parsed = JSON.parse(projectsJson) as { projects?: unknown };
      if (parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object') {
        for (const [projPath, slug] of Object.entries(parsed.projects as Record<string, unknown>)) {
          if (slug === projectId) {
            const clean = sanitizeCwd(projPath);
            if (clean) return clean;
          }
        }
      }
    } catch {
      // Malformed projects.json — fail closed.
    }
  }
  return undefined;
}

function isForeignRecord(obj: Record<string, unknown>): boolean {
  if ('parentUuid' in obj || 'isSidechain' in obj) return true;
  if (obj.type === 'session_meta' || obj.type === 'session' || obj.type === 'response_item' || obj.type === 'event_msg') return true;
  if ('chat_messages' in obj || ('mapping' in obj && 'current_node' in obj)) return true;
  if (typeof obj.message === 'object' && obj.message !== null && (obj.type === 'user' || obj.type === 'assistant')) return true;
  return false;
}

function isGeminiMetadataRecord(rec: unknown): rec is Record<string, unknown> {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  const obj = rec as Record<string, unknown>;
  if (isForeignRecord(obj)) return false;
  if (typeof obj.sessionId !== 'string' || !obj.sessionId.trim()) return false;
  return (
    typeof obj.projectHash === 'string' ||
    typeof obj.startTime === 'string' ||
    typeof obj.lastUpdated === 'string' ||
    Array.isArray(obj.messages) ||
    Array.isArray(obj.directories) ||
    typeof obj.kind === 'string'
  );
}

function isGeminiMessageRecord(rec: unknown): rec is GeminiMessage {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  const obj = rec as Record<string, unknown>;
  if (isForeignRecord(obj)) return false;
  const t = obj.type;
  if (t === 'gemini') return true;
  if (t === 'user' || t === 'info' || t === 'error' || t === 'warning') {
    return typeof obj.id === 'string' || typeof obj.timestamp === 'string' || obj.content !== undefined || obj.displayContent !== undefined;
  }
  return false;
}

function isGeminiOpRecord(rec: unknown): boolean {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return false;
  const obj = rec as Record<string, unknown>;
  if (obj.$set !== undefined && typeof obj.$set === 'object' && obj.$set !== null && !Array.isArray(obj.$set)) return true;
  if (obj.$patch !== undefined && typeof obj.$patch === 'object' && obj.$patch !== null && !Array.isArray(obj.$patch)) return true;
  return typeof obj.$rewindTo === 'string';
}

function scanJsonlSample(text: string): boolean {
  let checked = 0;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      if (checked === 0) continue;
      break;
    }
    checked++;
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && isForeignRecord(obj as Record<string, unknown>)) return false;
    if (isGeminiMetadataRecord(obj) || isGeminiOpRecord(obj)) return true;
    if (isGeminiMessageRecord(obj) && (obj.type === 'gemini' || (obj.type === 'user' && typeof obj.id === 'string' && typeof obj.timestamp === 'string'))) {
      return true;
    }
    if (checked >= 8) break;
  }
  return false;
}

function sniffJsonSample(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return isGeminiMetadataRecord(parsed);
  } catch {
    // Truncated 64 KiB head of a large legacy .json session: check top-level keys.
    if (/"chat_messages"\s*:/.test(trimmed) || (/"mapping"\s*:/.test(trimmed) && /"current_node"\s*:/.test(trimmed))) return false;
    if (/"parentUuid"\s*:/.test(trimmed) || /"isSidechain"\s*:/.test(trimmed)) return false;
    return /"sessionId"\s*:\s*"/.test(trimmed) && (/"projectHash"\s*:/.test(trimmed) || /"messages"\s*:\s*\[/.test(trimmed) || /"startTime"\s*:/.test(trimmed));
  }
}

function extractPartText(part: unknown): string {
  if (typeof part === 'string') return part;
  if (!part || typeof part !== 'object') return '';
  const p = part as Record<string, unknown>;
  if (p.thought === true) return '';
  return typeof p.text === 'string' ? p.text : '';
}

function extractMessageText(msg: GeminiMessage): string {
  const decode = (val: unknown): string => {
    if (typeof val === 'string') return val.trim();
    if (Array.isArray(val)) return val.map(extractPartText).filter((s) => s.trim().length > 0).join('\n').trim();
    return extractPartText(val).trim();
  };
  return decode(msg.content) || decode(msg.displayContent);
}

function isRecognizedPart(part: unknown): boolean {
  if (typeof part === 'string') return true;
  if (!part || typeof part !== 'object' || Array.isArray(part)) return false;
  const p = part as Record<string, unknown>;
  return (
    typeof p.text === 'string' ||
    p.thought === true ||
    'functionCall' in p ||
    'functionResponse' in p ||
    'inlineData' in p ||
    'fileData' in p ||
    'executableCode' in p ||
    'codeExecutionResult' in p
  );
}

function isRecognizedNonTextTurn(msg: GeminiMessage): boolean {
  const rec = msg as Record<string, unknown>;
  const contentOk =
    msg.content === undefined ||
    msg.content === null ||
    typeof msg.content === 'string' ||
    (Array.isArray(msg.content) && msg.content.every(isRecognizedPart)) ||
    isRecognizedPart(msg.content);
  if (!contentOk) return false;
  if (msg.content === '' || (Array.isArray(msg.content) && msg.content.length === 0)) return true;
  if (Array.isArray(msg.content) && msg.content.length > 0) return true;
  if (isRecognizedPart(msg.content)) return true;
  if (Array.isArray(rec.toolCalls) || Array.isArray(rec.thoughts)) return true;
  return false;
}

function mergeMetadata(meta: GeminiMetadata, src: Record<string, unknown>): void {
  if (!meta.sessionId && typeof src.sessionId === 'string' && src.sessionId.trim()) meta.sessionId = src.sessionId.trim();
  if (!meta.startTime && typeof src.startTime === 'string' && src.startTime.trim()) meta.startTime = utcTimestamp(src.startTime);
  if (typeof src.lastUpdated === 'string' && src.lastUpdated.trim()) meta.lastUpdated = utcTimestamp(src.lastUpdated);
  if (!meta.cwd) {
    const clean = sanitizeCwd(src.cwd);
    if (clean) meta.cwd = clean;
  }
  if (!meta.directories && Array.isArray(src.directories)) {
    const dirs = src.directories.map(sanitizeCwd).filter((d): d is string => Boolean(d));
    if (dirs.length > 0) meta.directories = dirs;
  }
  if (!meta.kind && typeof src.kind === 'string' && src.kind.trim()) meta.kind = src.kind.trim();
}

/** What Gemini CLI has itself answer to the summary it compresses a chat into. */
const SUMMARY_ACK = 'Got it. Thanks for the additional context!';

/** What a message says, to tell a copy from a new turn: streamed text is stored in one part or in several. */
function saidBy(msg: GeminiMessage | undefined): string {
  const text = msg?.type === 'user' || msg?.type === 'gemini' ? extractMessageText(msg).replace(/\s+/g, '') : '';
  return text && `${msg!.type}:${text}`;
}

/** The tool calls a message makes or answers, each by its id and tool. */
function toolCallIds(msg: GeminiMessage | undefined): string[] {
  const parts = Array.isArray(msg?.content) ? (msg.content as Array<Record<string, { id?: unknown; name?: unknown } | undefined> | null>) : [];
  const calls = Array.isArray(msg?.toolCalls) ? (msg.toolCalls as Array<{ id?: unknown; name?: unknown } | null>) : [];
  return [...calls, ...parts.map((part) => part?.functionCall ?? part?.functionResponse)].flatMap((call) => (typeof call?.id === 'string' && call.id ? [JSON.stringify([call.id, call.name])] : []));
}

/** A list or a patch carries what the model is sent for a turn, which can say less than was said: then the turn stays as it is. */
const saysMore = (msg: GeminiMessage, than: GeminiMessage | undefined) => saidBy(msg).length > saidBy(than).length;

const isSummaryAck = (msg: GeminiMessage | undefined) => msg?.type === 'gemini' && extractMessageText(msg) === SUMMARY_ACK;
function holdsSnapshot(msg: GeminiMessage | undefined): boolean {
  const text = msg?.type === 'user' ? extractMessageText(msg) : '';
  const open = text.indexOf('<state_snapshot>');
  return open >= 0 && text.includes('</state_snapshot>', open);
}
/** Gemini CLI dates each message of a history it writes anew right after the one before; an answer is not that quick. */
const sameWrite = (a: GeminiMessage | undefined, b: GeminiMessage | undefined) => Math.abs(Date.parse(String(a?.timestamp)) - Date.parse(String(b?.timestamp))) <= 50;
const isSummary = (msg: GeminiMessage | undefined, after: GeminiMessage | undefined) => sameWrite(msg, after) && isSummaryAck(after) && holdsSnapshot(msg);

/**
 * The messages of one Gemini CLI log, in the order they were said (#13408). The log records two things alike: what was
 * said, and what the model is sent from then on. When a chat gets long, Gemini CLI replaces the older turns with a
 * summary for the model: it appends the summary, an acknowledgement and copies of the latest turns as new messages, then
 * names every earlier message in `$patch.removeIds` (through 0.63: writes the new history as one `$set` list). A request
 * that is cancelled or fails is dropped the same way. Those turns were still said, so they stay, and the messages that
 * only stand in for them are not turns. Only a `$rewindTo` the user made takes a turn back.
 */
class GeminiLog {
  readonly messages = new Map<string, GeminiMessage>();
  /** Every version of every message the log ever held: an archived day may lose one of these when it is no longer a turn. */
  readonly recorded: Array<{ id: string; msg: GeminiMessage }> = [];
  /** `$rewindTo` records that may not be the user's, so the turns they name are kept. */
  unclearRemovals = 0;
  /** A copy's id with the id of the turn it copies; a summary's or its acknowledgement's with null. */
  private standIns = new Map<string, string | null>();
  /** Copies known only by the id of their tool call: they said nothing, so what one says later can be its own. */
  private silentCopies = new Set<string>();
  /** Messages of a history written anew that match no turn: two turns can be sent as one. */
  private unmatched = new Set<string>();
  /** Turns a history written anew left out: they were said before the ones it copies. */
  private summed = new Set<string>();
  /** The ids the model is sent, in that order, stand-ins included: what a removal or a rewind refers to. */
  private sent: string[] = [];
  /** Each message as the log last wrote it, which a patch changes a part of. */
  private last = new Map<string, GeminiMessage>();
  /** What the model is sent for a turn, where that says less than the turn: what a copy of it says. */
  private shortened = new Map<string, string>();
  private withoutId = new Map<string, number>();
  private pendingRewind: string | null = null;

  put(msg: GeminiMessage, from: 'turn' | 'list' | 'patch' = 'turn'): string {
    let id = msg.id;
    if (typeof id !== 'string' || !id) {
      // Told apart by what they say and how often it was said, so the same message in a later list is not a new one.
      const key = JSON.stringify([msg.type, Date.parse(String(msg.timestamp)), msg.content, msg.displayContent]);
      const nth = this.withoutId.get(key) ?? 0;
      this.withoutId.set(key, nth + 1);
      id = `__msg_${nth}_${key}`;
    }
    const before = this.last.get(id);
    this.last.set(id, msg);
    this.recorded.push({ id, msg });
    const original = this.standIns.get(id);
    if (original !== undefined) {
      // A copy is written again when its tool call ends, or with the rest of the answer: still the same turn, unless it
      // now says something else.
      const turn = this.messages.get(original ?? '');
      const completes = !!turn && !!saidBy(turn) && saidBy(msg).startsWith(saidBy(turn));
      if (original === null || !saidBy(msg) || completes || saidBy(turn).startsWith(saidBy(msg)) || (from !== 'turn' && saidBy(before) && !this.silentCopies.has(id) && !saysMore(msg, turn))) {
        if (completes) this.silentCopies.delete(id);
        if (completes && saysMore(msg, turn)) this.keep(original!, { ...msg, id: turn.id, timestamp: turn.timestamp });
        if (original !== null) this.sentAs(original, msg);
        return id;
      }
      this.standIns.delete(id);
    }
    const earlier = this.messages.get(id);
    if (earlier && (from === 'list' ? !saysMore(msg, earlier) : saysMore(earlier, msg))) {
      this.sentAs(id, msg);
      return id;
    }
    this.shortened.delete(id);
    if (from === 'turn' && !(before && this.sent.includes(id))) this.sent.push(id);
    this.keep(id, earlier && !utcTimestamp(msg.timestamp) ? { ...msg, timestamp: earlier.timestamp } : msg);
    return id;
  }

  private keep(id: string, turn: GeminiMessage): void {
    this.messages.set(id, turn);
    this.recorded.push({ id, msg: turn });
  }

  private sentAs(id: string, msg: GeminiMessage): void {
    if (saysMore(this.messages.get(id)!, msg) && saidBy(msg)) this.shortened.set(id, saidBy(msg));
    else this.shortened.delete(id);
  }

  /** A list is what the model is sent from here on: it adds the messages, or the rest of a message, that are new in it. */
  putList(list: unknown[]): void {
    this.withoutId.clear();
    const before = this.sent;
    this.sent = [...new Set(list.flatMap((item) => (isGeminiMessageRecord(item) ? [this.put(item, 'list')] : [])))];
    const now = new Set(this.sent);
    const removed = new Set(before.filter((id) => !now.has(id)).map((id) => this.standIns.get(id) ?? id));
    this.replaceSent(removed, this.addedInPlaceOf(removed, this.sent));
  }

  /** The `.json` a resumed chat began in is read: a message without a time keeps the one that file gives it, not one the resume adds. */
  resumed(timestamp: string): void {
    this.withoutId.clear();
    for (const [id, msg] of this.messages) if (!utcTimestamp(msg.timestamp)) this.keep(id, { ...msg, timestamp });
  }

  patch(patchObj: Record<string, unknown>): void {
    const applyOne = (p: Record<string, unknown>) => {
      if (typeof p.id !== 'string') return;
      const copied = this.standIns.get(p.id);
      const existing = copied === null || this.messages.has(copied ?? p.id) ? this.last.get(p.id) : undefined;
      if (!existing) return;
      const next: GeminiMessage = { ...existing };
      if (p.content !== undefined) next.content = p.content;
      if (p.displayContent !== undefined) next.displayContent = p.displayContent;
      if (typeof p.timestamp === 'string') next.timestamp = p.timestamp;
      this.put(next, 'patch');
    };
    if (typeof patchObj.id === 'string') applyOne(patchObj);
    if (Array.isArray(patchObj.updates)) {
      for (const u of patchObj.updates) {
        if (u && typeof u === 'object') applyOne(u as Record<string, unknown>);
      }
    }
    const ids = (list: unknown) => (Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : []);
    const gone = new Set(ids(patchObj.removeIds));
    const order = new Set(ids(patchObj.orderIds));
    if (!gone.size && !order.size) return;
    const removed = new Set([...this.sent.filter((id) => gone.has(id)), ...gone].map((id) => this.standIns.get(id) ?? id));
    const left = this.sent.filter((id) => !gone.has(id));
    const added = gone.size ? this.addedInPlaceOf(removed, left) : [];
    const stays = new Set(left);
    this.sent = [...left.filter((id) => !order.has(id)), ...[...order].filter((id) => stays.has(id))];
    this.replaceSent(removed, added);
  }

  /**
   * The messages a history sync wrote before it removed `removed`: the summary and all after it, or, when nothing older
   * is sent any more, the whole history once more. Anything else may be a turn, which can repeat an earlier one.
   */
  private addedInPlaceOf(removed: Set<string>, left: string[]): string[] {
    const ids = [...this.messages.keys()];
    const end = ids.findLastIndex((id) => removed.has(id)) + 1;
    const sent = new Set(left);
    const later = ids.slice(end).filter((id) => sent.has(id));
    const summary = later.findLastIndex((id, i) => isSummary(this.messages.get(id), this.messages.get(later[i + 1] ?? '')));
    const written = later.slice(Math.max(summary, 0));
    const pause = written.findIndex((id, i) => i > 0 && !sameWrite(this.messages.get(written[i - 1]!), this.messages.get(id)));
    const together = pause < 0 ? written : written.slice(0, pause);
    if (summary >= 0) return together;
    const before = [...removed].filter((id) => this.sentText(id));
    const after = later.map((id) => this.sentText(id)).filter(Boolean);
    const same = after.length === before.length && before.every((id, i) => after[i] === this.sentText(id) || after[i] === saidBy(this.messages.get(id)));
    return before.length > 1 && !ids.slice(0, end).some((id) => sent.has(id)) && together.length === later.length && same ? later : [];
  }

  /** What the model is sent for a turn, a summary or its acknowledgement. */
  private sentText(id: string): string {
    return this.shortened.get(id) ?? saidBy(this.messages.get(id) ?? (this.standIns.get(id) === null ? this.last.get(id) : undefined));
  }

  /** The model is no longer sent `ids`; of the messages `added` in their place, those that stand in for them go. */
  private replaceSent(ids: Iterable<string>, added: string[]): void {
    // A copy says what the model was sent for the turn, or the whole turn.
    const turns = [...ids].map((id) => ({ id, what: this.sentText(id), whole: saidBy(this.messages.get(id)) })).filter(({ what }) => what);
    const calls = [...ids].map((id) => ({ id, type: this.messages.get(id)?.type, calls: toolCallIds(this.messages.get(id)) })).filter((one) => one.calls.length);
    if (!turns.length && !calls.length) return;
    const free = new Set(turns);
    const freeCalls = new Set(calls);
    const news = added.map((id) => this.messages.get(id));
    const found = new Map<string, string | null>();
    // Latest first: the copies are of the latest turns, and an answer given twice is copied from its last place.
    for (let i = added.length - 1; i >= 0; i--) {
      if (isSummary(news[i], news[i + 1]) || isSummary(news[i - 1], news[i])) {
        found.set(added[i]!, null);
        continue;
      }
      const what = saidBy(news[i]);
      if (!what) {
        // A tool call or its result can say nothing; then the call's id tells what it is a copy of.
        const same = toolCallIds(news[i]);
        const copied = calls.filter((one) => one.calls.some((call) => same.includes(call)));
        const call = copied.findLast((one) => freeCalls.has(one) && one.type === news[i]!.type) ?? copied.at(-1);
        if (call) {
          freeCalls.delete(call);
          // The answer to a call is no copy of it: the call's own copy, before it, can still say what the call said.
          if (call.type === news[i]!.type) for (const turn of free) if (turn.id === call.id) free.delete(turn);
          this.silentCopies.add(added[i]!);
          found.set(added[i]!, call.id);
        }
        continue;
      }
      const ofCall = new Set(calls.filter((one) => one.calls.some((call) => toolCallIds(news[i]).includes(call))).map((one) => one.id));
      const same = turns.filter((one) => free.has(one) && (one.what === what || one.whole === what));
      const turn = same.findLast((one) => ofCall.has(one.id)) ?? same.at(-1);
      if (!turn) continue;
      free.delete(turn);
      found.set(added[i]!, this.standIns.has(turn.id) ? null : turn.id);
    }
    for (const id of added) {
      const original = found.get(id);
      if (original === undefined) {
        if (saidBy(this.messages.get(id))) this.unmatched.add(id);
        continue;
      }
      this.standIns.set(id, original);
      this.messages.delete(id);
    }
    if (added.length) for (const { id } of free) this.summed.add(id);
  }

  /** Whose rewind it is shows only in the record after it, so it waits for that one (`next`) or the end of the log. */
  rewindTo(id: string): void {
    this.pendingRewind = id;
  }

  /**
   * Every record goes through here before it is applied: null for a line that cannot be read, undefined at the end of the
   * log. From 0.64 Gemini CLI also records a cancelled or failed request as a `$rewindTo`, followed by a `$set` of
   * nothing but the time, which it never writes after the user's own rewind. Unless it is surely the user's, the turns stay.
   */
  next(record: Record<string, unknown> | null | undefined): void {
    const rewind = this.pendingRewind;
    this.pendingRewind = null;
    if (rewind !== null) this.applyRewind(rewind, record !== null && !isTimeOnlySet(record));
  }

  private applyRewind(rewindId: string, byUser: boolean): void {
    const at = this.sent.indexOf(rewindId);
    // A rewind to a copy takes back the turn it copies, one to a summary the first turn sent after it, and with it what
    // was said later. A turn the model is still sent was not taken back, nor what was said before that. The copy of a
    // tool call can say nothing and match no call, and then stands behind them all; what a history left out after the call,
    // before the first turn that says something, was not taken back either.
    const dropped = (at < 0 ? [] : this.sent.splice(at)).map((id) => this.turnOf(id)).filter((id) => id !== null);
    const says = (id: string) => saidBy(this.messages.get(id)) !== '';
    const ids = [...this.messages.keys()];
    const still = new Set(this.sent.map((id) => this.turnOf(id)));
    const spoken = dropped.some(says) ? ids.indexOf(dropped.find(says)!) : Infinity;
    const first = dropped.length ? Math.min(ids.indexOf(dropped[0]!), spoken) : -1;
    const left = first === spoken ? -1 : ids.findLastIndex((id, i) => i < spoken && this.summed.has(id));
    const from = Math.max(first, left + 1, ids.findLastIndex((id) => still.has(id) && says(id)) + 1);
    const later = first < 0 ? [] : ids.slice(from).filter((id) => !still.has(id));
    // A history written anew left out only turns before those it copies. With one of them after the turn named here, a copy
    // was matched with the wrong turn, or is of two at once: it does not show what was taken back, so everything stays.
    const back = later.some((id) => this.summed.has(id)) ? [] : later;
    if (!byUser || at < 0) {
      if (at < 0 || later.some(says)) this.unclearRemovals++;
      return;
    }
    const goes = new Set(back);
    if (later.length > back.length || dropped.some((id) => this.unmatched.has(id) || (says(id) && !goes.has(id)))) this.unclearRemovals++;
    for (const id of back) {
      this.messages.delete(id);
    }
  }

  /**
   * The turns that follow text the model read from a reference library, or null when it read none. The result can stand
   * only in a copy of the call, whatever the copy says, so it counts from the first message with that call's id on.
   */
  afterLibraryText(): Set<string> | null {
    const read = new LibraryMarkTracker();
    const versions = new Map<string, GeminiMessage[]>();
    const results = new Map<string, GeminiMessage[]>();
    const caller = new Map<string, string>();
    const add = (to: Map<string, GeminiMessage[]>, id: string, msg: GeminiMessage) => {
      const all = to.get(id);
      if (all) all.push(msg);
      else to.set(id, [msg]);
    };
    for (const { id, msg } of this.recorded) {
      read.observe(msg);
      const turn = this.turnOf(id) ?? id;
      add(versions, turn, msg);
      for (const call of toolCallIds(msg)) {
        const by = caller.get(call);
        if (by === undefined) {
          // A call the user took back read nothing for the turns that are left; a copy they took back can still hold what a call read.
          if (this.messages.has(turn)) caller.set(call, turn);
        } else if (by !== turn) add(this.messages.get(by)!.type === msg.type ? versions : results, by, msg);
      }
    }
    if (!read.marked) return null;
    const after = new Set<string>();
    const library = new LibraryMarkTracker();
    for (const id of this.messages.keys()) {
      for (const msg of versions.get(id) ?? []) library.observe(msg);
      if (library.marked) after.add(id);
      for (const msg of results.get(id) ?? []) library.observe(msg);
    }
    return after;
  }

  /** The turn a message is or copies; null for a summary and its acknowledgement. */
  turnOf(id: string): string | null {
    return this.standIns.has(id) ? this.standIns.get(id)! : id;
  }

  /** With the turns it replaced no longer in the log, a summary is all that is left of them: kept, but not as the user's words. */
  loneSummaries(): Set<GeminiMessage> {
    const all = [...this.messages.values()];
    return new Set(all.filter((msg, i) => isSummary(msg, all[i + 1])));
  }
}

function isTimeOnlySet(record: Record<string, unknown> | undefined): boolean {
  const set = record?.$set;
  return !!set && typeof set === 'object' && Object.keys(set).join() === 'lastUpdated';
}

function validateGeminiAncestryNotSymlinked(filePath: string): string | null {
  const ancestry = resolveChatAncestry(filePath);
  if (!ancestry) return null;
  const parent = dirname(filePath);
  const dirsToCheck = ancestry.isSubagentPath
    ? [ancestry.tmpDir, ancestry.projectDir, dirname(parent), parent]
    : [ancestry.tmpDir, ancestry.projectDir, parent];
  for (const dir of dirsToCheck) {
    try {
      const lst = lstatSync(dir);
      if (lst.isSymbolicLink()) return `refused symlink ancestor: ${dir}`;
      if (!lst.isDirectory()) return `ancestor is not a directory: ${dir}`;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }
  try {
    const tmpReal = realpathSync(ancestry.tmpDir);
    const fileReal = realpathSync(filePath);
    if (!isWithinCanonical(fileReal, tmpReal)) {
      return `gemini-cli session path escapes tmp root: ${filePath}`;
    }
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return null;
}

function readRegularFileBounded(path: string, maxBytes: number): { ok: true; text: string; bytesRead: number } | { ok: false; error: string } {
  let preStat;
  try {
    preStat = lstatSync(path);
    if (preStat.isSymbolicLink()) return { ok: false, error: 'refused symlink' };
    if (!preStat.isFile()) return { ok: false, error: 'not a regular file' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const ancestryErr = validateGeminiAncestryNotSymlinked(path);
  if (ancestryErr) return { ok: false, error: ancestryErr };
  let fd: number | undefined;
  try {
    fd = openSync(path, nonBlockingReadFlags());
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, error: 'not a regular file' };
    if (st.dev !== preStat.dev || st.ino !== preStat.ino) return { ok: false, error: 'path changed between check and open' };
    if (st.size > maxBytes) return { ok: false, error: `file exceeds byte cap (${st.size} > ${maxBytes})` };
    const buf = readFileSync(fd);
    return { ok: true, text: buf.toString('utf8'), bytesRead: buf.byteLength };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

/** The session id of the first record that has one. A `.json` is one whole record, a `.jsonl` one per line, some of them `$set`. */
function recordedSessionId(records: string[], legacy = false): string | undefined {
  for (const part of records) {
    try {
      const rec: unknown = JSON.parse(part);
      const id = isGeminiMetadataRecord(rec) ? rec.sessionId : !legacy && (rec as { $set?: { sessionId?: unknown } } | null)?.$set?.sessionId;
      if (typeof id === 'string' && id) return id;
    } catch { /* a torn line records nothing */ }
  }
  return undefined;
}

/**
 * #12640: Gemini CLI resumes a session saved as `<name>.json` in `<name>.jsonl` beside it: it copies the messages there,
 * appends the new turns and leaves the `.json` as it was. The session is the `.json` with the `.jsonl` applied on top,
 * whichever of the two is read, so a copy cut short hides nothing and the order they are read in does not matter.
 * Null when the files are not one session. `source` is the path both are imported under.
 */
function readResumePair(path: string, text: string, maxBytes: number): { json: string; jsonl: string; source: string } | { unreadable: string } | null {
  const legacy = path.endsWith('.json');
  const sibling = legacy ? `${path}l` : path.slice(0, -1);
  try {
    if (!lstatSync(sibling).isFile()) return null;
  } catch {
    return null;
  }
  const other = readRegularFileBounded(sibling, maxBytes);
  if (!other.ok) return legacy ? { unreadable: other.error } : null;
  const [json, jsonl] = legacy ? [text, other.text] : [other.text, text];
  const id = recordedSessionId([json], true);
  const resumedId = recordedSessionId(jsonl.split('\n'));
  if (!id || (resumedId && resumedId !== id)) return null;
  return { json, jsonl, source: legacy === !resumedId ? path : sibling };
}

export const geminiCliAdapter: TranscriptAdapter = {
  format: 'gemini-cli',
  specTarget: SPEC_TARGET,

  detect(path: string, sample: Buffer): boolean {
    if (path.endsWith('.json')) {
      return sniffJsonSample(sample.toString('utf8'));
    }
    if (!path.endsWith('.jsonl')) return false;
    if (scanJsonlSample(sample.toString('utf8'))) return true;
    if (sample.includes(0x0a)) return false;
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0));
      const buf = Buffer.allocUnsafe(DETECT_FALLBACK_BYTES);
      const read = readSync(fd, buf, 0, DETECT_FALLBACK_BYTES, 0);
      return scanJsonlSample(buf.subarray(0, read).toString('utf8'));
    } catch { // silent-read-ok: format probe fails closed so detectAdapter tries remaining adapters
      return false;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* best effort */ }
      }
    }
  },

  async *parse(
    path: string,
    opts: ParseSessionsOpts = {},
  ): AsyncGenerator<ParsedSession, FileDiagnostics> {
    const maxBytes = opts.maxBytes ?? TRANSCRIPT_JSONL_HARD_CAP;
    const file = readRegularFileBounded(path, maxBytes);
    if (!file.ok) {
      // Throw (matching grok.ts) so ingest records a file error and holds the --since last watermark.
      throw new Error(`gemini-cli session rejected: ${file.error}`);
    }

    const { text, bytesRead } = file;
    const trimmed = text.trim();
    const paired = readResumePair(path, text, maxBytes);
    // The older copy must not replace the page of the longer session; the archive takes it only for a missing day.
    if (paired && 'unreadable' in paired && !opts.stalePairCopy) throw new Error(`gemini-cli session rejected: it continues in the .jsonl beside it, which could not be read: ${paired.unreadable}`);
    const pair = paired && 'json' in paired ? paired : null;
    const partial = paired !== null && !pair;
    if (!trimmed && !pair) {
      return { bytesRead, skippedLines: 0, truncated: false, sessions: 0, expectedEmpty: true, zeroSessionsReason: 'empty file' };
    }

    const meta: GeminiMetadata = {};
    const log = new GeminiLog();
    let skippedLines = 0;
    let malformedTurns = 0;

    if (pair || path.endsWith('.json')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(pair ? pair.json : trimmed);
      } catch {
        return {
          bytesRead,
          skippedLines: 1,
          truncated: false,
          sessions: 0,
          zeroSessionsReason: 'malformed JSON in gemini-cli session file',
        };
      }
      if (!isGeminiMetadataRecord(parsed)) {
        return {
          bytesRead,
          skippedLines: 0,
          truncated: false,
          sessions: 0,
          zeroSessionsReason: 'JSON object is not a gemini-cli session record',
        };
      }
      mergeMetadata(meta, parsed);
      if (Array.isArray(parsed.messages)) log.putList(parsed.messages);
      log.resumed(meta.startTime || meta.lastUpdated || '');
    }
    if (pair || !path.endsWith('.json')) {
      let recognized = pair !== null;
      for (const rawLine of (pair ? pair.jsonl : text).split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        let rec: unknown;
        try {
          rec = JSON.parse(line);
        } catch {
          skippedLines++;
          log.next(null);
          continue;
        }
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
          skippedLines++;
          log.next(null);
          continue;
        }
        log.next(rec as Record<string, unknown>);
        if (isGeminiMetadataRecord(rec)) {
          recognized = true;
          mergeMetadata(meta, rec);
          if (Array.isArray(rec.messages)) log.putList(rec.messages);
          continue;
        }
        const obj = rec as Record<string, unknown>;
        if (obj.$set && typeof obj.$set === 'object' && !Array.isArray(obj.$set)) {
          recognized = true;
          const setObj = obj.$set as Record<string, unknown>;
          mergeMetadata(meta, setObj);
          if (Array.isArray(setObj.messages)) log.putList(setObj.messages);
          continue;
        }
        if (typeof obj.$rewindTo === 'string') {
          recognized = true;
          log.rewindTo(obj.$rewindTo);
          continue;
        }
        if (obj.$patch && typeof obj.$patch === 'object' && !Array.isArray(obj.$patch)) {
          recognized = true;
          log.patch(obj.$patch as Record<string, unknown>);
          continue;
        }
        if (isGeminiMessageRecord(obj)) {
          recognized = true;
          log.put(obj);
          continue;
        }
      }
      log.next(undefined);
      if (!recognized) {
        return {
          bytesRead,
          skippedLines,
          truncated: false,
          sessions: 0,
          zeroSessionsReason: 'no gemini-cli session records in file',
        };
      }
    }

    const toTurn = (msg: GeminiMessage): TranscriptMessage | null => {
      const turnText = msg.type === 'user' || msg.type === 'gemini' ? extractMessageText(msg) : '';
      if (!turnText) return null;
      const timestamp = utcTimestamp(msg.timestamp) || meta.startTime || meta.lastUpdated || '';
      return { role: msg.type === 'user' ? 'user' : 'assistant', timestamp, text: turnText };
    };
    const summaries = log.loneSummaries();
    const turns: TranscriptMessage[] = [];
    // From the first text out of a reference library on, the assistant's replies are left out (libraries/session-mark.ts).
    const afterLibrary = log.afterLibraryText();
    const leftOut = (id: string, turn: TranscriptMessage) => turn.role === 'assistant' && afterLibrary?.has(log.turnOf(id) ?? id) === true;
    for (const [id, msg] of log.messages) {
      const turn = toTurn(msg);
      if (turn && summaries.has(msg)) turn.role = 'assistant';
      if (turn) turns.push(leftOut(id, turn) ? withholdReply(turn) : turn);
      else if ((msg.type === 'user' || msg.type === 'gemini') && !isRecognizedNonTextTurn(msg)) malformedTurns++;
    }
    // An archived day may lose only what the log took out, and only when every line of it was read.
    const kept = new Set(turns.map(archiveMessageId));
    const removed = partial || skippedLines || malformedTurns ? [] : log.recorded.flatMap(({ id, msg }) => {
      const turn = toTurn(msg);
      if (!turn) return [];
      // A summary read before the log said what it replaces was kept as the assistant's.
      const saved = turn.text.includes('<state_snapshot>') ? [turn, { ...turn, role: 'assistant' as const }] : [turn];
      // A reply left out now may stand in full on a page saved before; the text put in its place holds nothing to lose.
      return saved.flatMap((one) => [...(leftOut(id, one) ? [] : [one]), ...(afterLibrary && one.role === 'assistant' ? [withholdReply(one)] : [])]);
    }).filter((turn) => !kept.has(archiveMessageId(turn)));

    const ancestry = resolveChatAncestry(path);
    const isSubagent = meta.kind === 'subagent' || ancestry?.isSubagentPath === true;
    const cwd = resolveGeminiProjectCwd(path) ?? meta.cwd ?? meta.directories?.[0];
    const sessionId = sanitizeSessionId(meta.sessionId, path);
    const hasUser = turns.some((t) => t.role === 'user');

    let sessions = 0;
    if (turns.length > 0) {
      sessions = 1;
      const session: ParsedSession = {
        meta: {
          harness: 'gemini-cli',
          sessionId,
          cwd,
          ...(pair ? { sourcePath: pair.source } : {}),
          startedAt: meta.startTime || turns[0]!.timestamp || undefined,
          raw: {
            session_id: sessionId,
            cwd: cwd ?? null,
            kind: meta.kind ?? null,
            source_path: pair?.source ?? path,
            ...(partial ? { partial_copy: true } : {}),
            ...(log.unclearRemovals ? { unclear_removals: log.unclearRemovals } : {}),
          },
          ...(!isSubagent && hasUser ? { ownerBasis: 'session_user' as const } : {}),
        },
        messages: turns,
        ...(removed.length ? { filteredMessageIds: [...new Set(removed.map(archiveMessageId))] } : {}),
      };
      setFilteredMessages(session, removed);
      yield session;
    }

    const expectedEmpty = sessions === 0 && skippedLines === 0 && malformedTurns === 0;
    return {
      bytesRead,
      skippedLines: skippedLines + malformedTurns,
      truncated: false,
      sessions,
      expectedEmpty: expectedEmpty || undefined,
      zeroSessionsReason:
        sessions === 0
          ? expectedEmpty
            ? 'no conversational turns in gemini-cli session file'
            : 'no importable user or assistant text turns in gemini-cli session file'
          : undefined,
      userTurnsMissing: turns.length > 0 && !hasUser && !isSubagent ? true : undefined,
    };
  },
};
