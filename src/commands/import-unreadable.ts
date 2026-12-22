/**
 * #12813: the paths a direct `gbrain import` (or a plain-directory sync) could not read. The walk reports them through
 * `onUnreadable`; the per-file loop never sees them, so each one is a failed path of the run. A caller that settles
 * them itself (full Git sync, which keeps its own bookmark) passes its own handler and gets no failures from here.
 */
import { sanitizePathForDisplay } from '../core/sync.ts';
import { isReservedSkillBundlePath } from '../core/skill-reserved-paths.ts';
import { isIgnoredUnreadablePath, type UncheckablePath } from './sync/uncheckable.ts';

export interface UnreadableCollector {
  onUnreadable: (entry: UncheckablePath) => void;
  /** One failure per unreadable path; `path` is relative to the import directory (`.` for the directory itself). */
  failures: Array<{ path: string; error: string }>;
  /** Prints the failures and returns how many there are. */
  report(): number;
}

export function collectUnreadablePaths(opts: {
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
    if (isIgnoredUnreadablePath(entry, opts) || opts.heldPaths?.has(path) || opts.managed && isReservedSkillBundlePath(path)) return;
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
