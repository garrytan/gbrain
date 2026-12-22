/**
 * #13187: folders gbrain may not open and does not need. An unreadable folder stops a sync so that no page behind it is
 * deleted or unlinked (#12104, #12922). Two kinds can be shown to hold no page, and are skipped with a notice instead:
 * one the system keeps at the root of a volume (ext4's `lost+found` belongs to root), and one Git ignores (a database
 * container's data). Either way Git must have nothing committed or staged inside, and no live page may come from it.
 * Every failed or doubtful check answers "may hold pages".
 */
import { realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { UncheckablePath } from '../commands/sync/uncheckable.ts';
import { serr } from './console-prefix.ts';
import type { BrainEngine } from './engine.ts';
import { hardenedGitSync, indexMatchesHead } from './hardened-git.ts';
import { sourceGitScope } from './markdown.ts';
import { relativeEscapesRoot } from './path-confine.ts';
import { pathToSlug, sanitizePathForDisplay } from './sync.ts';

const GIT_LIMITS = { timeoutMs: 30_000, maxBytes: 1024 * 1024 };
const VOLUME_SYSTEM_FOLDERS = ['lost+found', 'System Volume Information', '$RECYCLE.BIN', '.Trashes', '.Spotlight-V100', '.fseventsd', '.DocumentRevisions-V100', '.TemporaryItems'];
const VOLUME_SYSTEM_FOLDERS_FOLDED = VOLUME_SYSTEM_FOLDERS.map(name => name.toLowerCase());

export type PagelessReason = 'volume system folder' | 'ignored by Git';

function onVolumeRoot(directory: string): boolean {
  try {
    const parent = dirname(directory);
    return parent === directory || statSync(directory).dev !== statSync(parent).dev;
  } catch { return false; }
}
/** On Linux root made the folder; a container that cannot map root shows it as 65534. Elsewhere the owner says nothing: a macOS volume may ignore ownership, and Windows reports 0. */
function ownedBySystem(directory: string): boolean {
  if (process.platform !== 'linux') return true;
  try { return [0, 65534].includes(statSync(directory).uid); } catch { return false; }
}
let volumeRootProbe = onVolumeRoot, systemOwnerProbe = ownedBySystem;
/** Test seam: which directories count as the root of a mounted volume, and which the system owns (all, when only the first is given). Pass null to restore. */
export function _setVolumeRootProbeForTests(probe: ((directory: string) => boolean) | null, owned: (directory: string) => boolean = () => true): void {
  volumeRootProbe = probe ?? onVolumeRoot;
  systemOwnerProbe = probe ? owned : ownedBySystem;
}

const slashed = (path: string) => path.split(sep).join('/').replace(/\/+$/, '');

/** `exact` also asks for the system's own spelling and owner, so a user's `LOST+FOUND` does not count. */
export function insideVolumeSystemFolder(root: string, relPath: string, exact = false): boolean {
  const names = relPath.split('/');
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- relPath was listed by the caller's own walk below root; the joined path is only stat'ed
  const at = (count: number) => resolve(root, ...names.slice(0, count));
  return names.some((name, i) => VOLUME_SYSTEM_FOLDERS_FOLDED.includes(name.toLowerCase()) && volumeRootProbe(at(i))
    && (!exact || (process.platform === 'win32' || VOLUME_SYSTEM_FOLDERS.includes(name)) && systemOwnerProbe(at(i + 1))));
}

/** Nothing in the index or HEAD lies at or below `relPath`; true too when `root` is in no Git repository. */
function nothingCommitted(root: string, relPath: string): boolean {
  if (sourceGitScope(root) === null) return true;
  const spellings = [...new Set([relPath, relPath.normalize('NFC'), relPath.normalize('NFD')])];
  const pathspecs = spellings.map(path => `:(icase,literal)${path}`);
  const staged = hardenedGitSync(root, ['ls-files', '-z', '--', ...pathspecs], GIT_LIMITS);
  return staged.ok && staged.stdout.length === 0 && indexMatchesHead(root, pathspecs) === true;
}

/** Whether Git ignores `path`, or null when it cannot say. */
function ignoredByGit(root: string, path: string): boolean | null {
  const check = hardenedGitSync(root, ['check-ignore', '--', `./${path}`], GIT_LIMITS);
  return check.ok ? true : check.reason === 'exit' && check.status === 1 ? false : null;
}

/**
 * Why the unreadable `relPath` (slash-separated, below `root`) holds no file gbrain would read as a page, or null when it
 * may. `includeGitignored` is a run that imports ignored files, which leaves only the volume folders; so does a source
 * (`scope`, or `root` itself) that Git ignores, because import then walks all of it. Says nothing about
 * pages already imported from it: a caller with a database asks `entriesThatMayHoldPages`.
 */
export function pagelessReason(root: string, relPath: string, opts: { includeGitignored?: boolean; scope?: string } = {}): PagelessReason | null {
  const path = slashed(relPath);
  if (!path || path === '.') return null;
  const reason = insideVolumeSystemFolder(root, path) ? 'volume system folder'
    : !opts.includeGitignored && ignoredByGit(root, path) === true && ignoredByGit(root, opts.scope || '.') === false ? 'ignored by Git' : null;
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
