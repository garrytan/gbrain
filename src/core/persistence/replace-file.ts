/**
 * #13494: the last step of a publication, in which a prepared file takes the place of a canonical one (or a canonical one
 * goes away) without losing a save another program makes in that same instant. A plain rename drops whatever sits at the
 * path; here the two files trade names in one system call, and the one that came out is compared with the version the
 * caller checked. When it is another version, it is put back and the caller's conflict is thrown.
 *
 * The file that came out stays under the staging name until it is compared, so a crash in between keeps it, and recovery
 * (staging.ts `cleanupRecoveryStaging`) settles it. Where the system cannot trade two names (Windows, some network and
 * shared filesystems), the version is compared right before a plain rename, which leaves the instant between the two.
 * A program that already has the old file open and writes to it after the comparison writes to a removed file.
 */
import { lstatSync, renameSync, unlinkSync } from 'node:fs';
import { atomicStagingPath } from '../atomic-write.ts';
import { hashFile } from './large-file.ts';

/** What the caller checked: the SHA-256 it expects at the path (null: no file), and the error for any other content. */
export interface CheckedFile { hash: string | null; changed: () => Error }

type RenameFlag = 'swap' | 'new';
let native: ((from: string, to: string, flag: RenameFlag) => boolean) | null | undefined;

function loadNative(): typeof native {
  try {
    if (typeof Bun === 'undefined') return null;
    const { dlopen, FFIType, ptr } = require('bun:ffi') as typeof import('bun:ffi');
    // The buffers stay referenced until the call returned: ptr() alone does not keep them.
    const call = (from: string, to: string, run: (a: number, b: number) => number | bigint) => {
      const paths = [Buffer.from(`${from}\0`), Buffer.from(`${to}\0`)] as const;
      return Number(run(ptr(paths[0]), ptr(paths[1]))) === 0 && paths.length === 2;
    };
    if (process.platform === 'darwin') {
      const { symbols } = dlopen('libSystem.B.dylib', { renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } });
      return (from, to, flag) => call(from, to, (a, b) => symbols.renamex_np(a, b, flag === 'swap' ? 2 : 4));
    }
    // By number, because musl and older glibc have no renameat2 function.
    const renameat2 = process.platform !== 'linux' ? null : process.arch === 'x64' ? 316 : process.arch === 'arm64' ? 276 : null;
    if (renameat2 === null) return null;
    for (const lib of ['libc.so.6', 'libc.so', `libc.musl-${process.arch === 'x64' ? 'x86_64' : 'aarch64'}.so.1`]) {
      try {
        const { symbols } = dlopen(lib, { syscall: { args: [FFIType.i64, FFIType.i64, FFIType.ptr, FFIType.i64, FFIType.ptr, FFIType.i64], returns: FFIType.i64 } });
        return (from, to, flag) => call(from, to, (a, b) => symbols.syscall(renameat2, -100, a, -100, b, flag === 'swap' ? 2 : 1));
      } catch { /* try the next libc spelling */ }
    }
    return null;
  } catch { return null; }
}

/** @internal Test seams: a save at a chosen instant, and a system that cannot trade two names. Production sets none. */
export const replaceFileSeams: { before?: (path: string) => void; swapped?: (path: string) => void; unsupported?: boolean } = {};

/** One system call; false when it did not happen (not supported here, or the files are not as the flag needs them). */
function renameWith(flag: RenameFlag, from: string, to: string): boolean {
  if (replaceFileSeams.unsupported) return false;
  native = native === undefined ? loadNative() : native;
  return native?.(from, to, flag) ?? false;
}
/** Trades the names of two existing files. False: nothing changed. */
export function swapFiles(from: string, to: string): boolean { return renameWith('swap', from, to); }

function present(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}
/** Renames `from` to `to` unless something is there already. */
function renameNew(from: string, to: string): boolean {
  if (renameWith('new', from, to)) return true;
  if (present(to)) return false;
  renameSync(from, to);
  return true;
}
/** Whether the file at `path` holds exactly the bytes of `hash`; anything unreadable does not. */
function holds(path: string, hash: string): boolean {
  try { return hashFile(path) === hash; } catch { return false; } // silent-read-ok: an unreadable file is not the checked version; the caller puts it back and reports the conflict
}

/** Puts the prepared file at `stage` (SHA-256 `stageHash`) at `path`, if `path` still is what the caller checked. */
export function replaceCheckedFile(stage: string, stageHash: string, path: string, checked: CheckedFile): void {
  replaceFileSeams.before?.(path);
  if (checked.hash === null) {
    if (!renameNew(stage, path)) throw checked.changed();
    return;
  }
  if (!swapFiles(stage, path)) {
    if (!holds(path, checked.hash)) throw checked.changed();
    renameSync(stage, path);
    return;
  }
  replaceFileSeams.swapped?.(path);
  if (holds(stage, checked.hash)) { unlinkSync(stage); return; }
  // Someone saved in that instant. A still later save that replaced ours stays at the path, and this one under the staging name.
  if (holds(path, stageHash)) swapFiles(stage, path);
  throw checked.changed();
}

/** Removes the file at `path`, if it still is what the caller checked. `aside`: a free staging name the recovery record holds. */
export function removeCheckedFile(path: string, aside: string | undefined, checked: CheckedFile): void {
  replaceFileSeams.before?.(path);
  if (checked.hash === null) { if (present(path)) throw checked.changed(); return; }
  const out = aside ?? atomicStagingPath(path);
  try { renameSync(path, out); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  replaceFileSeams.swapped?.(path);
  if (holds(out, checked.hash)) { unlinkSync(out); return; }
  renameNew(out, path);
  throw checked.changed();
}
