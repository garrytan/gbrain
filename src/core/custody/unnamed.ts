/**
 * A new file that has no name while its bytes are written. A process that is killed meanwhile leaves nothing, because the
 * system frees such a file by itself. It gets its name in one step, whole, and never over an existing file.
 *
 * Linux: O_TMPFILE, then linkat. macOS: the name is removed while the file is still empty, then fclonefileat (APFS).
 * Where the disk or the system can do neither, a new key is written under its own name, and a readable secret is refused.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, openSync, readSync, unlinkSync, writeSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { dropMade, markFrom, noteMade } from './made.ts';
import { reachedStep, WRITE_BYTES } from './change.ts';
import { custodyError, invalid } from './errors.ts';
import { assertOwnerOnly } from './owner-only.ts';

const LINUX_TMPFILE = 0o20000000;
const HERE = { linux: -100, darwin: -2 };
const FOLLOW = 0x400;
const EEXIST = 17;

type Name = (fd: number, path: string) => 'named' | 'exists' | 'refused';
export interface UnnamedFile {
  /** Shows later that a file with a name is this one. */
  mark: string;
  stat: BigIntStats;
  /** False when the disk refuses after all. Then nothing was named. */
  name(path: string): boolean;
  close(): void;
}

let naming: Name | null | undefined;
let off = false;
export function __setUnnamedForTest(enabled: boolean): void { off = !enabled; }

function loadNaming(): Name | null {
  const { dlopen, FFIType, ptr, read } = require('bun:ffi') as typeof import('bun:ffi');
  const text = (value: string) => ptr(Buffer.from(`${value}\0`));
  const { i32, ptr: pointer } = FFIType;
  const verdict = (done: number, errno: number) => done === 0 ? 'named' as const : errno === EEXIST ? 'exists' as const : 'refused' as const;
  if (process.platform === 'darwin') {
    const { symbols } = dlopen('libSystem.B.dylib', { fclonefileat: { args: [i32, i32, pointer, i32], returns: i32 }, __error: { args: [], returns: pointer } });
    return (fd, path) => verdict(symbols.fclonefileat(fd, HERE.darwin, text(path), 0), read.i32(symbols.__error()!, 0));
  }
  for (const lib of ['libc.so.6', 'libc.so', `libc.musl-${process.arch === 'x64' ? 'x86_64' : 'aarch64'}.so.1`]) {
    try {
      const { symbols } = dlopen(lib, { linkat: { args: [i32, pointer, i32, pointer, i32], returns: i32 }, __errno_location: { args: [], returns: pointer } });
      return (fd, path) => verdict(symbols.linkat(HERE.linux, text(`/proc/self/fd/${fd}`), HERE.linux, text(path), FOLLOW), read.i32(symbols.__errno_location()!, 0));
    } catch { /* silent-read-ok: the next spelling of the C library */ }
  }
  return null;
}

function openEmpty(folder: string, name: Name): number | null {
  if (process.platform === 'linux') {
    const fd = openSync(folder, LINUX_TMPFILE | constants.O_DIRECTORY | constants.O_RDWR, 0o600);
    if (existsSync(`/proc/self/fd/${fd}`)) return fd;
    closeSync(fd);
    return null;
  }
  const at = join(folder, `.gbrain-custody-${randomBytes(8).toString('hex')}.tmp`);
  const fd = openSync(at, 'wx+', 0o600);
  const mark = markFrom(fstatSync(fd, { bigint: true }));
  try {
    unlinkSync(at);
    // An empty file shows whether this disk can clone, before anything secret is written.
    const cloned = name(fd, at) === 'named';
    if (cloned) { dropMade(at, mark); return fd; }
  } catch (error) { dropMade(at, mark); closeSync(fd); throw error; }
  closeSync(fd);
  return null;
}

const available = (): boolean => !off && (process.platform === 'linux' || process.platform === 'darwin');
/** Files that the rest of a command may open while the readable ones are open. */
const SPARE = 32;

export const noUnnamedFiles = (): Error => custodyError('custody_destination_unsafe', 'The disk of that folder cannot hold a file without a name while it is written. A command that is stopped there could leave a hidden part of a secret, so nothing was written.', {
  reason: 'no_unnamed_files', next: 'Choose a folder on another disk of this computer. Its own disk usually works. Network folders, most USB drives and the own disk of a container often do not. Inside a container, use a mounted volume. On Linux, a new folder in /dev/shm works too, and is gone after a restart.', detail: { field: 'out' },
});
/** Refuses before anything is written when `count` readable files can't all be complete before the first one gets a name. */
export function requireUnnamed(folder: string, count: number): void {
  let at = folder;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  let fd: number | null = null;
  try {
    if (naming === undefined && available()) naming = loadNaming();
    fd = available() && naming ? openEmpty(at, naming) : null;
  } catch { /* silent-read-ok: the refusal below says it */ }
  if (fd === null) throw noUnnamedFiles();
  const open = [fd];
  try { while (open.length < count + SPARE) open.push(openSync('/dev/null', 'r')); } catch { /* silent-read-ok: the count below is the answer */ }
  for (const each of open) closeSync(each);
  const most = Math.max(0, open.length - SPARE);
  if (most < count) throw invalid(`This would write ${count} readable files, and the system lets this command have at most ${most} open at once. Nothing was written.`, { reason: 'too_many_files', next: `Restore them in parts: name at most ${most} of them with --only, and give each part a new folder.`, detail: { field: 'write-files', count, most } });
}

/** Writes and checks the bytes that will be at `target`. Throws when the disk is full or fails, and then nothing is left. */
export function writeUnnamed(target: string, bytes: Uint8Array, mode: number): UnnamedFile | null {
  if (!available()) return null;
  let fd: number | null;
  const folder = dirname(target);
  try {
    if (naming === undefined) naming = loadNaming();
    fd = naming && openEmpty(folder, naming);
  } catch { return null; } // silent-read-ok: this disk or system can't, and the caller deals with null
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
  const stat = fstatSync(open, { bigint: true });
  noteMade(stat, true);
  return {
    mark: markFrom(stat), stat,
    name(path) {
      const done = naming!(open, path);
      if (done === 'exists') throw Object.assign(new Error('A file is already there.'), { code: 'EEXIST' });
      return done === 'named';
    },
    close: () => closeSync(open),
  };
}
