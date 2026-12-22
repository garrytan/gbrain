/**
 * Output files the owner asked for. They appear whole or not at all, and until then have no name, so a killed command
 * leaves nothing readable. Where that can't be done, the bytes go to a private temporary file whose path is recorded
 * first, under a lock held until the write ends, so the next command finds it and deletes it.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, linkSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mkdirPrivate } from '../atomic-write.ts';
import { flushDirectory } from '../fs-durable.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { reachedStep, writeNewPrivateFile, type CustodyDirs } from './change.ts';
import { custodyError } from './errors.ts';
import { holdStops, throwIfStopped } from './stop.ts';
import { writeUnnamed, type UnnamedFile } from './unnamed.ts';

/** Random names that only gbrain makes: a file beside an output, and the folder of a trial restore. */
const TEMPORARY = /^(?:\.gbrain-custody-[0-9a-f]{16}\.tmp|gbrain-custody-proof-[A-Za-z0-9]+)$/;
const pendingFolder = (dirs: Pick<CustodyDirs, 'custody'>): string => join(dirs.custody, 'pending');

/** Runs work that needs a temporary path which can hold secrets. It is recorded first, so a killed command leaves something the next one deletes. */
export async function withTemporary<T>(dirs: CustodyDirs, temporary: string, work: () => Promise<T>): Promise<T> {
  const tracked = existsSync(dirs.custody);
  const base = join(pendingFolder(dirs), randomBytes(8).toString('hex'));
  let lock: ReturnType<typeof acquireNativeLockSync> = null;
  return holdStops('files', async () => {
    try {
      if (tracked) {
        mkdirPrivate(pendingFolder(dirs));
        lock = acquireNativeLockSync(`${base}.lock`, { timeoutMs: 0 });
        writeNewPrivateFile(`${base}.json`, Buffer.from(JSON.stringify({ temporary }), 'utf8'));
        flushDirectory(pendingFolder(dirs));
      }
      return await work();
    } finally {
      rmSync(temporary, { recursive: true, force: true });
      if (tracked) rmSync(`${base}.json`, { force: true });
      lock?.release();
      if (tracked) rmSync(`${base}.lock`, { force: true });
    }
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
      if (mode !== 0o600) chmodSync(temporary, mode);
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
      }
      for (const folder of folders) { reachedStep(`sync ${folder}`); flushDirectory(folder); }
    } finally { for (const file of ready) file?.close(); }
    if (!replace) try { await throwIfStopped(); } catch (error) { for (const { path } of files) rmSync(path, { force: true }); throw error; }
  });
}
export const writeOutput = (dirs: CustodyDirs, path: string, bytes: Uint8Array, options: { replace?: boolean; mode?: number } = {}): Promise<void> => writeOutputs(dirs, [{ path, bytes }], options);

/** Deletes temporary files whose command is gone. A record under a live lock belongs to a running command. */
export function sweepOutputs(dirs: CustodyDirs): void {
  let names: string[];
  try { names = readdirSync(pendingFolder(dirs)); } catch { return; } // silent-read-ok: no folder means that no output was ever interrupted
  for (const name of names.filter(item => item.endsWith('.json'))) {
    const base = join(pendingFolder(dirs), name.slice(0, -5));
    const lock = acquireNativeLockSync(`${base}.lock`, { timeoutMs: 0 });
    if (!lock) continue;
    try {
      const { temporary } = JSON.parse(readFileSync(`${base}.json`, 'utf8')) as { temporary: unknown };
      if (typeof temporary === 'string' && TEMPORARY.test(basename(temporary))) rmSync(temporary, { recursive: true, force: true });
      rmSync(`${base}.json`, { force: true });
    } catch { /* silent-read-ok: the record stays, so the next command tries again */ } finally { lock.release(); rmSync(`${base}.lock`, { force: true }); }
  }
}
