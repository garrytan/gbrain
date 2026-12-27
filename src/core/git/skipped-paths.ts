/** GST-2116, GST-2767: which named paths a commit-push left out, and why, in words an operator can act on. */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { literalPathspecs } from '../git-env.ts';
import { canonicalFilesystemPath, registeredManagedRootRecords } from '../persistence/root-registry.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { git, gitOk } from './git-run.ts';
import { findCanonicalDuplicateOrigin, isSparseCheckout, type BoundedGitRunner } from './remote-origin.ts';

function isDirOnDisk(abs: string): boolean {
  try { return lstatSync(abs).isDirectory(); } catch { return false; }
}

function defaultBoundedGit(root: string): BoundedGitRunner {
  return (args, input) => {
    const r = git(root, args, { timeoutMs: 5_000, returnStopped: true, ...(input !== undefined ? { input } : {}) });
    return r.code === 0 ? r.stdout : null;
  };
}

function fallbackSparseExcluded(root: string, rel: string[], runGit: BoundedGitRunner): string[] {
  const excluded = new Set<string>();
  const listed = runGit(['ls-files', '-v', '-z', '--', ...literalPathspecs(rel)]);
  if (listed) {
    for (const entry of listed.split('\0')) {
      if (/^[sS] /.test(entry)) excluded.add(entry.slice(2));
    }
  }
  const rulesPath = (runGit(['rev-parse', '--git-path', 'info/sparse-checkout']) ?? '').trim();
  if (rulesPath) {
    const absRules = isAbsolute(rulesPath) ? rulesPath : resolve(root, rulesPath);
    try {
      const lines = readFileSync(absRules, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
      const isCone = lines.includes('/*') && lines.includes('!/*/')
        && lines.every(l => l === '/*' || l === '!/*/' || /^\/[^*?!]+\/$/.test(l) || /^!\/(?:[^*?!]+\/)+\*\/$/.test(l));
      if (isCone) {
        const negDirs = new Set(lines.filter(l => /^!\/(?:[^*?!]+\/)+\*\/$/.test(l)).map(l => l.slice(2, -2)));
        const leafPrefixes = lines.filter(l => l.startsWith('/') && l.endsWith('/') && l !== '/*').map(l => l.slice(1)).filter(p => !negDirs.has(p));
        const parentPrefixes = [...negDirs];
        for (const p of rel) {
          const clean = p.replace(/^\/+/, '');
          const probe = isDirOnDisk(join(root, clean)) && !clean.endsWith('/') ? `${clean}/` : clean;
          if (!probe.includes('/')) continue;
          if (leafPrefixes.some(prefix => probe === prefix || probe.startsWith(prefix))) continue;
          const isDirectChildOfParent = parentPrefixes.some(par => probe.startsWith(par) && !probe.slice(par.length).includes('/'));
          if (!isDirectChildOfParent) excluded.add(p);
        }
      }
    } catch { // silent-read-ok: older git without check-rules falls back to ls-files when info/sparse-checkout is absent or unreadable
    }
  }
  return rel.filter(p => excluded.has(p));
}

/**
 * GST-7048: paths in `rel` (repo-relative) that lie outside `root`'s active sparse-checkout
 * rules. Returns [] immediately when `core.sparseCheckout` is not enabled.
 */
export function sparseExcludedPaths(root: string, rel: string[], opts: { runGit?: BoundedGitRunner; assumeSparse?: boolean } = {}): string[] {
  if (!rel.length) return [];
  const run = opts.runGit ?? defaultBoundedGit(root);
  if (!opts.assumeSparse && !isSparseCheckout(root, { runGit: run })) return [];
  const probes = rel.map(p => {
    const clean = p.replace(/^\/+/, '');
    return isDirOnDisk(join(root, clean)) && !clean.endsWith('/') ? `${clean}/` : clean;
  });
  const checked = run(['sparse-checkout', 'check-rules', '-z'], `${probes.join('\0')}\0`);
  if (checked === null) return fallbackSparseExcluded(root, rel, run);
  const included = new Set(checked.split('\0').filter(Boolean));
  return rel.filter((_, i) => !included.has(probes[i]!));
}

function parseStatusPorcelainZPaths(stdout: string): string[] {
  const entries = stdout.split('\0');
  const out: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] ?? '';
    if (entry.length < 4) continue;
    out.push(entry.slice(3));
    if (/^[RC]/.test(entry)) i++;
  }
  return out;
}

function hashRegularFilesBounded(regularFiles: string[], run: BoundedGitRunner, deadline: number): Map<string, string | null> {
  const fileOids = new Map<string, string | null>();
  if (!regularFiles.length) return fileOids;
  const hashed = run(['hash-object', '--', ...regularFiles]);
  const lines = hashed ? hashed.trim().split(/\r?\n/) : [];
  if (lines.length === regularFiles.length) {
    regularFiles.forEach((p, i) => fileOids.set(p, lines[i]?.trim() || null));
    return fileOids;
  }
  // diff-guard-ok: bounded fallback only when a batch hash-object fails (e.g. one vanished/unreadable file) so clean siblings stay accurate
  for (const p of regularFiles) {
    if (Date.now() >= deadline) break;
    fileOids.set(p, run(['hash-object', '--', p])?.trim() || null);
  }
  return fileOids;
}

const SKIP_WORKTREE_BUDGET_MS = 2_000;
const SKIP_WORKTREE_MAX_STAT_PROBES = 4_096;
const SKIP_WORKTREE_MAX_HASH_PROBES = 64;

/**
 * GST-7048: strictly time- and probe-bounded scan for disk-present files hidden by `skip-worktree`
 * (`ls-files -v` `S` entries whose disk bytes differ from HEAD) plus, when `sparse` is enabled,
 * any changed/untracked working-tree paths that lie outside the active sparse-checkout cone.
 * Never performs an unbounded full-repo scan on large multi-hundred-thousand-page brains.
 */
export function readSkipWorktreeDirty(
  root: string,
  opts: { sparse?: boolean; changedPaths?: readonly string[]; max?: number; budgetMs?: number; maxStatProbes?: number; maxHashProbes?: number; runGit?: BoundedGitRunner; onTruncated?: () => void } = {},
): string[] {
  const run = opts.runGit ?? defaultBoundedGit(root);
  const max = opts.max ?? 20;
  const deadline = Date.now() + (opts.budgetMs ?? SKIP_WORKTREE_BUDGET_MS);
  const maxStatProbes = opts.maxStatProbes ?? SKIP_WORKTREE_MAX_STAT_PROBES;
  const maxHashProbes = opts.maxHashProbes ?? SKIP_WORKTREE_MAX_HASH_PROBES;
  const dirty = new Set<string>();
  let truncated = false;
  const sparse = opts.sparse ?? isSparseCheckout(root, { runGit: run });
  if (sparse && dirty.size < max && Date.now() < deadline) {
    const candidates = opts.changedPaths ?? parseStatusPorcelainZPaths(run(['status', '--porcelain', '-z', '--untracked-files=all']) ?? '');
    if (candidates.length > max * 4) truncated = true;
    for (const path of sparseExcludedPaths(root, [...candidates].slice(0, max * 4), { runGit: run, assumeSparse: true })) {
      if (dirty.size >= max) { truncated = true; break; }
      dirty.add(path);
    }
  }
  if (dirty.size < max && Date.now() < deadline) {
    const listed = run(['ls-files', '-v', '-z']);
    if (listed === null) {
      truncated = true;
    } else if (listed) {
      let statProbes = 0;
      const regularFiles: string[] = [];
      const symlinkOids = new Map<string, string | null>();
      for (const entry of listed.split('\0')) {
        if (!/^[sS] /.test(entry)) continue;
        const path = entry.slice(2);
        if (dirty.has(path)) continue;
        if (statProbes >= maxStatProbes || regularFiles.length + symlinkOids.size >= maxHashProbes || Date.now() >= deadline) {
          truncated = true;
          break;
        }
        statProbes++;
        const abs = join(root, path);
        let stat: ReturnType<typeof lstatSync>;
        try { stat = lstatSync(abs); } catch { // silent-read-ok: sparse skip-worktree files absent from disk are expected, not dirty
          continue;
        }
        if (stat.isSymbolicLink()) {
          try {
            const target = Buffer.from(readlinkSync(abs), 'utf8');
            symlinkOids.set(path, createHash('sha1').update(`blob ${target.length}\0`).update(target).digest('hex'));
          } catch { symlinkOids.set(path, null); }
        } else if (stat.isFile()) {
          regularFiles.push(path);
        }
      }
      const probePaths = [...regularFiles, ...symlinkOids.keys()];
      if (probePaths.length) {
        if (Date.now() >= deadline) {
          truncated = true;
        } else {
          const treeOut = run(['ls-tree', '-r', '-z', 'HEAD', '--', ...literalPathspecs(probePaths)]);
          if (treeOut === null) {
            truncated = true;
          } else {
            const committed = new Map<string, string>();
            for (const rec of treeOut.split('\0')) {
              const tab = rec.indexOf('\t');
              if (tab === -1) continue;
              const oid = rec.slice(0, tab).split(' ')[2];
              if (oid) committed.set(rec.slice(tab + 1), oid);
            }
            const fileOids = hashRegularFilesBounded(regularFiles, run, deadline);
            if (fileOids.size < regularFiles.length) truncated = true;
            for (const path of probePaths) {
              if (dirty.size >= max) { truncated = true; break; }
              if (!symlinkOids.has(path) && !fileOids.has(path)) continue;
              const disk = symlinkOids.has(path) ? symlinkOids.get(path)! : (fileOids.get(path) ?? null);
              if (disk === null || disk !== (committed.get(path) ?? null)) dirty.add(path);
            }
          }
        }
      }
    }
  } else if (dirty.size < max) {
    truncated = true;
  }
  if (truncated) opts.onTruncated?.();
  return [...dirty].sort();
}

export interface SkippedPath { path: string; reason: 'assume_unchanged' | 'skip_worktree' | 'sparse_out_of_cone' | 'not_staged' | 'staged_for_removal'; why: string }

export const STAGED_FOR_REMOVAL_WHY = 'the index holds it as staged for removal from Git (as after git rm --cached) while the file stays on disk, and commit-push neither commits that removal nor adds the file back unasked';
export const SPARSE_OUT_OF_CONE_WHY = 'this checkout uses Git sparse-checkout and the path lies outside the active sparse-checkout cone, so git add refuses to stage it';

/** True when a tracked path exists on disk and its bytes (or symlink target) differ from HEAD. */
export function isTrackedPathModifiedVsHead(root: string, path: string): boolean {
  const abs = join(root, path);
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(abs); } catch { return false; }
  if (stat.isDirectory()) return false;
  const hashed = stat.isSymbolicLink()
    ? git(root, ['hash-object', '--stdin'], { input: readlinkSync(abs) })
    : git(root, ['hash-object', '--', path]);
  const disk = hashed.code === 0 ? hashed.stdout.trim() : undefined;
  const committed = git(root, ['rev-parse', '--verify', '--quiet', `HEAD:${path}`]).stdout.trim() || null;
  return disk !== committed;
}

/** Expand directory pathspecs in `specs` that cover any path in `sparse` into explicit `candidates` paths (deduplicated). */
export function expandSparseSpecs(
  specs: readonly string[],
  sparse: ReadonlySet<string>,
  candidates: readonly string[],
  covers: (spec: string, path: string) => boolean,
): string[] {
  if (!sparse.size) return [...specs];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => { if (!seen.has(p)) { seen.add(p); out.push(p); } };
  for (const spec of specs) {
    if ([...sparse].some(p => covers(spec, p))) {
      for (const p of candidates) if (covers(spec, p) && !sparse.has(p)) add(p);
    } else {
      add(spec);
    }
  }
  return out;
}

/** GST-7048: structured `commit_paths_skipped` error when one or more named paths sit outside a sparse-checkout cone. */
export function buildSparseSkippedError(
  root: string,
  skipped: SkippedPath[],
  meta: { list: string; rest: string; committed: string | null; pushed?: string; branch: string; failed?: { code?: string; detail?: string }; dryRun: boolean; docs: string },
): OperationError {
  let peer: ReturnType<typeof findCanonicalDuplicateOrigin> = null;
  try { peer = findCanonicalDuplicateOrigin(root, registeredManagedRootRecords().filter(r => existsSync(r.root))); } catch { // silent-read-ok: unreadable managed-roots registry keeps standalone sparse-checkout refusal intact
  }
  const sparsePaths = skipped.filter(s => s.reason === 'sparse_out_of_cone').map(s => s.path);
  const detail = JSON.stringify({
    ...(meta.dryRun ? { dry_run: true } : {}),
    sparse_checkout: true,
    ...(peer ? { canonical_root: peer.root, ...(peer.source_id ? { canonical_source_id: peer.source_id } : {}) } : {}),
    skipped,
    committed: meta.committed,
    ...(meta.pushed ? { pushed: meta.pushed } : {}),
    branch: meta.branch,
    ...(meta.failed ? { publish: { code: meta.failed.code ?? null, detail: meta.failed.detail ?? null } } : {}),
  });
  const coneDirs = [...new Set(sparsePaths.map(p => {
    const clean = p.replace(/\/+$/, '');
    if (isDirOnDisk(join(root, clean))) return clean;
    const d = dirname(clean);
    return d === '.' ? '' : d;
  }).filter(Boolean))].sort();
  const argv = peer
    ? ['gbrain', 'git', 'commit-push', '--dry-run', '--path', peer.root]
    : coneDirs.length ? ['git', '-C', root, 'sparse-checkout', 'add', '--', ...coneDirs] : ['git', '-C', root, 'sparse-checkout', 'disable'];
  const verifyArgv = peer ? ['gbrain', 'git', 'commit-push', '--dry-run', '--path', peer.root] : ['git', '-C', root, 'sparse-checkout', 'list'];
  const canonicalNote = peer
    ? ' This checkout shares Git origin ' + peer.origin + ' with registered canonical checkout ' + peer.root + (peer.source_id ? ' (' + peer.source_id + ')' : '') + '.'
    : '';
  return opError(
    'commit_paths_skipped',
    'git did not commit ' + skipped.length + ' named path(s) in ' + root + ' because this checkout is a sparse checkout whose active cone excludes them: ' + meta.list + '.' + canonicalNote + ' ' + meta.rest,
    peer
      ? 'Write and commit these paths in the canonical full checkout instead: gbrain git commit-push --path ' + peer.root + ' -m <msg> -- <paths>.'
      : 'Commit from a canonical full checkout of this brain, or with the user\'s agreement expand the sparse-checkout cone (' + argv.join(' ') + ') and rerun the same commit-push.',
    {
      reason: 'sparse_out_of_cone',
      docs: meta.docs,
      detail,
      why: 'In a Git sparse checkout, git add refuses tracked and untracked files written outside the active sparse-checkout cone, so those writes stay local and uncommitted.',
      fix: {
        ask_user: true,
        consent: [],
        actor: 'user',
        requires_exclusive: false,
        argv,
        why: peer
          ? 'Verifies the registered canonical checkout, branch and lock without writing anything.'
          : 'Expands the sparse-checkout cone so Git tracks these paths; confirm with the user before changing the checkout cone.',
        user_message: peer
          ? sparsePaths.slice(0, 10).join(', ') + ' could not be committed in sparse checkout ' + root + ' because they lie outside its sparse-checkout cone. Use registered canonical checkout ' + peer.root + ' instead?'
          : sparsePaths.slice(0, 10).join(', ') + ' lie outside the sparse-checkout cone of ' + root + ', so they were not committed. Expand the sparse-checkout cone or commit from the canonical full checkout?',
        verify: { argv: verifyArgv },
      },
    },
  );
}

/** The files under `rel` the index holds as staged for removal (HEAD has them, the index does not) whose bytes are still on disk. */
export function stagedRemovals(root: string, rel: string[]): string[] {
  if (!rel.length) return [];
  return gitOk(root, ['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=D', '-z', '--', ...literalPathspecs(rel)], 'diff --cached')
    .split('\0').filter(path => { try { return !!path && !lstatSync(join(root, path)).isDirectory(); } catch { return false; } });
}

/** The flagged index entries in `listed` (`ls-files -v`: lower case for assume-unchanged, S for skip-worktree) whose bytes on disk HEAD lacks. A skip-worktree entry absent from disk is a sparse checkout, not a change. */
export function flaggedChanges(root: string, listed: string[], sparseExcluded?: ReadonlySet<string>): SkippedPath[] {
  const changed: SkippedPath[] = [];
  const flagged = listed.filter(entry => /^[a-zS] /.test(entry));
  const gitlinks = new Set(flagged.length
    ? gitOk(root, ['ls-files', '-s', '-z', '--', ...literalPathspecs(flagged.map(line => line.slice(2)))], 'ls-files -s')
      .split('\0').filter(entry => entry.startsWith('160000 ')).map(entry => entry.slice(entry.indexOf('\t') + 1))
    : []);
  for (const line of flagged) {
    const path = line.slice(2);
    if (gitlinks.has(path)) continue;
    const abs = join(root, path);
    const reason = sparseExcluded?.has(path) ? 'sparse_out_of_cone' as const : /^[sS]/.test(line) ? 'skip_worktree' as const : 'assume_unchanged' as const;
    const stat = (() => { try { return lstatSync(abs); } catch { return null; } })();
    if (!stat && (reason === 'skip_worktree' || reason === 'sparse_out_of_cone')) continue;
    const hashed = !stat ? null : stat.isSymbolicLink()
      ? git(root, ['hash-object', '--stdin'], { input: readlinkSync(abs) })
      : git(root, ['hash-object', '--', path]);
    // An entry git cannot hash (a missing required filter, an unreadable file, a directory now) counts as changed, so it is reported, never dropped.
    const disk = hashed && (hashed.code === 0 ? hashed.stdout.trim() : undefined);
    const committed = git(root, ['rev-parse', '--verify', '--quiet', `HEAD:${path}`]).stdout.trim() || null;
    if (disk !== committed) changed.push({ path, reason, why: reason === 'sparse_out_of_cone' ? SPARSE_OUT_OF_CONE_WHY
      : reason === 'skip_worktree'
        ? 'the index entry carries the skip-worktree flag, so git add does not see the edit on disk'
        : 'the index entry carries the assume-unchanged flag, so git add does not see the edit on disk' });
  }
  return changed;
}

/**
 * GST-2116: the named paths whose bytes on disk HEAD still lacks once the commit step is done. `git add -A` stages
 * nothing and exits 0 for a modified entry flagged assume-unchanged or skip-worktree (`ls-files -v`: lower case, or S;
 * `commit --only` may still pick one up beside another path, so the check reads HEAD) and for a file inside an untracked
 * nested repository. A skip-worktree entry absent from disk is a sparse checkout, not a change, and a flagged gitlink
 * is left out (its commit lives in the nested repository, which hash-object cannot read). Ignored files under a named
 * directory are left out as git leaves them; a named ignored file is refused by `git add` itself.
 */
export function unstagedPaths(root: string, rel: string[], listed: string[], dirtyBefore: Map<string, string>, sha: string | null, sparseSkipped: SkippedPath[] = []): SkippedPath[] {
  const sparseFlagged = sparseExcludedPaths(root, listed.filter(l => /^[sS] /.test(l)).map(l => l.slice(2)));
  const sparseSet = new Set([...sparseSkipped.map(s => s.path), ...sparseFlagged]);
  const skipped = new Map<string, SkippedPath>(sparseSkipped.map(s => [s.path, s]));
  for (const s of flaggedChanges(root, listed, sparseSet)) if (!skipped.has(s.path)) skipped.set(s.path, s);
  const notStaged = (path: string, why: string) => { if (!skipped.has(path)) skipped.set(path, { path, reason: 'not_staged', why }); };
  const removed = new Set(stagedRemovals(root, rel));
  for (const path of unindexedFiles(root, rel, listed)) {
    if (skipped.has(path)) continue;
    if (removed.has(path)) { skipped.set(path, { path, reason: 'staged_for_removal', why: STAGED_FOR_REMOVAL_WHY }); continue; }
    const nested = nestedRepositoryOf(root, path);
    notStaged(path, nested ? `it sits inside the nested Git repository ${nested}, so git add stages nothing for it` : 'git add left it out of the index');
  }
  // Only a named directory can hide an unstaged change from the two checks above (a nested repository inside it).
  const dirs = rel.filter(path => { try { return lstatSync(join(root, path)).isDirectory(); } catch { return false; } });
  // Status lists nothing under a directory that sits inside an untracked nested repository.
  for (const path of dirs) {
    const nested = nestedRepositoryOf(root, path);
    if (nested) notStaged(path, `it sits inside the nested Git repository ${nested}, so git add stages nothing under it`);
  }
  // GST-2128: an entry that was clean before the add, or a tracked one this commit carried, is another writer's later change, not a skip.
  const status = directoryStatus(root, dirs);
  const carried = sha && status.size ? committedModes(root, sha) : new Map<string, string>();
  for (const [path, xy] of status) {
    if (xy[1] === ' ' || skipped.has(path) || !dirtyBefore.has(path)) continue;
    if (xy !== '??' && carried.has(path) && carried.get(path) !== '160000') continue;
    notStaged(path, xy === '??' ? 'it is still untracked after the commit' : `it still differs from the last commit after the commit (git status ${xy.trim()})`);
  }
  return [...skipped.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * GST-2767: the directory above `path` (repository-relative) that Git treats as a nested repository, or null. A `.git`
 * entry alone is not one: an empty or broken `.git` left under a source path is ignored by git, which stages and commits
 * the files beneath it, so only a directory that is its own work-tree top level counts.
 */
export function nestedRepositoryOf(root: string, path: string): string | null {
  const parts = path.split('/');
  const own = validGitDir(join(root, '.git'));
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join('/');
    const gitDir = validGitDir(join(root, dir, '.git'));
    if (gitDir && gitDir !== own) return dir;
  }
  return null;
}

/**
 * The git directory a `.git` entry names (a directory, a link to one, or a `gitdir:` file), canonical, when git's own
 * discovery would take it as a repository: HEAD names a ref or an object, and objects/ and refs/ exist. Ownership is never
 * read, as `git add` in the outer repository does not read it, so a nested repository git refuses to open still counts.
 */
export function validGitDir(dotGit: string): string | null {
  try {
    let dir = dotGit;
    if (statSync(dotGit).isFile()) {
      const named = /^gitdir: (.+)$/m.exec(readSmallFile(dotGit));
      if (!named) return null;
      dir = resolve(dirname(dotGit), named[1]!.trim());
    }
    const head = readSmallFile(join(dir, 'HEAD')).trim();
    if (!/^ref: refs\//.test(head) && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) return null;
    const common = existsSync(join(dir, 'commondir')) ? resolve(dir, readSmallFile(join(dir, 'commondir')).trim()) : dir;
    return existsSync(join(common, 'objects')) && existsSync(join(common, 'refs')) ? canonicalFilesystemPath(dir) : null;
  } catch {
    return null;
  }
}

/** A git metadata file's text, refusing anything but a small regular file: a FIFO or device there would block the read under the commit lock. */
function readSmallFile(path: string): string {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 4096) throw new Error(path + ' is not a small regular file');
  return readFileSync(path, 'utf8');
}

/** The `git status` entries under the named paths that are directories, as path (a nested repository keeps its trailing /) to XY code. */
export function directoryStatus(root: string, rel: string[]): Map<string, string> {
  const dirs = rel.filter(path => { try { return lstatSync(join(root, path)).isDirectory(); } catch { return false; } });
  const status = dirs.length ? gitOk(root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', ...literalPathspecs(dirs)], 'status') : '';
  return new Map(status.split('\0').filter(Boolean).map(entry => [entry.slice(3), entry.slice(0, 2)]));
}

/** The paths commit `sha` changed, each with its new mode (160000 for a gitlink, 000000 for a removal). */
export function committedModes(root: string, sha: string): Map<string, string> {
  const fields = gitOk(root, ['diff-tree', '--root', '-r', '--no-renames', '--no-commit-id', '-z', sha], 'diff-tree').split('\0');
  const modes = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i]!.startsWith(':')) modes.set(fields[i + 1]!, fields[i]!.split(' ')[1]!);
  return modes;
}

/** Named paths that are files on disk yet absent from the index (`listed`: `ls-files -v` after `git add -A`), as a file inside a nested repository is. */
export function unindexedFiles(root: string, rel: string[], listed: string[]): string[] {
  const indexed = new Set(listed.map(line => line.slice(2)));
  return rel.filter(path => {
    if (indexed.has(path)) return false;
    try { return !lstatSync(join(root, path)).isDirectory(); } catch { return false; }
  });
}

/**
 * GST-2767: the checkout above `dir` when git refuses `dir` only because a `.git` file in it or above it points at no
 * repository (a leftover from a moved submodule or worktree), and that checkout already tracks files under `dir`; else
 * null. Git itself stages such a folder from the checkout above, so the folder is committed there instead of refused.
 */
export function checkoutBehindStrayGitfile(dir: string): string | null {
  for (let at = canonicalFilesystemPath(dir); dirname(at) !== at; at = dirname(at)) {
    try { if (!lstatSync(join(at, '.git')).isFile()) continue; } catch { continue; }
    const top = git(dirname(at), ['rev-parse', '--show-toplevel']);
    if (top.code !== 0) continue;
    const root = top.stdout.trim();
    const rel = relative(canonicalFilesystemPath(root), canonicalFilesystemPath(dir));
    return git(root, ['ls-files', '--', ...literalPathspecs([rel])]).stdout.trim() ? root : null;
  }
  return null;
}

/**
 * GST-2767: the folder whose own `.git` is the repository `top` reached through a linked `.git` (repo-a/brain/.git ->
 * ../.git). Git then reports the linked folder as the top level and would commit its files at the wrong place in the
 * tree, so the real work tree is the folder that holds that git directory; any other `top` is returned unchanged.
 */
export function worktreeOfGitdir(top: string): string {
  const gitDir = git(top, ['rev-parse', '--absolute-git-dir']);
  if (gitDir.code !== 0) return top;
  const real = canonicalFilesystemPath(gitDir.stdout.trim());
  for (let at = dirname(canonicalFilesystemPath(top)); dirname(at) !== at; at = dirname(at)) {
    if (existsSync(join(at, '.git')) && canonicalFilesystemPath(join(at, '.git')) === real) return at;
  }
  return top;
}

/** The named paths with unresolved merge conflicts in the index; a failed listing throws git_unavailable, never reads as none. */
export function unmergedPaths(root: string, rel: string[]): string[] {
  return [...new Set(gitOk(root, ['ls-files', '-u', '-z', '--', ...literalPathspecs(rel)], 'ls-files -u').split('\0').filter(Boolean).map(l => l.slice(l.indexOf('\t') + 1)))];
}

/**
 * The named paths without those an unresolved merge conflict holds, so a pending-ledger sweep still commits the rest. Asks git in
 * batches of 500 paths; a listing that fails leaves the list whole, so the commit's own check refuses it and the caller's fallback runs.
 */
export function withoutUnmergedPaths(root: string, rel: string[]): string[] {
  const unmerged = new Set<string>();
  try { for (let i = 0; i < rel.length; i += 500) for (const p of unmergedPaths(root, rel.slice(i, i + 500))) unmerged.add(p); } catch { return rel; }
  return rel.filter(p => !unmerged.has(p));
}

/** Refuses, before anything is staged, named paths with unresolved merge conflicts in the index: staging one would commit its markers as resolved. */
export function assertNoUnmergedPaths(root: string, rel: string[]): void {
  const unmerged = unmergedPaths(root, rel);
  if (unmerged.length) {
    const list = `${unmerged.slice(0, 10).join(', ')}${unmerged.length > 10 ? ', ...' : ''}`;
    throw opError('commit_paths_unmerged', `${unmerged.length} named file(s) still have unresolved merge conflicts in the index: ${list}.`,
      `Nothing was staged or committed. Resolve each file first with the user: edit out the conflict markers, keeping the changes from both sides that belong in the file (one side may be a write gbrain made), and mark it resolved with git add -- <file>. Then rerun the commit. git ls-files -u -- <file> prints nothing once it is resolved.`,
      { detail: JSON.stringify({ paths: unmerged }), fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: false,
        argv: ['git', '-C', root, 'diff', '--', ...literalPathspecs(unmerged)],
        why: 'Shows the conflict in each file; committing now would publish the conflict markers as the file content.',
        user_message: `These files still have unresolved merge conflicts (${list}), for example after a merge, rebase or stash pop that stopped on a conflict. Resolve each one keeping the changes from both sides that belong in the file (one side may be a write gbrain made), mark it resolved with git add, then commit again?`,
        verify: { argv: ['git', '-C', root, 'ls-files', '-u', '--', ...literalPathspecs(unmerged)] },
        docs: 'docs/guides/shared-checkout-git.md#outcomes' } });
  }
}
