/**
 * Cleaning up. gbrain deletes only what the running command made itself and still holds open, and only inside a folder that
 * the same command made, that belongs to this user and that lets nobody else in. While a file is held open the disk can't
 * give its number to another one, so a file that something else put at its name always shows, also one with the same bytes.
 * Everything is looked at once before the first delete, and each thing again right before its own, through the handle of the
 * folder it is in: its bytes first and what stands at its name last, with nothing in between that and the delete. The first
 * difference or doubt ends the cleaning, and what is left stays and is named.
 *
 * After a kill nothing is held any more, so no later command deletes any of it. It is private to its owner, and is named.
 *
 * Not covered: another program of the same user in the moment between the last look and the delete, or between the moment
 * when something gets its name and the moment when gbrain opens it there.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { reachedStep } from './change.ts';
import { systemCall } from './libc.ts';
import { isPrivateFolder } from './owner-only.ts';

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = constants;
const REMOVE_FOLDER = process.platform === 'darwin' ? 0x80 : 0x200;
const TICK_MS = 10;
const keyOf = ({ dev, ino }: BigIntStats): string => `${dev}:${ino}`;
const statOf = (fd: number): BigIntStats => fstatSync(fd, { bigint: true });

export const openFolder = (path: string): number => openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
/** Opens a name inside an open folder, and gives null when it can't be opened. Never follows a link and never waits. */
function openIn(folder: number, name: string): number | null {
  const done = systemCall('openat', ['i32', 'ptr', 'i32'])?.(folder, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  return done && done.result >= 0 ? done.result : null;
}
type Remove = (folder: number, name: string, isFolder: boolean) => boolean;
/** Loaded before the last look, because loading it opens files. */
function remover(): Remove {
  const call = systemCall('unlinkat', ['i32', 'ptr', 'i32']);
  return (folder, name, isFolder) => call?.(folder, name, isFolder ? REMOVE_FOLDER : 0).result === 0;
}
/**
 * Runs `then` when the thing at a name in an open folder is the one that is open as `held` and has not changed since `before`.
 * Nothing else happens between that look and `then`.
 */
function whenStill(folder: number, name: string, before: BigIntStats, then: () => boolean): boolean {
  const fd = openIn(folder, name);
  if (fd === null) return false;
  try {
    const now = statOf(fd);
    return keyOf(now) === keyOf(before) && now.ctimeNs === before.ctimeNs && (now.isDirectory() || now.isFile() && now.nlink === 1n) && then();
  } finally { closeSync(fd); }
}
/** Deletes an empty file that is open as `held`. False when it stays, because it isn't that one or isn't empty. */
export function dropEmpty(path: string, held: number): boolean {
  const folder = openFolder(dirname(path)), remove = remover();
  try {
    const before = statOf(held);
    return before.size === 0n && whenStill(folder, basename(path), before, () => remove(folder, basename(path), false));
  } catch { return false; } finally { closeSync(folder); } // silent-read-ok: the caller names it
}

/** A folder, or a file with the bytes that it has when gbrain is done with it up to now. */
interface Held { fd: number; bytes: Uint8Array | null; length: number }
interface Item { folder: number; name: string; path: string; held: Held }

/** A private folder that this command makes, with everything that it makes in there. */
export class Made {
  #all = new Map<string, Held>();
  #parent: number;
  #root: number | null = null;
  constructor(readonly path: string) {
    this.#parent = openFolder(dirname(path));
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) { closeSync(this.#parent); throw error; }
    const fd = openIn(this.#parent, basename(path));
    if (fd !== null) this.#root = this.#add({ fd, bytes: null, length: 0 }).fd;
  }
  #add(held: Held): Held { this.#all.set(keyOf(statOf(held.fd)), held); return held; }
  /** Makes a folder inside and holds it. */
  addFolder(path: string): void { mkdirSync(path, { mode: 0o700 }); this.holdFolder(path); }
  holdFolder(path: string): void { this.#add({ fd: openFolder(path), bytes: null, length: 0 }); }
  /** Takes over the handle of a file that has the first `length` of these bytes. */
  addFile(fd: number, bytes: Uint8Array, length = bytes.length): Held { return this.#add({ fd, bytes, length }); }
  /** Runs `then` when the file at this path is one that is held here, unchanged. */
  whenHeld(path: string, step: string, then: () => void): boolean {
    const folder = openFolder(dirname(path)), name = basename(path);
    try {
      let item: Item;
      try { item = this.#look({ folder, name, path }); } catch { return false; } // silent-read-ok: a doubt counts as no
      return this.#again(item, step, () => { then(); return true; });
    } finally { closeSync(folder); }
  }

  #look({ folder, name, path }: Omit<Item, 'held'>): Item {
    const fd = openIn(folder, name);
    if (fd === null) throw new Error('It can\'t be opened.');
    let stat: BigIntStats;
    try { stat = statOf(fd); } finally { closeSync(fd); }
    const held = this.#all.get(keyOf(stat));
    if (!held || (held.bytes === null ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n || !hasBytes(held))) throw new Error('This command did not make it like that.');
    return { folder, name, path, held };
  }
  /** The last look at something, and what is done with it right after. */
  #again({ folder, name, held }: Item, step: string, then: () => boolean): boolean {
    if (held.bytes !== null) olderThanATick(held.fd);
    const before = statOf(held.fd);
    if (held.bytes !== null && !hasBytes(held)) return false;
    reachedStep(step);
    return whenStill(folder, name, before, then);
  }
  /** Everything in an open folder, each thing before the folder that holds it. */
  #inside(path: string, folder: number): Item[] {
    const isHere = (): boolean => keyOf(lstatSync(path, { bigint: true })) === keyOf(statOf(folder));
    const names = isHere() ? readdirSync(path) : null;
    if (!names || !isHere()) throw new Error('The folder is not where it was.');
    return names.flatMap(name => { const item = this.#look({ folder, name, path: join(path, name) }); return item.held.bytes === null ? [...this.#inside(item.path, item.held.fd), item] : [item]; });
  }
  /** Deletes the folder with all of it. False when anything stays. */
  drop(): boolean {
    try {
      const root = this.#look({ folder: this.#parent, name: basename(this.path), path: this.path });
      const remove = remover();
      for (const item of [...this.#inside(this.path, root.held.fd), root]) {
        // An empty folder goes from any disk. It holds nothing.
        if (item !== root && !isPrivateFolder(this.path, root.held.fd)) return false;
        if (!this.#again(item, `delete ${item.path}`, () => remove(item.folder, item.name, item.held.bytes === null))) return false;
      }
      return true;
    } catch { return false; } // silent-read-ok: what stays is named by its record
  }
  close(): void { for (const { fd } of this.#all.values()) closeSync(fd); closeSync(this.#parent); this.#all.clear(); }
}
/**
 * Waits until a file that was only just written gets another change time from the next write. Systems move that time in steps
 * of up to 10 ms, so a write in the same step as the last one would not show.
 */
function olderThanATick(fd: number): void {
  if (Date.now() - Number(statOf(fd).ctimeMs) < 2 * TICK_MS) Bun.sleepSync(2 * TICK_MS);
}
function hasBytes({ fd, bytes, length }: Held): boolean {
  const back = Buffer.alloc(length + 1);
  let size = 0;
  for (let got = 1; got > 0 && size < back.length; size += got) got = readSync(fd, back, size, back.length - size, size);
  return size === length && back.subarray(0, size).equals(bytes!.subarray(0, length));
}

let current: Made | null = null;
/** Whether everything that is made now belongs to a private folder that goes at the end. */
export const isHolding = (): boolean => current !== null;
export async function holding<T>(made: Made, work: () => Promise<T>): Promise<T> {
  const before = current;
  current = made;
  try { return await work(); } finally { current = before; }
}
export const holdFolder = (path: string): void => { current?.holdFolder(path); };
/** A new file that is open and still empty. `wrote` says how much of it is written, and `end` closes it, unless it is held to the end. */
export function newFile(fd: number, bytes: Uint8Array): { wrote(length: number): void; end(): void } {
  const held = current?.addFile(fd, bytes, 0);
  return { wrote: length => { if (held) held.length = length; }, end: () => { if (!held) closeSync(fd); } };
}
/** The same for a file that was whole before it had a name. */
export const holdFile = (fd: number, bytes: Uint8Array): void => { if (current) current.addFile(fd, bytes); else closeSync(fd); };
