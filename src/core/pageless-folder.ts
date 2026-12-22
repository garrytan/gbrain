/**
 * #13187: folders gbrain may not open and does not need. An unreadable folder stops a sync so that no page behind it is
 * deleted or unlinked (#12104, #12922). Two kinds can be shown to hold no page, and are skipped with a notice instead:
 * one the system keeps at the root of a volume (ext4's `lost+found` belongs to root), and one Git ignores (a database
 * container's data). Either way Git must have nothing committed or staged inside, and no live page may come from it.
 * Every failed or doubtful check answers "may hold pages".
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import type { UncheckablePath } from '../commands/sync/uncheckable.ts';
import { serr } from './console-prefix.ts';
import type { BrainEngine } from './engine.ts';
import { gitIgnoresDir, operatorIgnores } from './git-ignored-dir.ts';
import { hardenedGitSync, unbornHead } from './hardened-git.ts';
import { sourceGitScope } from './markdown.ts';
import { relativeEscapesRoot } from './path-confine.ts';
import { pathToSlug, sanitizePathForDisplay } from './sync.ts';

const GIT_LIMITS = { timeoutMs: 30_000, maxBytes: 1024 * 1024 };
const LISTING_LIMITS = { timeoutMs: 60_000, maxBytes: 256 * 1024 * 1024 };
const MACOS_VOLUME_FOLDERS = ['.Trashes', '.Spotlight-V100', '.fseventsd', '.DocumentRevisions-V100', '.TemporaryItems'];
const WINDOWS_VOLUME_FOLDERS = ['System Volume Information', '$RECYCLE.BIN'];

export type PagelessReason = 'volume system folder' | 'ignored by Git';

function onVolumeRoot(directory: string): boolean {
  try {
    const real = realpathSync(directory), parent = dirname(real);
    return parent === real || statSync(real).dev !== statSync(parent).dev;
  } catch { return false; }
}
/** Root made the folder; a container that cannot map root shows it as 65534. */
function ownedBySystem(directory: string): boolean {
  try { return [0, 65534].includes(statSync(directory).uid); } catch { return false; }
}
const realVolumeProbe = { root: onVolumeRoot, owned: ownedBySystem, platform: process.platform as string };
let volumeProbe = realVolumeProbe;
/** Test seam: which directories are the root of a mounted volume, which the system owns (all by default), and the platform. Pass null to restore. */
export function _setVolumeRootProbeForTests(root: ((directory: string) => boolean) | null, owned: (directory: string) => boolean = () => true, platform: string = process.platform): void {
  volumeProbe = root ? { root, owned, platform } : realVolumeProbe;
}

const slashed = (path: string) => path.split(sep).join('/').replace(/\/+$/, '');

/**
 * Whether the folder that refused is itself one the system keeps at the root of a volume: its exact name and, except on
 * macOS and Windows, where the owner says nothing, its owner. A folder further down may be a user's own, except another
 * account's part of the Windows recycle bin.
 */
export function isVolumeSystemFolder(root: string, relPath: string): boolean {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- relPath was listed by the caller's own walk below root; the joined path is only stat'ed
  const directory = resolve(root, relPath), parent = dirname(directory), name = basename(directory), { platform } = volumeProbe;
  if (platform === 'win32') {
    if (/^S-1-[\d-]+$/i.test(name) && basename(parent).toUpperCase() === '$RECYCLE.BIN') return volumeProbe.root(dirname(parent));
    return WINDOWS_VOLUME_FOLDERS.some(folder => folder.toLowerCase() === name.toLowerCase()) && volumeProbe.root(parent);
  }
  const byName = platform === 'darwin' && MACOS_VOLUME_FOLDERS.includes(name);
  return (byName || ['lost+found', ...MACOS_VOLUME_FOLDERS, ...WINDOWS_VOLUME_FOLDERS].includes(name) && volumeProbe.owned(directory)) && volumeProbe.root(parent);
}

/**
 * `isVolumeSystemFolder` for a caller that needs proof rather than a likely name: the owner must say so on every platform,
 * and on Windows, where Node reports no owner, nothing does.
 */
export const isProvenSystemFolder = (root: string, relPath: string): boolean =>
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- relPath was listed by the caller's own walk below root; the joined path is only stat'ed
  volumeProbe.platform !== 'win32' && isVolumeSystemFolder(root, relPath) && volumeProbe.owned(resolve(root, relPath));

/** One spelling for a name in any letter case and accent form, wider than Git's own case folding, which knows only ASCII. Three steps, because `ẞ` and `ß` meet only in `ss`. */
const folded = (path: string) => path.replace(/\\/g, '/').normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');

/** Every folded path in the index or HEAD below `root`, or null when Git cannot say; none when `root` is in no Git repository. */
function committedPaths(root: string): string[] | null {
  if (sourceGitScope(root) === null) return [];
  const index = hardenedGitSync(root, ['ls-files', '-z'], LISTING_LIMITS), head = hardenedGitSync(root, ['ls-tree', '-r', '-z', 'HEAD'], LISTING_LIMITS);
  if (!index.ok || !head.ok && !unbornHead(root)) return null;
  const names = (listing: Buffer) => listing.toString('utf8').split('\0').filter(Boolean);
  return [...names(index.stdout), ...(head.ok ? names(head.stdout).map(entry => entry.slice(entry.indexOf('\t') + 1)) : [])].map(folded);
}

/** Whether Git ignores `path` by the repository's own settings, or null when it cannot say. */
function ignoredByGit(root: string, path: string): boolean | null {
  const check = hardenedGitSync(root, ['check-ignore', '--', `./${path}`], GIT_LIMITS);
  return check.ok ? true : check.reason === 'exit' && check.status === 1 ? false : null;
}

/** Whether every reader leaves `path` out: import lists files with the operator's own Git settings, managed discovery without them, and the two can disagree. */
const ignoredByEveryReader = (root: string, path: string) => ignoredByGit(root, path) === true && operatorIgnores(root, `./${path}`);

/** Import walks all of a source that Git ignores itself, by either settings. */
function importReadsIgnoreRules(root: string, scope: string): boolean {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- scope is the source's registered folder; Git only reads its ignore rules
  return ignoredByGit(root, scope) === false && !gitIgnoresDir(resolve(root, scope));
}

/**
 * Why the unreadable `relPath` (slash-separated, below `root`) holds no file gbrain would read as a page, or null when it
 * may. `includeGitignored` is a run that imports ignored files, which leaves only the volume folders; so does a source
 * (`scope`, or `root` itself) that Git ignores, because import then walks all of it. Says nothing about
 * pages already imported from it: a caller with a database asks `entriesThatMayHoldPages`.
 */
export function pagelessReason(root: string, relPath: string, opts: { includeGitignored?: boolean; scope?: string } = {}, committed: () => string[] | null = () => committedPaths(root)): PagelessReason | null {
  const path = slashed(relPath);
  if (!path || path === '.') return null;
  const reason = isVolumeSystemFolder(root, path) ? 'volume system folder'
    : !opts.includeGitignored && ignoredByEveryReader(root, path) && importReadsIgnoreRules(root, opts.scope || '.') ? 'ignored by Git' : null;
  if (!reason) return null;
  const names = committed(), folder = folded(path);
  return names && !names.some(name => name === folder || name.startsWith(`${folder}/`)) ? reason : null;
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

/** Where `sourceRoot` lies below `root` ('' at it), or null when it lies elsewhere. */
function scopeOf(root: string, sourceRoot: string | null): string | null {
  if (!sourceRoot) return null;
  try {
    const path = relative(realpathSync(root), realpathSync(sourceRoot));
    return relativeEscapesRoot(path) ? null : slashed(path);
  } catch { return null; }
}

/** Whether a source's folder on this machine neither holds `root` nor lies in it, so none of its pages came from below `root`. */
function apartFrom(root: string, sourceRoot: string | null): boolean {
  if (!sourceRoot) return false;
  try {
    const here = realpathSync(root), there = realpathSync(sourceRoot);
    return relativeEscapesRoot(relative(here, there)) && relativeEscapesRoot(relative(there, here));
  } catch { return false; }
}

/** `folder` seen from a source at `scope`: '' when it holds the whole source, null when it lies outside. */
function belowScope(folder: string, scope: string): string | null {
  if (scope === '') return folder;
  if (`${scope}/`.startsWith(`${folder}/`)) return '';
  return folder.startsWith(`${scope}/`) ? folder.slice(scope.length + 1) : null;
}

/**
 * How a file below `folder` could have `slug`. 'inside' when the slug names the folder, as `data/note` does. `pathToSlug`
 * drops a name it cannot spell, so `data/📌.md` is `data`, and `📌/topic.md` is `topic`: 'unspelled' then, because a file
 * beside the folder can have that slug too. An image, or a page that names its own slug, keeps spaces and accents, so
 * both spellings of the slug count.
 */
export function slugMayComeFrom(folder: string, slug: string, code = false): 'inside' | 'unspelled' | null {
  const between = code ? '-' : '/', marker = code ? '-x-ts' : '/x';
  const inside = `${between}${pathToSlug(code ? `${folder}/x.ts` : `${folder}/x.md`, undefined, { pageKind: code ? 'code' : 'markdown' })}`;
  const prefix = inside.slice(1, -marker.length), spellings = [slug, pathToSlug(slug)];
  if (prefix !== '' && spellings.some(spelled => spelled.startsWith(`${prefix}${between}`))) return code ? 'unspelled' : 'inside';
  return prefix === '' || spellings.includes(prefix) ? 'unspelled' : null;
}

/** Whether `path`, recorded from one of `roots`, still names a file in `sourceRoot` that this account can see, reached without a symlink. */
function fileStillAt(path: string, roots: string[], sourceRoot: string): boolean {
  return roots.some(root => {
    try {
      const file = join(realpathSync(root), path);
      return !relativeEscapesRoot(relative(realpathSync(sourceRoot), file)) && realpathSync(file) === file && statSync(file).isFile();
    } catch { return false; }
  });
}

/**
 * Which of `folders` (relative to `root`) a live page came from. A slug that names the folder always counts, whatever path
 * the page records: its file may have moved there. For a slug a file beside the folder can have too, the recorded path
 * decides if it gives the page that slug and its file is still there, as `postgres.md` is beside `postgres/`. The path
 * alone proves nothing: `gbrain import 📌/topic.md` records `topic.md`.
 */
async function foldersWithPages(engine: Pick<BrainEngine, 'executeRaw'>, root: string, folders: string[], opts: { sourceId?: string; scope?: string }): Promise<Set<string>> {
  const rows = await engine.executeRaw<{ slug: string; page_kind: string | null; source_id: string; source_path: string | null; local_path: string | null }>(
    `SELECT p.slug, p.page_kind, p.source_id, p.source_path, s.local_path FROM pages p LEFT JOIN sources s ON s.id = p.source_id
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
        bases: bases.filter(Boolean),
      };
    });
  };
  const recordedFrom = (localPath: string | null) => [root, join(root, opts.scope ?? ''), join(root, ...gitScope.map(() => '..')), ...(localPath ? [localPath] : [])];
  // A run without a source writes to `default`, wherever that source's own folder lies.
  const elsewhere = (row: { source_id: string; local_path: string | null }) => opts.sourceId === undefined && row.source_id !== 'default' && apartFrom(root, row.local_path);
  const names = new Map<string, ReturnType<typeof namesFor>>();
  const found = new Set<string>();
  const below = (value: string, parents: string[]) => parents.some(parent => value.startsWith(`${parent}/`));
  for (const row of rows) {
    if (!names.has(row.source_id)) names.set(row.source_id, elsewhere(row) ? [] : namesFor(row.local_path));
    const stored = row.source_path ? [row.source_path, row.source_path.trim()].map(path => normalize(path)) : [], recorded = stored.map(folded), code = row.page_kind === 'code';
    const slugOf = (path: string) => pathToSlug(path, undefined, { pageKind: code ? 'code' : 'markdown' });
    let explained: boolean | undefined;
    const isExplained = () => explained ??= stored.some(path => !isAbsolute(path) && (code || row.page_kind === 'image' || path.endsWith('.md')) && slugOf(path) === pathToSlug(row.slug)
      && fileStillAt(path, recordedFrom(row.local_path), row.local_path && existsSync(row.local_path) && !apartFrom(root, row.local_path) ? row.local_path : join(root, opts.scope ?? '')));
    for (const { folder, wholeSource, paths, bases } of names.get(row.source_id)!) {
      if (wholeSource || recorded.some(path => paths.includes(path) || below(path, paths))
        || bases.some(base => { const how = slugMayComeFrom(base, row.slug, code); return how === 'inside' || how === 'unspelled' && !isExplained(); })) found.add(folder);
    }
  }
  return found;
}

/**
 * The unreadable `entries` (paths relative to `root`) that may hold a page, so the run must stop for them. The others are
 * named once on stderr and dropped. Without `sourceId`, a page of any source counts, unless that source is not `default` and its folder lies elsewhere on this machine. `scope` is the source's folder below
 * `root`, for a caller whose `root` is the repository.
 */
export async function entriesThatMayHoldPages<T extends UncheckablePath>(engine: Partial<Pick<BrainEngine, 'executeRaw'>> | null | undefined, entries: readonly T[],
  opts: { root: string; scope?: string; sourceId?: string; includeGitignored?: boolean }): Promise<T[]> {
  if (typeof engine?.executeRaw !== 'function') return [...entries];
  const root = resolve(opts.root);
  // A folder that lists but refuses its files reports each file; judge their folder once.
  const folderOf = (entry: T) => { const path = slashed(entry.path); return entry.isDir === true || !path.includes('/') ? path : path.slice(0, path.lastIndexOf('/')); };
  let listed: string[] | null | undefined;
  const committed = () => listed === undefined ? listed = committedPaths(root) : listed;
  const reasons = new Map<string, PagelessReason | null>();
  for (const entry of entries) {
    const folder = folderOf(entry);
    if (!reasons.has(folder)) reasons.set(folder, isAccessRefusal(entry.code) && !isAbsolute(folder) ? pagelessReason(root, folder, opts, committed) : null);
  }
  const pageless = new Map([...reasons].filter((entry): entry is [string, PagelessReason] => entry[1] !== null));
  if (pageless.size === 0) return [...entries];
  for (const folder of await foldersWithPages(engine as Pick<BrainEngine, 'executeRaw'>, root, [...pageless.keys()], opts)) pageless.delete(folder);
  noticeSkippedFolders(pageless);
  return entries.filter(entry => !isAccessRefusal(entry.code) || !pageless.has(folderOf(entry)));
}
