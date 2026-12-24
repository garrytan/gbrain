/**
 * Cleaning up. gbrain deletes only what the running command made itself and still holds open, and only inside a folder that
 * the same command made, that belongs to this user and that lets nobody else in. While a file is held open the disk can't
 * give its number to another one, so a file that something else put at its name always shows, also one with the same bytes.
 * Everything is looked at once before the first delete, and each thing again right before its own, through the handle of the
 * folder it is in. The first difference or doubt ends the cleaning, and what is left stays and is named.
 *
 * A file is never deleted under the name that it had. It first moves to a new random name, is looked at there, and only then
 * goes. So a file that another program put at the old name after the last look is moved, known as another one, and put back.
 * It never replaces anything: when its name is taken again, it stays beside it. The random name ends in the old one, so after
 * a kill in between every command can say what the file was called. A file that another program can still write into stays
 * too: see `alone.ts`.
 *
 * After a kill nothing is held any more, so no later command deletes any of it. It is private to its owner, and is named.
 *
 * Not covered: another program of the same user that puts a file at a random name that gbrain made up a moment ago, or that
 * puts something at a new name before gbrain opens it there. An empty folder that another program puts in the place of one of gbrain's can go. It holds nothing.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { deleteAlone } from './alone.ts';
import { reachedStep } from './change.ts';
import { moveToFree, systemCall } from './libc.ts';
import { isPrivateFolder } from './owner-only.ts';

const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = constants;
const REMOVE_FOLDER = process.platform === 'darwin' ? 0x80 : 0x200;
const keyOf = ({ dev, ino }: BigIntStats): string => `${dev}:${ino}`;
const statOf = (fd: number): BigIntStats => fstatSync(fd, { bigint: true });

export const openFolder = (path: string): number => openSync(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
/** Opens a name inside an open folder, and gives null when it can't be opened. Never follows a link and never waits. */
function openIn(folder: number, name: string): number | null {
  const done = systemCall('openat', ['i32', 'ptr', 'i32'])?.(folder, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  return done && done.result >= 0 ? done.result : null;
}
const calls = { unlinkat: () => systemCall('unlinkat', ['i32', 'ptr', 'i32']), renameat: () => systemCall('renameat', ['i32', 'ptr', 'i32', 'ptr']), linkat: () => systemCall('linkat', ['i32', 'ptr', 'i32', 'ptr', 'i32']) };
const remove = (folder: number, name: string, isFolder: boolean): boolean => calls.unlinkat()?.(folder, name, isFolder ? REMOVE_FOLDER : 0).result === 0;

const ASIDE = /^\.gbrain-checking-[0-9a-f]{32}-(.+)$/s;
/** A name that nothing else can have. It says what the file was called. */
export const asideName = (name: string): string => `.gbrain-checking-${randomBytes(16).toString('hex')}-${calledBefore(name) ?? name}`;
/** What a file was called before a command moved it aside, or null. */
export const calledBefore = (name: string): string | null => ASIDE.exec(name)?.[1] ?? null;
/** Moves a name in an open folder to a free one there. The second way is for a disk that can't refuse to replace: nothing has a new random name. */
const moveAside = (folder: number, from: string, to: string): boolean => {
  const done = moveToFree(from, to, folder);
  return done === 'moved' || done === 'refused' && calls.renameat()?.(folder, from, folder, to).result === 0;
};
/** Gives a file its name back, never over another one. It stays where it is when that name is taken or the disk can't do it. */
function putBack(folder: number, aside: string, name: string): void {
  if (moveToFree(aside, name, folder) === 'refused' && calls.linkat()?.(folder, aside, folder, name, 0).result === 0) remove(folder, aside, false);
}
/** What stands at a name in an open folder. On Linux without opening it, which would end the lease that gbrain has on it. */
function statIn(folder: number, name: string): BigIntStats | null {
  if (process.platform === 'linux') return lstatSync(`/proc/self/fd/${folder}/${name}`, { bigint: true, throwIfNoEntry: false }) ?? null;
  const fd = openIn(folder, name);
  if (fd === null) return null;
  try { return statOf(fd); } finally { closeSync(fd); }
}
/**
 * Runs `then` when the thing at a name in an open folder is the one that is open as `held` and has not changed since `before`.
 * Nothing else happens between that look and `then`.
 */
function whenStill(folder: number, name: string, before: BigIntStats, then: () => boolean): boolean {
  const now = statIn(folder, name);
  return now !== null && keyOf(now) === keyOf(before) && now.ctimeNs === before.ctimeNs && (now.isDirectory() || now.isFile() && now.nlink === before.nlink) && then();
}
/** Deletes an empty file that is open as `held`. False when it stays, because it isn't that one or isn't empty. */
export function dropEmpty(path: string, held: number): boolean {
  const folder = openFolder(dirname(path));
  try {
    const before = statOf(held);
    return deleteAlone({ fd: held, path, was: path, same: () => statOf(held).size === 0n, remove: () => whenStill(folder, basename(path), before, () => remove(folder, basename(path), false)) });
  } catch { return false; } finally { closeSync(folder); } // silent-read-ok: the caller names it
}

/** A folder, or a file with the bytes that it has when gbrain is done with it up to now. */
interface Held { fd: number; bytes: Uint8Array | null; length: number; /** How many names it has. */ links: bigint }
interface Item { folder: number; name: string; path: string; held: Held }

/** A private folder that this command makes, with everything that it makes in there. */
export class Made {
  #all = new Map<string, Held>();
  #parent: number;
  #root: number | null = null;
  constructor(readonly path: string) {
    // Loading a call opens files, and later this command may hold as many as it can.
    for (const load of Object.values(calls)) load();
    this.#parent = openFolder(dirname(path));
    try { mkdirSync(path, { mode: 0o700 }); } catch (error) { closeSync(this.#parent); throw error; }
    const fd = openIn(this.#parent, basename(path));
    if (fd !== null) this.#root = this.#add({ fd, bytes: null, length: 0, links: 1n }).fd;
  }
  #add(held: Held): Held { this.#all.set(keyOf(statOf(held.fd)), held); return held; }
  /** Makes a folder inside and holds it. */
  addFolder(path: string): void { mkdirSync(path, { mode: 0o700 }); this.holdFolder(path); }
  holdFolder(path: string): void { this.#add({ fd: openFolder(path), bytes: null, length: 0, links: 1n }); }
  /** Takes over the handle of a file that has the first `length` of these bytes. */
  addFile(fd: number, bytes: Uint8Array, length = bytes.length, links = 1n): Held { return this.#add({ fd, bytes, length, links }); }
  /** The file at this path, when it is one that is held here, unchanged. */
  at(path: string): Held | null {
    const folder = openFolder(dirname(path));
    try { return this.#look({ folder, name: basename(path), path }).held; } catch { return null; } finally { closeSync(folder); } // silent-read-ok: a doubt counts as no
  }
  isPrivate(): boolean { return this.#root !== null && isPrivateFolder(this.path, this.#root); }

  #look({ folder, name, path }: Omit<Item, 'held'>): Item {
    const stat = statIn(folder, name), held = stat && this.#all.get(keyOf(stat));
    if (!held || (held.bytes === null ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== held.links || !hasBytes(held))) throw new Error('This command did not make it like that.');
    return { folder, name, path, held };
  }
  /** Deletes one thing after a last look at it. False when it stays, because something about it is not as this command left it. */
  #delete({ folder, name, path, held }: Item): boolean {
    const isFolder = held.bytes === null, before = statOf(held.fd);
    if (!isFolder && !hasBytes(held)) return false;
    reachedStep(`delete ${path}`);
    // A folder goes only when it is empty, so its name needs no second look.
    if (isFolder) return whenStill(folder, name, before, () => { reachedStep(`remove ${path}`); return remove(folder, name, true); });
    const aside = asideName(name);
    if (!whenStill(folder, name, before, () => { reachedStep(`remove ${path}`); return moveAside(folder, name, aside); })) return false;
    let gone = false;
    try {
      reachedStep(`moved ${path}`);
      // The move changed its time. Its bytes are read last, so a write that came before the move shows too.
      const now = statOf(held.fd);
      // A second name is no reason to skip the question: another program can delete that one at any moment.
      gone = deleteAlone({ fd: held.fd, path: join(dirname(path), aside), was: path, same: () => hasBytes(held), remove: () => whenStill(folder, aside, now, () => remove(folder, aside, false)) });
    } finally { if (!gone) { reachedStep(`back ${path}`); putBack(folder, aside, name); } }
    return gone;
  }
  /** Everything in an open folder, each thing before the folder that holds it. */
  #inside(path: string, folder: number): Item[] {
    const isHere = (): boolean => keyOf(lstatSync(path, { bigint: true })) === keyOf(statOf(folder));
    const names = isHere() ? readdirSync(path) : null;
    if (!names || !isHere()) throw new Error('The folder is not where it was.');
    return names.flatMap(name => { const item = this.#look({ folder, name, path: join(path, name) }); return item.held.bytes === null ? [...this.#inside(item.path, item.held.fd), item] : [item]; });
  }
  /** What is in the folder that this command did not make, or not like that. */
  others(): string[] { return this.#compare().others; }
  /** Whether the folder holds exactly what this command made, and all of it. */
  isWhole(): boolean { const { others, seen } = this.#compare(); return others.length === 0 && seen === this.#all.size; }
  #compare(): { others: string[]; seen: number } {
    const others: string[] = [];
    let seen = 0;
    const visit = (item: Omit<Item, 'held'>): void => {
      try {
        const { held } = this.#look(item);
        seen++;
        if (held.bytes === null) for (const name of readdirSync(item.path)) visit({ folder: held.fd, name, path: join(item.path, name) });
      } catch { others.push(item.path); } // silent-read-ok: it is named then
    };
    visit({ folder: this.#parent, name: basename(this.path), path: this.path });
    return { others, seen };
  }
  /** Deletes the folder with all of it. False when anything stays. */
  drop(): boolean {
    try {
      const root = this.#look({ folder: this.#parent, name: basename(this.path), path: this.path });
      for (const item of [...this.#inside(this.path, root.held.fd), root]) {
        // An empty folder goes from any disk. It holds nothing.
        if (item !== root && !isPrivateFolder(this.path, root.held.fd)) return false;
        if (!this.#delete(item)) return false;
      }
      return true;
    } catch { return false; } // silent-read-ok: what stays is named by its record
  }
  close(): void { for (const { fd } of this.#all.values()) closeSync(fd); closeSync(this.#parent); this.#all.clear(); }
}
function hasBytes({ fd, bytes, length }: Pick<Held, 'fd' | 'bytes' | 'length'>): boolean {
  const back = Buffer.alloc(length + 1);
  let size = 0;
  for (let got = 1; got > 0 && size < back.length; size += got) got = readSync(fd, back, size, back.length - size, size);
  return size === length && back.subarray(0, size).equals(bytes!.subarray(0, length));
}

/** One per piece of work: a server can try a restore for one request while another one writes to the store. */
const current = new AsyncLocalStorage<Made>();
/** Whether everything that is made now belongs to a private folder that goes at the end. */
export const isHolding = (): boolean => current.getStore() !== undefined;
export const holding = <T>(made: Made, work: () => Promise<T>): Promise<T> => current.run(made, work);
export const holdFolder = (path: string): void => { current.getStore()?.holdFolder(path); };
/** A new file that is open and still empty. `wrote` says how much of it is written, and `end` closes it, unless it is held to the end. */
export function newFile(fd: number, bytes: Uint8Array): { wrote(length: number): void; end(): void } {
  const held = current.getStore()?.addFile(fd, bytes, 0);
  return { wrote: length => { if (held) held.length = length; }, end: () => { if (!held) closeSync(fd); } };
}
/** The same for a file that was whole before it had a name. */
export const holdFile = (fd: number, bytes: Uint8Array): void => { const made = current.getStore(); if (made) made.addFile(fd, bytes); else closeSync(fd); };
