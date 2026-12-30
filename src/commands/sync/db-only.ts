/** #13034: a classic sync keeps the pages of `storage.db_only` folders when their files leave Git or the disk, as a managed sync does (#7324). */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../../core/git/git-run.ts';
import { serr } from '../../core/console-prefix.ts';
import { sanitizePathForDisplay } from '../../core/sync.ts';

export interface DbOnlySplit<T> { gone: T[]; kept: T[] }

/** Parts what is to be deleted from what stays because it is, or (with an unreadable gbrain.yml) may be, database-only, and names the latter on stderr. */
export function splitDbOnly<T>(items: readonly T[], verdict: (item: T) => boolean | 'unknown', name: (item: T) => string): DbOnlySplit<T> {
  const gone: T[] = [], kept: T[] = [], unknown: T[] = [];
  for (const item of items) {
    const dbOnly = verdict(item);
    (dbOnly === false ? gone : dbOnly === true ? kept : unknown).push(item);
  }
  const named = (list: T[]) => list.slice(0, 5).map(item => sanitizePathForDisplay(name(item))).join(', ') + (list.length > 5 ? `, ... (+${list.length - 5} more)` : '');
  if (kept.length) serr(`  Kept ${kept.length} page(s) of storage.db_only folders whose file is gone: ${named(kept)}.`);
  if (unknown.length) serr(`\n  WARNING: kept ${unknown.length} page(s) whose file is gone: ${named(unknown)}. gbrain.yml can't be read as written, so any of them could be database-only. ` +
    'Fix what `gbrain storage status` names. Then `gbrain sync --full` deletes the pages that are not.');
  return { gone, kept: [...kept, ...unknown] };
}

/**
 * Of the kept `paths`, those that a commit between `from` and `to` changed before they left Git, and whose file is still on
 * disk: no sync has read that text, so the page still has the older one, with the older visibility.
 */
export function editedBeforeLeavingGit(gitRoot: string, from: string, to: string, paths: readonly string[], gitPath: (path: string) => string): string[] {
  const here = paths.filter(path => existsSync(join(gitRoot, gitPath(path))));
  if (!here.length) return [];
  const log = git(gitRoot, ['log', '--format=', '--name-only', '--no-renames', '--diff-filter=d', '-m', '-z', `${from}..${to}`]);
  if (log.code !== 0) return here; // which of them changed isn't known, and an unchanged file imports as nothing new
  const edited = new Set(log.stdout.split('\0').map(name => name.replace(/^\n+/, '')));
  return here.filter(path => edited.has(gitPath(path)));
}
