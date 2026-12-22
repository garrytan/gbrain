/**
 * #12813: the paths a direct `gbrain import` (or a plain-directory sync) could not read. The walk reports them through
 * `onUnreadable`; the per-file loop never sees them, so each one is a failed path of the run. A caller that settles
 * them itself (full Git sync, which keeps its own bookmark) passes its own handler and gets no failures from here.
 */
import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { sanitizePathForDisplay } from '../core/sync.ts';
import { isReservedSkillBundlePath } from '../core/skill-reserved-paths.ts';
import { isIgnoredUnreadablePath, type UncheckablePath } from './sync/uncheckable.ts';

/** Folders the system keeps at the root of a volume and lets no other account open (`.Trashes` and the like are pruned as dot folders). */
const VOLUME_SYSTEM_FOLDERS = new Set(['lost+found', 'System Volume Information', '$RECYCLE.BIN']);

function isVolumeRoot(dir: string): boolean {
  // silent-read-ok: a folder that cannot be compared with its parent is not taken for a volume root, so its unreadable folders still fail the run
  try { return dirname(dir) === dir || statSync(dir).dev !== statSync(dirname(dir)).dev; } catch { return false; }
}
let volumeRootProbe = isVolumeRoot;
/** Test seam: which folders count as the root of a mounted volume. Pass null to restore. */
export function _setImportVolumeRootProbeForTests(probe: ((dir: string) => boolean) | null): void { volumeRootProbe = probe ?? isVolumeRoot; }

/** A mounted disk's own `lost+found`: refused to this account, and never the user's to import. */
function isVolumeSystemFolder(root: string, entry: UncheckablePath): boolean {
  if (entry.isDir !== true || entry.code !== 'EACCES' && entry.code !== 'EPERM') return false;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- entry.path was listed by the import's own walk below root; the joined path is only stat'ed
  return VOLUME_SYSTEM_FOLDERS.has(entry.path.split('/').at(-1)!) && volumeRootProbe(dirname(resolve(root, entry.path)));
}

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
}): UnreadableCollector {
  const failures: UnreadableCollector['failures'] = [];
  const seen = new Set<string>();
  const collect = (entry: UncheckablePath): void => {
    const path = entry.path || '.';
    if (seen.has(path)) return;
    seen.add(path);
    if (isIgnoredUnreadablePath(entry, opts) || isVolumeSystemFolder(opts.root, entry) || opts.heldPaths?.has(path) || opts.managed && isReservedSkillBundlePath(path)) return;
    failures.push({ path, error: `${entry.isDir ? 'folder' : 'path'} cannot be read (${entry.code}); nothing under it was imported` });
  };
  return {
    onUnreadable: opts.onUnreadable ?? collect,
    failures,
    report: () => {
      for (const { path, error } of failures.slice(0, 20)) console.error(`  Warning: skipped ${sanitizePathForDisplay(path)}: ${error}`);
      if (failures.length > 20) console.error(`  Warning: skipped ${failures.length - 20} more path(s) that cannot be read`);
      if (failures.length > 0) console.error('  Fix: restore read access to the path(s) above, then run the same command again.');
      return failures.length;
    },
  };
}
