/** Reads a private key file. On its own, because a reader that only needs the bytes shouldn't load the encryption library. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';

export const MAX_KEY_FILE_BYTES = 4096;
const octal = (mode: number): string => (mode & 0o777).toString(8).padStart(4, '0');

export type KeyFileProblem =
  | { problem: 'missing' } | { problem: 'not_regular' } | { problem: 'other_owner' } | { problem: 'unsafe_permissions'; mode: string };

/** Reads a key file only when it is a regular private file of this user. The checks and the read share one descriptor. */
export function readPrivateKeyFile(path: string): Buffer | KeyFileProblem {
  let fd: number;
  try {
    if (lstatSync(path).isSymbolicLink()) return { problem: 'not_regular' };
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
    if (process.getuid && stat.uid !== process.getuid()) return { problem: 'other_owner' };
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) return { problem: 'unsafe_permissions', mode: octal(stat.mode) };
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
