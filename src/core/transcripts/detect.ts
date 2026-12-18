/**
 * detect.ts — format detection + harness discovery roots for the transcripts
 * import lane (cathedral-4).
 *
 * The ADAPTERS registry is the one place import formats are enumerated;
 * detection order matters (cheap magic bytes first, then first-line JSON
 * shapes, then monolithic-JSON key sniffs). An explicit format flag from the
 * CLI always wins over detection.
 *
 * Trust split: EXPLICIT paths are trusted local-CLI input (extension +
 * byte-cap + lstat checks only). DISCOVERY mode is confined to the static
 * harness roots below — consumer exports have no canonical root and are
 * explicit-path only. `roots` is an injectable parameter so tests never
 * touch the real home directory.
 */

import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { TranscriptAdapter, TranscriptFormat } from './types.ts';
import { claudeProjectsDir, codexSessionsDir } from '../bootstrap/host-specs.ts';
import { claudeCodeAdapter } from './claude-code.ts';
import { codexAdapter } from './codex.ts';
import { openclawAdapter } from './openclaw.ts';
import { hermesAdapter } from './hermes.ts';
import { grokAdapter } from './grok.ts';
import { geminiCliAdapter, geminiTmpRoot } from './gemini-cli.ts';
import { chatgptExportAdapter } from './chatgpt-export.ts';
import { claudeExportAdapter } from './claude-export.ts';

// ── Harness discovery roots (discovery mode only) ───────────────────────────

export interface HarnessRoot {
  format: TranscriptFormat;
  /** Directory scanned recursively for session files (or the single store file). */
  root: string;
  /** Glob-ish suffix filter applied during discovery. */
  extension: '.jsonl' | '.db';
  /** Optional multi-extension filter (overrides `extension` when present, e.g. Gemini CLI `.jsonl` + `.json`). */
  extensions?: readonly string[];
}

/** The static discovery surface. Injectable (`overrides`) for tests. */
export function harnessRoots(overrides?: HarnessRoot[]): HarnessRoot[] {
  if (overrides) return overrides;
  const home = homedir();
  const env = process.env;
  return [
    // Claude Code and Codex move their whole store with CLAUDE_CONFIG_DIR and CODEX_HOME: the same resolvers that
    // confine the hook lanes' transcript paths (<config dir>/projects, <codex home>/sessions).
    { format: 'claude-code', root: claudeProjectsDir(), extension: '.jsonl' },
    { format: 'codex', root: codexSessionsDir(), extension: '.jsonl' },
    { format: 'openclaw', root: join(home, '.openclaw', 'agents'), extension: '.jsonl' },
    // Hermes keeps every session in one SQLite store (hermes-agent
    // DEFAULT_DB_PATH = <hermes home>/state.db; HERMES_HOME honored).
    {
      format: 'hermes',
      root: env.HERMES_HOME ?? join(home, '.hermes'),
      extension: '.db',
    },
    // Grok Build keeps one chat_history.jsonl per session under
    // <grok home>/sessions/<url-encoded-cwd>/<uuid>/ (GROK_HOME honored).
    {
      format: 'grok',
      root: join(env.GROK_HOME ?? join(home, '.grok'), 'sessions'),
      extension: '.jsonl',
    },
    // Gemini CLI keeps streaming JSONL and legacy JSON sessions under
    // (GEMINI_CONFIG_DIR || (GEMINI_CLI_HOME || HOME)/.gemini)/tmp/<project>/chats/.
    {
      format: 'gemini-cli',
      root: geminiTmpRoot(env),
      extension: '.jsonl',
      extensions: ['.jsonl', '.json'],
    },
  ];
}

// ── Registry ────────────────────────────────────────────────────────────────

/**
 * Detection order: SQLite magic is unambiguous; JSONL first-line shapes are
 * mutually exclusive (session_meta / session-header / claude keys / grok
 * system-head); the two monolithic-JSON exports are sniffed by their
 * distinguishing keys. claude-code detects BEFORE grok: a claude session can
 * lead with a `type:'system'` row (string content), which is grok's head
 * shape — grok's sniff also rejects claude-family keys, so the ordering is
 * belt-and-braces, not the only defence. Every adapter registers here
 * unconditionally; any format-level scoping belongs to callers.
 */
export function transcriptAdapters(): TranscriptAdapter[] {
  return [
    hermesAdapter,
    openclawAdapter,
    codexAdapter,
    claudeCodeAdapter,
    grokAdapter,
    geminiCliAdapter,
    claudeExportAdapter,
    chatgptExportAdapter,
  ];
}

const SAMPLE_BYTES = 64 * 1024;

/** Read the file head for detection without loading the whole file. */
export function readSample(path: string, bytes = SAMPLE_BYTES): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

export type DetectResult =
  | { ok: true; adapter: TranscriptAdapter }
  | { ok: false; reason: 'unreadable' | 'symlink' | 'unknown_format'; tried: TranscriptFormat[]; errno?: string };

function unreadable(e: unknown): DetectResult {
  const errno = (e as NodeJS.ErrnoException | null)?.code;
  return { ok: false, reason: 'unreadable', tried: [], ...(typeof errno === 'string' ? { errno } : {}) };
}

/**
 * Detect the adapter for a path. Filesystem admission comes first for every
 * path: a symlink is refused (never followed) and an unreadable path reports
 * its errno. `explicitFormat` (from the CLI flag) then wins without
 * sniffing; unknown formats report every detector tried so the error is
 * actionable.
 */
export function detectAdapter(
  path: string,
  opts: { explicitFormat?: TranscriptFormat; adapters?: TranscriptAdapter[] } = {},
): DetectResult {
  const adapters = opts.adapters ?? transcriptAdapters();
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return { ok: false, reason: 'symlink', tried: [] };
  } catch (e) {
    return unreadable(e);
  }
  if (opts.explicitFormat) {
    const adapter = adapters.find((a) => a.format === opts.explicitFormat);
    if (adapter) return { ok: true, adapter };
    return { ok: false, reason: 'unknown_format', tried: adapters.map((a) => a.format) };
  }
  let sample: Buffer;
  try {
    sample = readSample(path);
  } catch (e) {
    return unreadable(e);
  }
  for (const adapter of adapters) {
    if (adapter.detect(path, sample)) return { ok: true, adapter };
  }
  return { ok: false, reason: 'unknown_format', tried: adapters.map((a) => a.format) };
}
