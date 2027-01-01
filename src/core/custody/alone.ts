/**
 * Deletes a file only when nobody can still write into it. A program that opened the file before gbrain moved it aside keeps
 * its handle, and what it writes there after the last look would be gone with the file. So the system is asked first, and the
 * file stays when it says yes or can't say:
 *
 * - Linux: a lease. The kernel refuses it while another handle can write, whoever has it, and holds up everybody who opens
 *   the file for writing until gbrain lets go of it, after the delete.
 * - macOS keeps leases to itself, so there gbrain asks which processes have the file open.
 * - A network disk, or one without leases, can't answer that. Nothing is deleted there, so gbrain makes no store and no
 *   readable file on one: see `requireOwnerOnly` and `requireStoreDisk`.
 *
 * Not covered: a program that was in the middle of opening the file when it was moved, and on macOS a process of another user.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type BigIntStats } from 'node:fs';
import { dirname } from 'node:path';
import { reachedStep } from './change.ts';
import { systemCall } from './libc.ts';
import { onNetworkDisk } from './owner-only.ts';

const LINUX = process.platform === 'linux';
const GET_FLAGS = 3, SET_SIGNAL = 10, SET_LEASE = 1024, GET_LEASE = 1025;
const READ = 0, WRITE = 1, NONE = 2;
/** The signal that says that somebody waits. Without it a lease sends one that ends the process. This one is ignored. */
const URGENT = 23;
const EAGAIN = 11;
const control = (fd: number, command: number, value: number) => systemCall('fcntl', ['i32', 'i32', 'i32'])?.(fd, command, value) ?? { result: -1, errno: 0 };
const keyOf = ({ dev, ino }: BigIntStats): string => `${dev}:${ino}`;

let leases = true;
/** A disk without leases. */
export function __setLeasesForTest(on: boolean): void { leases = on; }

/** With a handle that can write, nobody else may have the file open at all. With one that only reads, nobody may write. */
function lease(fd: number): 'held' | 'busy' | 'none' {
  if (!LINUX || !leases) return 'none';
  control(fd, SET_SIGNAL, URGENT);
  const { result, errno } = control(fd, SET_LEASE, (control(fd, GET_FLAGS, 0).result & 3) === 0 ? READ : WRITE);
  return result === 0 ? 'held' : errno === EAGAIN ? 'busy' : 'none';
}

/** Whether the disk of an open file can say who else has it open. */
export function canAsk(fd: number): boolean {
  if (!LINUX) return true;
  const held = lease(fd);
  if (held === 'held') control(fd, SET_LEASE, NONE);
  return held !== 'none';
}

/** Whether another program can write into an open file, or has it open at all on macOS. Null when the system can't say. */
export function isOpenElsewhere(fd: number, path: string): boolean | null {
  if (!LINUX) return !isAlone(fd, path);
  const held = lease(fd);
  if (held === 'held') control(fd, SET_LEASE, NONE);
  return held === 'none' ? null : held === 'busy';
}

const ALL = 1, OPEN_FILES = 1, ON_DISK = 1, MAY_WRITE = 2;
/**
 * macOS: every file on disk that a program has open to write into now, as `device:inode`. One look over all programs takes as
 * long as asking about one file, so whoever has many files to ask about looks once. Null when the system can't say.
 */
export function filesOpenToWrite(): ReadonlySet<string> | null {
  if (process.platform !== 'darwin') return null;
  const processes = systemCall('proc_listpids', ['i32', 'i32', 'ptr', 'i32']), files = systemCall('proc_pidinfo', ['i32', 'i32', 'i64', 'ptr', 'i32']), about = systemCall('proc_pidfdinfo', ['i32', 'i32', 'i32', 'ptr', 'i32']);
  if (!processes || !files || !about) return null;
  /** Asks again with more room as long as the answer fills all of it. */
  const all = (size: number, ask: (into: Uint8Array) => number): DataView | null => {
    for (;; size *= 4) { const into = new Uint8Array(size), got = ask(into); if (got < size) return got > 0 ? new DataView(into.buffer, 0, got) : null; }
  };
  const ids = all(16_384, into => processes(ALL, 0, into, into.length).result);
  if (!ids) return null;
  const found = new Set<string>(), one = new Uint8Array(512), info = new DataView(one.buffer);
  for (let at = 0; at < ids.byteLength; at += 4) {
    const id = ids.getInt32(at, true), open = id > 0 ? all(8_192, into => files(id, OPEN_FILES, 0, into, into.length).result) : null;
    for (let file = 0; open && file < open.byteLength; file += 8) {
      if (open.getUint32(file + 4, true) !== ON_DISK || about(id, open.getInt32(file, true), ON_DISK, one, one.length).result <= 0) continue;
      if (info.getUint32(0, true) & MAY_WRITE) found.add(`${info.getUint32(24, true)}:${info.getBigUint64(32, true)}`);
    }
  }
  return found;
}

/** Whether nobody else can write into the file now. On macOS nobody else may have it open at all. No when that can't be found out. */
function isAlone(fd: number, path: string): boolean {
  if (LINUX) return lease(fd) === 'held';
  const list = systemCall('proc_listpidspath', ['i32', 'i32', 'ptr', 'i32', 'ptr', 'i32']), found = new Int32Array(1024);
  const size = list?.(1, 0, path, 2, new Uint8Array(found.buffer), found.byteLength).result ?? -1;
  return size >= 0 && size < found.byteLength && found.subarray(0, size / 4).every(id => id === 0 || id === process.pid);
}

/**
 * Deletes the file at `path`, which is open as `fd` and was called `was`, if nobody else can write into it. `same` reads its
 * bytes through that handle and says whether they are the expected ones. False when it stays.
 */
export function deleteAlone({ fd, path, was, same, remove }: { fd: number; path: string; was: string; same: () => boolean; remove: () => boolean }): boolean {
  reachedStep(`ask ${was}`);
  if (onNetworkDisk(dirname(path)) || !isAlone(fd, path)) return false;
  try {
    reachedStep(`last ${was}`);
    // Somebody who began to open it meanwhile waits for the lease, and would write into it later.
    return same() && !(LINUX && control(fd, GET_LEASE, 0).result === NONE) && remove();
  } finally { if (LINUX) control(fd, SET_LEASE, NONE); }
}

/** The same for an encrypted file of the store that nothing holds open yet, and that has its random name already. */
export function deleteSeen(path: string, was: string, isOurs: (bytes: Buffer) => boolean, remove: () => void): boolean {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const isHere = (): boolean => { const there = lstatSync(path, { bigint: true, throwIfNoEntry: false }); return there?.isFile() === true && keyOf(there) === keyOf(fstatSync(fd, { bigint: true })); };
    return deleteAlone({ fd, path, was, same: () => isOurs(readFileSync(fd)), remove: () => { if (!isHere()) return false; remove(); return true; } });
  } finally { closeSync(fd); }
}
