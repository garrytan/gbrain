/**
 * Whether a directory is positively NOT inside a Git checkout, decided from
 * the filesystem alone (fix wave 12, W1.1 / #6210; shared with the writer
 * manifest scope check).
 *
 * Git's own "not a git repository" answer is exit 128 with locale-dependent
 * stderr, and exit 128 also means a damaged HEAD, a bad gitdir file or a
 * refused ("dubious ownership") checkout. Callers that turn "not a checkout"
 * into a softer outcome (durability not enabled, hash the plain tree) must
 * not inherit those failures, so this reads only the filesystem:
 *
 * - `not_git`: no `.git` entry (directory or gitdir file) at the directory or
 *   any ancestor below the first world-writable ancestor owned by someone else
 *   (POSIX). Git refuses a repository found there ("dubious ownership").
 *   The inherited Git environment is not trusted: every Git spawn sanitizes it
 *   (`git-env.ts`), so it can't make a plain directory a checkout.
 * - `git`: a `.git` entry exists at or above the directory, within that
 *   boundary; whether Git can use it is the Git probe's question.
 * - `unknown`: the directory itself is missing or not a directory, or a
 *   lookup failed for any reason other than absence (EACCES, ELOOP, I/O).
 *   Callers treat it like a failed Git probe.
 *
 * Git can stop discovery earlier (GIT_CEILING_DIRECTORIES, a filesystem
 * boundary); this reports `git` there and the Git probe then fails, which
 * callers treat as unavailable: fail closed, never "not a checkout".
 */
import { lstatSync, realpathSync, statSync, type Stats } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

export type GitCheckoutClass = 'git' | 'not_git' | 'unknown';

/** True when `dir` itself holds a `.git` entry: the checkout is the repository, not a folder somewhere under one. */
export function isGitCheckoutRoot(dir: string): boolean {
  try {
    lstatSync(join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

export function classifyGitCheckout(dir: string, stat: (path: string) => Pick<Stats, 'uid' | 'mode' | 'isDirectory'> = statSync): GitCheckoutClass {
  let current = resolve(dir);
  let owner: number;
  try {
    const start = stat(current);
    if (!start.isDirectory()) return 'unknown';
    owner = start.uid;
  } catch {
    return 'unknown';
  }
  for (;;) {
    try {
      lstatSync(join(current, '.git'));
      return 'git';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return 'unknown';
    }
    const parent = dirname(current);
    if (parent === current) return 'not_git';
    current = parent;
    if (process.platform === 'win32') continue;
    try {
      const ancestor = stat(current);
      if (ancestor.uid !== owner && (ancestor.mode & 0o002) !== 0) return 'not_git';
    } catch {
      return 'unknown';
    }
  }
}

export const isMissing = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');

/** The checkout that holds this path as it is written. Differs from {@link locateCheckout} when a link in it now points elsewhere. */
export function locateCheckoutByName(path: string): { top: string; rel: string } | null {
  for (let dir = resolve(path); ; dir = dirname(dir)) { // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- a registered source folder; only looks for the checkout around it
    try { lstatSync(`${dir}/.git`); return { top: realpathSync(dir), rel: relative(dir, path).split(sep).join('/') }; } catch (err) { if (!isMissing(err)) throw err; }
    if (dirname(dir) === dir) return null;
  }
}

/** The checkout around a folder, which may be gone: then the nearest folder that still exists decides. */
export function locateCheckout(path: string): { top: string; rel: string } | null {
  let from = resolve(path); // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- a registered source folder; only looks for the checkout around it
  let real: string | undefined;
  while (real === undefined) try { real = realpathSync(from); } catch (err) { if (!isMissing(err) || dirname(from) === from) throw err; from = dirname(from); }
  const folder = join(real, relative(from, path)); // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- compared, never opened
  for (let top = real; ; top = dirname(top)) {
    try { lstatSync(`${top}/.git`); return { top, rel: relative(top, folder).split(sep).join('/') }; } catch (err) { if (!isMissing(err)) throw err; }
    if (dirname(top) === top) return null;
  }
}
