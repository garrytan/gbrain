import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { execFileSync } from '../core/spawn.ts';
import { GIT_READ_ENV, gitChildEnv } from '../core/git-env.ts';
import { HARDENED_GIT_ARGS, hardenedGitSync, noLazyFetchEnv } from '../core/hardened-git.ts';
import { getWorktreeBinding } from '../core/persistence/ownership.ts';
import { reservedSkillPathRefusal } from '../core/persistence/import-prepare.ts';
import { isReservedSkillBundlePath } from '../core/skill-reserved-paths.ts';
import { errnoCodeOf, errorMessageOf, isConfirmedMissingError, type UncheckablePath } from './sync/uncheckable.ts';
import { sanitizePathForDisplay } from '../core/sync.ts';
import type { OperationError } from '../core/ops/contract.ts';

/** `path` relative to `root` when it lies below it, else null (matches importManagedFiles containment). */
export function relativeInside(root: string, path: string): string | null {
  const rel = relative(root, resolve(path));
  return rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) ? rel : null;
}

/** Resolve symlinked parent prefixes (e.g. macOS `/tmp` -> `/private/tmp`) without following a symlink leaf. */
function canonicalPathPreserveLeaf(path: string): string {
  const abs = resolve(path);
  try {
    return join(realpathSync(dirname(abs)), basename(abs));
  } catch {
    return abs;
  }
}

/** Realpath of the Git work tree containing `dir`, or null outside one. */
function gitWorktreeTop(dir: string): string | null {
  const top = hardenedGitSync(dir, ['rev-parse', '--show-toplevel'], { timeoutMs: 10_000, maxBytes: 64 * 1024 });
  if (!top.ok) return null;
  try {
    return realpathSync(top.stdout.toString('utf8').trim());
  } catch {
    return null;
  }
}

/** `file`'s path from the top of the Git work tree around it, or null outside one. */
function gitWorktreeRelative(file: string): string | null {
  const top = gitWorktreeTop(dirname(resolve(file)));
  return top ? relativeInside(top, canonicalPathPreserveLeaf(file)) : null;
}

/** Bound canonical root for `sourceId`, or null when the source has no local worktree binding. */
export async function resolveBoundSourceRoot(engine: BrainEngine, sourceId: string): Promise<string | null> {
  const binding = await getWorktreeBinding(engine, sourceId);
  return binding?.local_path ? join(binding.local_path, binding.relative_path) : null;
}

/**
 * A single file outside the bound root imports under its basename, which would drop a `skills/` folder from its path.
 * Only the path below the working directory or the enclosing Git work tree is checked, never host folders above them.
 */
export function singleFileReservedSkillRefusal(file: string, boundRoot: string | null): OperationError | null {
  if (boundRoot && relativeInside(boundRoot, file)) return null;
  const reserved = [relativeInside(process.cwd(), file), gitWorktreeRelative(file)].find(path => path && isReservedSkillBundlePath(path));
  return reserved ? reservedSkillPathRefusal(reserved) : null;
}

/** Regular-file reserved-skill check before symlinked-root refusal (never follows a symlinked leaf). */
export function regularFileReservedSkillRefusal(file: string): OperationError | null {
  try { if (!lstatSync(file).isFile()) return null; } catch { return null; }
  return singleFileReservedSkillRefusal(file, null);
}

/**
 * Filter reserved skill paths out of a managed directory import (matching managed sync discovery) and print a stderr
 * notice naming what was skipped. Paths already held by `heldPaths` stay with the caller's hold handler.
 */
export function excludeManagedReservedSkillPaths(
  allFiles: string[],
  opts: { dir: string; slugRoot?: string; boundRoot: string | null; heldPaths?: { has(path: string): boolean } },
): { files: string[]; excluded: string[] } {
  const excluded: string[] = [];
  const inputWorktreeTop = gitWorktreeTop(opts.dir);
  const files = allFiles.filter(abs => {
    const rel = opts.slugRoot ? relative(opts.slugRoot, abs) : relative(opts.dir, abs);
    if (opts.heldPaths?.has(rel)) return true;
    const canonical = opts.boundRoot ? relativeInside(opts.boundRoot, abs) : null;
    const inputGitRel = inputWorktreeTop ? relativeInside(inputWorktreeTop, canonicalPathPreserveLeaf(abs)) : null;
    const reserved = [canonical, inputGitRel, rel].find(path => path && isReservedSkillBundlePath(path));
    if (reserved) excluded.push(reserved);
    return !reserved;
  });
  if (excluded.length > 0) {
    console.error(
      `[gbrain import] ${excluded.length} file(s) skipped: reserved skill path ` +
      `(publish skills with gbrain put-skill): ` +
      excluded.slice(0, 20).map(sanitizePathForDisplay).join(', ') +
      (excluded.length > 20 ? `, … (+${excluded.length - 20} more)` : ''),
    );
  }
  return { files, excluded };
}

/** Print the stderr summary for files excluded by the malformed-filename walker gate. */
export function reportMalformedExcluded(excluded: readonly string[]): void {
  if (excluded.length === 0) return;
  console.error(
    `[gbrain import] ${excluded.length} file(s) skipped: malformed filename ` +
    `(brackets/control chars; rename to import): ` +
    excluded.slice(0, 20).map(sanitizePathForDisplay).join(', ') +
    (excluded.length > 20 ? `, … (+${excluded.length - 20} more)` : ''),
  );
}

/**
 * Whether an enclosing git work tree ignores `dir` itself, or `dir` is a
 * non-root subdirectory whose own `.gitignore` ignores everything without any
 * `!` negation allowlist (false at a repo root or on allowlist subdirs like
 * `*` + `!allowed/`).
 */
export function gitIgnoresDir(dir: string): boolean {
  const env = gitChildEnv({ ...GIT_READ_ENV, ...noLazyFetchEnv(), GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', LC_ALL: 'C' });
  let toplevel: string;
  let prefix: string;
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', ...HARDENED_GIT_ARGS, '-C', dir, 'rev-parse', '--show-toplevel', '--show-prefix'], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [top = '', rawPrefix = ''] = out.split(/\r?\n/);
    toplevel = top;
    prefix = rawPrefix.replace(/\/+$/, '');
  } catch { // silent-read-ok: non-git directory or git unavailable means not git-ignored
    return false;
  }
  if (!toplevel || !prefix) return false;
  try {
    execFileSync('git', [...HARDENED_GIT_ARGS, '-C', toplevel, 'check-ignore', '-q', '--', prefix], {
      env,
      stdio: 'ignore',
    });
    return true;
  } catch { // silent-read-ok: git check-ignore exits 1 when prefix is not ignored by parent repo
    // Not ignored by the enclosing repo; check if dir/.gitignore itself ignores
    // '.' without any '!' allowlist negation rules (e.g. personal brain/.gitignore = '*').
  }
  try {
    const verbose = execFileSync('git', [...HARDENED_GIT_ARGS, '-C', dir, 'check-ignore', '-v', '-z', '--stdin'], {
      env,
      input: '.\0',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const [source = '', , pattern = ''] = verbose.split('\0');
    if (source !== `${prefix}/.gitignore` || !pattern || pattern.startsWith('!')) return false;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- constant '.gitignore' filename inside the already-verified git subdirectory dir; lstatSync ensures regular file (never symlink)
    const localIgnore = join(dir, '.gitignore');
    const st = lstatSync(localIgnore);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const raw = readFileSync(localIgnore, 'utf8').replace(/^\uFEFF/, '');
    return !/^!/m.test(raw);
  } catch { // silent-read-ok: git check-ignore exits 1 when dir/.gitignore does not ignore '.'
    return false;
  }
}

/** Memoized check for whether any folder between `dir` and `relDir` is a symlink (or unreadable). */
export function createSymlinkAncestorGuard(dir: string, onUnreadable?: (entry: UncheckablePath) => void): (relDir: string) => boolean {
  const linkedDirs = new Map<string, boolean>();
  const throughSymlink = (relDir: string): boolean => {
    if (relDir === '.' || relDir === '') return false;
    let linked = linkedDirs.get(relDir);
    if (linked !== undefined) return linked;
    linked = throughSymlink(dirname(relDir));
    if (!linked) {
      try { linked = lstatSync(join(dir, relDir)).isSymbolicLink(); }
      catch (err) {
        if (!isConfirmedMissingError(err)) onUnreadable?.({ path: relDir, code: errnoCodeOf(err), message: errorMessageOf(err), isDir: true });
        linked = true;
      }
    }
    linkedDirs.set(relDir, linked);
    return linked;
  };
  return throughSymlink;
}
