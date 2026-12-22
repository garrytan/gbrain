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
  utcTimestamp,
  type FileDiagnostics,
  type ParsedSession,
  type ParseSessionsOpts,
  type TranscriptAdapter,
  type TranscriptMessage,
} from './types.ts';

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
    'subagent subdirectories). Working directory resolves from sibling .project_root or ' +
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

/** `takenOut` collects the messages a patch or rewind replaces or removes. */
function applyPatch(messages: Map<string, GeminiMessage>, patchObj: Record<string, unknown>, takenOut: GeminiMessage[]): void {
  const applyOne = (p: Record<string, unknown>) => {
    if (typeof p.id !== 'string') return;
    const existing = messages.get(p.id);
    if (!existing) return;
    const next: GeminiMessage = { ...existing };
    if (p.content !== undefined) next.content = p.content;
    if (p.displayContent !== undefined) next.displayContent = p.displayContent;
    if (typeof p.timestamp === 'string') next.timestamp = p.timestamp;
    messages.set(p.id, next);
    takenOut.push(existing);
  };
  if (typeof patchObj.id === 'string') applyOne(patchObj);
  if (Array.isArray(patchObj.updates)) {
    for (const u of patchObj.updates) {
      if (u && typeof u === 'object') applyOne(u as Record<string, unknown>);
    }
  }
  if (Array.isArray(patchObj.removeIds)) {
    for (const id of patchObj.removeIds) {
      const existing = typeof id === 'string' ? messages.get(id) : undefined;
      if (existing) takenOut.push(existing);
      messages.delete(id as string);
    }
  }
  if (Array.isArray(patchObj.orderIds)) {
    const orderedIds = new Set<string>();
    const ordered: Array<[string, GeminiMessage]> = [];
    for (const id of patchObj.orderIds) {
      if (typeof id === 'string' && messages.has(id) && !orderedIds.has(id)) {
        orderedIds.add(id);
        ordered.push([id, messages.get(id)!]);
      }
    }
    const prefix: Array<[string, GeminiMessage]> = [];
    for (const entry of messages.entries()) {
      if (!orderedIds.has(entry[0])) prefix.push(entry);
    }
    messages.clear();
    for (const [k, v] of [...prefix, ...ordered]) messages.set(k, v);
  }
}

function applyRewind(messages: Map<string, GeminiMessage>, rewindId: string, takenOut: GeminiMessage[]): void {
  let found = false;
  const toDelete: string[] = [];
  for (const id of messages.keys()) {
    if (id === rewindId) found = true;
    if (found) toDelete.push(id);
  }
  for (const id of toDelete) {
    takenOut.push(messages.get(id)!);
    messages.delete(id);
  }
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
    const messagesMap = new Map<string, GeminiMessage>();
    // Every message version the log replaced or removed; the first `removals` of them had a rewind or patch at or after them.
    const takenOut: GeminiMessage[] = [];
    let removals = 0;
    const withoutId = new Map<string, number>();
    let resumed = !pair;
    let skippedLines = 0;
    let malformedTurns = 0;

    const putMessage = (msg: GeminiMessage) => {
      let id = msg.id;
      if (typeof id !== 'string' || !id) {
        // Told apart by what they say and how often it was said, so a copy in the resumed file is the same message.
        const key = JSON.stringify([msg.type, Date.parse(String(msg.timestamp)), msg.content, msg.displayContent]);
        const nth = withoutId.get(key) ?? 0;
        withoutId.set(key, nth + 1);
        id = `__msg_${nth}_${key}`;
      }
      const earlier = messagesMap.get(id);
      if (earlier) takenOut.push(earlier);
      messagesMap.set(id, earlier && !utcTimestamp(msg.timestamp) ? { ...msg, timestamp: earlier.timestamp } : msg);
      resumed = true;
    };

    // A list that comes before any copied message starts the copy, so it adds to the `.json`; a later one replaces what is there.
    const setMessages = (arr: unknown[]) => {
      if (resumed) {
        for (const msg of messagesMap.values()) takenOut.push(msg);
        messagesMap.clear();
      }
      withoutId.clear();
      for (const item of arr) {
        if (isGeminiMessageRecord(item)) putMessage(item);
      }
    };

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
      if (Array.isArray(parsed.messages)) setMessages(parsed.messages);
      withoutId.clear();
      resumed = false;
      // A message without a time keeps the one the `.json` gives it, not one from metadata the resume adds.
      const timestamp = meta.startTime || meta.lastUpdated || '';
      for (const [id, msg] of messagesMap) if (!utcTimestamp(msg.timestamp)) messagesMap.set(id, { ...msg, timestamp });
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
          continue;
        }
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
          skippedLines++;
          continue;
        }
        if (isGeminiMetadataRecord(rec)) {
          recognized = true;
          mergeMetadata(meta, rec);
          if (Array.isArray(rec.messages)) setMessages(rec.messages);
          continue;
        }
        const obj = rec as Record<string, unknown>;
        if (obj.$set && typeof obj.$set === 'object' && !Array.isArray(obj.$set)) {
          recognized = true;
          const setObj = obj.$set as Record<string, unknown>;
          mergeMetadata(meta, setObj);
          if (Array.isArray(setObj.messages)) setMessages(setObj.messages);
          continue;
        }
        if (typeof obj.$rewindTo === 'string') {
          recognized = true;
          applyRewind(messagesMap, obj.$rewindTo, takenOut);
          removals = takenOut.length;
          continue;
        }
        if (obj.$patch && typeof obj.$patch === 'object' && !Array.isArray(obj.$patch)) {
          recognized = true;
          applyPatch(messagesMap, obj.$patch as Record<string, unknown>, takenOut);
          removals = takenOut.length;
          continue;
        }
        if (isGeminiMessageRecord(obj)) {
          recognized = true;
          putMessage(obj);
          continue;
        }
      }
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
    const turns: TranscriptMessage[] = [];
    for (const msg of messagesMap.values()) {
      const turn = toTurn(msg);
      if (turn) turns.push(turn);
      else if ((msg.type === 'user' || msg.type === 'gemini') && !isRecognizedNonTextTurn(msg)) malformedTurns++;
    }
    // An archived day may lose only what the log took out, and only when every line of it was read. A list or a repeated
    // record is not proof by itself (a compressed history is a list too); a rewind or patch after it is.
    const kept = new Set(turns.map(archiveMessageId));
    const removed = partial || skippedLines || malformedTurns ? [] : takenOut.slice(0, removals)
      .flatMap((msg) => toTurn(msg) ?? []).map(archiveMessageId).filter((id) => !kept.has(id));

    const ancestry = resolveChatAncestry(path);
    const isSubagent = meta.kind === 'subagent' || ancestry?.isSubagentPath === true;
    const cwd = resolveGeminiProjectCwd(path) ?? meta.cwd ?? meta.directories?.[0];
    const sessionId = sanitizeSessionId(meta.sessionId, path);
    const hasUser = turns.some((t) => t.role === 'user');

    let sessions = 0;
    if (turns.length > 0) {
      sessions = 1;
      yield {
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
          },
          ...(!isSubagent && hasUser ? { ownerBasis: 'session_user' as const } : {}),
        },
        messages: turns,
        ...(removed.length ? { filteredMessageIds: [...new Set(removed)] } : {}),
      };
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
