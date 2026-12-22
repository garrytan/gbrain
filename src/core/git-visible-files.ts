import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from './spawn.ts';
import { lstatSync, realpathSync } from 'fs';
import { join, relative, resolve } from 'path';
import { GIT_READ_ENV, gitChildEnv } from './git-env.ts';
import { HARDENED_GIT_ARGS, noLazyFetchEnv } from './hardened-git.ts';
import { relativeEscapesRoot } from './path-confine.ts';

export interface GitLsFilesResult {
  stdout: string;
  stderr: string;
}

interface GitScope {
  listings: Map<string, GitLsFilesResult | null>;
  /** Directories git reported outside any repository. */
  outside: Set<string>;
}

const gitScope = new AsyncLocalStorage<GitScope>();

/**
 * Run `fn` with `git ls-files` listings memoized per directory and arguments
 * for every `gitLsFiles` call inside it, plus the "not a git repository"
 * verdict per directory. Doctor wraps its check run in one so the checks that
 * each list or probe the same source checkout (frontmatter scan, fence census,
 * slug collisions, the frontmatter hook) spawn git once instead of once per
 * check; code outside the scope always spawns. A git command that changes a
 * repository through sync-git.ts drops the scope's memo
 * (`invalidateGitListingCache`).
 */
export function withGitListingCache<T>(fn: () => Promise<T>): Promise<T> {
  return gitScope.run({ listings: new Map(), outside: new Set() }, fn);
}

/** Drop every listing and verdict memoized in the current scope (no-op outside one): call after changing a checkout inside it. */
export function invalidateGitListingCache(): void {
  const scope = gitScope.getStore();
  scope?.listings.clear();
  scope?.outside.clear();
}

/** True when the current scope already saw git report `dir` outside any repository. */
export function knownOutsideGitRepo(dir: string): boolean {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- resolve() only normalizes a memo key for a directory git already ran in; nothing is read or written at the path
  return gitScope.getStore()?.outside.has(resolve(dir)) ?? false;
}

/** Record a failed git command run in `dir`: its stderr saying "not a git repository" is remembered for the current scope. */
export function noteGitFailure(dir: string, error: unknown): void {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- resolve() only normalizes a memo key for a directory git already ran in; nothing is read or written at the path
  if (/not a git repository/i.test(String(stderr ?? ''))) gitScope.getStore()?.outside.add(resolve(dir));
}

/** `git -C <dir> ls-files <args>` stdout + stderr (LC_ALL=C), or null when git fails (memoized inside withGitListingCache). */
export function gitLsFilesWithStderr(dir: string, args: string[]): GitLsFilesResult | null {
  const cache = gitScope.getStore()?.listings;
  const key = `${dir}\0${args.join('\0')}`;
  if (cache?.has(key)) return cache.get(key)!;
  let result: GitLsFilesResult | null = null;
  if (!knownOutsideGitRepo(dir)) {
    const res = spawnSync('git', [...HARDENED_GIT_ARGS, '-C', dir, 'ls-files', ...args], {
      env: gitChildEnv({ ...GIT_READ_ENV, ...noLazyFetchEnv(), GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', LC_ALL: 'C' }),
      encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!res.error && res.status === 0) {
      result = { stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
    } else {
      noteGitFailure(dir, { stderr: res.stderr ?? '' });
    }
  }
  cache?.set(key, result);
  return result;
}

/** Resolve the enclosing git worktree toplevel and `dir`'s prefix relative to it (fallback: `dir`, `''`). */
export function gitWorktreeRootAndPrefix(dir: string): { toplevel: string; prefix: string } {
  const res = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
    env: gitChildEnv({ LC_ALL: 'C' }),
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) return { toplevel: dir, prefix: '' };
  const toplevel = (res.stdout ?? '').trim();
  if (!toplevel) return { toplevel: dir, prefix: '' };
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizing git toplevel and caller dir for relative() prefix computation only
  let normTop = resolve(toplevel);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizing git toplevel and caller dir for relative() prefix computation only
  let normDir = resolve(dir);
  try { normTop = realpathSync(normTop); normDir = realpathSync(normDir); } catch { /* fall back to resolved paths */ }
  const rel = relative(normTop, normDir).replace(/\\/g, '/').replace(/\/+$/, '');
  const prefix = rel && !relativeEscapesRoot(rel) && rel !== '.' ? rel : '';
  return { toplevel, prefix };
}

/** `git -C <dir> ls-files <args>` stdout, or null when git fails (memoized inside withGitListingCache). */
export function gitLsFiles(dir: string, args: string[]): string | null {
  return gitLsFilesWithStderr(dir, args)?.stdout ?? null;
}

/**
 * Return files visible to git from `dir`, respecting .gitignore,
 * .git/info/exclude, and global git excludes. Returns null when `dir` is not
 * inside a git work tree or git is unavailable, so callers can keep their
 * existing filesystem-walk fallback.
 */
export function collectGitVisibleFiles(
  dir: string,
  acceptRelPath: (relPath: string) => boolean,
): string[] | null {
  const stdout = gitLsFiles(dir, ['--cached', '--others', '--exclude-standard', '-z']);
  if (stdout === null) return null;

  const ignoredTracked = new Set<string>();
  for (const rel of (gitLsFiles(dir, ['-ci', '--exclude-standard', '-z']) ?? '').split('\0')) {
    if (rel) ignoredTracked.add(rel);
  }

  const files: string[] = [];
  for (const rel of stdout.split('\0')) {
    if (!rel) continue;
    if (ignoredTracked.has(rel)) continue;
    const normalizedRel = rel.replace(/\\/g, '/');
    if (!acceptRelPath(normalizedRel)) continue;

    const full = join(dir, rel);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    files.push(full);
  }

  return files.sort();
}
