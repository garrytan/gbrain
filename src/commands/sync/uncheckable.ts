/**
 * Fail-closed verification before sync deletes a page (#12104).
 *
 * Only `ENOENT` and `ENOTDIR` prove a backing file is genuinely gone from disk.
 * Any other `lstat` / `readdir` error (`EACCES`, `EIO`, `EPERM`, `ELOOP`, etc.)
 * means sync could not verify absence and must preserve the live page and emit
 * a clear warning naming the errno and path.
 */
import { lstatSync, type Stats } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { relativeEscapesRoot } from '../../core/path-confine.ts';
import type { SyncManifest } from '../../core/sync.ts';

export interface UncheckablePath {
  /** Path relative to the caller's root (forward-slash normalized). */
  path: string;
  /** POSIX errno code (e.g. 'EACCES', 'EIO', 'EPERM', or 'PRESENT' / 'UNKNOWN'). */
  code: string;
  /** Underlying error message for diagnostics. */
  message: string;
  /** True when the unreadable entry is a directory (e.g. readdirSync EACCES on chmod 111/000). */
  isDir?: boolean;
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
 * Returns `null` when deletion is confirmed (`ENOENT`/`ENOTDIR`, or replaced by
 * a non-regular file), or an `UncheckablePath` when the page must be preserved.
 */
export function probeUncheckablePath(
  root: string,
  relPath: string,
  unreadableDirs?: ReadonlyArray<UncheckablePath>,
  opts?: { preserveExistingFile?: boolean },
): UncheckablePath | null {
  const norm = normalizeSlash(relPath);
  const matchedDir = matchUnreadableDir(norm, unreadableDirs);
  if (matchedDir) {
    return { path: norm, code: matchedDir.code, message: matchedDir.message };
  }
  const fullPath = lexicalPathUnderRoot(root, norm);
  if (!fullPath) return null;
  try {
    const st = _lstatProbe(fullPath);
    if (opts?.preserveExistingFile && st.isFile() && !st.isSymbolicLink()) {
      return {
        path: norm,
        code: 'PRESENT',
        message: 'file is still present on disk (unreadable ancestor directory or skipped during walk)',
      };
    }
    return null;
  } catch (err) {
    if (isConfirmedMissingError(err)) return null;
    return { path: norm, code: errnoCodeOf(err), message: errorMessageOf(err) };
  }
}

/**
 * Filter a working-tree manifest so paths Git reported deleted (or renamed away)
 * only because their directory could not be read (`EACCES`/`EIO`) are removed
 * from `deleted`/`renamed` and returned in `uncheckable`.
 */
export function filterUncheckableWorkingTreeManifest(
  repoPath: string,
  manifest: SyncManifest,
): { manifest: SyncManifest; uncheckable: UncheckablePath[] } {
  const uncheckable: UncheckablePath[] = [];
  const keptDeleted: string[] = [];
  for (const p of manifest.deleted) {
    const bad = probeUncheckablePath(repoPath, p, undefined, { preserveExistingFile: true });
    if (bad) uncheckable.push(bad);
    else keptDeleted.push(p);
  }

  const keptRenamed: SyncManifest['renamed'] = [];
  const extraAdded: string[] = [];
  for (const r of manifest.renamed) {
    const bad = probeUncheckablePath(repoPath, r.from, undefined, { preserveExistingFile: true });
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

/** Format a clear operator warning naming errno code(s) and unreadable path(s). */
export function formatUncheckableWarning(
  uncheckable: ReadonlyArray<UncheckablePath>,
  mode: 'full sync' | 'working-tree sync',
): string {
  const sample = uncheckable
    .slice(0, 20)
    .map(u => `${u.code}: ${u.path}`)
    .join(', ');
  const more = uncheckable.length > 20 ? `, ... (+${uncheckable.length - 20} more)` : '';
  return (
    `\n  WARNING: kept ${uncheckable.length} live page(s) during ${mode} because their files could not be checked on disk (${sample}${more}). ` +
    `Only ENOENT/ENOTDIR proves a file was removed. No pages were deleted for them; restore directory/file permissions or disk access and sync again.`
  );
}
