/**
 * Output files the owner asked for. They appear whole or not at all, and until then have no name, so a killed command
 * leaves no part of one. Whatever else a killed command can leave has a record, written first and under a lock held until
 * the work ends, so later commands name it. They never delete it.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, rmSync, type Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mkdirPrivate } from '../atomic-write.ts';
import { flushDirectory, flushFile } from '../fs-durable.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { registerSignalOwner } from '../process-cleanup.ts';
import { isOpenElsewhere } from './alone.ts';
import { reachedStep, writeNewPrivateFile, type CustodyDirs } from './change.ts';
import { KEY_FILE_BYTES } from './destination.ts';
import { custodyError, isCustodyError } from './errors.ts';
import { calledBefore, holding, isHolding, Made } from './made.ts';
import { shellPath } from './shown.ts';
import { keyLeftAt } from './keys.ts';
import { keysInUse, keyWithHome, LOCK_WAIT_MS, nameAway, recordAt, stagedLeft, stampedName, unfinishedFolder, unpublishedKeys } from './state.ts';
import { holdStops, ignoreStops, noticeStops, throwIfStopped } from './stop.ts';
import { swapNames } from './libc.ts';
import { linkNew, moveNew, noUnnamedFiles, waysToPlace, writeUnnamed, type UnnamedFile } from './unnamed.ts';

/** Random names of the private folders that gbrain makes: beside an output, and for a trial restore. */
const TEMPORARY = /^(?:\.gbrain-custody-[0-9a-f]{16}|gbrain-custody-proof-[0-9a-f]{16})$/;
interface NewKey { id: string; path: string }
interface Unfinished { /** What a restore was reading. */ restore?: string; /** The names given to --only. */ only?: readonly string[] | null; temporary?: unknown; /** The file that was to be put in place from there. */ output?: unknown; /** A folder of readable files that is complete. */ readable?: unknown; machine_key?: NewKey; recovery_key?: NewKey }

/** Runs work that needs a private folder which can hold secrets, and deletes that folder at the end. It is recorded first, so what a killed command leaves is named by later ones. When it stays, the work didn't end well: `left` says what to tell. */
export async function withTemporary<T>(dirs: CustodyDirs, temporary: string, work: (made: Made) => Promise<T>, left: () => Error, output?: string): Promise<T> {
  const done = await withRecord(dirs, { temporary, output }, async () => {
    reachedStep(`folder ${temporary}`);
    const made = new Made(temporary);
    try { return await holding(made, () => work(made)); }
    finally {
      reachedStep(`delete ${temporary}`); made.drop(); made.close();
      // Then only the answer is left to do, also after an error, and a stop must not keep it from naming the folder.
      if (isThere(temporary)) ignoreStops();
    }
  });
  if (isThere(temporary)) throw left();
  return done;
}
/** What can't be looked at counts as there. */
export const isThere = (path: string): boolean => { try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; } catch { return true; } }; // silent-read-ok: it is named then
/** The same for a new key, which nothing uses until its change is committed. gbrain never deletes it again. When the command ends before that, every later one names it. */
export const withNewKey = <T>(dirs: CustodyDirs, key: { machine_key: NewKey } | { recovery_key: NewKey }, work: () => Promise<T>): Promise<T> => withRecord(dirs, key, work);

/** A restore that a kill cut short stays named until the same restore, or one that includes it, is finished, or the owner ends the notice. A failure that is reported undoes or names its own part. */
export async function withRestoreRecord<T>(dirs: CustodyDirs, source: string, only: readonly string[] | null, work: () => Promise<T>): Promise<T> {
  if (isHolding()) return work(); // A trial restore is on the record of its folder.
  const done = await withRecord(dirs, { restore: source, only }, work, false);
  await visitRecords(dirs, async (record, base) => { if (record.restore === source && (!only || record.only?.every(id => only.includes(id)))) dropRecord(base); });
  return done;
}
const unread: Array<{ folder: string; said: () => void; release: () => void; end: () => void }> = [];
/**
 * From the moment when a restore is saved as done until its answer is out, a record names the folder with the readable files.
 * A process that is killed in between leaves it, so later commands name that folder. `sayAnswered` ends it, when the system has taken the answer.
 */
export function recordReadable(dirs: CustodyDirs, readable: string): void {
  const base = join(unfinishedFolder(dirs), stampedName(dirs)), lock = openRecord(dirs, base, { readable });
  // A reader that went away must not end the process before it has said that on the other stream.
  const unregister = registerSignalOwner('gbrain custody answer', () => {}, ['SIGPIPE']);
  unread.push({ folder: readable, end: unregister, release: () => { lock?.release(); }, said: () => { rmSync(`${base}.json`, { force: true }); lock?.release(); rmSync(`${base}.lock`, { force: true }); } });
}
/** Ends those records when the system took the whole answer. When it refused it, or the answer was an error that came after the restore, gives the folders that nobody was told about. After two seconds it isn't known, and the records stay. */
export async function sayAnswered(taken: Promise<string | null>, isReply: boolean): Promise<{ failed: string | null; folders: string[] }> {
  const failed = await Promise.race([taken, Bun.sleep(2000)]), waiting = unread.splice(0);
  if (failed === null && isReply) for (const { said } of waiting) try { said(); } catch { /* silent-read-ok: then later commands name the folder */ }
  // A refused answer keeps the signal of a closed reader held off, so that the command can still say so and end with an error.
  if (!failed) for (const { end } of waiting) end();
  if (!failed && isReply) return { failed: null, folders: [] };
  for (const { release } of waiting) release();
  return { failed: failed ?? null, folders: waiting.map(({ folder }) => folder) };
}
function openRecord(dirs: CustodyDirs, base: string, record: Unfinished): ReturnType<typeof acquireNativeLockSync> {
  mkdirPrivate(unfinishedFolder(dirs));
  const lock = acquireNativeLockSync(`${base}.lock`, { timeoutMs: 0 });
  writeNewPrivateFile(`${base}.json`, Buffer.from(JSON.stringify(record), 'utf8'));
  flushDirectory(unfinishedFolder(dirs));
  return lock;
}
const dropRecord = (base: string): void => { for (const path of [`${base}.json`, `${base}.lock`]) rmSync(path, { force: true }); };

async function withRecord<T>(dirs: CustodyDirs, record: Unfinished, work: () => Promise<T>, hold = true): Promise<T> {
  const tracked = existsSync(dirs.home);
  const base = tracked ? join(unfinishedFolder(dirs), stampedName(dirs)) : '';
  let lock: ReturnType<typeof acquireNativeLockSync> = null;
  const run = async (): Promise<T> => {
    try {
      if (tracked) lock = openRecord(dirs, base, record);
      return await work();
    } finally {
      if (tracked && (record.restore !== undefined || !await leftoverOf(dirs, record, base))) { reachedStep(`delete ${base}.json`); rmSync(`${base}.json`, { force: true }); }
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
export interface Moved { path: string; was: string }
/** Files that were moved aside in a folder, or deeper, when a command was killed. One of them can be another program's. */
export function movedIn(folder: string): Moved[] {
  try { return readdirSync(folder, { recursive: true, withFileTypes: true }).flatMap(item => { const was = calledBefore(item.name); return was === null ? [] : [{ path: join(item.parentPath, item.name), was: join(item.parentPath, was) }]; }); } catch { return []; } // silent-read-ok: the folder itself is named
}
const withMoved = (left: Leftover): Leftover => { const moved = movedIn(left.path); return moved.length > 0 ? { ...left, moved } : left; };
export interface Leftover { kind: 'record' | 'restore' | 'readable_files' | 'encrypted_files' | 'temporary_file' | 'trial_restore' | 'machine_key' | 'recovery_key'; path: string; keep: 'unreadable' | 'unfinished' | 'unknown_use' | 'cut_off' | 'other_home' | 'unknown_home' | 'other_disk' | 'needed' | null; /** The backup or copied folder that a restore was reading. */ source?: string; /** The file that a command was putting in place. */ output?: string; /** Files that a command had moved aside to look at them, with what each was called. */ moved?: Moved[] }

/** The reasons whose notice the owner can end, although what they are about stays. */
export const ENDS: ReadonlySet<string> = new Set(['other_home', 'unknown_home', 'other_disk', 'unfinished']);

async function leftoverOf(dirs: CustodyDirs, { restore, temporary, output, readable, machine_key: machine, recovery_key: recovery }: Unfinished, base: string): Promise<Leftover | null> {
  if (typeof restore === 'string') return { kind: 'restore', path: dirs.home, keep: 'unfinished', source: restore };
  const away = nameAway(dirs, base);
  if (typeof temporary === 'string') return !TEMPORARY.test(basename(temporary)) || !isThere(temporary) ? null : withMoved({ kind: basename(temporary).startsWith('.') ? 'temporary_file' : 'trial_restore', path: temporary, keep: away, ...(typeof output === 'string' ? { output } : {}) });
  // Until the restore is saved as done, the record of the store names these files.
  if (typeof readable === 'string') return !isThere(readable) || recordAt(join(dirs.custody, 'state.json'))?.readable_pending?.folder === readable ? null : withMoved({ kind: 'readable_files', path: readable, keep: away });
  const key = machine ?? recovery;
  if (!key) return null;
  // The command can be killed after its change was committed and before its record is gone. Then the key is in use.
  const { ids, paths, known } = keysInUse(dirs);
  const left = ids.has(key.id) ? null : await keyLeftAt(key);
  return left && { kind: machine ? 'machine_key' : 'recovery_key', path: key.path, keep: away ? away : left === 'cut_off' ? left : !known || paths.has(key.path) ? 'unknown_use' : keyWithHome(dirs, key.path) || recovery ? null : 'other_disk' };
}

/** A record that was cut off names nothing: the work starts only when its record is whole and synced. Null is one that gbrain did not write like this. */
function parseRecord(text: string): Unfinished | null {
  let record: Unfinished | null;
  try { record = JSON.parse(text) as Unfinished | null; } catch { return (text === '' || text.startsWith('{')) && !text.trimEnd().endsWith('}') ? {} : null; } // silent-read-ok: see above
  const isKey = (key: unknown): boolean => typeof (key as NewKey | null)?.id === 'string' && typeof (key as NewKey).path === 'string';
  return record !== null && (typeof record.restore === 'string' || typeof record.temporary === 'string' || typeof record.readable === 'string' || isKey(record.machine_key) || isKey(record.recovery_key)) ? record : null;
}

const isGone = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
/** Visits each record whose command is gone. One under a live lock belongs to a running command. `unreadable` gets what can't be read: something may be left that nobody can name. */
async function visitRecords(dirs: CustodyDirs, visit: (record: Unfinished, base: string) => Promise<void>, unreadable: (path: string) => void = () => {}): Promise<void> {
  let names: string[];
  try { names = readdirSync(unfinishedFolder(dirs)); } catch (error) { if (!isGone(error)) unreadable(unfinishedFolder(dirs)); return; } // No folder means that nothing was ever interrupted.
  for (const name of names.filter(item => item.endsWith('.json'))) {
    const base = join(unfinishedFolder(dirs), name.slice(0, -5));
    let lock: ReturnType<typeof acquireNativeLockSync> = null;
    try {
      // A running command makes its lock before its record. A look must not make one.
      if (existsSync(`${base}.lock`) && !(lock = acquireNativeLockSync(`${base}.lock`, { timeoutMs: 0 }))) continue;
      const record = parseRecord(readFileSync(`${base}.json`, 'utf8'));
      if (record) await visit(record, base); else unreadable(`${base}.json`);
    } catch (error) { if (!isGone(error)) unreadable(`${base}.json`); } finally { lock?.release(); } // The record stays, so the next command tries again.
  }
}

/** Everything that killed commands left, for a command that only looks. With `sure` it waits for a running command, and never answers without having looked. */
export async function leftovers(dirs: CustodyDirs, sure = false): Promise<Leftover[]> {
  const found: Leftover[] = [];
  await visitRecords(dirs, async (record, base) => { const left = await leftoverOf(dirs, record, base); if (left) found.push(left); }, path => found.push({ kind: 'record', path, keep: 'unreadable' }));
  const store = join(dirs.home, 'custody.lock'), isMade = existsSync(store), lock = isMade ? acquireNativeLockSync(store, { timeoutMs: sure ? LOCK_WAIT_MS : 0 }) : null;
  // While another command holds the store, a new one may be on its way. Every command makes the lock first, so none runs without it.
  if (isMade && !lock && sure) throw custodyError('custody_not_protected', 'Another custody command is running, so nothing is known about what it writes.', { next: 'Run the check again when no other custody command is running.', reason: 'changed_during_check' });
  if (lock || !isMade) try {
    const staged = (await stagedLeft(dirs)).filter(({ only }) => only.length > 0);
    for (const { folder } of staged) found.push(withMoved({ kind: 'encrypted_files', path: folder, keep: null }));
    for (const key of unpublishedKeys(dirs)) { const at = await keyLeftAt(key); if (at) found.push({ kind: 'machine_key', path: key.path, keep: staged.some(({ folder }) => folder === join(dirs.home, key.store)) ? 'needed' : key.away ? key.away : at === 'cut_off' ? at : key.beside ? null : 'other_disk' }); }
  } finally { lock?.release(); }
  return found;
}

/** Drops the record of everything that is gone by now. With `forget` also of what the owner can end the notice for. Never touches the thing itself. */
export async function settleOutputs(dirs: CustodyDirs, forget = false): Promise<void> {
  await visitRecords(dirs, async (record, base) => {
    const left = await leftoverOf(dirs, record, base);
    if (!left || forget && ENDS.has(left.keep ?? '')) dropRecord(base);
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

const folderLeft = (folder: string) => (): Error => custodyError('custody_storage_error', `The file is in place, but gbrain could not delete its own temporary folder ${shellPath(folder)}, because something in it is not what gbrain put there, could not be checked, or is open in another program, or because a database keeps new rows beside the file.`, { changed: 'partial', next: `Look at that folder. To delete it: rm -r -- ${shellPath(folder)}` });
/** Opens the file that is to be replaced, which has to be the one that was checked, and keeps its bytes, so that it is known again after the swap. */
function openOld(path: string, checked: Stats): { fd: number; bytes: Buffer; links: bigint } {
  const cannot = (why: string): Error => custodyError('custody_destination_unsafe', `The file at the output path ${why}, so gbrain cannot make sure that it replaces only that one. Nothing was replaced.`, { next: 'Write to a new path, and then replace the file yourself.', detail: { field: 'out' } });
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { throw isGone(error) ? changedThere(path) : cannot('cannot be read'); }
  try {
    const now = fstatSync(fd);
    if ((['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'] as const).some(part => now[part] !== checked[part])) throw changedThere(path);
    if (now.size > KEY_FILE_BYTES) throw cannot('is too large');
    const open = isOpenElsewhere(fd, path);
    if (open === null) throw cannot('is on a disk that cannot say whether another program has it open');
    if (open) throw custodyError('custody_destination_unsafe', `Another program has the file at the output path open. gbrain could not delete the old file then, and that program would go on with it. Nothing was replaced.`, { reason: 'file_in_use', next: 'Close that program. Then run the same command again, or write to a new path.', detail: { field: 'out' } });
    return { fd, bytes: readFileSync(fd), links: BigInt(now.nlink) };
  } catch (error) { closeSync(fd); throw error; }
}
/** SQLite keeps new rows in a file beside its database, and would mix them into the one that gbrain writes. */
const rowsBeside = (path: string): string | undefined => ['-wal', '-journal'].map(end => `${path}${end}`).find(item => (lstatSync(item, { throwIfNoEntry: false })?.size ?? 0) > 0);
function requireNoRowsBeside(path: string, beside = rowsBeside(path)): void {
  if (beside) throw custodyError('custody_destination_unsafe', `${shellPath(beside)} holds rows of a database at the output path, which would be mixed into this file. Nothing was written.`, { reason: 'database_in_use', next: 'Close the program that uses the database. If that file is still there then, write to a new path instead.', detail: { field: 'out' } });
}
const changedThere = (path: string): Error => custodyError('custody_storage_error', 'Another program changed a file at that moment, so nothing was replaced. Its file was kept.', { next: `Look at ${shellPath(path)}. Then run the same command again.` });
/**
 * Puts the finished file in place of the old one. The two change places in one step, so the path always holds one of them, whole.
 * Then the old one is in gbrain's private folder, where it goes only when it is the one that was there before. Another
 * program's file that took the path or the temporary name in between goes back. Under its temporary name the new file is always 0600.
 */
async function swap(dirs: CustodyDirs, path: string, bytes: Uint8Array, file: UnnamedFile, mode: number, named: Set<string>, checked: Stats | null): Promise<void> {
  if (!checked) {
    nameNew(file, path);
    named.add(path);
    const fd = file.take();
    if (fd !== null) try { fchmodSync(fd, mode); } finally { closeSync(fd); }
    flushFile(path);
    return;
  }
  const old = openOld(path, checked);
  let held = false;
  const folder = join(dirname(path), `.gbrain-custody-${randomBytes(8).toString('hex')}`), temporary = join(folder, 'file');
  try {
    await withTemporary(dirs, folder, async made => {
      const before = made.addFile(old.fd, old.bytes, old.bytes.length, old.links, () => !rowsBeside(path)); held = true;
      nameNew(file, temporary);
      const fd = file.take(), ours = fd === null ? null : made.addFile(fd, bytes);
      let swapped = false;
      if (!ours || !made.whenHeld(temporary, `place ${path}`, () => { requireNoRowsBeside(path); swapped = swapNames(temporary, path); })) throw changedThere(path);
      if (!swapped) throw custodyError('custody_destination_unsafe', 'The disk of that folder cannot swap two files in one step, so nothing was replaced.', { next: 'Write to a new path, and then replace the file yourself.', detail: { field: 'out' } });
      reachedStep(`swapped ${path}`);
      if (made.at(temporary) !== before) { const back = swapNames(temporary, path); reachedStep(`back ${path}`); throw back ? changedThere(path) : folderLeft(folder)(); }
      // Rows that arrived meanwhile belong to the old database, unless somebody has the new one open already. Then both stay.
      const rows = rowsBeside(path);
      if (rows && made.at(path) === ours && isOpenElsewhere(ours.fd, path) === false && swapNames(temporary, path)) { reachedStep(`back ${path}`); requireNoRowsBeside(path, rows); }
      // Somebody wrote there right after the swap. That file is the newest, so it stays, and the old one is kept too.
      if (made.at(path) !== ours) { made.keep(before); throw custodyError('custody_storage_error', `Another program put its own file at ${shellPath(path)} at that moment. It was kept, and the file that was there before is in ${shellPath(folder)}.`, { changed: 'partial', next: 'Look at both files. Then run the same command again if you still want to replace the one that is in place.' }); }
      named.add(path);
      if (mode !== 0o600) { fchmodSync(ours.fd, mode); flushFile(path); }
    }, folderLeft(folder), path);
  } finally { if (!held) closeSync(old.fd); }
}

/**
 * Writes new private files. All of them are written and checked first, without a name, and then named one right after
 * another. `replace` swaps an existing file in one rename; without it no file is ever touched. A file that has its name stays when something fails later.
 */
export async function writeOutputs(dirs: CustodyDirs, files: ReadonlyArray<{ path: string; bytes: Uint8Array }>, options: { /** The file that is there now and was checked. Null when nothing was there. */ replace?: Stats | null; mode?: number; /** The private folder that they go into. It holds each one from its name on. */ made?: Made; /** Files that got their name. */ named?: Set<string> } = {}): Promise<void> {
  const { replace, mode = 0o600, made, named = new Set<string>() } = options;
  const ready: UnnamedFile[] = [];
  const folders = new Set(files.map(file => dirname(file.path)));
  await holdStops('files', async () => {
    try {
      for (const folder of folders) mkdirPrivate(folder);
      for (const { path, bytes } of files) {
        const file = writeUnnamed(path, bytes, replace !== undefined ? 0o600 : mode);
        if (!file) throw noUnnamedFiles();
        ready.push(file);
        await throwIfStopped();
      }
      for (const [index, { path, bytes }] of files.entries()) {
        const file = ready[index]!;
        if (!made) requireNoRowsBeside(path);
        if (replace !== undefined) { await swap(dirs, path, bytes, file, mode, named, replace); continue; }
        nameNew(file, path);
        named.add(path);
        const fd = made ? file.take() : null;
        if (fd !== null) made!.addFile(fd, bytes);
      }
      for (const folder of folders) { reachedStep(`sync ${folder}`); flushDirectory(folder); }
      await noticeStops();
    } finally { for (const file of ready) file.close(); }
  });
}
/** An encrypted backup. It holds nothing readable, so it may go to any disk, a USB drive included. It never takes the place of another file. */
export async function writeSealed(dirs: CustodyDirs, path: string, bytes: Uint8Array): Promise<void> {
  const folder = join(dirname(path), `.gbrain-custody-${randomBytes(8).toString('hex')}`), temporary = join(folder, 'file');
  mkdirPrivate(dirname(path));
  await withTemporary(dirs, folder, async made => {
    const can = waysToPlace(folder), way = can === 'link' && !made.isPrivate() ? 'write' : can, exists = (): never => { throw custodyError('custody_destination_exists', 'A file already exists at the output path.'); };
    if (way === 'write') {
      // This disk can only replace a file, or write under the name itself. So it isn't whole at once, but no other file is lost.
      await throwIfStopped();
      reachedStep(`place ${path}`);
      reachedStep(`replace ${path}`);
      try { writeNewPrivateFile(path, bytes); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') exists();
        throw custodyError('custody_storage_error', `The backup could not be written completely, so the file at ${shellPath(path)} is not whole. gbrain never deletes a file in your own folder.`, { changed: 'partial', next: `Delete it with: rm -- ${shellPath(path)}. Then check the disk, and run the backup again.` });
      }
      return;
    }
    writeNewPrivateFile(temporary, bytes);
    const held = made.at(temporary);
    await throwIfStopped();
    reachedStep(`place ${path}`);
    reachedStep(`replace ${path}`);
    // On a disk that isn't private it leaves its folder in one step, because nothing in that folder may be deleted there.
    const done = way === 'move' ? moveNew(temporary, path) : linkNew(temporary, path);
    if (done === 'exists') exists();
    if (done === 'refused') throw custodyError('custody_storage_error', 'The disk did not let gbrain put the finished backup in place.', { next: 'Choose a folder on another disk, and copy the file yourself.' });
    if (way === 'link' && held) held.links = 2n;
  }, folderLeft(folder), path);
  flushDirectory(dirname(path));
}
export async function writeOutput(dirs: CustodyDirs, path: string, bytes: Uint8Array, options: { replace?: Stats | null; mode?: number } = {}): Promise<void> {
  const named = new Set<string>();
  try { await writeOutputs(dirs, [{ path, bytes }], { ...options, named }); }
  catch (error) {
    if (named.size === 0 || isCustodyError(error)) throw error;
    throw custodyError('custody_storage_error', `The file is complete at ${shellPath(path)}, but the disk failed right after that, so it may not survive a power cut. It can be read by any program that runs as you. gbrain never deletes a file in your own folder.`, { changed: 'partial', next: `Check the disk, and look at the file. To delete it: rm -- ${shellPath(path)}` });
  }
}
