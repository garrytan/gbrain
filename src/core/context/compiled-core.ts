/**
 * Owner-local tracking for compiled summary files written by `gbrain compile-context`
 * (core AND non-core targets: claude-code, codex, openclaw, codex-global, hermes).
 *
 * Registry file: `~/.gbrain/compiled-core.json` (mode `0600`, schema_version: 2).
 * Records the brain identity (`brain_ref`), source identity, canonical withdrawal/purge
 * digest (`withdrawal_fp`), rendered page refs, emitted block content digest
 * (`block_sha256`), and typed refresh argv so:
 *  - local `forget` / `forget --purge` can immediately warn about affected files;
 *  - `gbrain doctor` can run a two-stage check (P0 confirmed exposure vs hygiene);
 *  - compiled file headers stay byte-stable for `--check` CI workflows.
 */
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteTextFile, realLocation } from '../bootstrap/atomic-write.ts';
import { readBrainRef } from '../brain-ref.ts';
import type { BrainEngine } from '../engine.ts';
import { resolveGbrainHome } from '../gbrain-home.ts';
import { gitChildEnv } from '../git-env.ts';
import { scanMarkers } from '../managed-block.ts';
import { execFileSync } from '../spawn.ts';

export const COMPILED_BLOCK_BEGIN = '<!-- gbrain:compiled-context:begin -->';
export const COMPILED_BLOCK_END = '<!-- gbrain:compiled-context:end -->';
export const COMPILED_BLOCK = { begin: COMPILED_BLOCK_BEGIN, end: COMPILED_BLOCK_END, label: 'compiled-context', rerun: 'gbrain compile-context' };

const SPLICE_COMPILE_TARGETS = new Set(['codex', 'codex-global']);
const COMPILED_FILE_MAX_BYTES = 4 * 1024 * 1024;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 2_000;
const LOCK_SPIN_MS = 15;
const MAX_STALE_WARNING_LINES = 3;

export interface CompiledViewRenderedRef {
  source_id: string;
  slug: string;
  revision?: string | null;
}

export interface CompiledViewRecord {
  schema_version?: 1 | 2;
  path: string;
  target: string;
  brain_ref?: string | null;
  source_id: string;
  source_incarnation?: string | null;
  revision: string | null;
  withdrawal_fp?: string | null;
  block_sha256?: string | null;
  rendered_refs?: CompiledViewRenderedRef[] | null;
  refresh_argv?: string[];
  cwd?: string;
  command: string;
  compiled_at: string;
}

/** Legacy alias kept for existing imports. */
export type CompiledCoreRecord = CompiledViewRecord;

export type CompiledViewsState =
  | { ok: true; path: string; files: CompiledViewRecord[] }
  | { ok: false; path: string; kind: 'read_error' | 'corrupt'; error: string };

export type RegistryUpdateResult =
  | { ok: true; quarantined?: string }
  | { ok: false; reason: 'lock_timeout' | 'registry_corrupt' | 'write_failed'; error: string };

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { env: gitChildEnv(), cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/** Nearest enclosing git worktree root for `cwd`, or null outside a git repo. */
export function gitRoot(cwd: string): string | null {
  return git(cwd, ['rev-parse', '--show-toplevel']);
}

/** True when `filePath` is tracked in its git repo's index (so writing core to it would be committed), in any case: on a Mac `agents.md` is AGENTS.md. */
export function isGitTracked(filePath: string): boolean {
  const { dir, file } = realLocation(filePath);
  return !!trackedAs(dir, file);
}

/** The names under which the repo at `dir` tracks `file`: '' for none, null when git cannot say. */
const trackedAs = (dir: string, file: string) => git(dir, ['ls-files', '--', `:(icase,literal)${file}`]);

/**
 * Makes sure git leaves `filePath` alone; throws when it would still share the file or cannot say. With `mayExclude`, a file nothing
 * ignores yet goes into the local exclude file (then true). Never for a file the user writes in too: git replaces an ignored file on pull.
 */
export function keepOutOfGit(filePath: string, mayExclude: boolean): boolean {
  const { dir, file } = realLocation(filePath);
  const repos: string[] = [];
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) repos.push(at);
    if (dirname(at) === at) break;
  }
  if (!repos.length) return false;
  // -v names the rule, because an older git also reports a file that a `!` rule brings back.
  const ignored = () => { const rule = git(dir, ['check-ignore', '-v', '--', file]); return !!rule && !/:\d+:!/.test(rule); };
  const tracked = repos.map(repo => trackedAs(repo, file));
  if (tracked.every(names => names === '')) {
    if (ignored()) return false;
    if (mayExclude) ensureGitExcluded(file);
    if (mayExclude && ignored()) return true;
  }
  throw new Error(`git ${tracked.some(Boolean) ? 'tracks' : tracked.includes(null) ? 'could not be asked about' : 'does not ignore'} ${file}, so core memory and standing rules `
    + `were not written into it (they could be committed and shared). Pass --out <a path outside the repository>${mayExclude ? '' : ', or use --target claude-code or hermes'}.`);
}

/** Adds the path to the repository's local exclude file (never .gitignore, which is shared). */
export function ensureGitExcluded(filePath: string): void {
  const { dir, file } = realLocation(filePath);
  const root = gitRoot(dir);
  if (!root) return;
  const excludeRel = git(root, ['rev-parse', '--git-path', 'info/exclude']);
  if (!excludeRel) return;
  const exclude = isAbsolute(excludeRel) ? excludeRel : join(root, excludeRel);
  const entry = `/${relative(root, file).split(sep).join('/').replace(/[\\*?[\]]/g, '\\$&')}`;
  if (/[\r\n]|\s$/.test(entry)) return; // it would become another rule
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (current.split('\n').some(line => line.trimEnd() === entry)) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${entry}\n`);
}

export function compiledViewsRegistryPath(): string {
  return join(resolveGbrainHome(), 'compiled-core.json');
}

/** Safely format typed argv tokens for human display (POSIX single-quoting only when needed). */
export function formatShellCommand(argv: readonly string[]): string {
  return argv
    .map(arg => (/^[A-Za-z0-9_./:@=+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`))
    .join(' ');
}

/**
 * Format a tracked view's refresh command for terminal display, prefixing
 * `cd <cwd> &&` for project-scoped targets so pasting the command from another
 * workspace connects to the recorded brain and loads its sensitivity config.
 */
export function formatRefreshCommandForDisplay(rec: Pick<CompiledViewRecord, 'target' | 'command' | 'refresh_argv' | 'cwd'>): string {
  const baseCmd = Array.isArray(rec.refresh_argv) && rec.refresh_argv.length > 0
    ? formatShellCommand(rec.refresh_argv)
    : rec.command;
  if (rec.cwd && rec.target !== 'codex-global') {
    return `cd ${formatShellCommand([rec.cwd])} && ${baseCmd}`;
  }
  return baseCmd;
}

function isValidRecordShape(raw: unknown): raw is CompiledViewRecord {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.path === 'string' &&
    r.path.length > 0 &&
    typeof r.target === 'string' &&
    typeof r.source_id === 'string' &&
    typeof r.command === 'string' &&
    (r.revision === null || typeof r.revision === 'string')
  );
}

/**
 * Read the owner-local compiled views registry without swallowing corruption or
 * permission failures. Missing file (ENOENT) is an empty valid registry.
 */
export function readCompiledViewsState(): CompiledViewsState {
  const file = compiledViewsRegistryPath();
  let rawText: string;
  try {
    rawText = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: true, path: file, files: [] };
    }
    return { ok: false, path: file, kind: 'read_error', error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const parsed = JSON.parse(rawText) as { files?: unknown };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.files)) {
      return { ok: false, path: file, kind: 'corrupt', error: 'expected a JSON object with a files array' };
    }
    const invalid = parsed.files.findIndex(item => !isValidRecordShape(item));
    if (invalid >= 0) {
      return { ok: false, path: file, kind: 'corrupt', error: `invalid compiled summary record at index ${invalid}` };
    }
    return { ok: true, path: file, files: parsed.files as CompiledViewRecord[] };
  } catch (err) {
    return { ok: false, path: file, kind: 'corrupt', error: err instanceof Error ? err.message : String(err) };
  }
}

export function readCompiledCoreRecords(): CompiledViewRecord[] {
  const state = readCompiledViewsState();
  return state.ok ? state.files : [];
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireRegistryLock(lockPath: string): string | null {
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, token, 'utf8');
      } catch (writeErr) {
        try { closeSync(fd); } catch { /* ignore */ }
        try { unlinkSync(lockPath); } catch { /* ignore */ }
        throw writeErr;
      }
      closeSync(fd);
      return token;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return null;
      let removedStale = false;
      try {
        // lstatSync inspects the lock entry itself (never follows dangling symlinks).
        const st = lstatSync(lockPath);
        if (st.isSymbolicLink() || Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try {
            unlinkSync(lockPath);
            removedStale = true;
          } catch { /* raced away */ }
        }
      } catch {
        // Lock vanished between openSync and lstatSync; recheck deadline before retry.
      }
      if (Date.now() >= deadline) return null;
      if (!removedStale) sleepSync(LOCK_SPIN_MS);
    }
  }
}

function releaseRegistryLock(lockPath: string, token: string): void {
  try {
    if (readFileSync(lockPath, 'utf8') === token) unlinkSync(lockPath);
  } catch { // silent-read-ok: lockfile already removed or vanished during best-effort cleanup
  }
}

/**
 * Atomically upsert or remove one tracked compiled summary record in the
 * owner-local `0600` registry (`~/.gbrain/compiled-core.json`).
 *
 * Refuses to mutate without acquiring the exclusive lock, and never silently
 * overwrites a corrupt or unreadable registry (preserving existing tracking
 * history and doctor's corruption warning).
 */
export function updateCompiledCoreRecord(
  path: string,
  record: Omit<CompiledViewRecord, 'path' | 'compiled_at' | 'schema_version'> | null,
): RegistryUpdateResult {
  const file = compiledViewsRegistryPath();
  const lockPath = `${file}.lock`;
  let token: string | null = null;
  try {
    token = acquireRegistryLock(lockPath);
    if (!token) {
      return { ok: false, reason: 'lock_timeout', error: `timed out waiting for lock ${lockPath}` };
    }
    const state = readCompiledViewsState();
    let quarantined: string | undefined;
    let existingFiles: CompiledViewRecord[];
    if (!state.ok) {
      // Only quarantine when the file was read and parsed as malformed/corrupt;
      // preserve the active ledger untouched on I/O or permission errors (e.g. EACCES).
      if (state.kind !== 'corrupt') {
        return { ok: false, reason: 'write_failed', error: state.error };
      }
      const backup = `${file}.corrupt-${Date.now()}`;
      try {
        renameSync(file, backup);
        quarantined = backup;
        existingFiles = [];
      } catch {
        return { ok: false, reason: 'registry_corrupt', error: state.error };
      }
    } else {
      existingFiles = state.files;
    }
    const abs = resolve(path);
    const files = existingFiles.filter(r => r.path !== abs);
    if (record) {
      files.push({
        ...record,
        schema_version: 2,
        path: abs,
        compiled_at: new Date().toISOString(),
      });
    }
    atomicWriteTextFile(file, `${JSON.stringify({ schema_version: 2, files }, null, 2)}\n`, { forceMode: 0o600 });
    return quarantined ? { ok: true, quarantined } : { ok: true };
  } catch (err) {
    return { ok: false, reason: 'write_failed', error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (token) releaseRegistryLock(lockPath, token);
  }
}

/** Extract the interior of a managed splice block; distinguishes cleanly missing vs damaged markers. */
export function extractManagedBlock(content: string): { ok: true; block: string } | { ok: false; missing: boolean; reason: string } {
  const lines = content.split('\n');
  let block;
  try { block = scanMarkers(COMPILED_BLOCK, lines); } catch (e) { return { ok: false, missing: false, reason: (e as Error).message }; }
  if (block === 'absent') return { ok: false, missing: true, reason: 'managed compiled-context block is missing' };
  const interior = lines
    .slice(block.begin + 1, block.end)
    .map(l => (l.endsWith('\r') ? l.slice(0, -1) : l))
    .join('\n');
  return { ok: true, block: interior.endsWith('\n') ? interior : `${interior}\n` };
}

export type DiskCompiledRead =
  | { status: 'ok'; content: string; block: string; isSplice: boolean }
  | { status: 'missing' }
  | { status: 'block_missing' }
  | { status: 'symlink'; path: string }
  | { status: 'too_large'; bytes: number }
  | { status: 'damaged'; reason: string }
  | { status: 'unreadable'; error: string };

/**
 * Single-descriptor bounded, symlink-safe read of a tracked compiled summary
 * file on disk. Opens once with `O_NOFOLLOW | O_NONBLOCK`, validates `fstat`
 * on that descriptor, and reads at most `COMPILED_FILE_MAX_BYTES + 1` bytes
 * from the same descriptor (zero TOCTOU).
 */
export function readCompiledFileFromDisk(filePath: string, target: string): DiskCompiledRead {
  const openFlags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);
  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing' };
    if (code === 'ELOOP' || code === 'EMLINK') return { status: 'symlink', path: filePath };
    return { status: 'unreadable', error: err instanceof Error ? err.message : String(err) };
  }

  let content: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { status: 'unreadable', error: 'not a regular file' };
    if (st.size > COMPILED_FILE_MAX_BYTES) return { status: 'too_large', bytes: st.size };

    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const remaining = COMPILED_FILE_MAX_BYTES + 1 - total;
      const toRead = Math.min(buf.length, remaining);
      const n = readSync(fd, buf, 0, toRead, null);
      if (n === 0) break;
      total += n;
      if (total > COMPILED_FILE_MAX_BYTES) return { status: 'too_large', bytes: total };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    content = Buffer.concat(chunks, total).toString('utf8');
  } catch (err) {
    return { status: 'unreadable', error: err instanceof Error ? err.message : String(err) };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }

  const isSplice = SPLICE_COMPILE_TARGETS.has(target);
  if (isSplice) {
    const managed = extractManagedBlock(content);
    if (!managed.ok) return managed.missing ? { status: 'block_missing' } : { status: 'damaged', reason: managed.reason };
    return { status: 'ok', content, block: managed.block, isSplice: true };
  }
  return { status: 'ok', content, block: content, isSplice: false };
}

const HEADER_LINE_RE = /^<!-- gbrain:compiled-context digest=(sha256:[0-9a-f]+) target=([^\s]+) budget=(\d+)(?: core_revision=([0-9a-f]+|disabled)[^\n]*)? -->$/;

/** Parse the compiled-context header line at the start of a compiled block (never elsewhere in prose). */
export function compiledHeaderInfo(block: string): { digest: string; target: string; budget: number; coreRevision: string | null } | null {
  const firstLine = block.split('\n', 1)[0]?.trim() ?? '';
  const m = HEADER_LINE_RE.exec(firstLine);
  if (!m) return null;
  return { digest: m[1]!, target: m[2]!, budget: Number(m[3]!), coreRevision: m[4] ?? null };
}

/**
 * Reads `core_revision=` from a compiled block's header line; null when the
 * file carries no core block. When `isSplice` or splice markers are present,
 * inspects ONLY the managed block so arbitrary comments elsewhere in AGENTS.md
 * are never treated as a compiled header.
 */
export function compiledCoreRevision(text: string, opts?: { isSplice?: boolean }): string | null {
  let block = text;
  if (opts?.isSplice ?? text.split('\n').some(l => (l.endsWith('\r') ? l.slice(0, -1) : l) === COMPILED_BLOCK_BEGIN)) {
    const managed = extractManagedBlock(text);
    if (!managed.ok) return null;
    block = managed.block;
  }
  return compiledHeaderInfo(block)?.coreRevision ?? null;
}

export interface StaleCompiledViewNotice {
  path: string;
  command: string;
  cwd: string;
}

export interface AffectedWithdrawal {
  sourceId: string;
  subject: string;
  visibility: 'world' | 'private';
  pages: readonly string[];
}

/**
 * Local-only matcher: find tracked summary files on disk for the open brain
 * that may still carry a newly committed world withdrawal or purge. Never
 * called for remote callers.
 */
export async function findStaleCompiledViewsForWithdrawal(
  engine: Pick<BrainEngine, 'readPersistenceBrainId'>,
  affected: AffectedWithdrawal,
): Promise<StaleCompiledViewNotice[]> {
  if (affected.visibility !== 'world') return [];
  const state = readCompiledViewsState();
  if (!state.ok || state.files.length === 0) return [];
  const brainRef = await readBrainRef(engine);
  const pageSet = new Set(affected.pages);
  const hits = new Map<string, StaleCompiledViewNotice>();

  for (const rec of state.files) {
    if (!existsSync(rec.path)) continue;
    if (rec.brain_ref != null) {
      if (brainRef === null || rec.brain_ref !== brainRef) continue;
    }
    let matched = false;
    if (Array.isArray(rec.rendered_refs)) {
      if (rec.rendered_refs.length === 0) continue;
      if (affected.subject === '*') {
        matched = rec.rendered_refs.some(r => r.source_id === affected.sourceId);
      } else {
        matched = rec.rendered_refs.some(
          r => r.source_id === affected.sourceId && (r.slug === affected.subject || pageSet.has(r.slug)),
        );
      }
    } else if (rec.brain_ref == null) {
      // Legacy v1 core-only record without rendered_refs.
      matched = rec.source_id === affected.sourceId || affected.sourceId === 'default';
    }
    if (!matched) continue;
    const command = formatRefreshCommandForDisplay(rec);
    hits.set(rec.path, { path: rec.path, command, cwd: rec.cwd ?? dirname(rec.path) });
  }
  return [...hits.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Human-readable capped local terminal warning (max 3 paths + overflow count). */
export function formatStaleCompiledViewsWarning(stale: readonly StaleCompiledViewNotice[]): string {
  if (stale.length === 0) return '';
  const shown = stale.slice(0, MAX_STALE_WARNING_LINES);
  const lines = shown.map(
    item => `Warning: saved summary file ${item.path} may still hold this forgotten fact; refresh with: ${item.command}`,
  );
  const extra = stale.length - shown.length;
  if (extra > 0) {
    lines.push(`... and ${extra} more saved summary file${extra === 1 ? '' : 's'} (run gbrain doctor)`);
  }
  return `${lines.join('\n')}\n`;
}
