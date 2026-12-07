/**
 * Owner-local tracking and safety helpers for saved compiled summary files
 * (`gbrain compile-context`, sb2-01 / GST-5458): git safety for output paths,
 * locked `0600` registry (`~/.gbrain/compiled-core.json`) recording every
 * written summary file with its `brain_ref`, rendered page manifest, canonical
 * `withdrawal_fp`, and typed `refresh_argv`, safe bounded on-disk managed-block
 * reads, and local forget/purge staleness matching.
 */
import { execFileSync } from '../spawn.ts';
import {
  appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { atomicWriteTextFile } from '../bootstrap/atomic-write.ts';
import { readBrainRef } from '../brain-ref.ts';
import { resolveGbrainHome } from '../gbrain-home.ts';
import { gitChildEnv } from '../git-env.ts';

/** Managed-block markers for splice targets (codex, codex-global). Exact-line match. */
export const COMPILED_BLOCK_BEGIN = '<!-- gbrain:compiled-context:begin -->';
export const COMPILED_BLOCK_END = '<!-- gbrain:compiled-context:end -->';

/** Targets whose output is spliced into a managed block inside a user-editable file. */
export const SPLICE_COMPILE_TARGETS: ReadonlySet<string> = new Set(['codex', 'codex-global']);

/** Hard read cap for on-disk compiled summary files (4 MiB). */
export const COMPILED_FILE_MAX_BYTES = 4 * 1024 * 1024;

const LOCK_TIMEOUT_MS = 3_000;
const LOCK_STALE_MS = 15_000;
const LOCK_SPIN_MS = 20;
const MAX_STALE_WARNING_LINES = 3;

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, { env: gitChildEnv(), cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

export function gitRoot(cwd: string): string | null {
  return git(cwd, ['rev-parse', '--show-toplevel']);
}

/** True when the file is tracked by the git repository that contains it. */
export function isGitTracked(path: string): boolean {
  const dir = dirname(resolve(path));
  if (!existsSync(dir)) return false;
  return git(dir, ['ls-files', '--error-unmatch', '--', resolve(path)]) !== null;
}

/** Adds the path to the repository's local exclude file (never .gitignore, which is shared). */
export function ensureGitExcluded(path: string): void {
  const root = gitRoot(dirname(resolve(path)));
  if (!root) return;
  const excludeRel = git(root, ['rev-parse', '--git-path', 'info/exclude']);
  if (!excludeRel) return;
  const exclude = isAbsolute(excludeRel) ? excludeRel : join(root, excludeRel);
  const entry = `/${relative(root, resolve(path)).split('\\').join('/')}`;
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (current.split('\n').some(line => line.trim() === entry)) return;
  appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${entry}\n`);
}

export interface CompiledViewRenderedRef {
  source_id: string;
  slug: string;
  revision?: string | null;
}

export interface CompiledViewRecord {
  schema_version?: 2;
  path: string;
  target: string;
  brain_ref?: string | null;
  source_id: string;
  source_incarnation?: string | null;
  revision: string | null;
  withdrawal_fp?: string | null;
  rendered_refs?: CompiledViewRenderedRef[];
  refresh_argv?: string[];
  cwd?: string;
  command: string;
  compiled_at: string;
}

/** Backward-compatible alias for earlier core-only callers. */
export type CompiledCoreRecord = CompiledViewRecord;

export type CompiledViewsState =
  | { ok: true; path: string; files: CompiledViewRecord[] }
  | { ok: false; path: string; error: string };

export function compiledViewsRegistryPath(): string {
  return join(resolveGbrainHome(), 'compiled-core.json');
}

/** Safely format typed argv tokens for human display (POSIX single-quoting only when needed). */
export function formatShellCommand(argv: readonly string[]): string {
  return argv
    .map(arg => (/^[A-Za-z0-9_./:@=+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`))
    .join(' ');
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
    return { ok: false, path: file, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const parsed = JSON.parse(rawText) as { files?: unknown };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.files)) {
      return { ok: false, path: file, error: 'expected a JSON object with a files array' };
    }
    const invalid = parsed.files.findIndex(item => !isValidRecordShape(item));
    if (invalid >= 0) {
      return { ok: false, path: file, error: `invalid compiled summary record at index ${invalid}` };
    }
    return { ok: true, path: file, files: parsed.files as CompiledViewRecord[] };
  } catch (err) {
    return { ok: false, path: file, error: err instanceof Error ? err.message : String(err) };
  }
}

export function readCompiledCoreRecords(): CompiledViewRecord[] {
  const state = readCompiledViewsState();
  return state.ok ? state.files : [];
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireRegistryLock(lockPath: string): boolean {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      closeSync(openSync(lockPath, 'wx', 0o600));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          try { unlinkSync(lockPath); } catch { /* raced away */ }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return false;
      sleepSync(LOCK_SPIN_MS);
    }
  }
}

function withRegistryLock<T>(file: string, fn: () => T): T {
  const lockPath = `${file}.lock`;
  const locked = acquireRegistryLock(lockPath);
  try {
    return fn();
  } finally {
    if (locked) {
      try { unlinkSync(lockPath); } catch { /* already gone */ }
    }
  }
}

/** Upserts (record) or drops (null) the entry for one output path under a lockfile with enforced 0600 mode. */
export function updateCompiledCoreRecord(
  path: string,
  record: Omit<CompiledViewRecord, 'path' | 'compiled_at'> | null,
): void {
  const file = compiledViewsRegistryPath();
  try {
    withRegistryLock(file, () => {
      const abs = resolve(path);
      const state = readCompiledViewsState();
      const files = (state.ok ? state.files : []).filter(r => r.path !== abs);
      if (record) {
        files.push({
          ...record,
          schema_version: 2,
          path: abs,
          compiled_at: new Date().toISOString(),
        });
      }
      atomicWriteTextFile(file, `${JSON.stringify({ schema_version: 2, files }, null, 2)}\n`, { forceMode: 0o600 });
    });
  } catch { /* best-effort local registry persistence; never abort a completed compile */ }
}

/** Extract the interior of a managed splice block; returns null if absent or damaged. */
export function extractManagedBlock(content: string): { ok: true; block: string } | { ok: false; missing: boolean; reason: string } {
  const lines = content.split('\n');
  const begins: number[] = [];
  const ends: number[] = [];
  lines.forEach((line, i) => {
    if (line === COMPILED_BLOCK_BEGIN) begins.push(i);
    if (line === COMPILED_BLOCK_END) ends.push(i);
  });
  if (begins.length === 0 && ends.length === 0) {
    return { ok: false, missing: true, reason: 'managed compiled-context block is missing' };
  }
  if (begins.length !== 1 || ends.length !== 1 || begins[0]! > ends[0]!) {
    return { ok: false, missing: false, reason: `managed compiled-context markers are damaged (${begins.length} begin / ${ends.length} end)` };
  }
  const interior = lines.slice(begins[0]! + 1, ends[0]!).join('\n');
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

/** Bounded, symlink-aware read of a tracked compiled summary file on disk. */
export function readCompiledFileFromDisk(filePath: string, target: string): DiskCompiledRead {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unreadable', error: err instanceof Error ? err.message : String(err) };
  }
  if (st.isSymbolicLink()) return { status: 'symlink', path: filePath };
  if (!st.isFile()) return { status: 'unreadable', error: 'not a regular file' };
  if (st.size > COMPILED_FILE_MAX_BYTES) return { status: 'too_large', bytes: st.size };
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (err) {
    return { status: 'unreadable', error: err instanceof Error ? err.message : String(err) };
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
 * file has no core. For splice targets (or text carrying managed-block markers),
 * inspects ONLY the managed block so arbitrary comments elsewhere in AGENTS.md
 * are never treated as a compiled header.
 */
export function compiledCoreRevision(text: string, opts?: { isSplice?: boolean }): string | null {
  let block = text;
  if (opts?.isSplice || text.split('\n').some(l => l === COMPILED_BLOCK_BEGIN)) {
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
    const command = Array.isArray(rec.refresh_argv) && rec.refresh_argv.length > 0
      ? formatShellCommand(rec.refresh_argv)
      : rec.command;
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
