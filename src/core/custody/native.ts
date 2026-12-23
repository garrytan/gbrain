/**
 * The file that a program reads a credential from. Every rule is checked again on every use, through one open descriptor,
 * and on every step of the way to it: nothing that another user could have put there counts as the owner's credential.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { checkContent, maxBytesOf } from './content.ts';
import { isInside, nativePath, resolveReal } from './destination.ts';
import type { InvalidReason } from './document.ts';
import { isCustodyError } from './errors.ts';
import { isPlainPath } from './policy.ts';
import { shellPath } from './shown.ts';
import type { CredentialType } from './types.ts';

/** Places that never hold a credential for programs: gbrain's own folders, keys, brain sources and what ordinary backups copy in clear. */
export interface ReservedPlaces { folders: readonly string[]; files: readonly string[] }
export type NativeFile =
  | { state: 'ready'; path: string; bytes: Buffer; stat: BigIntStats }
  | { state: 'missing' }
  | { state: 'invalid'; reason: InvalidReason; /** The file or folder to repair. */ at: string };

/** What the owner does about a native file that can't be used. */
export function repairNative(reason: InvalidReason, at: string): string {
  const path = shellPath(at);
  switch (reason) {
    case 'unsafe_permissions': return `Nobody else may read the file or write to a folder above it: chmod 0600 for the file, chmod go-w for a folder. The one to look at is ${path}, and it has to belong to you.`;
    case 'unsafe_path': return `${path} has to be one regular file, with no link to it and no other name.`;
    case 'reserved_path': return `${path} is in a place that gbrain, a backup or a brain folder uses. Keep the file somewhere else, such as ~/.ssh or ~/.config, and store it again with that path.`;
    case 'wrong_content': return `${path} does not hold this type of credential.`;
    case 'too_large': return `${path} is larger than this type of credential can be.`;
    case 'settings_unreadable': return `The settings in ${path} cannot be read, so gbrain does not know whether this file is in a place that it uses. Run gbrain doctor to see what is wrong with them.`;
    default: return 'Run gbrain custody status for this name.';
  }
}

let trustedAbove: string | null = null;
/** Test homes are in the system's temporary folder, which everybody may write to. Nothing above this folder is looked at. */
export function __trustFoldersAboveForTest(folder: string | null): void { trustedAbove = folder; }

const statOrNull = (path: string): BigIntStats | null => lstatSync(path, { bigint: true, throwIfNoEntry: false }) ?? null;
const invalid = (reason: InvalidReason, at: string): NativeFile => ({ state: 'invalid', reason, at });

/** The first folder or link on the way to a place, through every link, that another user could change. */
function openStep(path: string): string | null {
  const way = path.replace(/(?<=.)\/+$/, ''); // a slash at the end would hide a link
  if (way === trustedAbove) return null;
  const above = dirname(way), open = above === way ? null : openStep(above);
  if (open !== null) return open;
  const stat = lstatSync(way);
  if (stat.uid !== 0 && stat.uid !== process.geteuid?.()) return way;
  // Not `join`: it drops a `..` behind a link, which the system follows from where the link leads.
  if (stat.isSymbolicLink()) { const to = readlinkSync(way); return openStep(to.startsWith('/') ? to : `${above}/${to}`); }
  return (stat.mode & 0o022) === 0 ? null : way;
}

function ruleBroken(stat: BigIntStats): InvalidReason | null {
  if (!stat.isFile() || stat.nlink !== 1n) return 'unsafe_path';
  return stat.uid !== BigInt(process.geteuid?.() ?? -1) || (stat.mode & 0o077n) !== 0n ? 'unsafe_permissions' : null;
}

/** Looks at the file without changing it. A file that breaks a rule before it is opened is never opened. */
export function readNative(described: string, type: CredentialType, remote: string | null, reserved: ReservedPlaces): NativeFile {
  if (!isPlainPath(described)) return invalid('unsafe_path', described);
  const named = nativePath(described);
  try {
    const path = join(resolveReal(dirname(named)), basename(named));
    if (/^\/(?:dev|proc|sys)(?:\/|$)/.test(path) || reserved.folders.some(folder => isInside(path, folder))) return invalid('reserved_path', path);
    const stat = statOrNull(path);
    for (const file of reserved.files) {
      const other = resolveReal(file) === path ? stat : statOrNull(file);
      if (resolveReal(file) === path || stat && other && stat.dev === other.dev && stat.ino === other.ino) return invalid('reserved_path', path);
    }
    if (!stat) return { state: 'missing' };
    const broken = ruleBroken(stat);
    if (broken) return invalid(broken, path);
    const folder = openStep(dirname(named));
    if (folder !== null) return invalid('unsafe_permissions', folder);
    if (stat.size > BigInt(maxBytesOf(type))) return invalid('too_large', path);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) return invalid('unsafe_path', path);
      const now = ruleBroken(opened);
      if (now) return invalid(now, path);
      const room = Buffer.alloc(maxBytesOf(type) + 1);
      let size = 0;
      for (let got = 1; got > 0 && size < room.length; size += got) got = readSync(fd, room, size, room.length - size, size);
      if (size > maxBytesOf(type)) return invalid('too_large', path);
      const bytes = room.subarray(0, size);
      try { checkContent(type, bytes, remote); } catch (error) { if (isCustodyError(error)) return invalid('wrong_content', path); throw error; }
      return { state: 'ready', path, bytes, stat: opened };
    } finally { closeSync(fd); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { state: 'missing' };
    if (typeof code === 'string') return invalid(code === 'ELOOP' ? 'unsafe_path' : 'unsafe_permissions', named);
    throw error;
  }
}
