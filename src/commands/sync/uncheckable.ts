/**
 * Fail-closed verification before sync deletes a page (#12104).
 *
 * Only `ENOENT` and `ENOTDIR` prove a backing file is genuinely gone from disk.
 * Any other `lstat` / `readdir` / `access` error (`EACCES`, `EIO`, `EPERM`,
 * `ELOOP`, etc.) means sync could not verify absence and must preserve the live
 * page and emit a clear warning naming the errno and path.
 */
import { accessSync, constants, lstatSync, readdirSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { relativeEscapesRoot } from '../../core/path-confine.ts';
import { isPathPruned, matchesAnyGlob, sanitizePathForDisplay, type SyncManifest } from '../../core/sync.ts';
import { removableVolumeUncheckableHint } from '../../core/macos-removable-volume.ts';
import { hostMacOsVolumeProbe } from '../macos-removable-volume-host.ts';

export interface UncheckablePath {
  /** Path relative to the caller's root (forward-slash normalized). */
  path: string;
  /** POSIX errno code (e.g. 'EACCES', 'EIO', 'EPERM', 'UNKNOWN'). */
  code: string;
  /** Underlying error message for diagnostics. */
  message: string;
  /** True when the unreadable entry is a directory (e.g. readdirSync EACCES on chmod 111/000). */
  isDir?: boolean;
  /** True when `path` may spell another folder: Git's name for it has a backslash, which is a slash here, or a `?`, which Git prints for a control character. */
  nameUnsure?: boolean;
}

export type UncheckableLstatProbe = (fullPath: string) => Stats;

let _lstatProbe: UncheckableLstatProbe = (p) => lstatSync(p);

/** Test seam (R2-clean, no mock.module) to inject EACCES/EIO deterministically. Pass null to restore. */
export function _setUncheckableLstatForTests(fn: UncheckableLstatProbe | null): void {
  _lstatProbe = fn ?? ((p) => lstatSync(p));
}

/** Only ENOENT and ENOTDIR prove that a path is genuinely absent from disk. */
export function isConfirmedMissingError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function errnoCodeOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && code.length > 0 ? code : 'UNKNOWN';
}

export function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Lexical containment check before calling `lstatSync`: rejects empty, absolute,
 * and `..`-escaping paths without requiring the target to exist or be readable
 * (unlike `realpathSync`, which fails on `ENOENT` and `EACCES`).
 */
export function lexicalPathUnderRoot(root: string, relPath: string): string | null {
  if (!relPath || isAbsolute(relPath)) return null;
  const resolvedRoot = resolve(root);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- checked immediately via relativeEscapesRoot against resolvedRoot before any filesystem call
  const candidate = resolve(resolvedRoot, relPath);
  const rel = relative(resolvedRoot, candidate);
  if (!rel || relativeEscapesRoot(rel)) return null;
  return candidate;
}

function normalizeSlash(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * True when an unreadable directory is pruned by gbrain's walker rules
 * (`PRUNE_DIR_NAMES`, `OWNED_FOLDER_ROOT`, `*.raw`, or hidden/retired dirs
 * when `includeHidden` is unset). Stays fail-closed on dot/retired dirs when
 * `includeHidden` is non-empty because an unreadable child could match it.
 */
export function isPrunedUnreadableDir(relDir: string, includeHidden?: string[]): boolean {
  const norm = normalizeSlash(relDir);
  if (!norm || norm === '.') return false;
  if (includeHidden && includeHidden.length > 0) return isPathPruned(norm, ['**']);
  return isPathPruned(norm);
}

// True only when an exclude matcher excludes the entire subtree beneath `dir`
// at arbitrary depth and segment length (e.g. `dir/**`, `dir/**/*`, `**/dir/**`,
// `**`), keeping shallow, fixed-depth, or partial-subtree globs (`dir/*`,
// `dir/*/**`, `dir/*/*`, `*/*/*`, `dir/**/?`, `dir/**/??`, `dir/**/*.md`)
// fail-closed because eligible files inside `dir` remain syncable.
export function isSubtreeExcludedDir(dir: string, excluded: (path: string) => boolean): boolean {
  const norm = normalizeSlash(dir);
  if (!norm || norm === '.') return false;
  const a1 = '\u0000';
  const a2 = '\u0000\u0000';
  const b2 = '\u0001\u0001';
  return (
    excluded(`${norm}/${a1}`) &&
    excluded(`${norm}/${a2}`) &&
    excluded(`${norm}/${b2}`) &&
    excluded(`${norm}/${a1}/${a1}`) &&
    excluded(`${norm}/${a2}/${a2}`) &&
    excluded(`${norm}/${a2}/${a2}/${a2}`) &&
    excluded(`${norm}/${`${a2}/`.repeat(16)}${a2}`)
  );
}

/** True when the walk would have left an unreadable path out anyway: a pruned folder, or one `exclude` covers. */
export function isIgnoredUnreadablePath(entry: UncheckablePath, opts: { exclude?: string[]; includeHidden?: string[] }): boolean {
  if (entry.isDir === true && isPrunedUnreadableDir(entry.path, opts.includeHidden)) return true;
  if (!opts.exclude?.length) return false;
  return entry.isDir === true
    ? isSubtreeExcludedDir(entry.path, path => matchesAnyGlob(path, opts.exclude!))
    : matchesAnyGlob(entry.path, opts.exclude);
}

/** Match `relPath` against any directory whose listing failed during the walk (e.g. chmod 111). */
export function matchUnreadableDir(
  relPath: string,
  unreadableDirs?: ReadonlyArray<UncheckablePath>,
): UncheckablePath | null {
  if (!unreadableDirs || unreadableDirs.length === 0) return null;
  const norm = normalizeSlash(relPath);
  for (const entry of unreadableDirs) {
    if (!entry.isDir) continue;
    const dir = normalizeSlash(entry.path);
    if (dir === '' || dir === '.' || norm === dir || norm.startsWith(`${dir}/`)) {
      return entry;
    }
  }
  return null;
}

/**
 * Verify whether a candidate deleted path is genuinely absent from disk.
 * Returns `null` when deletion is confirmed (`ENOENT`/`ENOTDIR`, symlinked
 * ancestor or file, or readable gitignored/untracked file), or an
 * `UncheckablePath` when a permission/IO error prevented checking absence.
 */
export function probeUncheckablePath(
  root: string,
  relPath: string,
  unreadableDirs?: ReadonlyArray<UncheckablePath>,
): UncheckablePath | null {
  const norm = normalizeSlash(relPath);
  const matchedDir = matchUnreadableDir(norm, unreadableDirs);
  if (matchedDir) {
    return { path: norm, code: matchedDir.code, message: matchedDir.message };
  }
  const fullPath = lexicalPathUnderRoot(root, norm);
  if (!fullPath) return null;
  const resolvedRoot = resolve(root);
  const relParts = relative(resolvedRoot, fullPath).split(sep).filter(Boolean);
  const ancestorDirs: string[] = [resolvedRoot];

  // Walk intermediate directory components first so symlinks are never followed out of root.
  let cur = resolvedRoot;
  for (let i = 0; i < relParts.length - 1; i++) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- components derived from relative(resolvedRoot, lexicalPathUnderRoot(root, norm))
    cur = join(cur, relParts[i]!);
    try {
      const ancStat = _lstatProbe(cur);
      if (ancStat.isSymbolicLink()) return null;
      ancestorDirs.push(cur);
    } catch (err) {
      if (isConfirmedMissingError(err)) return null;
      return { path: norm, code: errnoCodeOf(err), message: errorMessageOf(err) };
    }
  }

  try {
    const st = _lstatProbe(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    // File exists on disk: only preserve as uncheckable if an ancestor directory is unreadable
    // (e.g. chmod 111 execute-only dir where lstat succeeds but readdir fails). Readable
    // gitignored or `git rm --cached` files in normal directories return null and reconcile cleanly.
    for (const dir of ancestorDirs) {
      try {
        accessSync(dir, constants.R_OK);
      } catch (err) {
        if (!isConfirmedMissingError(err)) {
          return { path: norm, code: errnoCodeOf(err), message: errorMessageOf(err) };
        }
      }
    }
    return null;
  } catch (err) {
    if (isConfirmedMissingError(err)) return null;
    return { path: norm, code: errnoCodeOf(err), message: errorMessageOf(err) };
  }
}

const GIT_UNREADABLE_DIR_RE = /^warning:\s+could not open directory '(.+)':\s*(.*)$/is;
const GIT_UNREADABLE_DIR_START_RE = /^warning:\s+could not open directory '/i;

/**
 * Parse `git ls-files --others` stderr warnings (run with `LC_ALL=C`) for
 * unreadable directories (e.g. `chmod 111` / `chmod 000` dirs containing
 * untracked files where git exits 0 after printing a warning).
 *
 * When `scopePrefix` (relative to `repoRoot`, e.g. `'docs'`) is supplied,
 * probes happen under `repoRoot` and emitted paths are relativized to the scope
 * (enclosing ancestors / root map to `''`; unrelated sibling dirs are ignored).
 */
export function parseGitUnreadableDirs(repoRoot: string, stderr: string, scopePrefix = ''): UncheckablePath[] {
  if (!stderr) return [];
  const normScope = normalizeSlash(scopePrefix);
  const seen = new Map<string, UncheckablePath | null>();
  const out: UncheckablePath[] = [];
  const lines = stderr.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let rawLine = lines[i]!;
    // A line break in the folder's name spreads its warning over more lines.
    if (GIT_UNREADABLE_DIR_START_RE.test(rawLine)) while (!GIT_UNREADABLE_DIR_RE.test(rawLine) && i + 1 < lines.length) rawLine += `\n${lines[++i]!}`;
    const match = GIT_UNREADABLE_DIR_RE.exec(rawLine.trim());
    if (!match) continue;
    const rawDir = match[1]!.replace(/\\/g, '/').replace(/\/+$/, '');
    const isRootDir = rawDir === '' || rawDir === '.';
    const norm = isRootDir ? '.' : normalizeSlash(rawDir);
    if (!norm) continue;
    let emitted = norm;
    if (normScope) {
      if (isRootDir || norm === normScope || normScope.startsWith(`${norm}/`)) {
        emitted = '';
      } else if (norm.startsWith(`${normScope}/`)) {
        emitted = norm.slice(normScope.length + 1);
      } else {
        continue;
      }
    }
    const nameUnsure = sep === '/' && /[\\?\uFFFD]/.test(match[1]!);
    if (nameUnsure ? seen.get(emitted)?.nameUnsure : seen.has(emitted)) continue;
    if (nameUnsure) {
      const unsure = { path: emitted, code: 'EACCES', message: match[2] || rawLine.trim(), isDir: true, nameUnsure };
      seen.set(emitted, unsure);
      out.push(unsure);
      continue;
    }
    seen.set(emitted, null);
    const fullDir = isRootDir ? resolve(repoRoot) : lexicalPathUnderRoot(repoRoot, norm);
    let code = 'EACCES';
    let message = match[2] || rawLine.trim();
    if (fullDir) {
      try {
        readdirSync(fullDir);
        // Directory became readable between git and probe — skip stale warning.
        continue;
      } catch (err) {
        if (isConfirmedMissingError(err)) continue;
        code = errnoCodeOf(err);
        message = errorMessageOf(err);
      }
    }
    out.push({ path: emitted, code, message, isDir: true });
  }
  return out;
}

/**
 * Filter a working-tree manifest so paths Git reported deleted (or renamed away)
 * only because their directory could not be read (`EACCES`/`EIO`) are removed
 * from `deleted`/`renamed` and returned in `uncheckable`.
 */
export function filterUncheckableWorkingTreeManifest(
  repoPath: string,
  manifest: SyncManifest,
  unreadableDirs?: ReadonlyArray<UncheckablePath>,
): { manifest: SyncManifest; uncheckable: UncheckablePath[] } {
  const uncheckable: UncheckablePath[] = [];
  const keptDeleted: string[] = [];
  for (const p of manifest.deleted) {
    const bad = probeUncheckablePath(repoPath, p, unreadableDirs);
    if (bad) uncheckable.push(bad);
    else keptDeleted.push(p);
  }

  const keptRenamed: SyncManifest['renamed'] = [];
  const extraAdded: string[] = [];
  for (const r of manifest.renamed) {
    const bad = probeUncheckablePath(repoPath, r.from, unreadableDirs);
    if (bad) {
      uncheckable.push(bad);
      extraAdded.push(r.to);
    } else {
      keptRenamed.push(r);
    }
  }

  if (uncheckable.length === 0) {
    return { manifest, uncheckable };
  }

  const added = extraAdded.length > 0
    ? [...new Set([...manifest.added, ...extraAdded])]
    : manifest.added;
  return {
    manifest: { ...manifest, added, deleted: keptDeleted, renamed: keptRenamed },
    uncheckable,
  };
}

/** The other way out for a folder without notes, such as a disk's own or a database's: leave it out of the sync. Patterns are matched from the source's folder, `scope` below the paths' root. A name the setting would read as a pattern or a list gets no example. */
export function excludeFolderHint(unreadable: ReadonlyArray<UncheckablePath>, scope = ''): string {
  const below = scope ? `${scope}/` : '';
  const folder = unreadable.find(entry => entry.isDir && !entry.nameUnsure && entry.path && entry.path !== '.' && entry.path.startsWith(below));
  if (!folder) return '';
  const path = folder.path.slice(below.length), literal = path === sanitizePathForDisplay(path) && path === path.trim() && !/[*?,\\]/.test(path);
  return ` If a folder holds no notes, add it to the sync.exclude config instead${literal ? `, for example ${path}/**` : ''}.`;
}

/** Format a clear operator warning naming errno code(s) and unreadable path(s). */
export function formatUncheckableWarning(
  uncheckable: ReadonlyArray<UncheckablePath>,
  mode: 'full sync' | 'working-tree sync',
  rootPath?: string,
  scope = '',
): string {
  const sample = uncheckable
    .slice(0, 20)
    .map(u => `${u.code}: ${sanitizePathForDisplay(u.path)}`)
    .join(', ');
  const more = uncheckable.length > 20 ? `, ... (+${uncheckable.length - 20} more)` : '';
  const macHint = removableVolumeUncheckableHint(rootPath, uncheckable, hostMacOsVolumeProbe());
  return (
    `\n  WARNING: kept ${uncheckable.length} live page(s) during ${mode} because their files could not be checked on disk (${sample}${more}). ` +
    `Only ENOENT/ENOTDIR proves a file was removed. No pages were deleted for them; restore directory/file permissions or disk access and sync again.${excludeFolderHint(uncheckable, scope)}${macHint}`
  );
}
