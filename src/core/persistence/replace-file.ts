/**
 * #13494: the last step of a publication, in which a prepared file takes the place of a canonical one (or a canonical one
 * goes away) without losing a save another program makes in that same instant. A plain rename drops whatever sits at the
 * path; here the two files trade names in one system call, and the one that came out is compared with the version the
 * caller checked. When it is another version, it is put back and the caller's conflict is thrown.
 *
 * The file that came out waits under a name of its own (`exchangePath`, `removalPath`) until it is compared. Files get
 * there by a rename only, so whatever a crash leaves there is whole, and recovery puts it back without guessing what it
 * is (staging.ts `undoInterruptedReplacement`). An older gbrain doesn't know these names and leaves the files alone.
 *
 * Where the system cannot trade two names (Windows, some network and shared filesystems), the version is compared right
 * before a plain rename, which leaves the instant between the two. A program that already has the old file open and writes
 * to it after the comparison writes to a removed file.
 */
import { lstatSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { hashFile } from './large-file.ts';

/** What the caller checked: the SHA-256 it expects at the path (null: no file), and the error for any other content. */
export interface CheckedFile { hash: string | null; changed: () => Error }

/** Where the stage trades places with the canonical file, and where a removed file waits. Both follow from a reserved staging name. */
export const exchangePath = (stage: string): string => `${stage}.swap`;
export const removalPath = (stage: string): string => `${stage}.gone`;

type RenameFlag = 'swap' | 'new';
let native: ((from: string, to: string, flag: RenameFlag) => boolean) | null | undefined;

function loadNative(): typeof native {
  try {
    if (typeof Bun === 'undefined') return null;
    const { dlopen, FFIType } = require('bun:ffi') as typeof import('bun:ffi');
    // The buffers themselves are the arguments, so they outlive the call.
    const call = (from: string, to: string, run: (a: Uint8Array, b: Uint8Array) => number | bigint) =>
      Number(run(Buffer.from(`${from}\0`), Buffer.from(`${to}\0`))) === 0;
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
export const replaceFileSeams: { before?: (path: string) => void; swapped?: (path: string) => void; back?: (path: string) => void; unsupported?: boolean } = {};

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
export function renameNew(from: string, to: string): boolean {
  // Refused again and again with nothing in the way: this system has no such rename.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (renameWith('new', from, to)) return true;
    if (present(to)) return false;
  }
  renameSync(from, to);
  return true;
}
/** Whether the file at `path` holds exactly the bytes of `hash`; anything unreadable does not. */
export function holds(path: string, hash: string): boolean {
  try { return statSync(path).isFile() && hashFile(path) === hash; } catch { return false; } // silent-read-ok: an unreadable file is not the checked version; the caller puts it back and reports the conflict
}

function isLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; } // silent-read-ok: an absent file is no link; the comparison that follows finds it missing
}
function keptAside(path: string, aside: string): void {
  console.warn(`[persistence] ${path} was saved twice while gbrain was replacing it: the later save is at its path, the earlier one is kept at ${aside}`);
}

/** Puts the prepared file at `stage` (SHA-256 `stageHash`) at `path`, if `path` still is what the caller checked. On a conflict the prepared file is back at `stage`. */
export function replaceCheckedFile(stage: string, stageHash: string, path: string, checked: CheckedFile): void {
  const link = isLink(path), aside = exchangePath(stage);
  replaceFileSeams.before?.(path);
  if (!renameNew(stage, checked.hash === null ? path : aside)) throw checked.changed();
  if (checked.hash === null) return;
  // Tried twice: a page that was away for a moment is no sign that this system can't trade names.
  if (!swapFiles(aside, path) && !swapFiles(aside, path)) {
    if (holds(path, checked.hash)) { renameSync(aside, path); return; }
    renameNew(aside, stage);
    throw checked.changed();
  }
  replaceFileSeams.swapped?.(path);
  if (isLink(aside) === link && holds(aside, checked.hash)) { unlinkSync(aside); return; }
  // Someone saved in that instant. The save goes back, unless a still later one took the place of our file meanwhile.
  if (holds(path, stageHash)) {
    replaceFileSeams.back?.(path);
    swapFiles(aside, path);
    if (!holds(aside, stageHash)) swapFiles(aside, path);
  }
  if (holds(aside, stageHash)) renameNew(aside, stage);
  else keptAside(path, aside);
  throw checked.changed();
}

/** Removes the file at `path`, if it still is what the caller checked. `stage`: any staging name the recovery record reserves. */
export function removeCheckedFile(path: string, stage: string, checked: CheckedFile): void {
  const link = isLink(path), aside = removalPath(stage);
  replaceFileSeams.before?.(path);
  if (checked.hash === null) { if (present(path)) throw checked.changed(); return; }
  try { if (!renameNew(path, aside)) throw checked.changed(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  replaceFileSeams.swapped?.(path);
  if (isLink(aside) === link && holds(aside, checked.hash)) { unlinkSync(aside); return; }
  if (!renameNew(aside, path)) keptAside(path, aside);
  throw checked.changed();
}
