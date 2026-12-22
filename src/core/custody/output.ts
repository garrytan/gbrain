/**
 * Output files the owner asked for. They appear whole or not at all, and until then have no name, so a killed command
 * leaves no part of one. Whatever else a killed command can leave has a record, written first and under a lock held until
 * the work ends, so later commands name it and delete it.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mkdirPrivate } from '../atomic-write.ts';
import { flushDirectory, flushFile } from '../fs-durable.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { reachedStep, writeNewPrivateFile, type CustodyDirs } from './change.ts';
import { custodyError } from './errors.ts';
import { dropTemporary, isMade, isNoting, isTemporary, noteFolder, noteMade, readNotes, withNotes, type Notes } from './made.ts';
import { shellPath } from './shown.ts';
import { keyLeftAt } from './keys.ts';
import { hasBirth, keysInUse, keyWithHome, nameAway, stampedName, unfinishedFolder, unpublishedKeys } from './state.ts';
import { holdStops, noticeStops, throwIfStopped } from './stop.ts';
import { noUnnamedFiles, writeUnnamed, type UnnamedFile } from './unnamed.ts';

/** Random names of the private folders that gbrain makes: beside an output, and for a trial restore. */
const TEMPORARY = /^(?:\.gbrain-custody-[0-9a-f]{16}|gbrain-custody-proof-[0-9a-f]{16})$/;
interface NewKey { id: string; path: string }
interface Unfinished { /** What a restore was reading. */ restore?: string; /** The names given to --only. */ only?: readonly string[] | null; temporary?: unknown; machine_key?: NewKey; recovery_key?: NewKey }

/** Runs work that needs a temporary folder which can hold secrets. The folder is recorded first, and everything that is made in it is noted, so what a killed command leaves is named by later ones, and deleted when it is all as noted. */
export const withTemporary = <T>(dirs: CustodyDirs, temporary: string, work: () => Promise<T>): Promise<T> => withRecord(dirs, { temporary }, work);
/** The same for a new key, which nothing uses until its change is committed. gbrain never deletes it again. When the command ends before that, every later one names it. */
export const withNewKey = <T>(dirs: CustodyDirs, key: { machine_key: NewKey } | { recovery_key: NewKey }, work: () => Promise<T>): Promise<T> => withRecord(dirs, key, work);

/** A restore that a kill cut short stays named until the same restore, or one that includes it, is finished, or the owner ends the notice. A failure that is reported undoes or names its own part. */
export async function withRestoreRecord<T>(dirs: CustodyDirs, source: string, only: readonly string[] | null, work: () => Promise<T>): Promise<T> {
  if (isNoting()) return work(); // A trial restore is on the record of its folder.
  const done = await withRecord(dirs, { restore: source, only }, work, false);
  await visitRecords(dirs, async (record, base) => { if (record.restore === source && (!only || record.only?.every(id => only.includes(id)))) dropRecord(base); });
  return done;
}
const dropRecord = (base: string): void => { for (const path of [`${base}.json`, `${base}.made`, `${base}.lock`]) rmSync(path, { force: true }); };

async function withRecord<T>(dirs: CustodyDirs, record: Unfinished, work: () => Promise<T>, hold = true): Promise<T> {
  const { temporary } = record;
  const tracked = existsSync(dirs.home);
  const base = tracked ? join(unfinishedFolder(dirs), stampedName(dirs)) : '';
  let lock: ReturnType<typeof acquireNativeLockSync> = null;
  const notes: Notes = new Map();
  const run = async (): Promise<T> => {
    try {
      if (tracked) {
        mkdirPrivate(unfinishedFolder(dirs));
        lock = acquireNativeLockSync(`${base}.lock`, { timeoutMs: 0 });
        writeNewPrivateFile(`${base}.json`, Buffer.from(JSON.stringify(record), 'utf8'));
        flushDirectory(unfinishedFolder(dirs));
      }
      if (typeof temporary !== 'string') return await work();
      return await withNotes(notes, tracked ? `${base}.made` : null, async () => {
        reachedStep(`folder ${temporary}`);
        mkdirSync(temporary, { mode: 0o700 });
        reachedStep(`note ${temporary}`);
        noteFolder(temporary);
        return work();
      });
    } finally {
      if (typeof temporary === 'string') { reachedStep(`delete ${temporary}`); dropTemporary(temporary, notes); }
      if (tracked && (record.restore !== undefined || !await leftoverOf(dirs, record, base))) { reachedStep(`delete ${base}.json`); for (const path of [`${base}.json`, `${base}.made`]) rmSync(path, { force: true }); }
      lock?.release();
      if (tracked) rmSync(`${base}.lock`, { force: true });
    }
  };
  return hold ? holdStops('files', run) : run();
}

/**
 * What a killed command can leave besides the files of `--write-files`. `keep` is why gbrain can't say that a key file may go:
 * it can't tell whether a store uses that key, the file isn't whole, so nothing shows whose it is, or the record came with a
 * copy of the home that was making it, and that home may use it by now. A key on another disk can belong to a clone of this home. A restore that was cut short is `unfinished`.
 */
export interface Leftover { kind: 'restore' | 'temporary_file' | 'trial_restore' | 'machine_key' | 'recovery_key'; path: string; keep: 'unfinished' | 'unknown_use' | 'cut_off' | 'other_home' | 'unknown_home' | 'other_disk' | 'replaced' | null; /** The backup or copied folder that a restore was reading. */ source?: string }

/** The reasons whose notice the owner can end, although what they are about stays. */
export const ENDS: ReadonlySet<string> = new Set(['other_home', 'unknown_home', 'other_disk', 'replaced', 'unfinished']);

async function leftoverOf(dirs: CustodyDirs, { restore, temporary, machine_key: machine, recovery_key: recovery }: Unfinished, base: string): Promise<Leftover | null> {
  if (typeof restore === 'string') return { kind: 'restore', path: dirs.home, keep: 'unfinished', source: restore };
  const away = nameAway(dirs, base);
  if (typeof temporary === 'string') {
    const found = TEMPORARY.test(basename(temporary)) && lstatSync(dirname(temporary), { throwIfNoEntry: false })?.isDirectory() ? lstatSync(temporary, { throwIfNoEntry: false }) : undefined;
    if (!found) return null;
    const keep = away ?? (!hasBirth(dirname(temporary)) ? 'unknown_home' : isTemporary(temporary, readNotes(`${base}.made`)) ? null : 'replaced');
    return { kind: basename(temporary).startsWith('.') ? 'temporary_file' : 'trial_restore', path: temporary, keep };
  }
  const key = machine ?? recovery;
  if (!key) return null;
  // The command can be killed after its change was committed and before its record is gone. Then the key is in use.
  const { ids, paths, known } = keysInUse(dirs);
  const left = ids.has(key.id) ? null : await keyLeftAt(key);
  return left && { kind: machine ? 'machine_key' : 'recovery_key', path: key.path, keep: away ? away : left === 'cut_off' ? left : !known || paths.has(key.path) ? 'unknown_use' : keyWithHome(dirs, key.path) || recovery ? null : 'other_disk' };
}

/** A record that was cut off names nothing: the work starts only when its record is whole and synced. */
const parseRecord = (text: string): Unfinished => { try { return JSON.parse(text) as Unfinished; } catch { return {}; } }; // silent-read-ok: see above

/** Visits each record whose command is gone. One under a live lock belongs to a running command. */
async function visitRecords(dirs: CustodyDirs, visit: (record: Unfinished, base: string) => Promise<void>): Promise<void> {
  let names: string[];
  try { names = readdirSync(unfinishedFolder(dirs)); } catch { return; } // silent-read-ok: no folder means that nothing was ever interrupted
  for (const name of names.filter(item => item.endsWith('.json'))) {
    const base = join(unfinishedFolder(dirs), name.slice(0, -5));
    // A running command makes its lock before its record. A look must not make one.
    const locked = existsSync(`${base}.lock`), lock = locked ? acquireNativeLockSync(`${base}.lock`, { timeoutMs: 0 }) : null;
    if (locked && !lock) continue;
    try { await visit(parseRecord(readFileSync(`${base}.json`, 'utf8')), base); }
    catch { /* silent-read-ok: the record stays, so the next command tries again */ } finally { lock?.release(); }
  }
}

/** Everything that killed commands left, for a command that only looks. */
export async function leftovers(dirs: CustodyDirs): Promise<Leftover[]> {
  const found: Leftover[] = [];
  await visitRecords(dirs, async (record, base) => { const left = await leftoverOf(dirs, record, base); if (left) found.push(left); });
  const store = join(dirs.home, 'custody.lock'), lock = existsSync(store) ? acquireNativeLockSync(store, { timeoutMs: 0 }) : null;
  // While another command holds the store, a new one may be on its way.
  if (lock) try { for (const key of unpublishedKeys(dirs)) { const at = await keyLeftAt(key); if (at) found.push({ kind: 'machine_key', path: key.path, keep: key.away ? key.away : at === 'cut_off' ? at : key.beside ? null : 'other_disk' }); } } finally { lock.release(); }
  return found;
}

/** Deletes the temporary folders among it. A key file always stays, and so does anything that isn't proven to be ours. Their records stay too, except that `forget` drops those whose notice the owner can end. */
export async function sweepOutputs(dirs: CustodyDirs, forget = false): Promise<void> {
  await visitRecords(dirs, async (record, base) => {
    const left = await leftoverOf(dirs, record, base), drop = forget && ENDS.has(left?.keep ?? '');
    if (left && !drop) {
      if (left.kind.endsWith('_key') || left.keep) return;
      dropTemporary(left.path, readNotes(`${base}.made`));
      if (existsSync(left.path)) return;
    }
    dropRecord(base);
  });
}

/** Gives a finished file its name, never over an existing one. */
function nameNew(file: UnnamedFile, path: string): void {
  reachedStep(`name ${path}`);
  let named: boolean;
  try { named = file.name(path); }
  catch (error) { throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? custodyError('custody_destination_exists', 'A file already exists at the output path.') : error; }
  if (!named) throw noUnnamedFiles();
}

function setMode(path: string, mode: number): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fchmodSync(fd, mode); } finally { closeSync(fd); }
  flushFile(path);
}

/** A swap needs a second name for the finished file for a moment. Under that one it is always 0600. */
async function swap(dirs: CustodyDirs, path: string, file: UnnamedFile, mode: number): Promise<void> {
  const folder = join(dirname(path), `.gbrain-custody-${randomBytes(8).toString('hex')}`), temporary = join(folder, 'file');
  await withTemporary(dirs, folder, async () => {
    noteMade(file.stat, true);
    nameNew(file, temporary);
    reachedStep(`place ${path}`);
    if (!isMade(temporary, file.mark)) throw custodyError('custody_storage_error', 'Another program changed the temporary file, so nothing was replaced.');
    renameSync(temporary, path);
  });
  if (mode !== 0o600) setMode(path, mode);
}

/**
 * Writes new private files. All of them are written and checked first, without a name, and then named one right after
 * another. `replace` swaps an existing file in one rename; without it no file is ever touched. A file that has its name stays when something fails later.
 */
export async function writeOutputs(dirs: CustodyDirs, files: ReadonlyArray<{ path: string; bytes: Uint8Array }>, options: { replace?: boolean; mode?: number; /** Gets the marks when every file is complete and none has a name yet. */ ready?: (marks: string[]) => void; /** Files that got their name. */ named?: Set<string> } = {}): Promise<void> {
  const { replace = false, mode = 0o600, named = new Set<string>() } = options;
  const ready: UnnamedFile[] = [];
  const folders = new Set(files.map(file => dirname(file.path)));
  await holdStops('files', async () => {
    try {
      for (const folder of folders) mkdirPrivate(folder);
      for (const { path, bytes } of files) {
        const file = writeUnnamed(path, bytes, replace ? 0o600 : mode);
        if (!file) throw noUnnamedFiles();
        ready.push(file);
        await throwIfStopped();
      }
      options.ready?.(ready.map(file => file.mark));
      for (const [index, { path }] of files.entries()) { if (replace) await swap(dirs, path, ready[index]!, mode); else { nameNew(ready[index]!, path); named.add(path); } }
      for (const folder of folders) { reachedStep(`sync ${folder}`); flushDirectory(folder); }
      await noticeStops();
    } finally { for (const file of ready) file.close(); }
  });
}
/** An encrypted backup. It holds nothing readable, so it may go to any disk, a USB drive included. It gets its real name when it is whole. */
export async function writeSealed(dirs: CustodyDirs, path: string, bytes: Uint8Array): Promise<void> {
  const folder = join(dirname(path), `.gbrain-custody-${randomBytes(8).toString('hex')}`), temporary = join(folder, 'file');
  mkdirPrivate(dirname(path));
  await withTemporary(dirs, folder, async () => {
    writeNewPrivateFile(temporary, bytes);
    await throwIfStopped();
    reachedStep(`place ${path}`);
    const exists = (): never => { throw custodyError('custody_destination_exists', 'A file already exists at the output path.'); };
    try { linkSync(temporary, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' || existsSync(path)) exists();
      renameSync(temporary, path); // A disk without links, such as FAT.
    }
  });
  flushDirectory(dirname(path));
}
export async function writeOutput(dirs: CustodyDirs, path: string, bytes: Uint8Array, options: { replace?: boolean; mode?: number } = {}): Promise<void> {
  const named = new Set<string>();
  try { await writeOutputs(dirs, [{ path, bytes }], { ...options, named }); }
  catch (error) {
    if (named.size === 0) throw error;
    throw custodyError('custody_storage_error', `The file is complete at ${shellPath(path)}, but the disk failed right after that, so it may not survive a power cut. It can be read by any program that runs as you. gbrain never deletes a file in your own folder.`, { changed: 'partial', next: `Check the disk, and look at the file. To delete it: rm -- ${shellPath(path)}` });
  }
}

/** Refuses where gbrain could not tell its own file from another one afterwards, so it could not clean up. */
export function requireCreationTimes(path: string): void {
  let folder = dirname(path);
  while (!existsSync(folder) && dirname(folder) !== folder) folder = dirname(folder);
  if (!hasBirth(folder)) throw custodyError('custody_destination_unsafe', 'The disk of that folder keeps no creation times. After a stop, gbrain could not tell its own readable file from another one there. Nothing was written.', { reason: 'no_creation_time', next: 'Choose a folder on another disk of this computer. The usual disks of Linux and macOS keep creation times.', detail: { field: 'out' } });
}
