/**
 * A new file that has no name while its bytes are written. A process that is killed meanwhile leaves nothing, because the
 * system frees such a file by itself. It gets its name in one step, whole, and never over an existing file.
 *
 * Linux: O_TMPFILE, then linkat. macOS: the name is removed while the file is still empty, then fclonefileat (APFS).
 * Where the disk or the system can do neither, a new key is written under its own name, and a readable secret is refused.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, linkSync, openSync, readSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { reachedStep, WRITE_BYTES } from './change.ts';
import { custodyError, invalid, isCustodyError } from './errors.ts';
import { moveToFree, systemCall, type Moved } from './libc.ts';
import { dropEmpty } from './made.ts';
import { assertOwnerOnly, onNetworkDisk } from './owner-only.ts';
import { shellPath } from './shown.ts';

const LINUX_TMPFILE = 0o20000000;
const HERE = { linux: -100, darwin: -2 };
const FOLLOW = 0x400;
const EEXIST = 17;

type Name = (fd: number, path: string) => 'named' | 'exists' | 'refused';
export interface UnnamedFile {
  /** False when the disk refuses after all. Then nothing was named. */
  name(path: string): boolean;
  /** Hands over the open file that has the name now. Null when nothing shows that the file at that name is this one. */
  take(): number | null;
  close(): void;
}

let naming: Name | null | undefined;
let off = false, bare = false;
/** `links: false` is a disk that can't give a file a second name either, such as a USB drive on macOS. */
export function __setUnnamedForTest(enabled: boolean, links = true): void { off = !enabled; bare = !links; }

function loadNaming(): Name | null {
  const verdict = ({ result, errno }: { result: number; errno: number }) => result === 0 ? 'named' as const : errno === EEXIST ? 'exists' as const : 'refused' as const;
  if (process.platform === 'darwin') {
    const clone = systemCall('fclonefileat', ['i32', 'i32', 'ptr', 'i32']);
    return clone && ((fd, path) => verdict(clone(fd, HERE.darwin, path, 0)));
  }
  const link = systemCall('linkat', ['i32', 'ptr', 'i32', 'ptr', 'i32']);
  return link && ((fd, path) => verdict(link(HERE.linux, `/proc/self/fd/${fd}`, HERE.linux, path, FOLLOW)));
}

/** Moves a file to a name that must be free, in one step. `refused` when the disk or the system can't. */
export const moveNew = (from: string, to: string): Moved => off ? 'refused' : moveToFree(from, to);
/** Gives a file a second name, which must be free. */
export function linkNew(from: string, to: string): Moved {
  if (bare) return 'refused';
  try { linkSync(from, to); return 'moved'; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'exists' : 'refused'; } // silent-read-ok: the caller has another way
}
/** How this disk puts a finished file at a name that must be free. Tried with an empty file in a private folder of gbrain, before anything is written. On a network disk that file could not be deleted again. */
export function waysToPlace(folder: string): 'move' | 'link' | 'write' {
  if (onNetworkDisk(folder)) return 'write';
  const one = join(folder, 'try'), two = join(folder, 'try-2'), fd = openSync(one, 'wx+', 0o600);
  try {
    const way = moveNew(one, two) === 'moved' ? 'move' : linkNew(one, two) === 'moved' ? 'link' : 'write';
    if (way !== 'write') dropEmpty(two, fd);
    if (way !== 'move') dropEmpty(one, fd);
    return way;
  } finally { closeSync(fd); }
}

/** An open empty file without a name in a folder. Null where the disk or the system has none. */
export function namelessFile(folder: string): number | null {
  if (process.platform !== 'linux' || off) return null;
  try { return openNameless(folder); } catch { return null; } // silent-read-ok: the caller has another way
}
const openNameless = (folder: string): number => openSync(folder, LINUX_TMPFILE | constants.O_DIRECTORY | constants.O_RDWR, 0o600);
/** An open empty file in a folder, to see what the disk does with one. It has no name, or on a disk or system without such files it had one for a moment. */
export function emptyFile(folder: string): number {
  const nameless = namelessFile(folder);
  if (nameless !== null) return nameless;
  const at = join(folder, `.gbrain-custody-${randomBytes(8).toString('hex')}.tmp`), fd = openSync(at, 'wx+', 0o600);
  reachedStep(`empty ${at}`);
  if (!dropEmpty(at, fd)) { closeSync(fd); throw emptyLeft(at); }
  return fd;
}
const emptyLeft = (at: string): Error => custodyError('custody_storage_error', `gbrain made an empty file to try that disk and could not delete it: ${shellPath(at)}. It was empty when gbrain made it. Nothing else was written.`, { next: `Look at it. When it is still empty, delete it with: rm -- ${shellPath(at)}` });
function openEmpty(folder: string, name: Name): number | null {
  if (process.platform === 'linux') {
    const fd = openNameless(folder);
    if (existsSync(`/proc/self/fd/${fd}`)) return fd;
    closeSync(fd);
    return null;
  }
  // An empty file shows whether this disk can clone, before anything secret is written.
  const fd = emptyFile(folder), at = join(folder, `.gbrain-custody-${randomBytes(8).toString('hex')}.tmp`);
  const clone = name(fd, at) === 'named' ? openClone(at, fd) : null;
  if (clone === null) { closeSync(fd); return null; }
  const gone = dropEmpty(at, clone);
  closeSync(clone);
  if (!gone) { closeSync(fd); throw emptyLeft(at); }
  return fd;
}
/** Opens the file that a clone just made. It has the creation time of the first one, to the nanosecond. */
function openClone(path: string, from: number): number | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; } // silent-read-ok: then it isn't known, and stays
  if (fstatSync(fd, { bigint: true }).birthtimeNs === fstatSync(from, { bigint: true }).birthtimeNs) return fd;
  closeSync(fd);
  return null;
}

const available = (): boolean => !off && (process.platform === 'linux' || process.platform === 'darwin');
/** Files that the rest of a command may open while the readable ones are open. */
const SPARE = 32;

export const noUnnamedFiles = (): Error => custodyError('custody_destination_unsafe', 'The disk of that folder cannot hold a file without a name while it is written. A command that is stopped there could leave a hidden part of a secret, so nothing was written.', {
  reason: 'no_unnamed_files', next: 'Choose a folder on another disk of this computer. Its own disk usually works. Most USB drives and the own disk of a container often do not. Inside a container, use a mounted volume. On Linux, a new folder in /dev/shm works too, and is gone after a restart.', detail: { field: 'out' },
});
/** How many files this command may hold open, counted up to the number that it wants. */
export function mostOpen(count: number): number {
  const open: number[] = [];
  try { while (open.length < count + SPARE) open.push(openSync('/dev/null', 'r')); } catch { /* silent-read-ok: the count is the answer */ }
  for (const each of open) closeSync(each);
  return Math.max(0, open.length - SPARE);
}
/** Refuses before anything is written when `count` readable files can't all be complete before the first one gets a name. */
export function requireUnnamed(folder: string, count: number): void {
  let at = folder;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  let fd: number | null = null;
  try {
    if (naming === undefined && available()) naming = loadNaming();
    fd = available() && naming ? openEmpty(at, naming) : null;
  } catch (error) { if (isCustodyError(error)) throw error; } // silent-read-ok: the refusal below says it
  if (fd === null) throw noUnnamedFiles();
  closeSync(fd);
  const most = mostOpen(count);
  if (most < count) throw invalid(`This would write ${count} readable files, and the system lets this command have at most ${most} open at once. Nothing was written.`, { reason: 'too_many_files', next: `Restore them in parts: name at most ${most} of them with --only, and give each part a new folder.`, detail: { field: 'write-files', count, most } });
}

/** A trial restore holds each stored version and about a dozen files and folders of its own, to be able to delete them. */
export function requireTrialFiles(versions: number): void {
  const count = versions + 16, most = mostOpen(count);
  if (most < count) throw invalid(`The trial restore needs ${count} files open at once, and the system lets this command have at most ${most}. Nothing was changed.`, { reason: 'too_many_files', next: `Allow more in this terminal with: ulimit -n ${Math.max(4096, 2 * count)}. Then run the same command again.`, detail: { field: 'recovery-key', count, most } });
}

/** Writes and checks the bytes that will be at `target`. Throws when the disk is full or fails, and then nothing is left. */
export function writeUnnamed(target: string, bytes: Uint8Array, mode: number): UnnamedFile | null {
  if (!available()) return null;
  let fd: number | null;
  const folder = dirname(target);
  try {
    if (naming === undefined) naming = loadNaming();
    fd = naming && openEmpty(folder, naming);
  } catch (error) { if (isCustodyError(error)) throw error; return null; } // silent-read-ok: this disk or system can't, and the caller deals with null
  if (fd === null) return null;
  const open = fd;
  try {
    assertOwnerOnly(open, folder);
    for (let offset = 0; offset < bytes.length;) { reachedStep(`write ${target} unnamed`); offset += writeSync(open, bytes, offset, Math.min(WRITE_BYTES, bytes.length - offset)); }
    reachedStep(`sync ${target} unnamed`);
    fchmodSync(open, mode);
    fsyncSync(open);
    const back = Buffer.alloc(bytes.length + 1);
    let size = 0;
    for (let got = 1; got > 0 && size < back.length; size += got) got = readSync(open, back, size, back.length - size, size);
    if (!back.subarray(0, size).equals(bytes)) throw new Error('A new file did not read back as written.');
  } catch (error) { closeSync(open); throw error; }
  let named: number | null = null, taken = false;
  return {
    name(path) {
      const done = naming!(open, path);
      if (done === 'exists') throw Object.assign(new Error('A file is already there.'), { code: 'EEXIST' });
      if (done === 'named') named = process.platform === 'darwin' ? openClone(path, open) : open;
      return done === 'named';
    },
    take: () => { const fd = named; if (fd !== null) { named = null; taken = true; if (fd !== open) closeSync(open); } return fd; },
    close: () => { if (named !== null && named !== open) closeSync(named); if (!taken) closeSync(open); named = null; taken = true; },
  };
}
