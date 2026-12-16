/**
 * GST-7048: normalized Git origin matching and sparse-checkout flag queries
 * shared across commit-push, source-resolver write preflight, checkout-state, and doctor.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { canonicalFilesystemPath, checkoutGitMetadata } from '../persistence/root-registry.ts';
import { git } from './git-run.ts';

export interface CanonicalRootCandidate {
  root: string;
  source_id?: string | null;
}

export interface DuplicateOriginMatch {
  root: string;
  source_id: string | null;
  origin: string;
  sparse: boolean;
}

const within = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
};

function canonicalLocalRemote(pathLike: string, repoRoot?: string): string {
  const abs = isAbsolute(pathLike) ? pathLike : repoRoot ? resolve(repoRoot, pathLike) : resolve(pathLike);
  let canonical = abs;
  try { canonical = canonicalFilesystemPath(abs); } catch { /* unresolvable local path keeps resolved form */ }
  return `file://${canonical.replace(/\/+$/, '').replace(/\.git$/, '')}`;
}

/**
 * Normalize a Git remote URL for cross-checkout equality: strip credentials and
 * query/hash, fold SCP SSH syntax (git@host:org/repo.git) and https/ssh URLs
 * onto host/path without trailing slash or .git, and canonicalize file:// or
 * local-path remotes (handling macOS /var -> /private/var aliases).
 */
export function normalizeGitRemoteUrl(url: string, repoRoot?: string): string {
  let u = url.trim();
  if (!u) return '';
  if (u.startsWith('/') || u.startsWith('./') || u.startsWith('../')) return canonicalLocalRemote(u, repoRoot);
  const scp = /^([^@/:\s]+@)?([^/:\s]+):(?!\/\/)(.+)$/.exec(u);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(u) && !/^[a-z]:[\\/]/i.test(u)) u = `ssh://${scp[2]}/${scp[3]}`;
  try {
    const parsed = new URL(u);
    if (parsed.protocol === 'file:') {
      let decoded = parsed.pathname;
      try { decoded = decodeURIComponent(decoded); } catch { /* keep raw pathname */ }
      return canonicalLocalRemote(decoded);
    }
    return `${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '').replace(/\.git$/, '')}`;
  } catch {
    return u.replace(/\/+$/, '').replace(/\.git$/, '');
  }
}

/** Git work-tree top level containing `dir`, or null when `dir` is not inside a Git checkout. */
export function gitWorktreeTopLevel(dir: string): string | null {
  const out = git(dir, ['rev-parse', '--show-toplevel']);
  const top = out.code === 0 ? out.stdout.trim() : '';
  return top || null;
}

/** Normalized origin URL of the Git checkout at `root`, or null when none is configured. */
export function gitOriginUrl(root: string): string | null {
  const fromRemote = git(root, ['remote', 'get-url', 'origin']);
  const raw = fromRemote.code === 0 ? fromRemote.stdout.trim() : git(root, ['config', '--get', 'remote.origin.url']).stdout.trim();
  if (!raw) return null;
  const normalized = normalizeGitRemoteUrl(raw, root);
  return normalized || null;
}

/** True when Git sparse-checkout is enabled in `root` (`core.sparseCheckout = true`). */
export function isSparseCheckout(root: string): boolean {
  const typed = git(root, ['config', '--type', 'bool', '--get', 'core.sparseCheckout']);
  if (typed.code === 0) return typed.stdout.trim() === 'true';
  return git(root, ['config', '--get', 'core.sparseCheckout']).stdout.trim().toLowerCase() === 'true';
}

/**
 * When `candidateRoot` is NOT one of `registered`'s canonical checkouts (neither
 * inside one nor sharing its git metadata as an enclosing checkout of a registered
 * subdirectory), returns the first registered canonical checkout whose normalized
 * Git `origin` URL matches `candidateRoot`'s; null otherwise.
 */
export function findCanonicalDuplicateOrigin(
  candidateRoot: string,
  registered: ReadonlyArray<CanonicalRootCandidate>,
): DuplicateOriginMatch | null {
  if (!registered.length) return null;
  let top: string;
  try { top = canonicalFilesystemPath(candidateRoot); } catch { top = resolve(candidateRoot); }
  const metadata = checkoutGitMetadata(top);
  for (const rec of registered) {
    let recCanonical: string;
    try { recCanonical = canonicalFilesystemPath(rec.root); } catch { recCanonical = resolve(rec.root); }
    if (within(recCanonical, top)) return null;
    if (within(top, recCanonical) && metadata !== null && checkoutGitMetadata(recCanonical) === metadata) return null;
  }
  const origin = gitOriginUrl(top);
  if (!origin) return null;
  // diff-guard-ok: bounded loop over distinct registered source roots; each worktree requires its own git -C directory
  for (const rec of registered) {
    let recCanonical: string;
    try { recCanonical = canonicalFilesystemPath(rec.root); } catch { recCanonical = resolve(rec.root); }
    if (recCanonical === top) continue;
    const recOrigin = gitOriginUrl(recCanonical);
    if (recOrigin && recOrigin === origin) {
      return { root: recCanonical, source_id: rec.source_id ?? null, origin, sparse: isSparseCheckout(top) };
    }
  }
  return null;
}
