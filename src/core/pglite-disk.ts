/**
 * #12138: a PGLite brain on a disk that takes no writes. The WASM runtime aborts there exactly as it does on a torn
 * WAL, so an open that fails asks here first: a full disk must not be read as a damaged brain.
 */
import { randomBytes, randomFillSync } from 'node:crypto';
import { accessSync, closeSync, constants, fsyncSync, openSync, readdirSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { opError, type OperationError } from './ops/contract.ts';
import { NativeLockUnavailableError, nativeLockOsError } from './persistence/native-lock.ts';

const FREE_SPACE = 'Free some space (at least 100 MB)';
const MAKE_WRITABLE = 'Make the folder and every file in it writable again';
const WRITE_REFUSED = {
  ENOSPC: ['the disk is full', FREE_SPACE],
  EDQUOT: ['the disk quota is used up', FREE_SPACE],
  EFBIG: ['a file-size limit stops the write', 'Raise the file-size limit (`ulimit -f`)'],
  EROFS: ['the disk is read-only', MAKE_WRITABLE],
  EIO: ['the disk reports an I/O error', 'Check the disk'],
  EACCES: ['this user is not allowed to write there', MAKE_WRITABLE],
  EPERM: ['this user is not allowed to write there', MAKE_WRITABLE],
} as const;
export type WriteRefusedCode = keyof typeof WRITE_REFUSED;

/** One WAL segment, the size PGLite and the WAL repair both have to be able to write. */
const PROBE_BYTES = 16 * 1024 * 1024;

/** The errno in `error` (or behind a failed lock open) that means the disk refused a write, else null. */
export function writeRefusedCode(error: unknown): WriteRefusedCode | null {
  if (error instanceof NativeLockUnavailableError && error.stage !== 'open') return null; // the lock addon, not the disk
  const code = nativeLockOsError(error) ?? (error as { osError?: string } | null)?.osError;
  return code !== undefined && Object.hasOwn(WRITE_REFUSED, code) ? code as WriteRefusedCode : null;
}

/** The errno for the first database file or folder this user cannot write (left by a `sudo` run), or null. */
function unwritableEntry(dataDir: string): WriteRefusedCode | null {
  try {
    // Only what Postgres owns: the OS leaves .DS_Store or lost+found here, which no open needs to write.
    for (const top of readdirSync(dataDir).filter(name => /^(base|global|pg_[a-z_]+)$/.test(name))) {
      accessSync(join(dataDir, top), constants.W_OK);
      for (const entry of readdirSync(join(dataDir, top), { recursive: true, withFileTypes: true })) {
        if (!entry.name.startsWith('.') && (entry.isFile() || entry.isDirectory())) accessSync(join(entry.parentPath, entry.name), constants.W_OK);
      }
    }
    return null;
  } catch (error) { return writeRefusedCode(error); }
}

/** Write one WAL segment's worth of random bytes in `dataDir` and drop it again: the errno that refused it, or null. */
export function probeDataDirWrite(dataDir: string): WriteRefusedCode | null {
  const probe = join(dataDir, `.gbrain-write-probe-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    const fd = openSync(probe, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      // Unlinked while open, so a kill mid-write leaves nothing on a full disk.
      try { unlinkSync(probe); } catch { /* the platform keeps open files; removed below */ }
      const block = Buffer.allocUnsafe(1024 * 1024);
      for (let written = 0; written < PROBE_BYTES;) {
        if (written % block.length === 0) randomFillSync(block);
        written += writeSync(fd, block, written % block.length);
      }
      fsyncSync(fd);
    } finally { closeSync(fd); }
    return unwritableEntry(dataDir);
  } catch (error) {
    return writeRefusedCode(error);
  } finally {
    try { rmSync(probe, { force: true }); } catch { /* never created, or the disk refuses the unlink too */ }
  }
}

export function diskUnwritableError(dataDir: string, code: WriteRefusedCode, original: string): OperationError {
  const [cause, remedy] = WRITE_REFUSED[code];
  return opError('disk_unwritable',
    `gbrain cannot open the brain at ${dataDir}: ${cause} (${code}). The brain was left as it was.`,
    `${remedy}, then run the same command.`,
    { reason: code, detail: original.slice(0, 500), why: 'A local brain has to write to its own folder to open. This is about the disk, not a sign that the brain is damaged.' });
}

/** The error to throw for a failed lock: the disk's refusal when that is the cause, else `error` itself. */
export function asDiskUnwritable(error: unknown, dataDir: string | undefined): unknown {
  const code = dataDir === undefined ? null : writeRefusedCode(error);
  return code === null ? error : diskUnwritableError(dataDir!, code, error instanceof Error ? error.message : String(error));
}
