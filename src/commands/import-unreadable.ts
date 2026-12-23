/**
 * #12813: the paths a direct `gbrain import` (or a plain-directory sync) could not read. The walk reports them through
 * `onUnreadable`; the per-file loop never sees them, so each one is a failed path of the run. A caller that settles
 * them itself (full Git sync, which keeps its own bookmark) passes its own handler and gets no failures from here.
 */
import { lstatSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { EXPORT_MARKER } from '../core/export-stage.ts';
import { sanitizePathForDisplay } from '../core/sync.ts';
import { isReservedSkillBundlePath } from '../core/skill-reserved-paths.ts';
import { incompleteExportProblem, removeMarkerCommand } from './import-source-refusal.ts';
import { isIgnoredUnreadablePath, type UncheckablePath } from './sync/uncheckable.ts';

/** Folders the system keeps at the root of a volume and lets no other account open (`.Trashes` and the like are pruned as dot folders). */
const VOLUME_SYSTEM_FOLDERS = new Set(['lost+found', 'System Volume Information', '$RECYCLE.BIN']);

function isVolumeRoot(dir: string): boolean {
  // silent-read-ok: a folder that cannot be compared with its parent is not taken for a volume root, so its unreadable folders still fail the run
  try { return dirname(dir) === dir || statSync(dir).dev !== statSync(dirname(dir)).dev; } catch { return false; }
}
/** Owned by root, by root outside this container's user namespace (65534), or on Windows, which reports 0 for every owner. */
function isSystemOwned(dir: string): boolean {
  // silent-read-ok: a folder whose owner cannot be read is taken for the user's, so it still fails the run
  try { return [0, 65534].includes(lstatSync(dir).uid); } catch { return false; }
}
const realProbes = { volumeRoot: isVolumeRoot, systemOwned: isSystemOwned };
let probes = realProbes;
/** Test seam: which folders are the root of a mounted volume, and which belong to the system. Pass null to restore. */
export function _setImportVolumeProbesForTests(override: Partial<typeof realProbes> | null): void { probes = { ...realProbes, ...override }; }

/** A mounted disk's own `lost+found`: made by the system, closed to this account, and never the user's to import. Not when it is itself the import directory. */
export function isVolumeSystemFolder(root: string, entry: UncheckablePath): boolean {
  if (!entry.path || entry.isDir !== true || entry.code !== 'EACCES' && entry.code !== 'EPERM') return false;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- entry.path was listed by the import's own walk below root; the joined path is only stat'ed
  const folder = resolve(root, entry.path);
  return VOLUME_SYSTEM_FOLDERS.has(basename(folder)) && probes.volumeRoot(dirname(folder)) && probes.systemOwned(folder);
}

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
    if (isVolumeSystemFolder(opts.root, entry)) { systemFolders.push(path); return; }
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
