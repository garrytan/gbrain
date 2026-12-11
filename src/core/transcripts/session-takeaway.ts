/**
 * session-takeaway.ts — deterministic zero-LLM per-day coding takeaway builder
 * for the conversation archive lane (GST-6366, harn-w3-mem: C1).
 *
 * Pure, engine-free, Node-builtins-only module:
 * - Extracts strictly allowlisted coding signals from adapter tool calls
 *   (edited relative file paths, allowlisted test/build/lint command heads with
 *   honest passed/failed/attempted outcomes, and normalized short error classes).
 *   Never emits raw shell arguments, env assignments, or file contents.
 * - Filters already-redacted signals strictly to the target local day.
 * - Neutralizes every rendered value via neutralizeOutsideText() so no marker,
 *   timeline sentinel, citation, or transcript anchor can be forged.
 * - Formats a compact 300-600 char plain "- " bullet "## Session Takeaway"
 *   header prepended to part === 1 only when coding signals exist.
 */

import { basename } from 'node:path';
import { neutralizeOutsideText } from '../outside-content.ts';
import type { CodingSignalOutcome, TranscriptCodingSignal } from './types.ts';

export const MAX_TAKEAWAY_CHARS = 600;
export const TAKEAWAY_HEADING = '## Session Takeaway';
const MAX_RAW_SIGNAL_CHARS = 4096;

const FILE_EDIT_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'write_file',
  'replace',
  'edit_file',
  'str_replace_editor',
  'create_file',
]);

const SHELL_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'shell',
  'exec_command',
  'run_shell_command',
  'shell_command',
]);

const SAFE_TARGET_RE = /^[A-Za-z0-9_./:@-]+$/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PATCH_FILE_RE = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/gm;

const ERROR_SIGNATURE_PATTERNS: readonly RegExp[] = [
  /\b(TypeError|ValueError|KeyError|AttributeError|ImportError|ModuleNotFoundError|AssertionError|RuntimeError|SyntaxError|ReferenceError|RangeError|NameError|IndexError|FileNotFoundError|PermissionError|TimeoutError|ZeroDivisionError|NotImplementedError)\b/g,
  /\b(ECONNREFUSED|ENOENT|EACCES|EPERM|ETIMEDOUT|EADDRINUSE|SQLITE_BUSY|PGLITE_BUSY|ERR_MODULE_NOT_FOUND|ERR_INVALID_ARG_TYPE)\b/g,
  /\b(TS\d{4})\b/g,
  /\bexit (?:code |status )?([1-9]\d{0,2})\b/gi,
];

function localDayOf(iso: string, fmt: Intl.DateTimeFormat): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const parts = fmt.formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const y = get('year');
  const m = get('month');
  const d = get('day');
  return y && m && d ? y + '-' + m + '-' + d : null;
}

/** Retain complete original path for redactSession(); omit inputs over ceiling instead of scanning a truncated prefix. */
function cleanRawPathValue(rawPath: string): string | null {
  const cleaned = rawPath.replace(/\\/g, '/').trim();
  if (!cleaned || /[\r\n\u0000]/.test(cleaned) || cleaned.length > MAX_RAW_SIGNAL_CHARS) return null;
  return cleaned;
}

/** Relativize and clean an already-redacted path for display inside formatSessionTakeaway(). */
function formatRedactedPathDisplay(redactedPath: string, redactedCwd?: string): string {
  let rel = redactedPath.replace(/\\/g, '/').trim();
  if (redactedCwd && !redactedCwd.includes('<REDACTED:') && !rel.startsWith('<REDACTED:')) {
    const normCwd = redactedCwd.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normCwd && rel.startsWith(normCwd + '/')) {
      rel = rel.slice(normCwd.length + 1);
    }
  }
  return rel.replace(/^\.\//, '').trim();
}

function safeTargetToken(token: string | undefined): string | null {
  if (!token) return null;
  const t = token.trim().replace(/^['"]|['"]$/g, '');
  if (!t || t.startsWith('-') || t.includes('=') || t.includes('://') || t.length > 256) return null;
  if (!SAFE_TARGET_RE.test(t)) return null;
  // Require path/package shape so arbitrary prose tokens or secrets are not emitted.
  if (!t.includes('/') && !t.includes('.') && !t.includes(':')) return null;
  return t;
}

function parseAllowlistedCommandSegment(segment: string): string | null {
  const rawTokens = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  // Skip leading env assignments and harmless wrappers without emitting their values.
  while (i < rawTokens.length) {
    const tok = rawTokens[i]!;
    if (ENV_ASSIGN_RE.test(tok)) {
      i++;
      continue;
    }
    if (tok === 'env' || tok === 'npx' || tok === 'bunx') {
      i++;
      continue;
    }
    if (tok === 'timeout' && i + 1 < rawTokens.length) {
      i += 2;
      continue;
    }
    break;
  }
  const tokens = rawTokens.slice(i);
  if (tokens.length === 0) return null;
  const cmd = basename(tokens[0]!).toLowerCase();
  const sub1 = tokens[1]?.toLowerCase();
  const sub2 = tokens[2]?.toLowerCase();

  let head: string | null = null;
  let argStart = 1;

  if (cmd === 'bun') {
    if (sub1 === 'test') {
      head = 'bun test';
      argStart = 2;
    } else if (sub1 === 'run' && sub2 && ['test', 'typecheck', 'lint', 'build', 'check'].includes(sub2)) {
      head = 'bun run ' + sub2;
      argStart = 3;
    }
  } else if (cmd === 'pytest' || cmd === 'vitest' || cmd === 'jest' || cmd === 'tsc' || cmd === 'eslint' || cmd === 'mypy') {
    head = cmd;
    argStart = 1;
  } else if ((cmd === 'python' || cmd === 'python3') && sub1 === '-m' && sub2 === 'pytest') {
    head = 'pytest';
    argStart = 3;
  } else if (cmd === 'uv' && sub1 === 'run' && sub2 === 'pytest') {
    head = 'pytest';
    argStart = 3;
  } else if (cmd === 'ruff' && sub1 === 'check') {
    head = 'ruff check';
    argStart = 2;
  } else if (cmd === 'go' && sub1 && ['test', 'build', 'vet'].includes(sub1)) {
    head = 'go ' + sub1;
    argStart = 2;
  } else if (cmd === 'cargo' && sub1 && ['test', 'check', 'clippy', 'build'].includes(sub1)) {
    head = 'cargo ' + sub1;
    argStart = 2;
  } else if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') && sub1 === 'test') {
    head = cmd + ' test';
    argStart = 2;
  } else if ((cmd === 'npm' || cmd === 'pnpm') && sub1 === 'run' && sub2 && ['test', 'build', 'lint', 'typecheck'].includes(sub2)) {
    head = cmd + ' run ' + sub2;
    argStart = 3;
  } else if (cmd === 'make' && sub1 && ['test', 'check', 'build'].includes(sub1)) {
    head = 'make ' + sub1;
    argStart = 2;
  }

  if (!head) return null;

  // Pick at most one safe relative path/package target, skipping all flags and flag values.
  let target: string | null = null;
  for (let j = argStart; j < tokens.length; j++) {
    const tok = tokens[j]!;
    if (tok.startsWith('-')) {
      // Skip value of short/long option if separated by space (e.g. -k foo, -o out).
      if (!tok.includes('=') && j + 1 < tokens.length && !tokens[j + 1]!.startsWith('-')) {
        j++;
      }
      continue;
    }
    const safe = safeTargetToken(tok);
    if (safe) {
      target = safe;
      break;
    }
  }

  return target ? head + ' ' + target : head;
}

interface ShellSplit {
  segments: string[];
  operators: string[];
}

function splitShellCommand(command: string): ShellSplit {
  const segments: string[] = [];
  const operators: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      segments.push(cur);
      operators.push(two);
      cur = '';
      i++;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r') {
      segments.push(cur);
      operators.push(ch);
      cur = '';
      if (ch === '\r' && command[i + 1] === '\n') i++;
      continue;
    }
    cur += ch;
  }
  segments.push(cur);
  return {
    segments: segments.map((s) => s.trim()).filter((s) => s.length > 0),
    operators,
  };
}

function extractAllowlistedTestCommands(
  command: string,
  observedOutcome: CodingSignalOutcome,
): Array<{ command: string; outcome: CodingSignalOutcome }> {
  if (command.length > MAX_RAW_SIGNAL_CHARS) return [];
  const { segments, operators } = splitShellCommand(command);
  if (segments.length === 0) return [];
  const isCompound = segments.length > 1 || operators.length > 0;
  if (!isCompound) {
    const parsed = parseAllowlistedCommandSegment(segments[0]!);
    return parsed ? [{ command: parsed, outcome: observedOutcome }] : [];
  }
  // Safe common case: `cd <dir> && <single test cmd>` with exit 0 guarantees both ran and passed.
  if (
    segments.length === 2 &&
    operators.length === 1 &&
    operators[0] === '&&' &&
    /^cd\s+\S+/.test(segments[0]!)
  ) {
    const parsed = parseAllowlistedCommandSegment(segments[1]!);
    if (!parsed) return [];
    return observedOutcome === 'passed' ? [{ command: parsed, outcome: 'passed' }] : [];
  }
  // For any other compound invocation (&&, ||, ;, |, newlines), only segment 0 unconditionally
  // started and its individual exit status cannot be attributed reliably -> record attempted only.
  const firstParsed = parseAllowlistedCommandSegment(segments[0]!);
  return firstParsed ? [{ command: firstParsed, outcome: 'attempted' }] : [];
}

/** Extract allowlisted file_edit / test_cmd signals from one structured tool call. */
export function extractToolCallSignals(
  toolName: string,
  input: unknown,
  timestamp: string,
  outcome: CodingSignalOutcome,
  cwd?: string,
): TranscriptCodingSignal[] {
  const name = toolName.trim().toLowerCase();
  if (!name) return [];
  const out: TranscriptCodingSignal[] = [];

  void cwd;
  if (FILE_EDIT_TOOLS.has(name)) {
    if (outcome === 'failed') return out;
    if (typeof input === 'string') {
      PATCH_FILE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = PATCH_FILE_RE.exec(input)) !== null) {
        const raw = cleanRawPathValue(m[1]!);
        if (raw) out.push({ kind: 'file_edit', timestamp, value: raw });
      }
    } else if (input && typeof input === 'object' && !Array.isArray(input)) {
      const obj = input as Record<string, unknown>;
      for (const key of ['file_path', 'path', 'notebook_path', 'target_file']) {
        const val = obj[key];
        if (typeof val === 'string') {
          const raw = cleanRawPathValue(val);
          if (raw) out.push({ kind: 'file_edit', timestamp, value: raw });
        }
      }
      if (typeof obj.patch === 'string' || typeof obj.input === 'string') {
        const patchStr = (typeof obj.patch === 'string' ? obj.patch : obj.input) as string;
        PATCH_FILE_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = PATCH_FILE_RE.exec(patchStr)) !== null) {
          const raw = cleanRawPathValue(m[1]!);
          if (raw) out.push({ kind: 'file_edit', timestamp, value: raw });
        }
      }
    }
    return out;
  }

  if (SHELL_TOOLS.has(name)) {
    let cmdStr = '';
    let shellOutcome: CodingSignalOutcome = outcome;
    if (typeof input === 'string') cmdStr = input;
    else if (input && typeof input === 'object' && !Array.isArray(input)) {
      const obj = input as Record<string, unknown>;
      if (typeof obj.command === 'string') cmdStr = obj.command;
      else if (typeof obj.cmd === 'string') cmdStr = obj.cmd;
      if (obj.run_in_background === true) shellOutcome = 'attempted';
    }
    if (!cmdStr) return out;
    for (const entry of extractAllowlistedTestCommands(cmdStr, shellOutcome)) {
      out.push({ kind: 'test_cmd', timestamp, value: entry.command, outcome: entry.outcome });
    }
  }

  return out;
}

/** Extract allowlisted normalized short error classes/codes from a failed tool result. */
export function extractErrorSignatures(text: string, timestamp: string): TranscriptCodingSignal[] {
  if (!text) return [];
  const head = text.slice(0, 8_192);
  const seen = new Set<string>();
  const out: TranscriptCodingSignal[] = [];
  for (const rx of ERROR_SIGNATURE_PATTERNS) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(head)) !== null) {
      const raw = m[0]!;
      const normalized = /^exit\b/i.test(raw) ? 'exit ' + m[1]! : m[1]!;
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        out.push({ kind: 'error_sig', timestamp, value: normalized });
        if (out.length >= 4) return out;
      }
    }
  }
  return out;
}

/** Strictly isolate redacted coding signals to the target local day in timeZone. */
export function filterSignalsForDay(
  signals: readonly TranscriptCodingSignal[] | undefined,
  day: string,
  timeZone: string,
): TranscriptCodingSignal[] {
  if (!signals || signals.length === 0) return [];
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return signals.filter((s) => localDayOf(s.timestamp, fmt) === day);
}

function sanitizeBulletValue(raw: string, maxLen = 80): string {
  const singleLine = neutralizeOutsideText(raw)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/`/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (singleLine.length <= maxLen) return singleLine;
  // Never slice through a <REDACTED:...> token.
  const cut = singleLine.slice(0, maxLen - 1);
  const openRed = cut.lastIndexOf('<REDACTED:');
  if (openRed >= 0 && !cut.slice(openRed).includes('>')) {
    return cut.slice(0, openRed).trimEnd() + '…';
  }
  return cut.trimEnd() + '…';
}

function formatRepoLabel(cwd: string | undefined): string | null {
  if (!cwd) return null;
  const cleaned = cwd.replace(/\\/g, '/').replace(/\/+$/, '').trim();
  if (!cleaned) return null;
  const seg = cleaned.includes('<REDACTED:') ? cleaned : basename(cleaned);
  const safe = sanitizeBulletValue(seg, 64);
  return safe || null;
}

function formatBulletList(label: string, items: readonly string[], budgetChars: number): string | null {
  if (items.length === 0) return null;
  const prefix = '- ' + label + ': ';
  const chosen: string[] = [];
  let used = prefix.length;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const remaining = items.length - (i + 1);
    const suffixReserve = remaining > 0 ? (' (+' + remaining + ' more)').length : 0;
    const sep = chosen.length > 0 ? 2 : 0;
    if (chosen.length > 0 && used + sep + item.length + suffixReserve > budgetChars) {
      const more = items.length - chosen.length;
      return prefix + chosen.join(', ') + ' (+' + more + ' more)';
    }
    chosen.push(item);
    used += sep + item.length;
  }
  return prefix + chosen.join(', ');
}

/**
 * Format a compact <=600 char "## Session Takeaway" header from redacted per-day
 * coding signals. Returns null when no coding signals exist for the day so plain
 * personal chats stay byte-identical.
 */
export function formatSessionTakeaway(opts: {
  signals: readonly TranscriptCodingSignal[];
  cwd?: string;
  maxChars?: number;
}): string | null {
  const { signals, cwd, maxChars = MAX_TAKEAWAY_CHARS } = opts;
  if (!signals || signals.length === 0) return null;

  const files: string[] = [];
  const seenFiles = new Set<string>();
  const tests: string[] = [];
  const seenTests = new Set<string>();
  const errors: string[] = [];
  const seenErrors = new Set<string>();

  for (const s of signals) {
    const rawVal = s.kind === 'file_edit' ? formatRedactedPathDisplay(s.value, cwd) : s.value;
    const val = sanitizeBulletValue(rawVal, 72);
    if (!val) continue;
    if (s.kind === 'file_edit') {
      if (!seenFiles.has(val)) {
        seenFiles.add(val);
        files.push(val);
      }
    } else if (s.kind === 'test_cmd') {
      const status = s.outcome ?? 'attempted';
      const entry = val + ' (' + status + ')';
      if (!seenTests.has(entry)) {
        seenTests.add(entry);
        tests.push(entry);
      }
    } else if (s.kind === 'error_sig') {
      if (!seenErrors.has(val)) {
        seenErrors.add(val);
        errors.push(val);
      }
    }
  }

  if (files.length === 0 && tests.length === 0 && errors.length === 0) return null;

  const lines: string[] = [TAKEAWAY_HEADING];
  const repo = formatRepoLabel(cwd);
  if (repo) lines.push('- Repo: ' + repo);

  const usedSoFar = () => lines.join('\n').length;
  const categories: Array<{ label: string; items: string[] }> = [];
  if (files.length > 0) categories.push({ label: 'Files', items: files });
  if (tests.length > 0) categories.push({ label: 'Tests', items: tests });
  if (errors.length > 0) categories.push({ label: 'Errors', items: errors });

  for (let idx = 0; idx < categories.length; idx++) {
    const cat = categories[idx]!;
    const remainingCats = categories.length - idx;
    const remainingBudget = maxChars - usedSoFar() - 1;
    if (remainingBudget < 20) break;
    const perCatBudget = Math.max(48, Math.floor(remainingBudget / remainingCats));
    const line = formatBulletList(cat.label, cat.items, perCatBudget);
    if (line && usedSoFar() + 1 + line.length <= maxChars) {
      lines.push(line);
    }
  }

  if (lines.length <= 1) return null;
  return lines.join('\n');
}
