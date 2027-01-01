/** Reads a private key file. On its own, because a reader that only needs the bytes shouldn't load the encryption library. */
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';

export const MAX_KEY_FILE_BYTES = 4096;
const octal = (mode: number): string => (mode & 0o777).toString(8).padStart(4, '0');

export type KeyFileProblem =
  | { problem: 'missing' } | { problem: 'not_regular' } | { problem: 'other_owner' } | { problem: 'unsafe_permissions'; mode: string };

export interface Mount { /** What is mounted there. */ from: string; at: string; kind: string; options: string }
/** The kind and options of the mount that holds a folder. The last one at the longest path is the one on top. */
export function mountOf(path: string, table: string): Mount | null {
  let best: Mount | null = null;
  for (const line of table.split('\n')) {
    const [from, raw, kind, options] = line.split(' ');
    if (!from || !raw || !kind) continue;
    const at = raw.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
    if ((path === at || path.startsWith(at === '/' ? '/' : `${at}/`)) && at.length >= (best?.at.length ?? 0)) best = { from, at, kind, options: options ?? '' };
  }
  return best;
}

let readOnly: ((path: string) => boolean) | null = null;
export function __setReadOnlyDiskForTest(is: ((path: string) => boolean) | null): void { readOnly = is; }
/** A file on a disk that is mounted read-only, as hosts do with their secret files. Nobody in here can write or change it, or the folder it is in. */
export function onReadOnlyDisk(path: string): boolean {
  if (readOnly) return readOnly(path);
  try { accessSync(path, constants.W_OK); return false; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Linux looks at the file's own permissions first when only the mount is read-only and not the disk below it.
    if (code !== 'EACCES' || process.platform !== 'linux') return code === 'EROFS';
  }
  try { return mountOf(realpathSync(path), readFileSync('/proc/self/mounts', 'utf8'))?.options.split(',').includes('ro') ?? false; } catch { return false; } // silent-read-ok: what can't be checked doesn't count as read-only
}

/**
 * Reads a key file only when it is a regular private file of this user. The checks and the read share one descriptor.
 * On a read-only disk the host decides the owner, the mode and whether the name is a link, and a program in here can change none of them.
 */
export function readPrivateKeyFile(path: string): Buffer | KeyFileProblem {
  let fd: number;
  const hosts = onReadOnlyDisk(path);
  try {
    if (!hosts && lstatSync(path).isSymbolicLink()) return { problem: 'not_regular' };
    fd = openSync(path, constants.O_RDONLY | (hosts ? 0 : constants.O_NOFOLLOW) | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { problem: 'missing' };
    if (code === 'ELOOP') return { problem: 'not_regular' };
    if (code === 'EACCES') return { problem: 'other_owner' };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_KEY_FILE_BYTES) return { problem: 'not_regular' };
    if (process.getuid && stat.uid !== process.getuid() && !(hosts && stat.uid === 0)) return { problem: 'other_owner' };
    if (!hosts && process.platform !== 'win32' && (stat.mode & 0o077) !== 0) return { problem: 'unsafe_permissions', mode: octal(stat.mode) };
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
