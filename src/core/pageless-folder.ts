/**
 * #13187: the one folder gbrain may not open and does not need, the system's own `lost+found` at the root of a volume. An
 * unreadable folder stops a sync so that no page behind it is deleted or unlinked (#12104, #12922); this one is skipped
 * with a notice instead, once Git has nothing committed or staged inside and no live page may come from it. Every failed
 * or doubtful check answers "may hold pages". A folder Git ignores gets no exception: too many ways lead a page out of
 * one, so the operator names it in `sync.exclude`.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import type { UncheckablePath } from '../commands/sync/uncheckable.ts';
import { serr } from './console-prefix.ts';
import type { BrainEngine } from './engine.ts';
import { hardenedGitSync, unbornHead } from './hardened-git.ts';
import { sourceGitScope } from './markdown.ts';
import { sanitizePathForDisplay } from './sync.ts';

const LISTING_LIMITS = { timeoutMs: 60_000, maxBytes: 256 * 1024 * 1024 };

function onVolumeRoot(directory: string): boolean {
  try {
    const real = realpathSync(directory), parent = dirname(real);
    return parent === real || statSync(real).dev !== statSync(parent).dev;
  } catch { return false; }
}
/**
 * `mkfs` makes this folder for root, and on ext2, ext3 and ext4 always as inode 11. A folder root made later, or a disk or
 * folder mounted on the name, has another inode. 65534 stands for every owner this system cannot name, so it can be anyone.
 */
export const isMadeByMkfs = ({ uid, ino }: { uid: number; ino: number }): boolean => process.platform !== 'win32' && uid === 0 && ino === 11;
/** The folder as `mkfs` left it, closed to every other account, so nobody else can keep notes there. */
function closedBySystem(directory: string): boolean {
  try {
    const info = lstatSync(directory);
    return info.isDirectory() && volumeProbe.system(info) && (info.mode & 0o077) === 0 && !volumeProbe.root(directory);
  } catch { return false; }
}
const realVolumeProbe = { root: onVolumeRoot, system: isMadeByMkfs };
let volumeProbe = realVolumeProbe;
/** Test seam: which directories are the root of a mounted volume, and which folders `mkfs` made (all by default). Pass null to restore. */
export function _setVolumeRootProbeForTests(root: ((directory: string) => boolean) | null, system: typeof isMadeByMkfs = () => true): void {
  volumeProbe = root ? { root, system } : realVolumeProbe;
}

/** A name some reader spells differently: gbrain takes a backslash for a slash, and Git and Node replace control characters and broken UTF-8. It could be read as another folder. */
const UNCLEAR_NAME = /[\\\p{Cc}\uFFFD]/u;
const slashed = (path: string) => path.split(sep).join('/').replace(/\/+$/, '');

/**
 * Whether the folder that refused is the system's own `lost+found` at the root of a volume. No other name qualifies: other
 * systems' folders there can belong to a user or let one in, and then hold notes or another brain's checkout.
 */
export function isVolumeSystemFolder(root: string, relPath: string): boolean {
  if (UNCLEAR_NAME.test(slashed(relPath))) return false;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- relPath was listed by the caller's own walk below root; the joined path is only stat'ed
  const directory = resolve(root, relPath);
  return basename(directory) === 'lost+found' && closedBySystem(directory) && volumeProbe.root(dirname(directory));
}

/** One spelling for a name in any letter case and accent form, wider than Git's own case folding, which knows only ASCII. Three steps, because `ẞ` and `ß` meet only in `ss`. */
const folded = (path: string) => path.normalize('NFC').toLowerCase().toUpperCase().toLowerCase().normalize('NFC');

/** Every folded path in the index or HEAD below `root`, or null when Git cannot say; none when `root` is in no Git repository. */
function committedPaths(root: string): string[] | null {
  if (sourceGitScope(root) === null) return [];
  const index = hardenedGitSync(root, ['ls-files', '-z'], LISTING_LIMITS), head = hardenedGitSync(root, ['ls-tree', '-r', '-z', 'HEAD'], LISTING_LIMITS);
  if (!index.ok || !head.ok && !unbornHead(root)) return null;
  const names = (listing: Buffer) => listing.toString('utf8').split('\0').filter(Boolean);
  return [...names(index.stdout), ...(head.ok ? names(head.stdout).map(entry => entry.slice(entry.indexOf('\t') + 1)) : [])].map(folded);
}

/** Whether the unreadable `relPath` (below `root`) is that folder, with nothing in Git. Says nothing about pages already imported from it: a caller with a database asks `entriesThatMayHoldPages`. */
export function isPagelessFolder(root: string, relPath: string): boolean {
  const path = slashed(relPath);
  if (!path || path === '.' || !isVolumeSystemFolder(root, path)) return false;
  const names = committedPaths(root), folder = folded(path);
  return names !== null && !names.some(name => name === folder || name.startsWith(`${folder}/`));
}

export const isAccessRefusal = (code: string | undefined): boolean => code === 'EACCES' || code === 'EPERM';

export function noticeSkippedFolder(path: string): void {
  serr(`[gbrain] skipped a folder this account cannot open, because it holds no pages: ${sanitizePathForDisplay(path)} (volume system folder)`);
}

/** `isPagelessFolder` for a walk without a database: true when the walk may go on without `directory`, after a notice. */
export function skipUnreadablePageless(error: unknown, root: string, directory: string): boolean {
  if (directory === root || !isAccessRefusal((error as NodeJS.ErrnoException | null)?.code)) return false;
  const path = slashed(relative(root, directory));
  if (!isPagelessFolder(root, path)) return false;
  noticeSkippedFolder(path);
  return true;
}

/**
 * Whether a live page may come from a `lost+found`: its recorded path, its slug or its source's own folder names one.
 * Which volume it lies on is not asked, so such a page elsewhere in the source stops the run too.
 */
async function pagesFromLostFound(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string | undefined): Promise<boolean> {
  const rows = await engine.executeRaw(
    `SELECT 1 FROM pages p LEFT JOIN sources s ON s.id = p.source_id
     WHERE p.deleted_at IS NULL AND ($1::text IS NULL OR p.source_id = $1)
       AND (lower(p.source_path) LIKE '%lost+found%' OR lower(s.local_path) LIKE '%lost+found%'
         OR lower(p.slug) ~ '(^|/)lost[+-]?found(/|$)' OR p.page_kind = 'code' AND lower(p.slug) ~ 'lost[+-]?found') LIMIT 1`, [sourceId ?? null]);
  return rows.length > 0;
}

/**
 * The unreadable `entries` (paths relative to `root`) that may hold a page, so the run must stop for them. The others are
 * named on stderr and dropped. Without `sourceId`, a page of any source counts. `scope` is the source's folder below
 * `root`, for a caller whose `root` is the repository.
 */
export async function entriesThatMayHoldPages<T extends UncheckablePath>(engine: Partial<Pick<BrainEngine, 'executeRaw'>> | null | undefined, entries: readonly T[],
  opts: { root: string; scope?: string; sourceId?: string }): Promise<T[]> {
  if (typeof engine?.executeRaw !== 'function') return [...entries];
  const root = resolve(opts.root);
  const pageless = entries.filter(entry => entry.isDir === true && !entry.nameUnsure && isAccessRefusal(entry.code)
    && !`${opts.scope ?? ''}/`.startsWith(`${slashed(entry.path)}/`) && isPagelessFolder(root, entry.path));
  if (pageless.length === 0 || await pagesFromLostFound(engine as Pick<BrainEngine, 'executeRaw'>, opts.sourceId)) return [...entries];
  for (const path of new Set(pageless.map(entry => slashed(entry.path)))) noticeSkippedFolder(path);
  return entries.filter(entry => !pageless.includes(entry));
}
