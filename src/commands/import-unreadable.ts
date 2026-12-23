/**
 * #12813: the paths a direct `gbrain import` (or a plain-directory sync) could not read. The walk reports them through
 * `onUnreadable`; the per-file loop never sees them, so each one is a failed path of the run. A caller that settles
 * them itself (full Git sync, which keeps its own bookmark) passes its own handler and gets no failures from here.
 */
import { EXPORT_MARKER } from '../core/export-stage.ts';
import { isAccessRefusal, isVolumeSystemFolder } from '../core/pageless-folder.ts';
import { sanitizePathForDisplay } from '../core/sync.ts';
import { isReservedSkillBundlePath } from '../core/skill-reserved-paths.ts';
import { incompleteExportProblem, removeMarkerCommand } from './import-source-refusal.ts';
import { isIgnoredUnreadablePath, type UncheckablePath } from './sync/uncheckable.ts';

/** A mounted disk's own `lost+found` (`isVolumeSystemFolder` says which), never the user's to import. Not when it is itself the import directory. */
export const isUnimportableSystemFolder = (root: string, entry: UncheckablePath): boolean =>
  entry.path !== '' && entry.isDir === true && isAccessRefusal(entry.code) && isVolumeSystemFolder(root, entry.path);

export const unreadableError = (entry: UncheckablePath): string =>
  entry.isDir ? `folder cannot be read (${entry.code}); files in it may be missing from this import` : `path cannot be read (${entry.code}); it was not imported`;

export const systemFolderNote = (path: string): string =>
  `  Note: passed over ${sanitizePathForDisplay(path)}: the system keeps that folder on the disk, and this account cannot open it.`;

export interface UnreadableCollector {
  onUnreadable: (entry: UncheckablePath) => void;
  /** One failure per unreadable path; `path` is relative to the import directory (`.` for the directory itself). */
  failures: Array<{ path: string; error: string }>;
  /** Prints the failures and returns how many there are. */
  report(): number;
}

export function collectUnreadablePaths(opts: {
  /** The import directory the reported paths are relative to. */
  root: string;
  onUnreadable?: (entry: UncheckablePath) => void;
  exclude?: string[];
  includeHidden?: string[];
  heldPaths?: Pick<ReadonlySet<string>, 'has'>;
  /** A managed import leaves reserved skill paths out of the run, readable or not. */
  managed: boolean;
  /**
   * #12504: the folder of a source that has synced before. A stopped export or restore in it does not keep the source's
   * own new notes out, but it is a failed path, so no run passes the unfinished files off as a whole sync.
   */
  syncedBefore?: boolean;
}): UnreadableCollector {
  const failures: UnreadableCollector['failures'] = [];
  const unfinished = opts.syncedBefore ? incompleteExportProblem(opts.root) : null;
  if (unfinished) failures.push({ path: EXPORT_MARKER, error: unfinished.unreadable ? `cannot be read (${unfinished.unreadable}), so files an export or restore did not write may be missing`
    : 'an export or restore into this folder stopped before it finished, so files it did not write are missing' });
  const systemFolders: string[] = [];
  const seen = new Set<string>();
  const collect = (entry: UncheckablePath): void => {
    const path = entry.path || '.';
    if (seen.has(path)) return;
    seen.add(path);
    if (isIgnoredUnreadablePath(entry, opts) || opts.heldPaths?.has(path) || opts.managed && isReservedSkillBundlePath(path)) return;
    if (isUnimportableSystemFolder(opts.root, entry)) { systemFolders.push(path); return; }
    failures.push({ path, error: unreadableError(entry) });
  };
  return {
    onUnreadable: opts.onUnreadable ?? collect,
    failures,
    report: () => {
      for (const path of systemFolders) console.error(systemFolderNote(path));
      for (const { path, error } of failures.slice(0, 20)) console.error(`  Warning: skipped ${sanitizePathForDisplay(path)}: ${error}`);
      if (failures.length > 20) console.error(`  Warning: skipped ${failures.length - 20} more path(s) that cannot be read`);
      if (unfinished && !unfinished.unreadable) console.error(`  Fix: if this folder should hold a whole export, run gbrain export again into a fresh, empty directory and sync that one. If it is your own folder of notes, remove the status file the stopped export or restore left behind (your notes stay), then sync again:\n    ${removeMarkerCommand(unfinished.marker)}`);
      if (failures.length > (unfinished && !unfinished.unreadable ? 1 : 0)) console.error('  Fix: restore read access to the path(s) above, then run the same command again.');
      return failures.length;
    },
  };
}
