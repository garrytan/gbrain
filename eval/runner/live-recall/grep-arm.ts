/**
 * Confined read-only grep+read baseline arm for live-recall phase 2.
 *
 * Exposes three fair, read-only tools (`grep`, `read_file`, `list_files`) over
 * an exported Markdown directory using ripgrep (`/usr/bin/rg` with PATH fallback)
 * strictly without `-L` / `--follow`, argv arrays only (zero shell), and
 * canonical realpath + lstat symlink containment checks on every path.
 */
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Arm, ToolSpec } from '../cat40/loop.ts';
import { uniqueInOrder } from '../metrics.ts';
import { LiveRecallAbort } from './brain.ts';
import { slugToRelativeMdPath } from './grep-export.ts';

export const GREP_TOOL_NAMES = ['grep', 'read_file', 'list_files'] as const;
export const PREFERRED_RG_BIN = '/usr/bin/rg';
export const DEFAULT_GREP_MAX_MATCHES = 50;
export const MAX_GREP_MAX_MATCHES = 200;
export const DEFAULT_GREP_TIMEOUT_MS = 30_000;
export const DEFAULT_GREP_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_GREP_MAX_RESULT_CHARS = 16_000;
export const MAX_GREP_LINE_CHARS = 500;
export const DEFAULT_READ_LIMIT = 250;
export const MAX_READ_LIMIT = 1000;
export const MAX_READ_FILE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 500;

export const GREP_PROMPT =
  'You are answering a question for Garry Tan. His remote-accessible notes have been exported as Markdown files, where each file `<slug>.md` corresponds to page slug `<slug>` (for example, `people/jane-doe.md` has slug `people/jane-doe`). ' +
  'You can search and read these files with the tools listed (grep, read_file and list_files). Look up what you need before you answer, and cite only pages you have read. ' +
  'Finish by calling submit_answer exactly once. Write the answer as a short paragraph. After each claim that comes from one of Garry\'s pages, put that page\'s slug in square brackets without `.md`, for example [people/jane-doe]. List every slug you cite in sources. If you cannot find the answer, say so plainly instead of guessing.';

export const GREP_TOOLS: ToolSpec[] = [
  {
    name: 'grep',
    description: 'Search the exported Markdown notes with ripgrep (rg). Returns matching lines as path:line:text (or matching file paths when files_only is true). Symlinks are never followed.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regular expression (or literal string when fixed_strings is true) to search for.' },
        path: { type: 'string', description: 'Optional relative file or subdirectory path inside the notes root (default ".").' },
        glob: { type: 'string', description: 'Optional filename glob filter, for example "meetings/*.md" or "*.md".' },
        ignore_case: { type: 'boolean', description: 'Case-insensitive search (default true).' },
        fixed_strings: { type: 'boolean', description: 'Treat pattern as a literal string instead of a regular expression (default false).' },
        files_only: { type: 'boolean', description: 'Return only matching file paths without line text (default false).' },
        max_matches: { type: 'number', description: 'Maximum matching lines (or files when files_only is true) to return (default 50, max 200).' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'read_file',
    description: 'Read lines from a Markdown note inside the notes root. Pass the relative path (for example "meetings/2026-03-02-pricing-review.md" or its slug without ".md").',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the note file inside the notes root.' },
        offset: { type: 'number', description: '1-based starting line number (default 1).' },
        limit: { type: 'number', description: 'Maximum number of lines to return (default 250, max 1000).' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_files',
    description: 'List Markdown files and subdirectories inside the notes root.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional relative subdirectory inside the notes root (default ".").' },
        glob: { type: 'string', description: 'Optional glob filter matched against relative paths, for example "meetings/*" or "*pricing*".' },
        offset: { type: 'number', description: '0-based entry offset for pagination (default 0).' },
        limit: { type: 'number', description: 'Maximum entries to return (default 100, max 500).' },
      },
    },
  },
];

// ─── Ripgrep resolution ───────────────────────────────────────────────────────────────────────────────────────────

export interface RipgrepInfo {
  bin: string;
  version: string;
}

export function resolveRipgrepBin(preferred?: string): RipgrepInfo {
  const candidates: string[] = [];
  if (preferred) {
    candidates.push(preferred);
  } else {
    try {
      accessSync(PREFERRED_RG_BIN, constants.X_OK);
      candidates.push(PREFERRED_RG_BIN);
    } catch {
      // Fall back to rg on PATH.
    }
    candidates.push('rg');
  }

  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] });
      const m = /^ripgrep\s+(\d+\.\d+\.\d+(?:\.\d+)?)/m.exec(out);
      if (m) return { bin, version: m[1]! };
    } catch {
      // Try next candidate.
    }
  }
  throw new LiveRecallAbort('LR_RIPGREP_MISSING', 'could not execute /usr/bin/rg or rg on PATH');
}

// ─── Path confinement ─────────────────────────────────────────────────────────────────────────────────────────────

export class ConfinedPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfinedPathError';
  }
}

export function assertExportRoot(exportDir: string): string {
  if (!exportDir || /[\0\x00-\x1f\x7f]/.test(exportDir)) {
    throw new ConfinedPathError('invalid export root');
  }
  let st;
  try {
    st = lstatSync(exportDir);
  } catch {
    throw new ConfinedPathError('export root does not exist');
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ConfinedPathError('export root must be a real directory, not a symlink');
  }
  return realpathSync(exportDir);
}

function normalizeRelativeInput(raw: unknown, allowRoot: boolean): string {
  if (raw === undefined || raw === null || raw === '') {
    if (allowRoot) return '.';
    throw new ConfinedPathError('path is required');
  }
  if (typeof raw !== 'string') throw new ConfinedPathError('path must be a string');
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '.') {
    if (allowRoot) return '.';
    throw new ConfinedPathError('path must name a file inside the notes root');
  }
  if (/[\0\x00-\x1f\x7f]/.test(trimmed)) throw new ConfinedPathError('path contains illegal control characters');
  if (trimmed.includes('\\')) throw new ConfinedPathError('backslashes are not allowed in paths');
  if (trimmed.startsWith('/') || isAbsolute(trimmed)) {
    throw new ConfinedPathError('absolute paths outside the notes root are not allowed');
  }
  const clean = trimmed.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (clean === '' || clean === '.') {
    if (allowRoot) return '.';
    throw new ConfinedPathError('path must name a file inside the notes root');
  }
  const parts = clean.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new ConfinedPathError('path traversal ("..") and empty segments are not allowed');
    }
  }
  return parts.join('/');
}

function walkAndCheckNoSymlink(rootReal: string, rel: string): { abs: string; rel: string } | null {
  const candidate = resolve(rootReal, rel);
  if (candidate !== rootReal && !candidate.startsWith(rootReal + sep)) {
    throw new ConfinedPathError('path escapes the notes root');
  }
  let cur = rootReal;
  for (const seg of rel.split('/')) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw new ConfinedPathError('cannot inspect path inside the notes root');
    }
    if (st.isSymbolicLink()) {
      throw new ConfinedPathError('symlinks are not allowed inside the notes root');
    }
  }
  const real = realpathSync(candidate);
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    throw new ConfinedPathError('canonical path escapes the notes root');
  }
  return { abs: real, rel: relative(rootReal, real).split(sep).join('/') || '.' };
}

/**
 * Strictly confine any user/model-supplied path inside rootReal.
 * Rejects absolute paths, "..", backslashes, NUL/control characters,
 * any symlink along the path, and any canonical realpath outside rootReal.
 */
export function resolveConfinedPath(
  rootReal: string,
  rawPath: unknown,
  opts: { allowRoot?: boolean; allowMdFallback?: boolean; preferFile?: boolean } = {},
): { abs: string; rel: string } {
  const rel = normalizeRelativeInput(rawPath, opts.allowRoot === true);
  if (rel === '.') return { abs: rootReal, rel: '.' };
  const exact = walkAndCheckNoSymlink(rootReal, rel);
  if (exact) {
    if (opts.allowMdFallback && opts.preferFile) {
      const st = lstatSync(exact.abs);
      if (st.isDirectory()) {
        const withMd = walkAndCheckNoSymlink(rootReal, rel + '.md');
        if (withMd && lstatSync(withMd.abs).isFile()) return withMd;
      }
    }
    return exact;
  }
  if (opts.allowMdFallback && !rel.endsWith('.md')) {
    const withMd = walkAndCheckNoSymlink(rootReal, rel + '.md');
    if (withMd) return withMd;
  }
  throw new ConfinedPathError('path not found: ' + rel);
}

export function validateGlob(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new ConfinedPathError('glob must be a string');
  const g = raw.trim();
  if (!g) return null;
  if (g.length > 256 || /[\0\x00-\x1f\x7f\\]/.test(g)) {
    throw new ConfinedPathError('glob contains illegal characters');
  }
  if (g.startsWith('/') || g.includes('..')) {
    throw new ConfinedPathError('glob cannot be absolute or contain ".."');
  }
  return g;
}

export function pathToSlug(relPath: string): string | null {
  const clean = relPath.replace(/^\.\//, '').replace(/\\/g, '/');
  if (!clean || clean === '.') return null;
  return clean.endsWith('.md') ? clean.slice(0, -3) : clean;
}

type GlobToken =
  | { kind: 'lit'; ch: string }
  | { kind: 'qmark' }
  | { kind: 'star' }
  | { kind: 'globstar' }
  | { kind: 'globstar_dir' };

/**
 * Non-backtracking O(M * N) case-insensitive glob matcher for list_files so
 * overlapping wildcards can never stall the JS event loop.
 */
export function compileGlobMatcher(glob: string): (input: string) => boolean {
  const lower = glob.toLowerCase();
  const tokens: GlobToken[] = [];
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i]!;
    if (ch === '*') {
      if (lower[i + 1] === '*') {
        while (lower[i + 1] === '*') i++;
        if (lower[i + 1] === '/') {
          i++;
          if (tokens[tokens.length - 1]?.kind !== 'globstar_dir' && tokens[tokens.length - 1]?.kind !== 'globstar') {
            tokens.push({ kind: 'globstar_dir' });
          }
        } else if (tokens[tokens.length - 1]?.kind !== 'globstar') {
          tokens.push({ kind: 'globstar' });
        }
      } else if (tokens[tokens.length - 1]?.kind !== 'star' && tokens[tokens.length - 1]?.kind !== 'globstar') {
        tokens.push({ kind: 'star' });
      }
    } else if (ch === '?') {
      tokens.push({ kind: 'qmark' });
    } else {
      tokens.push({ kind: 'lit', ch });
    }
  }
  return (input: string): boolean => {
    const s = input.toLowerCase();
    const n = s.length;
    let dp = new Uint8Array(n + 1);
    let next = new Uint8Array(n + 1);
    dp[0] = 1;
    for (const tok of tokens) {
      next.fill(0);
      if (tok.kind === 'lit') {
        for (let j = 0; j < n; j++) {
          if (dp[j] && s[j] === tok.ch) next[j + 1] = 1;
        }
      } else if (tok.kind === 'qmark') {
        for (let j = 0; j < n; j++) {
          if (dp[j] && s[j] !== '/') next[j + 1] = 1;
        }
      } else if (tok.kind === 'star') {
        let active = false;
        for (let j = 0; j <= n; j++) {
          if (dp[j]) active = true;
          if (active) next[j] = 1;
          if (j < n && s[j] === '/') active = false;
        }
      } else if (tok.kind === 'globstar') {
        let active = false;
        for (let j = 0; j <= n; j++) {
          if (dp[j]) active = true;
          if (active) next[j] = 1;
        }
      } else {
        let active = false;
        for (let j = 0; j <= n; j++) {
          if (dp[j]) {
            next[j] = 1;
            active = true;
          }
          if (active && j < n && s[j] === '/') next[j + 1] = 1;
        }
      }
      const tmp = dp;
      dp = next;
      next = tmp;
    }
    return dp[n] === 1;
  };
}

// ─── Tool implementations ─────────────────────────────────────────────────────────────────────────────────────────

export interface GrepCallResult {
  text: string;
  slugs: string[];
  isError: boolean;
}

export async function runConfinedRipgrep(
  rootReal: string,
  rgBin: string,
  args: {
    pattern: unknown;
    path?: unknown;
    glob?: unknown;
    ignore_case?: unknown;
    fixed_strings?: unknown;
    files_only?: unknown;
    max_matches?: unknown;
  },
  opts: { timeoutMs?: number; maxOutputBytes?: number; maxResultChars?: number } = {},
): Promise<GrepCallResult> {
  if (typeof args.pattern !== 'string' || args.pattern.length === 0) {
    return { text: 'Error: pattern must be a non-empty string.', slugs: [], isError: true };
  }
  if (args.pattern.length > 2000 || /[\0]/.test(args.pattern)) {
    return { text: 'Error: pattern is invalid or too long.', slugs: [], isError: true };
  }
  let target: { abs: string; rel: string };
  let glob: string | null;
  try {
    target = resolveConfinedPath(rootReal, args.path ?? '.', { allowRoot: true, allowMdFallback: true });
    glob = validateGlob(args.glob);
  } catch (e) {
    return { text: 'Error: ' + (e as Error).message, slugs: [], isError: true };
  }

  const rawMax = args.max_matches === undefined || args.max_matches === null ? DEFAULT_GREP_MAX_MATCHES : Math.floor(Number(args.max_matches));
  if (!Number.isFinite(rawMax) || rawMax < 1) {
    return { text: 'Error: max_matches must be a positive integer.', slugs: [], isError: true };
  }
  const maxMatches = Math.min(rawMax, MAX_GREP_MAX_MATCHES);
  const filesOnly = args.files_only === true;
  const ignoreCase = args.ignore_case !== false;
  const fixedStrings = args.fixed_strings === true;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GREP_TIMEOUT_MS;
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_GREP_MAX_OUTPUT_BYTES;
  const maxResultChars = Math.max(256, Math.floor(opts.maxResultChars ?? DEFAULT_GREP_MAX_RESULT_CHARS));

  // Strictly no -L / --follow, --threads 1 for shared-host safety, argv array only.
  // Use --null in line-match mode so filenames containing ':<digits>:' parse unambiguously.
  const argv: string[] = [
    '--no-config',
    '--no-ignore',
    '--no-follow',
    '--threads', '1',
    '--color', 'never',
    '--sort', 'path',
    '--no-heading',
    '--with-filename',
    ignoreCase ? '--ignore-case' : '--case-sensitive',
    ...(fixedStrings ? ['--fixed-strings'] : []),
    ...(filesOnly ? ['--files-with-matches'] : ['--null', '--line-number']),
    ...(glob ? ['--glob=' + glob] : []),
    '--regexp=' + args.pattern,
    '--',
    target.rel,
  ];

  return new Promise<GrepCallResult>(resolvePromise => {
    const child = spawn(rgBin, argv, { cwd: rootReal, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let lineCount = 0;
    let stopReason: 'timeout' | 'memory' | 'capped' | null = null;
    let stderr = '';

    const killChild = (reason: 'timeout' | 'memory' | 'capped') => {
      if (stopReason) return;
      stopReason = reason;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };
    const timer = setTimeout(() => killChild('timeout'), timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stopReason) return;
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > maxOutputBytes) {
        killChild('memory');
        return;
      }
      for (const b of chunk) if (b === 10) lineCount++;
      if (lineCount > maxMatches) killChild('capped');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8');
    });
    child.on('error', e => {
      clearTimeout(timer);
      resolvePromise({ text: 'Error: ripgrep failed to start (' + ((e as NodeJS.ErrnoException).code ?? e.message) + ').', slugs: [], isError: true });
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (stopReason === 'timeout') {
        return resolvePromise({ text: 'Error: grep timed out after ' + Math.round(timeoutMs / 1000) + ' s; narrow the pattern or path.', slugs: [], isError: true });
      }
      if (stopReason === 'memory') {
        return resolvePromise({ text: 'Error: grep output exceeded memory cap; narrow the pattern or path, or use files_only: true.', slugs: [], isError: true });
      }
      const rawLines = Buffer.concat(chunks).toString('utf8').split('\n').filter(l => l.length > 0);
      if (rawLines.length === 0) {
        if (code === 1 || stopReason === 'capped') return resolvePromise({ text: 'No matches.', slugs: [], isError: false });
        return resolvePromise({ text: 'Error: ' + (stderr.trim().replace(/^rg:\s*/, '') || 'ripgrep exited with status ' + code), slugs: [], isError: true });
      }

      const truncatedByCount = rawLines.length > maxMatches;
      const kept = rawLines.slice(0, maxMatches);
      const safeLines: string[] = [];
      const slugs: string[] = [];
      const footerReserve = 100;
      let usedChars = 0;
      let clippedByChars = false;

      for (const line of kept) {
        let matchPath: string;
        let rendered: string;
        if (filesOnly) {
          matchPath = line.replace(/^\.\//, '');
          rendered = matchPath;
        } else {
          const nul = line.indexOf('\0');
          if (nul <= 0) continue;
          matchPath = line.slice(0, nul).replace(/^\.\//, '');
          rendered = matchPath + ':' + line.slice(nul + 1);
        }
        // Defense-in-depth containment check on every matched file path.
        try {
          resolveConfinedPath(rootReal, matchPath, { allowRoot: false });
        } catch {
          continue;
        }
        const clippedLine = rendered.length > MAX_GREP_LINE_CHARS ? rendered.slice(0, MAX_GREP_LINE_CHARS) + '…' : rendered;
        const sepChars = safeLines.length > 0 ? 1 : 0;
        if (safeLines.length > 0 && usedChars + sepChars + clippedLine.length + footerReserve > maxResultChars) {
          clippedByChars = true;
          break;
        }
        const delivered = safeLines.length === 0 && clippedLine.length + footerReserve > maxResultChars
          ? clippedLine.slice(0, Math.max(1, maxResultChars - footerReserve)) + '…'
          : clippedLine;
        safeLines.push(delivered);
        usedChars += sepChars + delivered.length;
        const slug = pathToSlug(matchPath);
        if (slug) slugs.push(slug);
        if (delivered !== clippedLine) {
          clippedByChars = true;
          break;
        }
      }

      if (safeLines.length === 0) return resolvePromise({ text: 'No matches.', slugs: [], isError: false });
      const footer = clippedByChars
        ? '\n... (output clipped at ' + maxResultChars + ' chars; narrow pattern or path)'
        : (truncatedByCount ? '\n... (truncated at ' + maxMatches + ' matches; narrow pattern/path or raise max_matches)' : '');
      const joined = safeLines.join('\n');
      const body = joined.length + footer.length <= maxResultChars ? joined + footer : joined.slice(0, maxResultChars);
      resolvePromise({ text: body, slugs: uniqueInOrder(slugs), isError: false });
    });
  });
}

export function readConfinedFile(
  rootReal: string,
  args: { path: unknown; offset?: unknown; limit?: unknown },
): { text: string; slug: string | null; isError: boolean } {
  let target: { abs: string; rel: string };
  try {
    target = resolveConfinedPath(rootReal, args.path, { allowRoot: false, allowMdFallback: true, preferFile: true });
  } catch (e) {
    return { text: 'Error: ' + (e as Error).message, slug: null, isError: true };
  }
  const st = lstatSync(target.abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    return { text: 'Error: path is not a regular file: ' + target.rel, slug: null, isError: true };
  }
  if (st.size > MAX_READ_FILE_BYTES) {
    return { text: 'Error: file exceeds read size limit (' + st.size + ' bytes): ' + target.rel, slug: null, isError: true };
  }
  const rawOffset = args.offset === undefined || args.offset === null ? 1 : Math.floor(Number(args.offset));
  const rawLimit = args.limit === undefined || args.limit === null ? DEFAULT_READ_LIMIT : Math.floor(Number(args.limit));
  if (!Number.isFinite(rawOffset) || rawOffset < 1) {
    return { text: 'Error: offset must be a positive 1-based line number.', slug: null, isError: true };
  }
  if (!Number.isFinite(rawLimit) || rawLimit < 1) {
    return { text: 'Error: limit must be a positive integer.', slug: null, isError: true };
  }
  const limit = Math.min(rawLimit, MAX_READ_LIMIT);
  const content = readFileSync(target.abs, 'utf8');
  const lines = content.split('\n');
  const total = lines.length;
  const startIdx = Math.min(rawOffset - 1, total);
  const endIdx = Math.min(startIdx + limit, total);
  const slice = lines.slice(startIdx, endIdx);
  const slug = pathToSlug(target.rel);
  const header = 'File: ' + target.rel + ' (slug: ' + (slug ?? target.rel) + ', lines ' + (startIdx + 1) + '-' + endIdx + ' of ' + total + ')';
  const numbered = slice.map((l, i) => (startIdx + i + 1) + ': ' + l).join('\n');
  const footer = endIdx < total ? '\n... (' + (total - endIdx) + ' more lines; call read_file with offset ' + (endIdx + 1) + ')' : '';
  return { text: header + '\n' + numbered + footer, slug, isError: false };
}

export function indexConfinedFiles(rootReal: string): string[] {
  const files: string[] = [];
  const walk = (absDir: string, relPrefix: string) => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const nextRel = relPrefix ? relPrefix + '/' + entry.name : entry.name;
      const nextAbs = join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(nextAbs, nextRel);
      } else if (entry.isFile()) {
        files.push(nextRel);
      }
    }
  };
  walk(rootReal, '');
  return files;
}

export function listConfinedFiles(
  rootReal: string,
  args: { path?: unknown; glob?: unknown; offset?: unknown; limit?: unknown },
  cachedFiles?: readonly string[],
): { text: string; slugs: string[]; isError: boolean } {
  let target: { abs: string; rel: string };
  let glob: string | null;
  try {
    target = resolveConfinedPath(rootReal, args.path ?? '.', { allowRoot: true });
    glob = validateGlob(args.glob);
  } catch (e) {
    return { text: 'Error: ' + (e as Error).message, slugs: [], isError: true };
  }
  const st = lstatSync(target.abs);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { text: 'Error: path is not a directory: ' + target.rel, slugs: [], isError: true };
  }

  const rawOffset = args.offset === undefined || args.offset === null ? 0 : Math.floor(Number(args.offset));
  const rawLimit = args.limit === undefined || args.limit === null ? DEFAULT_LIST_LIMIT : Math.floor(Number(args.limit));
  if (!Number.isFinite(rawOffset) || rawOffset < 0) {
    return { text: 'Error: offset must be a non-negative integer.', slugs: [], isError: true };
  }
  if (!Number.isFinite(rawLimit) || rawLimit < 1) {
    return { text: 'Error: limit must be a positive integer.', slugs: [], isError: true };
  }
  const limit = Math.min(rawLimit, MAX_LIST_LIMIT);
  const matcher = glob ? compileGlobMatcher(glob) : null;

  let files: string[];
  if (cachedFiles) {
    const prefix = target.rel === '.' ? '' : target.rel + '/';
    files = [];
    for (const rel of cachedFiles) {
      if (prefix && !rel.startsWith(prefix)) continue;
      const slash = rel.lastIndexOf('/');
      const base = slash >= 0 ? rel.slice(slash + 1) : rel;
      if (!matcher || matcher(rel) || matcher(base)) files.push(rel);
    }
  } else {
    files = [];
    const walk = (absDir: string, relPrefix: string) => {
      const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const nextRel = relPrefix ? relPrefix + '/' + entry.name : entry.name;
        const nextAbs = join(absDir, entry.name);
        if (entry.isDirectory()) {
          walk(nextAbs, nextRel);
        } else if (entry.isFile()) {
          if (!matcher || matcher(nextRel) || matcher(entry.name)) files.push(nextRel);
        }
      }
    };
    walk(target.abs, target.rel === '.' ? '' : target.rel);
  }

  if (files.length === 0) return { text: 'No files found.', slugs: [], isError: false };
  const page = files.slice(rawOffset, rawOffset + limit);
  const slugs = uniqueInOrder(page.map(pathToSlug).filter((s): s is string => s !== null));
  const header = 'Files ' + (rawOffset + 1) + '-' + (rawOffset + page.length) + ' of ' + files.length + ':';
  const footer = rawOffset + page.length < files.length ? '\n... (' + (files.length - rawOffset - page.length) + ' more; call list_files with offset ' + (rawOffset + page.length) + ')' : '';
  return { text: header + '\n' + page.join('\n') + footer, slugs, isError: false };
}

/** Read an exported page safely by slug for judge snapshots when no live gbrain reader is attached. */
export function readExportedPage(exportDir: string, slug: string): string | null {
  try {
    const rootReal = assertExportRoot(exportDir);
    const exportedRel = slugToRelativeMdPath(slug);
    const target = resolveConfinedPath(rootReal, exportedRel, { allowRoot: false, allowMdFallback: false });
    const st = lstatSync(target.abs);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return readFileSync(target.abs, 'utf8');
  } catch {
    return null;
  }
}

// ─── Cat 40 Arm implementation ────────────────────────────────────────────────────────────────────────────────────

export interface GrepToolCall {
  name: string;
  slug: string | null;
  ok: boolean;
  slugs: string[];
}

export interface GrepArmOptions {
  rgBin?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxResultChars?: number;
  cachedFiles?: readonly string[];
}

export class GrepArm implements Arm {
  readonly name = 'grep';
  readonly calls: GrepToolCall[] = [];
  readonly rootReal: string;
  readonly rg: RipgrepInfo;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly maxResultChars: number;
  private cachedFiles: readonly string[] | null;

  constructor(exportDir: string, opts: GrepArmOptions = {}) {
    this.rootReal = assertExportRoot(exportDir);
    this.rg = resolveRipgrepBin(opts.rgBin);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_GREP_TIMEOUT_MS;
    this.maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_GREP_MAX_OUTPUT_BYTES;
    this.maxResultChars = opts.maxResultChars ?? DEFAULT_GREP_MAX_RESULT_CHARS;
    this.cachedFiles = opts.cachedFiles ?? null;
  }

  systemHint(): string {
    return '';
  }

  tools(): ToolSpec[] {
    return GREP_TOOLS;
  }

  writeTools(): string[] {
    return [];
  }

  async call(name: string, args: Record<string, unknown>): Promise<string> {
    if (name === 'grep') {
      const r = await runConfinedRipgrep(this.rootReal, this.rg.bin, args as Parameters<typeof runConfinedRipgrep>[2], {
        timeoutMs: this.timeoutMs,
        maxOutputBytes: this.maxOutputBytes,
        maxResultChars: this.maxResultChars,
      });
      this.calls.push({ name: 'grep', slug: null, ok: !r.isError, slugs: r.slugs });
      return r.text;
    }
    if (name === 'read_file') {
      const r = readConfinedFile(this.rootReal, args as Parameters<typeof readConfinedFile>[1]);
      this.calls.push({ name: 'read_file', slug: r.slug, ok: !r.isError, slugs: r.slug ? [r.slug] : [] });
      return r.text;
    }
    if (name === 'list_files') {
      if (!this.cachedFiles) this.cachedFiles = indexConfinedFiles(this.rootReal);
      const r = listConfinedFiles(this.rootReal, args as Parameters<typeof listConfinedFiles>[1], this.cachedFiles);
      this.calls.push({ name: 'list_files', slug: null, ok: !r.isError, slugs: r.slugs });
      return r.text;
    }
    this.calls.push({ name, slug: null, ok: false, slugs: [] });
    return 'Error: unknown tool ' + name;
  }
}
