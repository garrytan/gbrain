/**
 * Output files the owner asked for. They appear whole or not at all, and until then have no name, so a killed command
 * leaves no part of one. Whatever else a killed command can leave has a record, written first and under a lock held until
 * the work ends, so later commands name it and delete it.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mkdirPrivate } from '../atomic-write.ts';
import { flushDirectory } from '../fs-durable.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { reachedStep, writeNewPrivateFile, type CustodyDirs } from './change.ts';
import { custodyError } from './errors.ts';
import { keyLeftAt } from './keys.ts';
import { keysInUse, unfinishedFolder, unpublishedKeys } from './state.ts';
import { holdStops, throwIfStopped } from './stop.ts';
import { noUnnamedFiles, writeUnnamed, type UnnamedFile } from './unnamed.ts';

/** Random names that only gbrain makes: a file beside an output, and the folder of a trial restore. */
const TEMPORARY = /^(?:\.gbrain-custody-[0-9a-f]{16}\.tmp|gbrain-custody-proof-[A-Za-z0-9]+)$/;
interface NewKey { id: string; path: string }
interface Unfinished { temporary?: unknown; machine_key?: NewKey; recovery_key?: NewKey }

/** Runs work that needs a temporary path which can hold secrets. It is recorded first, so a killed command leaves something that later ones name and delete. */
export const withTemporary = <T>(dirs: CustodyDirs, temporary: string, work: () => Promise<T>): Promise<T> => withRecord(dirs, { temporary }, work);
/** The same for a new key, which nothing uses until its change is committed. A machine key is deleted by its own command when that fails. A recovery key is the owner's file, so it is only named. */
export const withNewKey = <T>(dirs: CustodyDirs, key: { machine_key: NewKey } | { recovery_key: NewKey }, work: () => Promise<T>): Promise<T> => withRecord(dirs, key, work);

async function withRecord<T>(dirs: CustodyDirs, record: Unfinished, work: () => Promise<T>): Promise<T> {
  const { temporary } = record;
  const tracked = existsSync(dirs.home);
  const base = join(unfinishedFolder(dirs), randomBytes(8).toString('hex'));
  let lock: ReturnType<typeof acquireNativeLockSync> = null;
  return holdStops('files', async () => {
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
      if (tracked && !(record.recovery_key && await leftoverOf(dirs, record))) { reachedStep(`delete ${base}.json`); rmSync(`${base}.json`, { force: true }); }
      lock?.release();
      if (tracked) rmSync(`${base}.lock`, { force: true });
    }
  });
}

/**
 * What a killed command can leave besides the files of `--write-files`. `keep` is why gbrain can't say that a key file may go:
 * it can't tell whether a store uses that key, or the file isn't whole, so nothing shows whose it is.
 */
export interface Leftover { kind: 'temporary_file' | 'trial_restore' | 'machine_key' | 'recovery_key'; path: string; keep: 'unknown_use' | 'cut_off' | null }

async function leftoverOf(dirs: CustodyDirs, { temporary, machine_key: machine, recovery_key: recovery }: Unfinished): Promise<Leftover | null> {
  if (typeof temporary === 'string') {
    const found = TEMPORARY.test(basename(temporary)) && lstatSync(dirname(temporary), { throwIfNoEntry: false })?.isDirectory() ? lstatSync(temporary, { throwIfNoEntry: false }) : undefined;
    return temporary.endsWith('.tmp') ? (found?.isFile() ? { kind: 'temporary_file', path: temporary, keep: null } : null) : found?.isDirectory() ? { kind: 'trial_restore', path: temporary, keep: null } : null;
  }
  const key = machine ?? recovery;
  if (!key) return null;
  // The command can be killed after its change was committed and before its record is gone. Then the key is in use.
  const { ids, known } = keysInUse(dirs);
  const left = ids.has(key.id) ? null : await keyLeftAt(key);
  return left && { kind: machine ? 'machine_key' : 'recovery_key', path: key.path, keep: left === 'cut_off' ? 'cut_off' : known ? null : 'unknown_use' };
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
  await visitRecords(dirs, async record => { const left = await leftoverOf(dirs, record); if (left) found.push(left); });
  const store = join(dirs.home, 'custody.lock'), lock = existsSync(store) ? acquireNativeLockSync(store, { timeoutMs: 0 }) : null;
  // While another command holds the store, a new one may be on its way.
  if (lock) try { for (const key of unpublishedKeys(dirs)) { const at = await keyLeftAt(key); if (at) found.push({ kind: 'machine_key', path: key.path, keep: at === 'cut_off' ? at : null }); } } finally { lock.release(); }
  return found;
}

/** Deletes it. A recovery key is the owner's file, so it stays, and so does a key that something may need. Their records stay too. */
export async function sweepOutputs(dirs: CustodyDirs): Promise<void> {
  await visitRecords(dirs, async (record, base) => {
    const left = await leftoverOf(dirs, record);
    if (left?.kind === 'recovery_key' || left?.keep) return;
    if (left) rmSync(left.path, { recursive: true, force: true });
    for (const path of [`${base}.json`, `${base}.lock`]) rmSync(path, { force: true });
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

/** A swap needs a second name for the finished file for a moment. */
async function swap(dirs: CustodyDirs, path: string, file: UnnamedFile): Promise<void> {
  const temporary = join(dirname(path), `.gbrain-custody-${randomBytes(8).toString('hex')}.tmp`);
  await withTemporary(dirs, temporary, async () => { nameNew(file, temporary); reachedStep(`place ${path}`); renameSync(temporary, path); });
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
        const file = writeUnnamed(path, bytes, mode);
        if (!file) throw noUnnamedFiles();
        ready.push(file);
        await throwIfStopped();
      }
      for (const [index, { path }] of files.entries()) { if (replace) await swap(dirs, path, ready[index]!); else nameNew(ready[index]!, path); }
      for (const folder of folders) { reachedStep(`sync ${folder}`); flushDirectory(folder); }
    } finally { for (const file of ready) file.close(); }
    if (!replace) try { await throwIfStopped(); } catch (error) { for (const { path } of files) rmSync(path, { force: true }); throw error; }
  });
}
export const writeOutput = (dirs: CustodyDirs, path: string, bytes: Uint8Array, options: { replace?: boolean; mode?: number } = {}): Promise<void> => writeOutputs(dirs, [{ path, bytes }], options);
