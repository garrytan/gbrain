/**
 * Whether a disk really keeps a file to its owner. A mode of 0600 means nothing on a disk that has no permissions, so this
 * is tried with an empty file before any key or readable secret is written there. The file has a name for a moment only.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { custodyError } from './errors.ts';
import { dropMade, markFrom } from './made.ts';

type Problem = 'other_owner' | 'modes_ignored' | 'owners_ignored' | 'shared_by_list' | 'decided_elsewhere' | 'windows' | 'unknown';
let forced: Problem | null = null;
export function __setOwnerOnlyForTest(problem: Problem | null): void { forced = problem; }

/** Windows, or the server, decides who can read there. The mode that is shown is then only a translation, or a note beside the file. */
const TRANSLATED = new Set(['cifs', 'smb3', 'smbfs', 'afpfs', 'webdav', 'drvfs', '9p', 'virtiofs', 'fakeowner', 'osxfs', 'vboxsf', 'prl_fs']);
const words = (options: string): string[] => options.split(',');
/** A disk that a program serves checks no permissions by itself. Without `allow_other` only the user who mounted it gets in. */
const unchecked = (kind: string, options: string): boolean => kind.startsWith('fuse') && words(options).includes('allow_other') && !words(options).includes('default_permissions');
/** The system's own root is trusted as the system itself is, whatever serves it. */
export const decidedElsewhere = ({ at, kind, options }: Mount): boolean => at !== '/' && (TRANSLATED.has(kind) || unchecked(kind, options));
export interface Mount { at: string; kind: string; options: string }
/** The kind and options of the mount that holds a folder. The last one at the longest path is the one on top. */
export function mountOf(path: string, table: string): Mount | null {
  let best: Mount | null = null;
  for (const line of table.split('\n')) {
    const [, raw, kind, options] = line.split(' ');
    if (!raw || !kind) continue;
    const at = raw.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
    if ((path === at || path.startsWith(at === '/' ? '/' : `${at}/`)) && at.length >= (best?.at.length ?? 0)) best = { at, kind, options: options ?? '' };
  }
  return best;
}
/** Whether an NFS version 4 list lets someone besides the owner read. Such a list can stay in force beside a mode of 0600. */
export function listSharesRead(bytes: Buffer): boolean {
  let at = 0;
  const next = (): number => { const value = bytes.readUInt32BE(at); at += 4; return value; };
  for (let left = next(); left > 0; left--) {
    const [kind, , mask, length] = [next(), next(), next(), next()];
    const who = bytes.toString('utf8', at, at + length!); at += Math.ceil(length! / 4) * 4;
    if (kind === 0 && (mask! & 1) !== 0 && who !== 'OWNER@') return true;
  }
  return false;
}
/** The system error for "no such list here", in its two spellings. */
const NO_LIST = new Set([61, 95]);
function sharedByNfsList(fd: number): Problem | null {
  try {
    const { dlopen, FFIType, ptr, read } = require('bun:ffi') as typeof import('bun:ffi');
    for (const lib of ['libc.so.6', `libc.musl-${process.arch === 'x64' ? 'x86_64' : 'aarch64'}.so.1`]) {
      let symbols;
      try { ({ symbols } = dlopen(lib, { fgetxattr: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i64 }, __errno_location: { args: [], returns: FFIType.ptr } })); } catch { continue; } // silent-read-ok: the next spelling of the C library
      for (const name of ['system.nfs4_acl', 'system.nfs4_acl_xdr']) {
        const value = Buffer.alloc(65_536), size = Number(symbols.fgetxattr(fd, ptr(Buffer.from(`${name}\0`)), ptr(value), value.length));
        if (size < 0) { if (NO_LIST.has(read.i32(symbols.__errno_location()!, 0))) continue; return 'unknown'; }
        if (listSharesRead(value.subarray(0, size))) return 'shared_by_list';
      }
      return null;
    }
    return 'unknown';
  } catch { return 'unknown'; } // silent-read-ok: what can't be checked is refused
}
function linuxProblem(folder: string, fd: number): Problem | null {
  let mount: ReturnType<typeof mountOf>;
  try { mount = mountOf(realpathSync(folder), readFileSync('/proc/self/mounts', 'utf8')); } catch { return 'unknown'; } // silent-read-ok: what can't be checked is refused
  if (!mount) return 'unknown';
  return decidedElsewhere(mount) ? 'decided_elsewhere' : sharedByNfsList(fd);
}

const IGNORE_OWNERSHIP = 0x00200000;
/** macOS can ignore owners on a whole volume, as it does on most external drives, and an access list can open a 0600 file. */
function macProblem(fd: number): Problem | null {
  try {
    const { dlopen, FFIType, ptr, read } = require('bun:ffi') as typeof import('bun:ffi');
    const stat = process.arch === 'x64' ? 'fstatfs$INODE64' : 'fstatfs';
    const { symbols } = dlopen('libSystem.B.dylib', {
      [stat]: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 }, acl_get_fd: { args: [FFIType.i32], returns: FFIType.ptr }, acl_free: { args: [FFIType.ptr], returns: FFIType.i32 },
    }) as unknown as { symbols: Record<string, (...args: unknown[]) => number | null> };
    const volume = Buffer.alloc(4096);
    if (symbols[stat]!(fd, ptr(volume)) !== 0) return 'unknown';
    if ((read.u32(ptr(volume), 64) & IGNORE_OWNERSHIP) !== 0) return 'owners_ignored';
    if (decidedElsewhere({ at: '', kind: volume.toString('latin1', 72, 88).split('\0')[0]!, options: '' })) return 'decided_elsewhere';
    const list = symbols.acl_get_fd!(fd);
    if (!list) return null;
    symbols.acl_free!(list);
    return 'shared_by_list';
  } catch { return 'unknown'; } // silent-read-ok: what can't be checked is refused
}

/** The owner is this user, the file is private from the start, and nothing else lets others in. With `change`, a change of the mode has to happen too. */
function problemOf(fd: number, folder: string, change: boolean, wanted = 0o600): Problem | null {
  if (process.platform === 'win32') return 'windows';
  const { uid, mode: first } = fstatSync(fd);
  if (uid !== process.geteuid?.()) return 'other_owner';
  if ((first & 0o777) !== wanted) return 'modes_ignored';
  for (const mode of change ? [0o640, 0o600] : []) {
    try { fchmodSync(fd, mode); } catch { return 'modes_ignored'; } // silent-read-ok: the answer says it
    if ((fstatSync(fd).mode & 0o777) !== mode) return 'modes_ignored';
  }
  return process.platform === 'darwin' ? macProblem(fd) : process.platform === 'linux' ? linuxProblem(folder, fd) : null;
}

const WHY: Record<Problem, string> = {
  other_owner: 'A new file there belongs to another user.',
  modes_ignored: 'That disk has no file permissions, or ignores them.',
  owners_ignored: 'macOS ignores who owns the files on that disk.',
  shared_by_list: 'An access list on that folder lets others in.',
  decided_elsewhere: 'Windows, another computer or the host of this container decides who can read there, and gbrain cannot see that.',
  windows: 'gbrain cannot check yet who can read a file on Windows.',
  unknown: 'gbrain could not check it.',
};
const WHERE = {
  'recovery-out': 'Name a folder on this computer\'s own disk, and make your copies from there. For an encrypted copy, save the line in a password manager, or use an encrypted disk that keeps permissions. Inside a container, use a volume of the container system, such as a Docker volume. The guide says how to put a copy on a USB drive: docs/guides/credential-custody.md.',
  'machine-key': 'Name a file on this computer\'s own disk with --machine-key <path>, or on an encrypted disk that keeps permissions. Inside a container, use a volume of the container system, such as a Docker volume.',
  temporary: 'The trial restore uses the system\'s temporary folder. Set TMPDIR to a folder on this computer\'s own disk, or inside a container on a Docker volume, and run this again.',
  out: 'Name a folder on this computer\'s own disk, or on an encrypted disk that keeps permissions. Inside a container, use a volume of the container system, such as a Docker volume.',
} as const;

/** Refuses before anything is written when others could read what goes to `path`. */
export function requireOwnerOnly(path: string, use: keyof typeof WHERE): void {
  const refuse = (reason: string, message: string, next: string = WHERE[use]): never => { throw custodyError('custody_destination_unsafe', `${message} Nothing was written.`, { reason, next, detail: { field: use } }); };
  let folder = dirname(path);
  while (!existsSync(folder) && dirname(folder) !== folder) folder = dirname(folder);
  const at = join(folder, `.gbrain-custody-${randomBytes(8).toString('hex')}.tmp`);
  let fd: number;
  try { fd = openSync(at, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600); }
  catch { return refuse('not_writable', 'gbrain cannot make a file in that folder.'); }
  let problem: Problem | null;
  try { dropMade(at, markFrom(fstatSync(fd, { bigint: true })), Buffer.alloc(0)); problem = forced ?? problemOf(fd, folder, true); } finally { closeSync(fd); }
  if (problem) refuse('not_owner_only', `Other users could read a file there, whatever its permissions say. ${WHY[problem]}`, problem === 'windows' ? 'Use gbrain custody on Linux or macOS, or inside WSL on the disk of WSL itself. Backups of it can go anywhere.' : undefined);
}

/** Whether a folder is this user's and lets nobody else in. What can't be checked counts as no. */
export function isPrivateFolder(path: string): boolean {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch { return false; } // silent-read-ok: not a folder of this user
  try { return (forced ?? problemOf(fd, path, false, 0o700)) === null; } finally { closeSync(fd); }
}

/** The last look, at the real file while it is still empty, before its first byte. */
export function assertOwnerOnly(fd: number, folder: string): void {
  const problem = problemOf(fd, folder, false);
  if (problem) throw custodyError('custody_destination_unsafe', `The new file is not private to this user. ${WHY[problem]} Nothing was written.`, { reason: 'not_owner_only', next: WHERE.out });
}
