import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Splits out of `paths` (relative to `root`) the ones whose absence cannot be established: their lstat failed with
 * something other than ENOENT / ENOTDIR (a folder without read or search permission, a disk error). The directory walk
 * drops such a file and Git reports it deleted, but it may be on disk, so no page is deleted on its account.
 */
export function uncheckablePaths(root: string, paths: Iterable<string>): Map<string, string> {
  const uncheckable = new Map<string, string>();
  for (const path of paths) {
    try { lstatSync(join(root, path)); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      if (code !== 'ENOENT' && code !== 'ENOTDIR') uncheckable.set(path, code);
    }
  }
  return uncheckable;
}

/** The warning a sync prints for the pages it kept because their files could not be checked. */
export function uncheckableWarning(uncheckable: ReadonlyMap<string, string>): string {
  const [path, code] = [...uncheckable][0]!;
  return `\n  WARNING: kept the page(s) of ${uncheckable.size} file(s) that could not be checked (${code}: ${path}${uncheckable.size > 1 ? ', ...' : ''}). ` +
    `A file that cannot be read is not a deleted file. No pages were deleted for them; fix the permission or the disk and sync again.`;
}
