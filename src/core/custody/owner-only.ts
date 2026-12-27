/**
 * Whether a disk really keeps a file to its owner. A mode of 0600 means nothing on a disk that has no permissions, so this
 * is tried with an empty file before any key or readable secret is written there. On Linux that file has no name.
 */
import { closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { canAsk } from './alone.ts';
import { custodyError, isCustodyError } from './errors.ts';
import { systemCall } from './libc.ts';
import { shellPath } from './shown.ts';
import { emptyFile, namelessFile } from './unnamed.ts';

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
const NETWORK = new Set(['nfs', 'nfs4', 'cifs', 'smb3', 'ceph', 'afs', 'lustre', 'gpfs', 'beegfs', 'glusterfs', 'gfs2', 'ocfs2']);
/** Disks on this computer that a program serves. */
const SERVED_HERE = new Set(['fuseblk', 'fuse.fuse-overlayfs']);
/**
 * Another computer can have the same disk mounted. Most of them name that computer before a colon. `C:\` of Windows is none.
 * A disk that a program serves can be anything, so it counts as one too. The script in the guide has the same rule.
 */
export const isNetwork = ({ from, kind }: Mount): boolean => NETWORK.has(kind) || kind.startsWith('fuse') && !SERVED_HERE.has(kind) || /:(?!\\)/.test(from);
let network: ((folder: string) => boolean) | null = null;
export function __setNetworkDiskForTest(is: ((folder: string) => boolean) | null): void { network = is; }
/** Whether other computers can write to the disk of a folder, where this one can't see it. Yes when that can't be found out. */
export function onNetworkDisk(folder: string): boolean {
  if (network) return network(folder);
  try {
    if (process.platform === 'linux') { const mount = mountOf(realpathSync(folder), readFileSync('/proc/self/mounts', 'utf8')); return !mount || isNetwork(mount); }
    const fd = openSync(folder, constants.O_RDONLY);
    try { return process.platform === 'darwin' && (volumeOf(fd).flags & IS_LOCAL) === 0; } finally { closeSync(fd); }
  } catch { return true; } // silent-read-ok: what can't be checked counts as yes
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
    const get = systemCall('fgetxattr', ['i32', 'ptr', 'ptr', 'u64'], 'i64');
    if (!get) return 'unknown';
    for (const name of ['system.nfs4_acl', 'system.nfs4_acl_xdr']) {
      const value = Buffer.alloc(65_536), { result, errno } = get(fd, name, value, value.length);
      if (result < 0) { if (NO_LIST.has(errno)) continue; return 'unknown'; }
      if (listSharesRead(value.subarray(0, result))) return 'shared_by_list';
    }
    return null;
  } catch { return 'unknown'; } // silent-read-ok: what can't be checked is refused
}
function linuxProblem(folder: string, fd: number): Problem | null {
  let mount: ReturnType<typeof mountOf>;
  try { mount = mountOf(realpathSync(folder), readFileSync('/proc/self/mounts', 'utf8')); } catch { return 'unknown'; } // silent-read-ok: what can't be checked is refused
  if (!mount) return 'unknown';
  return decidedElsewhere(mount) ? 'decided_elsewhere' : sharedByNfsList(fd);
}

const IGNORE_OWNERSHIP = 0x00200000, IS_LOCAL = 0x1000;
function volumeOf(fd: number): { flags: number; kind: string } {
  const volume = Buffer.alloc(4096);
  if (systemCall(process.arch === 'x64' ? 'fstatfs$INODE64' : 'fstatfs', ['i32', 'ptr'])?.(fd, volume).result !== 0) throw new Error('unknown');
  return { flags: volume.readUInt32LE(64), kind: volume.toString('latin1', 72, 88).split('\0')[0]! };
}
/** macOS can ignore owners on a whole volume, as it does on most external drives, and an access list can open a 0600 file. */
function macProblem(fd: number): Problem | null {
  try {
    const { flags, kind } = volumeOf(fd);
    if ((flags & IGNORE_OWNERSHIP) !== 0) return 'owners_ignored';
    if (decidedElsewhere({ from: '', at: '', kind, options: '' })) return 'decided_elsewhere';
    const { dlopen, FFIType } = require('bun:ffi') as typeof import('bun:ffi');
    const { symbols } = dlopen('libSystem.B.dylib', { acl_get_fd: { args: [FFIType.i32], returns: FFIType.ptr }, acl_free: { args: [FFIType.ptr], returns: FFIType.i32 } });
    const list = symbols.acl_get_fd(fd);
    if (!list) return null;
    symbols.acl_free(list);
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

const NETWORK_DISK = 'That is a network disk, or one that a program provides, and gbrain cannot see whether another computer has a file open there. So it could not delete any file safely.';
const NO_LEASES = 'That disk cannot say whether another program has a file open. So gbrain could not delete any file there safely.';
function nearest(folder: string): string {
  while (!existsSync(folder) && dirname(folder) !== folder) folder = dirname(folder);
  return folder;
}

type Swap = 'folder_of_another_user' | 'folder_open_to_others' | 'new_folder_in_shared_place' | 'new_folder_open_to_others' | 'folder_unknown';
const lines = (file: string): string[][] => readFileSync(file, 'utf8').split('\n').map(line => line.split(':'));
/** The names in a group, from wherever the system keeps them, or nobody for a number that has no name. */
function membersOf(gid: number): string[] {
  const { read, CString } = require('bun:ffi') as typeof import('bun:ffi');
  const group = Buffer.alloc(64), text = Buffer.alloc(262_144), found = Buffer.alloc(8);
  if (systemCall('getgrgid_r', ['i32', 'ptr', 'ptr', 'u64', 'ptr'])?.(gid, group, text, text.length, found).result !== 0) throw new Error('unknown');
  if (found.readBigUInt64LE() === 0n) return [];
  const names: string[] = [];
  for (let at = Number(group.readBigUInt64LE(24)); read.ptr(at as never, 0) !== 0; at += 8) names.push(String(new CString(read.ptr(at as never, 0) as never)));
  return names;
}
/** Accounts of the system that share root's group and only run one command. */
const NO_LOGIN = /\/(?:nologin|false|true|sync|shutdown|halt)$/;
/**
 * Whether a group holds nobody but the folder's owner and root. Linux gives each user a group of his own, and some systems
 * let it change his home folder. Any other group counts as shared: nothing here can say who else has its number.
 */
export function isOwnGroup(uid: number, gid: number): boolean {
  if (gid !== 0 && gid !== uid) return false;
  try {
    const members = membersOf(gid), users = lines('/etc/passwd'), isTrusted = (user: string[]): boolean => user[2] === '0' || user[2] === String(uid);
    return members.every(name => users.some(user => user[0] === name && isTrusted(user))) && users.every(user => user[3] !== String(gid) || isTrusted(user) || NO_LOGIN.test(user[6] ?? ''));
  } catch { return false; } // silent-read-ok: what can't be checked counts as shared
}
/** Linux access lists. Where one is, the group's part of the mode stands for everybody on it. */
function hasList(path: string, name: 'access' | 'default'): boolean {
  if (process.platform !== 'linux') return false;
  const answer = systemCall('getxattr', ['ptr', 'ptr', 'ptr', 'u64'], 'i64')?.(path, `system.posix_acl_${name}`, Buffer.alloc(65_536), 65_536);
  return !answer || answer.result >= 0 || !NO_LIST.has(answer.errno);
}
/** Whether a mode lets another user change what is in a folder, where that folder has no access list. */
const opensTo = (mode: number, uid: number, gid: number): boolean => (mode & 0o002) !== 0 || (mode & 0o020) !== 0 && !isOwnGroup(uid, gid);
/** Folders that are missing are made with the user's own settings. Those can let others in, unless nobody else gets as far as the folder above. */
function opensNew(above: string, { mode, gid }: Stats): boolean {
  if ((mode & 0o011) === 0 && (process.platform !== 'darwin' || !macListOf(above).includes(':allow'))) return false;
  return hasList(above, 'default') || opensTo(0o777 & ~process.umask(), process.geteuid!(), (mode & 0o2000) !== 0 || process.platform === 'darwin' ? gid : process.getegid!());
}
/** In a sandbox with user numbers of its own, the system's root has none. Its folders then show a number that stands for everyone outside. */
function isOutside(uid: number): boolean {
  if (process.platform !== 'linux' || uid !== Number(readFileSync('/proc/sys/kernel/overflowuid', 'utf8'))) return false;
  return readFileSync('/proc/self/uid_map', 'utf8').trim().split('\n').every(line => { const [first, , count] = line.trim().split(/\s+/).map(Number); return uid < first! || uid >= first! + count!; });
}
/** Whether an access list of macOS, as text, lets another user change what is in a folder. Home folders have one that only forbids. */
export const listSharesChange = (text: string, me: number): boolean => text.split('\n').slice(1).some(line => {
  const [kind, , , id, rule, rights] = line.split(':');
  return rule?.split(',')[0] === 'allow' && !(kind === 'user' && (id === '0' || id === String(me))) && /(?:^|,)(?:write|append|add_file|add_subdirectory|delete|delete_child|writesecurity|chown)(?:,|$)/.test(rights ?? '');
});
function macListOf(path: string): string {
  const { dlopen, FFIType, ptr } = require('bun:ffi') as typeof import('bun:ffi');
  const { symbols } = dlopen('libSystem.B.dylib', { acl_get_file: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.ptr }, acl_to_text: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.cstring }, acl_free: { args: [FFIType.ptr], returns: FFIType.i32 } });
  const list = symbols.acl_get_file(ptr(Buffer.from(`${path}\0`)), 0x100);
  if (!list) return '';
  try { return String(symbols.acl_to_text(list, null)); } finally { symbols.acl_free(list); }
}
interface Above { folder: string; stat: Stats; shared: boolean }
interface Found { reason: Swap; folder: string; missing?: string }
/**
 * Goes to a folder one step at a time, through every link on the way, and says which real folder that is. It stops where
 * another user could put a link or a folder of his own, so that what gbrain writes lands somewhere else. Each step is safe
 * before the next one is looked at, so nobody can change the answer later.
 */
function walk(way: string): { real: string } | Found {
  const left = way.split('/').filter(Boolean);
  let above: Above | null = null, links = 0, at = '/';
  const enter = (folder: string): Found | null => {
    at = folder;
    const stat = lstatSync(folder), shared = opensTo(stat.mode, stat.uid, stat.gid) || (stat.mode & 0o020) !== 0 && hasList(folder, 'access');
    if (!isMine(stat.uid, false)) return { reason: 'folder_of_another_user', folder };
    // In a folder such as /tmp everybody can add a name, but only its owner can move or replace it.
    if (shared && (stat.mode & 0o1000) === 0 || process.platform === 'darwin' && listSharesChange(macListOf(folder), process.geteuid!())) return { reason: 'folder_open_to_others', folder };
    above = { folder, stat, shared };
    return null;
  };
  try {
    let found = enter('/');
    while (!found && left.length > 0) {
      const name = left.shift()!, next = join(at, name);
      if (name === '.') continue;
      if (name === '..') { found = enter(next); continue; }
      const { folder, stat: held, shared } = above! as Above, stat = lstatSync(next, { throwIfNoEntry: false });
      if (!stat) {
        // A missing folder has nothing above it to go back to. The system refuses such a link too.
        if (left.includes('..')) return { reason: 'folder_unknown', folder: next };
        const reason = shared ? 'new_folder_in_shared_place' : opensNew(folder, held) ? 'new_folder_open_to_others' : null;
        return reason ? { reason, folder, missing: next } : { real: join(next, ...left) };
      }
      if (!isMine(stat.uid, shared)) return { reason: 'folder_of_another_user', folder: next };
      if (stat.isSymbolicLink()) {
        if (++links > 40) return { reason: 'folder_unknown', folder: next };
        const to = readlinkSync(next);
        left.unshift(...to.split('/').filter(Boolean));
        if (to.startsWith('/')) found = enter('/');
      } else if (stat.isDirectory()) found = enter(next);
      else return { reason: 'folder_unknown', folder: next };
    }
    return found ?? { real: at };
  } catch { return { reason: 'folder_unknown', folder: at }; } // silent-read-ok: what can't be checked is refused
}
/** Whether a folder or link belongs to this user or to root. In a folder that others can add names to, a number from outside can be anybody's. */
const isMine = (uid: number, shared: boolean): boolean => uid === 0 || uid === process.geteuid!() || !shared && isOutside(uid);
const PRIVATE_PLACE = {
  'recovery-out': 'Name a file in a folder that only you can change, such as one in your home folder, or a new file directly in /tmp.',
  'machine-key': 'Name a file with --machine-key <path>, in a folder that only you can change.',
  temporary: 'Set TMPDIR to a folder that only you can change, and run this again.',
  out: 'Name a path in a folder that only you can change, such as one in your home folder, or a new one directly in /tmp.',
} as const;
/** The real path of a folder as the user named it. Refused when another user could make gbrain write somewhere else than there. */
export function safeFolder(way: string, use: keyof typeof WHERE): string {
  const answer = walk(way);
  if ('real' in answer) return answer.real;
  const { reason, folder, missing } = answer, shown = shellPath(folder), place = PRIVATE_PLACE[use];
  const refuse = (message: string, next: string): never => { throw custodyError('custody_destination_unsafe', `${message} Nothing was written.`, { reason, next, detail: { field: use } }); };
  if (missing) refuse(reason === 'new_folder_in_shared_place' ? `Other users can add names in ${shown}, so one of them could put a link at ${shellPath(missing)} before gbrain makes that folder.` : `gbrain would have to make the folder ${shellPath(missing)}, and with the settings here other users could change what is in it.`, `Make the folder yourself first with mkdir -m 700 ${shellPath(missing)} and run this again.`);
  if (reason === 'folder_of_another_user') refuse(`${shown} belongs to another user, who could make gbrain write somewhere else.`, `${place} If that user is you as well, run the command as that user.`);
  if (reason === 'folder_unknown') refuse(`gbrain cannot check who can change the folder ${shown} or what is in it.`, place);
  const mac = process.platform === 'darwin';
  return refuse(`Other users can change what is in the folder ${shown}, so one of them could put a different folder there while gbrain writes.`, `${place} If nobody else needs to write there, its owner can also run ${mac ? `chmod -N ${shown} and ` : ''}chmod go-w ${shown} and you can try again.${mac ? '' : ` If others do, as on a volume that a group shares, its owner can run chmod +t ${shown} instead. Then make your own folder there with mkdir -m 700 and use that.`}`);
}

/** Refuses before anything is written when others could read what goes to `path`. */
export function requireOwnerOnly(path: string, use: keyof typeof WHERE): void {
  const refuse = (reason: string, message: string, next: string = WHERE[use]): never => { throw custodyError('custody_destination_unsafe', `${message} Nothing was written.`, { reason, next, detail: { field: use } }); };
  const refuseProblem = (problem: Problem): never => refuse('not_owner_only', `Other users could read a file there, whatever its permissions say. ${WHY[problem]}`, problem === 'windows' ? 'Use gbrain custody on Linux or macOS, or inside WSL on the disk of WSL itself. Backups of it can go anywhere.' : undefined);
  // Windows cannot remove a named probe with unlinkat. We already know the answer.
  if (process.platform === 'win32') refuseProblem('windows');
  const folder = nearest(dirname(path));
  if (onNetworkDisk(folder)) refuse('network_disk', NETWORK_DISK);
  let fd: number;
  try { fd = emptyFile(folder); } catch (error) { if (isCustodyError(error)) throw error; return refuse('not_writable', 'gbrain cannot make a file in that folder.'); }
  let problem: Problem | null;
  let asks: boolean;
  try { problem = forced ?? problemOf(fd, folder, true); asks = canAsk(fd); } finally { closeSync(fd); }
  if (problem) refuseProblem(problem);
  if (!asks) refuse('no_leases', NO_LEASES);
}
/** The same question for a folder of the store, asked with a file that is there or with an empty one that has no name. What can't be looked at is refused later, with its own reason. */
function asksIn(folder: string): boolean {
  if (process.platform !== 'linux' || !existsSync(folder)) return true;
  let fd = namelessFile(folder);
  if (fd === null) try {
    const mine = readdirSync(folder).map(name => join(folder, name)).find(path => { const stat = lstatSync(path); return stat.isFile() && stat.uid === process.geteuid!(); });
    fd = mine ? openSync(mine, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) : emptyFile(folder);
  } catch (error) { if (isCustodyError(error)) throw error; return true; } // silent-read-ok: see above
  try { return canAsk(fd); } finally { closeSync(fd); }
}
/** Every change of a store replaces or deletes files, so no part of a store in `home` can be on a disk where nothing may be deleted. Reading it works. */
export function requireStoreDisk(folder: string, home: string): void {
  const why = onNetworkDisk(nearest(folder)) ? NETWORK_DISK : asksIn(folder) ? null : NO_LEASES;
  if (!why) return;
  const until = ' and run this again. Until then, list, status and get still read what is there. The steps are in docs/guides/credential-custody.md, under "A store on a network disk".';
  throw custodyError('custody_destination_unsafe', `gbrain custody cannot change a store in ${shellPath(folder)}. ${why} Nothing was written.`, {
    reason: why === NETWORK_DISK ? 'network_disk' : 'no_leases',
    next: folder === home || onNetworkDisk(nearest(home)) || !asksIn(home) ? `Stop the programs that use gbrain. Then move the folder ${shellPath(home)} to this computer's own disk, set GBRAIN_HOME to the folder that it is in there,${until}`
      : `Stop the programs that use gbrain. Only ${shellPath(folder)} is on such a disk. So copy the whole folder ${shellPath(home)}, with that one in it, to a new place on this computer's own disk, set GBRAIN_HOME to the folder that the copy is in,${until}`,
  });
}

/** Whether an open folder is this user's and lets nobody else in. What can't be checked counts as no. */
export const isPrivateFolder = (path: string, fd: number): boolean => (forced ?? problemOf(fd, path, false, 0o700)) === null;

/** The last look, at the real file while it is still empty, before its first byte. */
export function assertOwnerOnly(fd: number, folder: string): void {
  const problem = problemOf(fd, folder, false);
  if (problem) throw custodyError('custody_destination_unsafe', `The new file is not private to this user. ${WHY[problem]} Nothing was written.`, { reason: 'not_owner_only', next: WHERE.out });
}
