/**
 * #13187: folders gbrain may not open and does not need. An unreadable folder stops a sync so that no page behind it is
 * deleted or unlinked (#12104, #12922). Two kinds can be shown to hold no page, and are skipped with a notice instead:
 * one the system keeps at the root of a volume (ext4's `lost+found` belongs to root), and one Git ignores (a database
 * container's data). Either way Git must have nothing committed or staged inside, and no live page may come from it.
 * Every failed or doubtful check answers "may hold pages".
 */
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { UncheckablePath } from '../commands/sync/uncheckable.ts';
import { serr } from './console-prefix.ts';
import type { BrainEngine } from './engine.ts';
import { hardenedGitSync, unbornHead } from './hardened-git.ts';
import { sourceGitScope } from './markdown.ts';
import { relativeEscapesRoot } from './path-confine.ts';
import { pathToSlug, sanitizePathForDisplay } from './sync.ts';

const GIT_LIMITS = { timeoutMs: 30_000, maxBytes: 1024 * 1024 };
const VOLUME_SYSTEM_FOLDERS = new Set(['lost+found', 'system volume information', '$recycle.bin', '.trashes', '.spotlight-v100',
  '.fseventsd', '.documentrevisions-v100', '.temporaryitems']);

export type PagelessReason = 'volume system folder' | 'ignored by Git';

function onVolumeRoot(directory: string): boolean {
  try {
    const parent = dirname(directory);
    return parent === directory || statSync(directory).dev !== statSync(parent).dev;
  } catch { return false; }
}
let volumeRootProbe = onVolumeRoot;
/** Test seam: which directories count as the root of a mounted volume. Pass null to restore. */
export function _setVolumeRootProbeForTests(probe: ((directory: string) => boolean) | null): void { volumeRootProbe = probe ?? onVolumeRoot; }

function otherAccountsFolder(directory: string): boolean {
  try {
    if (process.getuid === undefined || statSync(directory).uid === process.getuid()) return false;
    accessSync(directory, constants.X_OK);
    return false;
  } catch (error) { return isAccessRefusal((error as NodeJS.ErrnoException).code); }
}
let otherAccountsFolderProbe = otherAccountsFolder;
/** Test seam: which directories belong to another account and cannot be entered. Pass null to restore. */
export function _setOtherAccountsFolderProbeForTests(probe: ((directory: string) => boolean) | null): void { otherAccountsFolderProbe = probe ?? otherAccountsFolder; }

const slashed = (path: string) => path.split(sep).join('/').replace(/\/+$/, '');

function insideVolumeSystemFolder(root: string, relPath: string): boolean {
  const names = relPath.split('/');
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- relPath was listed by the caller's own walk below root; the joined path is only stat'ed
  return names.some((name, i) => VOLUME_SYSTEM_FOLDERS.has(name.toLowerCase()) && volumeRootProbe(resolve(root, ...names.slice(0, i))));
}

/** Nothing in the index or HEAD lies at or below `relPath`; true too when `root` is in no Git repository. */
function nothingCommitted(root: string, relPath: string): boolean {
  if (sourceGitScope(root) === null) return true;
  const spellings = [...new Set([relPath, relPath.normalize('NFC'), relPath.normalize('NFD')])];
  const staged = hardenedGitSync(root, ['ls-files', '-z', '--', ...spellings.map(path => `:(icase,literal)${path}`)], GIT_LIMITS);
  if (!staged.ok || staged.stdout.length > 0) return false;
  const head = hardenedGitSync(root, ['ls-tree', '-r', '-z', 'HEAD', '--', ...spellings], GIT_LIMITS);
  return head.ok ? head.stdout.length === 0 : unbornHead(root);
}

/**
 * Why the unreadable `relPath` (slash-separated, below `root`) holds no file gbrain would read as a page, or null when it
 * may. `includeGitignored` is a run that imports ignored files, which leaves only the volume folders. Says nothing about
 * pages already imported from it: a caller with a database asks `entriesThatMayHoldPages`.
 */
export function pagelessReason(root: string, relPath: string, opts: { includeGitignored?: boolean } = {}): PagelessReason | null {
  const path = slashed(relPath);
  if (!path || path === '.') return null;
  const reason = insideVolumeSystemFolder(root, path) ? 'volume system folder'
    : !opts.includeGitignored && hardenedGitSync(root, ['check-ignore', '--', `./${path}`], GIT_LIMITS).ok ? 'ignored by Git' : null;
  return reason && nothingCommitted(root, path) ? reason : null;
}

export const isAccessRefusal = (code: string | undefined): boolean => code === 'EACCES' || code === 'EPERM';

export function noticeSkippedFolders(skipped: ReadonlyMap<string, PagelessReason>): void {
  if (skipped.size === 0) return;
  const shown = [...skipped].slice(0, 20).map(([path, reason]) => `${sanitizePathForDisplay(path)} (${reason})`).join(', ');
  serr(`[gbrain] skipped ${skipped.size} folder(s) this account cannot open, because they hold no pages: ${shown}${skipped.size > 20 ? `, ... (+${skipped.size - 20} more)` : ''}`);
}

/** `pagelessReason` for a walk without a database: true when the walk may go on without `directory`, after a notice. */
export function skipUnreadablePageless(error: unknown, root: string, directory: string): boolean {
  if (directory === root || !isAccessRefusal((error as NodeJS.ErrnoException | null)?.code)) return false;
  const path = slashed(relative(root, directory));
  const reason = pagelessReason(root, path);
  if (reason) noticeSkippedFolders(new Map([[path, reason]]));
  return reason !== null;
}

/**
 * `skipUnreadablePageless` for the scan that looks for another brain's root below `root`. Git says nothing about those
 * records, so an ignored folder is skipped only when it belongs to another account and this one cannot enter it: no brain
 * of this account can have, or gain, a root in there while that holds.
 */
export function skipUnreadableOwnershipFolder(error: unknown, root: string, directory: string): boolean {
  if (directory === root || !isAccessRefusal((error as NodeJS.ErrnoException | null)?.code)) return false;
  if (!insideVolumeSystemFolder(root, slashed(relative(root, directory))) && !otherAccountsFolderProbe(directory)) return false;
  return skipUnreadablePageless(error, root, directory);
}

const folded = (path: string) => path.replace(/\\/g, '/').normalize('NFC').toLowerCase();

/** Where `sourceRoot` lies below `root` ('' at it), or null when it lies elsewhere. */
function scopeOf(root: string, sourceRoot: string | null): string | null {
  if (!sourceRoot) return null;
  try {
    const path = relative(realpathSync(root), realpathSync(sourceRoot));
    return relativeEscapesRoot(path) ? null : slashed(path);
  } catch { return null; }
}

/** `folder` seen from a source at `scope`: '' when it holds the whole source, null when it lies outside. */
function belowScope(folder: string, scope: string): string | null {
  if (scope === '') return folder;
  if (`${scope}/`.startsWith(`${folder}/`)) return '';
  return folder.startsWith(`${scope}/`) ? folder.slice(scope.length + 1) : null;
}

/** Which of `folders` (relative to `root`) a live page came from, by its recorded path or its slug. */
async function foldersWithPages(engine: Pick<BrainEngine, 'executeRaw'>, root: string, folders: string[], opts: { sourceId?: string; scope?: string }): Promise<Set<string>> {
  const rows = await engine.executeRaw<{ slug: string; source_path: string | null; local_path: string | null }>(
    `SELECT p.slug, p.source_path, s.local_path FROM pages p LEFT JOIN sources s ON s.id = p.source_id
     WHERE p.deleted_at IS NULL AND ($1::text IS NULL OR p.source_id = $1)`, [opts.sourceId ?? null]);
  const gitScope = sourceGitScope(root) ?? [];
  // A page records its path, and takes its slug, from the source root, or from the Git root when the source is a folder of the repository.
  const namesFor = (localPath: string | null) => {
    const scopes = [opts.scope, scopeOf(root, localPath)].filter((scope): scope is string => scope != null);
    return folders.map(folder => {
      const fromSource = scopes.map(scope => belowScope(folder, scope)).filter((path): path is string => path !== null);
      const bases = [folder, [...gitScope, folder].join('/'), ...fromSource];
      return {
        folder, wholeSource: fromSource.includes(''),
        paths: [...gitScope.map((_, i) => [...gitScope.slice(i), folder].join('/')), ...bases, join(root, folder)].map(folded),
        slugs: bases.filter(Boolean).map(path => pathToSlug(`${path}/x.md`).replace(/\/x$/, '')),
      };
    });
  };
  const names = new Map<string | null, ReturnType<typeof namesFor>>();
  const found = new Set<string>();
  const within = (value: string, parents: string[]) => parents.some(parent => value === parent || value.startsWith(`${parent}/`));
  for (const row of rows) {
    if (!names.has(row.local_path)) names.set(row.local_path, namesFor(row.local_path));
    const path = row.source_path ? folded(row.source_path.trim()) : null;
    for (const { folder, wholeSource, paths, slugs } of names.get(row.local_path)!) {
      if (wholeSource || within(row.slug, slugs) || path !== null && within(path, paths)) found.add(folder);
    }
  }
  return found;
}

/**
 * The unreadable `entries` (paths relative to `root`) that may hold a page, so the run must stop for them. The others are
 * named once on stderr and dropped. Without `sourceId`, a page of any source counts. `scope` is the source's folder below
 * `root`, for a caller whose `root` is the repository.
 */
export async function entriesThatMayHoldPages<T extends UncheckablePath>(engine: Partial<Pick<BrainEngine, 'executeRaw'>> | null | undefined, entries: readonly T[],
  opts: { root: string; scope?: string; sourceId?: string; includeGitignored?: boolean }): Promise<T[]> {
  if (typeof engine?.executeRaw !== 'function') return [...entries];
  const root = resolve(opts.root);
  // A folder that lists but refuses its files reports each file; judge their folder once.
  const folderOf = (entry: T) => { const path = slashed(entry.path); return entry.isDir === true || !path.includes('/') ? path : path.slice(0, path.lastIndexOf('/')); };
  const reasons = new Map<string, PagelessReason | null>();
  for (const entry of entries) {
    const folder = folderOf(entry);
    if (!reasons.has(folder)) reasons.set(folder, isAccessRefusal(entry.code) && !isAbsolute(folder) ? pagelessReason(root, folder, opts) : null);
  }
  const pageless = new Map([...reasons].filter((entry): entry is [string, PagelessReason] => entry[1] !== null));
  if (pageless.size === 0) return [...entries];
  for (const folder of await foldersWithPages(engine as Pick<BrainEngine, 'executeRaw'>, root, [...pageless.keys()], opts)) pageless.delete(folder);
  noticeSkippedFolders(pageless);
  return entries.filter(entry => !isAccessRefusal(entry.code) || !pageless.has(folderOf(entry)));
}
