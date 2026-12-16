/**
 * GST-7048: normalized Git origin matching and sparse-checkout flag queries
 * shared across commit-push, source-resolver write preflight, checkout-state, and doctor.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { canonicalFilesystemPath, checkoutGitMetadata } from '../persistence/root-registry.ts';
import { git, gitAsync } from './git-run.ts';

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

export type BoundedGitRunner = (args: string[], input?: string) => string | null;

const PROBE_TIMEOUT_MS = 5_000;
const ASYNC_PROBE_TIMEOUT_MS = 2_000;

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

function redactFallbackUrl(raw: string): string {
  const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const slash = withoutScheme.indexOf('/');
  const authority = slash === -1 ? withoutScheme : withoutScheme.slice(0, slash);
  const pathPart = slash === -1 ? '' : withoutScheme.slice(slash).replace(/[?#][\s\S]*$/, '');
  const at = authority.lastIndexOf('@');
  const host = (at === -1 ? authority : authority.slice(at + 1)).replace(/[?#][\s\S]*$/, '').toLowerCase();
  const combined = pathPart ? `${host}${pathPart}` : host;
  return combined.replace(/\/+$/, '').replace(/\.git$/, '');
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
  const scp = /^([^@/\s]+@)?([^@/\s:]+):(?!\/\/)(.+)$/.exec(u);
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
    return redactFallbackUrl(u);
  }
}

function safeGit(root: string, args: string[], runGit?: BoundedGitRunner): string | null {
  if (runGit) return runGit(args);
  const res = git(root, args, { timeoutMs: PROBE_TIMEOUT_MS, returnStopped: true });
  return res.code === 0 ? res.stdout : null;
}

function safeGitAsync(root: string, args: string[], timeoutMs = ASYNC_PROBE_TIMEOUT_MS): Promise<string | null> {
  return gitAsync(root, args, { timeoutMs });
}

/** Git work-tree top level containing `dir`, or null when `dir` is not inside a Git checkout. */
export function gitWorktreeTopLevel(dir: string, opts: { runGit?: BoundedGitRunner } = {}): string | null {
  const top = safeGit(dir, ['rev-parse', '--show-toplevel'], opts.runGit)?.trim() ?? '';
  return top || null;
}

/** Async bounded Git work-tree top level (non-blocking for resident event loops). */
export async function gitWorktreeTopLevelAsync(dir: string): Promise<string | null> {
  const top = (await safeGitAsync(dir, ['rev-parse', '--show-toplevel']))?.trim() ?? '';
  return top || null;
}

/** Normalized origin URL of the Git checkout at `root`, or null when none is configured. */
export function gitOriginUrl(root: string, opts: { runGit?: BoundedGitRunner } = {}): string | null {
  const fromRemote = safeGit(root, ['remote', 'get-url', 'origin'], opts.runGit)?.trim();
  const raw = fromRemote || safeGit(root, ['config', '--get', 'remote.origin.url'], opts.runGit)?.trim() || '';
  if (!raw) return null;
  const normalized = normalizeGitRemoteUrl(raw, root);
  return normalized || null;
}

async function gitOriginUrlAsync(root: string): Promise<string | null> {
  const fromRemote = (await safeGitAsync(root, ['remote', 'get-url', 'origin']))?.trim();
  const raw = fromRemote || (await safeGitAsync(root, ['config', '--get', 'remote.origin.url']))?.trim() || '';
  if (!raw) return null;
  const normalized = normalizeGitRemoteUrl(raw, root);
  return normalized || null;
}

/** True when Git sparse-checkout is enabled in `root` (`core.sparseCheckout = true`). */
export function isSparseCheckout(root: string, opts: { runGit?: BoundedGitRunner } = {}): boolean {
  const typed = safeGit(root, ['config', '--type', 'bool', '--get', 'core.sparseCheckout'], opts.runGit);
  if (typed !== null) return typed.trim() === 'true';
  return (safeGit(root, ['config', '--get', 'core.sparseCheckout'], opts.runGit)?.trim().toLowerCase() ?? '') === 'true';
}

async function isSparseCheckoutAsync(root: string): Promise<boolean> {
  const typed = await safeGitAsync(root, ['config', '--type', 'bool', '--get', 'core.sparseCheckout']);
  if (typed !== null) return typed.trim() === 'true';
  return ((await safeGitAsync(root, ['config', '--get', 'core.sparseCheckout']))?.trim().toLowerCase() ?? '') === 'true';
}

function isSameCanonicalCheckout(top: string, metadata: string | null, recCanonical: string): boolean {
  if (recCanonical === top) return true;
  if (metadata === null) return false;
  if (!within(recCanonical, top) && !within(top, recCanonical)) return false;
  return checkoutGitMetadata(recCanonical) === metadata;
}

/**
 * When `candidateRoot` is NOT one of `registered`'s canonical checkouts (neither
 * inside one sharing its git metadata nor enclosing a registered subdirectory of
 * the same repository), returns the first registered canonical checkout whose
 * normalized Git `origin` URL matches `candidateRoot`'s; null otherwise.
 * Nested secondary clones and linked Git worktrees inside a canonical root carry
 * distinct git metadata and are detected as non-canonical duplicates.
 */
export function findCanonicalDuplicateOrigin(
  candidateRoot: string,
  registered: ReadonlyArray<CanonicalRootCandidate>,
): DuplicateOriginMatch | null {
  if (!registered.length) return null;
  let top: string;
  try { top = canonicalFilesystemPath(candidateRoot); } catch { top = resolve(candidateRoot); }
  const metadata = checkoutGitMetadata(top);
  const canonicals = registered.map(rec => {
    let root: string;
    try { root = canonicalFilesystemPath(rec.root); } catch { root = resolve(rec.root); }
    return { root, source_id: rec.source_id ?? null };
  });
  if (canonicals.some(rec => isSameCanonicalCheckout(top, metadata, rec.root))) return null;
  const origin = gitOriginUrl(top);
  if (!origin) return null;
  // diff-guard-ok: bounded loop over distinct registered source roots; each worktree requires its own git -C directory
  for (const rec of canonicals) {
    const recOrigin = gitOriginUrl(rec.root);
    if (recOrigin && recOrigin === origin) {
      return { root: rec.root, source_id: rec.source_id, origin, sparse: isSparseCheckout(top) };
    }
  }
  return null;
}

/** Async non-blocking duplicate-origin check for resident server event loops (`gbrain serve`). */
export async function findCanonicalDuplicateOriginAsync(
  candidateRoot: string,
  registered: ReadonlyArray<CanonicalRootCandidate>,
): Promise<DuplicateOriginMatch | null> {
  if (!registered.length) return null;
  let top: string;
  try { top = canonicalFilesystemPath(candidateRoot); } catch { top = resolve(candidateRoot); }
  const metadata = checkoutGitMetadata(top);
  const canonicals = registered.map(rec => {
    let root: string;
    try { root = canonicalFilesystemPath(rec.root); } catch { root = resolve(rec.root); }
    return { root, source_id: rec.source_id ?? null };
  });
  if (canonicals.some(rec => isSameCanonicalCheckout(top, metadata, rec.root))) return null;
  const origin = await gitOriginUrlAsync(top);
  if (!origin) return null;
  const origins = await Promise.all(canonicals.map(async rec => ({ rec, origin: await gitOriginUrlAsync(rec.root) })));
  const hit = origins.find(o => o.origin !== null && o.origin === origin);
  if (!hit) return null;
  return { root: hit.rec.root, source_id: hit.rec.source_id, origin, sparse: await isSparseCheckoutAsync(top) };
}
