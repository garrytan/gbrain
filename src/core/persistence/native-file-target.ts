import { lstatSync, readdirSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { OperationError, opError } from '../ops/contract.ts';
import { catalogueError } from '../error-catalogue.ts';

/** The longest file or directory name, in bytes, the supported file systems store (NAME_MAX). */
const NATIVE_NAME_MAX_BYTES = 255;

/**
 * A name the file system cannot store (over NAME_MAX bytes, or ENAMETOOLONG):
 * the slug is the problem, so it is a caller error with the move as its fix,
 * never a storage failure an agent retries.
 */
export function fileNameTooLong(): OperationError {
  return opError('invalid_params', 'The canonical file name is longer than the file system allows.',
    'Write the page under a slug whose segments are at most 240 bytes each (put_page refuses new longer ones and names one), then delete_page the old slug.',
    { detail: 'file_name_too_long', why: `A slug segment becomes a file or directory name, and file systems store at most ${NATIVE_NAME_MAX_BYTES} bytes per name.` });
}

export type DeleteTargetResolution =
  | { path: string; absentOverlong: false }
  | { path: null; absentOverlong: true };

function walkNativeFileTarget(
  root: string,
  target: string,
  opts: { code?: string; allowAbsentOverlong: boolean; maxNameBytes?: number },
): DeleteTargetResolution {
  const maxNameBytes = opts.maxNameBytes ?? NATIVE_NAME_MAX_BYTES;
  const unsafe = () => new OperationError(opts.code ?? 'source_changed', 'The canonical file target has no unambiguous native identity.',
    'Reconcile the recorded file path with the registered worktree before retrying publication.');
  const inaccessible = () => new OperationError(opts.code ?? 'storage_error', 'The canonical file target cannot be accessed as a regular file.',
    'Repair the filesystem obstruction or permissions before submitting a new publication request.');
  try {
    const localRoot = resolve(root);
    const path = relative(localRoot, resolve(target));
    if (!path || isAbsolute(path) || path.split(sep).includes('..')) throw unsafe();
    const physicalRoot = realpathSync(localRoot);
    const rootInfo = statSync(physicalRoot, { bigint: true });
    if (!rootInfo.isDirectory()) throw unsafe();
    const segments = path.split(sep);
    const hasOverlongSegment = segments.some(segment => Buffer.byteLength(segment) > maxNameBytes);
    if (hasOverlongSegment && !opts.allowAbsentOverlong) throw fileNameTooLong();
    const names: string[] = [];
    let parent = physicalRoot;
    let absent = false;
    let hitNameTooLong = false;
    for (let i = 0; i < segments.length; i++) {
      const name = segments[i];
      let info: BigIntStats;
      try { info = lstatSync(join(parent, name), { bigint: true }); }
      catch (error) {
        const errCode = (error as NodeJS.ErrnoException).code;
        if (errCode === 'ENAMETOOLONG') {
          if (!opts.allowAbsentOverlong || Buffer.byteLength(name) <= maxNameBytes) throw fileNameTooLong();
          // Confirm the overlong entry does not exist in the already-verified parent directory
          // (handles APFS multibyte names >255 UTF-8 bytes when full path also exceeds PATH_MAX).
          let dirEntries: string[];
          try { dirEntries = readdirSync(parent); } catch { throw fileNameTooLong(); }
          const normLower = name.normalize('NFC').toLowerCase();
          if (dirEntries.some(entry => Buffer.byteLength(entry) > maxNameBytes || entry === name || entry.normalize('NFC').toLowerCase() === normLower)) throw fileNameTooLong();
          absent = true;
          hitNameTooLong = true;
          break;
        }
        if (errCode !== 'ENOENT') throw error;
        absent = true;
        names.push(...segments.slice(i));
        break;
      }
      if (info.isSymbolicLink()) throw unsafe();
      if (i < segments.length - 1 ? !info.isDirectory() : !info.isFile()) throw inaccessible();
      const entries = readdirSync(parent);
      let actual = name;
      if (!entries.includes(name)) {
        if (!info.ino) throw unsafe();
        const matches = entries.filter(entry => {
          const candidate = lstatSync(join(parent, entry), { bigint: true });
          return candidate.dev === info.dev && candidate.ino === info.ino && candidate.mode === info.mode;
        });
        if (matches.length !== 1) throw unsafe();
        actual = matches[0];
      }
      names.push(actual);
      parent = join(parent, actual);
    }
    const current = statSync(localRoot, { bigint: true });
    if (realpathSync(localRoot) !== physicalRoot || current.dev !== rootInfo.dev || current.ino !== rootInfo.ino
      || current.birthtimeNs !== rootInfo.birthtimeNs) throw unsafe();
    if (hasOverlongSegment || hitNameTooLong) {
      if (!absent) throw fileNameTooLong();
      return { path: null, absentOverlong: true };
    }
    return { path: join(localRoot, ...names), absentOverlong: false };
  } catch (error) {
    if (error instanceof OperationError) throw error;
    throw inaccessible();
  }
}

export function nativeFileTarget(root: string, target: string, code?: string): string {
  const resolved = walkNativeFileTarget(root, target, { code, allowAbsentOverlong: false });
  return resolved.path!;
}

/**
 * #11404: Resolve a delete/purge target while preserving every confinement check
 * of nativeFileTarget. Returns `{ path: null, absentOverlong: true }` only when
 * a path segment exceeds NAME_MAX (or lstat hits ENAMETOOLONG), every existing
 * ancestor inside `root` is strictly confined with no symlinks, and the file is
 * provably absent on disk. Any existing overlong file (e.g. an undeleted APFS
 * file), symlink, escape, or non-ENOENT filesystem error still fails closed.
 */
export function resolveNativeFileTargetForDelete(
  root: string,
  target: string,
  code?: string,
  opts?: { maxNameBytes?: number },
): DeleteTargetResolution {
  return walkNativeFileTarget(root, target, { code, allowAbsentOverlong: true, maxNameBytes: opts?.maxNameBytes });
}

/**
 * Resolve a delete/purge target against both the worktree binding root and the
 * source's subdirectory root, returning the normalized source-relative path when
 * an overlong file is confirmed absent on disk.
 */
export function resolveDeleteFileTarget(
  bindingRoot: string,
  sourceRoot: string,
  target: string,
  opts?: { maxNameBytes?: number },
): { path: string; absentOverlong: false } | { path: null; absentOverlong: true; relPath: string } {
  const resolved = resolveNativeFileTargetForDelete(bindingRoot, target, undefined, opts);
  if (!resolved.absentOverlong) return resolved;
  const resolvedSourceRoot = resolve(sourceRoot);
  if (resolvedSourceRoot !== resolve(bindingRoot)) {
    const sourceResolved = resolveNativeFileTargetForDelete(resolvedSourceRoot, target, undefined, opts);
    if (!sourceResolved.absentOverlong) throw fileNameTooLong();
  }
  const rel = relative(resolvedSourceRoot, resolve(target));
  if (!rel || isAbsolute(rel) || rel.split(sep).includes('..')) {
    throw new OperationError('source_changed', 'The canonical file target is outside its registered source.',
      'Reconcile the recorded file path with the registered worktree before retrying publication.');
  }
  return { path: null, absentOverlong: true, relPath: rel.split(sep).join('/') };
}

export async function resolvePreparedFileTarget(
  bindingRoot: string,
  sourceRoot: string,
  target: string,
  deleteAbsentOverlong?: { checkHeadAbsent?: () => Promise<boolean>; onAbsentOverlong?: (relPath: string, verifyStillAbsent: () => Promise<boolean>) => void },
): Promise<string | null> {
  if (!deleteAbsentOverlong) return nativeFileTarget(bindingRoot, target);
  const resolved = resolveDeleteFileTarget(bindingRoot, sourceRoot, target);
  if (!resolved.absentOverlong) return resolved.path;
  if (deleteAbsentOverlong.checkHeadAbsent && !(await deleteAbsentOverlong.checkHeadAbsent())) throw fileNameTooLong();
  const verifyStillAbsent = async (): Promise<boolean> => {
    try {
      const recheck = resolveDeleteFileTarget(bindingRoot, sourceRoot, target);
      if (!recheck.absentOverlong) return false;
      if (deleteAbsentOverlong.checkHeadAbsent && !(await deleteAbsentOverlong.checkHeadAbsent())) return false;
      return true;
    // silent-read-ok: fail-closed publication recheck returns false so purge refuses on any error
    } catch { return false; }
  };
  deleteAbsentOverlong.onAbsentOverlong?.(resolved.relPath, verifyStillAbsent);
  return null;
}

/**
 * #5032: `:` is not a legal NTFS file-name character (Windows reads it as an
 * alternate data stream), so a page whose canonical file name would contain
 * one has no file on Windows. Refused rather than mangled; database-only
 * writes of the same slug are unaffected.
 */
export function colonSlugWindowsRefusal(slug: string, sourceId: string): OperationError {
  return catalogueError('colon_slug_windows_write_through',
    `Page ${slug} has a ':' in its file name, which Windows cannot store.`,
    `Use a slug without ':' (for example ${slug.replaceAll(':', '-')}), or write ${slug} from a macOS or Linux host that owns source ${sourceId}.`);
}

/** #5032: true when this process is on Windows and the relative file target contains `:`. */
export function isWindowsColonTarget(relativeTarget: string): boolean {
  return process.platform === 'win32' && relativeTarget.includes(':');
}
