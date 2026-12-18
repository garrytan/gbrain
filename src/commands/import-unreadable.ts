/**
 * Paths a direct `gbrain import` cannot read. The import walk reports a folder it cannot list and a path it cannot
 * lstat through `onUnreadable` (#12104), but only full sync passed a handler: a direct import dropped them, so importing
 * a tree with an unreadable folder reported a clean run (exit 0, `success`, and on a git checkout `sync.last_commit`
 * moved past files it never read). When the caller passes no handler, `runImport` now counts each such path as a failed
 * path of the run, as it counts a file that fails to import.
 */
import { join, relative } from 'path';
import { sanitizePathForDisplay } from '../core/sync.ts';
import { isPrunedUnreadableDir, type UncheckablePath } from './sync/uncheckable.ts';

interface UnreadableOpts {
  /** The caller's own handler (full sync holds its anchor on these paths); when set, nothing is collected here. */
  onUnreadable?: (entry: UncheckablePath) => void;
  slugRoot?: string;
  includeHidden?: string[];
}

/** The handler for one import walk, and `record`, which turns each path it collected into a failed path of the run. */
export function unreadablePaths(dir: string, opts: UnreadableOpts) {
  const found: UncheckablePath[] = [];
  const onUnreadable = opts.onUnreadable ?? ((entry: UncheckablePath) => {
    // A folder the walk prunes anyway is not part of the import, as full sync skips it.
    if (entry.isDir === true && isPrunedUnreadableDir(entry.path, opts.includeHidden)) return;
    found.push(entry);
  });
  /** Warns about each path, adds it to `failures` and calls `onFailed` once per path. */
  const record = (failures: Array<{ path: string; error: string }>, onFailed: () => void): void => {
    for (const u of found) {
      const rel = u.path || '.';
      const path = opts.slugRoot ? relative(opts.slugRoot, join(dir, rel)) : rel;
      const error = `cannot be read (${u.code})`;
      console.error(`  Warning: skipped ${sanitizePathForDisplay(path)}: ${error}`);
      failures.push({ path, error });
      onFailed();
    }
  };
  return { onUnreadable, record };
}
