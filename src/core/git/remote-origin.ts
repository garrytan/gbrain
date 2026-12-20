/**
 * GST-7048: normalized Git origin matching and sparse-checkout flag queries
 * shared across commit-push, source-resolver write preflight, checkout-state, and doctor.
 */
import { isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { canonicalFilesystemPath, checkoutGitMetadata, hasSymlinkedDotGit, isLinkedGitWorktree } from '../persistence/root-registry.ts';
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
  linkedWorktree: boolean;
}

export type BoundedGitRunner = (args: string[], input?: string) => string | null;

const PROBE_TIMEOUT_MS = 5_000;
const ASYNC_PROBE_TIMEOUT_MS = 2_000;

const TRANSPARENT_HELPER_RE = /^git::/i;
const REMOTE_HELPER_RE = /^[^/\s:]+::/i;
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;
const SCP_AFTER_AT_RE = /^([^@/\s:]+):([^@?\s#]+)$/;
const SCP_NO_AT_RE = /^([^@/\s:]+):(?!\/\/|:)([^@?\s#]+)$/;
const SAFE_HOST_RE = /^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d+)?$/i;
const BRAIN_CONFIG_RE = '^gbrain\\.(sourceroot|clipath)$';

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

function normalizeParsedHostPath(host: string, pathname: string): string {
  if (!host || host.includes('@') || pathname.includes('@')) return '';
  return `${host.toLowerCase()}${pathname.replace(/\/+$/, '').replace(/\.git$/, '')}`;
}

function stripTransparentHelpers(raw: string): string {
  let value = raw;
  while (TRANSPARENT_HELPER_RE.test(value)) value = value.replace(TRANSPARENT_HELPER_RE, '');
  // Non-transparent remote helpers (ext::, fd::, hg::, etc.) may carry arbitrary command-line tokens or secrets; fail closed.
  if (REMOTE_HELPER_RE.test(value)) return '';
  return value;
}

function parseSchemeUrl(u: string, scheme: string, rest: string): string {
  if (scheme.toLowerCase() === 'file') {
    try {
      const parsed = new URL(u);
      let decoded = parsed.pathname;
      try { decoded = decodeURIComponent(decoded); } catch { /* keep raw pathname */ }
      return canonicalLocalRemote(decoded);
    } catch {
      return '';
    }
  }
  if (/\s/.test(u)) return '';
  try {
    const parsed = new URL(u);
    if (parsed.pathname.includes('@') || parsed.search.includes('@') || parsed.hash.includes('@')) return '';
    return normalizeParsedHostPath(parsed.host, parsed.pathname);
  } catch {
    // Only SSH URLs support SCP-style host:path after authority userinfo; fail closed on any other unparseable URL.
    if (scheme.toLowerCase() === 'ssh') {
      const lastAt = rest.lastIndexOf('@');
      if (lastAt !== -1 && /[?#]/.test(rest.slice(0, lastAt))) return '';
      const hostAndPath = lastAt === -1 ? rest : rest.slice(lastAt + 1);
      const scpLike = SCP_AFTER_AT_RE.exec(hostAndPath);
      if (scpLike && SAFE_HOST_RE.test(scpLike[1]!)) {
        const cleanPath = scpLike[2]!.replace(/^\/+/, '');
        return normalizeParsedHostPath(scpLike[1]!, `/${cleanPath}`);
      }
    }
    return '';
  }
}

/**
 * Normalize a Git remote URL for cross-checkout equality: strip transparent
 * `git::` wrapper prefixes, credentials, and query/hash; fold SCP SSH syntax
 * (git@host:org/repo.git or git@host:/org/repo.git) and https/ssh URLs onto
 * host/path without trailing slash or .git; canonicalize file:// or local-path
 * remotes (handling macOS /var -> /private/var aliases). Fails closed to ''
 * on non-transparent remote helpers (ext::, fd::), whitespace, or unparseable
 * authority/userinfo so credentials never leak and query/path '@' cannot spoof.
 */
export function normalizeGitRemoteUrl(url: string, repoRoot?: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  const u = stripTransparentHelpers(trimmed);
  if (!u) return '';
  if (u.startsWith('/') || u.startsWith('./') || u.startsWith('../')) return canonicalLocalRemote(u, repoRoot);
  const schemeMatch = SCHEME_RE.exec(u);
  if (schemeMatch) return parseSchemeUrl(u, schemeMatch[1]!, u.slice(schemeMatch[0].length));
  if (/\s/.test(u) || u.includes('://') || /^[a-z]:[\\/]/i.test(u)) return '';
  const lastAt = u.lastIndexOf('@');
  if (lastAt !== -1) {
    if (/[?#]/.test(u.slice(0, lastAt))) return '';
    const afterAt = u.slice(lastAt + 1);
    const scp = SCP_AFTER_AT_RE.exec(afterAt);
    if (!scp || !SAFE_HOST_RE.test(scp[1]!)) return '';
    const cleanPath = scp[2]!.replace(/^\/+/, '');
    return parseSchemeUrl(`ssh://${scp[1]}/${cleanPath}`, 'ssh', `${scp[1]}/${cleanPath}`);
  }
  const scp = SCP_NO_AT_RE.exec(u);
  if (!scp || !SAFE_HOST_RE.test(scp[1]!)) return '';
  const cleanPath = scp[2]!.replace(/^\/+/, '');
  return parseSchemeUrl(`ssh://${scp[1]}/${cleanPath}`, 'ssh', `${scp[1]}/${cleanPath}`);
}

function safeGit(root: string, args: string[], runGit?: BoundedGitRunner): string | null {
  if (runGit) return runGit(args);
  const res = git(root, args, { timeoutMs: PROBE_TIMEOUT_MS, returnStopped: true });
  return res.code === 0 ? res.stdout : null;
}

function safeGitAsync(root: string, args: string[], timeoutMs = ASYNC_PROBE_TIMEOUT_MS): Promise<string | null> {
  return gitAsync(root, args, { timeoutMs });
}

/** True when `canonicalRoot` or `candidateTop` has local Git config `gbrain.sourceRoot` or `gbrain.cliPath`. */
export function hasBrainGitConfig(canonicalRoot: string, candidateTop: string): boolean {
  return Boolean(
    safeGit(canonicalRoot, ['config', '--local', '--get-regexp', BRAIN_CONFIG_RE])?.trim()
    || safeGit(candidateTop, ['config', '--local', '--get-regexp', BRAIN_CONFIG_RE])?.trim(),
  );
}

/** Async non-blocking variant of `hasBrainGitConfig` for resident server event loops. */
export async function hasBrainGitConfigAsync(canonicalRoot: string, candidateTop: string): Promise<boolean> {
  const [canonCfg, candCfg] = await Promise.all([
    safeGitAsync(canonicalRoot, ['config', '--local', '--get-regexp', BRAIN_CONFIG_RE]),
    safeGitAsync(candidateTop, ['config', '--local', '--get-regexp', BRAIN_CONFIG_RE]),
  ]);
  return Boolean(canonCfg?.trim() || candCfg?.trim());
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

function canonicalPathOrResolve(path: string): string {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- canonicalizing Git metadata path for equality comparison only; no file read or write
  try { return canonicalFilesystemPath(path); } catch { return resolve(path); }
}

function canonicalGitDir(root: string): string | null {
  const raw = safeGit(root, ['rev-parse', '--absolute-git-dir'])?.trim() ?? '';
  return raw ? canonicalPathOrResolve(raw) : null;
}

async function canonicalGitDirAsync(root: string): Promise<string | null> {
  const raw = (await safeGitAsync(root, ['rev-parse', '--absolute-git-dir']))?.trim() ?? '';
  return raw ? canonicalPathOrResolve(raw) : null;
}

function isSameCanonicalCheckout(top: string, metadata: string | null, recCanonical: string, recMeta: string | null): boolean {
  if (recCanonical === top) return true;
  if (metadata === null || recMeta === null) return false;
  if (within(recCanonical, top)) return recMeta === metadata;
  if (!within(top, recCanonical)) return false;
  if (recMeta === metadata) return true;
  return !hasSymlinkedDotGit(top) && canonicalPathOrResolve(recMeta) === canonicalPathOrResolve(metadata);
}

/**
 * When `candidateRoot` is NOT one of `registered`'s canonical checkouts (neither
 * inside one sharing its git metadata nor enclosing a registered subdirectory of
 * the same repository), returns the first registered canonical checkout whose
 * normalized Git `origin` URL matches `candidateRoot`'s; null otherwise.
 * Nested secondary clones, subdirectories with a symlinked `.git`, and linked Git
 * worktrees inside a canonical root carry distinct git metadata and are detected
 * as non-canonical duplicates; plain non-Git directories or untracked subdirectories
 * (`recMeta === null`) never borrow an enclosing repository's origin.
 */
export interface ProtectedSubtreesResult {
  /** Normalized repo-relative subtrees owned by canonical brain checkouts; null when any canonical checkout owns the whole repo (fail-closed) or candidate sits inside one. */
  subtrees: string[] | null;
  primary: DuplicateOriginMatch;
  matches: DuplicateOriginMatch[];
}

function normalizeSubtreeRel(raw: string): string | null {
  const slashed = raw.replace(/\\/g, '/').trim();
  if (!slashed) return '';
  if (slashed.startsWith('/') || isAbsolute(raw)) return null;
  const norm = posix.normalize(slashed).replace(/\/+$/, '');
  if (norm === '.' || norm === '') return '';
  if (norm === '..' || norm.startsWith('../') || norm.startsWith('/')) return null;
  return norm;
}

/**
 * When `candidateRoot` is NOT one of `registered`'s canonical checkouts (neither
 * inside one sharing its git metadata nor enclosing a registered subdirectory of
 * the same repository), returns every registered canonical checkout whose
 * normalized Git `origin` URL matches `candidateRoot`'s; empty array otherwise.
 */
export function findCanonicalDuplicateOrigins(
  candidateRoot: string,
  registered: ReadonlyArray<CanonicalRootCandidate>,
): DuplicateOriginMatch[] {
  if (!registered.length) return [];
  const top = canonicalPathOrResolve(candidateRoot);
  const metadata = checkoutGitMetadata(top);
  const canonicals = registered.map(rec => {
    const root = canonicalPathOrResolve(rec.root);
    return { root, source_id: rec.source_id ?? null, meta: checkoutGitMetadata(root) };
  });
  if (canonicals.some(rec => isSameCanonicalCheckout(top, metadata, rec.root, rec.meta))) return [];
  const enclosedSubdirs = !hasSymlinkedDotGit(top) && metadata !== null
    ? canonicals.filter(rec => rec.meta !== null && within(top, rec.root))
    : [];
  if (enclosedSubdirs.length) {
    const topGitDir = canonicalGitDir(top);
    // diff-guard-ok: bounded loop over registered subdirs enclosed by candidateRoot; resolves stray/broken .git directories ignored by Git
    if (topGitDir && enclosedSubdirs.some(rec => canonicalGitDir(rec.root) === topGitDir)) return [];
  }
  const origin = gitOriginUrl(top);
  if (!origin) return [];
  const sparse = isSparseCheckout(top);
  const linkedWorktree = isLinkedGitWorktree(top);
  const matches: DuplicateOriginMatch[] = [];
  // diff-guard-ok: bounded loop over distinct registered source roots; each worktree requires its own git -C directory
  for (const rec of canonicals) {
    if (rec.meta === null) continue;
    const recOrigin = gitOriginUrl(rec.root);
    if (recOrigin && recOrigin === origin) {
      matches.push({ root: rec.root, source_id: rec.source_id, origin, sparse, linkedWorktree });
    }
  }
  return matches;
}

export function findCanonicalDuplicateOrigin(
  candidateRoot: string,
  registered: ReadonlyArray<CanonicalRootCandidate>,
): DuplicateOriginMatch | null {
  return findCanonicalDuplicateOrigins(candidateRoot, registered)[0] ?? null;
}

/**
 * Compute protected repo-relative brain subtrees for canonical checkouts sharing normalized `origin`
 * with `candidateRoot`. Returns `subtrees: null` (fail-closed) when `candidateRoot` is physically nested
 * inside a canonical root, when any canonical root owns the entire repo (`['']`), or when Git metadata cannot be read.
 */
export function protectedBrainSubtreesForDuplicates(
  candidateRoot: string,
  matches: ReadonlyArray<DuplicateOriginMatch>,
): ProtectedSubtreesResult {
  const primary = matches[0]!;
  const all = [...matches];
  const top = canonicalPathOrResolve(candidateRoot);
  if (all.some(m => { const canonRoot = canonicalPathOrResolve(m.root); return within(canonRoot, top) || within(top, canonRoot); })) return { subtrees: null, primary, matches: all };
  const subtrees: string[] = [];
  // diff-guard-ok: bounded loop over registered canonical checkouts sharing the same normalized origin
  for (const m of all) {
    const canonTopRaw = gitWorktreeTopLevel(m.root);
    if (!canonTopRaw) return { subtrees: null, primary, matches: all };
    const canonTop = canonicalPathOrResolve(canonTopRaw);
    const canonRoot = canonicalPathOrResolve(m.root);
    const rel = normalizeSubtreeRel(relative(canonTop, canonRoot));
    if (rel === null) return { subtrees: null, primary, matches: all };
    if (rel !== '') {
      subtrees.push(rel);
      continue;
    }
    const rawCfg = safeGit(canonTop, ['config', '--local', '--get-all', 'gbrain.sourceRoot']);
    if (!rawCfg) return { subtrees: null, primary, matches: all };
    const entries = rawCfg.split('\n').map(v => v.trim()).filter(Boolean);
    if (!entries.length) return { subtrees: null, primary, matches: all };
    for (const raw of entries) {
      const candidate = isAbsolute(raw) ? relative(canonTop, canonicalPathOrResolve(raw)) : raw;
      const norm = normalizeSubtreeRel(candidate);
      if (norm === null || norm === '') return { subtrees: null, primary, matches: all };
      subtrees.push(norm);
    }
  }
  return { subtrees: subtrees.length ? [...new Set(subtrees)] : null, primary, matches: all };
}

/** True when `path` is equal to, inside, or an ancestor directory of `subtree` (fails closed on empty/invalid inputs). */
export function pathOverlapsSubtree(path: string, subtree: string, ignoreCase = false): boolean {
  const p0 = normalizeSubtreeRel(path);
  const s0 = normalizeSubtreeRel(subtree);
  if (p0 === null || s0 === null || p0 === '' || s0 === '') return true;
  const p = ignoreCase ? p0.toLowerCase() : p0;
  const s = ignoreCase ? s0.toLowerCase() : s0;
  return p === s || p.startsWith(`${s}/`) || s.startsWith(`${p}/`);
}

function isRepoIgnoreCase(root: string): boolean {
  if (process.platform === 'darwin' || process.platform === 'win32') return true;
  return safeGit(root, ['config', '--type', 'bool', '--get', 'core.ignorecase'])?.trim() === 'true';
}

/** Repo-relative paths from `paths` that overlap any protected brain subtree in `subtrees`. */
export function overlappingProtectedPaths(root: string, paths: ReadonlyArray<string>, subtrees: ReadonlyArray<string>): string[] {
  if (!paths.length) return [];
  const ignoreCase = isRepoIgnoreCase(root);
  return [...new Set(paths.filter(p => subtrees.some(s => pathOverlapsSubtree(p, s, ignoreCase))))];
}

/**
 * Fail-closed check of every unpushed non-merge commit (and any evil-merge resolution) on `target`
 * against `subtrees`. Excludes commits already on `trackingRef` (or refs under `refs/remotes/<remote>` when pushing
 * a new branch without a tracking ref yet). Returns `ok: false` on any Git read failure.
 */
export function unpushedCommitsTouchingSubtrees(
  root: string,
  target: string,
  trackingRef: string,
  remote: string,
  subtrees: ReadonlyArray<string>,
): { ok: true; offending: string[] } | { ok: false; reason: string } {
  const excludes: string[] = [];
  let resolvedBase: string | null = null;
  if (trackingRef) {
    const hasTracking = git(root, ['rev-parse', '--verify', '--quiet', `${trackingRef}^{commit}`], { timeoutMs: PROBE_TIMEOUT_MS, returnStopped: true });
    if (hasTracking.code === 0 && hasTracking.stdout.trim()) {
      resolvedBase = hasTracking.stdout.trim();
      excludes.push(resolvedBase);
    }
  }
  if (!resolvedBase) {
    const anyRemote = git(root, ['for-each-ref', '--format', '%(refname)', `refs/remotes/${remote}`], { timeoutMs: PROBE_TIMEOUT_MS, returnStopped: true });
    if (anyRemote.code !== 0) return { ok: false, reason: anyRemote.stderr.trim() || 'git for-each-ref failed' };
    for (const ref of anyRemote.stdout.split('\n').map(s => s.trim()).filter(Boolean)) excludes.push(ref);
  }
  const revInput = `${[target, ...excludes.map(r => `^${r}`)].join('\n')}\n`;
  const touched: string[] = [];
  // Net merge-base diff against resolvedBase catches merges that discard/revert remote brain edits (e.g. git merge -s ours).
  if (resolvedBase) {
    const netDiff = git(root, ['diff', '--name-only', '--no-renames', '-z', `${resolvedBase}...${target}`], { timeoutMs: 30_000, returnStopped: true });
    if (netDiff.code !== 0) return { ok: false, reason: netDiff.stderr.trim() || 'git diff failed' };
    for (const p of netDiff.stdout.split('\0')) if (p) touched.push(p);
  }
  const commitsRes = git(root, ['rev-list', '--no-merges', '--stdin'], { timeoutMs: 30_000, returnStopped: true, input: revInput });
  if (commitsRes.code !== 0) return { ok: false, reason: commitsRes.stderr.trim() || 'git rev-list failed' };
  if (commitsRes.stdout.trim()) {
    const dt = git(root, ['diff-tree', '--stdin', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', '--root'], { timeoutMs: 30_000, returnStopped: true, input: commitsRes.stdout });
    if (dt.code !== 0) return { ok: false, reason: dt.stderr.trim() || 'git diff-tree failed' };
    for (const p of dt.stdout.split('\0')) if (p) touched.push(p);
  }
  const mergesRes = git(root, ['rev-list', '--merges', '--parents', '--stdin'], { timeoutMs: 30_000, returnStopped: true, input: revInput });
  if (mergesRes.code !== 0) return { ok: false, reason: mergesRes.stderr.trim() || 'git rev-list --merges failed' };
  const mergeLines = mergesRes.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  if (mergeLines.length) {
    const mergeShas = mergeLines.map(line => line.split(' ')[0]!);
    const dt = git(root, ['diff-tree', '--stdin', '-c', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z'], { timeoutMs: 30_000, returnStopped: true, input: `${mergeShas.join('\n')}\n` });
    if (dt.code !== 0) return { ok: false, reason: dt.stderr.trim() || 'git diff-tree -c failed' };
    for (const p of dt.stdout.split('\0')) if (p) touched.push(p);
    // Also diff each unpushed merge against any parent already reachable from an excluded remote ref (catches merge -s ours even when base later advanced).
    // diff-guard-ok: bounded by unpushed local merge commits on the current branch
    for (const line of mergeLines) {
      const [sha, ...parents] = line.split(' ');
      if (!sha) continue;
      for (const parent of parents) {
        let onRemote = false;
        for (const ref of excludes) {
          const anc = git(root, ['merge-base', '--is-ancestor', parent, ref], { timeoutMs: PROBE_TIMEOUT_MS, returnStopped: true });
          if (anc.code === 0) { onRemote = true; break; }
          if (anc.code !== 1) return { ok: false, reason: anc.stderr.trim() || 'git merge-base failed' };
        }
        if (!onRemote) continue;
        const pDiff = git(root, ['diff', '--name-only', '--no-renames', '-z', parent, sha], { timeoutMs: 30_000, returnStopped: true });
        if (pDiff.code !== 0) return { ok: false, reason: pDiff.stderr.trim() || 'git diff merge parent failed' };
        for (const p of pDiff.stdout.split('\0')) if (p) touched.push(p);
      }
    }
  }
  return { ok: true, offending: overlappingProtectedPaths(root, touched, subtrees) };
}

/** Async non-blocking duplicate-origin check for resident server event loops (`gbrain serve`). */
export async function findCanonicalDuplicateOriginAsync(
  candidateRoot: string,
  registered: ReadonlyArray<CanonicalRootCandidate>,
): Promise<DuplicateOriginMatch | null> {
  if (!registered.length) return null;
  const top = canonicalPathOrResolve(candidateRoot);
  const metadata = checkoutGitMetadata(top);
  const canonicals = registered.map(rec => {
    const root = canonicalPathOrResolve(rec.root);
    return { root, source_id: rec.source_id ?? null, meta: checkoutGitMetadata(root) };
  });
  if (canonicals.some(rec => isSameCanonicalCheckout(top, metadata, rec.root, rec.meta))) return null;
  const enclosedSubdirs = !hasSymlinkedDotGit(top) && metadata !== null
    ? canonicals.filter(rec => rec.meta !== null && within(top, rec.root))
    : [];
  if (enclosedSubdirs.length) {
    const topGitDir = await canonicalGitDirAsync(top);
    if (topGitDir) {
      const recGitDirs = await Promise.all(enclosedSubdirs.map(rec => canonicalGitDirAsync(rec.root)));
      if (recGitDirs.some(dir => dir === topGitDir)) return null;
    }
  }
  const origin = await gitOriginUrlAsync(top);
  if (!origin) return null;
  const gitCanonicals = canonicals.filter(rec => rec.meta !== null);
  const origins = await Promise.all(gitCanonicals.map(async rec => ({ rec, origin: await gitOriginUrlAsync(rec.root) })));
  const hit = origins.find(o => o.origin !== null && o.origin === origin);
  if (!hit) return null;
  return { root: hit.rec.root, source_id: hit.rec.source_id, origin, sparse: await isSparseCheckoutAsync(top), linkedWorktree: isLinkedGitWorktree(top) };
}
