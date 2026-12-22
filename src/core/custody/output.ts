/**
 * Output files the owner asked for. They appear whole or not at all, and until then have no name, so a killed command
 * leaves no part of one. Whatever else a killed command can leave has a record, written first and under a lock held until
 * the work ends, so later commands name it and delete it.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, linkSync, lstatSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mkdirPrivate } from '../atomic-write.ts';
import { flushDirectory, flushFile } from '../fs-durable.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { reachedStep, writeNewPrivateFile, type CustodyDirs } from './change.ts';
import { custodyError } from './errors.ts';
import { shellPath } from './shown.ts';
import { keyLeftAt } from './keys.ts';
import { keysInUse, keyWithHome, nameAway, stampedName, unfinishedFolder, unpublishedKeys } from './state.ts';
import { holdStops, throwIfStopped } from './stop.ts';
import { noUnnamedFiles, writeUnnamed, type UnnamedFile } from './unnamed.ts';

/** Random names that only gbrain makes: a file beside an output, and the folder of a trial restore. */
const TEMPORARY = /^(?:\.gbrain-custody-[0-9a-f]{16}\.tmp|gbrain-custody-proof-[A-Za-z0-9]+)$/;
interface NewKey { id: string; path: string }
interface Unfinished { /** What a restore was reading. */ restore?: string; /** The names given to --only. */ only?: readonly string[] | null; temporary?: unknown; machine_key?: NewKey; recovery_key?: NewKey }

/** Runs work that needs a temporary path which can hold secrets. It is recorded first, so a killed command leaves something that later ones name and delete. */
export const withTemporary = <T>(dirs: CustodyDirs, temporary: string, work: () => Promise<T>): Promise<T> => withRecord(dirs, { temporary }, work);
/** The same for a new key, which nothing uses until its change is committed. A machine key is deleted by its own command when that fails. A recovery key is the owner's file, so it is only named. */
export const withNewKey = <T>(dirs: CustodyDirs, key: { machine_key: NewKey } | { recovery_key: NewKey }, work: () => Promise<T>): Promise<T> => withRecord(dirs, key, work);

/** A restore that a kill cut short stays named until the same restore, or one that includes it, is finished, or the owner ends the notice. A failure that is reported undoes or names its own part. */
export async function withRestoreRecord<T>(dirs: CustodyDirs, source: string, only: readonly string[] | null, work: () => Promise<T>): Promise<T> {
  const done = await withRecord(dirs, { restore: source, only }, work, false);
  await visitRecords(dirs, async (record, base) => { if (record.restore === source && (!only || record.only?.every(id => only.includes(id)))) dropRecord(base); });
  return done;
}
const dropRecord = (base: string): void => { for (const path of [`${base}.json`, `${base}.lock`]) rmSync(path, { force: true }); };

async function withRecord<T>(dirs: CustodyDirs, record: Unfinished, work: () => Promise<T>, hold = true): Promise<T> {
  const { temporary } = record;
  const tracked = existsSync(dirs.home);
  const base = tracked ? join(unfinishedFolder(dirs), stampedName(dirs)) : '';
  let lock: ReturnType<typeof acquireNativeLockSync> = null;
  const run = async (): Promise<T> => {
    try {
      if (tracked) {
        mkdirPrivate(unfinishedFolder(dirs));
        lock = acquireNativeLockSync(`${base}.lock`, { timeoutMs: 0 });
        writeNewPrivateFile(`${base}.json`, Buffer.from(JSON.stringify(record), 'utf8'));
        flushDirectory(unfinishedFolder(dirs));
      }
      return await work();
    } finally {
      if (typeof temporary === 'string') { reachedStep(`delete ${temporary}`); rmSync(temporary, { recursive: true, force: true }); }
      if (tracked && !((record.recovery_key || record.machine_key) && await leftoverOf(dirs, record, base))) { reachedStep(`delete ${base}.json`); rmSync(`${base}.json`, { force: true }); }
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
export interface Leftover { kind: 'restore' | 'temporary_file' | 'trial_restore' | 'machine_key' | 'recovery_key'; path: string; keep: 'unfinished' | 'unknown_use' | 'cut_off' | 'other_home' | 'unknown_home' | 'other_disk' | null; /** The backup or copied folder that a restore was reading. */ source?: string }

/** The reasons whose notice the owner can end, although what they are about stays. */
export const ENDS: ReadonlySet<string> = new Set(['other_home', 'unknown_home', 'other_disk', 'unfinished']);

async function leftoverOf(dirs: CustodyDirs, { restore, temporary, machine_key: machine, recovery_key: recovery }: Unfinished, base: string): Promise<Leftover | null> {
  if (typeof restore === 'string') return { kind: 'restore', path: dirs.home, keep: 'unfinished', source: restore };
  const away = nameAway(dirs, base);
  if (typeof temporary === 'string') {
    const found = TEMPORARY.test(basename(temporary)) && lstatSync(dirname(temporary), { throwIfNoEntry: false })?.isDirectory() ? lstatSync(temporary, { throwIfNoEntry: false }) : undefined;
    return temporary.endsWith('.tmp') ? (found?.isFile() ? { kind: 'temporary_file', path: temporary, keep: away } : null) : found?.isDirectory() ? { kind: 'trial_restore', path: temporary, keep: away } : null;
  }
  const key = machine ?? recovery;
  if (!key) return null;
  // The command can be killed after its change was committed and before its record is gone. Then the key is in use.
  const { ids, paths, known } = keysInUse(dirs);
  const left = ids.has(key.id) ? null : await keyLeftAt(key);
  return left && { kind: machine ? 'machine_key' : 'recovery_key', path: key.path, keep: away ? away : left === 'cut_off' ? 'cut_off' : !known || paths.has(key.path) ? 'unknown_use' : keyWithHome(dirs, key.path) || recovery ? null : 'other_disk' };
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

/** Deletes it. A recovery key is the owner's file, so it stays, and so does a key that something may need. Their records stay too, except that `forget` drops those that came with a copied home. */
export async function sweepOutputs(dirs: CustodyDirs, forget = false): Promise<void> {
  await visitRecords(dirs, async (record, base) => {
    const left = await leftoverOf(dirs, record, base), drop = forget && ENDS.has(left?.keep ?? '');
    if (!drop && (left?.kind === 'recovery_key' || left?.keep)) return;
    if (left && !drop) rmSync(left.path, { recursive: true, force: true });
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
  const temporary = join(dirname(path), `.gbrain-custody-${randomBytes(8).toString('hex')}.tmp`);
  await withTemporary(dirs, temporary, async () => { nameNew(file, temporary); reachedStep(`place ${path}`); renameSync(temporary, path); });
  if (mode !== 0o600) setMode(path, mode);
}

/** Undoes a name that was given a moment ago. Anything else that is there now is not ours. */
function dropOwn({ path, bytes }: { path: string; bytes: Uint8Array }): void {
  try { if (lstatSync(path, { throwIfNoEntry: false })?.isFile() && readFileSync(path).equals(bytes)) unlinkSync(path); }
  catch { throw custodyError('custody_storage_error', `The disk failed, and a readable file could not be deleted again: ${shellPath(path)}. Delete it yourself.`); } // silent-read-ok: the error names the file
}

/**
 * Writes new private files. All of them are written and checked first, without a name, and then named one right after
 * another. `replace` swaps an existing file in one rename; without it no file is ever touched.
 */
export async function writeOutputs(dirs: CustodyDirs, files: ReadonlyArray<{ path: string; bytes: Uint8Array }>, options: { replace?: boolean; mode?: number } = {}): Promise<void> {
  const { replace = false, mode = 0o600 } = options;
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
      try {
        for (const [index, { path }] of files.entries()) { if (replace) await swap(dirs, path, ready[index]!, mode); else nameNew(ready[index]!, path); }
        for (const folder of folders) { reachedStep(`sync ${folder}`); flushDirectory(folder); }
        if (!replace) await throwIfStopped();
      } catch (error) { if (!replace) for (const file of files) dropOwn(file); throw error; }
    } finally { for (const file of ready) file.close(); }
  });
}
/** An encrypted backup. It holds nothing readable, so it may go to any disk, a USB drive included. It gets its real name when it is whole. */
export async function writeSealed(dirs: CustodyDirs, path: string, bytes: Uint8Array): Promise<void> {
  const temporary = join(dirname(path), `.gbrain-custody-${randomBytes(8).toString('hex')}.tmp`);
  mkdirPrivate(dirname(path));
  await withTemporary(dirs, temporary, async () => {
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
export const writeOutput = (dirs: CustodyDirs, path: string, bytes: Uint8Array, options: { replace?: boolean; mode?: number } = {}): Promise<void> => writeOutputs(dirs, [{ path, bytes }], options);
