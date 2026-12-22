/**
 * Output files the owner asked for. They appear whole or not at all, and until then have no name, so a killed command
 * leaves nothing readable. Where that can't be done, the bytes go to a private temporary file whose path is recorded
 * first, under a lock held until the write ends, so the next command finds it and deletes it.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mkdirPrivate } from '../atomic-write.ts';
import { flushDirectory } from '../fs-durable.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { reachedStep, writeNewPrivateFile, type CustodyDirs } from './change.ts';
import { custodyError } from './errors.ts';
import { isKeyOrEmpty } from './keys.ts';
import { committedRecords, unpublishedKeys } from './state.ts';
import { holdStops, throwIfStopped } from './stop.ts';
import { writeUnnamed, type UnnamedFile } from './unnamed.ts';

/** Random names that only gbrain makes: a file beside an output, and the folder of a trial restore. */
const TEMPORARY = /^(?:\.gbrain-custody-[0-9a-f]{16}\.tmp|gbrain-custody-proof-[A-Za-z0-9]+)$/;
interface NewKey { id: string; path: string }
interface Unfinished { temporary?: unknown; machine_key?: NewKey; recovery_key?: NewKey }
const recordFolder = (dirs: Pick<CustodyDirs, 'home'>): string => join(dirs.home, 'custody-unfinished');

/** Runs work that needs a temporary path which can hold secrets. It is recorded first, so a killed command leaves something that later ones name and delete. */
export const withTemporary = <T>(dirs: CustodyDirs, temporary: string, work: () => Promise<T>): Promise<T> => withRecord(dirs, { temporary }, work);
/** The same for a new key, which nothing uses until its change is committed. A machine key is deleted by its own command when that fails. A recovery key is the owner's file, so it is only named. */
export const withNewKey = <T>(dirs: CustodyDirs, key: { machine_key: NewKey } | { recovery_key: NewKey }, work: () => Promise<T>): Promise<T> => withRecord(dirs, key, work);

async function withRecord<T>(dirs: CustodyDirs, record: Unfinished, work: () => Promise<T>): Promise<T> {
  const { temporary } = record;
  const tracked = existsSync(dirs.home);
  const base = join(recordFolder(dirs), randomBytes(8).toString('hex'));
  let lock: ReturnType<typeof acquireNativeLockSync> = null;
  return holdStops('files', async () => {
    try {
      if (tracked) {
        mkdirPrivate(recordFolder(dirs));
        lock = acquireNativeLockSync(`${base}.lock`, { timeoutMs: 0 });
        writeNewPrivateFile(`${base}.json`, Buffer.from(JSON.stringify(record), 'utf8'));
        flushDirectory(recordFolder(dirs));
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

/** What a killed command can leave besides the files of `--write-files`. */
export interface Leftover { kind: 'temporary_file' | 'trial_restore' | 'machine_key' | 'recovery_key'; path: string }

async function leftoverOf(dirs: CustodyDirs, { temporary, machine_key: machine, recovery_key: recovery }: Unfinished): Promise<Leftover | null> {
  if (typeof temporary === 'string') {
    const found = TEMPORARY.test(basename(temporary)) ? lstatSync(temporary, { throwIfNoEntry: false }) : undefined;
    return temporary.endsWith('.tmp') ? (found?.isFile() ? { kind: 'temporary_file', path: temporary } : null) : found?.isDirectory() ? { kind: 'trial_restore', path: temporary } : null;
  }
  const records = committedRecords(dirs);
  if (machine) return !records.some(state => state.machine_key.id === machine.id) && await isKeyOrEmpty(machine) ? { kind: 'machine_key', path: machine.path } : null;
  if (recovery) return !records.some(state => state.recovery.recovery_id === recovery.id) && await isKeyOrEmpty(recovery) ? { kind: 'recovery_key', path: recovery.path } : null;
  return null;
}

/** A record that was cut off names nothing: the work starts only when its record is whole and synced. */
const parseRecord = (text: string): Unfinished => { try { return JSON.parse(text) as Unfinished; } catch { return {}; } }; // silent-read-ok: see above

/** Visits each record whose command is gone. One under a live lock belongs to a running command. */
async function visitRecords(dirs: CustodyDirs, visit: (record: Unfinished, base: string) => Promise<void>): Promise<void> {
  let names: string[];
  try { names = readdirSync(recordFolder(dirs)); } catch { return; } // silent-read-ok: no folder means that nothing was ever interrupted
  for (const name of names.filter(item => item.endsWith('.json'))) {
    const base = join(recordFolder(dirs), name.slice(0, -5));
    const lock = acquireNativeLockSync(`${base}.lock`, { timeoutMs: 0 });
    if (!lock) continue;
    try { await visit(parseRecord(readFileSync(`${base}.json`, 'utf8')), base); }
    catch { /* silent-read-ok: the record stays, so the next command tries again */ } finally { lock.release(); }
  }
}

/** Everything that killed commands left, for a command that only looks. */
export async function leftovers(dirs: CustodyDirs): Promise<Leftover[]> {
  const found: Leftover[] = [];
  await visitRecords(dirs, async record => { const left = await leftoverOf(dirs, record); if (left) found.push(left); });
  const store = join(dirs.home, 'custody.lock'), lock = existsSync(store) ? acquireNativeLockSync(store, { timeoutMs: 0 }) : null;
  // While another command holds the store, a new one may be on its way.
  if (lock) try { for (const key of unpublishedKeys(dirs)) if (await isKeyOrEmpty(key)) found.push({ kind: 'machine_key', path: key.path }); } finally { lock.release(); }
  return found;
}

/** Deletes it. A recovery key is the owner's file, so it stays, and its record with it. */
export async function sweepOutputs(dirs: CustodyDirs): Promise<void> {
  await visitRecords(dirs, async (record, base) => {
    const left = await leftoverOf(dirs, record);
    if (left?.kind === 'recovery_key') return;
    if (left) rmSync(left.path, { recursive: true, force: true });
    for (const path of [`${base}.json`, `${base}.lock`]) rmSync(path, { force: true });
  });
}

/** Gives a finished file its name, never over an existing one. False when the disk refuses, and then nothing was named. */
function nameNew(file: UnnamedFile, path: string): boolean {
  reachedStep(`name ${path}`);
  try { return file.name(path); }
  catch (error) { throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? alreadyThere() : error; }
}
const alreadyThere = (): Error => custodyError('custody_destination_exists', 'A file already exists at the output path.');

/** The way for a swap, and for a disk that has no unnamed files: the secret is under a temporary name for a while. */
async function writeNamed(dirs: CustodyDirs, path: string, bytes: Uint8Array, mode: number, replace: boolean, ready: UnnamedFile | null): Promise<void> {
  const temporary = join(dirname(path), `.gbrain-custody-${randomBytes(8).toString('hex')}.tmp`);
  await withTemporary(dirs, temporary, async () => {
    if (!ready || !nameNew(ready, temporary)) {
      writeNewPrivateFile(temporary, bytes);
      if (mode !== 0o600) { reachedStep(`mode ${temporary}`); chmodSync(temporary, mode); }
      await throwIfStopped();
    }
    reachedStep(`place ${path}`);
    if (replace) { renameSync(temporary, path); return; }
    try { linkSync(temporary, path); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw alreadyThere();
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EMLINK') throw error;
      if (existsSync(path)) throw alreadyThere();
      renameSync(temporary, path);
    }
  });
}

/**
 * Writes new private files. All of them are written and checked first, without a name where the disk allows it, and then
 * named one right after another. `replace` swaps an existing file in one rename; without it no file is ever touched.
 */
export async function writeOutputs(dirs: CustodyDirs, files: ReadonlyArray<{ path: string; bytes: Uint8Array }>, options: { replace?: boolean; mode?: number } = {}): Promise<void> {
  const { replace = false, mode = 0o600 } = options;
  const ready: Array<UnnamedFile | null> = [];
  const folders = new Set(files.map(file => dirname(file.path)));
  await holdStops('files', async () => {
    try {
      for (const folder of folders) mkdirPrivate(folder);
      for (const { path, bytes } of files) {
        ready.push(ready.at(-1) === null ? null : writeUnnamed(path, bytes, mode));
        await throwIfStopped();
      }
      for (const [index, { path, bytes }] of files.entries()) {
        const file = ready[index]!;
        if (replace || !file || !nameNew(file, path)) await writeNamed(dirs, path, bytes, mode, replace, file);
        file?.close();
        ready[index] = null;
      }
      for (const folder of folders) { reachedStep(`sync ${folder}`); flushDirectory(folder); }
    } finally { for (const file of ready) file?.close(); }
    if (!replace) try { await throwIfStopped(); } catch (error) { for (const { path } of files) rmSync(path, { force: true }); throw error; }
  });
}
export const writeOutput = (dirs: CustodyDirs, path: string, bytes: Uint8Array, options: { replace?: boolean; mode?: number } = {}): Promise<void> => writeOutputs(dirs, [{ path, bytes }], options);
