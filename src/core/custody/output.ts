/**
 * Output files the owner asked for. Bytes go to a private temporary file beside the target and appear there whole or not
 * at all. The temporary path is recorded first, under a lock held until the write ends, so a killed command leaves
 * something the next one can find and delete.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, linkSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mkdirPrivate } from '../atomic-write.ts';
import { flushDirectory } from '../fs-durable.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { writeNewPrivateFile, type CustodyDirs } from './change.ts';
import { custodyError } from './errors.ts';
import { holdStops, throwIfStopped } from './stop.ts';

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

/** `replace` swaps an existing file in one rename; without it an existing file is never touched. A stop leaves no new file. */
export async function writeOutput(dirs: CustodyDirs, path: string, bytes: Uint8Array, options: { replace?: boolean; mode?: number } = {}): Promise<void> {
  const folder = dirname(path);
  mkdirPrivate(folder);
  const temporary = join(folder, `.gbrain-custody-${randomBytes(8).toString('hex')}.tmp`);
  await withTemporary(dirs, temporary, async () => {
    writeNewPrivateFile(temporary, bytes);
    if (options.mode !== undefined && options.mode !== 0o600) chmodSync(temporary, options.mode);
    await throwIfStopped();
    if (options.replace) renameSync(temporary, path);
    else {
      try { linkSync(temporary, path); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') throw custodyError('custody_destination_exists', 'A file already exists at the output path.');
        if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EMLINK') throw error;
        if (existsSync(path)) throw custodyError('custody_destination_exists', 'A file already exists at the output path.');
        renameSync(temporary, path);
      }
    }
    flushDirectory(folder);
    if (!options.replace) try { await throwIfStopped(); } catch (error) { rmSync(path, { force: true }); throw error; }
  });
}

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
