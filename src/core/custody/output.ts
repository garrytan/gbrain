/**
 * Output files the owner asked for. Bytes go to a private temporary file beside the target and appear there whole or not
 * at all. The temporary path is recorded first, under a lock held until the write ends, so a killed command leaves
 * something the next one can find and delete.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, linkSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { mkdirPrivate } from '../atomic-write.ts';
import { flushDirectory } from '../fs-durable.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { writeNewPrivateFile, type CustodyDirs } from './change.ts';
import { custodyError } from './errors.ts';

const TEMPORARY = /^\.gbrain-custody-[0-9a-f]{16}\.tmp$/;
const pendingFolder = (dirs: Pick<CustodyDirs, 'custody'>): string => join(dirs.custody, 'pending');

/** `replace` swaps an existing file in one rename; without it an existing file is never touched. */
export function writeOutput(dirs: CustodyDirs, path: string, bytes: Uint8Array, options: { replace?: boolean; mode?: number } = {}): void {
  const folder = dirname(path);
  mkdirPrivate(folder);
  const id = randomBytes(8).toString('hex');
  const temporary = join(folder, `.gbrain-custody-${id}.tmp`);
  const tracked = existsSync(dirs.custody);
  const record = join(pendingFolder(dirs), `${id}.json`);
  const lockPath = join(pendingFolder(dirs), `${id}.lock`);
  let lock: ReturnType<typeof acquireNativeLockSync> = null;
  try {
    if (tracked) {
      mkdirPrivate(pendingFolder(dirs));
      lock = acquireNativeLockSync(lockPath, { timeoutMs: 0 });
      writeNewPrivateFile(record, Buffer.from(JSON.stringify({ temporary }), 'utf8'));
      flushDirectory(pendingFolder(dirs));
    }
    writeNewPrivateFile(temporary, bytes);
    if (options.mode !== undefined && options.mode !== 0o600) chmodSync(temporary, options.mode);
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
    rmSync(temporary, { force: true });
    flushDirectory(folder);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  } finally {
    if (tracked) rmSync(record, { force: true });
    lock?.release();
    if (tracked) rmSync(lockPath, { force: true });
  }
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
      if (typeof temporary === 'string' && TEMPORARY.test(basename(temporary)) && existsSync(temporary)) unlinkSync(temporary);
      rmSync(`${base}.json`, { force: true });
    } catch { /* silent-read-ok: the record stays, so the next command tries again */ } finally { lock.release(); rmSync(`${base}.lock`, { force: true }); }
  }
}
