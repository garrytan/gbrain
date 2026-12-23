/**
 * A private folder that is only in memory, for text that an editor shows. On Linux it is a new folder on a disk that the
 * system keeps in memory. On macOS it is a small disk of its own, made and removed with the system's own tools.
 *
 * Only the process that made it deletes it, and only what is known to be gbrain's, the editor's or the system's. Every other
 * file stays, with its folder, and is named. After a kill everything is only named.
 */
import { spawnSync } from '../spawn.ts';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { systemCall } from './libc.ts';
import { openFolder } from './made.ts';
import { isPrivateFolder } from './owner-only.ts';
import { shellPath } from './shown.ts';

const MAC = process.platform === 'darwin';
const NAME = /^gbrain-edit-[0-9a-f]{32}$/;
const LOCK = 'lock';
const TMPFS = 0x01021994, RAMFS = 0x858458f6;
const SYSTEM_TOOLS = '/usr/bin:/bin:/usr/sbin:/sbin';

/** The editor's home is an empty file, so nothing can be saved in there, not even by the system's administrator. */
export const EDITOR_HOME = 'editor-home';
/** Where the editor puts its temporary folders. */
export const EDITOR_TEMP = 'editor-temp';
/** The file that was edited. `rescue`: whether its editor saves unsaved text beside it when it is ended. */
export interface Text { name: string; rescue: boolean }
/** `kept`: files that gbrain doesn't know. Then the folder stays too. */
export interface Removed { gone: boolean; kept: string[] }
export interface MemoryFolder { /** Where the text goes. */ path: string; /** What a later command names. */ root: string; remove(text?: Text): Removed }

/** What macOS keeps on every disk for itself. */
const SYSTEM_FILES = MAC ? ['.fseventsd', '.Spotlight-V100', '.metadata_never_index', '.DS_Store'] : [];
const EMPTY_FOLDERS = [EDITOR_TEMP, ...(MAC ? ['.Trashes', '.TemporaryItems'] : [])];
/** Takes away folders with no file in them, and sockets, which hold nothing. */
function emptied(path: string, shown: string, kept: string[]): void {
  for (const item of readdirSync(path, { withFileTypes: true })) {
    if (item.isDirectory()) emptied(join(path, item.name), join(shown, item.name), kept);
    else if (item.isSocket()) rmSync(join(path, item.name));
    else kept.push(join(shown, item.name));
  }
  if (readdirSync(path).length === 0) rmdirSync(path);
}
/** Deletes what is known and gives the paths of the rest. A name counts only for the text itself and what nano saves of it. The editors in `editor.ts` make no other files that stay. */
function clear(folder: string, shown: string, text: Text | undefined): string[] {
  const kept: string[] = [];
  const isText = (name: string): boolean => name === text?.name || text?.rescue === true && name.startsWith(`${text.name}.save`) && /^(?:\.\d+)?$/.test(name.slice(text.name.length + 5));
  for (const item of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, item.name);
    if (SYSTEM_FILES.includes(item.name)) rmSync(path, { recursive: true, force: true });
    else if (item.isDirectory() && EMPTY_FOLDERS.includes(item.name)) emptied(path, join(shown, item.name), kept);
    else if (!item.isDirectory() && (isText(item.name) || [LOCK, EDITOR_HOME].includes(item.name) && lstatSync(path).size === 0)) rmSync(path);
    else kept.push(join(shown, item.name));
  }
  return kept;
}

const places = (): string[] => MAC ? [tmpdir()] : [`/run/user/${process.getuid!()}`, '/dev/shm'];
const isInMemory = (place: string): boolean => { try { const { type } = statfsSync(place); return type === TMPFS || type === RAMFS; } catch { return false; } }; // silent-read-ok: a place that isn't there or can't be asked isn't used
let inMemory = isInMemory;
/** Test seam: which of these places are in memory. */
export function __setInMemoryForTest(test: ((place: string) => boolean) | null): void { inMemory = test ?? isInMemory; }

type Tool = (command: string, ...args: string[]) => { ok: boolean; out: string };
const runTool: Tool = (command, ...args) => {
  const done = spawnSync(command, args, { encoding: 'utf8', env: { PATH: SYSTEM_TOOLS }, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 });
  return { ok: done.status === 0, out: done.stdout ?? '' };
};
let run = runTool;
/** Test seam: what the system's own tools answer. */
export function __setSystemToolForTest(tool: ((real: Tool) => Tool) | null): void { run = tool ? tool(runTool) : runTool; }

function onLinux(place: string): MemoryFolder | null {
  if (!inMemory(place)) return null;
  const path = join(place, `gbrain-edit-${randomBytes(16).toString('hex')}`);
  try { mkdirSync(path, { mode: 0o700 }); } catch { return null; } // silent-read-ok: a full or read-only place isn't used
  const fd = openFolder(path);
  const isIt = (): boolean => { const now = lstatSync(path, { bigint: true, throwIfNoEntry: false }), held = fstatSync(fd, { bigint: true }); return now?.ino === held.ino && now.dev === held.dev; };
  const remove = (text?: Text): Removed => {
    let kept: string[] = [];
    try {
      kept = clear(`/proc/self/fd/${fd}`, path, text);
      if (kept.length === 0 && isIt()) rmdirSync(path);
    } catch { /* silent-read-ok: what is left is named */ }
    const gone = !existsSync(path);
    if (gone) closeSync(fd);
    return { gone, kept };
  };
  if (isPrivateFolder(path, fd)) return { path, root: path, remove };
  remove();
  return null;
}

const DISK = /^\/dev\/disk\d+/;
function onMac(place: string): MemoryFolder | null {
  const root = join(place, `gbrain-edit-${randomBytes(16).toString('hex')}`), path = join(root, 'disk');
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(path, { mode: 0o700 });
  const disk = DISK.exec(run('hdiutil', 'attach', '-nomount', 'ram://32768').out)?.[0] ?? null;
  const remove = (text?: Text): Removed => {
    let kept: string[] = [];
    try {
      const { ok, out } = run('mount');
      // Nobody knows then whether files are on it, so it isn't taken away.
      if (!ok) return { gone: false, kept };
      if (mountedFrom(path, out) !== null) {
        kept = clear(path, path, text);
        // A program that gbrain did not start and that works in there keeps its disk. The text is off it by now.
        if (kept.length > 0 || usersOf(path).length > 0) return { gone: false, kept };
        run('umount', '-f', path);
      }
      if (disk && !run('hdiutil', 'detach', disk).ok) run('hdiutil', 'detach', disk, '-force');
      if (!isMounted(path) && !(disk && existsSync(disk))) { rmdirSync(path); rmdirSync(root); }
    } catch { /* silent-read-ok: what is left is named */ }
    return { gone: !existsSync(root), kept };
  };
  if (disk && run('newfs_hfs', '-v', 'gbrain-edit', disk).ok && run('mount_hfs', '-o', 'nobrowse,nosuid,nodev', disk, path).ok && isMounted(path)) {
    chmodSync(path, 0o700);
    writeFileSync(join(path, '.metadata_never_index'), '');
    const fd = openFolder(path), isPrivate = isPrivateFolder(path, fd);
    closeSync(fd);
    if (isPrivate) return { path, root, remove };
  }
  remove();
  return null;
}
const mountedFrom = (path: string, mounts: string = run('mount').out): string | null => mounts.split('\n').find(line => line.includes(` on ${path} (`) || line.includes(` on /private${path} (`))?.split(' on ')[0] ?? null;
const isMounted = (path: string): boolean => mountedFrom(path) !== null;

/** Null when this computer has no place in memory that only its owner can use. */
export function makeMemoryFolder(): MemoryFolder | null {
  for (const place of places()) {
    const made = (MAC ? onMac : onLinux)(place);
    if (!made) continue;
    // While this process lives, another command sees that the edit is still going on.
    const lock = acquireNativeLockSync(join(made.root, LOCK), { timeoutMs: 0 });
    return { ...made, remove: text => { lock?.release(); if (MAC) rmSync(join(made.root, LOCK), { force: true }); return made.remove(text); } };
  }
  return null;
}
function isRunning(root: string): boolean {
  const path = join(root, LOCK);
  if (!existsSync(path)) return false;
  const lock = acquireNativeLockSync(path, { timeoutMs: 0 });
  lock?.release();
  return lock === null;
}

/** Processes that work in the folder or have something in it open. */
export function usersOf(folder: string): number[] {
  if (MAC) {
    const found = new Int32Array(1024), size = systemCall('proc_listpidspath', ['i32', 'i32', 'ptr', 'i32', 'ptr', 'i32'])?.(1, 0, folder, 1, new Uint8Array(found.buffer), found.byteLength).result ?? 0;
    return [...found.subarray(0, Math.max(0, size) / 4)].filter(id => id > 0 && id !== process.pid);
  }
  const isIn = (link: string): boolean => { try { const to = readlinkSync(link); return to === folder || to.startsWith(`${folder}/`); } catch { return false; } }; // silent-read-ok: gone meanwhile, or of another user
  const files = (id: string): string[] => { try { return readdirSync(`/proc/${id}/fd`).map(fd => `/proc/${id}/fd/${fd}`); } catch { return []; } }; // silent-read-ok: gone meanwhile, or of another user
  return readdirSync('/proc').filter(id => /^\d+$/.test(id) && Number(id) !== process.pid && (isIn(`/proc/${id}/cwd`) || files(id).some(isIn))).map(Number);
}

export interface LeftOpen { path: string; processes: number[]; fix: string }
/** Folders of edits whose own process is gone, with what still uses each. */
export function foldersLeft(): LeftOpen[] {
  const found: LeftOpen[] = [];
  for (const place of places()) {
    let names: string[];
    try { names = readdirSync(place).filter(name => NAME.test(name)); } catch { continue; } // silent-read-ok: a place that isn't there holds nothing
    for (const name of names) {
      const path = join(place, name), stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.uid !== process.getuid!() || isRunning(path)) continue;
      const disk = join(path, 'disk'), from = MAC ? mountedFrom(disk) : null, processes = usersOf(from ? disk : path);
      found.push({ path, processes, fix: `${from ? `umount -f ${shellPath(disk)} && hdiutil detach ${shellPath(from)} && ` : ''}rm -r -- ${shellPath(path)}` });
    }
  }
  return found;
}

/** Whether this computer can write memory to a disk without encrypting it. macOS always encrypts what it writes there. */
export function swapIsReadable(table: string | null = null): boolean {
  if (MAC) return false;
  let text: string;
  try { text = table ?? readFileSync('/proc/swaps', 'utf8'); } catch { return false; } // silent-read-ok: a system without that list has no swap to name
  return text.split('\n').slice(1).filter(Boolean).some(line => {
    const name = line.split(/\s/)[0]!;
    if (/^\/dev\/zram\d+$/.test(name)) return false;
    try { return !readFileSync(`/sys/class/block/${basename(realpathSync(name))}/dm/uuid`, 'utf8').startsWith('CRYPT-'); } catch { return true; } // silent-read-ok: not an encrypted device, as far as the system says
  });
}
